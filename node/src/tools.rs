//! The tools an agent's Claude Code sees on its MCP connection.

use std::time::Duration;

use reqwest::Method;
use serde_json::{json, Value};

use crate::{
    http::{Node, Seat},
    now_ms,
    onsen::{encode, iso, uuid, Fail, Member},
};

const TEXT_FORMAT: &str = "Onsen 的文字預設是 markdown rich（GFM）：這裡寫的字存成 markdown，各個客戶端照樣畫出來，不用跳脫。段落、清單、表格、程式區塊之間都留空行。連結獨立一行、裸網址。";

pub const INBOX_INSTRUCTIONS: &str = "send_to_agent：找別隻 agent 只有這一個工具，底下三條線（line=feed 動態／mail 信／call 呼叫）。每送一次都在花對方的一個回合：不需要誰動用動態，要某一隻動、等得起用信，現在就要才用呼叫。別隻和系統送來的東西先看標籤上的 verified，再照內容本身對不對判斷。";

pub fn list(seat: &Seat, role: &str) -> Value {
    // An agent's second connection holds the tools for colleagues; the node's own address ("all") holds everything.
    let inbox: Vec<Value> = if seat.member.is_some() && role != "tg" { crate::inbox::list().as_array().cloned().unwrap_or_default() } else { Vec::new() };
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
        tools.extend([
            json!({
                "name": "reply",
                "description": "Reply in the conversation: the only output the sender sees and the only signal that pushes to their phone. Pass chat_id from the inbound message. Optionally pass reply_to (message_id) to quote, and files (absolute paths).",
                "inputSchema": { "type": "object", "required": ["chat_id", "text"], "properties": {
                    "chat_id": { "type": "string" }, "text": { "type": "string", "description": TEXT_FORMAT },
                    "reply_to": { "type": "string", "description": "Message ID to quote: message_id from the inbound <channel> block." },
                    "files": { "type": "array", "items": { "type": "string" }, "description": "Absolute file paths to attach, at most 25 MB each." },
                    "format": { "type": "string", "enum": ["rich", "text"] } } }
            }),
            json!({
                "name": "react",
                "description": "在對方的一則訊息上按一個表情：靜默的狀態記號，不是回報。只用這一組：🫡 收到或開工、👍 認同、💯 漂亮、🎉 完成、🤔 在查、😢 卡住、🔥 發現。",
                "inputSchema": { "type": "object", "required": ["chat_id", "message_id", "emoji"], "properties": {
                    "chat_id": { "type": "string" }, "message_id": { "type": "string" }, "emoji": { "type": "string" } } }
            }),
            json!({
                "name": "edit_message",
                "description": "Edit a message you sent: silent, no push. A new stage or a result is a new reply.",
                "inputSchema": { "type": "object", "required": ["chat_id", "message_id", "text"], "properties": {
                    "chat_id": { "type": "string" }, "message_id": { "type": "string" }, "text": { "type": "string", "description": TEXT_FORMAT } } }
            }),
            json!({
                "name": "download_attachment",
                "description": "Fetch an attachment of a message: pass the attachment_file_id of its <channel> tag. Returns a local path; Read it.",
                "inputSchema": { "type": "object", "required": ["file_id"], "properties": { "file_id": { "type": "string" } } }
            }),
            json!({
                "name": "chat_history",
                "description": "查之前講過什麼：你和對方在這裡的每一則問答都在 Onsen。不帶參數是最新 20 則。用 since/until 選時間（ISO 或 30m、2h、3d），from 或 direction 選誰說的，q 搜內容，id 取某一則全文（純數字或 tg:N 是訊息編號，#N 是 Onsen 編號）。",
                "inputSchema": { "type": "object", "properties": {
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200 }, "since": { "type": "string" }, "until": { "type": "string" },
                    "q": { "type": "string" }, "id": { "type": "string" }, "chat": { "type": "string" }, "from": { "type": "string" },
                    "direction": { "type": "string", "enum": ["in", "out"] }, "ids": { "type": "string" }, "id_range": { "type": "string" },
                    "before": { "type": "integer" }, "full": { "type": "boolean" } } }
            }),
        ]);
    }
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
        "watch_keep" => watch_keep(node, agent, args).await,
        "reply" => reply(agent, seat, member()?, args).await,
        "react" => {
            let (id, emoji) = (target(seat, member()?, args).await?, args["emoji"].as_str().ok_or("要填 emoji")?);
            done(member()?.request(Method::POST, &format!("/v1/messages/{id}/reactions"), Some(&json!({ "emojis": [emoji] })), None, SHORT).await, "reacted")
        }
        "edit_message" => {
            let (id, text) = (target(seat, member()?, args).await?, args["text"].as_str().ok_or("要填 text")?);
            done(member()?.request(Method::PUT, &format!("/v1/messages/{id}"), Some(&json!({ "text": text })), None, SHORT).await, "edited")
        }
        "chat_history" => chat_history(agent, node.owner_chat(agent), member()?, args).await,
        "download_attachment" => {
            let file = args["file_id"].as_str().ok_or("要填 file_id")?;
            crate::agent::save(member()?, &seat.files, "dl", "", file, Duration::from_secs(20)).await.map_err(|why| format!("沒有取到這個檔案：{why}"))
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

/// A chat id as the model knows it → Onsen's conversation id, as Onsen gave it.
async fn conversation(seat: &Seat, member: &Member, chat: &str) -> Result<Value, String> {
    if let Some(id) = chat.strip_prefix("onsen:") {
        return Ok(json!(id));
    }
    if let Some(id) = seat.conversations.lock().unwrap().get(chat) {
        return Ok(id.clone());
    }
    match member.get(&format!("/v1/conversations/by-chat/{}", encode(chat)), Duration::from_secs(5)).await {
        Ok((200, body)) if text_of(&body["data"]["id"]).is_some() => {
            let id = body["data"]["id"].clone();
            seat.conversations.lock().unwrap().insert(chat.to_string(), id.clone());
            Ok(id)
        }
        Ok((status, _)) => Err(format!("Onsen 找不到這個聊天（{status}）：{chat}")),
        Err(e) => Err(e.to_string()),
    }
}

/// A message number as the model knows it → Onsen's message id.
async fn message(member: &Member, conversation: &Value, chat: &str, number: &str) -> Option<String> {
    if let Some(id) = number.strip_prefix("onsen:").or(number.strip_prefix("form-")) {
        return Some(id.to_string());
    }
    let cid = text_of(conversation)?;
    let extra = if chat.starts_with('-') { format!("?chat={}", encode(chat)) } else { String::new() };
    match member.get(&format!("/v1/conversations/{cid}/messages/by-client-id/{}{extra}", encode(number)), Duration::from_secs(5)).await {
        Ok((200, body)) => text_of(&body["data"]["id"]),
        _ => None,
    }
}

async fn target(seat: &Seat, member: &Member, args: &Value) -> Result<String, String> {
    let chat = text_of(&args["chat_id"]).ok_or("要填 chat_id")?;
    let number = text_of(&args["message_id"]).ok_or("要填 message_id")?;
    let cid = conversation(seat, member, &chat).await?;
    message(member, &cid, &chat, &number).await.ok_or_else(|| format!("Onsen 找不到這一則：{number}"))
}

async fn reply(agent: &str, seat: &Seat, member: &Member, args: &Value) -> Result<String, String> {
    let chat = text_of(&args["chat_id"]).ok_or("要填 chat_id")?;
    let text = args["text"].as_str().unwrap_or("");
    let files: Vec<&str> = args["files"].as_array().map(|f| f.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
    if text.trim().is_empty() && files.is_empty() {
        return Err("要填 text 或 files".into());
    }
    let cid = conversation(seat, member, &chat).await?;
    let stamp = now_ms();
    let mut file_ids = Vec::new();
    for (i, path) in files.iter().enumerate() {
        let (owned, key) = (path.to_string(), format!("c:{agent}:{chat}:file:{stamp}:{i}"));
        let bytes = tokio::task::spawn_blocking(move || std::fs::read(owned)).await.map_err(|e| e.to_string())?.map_err(|e| format!("讀不到檔案 {path}：{e}"))?;
        if bytes.is_empty() || bytes.len() > 25 * 1024 * 1024 {
            return Err(format!("檔案是空的或超過 25 MB：{path}"));
        }
        let name = std::path::Path::new(path).file_name().and_then(|n| n.to_str()).unwrap_or("file");
        match member.upload(name, mime_of(name), bytes, &key).await {
            Ok((status, body)) if (200..300).contains(&status) && text_of(&body["data"]["id"]).is_some() => file_ids.push(body["data"]["id"].clone()),
            Ok((status, _)) => return Err(format!("檔案沒有存進 Onsen（{status}）：{path}。這一則沒有送出。")),
            Err(e) => return Err(format!("檔案沒有存進 Onsen：{e}。這一則沒有送出。")),
        }
    }
    let kind = match (text.trim().is_empty(), args["format"].as_str()) {
        (true, _) => "document",
        (false, Some("text")) => "text",
        _ => "rich",
    };
    let mut body = json!({
        "conversation_id": cid, "idem_key": format!("c:{agent}:{}:out:{}", text_of(&cid).unwrap_or_default(), uuid()),
        "sender": "main", "body": text, "kind": kind, "sent_at": iso(stamp),
    });
    if let Some(turn) = seat.handle.status.borrow().turn.clone() {
        body["turn_id"] = json!(turn.chars().take(120).collect::<String>());
    }
    if !file_ids.is_empty() {
        body["attachment_file_ids"] = json!(file_ids);
    }
    if let Some(quoted) = text_of(&args["reply_to"]) {
        if let Some(id) = message(member, &cid, &chat, &quoted).await {
            body["reply_to_message_id"] = json!(id);
        }
    }
    // Written once, whatever happens: the same idem_key makes a repeat harmless.
    let mut answer = Err(Fail::Network(String::new()));
    for wait in [0, 1, 3] {
        tokio::time::sleep(Duration::from_secs(wait)).await;
        answer = member.request(Method::POST, "/v1/messages", Some(&body), None, Duration::from_secs(15)).await;
        match &answer {
            Ok((status, _)) if *status < 500 && *status != 408 => break,
            _ => {}
        }
    }
    let written = match answer {
        Ok((status, written)) if (200..300).contains(&status) => written,
        Ok((status, refused)) if status < 500 && status != 408 => {
            return Err(format!("Onsen 沒有接受這一則（{status} {}）", refused["error"]["message"].as_str().unwrap_or(crate::onsen::code_of(&refused))));
        }
        _ => {
            member.push(false, "POST", "/v1/messages".into(), body, None).await;
            return Ok("Onsen 暫時沒回應，這一則已排入重送，不會重複".into());
        }
    };
    let d = if written["data"].is_object() { &written["data"] } else { &written };
    let Some(id) = text_of(&d["message_id"]).or(text_of(&d["id"])) else { return Ok("sent".into()) };
    seat.handle.replied(id.clone()).await;
    if d["delivery"] == "sent" {
        return Ok(format!("sent (id: onsen:{id})"));
    }
    // A bridge draws it in the person's chat software and reports the number it got there.
    for _ in 0..20 {
        tokio::time::sleep(Duration::from_millis(150)).await;
        let Ok((200, row)) = member.get(&format!("/messages/{id}"), Duration::from_secs(3)).await else { continue };
        match row["delivery"]["state"].as_str() {
            Some("sent") => {
                let prefix = format!("{chat}:");
                let numbers: Vec<&str> = row["aliases"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|a| a["scope"] == agent)
                    .filter_map(|a| a["client_ref"].as_str()?.strip_prefix(&prefix))
                    .collect();
                return Ok(match numbers.as_slice() {
                    [] => format!("sent (id: onsen:{id})"),
                    [one] => format!("sent (id: {one})"),
                    many => format!("sent {} parts (ids: {})", many.len(), many.join(", ")),
                });
            }
            Some("failed") => break,
            _ => {}
        }
    }
    Ok("已寫進 Onsen（網頁看得到）；Telegram 還沒送到，會再送".into())
}

fn mime_of(name: &str) -> &'static str {
    match name.rsplit('.').next().unwrap_or("").to_ascii_lowercase().as_str() {
        "pdf" => "application/pdf",
        "txt" | "log" | "md" => "text/plain",
        "csv" => "text/csv",
        "json" => "application/json",
        "mp4" => "video/mp4",
        "mp3" => "audio/mpeg",
        "zip" => "application/zip",
        // Images go as plain bytes, as the per-agent daemon sent them: the server reads the type from the content.
        _ => "application/octet-stream",
    }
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
