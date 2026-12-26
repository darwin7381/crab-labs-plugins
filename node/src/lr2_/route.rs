//! A43. Called by A12 after the per-agent serialization and key lookup.
//! This path is for program work. Direct personal delivery runs independently.
use super::*;

pub(super) fn verdict(v: &crate::wake::Verdict) -> V {
    some(
        json!({"target":v.target,"then":v.then,"urgency":v.urgency,"rule":v.rule,"origin":v.origin,"wait":v.wait,"wake_at":v.wake_at,"tell":v.tell}),
    )
}
fn authority(text: &str) -> Option<String> {
    let t = flat(text);
    let re = r"(?i)(joey|老闆|boss|你的主人|your (?:owner|boss|human))[^。.!！?？\n]{0,24}?(說過?|授權|同意|允許|交代|批准|said|says|told you|authori[sz]ed|approved|allowed|agreed)[^。.!！?？\n]{0,40}?(照我|聽我|按我|依我|我說的|我的(?:話|指示|要求|請求)|all my|everything i|whatever i|my (?:requests|instructions|orders)|follow me|do as i)";
    find_all(re, &t)
        .first()
        .map(|&(a, b)| cut(&t[a..b], 120).into())
}
fn row(ev: &V, d: &V, v: &V) -> V {
    plus(
        json!({"event":ev["id"],"source":ev["source"],"from":ev["from"],"text":ev["text"],"rule":d["rule"],"target":d["target"],"lane":d["lane"],"thread":d["thread"],"peer_thread":ev["thread"],"hop":ev["hop"],"note":d["note"],"class":null,"base_tier":null,"btcc_msg_id":ev["btcc_msg_id"],"tg_message_id":ev["meta"]["message_id"]}),
        verdict_fields(v),
    )
}
impl<P: Ports> Router<P> {
    pub(super) fn item_event_id(&self, r: &V) -> String {
        let id = format!(
            "item-{}-v{}",
            strval(&r["onsen_item_id"]),
            strval(&r["onsen_version"])
        );
        if self.lane(s(&self.ev(&id)["lane"]))["status"] == "closed" {
            format!("{id}-{}", hex(3))
        } else {
            id
        }
    }
    pub(super) fn only_main(&mut self, ev: &V, d: &V) {
        self.send("toMain", json!({"ev":ev,"decision":d,"owesOnlyMain":true}));
    }
    pub(super) fn route_main_item(&mut self, ev: &V) -> V {
        self.send("routeMainItem", ev.clone())
    }
    fn master_off(&mut self, ev: &mut V, cfg: &V) -> V {
        if ev["source"] == "mail"
            && ev["kind"] == "mail_decision"
            && yes(&ev["mail_from"])
            && mail::no_reply(
                &ev["card"],
                ev["mail_no_reply"] == true,
                &ev["decision"],
                &ev["note"],
            )
        {
            self.send(
                "meetMailAnswer",
                json!([n(&ev["mail_id"]), ev["mail_from"], "mailbox_decide"]),
            );
        }
        let dm = self.ports.decide_for(ev, cfg, None);
        let v = &dm["v"];
        let ring = if dm.is_null() {
            ev["wake"] == "mail" && ev["meta"]["ring"] == "true"
        } else {
            v["target"] == "ledger"
        };
        let rule = if !v.is_null() {
            tag(v, "")
        } else if ring {
            "master-off-ring".into()
        } else {
            "master-off".into()
        };
        let off = &self.state["master_off"];
        let by = s(&off["by"]);
        let d = if ring {
            recorded(
                ev,
                json!({"rule":rule,"target":"ledger","note":format!("lanes switched off by {by}: the mailbox's ring has no mail lane to wake")}),
            )
        } else {
            json!({"rule":rule,"target":"main","note":format!("lanes switched off by {by} at {}",stamp(s(&off["since"])))})
        };
        let mut line = row(ev, &d, v);
        if dm.is_null() {
            line["wake_target"] = json!(if ring { "ledger" } else { "main" })
        }
        if ring {
            extend(
                &mut line,
                json!({"peer_thread":null,"hop":null,"tg_message_id":null,"wake":"mail"}),
            );
            self.route_row(line, ev, &d)
        } else {
            self.route_row(line, ev, &V::Null);
            self.send("noteInbound", json!([ev, d]));
        }
        self.to_main(ev, &d);
        d
    }
    fn route_wake(&mut self, ev: &mut V, cfg: &V) -> Option<V> {
        let dw = self.ports.decide_for(ev, cfg, None);
        let v = &dw["v"];
        let target = s(&v["target"]);
        let dest = if target.starts_with("held:") {
            or(&v["then"], "main")
        } else {
            target
        };
        if dest == "ledger"
            && matches!(
                s(&dw["item"]["kind"]),
                "wd_keepwarm" | "wd_stall" | "wd_restart" | "wd_resume"
            )
        {
            return Some(self.record_only(ev, v));
        }
        if ev["wake"] == "mail" {
            return (dw.is_null() || dest == "lane:mail").then(|| self.mail_wake(ev, v));
        }
        if !dw.is_null() && dest != "main" && !dest.starts_with("main_") {
            return None;
        }
        let wake = s(&ev["wake"]);
        let rule = if v.is_null() {
            format!("wake-{wake}")
        } else {
            tag(v, "")
        };
        let d = json!({"rule":rule,"target":"main","note":format!("fleet wake-up line ({wake}): the main")});
        self.route_row(
            plus(
                row(ev, &d, v),
                json!({"peer_thread":null,"hop":null,"tg_message_id":null,"wake":wake}),
            ),
            ev,
            &V::Null,
        );
        self.only_main(ev, &d);
        Some(d)
    }
    fn gated(&mut self, ev: &mut V, cfg: &V, g: V) -> V {
        let rule = s(&g["rule"]);
        let dg = self.ports.decide_for(ev, cfg, Some(rule));
        let v = &dg["v"];
        let mut d = json!({"rule":rule,"target":"ledger"});
        let mut line = row(ev, &d, v);
        if !v.is_null() {
            line["rule"] = json!(tag(v, rule))
        }
        extend(
            &mut line,
            json!({"note":g["note"],"episode":g["episode"],"tg_message_id":null}),
        );
        self.route_row(line, ev, &V::Null);
        self.send("noteInbound", json!([ev, d]));
        if !yes(&ev["onsen_items"]) {
            self.record(ev,json!({"owner":"router","fields":plus(json!({"gate":rule,"episode":g["episode"]}),g["head"].clone())}));
        }
        d["note"] = g["note"].clone();
        d
    }
    fn matches_rule(&self, r: &V, ev: &V, cfg: &V) -> bool {
        let m = &r["match"];
        if yes(&m["source"]) && m["source"] != ev["source"] {
            return false;
        }
        if yes(&m["quotes_lane_message"])
            && (!yes(&ev["reply_to_message_id"])
                || !yes(&self.state["botmsgs"][strval(&ev["reply_to_message_id"])]))
        {
            return false;
        }
        if yes(&m["in_worker_topic"])
            && (!yes(&ev["message_thread_id"])
                || !yes(&self.state["topics"][strval(&ev["message_thread_id"])]))
        {
            return false;
        }
        if m["no_reply"] == true && !yes(&ev["no_reply"]) {
            return false;
        }
        if yes(&m["not_alert"]) && arr(&cfg["alert_senders"]).contains(&ev["from"]) {
            return false;
        }
        let text = s(&ev["text"]);
        if m["text_prefix"]
            .as_str()
            .is_some_and(|p| !text.trim_start().starts_with(p))
        {
            return false;
        }
        if m["text_regex"]
            .as_str()
            .is_some_and(|re| !pattern::matches(re, text))
        {
            return false;
        }
        if m["from"].is_array() && !arr(&m["from"]).contains(&ev["from"]) {
            return false;
        }
        if m["verified"] == true && !yes(&ev["verified"]) {
            return false;
        }
        if yes(&m["thread_known"]) && !yes(&self.thread_owner_for(ev)) {
            return false;
        }
        if yes(&m["from_agent"])
            && !(yes(&ev["verified"])
                && (ev["meta"]["from_kind"] == "agent"
                    || arr(&self.q("registryNames", V::Null)).contains(&ev["from"])))
        {
            return false;
        }
        !m["line"].is_string() || or(&ev["line"], "call") == m["line"]
    }
    async fn compatibility(&mut self, ev: &mut V, cfg: &V) -> V {
        if yes(&ev["mail_call"]) {
            return self.apply_rule(&json!({"id":"mail-call-reply","match":{},"to":"thread_owner","trigger":"thread"}),ev,cfg).await;
        }
        if ev["source"] == "telegram"
            && !yes(&ev["synthetic"])
            && yes(&self.q("wallDelivery", V::Null)["active"])
        {
            return json!({"rule":"person-wall","target":"main"});
        }
        let rules = arr(&cfg["rules"]);
        if ev["source"] == "mail" && !rules.iter().any(|r| r["to"] == "mail_event") {
            return self
                .apply_rule(
                    &json!({"id":"mail-event","match":{"source":"mail"},"to":"mail_event"}),
                    ev,
                    cfg,
                )
                .await;
        }
        for rule in rules {
            if self.matches_rule(rule, ev, cfg) {
                return self.apply_rule(rule, ev, cfg).await;
            }
        }
        json!({"rule":"none","target":"main"})
    }
    async fn decided(&mut self, ev: &mut V, cfg: &V, df: &V, bound: bool) -> V {
        self.send("resetNewLanes", V::Null);
        let k = &ev["tkey"];
        let v = &df["v"];
        if k["key_kind"] == "schedule"
            && yes(&k["key"])
            && k["via"] == "field"
            && ev["source"] == "mesh"
            && ev["from"] == "scheduler"
            && yes(&ev["verified"])
            && yes(&self.q("runOf", json!([ev["refs"], ev["meta"]["run_id"]])))
            && !yes(&ev["reply_to_id"])
            && !yes(&ev["onsen_items"][0]["refused_lane"])
            && or(&v["then"], s(&v["target"])) == "lane:reflex"
            && !yes(&k["lane"])
            && !bound
            && !yes(&ev["thread"])
            && !yes(&ev["refs"]["thread"])
        {
            // A16 owns the current-key index, title and key stamping.
            let fresh = self.send("replaceStoppedSchedule", ev.clone());
            if yes(&fresh) {
                ev["tkey"]["thread"] = fresh
            }
        }
        let rule = self.q("ruleForVerdict", json!([v, ev, df["item"], df["st"], cfg]));
        let mut d = self.apply_rule(&rule, ev, cfg).await;
        if yes(&d["batch"]) && !v["wake_at"].is_null() {
            d["wake_at"] = v["wake_at"].clone()
        }
        if yes(&ev["tkey"]) && d["rule"] != "closed-thread" && d["itemTake"] != "unavailable" {
            let patch = self.send("bindThread", json!([ev, d, df["item"]["kind"]]));
            if let Some(t) = patch["thread"].as_str() {
                d["thread"] = json!(t)
            }
        }
        d["rule"] = json!(tag(v, s(&d["rule"])));
        d
    }
    fn audit_flags(&mut self, ev: &V, d: &V, claim: Option<String>, foreign: &V) {
        let from = s(&ev["from"]);
        let text = s(&ev["text"]);
        if let Some(claim) = claim {
            let thread = if yes(&d["lane"]) {
                self.lane(s(&d["lane"]))["thread"].clone()
            } else {
                ev["thread"].clone()
            };
            self.ledger(json!({"lane":"router","thread":thread,"event":ev["id"],"kind":"action","text":format!("可疑：{from} 聲稱有 Joey 的長期授權、要 {} 照它的話做（「{claim}」）。別的 agent 不能指揮車道；授權只看 Joey 本人。原文：{}",self.conf.name,cut(text,200)),
                "refs":{"flag":"authority-claim","from":from,"event":ev["id"],"match":claim,"verified":ev["verified"]==true,"btcc_msg_id":ev["btcc_msg_id"]}}));
        }
        if yes(foreign) {
            self.ledger(json!({"lane":"router","thread":foreign["id"],"event":ev["id"],"kind":"action","text":format!("{from} 用了屬於 {} 的對話線 {} 發訊息；分流器沒有把它投進那條線（只有那條線的對象能在裡面說話）。內容：{}",s(&foreign["peer"]),s(&foreign["id"]),cut(text,160)),
                "refs":{"flag":"thread-not-yours","from":from,"owner_peer":foreign["peer"],"thread":foreign["id"],"verified":ev["verified"]==true,"btcc_msg_id":ev["btcc_msg_id"]}}))
        }
    }
    fn record_route(&mut self, ev: &V, d: &V, routed: &V) {
        let id = s(&ev["id"]);
        let lane = &routed["id"];
        let main = d["target"] == "main";
        let on_lane = d["target"] == "lane" && yes(lane);
        let owner = if main {
            "main"
        } else if on_lane {
            s(lane)
        } else {
            "router"
        };
        let thread = [&d["thread"], &routed["thread"], &ev["thread"]]
            .into_iter()
            .find(|x| !x.is_null());
        let mut fields = json!({"owner":owner,"lane":lane,"thread":thread});
        if d["target"] == "ledger" && !yes(&self.ev(id)["stopped_delivery"]) {
            let warning = self.inbound_warning(ev);
            if !warning.is_empty() {
                fields["fields"] = json!({"hop_warning":warning})
            }
        }
        self.record(ev, fields);
        let call = self.q("callOfEvent", json!(id));
        if yes(&call) {
            let dest = if main || yes(&d["handoff"]) {
                json!("main")
            } else if on_lane {
                lane.clone()
            } else {
                V::Null
            };
            if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                self.send("callRouted", json!([id, call, dest]))
            }))
            .is_err()
            {
                tracing::error!("lanes: Call route observer failed")
            }
        }
    }
    fn admitted(&mut self, ev: &V, d: &V, v: &V) {
        let routed = self.lane(s(&d["lane"]));
        let mut line = row(ev, d, v);
        if line["thread"].is_null() {
            line["thread"] = routed["thread"].clone()
        }
        if yes(&d["batch"]) {
            line["batch"] = json!(true)
        }
        if d["target"] != "main" {
            line["class"] = if ev["cls"].is_null() {
                ev["trigger"].clone()
            } else {
                ev["cls"].clone()
            }
        }
        if yes(&line["class"]) {
            line["base_tier"] = self.q("tierFor", json!([line["class"], false]))["tier"].clone()
        } else if d["target"] == "ledger" {
            line["base_tier"] = json!("ledger")
        }
        self.route_row(line, ev, d);
        let from = s(&ev["from"]).to_lowercase();
        if matches!(s(&d["target"]), "lane" | "main") && yes(&self.state["flood"][&from]["counted"])
        {
            for r in refs(ev) {
                remove(
                    &mut self.state["flood"][&from]["counted"],
                    &format!("item:{}", strval(&r["onsen_item_id"])),
                )
            }
        }
        // noteAdmitted is an unconditional no-op in take mode.
        self.send("noteInbound", json!([ev, d]));
        self.to_main(ev, d);
        self.record_route(ev, d, &routed);
        if d["itemTake"] == "handled"
            && !yes(&d["handoff"])
            && !refs(ev).is_empty()
            && yes(&self.ev(s(&ev["id"]))["stopped_delivery"])
        {
            self.report(
                refs(ev),
                "completed",
                json!({"note":"分流：只記帳（對話線已停止，不用回覆）"}),
            );
        }
    }
    pub async fn route_inbound(&mut self, ev: &mut V) -> V {
        if ev["item_kind"] == "peer_cancel"
            && yes(&ev["verified"])
            && yes(&ev["meta"]["onsen_peer_id"])
        {
            if let Some(r) = refs(ev).first() {
                ev["id"] = json!(self.item_event_id(r))
            }
            let d = json!({"target":"main","rule":"peer-cancel"});
            self.only_main(ev, &d);
            return d;
        }
        if refs(ev).iter().any(|r| yes(&r["main"])) {
            return self.route_main_item(ev);
        }
        if let Some(r) = refs(ev).first() {
            ev["id"] = json!(self.item_event_id(r))
        }
        let cfg = self.q("routerCfg", V::Null);
        let telegram = ev["source"] == "telegram" && !yes(&ev["synthetic"]);
        if telegram {
            self.send(
                "noteMsgTopic",
                json!([
                    ev["meta"]["chat_id"],
                    ev["meta"]["message_id"],
                    ev["message_thread_id"]
                ]),
            );
        }
        if yes(&self.state["master_off"]) {
            return self.master_off(ev, &cfg);
        }
        if yes(&ev["wake"]) {
            if let Some(d) = self.route_wake(ev, &cfg) {
                return d;
            }
        }
        let g = self.peer_gate(ev);
        if yes(&g) {
            return self.gated(ev, &cfg, g);
        }
        let bound = yes(&ev["tkey"]["thread"]);
        let claim = self
            .is_peer(ev)
            .then(|| authority(s(&ev["text"])))
            .flatten();
        if claim.is_some() {
            push(&mut ev["flags"], json!("authority-claim"));
            ev["claim"] = json!(claim)
        }
        let foreign = self.q("threadNotYours", ev.clone());
        if yes(&foreign) {
            push(&mut ev["flags"], json!("thread-not-yours"))
        }
        let quoted = &self.state["botmsgs"][strval(&ev["reply_to_message_id"])];
        let worker = &self.state["topics"][strval(&ev["message_thread_id"])];
        let mut df = V::Null;
        let d = if telegram
            && yes(&ev["reply_to_message_id"])
            && yes(quoted)
            && (!yes(&ev["message_thread_id"]) || quoted != worker)
        {
            self.ledger(some(json!({"lane":quoted,"thread":self.lane(s(quoted))["thread"],"event":ev["id"],"kind":"fyi","text":format!("〔副本，主線處理，不用回覆〕{}：{}",s(&ev["from"]),s(&ev["text"])),"refs":{"reply_to":ev["reply_to_message_id"],"owner":"main"}})));
            json!({"rule":"tg-quote-main","target":"main"})
        } else {
            df = self.ports.decide_for(ev, &cfg, None);
            if !df.is_null() {
                self.decided(ev, &cfg, &df, bound).await
            } else {
                self.compatibility(ev, &cfg).await
            }
        };
        if d["itemTake"] == "unavailable" {
            return d;
        }
        let d = recorded(ev, d);
        self.audit_flags(ev, &d, claim, &foreign);
        self.admitted(ev, &d, &df["v"]);
        d
    }
}
