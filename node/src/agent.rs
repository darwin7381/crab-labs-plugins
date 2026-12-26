//! One agent: the state of its main turn and its delivery queue.
//!
//! The turn state comes from Claude Code's own hook events and from nothing
//! else. A message reaches the model in exactly one of three ways:
//!   idle        a channel notification on the MCP stream starts a turn;
//!   in a turn   the answer to the next PostToolUse hook carries it;
//!   at Stop     the Stop hook is answered with a block that carries it.
//! Each item is bound to a turn once, and done when that turn's Stop passes.

use std::collections::{HashMap, VecDeque};

use futures_util::FutureExt;
use rusqlite::OptionalExtension;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};

use crate::{now_ms, store::Store, Res};

/// Claude Code replaces a hook's additionalContext above 10,000 UTF-16 units by a file path and a preview.
pub const CONTEXT_MAX: usize = 9000;
const BODY_MAX: usize = 4000;
const OFFER_WAIT: std::time::Duration = std::time::Duration::from_secs(45);
const OFFER_TRIES: u32 = 3;
const HEAD: &str = "〔交給主線｜這一回合進行中送到的訊息，交給你接著處理。每則訊息的寄件人看 user，mesh 訊息看 verified。\
照平常處理：問的就回答，交代的就照做（能馬上做的現在做，其餘接在手上這一步之後），對話裡用 reply 回，mesh 用 send_to_agent 回；已經處理過的不用重做。〕";

/// The fields of a hook event this program reads. Everything else in the body
/// (tool input, tool output of any size) is skipped while parsing.
#[derive(Deserialize, Default)]
pub struct HookEvent {
    #[serde(default)]
    pub hook_event_name: String,
    pub session_id: Option<String>,
    pub prompt: Option<String>,
    pub tool_use_id: Option<String>,
    /// Set on events that come from a subagent of the session: not a boundary of the main turn.
    pub agent_id: Option<String>,
    pub error: Option<Value>,
}

pub struct NewItem {
    pub key: String,
    pub kind: String,
    pub body: String,
    pub meta: Value,
}

pub enum Msg {
    Hook(HookEvent, oneshot::Sender<Value>),
    Enqueue(NewItem, oneshot::Sender<bool>),
    StreamOpen(String, oneshot::Sender<mpsc::Receiver<Value>>),
    StreamClosed(String, u64),
    OfferExpired(u64),
    Snapshot(oneshot::Sender<Value>),
}

#[derive(Clone)]
pub struct Handle {
    tx: mpsc::Sender<Msg>,
}

impl Handle {
    async fn ask<T>(&self, make: impl FnOnce(oneshot::Sender<T>) -> Msg) -> Option<T> {
        let (tx, rx) = oneshot::channel();
        self.tx.send(make(tx)).await.ok()?;
        rx.await.ok()
    }
    pub async fn hook(&self, ev: HookEvent) -> Value {
        self.ask(|tx| Msg::Hook(ev, tx)).await.unwrap_or_else(|| json!({}))
    }
    pub async fn enqueue(&self, item: NewItem) -> bool {
        self.ask(|tx| Msg::Enqueue(item, tx)).await.unwrap_or(false)
    }
    pub async fn stream(&self, session: String) -> Option<mpsc::Receiver<Value>> {
        self.ask(|tx| Msg::StreamOpen(session, tx)).await
    }
    pub async fn snapshot(&self) -> Value {
        self.ask(Msg::Snapshot).await.unwrap_or(Value::Null)
    }
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Phase {
    /// No hook event seen since this agent was added: nothing is pushed.
    Unknown,
    Idle,
    Turn,
    /// The last turn ended on an API error (usage limit, overload): nothing is pushed until the next event.
    Walled,
}

impl Phase {
    fn as_str(self) -> &'static str {
        match self {
            Phase::Unknown => "unknown",
            Phase::Idle => "idle",
            Phase::Turn => "turn",
            Phase::Walled => "walled",
        }
    }
    fn parse(s: &str) -> Self {
        match s {
            "idle" => Phase::Idle,
            "turn" => Phase::Turn,
            "walled" => Phase::Walled,
            _ => Phase::Unknown,
        }
    }
}

struct Item {
    id: i64,
    key: String,
    body: String,
    meta: Value,
    tries: u32,
}

struct Agent {
    name: String,
    store: Store,
    tx: mpsc::Sender<Msg>,
    phase: Phase,
    session: Option<String>,
    tool_open: Option<String>,
    queued: VecDeque<Item>,
    offered: Vec<Item>,
    offer_no: u64,
    /// An offer failed OFFER_TRIES times: wait for the next event before trying again.
    stalled: bool,
    bound: Vec<Item>,
    streams: HashMap<String, (u64, mpsc::Sender<Value>)>,
    stream_no: u64,
    hooks: u64,
    delivered: u64,
}

pub async fn spawn(name: String, store: Store) -> Res<Handle> {
    let (tx, mut rx) = mpsc::channel(256);
    let mut a = Agent {
        name, store, tx: tx.clone(), phase: Phase::Unknown, session: None, tool_open: None, queued: VecDeque::new(),
        offered: Vec::new(), offer_no: 0, stalled: false, bound: Vec::new(), streams: HashMap::new(), stream_no: 0, hooks: 0, delivered: 0,
    };
    a.reload().await?;
    tokio::spawn(async move {
        while let Some(m) = rx.recv().await {
            // One agent's bug must not take the others down, nor this agent for good.
            if std::panic::AssertUnwindSafe(a.on(m)).catch_unwind().await.is_err() {
                tracing::error!("{}: a handler panicked; state is read again from the database", a.name);
                if let Err(e) = a.reload().await {
                    tracing::error!("{}: reload failed: {e}", a.name);
                }
            }
        }
    });
    Ok(Handle { tx })
}

impl Agent {
    async fn reload(&mut self) -> Res<()> {
        let name = self.name.clone();
        let (turn, rows) = self
            .store
            .call(move |c| {
                let turn = c
                    .query_row("SELECT phase, session, tool_open FROM turn WHERE agent = ?1", [&name], |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<String>>(2)?))
                    })
                    .optional()?;
                let mut q = c.prepare(
                    "SELECT id, key, body, meta, state FROM item WHERE agent = ?1 AND state IN ('queued', 'offered', 'bound') ORDER BY id",
                )?;
                let rows = q
                    .query_map([&name], |r| {
                        let meta: String = r.get(3)?;
                        Ok((Item { id: r.get(0)?, key: r.get(1)?, body: r.get(2)?, meta: serde_json::from_str(&meta).unwrap_or(Value::Null), tries: 0 }, r.get::<_, String>(4)?))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                Ok((turn, rows))
            })
            .await?;
        if let Some((phase, session, tool_open)) = turn {
            self.phase = Phase::parse(&phase);
            self.session = session;
            self.tool_open = tool_open;
        }
        self.queued.clear();
        self.offered.clear();
        self.bound.clear();
        let mut back = Vec::new();
        for (item, state) in rows {
            // What a running turn already holds stays with it. An offer whose prompt
            // arrives later is still recognised by its id, so it can wait in the queue.
            if state == "bound" && self.phase == Phase::Turn {
                self.bound.push(item)
            } else {
                if state != "queued" {
                    back.push(item.id)
                }
                self.queued.push_back(item)
            }
        }
        self.mark(back, "queued").await;
        Ok(())
    }

    async fn on(&mut self, m: Msg) {
        match m {
            Msg::Hook(ev, reply) => {
                let answer = self.on_hook(ev).await;
                let _ = reply.send(answer);
                self.pump().await;
            }
            Msg::Enqueue(new, reply) => {
                let _ = reply.send(self.enqueue(new).await);
                self.pump().await;
            }
            Msg::StreamOpen(session, reply) => {
                let (tx, rx) = mpsc::channel(64);
                self.stream_no += 1;
                let (no, me, gone) = (self.stream_no, self.tx.clone(), tx.clone());
                self.streams.insert(session.clone(), (no, tx));
                tokio::spawn(async move {
                    gone.closed().await;
                    let _ = me.send(Msg::StreamClosed(session, no)).await;
                });
                let _ = reply.send(rx);
                self.pump().await;
            }
            Msg::StreamClosed(session, no) => {
                if self.streams.get(&session).is_some_and(|(n, _)| *n == no) {
                    self.streams.remove(&session);
                }
            }
            Msg::OfferExpired(no) => {
                if no == self.offer_no && !self.offered.is_empty() {
                    let mut ids = Vec::new();
                    for mut item in self.offered.drain(..).rev() {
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
            Msg::Snapshot(reply) => {
                let _ = reply.send(json!({
                    "agent": self.name, "phase": self.phase.as_str(), "session": self.session, "tool_open": self.tool_open,
                    "queued": self.queued.len(), "offered": self.offered.len(), "bound": self.bound.len(),
                    "streams": self.streams.len(), "hooks": self.hooks, "delivered": self.delivered, "stalled": self.stalled,
                }));
            }
        }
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
                self.queued.push_back(Item { id, key: new.key, body: new.body, meta: new.meta, tries: 0 });
                true
            }
            Err(e) => {
                tracing::error!("{}: a message could not be stored: {e}", self.name);
                false
            }
        }
    }

    async fn on_hook(&mut self, ev: HookEvent) -> Value {
        self.hooks += 1;
        if ev.agent_id.is_some() {
            return json!({});
        }
        self.stalled = false;
        let before = (self.phase, self.session.clone(), self.tool_open.clone());
        let answer = match ev.hook_event_name.as_str() {
            "SessionStart" => {
                // A new session knows nothing of the old turn: what it held is delivered again.
                self.requeue().await;
                self.session = ev.session_id;
                self.phase = Phase::Idle;
                self.tool_open = None;
                json!({})
            }
            "UserPromptSubmit" => {
                self.session = ev.session_id.or(self.session.take());
                self.phase = Phase::Turn;
                self.tool_open = None;
                let ids = dids(ev.prompt.as_deref().unwrap_or(""));
                let mut taken = Vec::new();
                for item in self.offered.drain(..).rev() {
                    if ids.iter().any(|k| *k == item.key) {
                        taken.push(item)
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
                json!({})
            }
            // A tool event proves a turn is running, whatever we knew before (the node may have started in the middle of it).
            "PreToolUse" => {
                self.phase = Phase::Turn;
                self.tool_open = ev.tool_use_id;
                json!({})
            }
            "PostToolUse" | "PostToolUseFailure" => {
                self.phase = Phase::Turn;
                self.tool_open = None;
                match self.take_batch() {
                    Some(text) => json!({ "hookSpecificOutput": { "hookEventName": ev.hook_event_name, "additionalContext": text } }),
                    None => json!({}),
                }
            }
            "Stop" => {
                self.tool_open = None;
                if let Some(text) = self.take_batch() {
                    // The turn goes on with what arrived meanwhile. Each item blocks once, so this cannot loop.
                    self.phase = Phase::Turn;
                    json!({ "decision": "block", "reason": text })
                } else {
                    let ids = self.bound.drain(..).map(|i| i.id).collect();
                    self.mark(ids, "done").await;
                    self.phase = Phase::Idle;
                    json!({})
                }
            }
            "StopFailure" => {
                self.tool_open = None;
                self.requeue().await;
                self.phase = Phase::Walled;
                tracing::warn!("{}: the turn ended on an API error: {}", self.name, ev.error.map(|e| e.to_string()).unwrap_or_default());
                json!({})
            }
            "SessionEnd" => {
                self.requeue().await;
                self.phase = Phase::Unknown;
                self.tool_open = None;
                json!({})
            }
            _ => json!({}),
        };
        if before != (self.phase, self.session.clone(), self.tool_open.clone()) {
            self.save_turn().await;
        }
        answer
    }

    /// The next items that fit one hook answer, rendered and bound to the running turn.
    fn take_fitting(&mut self) -> Vec<Item> {
        let mut out = Vec::new();
        let mut size = HEAD.encode_utf16().count();
        while let Some(next) = self.queued.front() {
            let n = tag(next).encode_utf16().count() + 1;
            if !out.is_empty() && size + n > CONTEXT_MAX {
                break;
            }
            size += n;
            out.extend(self.queued.pop_front());
        }
        out
    }

    fn take_batch(&mut self) -> Option<String> {
        let items = self.take_fitting();
        if items.is_empty() {
            return None;
        }
        let text = std::iter::once(HEAD.to_string()).chain(items.iter().map(tag)).collect::<Vec<_>>().join("\n");
        let ids: Vec<i64> = items.iter().map(|i| i.id).collect();
        self.delivered += items.len() as u64;
        self.bound.extend(items);
        // The answer must not wait for the disk: the write is ordered behind it on the store thread.
        let store = self.store.clone();
        tokio::spawn(async move { write_state(&store, ids, "bound").await });
        Some(text)
    }

    async fn bind(&mut self, items: Vec<Item>) {
        let ids = items.iter().map(|i| i.id).collect();
        self.delivered += items.len() as u64;
        self.bound.extend(items);
        self.mark(ids, "bound").await;
    }

    async fn requeue(&mut self) {
        let mut ids = Vec::new();
        for item in self.bound.drain(..).chain(self.offered.drain(..)).rev() {
            ids.push(item.id);
            self.queued.push_front(item);
        }
        self.queued.make_contiguous().sort_by_key(|i| i.id);
        self.mark(ids, "queued").await;
    }

    /// Idle with something waiting: start a turn with the oldest item. The rest follows at the turn's first boundary.
    async fn pump(&mut self) {
        if self.phase != Phase::Idle || self.stalled || !self.offered.is_empty() {
            return;
        }
        let Some((_, stream)) = self.streams.values().max_by_key(|(no, _)| *no) else { return };
        let Some(item) = self.queued.pop_front() else { return };
        let mut meta = item.meta.as_object().cloned().unwrap_or_default();
        meta.insert("did".into(), json!(item.key));
        let note = json!({ "jsonrpc": "2.0", "method": "notifications/claude/channel", "params": { "content": clip(&item.body), "meta": meta } });
        if stream.try_send(note).is_err() {
            self.queued.push_front(item);
            return;
        }
        self.offer_no += 1;
        let (no, me, id) = (self.offer_no, self.tx.clone(), item.id);
        self.offered.push(item);
        self.mark(vec![id], "offered").await;
        tokio::spawn(async move {
            tokio::time::sleep(OFFER_WAIT).await;
            let _ = me.send(Msg::OfferExpired(no)).await;
        });
    }

    async fn mark(&self, ids: Vec<i64>, state: &'static str) {
        if !ids.is_empty() {
            write_state(&self.store, ids, state).await
        }
    }

    async fn save_turn(&self) {
        let (agent, phase, session, tool_open) = (self.name.clone(), self.phase.as_str(), self.session.clone(), self.tool_open.clone());
        let r = self
            .store
            .call(move |c| {
                c.execute(
                    "INSERT INTO turn(agent, phase, session, tool_open, since) VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT(agent) DO UPDATE SET phase = ?2, session = ?3, tool_open = ?4, since = ?5",
                    rusqlite::params![agent, phase, session, tool_open, now_ms()],
                )
            })
            .await;
        if let Err(e) = r {
            tracing::error!("{}: the turn state could not be stored: {e}", self.name);
        }
    }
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

/// The ids of our own messages inside a prompt: every `did="…"` attribute.
fn dids(prompt: &str) -> Vec<&str> {
    prompt.split("did=\"").skip(1).filter_map(|rest| rest.split('"').next()).collect()
}

/// At most BODY_MAX characters, cut between characters, never inside one.
fn clip(body: &str) -> &str {
    match body.char_indices().nth(BODY_MAX) {
        Some((at, _)) => &body[..at],
        None => body,
    }
}

fn tag(item: &Item) -> String {
    let mut attrs = String::new();
    if let Some(meta) = item.meta.as_object() {
        for (k, v) in meta {
            let v = match v {
                Value::String(s) => s.clone(),
                Value::Null => continue,
                other => other.to_string(),
            };
            if !v.is_empty() && k.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
                attrs.push_str(&format!(" {k}=\"{}\"", v.replace('&', "&amp;").replace('"', "&quot;")));
            }
        }
    }
    format!("<channel source=\"onsen\"{attrs} did=\"{}\">\n{}\n</channel>", item.key, clip(&item.body))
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
    fn our_ids_are_found_in_a_prompt() {
        assert_eq!(dids("<channel source=\"onsen\" did=\"m-1\">a</channel>\n<channel did=\"m-2\">"), ["m-1", "m-2"]);
    }
}
