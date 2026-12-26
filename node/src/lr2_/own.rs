//! A44. A scheduled check stays on the origin event. The Item is the
//! transport for a second run, never a second request.
use super::*;

fn check_text(f: &V, now: i64) -> String {
    let created = parse_iso(s(&f["created"])).unwrap_or_default();
    [
        format!("[車道事件｜後續檢查 {}｜thread {}｜原事件 {}]",s(&f["id"]),s(&f["thread"]),s(&f["event"])),
        format!("這是這條對話線先前排好的後續檢查，現在（{}）到時間了；排定時是 {}，要求 {} 分鐘後再看。",sim_time(now),sim_time(created),strval(&f["after_minutes"])),
        format!("當時留下的備註：{}",s(&f["note"])),
        "這是同一件事的再一趟，不是新的事：Joey 已經有這件事的那一句。照備註與 runbook 重新檢查現況：條件還成立，就做可逆的小處理並確認結果（不可逆的事仍然只能 escalate）；真的還需要再等，可以再呼叫一次 followup。".into(),
        "結果跟上一趟不同（outcome 變了：例如從 changed 變成恢復的 normal，或變成 failed）才用 notify_joey 告訴 Joey，並填 outcome；一樣的結果分流器會拒絕，不必再說。最後呼叫 receipt 收尾（不用再填 run_id：回執上一趟已送），happened / did / promised / needs_main 寫具體的數字與時間。".into()
    ].join("\n")
}
fn own_text(item: &V, text: &V) -> String {
    let mut parts = vec![];
    if yes(&item["note"]) {
        parts.push(strval(&item["note"]))
    }
    if yes(&item["half_done"]) {
        parts.push("上一回合被打斷，接著做。".into())
    }
    if yes(text) {
        parts.push(strval(text))
    }
    parts.join("\n")
}
fn resumable_promise(o: &V, now: i64) -> bool {
    if yes(&o["local_reminder"]) {
        return false;
    }
    let open = o["state"] == "open" && o["level"] == "commitment";
    if yes(&o["self"]) {
        return (o["state"] == "met" && !yes(&o["self"]["complete"]))
            || (open
                && yes(&o["reminder_revision"])
                && parse_iso(s(&o["self"]["item"]["not_before"]))
                    .is_none_or(|d| o["due_at"] != d));
    }
    if !open || yes(&o["told"]) || yes(&o["rang"]) || o["due_at"].is_null() || n(&o["due_at"]) < now
    {
        return false;
    }
    let name = strval(&o["to"]).trim().to_lowercase();
    pattern::matches(r"^\d+$", &name)
        || pattern::matches(
            r"^[a-z0-9][a-z0-9_.-]{0,63}$",
            name.strip_prefix("member:").unwrap_or(&name),
        )
}
fn pending_receipt(o: &V) -> bool {
    o["kind"] == "receipt" && (owing(o) || o["state"] == "handed")
}
impl<P: Ports> Router<P> {
    pub fn followup_tick(&mut self) {
        let mut due = keys(&self.state["followups"])
            .into_iter()
            .map(|k| self.state["followups"][k].clone())
            .filter(|f| f["state"] == "pending" && n(&f["due"]) <= self.now)
            .collect::<Vec<_>>();
        due.sort_by_key(|f| n(&f["due"]));
        let mut changed = false;
        for f in due {
            if yes(&f["onsen"])
                || !yes(&f["local_reminder"])
                || self.queued(s(&f["event"])).is_some()
            {
                continue;
            }
            self.fire_followup(&f, &V::Null);
            changed = true
        }
        if changed {
            self.save()
        }
    }
    pub fn mode_tick(&mut self) {
        let Some(next) = self.rt.next_tick else {
            return;
        };
        if self.rt.stopping || self.now < next {
            return;
        }
        self.rt.next_tick = Some(next + ((self.now - next) / 1000 + 1) * 1000);
        self.followup_tick();
        self.due_tick()
    }
    fn fire_followup(&mut self, f: &V, item: &V) {
        let tid = s(&f["thread"]);
        let id = s(&f["id"]);
        let event = s(&f["event"]);
        let mut l = self.lane(s(&self.state["threads"][tid]["lane"]));
        if l.is_null() || l["status"] == "closed" {
            l = self.new_lane("reflex", json!({"thread":tid}))
        }
        let rec = self.ev(event);
        let text = if rec["text"].is_null() {
            strval(&f["note"])
        } else {
            strval(&rec["text"])
        };
        let mut ev = some(
            json!({"id":event,"source":"mesh","from":f["from"],"text":text,"meta":{},"notif":{"method":"","params":{}},"thread":tid,"trigger":f["trigger"],"cls":f["cls"],"followup":id,"synthetic":own_text(item,&json!(check_text(f,self.now)))}),
        );
        if !item.is_null() {
            ev["onsen_items"] = json!([item])
        }
        let mut tag = self.q("ownTag", json!(["followup", l["id"]]));
        if tag.is_null() {
            tag = json!({"rule":"followup","decided_by":"old"})
        }
        self.route_row(plus(json!({"event":event,"source":"followup","from":f["from"],"target":"lane","lane":l["id"],"thread":tid,"followup":id,"note":format!("follow-up {id} of {event} (due {})",s(&f["due_iso"]))}),tag),&ev,&V::Null);
        self.log("lane.followup.fire",json!({"lane":l["id"],"thread":tid,"followup":id,"origin_event":event,"event":event,"due":f["due_iso"],"late_s":((self.now-n(&f["due"])) as f64/1000.+0.5).floor() as i64}));
        self.dispatch(&ev, &l, json!({"rule":"followup"}));
        extend(
            &mut self.state["followups"][id],
            json!({"state":"fired","fired":iso(self.now),"fired_event":event}),
        );
    }
    pub fn followup_write(&self, f: &V) -> V {
        let mut links = item_links(&self.ev(s(&f["event"])));
        if yes(&f["run_id"]) {
            links.push(json!({"kind":"run","value":f["run_id"]}))
        }
        let due = n(&f["due"]);
        json!({"key":f["id"],"item":own_item(s(&f["lane"]),&check_text(f,due),Some(due),V::Array(links))})
    }
    pub fn withdraw_check(&mut self, f: &V, row: &V) {
        let id = if !row["id"].is_null() {
            &row["id"]
        } else {
            &f["onsen_item_id"]
        };
        self.send(
            "writeItem",
            plus(
                self.followup_write(f),
                some(json!({"outcome":"withdrawn","id":id})),
            ),
        );
        let live = &mut self.state["followups"][s(&f["id"])];
        live["onsen"] = json!("withdrawn");
        if row["version"].is_null() {
            remove(live, "withdrawn_version")
        } else {
            live["withdrawn_version"] = row["version"].clone()
        }
    }
    pub fn queued_check(&self, f: &V) -> Option<&V> {
        if f["onsen"] != "submitted" {
            return None;
        }
        self.queued(s(&f["event"])).filter(|run| {
            run["state"] == "queued"
                && run["ev"]["followup"] == f["id"]
                && refs(&run["ev"]).iter().any(|r| !self.owned(r))
        })
    }
    fn submit_check(&mut self, f: &V) {
        self.send("writeItem", self.followup_write(f));
        self.state["followups"][s(&f["id"])]["onsen"] = json!("submitted")
    }
    pub fn submit_staged_checks(&mut self, run: &str) -> bool {
        if !self.item_writer() {
            return false;
        }
        let mut changed = false;
        for key in keys(&self.state["followups"]) {
            let f = self.state["followups"][key].clone();
            if f["run"] == run && f["onsen"] == "awaiting_receipt" && f["state"] == "pending" {
                self.submit_check(&f);
                changed = true
            }
        }
        if changed {
            self.save()
        }
        changed
    }
    pub fn resume_self_items(&mut self) {
        if self.state.is_null() || !self.item_writer() {
            return;
        }
        for key in keys(&self.state["followups"]) {
            let mut f = self.state["followups"][&key].clone();
            if yes(&f["onsen"]) && !yes(&f["onsen_item_id"]) {
                let id = self.q("writtenItemId", f["id"].clone());
                if !id.is_null() {
                    f["onsen_item_id"] = id.clone();
                    self.state["followups"][&key]["onsen_item_id"] = id
                }
            }
            if f["state"] == "ended" && f["onsen"] == "submitted" {
                self.withdraw_check(&f, &V::Null)
            }
            if f["state"] != "pending" || yes(&f["local_reminder"]) || f["onsen"] == "submitted" {
                continue;
            }
            if f["onsen"] == "awaiting_receipt"
                && self
                    .queued(s(&f["event"]))
                    .is_some_and(|it| it["run"] == f["run"])
            {
                continue;
            }
            self.submit_check(&f)
        }
        self.save();
        for e in self.ports.rows("event") {
            if obs(&e).iter().any(|o| resumable_promise(o, self.now)) {
                self.note(s(&e["id"]), json!({}))
            }
        }
    }
    /// Called by the take decoder after not_before. No claim is made here.
    pub fn route_own_item(&mut self, row: &V, item: &V) -> bool {
        if row["from"] != row["member"] || !matches!(s(&row["kind"]), "self" | "keepwarm") {
            return false;
        }
        if row["kind"] == "self" {
            let mut waiting = vec![];
            let mut found = None;
            for key in keys(&self.state["followups"]) {
                let f = &self.state["followups"][key];
                if f["onsen_item_id"] == row["id"] {
                    found = Some(f.clone());
                    break;
                }
                if f["lane"] == row["session_id"] && yes(&f["onsen"]) && !yes(&f["onsen_item_id"]) {
                    waiting.push(f["id"].clone())
                }
            }
            if let Some(f) = found {
                if f["state"] == "ended" {
                    if self.item_writer()
                        && row["state"] == "waiting"
                        && f["withdrawn_version"] != row["version"]
                    {
                        self.withdraw_check(&f, row);
                        self.save()
                    }
                    return true;
                }
                if row["reason"] != "reassigned" {
                    if self.queued(s(&f["event"])).is_some() {
                        self.rt.waiting_events.insert(strval(&f["event"]));
                        return true;
                    }
                    self.fire_followup(&f, item);
                    self.save();
                    return true;
                }
            } else if !waiting.is_empty() && yes(&self.q("hasPendingItemCreate", V::Array(waiting)))
            {
                self.rt.waiting_id = true;
                return true;
            }
        }
        let text = own_text(item, &row["payload"]["text"]);
        let ev = json!({"id":self.item_event_id(item),"source":"mesh","from":row["from"],"text":text,"no_reply":true,"item_kind":row["kind"],"meta":{},"notif":{"method":"notifications/claude/channel","params":{"content":text}},"onsen_items":[item]});
        if self.inbound_correction(row, &ev, item) {
            return true;
        }
        let l = self.lane(s(&row["session_id"]));
        if yes(&item["main"]) {
            self.route_main_item(&ev);
        } else if !l.is_null() && l["status"] != "closed" && row["reason"] != "reassigned" {
            self.dispatch(&ev, &l, json!({"rule":"onsen-self"}));
        } else {
            self.only_main(
                &ev,
                &json!({"target":"main","rule":format!("onsen-{}",s(&row["kind"]))}),
            )
        }
        true
    }
    pub fn route_resume(&mut self, item: &V, text: &str) {
        self.send("routeResume", json!([item, text]));
    }
    pub fn resume_delivered(&self, id: &str) -> bool {
        yes(&self.q("inSession", json!(id)))
            || self.ports.rows("msg").iter().any(|r| {
                matches!(s(&r["state"]), "bound" | "done")
                    && refs(r).iter().any(|x| x["onsen_item_id"] == id)
            })
    }
    pub fn resume_notification(content: &str) -> V {
        json!({"method":"notifications/claude/channel","params":{"content":content,"meta":{"chat_id":"lanes","user":"lanes","via":"lanes","no_reply":"true"}}})
    }
    pub fn retire_item_receipts(&mut self) {
        for e in self.ports.rows("event") {
            if !refs(&e).is_empty() && obs(&e).iter().any(pending_receipt) {
                self.patch(
                    s(&e["id"]),
                    pending_receipt,
                    json!({"state":"waived","by":"Onsen Item"}),
                )
            }
        }
    }
    pub fn connector_changed(&mut self, can_receive: bool, ready: bool) {
        if can_receive {
            self.retire_item_receipts();
            self.resume_self_items();
            if ready {
                self.send("claimsStart", V::Null);
                self.send("peekReset", V::Null);
                self.send("reportCommands", V::Null);
            }
            self.send("keepwarmStart", V::Null);
            self.send("keepwarmRun", V::Null);
        } else {
            self.send("peekStop", V::Null);
            self.send("keepwarmStop", V::Null);
        }
        self.delivery_mode_changed();
        self.send("registryStatusChanged", V::Null);
    }
    pub fn offer_missed(&mut self, id: &str, outcome: Option<&str>) {
        self.send("offerMissed", json!([id, outcome.unwrap_or("not_taken")]));
    }
    pub fn unbound_outcome(&self, id: &str) -> String {
        or(&self.q("unboundOutcome", json!(id)), "not_taken").into()
    }
    pub fn item_write_settled(&mut self, write: &V, row: &V) {
        self.send("itemWriteSettled", json!([write, row]));
    }
}
