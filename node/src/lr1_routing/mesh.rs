//! A6. Prepare unclaimed take events. Claim, identity, original-message,
//! duplicate and router callbacks are supplied by the corresponding owners.
use super::{
    pattern::{find, has, replace},
    *,
};
use std::collections::VecDeque;
pub fn item_ref(row: &V, author: &str) -> V {
    let session = s(&row["session_id"]);
    let kind = s(&row["kind"]);
    let hand = if row["reason"] == "reassigned" {
        Some(row)
    } else if session == "main" {
        list(&row["events"])
            .iter()
            .rev()
            .find(|e| e["kind"] == "reassigned")
    } else {
        None
    };
    let mut r = json!({"onsen_item_id":row["id"],"onsen_version":row["version"],"kind":kind,"from":row["from"]});
    if kind == "message" || matches!(author, "human" | "guest") {
        r["from_kind"] = if matches!(author, "human" | "guest" | "agent" | "system") {
            json!(author)
        } else {
            V::Null
        }
    }
    if kind == "mail" && !row["mail_id"].is_null() {
        r["mail_id"] = json!(string(&row["mail_id"]))
    }
    for k in ["waiter", "deadline", "reason"] {
        if yes(&row[k]) {
            r[k] = row[k].clone()
        }
    }
    if kind == "keepwarm" && yes(&row["not_before"]) {
        r["not_before"] = row["not_before"].clone()
    }
    if hand.is_some() || session == "main" && row["reason"] == "cut" {
        r["main"] = json!(true);
        if let Some(note) = hand.map(|v| &v["note"]).filter(|v| !v.is_null()) {
            r["note"] = note.clone()
        }
    } else if !session.is_empty() && session != "main" {
        r["main"] = json!(false)
    }
    if !session.is_empty() && session != "main" && s(&row["reason"]).starts_with("usage_limit") {
        r["refused_lane"] = json!(session)
    }
    if yes(&row["half_done"]) {
        r["half_done"] = json!(true)
    }
    if !row["payload"]["conversation_id"].is_null() {
        r["conversation"] = json!(string(&row["payload"]["conversation_id"]))
    }
    r
}
pub fn person(r: &V) -> bool {
    r["kind"] == "message" && !matches!(s(&r["from_kind"]), "agent" | "system")
}
pub fn line(v: &str) -> Option<&'static str> {
    match v.trim().to_lowercase().as_str() {
        "feed" => Some("feed"),
        "mail" => Some("mail"),
        "page" | "call" => Some("call"),
        _ => None,
    }
}
pub fn wake(from: &str, text: &str, field: &str) -> Option<&'static str> {
    let f = replace(r"[-_ ]?(reminder|wake)$", &field.trim().to_lowercase(), "");
    match f.as_str() {
        "keepwarm" => return Some("keepwarm"),
        "mail" => return Some("mail"),
        "stall" => return Some("stall"),
        "restart" => return Some("restart"),
        "resume" => return Some("resume"),
        _ => {}
    }
    if !from.eq_ignore_ascii_case("fleet-watchdog") {
        return None;
    }
    let t = text.trim_start();
    Some(if t.starts_with("[保溫]") {
        "keepwarm"
    } else if t.starts_with("讀信箱（") || t.starts_with("讀信箱(") {
        "mail"
    } else if t.contains("session 重啟了")
        || t.contains("didn't finish before the previous session ended")
    {
        "restart"
    } else if t.contains("已經切換，可以繼續了") {
        "resume"
    } else {
        "stall"
    })
}
pub fn ticket(v: &V) -> Option<String> {
    find(r"(?i)^(?:WO-)?(\d{1,9})\z", string(v).trim()).map(|m| m.g(1).to_string())
}
pub fn run(refs: &V, body: &V) -> Option<String> {
    [&refs["run"], &refs["run_id"], body]
        .into_iter()
        .map(|v| string(v).trim().to_owned())
        .find(|v| has(r"^\d+\z", v))
}
pub fn high(text: &str) -> bool {
    find(r"^(?:\[[^\]\n]*\])+", text.trim_start())
        .is_some_and(|m| m.g(0).starts_with("[scheduled]") && m.g(0).contains("[high-frequency]"))
}
pub fn refs(v: &V) -> V {
    let mut out = V::Null;
    for k in [
        "conversation",
        "schedule",
        "run",
        "run_id",
        "ticket",
        "incident",
        "alert",
        "thread",
        "btcc_msg_id",
    ] {
        if v[k].is_number() || !s(&v[k]).trim().is_empty() {
            out[k] = json!(clip(string(&v[k]).trim(), 120))
        }
    }
    out
}
fn mention(it: &V) -> String {
    let post = [
        &it["post_id"],
        &it["refs"]["post_id"],
        &it["payload"]["post_id"],
    ]
    .into_iter()
    .map(string)
    .find(|n| has(r"^\d{1,18}\z", n))
    .map(|n| format!("（貼文 {n}）"))
    .unwrap_or_default();
    format!("〔點名你的動態〕有人在動態上點名你{post}；那幾行在這一次附上的「點名你的動態」區塊，要看全文用 feed_open")
}
fn log_row(from: &str, to: &str, text: &str, reply: &V, verified: bool, op: &str) -> V {
    let mut kind = "message";
    let body = if let Some(m) = find(r"^【Argus 值班轉交 ([A-Za-z0-9]{1,8})】\s*", text) {
        kind = "wake";
        format!(
            "[{}] {}",
            m.g(1),
            replace(r"（詳見 xboard [^）]{0,80}）\s*$", &text[m.end..], "")
        )
    } else if has(r"^\[[A-Za-z0-9]{1,8}\]\s", text) {
        kind = "wake";
        text.into()
    } else {
        replace(r"^【[^】]{1,60}】\s*", text, "")
    };
    let mut row = json!({"from_agent":from,"to_agent":to,"kind":kind,"body":clip(&body,4000),"delivery":"queued","reply_to_id":reply,"sender_verified":verified});
    if !op.is_empty() {
        row["op"] = json!(op)
    }
    row
}
#[derive(Default)]
pub struct Mesh {
    threads: VecDeque<(String, String, i64)>,
    edits: u64,
    pub timing: timing::Timing,
}
pub enum Arrival {
    Handled,
    Own(V, String),
    Resume(V, String),
    Message(V, V),
    Control(V, V),
    Pulled(V, V),
}
pub trait Ingress {
    fn author(&mut self, _from: &str) -> String {
        String::new()
    }
    fn cut(&mut self, _row: &V, _item: &V) -> Res<bool> {
        Ok(false)
    }
    fn update(&mut self, _r: &V, _edit: Option<V>) -> Res<()> {
        Ok(())
    }
    fn complete_repeat(&mut self, _row: &V, _item: &V) -> Res<bool> {
        Ok(false)
    }
    fn original(&mut self, _row: &V, _kind: &str) {}
    fn forged(&self, _sender: &str) -> bool {
        false
    }
    fn hold(&mut self, _from: &str, _relay: &str, _text: &str) {}
    fn seen(&self, _key: &str) -> bool {
        false
    }
    fn claim(&mut self, _key: &str) -> bool {
        false
    }
    fn finish(&mut self, _key: &str, _delivered: bool) {}
    fn log(&mut self, _path: &str, _body: &V) -> Res<Option<V>> {
        Ok(None)
    }
    fn received(&mut self, _body: &V, _sender: &str, _btcc: &V, _mail: &V) {}
    fn route(&mut self, _ev: &V) -> Res<Option<V>> {
        Ok(None)
    }
    fn direct(&mut self, _ev: &V) -> Res<()> {
        Ok(())
    }
    fn broadcast(&mut self, _n: &V) {}
}
pub fn arrival(row: &V, change: Option<&str>, keys_on: bool, io: &mut dyn Ingress) -> Res<Arrival> {
    let kind = s(&row["kind"]);
    let own = row["from"] == row["member"];
    let mut payload = row["payload"].clone();
    if !payload.is_object() {
        payload = json!({})
    }
    let author = payload["from_kind"]
        .as_str()
        .or(row["from_kind"].as_str())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            if kind == "message" {
                io.author(s(&row["from"]))
            } else {
                String::new()
            }
        });
    let r = item_ref(row, &author);
    if row["reason"] == "cut" && row["state"] == "waiting" && io.cut(row, &r)? {
        return Ok(Arrival::Handled);
    }
    if let Some(change) = change {
        io.update(
            &r,
            (change == "edited")
                .then(|| json!({"content":string(&payload["text"]),"at":row["updated_at"]})),
        )?;
        return Ok(Arrival::Handled);
    }
    if io.complete_repeat(row, &r)? {
        return Ok(Arrival::Handled);
    }
    io.original(row, &author);
    let mut prefix = vec![];
    if yes(&r["note"]) {
        prefix.push(string(&r["note"]))
    }
    if yes(&r["half_done"]) {
        prefix.push("上一回合被打斷，接著做。".into())
    }
    if own && matches!(kind, "self" | "keepwarm") {
        if yes(&payload["text"]) {
            prefix.push(string(&payload["text"]))
        }
        return Ok(Arrival::Own(r, prefix.join("\n")));
    }
    if kind == "mail" {
        if payload["body"].is_null() {
            payload["body"] = payload["text"].clone()
        }
        if payload["sent_at"].is_null() {
            let sent_at = [
                &payload["created_at"],
                &row["created_at"],
                &row["updated_at"],
            ]
            .into_iter()
            .find(|v| !v.is_null())
            .cloned()
            .unwrap_or_default();
            payload["sent_at"] = sent_at;
        }
    }
    if !prefix.is_empty() {
        payload["text"] = json!(format!(
            "{}\n{}",
            prefix.join("\n"),
            string(&payload["text"])
        ))
    }
    if own && kind == "resume" {
        return Ok(Arrival::Resume(r, string(&payload["text"])));
    }
    if kind == "message" || yes(&row["message_id"]) {
        return Ok(Arrival::Message(r, payload));
    }
    if kind == "control" {
        return Ok(Arrival::Control(r, payload));
    }
    if !row["call_id"].is_null() {
        payload["call_id"] = row["call_id"].clone()
    }
    let mut refs = json!({});
    for rr in list(&row["refs"]) {
        refs[s(&rr["kind"])] = rr["value"].clone()
    }
    if kind == "mail" && yes(&refs["mail"]) && refs["conversation"].is_null() {
        refs["conversation"] = refs["mail"].clone()
    }
    let cancel = kind == "notice" && yes(&payload["withdrawn_call_id"]);
    if kind == "notice"
        && row["from"] == "onsen"
        && !cancel
        && payload["reason"].as_str().or(row["reason"].as_str()) == Some("deadline")
        && keys_on
        && payload["no_reply"].is_null()
    {
        payload["no_reply"] = json!(true)
    }
    let wrapper = if cancel {
        "peer_cancel"
    } else {
        match kind {
            "call" => "peer_call",
            "mail" => "peer_mail",
            "schedule" => "scheduled",
            "keepwarm" => "wd_keepwarm",
            k => k,
        }
    };
    let mut it = json!({"seq":row["number"],"kind":wrapper,"sender":row["from"],"relay":row["relay"],"dedupe":format!("item:{}",string(&row["id"])),"refs":refs,"payload":payload});
    if cancel {
        it["peer_message_id"] = json!(format!("cm{}", string(&row["id"])))
    }
    Ok(Arrival::Pulled(it, r))
}
pub struct Context<'a> {
    pub agent: &'a str,
    pub first_chat: Option<&'a str>,
    pub inbox: bool,
    pub btcc: bool,
    pub tz: &'a str,
    pub now: i64,
}
impl Mesh {
    pub fn thread_for_reply(&self, id: &str) -> Option<(&str, i64)> {
        self.threads
            .iter()
            .find(|(key, _, _)| key == id)
            .map(|(_, t, h)| (t.as_str(), *h))
    }
    fn note(&mut self, id: &str, thread: &str, hop: i64) {
        if id.is_empty() || thread.is_empty() {
            return;
        }
        let entry = (id.into(), thread.into(), hop.max(1));
        if let Some(e) = self.threads.iter_mut().find(|e| e.0 == id) {
            *e = entry;
            return;
        }
        self.threads.push_back(entry);
        if self.threads.len() > 2000 {
            self.threads.pop_front();
        }
    }
    fn facts(&mut self, p: &V, c: &Context) -> V {
        let mut f = json!({});
        let k = s(&p["item_kind"]);
        let mut filtered = refs(&p["refs"]);
        if s(&p["thread"]).starts_with("mail-") && s(&p["reply_to_id"]).starts_with("mail-") {
            filtered["conversation"] = json!(clip(&s(&p["thread"])[5..], 120))
        }
        if !filtered.is_null() {
            f["refs"] = filtered
        }
        if has(r"^[a-z_]{1,24}\z", k) {
            f["item_kind"] = json!(k)
        }
        if matches!(s(&p["urgency"]), "interrupt" | "ordered" | "silent") {
            f["urgency"] = p["urgency"].clone()
        }
        let answers = string(&p["refs"]["call"]);
        if has(r"^\d{1,18}\z", answers.trim()) {
            f["answers_call"] = json!(answers.trim())
        } else if has(r"^\d{1,18}\z", &string(&p["call_id"])) {
            f["call_id"] = json!(string(&p["call_id"]));
            if p["msg_id"].is_null() {
                f["local_msg_id"] = json!(true)
            }
        }
        if (k == "peer_mail" || p["line"].as_str().or(p["tier"].as_str()) == Some("mail"))
            && !yes(&p["ring"])
        {
            let mut mail = p.clone();
            if !mail["body"].is_string() {
                mail["body"] = json!(string(&p["text"]))
            }
            f["mail_timing"] = self.timing.read_time(&mail, c.now, c.tz)
        }
        if let Some(status) = ["run_status", "status", "outcome"]
            .iter()
            .map(|k| &p[*k])
            .find(|x| !x.is_null())
            .filter(|v| matches!(s(v), "ok" | "failed" | "stuck" | "timeout"))
        {
            f["run_status"] = status.clone()
        }
        if matches!(s(&p["from_kind"]), "human" | "guest") {
            f["from_kind"] = p["from_kind"].clone()
        }
        for k in ["ask", "deadline"] {
            if p[k].is_string() {
                f[k] = p[k].clone()
            }
        }
        f
    }
    pub fn deliver(
        &mut self,
        it: &V,
        item: &V,
        c: &Context,
        io: &mut dyn Ingress,
    ) -> Res<(u16, V)> {
        let mut p = it["payload"].clone();
        let kind = s(&it["kind"]);
        if it["no_reply"] == true {
            p["no_reply"] = json!(true)
        }
        if kind == "peer_mail" && !yes(&p["sent_at"]) && !yes(&p["created_at"]) && yes(&it["at"]) {
            p["sent_at"] = it["at"].clone()
        }
        if !yes(&p["item_kind"]) {
            p["item_kind"] = it["kind"].clone()
        }
        if it["refs"].is_object() {
            p["refs"] = it["refs"].clone()
        }
        if !it["call_id"].is_null() {
            p["call_id"] = json!(string(&it["call_id"]))
        }
        if kind == "mention" && s(&p["text"]).trim().is_empty() {
            p["text"] = json!(mention(it))
        }
        let sender = clip(it["sender"].as_str().unwrap_or("unknown"), 64);
        let verified = it["unverified"] != true;
        let relay = if !yes(&it["relay"]) {
            "direct"
        } else if it["relay"] == "oncall-receiver" {
            "oncall-receiver"
        } else {
            "btcc"
        };
        let text = clip(s(&p["text"]), 4000);
        if text.is_empty() {
            return Ok((400, json!({"error":"text required"})));
        }
        if !verified && io.forged(&sender) {
            io.hold(&sender, relay, &text);
            return Ok((
                200,
                json!({"injected":false,"dropped":"forged-unsigned","held":true}),
            ));
        }
        let key = string(&it["dedupe"]);
        if !key.is_empty() {
            p["dedupe"] = json!(key)
        }
        if !key.is_empty() && io.seen(&key) {
            return Ok((200, json!({"injected":true,"duplicate":true})));
        }
        let claimed = !key.is_empty() && io.claim(&key);
        let result = (|| -> Res<V> {
            if has(r"^mesh-[1-9]\d{0,17}\z", s(&p["reply_to_id"])) {
                p["reply_to_id"] = json!(&s(&p["reply_to_id"])[5..])
            }
            let w = wake(&sender, &text, s(&p["wake"]));
            let ring = p["ring"] == true && w == Some("mail");
            let op = string(&p["op"]);
            let op = if has(r"^[A-Za-z0-9#-]{1,48}\z", op.trim()) {
                op.trim()
            } else {
                ""
            };
            let mut btcc = if p["msg_id"].is_number() {
                p["msg_id"].clone()
            } else {
                V::Null
            };
            if (!item.is_null() || c.inbox && c.btcc) && p["logged"] != true && !ring {
                let path = if item.is_null() {
                    "/api/comms/log"
                } else {
                    "/lanes/inbound-log"
                };
                if let Ok(Some(id)) = io.log(
                    path,
                    &log_row(&sender, c.agent, &text, &p["reply_to_id"], verified, op),
                ) {
                    if id.is_number() {
                        btcc = id
                    }
                }
            }
            if verified && !yes(&item["note"]) && !yes(&item["half_done"]) {
                io.received(&p, &sender, &btcc, &item["mail_id"])
            }
            let chat = if p["chat_id"].is_null() {
                c.first_chat.unwrap_or("local-inject").to_owned()
            } else {
                string(&p["chat_id"])
            };
            let mut meta = json!({"chat_id":chat,"user":sender,"user_id":"local-inject","ts":iso(c.now),"via":"local-inject","verified":verified.to_string(),"relay":relay,"line":line(p["line"].as_str().unwrap_or(s(&p["tier"]))).unwrap_or("call")});
            if verified
                && matches!(kind, "peer_call" | "peer_mail" | "peer_cancel")
                && yes(&it["peer_message_id"])
            {
                meta["onsen_peer_id"] = it["peer_message_id"].clone()
            }
            if !btcc.is_null() {
                meta["btcc_msg_id"] = json!(string(&btcc))
            }
            if p["no_reply"] == true {
                meta["no_reply"] = json!("true")
            }
            if !op.is_empty() {
                meta["op"] = json!(op)
            }
            if !p["reply_to_id"].is_null() {
                meta["reply_to_id"] = json!(string(&p["reply_to_id"]))
            }
            for (k, n) in [("reply_to_from", 64), ("reply_to_text", 120)] {
                if yes(&p[k]) {
                    meta[k] = json!(clip(&string(&p[k]), n))
                }
            }
            if has(r"(?i)^[a-z0-9_-]{1,32}#t-[0-9a-f]{4,16}\z", s(&p["thread"])) {
                meta["thread"] = p["thread"].clone()
            }
            let hop = string(&p["hop"]).parse::<f64>().unwrap_or(0.).floor();
            if hop.is_finite() && hop > 0. {
                meta["hop"] = json!(hop.to_string())
            }
            if verified && !s(&p["lane"]).is_empty() {
                meta["sender_lane"] = json!(clip(s(&p["lane"]), 48))
            }
            if let Some(wake) = w {
                meta["wake"] = json!(wake)
            }
            if has(r"^\d+\z", &string(&p["run_id"])) {
                meta["run_id"] = json!(string(&p["run_id"]))
            }
            if !s(&p["frequency"]).is_empty() {
                meta["frequency"] = json!(clip(s(&p["frequency"]), 16))
            }
            if ring {
                meta["ring"] = json!("true")
            }
            let notif = json!({"method":"notifications/claude/channel","params":{"content":text,"meta":meta}});
            let mut facts = self.facts(&p, c);
            if !item.is_null() {
                facts["onsen_items"] = json!([item]);
                if s(&p["text"]).encode_utf16().count() > 4000 {
                    facts["ledger_text"] = p["text"].clone()
                }
            }
            let ev = self.event(&notif, Some(verified), &facts, c.now);
            let d = match io.route(&ev) {
                Ok(Some(v)) if yes(&v["target"]) => v,
                Err(_) if !c.inbox => {
                    io.direct(&ev)?;
                    json!({"rule":"router-failed","target":"main"})
                }
                _ if ring => {
                    return Ok(
                        json!({"injected":false,"error":"lanes router unreachable: ring not delivered"}),
                    )
                }
                _ => {
                    io.broadcast(&notif);
                    json!({"target":"inbox","rule":"router-unreachable"})
                }
            };
            let mut out = json!({"injected":true,"routed":if yes(&d["handoff"]){"main"}else{s(&d["target"])},"lane":d["lane"],"rule":d["rule"].as_str().unwrap_or("router-unreachable")});
            if yes(&d["batch"]) {
                out["batched"] = json!(true)
            }
            Ok(out)
        })();
        if claimed {
            io.finish(
                &key,
                result
                    .as_ref()
                    .is_ok_and(|r| r["injected"] == true || !r["ignored"].is_null()),
            )
        }
        Ok((200, result?))
    }
    pub fn event(&mut self, notif: &V, verified: Option<bool>, facts: &V, now: i64) -> V {
        let text = string(&notif["params"]["content"]);
        let mut meta = notif["params"]["meta"].clone();
        if let Some(id) = run(&facts["refs"], &meta["run_id"]) {
            meta["run_id"] = json!(id)
        }
        if !yes(&meta["frequency"]) && high(&text) {
            meta["frequency"] = json!("high")
        }
        let from = meta["user"].as_str().unwrap_or("unknown");
        let btcc = meta["btcc_msg_id"].as_str().or(meta["msg_id"].as_str());
        let id = btcc
            .map(str::to_owned)
            .unwrap_or_else(|| format!("{now}-{}", crate::onsen::hex(2)));
        let wake = wake(from, &text, s(&meta["wake"]));
        let hop = number(&meta["hop"]);
        let mut ev = json!({"id":format!("mesh-{id}"),"source":"mesh","from":from,"text":text,"meta":meta,"notif":notif,"verified":verified.unwrap_or(meta["verified"]=="true"),"no_reply":meta["no_reply"]=="true","line":line(s(&meta["line"])).unwrap_or(if wake==Some("mail"){"mail"}else{"call"})});
        for (k, to) in [
            ("thread", "thread"),
            ("sender_lane", "lane_marker"),
            ("reply_to_id", "reply_to_id"),
        ] {
            if yes(&meta[k]) {
                ev[to] = meta[k].clone()
            }
        }
        if hop > 0 {
            ev["hop"] = json!(hop)
        }
        if let Some(id) = btcc {
            ev["btcc_msg_id"] = json!(id);
            self.note(id, s(&meta["thread"]), hop)
        }
        if let Some(w) = wake {
            ev["wake"] = json!(w)
        }
        extend(&mut ev, facts);
        if list(&ev["onsen_items"]).is_empty() {
            remove(&mut ev, "ledger_text")
        }
        ev
    }
    pub fn bridge(
        &mut self,
        n: &V,
        chat: &str,
        topic: Option<&str>,
        sender: &V,
        people: &[String],
        refs: &[V],
        now: i64,
    ) -> V {
        let m = &n["params"]["meta"];
        let source = if matches!(s(&m["from_kind"]), "agent" | "system") {
            "mesh"
        } else {
            "telegram"
        };
        let mut id = format!(
            "tg-{chat}-{}",
            if m["message_id"].is_null() {
                now.to_string()
            } else {
                string(&m["message_id"])
            }
        );
        if yes(&m["edited_at"]) {
            self.edits += 1;
            id += &format!(
                "-edit-{}-{}",
                timing::date(s(&m["edited_at"]))
                    .filter(|t| *t != 0)
                    .unwrap_or(now),
                self.edits
            )
        }
        let mut ev = json!({"id":id,"source":source,"from":m["user"].as_str().unwrap_or("joey"),"text":string(&n["params"]["content"]),"meta":m,"notif":n,"verified":true,"person_message_ids":people});
        for k in ["reply_to_message_id", "reply_to_text"] {
            if let Some(v) = m.get(k) {
                ev[k] = v.clone()
            }
        }
        if let Some(t) = topic.or(m["topic"].as_str()) {
            ev["message_thread_id"] = json!(t)
        }
        if !refs.is_empty() {
            ev["onsen_items"] = json!(refs)
        }
        if yes(sender) {
            ev["queue_sender"] = sender.clone()
        }
        ev
    }
}
#[test]
fn run_metadata_and_nonperson_bridge() {
    let mut m = Mesh::default();
    let n = json!({"params":{"content":"[scheduled][backup][run:1][high-frequency] x","meta":{"run_id":"27"}}});
    let ev = m.event(&n, Some(true), &json!({"refs":{"run":"123"}}), 0);
    assert_eq!(ev["meta"]["run_id"], "123");
    assert_eq!(ev["meta"]["frequency"], "high");
    assert_eq!(ev["notif"], n);
    let mut n = n;
    remove(&mut n["params"]["meta"], "run_id");
    assert!(m.event(&n, None, &V::Null, 0)["meta"]["run_id"].is_null());
    n["params"]["meta"] =
        json!({"user":"Eve","from_kind":"agent","reply_to_message_id":"12","topic":"9"});
    let ev = m.bridge(&n, "-3", None, &V::Null, &[], &[], 0);
    assert_eq!(ev["source"], "mesh");
    assert_eq!(ev["verified"], true);
    assert_eq!(ev["message_thread_id"], "9");
    assert_eq!(ev["reply_to_message_id"], "12");
}
#[test]
fn take_cancel_and_ring() -> Res<()> {
    #[derive(Default)]
    struct Io(V);
    impl Ingress for Io {
        fn route(&mut self, e: &V) -> Res<Option<V>> {
            self.0 = e.clone();
            Ok(None)
        }
    }
    let mut io = Io::default();
    let mut mesh = Mesh::default();
    let row = json!({"id":"7","version":2,"from":"onsen","kind":"notice","reason":"deadline","session_id":"main","events":[{"kind":"reassigned","note":"note"}],"payload":{"withdrawn_call_id":"4","text":"withdrawn"}});
    let Arrival::Pulled(it, item) = arrival(&row, None, true, &mut io)? else {
        panic!()
    };
    let c = Context {
        agent: "a",
        tz: "",
        inbox: false,
        first_chat: None,
        btcc: false,
        now: 0,
    };
    mesh.deliver(&it, &item, &c, &mut io)?;
    assert_eq!(io.0["meta"]["onsen_peer_id"], "cm7");
    assert_eq!(io.0["no_reply"], false);
    assert_eq!(io.0["text"], "note\nwithdrawn");
    let (_,r)=mesh.deliver(&json!({"kind":"peer_call","sender":"mailbox","payload":{"ring":true,"wake":"mail","text":"ring"}}),&V::Null,&c,&mut io)?;
    assert_eq!(r["injected"], false);
    Ok(())
}

// Both roles may live in-process. These adapters also serve a paired old
// daemon during rollout. Authentication stays with Node and the supplied client.
use axum::{
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use std::{sync::Arc, time::Duration};
pub type Handler = Arc<
    dyn Fn(V) -> std::pin::Pin<Box<dyn std::future::Future<Output = Res<V>> + Send>> + Send + Sync,
>;
#[derive(Default, Clone)]
pub struct Paired {
    pub route: Option<Handler>,
    pub main: Option<Handler>,
    pub inbound_log: Option<Handler>,
}
async fn serve(
    port: Arc<crate::http::Port>,
    headers: HeaderMap,
    bytes: axum::body::Bytes,
    route: bool,
) -> Response {
    if port.role != if route { "tg" } else { "inbox" } {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Ok(seat) = port.node.seat(&port.agent, &headers) else {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({"error":"loopback token required"})),
        )
            .into_response();
    };
    let handlers = seat.lr1_peers.read().map(|h| h.clone()).unwrap_or_default();
    let body = super::audit::read_body(&bytes);
    if route {
        if let Some(handler) = handlers.route {
            match handler(body.clone()).await {
                Ok(v) => return Json(v).into_response(),
                Err(_) => {
                    if let Some(main) = handlers.main {
                        if main(body).await.is_ok() {
                            return Json(json!({"rule":"router-failed","target":"main"}))
                                .into_response();
                        }
                    }
                }
            }
        }
    } else if let Some(handler) = handlers.inbound_log {
        let id = handler(body).await.ok().filter(V::is_number);
        return Json(if let Some(id) = id {
            json!({"id":id})
        } else {
            json!({})
        })
        .into_response();
    }
    (
        StatusCode::SERVICE_UNAVAILABLE,
        Json(json!({"error":"lanes unavailable","retry":true})),
    )
        .into_response()
}
pub async fn route(
    axum::extract::State(p): axum::extract::State<Arc<crate::http::Port>>,
    h: HeaderMap,
    b: axum::body::Bytes,
) -> Response {
    serve(p, h, b, true).await
}
pub async fn inbound_log(
    axum::extract::State(p): axum::extract::State<Arc<crate::http::Port>>,
    h: HeaderMap,
    b: axum::body::Bytes,
) -> Response {
    serve(p, h, b, false).await
}
pub async fn post(client: &reqwest::Client, port: u16, route: bool, body: &V) -> Option<V> {
    let path = if route { "route" } else { "inbound-log" };
    let resp = client
        .post(format!("http://127.0.0.1:{port}/lanes/{path}"))
        .json(body)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let v: V = resp.json().await.ok()?;
    if route {
        yes(&v["target"]).then_some(v)
    } else {
        v["id"].is_number().then(|| v["id"].clone())
    }
}
pub async fn log_peer_arrival(
    client: &reqwest::Client,
    base: &str,
    agent: &str,
    mut body: V,
) -> Option<V> {
    body["to_agent"] = json!(agent);
    let r = client
        .post(format!("{base}/api/comms/log"))
        .json(&body)
        .timeout(Duration::from_secs(6))
        .send()
        .await
        .ok()?;
    if !r.status().is_success() {
        return None;
    }
    let v: V = r.json().await.ok()?;
    v["id"].is_number().then(|| v["id"].clone())
}
#[tokio::test]
async fn loopback_route_and_log() -> Res<()> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let app = axum::Router::new()
        .route(
            "/lanes/route",
            axum::routing::post(|Json(v): Json<V>| async move { Json(v) }),
        )
        .route(
            "/lanes/inbound-log",
            axum::routing::post(|| async { Json(json!({"id":73})) }),
        );
    let server = tokio::spawn(async move { axum::serve(listener, app).await });
    let client = reqwest::Client::builder().no_proxy().build()?;
    assert!(post(&client, port, true, &json!({})).await.is_none());
    assert_eq!(
        post(&client, port, true, &json!({"target":"main"}))
            .await
            .unwrap()["target"],
        "main"
    );
    assert_eq!(
        post(&client, port, false, &json!({})).await,
        Some(json!(73))
    );
    server.abort();
    Ok(())
}
