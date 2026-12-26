//! The node's listening sockets: hook events, MCP, health.
//!
//! An agent that moves here from the per-agent daemons keeps their two ports:
//! the node listens on both and answers the same paths, so that agent's Claude
//! Code needs no change at all (same plugins, same tokens, same hook script).
//! The node's own address serves every agent under /a/{agent}/… with Claude
//! Code's native HTTP hooks.

use std::{
    collections::HashMap,
    io::Read,
    os::unix::fs::OpenOptionsExt,
    path::{Path as FsPath, PathBuf},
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
    agent::{self, Answer, Deps, Handle, HookEvent, NewItem},
    config::Config,
    connector, mcp,
    onsen::{self, Member, Net},
    store::Store,
    watch::{Done, Watches},
    Res,
};

pub struct Seat {
    pub handle: Handle,
    tokens: Vec<String>,
    pub workspace: Option<PathBuf>,
    pub member: Option<Arc<Member>>,
    /// Chat id → Onsen conversation id, as Onsen answered it.
    pub conversations: Mutex<HashMap<String, Value>>,
    pub files: PathBuf,
    pub store: Store,
    pub name: String,
}

pub struct Node {
    pub conf: Config,
    pub watches: Watches,
    seats: HashMap<String, Seat>,
    started: Instant,
    /// Agent ports another process still holds; the node takes each the moment it is free.
    pub ports_waiting: Arc<std::sync::Mutex<std::collections::BTreeSet<String>>>,
    sessions_file: std::sync::Mutex<()>,
    /// Session ids this node issued or found on the per-agent daemons' lists, by agent and connection.
    sessions: std::sync::Mutex<HashMap<String, std::collections::HashSet<String>>>,
}

/// One of an agent's own ports: which agent, and which of its two MCP connections.
pub struct Port {
    pub node: Arc<Node>,
    pub agent: String,
    pub role: &'static str,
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
            // One agent's trouble (a file that cannot be read, an id file that holds something else) keeps that agent
            // out and is said loudly; the others are served.
            let seat: Res<Seat> = async {
                let mut tokens = Vec::new();
                if let Some(path) = &a.token_file {
                    tokens.push(std::fs::read_to_string(path).map_err(|e| format!("{}: token file: {e}", a.name))?.trim().to_string());
                }
                for port in [a.tg_port, a.inbox_port].into_iter().flatten() {
                    tokens.push(port_token(&conf.token_dir(), port)?);
                }
                let member = match (&net, &a.credential_file) {
                    (Some(net), Some(credential)) => {
                        let id_file = a.connector_id_file.clone().unwrap_or_else(|| conf.state_dir.join(format!("connector-{}", a.name)));
                        // Created once. A file that is there and cannot be read, or holds something else, is an error: writing a
                        // new id over it would make this installation a second connector to Onsen.
                        let suffix = match std::fs::read_to_string(&id_file) {
                            Ok(text) if text.trim().len() >= 8 && text.trim().bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') => text.trim().to_string(),
                            Ok(_) => return Err(format!("{}: {} does not hold a connector id", a.name, id_file.display()).into()),
                            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                                let fresh = onsen::uuid();
                                if let Some(dir) = id_file.parent() {
                                    std::fs::create_dir_all(dir)?;
                                }
                                let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&id_file).map_err(|e| format!("{}: connector id file: {e}", a.name))?;
                                std::io::Write::write_all(&mut f, fresh.as_bytes())?;
                                fresh
                            }
                            Err(e) => return Err(format!("{}: {}: {e}", a.name, id_file.display()).into()),
                        };
                        let name = a.member.as_deref().unwrap_or(&a.name);
                        // Where the per-agent daemon kept what Onsen refused.
                        let rejected = a.daemon_state("tg").map(|d| d.join("onsen/rejected.jsonl")).unwrap_or_else(|| conf.state_dir.join(format!("rejected-{name}.jsonl")));
                        Some(Member::new(name, onsen::connector(&machine, name, &suffix), net.clone(), credential.clone(), store.clone(), rejected))
                    }
                    _ => None,
                };
                // Files live with the agent, where the per-agent daemon kept them.
                let files = match &a.workspace {
                    Some(ws) => ws.join(".telegram-state/inbox"),
                    None => conf.state_dir.join("inbox").join(&a.name),
                };
                let handle = agent::spawn(a.name.clone(), store.clone(), Deps { member: member.clone(), owner: a.owner.clone(), files: Some(files.clone()), workspace: a.workspace.clone(), inbox: a.inbox_port.is_some(), tmux: Some(a.tmux.clone().unwrap_or_else(|| format!("claude-{}", a.name))), btcc_base: conf.btcc_base.clone(), access: a.daemon_state("tg").map(|d| d.join("access.json")) }).await?;
                if let Some(member) = &member {
                    connector::start(member.clone(), handle.clone());
                    // A queued reply that stays unconfirmed, or is refused for good, is said to the session (server.ts
                    // `messageNotice`): a notice that asks for no reply.
                    let (mut notices, to) = (member.notices(), handle.clone());
                    tokio::spawn(async move {
                        while let Some((key, text)) = notices.recv().await {
                            let key = format!("onsen-notice-{}", key.replace(|c: char| !(c.is_ascii_alphanumeric() || c == '-'), "-"));
                            to.enqueue(NewItem { key, kind: "onsen_notice".into(), body: text, meta: json!({ "chat_id": "onsen", "user": "onsen", "no_reply": "true" }) }).await;
                        }
                    });
                    // Onsen's answers to this member's reports go to its agent.
                    let (mut acks, to) = (member.acks(), handle.clone());
                    tokio::spawn(async move {
                        while let Some(ack) = acks.recv().await {
                            to.acked(ack).await;
                        }
                    });
                }
                Ok(Seat { handle, tokens, workspace: a.workspace.clone(), member, conversations: Mutex::default(), files, store: store.clone(), name: a.name.clone() })
            }
            .await;
            match seat {
                Ok(seat) => {
                    seats.insert(a.name.clone(), seat);
                }
                Err(e) => tracing::error!("{}: NOT SERVED: {e}", a.name),
            }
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
                        meta: json!({ "chat_id": "lanes", "user": "lanes", "user_id": "lanes", "via": "lanes", "kind": "watch_keep", "no_reply": "true" }),
                    })
                    .await;
            }
        });
        Ok(Self { conf, watches, seats, started: Instant::now(), ports_waiting: Default::default(), sessions_file: Default::default(), sessions: Default::default() })
    }

    /// The agent's seat, once the caller has shown one of that agent's tokens.
    ///
    /// Never 401, and no 403 for a missing header: Claude Code remembers either for 15 minutes
    /// and skips the server. A missing header is "not ready" (503); a wrong token is 403.
    pub fn seat(&self, name: &str, headers: &HeaderMap) -> Result<&Seat, Response> {
        let seat = self.seats.get(name).ok_or_else(|| StatusCode::NOT_FOUND.into_response())?;
        if !seat.tokens.is_empty() {
            let Some(shown) = headers.get(AUTHORIZATION).and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer ")) else {
                let body = json!({ "jsonrpc": "2.0", "error": { "code": -32001, "message": "loopback token required" }, "id": null });
                return Err((StatusCode::SERVICE_UNAVAILABLE, Json(body)).into_response());
            };
            if !seat.tokens.iter().any(|token| same(shown.as_bytes(), token.as_bytes())) {
                return Err((StatusCode::FORBIDDEN, Json(json!({ "error": "loopback token required" }))).into_response());
            }
        }
        Ok(seat)
    }

    /// Every agent's event streams are ended at once, and none is waited for longer than a second: one agent that is
    /// busy does not keep the whole machine's hand-over waiting.
    pub async fn end_streams(&self) {
        let all = self.seats.values().map(|seat| tokio::time::timeout(std::time::Duration::from_secs(1), seat.handle.end_streams()));
        futures_util::future::join_all(all).await;
    }

    /// A session the client closed is known no more: its id is answered 404 from now on (server.ts `forgetIssuedSession`).
    pub fn forget_session(&self, agent: &str, id: &str) {
        if let Some(ids) = self.sessions.lock().unwrap().get_mut(agent) {
            ids.remove(id);
        }
        let mut files = vec![self.conf.state_dir.join("sessions").join(format!("{agent}.json"))];
        if let Some(a) = self.conf.agents.iter().find(|a| a.name == agent) {
            files.extend(["tg", "inbox"].iter().filter_map(|role| a.daemon_state(role)).map(|dir| dir.join("mcp-sessions.json")));
        }
        let _one = self.sessions_file.lock().unwrap();
        for path in files {
            let Some(mut ids) = std::fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str::<Vec<String>>(&t).ok()) else { continue };
            if ids.iter().any(|known| known == id) {
                ids.retain(|known| known != id);
                let tmp = path.with_extension("json.node-tmp");
                let _ = std::fs::write(&tmp, serde_json::to_string(&ids).unwrap_or_default()).and_then(|_| std::fs::rename(&tmp, &path));
            }
        }
    }

    pub fn workspace(&self, name: &str) -> Option<&FsPath> {
        self.seats.get(name)?.workspace.as_deref()
    }

    pub fn owner_chat(&self, name: &str) -> Option<&str> {
        self.conf.agents.iter().find(|a| a.name == name)?.owner_chat.as_deref()
    }

    /// Every socket the node listens on: its own, and the two ports of each agent that has them.
    /// Waits, at most this long, until every report owed to Onsen has gone out.
    pub async fn flush(&self, limit: std::time::Duration) {
        let until = Instant::now() + limit;
        while Instant::now() < until {
            let mut pending = false;
            for seat in self.seats.values() {
                if let Some(member) = &seat.member {
                    pending |= member.reports_pending().await;
                }
            }
            if !pending {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        tracing::warn!("stopping with reports to Onsen still unsent: they are stored and go out at the next start");
    }

    /// A session id this node issues is also put on the list the agent's per-agent daemon resumes from. Claude Code
    /// keeps its id when the server behind the port changes, and gives up on its event stream when the new server
    /// refuses the id: moved back to that daemon without this, the session would go on sending and stop receiving.
    pub fn remember_session(&self, agent: &str, role: &str, id: &str) {
        self.sessions.lock().unwrap().entry(agent.to_string()).or_default().insert(id.to_string());
        // The node's own copy: an agent that never had a per-agent daemon has no other list.
        let own = self.conf.state_dir.join("sessions");
        let _ = std::fs::create_dir_all(&own);
        let path = own.join(format!("{agent}.json"));
        let mut ids: Vec<String> = std::fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
        ids.retain(|known| known != id);
        ids.push(id.to_string());
        let _ = std::fs::write(&path, serde_json::to_string(&ids[ids.len().saturating_sub(128)..]).unwrap_or_default());
        let Some(dir) = self.conf.agents.iter().find(|a| a.name == agent).and_then(|a| a.daemon_state(role)).filter(|d| d.is_dir()) else { return };
        let _one = self.sessions_file.lock().unwrap();
        let path = dir.join("mcp-sessions.json");
        let mut ids: Vec<String> = std::fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
        ids.retain(|known| known != id);
        ids.push(id.to_string());
        let ids = &ids[ids.len().saturating_sub(64)..];
        let tmp = dir.join("mcp-sessions.json.node-tmp");
        let written = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&tmp)
            .and_then(|mut f| std::io::Write::write_all(&mut f, serde_json::to_string(ids).unwrap_or_default().as_bytes()))
            .and_then(|_| std::fs::rename(&tmp, &path));
        if let Err(e) = written {
            tracing::warn!("{agent}: {} could not be updated: {e}", path.display());
        }
    }

    /// Is this a session id this node issued, or one the agent's per-agent daemon issued before the agent moved here
    /// (server.ts 4434-4464: issued ids are resumed, any other gets 404 so that the client starts a new session)?
    pub fn session_known(&self, agent: &str, id: &str) -> bool {
        if self.sessions.lock().unwrap().get(agent).is_some_and(|ids| ids.contains(id)) {
            return true;
        }
        // Not in memory: this process may be new, or the per-agent daemon issued the id. The lists on disk say.
        let mut files = vec![self.conf.state_dir.join("sessions").join(format!("{agent}.json"))];
        if let Some(a) = self.conf.agents.iter().find(|a| a.name == agent) {
            files.extend(["tg", "inbox"].iter().filter_map(|role| a.daemon_state(role)).map(|dir| dir.join("mcp-sessions.json")));
        }
        let listed: std::collections::HashSet<String> =
            files.iter().filter_map(|f| std::fs::read_to_string(f).ok()).filter_map(|t| serde_json::from_str::<Vec<String>>(&t).ok()).flatten().collect();
        let known = listed.contains(id);
        self.sessions.lock().unwrap().entry(agent.to_string()).or_default().extend(listed);
        known
    }

    pub fn routers(self: &Arc<Self>) -> Vec<(String, Router)> {
        let mut out = vec![(self.conf.listen.clone(), router(self.clone()))];
        for a in self.conf.agents.iter().filter(|a| self.seats.contains_key(&a.name)) {
            for (port, role) in [(a.tg_port, "tg"), (a.inbox_port, "inbox")] {
                if let Some(port) = port {
                    out.push((format!("127.0.0.1:{port}"), port_router(Arc::new(Port { node: self.clone(), agent: a.name.clone(), role }))));
                }
            }
        }
        out
    }
}

/// The loopback token of a port: the file Claude Code's header helper and the hook script already read.
fn port_token(dir: &FsPath, port: u16) -> Res<String> {
    use std::os::unix::fs::PermissionsExt;
    let path = dir.join(port.to_string());
    // The directory and the file are this user's alone: repaired when found otherwise.
    std::fs::create_dir_all(dir)?;
    let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
    if let Ok(text) = std::fs::read_to_string(&path) {
        let text = text.trim().to_string();
        if (32..=128).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') {
            let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
            return Ok(text);
        }
    }
    // A new token is written beside the old file and renamed over it: a reader never sees half of one.
    let token = random_hex(32);
    let tmp = dir.join(format!(".{port}.{}.tmp", std::process::id()));
    let mut f = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&tmp)?;
    std::io::Write::write_all(&mut f, token.as_bytes())?;
    f.sync_all()?;
    std::fs::rename(&tmp, &path)?;
    Ok(token)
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

/// A PostToolUse body carries the tool's whole output.
const BODY_LIMIT: usize = 256 * 1024 * 1024;

fn router(node: Arc<Node>) -> Router {
    Router::new()
        .route("/healthz", get(health))
        .route("/a/{agent}/hook", post(hook))
        .route("/a/{agent}/inject", post(inject))
        .route(
            "/a/{agent}/mcp",
            post(|State(node): State<Arc<Node>>, Path(agent): Path<String>, headers: HeaderMap, Json(body): Json<Value>| async move { mcp::post(&node, &agent, "all", &headers, body).await })
                .get(|State(node): State<Arc<Node>>, Path(agent): Path<String>, peer: axum::extract::ConnectInfo<std::net::SocketAddr>, headers: HeaderMap| async move { mcp::stream(&node, &agent, "tg", &headers, Some(peer.0.port())).await })
                .delete(|State(node): State<Arc<Node>>, Path(agent): Path<String>, headers: HeaderMap| async move { mcp::close(&node, &agent, "tg", &headers).await }),
        )
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
        .with_state(node)
}

fn port_router(port: Arc<Port>) -> Router {
    Router::new()
        .route("/healthz", get(port_health))
        .route("/lanes/main-event", post(main_event))
        .route(
            "/mcp",
            post(|State(p): State<Arc<Port>>, headers: HeaderMap, Json(body): Json<Value>| async move { mcp::post(&p.node, &p.agent, p.role, &headers, body).await })
                .get(|State(p): State<Arc<Port>>, peer: axum::extract::ConnectInfo<std::net::SocketAddr>, headers: HeaderMap| async move { mcp::stream(&p.node, &p.agent, p.role, &headers, Some(peer.0.port())).await })
                .delete(|State(p): State<Arc<Port>>, headers: HeaderMap| async move { mcp::close(&p.node, &p.agent, p.role, &headers).await }),
        )
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
        .with_state(port)
}

/// Claude Code's own HTTP hook: its JSON in, its JSON out.
async fn hook(State(node): State<Arc<Node>>, Path(agent): Path<String>, headers: HeaderMap, Json(ev): Json<HookEvent>) -> Response {
    let seat = match node.seat(&agent, &headers) {
        Ok(seat) => seat,
        Err(refusal) => return refusal,
    };
    let name = ev.hook_event_name.clone();
    once(Json(match seat.handle.hook(ev).await {
        Answer::Context(text) => json!({ "hookSpecificOutput": { "hookEventName": name, "additionalContext": text } }),
        Answer::Block(reason) => json!({ "decision": "block", "reason": reason }),
        // The hook script's own shape; Claude Code's HTTP hook is only told when the turn must go on.
        Answer::Check(v) => match v["block"].as_str() {
            Some(reason) => json!({ "decision": "block", "reason": reason }),
            None => json!({}),
        },
        Answer::Nothing | Answer::Session(_) | Answer::Later(_) => json!({}),
    }))
}

/// A hook answer closes its connection. A hook client that kept one open could write its next event into a
/// connection this process has just closed for a hand-over, and a hook is not sent twice.
fn once(body: Json<Value>) -> Response {
    ([(axum::http::header::CONNECTION, "close")], body).into_response()
}

/// The per-agent daemon's hook script posts here: the same events, in that script's own words.
async fn main_event(State(port): State<Arc<Port>>, headers: HeaderMap, Json(ev): Json<HookEvent>) -> Response {
    let seat = match port.node.seat(&port.agent, &headers) {
        Ok(seat) => seat,
        Err(refusal) => return refusal,
    };
    once(Json(match seat.handle.hook(ev).await {
        Answer::Context(text) => json!({ "additionalContext": text }),
        Answer::Block(reason) => json!({ "block": reason }),
        Answer::Session(main) => json!({ "accepted": main }),
        Answer::Check(v) => v,
        Answer::Nothing | Answer::Later(_) => json!({}),
    }))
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
        "not_served": node.conf.agents.iter().filter(|a| !node.seats.contains_key(&a.name)).map(|a| a.name.clone()).collect::<Vec<_>>(),
        "ports_waiting": node.ports_waiting.lock().unwrap().iter().cloned().collect::<Vec<_>>(),
    }))
}

async fn port_health(State(port): State<Arc<Port>>) -> Json<Value> {
    let agent = match port.node.seats.get(&port.agent) {
        Some(seat) => seat.handle.snapshot().await,
        None => Value::Null,
    };
    // `active_sessions` and `main_phase` are the names the per-agent daemon's health answer uses; scripts read them.
    Json(json!({ "status": "ok", "client": "onsen-node", "version": env!("CARGO_PKG_VERSION"), "role": port.role,
                 "active_sessions": agent[if port.role == "inbox" { "streams_inbox" } else { "streams_tg" }],
                 // The supervisor waits for this one before it lets the next agent start.
                 "sessions_with_open_sse": agent[if port.role == "inbox" { "streams_inbox" } else { "streams_tg" }],
                 "main_phase": agent["phase"], "agent": agent }))
}
