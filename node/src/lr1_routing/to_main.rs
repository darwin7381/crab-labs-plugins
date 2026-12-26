//! A21–A22. Dispatch to the TG main, carrying duties across reassignments.
//! The author stream is pushed independently before any bookkeeping here.
use super::{
    decision::{ev_class, trigger, Inputs},
    journal::Select,
    main_queue::Duty,
    pattern::{find, replace},
    state::State,
    *,
};
const CHANNEL: &str = "notifications/claude/channel";
fn meta(kind: &str, no_reply: bool) -> V {
    let mut m =
        json!({"chat_id":"lanes","user":"lanes","user_id":"lanes","via":"lanes","kind":kind});
    if no_reply {
        m["no_reply"] = json!("true")
    }
    m
}
pub fn hop_warning(hop: &V, id: &V, limit: i64) -> String {
    if hop.as_i64() != Some(limit - 1) {
        return String::new();
    }
    let raw = string(id);
    let arg = if let Some(m) = find(r"^(?:mesh-)?([1-9]\d{0,17})\z", &raw) {
        if m.g(1)
            .parse::<i64>()
            .is_ok_and(|i| i <= 9_007_199_254_740_991)
        {
            m.g(1).to_string()
        } else {
            json!(raw).to_string()
        }
    } else {
        "id".into()
    };
    format!("〔對話線提醒｜下一則是這條線的最後一則。要繼續請另開新線（不帶 thread 或 reply_to），用 message({arg}) 引用前文。〕")
}
fn route_note(r: &V, d: &V, stop: &V) -> String {
    let rule = s(&d["rule"]);
    let stopped = yes(&d["batch"]) || s(&d["note"]).starts_with("already stopped");
    let reason = if yes(&r["main"]) && yes(stop) {
        if stop["why"] == "hop" {
            "已達轉手上限"
        } else {
            "已達對話上限"
        }
    } else if rule.ends_with("thread-gate") {
        "對話線已停止"
    } else if rule.ends_with("closed-thread") {
        if stopped {
            "對話線已停止"
        } else {
            "原車道已關閉"
        }
    } else if yes(&r["main"]) {
        "車道交回主線"
    } else if yes(&d["batch"]) {
        "隨下一批處理"
    } else {
        "由主線處理這段對話"
    };
    format!(
        "分流：已交主線{}（{reason}）",
        if yes(&d["batch"]) { "，併批" } else { "" }
    )
}
fn waiting(o: &V) -> bool {
    o["kind"] == "main" && o["state"] == "open" && yes(&o["handoff"]) && !yes(&o["item"])
}
impl State {
    pub fn to_main(&mut self, ev: &mut V, d: &V, only_main: bool, now: i64) -> Res<Option<String>> {
        if d["target"] != "main" || self.delivery.hooks.is_none() {
            return Ok(None);
        }
        let main = self.main_hooks()?;
        let id = string(&ev["id"]);
        if let Some(refs) = ev.get_mut("onsen_items").and_then(V::as_array_mut) {
            for r in refs
                .iter_mut()
                .filter(|r| matches!(s(&r["kind"]), "call" | "mail"))
            {
                let stop = if yes(&r["main"]) {
                    self.journal.get("event", &id)?.unwrap_or_default()["stop"].clone()
                } else {
                    V::Null
                };
                r["route_note"] = json!(route_note(r, d, &stop));
            }
        }
        let duty = json!({"kind":"main","level":"handed","owner":"main"});
        if yes(&d["ledgerSummary"]) {
            if let Some(r) = self.journal.pending("msg").iter().find(|r| {
                r["event"] == id
                    && r["kind"] == "ledger_summary"
                    && matches!(s(&r["state"]), "queued" | "offered" | "bound")
            }) {
                return Ok(Some(string(&r["id"])));
            }
            let thread = coalesce(&[&d["thread"], &ev["thread"]]);
            let row = main.record_inbound(
                &mut self.journal,
                ev,
                json!({"owner":"main","thread":thread,"fields":{"owner":"main"}}),
                now,
            )?;
            if !list(&row["obligations"])
                .iter()
                .any(|o| o["kind"] == "main")
            {
                main.add(&mut self.journal, &id, duty, now)?
            }
            self.ledger(now,&json!({"lane":"router","thread":thread,"event":id,"kind":"fyi","text":coalesce(&[&ev["ledger_text"],&ev["text"]]),"refs":{"record":id,"summary_item":id}}),false)?;
            let answer = main
                .main_obs(&self.journal, &id)
                .into_iter()
                .find(|o| o["kind"] == "peer");
            let stamp = timing::stamp(
                s(&row["created"]),
                self.conf.lanes_tz.as_deref().unwrap_or(""),
            );
            let flat = |v: &V| replace(r"\s+", s(v), " ");
            let mut line = format!(
                "• {stamp}｜分流器｜{}｜來自 {}｜全文：ledger_query(text={})",
                flat(&d["rule"]),
                flat(&ev["from"]),
                json!(id)
            );
            if let Some(a) = &answer {
                line += &format!(
                    "｜需回覆 {}，reply_to={}",
                    string(&a["to"]),
                    coalesce(&[&a["req"], &ev["id"]])
                )
            }
            let notif = json!({"method":CHANNEL,"params":{"content":line,"meta":meta("ledger_summary",answer.is_none())}});
            let mut fields = json!({});
            if let Some(refs) = ev.get("onsen_items") {
                fields["onsen_items"] = refs.clone()
            }
            return self
                .enqueue(
                    "ledger_summary",
                    &notif,
                    &json!({"via":"tg","event":id,"fields":fields,"batched":true}),
                    now,
                )
                .map(Some);
        }

        let notice = ev["item_kind"] == "mention"
            || !list(&ev["onsen_items"]).is_empty()
                && matches!(s(&ev["item_kind"]), "self" | "keepwarm");
        let mut p = json!({});
        if notice {
            p = json!({"content":string(&ev["text"]),"meta":meta(s(&ev["item_kind"]),true)})
        } else {
            extend(&mut p, &ev["notif"]["params"]);
            let mut m = json!({});
            extend(&mut m, &p["meta"]);
            p["meta"] = m;
        }
        let mut content = string(coalesce(&[&p["content"], &ev["text"]]));
        if yes(&d["warn"]) {
            content = format!("{}\n\n{content}", string(&d["warn"]));
            p["meta"]["screened"] = json!("instructions-to-agent")
        }
        if ev["source"] == "mesh"
            && ev["line"].as_str().unwrap_or("call") == "call"
            && !yes(&ev["synthetic"])
            && !s(&d["rule"]).ends_with("closed-thread")
        {
            let warn = hop_warning(
                coalesce(&[&ev["routed_hop"], &ev["hop"]]),
                coalesce(&[&ev["btcc_msg_id"], &ev["id"]]),
                self.conf.lanes_hop_limit.unwrap_or(6),
            );
            if !warn.is_empty() {
                content = format!("{warn}\n{content}")
            }
        }
        p["content"] = json!(content);
        let method = ev["notif"]["method"]
            .as_str()
            .filter(|m| !m.is_empty())
            .unwrap_or(CHANNEL);
        let notif = json!({"method":method,"params":p});
        let cfg = self.router();
        let kind = if ev["source"] == "telegram" && !yes(&ev["synthetic"]) {
            "joey"
        } else if list(&cfg.cfg["alert_senders"]).contains(&ev["from"]) {
            "alert"
        } else {
            "peer"
        };
        if ev["trigger"].is_null() {
            let class = trigger(&V::Null, ev, &cfg.cfg);
            if !class.is_empty() {
                ev["trigger"] = json!(class)
            }
        }
        let class = ev_class(ev, &V::Null);
        let thread = coalesce(&[
            &d["thread"],
            &ev["tkey"]["thread"],
            if list(&ev["flags"]).iter().any(|k| k == "thread-not-yours") {
                &V::Null
            } else {
                &ev["thread"]
            },
        ]);
        let mut obs = vec![duty];
        if !only_main && !notice {
            obs.extend(main.handed(ev, class))
        }
        main.record_inbound(
            &mut self.journal,
            ev,
            json!({"owner":"main","class":class,"thread":thread,"obligations":obs}),
            now,
        )?;
        let via = if ev["source"] == "telegram"
            || yes(&ev["meta"]["from_kind"])
            || notice
            || ev["item_kind"] == "peer_cancel"
        {
            "tg"
        } else {
            "inbox"
        };
        let mut fields = json!({"source_kind":cfg.item(ev,&self.roster()).kind,"from":ev["from"]});
        if !d["wake_at"].is_null() {
            fields["wake_at"] = d["wake_at"].clone()
        }
        if yes(&ev["queue_sender"]) && list(&ev["onsen_items"]).is_empty() {
            fields["queue_sender"] = ev["queue_sender"].clone()
        }
        if !list(&ev["person_message_ids"]).is_empty() {
            fields["person_message_ids"] = ev["person_message_ids"].clone()
        }
        if yes(&ev["onsen_items"]) {
            fields["onsen_items"] = ev["onsen_items"].clone()
        }
        self.enqueue(
            kind,
            &notif,
            &json!({"via":via,"event":id,"fields":fields,"batched":yes(&d["batch"])}),
            now,
        )
        .map(Some)
    }

    pub fn direct(&mut self, ev: &mut V, now: i64) -> Res<()> {
        if self.delivery.hooks.is_none() {
            return Ok(());
        }
        self.route_row(now,json!({"event":ev["id"],"source":ev["source"],"from":ev["from"],"text":ev["text"],"rule":"router-failed","target":"main","lane":null,"thread":null,"note":"the router threw: the event goes to the main"}),ev,false)?;
        let id = s(&ev["id"]);
        if self.journal.get("event", id)?.is_some() {
            let text = format!(
                "分流器處理這則訊息時出錯，交給主線：{}：{}",
                s(&ev["from"]),
                s(&ev["text"])
            );
            return self.main_hooks()?.hand_to_main(
                &mut self.journal,
                id,
                &text,
                json!({"kind":"other","rule":"handoff-router-failed","urgency":"ordered"}),
                now,
            );
        }
        self.timing
            .prepare(ev, now, self.conf.lanes_tz.as_deref().unwrap_or(""));
        self.to_main(
            ev,
            &json!({"rule":"router-failed","target":"main"}),
            false,
            now,
        )?;
        Ok(())
    }
    /// A43 calls this before regular routing. A fallthrough with refs has
    /// already received its version-specific event id.
    pub fn main_shortcut(&mut self, ev: &mut V, inputs: &dyn Inputs, now: i64) -> Res<Option<V>> {
        if self.delivery.hooks.is_none() {
            return Ok(None);
        }
        if ev["item_kind"] == "peer_cancel"
            && yes(&ev["verified"])
            && yes(&ev["meta"]["onsen_peer_id"])
        {
            if let Some(r) = list(&ev["onsen_items"]).first() {
                ev["id"] = json!(self.item_event_id(r)?)
            }
            let d = json!({"target":"main","rule":"peer-cancel"});
            self.to_main(ev, &d, true, now)?;
            return Ok(Some(d));
        }
        if list(&ev["onsen_items"]).iter().any(|r| yes(&r["main"])) {
            return self.route_main_item(ev, inputs, now).map(Some);
        }
        if let Some(r) = list(&ev["onsen_items"]).first() {
            ev["id"] = json!(self.item_event_id(r)?)
        }
        Ok(None)
    }
    fn prior_handoff(&self, r: &V) -> Res<Option<(V, Option<String>)>> {
        if !yes(&r["main"]) {
            return Ok(None);
        }
        let key = format!("event-item:{}", string(&r["onsen_item_id"]));
        for e in self
            .journal
            .scan("event", Select::Tag(&key, 0))?
            .into_iter()
            .rev()
        {
            if !list(&e["onsen_items"])
                .iter()
                .any(|a| a["onsen_item_id"] == r["onsen_item_id"])
            {
                continue;
            }
            let mut retired = None;
            for o in list(&e["obligations"]) {
                if o["kind"] == "main"
                    && yes(&o["attention"])
                    && o["state"] == "met"
                    && yes(&o["item"])
                    && matches!(s(&r["reason"]), "cut" | "not_taken")
                    && self
                        .journal
                        .get("msg", s(&o["item"]))?
                        .is_some_and(|m| matches!(s(&m["reason"]), "cut" | "daemon-restart"))
                {
                    retired = Some(string(&o["id"]));
                    break;
                }
            }
            if retired.is_some() || list(&e["obligations"]).iter().any(waiting) {
                return Ok(Some((e, retired)));
            }
        }
        Ok(None)
    }
    pub fn route_main_item(&mut self, ev: &mut V, inputs: &dyn Inputs, now: i64) -> Res<V> {
        let main = self.main_hooks()?;
        let first = ev["onsen_items"][0].clone();
        let (prior, retired) = self.prior_handoff(&first)?.unwrap_or_default();
        let id = if yes(&prior) {
            string(&prior["id"])
        } else {
            self.item_event_id(&first)?
        };
        if let Some(k) = &retired {
            main.set(
                &mut self.journal,
                &id,
                Duty::Id(k),
                json!({"state":"open","item":null}),
                now,
            )?;
            if let Some(note) = list(&prior["onsen_items"])
                .iter()
                .find(|r| r["onsen_item_id"] == first["onsen_item_id"])
                .map(|r| &r["note"])
                .filter(|n| !yes(&first["note"]) && yes(n))
            {
                ev["onsen_items"][0]["note"] = note.clone();
                ev["text"] = json!(format!("{}\n{}", s(note), s(&ev["text"])));
                if yes(&ev["notif"]["params"]["content"]) {
                    ev["notif"]["params"]["content"] = json!(format!(
                        "{}\n{}",
                        s(note),
                        s(&ev["notif"]["params"]["content"])
                    ))
                }
            }
        }
        ev["id"] = json!(id);
        let batch = if first["kind"] == "mail" {
            let cfg = self.router();
            let decision = self.decide_for(ev, &cfg, &V::Null, inputs, now)?;
            let duties = list(&prior["obligations"]);
            let deferred = duties.iter().any(|o| {
                o["kind"] == "main" && o["state"] == "open" && yes(&o["defer"]) && !yes(&o["woke"])
            });
            retired.is_none()
                && !duties.iter().any(|o| waiting(o) && yes(&o["attention"]))
                && (deferred || decision.is_some_and(|d| cfg.batch(&d.verdict.rule)))
        } else {
            false
        };
        let d = json!({"target":"main","rule":"onsen-main","batch":batch});
        if let Some(item) = self.to_main(ev, &d, false, now)?.filter(|_| yes(&prior)) {
            main.set(
                &mut self.journal,
                &id,
                Duty::Waiting,
                json!({"item":item}),
                now,
            )?
        }
        Ok(d)
    }
    pub fn to_main_form(&mut self, ev: &mut V, inputs: &dyn Inputs, now: i64) -> Res<Option<V>> {
        if self.delivery.hooks.is_none() {
            return Ok(None);
        }
        if let Some(first) = list(&ev["onsen_items"]).first() {
            if yes(&first["main"]) {
                return self.route_main_item(ev, inputs, now).map(Some);
            }
            ev["id"] = json!(self.item_event_id(first)?);
        }
        let onsen = ev["meta"]["via"] == "onsen";
        let did = if onsen { "onsen" } else { "web-form" };
        let mut fev = ev.clone();
        if fev["item_kind"].is_null() {
            fev["item_kind"] = json!(if onsen { "joey_tg" } else { "joey_form" })
        }
        let cfg = self.router();
        let df = self.decide_for(&mut fev, &cfg, &json!({"owner":null}), inputs, now)?;
        let rule = df
            .as_ref()
            .map_or_else(|| did.into(), |d| rules::tag(&d.verdict, did));
        let note = if onsen {
            "Joey wrote it in Onsen: to the main".to_owned()
        } else {
            format!(
                "a page answer (form {}): to the main",
                ev["meta"]
                    .get("form_id")
                    .filter(|v| !v.is_null())
                    .map(string)
                    .unwrap_or_else(|| "?".into())
            )
        };
        let mut d = json!({"rule":rule,"target":"main","note":note});
        let mut row = json!({"event":ev["id"],"source":ev["source"],"from":ev["from"],"text":ev["text"],"rule":rule,"target":"main","lane":null,"thread":null,"peer_thread":null,"hop":null,"note":note,"class":null,"base_tier":null,"btcc_msg_id":null,"tg_message_id":ev["meta"]["message_id"],"decided_by":"old"});
        if let Some(df) = df {
            if yes(&fev["tkey"]) {
                ev["tkey"] = fev["tkey"].clone();
                self.bind_thread(ev, &mut d, &df.item.kind, &[], now)?
            }
            extend(
                &mut row,
                &json!({"decided_by":"new","wake_target":df.verdict.target,"wake_urgency":df.verdict.urgency}),
            );
        }
        self.route_row(now, row, ev, false)?;
        tracing::info!(
            "lanes: route {} ({did} from {}) rule={rule} → main",
            s(&ev["id"]),
            s(&ev["from"])
        );
        self.to_main(ev, &d, false, now)?;
        Ok(Some(d))
    }
}
