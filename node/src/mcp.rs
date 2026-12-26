//! MCP over streamable HTTP, one endpoint per agent: /a/{agent}/mcp.
//!
//! POST carries the client's requests and gets JSON back. GET opens the event
//! stream on which the node pushes channel messages. A session id only labels a
//! stream: nothing about a session lives in memory, so a client that reconnects
//! after the node restarted simply goes on.

use std::{convert::Infallible, sync::Arc, time::Duration};

use axum::{
    extract::{Path, State},
    http::{HeaderMap, HeaderValue, StatusCode},
    response::{sse::{Event, KeepAlive, Sse}, IntoResponse, Response},
    Json,
};
use futures_util::StreamExt;
use serde_json::{json, Value};
use tokio_stream::wrappers::ReceiverStream;

use crate::{http::Node, tools};

const VERSIONS: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];
const SESSION: &str = "mcp-session-id";

fn session_of(headers: &HeaderMap) -> Option<String> {
    headers.get(SESSION).and_then(|v| v.to_str().ok()).filter(|s| !s.is_empty() && s.len() <= 128).map(str::to_string)
}

pub async fn post(State(node): State<Arc<Node>>, Path(agent): Path<String>, headers: HeaderMap, Json(body): Json<Value>) -> Response {
    if let Err(code) = node.agent(&agent, &headers) {
        return code.into_response();
    }
    let mut session = session_of(&headers);
    let batch = body.is_array();
    let messages = match body {
        Value::Array(list) => list,
        one => vec![one],
    };
    let mut answers = Vec::new();
    for msg in &messages {
        if msg["method"] == "initialize" {
            session = Some(crate::http::random_hex(16));
        }
        if let Some(answer) = handle(&node, &agent, msg).await {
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
async fn handle(node: &Node, agent: &str, msg: &Value) -> Option<Value> {
    let method = msg["method"].as_str().unwrap_or("");
    let params = &msg["params"];
    let result = match method {
        "initialize" => {
            let asked = params["protocolVersion"].as_str().unwrap_or("");
            Ok(json!({
                "protocolVersion": if VERSIONS.contains(&asked) { asked } else { VERSIONS[0] },
                "capabilities": { "tools": { "listChanged": true }, "experimental": { "claude/channel": {} } },
                "serverInfo": { "name": "onsen", "version": env!("CARGO_PKG_VERSION") },
            }))
        }
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": tools::list() })),
        "tools/call" => {
            let name = params["name"].as_str().unwrap_or("");
            Ok(match tools::call(node, agent, name, &params["arguments"]).await {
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

pub async fn stream(State(node): State<Arc<Node>>, Path(agent): Path<String>, headers: HeaderMap) -> Response {
    let handle = match node.agent(&agent, &headers) {
        Ok(handle) => handle,
        Err(code) => return code.into_response(),
    };
    let session = session_of(&headers).unwrap_or_else(|| crate::http::random_hex(16));
    let Some(rx) = handle.stream(session).await else { return StatusCode::SERVICE_UNAVAILABLE.into_response() };
    let events = ReceiverStream::new(rx).map(|msg| Ok::<_, Infallible>(Event::default().event("message").data(msg.to_string())));
    Sse::new(events).keep_alive(KeepAlive::new().interval(Duration::from_secs(30))).into_response()
}

pub async fn close(State(node): State<Arc<Node>>, Path(agent): Path<String>, headers: HeaderMap) -> StatusCode {
    match node.agent(&agent, &headers) {
        Ok(_) => StatusCode::OK,
        Err(code) => code,
    }
}
