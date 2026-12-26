//! Versioned lane records and their transactional reminder queue.
use super::*;
pub(super) const SCHEMA:&str="
CREATE TABLE IF NOT EXISTS lg1_rows(n INTEGER PRIMARY KEY,agent TEXT NOT NULL,rec TEXT NOT NULL,id TEXT NOT NULL,state TEXT NOT NULL,ms INTEGER NOT NULL,body TEXT NOT NULL,UNIQUE(agent,rec,id));
CREATE INDEX IF NOT EXISTS lg1_selection ON lg1_rows(agent,rec,state,n);
CREATE INDEX IF NOT EXISTS lg1_changed ON lg1_rows(agent,rec,ms);
CREATE TABLE IF NOT EXISTS lg1_pending_items(serial INTEGER PRIMARY KEY,agent TEXT NOT NULL,event TEXT NOT NULL,payload TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,item_key TEXT);
CREATE INDEX IF NOT EXISTS lg1_pending_event ON lg1_pending_items(agent,event,serial);
CREATE TABLE IF NOT EXISTS lg1_quarantined_items(id INTEGER PRIMARY KEY,agent TEXT NOT NULL,serial INTEGER NOT NULL,event TEXT NOT NULL,payload TEXT NOT NULL,reason TEXT NOT NULL,item_key TEXT,alerted INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS lg1_alerts ON lg1_quarantined_items(agent,id) WHERE alerted=0;";
fn base36(mut n: u64) -> String {
    let mut t = vec![];
    loop {
        t.push(char::from_digit((n % 36) as u32, 36).unwrap());
        n /= 36;
        if n == 0 {
            break;
        }
    }
    t.into_iter().rev().collect()
}
pub fn owed(o: &V) -> bool {
    matches!(s(&o["state"]), "open" | "requested")
        || o["state"] == "handed" && matches!(s(&o["kind"]), "joey" | "peer" | "receipt")
}
fn replace(o: &V) -> bool {
    o["state"] == "open"
        && o["level"] == "commitment"
        && truth(&o["reminder_revision"])
        && truth(&o["self"])
        && o["due_at"].as_i64() != date(s(&o["self"]["item"]["not_before"]))
}
pub fn resumable(o: &V, now: i64) -> bool {
    if truth(&o["local_reminder"]) {
        return false;
    }
    if truth(&o["self"]) {
        return o["state"] == "met" && !truth(&o["self"]["complete"]) || replace(o);
    }
    o["level"] == "commitment"
        && o["state"] == "open"
        && waiter(&strval(&o["to"])).is_some()
        && !truth(&o["told"])
        && !truth(&o["rang"])
        && o["due_at"].as_i64().is_some_and(|v| v >= now)
}
pub fn plan_promises(event: &str, obs: &mut [V], refs: &[V], previous: &[V], now: i64) -> Vec<V> {
    let mut writes = vec![];
    for o in obs {
        if truth(&o["local_reminder"]) {
            continue;
        }
        if replace(o) {
            writes.push(merge(o["self"].clone(), &json!({"outcome":"withdrawn"})));
            remove(o, "self")
        }
        if truth(&o["self"]) {
            if o["state"] == "met" && !truth(&o["self"]["complete"]) {
                o["self"]["complete"] = json!(true);
                writes.push(o["self"].clone())
            }
            continue;
        }
        let (Some(w), Some(due)) = (waiter(&strval(&o["to"])), o["due_at"].as_i64()) else {
            continue;
        };
        if !matches!(s(&o["state"]), "open" | "handed") {
            continue;
        }
        let commitment = o["level"] == "commitment";
        if commitment {
            if !resumable(o, now) {
                continue;
            }
        } else {
            if o["level"] != "answer"
                || truth(&o["told"])
                || truth(&o["rang"])
                || !refs.is_empty() && !truth(&o["sent"])
            {
                continue;
            }
            if previous
                .iter()
                .find(|p| p["id"] == o["id"])
                .is_some_and(|p| {
                    ["level", "state", "due_at", "sent", "to"]
                        .iter()
                        .all(|k| p[k] == o[k])
                })
            {
                continue;
            }
        }
        let session = if commitment {
            o["owner"].as_str().unwrap_or("main")
        } else {
            "main"
        };
        let close = !commitment
            || o["by"] == "commitment"
            || session == "main" && o["by"] != "promise-check";
        let rev = if truth(&o["reminder_revision"]) {
            format!("-{}", js(&o["reminder_revision"]))
        } else {
            String::new()
        };
        let text = format!("請向 {w} 回報：{}（{event}）", strval(&o["what"]));
        let items: Vec<_> = refs
            .iter()
            .map(|r| json!({"kind":"item","value":r["onsen_item_id"]}))
            .collect();
        o["self"] = json!({"key":format!("promise:{event}:{}{rev}",s(&o["id"])),"item":{"kind":"self","session_id":session,"body":{"format":"markdown","text":text},"refs":items,"not_before":iso(due),"deadline":close.then(||iso(due)),"expires_at":null,"waiter":w}});
        writes.push(o["self"].clone());
    }
    writes
}
impl Ledger {
    pub fn row(&self, rec: &str, id: &str) -> Res<Option<V>> {
        let v: Option<String> = self
            .db
            .query_row(
                "SELECT body FROM lg1_rows WHERE agent=? AND rec=? AND id=?",
                [&self.agent, rec, id],
                |r| r.get(0),
            )
            .optional()?;
        Ok(v.map(|t| serde_json::from_str(&t)).transpose()?)
    }
    pub fn rows(&self, rec: &str, state: Option<&str>, since: Option<i64>) -> Res<Vec<V>> {
        let mut sql = String::from("SELECT body FROM lg1_rows WHERE agent=?1 AND rec=?2");
        if state.is_some() {
            sql.push_str(" AND state=?3")
        }
        if since.is_some() {
            sql.push_str(" AND ms>=?4")
        }
        sql.push_str(" ORDER BY n");
        let mut q = self.db.prepare(&sql)?;
        q.raw_bind_parameter(1, &self.agent)?;
        q.raw_bind_parameter(2, rec)?;
        if let Some(st) = state {
            q.raw_bind_parameter(3, st)?
        }
        if let Some(ms) = since {
            q.raw_bind_parameter(4, ms)?
        }
        let mut out = vec![];
        let mut r = q.raw_query();
        while let Some(x) = r.next()? {
            out.push(serde_json::from_str(&x.get::<_, String>(0)?)?)
        }
        Ok(out)
    }
    pub fn put(&mut self, rec: &str, id: &str, state: &str, fields: V, pending: &[V]) -> Res<V> {
        if self.failed {
            return Err("outbound writer unavailable".into());
        }
        let now = self.now();
        let old = self.row(rec, id)?.unwrap_or_else(|| json!({}));
        let mut v = merge(old.clone(), &fields);
        v = merge(
            v,
            &json!({"ts":iso(now),"rec":rec,"id":id,"state":state,"version":old["version"].as_i64().unwrap_or(0)+1,"created":old["created"].as_str().or(fields["created"].as_str()).unwrap_or(&iso(now))}),
        );
        let tx = self.db.transaction_with_behavior(Immediate)?;
        tx.execute("INSERT INTO lg1_rows(agent,rec,id,state,ms,body) VALUES(?,?,?,?,?,?) ON CONFLICT(agent,rec,id) DO UPDATE SET state=excluded.state,ms=excluded.ms,body=excluded.body",params![self.agent,rec,id,state,now,v.to_string()])?;
        for w in pending {
            tx.prepare_cached(
                "INSERT INTO lg1_pending_items(agent,event,payload,item_key) VALUES(?,?,?,?)",
            )?
            .execute(params![self.agent, id, w.to_string(), w["key"].as_str()])?;
        }
        tx.commit()?;
        Ok(v)
    }
    fn ob_id(&mut self, kind: &str) -> String {
        self.ob_seq += 1;
        format!(
            "{kind}-{}-{}",
            base36(self.now() as u64),
            base36(self.ob_seq)
        )
    }
    fn write_event(&mut self, e: &V, mut obs: Vec<V>, f: V) -> Res<V> {
        let id = s(&e["id"]);
        let pending = if self.take_writer {
            plan_promises(
                id,
                &mut obs,
                list(f.get("onsen_items").unwrap_or(&e["onsen_items"])),
                list(&e["obligations"]),
                self.now(),
            )
        } else {
            vec![]
        };
        let state = if obs.iter().any(owed) {
            "open"
        } else {
            "closed"
        };
        let row = self.put(
            "event",
            id,
            state,
            merge(json!({"obligations":obs}), &f),
            &pending,
        )?;
        let result = self.flush_items(Some(id));
        self.event_changed();
        result?;
        Ok(row)
    }
    fn event_changed(&mut self) {}
    pub fn open_event(&mut self, id: &str, f: V) -> Res<V> {
        if let Some(was) = self.row("event", id)? {
            self.flush_items(Some(id))?;
            return Ok(was);
        }
        let mut obs = vec![];
        for want in list(&f["obligations"]) {
            let mut o = merge(json!({"state":"open"}), want);
            o["id"] = json!(self.ob_id(s(&o["kind"])));
            if o["kind"] == "receipt" && truth(&o["run_id"]) {
                if let Some(prior) = self.rows("event", None, None)?.into_iter().find(|e| {
                    list(&e["obligations"]).iter().any(|p| {
                        p["kind"] == "receipt"
                            && p["run_id"] == o["run_id"]
                            && matches!(s(&p["state"]), "met" | "requested")
                    })
                }) {
                    o["state"] = json!("met");
                    o["by"] = json!(format!("already completed by {}", s(&prior["id"])))
                }
            }
            obs.push(o)
        }
        let fields = merge(
            merge(json!({}), &f["fields"]),
            &json!({"class":f["class"],"owner":f["owner"],"outcome":"normal","thread":f["thread"],"lane":f["lane"],"from":f["from"],"text":cut(s(&f["text"]),300)}),
        );
        self.write_event(&json!({"id":id}), obs, fields)
    }
    pub fn set_obs(
        &mut self,
        id: &str,
        pred: impl Fn(&V) -> bool,
        patch: V,
        fields: V,
    ) -> Res<Option<V>> {
        let Some(e) = self.row("event", id)? else {
            return Ok(None);
        };
        let mut obs = list(&e["obligations"]).to_vec();
        let mut hit = false;
        for o in &mut obs {
            if pred(o) {
                hit = true;
                *o = merge(o.take(), &patch)
            }
        }
        if !hit {
            return Ok(None);
        }
        self.write_event(&e, obs, fields).map(Some)
    }
    pub fn add_ob(&mut self, id: &str, o: V, f: V) -> Res<Option<V>> {
        let Some(e) = self.row("event", id)? else {
            return Ok(None);
        };
        let mut obs = list(&e["obligations"]).to_vec();
        let mut ob = merge(json!({"state":"open"}), &o);
        if ob["id"].is_null() {
            ob["id"] = json!(self.ob_id(s(&o["kind"])))
        }
        obs.push(ob.clone());
        self.write_event(&e, obs, f)?;
        Ok(Some(ob))
    }
    pub fn note(&mut self, id: &str, mut f: V, main: bool) -> Res<()> {
        if let Some(e) = self.row("event", id)? {
            if main {
                f["main_seen"] = json!(e["version"].as_i64().unwrap_or(0) + 1)
            }
            self.write_event(&e, list(&e["obligations"]).to_vec(), f)?;
        }
        Ok(())
    }
    pub fn push(&mut self, id: &str, key: &str, item: V, main: bool) -> Res<()> {
        if let Some(e) = self.row("event", id)? {
            let mut items = list(&e[key]).to_vec();
            items.push(item);
            self.note(id, json!({(key):items}), main)?
        }
        Ok(())
    }
}
fn reminder(payload: &str) -> Option<V> {
    let w: V = serde_json::from_str(payload).ok()?;
    (!s(&w["key"]).is_empty()
        && w["item"]["kind"] == "self"
        && w["item"]["refs"].is_array()
        && w["item"]["body"]["text"].is_string())
    .then_some(w)
}
impl Ledger {
    pub fn flush_quarantine(&mut self) -> Res<()> {
        if self.failed {
            return Ok(());
        }
        if !self.db.is_autocommit() {
            return Err("cannot alert inside a state transaction".into());
        }
        let result = self.quarantine();
        if result.is_err() {
            self.failed = true
        }
        result
    }
    fn quarantine(&mut self) -> Res<()> {
        let rows=self.db.prepare("SELECT id,serial,event,item_key,payload,reason FROM lg1_quarantined_items WHERE agent=? AND alerted=0 AND id>? ORDER BY id LIMIT 32")?.query_map(params![self.agent,self.quarantine_after],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,String>(2)?,r.get::<_,Option<String>>(3)?,r.get::<_,String>(4)?,r.get::<_,String>(5)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
        self.quarantine_after = if rows.len() == 32 { rows[31].0 } else { 0 };
        for (id, serial, event, key, payload, reason) in rows {
            let key = key
                .or_else(|| reminder(&payload).map(|w| js(&w["key"])))
                .unwrap_or_default();
            if let Some(e) = self.row("event", &event)?.filter(|e| e["state"] == "open") {
                let mut obs = list(&e["obligations"]).to_vec();
                let mut changed = false;
                for o in &mut obs {
                    let w = &o["self"];
                    if !truth(w)
                        || truth(&w["id"])
                        || truth(&w["complete"])
                        || !key.is_empty() && w["key"] != key
                        || !matches!(s(&o["state"]), "open" | "handed")
                    {
                        continue;
                    }
                    remove(o, "self");
                    o["local_reminder"] = json!(true);
                    changed = true;
                }
                if changed {
                    self.put(
                        "event",
                        &event,
                        s(&e["state"]),
                        json!({"obligations":obs}),
                        &[],
                    )?;
                }
            }
            let msg = format!("lanes: reminder {serial} quarantined #{id} ({reason})");
            tracing::error!("{msg}");
            if self.alert.as_ref().is_some_and(|alert| alert(&msg).is_ok()) {
                self.db.execute(
                    "UPDATE lg1_quarantined_items SET alerted=1 WHERE agent=? AND id=?",
                    params![self.agent, id],
                )?;
            }
        }
        Ok(())
    }
    pub fn flush_items(&mut self, event: Option<&str>) -> Res<bool> {
        if !self.take_writer {
            return Ok(false);
        }
        self.flush_with(event, |l, w| l.record_item(w))
    }
    pub fn flush_with(
        &mut self,
        event: Option<&str>,
        mut writer: impl FnMut(&Self, V) -> Res<()>,
    ) -> Res<bool> {
        if self.flushing {
            return Ok(false);
        }
        if self.failed {
            return Err("outbound writer unavailable".into());
        }
        self.flushing = true;
        let result = (|| -> Res<bool> {
            let mut sql =
                "SELECT serial,event,payload,attempts FROM lg1_pending_items WHERE agent=?"
                    .to_owned();
            if event.is_some() {
                sql.push_str(" AND event=?")
            }
            sql.push_str(" ORDER BY serial LIMIT 32");
            let mut args = vec![self.agent.as_str()];
            args.extend(event);
            let rows = self
                .db
                .prepare(&sql)?
                .query_map(rusqlite::params_from_iter(args), |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, i64>(3)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let n = rows.len();
            if n == 0 {
                return Ok(false);
            }
            let mut blocked = HashSet::new();
            let mut done = vec![];
            let mut retry = vec![];
            let mut bad = vec![];
            let mut failure = None;
            let start = std::time::Instant::now();
            for (serial, event, payload, attempts) in rows {
                if blocked.contains(&event) {
                    continue;
                }
                if let Some(w) = reminder(&payload) {
                    match writer(self, w) {
                        Ok(()) => done.push(serial),
                        Err(_) if attempts >= 2 => {
                            bad.push((serial, "writer rejected three times"))
                        }
                        Err(e) => {
                            blocked.insert(event);
                            retry.push(serial);
                            failure.get_or_insert(e);
                        }
                    }
                } else {
                    bad.push((serial, "invalid payload"))
                }
                if start.elapsed() >= Duration::from_millis(8) {
                    break;
                }
            }
            let ack = (|| -> Res<()> {
                let tx = self.db.transaction_with_behavior(Immediate)?;
                for id in &done {
                    tx.prepare_cached("DELETE FROM lg1_pending_items WHERE agent=? AND serial=?")?
                        .execute(params![self.agent, id])?;
                }
                for id in &retry {
                    tx.execute("UPDATE lg1_pending_items SET attempts=attempts+1 WHERE agent=? AND serial=?",params![self.agent,id])?;
                }
                for (id, reason) in &bad {
                    tx.execute("INSERT INTO lg1_quarantined_items(agent,serial,event,payload,reason,item_key) SELECT agent,serial,event,payload,?,item_key FROM lg1_pending_items WHERE agent=? AND serial=?",params![reason,self.agent,id])?;
                    tx.execute(
                        "DELETE FROM lg1_pending_items WHERE agent=? AND serial=?",
                        params![self.agent, id],
                    )?;
                }
                tx.commit()?;
                Ok(())
            })();
            if let Err(e) = ack {
                self.failed = true;
                return Err(e);
            }
            if !bad.is_empty() {
                self.flush_quarantine()?
            }
            if let Some(e) = failure {
                return Err(e);
            }
            Ok(n == 32 || done.len() + bad.len() < n)
        })();
        self.flushing = false;
        result
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn promise() -> V {
        json!({"kind":"peer","level":"commitment","owner":"main","to":"eve","what":"send file","due_at":86400000})
    }
    #[test]
    fn atomic_events_and_answer_deadlines() {
        let lab = Lab::new();
        let mut l = lab.open();
        l.clock = Some(0);
        l.db.execute_batch("CREATE TEMP TRIGGER rollback_pending BEFORE INSERT ON lg1_pending_items BEGIN SELECT RAISE(ABORT,'rollback'); END").unwrap();
        let f = json!({"class":"peer","owner":"main","obligations":[promise()]});
        assert!(l.open_event("e", f.clone()).is_err());
        assert!(l.row("event", "e").unwrap().is_none());
        assert!(!l.flush_items(None).unwrap());
        l.db.execute_batch("DROP TRIGGER rollback_pending;CREATE TEMP TRIGGER before_spool BEFORE INSERT ON lg1_spool WHEN (SELECT COUNT(*) FROM lg1_rows WHERE id='e')!=1 OR (SELECT COUNT(*) FROM lg1_pending_items)!=1 BEGIN SELECT RAISE(ABORT,'invisible'); END").unwrap();
        let row = l.open_event("e", f.clone()).unwrap();
        assert_eq!(row, l.open_event("e", f).unwrap());
        let item = &row["obligations"][0]["self"]["item"];
        assert_eq!(item["waiter"], "eve");
        assert_eq!(item["deadline"], iso(86400000));
        let mut obs = [
            json!({"id":"a","kind":"peer","state":"handed","level":"answer","sent":"t","due_at":90000,"to":"eve"}),
            merge(
                promise(),
                &json!({"state":"open","id":"b","by":"promise-check"}),
            ),
        ];
        let previous = obs.clone();
        let w = plan_promises("a", &mut obs, &[json!({"onsen_item_id":"i"})], &[], 0);
        assert_eq!(w.len(), 2);
        assert!(w[0]["item"]["deadline"].is_string());
        assert!(w[1]["item"]["deadline"].is_null());
        assert!(w.iter().all(|w| w["item"]["waiter"] == "eve"));
        assert!(plan_promises("a", &mut previous.clone()[..1], &[], &previous, 0).is_empty());
    }
    #[test]
    fn quarantine_recovers_only_bad_and_replays_alert() {
        let lab = Lab::new();
        let mut l = lab.open();
        l.clock = Some(0);
        let mut obs = [
            merge(promise(), &json!({"id":"a","state":"open"})),
            merge(promise(), &json!({"id":"b","state":"open"})),
        ];
        let writes = plan_promises("e", &mut obs, &[], &[], 0);
        l.put("event", "e", "open", json!({"obligations":obs}), &writes)
            .unwrap();
        l.db.execute(
            "UPDATE lg1_pending_items SET payload='bad' WHERE serial=1",
            [],
        )
        .unwrap();
        l.flush_items(None).unwrap();
        let e = l.row("event", "e").unwrap().unwrap();
        assert_eq!(e["obligations"][0]["local_reminder"], true);
        assert_eq!(e["obligations"][1]["self"], writes[1]);
        drop(l);
        let mut l = lab.open();
        l.alert = Some(Arc::new(|m| {
            assert!(m.contains("invalid payload"));
            Ok(())
        }));
        l.flush_quarantine().unwrap();
        assert_eq!(
            l.db.query_row("SELECT alerted FROM lg1_quarantined_items", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
    }
    #[test]
    fn blocks_same_event_only() {
        let lab = Lab::new();
        let mut l = lab.open();
        let w = json!({"key":"k","item":{"kind":"self","refs":[],"body":{"text":"x"}}});
        l.put("event", "e", "open", json!({}), &[w.clone(), w.clone()])
            .unwrap();
        l.put("event", "other", "open", json!({}), &[w]).unwrap();
        for i in 0..3 {
            let mut calls = 0;
            let r = l.flush_with(None, |_, _| {
                calls += 1;
                if calls == 1 {
                    Err("test".into())
                } else {
                    Ok(())
                }
            });
            assert_eq!(r.is_err(), i < 2);
            assert_eq!(calls, if i == 1 { 1 } else { 2 });
        }
        assert!(!l.flush_items(None).unwrap());
    }
    #[tokio::test]
    async fn five_thousand_yield() {
        let lab = Lab::new();
        let mut l = lab.open();
        let w = json!({"key":"k","item":{"kind":"self","refs":[],"body":{"text":"x"}}});
        l.put("event", "e", "open", json!({}), &vec![w; 5000])
            .unwrap();
        let h = Handle(Arc::new(Mutex::new(l)));
        let other = h.clone();
        let task = tokio::spawn(async move { other.drain().await.unwrap() });
        tokio::time::sleep(Duration::from_millis(10)).await;
        assert!(!task.is_finished());
        task.await.unwrap();
        let n: i64 = h
            .call(|l| {
                Ok(l.db.query_row("SELECT count(*) FROM lg1_spool", [], |r| r.get(0))?)
            })
            .await
            .unwrap();
        assert_eq!(n, 5000);
    }
}
