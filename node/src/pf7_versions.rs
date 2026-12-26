//! The current ref and the text exposed to a session have different lifetimes.
use super::*;
use rusqlite::params;
use std::collections::HashSet;
#[derive(Default)]
pub(super) struct Versions {
    // Item id -> (delivery key -> current reference).
    live: HashMap<String, HashMap<String, Value>>,
    flying: HashMap<String, Value>,
    lanes: HashMap<String, i64>,
}
// n1–n4 and r1–r3 contribute pending returns, run events and steering.
fn lane_versions(_agent: &str) -> HashMap<String, i64> {
    HashMap::new()
}
fn update_lane_ref(_agent: &str, _item: &Value, _edit: Option<(&str, &Value)>) -> bool {
    false
}
// g1–g4 append this entry to their ledger.
fn ledger(_agent: &str, _entry: Value) {}
fn reference(row: &Row) -> Value {
    let mut r = json!({"onsen_item_id":row.id,"onsen_version":row.version,"kind":row.kind});
    for k in [
        "from",
        "from_kind",
        "reason",
        "note",
        "main",
        "call_id",
        "deadline",
        "not_before",
    ] {
        if let Some(v) = row.raw.get(k) {
            r[k] = v.clone();
        }
    }
    if row.raw["reason"] == "reassigned"
        || row.raw["session_id"] == "main" && row.raw["reason"] == "cut"
    {
        r["main"] = json!(true);
    } else if row.raw["session_id"] == "main" {
        if let Some(event) = row.raw["events"]
            .as_array()
            .and_then(|list| list.iter().rev().find(|e| e["kind"] == "reassigned"))
        {
            r["main"] = json!(true);
            r["note"] = event["note"].clone();
        }
    } else if pf7_pull::truth(&row.raw["session_id"]) {
        r["main"] = json!(false);
    }
    r
}
fn advance(prior: &Value, mut incoming: Value) -> Value {
    if pf7_pull::truth(&prior["main"]) && incoming.get("main").is_none() {
        incoming["main"] = json!(true);
        incoming["note"] = prior["note"].clone();
    }
    incoming
}
fn version(r: &Value) -> i64 {
    r["onsen_version"].as_i64().unwrap_or_default()
}
fn edit(row: &Row) -> Option<(&str, &Value)> {
    let v = &row.raw;
    (v["change"] == "edited"
        || v["events"]
            .as_array()
            .and_then(|es| es.last())
            .is_some_and(|event| event["kind"] == "edited"))
    .then(|| {
        (
            v["payload"]["text"].as_str().unwrap_or_default(),
            &v["updated_at"],
        )
    })
}
fn rewrite(
    item: &mut Item,
    safe: bool,
    text: &str,
    at: &Value,
    note: Option<&str>,
) -> Option<Value> {
    if !safe {
        return None;
    }
    if !item.meta.is_object() {
        item.meta = json!({})
    }
    item.meta["edited_at"] = at.clone();
    item.meta["edited_in_queue"] = json!(true);
    if item.kind == "ledger_summary" {
        let event = &item.meta["event"];
        return Some(
            json!({"lane":"router","event":event,"kind":"fyi","text":text,"refs":{"settles":event,"summary_item":event}}),
        );
    }
    item.body = match note.filter(|s| !s.is_empty()) {
        Some(n) => format!("{n}\n{text}"),
        None => text.to_owned(),
    };
    None
}
fn chat_match(item: &Item, chat: &str, mid: &str, flight: bool) -> bool {
    let m = &item.meta;
    !flight
        && item.kind != "digest"
        && !pf7_pull::truth(&m["reason"])
        && m["chat_id"] == chat
        && match &m["message_id"] {
            Value::String(v) => v == mid,
            Value::Null => mid.is_empty(),
            v => v.to_string() == mid,
        }
}
impl Versions {
    fn add(&mut self, key: &str, r: Value) {
        let Some(id) = r["onsen_item_id"].as_str() else {
            return;
        };
        let map = self.live.entry(id.into()).or_default();
        if map.get(key).is_none_or(|p| version(p) < version(&r)) {
            map.insert(key.into(), r);
        }
    }
    fn highest(&self, id: &str) -> Option<i64> {
        self.live
            .get(id)
            .into_iter()
            .flat_map(HashMap::values)
            .map(version)
            .chain(self.flying.get(id).map(version))
            .chain(self.lanes.get(id).copied())
            .max()
            .map(|n| n.max(0))
    }
    pub(super) fn take_ref(&mut self, row: &Row) -> Value {
        let r = reference(row);
        match self.flying.remove(&row.id) {
            Some(prior) if version(&prior) > row.version => prior,
            Some(prior) => advance(&prior, r),
            None => r,
        }
    }
}
pub(super) fn persist(
    db: &rusqlite::Connection,
    agent: &str,
    key: &str,
    id: &str,
    reference: &Value,
    taken: i64,
) -> rusqlite::Result<()> {
    db.execute(
        "INSERT OR REPLACE INTO pf7_ref(agent,delivery,item,ref,binding) VALUES(?1,?2,?3,?4,?5)",
        params![
            agent,
            key,
            id,
            reference.to_string(),
            json!({"taken_version":taken,"offer_version":version(reference)}).to_string()
        ],
    )?;
    Ok(())
}
impl Agent {
    pub(super) async fn read_versions(&mut self) -> Res<()> {
        let agent = self.name.clone();
        self.versions=self.store.call(move |db|{
            let mut index=Versions::default();
            db.execute("DELETE FROM pf7_ref WHERE agent=?1 AND NOT EXISTS(SELECT 1 FROM item WHERE agent=?1 AND key=pf7_ref.delivery)",[&agent])?;
            let mut q=db.prepare("SELECT i.key,i.meta,i.onsen_item,p.ref FROM item i LEFT JOIN pf7_ref p ON p.agent=i.agent AND p.delivery=i.key WHERE i.agent=?1 AND i.state IN ('queued','offered','bound','direct','grouped','stopped')")?;
            let mut rows=q.query([&agent])?;
            while let Some(row)=rows.next()?{
                let key:String=row.get(0)?;
                if let Some(id)=row.get::<_,Option<String>>(2)?{
                    index.add(&key,json!({"onsen_item_id":id,"onsen_version":0}));
                }
                if let Some(data)=row.get::<_,Option<String>>(3)?{
                    if let Ok(r)=serde_json::from_str(&data){index.add(&key,r);}
                }
                if let Ok(m)=serde_json::from_str::<Value>(&row.get::<_,String>(1)?){
                    for r in m["onsen_items"].as_array().into_iter().flatten(){index.add(&key,r.clone())}
                }
            }
            Ok(index)
        }).await?;
        Ok(())
    }
    pub(super) fn preserve_note(&self, row: &mut Row) {
        let Some(old) = self.waiting.iter().find(|w| w.row.id == row.id) else {
            return;
        };
        if pf7_pull::truth(&old.row.raw["main"]) && row.raw.get("main").is_none() {
            row.raw["main"] = json!(true);
            row.raw["note"] = old.row.raw["note"].clone();
        }
    }
    pub(super) fn item_index(&self) -> HashMap<String, i64> {
        let mut index = self.versions.lanes.clone();
        for id in self.versions.live.keys().chain(self.versions.flying.keys()) {
            if let Some(n) = self.versions.highest(id) {
                index.insert(id.clone(), n);
            }
        }
        for w in &self.waiting {
            let n = index.entry(w.row.id.clone()).or_default();
            *n = (*n).max(w.row.version);
        }
        index
    }
    pub(super) fn index_page(&mut self) {
        self.versions.lanes = lane_versions(&self.name);
        let mut active = HashSet::new();
        for i in self.queued.iter().chain(&self.offered).chain(&self.bound) {
            for r in i.refs() {
                self.versions.add(&i.key, r.clone());
            }
            active.insert(i.key.clone());
        }
        active.extend(self.direct.iter().map(|d| d.item.key.clone()));
        active.extend(self.stopped.iter().map(|s| match &s.was {
            Was::Bound(i) => i.key.clone(),
            Was::Direct(d) => d.item.key.clone(),
        }));
        self.versions.live.retain(|id, refs| {
            if !self.grouped.contains(id) {
                refs.retain(|key, _| active.contains(key));
            }
            !refs.is_empty()
        });
        self.versions
            .flying
            .retain(|id, _| self.offers.in_flight.contains(id));
    }
    pub(super) fn index_flight(&mut self, ids: &[String]) {
        for w in self.waiting.iter().filter(|w| ids.contains(&w.row.id)) {
            self.versions
                .flying
                .insert(w.row.id.clone(), reference(&w.row));
        }
    }
    pub(super) fn index_delivery(&mut self, key: &str, r: Value) {
        self.versions.add(key, r);
    }
    pub(super) async fn active_update(&mut self, row: &Row) -> bool {
        let Some(high) = self.versions.highest(&row.id) else {
            return false;
        };
        if row.version <= high {
            return true;
        }
        let incoming = reference(row);
        if let Some(prior) = self.versions.flying.get_mut(&row.id) {
            *prior = advance(prior, incoming.clone());
        }
        let Some(keys) = self.versions.live.get_mut(&row.id) else {
            if self.versions.lanes.contains_key(&row.id) {
                update_lane_ref(&self.name, &incoming, edit(row));
                self.versions.lanes.insert(row.id.clone(), row.version);
            }
            return true;
        };
        let mut writes = vec![];
        for (key, prior) in keys {
            *prior = advance(prior, incoming.clone());
            let queued = self.queued.iter_mut().find(|i| &i.key == key);
            let safe = queued
                .as_ref()
                .is_some_and(|i| !self.offers.pending_local.contains(&i.id))
                && !self.offers.in_flight.contains(key)
                && !self.offers.in_flight.contains(&row.id);
            let item = queued.or_else(|| {
                self.offered
                    .iter_mut()
                    .chain(&mut self.bound)
                    .find(|i| &i.key == key)
            });
            let updated = item.map(|i| {
                if let Some(refs) = i.meta.get_mut("onsen_items").and_then(Value::as_array_mut) {
                    for r in refs.iter_mut().filter(|r| r["onsen_item_id"] == row.id) {
                        *r = prior.clone();
                    }
                }
                if let Some((text, at)) = edit(row) {
                    if let Some(entry) = rewrite(i, safe, text, at, prior["note"].as_str()) {
                        ledger(&self.name, entry);
                    }
                }
                (i.body.clone(), i.meta.to_string())
            });
            writes.push((key.clone(), prior.to_string(), updated));
        }
        let (agent, id) = (self.name.clone(), row.id.clone());
        if self.store.call(move|db|{
            let tx=db.transaction()?;
            for (key,r,update) in writes {
                tx.execute("INSERT INTO pf7_ref(agent,delivery,item,ref) VALUES (?1,?2,?3,?4) ON CONFLICT(agent,delivery,item) DO UPDATE SET ref=?4",params![agent,key,id,r])?;
                if let Some((body,meta))=update{
                    tx.execute("UPDATE item SET body=?3,meta=?4 WHERE agent=?1 AND key=?2 AND state IN ('queued','offered','bound')",params![agent,key,body,meta])?;
                }
            }
            tx.commit()
        }).await.is_err(){tracing::error!("{}: could not persist edited item reference",self.name);}
        true
    }
    pub(super) async fn edit_queued(
        &mut self,
        chat: String,
        mid: String,
        text: String,
        at: Value,
    ) -> Vec<String> {
        let mut keys = vec![];
        for item in &mut self.queued {
            if !chat_match(
                item,
                &chat,
                &mid,
                self.offers.pending_local.contains(&item.id)
                    || self.offers.in_flight.contains(&item.key),
            ) {
                continue;
            }
            let id = item.id;
            let mut copy = Item {
                id,
                key: item.key.clone(),
                body: item.body.clone(),
                meta: item.meta.clone(),
                tries: item.tries,
                claim: item.claim.clone(),
                from_owner: item.from_owner,
                kind: item.kind.clone(),
            };
            let fyi = rewrite(&mut copy, true, &text, &at, None);
            let (body, meta) = (copy.body.clone(), copy.meta.to_string());
            if self
                .store
                .call(move |db| {
                    db.execute(
                        "UPDATE item SET meta=?2,body=?3 WHERE id=?1 AND state='queued'",
                        params![id, meta, body],
                    )
                })
                .await
                .is_ok_and(|n| n == 1)
            {
                if let Some(v) = fyi {
                    ledger(&self.name, v)
                }
                *item = copy;
                keys.push(item.key.clone());
            }
        }
        keys
    }
    pub(super) async fn record_bindings(&self, items: &[Item]) {
        let rows = items
            .iter()
            .filter_map(|i| Some((i.key.clone(), i.claim.as_ref()?.item.clone())))
            .collect::<Vec<_>>();
        if rows.is_empty() {
            return;
        }
        let (agent, prompt) = (self.name.clone(), self.turn.clone());
        let _=self.store.call(move|db|{
            for (key,id) in rows{
                db.execute("UPDATE pf7_ref SET binding=json_set(binding,'$.session_id','main','$.turn',?4,'$.in_session_at',?5,'$.last_outcome','in_session') WHERE agent=?1 AND delivery=?2 AND item=?3",params![agent,key,id,prompt,now_ms()])?;
            }
            Ok(())
        }).await;
    }
}
impl Handle {
    #[allow(dead_code)]
    pub(crate) async fn item_index(&self) -> HashMap<String, i64> {
        self.ask(Msg::ItemIndex).await.unwrap_or_default()
    }
    #[allow(dead_code)]
    pub(crate) async fn edit_queued(
        &self,
        chat: String,
        mid: String,
        text: String,
        at: Value,
    ) -> Vec<String> {
        self.ask(|tx| Msg::EditQueued(chat, mid, text, at, tx))
            .await
            .unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn local() -> Item {
        Item {
            id: 1,
            key: "local".into(),
            kind: "test".into(),
            meta: json!({"chat_id":"c","message_id":12}),
            body: "red".into(),
            from_owner: false,
            tries: 0,
            claim: None,
        }
    }
    #[test]
    fn highest_of_every_owner_and_waiting_edit() {
        let mut index = Versions::default();
        index.add("grouped", json!({"onsen_item_id":"X","onsen_version":3}));
        index.lanes.insert("X".into(), 5);
        assert_eq!(index.highest("X"), Some(5));
        let old = json!({"main":true,"note":"N","onsen_version":4});
        let r = advance(&old, json!({"onsen_version":5}));
        assert_eq!(r["main"], true);
        let mut i = local();
        rewrite(&mut i, false, "blue", &json!("T"), r["note"].as_str());
        assert_eq!(i.body, "red");
        assert!(i.meta["edited_at"].is_null());
        rewrite(&mut i, true, "blue", &json!("T"), r["note"].as_str());
        assert_eq!(i.body, "N\nblue");
        assert_eq!(i.meta["edited_at"], "T");
        assert!(advance(&old, json!({"main":false}))["note"].is_null());
    }
    #[test]
    fn summary_and_ordinary_edit() {
        let mut i = local();
        assert!(chat_match(&i, "c", "12", false));
        assert!(!chat_match(&i, "c", "12", true));
        assert!(!chat_match(&i, "d", "12", false));
        i.kind = "ledger_summary".into();
        i.meta["event"] = json!("E8");
        let entry = rewrite(&mut i, true, "blue", &json!(4), Some("N")).unwrap();
        assert_eq!(entry["refs"], json!({"settles":"E8","summary_item":"E8"}));
        assert_eq!(i.body, "red");
    }
}
