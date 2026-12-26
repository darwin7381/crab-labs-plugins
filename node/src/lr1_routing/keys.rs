//! A11. Resolve links before choosing the destination. A schedule identifies
//! the series, but only the same queued run can give it an owner.
use super::{
    state::{key_id, State},
    *,
};
pub fn peer_mail(ev: &V) -> bool {
    ev["source"] == "mesh" && (ev["line"] == "mail" || ev["item_kind"] == "peer_mail")
}
pub fn lane_kind(v: &V) -> String {
    match s(v) {
        "reflex" | "mail" | "worker" | "fork" | "curator" | "synthesis" => string(v),
        _ => "reflex".into(),
    }
}
fn field(kind: &str, refs: &V) -> Option<(&'static str, String)> {
    let (k, f) = match kind {
        "peer_mail" => ("mail", "conversation"),
        "scheduled" => ("schedule", "schedule"),
        "board" => return mesh::ticket(&refs["ticket"]).map(|n| ("ticket", n)),
        "alert" => ("incident", "incident"),
        _ => return None,
    };
    yes(&refs[f]).then(|| (k, string(&refs[f])))
}
impl State {
    pub fn new_thread_id(&self) -> String {
        format!("{}#t-{}", self.agent, crate::onsen::hex(3))
    }
    pub fn ensure_thread(&mut self, id: &str, lane: &V, peer: &V, hops: i64, now: i64) -> Res<V> {
        if let Some(t) = self.thread(id)? {
            return Ok(t);
        }
        let t = json!({"id":id,"lane":lane,"peer":peer,"hops":hops,"tokens":0,"created":iso(now),"last":iso(now)});
        self.put("threads", id, t.clone());
        Ok(t)
    }
    pub fn by_key(&mut self, kind: &str, key: &str) -> Res<Option<V>> {
        let k = key_id(kind, key);
        let id = match self.data["thread_keys"][&k].as_str() {
            Some(n) => n.into(),
            None => match self.archived_key(&k)? {
                Some(id) => id,
                None => return Ok(None),
            },
        };
        let mut t = self.thread(&id)?;
        if let Some(alias) = t
            .as_ref()
            .map(|t| s(&t["alias_of"]))
            .filter(|a| !a.is_empty())
        {
            t = self.thread(alias)?
        }
        Ok(t.filter(|t| t["state"] != "closed" && t["key_kind"] == kind && t["key"] == key))
    }
    pub fn stamp(&mut self, t: &mut V, kind: &str, key: &str, title: &str) -> Res<bool> {
        if yes(&t["key_kind"]) {
            return Ok(t["key_kind"] == kind && t["key"] == key);
        }
        if self.by_key(kind, key)?.is_some_and(|o| o["id"] != t["id"]) {
            return Ok(false);
        }
        t["key_kind"] = json!(kind);
        t["key"] = json!(key);
        if t["state"].is_null() {
            t["state"] = json!("open")
        }
        if !title.is_empty() && !yes(&t["title"]) {
            t["title"] = json!(title)
        }
        self.put("thread_keys", &key_id(kind, key), t["id"].clone());
        self.put("threads", s(&t["id"]), t.clone());
        Ok(true)
    }
    fn linked(&mut self, id: &str, via: &str) -> Res<V> {
        let Some(mut t) = self.thread(id)? else {
            return Ok(json!({"thread":null,"key_kind":"peer_call","key":id,"via":via}));
        };
        if !yes(&t["key_kind"]) {
            let kind = if matches!(via, "thread" | "reply_to") || yes(&t["peer"]) {
                "peer_call"
            } else {
                "item"
            };
            self.stamp(&mut t, kind, id, "")?;
        }
        Ok(
            json!({"thread":t["alias_of"].as_str().unwrap_or(id),"key_kind":t["key_kind"].as_str().unwrap_or("item"),"key":t["key"].as_str().unwrap_or(id),"via":via}),
        )
    }
    fn quoted(&self, ev: &V) -> [(String, &'static str); 2] {
        [
            ("botmsgs", "reply_to_message_id", "quoted"),
            ("topics", "message_thread_id", "topic"),
        ]
        .map(|(table, k, via)| {
            let id = if yes(&ev[k]) {
                string(&self.data[table][string(&ev[k])])
            } else {
                String::new()
            };
            (id, via)
        })
    }
    fn sent_thread(&mut self, key: &str, from: &V, hops: i64, now: i64) -> Res<Option<String>> {
        let Some(mut o) = self.peek("outbound", key)? else {
            return Ok(None);
        };
        let id = o["thread"]
            .as_str()
            .filter(|t| !t.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| self.new_thread_id());
        if hops == 0 || !yes(&o["thread"]) {
            self.ensure_thread(&id, &o["owner"], from, hops, now)?;
            o["thread"] = json!(id);
            self.put("outbound", key, o);
        }
        Ok(Some(id))
    }
    pub fn resolve(&mut self, ev: &V, kind: &str, now: i64) -> Res<V> {
        let peer = string(&ev["from"]).to_lowercase();
        let from = json!(peer);
        if let Some(call) = ev["mail_call"].as_str() {
            let id = self
                .sent_thread(call, &from, 0, now)?
                .ok_or("missing outbound call")?;
            return self.linked(&id, "reply_to");
        }
        let (kk, key, via) = if let Some((k, v)) = field(kind, &ev["refs"]) {
            (k, v, "field")
        } else if yes(&ev["meta"]["from_kind"]) || ev["source"] == "telegram" {
            for (id, via) in self.quoted(ev) {
                if !id.is_empty() {
                    if let Some(l) = self.summary(false, &id)?.filter(|l| yes(&l["thread"])) {
                        return self.linked(s(&l["thread"]), via);
                    }
                }
            }
            let mut key = format!("tg:{}", ev["meta"]["chat_id"].as_str().unwrap_or("?"));
            if yes(&ev["message_thread_id"]) {
                key += &format!(":{}", string(&ev["message_thread_id"]))
            }
            ("tg", key, "tg")
        } else if ev["source"] == "mail" {
            if yes(&ev["thread"]) {
                return self.linked(s(&ev["thread"]), "card");
            }
            ("item", string(&ev["id"]), "own")
        } else {
            let thread = s(&ev["thread"]);
            if !thread.is_empty() {
                match self.thread(thread)? {
                    None => {
                        return Ok(
                            json!({"thread":null,"key_kind":"peer_call","key":thread,"via":"thread"}),
                        )
                    }
                    Some(t) if !yes(&t["peer"]) || t["peer"] == ev["from"] => {
                        return self.linked(t["alias_of"].as_str().unwrap_or(thread), "thread")
                    }
                    _ => {}
                }
            }
            let reply = s(&ev["reply_to_id"]);
            if !reply.is_empty() {
                if !peer_mail(ev) {
                    if let Some(id) = self.sent_thread(reply, &from, 1, now)? {
                        return self.linked(&id, "reply_to");
                    }
                }
                if let Some(t) = self.by_key("mail", reply)? {
                    return self.linked(s(&t["id"]), "reply_to");
                }
                if let Some(i) = self
                    .peek("inbound", reply)?
                    .filter(|r| r["peer"] == peer && yes(&r["thread"]))
                {
                    let id = s(&i["thread"]);
                    if self.thread(id)?.is_some() {
                        return self.linked(id, "reply_to");
                    }
                }
            }
            if kind == "peer_mail" && yes(&ev["btcc_msg_id"]) {
                ("mail", string(&ev["btcc_msg_id"]), "msg_id")
            } else {
                ("item", string(&ev["id"]), "own")
            }
        };
        let found = self.by_key(kk, &key)?.map(|t| t["id"].clone());
        let mut result = json!({"thread":found,"key_kind":kk,"key":key,"via":via});
        if kind == "scheduled" {
            if let Some(run) = mesh::run(&ev["refs"], &ev["meta"]["run_id"]) {
                let ids: Vec<_> = self
                    .queue
                    .iter()
                    .filter(|q| q["state"] != "done" && string(&q["ev"]["meta"]["run_id"]) == run)
                    .map(|q| string(&q["lane"]))
                    .collect();
                for id in ids {
                    if self.lane(&id)?.is_some_and(|l| l["status"] != "closed") {
                        result["lane"] = json!(id);
                        break;
                    }
                }
            }
        }
        Ok(result)
    }
    pub fn tkey_owner(&mut self, k: &V) -> Res<Option<String>> {
        if let Some(id) = k["lane"].as_str() {
            if let Some(l) = self.summary(false, id)?.filter(|l| yes(&l["kind"])) {
                return Ok(Some(lane_kind(&l["kind"])));
            }
        }
        if k["key_kind"] == "schedule" || !yes(&k["thread"]) {
            return Ok(None);
        }
        let Some(t) = self.thread(s(&k["thread"]))? else {
            return Ok(None);
        };
        let owner = self.thread_owner(&t)?;
        if !yes(&owner) {
            return Ok(None);
        }
        if owner == "main" {
            return Ok(Some("main".into()));
        }
        Ok(Some(lane_kind(
            &self.lane(s(&owner))?.unwrap_or_default()["kind"],
        )))
    }
    pub fn foreign(&mut self, ev: &V) -> Res<bool> {
        Ok(ev["source"] == "mesh"
            && yes(&ev["thread"])
            && self
                .thread(s(&ev["thread"]))?
                .is_some_and(|t| yes(&t["lane"]) && yes(&t["peer"]) && t["peer"] != ev["from"]))
    }
    pub fn thread_link(&mut self, ev: &V) -> Res<Option<V>> {
        let reply = s(&ev["reply_to_id"]);
        let outbound = |o: &V| json!({"owner":o["owner"],"thread":o["thread"],"via":"reply_to","cls":o["cls"]});
        if let Some(call) = ev["mail_call"].as_str() {
            return Ok(self.peek("outbound", call)?.as_ref().map(outbound));
        }
        if ev["meta"]["from_kind"] == "agent" {
            if let Some((id, _)) = self.quoted(ev).into_iter().find(|(l, _)| !l.is_empty()) {
                if let Some(l) = self.lane(&id)?.filter(|l| l["status"] != "closed") {
                    return Ok(Some(
                        json!({"owner":id,"thread":l["thread"],"via":"telegram"}),
                    ));
                }
            }
        }
        if let Some(id) = ev["thread"].as_str() {
            if let Some(t) = self.thread(id)?.filter(|t| yes(&t["lane"])) {
                if yes(&t["peer"]) && t["peer"] != ev["from"] {
                    return Ok(None);
                }
                let o = self.peek("outbound", reply)?.unwrap_or_default();
                return Ok(Some(
                    json!({"owner":t["lane"],"thread":id,"via":"thread","cls":o["cls"].as_str().or(t["ask_cls"].as_str())}),
                ));
            }
        }
        if !reply.is_empty() {
            if !peer_mail(ev) {
                if let Some(o) = self.peek("outbound", reply)? {
                    return Ok(Some(outbound(&o)));
                }
            }
            if let Some(i) = self
                .peek("inbound", reply)?
                .filter(|i| yes(&i["thread"]) && i["peer"] == s(&ev["from"]).to_lowercase())
            {
                if let Some(t) = self
                    .thread(s(&i["thread"]))?
                    .filter(|t| yes(&t["lane"]) && (!yes(&t["peer"]) || t["peer"] == i["peer"]))
                {
                    return Ok(Some(
                        json!({"owner":t["lane"],"thread":t["id"],"via":"reply_to-own","cls":t["ask_cls"]}),
                    ));
                }
            }
        }
        Ok(None)
    }
    pub fn conv_owner(&mut self, ev: &V) -> Res<Option<String>> {
        let owner = if ev["source"] == "telegram" {
            self.quoted(ev)
                .into_iter()
                .find(|(id, _)| !id.is_empty())
                .map(|p| p.0)
        } else if ev["source"] == "mesh" && !yes(&ev["wake"]) {
            self.thread_link(ev)?.map(|t| string(&t["owner"]))
        } else {
            None
        };
        let Some(id) = owner else { return Ok(None) };
        if id == "main" && ev["source"] == "mesh" {
            return Ok(Some(id));
        }
        Ok(self
            .lane(&id)?
            .filter(|l| l["status"] != "closed")
            .map(|l| lane_kind(&l["kind"])))
    }
    pub fn note_inbound(&mut self, ev: &V, d: &V, now: i64) -> Res<()> {
        if ev["source"] != "mesh" || !yes(&ev["btcc_msg_id"]) || yes(&ev["synthetic"]) {
            return Ok(());
        }
        let mut thread = V::Null;
        for id in [&ev["tkey"]["thread"], &d["thread"]] {
            if yes(id) && self.thread(s(id))?.is_some() {
                thread = id.clone();
                break;
            }
        }
        if thread.is_null() {
            if let Some(id) = d["lane"].as_str() {
                thread = self.lane(id)?.unwrap_or_default()["thread"].clone()
            } else if yes(&ev["thread"]) && self.thread(s(&ev["thread"]))?.is_some() {
                thread = ev["thread"].clone()
            } else if let Some(o) = self.peek("outbound", s(&ev["reply_to_id"]))? {
                thread = o["thread"].clone()
            }
        }
        self.put(
            "inbound",
            &string(&ev["btcc_msg_id"]),
            json!({"peer":s(&ev["from"]).to_lowercase(),"thread":thread,"at":iso(now)}),
        );
        let mut ids = self.ids("inbound");
        if ids.len() > 3000 {
            ids.sort_by_key(|id| id.parse::<u32>().unwrap_or(u32::MAX));
            for id in &ids[..ids.len() - 2000] {
                self.delete("inbound", id)
            }
        }
        self.save(false)
    }
}
#[test]
fn field_precedence_run_ownership_and_foreign_peer() -> Res<()> {
    let p = temp();
    let mut st = State::test(&p)?;
    assert_eq!(
        st.resolve(
            &json!({"refs":{"ticket":"WO-0042"},"text":"[WO-17]"}),
            "board",
            0
        )?["key"],
        "0042"
    );
    st.put(
        "lanes",
        "l",
        json!({"id":"l","status":"idle","kind":"worker"}),
    );
    let mut t = st.ensure_thread("t", &json!("l"), &json!("kot"), 0, 0)?;
    st.stamp(&mut t, "schedule", "daily", "")?;
    let ev =
        json!({"source":"mesh","from":"eve","thread":"t","refs":{"schedule":"daily","run":"81"}});
    assert!(st.thread_link(&ev)?.is_none());
    let k = st.resolve(&ev, "scheduled", 0)?;
    assert!(st.tkey_owner(&k)?.is_none());
    st.queue
        .push(json!({"state":"running","lane":"l","ev":{"meta":{"run_id":"81"}}}));
    let k = st.resolve(&ev, "scheduled", 0)?;
    assert_eq!(st.tkey_owner(&k)?.as_deref(), Some("worker"));
    drop(st);
    fs::remove_dir_all(p)?;
    Ok(())
}
