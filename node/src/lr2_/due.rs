use super::*;
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;

impl<P: Ports> Router<P> {
    pub fn watch_view(&mut self, id: &str, text: &str, deadline: Option<i64>, done: bool) {
        let event = format!("watch-keep-{id}");
        if done || self.ev(&event).is_null() || self.rt.watches.contains_key(&event) {
            return;
        }
        let title = if text.starts_with("watch_keep「") || text.starts_with("watch_keep 已") {
            cut(text.split('\n').next().unwrap_or_default(), 180).replace('｜', "│")
        } else {
            "watch_keep 已結束".into()
        };
        self.rt.watches.insert(event,json!({"what":format!("{title}，請查看觸發結果並跟進：watch_keep(action=\"result\", id={})",json!(id)),"deadline":deadline}));
        self.write_open_handoffs()
    }
    pub fn open_handoffs_lines(&self) -> (Vec<String>, i64) {
        let mut next = i64::MAX;
        let mut lines = vec![];
        let mut expired = vec![];
        for e in self
            .ports
            .rows("event")
            .iter()
            .filter(|e| e["state"] == "open")
        {
            let id = s(&e["id"]);
            let watch = self.rt.watches.get(id).unwrap_or(&V::Null);
            for o in obs(e).iter().filter(|o| {
                o["kind"] == "main" && o["state"] == "open" && !yes(&o["into"]) && !yes(&o["card"])
            }) {
                let what = flat(or(&watch["what"], &hand::what(o, e, 160)));
                let since = or(&o["at"], s(&e["created"]));
                let due = o["due_at"]
                    .as_i64()
                    .unwrap_or_else(|| n(&watch["deadline"]));
                let line = format!(
                    "- {id}｜來自 {}｜{}｜{}｜自 {}｜期限 {}",
                    or(&e["from"], "?"),
                    or(&o["handoff"], "交給主線"),
                    if what.is_empty() { "-" } else { &what },
                    if since.is_empty() {
                        "—".into()
                    } else {
                        stamp(since)
                    },
                    if due == 0 {
                        "—".into()
                    } else {
                        stamp(&iso(due))
                    }
                );
                if due == 0 || self.now < due {
                    if due != 0 {
                        next = next.min(due)
                    }
                    lines.push(line)
                } else {
                    let mins = (self.now - due) / 60000;
                    next = next.min(due + (mins + 1) * 60000);
                    expired.push((due, format!("{line}（過期 {mins} 分）")))
                }
            }
        }
        expired.sort_by_key(|p| p.0);
        (
            expired.into_iter().map(|p| p.1).chain(lines).collect(),
            next,
        )
    }
    pub fn write_open_handoffs(&mut self) {
        let (lines, next) = self.open_handoffs_lines();
        self.rt.refresh = next;
        let text=format!("# {}：交給主線、還沒處理完的事（UTC+8）\n# 分流器寫的唯讀檔（.lanes/open-handoffs.md）；每次這些義務有變動就重寫。每行：事件｜來自｜交接編號｜要做什麼｜從何時起｜期限\n{}\n",self.conf.name,if lines.is_empty(){"（沒有）".into()}else{lines.join("\n")});
        if self.rt.view == text {
            return;
        }
        let tmp = self
            .dir
            .join(format!("open-handoffs.md.{}.tmp", std::process::id()));
        let _ = std::fs::remove_file(&tmp);
        let write = || -> std::io::Result<()> {
            let mut f = std::fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o444)
                .open(&tmp)?;
            f.write_all(text.as_bytes())?;
            std::fs::rename(&tmp, self.dir.join("open-handoffs.md"))
        };
        match write() {
            Ok(_) => self.rt.view = text,
            Err(e) => tracing::error!("lanes: open-handoffs.md not written: {e}"),
        }
    }
    pub fn item_done(&mut self, it: &V) {
        let id = s(&it["event"]);
        self.rt.watches.remove(id);
        if id.is_empty() {
            return;
        }
        if yes(&it["call_state"]) {
            self.patch(
                id,
                |o| owing(o) || o["state"] == "handed",
                json!({"state":"dropped","by":format!("Call {}",s(&it["call_state"]))}),
            );
            return;
        }
        let e = self.ev(id);
        if e.is_null() {
            return;
        }
        let hand = obs(&e)
            .iter()
            .find(|o| o["kind"] == "main" && o["item"] == it["id"])
            .unwrap_or(&V::Null);
        let mut os = obs(&e).to_vec();
        for o in &mut os {
            if it["received"] == "stop"
                && yes(&it["attention"])
                && !yes(&hand["told"])
                && o["kind"] == "joey"
                && o["state"] == "handed"
                && !yes(&o["ring"])
            {
                extend(
                    o,
                    json!({"local_reminder":true,"item":it["id"],"handoff":or(&hand["handoff"],s(&it["handoff"])),"due_at":self.now+self.fallback(),"what":or(&hand["what"],cut(s(&it["notif"]["params"]["content"]),600))}),
                )
            }
            if o["kind"] != "main"
                || o["level"] == "held"
                || o["state"] != "open"
                || yes(&o["item"]) && o["item"] != it["id"]
            {
                continue;
            }
            let mut earlier = arr(&o["earlier"])
                .iter()
                .filter(|key| {
                    matches!(
                        s(&self.msg(s(key))["state"]),
                        "queued" | "offered" | "bound"
                    )
                })
                .cloned()
                .collect::<Vec<_>>();
            if let Some(key) = earlier.pop() {
                o["item"] = key;
                o["earlier"] = V::Array(earlier);
                remove(o, "into")
            } else {
                extend(o, json!({"state":"met","by":met_by(it)}))
            }
        }
        self.store_obs(id, os, json!({}));
    }
    pub fn item_undone(&mut self, it: &V) {
        let by = met_by(it);
        self.patch(
            s(&it["event"]),
            |o| o["kind"] == "main" && o["state"] == "met" && o["by"] == by,
            json!({"state":"open","by":null}),
        )
    }
    pub fn handoff_done(&mut self, args: &V) -> String {
        let id = s(&args["id"]);
        let e = self.ev(id);
        if let Some(o) = obs(&e)
            .iter()
            .find(|o| o["kind"] == "peer" && main_debt(&e, o))
        {
            let reason = s(&args["reason"]).trim();
            if reason.is_empty() {
                return "handoff_done 免回同事時必須用 reason 說明原因。".into();
            }
            let to = s(&o["to"]);
            self.patch(
                id,
                |x| x["id"] == o["id"],
                json!({"state":"waived","by":"handoff_done"}),
            );
            self.ledger(json!({"lane":"main","event":id,"thread":e["thread"],"kind":"action","text":format!("handoff_done 免回 {to}：{reason}"),"refs":{"obligation":o["id"],"reason":reason}}));
            return format!("已勾掉 {id} 給 {to} 的回覆");
        }
        let Some(held) = obs(&e)
            .iter()
            .find(|o| o["kind"] == "main" && o["level"] == "held" && o["state"] == "open")
        else {
            return "handoff_done 只用於明列要勾掉的訊息批次。一般交接請用 message(id) 查看全文，處理並回報後正常結束回合，系統會自動結案。排程若還欠回執，請用 receipt(run_id=…)。".into();
        };
        self.send("finishReview", json!(id));
        self.patch(
            id,
            |o| {
                o["id"] == held["id"]
                    || o["kind"] == "joey" && o["handoff"] == id && o["state"] == "handed"
            },
            json!({"state":"met","by":"handoff_done"}),
        );
        format!("已勾掉 {id}")
    }
    pub fn delivery_mode_changed(&mut self) {
        if self.rt.stopping || self.state.is_null() {
            return;
        }
        self.send("clearModeTimersAndProbe", V::Null);
        self.rt.next_tick = None;
        if yes(&self.q("checking", V::Null)) {
            return;
        }
        self.rt.next_tick = Some(self.now + 1000);
        self.send("modeInterval", json!(1000));
        if yes(&self.q("canReceive", V::Null)) {
            self.sweep_queue();
        }
    }
    fn main_on_it(&self, e: &V, o: &V) -> Option<&'static str> {
        let g = self.q("currentGen", V::Null);
        let it = self.msg(s(&o["item"]));
        if !g.is_null() {
            if it["gen"] == g["id"] && matches!(s(&it["state"]), "offered" | "bound") {
                return Some("turn");
            }
            let wait = |a: &V| can_wait(a, self.now) && self.now < wait_limit(a);
            if it["state"] == "queued"
                && if g["state"] == "in_turn" {
                    wait(&it["attention"])
                } else {
                    yes(&self.q("waitingForBatch", json!([it, self.now])))
                }
            {
                return Some("stop");
            }
            if g["state"] == "in_turn"
                && it.is_null()
                && (!yes(&o["item"]) || !yes(&self.q("messageDone", o["item"].clone())))
                && wait(&o["attention"])
            {
                return Some("stop");
            }
        }
        arr(&e["main_sends"])
            .iter()
            .any(|x| x["to"] == "joey" && s(&x["at"]) >= s(&o["at"]))
            .then_some("replied")
    }
    fn held_due(&mut self, e: &V, o: &V, why: &str, until: Option<i64>) {
        let k = match why {
            "main_cannot_act" => format!("{}:down", s(&o["id"])),
            "paused" => format!("{}:paused", s(&o["id"])),
            _ => strval(&o["id"]),
        };
        if self.rt.held.insert(k) {
            if self.rt.held.len() > 1000 {
                self.rt.held.clear()
            }
            self.log("lane.handoff_due_held",some(json!({"event":e["id"],"handoff":or(&o["handoff"],s(&o["id"])),"why":why,"due_at":until})))
        }
    }
    fn note_down(&mut self) -> bool {
        let down = matches!(or(&self.q("mainPhase", V::Null), "gone"), "gone" | "walled")
            || matches!(s(&self.q("memberNow", V::Null)), "walled" | "offline");
        if down {
            self.rt.down.get_or_insert(self.now);
        } else if let Some(t) = self.rt.down.take() {
            self.rt.spans.push((t, t.max(self.now)));
            if self.rt.spans.len() > 500 {
                self.rt.spans.remove(0);
            }
        }
        down
    }
    fn due_text(&self, e: &V, o: &V) -> (&'static str, String) {
        let due = n(&o["due_at"]);
        let to = s(&o["to"]);
        let text = s(&o["what"]);
        if o["kind"] != "main" {
            if o["level"] == "commitment" {
                return ("commitment-due",format!("主線答應的事過了時限，還沒有標完成：答應 {to}：{text}（時限 {}；{}）。做完了主線會用 commitment_done 標掉。",sim_time(due),s(&e["id"])));
            }
            return (
                "answer-due",
                format!(
                    "{to} 在等主線回覆：「{text}」。這件事交給主線了，到 {} 主線還沒有回 {to}。",
                    sim_time(due)
                ),
            );
        }
        let hid = or(&o["handoff"], s(&o["id"]));
        let what = hand::what(o, e, 600);
        let mins = ((self.now - due + self.fallback() + 30000) / 60000).max(1);
        let status = match s(&self.q("mainPhase", V::Null)) {
            "walled" => "（主線現在不能用模型）",
            "gone" => "（主線現在不在線）",
            _ => "",
        };
        let text = if o["woke"] == "due" {
            let waits = arr(&e["waits"])
                .iter()
                .filter(|w| pending(w))
                .map(|w| {
                    format!(
                        "#{}{}",
                        w["mail_id"],
                        if yes(&w["deadline"]) {
                            format!("，期限 {}", stamp(s(&w["deadline"])))
                        } else {
                            String::new()
                        }
                    )
                })
                .collect::<Vec<_>>()
                .join("；");
            let mail = if waits.is_empty() {
                String::new()
            } else {
                format!("；信箱 {waits}")
            };
            format!("這件事放在主線的信箱等決定（{hid}{mail}），快到期叫醒主線 {mins} 分鐘了還沒處理{status}，先直接讓你知道：\n{what}")
        } else if o["attention"]["urgency"] == "can_wait" {
            format!(
                "這件事交給主線排隊已過 {} 分鐘（{hid}），還沒收到回報，先讓你知道：\n{what}",
                (self.now - n(&o["attention"]["at"])).div_euclid(60000)
            )
        } else {
            format!("這件事原本交給主線處理（{hid}），{mins} 分鐘了主線還沒處理完{status}，先直接讓你知道：\n{what}")
        };
        ("handoff-due", text)
    }
    pub fn due_tick(&mut self) {
        if self.rt.stopping || yes(&self.q("journalFailed", V::Null)) {
            return;
        }
        self.send("flushQuarantine", V::Null);
        if self.now >= self.rt.refresh {
            self.write_open_handoffs()
        }
        if self.state.is_null() || yes(&self.q("checking", V::Null)) {
            return;
        }
        self.send("retryPromiseWrites", V::Null);
        let down = self.note_down();
        self.rt.retries.retain(|_, until| *until > self.now);
        for e in self
            .ports
            .rows("event")
            .iter()
            .filter(|e| e["state"] == "open")
        {
            let id = s(&e["id"]);
            for o in obs(e) {
                let local = yes(&o["local_reminder"]);
                let main = o["kind"] == "main";
                let expired = main && self.now >= wait_limit(&o["attention"]);
                if !(o["state"] == "open"
                    || o["state"] == "handed" && (yes(&o["ring"]) || o["kind"] == "peer" || local))
                {
                    continue;
                }
                if !expired && (!local || o["due_at"].is_null() || self.now < n(&o["due_at"])) {
                    continue;
                }
                if yes(&o["into"])
                    || yes(&o["self"])
                    || yes(&o[if yes(&o["ring"]) { "rang" } else { "told" }])
                {
                    continue;
                }
                if main {
                    if let Some(why) = self.main_on_it(e, o) {
                        self.held_due(e, o, why, None);
                        continue;
                    }
                    let due = n(&o["due_at"]);
                    let from = parse_iso(s(&o[if o["woke"] == "due" { "woke_at" } else { "at" }]))
                        .or_else(|| o["attention"]["at"].as_i64())
                        .unwrap_or(due - self.fallback());
                    let paused = self
                        .rt
                        .spans
                        .iter()
                        .map(|&(a, b)| (b.min(self.now) - a.max(from)).max(0))
                        .sum::<i64>();
                    if !expired && (down || self.now < due + paused) {
                        self.held_due(
                            e,
                            o,
                            if down { "main_cannot_act" } else { "paused" },
                            (!down).then_some(due + paused),
                        );
                        continue;
                    }
                }
                let key = json!([id, o["id"]]).to_string();
                let retry = json!([id, o["id"], o["due_at"], o["reminder_revision"]]).to_string();
                let report = o["kind"] == "joey" && local && yes(&o["item"]);
                let (rule, text) = if report {
                    if self.msg(s(&o["item"]))["state"] != "done"
                        && !yes(&self.q("messageDone", o["item"].clone()))
                    {
                        continue;
                    }
                    self.patch(
                        id,
                        |x| x["id"] == o["id"],
                        json!({"due_at":self.now+self.fallback()}),
                    );
                    (
                        "report-due",
                        format!(
                            "主線這一輪已結束，交接（{}）的回報還沒送達。交接內容：\n{}",
                            or(&o["handoff"], id),
                            hand::what(o, e, 600)
                        ),
                    )
                } else if o["kind"] == "joey" && yes(&o["ring"]) {
                    self.patch(id, |x| x["id"] == o["id"], json!({"rang":true}));
                    let l = self.lane(s(&e["lane"]));
                    let who = if obs(e).iter().any(|o| o["kind"] == "main") {
                        "已交給主線處理".into()
                    } else {
                        format!(
                            "{}正在查證",
                            if l.is_null() {
                                "車道".into()
                            } else {
                                label(&l)
                            }
                        )
                    };
                    let text = format!(
                        "嚴重警報已收到，{who}，結果隨後補上（不再響鈴）。\n原文：{}",
                        cut(s(&e["text"]), 400)
                    );
                    self.ledger(json!({"lane":or(&l["id"],"router"),"event":id,"thread":e["thread"],"kind":"notify","text":format!("[push] {}",cut(&text,400)),"refs":{"class":e["class"],"escalated":false,"tier":"push","tier_rule":"critical-due"}}));
                    ("critical-due", text)
                } else {
                    if !local {
                        self.patch(id, |x| x["id"] == o["id"], json!({"told":true}))
                    } else if self.rt.retries.contains_key(&retry)
                        || !self.rt.sending.insert(key.clone())
                    {
                        continue;
                    }
                    self.due_text(e, o)
                };
                let job = json!({"event":id,"thread":e["thread"],"lane":(main||report||rule=="critical-due").then_some(&e["lane"]),"o":o,"text":text,"rule":rule,"key":key,"retry":retry,"at":self.now,"local":local});
                if !local && rule != "critical-due" {
                    self.due_ledger(&job)
                }
                self.send("pushDue", job);
            }
        }
    }
    fn due_ledger(&mut self, j: &V) {
        self.ledger(json!({"lane":"router","thread":j["thread"],"event":j["event"],"kind":"notify","text":format!("[push] {}",cut(s(&j["text"]),600)),"refs":{"tier":"push","tier_rule":j["rule"],"escalated":true,"obligation":j["o"]["id"]}}))
    }
    /// Called on the originating router when its push finishes. A durable
    /// pending send is an acceptable reference even before Telegram delivery.
    pub fn due_sent(&mut self, j: &V, reference: &V) {
        self.rt.sending.remove(s(&j["key"]));
        if self.rt.stopping || yes(&self.q("journalFailed", V::Null)) {
            return;
        }
        let id = s(&j["event"]);
        let o = &j["o"];
        if j["rule"] == "report-due" {
            if reference.is_null() {
                return;
            }
            self.patch(
                id,
                |x| x["id"] == o["id"] && x["state"] == "handed" && x["item"] == o["item"],
                json!({"state":"met","by":"router (report-due)","ref":strval(reference)}),
            );
            let mut sends = self.ev(id)["router_sends"].clone();
            push(
                &mut sends,
                json!({"to":"joey","ref":strval(reference),"at":iso(self.now),"rule":"report-due"}),
            );
            self.note(id, json!({"router_sends":sends}))
        } else if yes(&j["local"]) && j["rule"] != "critical-due" {
            if reference.is_null() {
                self.rt
                    .retries
                    .insert(strval(&j["retry"]), n(&j["at"]) + 30_000);
                return;
            }
            self.patch(
                id,
                |x| {
                    x["id"] == o["id"]
                        && x["due_at"] == o["due_at"]
                        && x["reminder_revision"] == o["reminder_revision"]
                        && !yes(&x["told"])
                        && matches!(s(&x["state"]), "open" | "handed")
                },
                json!({"told":true}),
            );
            self.due_ledger(j)
        }
        self.log("lane.notify",json!({"escalated":j["rule"]!="critical-due","tier":"push","tier_rule":j["rule"],"message_id":reference,"obligation":o["id"]}))
    }
}
fn met_by(it: &V) -> String {
    format!("main (item {} done)", s(&it["id"]))
}
