//! A16. Split preparation from admission so an async lane start never holds
//! a state lock. Only an admitted destination is bound to a thread.
use super::{
    decision::{Decision, Inputs},
    state::{key_id, State, TITLE_V},
    *,
};

impl State {
    pub fn before_action(
        &mut self,
        ev: &mut V,
        cfg: &rules::Router,
        extra: &V,
        inputs: &dyn Inputs,
        now: i64,
    ) -> Res<Option<(Decision, V)>> {
        let bound = yes(&ev["tkey"]["thread"]);
        let Some(decision) = self.decide_for(ev, cfg, extra, inputs, now)? else {
            return Ok(None);
        };
        let k = &ev["tkey"];
        let v = &decision.verdict;
        if k["key_kind"] == "schedule"
            && yes(&k["key"])
            && k["via"] == "field"
            && ev["source"] == "mesh"
            && ev["from"] == "scheduler"
            && yes(&ev["verified"])
            && mesh::run(&ev["refs"], &ev["meta"]["run_id"]).is_some()
            && !yes(&ev["reply_to_id"])
            && !yes(&ev["onsen_items"][0]["refused_lane"])
            && v.then.as_deref().unwrap_or(&v.target) == "lane:reflex"
            && !yes(&k["lane"])
            && !bound
            && !yes(&ev["thread"])
            && !yes(&ev["refs"]["thread"])
        {
            let key = string(&k["key"]);
            let current = self.by_key("schedule", &key)?;
            let stopped = match &current {
                Some(t) => yes(&t["stopped"]),
                None => entries(&self.data["threads"]).any(|(_, t)| {
                    t["key_kind"] == "schedule"
                        && t["key"] == key
                        && t["state"] == "closed"
                        && !yes(&t["alias_of"])
                }),
            };
            if stopped
                && !self
                    .journal
                    .get("event", s(&ev["id"]))?
                    .is_some_and(|r| yes(&r["thread"]))
            {
                if let Some(mut t) = current {
                    t["state"] = json!("closed");
                    t["closed_for_schedule"] = json!(true);
                    let id = string(&t["id"]);
                    self.put("threads", &id, t)
                }
                let id = loop {
                    let id = self.new_thread_id();
                    if self.summary(true, &id)?.is_none() {
                        break id;
                    }
                };
                ev["tkey"]["thread"] = json!(id);
                let mut fresh = self.ensure_thread(&id, &V::Null, &V::Null, 0, now)?;
                self.stamp(
                    &mut fresh,
                    "schedule",
                    &key,
                    &titles::title("schedule", &key, ev),
                )?;
                fresh["title_v"] = json!(TITLE_V);
                self.put("threads", &id, fresh)
            }
        }
        let action = self.action(&decision, ev, cfg)?;
        Ok(Some((decision, action)))
    }
    pub fn after_action(
        &mut self,
        ev: &mut V,
        d: &mut V,
        decision: &Decision,
        new_lanes: &[String],
        now: i64,
    ) -> Res<()> {
        if yes(&d["batch"]) {
            if let Some(t) = decision.verdict.wake_at {
                d["wake_at"] = json!(t)
            }
        }
        if yes(&ev["tkey"]) && d["rule"] != "closed-thread" && d["itemTake"] != "unavailable" {
            self.bind_thread(ev, d, &decision.item.kind, new_lanes, now)?;
        }
        d["rule"] = json!(rules::tag(&decision.verdict, s(&d["rule"])));
        Ok(())
    }
    pub fn bind_thread(
        &mut self,
        ev: &mut V,
        d: &mut V,
        kind: &str,
        new_lanes: &[String],
        now: i64,
    ) -> Res<()> {
        let k = &ev["tkey"];
        if !yes(k) {
            return Ok(());
        }
        let owner = if d["target"] == "lane" && yes(&d["lane"]) {
            d["lane"].clone()
        } else if d["target"] == "main" {
            json!("main")
        } else {
            V::Null
        };
        let mut found = if yes(&k["thread"]) {
            self.thread(s(&k["thread"]))?
        } else {
            None
        };
        if found.is_none() && k["key_kind"] == "peer_call" {
            found = self.thread(s(&k["key"]))?
        }
        if found.is_none()
            && yes(&owner)
            && owner != "main"
            && new_lanes.iter().any(|id| owner == *id)
        {
            let lane = self.lane(s(&owner))?.unwrap_or_default();
            found = self
                .thread(s(&lane["thread"]))?
                .filter(|t| !yes(&t["key_kind"]));
        }
        if found.is_none() && yes(&d["thread"]) {
            found = self
                .thread(s(&d["thread"]))?
                .filter(|t| !yes(&t["key_kind"]))
        }
        let mut t = if let Some(t) = found {
            t
        } else {
            if !yes(&owner) || ev["trigger"] == "no_reply" && yes(&d["thread"]) {
                return Ok(());
            }
            self.ensure_thread(&self.new_thread_id(), &owner, &V::Null, 0, now)?
        };
        if let Some(alias) = t["alias_of"].as_str() {
            if let Some(target) = self.thread(alias)? {
                t = target
            }
        }
        if t["key_kind"] == "schedule" && t["state"] == "closed" {
            return Ok(());
        }
        let id = string(&t["id"]);
        if !yes(&t["key_kind"]) && !self.stamp(&mut t, s(&k["key_kind"]), s(&k["key"]), "")? {
            let fallback = if yes(&t["peer"]) { "peer_call" } else { "item" };
            self.stamp(&mut t, fallback, &id, "")?;
        }
        if yes(&owner) {
            t["lane"] = owner
        }
        let kk = string(&t["key_kind"]);
        let key = string(&t["key"]);
        if t["state"] == "closed" {
            self.put("thread_keys", &key_id(&kk, &key), json!(id))
        }
        t["state"] = json!("open");
        if !yes(&t["title"]) {
            let topic = ev["meta"]["topic_name"]
                .as_str()
                .or_else(|| self.topic_name(&ev["message_thread_id"]));
            let info = json!({"kind":kind,"from":ev["from"],"text":ev["text"],"title":if ev["source"]=="mail"{&ev["title"]}else{&V::Null},"topic_name":topic,"person":if kk=="tg"{self.dm_person(&key)}else{None}});
            let title = titles::title(&kk, &key, &info);
            t["title"] = json!(if title.is_empty() {
                titles::title_of(s(&ev["text"]))
            } else {
                title
            });
            t["title_v"] = json!(TITLE_V)
        }
        t["last_item"] = json!({"id":ev["id"],"kind":kind,"at":iso(now),"preview":titles::preview(s(&ev["text"]))});
        t["last"] = json!(iso(now));
        self.put("threads", &id, t);
        ev["tkey"]["thread"] = json!(id);
        d["thread"] = json!(id);
        let event = string(&ev["id"]);
        self.event_threads.retain(|(e, _)| e != &event);
        self.event_threads.push_back((event, id));
        if self.event_threads.len() > 2000 {
            self.event_threads.pop_front();
        }
        self.save(false)
    }
    pub fn thread_key_kind(&mut self, id: &str) -> Res<Option<String>> {
        let Some(mut t) = self.thread(id)? else {
            return Ok(None);
        };
        if let Some(alias) = t["alias_of"].as_str() {
            t = self.thread(alias)?.unwrap_or_default()
        }
        Ok(t["key_kind"].as_str().map(str::to_owned))
    }
    pub fn trigger_of_item(&mut self, row: &V) -> Res<V> {
        let meta = &row["notif"]["params"]["meta"];
        let thread = self
            .event_threads
            .iter()
            .find(|(event, _)| row["event"] == *event)
            .map(|(_, t)| t.clone());
        let kind = if let Some(id) = &thread {
            self.thread_key_kind(id)?
        } else {
            None
        };
        let trigger = if row["kind"] == "joey"
            && !meta["chat_id"].is_null()
            && !meta["message_id"].is_null()
        {
            json!({"kind":"message","conversation_id":string(&meta["chat_id"]),"message_id":string(&meta["message_id"])})
        } else if kind.as_deref() == Some("schedule")
            || !meta["run_id"].is_null() && thread.is_none()
        {
            json!({"kind":"schedule"})
        } else if row["kind"] != "alert" && thread.is_some() && !yes(&meta["wake"]) {
            json!({"kind":"thread","thread_id":thread})
        } else {
            json!({"kind":"other"})
        };
        Ok(json!({"trigger":trigger,"thread":thread}))
    }
    pub fn release_schedule(&mut self, lane: &V, q: &V, now: i64) -> Res<()> {
        let ev = &q["ev"];
        let id = lane["id"].as_str().unwrap_or(s(&q["lane"]));
        let th = ev["tkey"]["thread"].as_str().unwrap_or(s(&lane["thread"]));
        let Some(mut t) = self
            .thread(th)?
            .filter(|t| t["key_kind"] == "schedule" && t["lane"] == id)
        else {
            return Ok(());
        };
        t["lane"] = V::Null;
        let key = format!("schedule:{}", s(&t["key"]));
        self.put("threads", th, t);
        self.append(
            now,
            "lanes",
            &json!({"lane":id,"kind":"thread_released","thread":th,"key":key,"event":ev["id"]}),
            false,
        )?;
        self.save(false)
    }
}
#[test]
fn stopped_schedule_and_late_exit() -> Res<()> {
    struct Live;
    impl Inputs for Live {
        fn status(&self) -> Option<V> {
            Some(json!({"state":"idle"}))
        }
    }
    let p = temp();
    let mut st = State::test(&p)?;
    let router = rules::Router::parse(fleet::ROUTER)?;
    let mut t = st.ensure_thread("t", &json!("old"), &V::Null, 0, 0)?;
    t["stopped"] = json!("budget");
    st.stamp(&mut t, "schedule", "job", "")?;
    let mut ev = json!({"id":"run","source":"mesh","from":"scheduler","verified":true,"refs":{"run":"81","schedule":"job"},"meta":{"run_id":"81"}});
    let (decision, _) = st
        .before_action(&mut ev, &router, &V::Null, &Live, 0)?
        .unwrap();
    assert_eq!(st.data["threads"]["t"]["state"], "closed");
    assert_ne!(ev["tkey"]["thread"], "t");
    let mut dest = json!({"target":"lane","lane":"new","rule":"scheduled"});
    st.after_action(&mut ev, &mut dest, &decision, &[], 1)?;
    st.release_schedule(&json!({"id":"old"}), &json!({"ev":ev}), 2)?;
    assert_eq!(st.by_key("schedule", "job")?.unwrap()["lane"], "new");
    assert_eq!(
        st.trigger_of_item(&json!({"event":"run"}))?["trigger"]["kind"],
        "schedule"
    );
    let mut board =
        json!({"id":"board","source":"mesh","from":"board","text":"[WO-999]","verified":true});
    st.before_action(&mut board, &router, &V::Null, &Live, 2)?;
    assert_eq!(board["tkey"]["key_kind"], "item");
    assert!(fs::read_to_string(p.join("lanes.jsonl"))?.contains("thread_key_missing"));
    drop(st);
    fs::remove_dir_all(p)?;
    Ok(())
}
