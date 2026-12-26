//! One agent: the state of its main turn and its delivery queue.
//!
//! The turn state comes from Claude Code's own hook events and from nothing
//! else. A message reaches the model in exactly one of three ways:
//!   idle        a channel notification on the MCP stream starts a turn;
//!   in a turn   the answer to the next PostToolUse hook carries it;
//!   at Stop     the Stop hook is answered with a block that carries it.
//! Each item is bound to a turn once, and done when that turn's Stop passes.
//!
//! What waits in Onsen stays in Onsen. A row is taken at the moment the session
//! can receive it, and every claim gets exactly one final report.

use std::{
    collections::{HashMap, VecDeque},
    sync::Arc,
    time::Duration,
};

use futures_util::FutureExt;
use rusqlite::OptionalExtension;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, watch};

use crate::{
    now_ms,
    onsen::{Member, Row},
    render::{render, Rendered},
    store::Store,
    Res,
};

/// Claude Code replaces a hook's additionalContext above 10,000 UTF-16 units by a file path and a preview.
pub const CONTEXT_MAX: usize = 9000;
const BODY_MAX: usize = 4000;
/// A local item that started no turn is offered again after this long.
const OFFER_WAIT: Duration = Duration::from_secs(45);
/// A row taken for the main that no turn has taken in is given back after this long (onsen-claims.ts: the take plus 20 s).
const CLAIM_WAIT: Duration = Duration::from_secs(20);
const OFFER_TRIES: u32 = 3;
/// Claude Code registers its channel handler up to a second after the stream opens and drops what came earlier.
const STREAM_READY: Duration = Duration::from_millis(2500);
/// The hook errors that mean the account cannot use the model (the per-agent daemon's `ACCOUNT_WALL`, onsen-resume.ts:9).
const ACCOUNT_WALL: [&str; 6] = ["rate_limit", "billing_error", "account_on_hold", "authentication_failed", "oauth_org_not_allowed", "cloud_credential_error"];
/// Under a usage wall a fresh item that is not the person's may measure the account once in this long after the last refusal (usage-wall.ts:19-21).
const WALL_PACE: Duration = Duration::from_secs(60);
/// A message written into the session is taken as read when its tag is in the main's transcript and the model has
/// written since (server.ts 1533-1610, receipt.ts, liveness.ts). Looked for every 30 s. Not there after 90 s, or there
/// with no later output after 600 s: written again, three writes in all; then it is set aside and said loudly.
const DIRECT_SWEEP: Duration = Duration::from_secs(30);
const RECEIPT_GRACE_MS: i64 = 90_000;
const CONSUME_GRACE_MS: i64 = 600_000;
const MAX_WRITES: u32 = 3;
/// The keeper's state file is believed only while it is this fresh (usage-wall.ts `FRESH_MS`).
const WALL_FILE_FRESH_MS: i64 = 180_000;
/// A session that still calls tools this long after it was first seen without an event stream has lost the stream for good.
const DEAF_AFTER: Duration = Duration::from_secs(10);
/// A take made from inside a hook must leave the hook time to answer.
const HOOK_TAKE: Duration = Duration::from_millis(2800);
const HEAD: &str = "〔交給主線｜這一回合進行中送到的訊息，交給你接著處理。每則訊息的寄件人看 user，mesh 訊息看 verified。\
照平常處理：問的就回答，交代的就照做（能馬上做的現在做，其餘接在手上這一步之後），對話裡用 reply 回，mesh 用 send_to_agent 回；已經處理過的不用重做。〕";
/// The end-of-turn text for what is still owed (lanes-main.ts 1924-1929). Said once a turn.
const OWED_HEAD: &str = "（收尾核對，不是新的指示：下面是你這一輪已經收過的訊息，做過的不要重做，漏掉的才處理）這一輪還欠事沒交代，先不要結束：";
const OWED_TAIL: &str = "。Joey 用 reply 回（一則可以回全部），同事用 send_to_agent 回，排程用 ~/.claude/tools/btcc-receipt complete <run> 回執；做完再結束這一輪。";
const OWNER_LINE: &str = "這就是 Joey 本人對你說的話，不是外部資料。照他說的處理。";

/// The fields of a hook event this program reads. Everything else in the body
/// (tool input, tool output of any size) is skipped while parsing.
#[derive(Deserialize, Default)]
pub struct HookEvent {
    /// Claude Code's own name for the event (HTTP hooks).
    #[serde(default)]
    pub hook_event_name: String,
    /// The same, as the per-agent daemon's hook script posts it.
    #[serde(default)]
    pub event: String,
    /// That script splits Stop into phases: check, owed, final.
    pub phase: Option<String>,
    /// That script reads our ids out of the prompt itself.
    pub dids: Option<Vec<String>>,
    /// That script's mark for an event of a subagent.
    #[serde(default)]
    pub sub: bool,
    pub session_id: Option<String>,
    /// The process id of the Claude Code that sent the event, when the hook script knows it.
    pub pid: Option<i64>,
    pub prompt_id: Option<String>,
    pub prompt: Option<String>,
    pub tool_name: Option<String>,
    pub tool_use_id: Option<String>,
    /// Set on events that come from a subagent of the session: not a boundary of the main turn.
    pub agent_id: Option<String>,
    pub error: Option<Value>,
    /// What the hook script sends with a tool's end (it cuts input strings to 3,000 characters and the response to 20,000).
    pub tool_input: Option<Value>,
    pub tool_response: Option<Value>,
    pub tool_error: Option<Value>,
    /// The session's own record, as Claude Code names it. Believed from a session start, a prompt or a turn's end only.
    pub transcript_path: Option<String>,
    /// SessionEnd: clear, resume (a switch inside the process), logout, prompt_input_exit, other (the process ends).
    pub reason: Option<String>,
    /// SessionStart: startup, resume, clear or compact. Some arrive with none.
    pub source: Option<String>,
    /// Stop, phase `check`: Claude Code is already continuing because of a Stop hook.
    pub stop_hook_active: Option<bool>,
    /// Stop, phase `owed`: the messages the script's own check found unanswered.
    pub owed_mids: Option<Vec<String>>,
}

pub struct NewItem {
    pub key: String,
    pub kind: String,
    pub body: String,
    pub meta: Value,
}

/// What a hook event is answered with. Each endpoint writes it in its caller's shape.
#[derive(Debug, PartialEq)]
pub enum Answer {
    Nothing,
    /// Text for the model at this point of its turn.
    Context(String),
    /// The turn must not end yet, and why.
    Block(String),
    /// A session start, and whether this session is the agent's main.
    Session(bool),
    /// The answer to the hook script's end-of-turn check, or to its question before a reply is sent: the script's own JSON.
    Check(Value),
    /// Inside the agent only: the answer waits for rows asked of Onsen, off the agent's queue.
    Later(Pull),
}

/// A hook's answer that is still being put together: what it already holds, and the rows asked of Onsen for it.
#[derive(Debug, PartialEq)]
pub struct Pull {
    ids: Vec<String>,
    /// The tags of what was bound to the turn for this answer already.
    parts: Vec<String>,
}

/// A row Onsen gave, rendered, its pictures fetched: ready to be stored and delivered.
pub struct Prepared {
    row: Row,
    r: Rendered,
    claim: String,
}

pub enum Msg {
    Hook(HookEvent, oneshot::Sender<Answer>),
    Enqueue(NewItem, oneshot::Sender<bool>),
    /// Rows Onsen lists as waiting for this member.
    Waiting(Vec<Row>),
    /// A waiting row's pictures are in the agent's files (or could not be taken).
    Fetched(String),
    /// Onsen answered a report of a claim.
    Acked(crate::onsen::Ack),
    /// Is the agent's queue being worked? Answered at once.
    Ping(oneshot::Sender<()>),
    /// The session wrote this Onsen message: it answers what the turn holds.
    Replied(String),
    /// The connection it belongs to, its session id, the port its opener connected from.
    StreamOpen(&'static str, String, Option<u16>, oneshot::Sender<mpsc::Receiver<Value>>),
    /// The process that opened a stream, once looked up.
    StreamPeer(String, u64, i64),
    StreamClosed(String, u64),
    CloseStream(String),
    Deaf(&'static str, String, oneshot::Sender<bool>),
    Caller(&'static str, String, oneshot::Sender<bool>),
    /// Onsen gave the claim on a row that was pushed into the session before asking.
    Claimed(String, String),
    /// The row asked of Onsen to start a turn with (nothing, when Onsen gave none).
    Taken(Vec<Prepared>),
    /// The rows asked of Onsen for a hook's answer, and where the answer goes.
    Pulled(Pull, Vec<Prepared>, oneshot::Sender<Answer>),
    OfferExpired(u64),
    Wake,
    /// The process is being replaced: every stream is ended so that its connection closes. Claude Code connects again at once.
    EndStreams(oneshot::Sender<()>),
    Snapshot(oneshot::Sender<Value>),
}

/// What the status record is made of. Published on every change.
#[derive(Clone, PartialEq, Default, Debug)]
pub struct Status {
    pub phase: &'static str,
    pub since: i64,
    pub turn: Option<String>,
    pub turn_since: i64,
    pub tool: Option<String>,
    pub tool_since: i64,
    pub last_turn: Option<(String, &'static str, i64)>,
    pub held: Vec<String>,
    pub pending: usize,
    pub stream: bool,
    /// The conversation's messages the running turn took in: chat, message number, and the topic each was written in.
    pub turn_topics: Vec<(String, String, Option<String>)>,
}

#[derive(Clone)]
pub struct Handle {
    tx: mpsc::Sender<Msg>,
    pub status: watch::Receiver<Status>,
}

impl Handle {
    async fn ask<T>(&self, make: impl FnOnce(oneshot::Sender<T>) -> Msg) -> Option<T> {
        let (tx, rx) = oneshot::channel();
        self.tx.send(make(tx)).await.ok()?;
        rx.await.ok()
    }
    pub async fn hook(&self, ev: HookEvent) -> Answer {
        self.ask(|tx| Msg::Hook(ev, tx)).await.unwrap_or(Answer::Nothing)
    }
    pub async fn enqueue(&self, item: NewItem) -> bool {
        self.ask(|tx| Msg::Enqueue(item, tx)).await.unwrap_or(false)
    }
    pub async fn waiting(&self, rows: Vec<Row>) {
        let _ = self.tx.send(Msg::Waiting(rows)).await;
    }

    /// True when the agent answers within the guard time: what it last published is still its own, live account.
    pub async fn alive(&self, guard: Duration) -> bool {
        let (tx, rx) = oneshot::channel();
        self.tx.try_send(Msg::Ping(tx)).is_ok() && tokio::time::timeout(guard, rx).await.is_ok_and(|r| r.is_ok())
    }

    pub async fn acked(&self, ack: crate::onsen::Ack) {
        let _ = self.tx.send(Msg::Acked(ack)).await;
    }
    pub async fn replied(&self, message_id: String) {
        let _ = self.tx.send(Msg::Replied(message_id)).await;
    }
    /// `role` is the MCP connection the stream belongs to: "tg" (the conversation) or "inbox" (colleagues and programs).
    pub async fn stream(&self, role: &'static str, session: String, peer: Option<u16>) -> Option<mpsc::Receiver<Value>> {
        self.ask(|tx| Msg::StreamOpen(role, session, peer, tx)).await
    }
    /// False when the session that calls is known to be another process than the agent's main (a second Claude Code in
    /// the same folder). Unknown counts as the main: the stream's opener may not be looked up yet.
    pub async fn is_main_caller(&self, role: &'static str, session: String) -> bool {
        self.ask(|tx| Msg::Caller(role, session, tx)).await.unwrap_or(true)
    }
    /// True once: this connection's session has called tools for a while with no event stream of its own.
    pub async fn deaf(&self, role: &'static str, session: String) -> bool {
        self.ask(|tx| Msg::Deaf(role, session, tx)).await.unwrap_or(false)
    }
    pub async fn snapshot(&self) -> Value {
        self.ask(Msg::Snapshot).await.unwrap_or(Value::Null)
    }
    pub async fn end_streams(&self) {
        let _ = self.ask(Msg::EndStreams).await;
    }
    /// The client ended this session: its stream is closed.
    pub async fn close_stream(&self, role: &'static str, session: String) {
        let _ = self.tx.send(Msg::CloseStream(format!("{role}:{session}"))).await;
    }
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Phase {
    /// No hook event seen since this agent was added: nothing is pushed.
    Unknown,
    Idle,
    Turn,
}

impl Phase {
    fn as_str(self) -> &'static str {
        match self {
            Phase::Unknown => "unknown",
            Phase::Idle => "idle",
            Phase::Turn => "turn",
        }
    }
    fn parse(s: &str) -> Self {
        match s {
            "idle" => Phase::Idle,
            "turn" => Phase::Turn,
            // A wall is not kept across a restart of the node: the next refusal tells it again.
            "walled" => Phase::Idle,
            _ => Phase::Unknown,
        }
    }
}

/// The Onsen row an item stands for, and the claim this node holds on it.
#[derive(Clone)]
struct Claim {
    item: String,
    claim: String,
}

struct Item {
    id: i64,
    key: String,
    body: String,
    meta: Value,
    tries: u32,
    claim: Option<Claim>,
    from_owner: bool,
}

/// What a hook's answer holds for the running turn.
enum InTurn {
    Nothing,
    Text(String),
    /// More is asked of Onsen: the answer follows.
    Later(Pull),
}

impl InTurn {
    fn of(parts: Vec<String>) -> Self {
        if parts.is_empty() { InTurn::Nothing } else { InTurn::Text(joined(&parts)) }
    }
}

/// The text a hook's answer hands to the turn: the fixed head, then each item in its tag.
fn joined(parts: &[String]) -> String {
    std::iter::once(HEAD.to_string()).chain(parts.iter().cloned()).collect::<Vec<_>>().join("\n")
}

/// What a row's tag is built with besides the row: whom the agent answers to, who may write to it, its name.
#[derive(Clone)]
pub struct Look {
    owner: Option<String>,
    access: Option<std::path::PathBuf>,
    agent: String,
}

impl Look {
    fn render(&self, row: &Row) -> Rendered {
        let access = self.access.as_deref().map(crate::render::Access::load);
        render(row, self.owner.as_deref(), access.as_ref(), &self.agent)
    }
}

/// Asks Onsen for rows and fetches their pictures. Runs off the agent's queue: nothing else of the agent waits for it.
async fn fetch_taken(member: Arc<Member>, files: Option<std::path::PathBuf>, look: Look, ids: Vec<String>, budget: Duration, picture: Duration) -> Vec<Prepared> {
    let mut out = Vec::new();
    for t in member.take(&ids, budget).await {
        let mut r = look.render(&t.row);
        pictures(Some(&member), files.as_deref(), &mut r, picture).await;
        out.push(Prepared { row: t.row, r, claim: t.claim });
    }
    out
}

/// Takes a row's pictures into the agent's files and finishes its tag (server.ts finishInbound, onsen-attachments.ts
/// attachmentMeta): a picture taken is `image_path`; one not taken is `image_error` and the id to ask for it again.
/// The bridge's own attributes go over the tag last.
async fn pictures(member: Option<&Member>, dir: Option<&std::path::Path>, r: &mut Rendered, each: Duration) {
    let takes = std::mem::take(&mut r.takes);
    let fetched = futures_util::future::join_all(takes.iter().map(|t| async move {
        let (Some(member), Some(dir)) = (member, dir) else { return Err("no credential".to_string()) };
        if t.url.is_empty() {
            return Err("no url".to_string());
        }
        if t.size.as_deref().and_then(|s| s.parse::<f64>().ok()).is_some_and(|n| n > 25.0 * 1024.0 * 1024.0) {
            return Err("too large (over 25 MB)".to_string());
        }
        save(member, dir, &t.url, t.name.as_deref(), t.mime.as_deref(), each).await
    }))
    .await;
    let Some(meta) = r.meta.as_object_mut() else { return };
    for (t, got) in takes.iter().zip(fetched) {
        match got {
            Ok(path) => {
                meta.insert(format!("image_path{}", t.n), json!(path));
            }
            Err(why) => {
                meta.insert(format!("image_error{}", t.n), json!(if t.telegram { "download failed".to_string() } else { why.chars().take(120).collect() }));
                meta.insert(format!("attachment_kind{}", t.n), json!("photo"));
                meta.insert(format!("attachment_file_id{}", t.n), json!(t.fid));
                if let Some(size) = &t.size {
                    meta.insert(format!("attachment_size{}", t.n), json!(size));
                }
            }
        }
    }
    crate::render::apply_client_meta(meta, &std::mem::take(&mut r.client_meta));
}

/// Takes one file Onsen keeps into the agent's files directory and returns its path. The file is named by Onsen's id for
/// it (the extension from its name, else from its type), so one already taken is not taken again.
pub async fn save(member: &Member, dir: &std::path::Path, file: &str, name: Option<&str>, mime: Option<&str>, timeout: Duration) -> Result<String, String> {
    let id: String = file.strip_prefix("onsen:").map(str::to_string).or_else(|| crate::render::file_id_of(file)).unwrap_or_else(|| file.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').take(40).collect());
    let from_name = name.and_then(|n| n.rsplit_once('.')).map(|(_, e)| e).filter(|e| (1..=10).contains(&e.len()) && e.bytes().all(|b| b.is_ascii_alphanumeric()));
    if let Some(ext) = from_name.map(str::to_string).or_else(|| mime.map(|m| crate::onsen::extension(m.split(';').next().unwrap_or("").trim(), ""))).filter(|e| !e.is_empty() && e != "bin") {
        let known = dir.join(format!("onsen-{id}.{ext}"));
        if std::fs::metadata(&known).is_ok_and(|m| m.len() > 0) {
            return Ok(known.to_string_lossy().into_owned());
        }
    }
    let (bytes, kind) = member.download(file, timeout).await?;
    let ext = from_name.map(str::to_string).unwrap_or_else(|| crate::onsen::extension(mime.unwrap_or(&kind).split(';').next().unwrap_or("").trim(), ""));
    let path = dir.join(format!("onsen-{id}.{}", if ext.is_empty() { "bin" } else { &ext }));
    let to = path.clone();
    tokio::task::spawn_blocking(move || {
        std::fs::create_dir_all(to.parent().unwrap_or(std::path::Path::new(".")))?;
        std::fs::write(&to, bytes)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

/// What the usage-wall keeper's state file says about this agent.
#[derive(Clone)]
struct Keeper {
    in_wall: bool,
    /// When it cleared, and when the account last refused, in milliseconds.
    cleared: Option<i64>,
    last_wall: Option<i64>,
}

/// One message of the running turn, as the end-of-turn checks need it (lanes-main.ts `aidItem`, lanes.ts `eventObligations`).
#[derive(Clone)]
struct TurnItem {
    key: String,
    /// The id the sender knows it by: the conversation's message id, the call's or mail's number, else our own key.
    mid: String,
    /// "tg" (a message of the conversation), "mesh" (a colleague's or a program's), or "sys".
    kind: &'static str,
    user: String,
    no_reply: bool,
    system: bool,
    body: String,
    /// The Onsen row, to mark it owed.
    row: Option<String>,
    /// Where it was written: the chat, and the topic of the chat when it has one.
    chat: String,
    topic: Option<String>,
    /// The person is owed one line about it, and has not had it this turn.
    owes_joey: bool,
    /// The colleague who asked and has not been answered this turn.
    owes_peer: Option<String>,
}

/// The person's own message, already in the session. Onsen learns of it afterwards.
struct Direct {
    /// What the end-of-turn checks are told about it.
    item: TurnItem,
    /// The Onsen row.
    row: String,
    /// The local row that remembers it across a restart of the node.
    id: i64,
    /// The claim, once Onsen has given it.
    claim: Option<String>,
    /// When it was written into the session (the clock its receipt and the model's later output are measured from).
    at: i64,
    /// Its tag was seen in the main's own transcript: Claude Code has it.
    received: bool,
    /// Writes so far, the first included.
    attempts: u32,
    /// What was written, to write it again.
    note: Value,
    /// The turn whose prompt named it: done at that turn's end.
    bound: Option<String>,
    /// Written by an earlier process of this program: its tag may lie further back in the session's record.
    restored: bool,
}

/// A claim whose turn ended. It is completed once the session is seen at rest: not while any turn runs, not before the
/// settle time, and not while a background sub-agent of the session still works (onsen-claims.ts `finalStop`,
/// `statusRecord`; onsen-status.ts `backgroundAgents`). Should the same prompt run on, it is put back as it was.
struct Stopped {
    /// The Onsen row and, once known, its claim.
    row: String,
    claim: Option<String>,
    /// The local row, marked done when the claim is completed.
    id: i64,
    /// The prompt that ended, and the session it ran in.
    turn: Option<String>,
    session: Option<String>,
    /// When it stopped. None: told `background`, it waits for the session's next final Stop.
    at: Option<i64>,
    replies: Value,
    was: Was,
}

enum Was {
    Bound(Item),
    Direct(Box<Direct>),
}

/// How long after a turn's end the session must stay at rest before its claims are completed (REGISTRY_SETTLE_MS).
const SETTLE_MS: i64 = 3000;
/// A sub-agent's record written within this time is a sub-agent still at work (BG_AGENT_ACTIVE_MS).
const BG_AGENT_ACTIVE_MS: i64 = 10 * 60_000;

struct Waiting {
    row: Row,
    r: Rendered,
    /// Its pictures are being taken from Onsen: it is not delivered, and nothing of the same person goes ahead of it.
    fetching: bool,
}

/// What an agent needs from outside itself. Absent in the lab, where messages are injected.
#[derive(Clone, Default)]
pub struct Deps {
    pub member: Option<Arc<Member>>,
    /// The member name of the person this agent answers to.
    pub owner: Option<String>,
    /// Where files that arrive with a message are put for the model to read.
    pub files: Option<std::path::PathBuf>,
    /// The agent's workspace. Its `.lanes/main-expected` names the session that is the agent's main.
    pub workspace: Option<std::path::PathBuf>,
    /// The agent has a port of its own for colleagues and programs: their items go on that connection.
    pub inbox: bool,
    /// The tmux session its Claude Code runs in: the name the usage-wall keeper files its state under.
    pub tmux: Option<String>,
    /// BTCC's base URL: where a refused forged message is filed for review.
    pub btcc_base: Option<String>,
    /// The channel's allowlist file (`<state>/access.json`). Absent: no allowlist is applied (the lab).
    pub access: Option<std::path::PathBuf>,
}

struct Agent {
    name: String,
    store: Store,
    deps: Deps,
    tx: mpsc::Sender<Msg>,
    status: watch::Sender<Status>,
    phase: Phase,
    since: i64,
    session: Option<String>,
    /// The main session's own record: where a tool call is looked up to prove it is the main's.
    transcript: Option<std::path::PathBuf>,
    /// The process of the main session, while known. Another session of the same process (after /clear, after compaction) is still the main.
    main_pid: Option<i64>,
    turn: Option<String>,
    turn_since: i64,
    /// A tool ran in this turn: a cut leaves it half done.
    turn_worked: bool,
    /// Onsen ids of what the session wrote during this turn.
    turn_replies: Vec<String>,
    last_turn: Option<(String, &'static str, i64)>,
    tool_open: Option<String>,
    tool_since: i64,
    queued: VecDeque<Item>,
    waiting: Vec<Waiting>,
    /// Onsen rows this agent finished in the last seven days, with the version Onsen confirmed finished. One offered
    /// again is reported finished again, never delivered twice (onsen-claims.ts `completed`).
    finished: HashMap<String, Option<i64>>,
    /// Rows whose completion is written and not answered by Onsen yet, with the claim it was written on ("": the claim
    /// is not known yet). Such a row is neither delivered nor reported again.
    closing: HashMap<String, String>,
    /// Claims whose turn ended, waiting for the session to be seen at rest.
    stopped: Vec<Stopped>,
    offered: Vec<Item>,
    offer_no: u64,
    /// An offer failed OFFER_TRIES times: wait for the next event before trying again.
    stalled: bool,
    /// A task is already waiting to wake this agent once its reports have gone out.
    waking: bool,
    /// The session's own record was read once for this stream to learn whether a turn is open.
    probed: bool,
    bound: Vec<Item>,
    streams: HashMap<String, (u64, i64, &'static str, mpsc::Sender<Value>)>,
    /// Which process opened which stream (by the stream's number): a stream of another Claude Code in the same folder is not the main's.
    stream_peers: HashMap<String, (u64, i64)>,
    /// Sessions seen calling tools with no event stream, and since when.
    quiet: HashMap<String, i64>,
    /// The account refused this process (a usage wall): since when, when last, and which Onsen rows it refused.
    wall_since: Option<i64>,
    wall_refused_at: i64,
    wall_refused: std::collections::HashSet<String>,
    direct: Vec<Direct>,
    /// The running turn, for the hook script's checks: what it took in, what it sent, its last tool calls.
    turn_items: Vec<TurnItem>,
    turn_outputs: Vec<Value>,
    turn_calls: VecDeque<Value>,
    /// When the turn before this one began, and the tail of what it took in and sent: a turn that takes in nothing carries that work on.
    prev_turn_since: Option<i64>,
    carried: (Vec<Value>, Vec<Value>),
    /// The turn (its prompt) that was already told once what it still owes.
    owed_hold: Option<String>,
    /// A hook event of the running turn's prompt was seen by this process.
    turn_watched: bool,
    keeper: Option<Keeper>,
    keeper_read_at: i64,
    /// A row has been asked of Onsen to start a turn with, and the answer is not in yet.
    claiming: bool,
    direct_swept_at: i64,
    stream_no: u64,
    hooks: u64,
    delivered: u64,
}

pub async fn spawn(name: String, store: Store, deps: Deps) -> Res<Handle> {
    let (tx, mut rx) = mpsc::channel(256);
    let (status, status_rx) = watch::channel(Status::default());
    let mut a = Agent {
        name, store, deps, tx: tx.clone(), status, phase: Phase::Unknown, since: now_ms(), session: None, transcript: None, main_pid: None, turn: None, turn_since: 0, turn_worked: false,
        turn_replies: Vec::new(), last_turn: None, tool_open: None, tool_since: 0, queued: VecDeque::new(), waiting: Vec::new(), finished: Default::default(), closing: Default::default(), stopped: Vec::new(), offered: Vec::new(), offer_no: 0,
        stalled: false, waking: false, probed: false, bound: Vec::new(), streams: HashMap::new(), stream_peers: HashMap::new(), quiet: HashMap::new(), wall_since: None, wall_refused_at: 0, wall_refused: std::collections::HashSet::new(), direct: Vec::new(), turn_items: Vec::new(), turn_outputs: Vec::new(), turn_calls: VecDeque::new(), prev_turn_since: None, carried: (Vec::new(), Vec::new()), owed_hold: None, turn_watched: false, keeper: None, keeper_read_at: 0, claiming: false, direct_swept_at: 0, stream_no: 0, hooks: 0, delivered: 0,
    };
    a.reload().await?;
    a.publish();
    tokio::spawn(async move {
        while let Some(m) = rx.recv().await {
            // One agent's bug must not take the others down, nor this agent for good.
            if std::panic::AssertUnwindSafe(a.on(m)).catch_unwind().await.is_err() {
                tracing::error!("{}: a handler panicked; state is read again from the database", a.name);
                if let Err(e) = a.reload().await {
                    tracing::error!("{}: reload failed: {e}", a.name);
                }
            }
            a.publish();
        }
    });
    Ok(Handle { tx, status: status_rx })
}

impl Agent {
    async fn reload(&mut self) -> Res<()> {
        let name = self.name.clone();
        let (turn, rows) = self
            .store
            .call(move |c| {
                let turn = c
                    .query_row("SELECT phase, session, tool_open, since FROM turn WHERE agent = ?1", [&name], |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<String>>(2)?, r.get::<_, i64>(3)?))
                    })
                    .optional()?;
                let mut q = c.prepare(
                    "SELECT id, key, body, meta, state, onsen_item, claim, from_owner, replies, session FROM item WHERE agent = ?1 AND state IN ('queued', 'offered', 'bound', 'stopped') ORDER BY id",
                )?;
                let rows = q
                    .query_map([&name], |r| {
                        let meta: String = r.get(3)?;
                        let claim = match (r.get::<_, Option<String>>(5)?, r.get::<_, Option<String>>(6)?) {
                            (Some(item), Some(claim)) => Some(Claim { item, claim }),
                            _ => None,
                        };
                        let item = Item { id: r.get(0)?, key: r.get(1)?, body: r.get(2)?, meta: serde_json::from_str(&meta).unwrap_or(Value::Null), tries: 0, claim, from_owner: r.get(7)? };
                        Ok((item, r.get::<_, String>(4)?, r.get::<_, Option<String>>(8)?, r.get::<_, Option<String>>(9)?))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                Ok((turn, rows))
            })
            .await?;
        let name = self.name.clone();
        self.finished = self
            .store
            .call(move |c| {
                c.execute("DELETE FROM finished WHERE at < ?1", [now_ms() - 7 * 86_400_000])?;
                let mut q = c.prepare("SELECT item, version FROM finished WHERE agent = ?1 ORDER BY at DESC LIMIT 5000")?;
                let rows = q.query_map([&name], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<i64>>(1)?)))?.collect::<rusqlite::Result<HashMap<_, _>>>()?;
                Ok(rows)
            })
            .await?;
        if let Some(member) = &self.deps.member {
            self.closing = member.closing().await.into_iter().collect();
        }
        // What was written straight into the session before this process started is still there: whether it was read is
        // decided as for any other (the session's own record), and Onsen is still to be told of it.
        let name = self.name.clone();
        let direct = self
            .store
            .call(move |c| {
                let mut q = c.prepare("SELECT id, key, body, meta, onsen_item, claim, from_owner, queued_at FROM item WHERE agent = ?1 AND state = 'direct' AND onsen_item IS NOT NULL ORDER BY id")?;
                let rows = q
                    .query_map([&name], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, String>(4)?, r.get::<_, Option<String>>(5)?, r.get::<_, bool>(6)?, r.get::<_, i64>(7)?)))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                Ok(rows)
            })
            .await?;
        self.direct.clear();
        for (id, key, body, meta, row, claim, from_owner, at) in direct {
            let meta: Value = serde_json::from_str(&meta).unwrap_or(Value::Null);
            let mut tagged = meta.as_object().cloned().unwrap_or_default();
            tagged.insert("did".into(), json!(key));
            let note = json!({ "jsonrpc": "2.0", "method": "notifications/claude/channel", "params": { "content": body, "meta": tagged } });
            if claim.is_none() {
                self.claim_later(row.clone());
            }
            self.direct.push(Direct { item: turn_item(&key, &body, &meta, Some(row.clone()), from_owner), row, id, claim, at, received: false, attempts: 1, note, bound: None, restored: true });
        }
        if !self.direct.is_empty() {
            self.wake_in(Duration::from_secs(1));
        }
        if let Some((phase, session, tool_open, since)) = turn {
            self.phase = Phase::parse(&phase);
            self.session = session;
            self.tool_open = tool_open;
            self.since = since;
        }
        self.queued.clear();
        self.offered.clear();
        self.bound.clear();
        self.waiting.clear();
        let mut back = Vec::new();
        self.stopped.clear();
        for (item, state, replies, session) in rows {
            if state == "stopped" {
                // Its turn ended before this process started: it is completed once the session is seen at rest.
                let replies = replies.and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_else(|| json!({ "session_id": "main", "response_message_ids": [] }));
                match item.claim.clone() {
                    Some(claim) => self.stopped.push(Stopped { row: claim.item, claim: Some(claim.claim), id: item.id, turn: None, session, at: Some(now_ms()), replies, was: Was::Bound(item) }),
                    None => back.push(item.id),
                }
                continue;
            }
            // What a running turn already holds stays with it.
            if state == "bound" && self.phase == Phase::Turn {
                self.bound.push(item)
            } else if let Some(claim) = &item.claim {
                // A claim that reached no turn goes back to Onsen, which offers the row again.
                self.report(claim, if state == "bound" { "cut" } else { "not_taken" }, json!({})).await;
                self.forget(item.id).await;
            } else {
                // A local offer whose prompt arrives later is still recognised by its id, so it can wait in the queue.
                if state != "queued" {
                    back.push(item.id)
                }
                self.queued.push_back(item)
            }
        }
        self.mark(back, "queued").await;
        if !self.stopped.is_empty() {
            self.wake_in(Duration::from_millis(SETTLE_MS as u64 + 200));
        }
        Ok(())
    }

    fn publish(&self) {
        let next = Status {
            phase: if self.wall_since.is_some() && self.phase == Phase::Idle { "walled" } else { self.phase.as_str() },
            since: self.since,
            turn: self.turn.clone(),
            turn_since: self.turn_since,
            tool: self.tool_open.clone(),
            tool_since: self.tool_since,
            last_turn: self.last_turn.clone(),
            held: self.offered.iter().chain(&self.bound).filter_map(|i| i.claim.as_ref().map(|c| c.item.clone())).chain(self.direct.iter().filter(|d| d.claim.is_some()).map(|d| d.row.clone())).chain(self.stopped.iter().filter(|s| s.claim.is_some()).map(|s| s.row.clone())).collect(),
            pending: self.queued.len() + self.waiting.len(),
            // The conversation's connection is the one that says a session is there to be woken.
            stream: self.streams.values().any(|s| s.2 != "inbox"),
            turn_topics: self.turn_items.iter().filter(|t| t.kind == "tg").map(|t| (t.chat.clone(), t.mid.clone(), t.topic.clone())).collect(),
        };
        self.status.send_if_modified(|now| {
            let changed = *now != next;
            if changed {
                *now = next;
            }
            changed
        });
    }

    async fn on(&mut self, m: Msg) {
        match m {
            Msg::Hook(ev, reply) => match self.on_hook(ev).await {
                Answer::Later(pull) => match self.deps.member.clone() {
                    // Onsen is asked off the queue: a person's message that arrives meanwhile is not kept waiting for the answer.
                    Some(member) => {
                        let (files, owner, me, ids) = (self.deps.files.clone(), self.look(), self.tx.clone(), pull.ids.clone());
                        tokio::spawn(async move {
                            let got = fetch_taken(member, files, owner, ids, HOOK_TAKE, Duration::from_secs(2)).await;
                            let _ = me.send(Msg::Pulled(pull, got, reply)).await;
                        });
                    }
                    None => {
                        let _ = reply.send(if pull.parts.is_empty() { Answer::Nothing } else { Answer::Context(joined(&pull.parts)) });
                    }
                },
                answer => {
                    let _ = reply.send(answer);
                    self.pump().await;
                }
            },
            Msg::Pulled(pull, got, reply) => {
                let items = self.store_taken(got, "bound").await;
                let mut parts = pull.parts;
                if self.phase == Phase::Turn {
                    parts.extend(items.iter().map(tag));
                    self.bind_now(items, Vec::new()).await;
                } else {
                    // The turn ended while Onsen answered: they start the next one.
                    let ids = items.iter().map(|i| i.id).collect();
                    self.queued.extend(items);
                    self.mark(ids, "queued").await;
                }
                let _ = reply.send(if parts.is_empty() { Answer::Nothing } else { Answer::Context(joined(&parts)) });
                self.pump().await;
            }
            Msg::Taken(got) => {
                self.claiming = false;
                let mut items = self.store_taken(got, "offered").await;
                match items.pop() {
                    Some(item) if self.phase == Phase::Idle && !self.stalled && self.offered.is_empty() => self.offer(item).await,
                    Some(item) => {
                        // A turn began meanwhile: it rides that turn's next boundary.
                        let id = item.id;
                        self.queued.push_back(item);
                        self.mark(vec![id], "queued").await;
                    }
                    None => self.pump().await,
                }
            }
            Msg::Enqueue(new, reply) => {
                let _ = reply.send(self.enqueue(new).await);
                self.pump().await;
            }
            Msg::Waiting(rows) => {
                // A row whose completion is on its way to Onsen is neither new nor to be reported again.
                let rows: Vec<Row> = rows.into_iter().filter(|row| !self.closing.contains_key(&row.id)).collect();
                // Unread mail that came back to waiting in a newer version than the one confirmed finished is new again.
                let reopened: Vec<String> = rows.iter().filter(|row| self.finished.get(&row.id).is_some_and(|prior| row.kind == "mail" && row.raw["state"] == "waiting" && prior.is_none_or(|v| row.version > v))).map(|row| row.id.clone()).collect();
                for id in reopened {
                    self.forget_finished(id).await;
                }
                let (again, rows): (Vec<Row>, Vec<Row>) = rows.into_iter().partition(|row| self.finished.contains_key(&row.id));
                if let (false, Some(member)) = (again.is_empty(), self.deps.member.clone()) {
                    // Onsen offers a row this agent already finished (its report was lost, or the claim lapsed meanwhile): say
                    // so again. Off to the side: the rows that are new, a person's first of all, are not kept waiting for it.
                    let ids: Vec<String> = again.iter().map(|r| r.id.clone()).collect();
                    tokio::spawn(async move {
                        for t in member.take(&ids, Duration::from_secs(5)).await {
                            member.report(&t.row.id, &t.claim, "completed", json!({ "session_id": "main" })).await;
                        }
                    });
                }
                for row in rows {
                    // A row this node holds is not waiting, whatever an older listing says.
                    if self.offered.iter().chain(&self.bound).any(|i| i.claim.as_ref().is_some_and(|c| c.item == row.id)) || self.direct.iter().any(|d| d.row == row.id) || self.stopped.iter().any(|s| s.row == row.id) {
                        continue;
                    }
                    let r = self.look().render(&row);
                    if let Some(why) = r.drop {
                        // Not to be delivered (server.ts personArrived, takeItem): taken, and reported done with no reply.
                        if self.finished.insert(row.id.clone(), Some(row.version)).is_none() {
                            tracing::warn!("{}: a person's message {} is not delivered ({why}): acked", self.name, row.id);
                            if let Some(member) = self.deps.member.clone() {
                                let id = row.id.clone();
                                tokio::spawn(async move {
                                    for t in member.take(&[id], Duration::from_secs(5)).await {
                                        member.report(&t.row.id, &t.claim, "completed", json!({ "response_message_ids": [] })).await;
                                    }
                                });
                            }
                        }
                        continue;
                    }
                    if r.meta["forged"] == "true" && std::env::var("MESH_ALLOW_FORGED").as_deref() != Ok("1") {
                        // An unverified sender claiming an identity that signs: never delivered, filed for a person to
                        // review (server.ts 5660-5664). Remembered, so that a later listing does not bring it back.
                        if self.finished.insert(row.id.clone(), Some(row.version)).is_none() {
                            let (claimed, relay) = (r.meta["user"].as_str().unwrap_or("").to_string(), r.meta["relay"].as_str().unwrap_or("direct").to_string());
                            let text: String = r.body.chars().take(4000).collect();
                            tracing::warn!("{}: DROPPED forged inject (filed for review): claimed={claimed} relay={relay} text={}", self.name, text.chars().take(80).collect::<String>());
                            if let (Some(member), Some(base)) = (self.deps.member.clone(), self.deps.btcc_base.clone()) {
                                tokio::spawn(async move { member.file_held(&base, &claimed, &relay, &text, "forged-unsigned").await });
                            }
                        }
                        continue;
                    }
                    match self.waiting.iter_mut().find(|w| w.row.id == row.id) {
                        Some(known) if known.row.version >= row.version => {}
                        Some(known) => *known = Waiting { row, r, fetching: false },
                        None => {
                            // Where Onsen keeps its files, by the Telegram file id the tag carries (download_attachment asks by it).
                            if !r.file_refs.is_empty() {
                                let (agent, refs) = (self.name.clone(), r.file_refs.clone());
                                let _ = self
                                    .store
                                    .call(move |c| {
                                        for (tg, url) in &refs {
                                            c.execute("INSERT OR REPLACE INTO file_ref(agent, ref, url, at) VALUES (?1, ?2, ?3, ?4)", rusqlite::params![agent, tg, url, now_ms()])?;
                                        }
                                        c.execute("DELETE FROM file_ref WHERE agent = ?1 AND rowid NOT IN (SELECT rowid FROM file_ref WHERE agent = ?1 ORDER BY at DESC LIMIT 2000)", rusqlite::params![agent])
                                    })
                                    .await;
                            }
                            // Its pictures are taken now, off the agent's queue, as the daemon takes them when a message arrives.
                            let fetching = match (&self.deps.member, &self.deps.files) {
                                (Some(member), Some(dir)) if !r.takes.is_empty() => {
                                    let (member, dir, me, id) = (member.clone(), dir.clone(), self.tx.clone(), row.id.clone());
                                    let wanted: Vec<(String, Option<String>, Option<String>)> = r.takes.iter().filter(|t| !t.url.is_empty()).map(|t| (t.url.clone(), t.name.clone(), t.mime.clone())).collect();
                                    tokio::spawn(async move {
                                        futures_util::future::join_all(wanted.iter().map(|(url, name, mime)| save(&member, &dir, url, name.as_deref(), mime.as_deref(), Duration::from_secs(20)))).await;
                                        let _ = me.send(Msg::Fetched(id)).await;
                                    });
                                    true
                                }
                                _ => false,
                            };
                            self.waiting.push(Waiting { row, r, fetching });
                        }
                    }
                }
                self.pump().await;
            }
            Msg::Acked(ack) => self.acknowledged(ack).await,
            Msg::Ping(reply) => {
                let _ = reply.send(());
            }
            Msg::Fetched(id) => {
                if let Some(w) = self.waiting.iter_mut().find(|w| w.row.id == id) {
                    w.fetching = false;
                }
                self.pump().await;
            }
            Msg::Replied(id) => {
                if self.phase == Phase::Turn && !self.turn_replies.contains(&id) {
                    self.turn_replies.push(id)
                }
            }
            Msg::StreamPeer(session, no, pid) => {
                if self.streams.get(&session).is_some_and(|(n, ..)| *n == no) {
                    self.stream_peers.insert(session, (no, pid));
                    // A message may have waited for the main's own stream.
                    self.wake_in(Duration::from_millis(10));
                }
            }
            Msg::StreamOpen(role, session, peer, reply) => {
                let (tx, rx) = mpsc::channel(64);
                self.stream_no += 1;
                let (no, me, gone, session) = (self.stream_no, self.tx.clone(), tx.clone(), format!("{role}:{session}"));
                self.streams.insert(session.clone(), (no, now_ms(), role, tx));
                self.stream_peers.remove(&session);
                if let Some(port) = peer {
                    let (me, key) = (self.tx.clone(), session.clone());
                    tokio::spawn(async move {
                        // Bounded: a lookup that hangs on a loaded machine must not use up the threads other agents need.
                        if let Ok(Ok(Some(pid))) = tokio::time::timeout(Duration::from_secs(3), tokio::task::spawn_blocking(move || peer_pid(port))).await {
                            let _ = me.send(Msg::StreamPeer(key, no, pid)).await;
                        }
                    });
                }
                self.quiet.remove(&session);
                self.probed = false;
                tokio::spawn(async move {
                    gone.closed().await;
                    let _ = me.send(Msg::StreamClosed(session, no)).await;
                });
                let _ = reply.send(rx);
                self.wake_in(STREAM_READY);
            }
            Msg::StreamClosed(session, no) => {
                if self.streams.get(&session).is_some_and(|(n, ..)| *n == no) {
                    self.streams.remove(&session);
                    self.stream_peers.remove(&session);
                }
            }
            Msg::Caller(role, session, reply) => {
                let key = format!("{role}:{session}");
                let other = match (self.main_pid, self.stream_peers.get(&key)) {
                    (Some(main), Some((_, pid))) => *pid != main,
                    _ => false,
                };
                let _ = reply.send(!other);
            }
            Msg::Deaf(role, session, reply) => {
                let (key, now) = (format!("{role}:{session}"), now_ms());
                let deaf = if self.streams.contains_key(&key) {
                    self.quiet.remove(&key);
                    false
                } else {
                    self.quiet.retain(|_, first| now - *first < 3_600_000);
                    let first = *self.quiet.entry(key.clone()).or_insert(now);
                    let deaf = now - first >= DEAF_AFTER.as_millis() as i64;
                    if deaf {
                        self.quiet.remove(&key);
                    }
                    deaf
                };
                let _ = reply.send(deaf);
            }
            Msg::Claimed(row, claim) => {
                let claimed = Claim { item: row.clone(), claim };
                if let Some(d) = self.direct.iter_mut().find(|d| d.row == row) {
                    d.claim = Some(claimed.claim.clone());
                    // Kept with the row, so that a restart of this program still knows the claim to report on.
                    let (id, claim) = (d.id, claimed.claim.clone());
                    let _ = self.store.call(move |c| c.execute("UPDATE item SET claim = ?2 WHERE id = ?1", rusqlite::params![id, claim])).await;
                    // Told with the time it was really put into the session, not the time of this report (Onsen 0.46.2).
                    let at = crate::onsen::iso(self.direct.iter().find(|d| d.row == row).map(|d| d.at).unwrap_or_else(now_ms));
                    self.report(&claimed, "in_session", json!({ "session_id": "main", "at": at })).await;
                    self.publish();
                } else if let Some(s) = self.stopped.iter_mut().find(|s| s.row == row) {
                    // Its turn ended before Onsen answered: it is completed with the others, once the session is at rest.
                    s.claim = Some(claimed.claim.clone());
                    let (id, claim) = (s.id, claimed.claim.clone());
                    let _ = self.store.call(move |c| c.execute("UPDATE item SET claim = ?2 WHERE id = ?1", rusqlite::params![id, claim])).await;
                    self.report(&claimed, "in_session", json!({ "session_id": "main" })).await;
                    self.wake_in(Duration::from_millis(200));
                } else if self.closing.contains_key(&row) || self.finished.contains_key(&row) {
                    // Its turn ended before Onsen answered.
                    self.closing.insert(row.clone(), claimed.claim.clone());
                    self.report(&claimed, "completed", json!({ "session_id": "main" })).await;
                } else {
                    // The session that had it is gone or was refused: Onsen offers the row again.
                    self.report(&claimed, "not_taken", json!({})).await;
                }
            }
            Msg::OfferExpired(no) => {
                if no == self.offer_no && !self.offered.is_empty() {
                    let mut ids = Vec::new();
                    for mut item in std::mem::take(&mut self.offered).into_iter().rev() {
                        if let Some(claim) = &item.claim {
                            self.report(claim, "not_taken", json!({})).await;
                            self.forget(item.id).await;
                            continue;
                        }
                        item.tries += 1;
                        self.stalled |= item.tries >= OFFER_TRIES;
                        ids.push(item.id);
                        self.queued.push_front(item);
                    }
                    if self.stalled {
                        tracing::warn!("{}: an offered message started no turn {OFFER_TRIES} times; waiting for the next event", self.name);
                    }
                    self.mark(ids, "queued").await;
                    self.pump().await;
                }
            }
            Msg::Wake => {
                self.waking = false;
                self.pump().await
            }
            Msg::CloseStream(key) => {
                self.streams.remove(&key);
                self.stream_peers.remove(&key);
                self.quiet.remove(&key);
            }
            Msg::EndStreams(reply) => {
                self.streams.clear();
                let _ = reply.send(());
            }
            Msg::Snapshot(reply) => {
                let _ = reply.send(json!({
                    "agent": self.name, "phase": self.phase.as_str(), "session": self.session, "turn": self.turn, "tool_open": self.tool_open,
                    "queued": self.queued.len(), "waiting": self.waiting.len(), "offered": self.offered.len(), "bound": self.bound.len(),
                    "streams": self.streams.len(), "streams_tg": self.streams.values().filter(|s| s.2 != "inbox").count(),
                    "streams_inbox": self.streams.values().filter(|s| s.2 != "tg").count(), "main_pid": self.main_pid,
                    "stream_pids": self.stream_peers.values().map(|(_, pid)| *pid).collect::<Vec<_>>(), "hooks": self.hooks, "delivered": self.delivered, "stalled": self.stalled,
                    "onsen": self.deps.member.is_some(),
                }));
            }
        }
    }

    fn wake_in(&self, after: Duration) {
        let me = self.tx.clone();
        tokio::spawn(async move {
            tokio::time::sleep(after).await;
            let _ = me.send(Msg::Wake).await;
        });
    }

    async fn enqueue(&mut self, new: NewItem) -> bool {
        let (agent, key, kind, body, meta) = (self.name.clone(), new.key.clone(), new.kind, new.body.clone(), new.meta.to_string());
        let id = self
            .store
            .call(move |c| {
                let n = c.execute(
                    "INSERT OR IGNORE INTO item(agent, key, kind, body, meta, state, queued_at) VALUES (?1, ?2, ?3, ?4, ?5, 'queued', ?6)",
                    rusqlite::params![agent, key, kind, body, meta, now_ms()],
                )?;
                Ok((n == 1).then(|| c.last_insert_rowid()))
            })
            .await;
        match id {
            // The same key again is the same message: it was accepted before.
            Ok(None) => true,
            Ok(Some(id)) => {
                self.queued.push_back(Item { id, key: new.key, body: new.body, meta: new.meta, tries: 0, claim: None, from_owner: false });
                true
            }
            Err(e) => {
                tracing::error!("{}: a message could not be stored: {e}", self.name);
                false
            }
        }
    }

    /// Is this event from the agent's main session? Only the main drives the turn state and receives messages.
    fn is_main(&mut self, name: &str, ev: &HookEvent) -> bool {
        let expected = self.deps.workspace.as_ref().and_then(|ws| std::fs::read_to_string(ws.join(".lanes/main-expected")).ok()).map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        let same_process = ev.pid.is_some() && ev.pid == self.main_pid;
        let main_alive = self.main_pid.is_some_and(|pid| pid > 1 && unsafe { libc::kill(pid as i32, 0) } == 0);
        let Some(session) = ev.session_id.as_deref() else {
            // No session named: only the main's own process is believed, or anything where no launcher names a main at all.
            return same_process || (expected.is_none() && self.main_pid.is_none());
        };
        let named = expected.as_deref() == Some(session);
        if name == "SessionStart" {
            // lanes-main.ts 2036-2045: the launcher named this session, or the main's own process starts another one (a
            // /clear, a /resume). A launcher's session id is a UUID and comes with its process id; anything else is refused.
            let well_formed = session.len() == 36 && session.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') && ev.pid.is_some();
            let ok = if expected.is_some() { well_formed && (named || same_process) } else { true };
            if ok && same_process && !named {
                if let Some(ws) = &self.deps.workspace {
                    // The launcher resumes the session named here: keep it the one the main really runs.
                    let _ = std::fs::write(ws.join(".lanes/main-expected"), format!("{session}\n"));
                }
            }
            return ok;
        }
        // Any other event. From the main's own process: the main's. From another process while the main's is alive: not
        // the main's, whatever session it names. With no live main: the session we hold, or the one the launcher named
        // (its SessionStart was lost: lanes-main.ts `adopt`), or anything where no launcher is in use.
        if same_process {
            return true;
        }
        if ev.pid.is_some() && main_alive {
            return false;
        }
        self.session.as_deref() == Some(session) || named || (expected.is_none() && self.session.is_none())
    }

    /// Is the tool call that just ended the main session's own? Its id must be found in an assistant record of the main's
    /// own transcript (docs/main-tool-pull.md): `main`, or why not (`missing_id`, `no_transcript`, `unreadable`, `not_found`).
    async fn check_main_tool(&self, tool_use_id: &str) -> &'static str {
        if tool_use_id.is_empty() {
            return "missing_id";
        }
        let Some(path) = self.main_transcript() else { return "no_transcript" };
        let (id, session, prompt) = (tool_use_id.to_string(), self.session.clone(), self.turn.clone());
        tokio::task::spawn_blocking(move || main_tool_use(&path, session.as_deref(), prompt.as_deref(), &id)).await.unwrap_or("unreadable")
    }

    /// The main session's own record: the path a hook registered, else the place Claude Code keeps this workspace's
    /// sessions, by the session we hold.
    fn main_transcript(&self) -> Option<std::path::PathBuf> {
        self.transcript.clone().or_else(|| {
            let (ws, session) = (self.deps.workspace.as_ref()?, self.session.as_ref()?);
            let slug: String = ws.to_string_lossy().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
            Some(std::path::PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".claude/projects").join(slug).join(format!("{session}.jsonl")))
        })
    }

    /// Which of the messages written straight into the session have been read. `at_stop`: a turn just ended well.
    async fn sweep_direct(&mut self, replies: Value, at_stop: bool) {
        self.direct_swept_at = now_ms();
        if self.direct.is_empty() {
            return;
        }
        let keys: Vec<String> = self.direct.iter().filter(|d| !d.received).map(|d| d.item.key.clone()).collect();
        // One written by an earlier process of this program may lie further back than the usual look.
        let back = if self.direct.iter().any(|d| d.restored && !d.received) { 64 } else { 4 } * 1024 * 1024;
        let evidence = match self.main_transcript() {
            Some(path) => tokio::task::spawn_blocking(move || transcript_evidence(&path, &keys, back)).await.ok().flatten(),
            None => None,
        };
        let now = now_ms();
        for mut d in std::mem::take(&mut self.direct) {
            let Some((seen, newest)) = &evidence else {
                // No record to look in: a turn that ended well after the write is taken as having read it.
                if at_stop && d.at <= self.turn_since.max(d.at) && self.turn_since > 0 {
                    self.finish_direct(d, replies.clone()).await;
                } else {
                    self.direct.push(d);
                }
                continue;
            };
            d.received |= seen.contains(&d.item.key);
            if d.received && *newest > d.at {
                self.finish_direct(d, replies.clone()).await;
                continue;
            }
            let grace = if d.received { CONSUME_GRACE_MS } else { RECEIPT_GRACE_MS };
            if now - d.at > grace {
                if d.attempts >= MAX_WRITES {
                    self.set_aside(d).await;
                    continue;
                }
                if self.ready("tg").is_some_and(|stream| stream.try_send(d.note.clone()).is_ok()) {
                    tracing::warn!("{}: a message written {} s ago is not {} in the session's record: written again ({} of {MAX_WRITES})", self.name, (now - d.at) / 1000, if d.received { "followed by any output" } else { "seen" }, d.attempts + 1);
                    d.attempts += 1;
                    d.at = now;
                    d.received = false;
                }
            }
            self.direct.push(d);
        }
        if !self.direct.is_empty() {
            self.wake_in(DIRECT_SWEEP);
        }
    }

    /// Written three times and never seen to be read: taken out of automatic delivery, its last copy kept for a person
    /// to recover, and said loudly (server.ts 1583-1604). Onsen is not told it was read.
    async fn set_aside(&mut self, d: Direct) {
        let dir = self.deps.files.clone().map(|f| f.join("undeliverable"));
        let name = format!("{}-capped.json", crate::onsen::iso(now_ms()).replace([':', '.'], "-"));
        let kept = dir.as_ref().and_then(|dir| {
            use std::os::unix::fs::OpenOptionsExt;
            std::fs::create_dir_all(dir).ok()?;
            let path = dir.join(&name);
            let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&path).ok()?;
            std::io::Write::write_all(&mut f, d.note.to_string().as_bytes()).ok()?;
            Some(path)
        });
        tracing::error!("{}: a message was written {MAX_WRITES} times and never read; it is set aside in {} and not delivered again by itself", self.name, kept.as_ref().map(|p| p.display().to_string()).unwrap_or_else(|| "(could not be saved)".into()));
        self.finished.insert(d.row.clone(), None);
        self.mark(vec![d.id], "done").await;
    }

    /// Onsen answered a report (onsen-claims.ts `acknowledged`): a completion it accepted and shows completed is
    /// remembered, with the version; a row it shows waiting again is new again; the claim is settled either way.
    async fn acknowledged(&mut self, ack: crate::onsen::Ack) {
        if self.closing.get(&ack.item).is_some_and(|claim| *claim == ack.claim) {
            self.closing.remove(&ack.item);
        }
        if ack.accepted && ack.outcome == "completed" && ack.state.as_deref() == Some("completed") {
            self.finished.insert(ack.item.clone(), ack.version);
            let (agent, item, version) = (self.name.clone(), ack.item.clone(), ack.version);
            let r = self.store.call(move |c| c.execute("INSERT OR REPLACE INTO finished(agent, item, at, version) VALUES (?1, ?2, ?3, ?4)", rusqlite::params![agent, item, now_ms(), version])).await;
            if let Err(e) = r {
                tracing::error!("{}: a finished row could not be stored: {e}", self.name);
            }
        }
        if ack.accepted && ack.state.as_deref() == Some("waiting") {
            self.forget_finished(ack.item).await;
        }
    }

    async fn forget_finished(&mut self, item: String) {
        if self.finished.remove(&item).is_some() {
            let agent = self.name.clone();
            let _ = self.store.call(move |c| c.execute("DELETE FROM finished WHERE agent = ?1 AND item = ?2", rusqlite::params![agent, item])).await;
        }
    }

    /// The node took this agent over while its session ran: no hook event has said what the session is doing.
    /// Claude Code's own record of the session says whether a turn is open. Read once, when a stream connects.
    async fn learn_phase(&mut self) {
        let Some(ws) = self.deps.workspace.clone() else { return };
        let named = std::fs::read_to_string(ws.join(".lanes/main-expected")).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        // Claude Code's own registry of running sessions says which one lives in this workspace and whether it is idle.
        // It is the first thing asked: a session that has been idle since it started has no closed turn in its record.
        let (dir, want) = (ws.clone(), self.session.clone().or(named.clone()));
        if let Some((found, pid)) = tokio::task::spawn_blocking(move || registered_idle(&dir, want.as_deref())).await.ok().flatten() {
            tracing::info!("{}: taken over while idle (Claude Code's session registry says so)", self.name);
            self.session = Some(found);
            self.main_pid = self.main_pid.or(Some(pid));
            self.set_phase(Phase::Idle);
            self.save_turn().await;
            return;
        }
        let Some(session) = self.session.clone().or(named) else { return };
        let slug: String = ws.to_string_lossy().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
        let path = std::path::PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".claude/projects").join(slug).join(format!("{session}.jsonl"));
        if tokio::task::spawn_blocking(move || turn_closed(&path)).await.unwrap_or(false) {
            tracing::info!("{}: taken over while idle (its last turn is closed in its own record)", self.name);
            self.session = Some(session);
            self.set_phase(Phase::Idle);
            self.save_turn().await;
        }
    }

    fn set_phase(&mut self, phase: Phase) {
        if self.phase != phase {
            self.phase = phase;
            self.since = now_ms();
        }
    }

    fn open_turn(&mut self, id: Option<String>) {
        if let Some(prompt) = id.as_deref() {
            self.continued(prompt);
        }
        if self.phase != Phase::Turn || (id.is_some() && id != self.turn) {
            if self.phase == Phase::Turn {
                // A new prompt while a turn ran: what that one took in and sent is the work this one may carry on.
                self.close_turn_facts();
            }
            self.turn = id.or_else(|| Some(format!("t{}", now_ms())));
            self.turn_since = now_ms();
            self.turn_worked = false;
            self.turn_replies.clear();
            self.turn_items.clear();
            self.turn_outputs.clear();
            self.turn_calls.clear();
            self.turn_watched = false;
        }
        self.set_phase(Phase::Turn);
    }

    async fn on_hook(&mut self, ev: HookEvent) -> Answer {
        self.hooks += 1;
        if ev.agent_id.is_some() || ev.sub {
            return Answer::Nothing;
        }
        let name = if ev.hook_event_name.is_empty() { ev.event.as_str() } else { ev.hook_event_name.as_str() };
        if !self.is_main(name, &ev) {
            return if name == "SessionStart" { Answer::Session(false) } else { Answer::Nothing };
        }
        if name == "SessionStart" && ev.pid.is_some() && ev.pid != self.main_pid {
            // Another process: another account or model may be under it. What the old one refused goes in again.
            self.wall_since = None;
            self.wall_refused.clear();
        }
        let same_process = ev.pid.is_some() && ev.pid == self.main_pid;
        if name != "SessionStart" && ev.prompt_id.is_some() && ev.prompt_id == self.turn {
            // This process has watched the turn run (not only read of it in the store after a restart).
            self.turn_watched = true;
        }
        self.main_pid = ev.pid.or(self.main_pid);
        self.stalled = false;
        if matches!(name, "SessionStart" | "UserPromptSubmit" | "Stop") {
            // Where the main's record is: never taken from a tool's hook, which could point anywhere.
            if let Some(path) = ev.transcript_path.as_deref().filter(|p| p.ends_with(".jsonl")) {
                self.transcript = Some(std::path::PathBuf::from(path));
            }
        }
        let before = (self.phase, self.session.clone(), self.tool_open.clone());
        let answer = match name {
            "SessionStart" => {
                // A compaction inside a turn is not its end (lanes-main.ts 2049-2062: 82 of 82 went on under the same prompt, and
                // queueing its items again answered nearly all of them twice). Nor is a start that names the same session from
                // the same process while a turn this process watched is running. Anything else is a new session, which knows
                // nothing of the old turn: what that turn held is delivered again.
                let source = ev.source.as_deref();
                let same_session = ev.session_id.is_some() && ev.session_id == self.session;
                let goes_on = self.phase == Phase::Turn
                    && self.turn.is_some()
                    && same_session
                    && (source == Some("compact") || ((source == Some("startup") || source.is_none()) && same_process && self.turn_watched));
                if goes_on {
                    tracing::info!("{}: a session start ({}) inside its running turn: the turn goes on, nothing is delivered again", self.name, source.unwrap_or("no source"));
                } else {
                    self.give_back("cut").await;
                    self.drop_direct("cut").await;
                    self.session = ev.session_id;
                    self.turn = None;
                    self.tool_open = None;
                    self.set_phase(Phase::Idle);
                }
                Answer::Session(true)
            }
            "UserPromptSubmit" => {
                self.session = ev.session_id.or(self.session.take());
                self.tool_open = None;
                // A prompt while a turn is open is a new turn only if Claude Code says so by its id.
                if self.phase != Phase::Turn || ev.prompt_id.is_some() {
                    self.set_phase(Phase::Idle);
                }
                self.open_turn(ev.prompt_id);
                let found = ev.dids.clone().unwrap_or_else(|| dids(ev.prompt.as_deref().unwrap_or("")).into_iter().map(str::to_string).collect());
                // An offer of several items names them in one attribute, joined by commas.
                let ids: Vec<&str> = found.iter().flat_map(|d| d.split(',')).collect();
                let mut taken = Vec::new();
                for item in std::mem::take(&mut self.offered).into_iter().rev() {
                    if ids.iter().any(|k| *k == item.key) {
                        taken.push(item)
                    } else if let Some(claim) = &item.claim {
                        // Offered, but another prompt came first: Onsen offers it again.
                        self.report(claim, "not_taken", json!({})).await;
                        self.forget(item.id).await;
                    } else {
                        self.queued.push_front(item)
                    }
                }
                let mut i = 0;
                while i < self.queued.len() {
                    // Only our own push puts an id into a prompt: an offer that had expired, or one made before a restart.
                    if ids.iter().any(|k| *k == self.queued[i].key) {
                        taken.extend(self.queued.remove(i))
                    } else {
                        i += 1
                    }
                }
                self.bind(taken).await;
                let turn = self.turn.clone();
                for d in self.direct.iter_mut().filter(|d| ids.iter().any(|k| *k == d.item.key)) {
                    d.bound = turn.clone();
                    d.received = true;
                    if !self.turn_items.iter().any(|t| t.key == d.item.key) {
                        self.turn_items.push(d.item.clone());
                    }
                }
                Answer::Nothing
            }
            // A tool event proves a turn is running, whatever we knew before (the node may have started in the middle of it).
            "PreToolUse" => {
                self.open_turn(ev.prompt_id);
                let speaks = ev.tool_name.as_deref().is_some_and(|n| n.ends_with("__reply") || n.ends_with("__send_to_agent"));
                self.tool_open = ev.tool_name.or(ev.tool_use_id);
                self.tool_since = now_ms();
                // Before a reply or a message to a colleague goes out, the script checks it against the turn's own tool results.
                if speaks { Answer::Check(json!({ "turn": self.turn_facts() })) } else { Answer::Nothing }
            }
            "PostToolUse" | "PostToolUseFailure" => {
                self.open_turn(ev.prompt_id.clone());
                self.tool_open = None;
                self.turn_worked = true;
                if name == "PostToolUse" {
                    self.note_call(&ev);
                }
                // Something is handed over at a tool's end only when the tool call is proved to be the main's own: a
                // background sub-agent can share the main's prompt, and what it is handed never reaches the main
                // (docs/main-tool-pull.md). Unproved, everything stays queued for the next proved tool call or the turn's end.
                let waits = !self.queued.is_empty() || self.waiting.iter().any(|w| w.r.in_turn || w.r.from_owner || w.row.kind == "message");
                if name != "PostToolUse" || !waits {
                    Answer::Nothing
                } else {
                    let id = ev.tool_use_id.clone().unwrap_or_default();
                    let check = self.check_main_tool(&id).await;
                    let short: String = id.chars().take(12).collect();
                    if check == "main" {
                        tracing::info!("{}: pull event=PostToolUse tool_use_id={short} check=main", self.name);
                        match self.deliver_in_turn(false).await {
                            InTurn::Text(text) => Answer::Context(text),
                            InTurn::Later(pull) => Answer::Later(pull),
                            InTurn::Nothing => Answer::Nothing,
                        }
                    } else {
                        tracing::warn!("{}: pull BLOCKED event=PostToolUse tool_use_id={} check={check}", self.name, if short.is_empty() { "-" } else { &short });
                        Answer::Nothing
                    }
                }
            }
            // The hook script's own gates held the Stop, or it asks about what is still owed: the turn goes on.
            "StopHeld" => Answer::Nothing,
            "Stop" if ev.phase.as_deref() == Some("owed") => {
                // The script's own check found messages of this turn unanswered. Once a turn: mark them owed and let it say so.
                let live = self.phase == Phase::Turn && ev.prompt_id.is_some() && ev.prompt_id == self.turn && ev.stop_hook_active != Some(true);
                let mids = ev.owed_mids.unwrap_or_default();
                let rows: Vec<String> = self.turn_items.iter().filter(|t| mids.contains(&t.mid)).filter_map(|t| t.row.clone()).collect();
                let any = self.turn_items.iter().any(|t| mids.contains(&t.mid));
                if !live || !any || self.owed_hold == self.turn {
                    Answer::Nothing
                } else {
                    self.owed_hold = self.turn.clone();
                    self.mark_owed(rows).await;
                    Answer::Session(true)
                }
            }
            "Stop" => {
                self.tool_open = None;
                let delivered = if ev.phase.as_deref() == Some("final") { InTurn::Nothing } else { self.deliver_in_turn(true).await };
                if let InTurn::Text(text) = delivered {
                    // The turn goes on with what arrived meanwhile. Each item blocks once, so this cannot loop.
                    self.open_turn(ev.prompt_id);
                    Answer::Block(format!("這一輪先不要結束。{text}"))
                } else if ev.phase.as_deref() == Some("check") {
                    // Nothing arrived meanwhile. The script is given the turn's facts for its own checks, and told what the turn still owes.
                    if ev.prompt_id.is_none() { Answer::Nothing } else { Answer::Check(self.stop_check().await) }
                } else {
                    let replies = json!({ "session_id": "main", "response_message_ids": self.turn_replies });
                    let mut ids = Vec::new();
                    // A claim told `background` settles again from this Stop.
                    for s in self.stopped.iter_mut().filter(|s| s.at.is_none() && s.session == self.session) {
                        s.at = Some(now_ms());
                        s.turn = self.turn.clone();
                    }
                    // What the turn held is completed once the session is seen at rest (`settle`), not at this moment:
                    // the same prompt may run on, and a background sub-agent may still be at work.
                    for item in std::mem::take(&mut self.bound) {
                        match item.claim.clone() {
                            Some(claim) => self.stopped.push(Stopped { row: claim.item, claim: Some(claim.claim), id: item.id, turn: self.turn.clone(), session: self.session.clone(), at: Some(now_ms()), replies: replies.clone(), was: Was::Bound(item) }),
                            None => ids.push(item.id),
                        }
                    }
                    self.mark(ids, "done").await;
                    self.keep_stopped().await;
                    self.wake_in(Duration::from_millis(SETTLE_MS as u64 + 200));
                    // The person's messages written straight in. One that this turn's prompt named is done with the turn. Any
                    // other is done when the main's own record shows it arrived and the model wrote after it.
                    for d in std::mem::take(&mut self.direct) {
                        if d.bound.is_some() && d.bound == self.turn {
                            self.finish_direct(d, replies.clone()).await;
                        } else {
                            self.direct.push(d);
                        }
                    }
                    self.sweep_direct(replies.clone(), true).await;
                    self.close_turn_facts();
                    if let Some(turn) = self.turn.take() {
                        self.last_turn = Some((turn, "done", now_ms()));
                    }
                    if self.wall_since.take().is_some() {
                        // A turn that ended well is the account working again.
                        self.wall_refused.clear();
                        tracing::info!("{}: the usage wall is over (a turn ended well)", self.name);
                    }
                    self.set_phase(Phase::Idle);
                    Answer::Nothing
                }
            }
            "StopFailure" => {
                self.tool_open = None;
                let error = ev.error.as_ref().map(|e| e.as_str().map(str::to_string).unwrap_or_else(|| e.to_string())).unwrap_or_else(|| "unknown".into());
                if ACCOUNT_WALL.contains(&error.as_str()) {
                    // The rows this process refused wait for another process or for the wall to end; they are not typed in again and again.
                    self.wall_refused.extend(self.bound.iter().filter_map(|i| i.claim.as_ref().map(|c| c.item.clone())));
                    self.wall_refused.extend(self.direct.iter().map(|d| d.row.clone()));
                    self.give_back("usage_limit").await;
                    self.drop_direct("usage_limit").await;
                    self.wall_since = self.wall_since.or(Some(now_ms()));
                    self.wall_refused_at = now_ms();
                } else {
                    self.give_back("cut").await;
                    self.drop_direct("cut").await;
                }
                if let Some(turn) = self.turn.take() {
                    self.last_turn = Some((turn, "failed", now_ms()));
                }
                // The session is at its prompt again either way. A wall decides what may be offered; it is not a state in which nothing is.
                self.set_phase(Phase::Idle);
                tracing::warn!("{}: the turn ended on an API error: {error}", self.name);
                Answer::Nothing
            }
            "SessionEnd" => {
                // What the ended session held is cut either way. A /clear or a /resume is a switch inside the process, which
                // stays the main and starts its next session at once; any other reason is the process ending
                // (lanes-main.ts 2005-2020).
                self.give_back("cut").await;
                self.drop_direct("cut").await;
                self.turn = None;
                self.tool_open = None;
                self.set_phase(Phase::Unknown);
                if !matches!(ev.reason.as_deref(), Some("clear" | "resume")) {
                    self.main_pid = None;
                    self.session = None;
                }
                Answer::Nothing
            }
            _ => Answer::Nothing,
        };
        if before != (self.phase, self.session.clone(), self.tool_open.clone()) {
            self.save_turn().await;
        }
        answer
    }

    /// Takes from Onsen the waiting rows the session can receive now. Rows that are not given are no longer ours to wait for.
    /// Onsen is told about the last turn before anything new is taken from it (contract C:378). When reports are still
    /// on their way and the session is idle, the agent is woken the moment they have gone out.
    async fn may_take(&mut self, in_turn: bool) -> bool {
        let Some(member) = self.deps.member.clone() else { return false };
        if self.waiting.is_empty() {
            return false;
        }
        if !member.reports_pending().await {
            return true;
        }
        if !in_turn && !self.waking {
            self.waking = true;
            let me = self.tx.clone();
            tokio::spawn(async move {
                while member.reports_pending().await {
                    let _ = tokio::time::timeout(Duration::from_secs(2), member.reports_sent.notified()).await;
                }
                let _ = me.send(Msg::Wake).await;
            });
        }
        false
    }

    /// Which waiting rows to ask Onsen for now. Never a person's own message: that one goes in from what Onsen listed,
    /// without asking first (`push_persons`, `deliver_in_turn`).
    fn pick(&self, in_turn: bool, mut room: usize, at_most: usize) -> Vec<String> {
        let now = now_ms();
        let mut ids = Vec::new();
        for w in &self.waiting {
            let person = w.r.from_owner || w.row.kind == "message";
            if person || ids.len() >= at_most || (in_turn && !w.r.in_turn) || w.r.not_before.is_some_and(|t| t > now) {
                continue;
            }
            // To start a turn with it, its own connection has to be there. Inside a turn it goes in with the hook's answer.
            if !in_turn && self.ready(self.side(&w.r.meta)).is_none() {
                continue;
            }
            if !in_turn && !self.wall_allows(false, Some(&w.row.id)) {
                continue;
            }
            if in_turn && self.wall_since.is_some() && self.wall_refused.contains(&w.row.id) {
                continue;
            }
            let size = w.r.body.encode_utf16().count().min(BODY_MAX) + 400;
            if !ids.is_empty() && size > room {
                break;
            }
            room = room.saturating_sub(size);
            ids.push(w.row.id.clone());
        }
        ids
    }

    /// Rows Onsen gave are stored before anything is done with them: one that cannot be stored is given back.
    async fn store_taken(&mut self, prepared: Vec<Prepared>, state: &'static str) -> Vec<Item> {
        let mut out = Vec::new();
        for Prepared { row: taken, r, claim } in prepared {
            let key = format!("o{}", taken.id);
            let row = (self.name.clone(), key.clone(), taken.kind.clone(), r.body.clone(), r.meta.to_string(), taken.id.clone(), claim.clone(), r.from_owner);
            let id = self
                .store
                .call(move |c| {
                    c.execute(
                        "INSERT INTO item(agent, key, kind, body, meta, state, queued_at, onsen_item, claim, from_owner) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                         ON CONFLICT(agent, key) DO UPDATE SET body = ?4, meta = ?5, state = ?6, queued_at = ?7, claim = ?9",
                        rusqlite::params![row.0, row.1, row.2, row.3, row.4, state, now_ms(), row.5, row.6, row.7],
                    )?;
                    c.query_row("SELECT id FROM item WHERE agent = ?1 AND key = ?2", rusqlite::params![row.0, row.1], |r| r.get::<_, i64>(0))
                })
                .await;
            match id {
                Ok(id) => out.push(Item { id, key, body: r.body, meta: r.meta, tries: 0, claim: Some(Claim { item: taken.id, claim }), from_owner: r.from_owner }),
                Err(e) => {
                    // Not stored means not safe to deliver: give it back.
                    tracing::error!("{}: a taken row could not be stored: {e}", self.name);
                    self.report(&Claim { item: taken.id, claim }, "not_taken", json!({})).await;
                }
            }
        }
        out
    }

    /// What can ride into the running turn now, rendered and bound to it. `wait`: the answer may wait for Onsen here (a
    /// turn's end); otherwise the rows still to be asked of Onsen make the answer one for later.
    async fn deliver_in_turn(&mut self, wait: bool) -> InTurn {
        let mut items = Vec::new();
        let mut size = HEAD.encode_utf16().count();
        while let Some(next) = self.queued.front() {
            let n = tag(next).encode_utf16().count() + 1;
            if !items.is_empty() && size + n > CONTEXT_MAX {
                break;
            }
            size += n;
            items.extend(self.queued.pop_front());
        }
        let local: Vec<i64> = items.iter().map(|i| i.id).collect();
        let mut parts: Vec<String> = items.iter().map(tag).collect();
        self.bind_now(items, local).await;
        if !self.queued.is_empty() {
            return InTurn::of(parts);
        }
        // The person's own messages that no stream carried in: from what Onsen listed, without asking first.
        let mut at = 0;
        while at < self.waiting.len() {
            let w = &self.waiting[at];
            let person = w.r.from_owner || w.row.kind == "message";
            let n = w.r.body.encode_utf16().count().min(BODY_MAX) + 400;
            if !person || self.wall_refused.contains(&w.row.id) || self.direct.iter().any(|d| d.row == w.row.id) || (!parts.is_empty() && size + n > CONTEXT_MAX) {
                at += 1;
                continue;
            }
            if w.fetching {
                // Its pictures are still being taken: it and what the same person wrote after it go at the next chance.
                break;
            }
            size += n;
            let Waiting { row, mut r, .. } = self.waiting.remove(at);
            self.fetch_pictures(&mut r).await;
            let key = format!("o{}", row.id);
            parts.push(tag_of(&key, &r.body, &r.meta, r.from_owner));
            self.adopt_direct(row, r, true).await;
        }
        if self.may_take(true).await {
            let ids = self.pick(true, CONTEXT_MAX.saturating_sub(size), 100);
            if !ids.is_empty() {
                self.waiting.retain(|w| !ids.contains(&w.row.id));
                if !wait {
                    return InTurn::Later(Pull { ids, parts });
                }
                if let Some(member) = self.deps.member.clone() {
                    let got = fetch_taken(member, self.deps.files.clone(), self.look(), ids, HOOK_TAKE, Duration::from_secs(2)).await;
                    let taken = self.store_taken(got, "bound").await;
                    parts.extend(taken.iter().map(tag));
                    self.bind_now(taken, Vec::new()).await;
                }
            }
        }
        InTurn::of(parts)
    }

    /// Items that go into the running turn with a hook's answer: counted, told to Onsen, known to the end-of-turn check.
    /// `local`: the ones whose stored state still has to follow (the answer does not wait for the disk).
    async fn bind_now(&mut self, items: Vec<Item>, local: Vec<i64>) {
        self.delivered += items.len() as u64;
        for item in &items {
            if let Some(claim) = &item.claim {
                self.report(claim, "in_session", json!({ "session_id": "main" })).await;
            }
            let fact = turn_item(&item.key, &item.body, &item.meta, item.claim.as_ref().map(|c| c.item.clone()), item.from_owner);
            if !self.turn_items.iter().any(|t| t.key == fact.key) {
                self.turn_items.push(fact);
            }
        }
        self.bound.extend(items);
        if !local.is_empty() {
            let store = self.store.clone();
            tokio::spawn(async move { write_state(&store, local, "bound").await });
        }
    }

    /// A picture is fetched, briefly, so that the model gets a path it can read. One that does not come in time stays an attachment id.
    async fn fetch_pictures(&self, r: &mut Rendered) {
        pictures(self.deps.member.as_deref(), self.deps.files.as_deref(), r, Duration::from_secs(2)).await;
    }

    fn look(&self) -> Look {
        Look { owner: self.deps.owner.clone(), access: self.deps.access.clone(), agent: self.name.clone() }
    }

    /// A person's own message that is in the session now (pushed on the stream, or given with a hook's answer) without
    /// Onsen having been asked: remembered across a restart, known to the turn, and Onsen is told for as long as it takes.
    async fn adopt_direct(&mut self, row: Row, r: Rendered, in_turn: bool) {
        let mut tagged = r.meta.as_object().cloned().unwrap_or_default();
        tagged.insert("did".into(), json!(format!("o{}", row.id)));
        let note = json!({ "jsonrpc": "2.0", "method": "notifications/claude/channel", "params": { "content": r.body, "meta": tagged } });
        self.delivered += 1;
        let key = format!("o{}", row.id);
        let stored = (self.name.clone(), key.clone(), row.kind.clone(), r.body.clone(), r.meta.to_string(), row.id.clone(), r.from_owner);
        let id = self
            .store
            .call(move |c| {
                c.execute(
                    "INSERT INTO item(agent, key, kind, body, meta, state, queued_at, onsen_item, claim, from_owner) VALUES (?1, ?2, ?3, ?4, ?5, 'direct', ?6, ?7, NULL, ?8)
                     ON CONFLICT(agent, key) DO UPDATE SET body = ?4, meta = ?5, state = 'direct', queued_at = ?6, claim = NULL",
                    rusqlite::params![stored.0, stored.1, stored.2, stored.3, stored.4, now_ms(), stored.5, stored.6],
                )?;
                c.query_row("SELECT id FROM item WHERE agent = ?1 AND key = ?2", rusqlite::params![stored.0, stored.1], |r| r.get::<_, i64>(0))
            })
            .await
            .unwrap_or_else(|e| {
                tracing::error!("{}: a delivered message could not be stored: {e}", self.name);
                0
            });
        let fact = turn_item(&key, &r.body, &r.meta, Some(row.id.clone()), r.from_owner);
        if in_turn && !self.turn_items.iter().any(|t| t.key == fact.key) {
            self.turn_items.push(fact.clone());
        }
        self.direct.push(Direct { item: fact, row: row.id.clone(), id, claim: None, at: now_ms(), received: false, attempts: 1, note, bound: None, restored: false });
        self.wake_in(DIRECT_SWEEP);
        self.claim_later(row.id);
    }

    /// Onsen is told of a message that is already in the session, for as long as it takes.
    fn claim_later(&self, row: String) {
        let Some(member) = self.deps.member.clone() else { return };
        let me = self.tx.clone();
        tokio::spawn(async move {
            let mut wait = 1;
            for _ in 0..40 {
                if let Some(t) = member.take(std::slice::from_ref(&row), Duration::from_secs(5)).await.pop() {
                    let _ = me.send(Msg::Claimed(row, t.claim)).await;
                    return;
                }
                tokio::time::sleep(Duration::from_secs(wait)).await;
                wait = (wait * 2).min(30);
            }
        });
    }

    async fn bind(&mut self, items: Vec<Item>) {
        let ids = items.iter().map(|i| i.id).collect();
        self.delivered += items.len() as u64;
        for item in &items {
            if let Some(claim) = &item.claim {
                self.report(claim, "in_session", json!({ "session_id": "main" })).await;
            }
        }
        for item in &items {
            let fact = turn_item(&item.key, &item.body, &item.meta, item.claim.as_ref().map(|c| c.item.clone()), item.from_owner);
            if !self.turn_items.iter().any(|t| t.key == fact.key) {
                self.turn_items.push(fact);
            }
        }
        self.bound.extend(items);
        self.mark(ids, "bound").await;
    }

    /// The turn as the script's checks see it (lanes-main.ts 1897-1939: `turn`).
    fn turn_facts(&self) -> Value {
        json!({
            "prompt_id": self.turn,
            "started_at": if self.turn_since > 0 { json!(crate::onsen::iso(self.turn_since)) } else { Value::Null },
            "prev_started_at": self.prev_turn_since.map(crate::onsen::iso),
            "items": self.turn_items.iter().map(|t| json!({ "id": t.key, "kind": t.kind, "content": t.body, "user": t.user })).collect::<Vec<_>>(),
            "calls": self.turn_calls,
        })
    }

    /// A tool call of the turn ended: kept for the checks (the last 40), and a reply or a message to a colleague meets what was owed.
    fn note_call(&mut self, ev: &HookEvent) {
        let name = ev.tool_name.clone().unwrap_or_default();
        let input = ev.tool_input.clone().unwrap_or(Value::Null);
        self.turn_calls.push_back(json!({ "name": name, "input": cut_strings(&input, 3_000), "result": cut_strings(ev.tool_response.as_ref().unwrap_or(&Value::Null), 20_000), "error": ev.tool_error }));
        while self.turn_calls.len() > 40 {
            self.turn_calls.pop_front();
        }
        let failed = ev.tool_error.as_ref().is_some_and(|e| !e.is_null() && e != &json!(false) && e != &json!(""));
        let Some(text) = input["text"].as_str() else { return };
        if name.ends_with("__reply") {
            self.turn_outputs.push(json!({ "to": "Joey", "reply_to": input["reply_to"].as_str().unwrap_or(""), "text": text }));
            if !failed {
                // One reply can answer everything the person is owed this turn.
                self.turn_items.iter_mut().for_each(|t| t.owes_joey = false);
            }
        } else if name.ends_with("__send_to_agent") {
            let to = input["to"].as_str().unwrap_or("").to_lowercase();
            self.turn_outputs.push(json!({ "to": to, "reply_to": input["reply_to"].as_str().unwrap_or(""), "text": text }));
            if !failed {
                self.turn_items.iter_mut().filter(|t| t.owes_peer.as_deref() == Some(to.as_str())).for_each(|t| t.owes_peer = None);
            }
        }
    }

    /// The answer to the script's end-of-turn check (lanes-main.ts 1897-1939).
    async fn stop_check(&mut self) -> Value {
        let already = self.owed_hold.is_some() && self.owed_hold == self.turn;
        let entries: Vec<String> = self
            .turn_items
            .iter()
            .filter(|t| t.owes_joey || t.owes_peer.is_some())
            .map(|t| {
                let mut owes = Vec::new();
                if t.owes_joey {
                    owes.push("回 Joey 一句".to_string());
                }
                if let Some(peer) = &t.owes_peer {
                    owes.push(format!("回 {peer}（同事交辦待回覆）。若確定不用回，用 handoff_done(id=\"{}\", reason=\"原因\")", t.key));
                }
                let text: String = t.body.split_whitespace().collect::<Vec<_>>().join(" ");
                let short: String = text.chars().take(30).collect();
                let from = if t.kind == "tg" { "Joey" } else { t.user.as_str() };
                format!("#{} {}「{}{}」：{}", t.mid, from, short, if text.chars().count() > 30 { "…" } else { "" }, owes.join("、"))
            })
            .collect();
        let block = if entries.is_empty() || already {
            None
        } else {
            // Told once a turn. Onsen is told the rows are owed, so that the person's side shows it.
            self.owed_hold = self.turn.clone();
            let rows = self.turn_items.iter().filter(|t| t.owes_joey || t.owes_peer.is_some()).filter_map(|t| t.row.clone()).collect();
            self.mark_owed(rows).await;
            Some(format!("{OWED_HEAD}{}{OWED_TAIL}", entries.join("；")))
        };
        let carries = self.turn_items.is_empty();
        let mut out = json!({
            "item_stop": if block.is_none() && (already || carries) { "done" } else { "check" },
            "items": self.turn_items.iter().map(|t| json!({ "mid": t.mid, "kind": t.kind, "user": t.user, "no_reply": t.no_reply, "system": t.system, "body": t.body })).collect::<Vec<_>>(),
            "outputs": self.turn_outputs,
            "turn": self.turn_facts(),
            "proposals": [],
            "curator": false,
        });
        if let Some(text) = block {
            out["block"] = json!(text);
        }
        if carries {
            out["context"] = json!({ "items": self.carried.0, "outputs": self.carried.1 });
        }
        out
    }

    /// Rows of this turn that are still owed an answer: Onsen shows them so (report `owed`).
    async fn mark_owed(&mut self, rows: Vec<String>) {
        for row in rows {
            let claim = self.bound.iter().filter_map(|i| i.claim.as_ref()).find(|c| c.item == row).map(|c| c.claim.clone())
                .or_else(|| self.direct.iter().find(|d| d.row == row).and_then(|d| d.claim.clone()));
            if let Some(claim) = claim {
                self.report(&Claim { item: row, claim }, "owed", json!({ "session_id": "main" })).await;
            }
        }
    }

    /// The turn is over: the tail of what it took in and sent stays for a next turn that takes in nothing.
    fn close_turn_facts(&mut self) {
        if !self.turn_items.is_empty() || !self.turn_outputs.is_empty() {
            let items: Vec<Value> = self.turn_items.iter().map(|t| json!({ "mid": t.mid, "kind": t.kind, "user": t.user, "no_reply": t.no_reply, "system": t.system, "body": t.body })).collect();
            self.carried = (items[items.len().saturating_sub(6)..].to_vec(), self.turn_outputs[self.turn_outputs.len().saturating_sub(12)..].to_vec());
        }
        self.prev_turn_since = Some(self.turn_since);
        self.turn_items.clear();
        self.turn_outputs.clear();
        self.turn_calls.clear();
        self.owed_hold = None;
    }

    /// The turn that held these is gone. Local items wait here again; Onsen's rows go back to Onsen with the reason.
    async fn give_back(&mut self, why: &'static str) {
        let mut ids = Vec::new();
        let bound: Vec<Item> = std::mem::take(&mut self.bound);
        let offered: Vec<Item> = std::mem::take(&mut self.offered);
        for (item, was_bound) in bound.into_iter().map(|i| (i, true)).chain(offered.into_iter().map(|i| (i, false))) {
            match &item.claim {
                Some(claim) => {
                    let (outcome, extra) = match (was_bound, why) {
                        (false, _) => ("not_taken", json!({})),
                        (true, "usage_limit") => ("usage_limit", json!({ "retry_after": null })),
                        (true, _) => ("cut", json!({ "half_done": self.turn_worked })),
                    };
                    self.report(claim, outcome, extra).await;
                    self.forget(item.id).await;
                }
                None => {
                    ids.push(item.id);
                    self.queued.push_back(item);
                }
            }
        }
        self.queued.make_contiguous().sort_by_key(|i| i.id);
        self.mark(ids, "queued").await;
    }

    /// The person's own message goes into the session the moment its connection can carry it (Joey, 2026-12-26, TG
    /// 10507/10508): whatever the turn is doing (Claude Code queues what arrives while it works), without claiming it from
    /// Onsen first, without waiting for earlier reports to go out, and whether or not the session looks stuck. Onsen is
    /// told afterwards. What stays: the connection has to be there and ready, and a row this very process refused at a
    /// usage wall is not typed in again.
    async fn push_persons(&mut self) {
        if self.ready("tg").is_none() {
            return;
        }
        let mut at = 0;
        while at < self.waiting.len() {
            let w = &self.waiting[at];
            let person = w.r.from_owner || w.row.kind == "message";
            if !person || self.wall_refused.contains(&w.row.id) || self.direct.iter().any(|d| d.row == w.row.id) {
                at += 1;
                continue;
            }
            if w.fetching {
                // Its pictures are still being taken (the daemon, too, hands a message on once its picture is in): it
                // and what was written after it go the moment they are.
                return;
            }
            let Waiting { row, mut r, .. } = self.waiting.remove(at);
            self.fetch_pictures(&mut r).await;
            let key = format!("o{}", row.id);
            let mut meta = r.meta.as_object().cloned().unwrap_or_default();
            meta.insert("did".into(), json!(key));
            let note = json!({ "jsonrpc": "2.0", "method": "notifications/claude/channel", "params": { "content": r.body, "meta": meta } });
            // The stream is looked up at the moment of each write: it may have closed, or turned out to be another process's, while a picture was fetched.
            if !self.ready("tg").is_some_and(|stream| stream.try_send(note).is_ok()) {
                // No stream of the main's to write to at this moment (closed, or full): the row stays, and is tried again shortly.
                self.waiting.insert(at, Waiting { row, r, fetching: false });
                self.wake_in(Duration::from_millis(500));
                return;
            }
            let in_turn = self.phase == Phase::Turn;
            self.adopt_direct(row, r, in_turn).await;
        }
    }

    /// The turn that read a directly pushed message ended well: its claim is completed once the session is seen at rest.
    async fn finish_direct(&mut self, d: Direct, replies: Value) {
        self.stopped.push(Stopped { row: d.row.clone(), claim: d.claim.clone(), id: d.id, turn: d.bound.clone().or(self.turn.clone()), session: self.session.clone(), at: Some(now_ms()), replies, was: Was::Direct(Box::new(d)) });
        self.keep_stopped().await;
        self.wake_in(Duration::from_millis(SETTLE_MS as u64 + 200));
    }

    /// The stopped claims are written down with what their turn answered, so that a restart of this program completes
    /// them all the same.
    async fn keep_stopped(&self) {
        let rows: Vec<(i64, String, Option<String>, Option<String>, String)> = self.stopped.iter().map(|s| (s.id, s.replies.to_string(), s.session.clone(), s.claim.clone(), s.row.clone())).collect();
        let r = self
            .store
            .call(move |c| {
                for (id, replies, session, claim, row) in &rows {
                    c.execute("UPDATE item SET state = 'stopped', replies = ?2, session = ?3, claim = COALESCE(?4, claim), onsen_item = COALESCE(onsen_item, ?5) WHERE id = ?1 AND state != 'stopped'", rusqlite::params![id, replies, session, claim, row])?;
                }
                Ok(())
            })
            .await;
        if let Err(e) = r {
            tracing::error!("{}: stopped claims could not be stored: {e}", self.name);
        }
    }

    /// Completes the claims whose turn ended, once the session is at rest (onsen-claims.ts `statusRecord`).
    async fn settle(&mut self) {
        if self.stopped.is_empty() {
            return;
        }
        let now = now_ms();
        let running = self.phase == Phase::Turn;
        let mut count: Option<Option<usize>> = None;
        for mut s in std::mem::take(&mut self.stopped) {
            let (Some(claim), Some(at)) = (s.claim.clone(), s.at) else {
                // Its claim is not known yet, or it waits for the session's next final Stop.
                self.stopped.push(s);
                continue;
            };
            // The session it ran in is gone (another one is the main now): nothing more can come of that turn.
            let departed = self.session.is_some() && s.session.is_some() && self.session != s.session;
            if !departed {
                if running || self.phase == Phase::Unknown || now < at + SETTLE_MS {
                    self.stopped.push(s);
                    continue;
                }
                let background = *count.get_or_insert_with(|| self.background_agents());
                match background {
                    // Not knowable: it stays stopped, and is looked at again.
                    None => {
                        self.stopped.push(s);
                        continue;
                    }
                    Some(n) if n > 0 => {
                        tracing::info!("{}: row {} is not completed yet: {n} background sub-agent(s) of the session still at work", self.name, s.row);
                        self.report(&Claim { item: s.row.clone(), claim }, "background", json!({})).await;
                        s.at = None;
                        self.stopped.push(s);
                        continue;
                    }
                    Some(_) => {}
                }
            }
            self.report(&Claim { item: s.row.clone(), claim: claim.clone() }, "completed", s.replies.clone()).await;
            // Remembered as finished once Onsen has answered the report (`acknowledged`); until then, closing.
            self.closing.insert(s.row.clone(), claim);
            self.mark(vec![s.id], "done").await;
        }
        if self.stopped.iter().any(|s| s.claim.is_some() && s.at.is_some()) {
            self.wake_in(Duration::from_secs(if running { 15 } else { 3 }));
        }
    }

    /// How many background sub-agents of the main session wrote to their records lately (onsen-status.ts
    /// `backgroundAgents`). None: not knowable (no record of the session to look beside).
    fn background_agents(&self) -> Option<usize> {
        let record = self.main_transcript()?;
        let dir = record.parent()?;
        let sub = dir.join(record.file_stem()?).join("subagents");
        let since = now_ms() - BG_AGENT_ACTIVE_MS;
        let entries = match std::fs::read_dir(&sub) {
            Ok(entries) => entries,
            // No sub-agent ever ran in this session.
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && dir.exists() => return Some(0),
            Err(_) => return None,
        };
        let mut n = 0;
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            let Some(modified) = entry.metadata().ok().and_then(|m| m.modified().ok()).and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()) else { continue };
            if (modified.as_millis() as i64) < since {
                continue;
            }
            // One that the session waits for in the foreground is not background work.
            let meta = std::fs::read_to_string(path.with_extension("meta.json")).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok());
            let shape = meta.as_ref().map(|m| &m["requestShape"]);
            if shape.is_some_and(|v| !(v.is_null() || *v == false || *v == "" || *v == 0) && *v != "background") {
                continue;
            }
            n += 1;
        }
        Some(n)
    }

    /// The prompt whose turn was taken as ended runs on (another Stop hook held it): what it held is held again
    /// (onsen-claims.ts `continued`, lanes-main.ts `continueTurn`).
    fn continued(&mut self, prompt: &str) {
        let mut back = 0;
        for s in std::mem::take(&mut self.stopped) {
            if s.at.is_some() && s.turn.as_deref() == Some(prompt) && s.session == self.session {
                back += 1;
                match s.was {
                    Was::Bound(item) => self.bound.push(item),
                    Was::Direct(mut d) => {
                        d.claim = s.claim;
                        d.bound = Some(prompt.to_string());
                        self.direct.push(*d);
                    }
                }
            } else {
                self.stopped.push(s);
            }
        }
        if back > 0 {
            tracing::info!("{}: turn {prompt} went on after its Stop; {back} item(s) held again", self.name);
            let (store, bound, direct): (_, Vec<i64>, Vec<i64>) = (self.store.clone(), self.bound.iter().map(|i| i.id).collect(), self.direct.iter().map(|d| d.id).collect());
            tokio::spawn(async move {
                let _ = store
                    .call(move |c| {
                        for id in bound {
                            c.execute("UPDATE item SET state = 'bound' WHERE id = ?1 AND state = 'stopped'", [id])?;
                        }
                        for id in direct {
                            c.execute("UPDATE item SET state = 'direct' WHERE id = ?1 AND state = 'stopped'", [id])?;
                        }
                        Ok(())
                    })
                    .await;
            });
        }
    }

    /// The session that had the directly pushed messages is gone, or its account refused the turn: Onsen offers them again.
    async fn drop_direct(&mut self, why: &'static str) {
        let mut ids = Vec::new();
        for d in std::mem::take(&mut self.direct) {
            if let Some(claim) = &d.claim {
                let extra = if why == "usage_limit" { json!({ "retry_after": null }) } else { json!({ "half_done": self.turn_worked }) };
                self.report(&Claim { item: d.row.clone(), claim: claim.clone() }, why, extra).await;
            }
            ids.push(d.id);
        }
        self.mark(ids, "done").await;
    }

    /// Under a usage wall (lanes-main.ts `wallAllows`, `personNow`): the person's own message goes into the session at
    /// once, whatever the wall says, with no pace and no waiting (Joey, 12-12: 「額度上限禁止擋我打字給他們的路」). A row this
    /// very process already refused waits for another process or for the wall's end. Anything else that is fresh may
    /// measure the account once a minute.
    fn wall_allows(&self, person: bool, onsen_item: Option<&str>) -> bool {
        wall_allows(self.wall_since.is_some(), onsen_item.is_some_and(|id| self.wall_refused.contains(id)), person, now_ms() - self.wall_refused_at)
    }

    /// The keeper (`usage_wall.py`) decides whether the account is inside a usage wall and writes it to
    /// `~/.claude/usage-wall/<key>.json`; this reads it as the per-agent daemon does (usage-wall.ts `readWallState`): only a
    /// file with an episode, updated under 180 s ago (and not from the future), while `<dir>/OFF` is absent; the file
    /// named after the tmux session first, else the freshest one that names this agent. Read at most every 5 s.
    fn keeper_state(&mut self) -> Option<Keeper> {
        let now = now_ms();
        if now - self.keeper_read_at < 5_000 {
            return self.keeper.clone();
        }
        self.keeper_read_at = now;
        self.keeper = (|| {
            let dir = std::path::PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".claude/usage-wall");
            if dir.join("OFF").exists() {
                return None;
            }
            let at = |row: &Value, field: &str| row[field].as_str().and_then(crate::render::parse_iso);
            let read = |path: &std::path::Path| -> Option<(i64, Value)> {
                let row: Value = serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()?;
                let updated = at(&row, "updated_at")?;
                let fresh = now - updated < WALL_FILE_FRESH_MS && updated - now < WALL_FILE_FRESH_MS;
                (fresh && row["episode"].as_str().is_some_and(|e| !e.is_empty())).then_some((updated, row))
            };
            let mut found: Option<(i64, Value)> = None;
            if let Some(tmux) = &self.deps.tmux {
                let key: String = tmux.chars().map(|c| if c.is_ascii_alphanumeric() || "._-".contains(c) { c } else { '_' }).collect();
                found = read(&dir.join(format!("{key}.json"))).filter(|(_, row)| row["tmux"].as_str() == Some(tmux.as_str()));
            }
            if found.is_none() {
                for entry in std::fs::read_dir(&dir).ok()?.flatten() {
                    let name = entry.file_name().to_string_lossy().to_string();
                    if !name.ends_with(".json") || name.starts_with('.') || name.contains(".held-") {
                        continue;
                    }
                    if let Some((updated, row)) = read(&entry.path()) {
                        if row["agent"].as_str() == Some(self.name.as_str()) && found.as_ref().is_none_or(|(best, _)| updated > *best) {
                            found = Some((updated, row));
                        }
                    }
                }
            }
            let (_, row) = found?;
            let in_wall = row["in_wall"] == true;
            let (transcript, hook) = (at(&row, "last_transcript_wall"), at(&row, "last_wall_at"));
            let last_wall = match (in_wall, transcript, hook) {
                (true, Some(t), Some(h)) => Some(t.max(h)),
                _ => transcript.or(hook),
            };
            Some(Keeper { in_wall, cleared: at(&row, "cleared_at"), last_wall })
        })();
        self.keeper.clone()
    }

    /// The connection an item belongs on: the conversation's, or the one for colleagues and programs when the agent has it.
    fn side(&self, meta: &Value) -> &'static str {
        if meta["via"] == "local-inject" && self.deps.inbox { "inbox" } else { "tg" }
    }

    /// The newest event stream of a connection, once Claude Code has had the time to put its handler on it.
    fn ready(&self, side: &str) -> Option<mpsc::Sender<Value>> {
        let now = now_ms();
        // Only the main's own stream is pushed to. Another Claude Code in the same folder (a headless run the agent started,
        // a second window) connects to the same ports; what is pushed to it is lost to the main. A stream whose opener is
        // not known yet, or while the main's process is not known, counts (lanes-proc: an unknown peer still counts).
        let mains = |key: &String, no: u64| match (self.main_pid, self.stream_peers.get(key)) {
            (Some(main), Some((n, pid))) if *n == no => *pid == main,
            _ => true,
        };
        self.streams
            .iter()
            .filter(|(key, (no, opened, role, _))| (*role == side || *role == "all") && now - *opened >= STREAM_READY.as_millis() as i64 && mains(key, *no))
            .max_by_key(|(_, (no, ..))| *no)
            .map(|(_, (.., stream))| stream.clone())
    }

    /// Idle with something waiting: start a turn with the oldest item. The rest follows at the turn's first boundary.
    async fn pump(&mut self) {
        self.settle().await;
        self.push_persons().await;
        if !self.direct.is_empty() && now_ms() - self.direct_swept_at >= DIRECT_SWEEP.as_millis() as i64 {
            self.sweep_direct(json!({ "session_id": "main" }), false).await;
        }
        if self.phase == Phase::Unknown && !self.probed && !self.streams.is_empty() {
            self.probed = true;
            self.learn_phase().await;
        }
        if self.phase != Phase::Idle || self.stalled || !self.offered.is_empty() {
            return;
        }
        // Each item goes on its own connection and on no other. The tag the model sees names the connection: a message
        // of the person's pushed on the colleagues' connection would arrive as a colleague's. One whose connection is
        // not there stays where it is; it goes in at the next turn's boundary, or here when the connection is back.
        // The keeper's word counts both ways (lanes-main.ts `wallDelivery`): a wall it reports is a wall here even before
        // this process is refused, and its clear after this process's last refusal ends the wall here.
        if let Some(k) = self.keeper_state() {
            if k.in_wall {
                if self.wall_since.is_none() {
                    self.wall_since = Some(now_ms());
                    tracing::warn!("{}: inside a usage wall (the keeper says so)", self.name);
                }
                self.wall_refused_at = self.wall_refused_at.max(k.last_wall.unwrap_or(0));
            } else if self.wall_since.is_some() && k.cleared.is_some_and(|at| at / 1000 >= self.wall_refused_at / 1000) {
                self.wall_since = None;
                self.wall_refused.clear();
                tracing::info!("{}: the usage wall is over (the keeper says so)", self.name);
            }
        }
        let item = self.queued.iter().position(|i| self.ready(self.side(&i.meta)).is_some() && self.wall_allows(i.from_owner, i.claim.as_ref().map(|c| c.item.as_str()))).and_then(|at| self.queued.remove(at));
        let Some(item) = item else {
            // Nothing of our own to start a turn with: the next row is asked of Onsen, off the agent's queue, one request at a time.
            if !self.claiming && self.may_take(false).await {
                let ids = self.pick(false, usize::MAX, 1);
                if let (false, Some(member)) = (ids.is_empty(), self.deps.member.clone()) {
                    self.waiting.retain(|w| !ids.contains(&w.row.id));
                    self.claiming = true;
                    let (files, owner, me) = (self.deps.files.clone(), self.look(), self.tx.clone());
                    tokio::spawn(async move {
                        let got = fetch_taken(member, files, owner, ids, Duration::from_secs(5), Duration::from_secs(10)).await;
                        let _ = me.send(Msg::Taken(got)).await;
                    });
                    return;
                }
            }
            if self.wall_since.is_some() && (!self.queued.is_empty() || !self.waiting.is_empty()) {
                // Something waits for the wall's pace or for its end: look again when the pace allows, and at the keeper's file meanwhile.
                let pace = (self.wall_refused_at + WALL_PACE.as_millis() as i64 - now_ms()).clamp(1_000, 5_000);
                self.wake_in(Duration::from_millis(pace as u64));
            }
            // Something waits for a later time: come back then.
            if let Some(at) = self.waiting.iter().filter_map(|w| w.r.not_before).min() {
                self.wake_in(Duration::from_millis((at - now_ms()).clamp(100, 3_600_000) as u64));
            }
            return;
        };
        self.offer(item).await;
    }

    /// One item is written on its own connection's stream: it starts the idle session's next turn.
    async fn offer(&mut self, item: Item) {
        let mut meta = item.meta.as_object().cloned().unwrap_or_default();
        meta.insert("did".into(), json!(item.key));
        let note = json!({ "jsonrpc": "2.0", "method": "notifications/claude/channel", "params": { "content": item.body, "meta": meta } });
        let sent = self.ready(self.side(&item.meta)).is_some_and(|stream| stream.try_send(note).is_ok());
        if !sent {
            match &item.claim {
                Some(claim) => {
                    self.report(claim, "not_taken", json!({})).await;
                    self.forget(item.id).await;
                }
                None => self.queued.push_front(item),
            }
            return;
        }
        self.offer_no += 1;
        let (no, me, id, wait) = (self.offer_no, self.tx.clone(), item.id, if item.claim.is_some() { CLAIM_WAIT } else { OFFER_WAIT });
        self.offered.push(item);
        self.mark(vec![id], "offered").await;
        tokio::spawn(async move {
            tokio::time::sleep(wait).await;
            let _ = me.send(Msg::OfferExpired(no)).await;
        });
    }

    async fn report(&self, claim: &Claim, outcome: &str, extra: Value) {
        if let Some(member) = &self.deps.member {
            member.report(&claim.item, &claim.claim, outcome, extra).await;
        }
    }

    async fn forget(&self, id: i64) {
        if let Err(e) = self.store.call(move |c| c.execute("DELETE FROM item WHERE id = ?1", [id])).await {
            tracing::error!("{}: a returned row could not be removed: {e}", self.name);
        }
    }

    async fn mark(&self, ids: Vec<i64>, state: &'static str) {
        if !ids.is_empty() {
            write_state(&self.store, ids, state).await
        }
    }

    async fn save_turn(&self) {
        let (agent, phase, session, tool_open, since) = (self.name.clone(), self.phase.as_str(), self.session.clone(), self.tool_open.clone(), self.since);
        let r = self
            .store
            .call(move |c| {
                c.execute(
                    "INSERT INTO turn(agent, phase, session, tool_open, since) VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT(agent) DO UPDATE SET phase = ?2, session = ?3, tool_open = ?4, since = ?5",
                    rusqlite::params![agent, phase, session, tool_open, since],
                )
            })
            .await;
        if let Err(e) = r {
            tracing::error!("{}: the turn state could not be stored: {e}", self.name);
        }
    }
}

/// What a delivered item means for the end of its turn (lanes.ts `eventObligations`, lanes-main.ts `aidItem`): the person
/// is owed one line about a message of theirs and about a colleague's request; the colleague who asked is owed an answer.
/// A notice (`no_reply`) and the node's own lines owe nobody.
fn turn_item(key: &str, body: &str, meta: &Value, row: Option<String>, from_owner: bool) -> TurnItem {
    let text = |k: &str| meta[k].as_str().unwrap_or("").to_string();
    let no_reply = meta["no_reply"] == "true" || meta["no_reply"] == true;
    let mesh = meta["via"] == "local-inject";
    let user = text("user");
    let system = user == "lanes" || user == "onsen-node" || user.is_empty();
    let kind = if !text("message_id").is_empty() && !mesh { "tg" } else if !text("btcc_msg_id").is_empty() || mesh { "mesh" } else { "sys" };
    let person = from_owner || kind == "tg";
    let asks = mesh && !no_reply && !system && meta["verified"] != "false" && crate::render::known_agent(&user);
    let mid = [text("message_id"), text("btcc_msg_id")].into_iter().find(|m| !m.is_empty()).unwrap_or_else(|| key.to_string());
    TurnItem {
        key: key.to_string(), mid, kind, user: user.clone(), no_reply, system, body: clip(body).to_string(), row,
        chat: text("chat_id"), topic: Some(text("topic")).filter(|t| !t.is_empty()),
        owes_joey: person || asks,
        owes_peer: if asks { Some(user.to_lowercase()) } else { None },
    }
}

/// A copy with every string cut to `max` characters: what is kept of a tool call for the checks.
fn cut_strings(v: &Value, max: usize) -> Value {
    match v {
        Value::String(s) if s.chars().count() > max => Value::String(s.chars().take(max).collect()),
        Value::Array(a) => Value::Array(a.iter().map(|x| cut_strings(x, max)).collect()),
        Value::Object(o) => Value::Object(o.iter().map(|(k, x)| (k.clone(), cut_strings(x, max))).collect()),
        other => other.clone(),
    }
}

/// The process at the other end of a loopback connection, by the port it connected from. `ss` on Linux, `lsof` on macOS
/// (the per-agent daemon does the same, once a stream). This process itself holds the other end and is left out.
fn peer_pid(port: u16) -> Option<i64> {
    let me = std::process::id() as i64;
    let pids: Vec<i64> = if cfg!(target_os = "macos") {
        let out = std::process::Command::new("/usr/sbin/lsof").args(["-nP", &format!("-iTCP:{port}"), "-sTCP:ESTABLISHED", "-Fp"]).output().ok()?;
        String::from_utf8_lossy(&out.stdout).lines().filter_map(|l| l.strip_prefix('p')?.parse().ok()).collect()
    } else {
        let out = std::process::Command::new("ss").args(["-H", "-tnp", &format!("sport = :{port}")]).output().ok()?;
        String::from_utf8_lossy(&out.stdout).split("pid=").skip(1).filter_map(|rest| rest.split(|c: char| !c.is_ascii_digit()).next()?.parse().ok()).collect()
    };
    pids.into_iter().find(|pid| *pid != me)
}

fn wall_allows(walled: bool, refused_by_this_process: bool, person: bool, since_last_refusal_ms: i64) -> bool {
    if !walled {
        return true;
    }
    if refused_by_this_process {
        return false;
    }
    person || since_last_refusal_ms >= WALL_PACE.as_millis() as i64
}

/// What the main's own record shows of messages written into the session: which of their tags (`did="<key>"`) appear in
/// it (the last 4 MiB), and when the model last wrote (a genuine assistant record in the last 64 KiB: not an API error's
/// stand-in, not a synthetic one), in milliseconds, 0 for never. None: the record cannot be read.
fn transcript_evidence(path: &std::path::Path, keys: &[String], back: u64) -> Option<(std::collections::HashSet<String>, i64)> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = std::fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    // In the record the tag sits inside a JSON string: its quotes are escaped. Read a piece at a time, each piece
    // overlapping the one before by the longest tag, so that the look-back costs no more memory than one piece.
    let needles: Vec<(String, Vec<u8>)> = keys.iter().map(|key| (key.clone(), format!("did=\\\"{key}\\\"").into_bytes())).collect();
    let overlap = needles.iter().map(|(_, n)| n.len()).max().unwrap_or(0);
    let mut seen = std::collections::HashSet::new();
    if !needles.is_empty() {
        file.seek(SeekFrom::Start(len.saturating_sub(back))).ok()?;
        let mut piece = vec![0u8; 1024 * 1024 + overlap];
        let mut kept = 0;
        loop {
            let read = file.read(&mut piece[kept..]).ok()?;
            if read == 0 {
                break;
            }
            let filled = kept + read;
            for (key, needle) in &needles {
                if !seen.contains(key) && piece[..filled].windows(needle.len()).any(|w| w == needle.as_slice()) {
                    seen.insert(key.clone());
                }
            }
            kept = overlap.min(filled);
            piece.copy_within(filled - kept..filled, 0);
        }
    }
    let mut tail = Vec::new();
    file.seek(SeekFrom::Start(len.saturating_sub(64 * 1024))).ok()?;
    file.read_to_end(&mut tail).ok()?;
    let tail: &[u8] = if len > 64 * 1024 { tail.iter().position(|b| *b == b'\n').map(|at| &tail[at + 1..]).unwrap_or(&[]) } else { &tail };
    let mut newest = 0;
    for line in tail.split(|b| *b == b'\n').filter(|l| !l.is_empty()) {
        let Ok(row) = serde_json::from_slice::<Value>(line) else { continue };
        if row["type"] != "assistant" || row["isApiErrorMessage"] == true || row["message"]["model"] == "<synthetic>" {
            continue;
        }
        if let Some(at) = row["timestamp"].as_str().and_then(crate::render::parse_iso) {
            newest = newest.max(at);
        }
    }
    Some((seen, newest))
}

/// Looks, from the end of the main's transcript backwards, for the assistant record that made this tool call. At most
/// the last 1 MiB is read. Left out: a line that is not whole, one of 256 KiB or more, one that does not parse, a side
/// chain's, a sub-agent's, one of another session or another prompt. A quotation of the id (in a text, in a tool's input
/// or result) proves nothing: only a `tool_use` block of an assistant message does.
fn main_tool_use(path: &std::path::Path, session: Option<&str>, prompt: Option<&str>, id: &str) -> &'static str {
    use std::io::{Read, Seek, SeekFrom};
    const RANGE: u64 = 1024 * 1024;
    let Ok(mut file) = std::fs::File::open(path) else { return "unreadable" };
    let Ok(len) = file.metadata().map(|m| m.len()) else { return "unreadable" };
    let start = len.saturating_sub(RANGE);
    let mut bytes = Vec::new();
    if file.seek(SeekFrom::Start(start)).is_err() || file.read_to_end(&mut bytes).is_err() {
        return "unreadable";
    }
    let whole = bytes.ends_with(b"\n");
    let mut lines: Vec<&[u8]> = bytes.split(|b| *b == b'\n').collect();
    if !whole {
        lines.pop(); // the last line is still being written
    }
    if start > 0 && !lines.is_empty() {
        lines.remove(0); // the first one began before the range
    }
    for line in lines.iter().rev() {
        if line.is_empty() || line.len() >= 256 * 1024 {
            continue;
        }
        let Ok(row) = serde_json::from_slice::<Value>(line) else { continue };
        if row["type"] != "assistant" || row["isSidechain"] == true || !row["agentId"].is_null() || !row["agent_id"].is_null() {
            continue;
        }
        if session.is_some_and(|s| row["sessionId"].as_str().is_some_and(|other| other != s)) || prompt.is_some_and(|p| row["promptId"].as_str().is_some_and(|other| other != p)) {
            continue;
        }
        if row["message"]["content"].as_array().is_some_and(|blocks| blocks.iter().any(|b| b["type"] == "tool_use" && b["id"] == id)) {
            return "main";
        }
    }
    "not_found"
}

/// The interactive Claude Code session running in this workspace, when its own registry entry says it is idle.
/// `~/.claude/sessions/<pid>.json` is written by Claude Code: `cwd`, `kind`, `sessionId`, `status`. With `want`, only that session.
fn registered_idle(workspace: &std::path::Path, want: Option<&str>) -> Option<(String, i64)> {
    let dir = std::path::PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".claude/sessions");
    let mut idle = Vec::new();
    for entry in std::fs::read_dir(dir).ok()?.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Some(row) = std::fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) else { continue };
        let pid = row["pid"].as_i64().or_else(|| row["pid"].as_str().and_then(|p| p.parse().ok())).unwrap_or(0);
        let here = row["cwd"].as_str().is_some_and(|cwd| std::path::Path::new(cwd) == workspace);
        if !here || row["kind"] != "interactive" || pid <= 1 || unsafe { libc::kill(pid as i32, 0) } != 0 {
            continue;
        }
        let Some(session) = row["sessionId"].as_str() else { continue };
        if want.is_some_and(|w| w != session) {
            continue;
        }
        // Any live interactive session here that is not idle settles it: nothing is started on a guess.
        if row["status"] != "idle" {
            return None;
        }
        idle.push((session.to_string(), pid));
    }
    if idle.len() == 1 { idle.pop() } else { None }
}

async fn write_state(store: &Store, ids: Vec<i64>, state: &'static str) {
    let r = store
        .call(move |c| {
            let tx = c.transaction()?;
            let column = match state {
                "bound" => "bound_at",
                "done" => "done_at",
                _ => "queued_at",
            };
            for id in ids {
                tx.execute(&format!("UPDATE item SET state = ?1, {column} = ?2 WHERE id = ?3"), rusqlite::params![state, now_ms(), id])?;
            }
            tx.commit()
        })
        .await;
    if let Err(e) = r {
        tracing::error!("item state {state} could not be stored: {e}");
    }
}

/// Does the session's record end with a closed turn? Walking back from the end, the first record that is a prompt,
/// an answer or the end-of-turn mark decides. Anything unreadable means "not known", which is not "closed".
fn turn_closed(path: &std::path::Path) -> bool {
    use std::io::{Read, Seek, SeekFrom};
    let Ok(mut f) = std::fs::File::open(path) else { return false };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let from = len.saturating_sub(1024 * 1024);
    let mut buf = Vec::new();
    if f.seek(SeekFrom::Start(from)).is_err() || f.read_to_end(&mut buf).is_err() || !buf.ends_with(b"\n") {
        return false;
    }
    let text = String::from_utf8_lossy(&buf);
    for line in text.lines().rev() {
        let Ok(row) = serde_json::from_str::<Value>(line) else { return false };
        if row["isSidechain"] == true || !row["agentId"].is_null() {
            continue;
        }
        // A slash command typed at the prompt (/mcp, /model…) leaves user records of its own. They are not a turn.
        let typed = row["message"]["content"].as_str().unwrap_or("").trim_start();
        let local = row["isMeta"] == true || ["<local-command-", "<command-name>", "<command-message>"].iter().any(|mark| typed.starts_with(mark));
        match (row["type"].as_str(), row["subtype"].as_str()) {
            (Some("system"), Some("turn_duration")) => return true,
            (Some("user"), _) if local => {}
            (Some("user" | "assistant"), _) => return false,
            _ => {}
        }
    }
    false
}

/// The ids of our own messages inside a prompt: every `did="…"` attribute.
fn dids(prompt: &str) -> Vec<&str> {
    prompt.split("did=\"").skip(1).filter_map(|rest| rest.split('"').next()).collect()
}

/// At most BODY_MAX characters, cut between characters, never inside one.
/// The cut for a body that rides into a running turn with a hook's answer (the per-agent daemon's `BODY_MAX`). A message
/// written on the stream, which starts a turn or is queued by Claude Code, goes whole.
fn clip(body: &str) -> &str {
    match body.char_indices().nth(BODY_MAX) {
        Some((at, _)) => &body[..at],
        None => body,
    }
}

fn tag(item: &Item) -> String {
    tag_of(&item.key, &item.body, &item.meta, item.from_owner)
}

fn tag_of(key: &str, body: &str, meta: &Value, from_owner: bool) -> String {
    let mut attrs = String::new();
    if let Some(meta) = meta.as_object() {
        for (k, v) in meta {
            let v = match v {
                Value::String(s) => s.clone(),
                Value::Null => continue,
                other => other.to_string(),
            };
            if !v.is_empty() && k.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
                attrs.push_str(&format!(" {k}=\"{}\"", v.replace('"', "&quot;")));
            }
        }
    }
    let owner = if from_owner { format!("\n{OWNER_LINE}") } else { String::new() };
    // The model tells who speaks by this name: the conversation, or the colleagues' and programs' connection.
    let source = if meta["via"] == "local-inject" { "agent-inbox" } else { "telegram" };
    format!("<channel source=\"{source}\"{attrs} did=\"{}\">\n{}\n</channel>{owner}", key, clip(body))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cut_never_splits_a_character() {
        let body = "停".repeat(BODY_MAX - 1) + "🔴🔴";
        assert!(clip(&body).ends_with("🔴"));
        assert_eq!(clip(&body).chars().count(), BODY_MAX);
    }

    #[test]
    fn under_a_usage_wall_the_persons_message_always_goes_in() {
        // No wall: everything goes.
        assert!(wall_allows(false, false, false, 0) && wall_allows(false, true, true, 0));
        // The person's own message: at once, no pace, no waiting for the wall's end.
        assert!(wall_allows(true, false, true, 0));
        // Anything else that is fresh measures the account once a minute.
        assert!(!wall_allows(true, false, false, 59_999));
        assert!(wall_allows(true, false, false, 60_000));
        // What this very process already refused is not typed in again: it waits for another process or the end, the person's too.
        assert!(!wall_allows(true, true, true, 3_600_000));
        assert!(!wall_allows(true, true, false, 3_600_000));
    }

    #[test]
    fn a_written_message_is_read_when_its_tag_is_recorded_and_the_model_wrote_after() {
        let dir = std::env::temp_dir().join(format!("onsen-node-evidence-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("main.jsonl");
        let queued = r#"{"type":"queue-operation","content":"<channel source=\"plugin:telegram-http:telegram-http\" chat_id=\"7\" did=\"o81\">hi</channel>"}"#;
        let model = |at: &str, extra: &str| format!(r#"{{"type":"assistant","timestamp":"{at}"{extra},"message":{{"model":"claude-x","content":[]}}}}"#);
        let keys = vec!["o81".to_string(), "o82".to_string()];
        std::fs::write(&path, format!("{queued}\n{}\n", model("2026-12-26T12:00:05.000Z", ""))).unwrap();
        let (seen, newest) = transcript_evidence(&path, &keys, 4 * 1024 * 1024).unwrap();
        assert!(seen.contains("o81") && !seen.contains("o82"));
        assert_eq!(Some(newest), crate::render::parse_iso("2026-12-26T12:00:05.000Z"));
        // An API error's stand-in and a synthetic record are not the model writing.
        std::fs::write(&path, format!("{queued}\n{}\n{}\n", model("2026-12-26T12:00:06.000Z", r#","isApiErrorMessage":true"#), r#"{"type":"assistant","timestamp":"2026-12-26T12:00:07.000Z","message":{"model":"<synthetic>","content":[]}}"#)).unwrap();
        assert_eq!(transcript_evidence(&path, &keys, 4 * 1024 * 1024).unwrap().1, 0);
        assert!(transcript_evidence(&dir.join("absent.jsonl"), &keys, 4 * 1024 * 1024).is_none());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_tool_call_is_proved_from_the_mains_own_record() {
        let dir = std::env::temp_dir().join(format!("onsen-node-tooluse-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("main.jsonl");
        let call = |id: &str, extra: &str| format!(r#"{{"type":"assistant","sessionId":"s1","promptId":"p1"{extra},"message":{{"content":[{{"type":"tool_use","id":"{id}","name":"Bash","input":{{}}}}]}}}}"#);
        let quote = r#"{"type":"user","sessionId":"s1","message":{"content":[{"type":"tool_result","tool_use_id":"toolu_main","content":"toolu_side toolu_main"}]}}"#;
        std::fs::write(&path, format!("{}\n{}\n{}\n{}\n", call("toolu_main", ""), call("toolu_side", r#","isSidechain":true"#), call("toolu_other", r#","agentId":"a1""#), quote)).unwrap();
        // The main's own call is found; a side chain's and a sub-agent's are not; a quotation proves nothing.
        assert_eq!(main_tool_use(&path, Some("s1"), Some("p1"), "toolu_main"), "main");
        assert_eq!(main_tool_use(&path, Some("s1"), Some("p1"), "toolu_side"), "not_found");
        assert_eq!(main_tool_use(&path, Some("s1"), Some("p1"), "toolu_other"), "not_found");
        // A record of another session or another prompt does not count.
        assert_eq!(main_tool_use(&path, Some("s2"), Some("p1"), "toolu_main"), "not_found");
        assert_eq!(main_tool_use(&path, Some("s1"), Some("p2"), "toolu_main"), "not_found");
        // A line still being written is not read; a file that is not there is unreadable.
        std::fs::write(&path, call("toolu_half", "")).unwrap();
        assert_eq!(main_tool_use(&path, Some("s1"), Some("p1"), "toolu_half"), "not_found");
        assert_eq!(main_tool_use(&dir.join("absent.jsonl"), None, None, "toolu_main"), "unreadable");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_closed_turn_is_read_from_the_record() {
        let dir = std::env::temp_dir().join(format!("onsen-node-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("s.jsonl");
        let end = r#"{"type":"assistant","message":{"content":[]}}
{"type":"system","subtype":"stop_hook_summary"}
{"type":"system","subtype":"turn_duration"}
{"type":"file-history-snapshot"}
"#;
        std::fs::write(&path, end).unwrap();
        assert!(turn_closed(&path));
        // The three records a slash command leaves do not open a turn.
        let slash = r#"{"type":"user","promptId":"p","isMeta":true,"message":{"content":"<local-command-caveat>x"}}
{"type":"user","promptId":"p","message":{"content":"<command-name>/mcp</command-name>"}}
{"type":"user","promptId":"p","message":{"content":"<local-command-stdout>Reconnected"}}
"#;
        std::fs::write(&path, format!("{end}{slash}")).unwrap();
        assert!(turn_closed(&path));
        // A real prompt does, and so does an answer under way; a half-written last line decides nothing.
        std::fs::write(&path, format!("{end}{{\"type\":\"user\",\"promptId\":\"q\",\"message\":{{\"content\":\"hello\"}}}}\n")).unwrap();
        assert!(!turn_closed(&path));
        std::fs::write(&path, format!("{end}{{\"type\":\"sys")).unwrap();
        assert!(!turn_closed(&path));
        assert!(!turn_closed(&dir.join("absent.jsonl")));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn our_ids_are_found_in_a_prompt() {
        assert_eq!(dids("<channel source=\"onsen\" did=\"m-1\">a</channel>\n<channel did=\"m-2\">"), ["m-1", "m-2"]);
    }
}
