//! A24–25. The callback carries the identity of the client that registered it.
//! Network delivery is split into reservation and settlement on the same seat.
use super::*;
use crate::render::parse_iso;

fn resumable(o: &V, now: i64) -> bool {
    if truth(&o["local_reminder"]) {
        return false;
    }
    if truth(&o["self"]) {
        return o["state"] == "met" && !truth(&o["self"]["complete"])
            || o["state"] == "open"
                && o["level"] == "commitment"
                && truth(&o["reminder_revision"])
                && o["due_at"].as_i64() != parse_iso(s(&o["self"]["item"]["not_before"]));
    }
    let to = txt(&o["to"]).trim().to_ascii_lowercase();
    let name = to.strip_prefix("member:").unwrap_or(&to);
    let waiter = (!to.is_empty() && to.bytes().all(|c| c.is_ascii_digit()))
        || name.len() <= 64
            && name
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphanumeric)
            && name
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c));
    o["level"] == "commitment"
        && o["state"] == "open"
        && waiter
        && !truth(&o["told"])
        && !truth(&o["rang"])
        && o["due_at"].as_i64().is_some_and(|d| d >= now)
}

impl Lanes<'_> {
    pub fn use_receiver(&mut self, writer: bool) -> u64 {
        if self.live.writer {
            self.io.post("unbindReceiver", json!(self.live.client))
        }
        self.live.client += 1;
        self.live.writer = writer;
        let client = self.live.client;
        if writer {
            self.io.post("bindReceiver", json!(client));
            self.retry_promises();
            for row in self.io.scan("msg", "pending") {
                if row["state"] == "queued" && truth(&row["pending_correction"]) {
                    let key = s(&row["event"]);
                    let id = self.io.written(key);
                    if id.is_some() || !self.io.pending(key) {
                        self.settled(client, key, id.as_deref())
                    }
                }
            }
            for key in self.io.scan("item", "rejectedSelfCreates") {
                if self.io.written(s(&key)).is_none() {
                    self.settled(client, s(&key), None)
                }
            }
        }
        client
    }
    pub fn result_refused(&mut self, client: u64, key: &str, text: &str) {
        if !self.live.stopped && client == self.live.client && self.live.writer {
            self.io.post(
                "deliverPrivateNotice",
                json!({"key":key,"kind":"receipt_upload_failed","text":text}),
            )
        }
    }
    fn settle_correction(&mut self, key: &str, item: Option<&V>) -> bool {
        let e = self.event(key);
        let Some(ob) = list(&e["obligations"])
            .iter()
            .find(|o| o["kind"] == "main" && o["state"] == "open")
        else {
            return false;
        };
        if !truth(&ob["item"]) {
            return false;
        }
        let r = self.io.get("msg", s(&ob["item"]));
        if r.is_null() || r["state"] == "done" {
            return false;
        }
        if truth(&r["pending_correction"])
            || item.is_some_and(|i| {
                number(&i["onsen_version"]) > number(&r["onsen_items"][0]["onsen_version"])
            })
        {
            let mut patch = json!({});
            if let Some(i) = item {
                patch["onsen_items"] = json!([i]);
                self.io.note(key, patch.clone(), false)
            }
            patch["pending_correction"] = json!(false);
            self.io.post(
                "writeMsg",
                json!({"id":r["id"],"state":r["state"],"fields":patch}),
            );
            self.io.post("pumpMain", V::Null);
        }
        true
    }
    pub fn settled(&mut self, client: u64, key: &str, id: Option<&str>) {
        if self.live.stopped || self.live.client != client || !self.live.writer {
            return;
        }
        let id = id.filter(|id| !id.is_empty());
        if !self.state["followups"][key].is_null() {
            let f = &mut self.state["followups"][key];
            if let Some(id) = id {
                if f["onsen_item_id"] != id {
                    f["onsen_item_id"] = json!(id);
                    self.save()
                }
            } else if f["onsen"] == "submitted"
                && f["state"] == "pending"
                && !truth(&f["onsen_item_id"])
            {
                remove(f, "onsen");
                f["local_reminder"] = json!(true);
                self.save()
            }
        } else if key.starts_with("handoff-correction:") {
            self.settle_correction(key,id.map(|x|json!({"kind":"self","from":self.agent,"onsen_item_id":x,"onsen_version":1})).as_ref());
        } else {
            let Some((ev, _)) = key
                .strip_prefix("promise:")
                .and_then(|k| k.rsplit_once(':'))
            else {
                return;
            };
            let e = self.event(ev);
            if let Some(o) = list(&e["obligations"])
                .iter()
                .find(|o| o["self"]["key"] == key)
            {
                if !truth(&o["self"]["id"]) {
                    let patch = if let Some(id) = id {
                        let mut own = o["self"].clone();
                        own["id"] = json!(id);
                        json!({"self":own})
                    } else {
                        json!({"self":null,"local_reminder":true})
                    };
                    self.io.set_ob(ev, s(&o["id"]), patch, None);
                }
            }
            return;
        }
        if std::mem::take(&mut self.live.waiting_id) {
            self.io.post("gateOpen", V::Null)
        }
    }
    pub fn resume_self_items(&mut self) {
        if !self.live.taking || !self.live.writer || self.state.is_null() {
            return;
        }
        let checks: Vec<_> = values(&self.state["followups"]).cloned().collect();
        for f in checks {
            let id = s(&f["id"]);
            if truth(&f["onsen"]) && !truth(&f["onsen_item_id"]) {
                if let Some(w) = self.io.written(id) {
                    self.state["followups"][id]["onsen_item_id"] = json!(w)
                }
            }
            if f["state"] == "ended" && f["onsen"] == "submitted" {
                self.write_check(id, true, &V::Null)
            }
            if f["state"] != "pending" || truth(&f["local_reminder"]) || f["onsen"] == "submitted" {
                continue;
            }
            if f["onsen"] == "awaiting_receipt" && self.queue(s(&f["event"]))["run"] == f["run"] {
                continue;
            }
            self.write_check(id, false, &V::Null)
        }
        self.save();
        for e in self.io.scan("event", "promises") {
            if list(&e["obligations"])
                .iter()
                .any(|o| resumable(o, self.now))
            {
                self.io.note(s(&e["id"]), json!({}), false)
            }
        }
    }
    pub fn route_own_item(&mut self, row: &V, item: &V, text: &str) {
        if row["kind"] == "self" {
            let f = values(&self.state["followups"])
                .find(|f| f["onsen_item_id"] == row["id"])
                .cloned();
            if let Some(f) = f {
                if f["state"] == "ended" {
                    if self.live.taking
                        && self.live.writer
                        && row["state"] == "waiting"
                        && f["withdrawn_version"] != row["version"]
                    {
                        self.write_check(s(&f["id"]), true, row);
                        self.save()
                    }
                    return;
                }
                if row["reason"] != "reassigned" {
                    if self.live.queue.contains_key(s(&f["event"])) {
                        self.live.waiting_events.insert(txt(&f["event"]));
                        return;
                    }
                    self.fire(&f, Some(item));
                    self.save();
                    return;
                }
            } else if self.live.writer
                && values(&self.state["followups"]).any(|f| {
                    f["lane"] == row["session_id"]
                        && truth(&f["onsen"])
                        && !truth(&f["onsen_item_id"])
                        && self.io.pending(s(&f["id"]))
                })
            {
                self.live.waiting_id = true;
                return;
            }
        }
        let mut id = format!(
            "item-{}-v{}",
            txt(&item["onsen_item_id"]),
            txt(&item["onsen_version"])
        );
        if self.lane(s(&self.event(&id)["lane"]))["status"] == "closed" {
            id.push_str(&format!("-{}", hex(3)))
        }
        let method = "notifications/claude/channel";
        let ev = json!({"id":id,"source":"mesh","from":row["from"],"text":text,"no_reply":true,"item_kind":row["kind"],"meta":{},"notif":{"method":method,"params":{"content":text}},"onsen_items":[item]});
        if self.live.writer && row["kind"] == "self" && row["session_id"] == "main" {
            let mut matches = HashMap::new();
            for r in list(&row["refs"]).iter().filter(|r| r["kind"] == "item") {
                for e in self
                    .io
                    .scan("event", &format!("event-item:{}", txt(&r["value"])))
                {
                    matches.insert(txt(&e["id"]), e);
                }
            }
            let mut events: Vec<_> = matches.into_values().collect();
            events.sort_by_key(|e| e["n"].as_i64());
            let updates: Vec<_> = events
                .iter()
                .flat_map(|e| list(&e["handoff_updates"]))
                .collect();
            if let Some(u) = updates.iter().find(|u| {
                self.io
                    .written(s(&u["key"]))
                    .is_some_and(|w| row["id"] == w)
            }) {
                if self.settle_correction(s(&u["key"]), Some(item)) {
                    return;
                }
                let hid = &u["hid"];
                self.io.post("recordInbound",json!({"ev":ev,"owner":"main","obligations":[{"kind":"main","level":"handed","owner":"main","handoff":hid,"attention":u["attention"]},{"kind":"joey","level":"line","state":"handed","owner":"main"}]}));
                let notif = json!({"method":method,"params":{"content":text,"meta":{"chat_id":"lanes","user":"lanes","user_id":"lanes","via":"lanes","kind":"handoff","handoff":hid}}});
                if let Some(msg) = self.io.enqueue_main(
                    "handoff",
                    notif,
                    json!({"event":id,"fields":{"onsen_items":[item],"handoff":hid}}),
                ) {
                    self.io.post("setMainItem", json!({"event":id,"item":msg}));
                }
                return;
            }
            if updates.iter().any(|u| self.io.pending(s(&u["key"]))) {
                self.live.waiting_id = true;
                return;
            }
        }
        let l = self.lane(s(&row["session_id"]));
        if truth(&item["main"]) {
            self.io.post("routeMainItem", ev)
        } else if !l.is_null() && l["status"] != "closed" && row["reason"] != "reassigned" {
            self.io.post(
                "dispatch",
                json!({"ev":ev,"lane":l["id"],"rule":"onsen-self"}),
            )
        } else {
            self.io.post("toMain",json!({"ev":ev,"target":"main","rule":format!("onsen-{}",s(&row["kind"])),"owesOnlyMain":true}))
        }
    }
}

#[derive(Default)]
pub struct DueState {
    held: HashSet<String>,
    sending: HashSet<(String, String)>,
    retry: HashMap<String, i64>,
    since: Option<i64>,
    spans: std::collections::VecDeque<(i64, i64)>,
    pub refresh_at: i64,
    pub fallback_ms: Option<i64>,
}
impl DueState {
    fn down(&mut self, down: bool, now: i64) {
        if down {
            self.since.get_or_insert(now);
        } else if let Some(start) = self.since.take() {
            self.spans.push_back((start, now.max(start)));
            if self.spans.len() > 500 {
                self.spans.pop_front();
            }
        }
        self.retry.retain(|_, until| now < *until)
    }
    pub fn paused(&self, from: i64, now: i64) -> i64 {
        self.spans
            .iter()
            .map(|(a, b)| (now.min(*b) - from.max(*a)).max(0))
            .sum::<i64>()
            + self.since.map_or(0, |a| (now - from.max(a)).max(0))
    }
}
pub struct Push {
    pub lane: Option<String>,
    pub text: String,
    pub silent: bool,
    event: String,
    ob: V,
    rule: &'static str,
    thread: V,
    journal: u64,
    sweep: i64,
}
impl Push {
    fn key(&self) -> (String, String) {
        (self.event.clone(), txt(&self.ob["id"]))
    }
    fn retry_key(&self) -> String {
        json!([
            self.event,
            self.ob["id"],
            self.ob["due_at"],
            self.ob["reminder_revision"]
        ])
        .to_string()
    }
    fn local(&self) -> bool {
        self.rule != "report-due"
            && self.rule != "critical-due"
            && truth(&self.ob["local_reminder"])
    }
    fn audit(&self) -> V {
        json!({"lane":"router","thread":self.thread,"event":self.event,"kind":"notify","text":format!("[push] {}",cut(&self.text,600)),"refs":{"tier":"push","tier_rule":self.rule,"escalated":true,"obligation":self.ob["id"]}})
    }
}
fn expired(o: &V, now: i64) -> bool {
    o["kind"] == "main"
        && o["attention"]["urgency"] == "can_wait"
        && o["attention"]["at"]
            .as_i64()
            .is_some_and(|at| now >= at + 900_000)
}
fn waits(h: &V, now: i64) -> bool {
    h["urgency"] == "can_wait"
        && now < number(&h["at"]) as i64 + 900000
        && h["deadline"].as_i64().is_none_or(|t| now < t - 3600000)
}
fn wall_word(k: &str) -> &'static str {
    match k {
        "usage" | "rate_limit" => "模型額度用完了",
        "overload" => "模型服務過載",
        "error" => "模型連線出錯",
        "auth" | "authentication_failed" => "模型登入失效",
        "billing_error" => "模型帳務出錯",
        "server_error" => "模型服務出錯",
        "account_on_hold" => "模型帳號被暫停",
        _ => "模型無法使用",
    }
}
impl Lanes<'_> {
    pub fn delivery_mode_changed(&mut self, tg: bool) {
        if self.live.stopped || !tg || self.state.is_null() {
            return;
        }
        self.io.post("clearModeTimersAndProbe", V::Null);
        if self.live.checking {
            return;
        }
        self.io
            .post("intervals", json!({"followupTick":1000,"dueTick":1000}));
        if self.live.taking && self.live.receiving {
            self.io.post("sweepQueue", V::Null)
        }
    }
    fn retry_promises(&mut self) {
        if self.live.taking && self.live.writer && !self.live.stopped && !self.live.failed {
            self.io.post("retryPromiseWrites", json!(self.live.journal))
        }
    }
    fn main_hold(&self, e: &V, o: &V) -> Option<&'static str> {
        let g = &self.live.main;
        let it = self.io.get("msg", s(&o["item"]));
        if truth(&g["id"]) {
            if it["gen"] == g["id"] && matches!(s(&it["state"]), "bound" | "offered") {
                return Some("turn");
            }
            let active = g["state"] == "in_turn";
            if it["state"] == "queued"
                && if active {
                    waits(&it["attention"], self.now)
                } else {
                    truth(&self.io.get("waitingForBatch", s(&o["item"])))
                }
            {
                return Some("stop");
            }
            if active && it.is_null() && waits(&o["attention"], self.now) {
                return Some("stop");
            }
        }
        list(&e["main_sends"])
            .iter()
            .any(|r| r["to"] == "joey" && s(&r["at"]) >= s(&o["at"]))
            .then_some("replied")
    }
    fn due_text(&self, e: &V, o: &V, delay: i64) -> (&'static str, String) {
        let due = number(&o["due_at"]) as i64;
        let to = txt(&o["to"]);
        let what = txt(&o["what"]);
        if o["kind"] != "main" {
            let time = sim_time(due);
            return if o["level"] == "commitment" {
                ("commitment-due",format!("主線答應的事過了時限，還沒有標完成：答應 {to}：{what}（時限 {time}；{}）。做完了主線會用 commitment_done 標掉。",s(&e["id"])))
            } else {
                ("answer-due",format!("{to} 在等主線回覆：「{what}」。這件事交給主線了，到 {time} 主線還沒有回 {to}。"))
            };
        }
        let id = s(or(&o["handoff"], &o["id"]));
        let preview = self
            .io
            .handoff_preview(s(or(&o["what"], &e["text"])), 600, id);
        let mins = ((self.now - due + delay + 30000) / 60000).max(1);
        let ph = match s(&self.live.main["phase"]) {
            "walled" => "（主線現在不能用模型）",
            "gone" => "（主線現在不在線）",
            _ => "",
        };
        let text = if o["woke"] == "due" {
            let cards = list(&e["waits"])
                .iter()
                .filter(|w| !truth(&w["decided"]) && !truth(&w["checked"]))
                .map(|w| {
                    format!(
                        "#{}{}",
                        txt(&w["mail_id"]),
                        if truth(&w["deadline"]) {
                            format!("，期限 {}", stamp(s(&w["deadline"])))
                        } else {
                            String::new()
                        }
                    )
                })
                .collect::<Vec<_>>();
            let mail = if cards.is_empty() {
                String::new()
            } else {
                format!("；信箱 {}", cards.join("；"))
            };
            format!("這件事放在主線的信箱等決定（{id}{mail}），快到期叫醒主線 {mins} 分鐘了還沒處理{ph}，先直接讓你知道：\n{preview}")
        } else if o["attention"]["urgency"] == "can_wait" {
            format!(
                "這件事交給主線排隊已過 {} 分鐘（{id}），還沒收到回報，先讓你知道：\n{preview}",
                (self.now - number(&o["attention"]["at"]) as i64).div_euclid(60000)
            )
        } else {
            format!("這件事原本交給主線處理（{id}），{mins} 分鐘了主線還沒處理完{ph}，先直接讓你知道：\n{preview}")
        };
        ("handoff-due", text)
    }
    /// A25 live take mode. The caller spawns a push for each reservation.
    pub fn due_tick(&mut self) -> Vec<Push> {
        let now = self.now;
        let mut out = vec![];
        if self.live.stopped || self.live.failed {
            return out;
        }
        self.io.post("flushQuarantine", V::Null);
        if now >= self.live.due.refresh_at {
            self.io.post("writeOpenHandoffs", json!(now))
        }
        if self.state.is_null() || self.live.checking {
            return out;
        }
        self.retry_promises();
        let down = matches!(s(&self.live.main["phase"]), "" | "gone" | "walled")
            || matches!(self.live.member_state.as_str(), "offline" | "walled");
        self.live.due.down(down, now);
        let delay = self.live.due.fallback_ms.unwrap_or(300000);
        for e in self
            .io
            .scan("event", "pending")
            .iter()
            .filter(|e| e["state"] == "open")
        {
            let ev = s(&e["id"]);
            for o in list(&e["obligations"]) {
                let local = truth(&o["local_reminder"]);
                let ring = truth(&o["ring"]);
                let id = s(&o["id"]);
                if !(o["state"] == "open"
                    || o["state"] == "handed" && (ring || o["kind"] == "peer" || local))
                {
                    continue;
                }
                let hard = expired(o, now);
                if !hard && o["due_at"].as_i64().is_none_or(|ms| now < ms)
                    || truth(&o[if ring { "rang" } else { "told" }])
                    || truth(&o["into"])
                    || truth(&o["self"])
                    || !local && !hard
                {
                    continue;
                }
                if o["kind"] == "main" {
                    let from = parse_iso(s(&o[if o["woke"] == "due" { "woke_at" } else { "at" }]))
                        .filter(|v| *v != 0)
                        .or(o["attention"]["at"].as_i64())
                        .unwrap_or(number(&o["due_at"]) as i64 - delay);
                    let at = number(&o["due_at"]) as i64 + self.live.due.paused(from, now);
                    let hold = self
                        .main_hold(e, o)
                        .map(|why| (id.to_owned(), why))
                        .or_else(|| {
                            if hard {
                                None
                            } else if down {
                                Some((format!("{id}:down"), "main_cannot_act"))
                            } else if now < at {
                                Some((format!("{id}:paused"), "paused"))
                            } else {
                                None
                            }
                        });
                    if let Some((key, why)) = hold {
                        if self.live.due.held.insert(key) {
                            if self.live.due.held.len() > 1000 {
                                self.live.due.held.clear()
                            }
                            let mut log =
                                json!({"event":ev,"handoff":or(&o["handoff"],&o["id"]),"why":why});
                            if why == "paused" {
                                log["due_at"] = json!(at)
                            }
                            self.io.log("lane.handoff_due_held", log);
                        }
                        continue;
                    }
                }
                let lane = self.lane(s(&e["lane"])).clone();
                let (rule, text) = if o["kind"] == "joey" && local && truth(&o["item"]) {
                    if self.io.get("msg", s(&o["item"]))["state"] != "done" {
                        continue;
                    }
                    self.io.set_ob(ev, id, json!({"due_at":now+delay}), None);
                    (
                        "report-due",
                        format!(
                            "主線這一輪已結束，交接（{}）的回報還沒送達。交接內容：\n{}",
                            s(or(&o["handoff"], &e["id"])),
                            self.io.handoff_preview(
                                s(or(&o["what"], &e["text"])),
                                600,
                                s(or(&o["handoff"], &o["id"]))
                            )
                        ),
                    )
                } else if o["kind"] == "joey" && ring {
                    self.io.set_ob(ev, id, json!({"rang":true}), Some("router"));
                    let wall = &self.state["wall"];
                    let body = cut(s(&e["text"]), 400);
                    let t = if truth(wall) {
                        format!("嚴重警報已收到，但{}，現在沒有車道能查證。恢復後會補上查證結果（不再響鈴）。\n原文：{body}",wall_word(s(&wall["kind"])))
                    } else {
                        let who = if list(&e["obligations"]).iter().any(|x| x["kind"] == "main") {
                            "已交給主線處理".into()
                        } else {
                            format!(
                                "{}正在查證",
                                if lane.is_null() {
                                    "車道".into()
                                } else {
                                    label(&lane)
                                }
                            )
                        };
                        format!("嚴重警報已收到，{who}，結果隨後補上（不再響鈴）。\n原文：{body}")
                    };
                    self.io.ledger(json!({"lane":lane["id"].as_str().unwrap_or("router"),"thread":e["thread"],"event":ev,"kind":"notify","text":format!("[push] {}",cut(&t,400)),"refs":{"class":e["class"],"escalated":false,"tier":"push","tier_rule":if truth(wall){"critical-due+wall"}else{"critical-due"}}}));
                    ("critical-due", t)
                } else {
                    if !local {
                        self.io.set_ob(ev, id, json!({"told":true}), Some("router"))
                    }
                    self.due_text(e, o, delay)
                };
                let lane = if matches!(s(&o["kind"]), "main" | "joey") {
                    lane["id"].as_str().map(str::to_owned)
                } else {
                    None
                };
                let p = Push {
                    lane,
                    text,
                    silent: false,
                    event: ev.to_owned(),
                    ob: o.clone(),
                    rule,
                    thread: e["thread"].clone(),
                    journal: self.live.journal,
                    sweep: now,
                };
                if p.local() {
                    if self.live.due.retry.contains_key(&p.retry_key())
                        || !self.live.due.sending.insert(p.key())
                    {
                        continue;
                    }
                } else if rule == "handoff-due" {
                    self.io.ledger(p.audit())
                }
                out.push(p);
            }
        }
        out
    }
    pub fn pushed(&mut self, p: Push, mut reference: V, held: &V) {
        if p.local() {
            self.live.due.sending.remove(&p.key());
        }
        if self.live.stopped || p.journal != self.live.journal {
            return;
        }
        let ev = &p.event;
        let id = s(&p.ob["id"]);
        if p.local() || p.rule == "report-due" {
            if reference.is_null() {
                if truth(&held["spooled"]) {
                    reference = json!(format!("spool:{}", txt(&held["spooled"])))
                } else if truth(&held["said"]) {
                    reference = json!("onsen")
                } else {
                    if p.local() {
                        self.live.due.retry.insert(p.retry_key(), p.sweep + 30000);
                    }
                    return;
                }
            }
            let e = self.event(ev);
            let ob = list(&e["obligations"]).iter().find(|o| o["id"] == id);
            if p.local() {
                if ob.is_some_and(|o| {
                    o["due_at"] == p.ob["due_at"]
                        && o["reminder_revision"] == p.ob["reminder_revision"]
                        && !truth(&o["told"])
                        && matches!(s(&o["state"]), "open" | "handed")
                }) {
                    self.io.set_ob(ev, id, json!({"told":true}), Some("router"))
                }
                self.io.ledger(p.audit())
            } else {
                if ob.is_some_and(|o| o["state"] == "handed" && o["item"] == p.ob["item"]) {
                    self.io.set_ob(
                        ev,
                        id,
                        json!({"state":"met","by":"router (report-due)","ref":txt(&reference)}),
                        Some("report-due"),
                    )
                }
                self.append(ev,"router_sends",json!({"to":"joey","ref":txt(&reference),"at":iso(self.now),"rule":"report-due"}));
            }
        }
        self.io.log("lane.notify",if p.rule=="critical-due"{json!({"lane":p.lane,"event":ev,"escalated":false,"tier":"push","tier_rule":p.rule,"message_id":reference})}else{json!({"escalated":true,"tier":"push","tier_rule":p.rule,"message_id":reference,"obligation":id})})
    }
}
