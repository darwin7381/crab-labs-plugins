//! MCP over streamable HTTP, one endpoint per agent: /a/{agent}/mcp.
//!
//! POST carries the client's requests and gets JSON back. GET opens the event
//! stream on which the node pushes channel messages. A session id only labels a
//! stream: nothing about a session lives in memory, so a client that reconnects
//! after the node restarted simply goes on.

use std::{convert::Infallible, time::Duration};

use axum::{
    http::{HeaderMap, HeaderValue, StatusCode},
    response::{sse::{Event, KeepAlive, Sse}, IntoResponse, Response},
    Json,
};
use futures_util::StreamExt;
use serde_json::{json, Value};
use tokio_stream::wrappers::ReceiverStream;

use crate::{http::Node, tools};

const VERSIONS: [&str; 4] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const SESSION: &str = "mcp-session-id";
fn session_of(headers: &HeaderMap) -> Option<String> {
    // Whatever is sent counts as an id: one we cannot know (too long, odd characters) is answered 404 like any unknown one.
    headers.get(SESSION).map(|v| v.to_str().unwrap_or("?").chars().take(200).collect::<String>()).filter(|s| !s.is_empty())
}

/// `role`: which of the agent's two connections this is ("tg" or "inbox"), or "all" on the node's own address.
pub async fn post(node: &Node, agent: &str, role: &'static str, headers: &HeaderMap, body: Value, peer: crate::pf7_proc::Socket) -> Response { // [p7] S2
    let seat = match node.endpoint(agent, role, headers, "POST") { Ok(s) => s, Err(r) => return r }; // [p7] S2
    let mut session = session_of(headers);
    let batch = body.is_array();
    let messages = match body {
        Value::Array(list) => list,
        one => vec![one],
    };
    // An id this node does not know gets 404: the client's signal to start a new session (a 400 left it stuck). No id at
    // all, and not an initialize: 400 (server.ts 6349-6356).
    let starting = messages.iter().any(|m| m["method"] == "initialize");
    match &session {
        Some(id) if !node.transport(seat, role, id, false) => { // [p7] S2
            let body = json!({ "jsonrpc": "2.0", "error": { "code": -32001, "message": "Session not found" }, "id": null });
            return (StatusCode::NOT_FOUND, Json(body)).into_response();
        }
        None if !starting => {
            let body = json!({ "jsonrpc": "2.0", "error": { "code": -32000, "message": "Missing session id; not an initialize request" }, "id": null });
            return (StatusCode::BAD_REQUEST, Json(body)).into_response();
        }
        _ => {}
    }
    // A session that calls tools and has had no event stream for a while is one whose Claude Code gave up on the
    // stream: it sends and no longer receives. A tool call answered 404 is what makes it start over.
    if let (true, Some(id)) = (role != "all" && messages.iter().any(|m| m["method"] == "tools/call"), &session) { // [p7] S2
        if seat.handle.deaf(role, id.clone()).await {
            tracing::warn!("{agent}: its {role} connection calls tools and has no event stream: answering 404 so that it starts over");
            let body = json!({ "jsonrpc": "2.0", "error": { "code": -32001, "message": "Session not found" }, "id": null });
            return (StatusCode::NOT_FOUND, Json(body)).into_response();
        }
    }
    let mut answers = Vec::new();
    for msg in &messages {
        if session.is_none() && starting { // [p7] S2
            // The shape the per-agent daemon issues, so that its list can hold this one.
            let id = crate::onsen::uuid();
            node.remember_session(agent, role, &id);
            node.transport(seat, role, &id, false); // [p7] S2
            session = Some(id);
        }
        if crate::scr2_::permissions::request(node, agent, role, headers, session.as_deref(), msg) { continue; } // [s2] A38
        if let Some(answer) = handle(node, agent, role, seat, session.as_deref().unwrap_or_default(), &peer, msg).await { // [p7] S2
            answers.push(answer);
        }
    }
    let mut response = match answers.len() {
        0 => StatusCode::ACCEPTED.into_response(),
        1 if !batch => Json(answers.remove(0)).into_response(),
        _ => Json(Value::Array(answers)).into_response(),
    };
    if let Some(id) = session.and_then(|s| HeaderValue::from_str(&s).ok()) {
        response.headers_mut().insert(SESSION, id);
    }
    response
}

/// One JSON-RPC message in; its answer out, or nothing for a notification.
async fn handle(node: &Node, agent: &str, role: &'static str, seat: &crate::http::Seat, sid: &str, peer: &crate::pf7_proc::Socket, msg: &Value) -> Option<Value> {
    let method = msg["method"].as_str().unwrap_or("");
    let params = &msg["params"];
    let result = match method {
        "initialize" => {
            let asked = params["protocolVersion"].as_str().unwrap_or("");
            Ok(json!({
                "protocolVersion": if VERSIONS.contains(&asked) { asked } else { VERSIONS[0] },
                "capabilities": { "tools": { "listChanged": true }, "experimental": crate::scr2_::permissions::capabilities(role) }, // [s2] A38
                // Name, version and instructions as the per-agent daemon gives them: the model has read these words before.
                "serverInfo": tools::defs(role)["serverInfo"],
                "instructions": tools::defs(role)["instructions"],
            }))
        }
        "ping" => Ok(json!({})),
        "tools/list" => {
            let caller = seat.handle.authority(role, sid).await; // [p7] S2
            let mut list = caller.tools(seat, role); // [p7] S2
            if caller.positive && role != "inbox" { seat.lg4_mail.listed(Some(sid.to_string()).filter(|s| !s.is_empty())); } // [g4] A76
            if let (Some(items), Some(own)) = (list.as_array_mut(), crate::cmd2_self::list(node, seat, role, Some(sid).filter(|s| !s.is_empty()), caller.positive)["tools"].as_array().and_then(|l| l.iter().find(|t| t["name"] == "self_control"))) { items.push(own.clone()); } // [c2] A54
            Ok(json!({ "tools": list }))
        }
        "tools/call" => {
            let name = params["name"].as_str().unwrap_or("");
            if name == "self_control" { return crate::cmd2_self::mcp_call(node, seat, role, Some(sid.to_string()).filter(|s| !s.is_empty()), msg).await; } // [c2] A54
            if role != "inbox" && name == "countdown" && !msg["id"].is_null() { // [r1] A19
                if let Some(r) = crate::lr1_routing::countdown::handle(seat.lr1.clone(), Some(sid.to_string()).filter(|s| !s.is_empty()), params["arguments"].clone(), msg["id"].clone()).await { return Some(r); } // [r1] A19
            } // [r1] A19
            let holder = if name == "watch_keep" && !node.conf.test_inject { peer.holder().await } else { None }; // [p7] S2
            let caller = seat.handle.authority(role, sid).await; // [p7] S2
            if let Some(text) = caller.refusal(agent, role, name, holder) { // [p7] S2
                return Some(json!({ "jsonrpc": "2.0", "id": msg.get("id").filter(|id| !id.is_null())?.clone(), "result": { "content": [{ "type": "text", "text": text }], "isError": true } }));
            }
            if name == "mailbox_decide" && role != "inbox" { return crate::lg4_core::mail::mcp_decide(seat, msg).await; } // [g4] A76
            Ok(match tools::call(node, agent, seat, name, &params["arguments"]).await {
                Ok(text) => json!({ "content": [{ "type": "text", "text": text }] }),
                Err(text) => json!({ "content": [{ "type": "text", "text": text }], "isError": true }),
            })
        }
        _ => Err((-32601, format!("method not found: {method}"))),
    };
    let id = msg.get("id").filter(|id| !id.is_null())?.clone();
    Some(match result {
        Ok(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
        Err((code, message)) => json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } }),
    })
}

pub async fn stream(node: &Node, agent: &str, role: &'static str, headers: &HeaderMap, peer: Option<crate::pf7_proc::Socket>) -> Response {
    let seat = match node.endpoint(agent, role, headers, "GET") { // [p7] S2
        Ok(seat) => seat,
        Err(refusal) => return refusal,
    };
    // 404 for an id we do not know (the client then starts over), 400 when none was sent (server.ts 6366-6370).
    let Some(session) = session_of(headers) else { return (StatusCode::BAD_REQUEST, "missing session id\n").into_response() };
    if !node.transport(seat, role, &session, false) { // [p7] S2
        return (StatusCode::NOT_FOUND, "session not found\n").into_response();
    }
    let Some(rx) = seat.handle.stream(role, session, peer).await else { return StatusCode::SERVICE_UNAVAILABLE.into_response() };
    let events = ReceiverStream::new(rx).map(|msg| Ok::<_, Infallible>(Event::default().event("message").data(msg.to_string())));
    Sse::new(events).keep_alive(KeepAlive::new().interval(Duration::from_secs(30))).into_response()
}

/// DELETE: the client ends its session. Its event stream is closed and its id is known no more (server.ts 6366-6372).
pub async fn close(node: &Node, agent: &str, role: &'static str, headers: &HeaderMap) -> Response {
    let seat = match node.endpoint(agent, role, headers, "DELETE") { // [p7] S2
        Ok(seat) => seat,
        Err(refusal) => return refusal,
    };
    let Some(session) = session_of(headers) else { return (StatusCode::BAD_REQUEST, "missing session id\n").into_response() };
    if !node.transport(seat, role, &session, true) { // [p7] S2
        return (StatusCode::NOT_FOUND, "session not found\n").into_response();
    }
    seat.handle.close_stream(role, session.clone()).await;
    node.forget_session(agent, role, &session); // [p7] S2
    StatusCode::OK.into_response()
}
