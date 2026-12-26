//! A12. Only replies to the same outstanding call wait for one another.
use super::{
    audit::Slot,
    keys::peer_mail,
    pattern::{find, has},
    state::State,
    *,
};
use std::{
    future::Future,
    sync::{Arc, Weak},
};
type Lock = tokio::sync::Mutex<()>;
pub type Calls = HashMap<String, Weak<Lock>>;
pub fn receipt(ev: &V) -> String {
    format!(
        "mail-{}",
        [
            &ev["onsen_items"][0]["mail_id"],
            &ev["btcc_msg_id"],
            &ev["id"]
        ]
        .into_iter()
        .find(|x| !x.is_null())
        .map(string)
        .unwrap_or_default()
    )
}
impl State {
    pub fn remember_outbound(&mut self, msg: &V, call: &str, sent: &V) -> Res<()> {
        let key = if !msg.is_null() {
            string(msg)
        } else if !call.is_empty() {
            format!("call:{call}")
        } else {
            return Ok(());
        };
        if !key.is_empty() {
            let mut o = self.peek("outbound", &key)?.unwrap_or_else(|| json!({}));
            extend(&mut o, sent);
            if !call.is_empty() {
                o["callId"] = json!(call)
            }
            self.put("outbound", &key, o)
        }
        Ok(())
    }
    pub fn awaiting_mail(&mut self, mail: i64, from: &str) -> Res<bool> {
        for id in self.ids("outbound") {
            if let Some(o) = self.peek("outbound", &id)? {
                if o["awaiting"] != false
                    && (!yes(&o["answer"]) || o["answer"] == format!("mail-{mail}"))
                    && (from.is_empty() || !yes(&o["peer"]) || o["peer"] == from.to_lowercase())
                {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }
    pub fn outbound_key(&mut self, reference: &str) -> Res<Option<String>> {
        let key = reference.strip_prefix("mesh-").unwrap_or(reference);
        if !has(r"^(call:)?[1-9]\d{0,17}\z", key) {
            return Ok(None);
        }
        if self.view("outbound", key).is_some() {
            return Ok(Some(key.into()));
        }
        if let Some(id) = key.strip_prefix("call:") {
            for k in self.ids("outbound") {
                if self
                    .peek("outbound", &k)?
                    .is_some_and(|o| o["callId"] == id)
                {
                    return Ok(Some(k));
                }
            }
        }
        Ok(None)
    }
    pub fn mail_reply_key(&mut self, ev: &V) -> Res<Option<String>> {
        if !peer_mail(ev) || !yes(&ev["verified"]) || yes(&ev["wake"]) || ev["urgency"] == "silent"
        {
            return Ok(None);
        }
        let conversation = s(&ev["refs"]["conversation"]);
        let tagged = has(r"^(mesh-|call:)[1-9]\d{0,17}\z", conversation);
        if !tagged && !conversation.is_empty() && self.by_key("mail", conversation)?.is_some() {
            return Ok(None);
        }
        let Some(key) = self.outbound_key(if tagged {
            conversation
        } else {
            s(&ev["reply_to_id"])
        })?
        else {
            return Ok(None);
        };
        let Some(o) = self.peek("outbound", &key)? else {
            return Ok(None);
        };
        if o["awaiting"] == false || yes(&o["answer"]) && o["answer"] != receipt(ev) {
            return Ok(None);
        }
        let t = if yes(&o["thread"]) {
            self.thread(s(&o["thread"]))?.unwrap_or_default()
        } else {
            V::Null
        };
        let peer = o["peer"].as_str().unwrap_or(s(&t["peer"]));
        if !peer.is_empty() && peer.to_lowercase() != s(&ev["from"]).to_lowercase() {
            return Ok(None);
        }
        if t["state"] == "closed"
            || yes(&t["stopped"])
            || o["owner"] != "main"
                && self
                    .summary(false, s(&o["owner"]))?
                    .is_none_or(|l| l["status"] == "closed")
        {
            return Ok(None);
        }
        Ok(Some(key))
    }
    pub fn prepare_reply(&mut self, ev: &mut V, now: i64) -> Res<Option<String>> {
        self.timing
            .prepare(ev, now, self.conf.lanes_tz.as_deref().unwrap_or(""));
        if ev["source"] == "mesh" {
            let reply = string(&ev["reply_to_id"]);
            if yes(&ev["verified"])
                && ev["line"].as_str().unwrap_or("call") == "call"
                && reply.starts_with("mail-")
            {
                let conv = ev["refs"]["conversation"]
                    .as_str()
                    .filter(|v| !v.is_empty())
                    .unwrap_or(&reply[5..]);
                if let Some(t) = self
                    .by_key("mail", conv)?
                    .filter(|t| !yes(&t["peer"]) || t["peer"] == ev["from"])
                {
                    ev["thread"] = t["id"].clone()
                }
            }
            if has(r"^mesh-[1-9]\d{0,17}\z", &reply) {
                ev["reply_to_id"] = json!(&reply[5..])
            }
        }
        self.mail_reply_key(ev)
    }
    fn recheck(&mut self, ev: &mut V) -> Res<Option<V>> {
        remove(ev, "mail_call");
        let Some(key) = self.mail_reply_key(ev)? else {
            return Ok(None);
        };
        ev["mail_call"] = json!(key);
        let sent = self
            .peek("outbound", &key)?
            .ok_or("missing outbound call")?;
        if list(&ev["onsen_items"]).is_empty() && sent["answer"] == receipt(ev) {
            let mut d = json!({"rule":"mail-call-reply","target":"main"});
            if sent["owner"] != "main" {
                d["target"] = json!("lane");
                d["lane"] = sent["owner"].clone()
            }
            if !sent["thread"].is_null() {
                d["thread"] = sent["thread"].clone()
            }
            return Ok(Some(d));
        }
        if let Some(refs) = ev.get_mut("onsen_items").and_then(V::as_array_mut) {
            for r in refs {
                if yes(&r["mail_id"]) {
                    r["mail_call_reply"] = json!(true)
                }
            }
        }
        ev["reply_to_id"] = json!(key);
        ev["meta"]["reply_to_id"] = json!(key);
        if yes(&ev["notif"]) {
            ev["notif"]["params"]["meta"]["reply_to_id"] = json!(key)
        }
        Ok(None)
    }
    pub fn finish_reply(&mut self, ev: &V, d: &V, short_ack: fn(&str) -> bool) -> Res<()> {
        if ev["source"] != "mesh"
            || !yes(&ev["verified"])
            || ev["urgency"] == "silent"
            || d["target"] == "ledger"
        {
            return Ok(());
        }
        let key = if peer_mail(ev) {
            ev["mail_call"].as_str().map(str::to_owned)
        } else if let Some(id) = self.outbound_key(s(&ev["reply_to_id"]))? {
            Some(id)
        } else {
            self.outbound_key(&format!("call:{}", s(&ev["answers_call"])))?
        };
        if let Some(key) = key {
            if let Some(mut sent) = self
                .peek("outbound", &key)?
                .filter(|o| !yes(&o["peer"]) || o["peer"] == s(&ev["from"]).to_lowercase())
            {
                if !yes(&sent["answer"]) && !short_ack(s(&ev["text"])) {
                    sent["answer"] = if peer_mail(ev) {
                        json!(receipt(ev))
                    } else {
                        ev["id"].clone()
                    };
                    self.put("outbound", &key, sent);
                    self.save(false)?;
                }
            }
        }
        Ok(())
    }
    pub fn opened(&mut self, mail: &V, now: i64) -> V {
        let id = string(&mail["id"]);
        let mut lines = vec![format!("【信 #{id}】{}", s(&mail["title"]))];
        if yes(&mail["ask"]) {
            lines.push(format!("要你：{}", string(&mail["ask"])))
        }
        if yes(&mail["body"]) {
            lines.push(string(&mail["body"]))
        }
        let text = lines.join("\n");
        let mut meta = json!({"chat_id":self.conf.owner_chat.as_deref().unwrap_or("local-inject"),"user":mail["from"],"verified":"true","btcc_msg_id":id,"line":"mail"});
        if yes(&mail["peer_message_id"]) {
            meta["onsen_peer_id"] = mail["peer_message_id"].clone()
        }
        if yes(&mail["no_reply"]) {
            meta["no_reply"] = json!("true")
        }
        let timing = self
            .timing
            .read_time(mail, now, self.conf.lanes_tz.as_deref().unwrap_or(""));
        let mut ev = json!({"id":format!("mail-{id}"),"source":"mesh","from":mail["from"],"verified":true,"line":"mail","item_kind":"peer_mail","btcc_msg_id":id,"no_reply":yes(&mail["no_reply"]),"refs":{},"mail_timing":timing,"text":text,"meta":meta,"notif":{"method":"notifications/claude/channel","params":{"content":text,"meta":meta}}});
        if let Some(k) = mail.get("ask") {
            ev["ask"] = k.clone()
        }
        if let Some(k) = mail.get("conversation_id") {
            ev["refs"]["conversation"] = k.clone()
        }
        if !mail["reply_to_id"].is_null() {
            ev["reply_to_id"] = json!(string(&mail["reply_to_id"]))
        }
        ev
    }
    pub fn confirm_read(
        &self,
        event: &str,
        call: &str,
        session: &str,
        read: impl FnOnce(&str, &str),
    ) {
        if !call.is_empty() && self.view("outbound", call).is_some() {
            if let Some(m) = find(r"^mail-([1-9]\d*)\z", event) {
                read(m.g(1), session)
            }
        }
    }
    pub fn item_event_id(&mut self, r: &V) -> Res<String> {
        let mut id = format!(
            "item-{}-v{}",
            string(&r["onsen_item_id"]),
            string(&r["onsen_version"])
        );
        if let Some(old) = self.journal.get("event", &id)? {
            if self
                .lane(s(&old["lane"]))?
                .is_some_and(|l| l["status"] == "closed")
            {
                id += &format!("-{}", crate::onsen::hex(3))
            }
        }
        Ok(id)
    }
}
pub fn with_state<T>(slot: &Slot, f: impl FnOnce(&mut State) -> Res<T>) -> Res<T> {
    let mut g = slot.lock().map_err(|_| "lanes unavailable")?;
    f(g.as_mut()
        .filter(|st| !st.stopping)
        .ok_or("lanes unavailable")?)
}
struct Ticket<'a> {
    slot: &'a Slot,
    key: String,
    lock: Arc<Lock>,
    instance: String,
}
impl Drop for Ticket<'_> {
    fn drop(&mut self) {
        let _ = with_state(self.slot, |st| {
            if st.instance == self.instance && Arc::strong_count(&self.lock) == 1 {
                st.calls.remove(&self.key);
            }
            Ok(())
        });
    }
}
pub async fn route_inbound<F: Future<Output = Res<V>>>(
    slot: &Slot,
    mut ev: V,
    now: i64,
    short_ack: fn(&str) -> bool,
    route: impl FnOnce(V) -> F,
) -> Res<V> {
    let (instance, ticket) = with_state(slot, |st| {
        let key = st.prepare_reply(&mut ev, now)?;
        let ticket = key.map(|key| {
            let lock = st
                .calls
                .get(&key)
                .and_then(Weak::upgrade)
                .unwrap_or_else(|| Arc::new(Lock::new(())));
            st.calls.insert(key.clone(), Arc::downgrade(&lock));
            Ticket {
                slot,
                key,
                lock,
                instance: st.instance.clone(),
            }
        });
        Ok((st.instance.clone(), ticket))
    })?;
    let _guard = match &ticket {
        Some(t) => Some(t.lock.lock().await),
        None => None,
    };
    let already = with_state(slot, |st| {
        if st.instance != instance {
            return Err("outbound writer unavailable".into());
        }
        if ticket.is_some() {
            st.recheck(&mut ev)
        } else {
            remove(&mut ev, "mail_call");
            Ok(None)
        }
    })?;
    let d = if let Some(d) = already {
        d
    } else {
        route(ev.clone()).await?
    };
    with_state(slot, |st| {
        if st.instance != instance {
            return Err("outbound writer unavailable".into());
        }
        st.finish_reply(&ev, &d, short_ack)
    })?;
    Ok(d)
}
pub fn public(mut d: V) -> V {
    remove(&mut d, "itemTake");
    remove(&mut d, "ledgerSummary");
    d
}
pub async fn route_opened<F: Future<Output = Res<V>>>(
    slot: &Slot,
    mail: &V,
    peeked: bool,
    now: i64,
    short_ack: fn(&str) -> bool,
    route: impl FnOnce(V) -> F,
) -> Res<Option<String>> {
    let (ev, key, sent) = with_state(slot, |st| {
        let ev = st.opened(mail, now);
        let key = st.mail_reply_key(&ev)?;
        let sent = match &key {
            Some(k) => st.peek("outbound", k)?,
            None => None,
        };
        Ok((ev, key, sent))
    })?;
    let (Some(k), Some(sent)) = (key, sent) else {
        return Ok(None);
    };
    if sent["answer"] == ev["id"] || peeked {
        return Ok(Some(string(&sent["owner"])));
    }
    let d = route_inbound(slot, ev.clone(), now, short_ack, route).await?;
    if d["target"] == "ledger" {
        return Err(format!("信 #{} 尚未交給提問的線，保留在信箱。", string(&mail["id"])).into());
    }
    with_state(slot, |st| {
        Ok(st
            .peek("outbound", &k)?
            .filter(|o| o["answer"] == ev["id"])
            .map(|_| d["lane"].as_str().unwrap_or("main").into()))
    })
}
#[tokio::test]
async fn two_answers_one_request() -> Res<()> {
    let p = temp();
    let mut st = State::test(&p)?;
    st.remember_outbound(&json!(34051), "", &json!({"owner":"main","peer":"kot"}))?;
    let mut t = st.ensure_thread("t", &json!("main"), &json!("kot"), 0, 0)?;
    st.stamp(&mut t, "mail", "8799", "")?;
    let mut call = json!({"source":"mesh","verified":true,"from":"kot","line":"call","reply_to_id":"mail-8802","refs":{"conversation":"8799"}});
    st.prepare_reply(&mut call, 0)?;
    assert_eq!(call["thread"], "t");
    let slot = Arc::new(std::sync::Mutex::new(Some(st)));
    let answer = |id| json!({"id":id,"from":"kot","conversation_id":"mesh-34051","body":"done"});
    let first = answer(220001);
    let second = answer(220002);
    let one = route_opened(
        &slot,
        &first,
        false,
        0,
        |_| false,
        |ev| async move {
            assert_eq!(ev["mail_call"], "34051");
            tokio::task::yield_now().await;
            Ok(json!({"target":"main"}))
        },
    );
    let two = route_opened(
        &slot,
        &second,
        false,
        0,
        |_| false,
        |ev| async move {
            assert!(!yes(&ev["mail_call"]));
            Ok(json!({"target":"lane","lane":"mail"}))
        },
    );
    let (a, b) = tokio::join!(biased;one,two);
    assert_eq!(a?.as_deref(), Some("main"));
    assert_eq!(b?, None);
    with_state(&slot, |st| {
        assert!(st.calls.is_empty());
        assert_eq!(st.data["outbound"]["34051"]["answer"], "mail-220001");
        Ok(())
    })?;
    drop(slot);
    fs::remove_dir_all(p)?;
    Ok(())
}
