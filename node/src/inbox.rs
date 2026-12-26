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
    if name == "mail_sent" { return Some(crate::lg4_core::mail::sent(seat, member, args).await); } // [g4] A74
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
                // Checked like every message to a colleague. Whom it goes to is the mail's own sender.
                let guarded = !args["if_no_newer_from"].is_null(); // [p7] S8
                let peek = member.get(&format!("/v1/mail/{}", encode(&id)), WAIT).await.ok(); // [p7] S8
                let to = match crate::jev::pf7_peer::sender(peek, guarded) { Ok(to) => to, Err(e) => return Some(Err(e)) }; // [p7] S8
                let mut out = json!({ "body": body, "sender_session": "main" });
                if let Some(title) = args["title"].as_str() {
                    out["title"] = json!(title);
                }
                if guarded { out["if_no_newer_from"] = args["if_no_newer_from"].clone(); } // [p7] S8
                if let Err(e) = seat.screen_send(&to, &out, true).await { return Some(Err(e)); } // [p7] S8
                accepted(member.request(Method::POST, &format!("/mail/{}/reply{}", encode(&id), if guarded { "/guarded" } else { "" }), Some(&out), None, WAIT).await)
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
            seat.screen_send("the feed wall", &body, false).await?; // [p7] S8
            let posted = accepted(member.request(Method::POST, "/feed/posts", Some(&body), None, WAIT).await)?;
            Ok(format!("已貼出 #{}。不會通知任何人；之後處理相關事情的人問牆時找得到。", text_of(&posted["id"]).unwrap_or_default()))
        }
        Some("mail") => {
            let (to, title) = (to()?, args["title"].as_str().ok_or("信要填 title（50 字內：誰、對什麼、要它做什麼）")?);
            let ask = args["ask"].as_str().ok_or("信要填 ask（要它做什麼、回答什麼、或決定什麼，一句）；填不出來就是動態")?;
            let mut body = json!({ "to": to, "title": title, "body": text, "ask": ask, "deadline": args["deadline"], "no_reply": args["no_reply"] == true, "sender_session": "main" });
            crate::lg4_core::mail::deadline(&mut body); // [g4] A74
            for key in ["op", "idempotency_key", "if_no_newer_from"] {
                if !args[key].is_null() {
                    body[key] = args[key].clone();
                }
            }
            if let Some(quoted) = text_of(&args["reply_to"]) {
                body["reply_to_id"] = json!(quoted);
            }
            let path = if args["if_no_newer_from"].is_null() { "/mail/send" } else { "/mail/send/guarded" };
            seat.screen_send(&to, &body, false).await?; // [p7] S8
            let sent = accepted(member.request(Method::POST, path, Some(&body), None, WAIT).await)?;
            let id = text_of(&sent["id"]).unwrap_or_default();
            Ok(format!("已放進 {to} 的信箱（#{id}）。由收件端決定分流，回報後可用 message(\"mail-{id}\")、mail_sent 或 watch 查。{}", crate::lg4_core::mail::sent_note(seat, text, &sent))) // [g4] A74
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
            seat.screen_send(&to, &body, quoted.is_some()).await?; // [p7] S8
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
