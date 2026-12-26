//! Finish the prior process's pending writes as one SQLite transaction
//! before a new listener can claim a delivery.
use super::*;
use pf7_pull::truth;
use rusqlite::{params, Transaction};
use std::collections::HashSet;
struct Saved {
    key: String,
    state: String,
    meta: Value,
    body: String,
    claim: Option<Claim>,
    refs: Vec<Value>,
    binding: Value,
}
fn cut_retake(state: &str, refs: &[Value], b: &Value, owned: bool) -> bool {
    state == "queued"
        && refs.len() == 1
        && refs[0]["reason"] == "cut"
        && refs[0]["onsen_version"].as_i64().unwrap_or(0)
            > b["taken_version"]
                .as_i64()
                .or(b["offer_version"].as_i64())
                .unwrap_or(0)
        && ["in_session_at", "session_id", "turn"]
            .iter()
            .all(|k| truth(&b[*k]))
        && (truth(&b["cutPending"]) || owned)
        && (b["session_id"] != "main"
            || truth(&b["awaitingReceipt"])
            || b["last_outcome"] == "completed")
}
fn preview(meta: &Value) -> String {
    if let Some(text) = meta["reply_preview"].as_str().filter(|s| !s.is_empty()) {
        return text.into();
    }
    match meta["handled_by"].as_str().unwrap_or("舊紀錄") {
        tool @ ("mailbox_check" | "mailbox_decide") => tool.into(),
        tool => format!("{tool}（未存回覆文字）"),
    }
}
fn recent(meta: &Value, now: i64) -> bool {
    let time = if meta["cut_at"].is_null() {
        &meta["ts"]
    } else {
        &meta["cut_at"]
    };
    time.as_str()
        .and_then(crate::render::parse_iso)
        .is_some_and(|at| (now - 3_600_000..=now).contains(&at))
}
fn report(tx: &Transaction<'_>, agent: &str, claim: &Claim, outcome: &str) -> rusqlite::Result<()> {
    let (id, key) = (&claim.item, &claim.claim);
    let body = json!({"claim_id":key,"outcome":outcome,"at":crate::onsen::iso(now_ms())});
    tx.execute("INSERT INTO outbox(agent,report,method,path,body,idem,created) VALUES (?1,1,'PUT',?2,?3,?4,?5)",params![agent,format!("/v1/items/{id}/report"),body.to_string(),format!("ir:{id}:{key}:{outcome}"),now_ms()])?;
    Ok(())
}
fn review(
    tx: &Transaction<'_>,
    agent: &str,
    receiver: bool,
    rows: &mut [Saved],
    event: &str,
    ids: &[String],
) -> rusqlite::Result<()> {
    let entries = ids
        .iter()
        .filter_map(|key| rows.iter().find(|r| &r.key == key))
        .map(|r| json!({"id":r.key,"text":format!("{}\n回覆：{}",r.body,preview(&r.meta))}))
        .collect::<Vec<_>>();
    tx.execute(
        "INSERT OR IGNORE INTO pf7_review(agent,event,entries) VALUES (?1,?2,?3)",
        params![agent, event, json!(entries).to_string()],
    )?;
    for key in ids {
        let Some(r) = rows.iter_mut().find(|r| &r.key == key) else {
            continue;
        };
        if r.state == "grouped" || r.meta["reason"] == "handoff_done" {
            continue;
        }
        if let (true, Some(claim)) = (receiver, &r.claim) {
            report(tx, agent, claim, "owed")?;
        }
        r.state = "grouped".into();
        r.meta["reason"] = json!("reply_review");
        r.meta["review"] = json!(event);
        r.meta["gen"] = Value::Null;
        r.meta["prompt_id"] = Value::Null;
        tx.execute(
            "UPDATE item SET state='grouped',meta=?3 WHERE agent=?1 AND key=?2",
            params![agent, key, r.meta.to_string()],
        )?;
    }
    Ok(())
}
// p8 owns the live groupReplies queue. Build a batch only for the
// interrupted, previously targeted rows found during recovery.
fn batch(rows: &[Saved], ids: &[String], event: &str) -> String {
    let mut lines=vec!["切斷前你回過這幾則舊訊息，不是新的指示。先查做到哪：做過的不要重做，沒做完的接著做；已經做完的不用再回，處理完用 handoff_done 勾掉。".to_owned(),
        format!("全文：message(\"{event}\")，勾掉：handoff_done(id=\"{event}\")")];
    for id in ids.iter().take(30) {
        let Some(r) = rows.iter().find(|r| &r.key == id) else {
            continue;
        };
        let m = &r.meta;
        let label = if let Some(mail) = m["mail_id"].as_str() {
            format!("message(\"mail-{mail}\")")
        } else if let Some(h) = m["handoff"].as_str().or(m["btcc_msg_id"].as_str()) {
            format!("message({})", json!(h))
        } else if let Some(mid) = m["message_id"].as_str() {
            format!("#{mid}")
        } else {
            id.clone()
        };
        let clip = |v: &str| {
            v.chars()
                .take(80)
                .collect::<String>()
                .replace(['\r', '\n'], " ")
                .replace('<', "＜")
                .replace('>', "＞")
        };
        lines.push(
            if truth(&m["watch_result"]) || m["target"] == "main:private" {
                format!("{label}（主線專用，見交接全文）")
            } else {
                format!("{label}「{}」→「{}」", clip(&r.body), clip(&preview(m)))
            },
        );
    }
    if ids.len() > 30 {
        lines.push(format!(
            "+{} 則，完整清單見 ledger_query(handoff=\"{event}\")",
            ids.len() - 30
        ));
    }
    lines.join("\n")
}
fn restore(
    db: &mut rusqlite::Connection,
    agent: &str,
    receiver: bool,
    boot: i64,
) -> rusqlite::Result<Vec<String>> {
    let tx = db.transaction()?;
    let legacy = !tx
        .prepare("SELECT 1 FROM pf7_recovery WHERE agent=?1 AND legacy_cuts_skipped>0")?
        .exists([agent])?;
    let mut rows = {
        let mut q=tx.prepare("SELECT key,state,meta,body,onsen_item,claim FROM item WHERE agent=?1 AND (state IN ('queued','offered','bound','grouped') OR (?2 AND meta LIKE '%answered_before_cut%')) ORDER BY id")?;
        let saved = q
            .query_map(params![agent, legacy], |r| {
                let meta: Value = serde_json::from_str::<Value>(&r.get::<_, String>(2)?)
                    .ok()
                    .filter(Value::is_object)
                    .unwrap_or_else(|| json!({}));
                let claim = r
                    .get::<_, Option<String>>(4)?
                    .zip(r.get::<_, Option<String>>(5)?)
                    .map(|(item, claim)| Claim { item, claim });
                Ok(Saved {
                    key: r.get(0)?,
                    state: r.get(1)?,
                    body: r.get(3)?,
                    refs: meta["onsen_items"].as_array().cloned().unwrap_or_default(),
                    binding: meta.clone(),
                    meta,
                    claim,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        saved
    };
    let reviews = rows
        .iter()
        .filter(|r| r.state == "queued")
        .filter_map(|r| {
            let ids = r.meta["review_ids"]
                .as_array()?
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect::<Vec<_>>();
            Some((r.meta["event"].as_str().unwrap_or(&r.key).to_owned(), ids))
        })
        .collect::<Vec<_>>();
    for (event, ids) in reviews {
        review(&tx, agent, receiver, &mut rows, &event, &ids)?;
    }
    let mut skipped = 0;
    let targets = rows
        .iter()
        .filter(|r| {
            if legacy && r.meta["reason"] == "answered_before_cut" {
                if recent(&r.meta, boot) {
                    return true;
                }
                skipped += 1;
                return false;
            }
            (r.state == "queued"
                || receiver && r.state == "bound" && (r.claim.is_some() || !r.refs.is_empty()))
                && r.meta["handled_by"]
                    .as_str()
                    .is_some_and(|s| !s.is_empty() && s != "react")
        })
        .map(|r| r.key.clone())
        .collect::<Vec<_>>();
    if let Some(first) = targets.first() {
        let event = format!("ho-review-{first}");
        let key = crate::onsen::uuid();
        let m = json!({"event":event,"review_ids":targets,"chat_id":"lanes","user":"lanes","via":"lanes","kind":"handoff","did":key});
        tx.execute("INSERT INTO item(agent,key,kind,body,meta,state,queued_at) VALUES(?1,?2,'handoff',?3,?4,'queued',?5)",params![agent,key,batch(&rows,&targets,&event),m.to_string(),boot])?;
        review(&tx, agent, receiver, &mut rows, &event, &targets)?;
    }
    if skipped != 0 {
        tracing::info!("lanes: left {skipped} legacy answered_before_cut rows closed outside the 60-minute review window");
        tx.execute(
            "INSERT OR REPLACE INTO pf7_recovery(agent,legacy_cuts_skipped) VALUES(?1,?2)",
            params![agent, skipped],
        )?;
    }
    let mut held = HashSet::new();
    for mut r in rows {
        if r.state == "grouped" {
            if let Some(c) = r.claim {
                held.insert(c.item);
            }
            held.extend(
                r.refs
                    .iter()
                    .filter_map(|v| v["onsen_item_id"].as_str().map(str::to_owned)),
            );
            continue;
        }
        if !receiver || !matches!(r.state.as_str(), "queued" | "offered" | "bound") {
            continue;
        }
        let Some(c) = r.claim else { continue };
        if let Some((reference, binding)) = tx
            .query_row(
                "SELECT ref,binding FROM pf7_ref WHERE agent=?1 AND delivery=?2 AND item=?3",
                params![agent, r.key, c.item],
                |s| Ok((s.get::<_, String>(0)?, s.get::<_, String>(1)?)),
            )
            .optional()?
        {
            if let Ok(v) = serde_json::from_str(&reference) {
                if r.refs.len() <= 1 {
                    r.refs = vec![v];
                }
            }
            if let Ok(Value::Object(b)) = serde_json::from_str(&binding) {
                r.binding.as_object_mut().unwrap().extend(b);
            }
        }
        let owned = !truth(&r.binding["cutPending"])
            && matches!(
                r.binding["last_outcome"].as_str(),
                None | Some("" | "in_session" | "owed" | "background" | "stuck" | "deferred")
            );
        if cut_retake(&r.state, &r.refs, &r.binding, owned) {
            r.meta["cutPending"] = json!(true);
            r.meta["reason"] = json!("cut_retake");
            r.binding["cutPending"] = json!(true);
            tx.execute("INSERT OR REPLACE INTO pf7_ref(agent,delivery,item,ref,binding) VALUES(?1,?2,?3,?4,?5)",params![agent,r.key,c.item,r.refs[0].to_string(),r.binding.to_string()])?;
        } else {
            report(&tx, agent, &c, "cut")?;
            r.meta["reason"] = json!("daemon-restart");
        }
        r.meta["gen"] = Value::Null;
        tx.execute(
            "UPDATE item SET meta=?3,state='done',done_at=?4 WHERE agent=?1 AND key=?2",
            params![agent, r.key, r.meta.to_string(), boot],
        )?;
    }
    tx.commit()?;
    Ok(held.into_iter().collect())
}
impl Agent {
    pub(super) async fn restore_main(&mut self) -> Res<()> {
        self.auth.generation += 1;
        self.auth.ended = false;
        self.auth.last_event = now_ms();
        self.auth.watched.clear();
        self.auth.hold_until = 0;
        self.claiming = false;
        self.offers = Default::default();
        self.offer_no += 1;
        self.stalled = false;
        self.tool_open = None;
        self.main_pid = None;
        self.turn = None;
        self.session = None;
        self.transcript = None;
        self.last_turn = None;
        self.phase = Phase::Unknown;
        self.turn_outputs.clear();
        self.turn_calls.clear();
        self.turn_items.clear();
        self.recent_local.clear();
        let (agent, receiver) = (self.name.clone(), self.deps.member.is_some());
        self.grouped = self
            .store
            .call(move |db| restore(db, &agent, receiver, now_ms()))
            .await?;
        Ok(())
    }
    pub(super) fn arm_countdown(&self) {
        if let Some(at) = self
            .queued
            .iter()
            .rev()
            .find_map(|i| i.meta["countdown"]["until"].as_i64())
        {
            self.wake_in(Duration::from_millis(
                at.saturating_sub(now_ms()).max(0) as u64
            ));
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn db() -> rusqlite::Connection {
        let c = rusqlite::Connection::open_in_memory().unwrap();
        c.execute_batch(crate::store::SCHEMA).unwrap();
        c
    }
    fn add(c: &rusqlite::Connection, key: &str, state: &str, m: Value, claim: bool) {
        c.execute("INSERT INTO item(agent,key,kind,body,meta,state,queued_at,onsen_item,claim) VALUES('t',?1,'mail','letter',?2,?3,0,?4,?5)",params![key,m.to_string(),state,claim.then_some(key),claim.then_some("c")]).unwrap();
    }
    #[test]
    fn repair_precedes_cut_and_is_idempotent() {
        let mut c = db();
        add(&c, "11", "bound", json!({"reply_preview":"OK"}), true);
        add(
            &c,
            "b",
            "queued",
            json!({"event":"R","review_ids":["11","12"]}),
            false,
        );
        for _ in 0..2 {
            assert_eq!(restore(&mut c, "t", true, now_ms()).unwrap(), ["11"]);
        }
        let (n, body): (i64, String) = c
            .query_row("SELECT count(*),body FROM outbox", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .unwrap();
        assert_eq!(n, 1);
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap()["outcome"],
            "owed"
        );
        let entries: String = c
            .query_row("SELECT entries FROM pf7_review WHERE event='R'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&entries).unwrap()[0]["text"],
            "letter\n回覆：OK"
        );
    }
    #[test]
    fn cut_retake_requires_ended_main_and_newer_ref() {
        for (ended, v, retake) in [(true, 6, true), (false, 6, false), (true, 5, false)] {
            let mut c = db();
            add(
                &c,
                "X",
                "queued",
                json!({"onsen_items":[{"reason":"cut","onsen_version":v,"onsen_item_id":"X"}],"in_session_at":1000,"session_id":"main","turn":"P","taken_version":5,"awaitingReceipt":ended}),
                true,
            );
            restore(&mut c, "t", true, now_ms()).unwrap();
            let m: String = c
                .query_row(
                    "SELECT meta FROM item WHERE key='X' AND state='done'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            let m: Value = serde_json::from_str(&m).unwrap();
            assert_eq!(m["reason"] == "cut_retake", retake);
            assert_eq!(m["cutPending"] == true, retake);
            assert_eq!(
                c.prepare("SELECT * FROM outbox")
                    .unwrap()
                    .exists([])
                    .unwrap(),
                !retake
            );
        }
    }
    #[test]
    fn only_last_hour_reopens_legacy_replies() {
        let mut c = db();
        let now = now_ms();
        for (n, time) in [now - 3_600_000, now, now + 1, now - 3_600_001]
            .into_iter()
            .enumerate()
        {
            add(
                &c,
                &n.to_string(),
                "done",
                json!({"reason":"answered_before_cut","ts":crate::onsen::iso(time)}),
                false,
            );
        }
        add(
            &c,
            "bad",
            "done",
            json!({"reason":"answered_before_cut","cut_at":"bad","ts":crate::onsen::iso(now)}),
            false,
        );
        restore(&mut c, "t", false, now).unwrap();
        assert_eq!(
            c.query_row("SELECT legacy_cuts_skipped FROM pf7_recovery", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            3
        );
        assert_eq!(
            c.query_row("SELECT count(*) FROM item WHERE state='grouped'", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            2
        );
    }
}
