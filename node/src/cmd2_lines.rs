//! Restart lines have local effect even while their draw is in the member's
//! shared outbox. That same outbox owns ordering, wakeup and retry.
#![allow(dead_code)] // Draw is reached through A17 on integration.
use crate::{
    cmd2_resume::{clip, collapse},
    now_ms,
    onsen::{iso, Member},
};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::{io::Write, os::unix::fs::OpenOptionsExt, time::Duration};

const PATH: &str = "/restart-lines";
#[derive(Default)]
pub(crate) struct Stats {
    pub lines_drawn: u64,
    pub lines_spooled: u64,
    pub duplicates: u64,
    pub posted: u64,
    pub rejected: u64,
    pub skipped: u64,
    pub last_skipped: Option<Value>,
}

async fn lines(
    member: &Member,
    change: Option<impl FnOnce(&mut Vec<Value>) + Send + 'static>,
) -> Vec<Value> {
    let name = member.name.clone();
    let prior = (member.rejected.file_name().and_then(|n| n.to_str()) == Some("rejected.jsonl"))
        .then(|| member.rejected.with_file_name("lines.json"));
    let result = member
        .store
        .call(move |db| {
            let raw = db
                .query_row(
                    "SELECT lines FROM cmd2_lines WHERE agent=?1",
                    [&name],
                    |r| r.get::<_, String>(0),
                )
                .optional()?;
            let first = raw.is_none();
            let raw = raw.or_else(|| std::fs::read_to_string(prior?).ok());
            let mut lines = raw
                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                .and_then(|j| j.get("lines")?.as_array().cloned())
                .unwrap_or_default();
            if first || change.is_some() {
                if let Some(f) = change {
                    f(&mut lines);
                }
                lines.drain(..lines.len().saturating_sub(200));
                db.execute(
                    "INSERT OR REPLACE INTO cmd2_lines(agent,lines) VALUES (?1,?2)",
                    params![name, json!({"lines":lines}).to_string()],
                )?;
            }
            Ok(lines)
        })
        .await;
    result.unwrap_or_else(|_| {
        tracing::warn!("{}: onsen: could not store restart lines", member.name);
        vec![]
    })
}

pub(crate) async fn read(member: &Member) -> Vec<Value> {
    lines(member, None::<fn(&mut Vec<Value>)>).await
}

async fn update(member: &Member, idem: &str, key: &'static str, value: Value) {
    let idem = idem.to_owned();
    lines(
        member,
        Some(move |all: &mut Vec<Value>| {
            if let Some(line) = all.iter_mut().find(|l| l["idem_key"] == idem) {
                line[key] = value;
            }
        }),
    )
    .await;
}

fn numeric(id: &Value) -> Value {
    match id {
        Value::String(n) => n
            .trim()
            .parse::<i64>()
            .map(Value::from)
            .unwrap_or_else(|_| json!(n.trim().parse::<f64>().ok())),
        Value::Bool(b) => json!(i32::from(*b)),
        Value::Number(_) => id.clone(),
        _ => Value::Null,
    }
}

pub(crate) async fn draw(
    member: &Member,
    chat: &str,
    reference: &str,
    by: &str,
    at: &str,
    conversation: &str,
) {
    let idem = format!("tg:{}:{chat}:line:{reference}", member.name);
    let mut body =
        json!({"conversation_id":conversation,"idem_key":idem,"at":at,"client_msg_id":reference});
    if !by.is_empty() {
        body["by"] = json!(by)
    }
    let local = json!({"chat":chat,"at":at,"idem_key":idem,"client_msg_id":reference,"by":by,"id":null,"lifted_at":null});
    lines(
        member,
        Some(move |all: &mut Vec<Value>| {
            all.retain(|l| l["idem_key"] != local["idem_key"]);
            all.push(local);
        }),
    )
    .await;
    let why = match member
        .request(
            reqwest::Method::POST,
            PATH,
            Some(&body),
            None,
            Duration::from_millis(2500),
        )
        .await
    {
        Ok((200..=299, answer)) if !answer["id"].is_null() => {
            update(member, &idem, "id", numeric(&answer["id"])).await;
            member.cmd2_clear.stats.lock().unwrap().lines_drawn += 1;
            return;
        }
        Ok((status, _)) => format!("HTTP {status}"),
        Err(crate::onsen::Fail::NoCredential) => "no mesh credential".into(),
        Err(e) => clip(&collapse(&e.to_string()), 120),
    };
    member
        .push(false, "POST", PATH.into(), json!({"k":"l","r":body}), None)
        .await;
    member.cmd2_clear.stats.lock().unwrap().lines_spooled += 1;
    tracing::warn!("{}: onsen: restart line in chat {chat} not drawn directly ({why}); in the spool, drawn when Onsen answers",member.name);
}

fn code(r: &Value) -> String {
    clip(r["error"]["code"].as_str().unwrap_or(""), 60)
}
fn permanent(status: u16, r: &Value) -> bool {
    (400..500).contains(&status)
        && !matches!(status, 401 | 408 | 425 | 429)
        && !(status == 403 && code(r) == "not_authenticated")
}
fn stringify(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Object(_) => "[object Object]".into(),
        _ => v.to_string(),
    }
}
fn rejected_why(status: u16, r: &Value) -> String {
    let e = if r["error"].is_null() {
        &r["detail"]
    } else {
        &r["error"]
    };
    let message = if !code(r).is_empty() {
        let value = if e["message"].is_null() {
            &e["code"]
        } else {
            &e["message"]
        };
        let msg = clip(&collapse(&stringify(value)), 300);
        if msg.is_empty() {
            "no reason given".to_owned()
        } else {
            msg
        }
    } else if !r["error"].is_null() {
        clip(&stringify(e), 200)
    } else if e.is_null() {
        "\"\"".into()
    } else {
        clip(&e.to_string(), 200)
    };
    format!("HTTP {status} {message}")
}

async fn sync(member: &Member, line: &Value) -> bool {
    let body = &line["r"];
    let idem = body["idem_key"].as_str().unwrap_or("");
    let Ok((status, r)) = member
        .request(
            reqwest::Method::POST,
            PATH,
            Some(body),
            None,
            Duration::from_secs(15),
        )
        .await
    else {
        return false;
    };
    if (200..300).contains(&status) {
        if !r["id"].is_null() {
            update(member, idem, "id", numeric(&r["id"])).await
        }
        let mut stats = member.cmd2_clear.stats.lock().unwrap();
        if r["duplicate"] == true {
            stats.duplicates += 1
        } else {
            stats.posted += 1;
            stats.lines_drawn += 1
        }
        return true;
    }
    if !permanent(status, &r) {
        return false;
    }
    let at = iso(now_ms());
    let rejected = json!({"at":at,"why":rejected_why(status,&r),"line":line});
    let file = member.rejected.clone();
    let _ = tokio::task::spawn_blocking(move || {
        if let Some(dir) = file.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .append(true)
            .create(true)
            .mode(0o600)
            .open(file)
        {
            let _ = f.write_all(format!("{rejected}\n").as_bytes());
        }
    })
    .await;
    let mut skip = json!({"at":at,"kind":"l","path":PATH,"status":status,"key":clip(idem,200)});
    if !code(&r).is_empty() {
        skip["code"] = json!(code(&r))
    }
    {
        let mut stats = member.cmd2_clear.stats.lock().unwrap();
        stats.rejected += 1;
        stats.skipped += 1;
        stats.last_skipped = Some(skip);
    }
    update(member, idem, "rejected", json!(true)).await;
    true
}

pub(crate) async fn flush(
    member: &Member,
    id: i64,
    path: &str,
    line: &Value,
    wait: &mut Duration,
) -> bool {
    if path != PATH || line["k"] != "l" {
        return false;
    }
    if sync(member, line).await {
        *wait = Duration::from_secs(1);
        let _ = member
            .store
            .call(move |db| db.execute("DELETE FROM outbox WHERE id=?1", [id]))
            .await;
    } else {
        tokio::time::sleep(*wait).await;
        *wait = (*wait * 2).min(Duration::from_secs(60));
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cmd2_test::Rig;
    use axum::{routing::post, Json, Router};
    #[test]
    fn transient_and_permanent_failures() {
        for status in [200, 302, 401, 408, 425, 429, 503] {
            assert!(!permanent(status, &Value::Null))
        }
        assert!(!permanent(
            403,
            &json!({"error":{"code":"not_authenticated"}})
        ));
        assert!(permanent(403, &json!({"error":{"code":"denied"}})));
        assert!(permanent(422, &Value::Null));
    }
    #[tokio::test]
    async fn retry_requires_no_id_and_deduplicates_counts() {
        let rig = Rig::new(Router::new().route(
            PATH,
            post(|Json(body): Json<Value>| async move {
                Json(json!({"duplicate":body["client_msg_id"]=="1"}))
            }),
        ))
        .await;
        for n in ["1", "2", "2"] {
            draw(&rig.member, "18", n, "", &iso(10), "54").await;
            let r =
                json!({"k":"l","r":{"client_msg_id":n,"idem_key":format!("tg:adam:18:line:{n}")}});
            assert!(sync(&rig.member, &r).await);
        }
        assert_eq!(read(&rig.member).await.len(), 2);
        let s = rig.member.cmd2_clear.stats.lock().unwrap();
        assert_eq!(
            (s.duplicates, s.posted, s.lines_drawn, s.lines_spooled),
            (1, 2, 2, 3)
        );
    }

    #[tokio::test]
    async fn bad_prior_and_rolling_window() {
        let rig = Rig::new(Router::new()).await;
        std::fs::write(rig.dir.join("lines.json"), "[]").unwrap();
        assert!(read(&rig.member).await.is_empty());
        lines(
            &rig.member,
            Some(|all: &mut Vec<Value>| {
                all.extend((0..203).map(|i| json!({"idem_key":i.to_string()})));
            }),
        )
        .await;
        let saved = read(&rig.member).await;
        assert_eq!(saved.len(), 200);
        assert_eq!(saved[0]["idem_key"], "3");
        assert_eq!(saved[199]["idem_key"], "202");
    }
}
