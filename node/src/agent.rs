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
/// [p7] S17. The local lease and generation retry are in pf7_offer.
/// A row taken for the main that no turn has taken in is given back after this long (onsen-claims.ts: the take plus 20 s).
const CLAIM_WAIT: Duration = Duration::from_secs(20);
/// Claude Code registers its channel handler up to a second after the stream opens and drops what came earlier.
const STREAM_READY: Duration = Duration::from_millis(2500);
/// The hook errors that mean the account cannot use the model (the per-agent daemon's `ACCOUNT_WALL`, onsen-resume.ts:9).
const ACCOUNT_WALL: [&str; 6] = ["rate_limit", "billing_error", "account_on_hold", "authentication_failed", "oauth_org_not_allowed", "cloud_credential_error"];
/// Under a usage wall a fresh item that is not the person's may measure the account once in this long after the last refusal (usage-wall.ts:19-21).
const WALL_PACE: Duration = Duration::from_secs(60);
/// A message written into the session is taken as read when its tag is in the main's transcript and the model has
/// written since (server.ts 1533-1610, receipt.ts, liveness.ts). Looked for every 30 s. Not there after 90 s, or there
/// with no later output after 600 s: written again. There is no limit to the writes of a person's message, and it is
/// never counted as read without that evidence (Joey TG 10508: no cap may stand between him and the session).
const DIRECT_SWEEP: Duration = Duration::from_secs(30);
const RECEIPT_GRACE_MS: i64 = 90_000;
const CONSUME_GRACE_MS: i64 = 600_000;
/// When the session's record is looked at for a message just written: this long after the write, then every DIRECT_SWEEP.
const DIRECT_LOOKS_MS: [i64; 3] = [1000, 3000, 10_000];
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
    #[serde(default, deserialize_with = "pf7_registration::pid")] // [p7] S3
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
    pub tool_timeout_ms: Option<Value>,
    pub interrupted: Option<bool>,
    pub tool_brief: Option<Value>, // [s2]
    pub watch_hash: Option<String>, // [s2]
    pub watch_command_clipped: Option<bool>, // [s2]
    #[serde(default)]
    pub hook_version: Value,
    #[serde(skip)]
    pub lr3_rules: Option<crate::lr3_::context::Ticket>,
    pub task_list_id: Option<String>,
    pub channel_dids: Option<Vec<String>>,
    #[serde(skip)]
    pub lg4_accepted: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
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
    // [p7] S9. Pending rows remain queued until the owning prompt is rechecked.
    local: Vec<i64>,
    generation: u64,
    session: Option<String>,
    prompt: Option<String>,
    closing: bool,
    check: bool,
}

/// A row Onsen gave, rendered, its pictures fetched: ready to be stored and delivered.
pub struct Prepared {
    row: Row,
    r: Rendered,
    claim: String,
}

#[path = "pf7_receive.rs"] mod pf7_receive;
#[path = "pf7_versions.rs"] mod pf7_versions;
#[path = "pf7_recover.rs"] mod pf7_recover;
#[path = "pf7_offer.rs"] mod pf7_offer;
#[path = "pf7_wall.rs"] mod pf7_wall;
#[path = "pf7_delivery.rs"] mod pf7_delivery;
#[path = "pf7_resume.rs"] mod pf7_resume;
#[path = "pf7_context.rs"] mod pf7_context;
#[path = "pf7_prompt.rs"] mod pf7_prompt;
#[path = "pf7_pull.rs"] mod pf7_pull;
#[path = "pf7_private.rs"] mod pf7_private;
#[path = "pf7_registration.rs"] mod pf7_registration;
#[path = "pf7_registry.rs"] mod pf7_registry;
#[path = "pf7_authority.rs"] mod pf7_authority;

pub enum Msg {
    Hook(HookEvent, oneshot::Sender<Answer>),
    Enqueue(NewItem, oneshot::Sender<bool>),
    /// Rows Onsen lists as waiting for this member.
    Waiting(Vec<Row>),
    /// A waiting row's pictures are in the agent's files (or could not be taken).
    Fetched(String, i64, Rendered), // [p7] S13
    Resume(String, pf7_resume::Retake), // [p7] S12
    /// Onsen answered a report of a claim.
    Acked(crate::onsen::Ack),
    /// Is the agent's queue being worked? Answered at once.
    Ping(oneshot::Sender<()>),
    /// The session wrote this Onsen message: it answers what the turn holds.
    Replied(String),
    /// The connection it belongs to, its session id, the port its opener connected from.
    StreamOpen(&'static str, String, Option<crate::pf7_proc::Socket>, oneshot::Sender<mpsc::Receiver<Value>>),
    /// The process that opened a stream, once looked up.
    StreamPeer(String, u64, i64),
    StreamClosed(String, u64),
    CloseStream(String),
    Deaf(&'static str, String, oneshot::Sender<bool>),
    Caller(&'static str, String, oneshot::Sender<bool>),
    /// Onsen gave the claim on a row that was pushed into the session before asking.
    Claimed(String, String),
    /// The row asked of Onsen to start a turn with (nothing, when Onsen gave none).
    Taken(Vec<String>, Vec<Prepared>), // [p7] S16
    Capacity(u64), // [p7] S16
    /// The rows asked of Onsen for a hook's answer, and where the answer goes.
    Pulled(Pull, Vec<Prepared>, oneshot::Sender<Answer>),
    OfferExpired(u64),
    Wake,
    /// The process is being replaced: every stream is ended so that its connection closes. Claude Code connects again at once.
    EndStreams(oneshot::Sender<()>),
    Snapshot(oneshot::Sender<Value>),
    Authority(String, oneshot::Sender<pf7_authority::Verdict>), // [p7] S2
    Registry(Option<pf7_registry::Candidate>), // [p7] S4
    Checking(Vec<String>, bool), // [p7] S20
    LateGrants(Vec<crate::onsen::Taken>), // [p7] S20
    Assembled(Vec<Row>), // [p7] S20
    CancelResume(String, bool), // [p7] S20
    Returned(String), // [p7] S20
    GroupGone(Vec<String>), // [p7] S20
    KeeperChanged(Option<i64>), // [p7] S14
    ItemIndex(oneshot::Sender<HashMap<String, i64>>), // [p7] S19
    EditQueued(String, String, String, Value, oneshot::Sender<Vec<String>>), // [p7] S19
    HoldOffers(i64), // [p7] S5
    CommandDone(Vec<Row>), // [c1] A4 a declined command resumes ordinary delivery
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
    pub screen_session: Option<String>,
}

#[derive(Clone)]
pub struct Handle {
    pub(crate) tx: mpsc::Sender<Msg>,
    pub status: watch::Receiver<Status>,
    pub lr3_streams: crate::lr3_::delivery::Streams,
    pub memory_facts: watch::Sender<Value>, // [g2] A27
    pub commands: Option<Arc<crate::commands::Ctl>>, // [c1] A1
    pub(crate) cmd2_offers: crate::cmd2_resume::Offers, // [c2]
    pub(crate) cmd2_controls: Arc<crate::cmd2_self::Controls>, // [c2]
    pub screens: crate::scr1_::runtime::Hub,
    pub screen: Arc<crate::scr2_::Screen>, // [s2]
    pub controls: Option<Arc<crate::scr3_screen::control::Controls>>, // [s3]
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
        let rows = crate::scr3_screen::control::separate(self, rows); // [s3]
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
    pub async fn stream(&self, role: &'static str, session: String, peer: Option<crate::pf7_proc::Socket>) -> Option<mpsc::Receiver<Value>> {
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
    kind: String,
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
        pf7_delivery::inbound(row, self, access.as_ref()) // [p7] S13 S21
    }
}

/// Asks Onsen for rows and fetches their pictures. Runs off the agent's queue: nothing else of the agent waits for it.
async fn fetch_taken(member: Arc<Member>, files: Option<std::path::PathBuf>, look: Look, groups: pf7_receive::Batches, hook: bool, tx: mpsc::Sender<Msg>, picture: Duration) -> Vec<Prepared> { // [p7] S20
    let mut out = Vec::new();
    for t in pf7_receive::receive(member.clone(), groups, hook, tx).await { // [p7] S20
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
    episode: String,
    reset: Option<String>,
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
    /// Onsen was told it is in the session (`in_session`): only once the session's own record shows it arrived.
    told: bool,
    /// When the session's record took it in (the record's own time), once seen.
    seen_at: Option<i64>,
    /// How many times the record was looked at for it since the last write (looks come 1, 3 and 10 s after a write, then every 30 s).
    looks: u8,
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
    // [p7] S13. Attachments are filled asynchronously for this version.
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
    pub settings: Option<crate::config::AgentConf>,
    pub lab: bool,
    pub machine: String,
    pub commands: Option<Arc<crate::commands::Ctl>>, // [c1] A1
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
    /// When a look at the keeper's file was last scheduled during a wall.
    wall_looked_at: i64,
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
    lr3_streams: crate::lr3_::delivery::Streams,
    auth: pf7_authority::Authority,
    gap: pf7_registry::Gap,
    private: pf7_private::Private,
    recent_local: Vec<Item>,
    receipts: pf7_resume::Receipts,
    wall: pf7_wall::Wall,
    memory_facts: watch::Receiver<Value>, // [g2] A27
    cmd2_offers: crate::cmd2_resume::Offers, // [c2]
    cmd2_controls: Arc<crate::cmd2_self::Controls>, // [c2]
    screens: crate::scr1_::runtime::Hub,
    screen: Arc<crate::scr2_::Screen>, // [s2]
    offers: pf7_offer::Offers,
    grouped: Vec<String>,
    versions: pf7_versions::Versions,
    groups: pf7_receive::Groups,
}

pub async fn spawn(name: String, store: Store, deps: Deps) -> Res<Handle> {
    let commands = deps.commands.clone(); // [c1] A1
    let (tx, mut rx) = mpsc::channel(256);
    let (status, status_rx) = watch::channel(Status::default());
    let lr3_streams = crate::lr3_::delivery::Streams::default(); // [r3] A53
    let (memory_facts, facts) = watch::channel(Value::Null); // [g2] A27
    let cmd2_offers = crate::cmd2_resume::Offers::default(); // [c2]
    let cmd2_starts = crate::cmd2_starts::Starts::load(&name, &store, deps.access.as_deref().and_then(std::path::Path::parent)).await; // [c2]
    let cmd2_controls = crate::cmd2_self::Controls::new(deps.member.as_ref().map_or(name.as_str(), |m| m.name.as_str()), cmd2_starts.clone()); // [c2]
    let screens = crate::scr1_::runtime::Hub::default(); // [s1]
    let screen = crate::scr2_::Screen::new(&name, store.clone()); // [s2]
    let mut a = Agent {
        screen: screen.clone(), // [s2]
        auth: Default::default(), gap: Default::default(), private: Default::default(), recent_local: Vec::new(), receipts: Default::default(), wall: Default::default(), offers: Default::default(), grouped: Vec::new(), versions: Default::default(), groups: Default::default(),
        name, store, deps, tx: tx.clone(), status, phase: Phase::Unknown, since: now_ms(), session: None, transcript: None, main_pid: None, turn: None, turn_since: 0, turn_worked: false,
        turn_replies: Vec::new(), last_turn: None, tool_open: None, tool_since: 0, queued: VecDeque::new(), waiting: Vec::new(), finished: Default::default(), closing: Default::default(), wall_looked_at: 0, stopped: Vec::new(), offered: Vec::new(), offer_no: 0,
        stalled: false, waking: false, probed: false, bound: Vec::new(), streams: HashMap::new(), stream_peers: HashMap::new(), quiet: HashMap::new(), wall_since: None, wall_refused_at: 0, wall_refused: std::collections::HashSet::new(), direct: Vec::new(), turn_items: Vec::new(), turn_outputs: Vec::new(), turn_calls: VecDeque::new(), prev_turn_since: None, carried: (Vec::new(), Vec::new()), owed_hold: None, turn_watched: false, keeper: None, keeper_read_at: 0, claiming: false, direct_swept_at: 0, stream_no: 0, hooks: 0, delivered: 0,
        lr3_streams: lr3_streams.clone(),
        memory_facts: facts, // [g2] A27
        cmd2_offers: cmd2_offers.clone(), // [c2]
        cmd2_controls: cmd2_controls.clone(), // [c2]
        screens: screens.clone(),
    };
    a.reload().await?;
    pf7_registry::watch(&a); // [p7] S4
    crate::commands::claim::recover(commands.as_deref()).await?; // [c1] A5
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
    Ok(Handle { tx, status: status_rx, commands, cmd2_offers, cmd2_controls, // [c1] A1 [c2]
        screens, // [s1]
        screen, // [s2]
        controls: None, // [s3]
        memory_facts, // [g2] A27
        lr3_streams, // [r3] A53
    })
}

impl Agent {
    async fn reload(&mut self) -> Res<()> {
        self.restore_main().await?; // [p7] S18
        self.read_versions().await?; // [p7] S19
        self.read_wall().await?; // [p7] S15
        self.reload_receipts().await?; // [p7] S12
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
                    "SELECT id, key, body, meta, state, onsen_item, claim, from_owner, replies, session, kind FROM item WHERE agent = ?1 AND state IN ('queued', 'offered', 'bound', 'stopped') ORDER BY id",
                )?;
                let rows = q
                    .query_map([&name], |r| {
                        let meta: String = r.get(3)?;
                        let claim = match (r.get::<_, Option<String>>(5)?, r.get::<_, Option<String>>(6)?) {
                            (Some(item), Some(claim)) => Some(Claim { item, claim }),
                            _ => None,
                        };
                        let item = Item { id: r.get(0)?, key: r.get(1)?, body: r.get(2)?, meta: serde_json::from_str(&meta).unwrap_or(Value::Null), tries: 0, claim, from_owner: r.get(7)?, kind: r.get(10)? }; // [p7] S7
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
            self.direct.push(Direct { item: turn_item(&key, &body, &meta, Some(row.clone()), from_owner), row, id, claim, at, received: false, attempts: 1, note, bound: None, restored: true, told: false, seen_at: None, looks: 0 });
        }
        if !self.direct.is_empty() {
            self.restore_direct_groups().await?; // [p7] S20
            self.wake_in(Duration::from_secs(1));
        }
        if let Some((phase, session, tool_open, since)) = turn {
            self.phase = if self.deps.lab { Phase::parse(&phase) } else { Phase::Unknown }; // [p7] S3
            self.session = session.filter(|_| self.deps.lab); // [p7] S3
            self.tool_open = tool_open.filter(|_| self.deps.lab); // [p7] S3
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
        self.arm_countdown(); // [p7] S18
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
            held: self.grouped.iter().chain(&self.groups.checks).cloned().chain(self.offered.iter().chain(&self.bound).filter_map(|i| i.claim.as_ref().map(|c| c.item.clone())).chain(self.direct.iter().filter(|d| d.claim.is_some()).map(|d| d.row.clone())).chain(self.stopped.iter().filter(|s| s.claim.is_some()).map(|s| s.row.clone())).chain(self.closing.iter().filter(|(_, claim)| !claim.is_empty()).map(|(row, _)| row.clone())).chain(crate::commands::claim::held(self.deps.commands.as_deref()))).collect(), // [c1] A5 [p7] S20
            pending: self.queued.len() + self.waiting.len(),
            // The conversation's connection is the one that says a session is there to be woken.
            stream: self.ready("tg").is_some(), // [p7] S1
            turn_topics: self.turn_items.iter().filter(|t| t.kind == "tg").map(|t| (t.chat.clone(), t.mid.clone(), t.topic.clone())).collect(),
            screen_session: self.session.clone(),
        };
        self.cmd2_controls.publish(&next, self.main_pid, self.session.as_deref(), &self.streams, &self.stream_peers); // [c2] A54 A56
        self.status.send_if_modified(|now| {
            let changed = *now != next;
            if changed {
                *now = next;
            }
            changed
        });
    }

    async fn on(&mut self, m: Msg) {
        let command_checked = matches!(&m, Msg::CommandDone(_)); // [c1] A4
        let m = if let Msg::Assembled(rows) = m { self.groups.register(&rows); Msg::Waiting(rows) } else { m }; // [p7] S20
        match m {
            Msg::Checking(ids, pending) => self.groups.checking(ids, pending), // [p7] S20
            Msg::LateGrants(rows) => self.release_late(rows).await, // [p7] S20
            Msg::Assembled(_) => unreachable!(), // [p7] S20
            Msg::GroupGone(ids) => self.lose_group(ids), // [p7] S20
            Msg::Returned(id) => self.remember_back(&id), // [p7] S20
            Msg::CancelResume(id, withdrawn) => self.cancel_pending_resume(id, withdrawn).await, // [p7] S20
            Msg::Hook(ev, reply) => match self.on_hook(ev).await {
                Answer::Later(pull) => match self.deps.member.clone() {
                    // Onsen is asked off the queue: a person's message that arrives meanwhile is not kept waiting for the answer.
                    Some(member) => {
                        let (files, owner, me, ids) = (self.deps.files.clone(), self.look(), self.tx.clone(), self.groups.batches(&pull.ids)); // [p7] S20
                        tokio::spawn(async move {
                            let got = fetch_taken(member, files, owner, ids, true, me.clone(), Duration::from_secs(2)).await; // [p7] S20
                            let _ = me.send(Msg::Pulled(pull, got, reply)).await;
                        });
                    }
                    None => {
                        let _ = reply.send(Answer::Nothing); // [p7] S9
                    }
                },
                Answer::Check(v) if v.get("lg3_bash").is_some() => crate::lg3_ledger::guard::submit(self.deps.member.clone(), self.turn.clone(), v, reply), // [g3] A54
                answer => {
                    let _ = reply.send(answer);
                    self.pump().await;
                }
            },
            Msg::Pulled(pull, got, reply) => {
                let _ = reply.send(self.finish_wait(pull, got).await); // [p7] S9
                self.pump().await;
            }
            Msg::Taken(ids, got) => { // [p7] S16
                self.finish_take(ids, got).await; // [p7] S16
                self.pump().await; // [p7] S16
            }
            Msg::Capacity(n) => { self.capacity_ready(n); self.pump().await; } // [p7] S16
            Msg::Enqueue(new, reply) => {
                let _ = reply.send(self.enqueue(new).await);
                self.pump().await;
            }
            Msg::KeeperChanged(clear) => { self.keeper_changed(clear).await; self.pump().await; } // [p7] S14
            Msg::ItemIndex(reply) => { self.index_page(); let _ = reply.send(self.item_index()); } // [p7] S19
            Msg::EditQueued(chat, mid, text, at, reply) => { let _ = reply.send(self.edit_queued(chat, mid, text, at).await); } // [p7] S19
            Msg::Waiting(rows) | Msg::CommandDone(rows) => { // [c1] A4
                self.index_page(); // [p7] S19
                // A row whose completion is on its way to Onsen is neither new nor to be reported again.
                let rows: Vec<Row> = rows.into_iter().filter(|row| !self.closing.contains_key(&row.id)).collect();
                // Unread mail that came back to waiting in a newer version than the one confirmed finished is new again.
                let reopened: Vec<String> = rows.iter().filter(|row| self.finished.get(&row.id).is_some_and(|prior| row.kind == "mail" && row.raw["state"] == "waiting" && prior.is_none_or(|v| row.version > v))).map(|row| row.id.clone()).collect();
                for id in reopened {
                    self.forget_finished(id).await;
                }
                let (again, rows): (Vec<Row>, Vec<Row>) = rows.into_iter().partition(|row| self.finished.contains_key(&row.id));
                let again = crate::commands::entry::replay(self.deps.commands.as_ref(), again, &self.tx); // [c1] A5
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
                for mut row in rows { // [p7] S19
                    if self.receipt_listed(&row).await { continue; } // [p7] S12
                    if self.active_update(&row).await { continue; } // [p7] S19
                    // A row this node holds is not waiting, whatever an older listing says.
                    if self.offered.iter().chain(&self.bound).any(|i| i.claim.as_ref().is_some_and(|c| c.item == row.id)) || self.direct.iter().any(|d| d.row == row.id) || self.stopped.iter().any(|s| s.row == row.id) {
                        continue;
                    }
                    let mut row = crate::commands::entry::group_client(row); // [c1] A4
                    self.preserve_note(&mut row); // [p7] S19
                    let mut r = self.look().render(&row); // [p7] S13
                    if !command_checked { self.screen.arrived(&row); } // [s2] A26
                    if !command_checked && !self.waiting.iter().any(|w| w.row.id == row.id) && crate::commands::entry::intercept(self.deps.commands.as_ref(), &row, r.drop, &self.tx) { continue; } // [c1] A4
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
                    self.cmd2_controls.starts.arrived(&row); // [c2] A50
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
                    if !self.waiting.iter().any(|w| w.row.id == row.id && w.row.version >= row.version) { self.prepare_pictures(&row, &mut r); } // [p7] S13
                    match self.waiting.iter_mut().find(|w| w.row.id == row.id) {
                        Some(known) if known.row.version >= row.version => {}
                        Some(known) => *known = Waiting { row, r },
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
                            self.waiting.push(Waiting { row, r }); // [p7] S13
                        }
                    }
                }
                self.pump().await;
            }
            Msg::Acked(ack) => self.acknowledged(ack).await,
            Msg::Ping(reply) => {
                let _ = reply.send(());
            }
            Msg::Resume(id, got) => { self.retaken(id, got).await; } // [p7] S12
            Msg::Fetched(id, version, rendered) => { // [p7] S13
                if let Some(w) = self.waiting.iter_mut().find(|w| w.row.id == id && w.row.version == version) { w.r = rendered; } // [p7] S13
                self.pump().await;
            }
            Msg::Replied(id) => {
                if self.phase == Phase::Turn && !self.turn_replies.contains(&id) {
                    self.turn_replies.push(id)
                }
            }
            Msg::StreamPeer(session, no, pid) => {
                if self.streams.get(&session).is_some_and(|(n, ..)| *n == no) {
                    self.lr3_streams.register(&session, pid, &self.streams[&session].3); // [r3] A53
                    self.screens.note_peer(&session, pid); // [s1] A8
                    self.screen.permissions.peer(&session, no, pid); // [s2] A38
                }
                self.identify(session, no, pid); // [p7] S1
                self.pump().await; // [p7] S1
            }
            Msg::Registry(candidate) => { self.registry_changed(candidate).await; self.pump().await; } // [p7] S4
            Msg::Authority(key, reply) => { let _ = reply.send(self.verdict(&key)); } // [p7] S2
            Msg::HoldOffers(ms) => { self.auth.hold_until = now_ms() + ms; self.wake_in(Duration::from_millis(ms.max(0) as u64)); } // [p7] S5
            Msg::StreamOpen(role, session, peer, reply) => {
                let (tx, rx) = mpsc::channel(64);
                self.stream_no += 1;
                let (no, me, gone, session) = (self.stream_no, self.tx.clone(), tx.clone(), format!("{role}:{session}"));
                self.screen.permissions.stream(&session, no, tx.clone()); // [s2] A38
                self.lr3_streams.remove(&session); // [r3] A53
                self.streams.insert(session.clone(), (no, now_ms(), role, tx));
                if !self.deps.lab { // [p7] S1
                    let (me, key, known) = (self.tx.clone(), session.clone(), self.stream_peers.get(&session).map(|v| v.1));
                    tokio::spawn(async move {
                        let owner = match (known, peer) {
                            (Some(pid), _) => Some(pid),
                            (_, Some(socket)) => socket.claude().await,
                            _ => None,
                        };
                        if let Some(pid) = owner { let _ = me.send(Msg::StreamPeer(key, no, pid)).await; }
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
                self.screen.permissions.closed(&session, no); // [s2] A38
                if self.streams.get(&session).is_some_and(|(n, ..)| *n == no) {
                    self.lr3_streams.remove(&session); // [r3] A53
                    self.streams.remove(&session);
                    self.pump().await; // [p7] S1
                }
            }
            Msg::Caller(role, session, reply) => {
                let key = format!("{role}:{session}");
                let _ = reply.send(!self.verdict(&key).denied); // [p7] S2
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
                    // Onsen is told it is in the session only once the session's own record shows it (a write on the
                    // stream is not yet an arrival), with the record's time. Until then the claim is kept by the
                    // status record's held list.
                    let seen = self.direct.iter().find(|d| d.row == row).filter(|d| d.received && !d.told).map(|d| d.seen_at.unwrap_or(d.at));
                    if let Some(at) = seen {
                        if let Some(d) = self.direct.iter_mut().find(|d| d.row == row) {
                            d.told = true;
                        }
                        self.report(&claimed, "in_session", json!({ "session_id": "main", "at": crate::onsen::iso(at) })).await;
                    } else {
                        self.wake_in(Duration::from_millis(100));
                    }
                    self.publish();
                } else if let Some(s) = self.stopped.iter_mut().find(|s| s.row == row) {
                    // Its turn ended before Onsen answered: it is completed with the others, once the session is at rest.
                    s.claim = Some(claimed.claim.clone());
                    let (id, claim) = (s.id, claimed.claim.clone());
                    let _ = self.store.call(move |c| c.execute("UPDATE item SET claim = ?2 WHERE id = ?1", rusqlite::params![id, claim])).await;
                    let at = match &s.was {
                        Was::Direct(d) => d.seen_at.unwrap_or(d.at),
                        Was::Bound(_) => now_ms(),
                    };
                    self.report(&claimed, "in_session", json!({ "session_id": "main", "at": crate::onsen::iso(at) })).await;
                    self.wake_in(Duration::from_millis(200));
                } else if self.closing.contains_key(&row) || self.finished.contains_key(&row) {
                    // Its turn ended before Onsen answered.
                    self.closing.insert(row.clone(), claimed.claim.clone());
                    self.report(&claimed, "completed", json!({ "session_id": "main" })).await;
                } else if self.wall_refused.contains(&row) { // [p7] S15
                    self.report(&claimed, "usage_limit", self.retry_after()).await; // [p7] S15
                } else {
                    // The session that had it is gone or was refused: Onsen offers the row again.
                    self.report(&claimed, "not_taken", json!({})).await;
                }
            }
            Msg::OfferExpired(no) => { // [p7] S17
                self.expire(no).await; // [p7] S17
                self.pump().await;
            }
            Msg::Wake => {
                self.waking = false;
                self.pump().await
            }
            Msg::CloseStream(key) => {
                self.screen.transport_close(&key, false); // [s2] A39
                self.lr3_streams.remove(&key); // [r3] A53
                self.streams.remove(&key);
                self.forget_peer(&key); // [p7] S1
                self.pump().await; // [p7] S16
                self.quiet.remove(&key);
            }
            Msg::EndStreams(reply) => {
                self.screens.stop(); // [s1] A8, A18
                self.screen.permissions.end_streams(); // [s2] A39
                self.lr3_streams.clear(); // [r3] A53
                self.streams.clear();
                self.observe_ready(); // [p7] S17
                let _ = reply.send(());
            }
            Msg::Snapshot(reply) => {
                let _ = reply.send(json!({
                    "agent": self.name, "phase": self.phase.as_str(), "session": self.session, "turn": self.turn, "tool_open": self.tool_open,
                    "queued": self.queued.len(), "waiting": self.waiting.len(), "offered": self.offered.len(), "bound": self.bound.len(),
                    "streams": self.streams.len(), "streams_tg": self.streams.values().filter(|s| s.2 != "inbox" && !s.3.is_closed()).count(), // [c1] A9
                    "main_stream": self.session.as_ref().is_some_and(|s| !s.is_empty()) && self.streams.iter().any(|(key, (no, _, role, stream))| *role != "inbox" && !stream.is_closed() && self.stream_peers.get(key).is_some_and(|(n, pid)| n == no && Some(*pid) == self.main_pid)), // [c1] A9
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

    async fn enqueue(&mut self, mut new: NewItem) -> bool {
        if let Some(answer) = self.supply(&mut new).await { return answer; } // [p7] S7
        let private = pf7_private::label(&new.kind); // [p7] S7
        let (agent, key, kind, body, meta) = (self.name.clone(), new.key.clone(), new.kind.clone(), new.body.clone(), new.meta.to_string());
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
                self.queued.push_back(Item { id, key: new.key, body: new.body, meta: new.meta, tries: 0, claim: None, from_owner: false, kind: new.kind });
                !private // [p7] S7
            }
            Err(e) => {
                tracing::error!("{}: a message could not be stored: {e}", self.name);
                false
            }
        }
    }

    /// Is the tool call that just ended the main session's own? Its id must be found in an assistant record of the main's
    /// own transcript (docs/main-tool-pull.md): `main`, or why not (`missing_id`, `no_transcript`, `unreadable`, `not_found`).
    async fn check_main_tool(&self, tool_use_id: &str) -> &'static str {
        if tool_use_id.trim().is_empty() { // [p7] S9
            return "missing_id";
        }
        let Some(path) = self.main_transcript() else { return "no_transcript" };
        let (id, session, prompt) = (tool_use_id.to_string(), self.session.clone(), self.turn.clone());
        tokio::task::spawn_blocking(move || main_tool_use(&path, session.as_deref(), prompt.as_deref(), &id)).await.unwrap_or("unreadable")
    }

    /// The main session's own record: the path a hook registered, else the place Claude Code keeps this workspace's
    /// sessions, by the session we hold.
    fn main_transcript(&self) -> Option<std::path::PathBuf> {
        self.transcript_file() // [p7] S3
    }

    /// Which of the messages written straight into the session have been read. `at_stop`: a turn just ended well.
    async fn sweep_direct(&mut self, replies: Value, at_stop: bool) {
        self.direct_swept_at = now_ms();
        if self.direct.is_empty() {
            return;
        }
        let keys: Vec<String> = self.direct.iter().filter(|d| !d.received).map(|d| d.delivery_tag().to_owned()).collect(); // [p7] S20
        let mut replayed = std::collections::HashSet::new(); // [p7] S20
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
            if let Some(at) = seen.get(d.delivery_tag()) { // [p7] S20
                d.received = true;
                d.seen_at = d.seen_at.or(Some(if *at > 0 { *at } else { now }));
            } else if !d.received {
                d.looks = d.looks.saturating_add(1);
            }
            // Onsen is told it is in the session once the record shows it, with the record's own time.
            if let (true, false, Some(claim)) = (d.received, d.told, d.claim.clone()) {
                d.told = true;
                self.report(&Claim { item: d.row.clone(), claim }, "in_session", json!({ "session_id": "main", "at": crate::onsen::iso(d.seen_at.unwrap_or(d.at)) })).await;
            }
            if d.received && *newest > d.at {
                self.finish_direct(d, replies.clone()).await;
                continue;
            }
            let grace = if d.received { CONSUME_GRACE_MS } else { RECEIPT_GRACE_MS };
            if now - d.at > grace {
                if replayed.contains(d.delivery_tag()) || self.ready("tg").is_some_and(|stream| stream.try_send(d.note.clone()).is_ok()) { // [p7] S20
                    replayed.insert(d.delivery_tag().to_owned()); // [p7] S20
                    tracing::warn!("{}: a message written {} s ago is not {} in the session's record: written again (write {})", self.name, (now - d.at) / 1000, if d.received { "followed by any output" } else { "seen" }, d.attempts + 1);
                    d.attempts += 1;
                    d.at = now;
                    d.received = false;
                    d.looks = 0;
                }
            }
            self.direct.push(d);
        }
        if let Some(after) = self.next_look(now_ms()) {
            self.wake_in(Duration::from_millis(after.max(50) as u64 + 50));
        }
    }

    /// How long until the session's record is to be looked at again for the messages written into it: 1, 3 and 10 s
    /// after a write for one not seen yet, then every 30 s. None: nothing is waiting.
    fn next_look(&self, now: i64) -> Option<i64> {
        self.direct
            .iter()
            .map(|d| match DIRECT_LOOKS_MS.get(d.looks as usize) {
                Some(at) if !d.received => d.at + at - now,
                _ => self.direct_swept_at + DIRECT_SWEEP.as_millis() as i64 - now,
            })
            .min()
    }

    /// Onsen answered a report (onsen-claims.ts `acknowledged`): a completion it accepted and shows completed is
    /// remembered, with the version; a row it shows waiting again is new again; the claim is settled either way.
    async fn acknowledged(&mut self, ack: crate::onsen::Ack) {
        crate::commands::claim::ack(self.deps.commands.as_deref(), &ack); // [c1] A5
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
    fn set_phase(&mut self, phase: Phase) {
        if self.phase != phase {
            self.groups.advance(); // [p7] S20
            self.phase = phase;
            self.since = now_ms();
        }
    }

    fn open_turn(&mut self, id: Option<String>) {
        self.cmd2_controls.prompt(id.as_deref()); // [c2] A54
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

    async fn on_hook(&mut self, mut ev: HookEvent) -> Answer {
        self.screens.main_event(&ev, self.main_pid); // [s1] A11
        self.hooks += 1;
        let event = if ev.hook_event_name.is_empty() { ev.event.clone() } else { ev.hook_event_name.clone() }; // [p7] S3
        let name = event.as_str();
        let (was_pid, was_session, child) = (self.main_pid, self.session.clone(), ev.sub || ev.agent_id.as_ref().is_some_and(|a| !a.is_empty())); // [c2] A50: the main as it was before this hook
        let guarded = self.guard_hook(name, &mut ev).await; // [p7] S3 S5 S6
        let as_main = match &guarded { None => true, Some(Answer::Session(ok)) => *ok && name == "SessionStart", Some(Answer::Check(v)) => name == "SessionStart" && v["accepted"] == true, _ => false }; // accepted as the main's hook
        if !child && (as_main || name == "SessionEnd") { self.cmd2_controls.starts.hook(name, &ev, was_pid, was_session.as_deref()).await; } // [c2] A50 (its own check of pid and session for SessionEnd)
        if as_main && name == "SessionStart" { self.cmd2_offers.release(); } // [c2] A22
        if as_main { crate::lr3_::context::accepted(&ev, name, self.session.as_deref(), self.main_pid).await; } // [r3] A47
        if let Some(answer) = guarded { return answer; }
        let before = (self.phase, self.session.clone(), self.tool_open.clone());
        self.screen.hook(name, &ev, self.session.as_deref(), self.main_pid); // [s2] A26 A29
        let answer = match name {
            "UserPromptSubmit" => {
                crate::lg4_core::mail::accepted(&ev); // [g4] A71
                self.submission(&ev).await; // [p7] S11
                // Onsen is told a directly written message is in the session once this prompt shows it arrived (01e997a).
                let tell: Vec<(String, String, i64)> = self.direct.iter().filter(|d| d.received && !d.told).filter_map(|d| Some((d.row.clone(), d.claim.clone()?, d.seen_at.unwrap_or(d.at)))).collect();
                for (row, claim, at) in tell {
                    if let Some(d) = self.direct.iter_mut().find(|d| d.row == row) {
                        d.told = true;
                    }
                    self.report(&Claim { item: row, claim }, "in_session", json!({ "session_id": "main", "at": crate::onsen::iso(at) })).await;
                }
                Answer::Nothing
            }
            // A tool event proves a turn is running, whatever we knew before (the node may have started in the middle of it).
            "PreToolUse" => {
                if let Some(gate) = crate::lg3_ledger::guard::main_gate(self.deps.member.as_deref(), &ev) { return gate } // [g3] A54
                self.begin_prompt(ev.prompt_id, None, false).await; // [p7] S11
                let speaks = ev.tool_name.as_deref().is_some_and(|n| n.ends_with("__reply") || n.ends_with("__send_to_agent"));
                self.tool_open = ev.tool_name.or(ev.tool_use_id);
                self.tool_since = now_ms();
                // Before a reply or a message to a colleague goes out, the script checks it against the turn's own tool results.
                if speaks { Answer::Check(json!({ "turn": self.turn_facts() })) } else { Answer::Nothing }
            }
            "PostToolUse" | "PostToolUseFailure" => {
                if !self.deps.lab && ev.prompt_id.as_deref().is_none_or(str::is_empty) { return Answer::Nothing; } // [p7] S9
                self.begin_prompt(ev.prompt_id.clone(), None, false).await; // [p7] S11
                self.tool_open = None;
                self.turn_worked = true;
                if name == "PostToolUse" {
                    self.note_call(&ev);
                }
                // Something is handed over at a tool's end only when the tool call is proved to be the main's own: a
                // background sub-agent can share the main's prompt, and what it is handed never reaches the main
                // (docs/main-tool-pull.md). Unproved, everything stays queued for the next proved tool call or the turn's end.
                let waits = self.queued.iter().any(|i| self.can_pull(i, false, now_ms())) || self.waiting.iter().any(|w| pf7_pull::program(&w.row, now_ms())); // [p7] S9
                if name != "PostToolUse" || !waits {
                    Answer::Nothing
                } else {
                    let id = ev.tool_use_id.clone().unwrap_or_default();
                    let check = self.check_main_tool(&id).await;
                    let short: String = id.chars().take(12).map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect(); // [p7] S9
                    if check == "main" {
                        tracing::info!("{}: pull event=PostToolUse tool_use_id={short} check=main", self.name);
                        match self.pull_boundary(false, false).await { // [p7] S9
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
                if !self.deps.lab && (self.phase != Phase::Turn || ev.prompt_id.is_none() || ev.prompt_id != self.turn) { return Answer::Nothing; } // [p7] S9
                self.tool_open = None;
                let delivered = if ev.phase.as_deref() == Some("final") { InTurn::Nothing } else { self.pull_boundary(true, ev.phase.as_deref() == Some("check")).await }; // [p7] S9
                if let InTurn::Later(pull) = delivered { return Answer::Later(pull); } // [p7] S9
                if let InTurn::Text(text) = delivered {
                    // The turn goes on with what arrived meanwhile. Each item blocks once, so this cannot loop.
                    self.open_turn(ev.prompt_id);
                    Answer::Block(format!("這一輪先不要結束。{text}"))
                } else if ev.phase.as_deref() == Some("check") {
                    // Nothing arrived meanwhile. The script is given the turn's facts for its own checks, and told what the turn still owes.
                    if ev.prompt_id.is_none() { Answer::Nothing } else { Answer::Check(self.stop_check().await) }
                } else {
                    let replies = json!({ "session_id": "main", "response_message_ids": self.turn_replies });
                    self.end_receipts("stop", replies.clone()).await; // [p7] S12
                    let mut ids = Vec::new();
                    // A claim told `background` settles again from this Stop.
                    for s in self.stopped.iter_mut().filter(|s| s.at.is_none() && s.session == self.session) {
                        s.at = Some(now_ms());
                        s.turn = self.turn.clone();
                    }
                    // What the turn held is completed once the session is seen at rest (`settle`), not at this moment:
                    // the same prompt may run on, and a background sub-agent may still be at work.
                    let private: Vec<String> = self.bound.iter().filter(|i| pf7_private::label(&i.kind)).map(|i| i.key.clone()).collect(); // [p7] S7
                    for item in std::mem::take(&mut self.bound) {
                        match item.claim.clone() {
                            Some(claim) => self.stopped.push(Stopped { row: claim.item, claim: Some(claim.claim), id: item.id, turn: self.turn.clone(), session: self.session.clone(), at: Some(now_ms()), replies: replies.clone(), was: Was::Bound(item) }),
                            None => { ids.push(item.id); self.recent_local.push(item); } // [p7] S11
                        }
                    }
                    self.mark(ids, "done").await;
                    for key in private { self.private_done(&key).await; } // [p7] S7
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
                    self.successful_stop().await; // [p7] S15
                    self.set_phase(Phase::Idle);
                    Answer::Nothing
                }
            }
            "StopFailure" => {
                if ev.prompt_id.is_some() { self.begin_prompt(ev.prompt_id.clone(), None, false).await; } // [p7] S15
                self.tool_open = None;
                let error = ev.error.as_ref().map(|e| e.as_str().map(str::to_string).unwrap_or_else(|| e.to_string())).unwrap_or_else(|| "unknown".into());
                if ACCOUNT_WALL.contains(&error.as_str()) {
                    self.account_refused(&error).await; // [p7] S15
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
            let person = pf7_pull::person(&w.row); // [p7] S13
            if person || self.offers.in_flight.contains(&w.row.id) || (in_turn && (!pf7_pull::program(&w.row, now) || w.row.kind == "call" && self.same_call(w.r.meta["user"].as_str().unwrap_or_default()))) || w.r.not_before.is_some_and(|t| t > now) {
                continue;
            }
            // To start a turn with it, its own connection has to be there. Inside a turn it goes in with the hook's answer.
            if !in_turn && self.ready(self.side(&w.r.meta)).is_none() {
                continue;
            }
            if !self.wall_allows(false, Some(&w.row.id)) || self.active_wall() && w.row.raw["reason"].as_str().is_some_and(|r| r.starts_with("usage_limit")) { // [p7] S14
                continue;
            }
            let size = w.r.body.encode_utf16().count().min(BODY_MAX) + 400;
            if !ids.is_empty() && size > room {
                break;
            }
            room = room.saturating_sub(size);
            ids.push(w.row.id.clone());
        }
        self.available_groups(ids, at_most) // [p7] S20
    }

    /// Rows Onsen gave are stored before anything is done with them: one that cannot be stored is given back.
    async fn store_taken(&mut self, prepared: Vec<Prepared>, state: &'static str) -> Vec<Item> {
        let mut out = Vec::new();
        for Prepared { row: taken, r, claim } in prepared {
            let key = format!("o{}", taken.id);
            if pf7_delivery::withdrawn(&r.meta) { pf7_delivery::sent_to_main(&self.name, &taken, &r.meta); } // [p7] S21
            let reference = self.versions.take_ref(&taken); // [p7] S19
            let (saved, version) = (reference.clone(), taken.version); // [p7] S19
            let row = (self.name.clone(), key.clone(), taken.kind.clone(), r.body.clone(), r.meta.to_string(), taken.id.clone(), claim.clone(), r.from_owner);
            let id = self
                .store
                .call(move |c| {
                    c.execute(
                        "INSERT INTO item(agent, key, kind, body, meta, state, queued_at, onsen_item, claim, from_owner) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                         ON CONFLICT(agent, key) DO UPDATE SET body = ?4, meta = ?5, state = ?6, queued_at = ?7, claim = ?9",
                        rusqlite::params![row.0, row.1, row.2, row.3, row.4, state, now_ms(), row.5, row.6, row.7],
                    )?;
                    pf7_versions::persist(c, &row.0, &row.1, &row.5, &saved, version)?; // [p7] S19
                    c.query_row("SELECT id FROM item WHERE agent = ?1 AND key = ?2", rusqlite::params![row.0, row.1], |r| r.get::<_, i64>(0))
                })
                .await;
            if id.is_ok() { self.index_delivery(&key, reference); } // [p7] S19
            match id {
                Ok(id) => out.push(Item { id, key, body: r.body, meta: r.meta, tries: 0, claim: Some(Claim { item: taken.id, claim }), from_owner: r.from_owner, kind: taken.kind }),
                Err(e) => {
                    // Not stored means not safe to deliver: give it back.
                    tracing::error!("{}: a taken row could not be stored: {e}", self.name);
                    self.report(&Claim { item: taken.id, claim }, "not_taken", json!({})).await;
                }
            }
        }
        out
    }

    // [p7] S9. pull_boundary handles both hook paths, including asynchronous Stop.
    /// Items that go into the running turn with a hook's answer: counted, told to Onsen, known to the end-of-turn check.
    /// `local`: the ones whose stored state still has to follow (the answer does not wait for the disk).
    async fn bind_now(&mut self, items: Vec<Item>, local: Vec<i64>) {
        self.record_bindings(&items).await; // [p7] S19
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
        let reference = self.versions.take_ref(&row); // [p7] S19
        let (saved, version) = (reference.clone(), row.version); // [p7] S19
        let stored = (self.name.clone(), key.clone(), row.kind.clone(), r.body.clone(), r.meta.to_string(), row.id.clone(), r.from_owner);
        let id = self
            .store
            .call(move |c| {
                c.execute(
                    "INSERT INTO item(agent, key, kind, body, meta, state, queued_at, onsen_item, claim, from_owner) VALUES (?1, ?2, ?3, ?4, ?5, 'direct', ?6, ?7, NULL, ?8)
                     ON CONFLICT(agent, key) DO UPDATE SET body = ?4, meta = ?5, state = 'direct', queued_at = ?6, claim = NULL",
                    rusqlite::params![stored.0, stored.1, stored.2, stored.3, stored.4, now_ms(), stored.5, stored.6],
                )?;
                pf7_versions::persist(c, &stored.0, &stored.1, &stored.5, &saved, version)?; // [p7] S19
                c.query_row("SELECT id FROM item WHERE agent = ?1 AND key = ?2", rusqlite::params![stored.0, stored.1], |r| r.get::<_, i64>(0))
            })
            .await
            .unwrap_or_else(|e| {
                tracing::error!("{}: a delivered message could not be stored: {e}", self.name);
                0
            });
        self.index_delivery(&key, reference); // [p7] S19
        let fact = turn_item(&key, &r.body, &r.meta, Some(row.id.clone()), r.from_owner);
        if in_turn && !self.turn_items.iter().any(|t| t.key == fact.key) {
            self.turn_items.push(fact.clone());
        }
        self.direct.push(Direct { item: fact, row: row.id.clone(), id, claim: None, at: now_ms(), received: false, attempts: 1, note, bound: None, restored: false, told: false, seen_at: None, looks: 0 });
        // The session's record is looked at 1, 3 and 10 s after the write, then every 30 s.
        self.wake_in(Duration::from_millis(1050));
        self.claim_later(row.id);
    }

    /// Onsen is told of a message that is already in the session, for as long as it takes.
    fn claim_later(&self, row: String) {
        let Some(member) = self.deps.member.clone() else { return };
        let me = self.tx.clone();
        tokio::spawn(async move {
            let (mut wait, mut tries) = (1, 0u32);
            loop {
                if let Some(t) = member.take(std::slice::from_ref(&row), Duration::from_secs(5)).await.pop() {
                    let _ = me.send(Msg::Claimed(row, t.claim)).await;
                    return;
                }
                tries += 1;
                // Never given up while Onsen has the row: only a row Onsen no longer knows ends it (asked now and then).
                if me.is_closed() || (tries % 20 == 0 && matches!(member.get(&format!("/v1/items/{}", crate::onsen::encode(&row)), Duration::from_secs(5)).await, Ok((404, _)))) {
                    return;
                }
                tokio::time::sleep(Duration::from_secs(wait)).await;
                wait = (wait * 2).min(30);
            }
        });
    }

    async fn bind(&mut self, items: Vec<Item>) {
        let ids = items.iter().map(|i| i.id).collect();
        self.record_bindings(&items).await; // [p7] S19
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
        crate::lg2_ledger::memory::stop_facts(&mut out, &self.memory_facts.borrow()); // [g2] A27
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
        self.end_receipts(why, json!({})).await; // [p7] S12
        let mut ids = Vec::new();
        let bound: Vec<Item> = std::mem::take(&mut self.bound);
        let offered: Vec<Item> = std::mem::take(&mut self.offered);
        for (item, was_bound) in bound.into_iter().map(|i| (i, true)).chain(offered.into_iter().map(|i| (i, false))) {
            match &item.claim {
                Some(claim) => {
                    let (outcome, extra) = match (was_bound, why) {
                        (_, "usage_limit") => self.limit_report(&claim.item), // [p7] S15
                        (false, _) => ("not_taken", json!({})),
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
            let person = pf7_pull::person(&w.row); // [p7] S13
            if !person || self.wall_refused.contains(&w.row.id) || self.direct.iter().any(|d| d.row == w.row.id) {
                at += 1;
                continue;
            }
            if let Some(sent) = self.push_group(at).await { if sent { continue; } return; } // [p7] S20
            let Waiting { row, r, .. } = self.waiting.remove(at); // [p7] S13
            let key = format!("o{}", row.id);
            let mut meta = r.meta.as_object().cloned().unwrap_or_default();
            meta.insert("did".into(), json!(key));
            let note = json!({ "jsonrpc": "2.0", "method": "notifications/claude/channel", "params": { "content": r.body, "meta": meta } });
            // The stream is looked up at the moment of each write: it may have closed, or turned out to be another process's, while a picture was fetched.
            if !self.ready("tg").is_some_and(|stream| stream.try_send(note).is_ok()) {
                // No stream of the main's to write to at this moment (closed, or full): the row stays, and is tried again shortly.
                self.waiting.insert(at, Waiting { row, r });
                self.watch_capacity("tg"); // [p7] S16
                return;
            }
            let in_turn = self.phase == Phase::Turn;
            pf7_delivery::sent_to_main(&self.name, &row, &r.meta); // [p7] S13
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
                let extra = if why == "usage_limit" { self.retry_after() } else { json!({ "half_done": self.turn_worked }) };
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
        self.allowed(person, onsen_item) // [p7] S14
    }

    /// The connection an item belongs on: the conversation's, or the one for colleagues and programs when the agent has it.
    fn side(&self, meta: &Value) -> &'static str {
        if pf7_delivery::withdrawn(meta) { return "tg"; } // [p7] S21
        if meta["via"] == "local-inject" && self.deps.inbox { "inbox" } else { "tg" }
    }

    fn ready(&self, side: &str) -> Option<mpsc::Sender<Value>> {
        self.ready_at(side, now_ms()) // [p7] S1
    }

    /// Idle with something waiting: start a turn with the oldest item. The rest follows at the turn's first boundary.
    async fn pump(&mut self) {
        self.promote_ready(); // [p7] S1
        self.refresh_wall().await; // [p7] S14: before anything is pushed (01e997a)
        // The keeper's clear lets in again what a person wrote and this process refused (01e997a; Joey TG 10508).
        if !self.wall_refused.is_empty() && self.keeper.as_ref().is_some_and(|k| !k.in_wall && k.cleared.is_some_and(|at| at / 1000 >= self.wall_refused_at / 1000)) {
            let persons: Vec<String> = self.waiting.iter().filter(|w| pf7_pull::person(&w.row)).map(|w| w.row.id.clone()).collect();
            self.wall_refused.retain(|id| !persons.contains(id));
        }
        // While a wall stands, the keeper's file is read again every few seconds: its clear must not wait for the next event.
        if self.wall_since.is_some() && now_ms() - self.wall_looked_at >= 4000 {
            self.wall_looked_at = now_ms();
            self.wake_in(Duration::from_secs(5));
        }
        self.push_persons().await; // [p7] S13
        self.observe_ready(); // [p7] S17
        self.settle().await;
        self.retry_receipts().await; // [p7] S12
        if self.next_look(now_ms()).is_some_and(|after| after <= 0) {
            self.sweep_direct(json!({ "session_id": "main" }), false).await;
        }
        // [p7] S4. Only a verified registry entry or main hook establishes a live registration.
        if self.claiming { return; } // [p7] S16
        if now_ms() < self.auth.hold_until { return; } // [p7] S5
        if self.cmd2_offers.held() || self.cmd2_controls.starts.quiet() { return; } // [c2] A22 A50
        if self.phase != Phase::Idle || self.stalled || !self.offered.is_empty() {
            return;
        }
        // Each item goes on its own connection and on no other. The tag the model sees names the connection: a message
        // of the person's pushed on the colleagues' connection would arrive as a colleague's. One whose connection is
        // not there stays where it is; it goes in at the next turn's boundary, or here when the connection is back.
        // [p7] S14. A clear is saved across replacement and spent by a successful offer only.
        let item = self.queued.iter().position(|i| self.ordinary(i)).and_then(|at| self.queued.remove(at)); // [p7] S16
        let Some(item) = item else {
            // Nothing of our own to start a turn with: the next row is asked of Onsen, off the agent's queue, one request at a time.
            if !self.claiming && self.may_take(false).await {
                let ids = self.pick(false, usize::MAX, 1);
                if let (false, Some(member)) = (ids.is_empty(), self.deps.member.clone()) {
                    self.record_take(&ids); // [p7] S16
                    let groups = self.groups.batches(&ids); // [p7] S20
                    self.waiting.retain(|w| !ids.contains(&w.row.id));
                    self.claiming = true;
                    let (files, owner, me) = (self.deps.files.clone(), self.look(), self.tx.clone());
                    tokio::spawn(async move {
                        let got = fetch_taken(member, files, owner, groups, false, me.clone(), Duration::from_secs(10)).await; // [p7] S20
                        let _ = me.send(Msg::Taken(ids, got)).await;
                    });
                    return;
                }
            }
            if self.active_wall() && (!self.queued.is_empty() || !self.waiting.is_empty()) { // [p7] S14
                // Something waits for the wall's pace or for its end: look again when the pace allows, and at the keeper's file meanwhile.
                let pace = (self.next_wall() - now_ms()).clamp(1_000, 5_000);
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
        let note = json!({ "jsonrpc": "2.0", "method": "notifications/claude/channel", "params": { "content": self.supplied(&item).unwrap_or(&item.body), "meta": meta } }); // [p7] S7
        let sent = self.ready(self.side(&item.meta)).is_some_and(|stream| stream.try_send(note).is_ok());
        if !sent {
            self.watch_capacity(self.side(&item.meta)); // [p7] S16
            match &item.claim {
                Some(claim) => {
                    self.remember_back(&claim.item); // [p7] S20
                    self.report(claim, "not_taken", json!({})).await;
                    self.forget(item.id).await;
                }
                None => self.queued.push_front(item),
            }
            return;
        }
        self.spend_probe(&item).await; // [p7] S14
        self.offer_no += 1;
        self.start_lease(item.claim.is_some()); // [p7] S17
        let id = item.id;
        self.offered.push(item);
        self.mark(vec![id], "offered").await;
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
    let asks = !pf7_delivery::withdrawn(meta) && mesh && !no_reply && !system && meta["verified"] != "false" && crate::render::known_agent(&user);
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

/// [p7] S1. Socket identity is resolved per connection by pf7_proc.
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
fn transcript_evidence(path: &std::path::Path, keys: &[String], back: u64) -> Option<(HashMap<String, i64>, i64)> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = std::fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    // In the record the tag sits inside a JSON string: its quotes are escaped. Read a piece at a time, each piece
    // overlapping the one before by the longest tag, so that the look-back costs no more memory than one piece.
    let needles: Vec<(String, Vec<u8>)> = keys.iter().map(|key| (key.clone(), format!("did=\\\"{key}\\\"").into_bytes())).collect();
    let overlap = needles.iter().map(|(_, n)| n.len()).max().unwrap_or(0);
    // Each tag found, with the time of the record that carries it (0: the record's line was not whole in the piece read).
    let mut seen: HashMap<String, i64> = HashMap::new();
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
                if seen.contains_key(key) {
                    continue;
                }
                if let Some(at) = piece[..filled].windows(needle.len()).position(|w| w == needle.as_slice()) {
                    let from = piece[..at].iter().rposition(|b| *b == b'\n').map(|i| i + 1);
                    let to = piece[at..filled].iter().position(|b| *b == b'\n').map(|i| at + i);
                    let time = match (from, to) {
                        (Some(from), Some(to)) => serde_json::from_slice::<Value>(&piece[from..to]).ok().and_then(|row| row["timestamp"].as_str().and_then(crate::render::parse_iso)),
                        _ => None,
                    };
                    seen.insert(key.clone(), time.unwrap_or(0));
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
    use std::os::unix::fs::OpenOptionsExt; // [p7] S9
    if id.trim().is_empty() { return "missing_id"; } // [p7] S9
    let Ok(mut file) = std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NONBLOCK).open(path) else { return "unreadable" }; // [p7] S9
    if !file.metadata().is_ok_and(|m| m.is_file()) { return "unreadable"; } // [p7] S9
    let Ok(len) = file.metadata().map(|m| m.len()) else { return "unreadable" };
    let start = len.saturating_sub(RANGE);
    let mut bytes = vec![0; (len - start) as usize]; // [p7] S9
    if file.seek(SeekFrom::Start(start)).is_err() || file.read_exact(&mut bytes).is_err() {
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
        if !pf7_pull::proof(&row, session, prompt) || !line.windows(id.len()).any(|s| s == id.as_bytes()) { continue; } // [p7] S9
        if row["message"]["content"].as_array().is_some_and(|blocks| blocks.iter().any(|b| b["type"] == "tool_use" && b["id"] == id)) {
            return "main";
        }
    }
    "not_found"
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
    pf7_prompt::attributes(prompt) // [p7] S11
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

// [p7] S10. Hook contexts are rendered by Agent::render_pull.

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
        assert!(seen.contains_key("o81") && !seen.contains_key("o82"));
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

#[cfg(test)]
#[path = "pf7_tests.rs"] mod pf7_tests;
