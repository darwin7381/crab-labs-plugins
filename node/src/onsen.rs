//! The wire to Onsen for one member: its credential, its durable outbox, and
//! the take-mode calls (probe, peek, take, report, observation).
//!
//! Reads are tried once and may fail. Writes that must not be lost go through
//! the outbox: a row in the database, sent in order, kept until Onsen answers.
//! Reference: knowledge/onsen-node/wire-onsen.md.

use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime},
};

use reqwest::Method;
use serde_json::{json, Value};
use tokio::sync::Notify;

use crate::{now_ms, store::Store, Res};

pub struct Net {
    pub(crate) http: reqwest::Client,
    pub base: String,
}

impl Net {
    pub fn new(base: &str) -> Res<Arc<Self>> {
        let http = reqwest::Client::builder().connect_timeout(Duration::from_secs(10)).pool_idle_timeout(Duration::from_secs(60)).build()?;
        Ok(Arc::new(Self { http, base: base.trim_end_matches('/').to_string() }))
    }
}

#[derive(Debug)]
pub enum Fail {
    /// No answer: the network, a timeout.
    Network(String),
    /// The member's credential file is absent or not a credential.
    NoCredential,
    /// Onsen answered, and not with what was asked for: the status and what to say of it.
    Refused(u16, String),
}

impl std::fmt::Display for Fail {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Fail::Network(e) => write!(f, "no answer from Onsen: {e}"),
            Fail::NoCredential => write!(f, "this member has no usable credential file"),
            Fail::Refused(_, said) => write!(f, "{said}"),
        }
    }
}

/// A row Onsen lists as waiting for this member.
#[derive(Clone, Debug)]
pub struct Row {
    pub id: String,
    pub version: i64,
    pub kind: String,
    pub raw: Value,
}

/// A row this connector now holds.
#[derive(Clone, Debug)]
pub struct Taken {
    pub row: Row,
    pub claim: String,
}

pub enum Probe {
    Take,
    /// Not a take member, or not the current connector: ask again after this long.
    NotYet(Duration),
}

pub struct Page {
    pub rows: Vec<Row>,
    pub changed_after: Option<String>,
    pub next_cursor: Option<String>,
}

pub enum PeekFail {
    /// The listing was not a take page: the mode must be confirmed again.
    Mode,
    Again(Fail),
}

#[path = "pf7_page.rs"] mod pf7_page;

pub struct Member {
    pub name: String,
    pub connector: String,
    pub(crate) net: Arc<Net>,
    credential_file: PathBuf,
    cached: Mutex<Option<(SystemTime, String)>>,
    pub(crate) store: Store,
    /// Wakes the outbox sender.
    pub(crate) kick: Notify,
    /// Told whenever the outbox holds no unsent report any more.
    pub reports_sent: Notify,
    /// Where each report's answer goes, once Onsen has given one.
    acks: Mutex<Option<tokio::sync::mpsc::UnboundedSender<Ack>>>,
    /// Where a notice about a queued reply goes: its key and what to tell the session.
    notices: Mutex<Option<tokio::sync::mpsc::UnboundedSender<(String, String)>>>,
    /// Replies Onsen refused for good are kept here, one JSON line each.
    pub(crate) rejected: PathBuf,
    pub(crate) lg3: crate::lg3_ledger::Results, // [g3]
    pub(crate) cmd2_clear: crate::cmd2_clear::ClearState, // [c2]
    pub scr2_batch: crate::scr2_::status::Batch, // [s2]
    pub(crate) pf7_revisit: Notify, // [p7]
}

/// A queued reply not confirmed after this long is said to the session, once (onsen-client.ts `MESSAGE_NOTICE_MS`).
const MESSAGE_NOTICE_MS: i64 = 5 * 60_000;

/// Onsen's answer to one report of a claim (onsen-claims.ts `acknowledged`).
#[derive(Debug)]
pub struct Ack {
    pub item: String,
    pub claim: String,
    pub outcome: String,
    /// Accepted (2xx), not refused for good.
    pub accepted: bool,
    /// The row's state and version after the report, as Onsen answered.
    pub state: Option<String>,
    pub version: Option<i64>,
}

impl Member {
    pub fn new(name: &str, connector: String, net: Arc<Net>, credential_file: PathBuf, store: Store, rejected: PathBuf) -> Arc<Self> {
        Arc::new(Self { name: name.to_string(), connector, net, credential_file, cached: Mutex::new(None), store, acks: Mutex::new(None), notices: Mutex::new(None), rejected, kick: Notify::new(), reports_sent: Notify::new(), cmd2_clear: Default::default(), // [c2]
            lg3: Default::default(), // [g3]
            scr2_batch: Default::default(), // [s2]
            pf7_revisit: Notify::new(), // [p7]
        })
    }

    /// Read again whenever the file changed. The value never leaves this module.
    pub(crate) fn credential(&self) -> Option<String> {
        let modified = std::fs::metadata(&self.credential_file).and_then(|m| m.modified()).ok()?;
        let mut cached = self.cached.lock().unwrap();
        if cached.as_ref().is_none_or(|(at, _)| *at != modified) {
            let text = std::fs::read_to_string(&self.credential_file).ok()?.trim().to_string();
            // One line of printable characters: a mesh credential, or a test bench's token.
            let ok = text.len() >= 20 && text.bytes().all(|b| b.is_ascii_graphic());
            *cached = ok.then_some((modified, text));
        }
        cached.as_ref().map(|(_, c)| c.clone())
    }

    pub async fn request(&self, method: Method, path: &str, body: Option<&Value>, idem: Option<&str>, timeout: Duration) -> Result<(u16, Value), Fail> {
        let credential = self.credential().ok_or(Fail::NoCredential)?;
        let mut rq = self
            .net
            .http
            .request(method, format!("{}{path}", self.net.base))
            .bearer_auth(credential)
            .header("User-Agent", format!("onsen-telegram/{}", self.name))
            .timeout(timeout);
        rq = crate::cmd2_history::via_header(&self.name, rq); // [c2] A53
        if let Some(body) = body {
            rq = rq.json(body);
        }
        if let Some(key) = idem {
            rq = rq.header("Idempotency-Key", key);
        }
        let resp = rq.send().await.map_err(|e| Fail::Network(e.without_url().to_string()))?;
        let status = resp.status().as_u16();
        let bytes = resp.bytes().await.map_err(|e| Fail::Network(e.without_url().to_string()))?;
        Ok((status, serde_json::from_slice(&bytes).unwrap_or(Value::Null)))
    }

    /// A message refused before delivery is filed with BTCC for a person to review (server.ts `fileHeld`). The mailbox
    /// shows the identity the claim names; the claim as given, when different, stays at the top of the text. A refusal
    /// or a failure here is logged and changes nothing about the hold.
    pub async fn file_held(&self, btcc_base: &str, claimed: &str, relay: &str, text: &str, reason: &str) {
        let Some(credential) = self.credential() else { return };
        let named = crate::render::claimed_identity(claimed);
        let shown = if named == claimed { text.to_string() } else { format!("[claimed as: {}]\n{text}", claimed.chars().take(80).collect::<String>()) };
        let body = json!({ "to_agent": self.name, "claimed_from": named.chars().take(64).collect::<String>(), "text": shown.chars().take(4000).collect::<String>(), "reason": reason, "relay": relay });
        let sent = self.net.http.post(format!("{}/api/comms/quarantine", btcc_base.trim_end_matches('/'))).bearer_auth(credential).timeout(Duration::from_millis(6000)).json(&body).send().await;
        match sent {
            Ok(r) if !r.status().is_success() => tracing::warn!("{}: mailbox report refused: HTTP {}", self.name, r.status().as_u16()),
            Err(e) => tracing::warn!("{}: mailbox report failed: {}", self.name, e.without_url()),
            Ok(_) => {}
        }
    }

    /// A file for a reply: stored first, then named in the message by the id Onsen gives it.
    pub async fn upload(&self, file_name: &str, content_type: &str, bytes: Vec<u8>, idem: &str) -> Result<(u16, Value), Fail> {
        let credential = self.credential().ok_or(Fail::NoCredential)?;
        let resp = self
            .net
            .http
            .post(format!("{}/v1/files", self.net.base))
            .bearer_auth(credential)
            .header("User-Agent", format!("onsen-telegram/{}", self.name))
            .header("Content-Type", content_type)
            .header("X-File-Name", encode(file_name))
            .header("Idempotency-Key", idem)
            .timeout(Duration::from_secs(90))
            .body(bytes)
            .send()
            .await
            .map_err(|e| Fail::Network(e.without_url().to_string()))?;
        let status = resp.status().as_u16();
        let bytes = resp.bytes().await.map_err(|e| Fail::Network(e.without_url().to_string()))?;
        Ok((status, serde_json::from_slice(&bytes).unwrap_or(Value::Null)))
    }

    /// The bytes of a file kept by Onsen, and its type. `file` is `onsen:<id>` or a URL under Onsen's own base; nothing else is fetched.
    pub async fn download(&self, file: &str, timeout: Duration) -> Result<(Vec<u8>, String), String> {
        const LIMIT: usize = 25 * 1024 * 1024;
        let url = match file.strip_prefix("onsen:") {
            Some(id) => format!("{}/v1/files/{}", self.net.base, encode(id)),
            None if file.starts_with(&format!("{}/", self.net.base)) => file.to_string(),
            None => return Err("只取 Onsen 裡的檔案".into()),
        };
        let credential = self.credential().ok_or("這個成員沒有可用的憑證檔")?;
        let resp = self
            .net
            .http
            .get(url)
            .bearer_auth(credential)
            .header("User-Agent", format!("onsen-telegram/{}", self.name))
            .timeout(timeout)
            .send()
            .await
            .map_err(|e| e.without_url().to_string())?;
        if resp.status().as_u16() != 200 {
            return Err(format!("Onsen 回 {}", resp.status().as_u16()));
        }
        if resp.content_length().is_some_and(|n| n as usize > LIMIT) {
            return Err("檔案超過 25 MB".into());
        }
        let kind = resp.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").split(';').next().unwrap_or("").trim().to_string();
        let bytes = resp.bytes().await.map_err(|e| e.without_url().to_string())?;
        if bytes.len() > LIMIT {
            return Err("檔案超過 25 MB".into());
        }
        Ok((bytes.to_vec(), kind))
    }

    pub async fn get(&self, path: &str, timeout: Duration) -> Result<(u16, Value), Fail> {
        self.request(Method::GET, path, None, None, timeout).await
    }

    fn items_path(&self, query: &str) -> String {
        format!("/v1/members/{}/items?{query}&connector={}", self.name, encode(&self.connector))
    }

    /// Is this member on take, and is this connector the one Onsen expects?
    pub async fn probe(&self) -> Probe {
        match self.get(&self.items_path("limit=1"), Duration::from_secs(5)).await {
            Ok((200, body)) if body["items"].is_array() && body["changed_after"].as_str().is_some_and(|s| !s.is_empty()) => Probe::Take,
            // Another connector name was seen for this member in the last 45 seconds. Asked again soon, so that the wait
            // ends when that one lapses and not a whole round later. An agent that moves here keeps its name and never waits.
            Ok((409, body)) if code_of(&body) == "not_current_connector" => Probe::NotYet(Duration::from_secs(5)),
            // Onsen restarting or stumbling (5xx) is asked again at once: a minute's wait here is a minute's deafness for the agent.
            Ok((status, _)) if status >= 500 => Probe::NotYet(Duration::from_secs(2)),
            Ok(_) | Err(Fail::NoCredential) | Err(Fail::Refused(..)) => Probe::NotYet(Duration::from_secs(60)),
            Err(Fail::Network(_)) => Probe::NotYet(Duration::from_secs(2)),
        }
    }

    /// The long poll: what waits, without claiming anything.
    pub async fn peek(&self, changed_after: Option<&str>, cursor: Option<&str>) -> Result<Page, PeekFail> {
        let mut query = "state=waiting&wait=25&limit=100".to_string();
        if let Some(t) = changed_after {
            query.push_str(&format!("&changed_after={}", encode(t)));
        }
        if let Some(c) = cursor {
            query.push_str(&format!("&cursor={}", encode(c)));
        }
        let (status, body) = self.get(&self.items_path(&query), Duration::from_secs(35)).await.map_err(PeekFail::Again)?;
        let Some(items) = body["items"].as_array().filter(|_| status == 200 && body["changed_after"].is_string()) else {
            return Err(PeekFail::Mode);
        };
        Ok(Page {
            rows: items.iter().filter_map(row_of).collect(),
            changed_after: body["changed_after"].as_str().map(str::to_string),
            next_cursor: body["next_cursor"].as_str().filter(|s| !s.is_empty()).map(str::to_string),
        })
    }

    /// Claims the rows the session can receive right now. Only rows that come back with a claim are ours.
    pub async fn take(self: &Arc<Self>, ids: &[String], budget: Duration) -> Vec<Taken> {
        if ids.is_empty() {
            return Vec::new();
        }
        let body = json!({ "connector": self.connector, "item_ids": ids, "wait": 0, "limit": ids.len() });
        let key = uuid();
        let path = format!("/v1/members/{}/items/take", self.name);
        match self.request(Method::POST, &path, Some(&body), Some(&key), budget).await {
            Ok((200, answer)) => answer["data"]["items"]
                .as_array()
                .map(|rows| rows.iter().filter_map(|raw| Some(Taken { claim: raw["claim"]["id"].as_str()?.to_string(), row: row_of(raw)? })).collect())
                .unwrap_or_default(),
            Ok((status, answer)) => {
                tracing::warn!("{}: take refused: {status} {}", self.name, code_of(&answer));
                Vec::new()
            }
            // The answer was lost: Onsen may have given the rows. The same key asks again for the same answer, off to the
            // side: the caller (a hook that must answer within its own budget, or the agent's one queue) is not kept
            // waiting. What turns out to have been given is too late for the moment it was taken for and goes back.
            Err(_) => {
                let (me, path, body, key) = (self.clone(), path.clone(), body.clone(), key.clone());
                tokio::spawn(async move {
                    if let Ok((200, answer)) = me.request(Method::POST, &path, Some(&body), Some(&key), Duration::from_secs(15)).await {
                        for raw in answer["data"]["items"].as_array().into_iter().flatten() {
                            if let (Some(claim), Some(row)) = (raw["claim"]["id"].as_str(), row_of(raw)) {
                                me.report(&row.id, claim, "not_taken", json!({})).await;
                            }
                        }
                    }
                });
                Vec::new()
            }
        }
    }

    /// One outcome of a claim. Durable: it is sent ahead of everything else, and until it is sent nothing new is taken.
    pub async fn report(&self, item: &str, claim: &str, outcome: &str, extra: Value) {
        let mut body = json!({ "claim_id": claim, "outcome": outcome, "at": iso(now_ms()) });
        if let (Some(body), Some(extra)) = (body.as_object_mut(), extra.as_object()) {
            body.extend(extra.clone());
        }
        if outcome == "completed" && self.hold_completion(item, &body).await { return } // [g3] A47
        self.push(true, "PUT", format!("/v1/items/{item}/report"), body, Some(format!("ir:{item}:{claim}:{outcome}"))).await;
    }

    /// A write that must reach Onsen, however long that takes.
    pub async fn push(&self, report: bool, method: &'static str, path: String, body: Value, idem: Option<String>) {
        let agent = self.name.clone();
        let r = self
            .store
            .call(move |c| {
                c.execute(
                    "INSERT INTO outbox(agent, report, method, path, body, idem, created) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    rusqlite::params![agent, report, method, path, body.to_string(), idem, now_ms()],
                )
            })
            .await;
        if let Err(e) = r {
            tracing::error!("{}: a write for Onsen could not be stored: {e}", self.name);
        }
        self.kick.notify_one();
    }

    /// The answers to this member's reports, in the order Onsen gives them.
    pub fn acks(&self) -> tokio::sync::mpsc::UnboundedReceiver<Ack> {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        *self.acks.lock().unwrap() = Some(tx);
        rx
    }

    /// Notices about this member's queued replies (one not confirmed in five minutes; one refused for good).
    pub fn notices(&self) -> tokio::sync::mpsc::UnboundedReceiver<(String, String)> {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        *self.notices.lock().unwrap() = Some(tx);
        rx
    }

    pub(crate) fn notify(&self, key: String, text: String) -> bool {
        self.notices.lock().unwrap().as_ref().is_some_and(|tx| tx.send((key, text)).is_ok())
    }

    /// Queued replies not confirmed for five minutes are said to the session, each once, whatever holds them back
    /// (onsen-client.ts `notifyMessage`).
    async fn notice_delays(&self) {
        let agent = self.name.clone();
        let due = self
            .store
            .call(move |c| {
                let mut q = c.prepare("SELECT id, body FROM outbox WHERE agent = ?1 AND report = 0 AND path = '/v1/messages' AND notified = 0 AND created <= ?2")?;
                let rows = q.query_map(rusqlite::params![agent, now_ms() - MESSAGE_NOTICE_MS], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
                Ok(rows)
            })
            .await
            .unwrap_or_default();
        for (id, body) in due {
            let body: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
            let key = format!("message:{}", body["idem_key"].as_str().unwrap_or("?"));
            let text = format!("{} 於 {} 的訊息（{}）：Onsen 超過 5 分鐘仍未確認收件，會繼續重送，請勿重複傳送。", body["sender"].as_str().unwrap_or(""), body["sent_at"].as_str().unwrap_or(""), body["idem_key"].as_str().unwrap_or("?"));
            if self.notify(key.clone(), text) {
                tracing::warn!("{}: {key} Onsen 超過 5 分鐘仍未確認收件，會繼續重送", self.name);
                let _ = self.store.call(move |c| c.execute("UPDATE outbox SET notified = 1 WHERE id = ?1", [id])).await;
            }
        }
    }

    /// A reply Onsen refused for good: kept in the rejected file, and said to the session with its text, so that it
    /// can be said again (onsen-client.ts 843-848, `reject`, `notifyMessage`).
    fn refused(&self, body: &Value, status: u16) {
        use std::os::unix::fs::OpenOptionsExt;
        let line = json!({ "at": iso(now_ms()), "why": format!("HTTP {status}"), "line": { "k": "message", "r": body } });
        if let Some(dir) = self.rejected.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(mut f) = std::fs::OpenOptions::new().append(true).create(true).mode(0o600).open(&self.rejected) {
            let _ = std::io::Write::write_all(&mut f, format!("{line}\n").as_bytes());
        }
        let said = body["body"].as_str().unwrap_or("");
        let head: String = said.chars().take(500).collect();
        let key = body["idem_key"].as_str().unwrap_or("?");
        let text = format!(
            "{} 於 {} 的訊息（{key}）：Onsen 拒絕重送（HTTP {status}），這則訊息未送達，已停止重送。若仍有需要，請重新傳送。\n完整紀錄：{}\n原文：{head}{}",
            body["sender"].as_str().unwrap_or(""),
            body["sent_at"].as_str().unwrap_or(""),
            self.rejected.display(),
            if said.chars().count() > 500 { "…" } else { "" }
        );
        self.notify(format!("refused:message:{key}"), text);
    }

    /// Completions written but not answered yet: the row and its claim. Read at start, so that a row whose report is
    /// still on its way is not taken for a new one.
    pub async fn closing(&self) -> Vec<(String, String)> {
        let agent = self.name.clone();
        let rows = self.store.call(move |c| {
            let mut q = c.prepare("SELECT path, body FROM outbox WHERE agent = ?1 AND report = 1")?;
            let rows = q.query_map([agent], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows)
        });
        rows.await.unwrap_or_default().into_iter().filter_map(|(path, body)| {
            let item = path.strip_prefix("/v1/items/")?.strip_suffix("/report")?.to_string();
            let body: Value = serde_json::from_str(&body).ok()?;
            (body["outcome"] == "completed").then(|| (item, body["claim_id"].as_str().unwrap_or("").to_string()))
        }).collect()
    }

    pub async fn reports_pending(&self) -> bool {
        let agent = self.name.clone();
        self.store.call(move |c| c.query_row("SELECT EXISTS(SELECT 1 FROM outbox WHERE agent = ?1 AND report = 1)", [agent], |r| r.get::<_, bool>(0))).await.unwrap_or(true)
    }

    /// The sender of the outbox: one row at a time, reports first, in the order written.
    pub async fn run_outbox(self: Arc<Self>) {
        let mut wait = Duration::from_secs(1);
        loop {
            let agent = self.name.clone();
            let next = self
                .store
                .call(move |c| {
                    use rusqlite::OptionalExtension;
                    c.query_row("SELECT id, report, method, path, body, idem FROM outbox WHERE agent = ?1 ORDER BY report DESC, id LIMIT 1", [agent], |r| {
                        Ok((r.get::<_, i64>(0)?, r.get::<_, bool>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, String>(4)?, r.get::<_, Option<String>>(5)?))
                    })
                    .optional()
                })
                .await;
            self.notice_delays().await;
            let Ok(Some((id, report, method, path, body, idem))) = next else {
                self.reports_sent.notify_waiters();
                self.kick.notified().await;
                continue;
            };
            if crate::scr2_::status::drain(&self, id, &path, &mut wait).await { continue; } // [s2] A32
            let mut body: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
            if crate::cmd2_lines::flush(&self, id, &path, &body, &mut wait).await { continue; } // [c2] A52
            let method = Method::from_bytes(method.as_bytes()).unwrap_or(Method::POST);
            // A reply queued before Onsen had said which conversation its chat is (the lookup timed out): its destination
            // and the message it quotes are looked up now, and written down before the first send (onsen-client.ts
            // `spoolMessage`, the outbound queue).
            if let Some(chat) = body["_chat"].as_str().map(str::to_string) {
                let found = match self.get(&format!("/v1/conversations/by-chat/{}", encode(&chat)), Duration::from_secs(5)).await {
                    Ok((200, answer)) => answer["data"]["id"].as_str().map(str::to_string).or_else(|| answer["data"]["id"].as_i64().map(|n| n.to_string())),
                    _ => None,
                };
                let Some(cid) = found else {
                    tracing::warn!("{}: a queued reply's conversation is still not known; again in {}s", self.name, wait.as_secs());
                    tokio::time::sleep(wait).await;
                    wait = (wait * 2).min(Duration::from_secs(60));
                    continue;
                };
                let quoted = body["_reply_to"].as_str().map(str::to_string);
                if let Some(q) = quoted.filter(|q| !q.trim().is_empty()) {
                    let extra = if chat.starts_with('-') { format!("?chat={}", encode(&chat)) } else { String::new() };
                    if let Ok((200, answer)) = self.get(&format!("/v1/conversations/{}/messages/by-client-id/{}{extra}", encode(&cid), encode(q.trim())), Duration::from_secs(5)).await {
                        if let Some(mid) = answer["data"]["id"].as_str().map(str::to_string).or_else(|| answer["data"]["id"].as_i64().map(|n| n.to_string())) {
                            body["reply_to_message_id"] = json!(mid);
                        }
                    }
                }
                body["conversation_id"] = json!(cid);
                if let Some(b) = body.as_object_mut() {
                    b.remove("_chat");
                    b.remove("_reply_to");
                }
                // One that waited more than a minute before it could first be sent says so in its text, once.
                let age = body["sent_at"].as_str().and_then(crate::render::parse_iso).map(|at| now_ms() - at).unwrap_or(0);
                if age > 60_000 && body["meta"]["delayed_seconds"].is_null() {
                    let at = body["sent_at"].as_str().and_then(|t| t.get(11..16)).unwrap_or("").to_string();
                    body["body"] = json!(format!("（延遲送達，原本 {at}Z）{}", body["body"].as_str().unwrap_or("")));
                    body["meta"]["delayed_seconds"] = json!(age / 1000);
                }
                let kept = body.to_string();
                let _ = self.store.call(move |c| c.execute("UPDATE outbox SET body = ?2 WHERE id = ?1", rusqlite::params![id, kept])).await;
            } else if !report && path == "/v1/messages" {
                let age = body["sent_at"].as_str().and_then(crate::render::parse_iso).map(|at| now_ms() - at).unwrap_or(0);
                if age > 60_000 && body["meta"]["delayed_seconds"].is_null() {
                    body["meta"]["delayed_seconds"] = json!(age / 1000);
                    let kept = body.to_string();
                    let _ = self.store.call(move |c| c.execute("UPDATE outbox SET body = ?2 WHERE id = ?1", rusqlite::params![id, kept])).await;
                }
            }
            let verdict = match self.request(method, &path, Some(&body), idem.as_deref(), Duration::from_secs(15)).await {
                Ok((status, answer)) if (200..300).contains(&status) => Ok((true, answer)),
                // A queued reply is given up on any refusal of the request itself (4xx, not 408); other writes are tried
                // again on the statuses that pass.
                Ok((status, answer)) if if !report && path == "/v1/messages" { !((400..500).contains(&status) && status != 408) } else { retryable(status, &answer) } => Err(format!("{status} {}", code_of(&answer))),
                // Refused for good: keeping it would hold everything behind it for ever.
                Ok((status, answer)) => {
                    tracing::error!("{}: Onsen refused {path} for good: {status} {} {}", self.name, code_of(&answer), answer["error"]["message"].as_str().unwrap_or(""));
                    if !report && path == "/v1/messages" {
                        self.refused(&body, status);
                    }
                    Ok((false, answer))
                }
                Err(e) => Err(e.to_string()),
            };
            // A report's answer settles its own claim, and only that (onsen-claims.ts `acknowledged`).
            if let (true, Ok((accepted, answer)), Some(item)) = (report, &verdict, path.strip_prefix("/v1/items/").and_then(|p| p.strip_suffix("/report"))) {
                let data = if answer["data"].is_object() { &answer["data"] } else { answer };
                let ack = Ack { item: item.to_string(), claim: body["claim_id"].as_str().unwrap_or("").to_string(), outcome: body["outcome"].as_str().unwrap_or("").to_string(), accepted: *accepted, state: data["state"].as_str().map(str::to_string), version: data["version"].as_i64() };
                if let Some(tx) = self.acks.lock().unwrap().as_ref() {
                    let _ = tx.send(ack);
                }
            }
            let verdict = verdict.map(|_| ());
            match verdict {
                Ok(()) => {
                    wait = Duration::from_secs(1);
                    let _ = self.store.call(move |c| c.execute("DELETE FROM outbox WHERE id = ?1", [id])).await;
                    if report && !self.reports_pending().await {
                        self.reports_sent.notify_waiters();
                    }
                }
                Err(why) => {
                    tracing::warn!("{}: {path} not sent ({why}); again in {}s", self.name, wait.as_secs());
                    tokio::time::sleep(wait).await;
                    wait = (wait * 2).min(Duration::from_secs(60));
                }
            }
        }
    }

    /// The status record: sent on every change and every 15 seconds. It also renews the lease of every claim it lists.
    pub async fn observation(&self, mut body: Value, held: &[String]) -> Result<(u16, Value), Fail> {
        body["connector"] = json!(self.connector);
        body["held_item_ids"] = json!(held);
        body["reported_at"] = json!(iso(now_ms()));
        self.request(Method::PUT, &format!("/v1/members/{}/observation", self.name), Some(&body), Some(&hex(16)), Duration::from_secs(5)).await
    }
}

fn row_of(raw: &Value) -> Option<Row> {
    let id = match &raw["id"] {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        _ => return None,
    };
    Some(Row { id, version: raw["version"].as_i64().unwrap_or(0), kind: raw["kind"].as_str().unwrap_or("").to_string(), raw: raw.clone() })
}

/// Onsen's error code, wherever it put it.
pub fn code_of(body: &Value) -> &str {
    body["error"]["code"].as_str().or(body["detail"]["code"].as_str()).unwrap_or("")
}

/// Network trouble, a server error, a credential not yet known, or "slow down": the same request may succeed later.
fn retryable(status: u16, body: &Value) -> bool {
    status >= 500 || matches!(status, 401 | 408 | 425 | 429) || (status == 403 && code_of(body) == "not_authenticated")
}

pub fn encode(text: &str) -> String {
    text.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-._~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

pub fn hex(bytes: usize) -> String {
    crate::http::random_hex(bytes)
}

pub fn uuid() -> String {
    let h = hex(16);
    format!("{}-{}-4{}-a{}-{}", &h[0..8], &h[8..12], &h[13..16], &h[17..20], &h[20..32])
}

/// A file name ending for a content type, for files saved where the model will read them.
pub fn extension(content_type: &str, name: &str) -> String {
    if let Some((_, ext)) = name.rsplit_once('.') {
        if (1..=8).contains(&ext.len()) && ext.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return ext.to_ascii_lowercase();
        }
    }
    match content_type {
        "image/jpeg" => "jpg",
        "image/png" => "png",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "application/pdf" => "pdf",
        "audio/ogg" => "ogg",
        "audio/mpeg" => "mp3",
        "video/mp4" => "mp4",
        "text/plain" => "txt",
        _ => "bin",
    }
    .to_string()
}

/// Milliseconds since 1970 as an ISO time in UTC.
pub fn iso(ms: i64) -> String {
    let (secs, millis) = (ms.div_euclid(1000), ms.rem_euclid(1000));
    let (days, rem) = (secs.div_euclid(86400), secs.rem_euclid(86400));
    // Civil date from a day count (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let (day, month) = (doy - (153 * mp + 2) / 5 + 1, if mp < 10 { mp + 3 } else { mp - 9 });
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

/// The connector string: machine and member, and a suffix that stays the same for this installation.
pub fn connector(machine: &str, member: &str, suffix: &str) -> String {
    let clean: String = machine.trim_end_matches(".local").to_lowercase().chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '-' }).take(32).collect();
    let head: String = format!("{clean}/{member}").chars().take(43).collect();
    format!("{head}:{suffix}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_times() {
        assert_eq!(iso(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso(1_798_278_000_123), "2026-12-26T09:40:00.123Z");
        assert_eq!(iso(951_782_400_000), "2000-02-29T00:00:00.000Z");
    }

    #[test]
    fn connector_shape() {
        assert_eq!(connector("Mac-mini.local", "sonn", "u"), "mac-mini/sonn:u");
        assert_eq!(encode("mac-mini/sonn:u"), "mac-mini%2Fsonn%3Au");
    }

    #[test]
    fn which_refusals_may_be_tried_again() {
        assert!(retryable(503, &Value::Null) && retryable(429, &Value::Null) && retryable(401, &Value::Null));
        assert!(retryable(403, &json!({"error": {"code": "not_authenticated"}})));
        assert!(!retryable(403, &Value::Null) && !retryable(400, &Value::Null) && !retryable(409, &Value::Null));
    }
}
