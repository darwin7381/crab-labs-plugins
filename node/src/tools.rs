//! The tools an agent's Claude Code sees on its MCP connection.

use std::time::Duration;

use reqwest::Method;
use serde_json::{json, Value};

use crate::{
    http::{Node, Seat},
    now_ms,
    onsen::{encode, iso, uuid, Fail, Member},
};

/// What the per-agent daemons (1.59.71) tell Claude Code about themselves: server name, instructions, and every tool's
/// name, description and schema, read from the running daemons and compiled in unchanged.
pub fn defs(role: &str) -> &'static Value {
    static TG: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    static INBOX: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    if role == "inbox" {
        INBOX.get_or_init(|| serde_json::from_str(include_str!("defs-inbox.json")).expect("the compiled-in inbox definitions parse"))
    } else {
        TG.get_or_init(|| serde_json::from_str(include_str!("defs-tg.json")).expect("the compiled-in conversation definitions parse"))
    }
}

/// The conversation's tools this client answers so far. The others of the daemon's list are not offered until they are.
const TG_TOOLS: [&str; 5] = ["reply", "react", "download_attachment", "edit_message", "chat_history"];

pub fn list(seat: &Seat, role: &str) -> Value {
    // An agent's second connection holds the tools for colleagues; the node's own address ("all") holds everything.
    let inbox: Vec<Value> = if seat.member.is_some() && role != "tg" { defs("inbox")["tools"].as_array().cloned().unwrap_or_default() } else { Vec::new() };
    if role == "inbox" {
        return Value::Array(inbox);
    }
    let mut tools = vec![json!({
        "name": "watch_keep",
        "description": "交給常駐程式監看：清空對話、重開主線或換帳號後繼續，常駐程式換版也不會斷。action=start 填 name 和 command；action=list 列出執行中項目；action=stop 加 id 停止。結束時收到一次退出碼和最後 12 行輸出。",
        "inputSchema": { "type": "object", "additionalProperties": false, "properties": {
            "action": { "type": "string", "enum": ["start", "list", "stop"], "default": "start" },
            "name": { "type": "string", "maxLength": 60 }, "command": { "type": "string" },
            "timeout": { "type": "string", "description": "秒數或 20m、24h、7d。預設 24h，最長 7d" }, "id": { "type": "string" } } }
    })];
    if seat.member.is_some() {
        // The conversation's tools, as the per-agent daemon lists them: name, description and schema word for word.
        tools.extend(defs("tg")["tools"].as_array().into_iter().flatten().filter(|t| TG_TOOLS.contains(&t["name"].as_str().unwrap_or(""))).cloned());
    }
    crate::lg4_core::mail::list(&mut tools); // [g4] A76
    crate::lr1_routing::countdown::offer(seat, &mut tools); // [r1] A19
    tools.extend(inbox);
    Value::Array(tools)
}

pub async fn call(node: &Node, agent: &str, seat: &Seat, name: &str, args: &Value) -> Result<String, String> {
    let member = || seat.member.as_deref().ok_or_else(|| "這隻 agent 沒有接 Onsen".to_string());
    if let Some(m) = seat.member.as_deref() {
        if let Some(result) = crate::inbox::call(seat, m, name, args).await {
            return result;
        }
    }
    match name {
        "receipt" => { let turn = seat.handle.status.borrow().turn.clone(); member()?.main_receipt(turn.as_deref(), args).await }, // [g3] A50
        "watch_keep" => watch_keep(node, agent, args).await,
        "reply" => reply(node, agent, seat, member()?, args).await,
        "react" => {
            let (id, emoji) = (target(node, agent, seat, member()?, args).await?, args["emoji"].as_str().ok_or("要填 emoji")?);
            done(member()?.request(Method::POST, &format!("/v1/messages/{id}/reactions"), Some(&json!({ "emojis": [emoji] })), None, SHORT).await, "reacted")
        }
        "edit_message" => {
            let (id, text) = (target(node, agent, seat, member()?, args).await?, args["text"].as_str().ok_or("要填 text")?);
            done(member()?.request(Method::PUT, &format!("/v1/messages/{id}"), Some(&json!({ "text": text })), None, SHORT).await, "edited")
        }
        "chat_history" => chat_history(agent, node.owner_chat(agent), member()?, args).await,
        "download_attachment" => {
            let file = args["file_id"].as_str().ok_or("要填 file_id")?.to_string();
            // A Telegram file id names the file Onsen keeps for it (server.ts connectorFile).
            let at = if file.starts_with("onsen:") {
                file.clone()
            } else {
                let (agent, key) = (seat.name.clone(), file.clone());
                let url = seat.store.call(move |c| c.query_row("SELECT url FROM file_ref WHERE agent = ?1 AND ref = ?2", rusqlite::params![agent, key], |r| r.get::<_, String>(0))).await;
                url.map_err(|_| "檔案不在 Onsen（the Telegram bridge did not store it, or its message has not been seen here）".to_string())?
            };
            crate::agent::save(member()?, &seat.files, &at, None, None, Duration::from_secs(20)).await.map_err(|why| format!("download failed: {why}"))
        }
        _ => Err(format!("沒有這個工具：{name}")),
    }
}

const SHORT: Duration = Duration::from_secs(10);

fn text_of(v: &Value) -> Option<String> {
    match v {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn done(answer: Result<(u16, Value), Fail>, ok: &str) -> Result<String, String> {
    match answer {
        Ok((status, _)) if (200..300).contains(&status) => Ok(ok.to_string()),
        Ok((status, body)) => Err(format!("Onsen 沒有接受（{status} {}）", body["error"]["message"].as_str().unwrap_or(crate::onsen::code_of(&body)))),
        Err(e) => Err(e.to_string()),
    }
}

/// The channel's allowlist for what the agent sends (server.ts `assertAllowedChat`): the chat it names must be a person
/// of the list, a group of the list, or an Onsen conversation. Read at each call.
fn allowed_chat(node: &Node, agent: &str, chat: &str) -> Result<(), String> {
    let Some(file) = node.conf.agents.iter().find(|a| a.name == agent).and_then(|a| a.daemon_state("tg")).map(|d| d.join("access.json")) else { return Ok(()) };
    if crate::render::Access::load(&file).allows(chat) {
        Ok(())
    } else {
        Err(format!("chat {chat} is not allowlisted — add via /telegram:access"))
    }
}

/// A chat id as the model knows it → Onsen's conversation id, as Onsen gave it (onsen-connector.ts `conversation`).
pub(crate) async fn conversation(seat: &Seat, member: &Member, chat: &str) -> Result<Value, Fail> {
    if let Some(id) = chat.strip_prefix("onsen:") {
        return Ok(json!(id));
    }
    if let Some(id) = seat.conversations.lock().unwrap().get(chat) {
        return Ok(id.clone());
    }
    match member.get(&format!("/v1/conversations/by-chat/{}", encode(chat)), TRY).await? {
        (200, body) if text_of(&body["data"]["id"]).is_some() => {
            let id = body["data"]["id"].clone();
            seat.conversations.lock().unwrap().insert(chat.to_string(), id.clone());
            Ok(id)
        }
        (status, body) => Err(Fail::Refused(status, format!("Onsen 沒有 chat {chat} 的對話（{}）", why(status, &body)))),
    }
}

/// A message number as the model knows it → Onsen's message id (onsen-connector.ts `message`). None: Onsen knows no
/// such message in this chat.
async fn message(member: &Member, conversation: &Value, chat: &str, number: &str) -> Result<Option<String>, String> {
    let number = number.trim();
    if let Some(id) = number.strip_prefix("onsen:").filter(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit())) {
        return Ok(Some(id.to_string()));
    }
    if number.is_empty() {
        return Ok(None);
    }
    let Some(cid) = text_of(conversation) else { return Ok(None) };
    let extra = if chat.starts_with('-') { format!("?chat={}", encode(chat)) } else { String::new() };
    match member.get(&format!("/v1/conversations/{}/messages/by-client-id/{}{extra}", encode(&cid), encode(number)), TRY).await {
        Ok((404, _)) => Ok(None),
        Ok((200, body)) => match text_of(&body["data"]["id"]) {
            Some(id) => Ok(Some(id)),
            None => Err(format!("Onsen 沒有回訊息 {number} 的編號")),
        },
        Ok((status, body)) => Err(format!("Onsen 沒有回訊息 {number} 的編號（{}）", why(status, &body))),
        Err(e) => Err(e.to_string()),
    }
}

/// The reason of an answer that is not a success (onsen-connector.ts `why`).
pub fn why(status: u16, body: &Value) -> String {
    let said = body["error"]["message"].as_str().or(body["error"].as_str()).or(body["message"].as_str()).unwrap_or("");
    if said.is_empty() { format!("HTTP {status}") } else { format!("HTTP {status}: {said}") }
}

async fn target(node: &Node, agent: &str, seat: &Seat, member: &Member, args: &Value) -> Result<String, String> {
    let chat = text_of(&args["chat_id"]).ok_or("要填 chat_id")?;
    allowed_chat(node, agent, &chat)?;
    let number = text_of(&args["message_id"]).ok_or("要填 message_id")?;
    let cid = conversation(seat, member, &chat).await.map_err(|e| e.to_string())?;
    message(member, &cid, &chat, &number).await?.ok_or_else(|| format!("Onsen 找不到這一則：{number}"))
}

/// One try at Onsen for what the model waits on (onsen-inbound.ts `TRY_MS`).
const TRY: Duration = Duration::from_millis(5000);
/// How long a reply waits for the bridge to report it sent (onsen-connector.ts `WAIT_MS`, `POLL_MS`).
const BRIDGE_WAIT_MS: i64 = 3000;
const BRIDGE_POLL_MS: i64 = 150;
const HELD: &str = "已寫進 Onsen（網頁看得到）；Telegram 還沒送到，會再送";
const QUEUED: &str = "Onsen 暫時沒回應，這一則已排入重送，不會重複";
const NOT_TAKEN: &str = "Onsen 沒收下，這一則沒有送出";
/// A file the reply tool takes at all (server.ts `MAX_ATTACHMENT_BYTES`), and what Onsen stores (`ONSEN_FILE_MAX`).
const MAX_ATTACHMENT_BYTES: u64 = 50 * 1024 * 1024;
const ONSEN_FILE_MAX: usize = 25 * 1024 * 1024;

/// The Onsen thread of a topic as the model names it (the tag's `topic`, a client's own number): asked of Onsen, else the
/// number as given (server.ts `connectorTopicArg`, onsen-connector.ts `thread`).
async fn thread_of(seat: &Seat, member: &Member, chat: &str, topic: &str) -> String {
    let topic = topic.trim().trim_start_matches('#');
    let Ok(cid) = conversation(seat, member, chat).await else { return topic.to_string() };
    let Some(cid) = text_of(&cid) else { return topic.to_string() };
    match member.get(&format!("/v1/conversations/{}/threads?client_thread={}", encode(&cid), encode(topic)), TRY).await {
        Ok((200, body)) => {
            let first = body["items"].as_array().or(body["data"]["items"].as_array()).and_then(|l| l.first());
            first.and_then(|it| text_of(&it["thread"])).unwrap_or_else(|| topic.to_string())
        }
        _ => topic.to_string(),
    }
}

async fn reply(node: &Node, agent: &str, seat: &Seat, member: &Member, args: &Value) -> Result<String, String> {
    let chat = text_of(&args["chat_id"]).ok_or("要填 chat_id")?;
    let text = args["text"].as_str().ok_or("要填 text")?;
    let files: Vec<&str> = args["files"].as_array().map(|f| f.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
    let quoted = text_of(&args["reply_to"]).filter(|q| !q.trim().is_empty());
    // Only the exact word, and only while rich text is on (the daemon's TELEGRAM_RICH_MESSAGES, on unless switched off).
    let rich = !matches!(std::env::var("TELEGRAM_RICH_MESSAGES").unwrap_or_default().trim().to_lowercase().as_str(), "0" | "off" | "false" | "no");
    let rich = match args["format"].as_str() {
        None => rich,
        Some(format) => rich && format == "rich",
    };
    allowed_chat(node, agent, &chat)?;
    // The topic: the one named; else the one the quoted message was written in; else the one topic every message of
    // this chat in the running turn was written in. "0" is outside any topic.
    let turn_topics = seat.handle.status.borrow().turn_topics.clone();
    let named = text_of(&args["topic"]).map(|t| t.trim().to_string()).filter(|t| !t.is_empty());
    let topic = match named {
        Some(t) if t == "0" => None,
        Some(t) => Some(thread_of(seat, member, &chat, &t).await),
        None => {
            let here: Vec<&(String, String, Option<String>)> = turn_topics.iter().filter(|(c, ..)| *c == chat).collect();
            let of_quote = quoted.as_deref().and_then(|q| here.iter().find(|(_, mid, _)| mid == q.trim())).map(|(_, _, topic)| topic.clone());
            let client = match of_quote {
                Some(known) => known,
                None => match here.first().map(|(_, _, topic)| topic.clone()) {
                    Some(Some(first)) if here.iter().all(|(_, _, topic)| topic.as_deref() == Some(first.as_str())) => Some(first),
                    _ => None,
                },
            };
            match client.filter(|t| t != "0") {
                Some(t) => Some(thread_of(seat, member, &chat, &t).await),
                None => None,
            }
        }
    };
    // Every file is checked before anything is sent: the channel's own state (tokens, credentials, queues) never goes
    // out, what arrived in its inbox may (server.ts `assertSendable`); then its size.
    for path in &files {
        if let Ok(real) = std::fs::canonicalize(path) {
            let mut private: Vec<std::path::PathBuf> = ["tg", "inbox"].iter().filter_map(|role| node.conf.agents.iter().find(|a| a.name == agent)?.daemon_state(role)).collect();
            private.push(node.conf.state_dir.clone());
            private.push(node.conf.token_dir());
            for dir in private.iter().filter_map(|d| std::fs::canonicalize(d).ok()) {
                if real.starts_with(&dir) && !real.starts_with(dir.join("inbox")) {
                    return Err(format!("refusing to send channel state: {path}"));
                }
            }
        }
        let size = std::fs::metadata(path).map_err(|e| format!("{e}: {path}"))?.len();
        if size > MAX_ATTACHMENT_BYTES {
            return Err(format!("file too large: {path} ({:.1}MB, max 50MB)", size as f64 / 1024.0 / 1024.0));
        }
    }
    // Its files are stored in Onsen first, one after another; one that is not stored stops the reply.
    let base = format!("c:{agent}:{chat}:file:{}", now_ms());
    let (mut file_ids, mut rows) = (Vec::new(), Vec::new());
    for (i, path) in files.iter().enumerate() {
        let name = std::path::Path::new(path).file_name().and_then(|n| n.to_str()).unwrap_or("file").to_string();
        let not_stored = || format!("{NOT_TAKEN}（檔案 {name} 沒存進 Onsen）");
        let key = if files.len() > 1 { format!("{base}:{i}") } else { base.clone() };
        let owned = path.to_string();
        let read = tokio::task::spawn_blocking(move || {
            let meta = std::fs::metadata(&owned)?;
            if !meta.is_file() || meta.len() as usize > ONSEN_FILE_MAX {
                return Ok(None);
            }
            std::fs::read(&owned).map(|bytes| Some((bytes, meta.len())))
        })
        .await;
        let Ok(Ok(Some((bytes, size)))) = read else { return Err(not_stored()) };
        if bytes.is_empty() || bytes.len() > ONSEN_FILE_MAX {
            return Err(not_stored());
        }
        let mime = mime_of(&name);
        // An image's type is left to Onsen, which reads it from the bytes.
        let content_type = match mime {
            None | Some("image/png" | "image/jpeg" | "image/gif" | "image/webp") => "application/octet-stream",
            Some(other) => other,
        };
        let id = match member.upload(&name, content_type, bytes, &key).await {
            Ok((status, body)) if (200..300).contains(&status) => {
                let d = if body["data"].is_object() { &body["data"] } else { &body };
                text_of(&d["id"]).filter(|id| (1..=18).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit()))
            }
            _ => None,
        };
        let Some(id) = id else { return Err(not_stored()) };
        file_ids.push(id);
        let mut row = json!({ "name": name, "size": size });
        if let Some(mime) = mime {
            row["mime"] = json!(mime);
        }
        rows.push(row);
    }
    let kind = if !text.trim().is_empty() || files.is_empty() {
        if rich { "rich" } else { "text" }
    } else if matches!(std::path::Path::new(files[0]).extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).as_deref(), Some("jpg" | "jpeg" | "png" | "gif" | "webp")) {
        "photo"
    } else {
        "document"
    };
    // The time it was said: before any lookup.
    let sent_at = iso(now_ms());
    let (cid, cold) = match conversation(seat, member, &chat).await {
        Ok(cid) => (text_of(&cid).unwrap_or_default(), false),
        // A lookup that timed out before the first write: the reply is queued as it is, and its destination looked up again when it is sent.
        Err(Fail::Network(_)) | Err(Fail::Refused(408 | 504, _)) => (String::new(), true),
        Err(e) => return Err(e.to_string()),
    };
    let mut reply_id = None;
    if let (false, Some(q)) = (cid.is_empty(), &quoted) {
        // A quote Onsen does not know, or cannot be asked about now, is left out: the reply goes all the same.
        reply_id = message(member, &json!(cid), &chat, q).await.ok().flatten();
    }
    let mut body = json!({
        "idem_key": format!("c:{agent}:{}:out:{}", if cid.is_empty() { chat.as_str() } else { cid.as_str() }, uuid()),
        "sender": "main", "body": text, "kind": kind, "sent_at": sent_at,
    });
    if !cid.is_empty() {
        body["conversation_id"] = json!(cid);
    }
    if let Some(id) = &reply_id {
        body["reply_to_message_id"] = json!(id);
    }
    if let Some(thread) = &topic {
        body["thread"] = json!(thread);
    }
    if let Some(turn) = seat.handle.status.borrow().turn.clone() {
        body["turn_id"] = json!(turn.chars().take(120).collect::<String>());
    }
    if !file_ids.is_empty() {
        body["attachment_file_ids"] = json!(file_ids);
        body["attachments"] = json!(rows);
    }
    if cold {
        // Queued before any write: the outbox looks its conversation (and the message it quotes) up again and sends it
        // under the same key.
        body["_chat"] = json!(chat);
        if let Some(q) = &quoted {
            body["_reply_to"] = json!(q);
        }
        member.push(false, "POST", "/v1/messages".into(), body, None).await;
        return Ok(QUEUED.into());
    }
    // One write and, if Onsen gave no answer of its own, one more at once. A timeout queues it: the same key makes a
    // repeat harmless. A refusal is said as it is.
    let mut tries = 0;
    let written = loop {
        let answer = member.request(Method::POST, "/v1/messages", Some(&body), None, TRY).await;
        match answer {
            Ok((status, written)) if (200..300).contains(&status) => break written,
            Ok((408 | 504, _)) => {
                member.push(false, "POST", "/v1/messages".into(), body, None).await;
                return Ok(QUEUED.into());
            }
            Err(Fail::Network(e)) if e.to_lowercase().contains("timed out") || e.to_lowercase().contains("timeout") => {
                member.push(false, "POST", "/v1/messages".into(), body, None).await;
                return Ok(QUEUED.into());
            }
            // A thread Onsen does not have in this conversation: written again without it, once.
            Ok((400, refused)) if body.get("thread").is_some() && why(400, &refused).to_lowercase().contains("thread") => {
                body.as_object_mut().map(|b| b.remove("thread"));
                continue;
            }
            Ok((status, refused)) if (400..500).contains(&status) => return Err(format!("{NOT_TAKEN}（{}）", why(status, &refused))),
            Err(Fail::NoCredential) => return Err(format!("{NOT_TAKEN}（no mesh credential）")),
            other => {
                if tries >= 1 {
                    return Err(format!("{NOT_TAKEN}（{}）", match other {
                        Ok((status, refused)) => why(status, &refused),
                        Err(e) => e.to_string(),
                    }));
                }
                tries += 1;
            }
        }
    };
    let d = if written["data"].is_object() { &written["data"] } else { &written };
    let Some(id) = text_of(&d["message_id"]).or(text_of(&d["id"])) else { return Ok("Onsen 已接受這則訊息，未回傳訊息編號；請勿重送。".into()) };
    seat.handle.replied(id.clone()).await;
    let in_topic = topic.as_ref().filter(|_| body.get("thread").is_some()).map(|t| format!(" in topic {t}")).unwrap_or_default();
    if d["delivery"] == "sent" {
        return Ok(format!("sent (id: onsen:{id})"));
    }
    // A bridge draws it in the person's chat software and reports the numbers it got there: asked at once, then every
    // 150 ms while another wait still fits.
    let end = now_ms() + BRIDGE_WAIT_MS;
    loop {
        let left = (end - now_ms()).clamp(500, 5000) as u64;
        if let Ok((200, row)) = member.get(&format!("/messages/{id}"), Duration::from_millis(left)).await {
            match row["delivery"]["state"].as_str() {
                Some("sent") => {
                    // For an Onsen conversation the chat is the one the report names.
                    let reported = if chat.starts_with("onsen:") || chat.starts_with("member:") { text_of(&row["chat"]).unwrap_or_default() } else { chat.clone() };
                    let mut numbers: Vec<u64> = row["aliases"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter(|a| a["client"] == "telegram" && a["scope"] == agent)
                        .filter_map(|a| {
                            let mut parts = a["client_ref"].as_str()?.split(':');
                            let (alias_chat, n, extra) = (parts.next()?, parts.next()?, parts.next());
                            (!reported.is_empty() && alias_chat == reported && extra.is_none() && !n.starts_with('0')).then(|| n.parse::<u64>().ok()).flatten()
                        })
                        .collect();
                    numbers.sort_unstable();
                    numbers.dedup();
                    return Ok(match numbers.as_slice() {
                        [] => format!("sent (id: onsen:{id})"),
                        [one] => format!("sent (id: {one}){in_topic}"),
                        many => format!("sent {} parts (ids: {}){in_topic}", many.len(), many.iter().map(u64::to_string).collect::<Vec<_>>().join(", ")),
                    });
                }
                Some("failed") => break,
                _ => {}
            }
        }
        if now_ms() + BRIDGE_POLL_MS > end {
            break;
        }
        tokio::time::sleep(Duration::from_millis(BRIDGE_POLL_MS as u64)).await;
    }
    Ok(HELD.into())
}

/// A file's type from its name (onsen-files.ts `MIME`); none: Onsen takes it as plain bytes.
fn mime_of(name: &str) -> Option<&'static str> {
    Some(match name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default().as_str() {
        "md" | "markdown" => "text/markdown",
        "txt" => "text/plain",
        "csv" => "text/csv",
        "json" => "application/json",
        "html" => "text/html",
        "pdf" => "application/pdf",
        "zip" => "application/zip",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "mp4" => "video/mp4",
        "mov" => "video/quicktime",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "ogg" | "oga" => "audio/ogg",
        "wav" => "audio/wav",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        _ => return None,
    })
}

async fn chat_history(agent: &str, owner_chat: Option<&str>, member: &Member, args: &Value) -> Result<String, String> {
    let chat = text_of(&args["chat"]).or(owner_chat.map(str::to_string)).unwrap_or_else(|| "joey".into());
    let timeout = Duration::from_secs(4);
    if let Some(id) = text_of(&args["id"]) {
        let path = match id.strip_prefix('#') {
            Some(onsen) => format!("/messages/{}", encode(onsen)),
            None => format!("/messages/tg:{}?chat={}", encode(id.trim_start_matches("tg:")), encode(&chat)),
        };
        return match member.request(Method::GET, &path, None, None, timeout).await {
            Ok((200, body)) => Ok(line(if body["message"].is_object() { &body["message"] } else { &body }, agent, &chat, true)),
            Ok((status, _)) => Err(format!("Onsen 找不到這一則（{status}）")),
            Err(e) => Err(e.to_string()),
        };
    }
    let mut query = format!("agent={}&chat={}&limit={}", encode(agent), encode(&chat), args["limit"].as_i64().unwrap_or(20).clamp(1, 200));
    for key in ["since", "until", "q", "from", "direction", "ids", "id_range", "before"] {
        if let Some(v) = text_of(&args[key]) {
            query.push_str(&format!("&{key}={}", encode(&v)));
        }
    }
    let full = args["full"] == true;
    if full {
        query.push_str("&full=true");
    }
    match member.request(Method::GET, &format!("/messages?{query}"), None, None, timeout).await {
        Ok((200, body)) => {
            let rows: Vec<String> = body["messages"].as_array().into_iter().flatten().map(|m| line(m, agent, &chat, full)).collect();
            Ok(format!("{}\n共 {} 則，顯示 {} 則", rows.join("\n"), body["total"].as_i64().unwrap_or(rows.len() as i64), rows.len()))
        }
        Ok((status, body)) => Err(format!("Onsen 沒有回答（{status} {}）", crate::onsen::code_of(&body))),
        Err(e) => Err(e.to_string()),
    }
}

/// One message as one line: who, when, its two numbers, its text.
fn line(m: &Value, agent: &str, chat: &str, full: bool) -> String {
    let at = m["at"].as_str().unwrap_or("");
    let when = if at.len() >= 16 { format!("{} {}Z", &at[5..10], &at[11..16]) } else { at.to_string() };
    let who = m["sender_part"].as_str().or(m["sender"].as_str()).or(m["from"].as_str()).unwrap_or("");
    let number = text_of(&m["client_msg_id"]).or(text_of(&m["meta"]["client_msg_id"])).map(|n| format!(" tg:{n}")).unwrap_or_default();
    let body = m["body"].as_str().unwrap_or("");
    let shown: String = if full { body.replace('\n', "\n│ ") } else { body.replace('\n', " ⏎ ").chars().take(200).collect() };
    let more = if !full && body.chars().count() > 200 { "…（全文用 id 取）" } else { "" };
    format!("{agent} / {chat}｜{when}｜{who}｜#{}{number}｜{shown}{more}", text_of(&m["id"]).unwrap_or_default())
}

async fn watch_keep(node: &Node, agent: &str, args: &Value) -> Result<String, String> {
    match args["action"].as_str().unwrap_or("start") {
        "list" => Ok(json!(node.watches.list(agent).await.map_err(|e| e.to_string())?).to_string()),
        "stop" => {
            let id = args["id"].as_str().ok_or("stop 要填 id")?;
            if node.watches.stop(agent, id) { Ok(format!("已要求停止 {id}，結束時會收到結果。")) } else { Err(format!("找不到這個執行中的 watch_keep id：{id}")) }
        }
        "start" => {
            let name = args["name"].as_str().filter(|s| !s.trim().is_empty()).ok_or("start 要填 name")?;
            let command = args["command"].as_str().filter(|s| !s.trim().is_empty()).ok_or("start 要填 command")?;
            let secs = seconds(args["timeout"].as_str().unwrap_or("24h")).ok_or("timeout 寫成秒數或 20m、24h、7d，最長 7d")?;
            let id = node.watches.run(agent, node.workspace(agent), name, command, secs).await.map_err(|e| e.to_string())?;
            Ok(json!({ "id": id, "name": name, "state": "running", "timeout_seconds": secs }).to_string())
        }
        other => Err(format!("action 只有 start、list、stop，不是 {other}")),
    }
}

/// "90", "20m", "24h", "7d" → seconds, at most seven days.
fn seconds(text: &str) -> Option<u64> {
    let text = text.trim();
    let (digits, unit) = match text.chars().last()? {
        's' => (&text[..text.len() - 1], 1),
        'm' => (&text[..text.len() - 1], 60),
        'h' => (&text[..text.len() - 1], 3600),
        'd' => (&text[..text.len() - 1], 86400),
        _ => (text, 1),
    };
    let secs = digits.parse::<u64>().ok()?.checked_mul(unit)?;
    (1..=7 * 86400).contains(&secs).then_some(secs)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timeouts() {
        assert_eq!(seconds("90"), Some(90));
        assert_eq!(seconds("20m"), Some(1200));
        assert_eq!(seconds("7d"), Some(604800));
        assert_eq!(seconds("8d"), None);
        assert_eq!(seconds("0"), None);
    }

    #[test]
    fn a_history_line() {
        let m = json!({ "id": 116189, "at": "2026-12-26T07:27:10Z", "sender": "sonn", "sender_part": "main", "client_msg_id": 10446, "body": "a\nb" });
        assert_eq!(line(&m, "sonn", "1828173984", false), "sonn / 1828173984｜12-26 07:27Z｜main｜#116189 tg:10446｜a ⏎ b");
    }
}
