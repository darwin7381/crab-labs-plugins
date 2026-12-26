//! A2. Reminder spool callbacks must never run under the SQLite transaction.
use super::{journal::Journal, *};
use std::time::{Duration, Instant};

pub trait Items {
    fn write(&mut self, write: &V) -> Res<()>;
    fn written(&self, _key: &str) -> Option<String> {
        None
    }
    fn pending_create(&self, _key: &str) -> bool {
        false
    }
    fn rejected(&self) -> Vec<String> {
        vec![]
    }
    fn settle(&mut self, _key: &str, _id: Option<String>) -> Res<()> {
        Ok(())
    }
}
pub type Alert<'a> = Option<&'a mut dyn FnMut(&str) -> Res<()>>;
fn reminder(payload: &str) -> Option<V> {
    let w: V = serde_json::from_str(payload).ok()?;
    (!s(&w["key"]).is_empty()
        && w["item"]["kind"] == "self"
        && w["item"]["refs"].is_array()
        && w["item"]["body"]["text"].is_string())
    .then_some(w)
}
impl Journal {
    pub fn flush_quarantine(&mut self, now: i64, alert: Alert) -> Res<()> {
        if self.reader || self.closed || self.failed.is_some() {
            return Ok(());
        }
        if !self.db.is_autocommit() {
            return Err("cannot alert inside a state transaction".into());
        }
        let r = self.quarantine_page(now, alert);
        self.latch(r)
    }
    fn quarantine_page(&mut self, now: i64, mut alert: Alert) -> Res<()> {
        let rows=self.db.prepare("SELECT id,serial,event,item_key,payload,reason FROM quarantined_items WHERE alerted=0 AND id>? ORDER BY id LIMIT 32")?.query_map([self.quarantine_after],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,String>(2)?,r.get::<_,Option<String>>(3)?,r.get::<_,String>(4)?,r.get::<_,String>(5)?)))?.collect::<Result<Vec<_>,_>>()?;
        self.quarantine_after = if rows.len() == 32 { rows[31].0 } else { 0 };
        for (id, serial, event, key, payload, reason) in rows {
            let key = key
                .or_else(|| reminder(&payload).map(|w| string(&w["key"])))
                .unwrap_or_default();
            if let Some(r) = self.active("event", &event) {
                let mut obs = list(&r["obligations"]).to_vec();
                let mut changed = false;
                for o in &mut obs {
                    let own = &o["self"];
                    if !yes(own)
                        || yes(&own["id"])
                        || yes(&own["complete"])
                        || !key.is_empty() && own["key"] != key
                        || !matches!(s(&o["state"]), "open" | "handed")
                    {
                        continue;
                    }
                    remove(o, "self");
                    o["local_reminder"] = json!(true);
                    changed = true;
                }
                if changed {
                    let state = string(&r["state"]);
                    self.write(
                        now,
                        "event",
                        &event,
                        &state,
                        json!({"obligations":obs}),
                        &[],
                    )?;
                }
            }
            if let Some(callback) = alert.as_mut() {
                let msg = format!("lanes: reminder {serial} quarantined #{id} ({reason})");
                if !matches!(
                    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| callback(&msg))),
                    Ok(Ok(()))
                ) {
                    continue;
                }
                self.db
                    .execute("UPDATE quarantined_items SET alerted=1 WHERE id=?", [id])?;
            }
        }
        Ok(())
    }
    pub fn flush_items(
        &mut self,
        now: i64,
        items: &mut dyn Items,
        event: Option<&str>,
        alert: Alert,
    ) -> Res<bool> {
        if self.flushing || self.closed || self.reader {
            return Ok(false);
        }
        self.check()?;
        self.flushing = true;
        let result = self.drain_page(now, items, event, alert);
        self.flushing = false;
        result
    }
    fn drain_page(
        &mut self,
        now: i64,
        items: &mut dyn Items,
        event: Option<&str>,
        alert: Alert,
    ) -> Res<bool> {
        let rows=self.db.prepare("SELECT serial,event,payload,attempts FROM pending_items WHERE ?1 IS NULL OR event=?1 ORDER BY serial LIMIT 32")?.query_map([event],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,i64>(3)?)))?.collect::<Result<Vec<_>,_>>()?;
        if rows.is_empty() {
            return Ok(false);
        }
        let mut blocked = HashSet::new();
        let mut done = vec![];
        let mut retry = vec![];
        let mut bad = vec![];
        let mut first = None;
        let until = Instant::now() + Duration::from_millis(8);
        for (id, event, payload, attempts) in &rows {
            if blocked.contains(event) {
                continue;
            }
            if let Some(write) = reminder(payload) {
                match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| items.write(&write)))
                    .unwrap_or_else(|_| Err("writer rejected".into()))
                {
                    Ok(()) => done.push(id),
                    Err(_) if *attempts >= 2 => bad.push((id, "writer rejected three times")),
                    Err(e) => {
                        blocked.insert(event);
                        retry.push(id);
                        first.get_or_insert(e);
                    }
                }
            } else {
                bad.push((id, "invalid payload"))
            }
            if Instant::now() >= until {
                break;
            }
        }
        let ack = (|| -> Res<()> {
            let tx = self.db.transaction_with_behavior(Immediate)?;
            for id in &done {
                tx.execute("DELETE FROM pending_items WHERE serial=?", [id])?;
            }
            for id in &retry {
                tx.execute(
                    "UPDATE pending_items SET attempts=attempts+1 WHERE serial=?",
                    [id],
                )?;
            }
            for (id, reason) in &bad {
                tx.execute("INSERT INTO quarantined_items(serial,event,payload,reason,item_key) SELECT serial,event,payload,?,item_key FROM pending_items WHERE serial=?",params![reason,id])?;
                tx.execute("DELETE FROM pending_items WHERE serial=?", [id])?;
            }
            tx.commit()?;
            Ok(())
        })();
        self.latch(ack)?;
        if !bad.is_empty() {
            self.flush_quarantine(now, alert)?
        }
        if let Some(err) = first {
            return Err(err);
        }
        Ok(rows.len() == 32 || done.len() + bad.len() < rows.len())
    }
    pub async fn retry_writes(
        &mut self,
        items: &mut dyn Items,
        current: impl Fn() -> bool,
        mut alert: impl FnMut(&str) -> Res<()>,
    ) -> Res<()> {
        while current()
            && !self.closed
            && self.failed.is_none()
            && self.flush_items(crate::now_ms(), items, None, Some(&mut alert))?
        {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        Ok(())
    }
    pub fn restore_rejected(&self, items: &mut dyn Items) -> Res<()> {
        for row in self.pending("msg") {
            if row["state"] != "queued" || !yes(&row["pending_correction"]) {
                continue;
            }
            let key = s(&row["event"]);
            let id = items.written(key);
            if id.is_some() || !items.pending_create(key) {
                items.settle(key, id)?
            }
        }
        for k in items.rejected() {
            if items.written(&k).is_none() {
                items.settle(&k, None)?
            }
        }
        Ok(())
    }
}
