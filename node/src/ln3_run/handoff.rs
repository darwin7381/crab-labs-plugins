//! A59–61. The journal owns the single handOver transition. Item-backed
//! transfers return through Onsen. Only corrections get a pending local copy.
use super::*;
use attention::{can_wait, Frame};
pub fn hid() -> String {
    format!("ho-{}", crate::onsen::hex(3))
}
pub fn id_of(o: &V) -> String {
    text(or(&o["handoff"], &o["id"]))
}
pub fn preview(x: &str, max: usize, id: &str) -> String {
    if units(x) <= max {
        return x.into();
    }
    let mut head = cut(x, max);
    let ends = re(r"[。！？；]|[.!?;](?=\s)|\n").all(cut(x, max + 1));
    if let Some(end) = ends
        .iter()
        .rev()
        .find(|m| m.end <= head.len() && units(&head[..m.end]) * 5 >= max * 4)
    {
        head = &head[..end.end]
    } else {
        for m in re(r"[+\-−]?\p{Sc}?[.．]?\p{N}+(?:[.,，．:/_]\p{N}+)*(?:[eE][+\-]?\p{N}+)?[%％]?|[\p{Latin}\p{M}_]+").all(x){
       if m.start>=head.len(){break}if m.end>head.len(){head=&head[..m.start];break}
    }
    }
    format!(
        "{head}〔後面還有 {} 字〕…（全文：message({})）",
        x[head.len()..].chars().count(),
        peer::message_arg(id)
    )
}
pub fn join(x: &str, y: &str) -> String {
    [x, y]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}
pub fn sim(t: i64) -> String {
    iso(t + 28800000)[..16].replace('T', " ")
}
pub fn self_item(session: &V, x: String, due: &V, refs: &[V]) -> V {
    json!({"kind":"self","session_id":session,"body":{"format":"markdown","text":x},"refs":refs,"not_before":due,"deadline":null,"expires_at":null})
}
pub fn meta(h: &str) -> V {
    json!({"chat_id":"lanes","user":"lanes","user_id":"lanes","via":"lanes","kind":"handoff","handoff":h})
}
pub fn deferred(e: &V) -> Option<&V> {
    list(&e["obligations"]).iter().find(|o| {
        o["kind"] == "main" && o["state"] == "open" && yes(&o["defer"]) && !yes(&o["woke"])
    })
}
pub fn woken(e: &V) -> Option<&V> {
    list(&e["obligations"])
        .iter()
        .find(|o| o["kind"] == "main" && o["state"] == "open" && yes(&o["item"]))
}
impl Agent {
    pub fn joey_words(&self, e: &V, max: usize) -> String {
        let tg = &e["tg"];
        if tg.is_null() || !yes(&e["text"]) {
            return String::new();
        }
        let mut topic = String::new();
        if !tg["topic"].is_null() {
            let name = self.local("topicName", tg["topic"].clone());
            topic = format!("話題 #{}", text(&tg["topic"]));
            if yes(&name) {
                topic += &format!("「{}」", text(&name))
            }
            topic += "，";
        }
        format!(
            "〔Joey 原話｜分流器收到的原文，不是車道的轉述〕{topic}message_id {}：「{}」",
            text(or(&tg["message_id"], &json!("-"))),
            cut(s(&e["text"]), max)
        )
    }
    pub fn content(&self, id: &V, h: &str, x: &str, copy: bool) -> String {
        let runs = list(&self.event(id)["obligations"])
            .iter()
            .filter(|o| o["kind"] == "receipt" && o["state"] == "handed" && yes(&o["run_id"]))
            .map(|o| text(&o["run_id"]))
            .collect::<Vec<_>>();
        let owes = if runs.is_empty() {
            String::new()
        } else {
            format!("\n（排程 run {} 的回執也交給你了：做完用 ~/.claude/tools/btcc-receipt complete {} 回執；車道不會替這一輪回執。）",runs.join("、"),if runs.len()==1{&runs[0]}else{"<run>"})
        };
        let duty = if copy {
            "這是本機更正的同步副本。若已回報這則更正，請勿重複回報。否則處理完由你回報 Joey 一次。"
        } else {
            "這件事交給你了：處理完由你回報 Joey 一次。"
        };
        format!("〔交給主線｜{h}〕{x}\n（{duty}）{owes}")
    }
    pub fn receipted(&self, r: &V) -> bool {
        r["kind"] == "schedule"
            && yes(&self.local("claims.hasScheduleReceipt", r["onsen_item_id"].clone()))
    }
    pub fn owns(&self, r: &V) -> bool {
        yes(&self.local("claims.owns", r["onsen_item_id"].clone()))
    }
    fn enqueue_hand(&self, id: &V, h: &str, x: String, carry: &V, pending: bool) -> V {
        let (kind, params) = if yes(carry) {
            (
                "carry",
                mix(
                    carry.clone(),
                    json!({"content":preview(s(&carry["content"]),3800,h)}),
                ),
            )
        } else {
            ("handoff", json!({"content":x,"meta":meta(h)}))
        };
        let mut fields = json!({"handoff":h});
        if pending {
            fields["pending_correction"] = json!(true)
        }
        self.local("main.enqueue",json!([kind,{"method":"notifications/claude/channel","params":params},{"event":id,"fields":fields}]))
    }
    fn record_wake(&self, f: &Frame, id: &V, reason: String, quiet: bool) {
        let dn = self.local("main.deliveryNow", V::Null);
        let (state, tail) = if quiet {
            ("no_wake", String::new())
        } else if dn == "offer" {
            ("wake", "M1 offers it".into())
        } else {
            (
                "no_wake",
                format!("main {}, pulled or offered when it is idle", text(&dn)),
            )
        };
        let line = json!({"id":id,"state":state,"reason":reason+&tail});
        self.local("journal.wake", line.clone());
        self.tap_wake(&line, Some(f))
    }
    pub fn answer_due(&self) -> i64 {
        self.now() + self.conf.lanes_handoff_reply_min.unwrap_or(30) * 60000
    }
    pub fn can_write(&self) -> bool {
        self.member.is_some() || yes(&self.local("itemWriter.available", V::Null))
    }
}
impl Run<'_> {
    fn hand_log(&self, h: &str, x: &str, extra: V) {
        self.local("ledger",json!({"lane":self.lane["id"].as_str().unwrap_or("router"),"thread":self.lane["thread"],"event":self.id(),"kind":"escalation","text":format!("〔{h}〕{x}"),"refs":mix(json!({"handoff":h}),extra),"detail":self.lane["transcript"]}));
    }
    pub(super) fn hand_logo(&self, name: &str, h: &str, extra: V) {
        let mut data = json!({"lane":self.lane["id"].as_str().unwrap_or("router"),"thread":self.lane["thread"],"event":self.id(),"handoff":h,"main_phase":self.local("main.mainPhase",V::Null)});
        if name == "lane.escalate" {
            data["class"] = self.tok["cls"].clone();
            data["to"] = json!("main")
        }
        self.logos(name, mix(data, extra));
    }
    /// w contains the optional cls, carry, attention, appendix, request, card,
    /// defer, woke, answerDue and row fields from handToMain.
    pub fn hand_to_main(&self, f: &mut Frame, x: &str, h: &str, w: &V) -> String {
        let id = self.id();
        let e = self.event(id);
        let refs = list(&e["onsen_items"]);
        if !refs.is_empty() && !refs.iter().any(|r| self.owns(r) && !self.receipted(r)) {
            return h.into();
        }
        let appendix = join(s(&w["appendix"]), &self.joey_words(&e, usize::MAX));
        let full = join(x, &appendix);
        let body = if !appendix.is_empty() && units(&appendix) < 3600 {
            join(&preview(x, 3799 - units(&appendix), h), &appendix)
        } else {
            preview(&full, 3800, h)
        };
        let carry = &w["carry"];
        let stored = join(&full, s(&carry["content"]));
        let defer = yes(&w["defer"]);
        let att = &w["attention"];
        let mut args = json!({"handoff":h,"by":self.lane["id"].as_str().unwrap_or("router"),"what":preview(&full,600,h),"answer_due":w["answerDue"].as_i64().unwrap_or_else(||self.answer_due())});
        copy(
            &mut args,
            w,
            &["cls", "request", "defer", "card", "attention"],
        );
        if !defer {
            args["due_at"] = json!(self.handoff_due(att))
        }
        let ob = self.local("events.handOver", json!([id, args]));
        if ob.is_null() {
            tracing::error!("lanes: hand-over of {}: the event has no record (the router records every event); nothing handed",text(id));
            return h.into();
        }
        if ob["id"] != h {
            return id_of(&ob);
        }
        if w["row"] != false || units(&stored) > 600 {
            let mut extra = json!({});
            copy(&mut extra, w, &["defer", "woke"]);
            if yes(&w["cls"]) {
                extra["class"] = w["cls"].clone()
            }
            self.hand_log(h, &stored, extra);
        }
        if !refs.is_empty() {
            let note = if yes(&w["request"]) {
                self.content(id, h, &body, false)
            } else if yes(&self.lane["close_requested"]) {
                "分身被關掉".into()
            } else {
                body.clone()
            };
            let n = self.local("claims.report", json!([refs,"reassigned",{"note":note}]));
            if !defer && num(&n) > 0 {
                f.reassigned = true
            }
        }
        if defer {
            self.record_wake(f,id,format!("owed to the main ({h}), but it can wait: it waits in the main's mailbox, rides the main's next digest and wakes it alone when it is due"),true);
            self.hand_logo("lane.handoff", h, json!({"defer":true}));
            return h.into();
        }
        let mut patch = json!({});
        if refs.is_empty() {
            patch["item"] =
                self.enqueue_hand(id, h, self.content(id, h, &body, false), carry, false)
        }
        if yes(&w["woke"]) {
            patch["woke"] = w["woke"].clone();
            patch["woke_at"] = json!(self.stamp())
        }
        self.set(id, &json!(h), patch);
        if can_wait(att, self.now()) {
            self.record_wake(
                f,
                id,
                format!("handoff {h} can wait for Stop or an idle batch"),
                true,
            )
        } else {
            self.record_wake(f, id, format!("owed to the main ({h}): "), false)
        }
        self.hand_logo("lane.handoff", h, json!({}));
        h.into()
    }
    pub fn wake_deferred(
        &self,
        f: &mut Frame,
        cause: &str,
        x: &str,
        carry: &V,
        att: &V,
    ) -> Result<Option<String>, String> {
        let id = self.id();
        let e = self.event(id);
        let Some(o) = deferred(&e) else {
            return Ok(None);
        };
        let h = id_of(o);
        if !e["onsen_items"].is_null() {
            if yes(att) && yes(self.lane) {
                return self.add_to_main(f, o, x, &V::Null, att).map(Some);
            }
            return Ok(Some(h));
        }
        if yes(att) {
            self.set(id, &o["id"], json!({"attention":att}))
        }
        let full = if yes(carry) {
            x.into()
        } else {
            join(x, &self.joey_words(&e, usize::MAX))
        };
        let body = preview(&full, 3800, &h);
        self.hand_log(
            &h,
            &join(&full, s(&carry["content"])),
            json!({"woke":cause}),
        );
        let item = self.enqueue_hand(id, &h, self.content(id, &h, &body, false), carry, false);
        let mut patch =
            json!({"item":item,"woke":cause,"woke_at":self.stamp(),"due_at":self.handoff_due(att)});
        if cause == "urgent" {
            patch["what"] = json!(preview(&full, 600, &h))
        }
        self.set(id, &o["id"], patch);
        self.record_wake(
            f,
            id,
            format!(
                "{}: the main is woken for {h}: ",
                if cause == "due" {
                    "due soon"
                } else {
                    "cannot wait after all"
                }
            ),
            false,
        );
        self.hand_logo("lane.handoff", &h, json!({"woke":cause}));
        Ok(Some(h))
    }
    pub fn add_to_main(&self, f: &mut Frame, o: &V, x: &str, carry: &V, att: &V) -> Answer {
        let id = self.id();
        let h = id_of(o);
        let body = preview(x, 3800, &h);
        let e = self.event(id);
        let refs = list(&e["onsen_items"]);
        let remote = !refs.is_empty();
        if remote && !yes(att) {
            return Ok(h);
        }
        let content = self.content(id, &h, &body, false);
        if yes(att) && (remote || !yes(&o["card"])) {
            if remote && !self.can_write() {
                return Err(
                    "handoff_main: no Onsen Item writer is available for the correction".into(),
                );
            }
            let key = json!(format!("handoff-correction:{h}:{}", crate::onsen::uuid()));
            self.local("events.open",json!([key,{"class":"followup","owner":"main","from":self.lane["id"],"text":x,"fields":{"correction_of":id},"obligations":[{"kind":"main","level":"handed","owner":"main","handoff":h,"attention":att,"what":preview(x,600,&h),"due_at":self.handoff_due(att)},{"kind":"joey","level":"line","state":"handed","owner":"main"}]}]));
            let item = self.enqueue_hand(&key, &h, content, &V::Null, remote);
            self.set(&key, &json!({"kind":"main"}), json!({"item":item}));
            if remote {
                self.local(
                    "events.push",
                    json!([id,"handoff_updates",{"key":key,"attention":att,"hid":h}]),
                );
                let refs = refs
                    .iter()
                    .map(|r| json!({"kind":"item","value":r["onsen_item_id"]}))
                    .collect::<Vec<_>>();
                f.write = Some(
                    json!({"key":key,"item":self_item(&json!("main"),self.content(id,&h,&body,true),&V::Null,&refs)}),
                );
            }
        } else {
            if yes(att) {
                self.set(id, &o["id"], json!({"attention":att}))
            }
            let item = self.enqueue_hand(id, &h, content, carry, false);
            if yes(&o["item"]) && self.local("msg", o["item"].clone())["state"] == "queued" {
                self.add(id,json!({"kind":"main","level":"handed","owner":"main","handoff":h,"item":o["item"],"card":o["card"]}))
            }
            self.set(id, &o["id"], json!({"item":item}))
        }
        let extra = json!({"woke":"urgent","added":true});
        self.hand_log(&h, &join(x, s(&carry["content"])), extra.clone());
        self.record_wake(
            f,
            id,
            format!("more for {h} ({}): ", text(&self.lane["id"])),
            false,
        );
        self.hand_logo("lane.handoff", &h, extra);
        Ok(h)
    }
    pub async fn interim(&self, h: &str, due: Option<i64>) -> Option<(String, String)> {
        let ev = self.bound.first()?;
        let e = self.event(self.id());
        let answer = list(&e["obligations"]).iter().find(|o| {
            o["kind"] == "peer"
                && o["level"] == "answer"
                && o["state"] == "handed"
                && o["owner"].as_str().unwrap_or("lane") == "lane"
        })?;
        let from = s(&answer["to"]);
        let tid = &self.lane["thread"];
        let mut th = self.local("thread", tid.clone());
        let (hop, _) = self.hop(&th, false).ok()?;
        let due = due.unwrap_or_else(|| self.answer_due());
        let wall = yes(&self.local("main.wallDelivery", V::Null)["active"]);
        let status = if !wall {
            format!("主線會在 {} 前直接回你。", sim(due))
        } else if yes(&self.local("quotaTextAllowed", json!(from))) {
            "主線目前受用量或帳號限制，恢復後才能處理。".into()
        } else {
            "主線現在收不到東西，能收了才會處理。".into()
        };
        let mut x = format!("這件事已經交給 {} 的主線。{status}", self.conf.name);
        let focus = self.local("focusText", V::Null);
        if yes(&focus) {
            x += &format!(
                "主線目前的焦點卡：「{}」",
                cut(&re(r"\s+").replace(s(&focus), " "), 300)
            )
        }
        if th.is_object() {
            th["last"] = json!(self.stamp());
            if !yes(&th["peer"]) {
                th["peer"] = json!(from)
            }
            self.local("thread.patch", th.clone());
        }
        let mut b = json!({"to":from,"text":x,"reply_to":ev["btcc_msg_id"],"no_reply":true,"urgency":"silent","thread":tid,"hop":hop,"lane":self.lane["id"],"owner":"主線"});
        let call = self.call_answered(from, &ev["id"]);
        if yes(&call["id"]) {
            b["call"] = call["id"].clone()
        }
        let r = self.mesh(b).await;
        self.advance(&mut th, hop, &r);
        let mid = &r["msgId"];
        let ok = r["delivered"] == true;
        if !mid.is_null() {
            self.local("rememberOutbound",json!([mid,null,{"owner":self.lane["id"],"thread":tid,"cls":self.tok["cls"],"peer":from.to_lowercase(),"awaiting":false}]));
        }
        let mut patch = json!({"state":"open","owner":"main","due_at":due,"handoff":h,"what":cut(s(&ev["text"]),160)});
        if yes(&ev["btcc_msg_id"]) {
            patch["req"] = json!(text(&ev["btcc_msg_id"]))
        }
        if !mid.is_null() {
            patch["sent"] = json!(text(mid))
        }
        self.local(
            "events.set",
            json!([self.id(),answer["id"],patch,{"tool":"router"}]),
        );
        if ok {
            self.local("events.add",json!([self.id(),{"kind":"peer","level":"interim","to":from,"owner":"router","state":"met","by":"router","ref":text(mid)},{"tool":"router"}]));
        }
        self.local("ledger",json!({"lane":"router","thread":tid,"event":self.id(),"kind":"action","text":format!("交接通知 → {from}（{}）：{x}",if ok{"已送出"}else{"沒送出"}),"refs":{"from":"handoff-interim","handoff":h,"obligation":answer["id"],"delivered":ok,"btcc_msg_id":mid}}));
        self.save();
        if !ok {
            return None;
        }
        let receipt = if wall && !yes(&self.local("quotaTextAllowed", json!(self.conf.name))) {
            format!("The router told {from} about the handoff.")
        } else {
            format!("The router told {from}: \"{x}\"")
        };
        Some((from.into(), join(&receipt, &self.hop_warning(hop, mid))))
    }
}
