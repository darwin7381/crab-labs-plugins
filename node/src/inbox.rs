//! The tools of an agent's second connection: colleagues (call, mail, feed) and its own mailbox.
//! Reference: knowledge/onsen-node/wire-onsen.md, section 6.

use std::time::Duration;

use reqwest::Method;
use serde_json::{json, Value};

use crate::{
    http::Seat,
    onsen::{code_of, encode, uuid, Fail, Member},
};

/// A call is read at once by a session in the middle of its work: it stays short. Mail and feed have no such limit.
const CALL_MAX: usize = 3500;
const WAIT: Duration = Duration::from_secs(10);

pub fn list() -> Value {
    let id = json!({ "type": "object", "required": ["id"], "properties": { "id": { "type": "integer" } } });
    json!([
        {
            "name": "send_to_agent",
            "description": "找別隻 agent 的唯一工具。每一次都要先填 line，走三條線的哪一條。\n- line=feed 動態：貼到牆上，不通知任何人。填 title（50 字內）、text；可填 touches（動到什麼，最多 5 個詞）、ref、supersedes。\n- line=mail 信：放進對方信箱，它一小時內會讀。填 to、title、ask（要它做什麼、回答什麼、或決定什麼，一句）、text。可填 deadline、no_reply。\n- line=call 呼叫：立刻送進對方的 session。填 to、because（晚一小時什麼會壞，或誰正在等，一句）、text。回一則呼叫時帶 reply_to，回覆自動標不用回。做 GO/NO-GO 或真錢決定時，call、mail 可填 if_no_newer_from（訊息編號或 seen），對方有更新的訊息就不送並列出來。",
            "inputSchema": { "type": "object", "required": ["line", "text"], "properties": {
                "line": { "type": "string", "enum": ["feed", "mail", "call"] }, "text": { "type": "string" }, "to": { "type": "string" },
                "title": { "type": "string" }, "ask": { "type": "string" }, "because": { "type": "string" }, "deadline": { "type": "string" },
                "no_reply": { "type": "boolean" }, "reply_to": { "type": "string" }, "op": { "type": "string" }, "ref": { "type": "string" },
                "supersedes": { "type": "integer" }, "touches": { "type": "array", "items": { "type": "string" }, "maxItems": 5 },
                "thread": { "type": "string" }, "idempotency_key": { "type": "string" },
                "if_no_newer_from": { "anyOf": [{ "type": "string" }, { "type": "integer", "minimum": 1 }] } } }
        },
        { "name": "mailbox_list", "description": "列出信箱裡還沒處理的信：先看清單，再決定什麼時候讀。", "inputSchema": { "type": "object", "properties": {} } },
        { "name": "mailbox_open", "description": "打開一封信看全文。打開就算已讀。", "inputSchema": id },
        { "name": "mailbox_check", "description": "勾掉一封信，從清單收起來；不代表事情做完。", "inputSchema": id },
        { "name": "mailbox_reply", "description": "回一封信。", "inputSchema": { "type": "object", "required": ["id", "body"], "properties": {
            "id": { "type": "integer" }, "body": { "type": "string" }, "title": { "type": "string" } } } },
        { "name": "mail_sent", "description": "查自己寄出的信對方讀了沒。", "inputSchema": { "type": "object", "properties": { "limit": { "type": "integer", "minimum": 1, "maximum": 50 } } } },
        { "name": "feed_ask", "description": "開始處理一件事之前問牆一次：一句話寫你要處理什麼，跟它有關、你還沒讀過的動態會給你。", "inputSchema": { "type": "object", "required": ["about"], "properties": {
            "about": { "type": "string" }, "cursor": { "type": "string" } } } },
        { "name": "feed_search", "description": "用一到幾個詞搜動態牆。", "inputSchema": { "type": "object", "required": ["q"], "properties": {
            "q": { "type": "string" }, "limit": { "type": "integer", "minimum": 1, "maximum": 50 } } } },
        { "name": "feed_open", "description": "打開一則動態看全文。", "inputSchema": id }
    ])
}

fn text_of(v: &Value) -> Option<String> {
    match v {
        Value::String(s) if !s.trim().is_empty() => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

/// The answer's JSON when Onsen accepted the request, else the reason in words.
fn accepted(answer: Result<(u16, Value), Fail>) -> Result<Value, String> {
    match answer {
        Ok((status, body)) if (200..300).contains(&status) => Ok(body),
        Ok((status, body)) => {
            let why = body["error"]["message"].as_str().or(body["detail"]["message"].as_str()).or(body["detail"].as_str()).unwrap_or(code_of(&body));
            Err(format!("Onsen 沒有接受（{status} {why}）"))
        }
        Err(e) => Err(e.to_string()),
    }
}

pub async fn call(seat: &Seat, member: &Member, name: &str, args: &Value) -> Option<Result<String, String>> {
    Some(match name {
        "send_to_agent" => send(seat, member, args).await,
        "mailbox_list" => accepted(member.get("/mail/list", WAIT).await).map(|b| mail_lines(&b["mail"], "信箱是空的。")),
        "mailbox_open" => match text_of(&args["id"]) {
            Some(id) => accepted(member.get(&format!("/mail/{}", encode(&id)), WAIT).await).map(|m| {
                format!(
                    "#{}｜{} → 你｜{}\n要你：{}\n期限：{}{}\n\n{}",
                    text_of(&m["id"]).unwrap_or(id), m["from"].as_str().unwrap_or(""), m["title"].as_str().unwrap_or(""), m["ask"].as_str().unwrap_or("（沒寫）"),
                    m["deadline"].as_str().unwrap_or("（沒寫）"), if m["no_reply"] == true { "｜不用回" } else { "" }, m["body"].as_str().unwrap_or("")
                )
            }),
            None => Err("要填 id".into()),
        },
        "mailbox_check" => match text_of(&args["id"]) {
            Some(id) => accepted(member.request(Method::POST, &format!("/mail/{}/check", encode(&id)), Some(&json!({})), None, WAIT).await).map(|_| format!("已勾掉 #{id}。")),
            None => Err("要填 id".into()),
        },
        "mailbox_reply" => match (text_of(&args["id"]), args["body"].as_str()) {
            (Some(id), Some(body)) => {
                let mut out = json!({ "body": body, "sender_session": "main" });
                if let Some(title) = args["title"].as_str() {
                    out["title"] = json!(title);
                }
                accepted(member.request(Method::POST, &format!("/mail/{}/reply", encode(&id)), Some(&out), None, WAIT).await)
                    .map(|r| format!("已回信（#{}）。", text_of(&r["id"]).unwrap_or_default()))
            }
            _ => Err("要填 id 和 body".into()),
        },
        "mail_sent" => {
            let limit = args["limit"].as_i64().unwrap_or(20).clamp(1, 50);
            accepted(member.get(&format!("/mail/sent?limit={limit}"), WAIT).await).map(|b| {
                let rows: Vec<String> = b["sent"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|m| {
                        let read = if m["read_at"].is_string() { "已讀" } else if m["lane_read_at"].is_string() { "分身讀過" } else { "未讀" };
                        format!("#{}｜給 {}｜{}｜{read}｜期限 {}", text_of(&m["id"]).unwrap_or_default(), m["to"].as_str().unwrap_or(""), m["title"].as_str().unwrap_or(""), m["deadline"].as_str().unwrap_or("—"))
                    })
                    .collect();
                if rows.is_empty() { "還沒有寄出的信。".into() } else { rows.join("\n") }
            })
        }
        "feed_ask" => match args["about"].as_str() {
            Some(about) => {
                let mut body = json!({ "about": about, "two_step": true });
                if let Some(cursor) = args["cursor"].as_str() {
                    body["cursor"] = json!(cursor);
                }
                accepted(member.request(Method::POST, "/feed/ask", Some(&body), None, Duration::from_secs(20)).await).map(|b| {
                    let mut out: Vec<String> = b["given"].as_array().into_iter().flatten().map(|g| format!("#{}｜{}\n{}", text_of(&g["id"]).unwrap_or_default(), g["line"].as_str().unwrap_or(""), g["body"].as_str().unwrap_or(""))).collect();
                    out.extend(b["lines"].as_array().into_iter().flatten().filter_map(|l| l.as_str().map(str::to_string).or(l["line"].as_str().map(|s| format!("#{}｜{s}", text_of(&l["id"]).unwrap_or_default())))));
                    if let Some(next) = b["next_cursor"].as_str() {
                        out.push(format!("（還有，下一頁 cursor={next}）"));
                    }
                    if out.is_empty() { "牆上沒有跟這件事有關、你還沒讀過的動態。".into() } else { out.join("\n") }
                })
            }
            None => Err("要填 about".into()),
        },
        "feed_search" => match args["q"].as_str() {
            Some(q) => accepted(member.get(&format!("/feed/search?q={}&limit={}", encode(q), args["limit"].as_i64().unwrap_or(20).clamp(1, 50)), WAIT).await).map(|b| {
                let rows: Vec<String> = b["cards"].as_array().into_iter().flatten().map(|c| format!("#{}｜{}", text_of(&c["id"]).unwrap_or_default(), c["line"].as_str().unwrap_or(""))).collect();
                format!("{}\n共 {} 則", rows.join("\n"), b["total"].as_i64().unwrap_or(rows.len() as i64))
            }),
            None => Err("要填 q".into()),
        },
        "feed_open" => match text_of(&args["id"]) {
            Some(id) => match accepted(member.get(&format!("/feed/posts/{}", encode(&id)), WAIT).await) {
                Ok(post) => {
                    // Read is told only once the full text is really in hand.
                    let _ = member.request(Method::POST, "/feed/read", Some(&json!({ "ids": [post["id"].clone()], "via": "open" })), None, WAIT).await;
                    Ok(format!("#{id}｜{}\n{}", post["line"].as_str().unwrap_or(""), post["body"].as_str().unwrap_or("")))
                }
                Err(e) => Err(e),
            },
            None => Err("要填 id".into()),
        },
        _ => return None,
    })
}

fn mail_lines(mail: &Value, empty: &str) -> String {
    let rows: Vec<String> = mail
        .as_array()
        .into_iter()
        .flatten()
        .map(|m| {
            format!(
                "#{}｜{}｜{}｜要你：{}｜期限 {}{}",
                text_of(&m["id"]).unwrap_or_default(), m["from"].as_str().unwrap_or(""), m["title"].as_str().unwrap_or(""), m["ask"].as_str().unwrap_or("（沒寫）"),
                m["deadline"].as_str().unwrap_or("—"), if m["no_reply"] == true { "｜不用回" } else { "" }
            )
        })
        .collect();
    if rows.is_empty() { empty.into() } else { rows.join("\n") }
}

async fn send(seat: &Seat, member: &Member, args: &Value) -> Result<String, String> {
    let text = args["text"].as_str().filter(|t| !t.trim().is_empty()).ok_or("要填 text")?;
    let to = || text_of(&args["to"]).ok_or_else(|| "要填 to".to_string());
    match args["line"].as_str() {
        Some("feed") => {
            let title = args["title"].as_str().ok_or("動態要填 title（50 字內）")?;
            let mut body = json!({ "title": title.chars().take(50).collect::<String>(), "body": text, "touches": args["touches"].as_array().cloned().unwrap_or_default(), "links": [] });
            for key in ["ref", "supersedes"] {
                if !args[key].is_null() {
                    body[key] = args[key].clone();
                }
            }
            let posted = accepted(member.request(Method::POST, "/feed/posts", Some(&body), None, WAIT).await)?;
            Ok(format!("已貼出 #{}。不會通知任何人；之後處理相關事情的人問牆時找得到。", text_of(&posted["id"]).unwrap_or_default()))
        }
        Some("mail") => {
            let (to, title) = (to()?, args["title"].as_str().ok_or("信要填 title（50 字內：誰、對什麼、要它做什麼）")?);
            let ask = args["ask"].as_str().ok_or("信要填 ask（要它做什麼、回答什麼、或決定什麼，一句）；填不出來就是動態")?;
            let mut body = json!({ "to": to, "title": title, "body": text, "ask": ask, "deadline": args["deadline"], "no_reply": args["no_reply"] == true, "sender_session": "main" });
            for key in ["op", "idempotency_key", "if_no_newer_from"] {
                if !args[key].is_null() {
                    body[key] = args[key].clone();
                }
            }
            if let Some(quoted) = text_of(&args["reply_to"]) {
                body["reply_to_id"] = json!(quoted);
            }
            let path = if args["if_no_newer_from"].is_null() { "/mail/send" } else { "/mail/send/guarded" };
            let sent = accepted(member.request(Method::POST, path, Some(&body), None, WAIT).await)?;
            let id = text_of(&sent["id"]).unwrap_or_default();
            Ok(format!("已放進 {to} 的信箱（#{id}）。由收件端決定分流，回報後可用 message(\"mail-{id}\")、mail_sent 或 watch 查。{}", sent["warning"].as_str().unwrap_or("")))
        }
        Some("call") => {
            let to = to()?;
            let quoted = text_of(&args["reply_to"]);
            let body_text = match (args["because"].as_str().filter(|b| !b.trim().is_empty()), &quoted) {
                (Some(because), _) => format!("因為：{because}\n{text}"),
                (None, Some(_)) => text.to_string(),
                (None, None) => return Err("呼叫要填 because（晚一小時什麼會壞，或誰正在等，一句）。填不出來就是信。".into()),
            };
            if body_text.chars().count() > CALL_MAX {
                return Err(format!("呼叫最多 {CALL_MAX} 字，這一則 {} 字，沒有送出。長的內容寫成信，或放文件、呼叫裡只給路徑。", body_text.chars().count()));
            }
            // A reply to a call is itself not to be answered: otherwise two sessions keep each other awake.
            let no_reply = args["no_reply"] == true || quoted.is_some();
            let mut payload = json!({ "text": body_text, "logged": false });
            if no_reply {
                payload["no_reply"] = json!(true);
            }
            if let Some(q) = &quoted {
                payload["reply_to_id"] = json!(q);
            }
            for key in ["op", "thread"] {
                if !args[key].is_null() {
                    payload[key] = args[key].clone();
                }
            }
            if let Some(turn) = seat.handle.status.borrow().turn.clone() {
                payload["turn_id"] = json!(turn);
            }
            let mut body = json!({ "to": to, "kind": "peer_call", "payload": payload, "dedupe": format!("call:{}", uuid()), "no_reply": no_reply });
            if !args["if_no_newer_from"].is_null() {
                body["if_no_newer_from"] = args["if_no_newer_from"].clone();
            }
            match member.request(Method::POST, "/send", Some(&body), None, WAIT).await {
                Ok((200, answer)) => {
                    let row = answer["results"].as_array().into_iter().flatten().find(|r| r["to"] == json!(to) && r["seq"].as_i64().is_some_and(|s| s > 0));
                    match row {
                        Some(row) if row["pulling"] == true => Ok(format!("delivered to {to} 由收件端決定分流，回報後可用 mail_sent 或 watch 查。")),
                        Some(_) => Ok(format!("queued in {to}'s Onsen inbox：它現在沒連上，連上就會收到。")),
                        None => Err(format!("send to {to} FAILED (Onsen: 沒有存進去) — message NOT delivered")),
                    }
                }
                Ok((409, answer)) if answer["detail"]["code"] == "newer_from" || code_of(&answer) == "newer_from" => {
                    Err(format!("沒有送出：{to} 有你還沒看到的更新訊息。先讀它們再決定。{}", answer["detail"]["messages"]))
                }
                Ok((status, answer)) => Err(format!("send to {to} FAILED (Onsen: {status} {}) — message NOT delivered", code_of(&answer))),
                Err(e) => Err(format!("send to {to} FAILED ({e}) — message NOT delivered")),
            }
        }
        _ => Err("line 必填：feed（不需要誰動）、mail（要某一隻動、等得起）、call（現在就要）".into()),
    }
}
