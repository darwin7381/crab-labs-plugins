//! The node's one listening socket: hook events, MCP, health.

use std::{
    collections::HashMap,
    io::Read,
    path::Path as FsPath,
    sync::{Arc, Mutex},
    time::Instant,
};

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
    agent::{self, Deps, Handle, HookEvent, NewItem},
    config::Config,
    connector, mcp,
    onsen::{self, Member, Net},
    store::Store,
    watch::{Done, Watches},
    Res,
};

pub struct Seat {
    pub handle: Handle,
    token: Option<String>,
    workspace: Option<std::path::PathBuf>,
    pub member: Option<Arc<Member>>,
    /// Chat id → Onsen conversation id, as Onsen answered it.
    pub conversations: Mutex<HashMap<String, Value>>,
}

pub struct Node {
    pub conf: Config,
    pub watches: Watches,
    seats: HashMap<String, Seat>,
    started: Instant,
}

impl Node {
    pub async fn start(conf: Config, store: Store, watches: Watches, mut ended: mpsc::UnboundedReceiver<Done>) -> Res<Self> {
        let net = match &conf.onsen_base {
            Some(base) => Some(Net::new(base)?),
            None => None,
        };
        let machine = conf.machine.clone().unwrap_or_else(hostname);
        let mut seats = HashMap::new();
        for a in &conf.agents {
            let token = match &a.token_file {
                Some(path) => Some(std::fs::read_to_string(path).map_err(|e| format!("{}: token file: {e}", a.name))?.trim().to_string()),
                None => None,
            };
            let member = match (&net, &a.credential_file) {
                (Some(net), Some(credential)) => {
                    let id_file = a.connector_id_file.clone().unwrap_or_else(|| conf.state_dir.join(format!("connector-{}", a.name)));
                    let suffix = match std::fs::read_to_string(&id_file) {
                        Ok(text) if !text.trim().is_empty() => text.trim().to_string(),
                        _ => {
                            let fresh = onsen::uuid();
                            std::fs::write(&id_file, &fresh).map_err(|e| format!("{}: connector id file: {e}", a.name))?;
                            fresh
                        }
                    };
                    let name = a.member.as_deref().unwrap_or(&a.name);
                    Some(Member::new(name, onsen::connector(&machine, name, &suffix), net.clone(), credential.clone(), store.clone()))
                }
                _ => None,
            };
            let handle = agent::spawn(a.name.clone(), store.clone(), Deps { member: member.clone(), owner: a.owner.clone() }).await?;
            if let Some(member) = &member {
                connector::start(member.clone(), handle.clone());
            }
            seats.insert(a.name.clone(), Seat { handle, token, workspace: a.workspace.clone(), member, conversations: Mutex::default() });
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

    /// The agent's seat, once the caller has shown that agent's token.
    ///
    /// Never 401, and no 403 for a missing header: Claude Code remembers either for 15 minutes
    /// and skips the server. A missing header is "not ready" (503); a wrong token is 403.
    pub fn seat(&self, name: &str, headers: &HeaderMap) -> Result<&Seat, Response> {
        let seat = self.seats.get(name).ok_or_else(|| StatusCode::NOT_FOUND.into_response())?;
        if let Some(token) = &seat.token {
            let Some(shown) = headers.get(AUTHORIZATION).and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer ")) else {
                let body = json!({ "jsonrpc": "2.0", "error": { "code": -32001, "message": "loopback token required" }, "id": null });
                return Err((StatusCode::SERVICE_UNAVAILABLE, Json(body)).into_response());
            };
            if !same(shown.as_bytes(), token.as_bytes()) {
                return Err((StatusCode::FORBIDDEN, Json(json!({ "error": "loopback token required" }))).into_response());
            }
        }
        Ok(seat)
    }

    pub fn workspace(&self, name: &str) -> Option<&FsPath> {
        self.seats.get(name)?.workspace.as_deref()
    }

    pub fn owner_chat(&self, name: &str) -> Option<&str> {
        self.conf.agents.iter().find(|a| a.name == name)?.owner_chat.as_deref()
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

fn hostname() -> String {
    let mut buf = [0u8; 256];
    let ok = unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) } == 0;
    let end = buf.iter().position(|b| *b == 0).unwrap_or(buf.len());
    if ok { String::from_utf8_lossy(&buf[..end]).into_owned() } else { "unknown".into() }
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
    match node.seat(&agent, &headers) {
        Ok(seat) => Json(seat.handle.hook(ev).await).into_response(),
        Err(refusal) => refusal,
    }
}

/// Lab only: a message without Onsen.
async fn inject(State(node): State<Arc<Node>>, Path(agent): Path<String>, headers: HeaderMap, Json(body): Json<Value>) -> Response {
    if !node.conf.test_inject {
        return StatusCode::NOT_FOUND.into_response();
    }
    let seat = match node.seat(&agent, &headers) {
        Ok(seat) => seat,
        Err(refusal) => return refusal,
    };
    let (Some(key), Some(text)) = (body["key"].as_str(), body["body"].as_str()) else { return StatusCode::BAD_REQUEST.into_response() };
    let item = NewItem { key: key.into(), kind: body["kind"].as_str().unwrap_or("test").into(), body: text.into(), meta: body["meta"].clone() };
    Json(json!({ "accepted": seat.handle.enqueue(item).await })).into_response()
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
