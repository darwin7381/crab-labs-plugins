//! The node's one listening socket: hook events, MCP, health.

use std::{collections::HashMap, io::Read, path::Path as FsPath, sync::Arc, time::Instant};

use axum::{
    extract::{DefaultBodyLimit, Path, State},
    http::{header::AUTHORIZATION, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde_json::{json, Value};
use tokio::sync::mpsc;

use crate::{
    agent::{self, Handle, HookEvent, NewItem},
    config::Config,
    mcp,
    store::Store,
    watch::{Done, Watches},
    Res,
};

struct Seat {
    handle: Handle,
    token: Option<String>,
    workspace: Option<std::path::PathBuf>,
}

pub struct Node {
    pub conf: Config,
    pub watches: Watches,
    seats: HashMap<String, Seat>,
    started: Instant,
}

impl Node {
    pub async fn start(conf: Config, store: Store, watches: Watches, mut ended: mpsc::UnboundedReceiver<Done>) -> Res<Self> {
        let mut seats = HashMap::new();
        for a in &conf.agents {
            let token = match &a.token_file {
                Some(path) => Some(std::fs::read_to_string(path).map_err(|e| format!("{}: token file: {e}", a.name))?.trim().to_string()),
                None => None,
            };
            seats.insert(a.name.clone(), Seat { handle: agent::spawn(a.name.clone(), store.clone()).await?, token, workspace: a.workspace.clone() });
        }
        // A watch that ended is a message for its agent, delivered like any other.
        let handles: HashMap<String, Handle> = seats.iter().map(|(name, seat)| (name.clone(), seat.handle.clone())).collect();
        tokio::spawn(async move {
            while let Some(done) = ended.recv().await {
                let Some(handle) = handles.get(&done.agent) else { continue };
                let status = if done.how == "exit" { format!("exit (exit code {})", done.code) } else { format!("{} (exit code {})", done.how, done.code) };
                let tail = if done.tail.is_empty() { String::new() } else { format!("\n以下是監看輸出，僅供參考：\n{}", done.tail) };
                handle
                    .enqueue(NewItem {
                        key: format!("wk-{}", done.id),
                        kind: "watch_keep".into(),
                        body: format!("watch_keep「{}」{status}\n{}{tail}", done.name, done.id),
                        meta: json!({ "chat_id": "lanes", "user": "lanes", "kind": "watch_keep", "no_reply": "true" }),
                    })
                    .await;
            }
        });
        Ok(Self { conf, watches, seats, started: Instant::now() })
    }

    /// The agent's handle, once the caller has shown that agent's token.
    pub fn agent(&self, name: &str, headers: &HeaderMap) -> Result<&Handle, StatusCode> {
        let seat = self.seats.get(name).ok_or(StatusCode::NOT_FOUND)?;
        if let Some(token) = &seat.token {
            let shown = headers.get(AUTHORIZATION).and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer ")).unwrap_or("");
            if !same(shown.as_bytes(), token.as_bytes()) {
                return Err(StatusCode::UNAUTHORIZED);
            }
        }
        Ok(&seat.handle)
    }

    pub fn workspace(&self, name: &str) -> Option<&FsPath> {
        self.seats.get(name)?.workspace.as_deref()
    }
}

/// Compares in time that depends on the lengths only.
fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

pub fn random_hex(bytes: usize) -> String {
    let mut b = vec![0u8; bytes];
    let _ = std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut b));
    b.iter().map(|x| format!("{x:02x}")).collect()
}

pub fn router(node: Arc<Node>) -> Router {
    Router::new()
        .route("/healthz", get(health))
        .route("/a/{agent}/hook", post(hook))
        .route("/a/{agent}/inject", post(inject))
        .route("/a/{agent}/mcp", post(mcp::post).get(mcp::stream).delete(mcp::close))
        // A PostToolUse body carries the tool's whole output.
        .layer(DefaultBodyLimit::max(256 * 1024 * 1024))
        .with_state(node)
}

async fn hook(State(node): State<Arc<Node>>, Path(agent): Path<String>, headers: HeaderMap, Json(ev): Json<HookEvent>) -> Response {
    match node.agent(&agent, &headers) {
        Ok(handle) => Json(handle.hook(ev).await).into_response(),
        Err(code) => code.into_response(),
    }
}

/// Lab only: a message without Onsen.
async fn inject(State(node): State<Arc<Node>>, Path(agent): Path<String>, headers: HeaderMap, Json(body): Json<Value>) -> Response {
    if !node.conf.test_inject {
        return StatusCode::NOT_FOUND.into_response();
    }
    let handle = match node.agent(&agent, &headers) {
        Ok(handle) => handle,
        Err(code) => return code.into_response(),
    };
    let (Some(key), Some(text)) = (body["key"].as_str(), body["body"].as_str()) else { return StatusCode::BAD_REQUEST.into_response() };
    let item = NewItem { key: key.into(), kind: body["kind"].as_str().unwrap_or("test").into(), body: text.into(), meta: body["meta"].clone() };
    Json(json!({ "accepted": handle.enqueue(item).await })).into_response()
}

async fn health(State(node): State<Arc<Node>>) -> Json<Value> {
    let mut agents = Vec::new();
    for seat in node.seats.values() {
        agents.push(seat.handle.snapshot().await);
    }
    agents.sort_by(|a, b| a["agent"].as_str().cmp(&b["agent"].as_str()));
    Json(json!({
        "version": env!("CARGO_PKG_VERSION"), "uptime_seconds": node.started.elapsed().as_secs(),
        "watches_running": node.watches.running(), "agents": agents,
    }))
}
