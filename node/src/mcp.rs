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
/// Claude Code cuts a server's instructions at 2,048 characters.
const INSTRUCTIONS: &str = "這是你和對方的對話，存在 Onsen；對方用 Telegram 或 Onsen 的網頁看它，看不到你的 session。要讓對方看到的，只有 reply（chat_id 照進來那一則的填）。reply_to 只在要引用先前某一則時用。Onsen 的文字預設是 markdown rich。\n\
訊息進來的樣子：<channel source=\"…\" chat_id message_id user ts>；對方從 Onsen 的網頁傳的多一個 via=\"onsen\"，一樣是他。帶 voice=\"true\" 的是語音，字是 Onsen 轉好的。attachment_file_id：用 download_attachment 取，再 Read 回傳的路徑。\n\
reply 的 files 填絕對路徑。react 加一個表情；edit_message 靜默改字（不推播）；新的階段或結果用新的 reply，他的手機才會響。\n\
之前講過什麼：先用 chat_history 查。";

fn session_of(headers: &HeaderMap) -> Option<String> {
    headers.get(SESSION).and_then(|v| v.to_str().ok()).filter(|s| !s.is_empty() && s.len() <= 128).map(str::to_string)
}

/// `role`: which of the agent's two connections this is ("tg" or "inbox"), or "all" on the node's own address.
pub async fn post(node: &Node, agent: &str, role: &'static str, headers: &HeaderMap, body: Value) -> Response {
    if let Err(refusal) = node.seat(agent, headers) {
        return refusal;
    }
    let mut session = session_of(headers);
    let batch = body.is_array();
    let messages = match body {
        Value::Array(list) => list,
        one => vec![one],
    };
    // A session that calls tools and has had no event stream for a while is one whose Claude Code gave up on the
    // stream: it sends and no longer receives. A tool call answered 404 is what makes it start over.
    if let (true, Some(id), Ok(seat)) = (role != "all" && messages.iter().any(|m| m["method"] == "tools/call"), &session, node.seat(agent, headers)) {
        if seat.handle.deaf(role, id.clone()).await {
            tracing::warn!("{agent}: its {role} connection calls tools and has no event stream: answering 404 so that it starts over");
            let body = json!({ "jsonrpc": "2.0", "error": { "code": -32001, "message": "Session not found" }, "id": null });
            return (StatusCode::NOT_FOUND, Json(body)).into_response();
        }
    }
    let mut answers = Vec::new();
    for msg in &messages {
        if msg["method"] == "initialize" {
            // The shape the per-agent daemon issues, so that its list can hold this one.
            let id = crate::onsen::uuid();
            node.remember_session(agent, role, &id);
            session = Some(id);
        }
        if let Some(answer) = handle(node, agent, role, headers, msg).await {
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
async fn handle(node: &Node, agent: &str, role: &'static str, headers: &HeaderMap, msg: &Value) -> Option<Value> {
    let method = msg["method"].as_str().unwrap_or("");
    let params = &msg["params"];
    let result = match method {
        "initialize" => {
            let asked = params["protocolVersion"].as_str().unwrap_or("");
            Ok(json!({
                "protocolVersion": if VERSIONS.contains(&asked) { asked } else { VERSIONS[0] },
                "capabilities": { "tools": { "listChanged": true }, "experimental": { "claude/channel": {} } },
                "serverInfo": { "name": if role == "inbox" { "agent-inbox" } else { "telegram-http" }, "version": env!("CARGO_PKG_VERSION") },
                "instructions": if role == "inbox" { tools::INBOX_INSTRUCTIONS } else { INSTRUCTIONS },
            }))
        }
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": tools::list(node.seat(agent, headers).ok()?, role) })),
        "tools/call" => {
            let name = params["name"].as_str().unwrap_or("");
            Ok(match tools::call(node, agent, node.seat(agent, headers).ok()?, name, &params["arguments"]).await {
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

pub async fn stream(node: &Node, agent: &str, role: &'static str, headers: &HeaderMap) -> Response {
    let seat = match node.seat(agent, headers) {
        Ok(seat) => seat,
        Err(refusal) => return refusal,
    };
    let session = session_of(headers).unwrap_or_else(|| crate::http::random_hex(16));
    let Some(rx) = seat.handle.stream(role, session).await else { return StatusCode::SERVICE_UNAVAILABLE.into_response() };
    let events = ReceiverStream::new(rx).map(|msg| Ok::<_, Infallible>(Event::default().event("message").data(msg.to_string())));
    Sse::new(events).keep_alive(KeepAlive::new().interval(Duration::from_secs(30))).into_response()
}

pub fn close(node: &Node, agent: &str, headers: &HeaderMap) -> Response {
    match node.seat(agent, headers) {
        Ok(_) => StatusCode::OK.into_response(),
        Err(refusal) => refusal,
    }
}
