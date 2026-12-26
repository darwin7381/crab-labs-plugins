use super::*;

pub(super) fn clean_id(t: &str) -> String {
    t.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || "_.-".contains(c) {
                c
            } else {
                '_'
            }
        })
        .collect()
}
pub(super) fn light(ev: &V) -> V {
    let mut e = ev.clone();
    remove(&mut e, "ledger_text");
    e["notif"] = json!({"method":s(&ev["notif"]["method"]),"params":{}});
    e
}
pub(super) fn run_events(it: &V) -> Vec<V> {
    let mut ids = HashSet::new();
    std::iter::once(&it["ev"])
        .chain(arr(&it["extra"]))
        .chain(arr(&it["steered"]))
        .filter(|e| !e.is_null() && ids.insert(s(&e["id"])))
        .cloned()
        .collect()
}
pub(super) fn run_refs(it: &V) -> Vec<V> {
    run_events(it).iter().flat_map(refs).cloned().collect()
}
fn coalescible(ev: &V) -> bool {
    ev["source"] == "mesh"
        && !yes(&ev["synthetic"])
        && !yes(&ev["fanout"])
        && !yes(&ev["meta"]["run_id"])
        && !matches!(s(&ev["from"]), "alert-dispatcher" | "scheduler" | "main")
}
fn fraction(x: f64) -> Option<f64> {
    (x.is_finite() && x >= 0.).then_some(if x > 1. { x / 100. } else { x })
}
impl<P: Ports> Router<P> {
    pub(super) fn ensure_thread(&mut self, id: &str, lane: &V, peer: &V, hops: i64) {
        if self.state["threads"][id].is_null() {
            self.state["threads"][id] = json!({"id":id,"lane":lane,"peer":peer,"hops":hops,"tokens":0,"created":iso(self.now),"last":iso(self.now)})
        }
    }
    pub fn new_lane(&mut self, kind: &str, opts: V) -> V {
        let count = n(&self.state["counters"][kind]) + 1;
        self.state["counters"][kind] = json!(count);
        let id = format!("{}.{kind}.{count}", self.conf.name);
        let tid = opts["thread"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| format!("{}#t-{}", self.conf.name, hex(3)));
        let sid = uuid();
        let lane = plus(
            json!({"id":id,"kind":kind,"n":count,"session_id":sid,"thread":tid,"status":"new","created":iso(self.now),"last":iso(self.now),"transcript":self.transcripts.join(format!("{sid}.jsonl")),"runs":0,"tokens_in":0,"tokens_out":0}),
            some(opts.clone()),
        );
        self.state["lanes"][&id] = lane.clone();
        self.rt.lane_order.push(id.clone());
        self.ensure_thread(&tid, &json!(id), &V::Null, 0);
        if !yes(&self.state["threads"][&tid]["lane"]) {
            self.state["threads"][&tid]["lane"] = json!(id)
        }
        self.send("newLane", json!(id));
        if !yes(&opts["thread"]) && kind != "reflex" {
            let patch=self.send("stampKey",json!({"thread":tid,"kind":"item","key":tid,"title":or(&lane["title"],kind_name(kind))}));
            extend(&mut self.state["threads"][&tid], patch)
        }
        self.save();
        lane
    }
    pub(super) fn fresh_run(&mut self, tid: &str) {
        let t = &mut self.state["threads"][tid];
        t["fresh_base"] = json!(n(&t["fresh"]));
        t["hops"] = json!(0)
    }
    pub(super) fn route_row(&mut self, row: V, ev: &V, d: &V) {
        self.send("routeRow", json!({"row":row,"ev":ev,"decision":d}));
    }
    pub(super) fn summary(&self, tid: &str) -> String {
        let rows = self.q("summaryRows", json!({"thread":tid,"tail":12}));
        arr(&rows)
            .iter()
            .rev()
            .take(12)
            .rev()
            .map(|e| {
                let d = self.q("digestLine", e.clone());
                let line = or(&d["line"], s(&d));
                line.strip_prefix("• ")
                    .map(|rest| format!("- {rest}"))
                    .unwrap_or_else(|| line.to_string())
            })
            .collect::<Vec<_>>()
            .join("\n")
    }
    pub fn busy(&self, lane: &str) -> bool {
        self.running.contains_key(lane)
            || self
                .queue
                .iter()
                .any(|i| i["lane"] == lane && i["state"] != "done")
    }
    pub(super) fn queued(&self, id: &str) -> Option<&V> {
        self.queue.iter().find(|i| i["ev"]["id"] == id)
    }
    pub(super) fn record(&mut self, ev: &V, params: V) -> V {
        let row = self.send("recordInbound", plus(params, json!({"ev":ev})));
        if !self.rt.view.is_empty() {
            self.write_open_handoffs()
        }
        row
    }
    pub(super) fn open_lane_event(&mut self, ev: &V, l: &V) {
        if !self.ev(s(&ev["id"])).is_null() {
            return;
        }
        let cls = self.q("evClassOf", json!([ev, l]));
        let task = yes(&ev["fanout"]) || matches!(s(&l["kind"]), "curator" | "synthesis" | "mail");
        let duties = self.q("eventObligations", json!([ev, cls, task]));
        self.record(ev,json!({"class":cls,"owner":l["id"],"lane":l["id"],"thread":l["thread"],"obligations":duties}));
    }
    pub fn dispatch(&mut self, ev: &V, l: &V, base: V) -> V {
        if l.is_null() || l["status"] == "closed" {
            return plus(
                base,
                json!({"target":"main","note":"lane missing/closed → main"}),
            );
        }
        let id = s(&l["id"]);
        let tid = s(&l["thread"]);
        let priority = if yes(&base["critical"]) { 0 } else { 5 };
        if self.old(l) && l["kind"] == "reflex" {
            let fresh = self.new_lane("reflex", json!({"thread":tid}));
            self.state["threads"][tid]["lane"] = fresh["id"].clone();
            self.save();
            self.enqueue(ev, s(&fresh["id"]), priority, Some(self.summary(tid)));
            return plus(
                base,
                json!({"target":"lane","lane":fresh["id"],"note":format!("{id} too old → fresh lane with ledger summary")}),
            );
        }
        let busy = self.running.contains_key(id);
        if busy && self.steerable(ev, l) {
            if let Some(d) = self.steer_run(ev, l) {
                return plus(base, d);
            }
        }
        self.enqueue(ev, id, priority, None);
        let prefix = if busy {
            "queued behind the running run; then resume"
        } else if n(&l["runs"]) > 0 {
            "resume"
        } else {
            "new session"
        };
        plus(
            base,
            json!({"target":"lane","lane":id,"note":format!("{prefix} {}",s(&l["session_id"]))}),
        )
    }
    pub fn enqueue(&mut self, ev: &V, id: &str, priority: i64, mut summary: Option<String>) {
        let l = self.lane(id);
        if summary.is_none()
            && l["kind"] == "mail"
            && yes(&l["prev_thread"])
            && n(&l["runs"]) == 0
            && !yes(&l["summary_given"])
        {
            summary = Some(self.summary(s(&l["prev_thread"]))).filter(|v| !v.is_empty());
            self.state["lanes"][id]["summary_given"] = json!(true);
            self.save()
        }
        let mut it = json!({"ev":ev,"lane":id,"state":"queued","attempts":0,"priority":priority,"summary":summary,"enqueued":iso(self.now)});
        let tid = s(&l["thread"]);
        if !arr(&self.state["threads"][tid]["repeats"]).is_empty() {
            it["extra"] = std::mem::replace(&mut self.state["threads"][tid]["repeats"], json!([]));
            self.save()
        }
        if !l.is_null() {
            self.open_lane_event(ev, &l)
        }
        self.queue_run(it);
        self.pump()
    }
    pub fn queue_run(&mut self, mut it: V) {
        self.rt.run_seq += 1;
        let rid = format!(
            "{}#{}{}",
            s(&it["ev"]["id"]),
            b36(self.now as u64),
            b36(self.rt.run_seq)
        );
        it["rid"] = json!(rid);
        it["state"] = json!("queued");
        remove(&mut it, "pid");
        let lights = |k: &str| {
            it[k]
                .as_array()
                .map(|a| a.iter().map(light).collect::<Vec<_>>())
        };
        let mut f = json!({"ev":light(&it["ev"]),"priority":it["priority"],"summary":it["summary"],"enqueued":it["enqueued"],"extra":lights("extra"),"deaths":it["deaths"],"not_before":it["not_before"],"steered":lights("steered")});
        if yes(&it["reconnect"]) {
            f["reconnect"] = json!(true)
        }
        self.run_record(&it, "queued", f);
        if let Some(q) = self
            .queue
            .iter_mut()
            .find(|q| q["ev"]["id"] == it["ev"]["id"])
        {
            *q = it
        } else {
            self.queue.push(it)
        }
    }
    pub(super) fn run_record(&mut self, it: &V, state: &str, fields: V) {
        if yes(&it["rid"]) {
            self.ports.write("run",s(&it["rid"]),state,plus(json!({"event":it["ev"]["id"],"lane":it["lane"],"attempt":n(&it["attempts"])+i64::from(state=="queued")}),fields))
        }
    }
    pub fn end_run(&mut self, it: &V, reason: &str, fields: V) {
        self.run_record(it, "exited", plus(json!({"reason":reason}), fields));
        let id = s(&it["ev"]["id"]);
        self.queue
            .retain(|q| q["ev"]["id"] != id || q["rid"] != it["rid"]);
        if yes(&it["run"]) {
            self.submit_staged_checks(s(&it["run"]));
        }
        if self.rt.waiting_events.remove(id) {
            self.gate_open()
        }
    }
    fn coalesce(&mut self, it: &mut V, waiting: &[V]) {
        if !coalescible(&it["ev"]) || n(&it["attempts"]) > 0 {
            return;
        }
        let l = self.lane(s(&it["lane"]));
        if l.is_null() || yes(&l["critical"]) {
            return;
        }
        let more = waiting
            .iter()
            .filter(|o| {
                o["rid"] != it["rid"]
                    && o["lane"] == it["lane"]
                    && n(&o["attempts"]) == 0
                    && o["ev"]["from"] == it["ev"]["from"]
                    && coalescible(&o["ev"])
                    && self
                        .queued(s(&o["ev"]["id"]))
                        .is_some_and(|q| q["state"] == "queued" && q["rid"] == o["rid"])
            })
            .collect::<Vec<_>>();
        if more.is_empty() {
            return;
        }
        for o in &more {
            push(&mut it["extra"], o["ev"].clone())
        }
        self.run_record(
            it,
            "queued",
            json!({"extra":arr(&it["extra"]).iter().map(light).collect::<Vec<_>>()}),
        );
        let id = s(&it["ev"]["id"]);
        for o in &more {
            self.end_run(o, "merged", json!({"into":id}));
            let ev = &o["ev"];
            self.send(
                "settleUnrun",
                json!([ev["id"], "merged", format!("coalesced into {id}"), id]),
            );
            self.route_row(json!({"event":ev["id"],"source":ev["source"],"from":ev["from"],"rule":"coalesced","target":"lane","lane":it["lane"],"thread":l["thread"],"into":id,"note":format!("handled in the same run as {id}")}),ev,&V::Null)
        }
        self.log("lane.coalesced",json!({"lane":it["lane"],"event":id,"with":more.iter().map(|o|&o["ev"]["id"]).collect::<Vec<_>>()}))
    }
    pub fn quota_used(&self) -> Option<f64> {
        if let Some(x) = &self.conf.lanes_quota_used {
            if *x != "" {
                return num(x).and_then(fraction);
            }
        }
        let f = self
            .conf
            .lanes_quota_file
            .clone()
            .unwrap_or_else(|| self.dir.join("run/quota.json"));
        let j: V = serde_json::from_slice(&std::fs::read(f).ok()?).ok()?;
        if j.is_number() {
            return fraction(num(&j)?);
        }
        if parse_iso(s(&j["at"])).is_some_and(|at| {
            self.now - at > self.conf.lanes_quota_max_age_min.unwrap_or(30) * 60000
        }) {
            return None;
        }
        for k in ["used", "weekly_used", "weekly_used_pct", "used_pct"] {
            if !j[k].is_null() {
                return fraction(num(&j[k])? / if k.ends_with("_pct") { 100. } else { 1. });
            }
        }
        None
    }
    pub fn slots(&mut self) -> i64 {
        let cap = self.conf.lanes_max.unwrap_or(4);
        let used = self.quota_used();
        let slots = match used {
            Some(x) if x >= self.conf.lanes_quota_one_slot_at.unwrap_or(0.9) => 1.min(cap),
            Some(x) if x >= self.conf.lanes_quota_half_at.unwrap_or(0.75) => 1.max((cap + 1) / 2),
            _ => cap,
        };
        if self
            .rt
            .last_slots
            .replace(slots)
            .is_some_and(|last| last != slots)
        {
            let line = json!({"slots":slots,"quota_used":used,"cap":cap});
            self.line(plus(line.clone(), json!({"lane":"router","kind":"slots"})));
            self.log("lane.slots", line)
        }
        slots
    }
    pub fn model_for(&self, kind: &str) -> (String, &'static str) {
        if matches!(kind, "worker" | "fork") {
            let set = self
                .conf
                .lanes_model_worker
                .as_deref()
                .unwrap_or_default()
                .trim();
            if !set.is_empty() {
                return (set.into(), "LANES_MODEL_WORKER");
            }
            let m = self.q("genuineMainModel", V::Null);
            if yes(&m) {
                return (strval(&m), "main");
            }
        }
        (
            self.conf
                .lanes_model
                .clone()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "claude-sonnet-5-6".into()),
            "LANES_MODEL",
        )
    }
    fn lane_may_take(&mut self, it: &mut V, l: &V) -> bool {
        if l.is_null() {
            return true;
        }
        let last = n(&l["last_limit_refusal"]);
        let mut keeper = self.q("usageWall", json!(last));
        if !(yes(&keeper["walled"]) || last != 0 && yes(&keeper["clearedMs"]))
            || self.q("genuineMainModel", V::Null) != self.model_for(s(&l["kind"])).0
        {
            keeper = V::Null
        }
        let walled = yes(&keeper["walled"]);
        remove(it, "keeperProbe");
        it["wallProbe"] = json!(last != 0 || walled);
        if !yes(&it["wallProbe"]) {
            return true;
        }
        let rs = run_refs(it);
        if rs.is_empty() {
            return false;
        }
        let clear = n(&keeper["clearedMs"]);
        if !walled
            && last != 0
            && clear != 0
            && clear >= last / 1000 * 1000
            && clear > n(&l["keeper_clear_used"])
        {
            it["keeperProbe"] = json!(clear);
            return true;
        }
        if walled
            && rs
                .iter()
                .any(|r| s(&r["reason"]).starts_with("usage_limit"))
        {
            return false;
        }
        let refused = last.max(n(&keeper["lastWallMs"]));
        if self.now >= refused + 60000 {
            return true;
        }
        self.send("dueAt", json!(refused + 60000));
        false
    }
    fn holder(&mut self, sid: &str, resume: bool) -> Option<i64> {
        if sid.is_empty() {
            return None;
        }
        let lock = self
            .dir
            .join("run/sid")
            .join(format!("{}.pid", clean_id(sid)));
        if let Some(pid) = std::fs::read_to_string(lock)
            .ok()
            .and_then(|p| p.trim().parse::<i64>().ok())
        {
            if pid > 0
                && pid != std::process::id() as i64
                && yes(&self.q("pidAlive", json!(pid)))
                && arr(&self.q("argv", json!(pid)))
                    .iter()
                    .map(s)
                    .collect::<Vec<_>>()
                    .join(" ")
                    .contains(sid)
            {
                return Some(pid);
            }
        }
        if !resume {
            return None;
        }
        if self
            .rt
            .sessions
            .as_ref()
            .is_none_or(|(t, _)| self.now - *t >= 2000)
        {
            self.rt.sessions = Some((self.now, self.q("sessionPids", V::Null)))
        }
        let pid = self.rt.sessions.as_ref()?.1[sid].as_i64()?;
        yes(&self.q("pidAlive", json!(pid))).then_some(pid)
    }
    fn session_busy(&mut self, l: &V, it: &V) -> bool {
        if l.is_null() || l["kind"] == "fork" && n(&l["runs"]) == 0 && yes(&l["fork_from"]) {
            return false;
        }
        let sid = s(&l["session_id"]);
        let resume = n(&l["runs"]) > 0 || std::path::Path::new(s(&l["transcript"])).exists();
        let Some(holder) = self.holder(sid, resume) else {
            self.rt.busy.remove(sid);
            return false;
        };
        if self.rt.busy.insert(sid.into(), holder) != Some(holder) {
            let info =
                json!({"lane":l["id"],"event":it["ev"]["id"],"session_id":sid,"holder":holder});
            self.line(plus(info.clone(), json!({"kind":"session_busy"})));
            self.log("lane.session_busy", info);
            tracing::warn!("lanes: session {sid} of {} is live in process {holder}: {} waits (two processes on one id fork its history)",s(&l["id"]),s(&it["ev"]["id"]));
        }
        if self.rt.busy_retry.is_none() {
            let at = self.now + self.conf.lanes_session_busy_retry_ms.unwrap_or(5000);
            self.rt.busy_retry = Some(at);
            self.send("pumpAt", json!(at));
        }
        true
    }
    pub fn chat_fetched(&mut self, lane: &str, id: &str, block: V) {
        self.rt
            .chat
            .insert(id.into(), plus(block, json!({"at":self.now})));
        self.rt.fetching.remove(lane);
        self.pump()
    }
    pub fn started(&mut self, id: &str, run: Option<V>) {
        self.rt.starting.remove(id);
        if let Some(run) = run {
            self.running.insert(id.into(), run);
        }
    }
    pub fn pump(&mut self) {
        if self.rt.stopping {
            return;
        }
        if self.rt.busy_retry.is_some_and(|at| at <= self.now) {
            self.rt.busy_retry = None
        }
        let slots = self.slots();
        let mut waiting = self
            .queue
            .iter()
            .filter(|i| i["state"] == "queued")
            .cloned()
            .collect::<Vec<_>>();
        waiting.sort_by(|a, b| {
            n(&a["priority"])
                .cmp(&n(&b["priority"]))
                .then_with(|| s(&a["enqueued"]).cmp(s(&b["enqueued"])))
        });
        for q in &waiting {
            let id = s(&q["ev"]["id"]);
            let lane = s(&q["lane"]);
            let Some(mut it) = self
                .queued(id)
                .filter(|it| it["rid"] == q["rid"] && it["state"] == "queued")
                .cloned()
            else {
                continue;
            };
            if self.rt.starting.contains(lane)
                || self.running.contains_key(lane)
                || self.rt.fetching.contains_key(lane)
            {
                continue;
            }
            if n(&it["not_before"]) > self.now {
                self.send("pumpAt", json!(n(&it["not_before"]) + 10));
                continue;
            }
            if (self.running.len() + self.rt.fetching.len() + self.rt.starting.len()) as i64
                >= slots
            {
                break;
            }
            let l = self.lane(lane);
            if self.session_busy(&l, &it) || !self.lane_may_take(&mut it, &l) {
                continue;
            }
            if yes(&self.q("hasMainChat", V::Null))
                && self
                    .rt
                    .chat
                    .get(id)
                    .is_none_or(|c| self.now - n(&c["at"]) >= 30000)
            {
                self.rt.fetching.insert(lane.into(), id.into());
                self.rt.chat.retain(|_, c| self.now - n(&c["at"]) <= 120000);
                self.send("fetchMainChat", json!({"lane":lane,"event":id}));
                continue;
            }
            if !yes(&it["wallProbe"]) {
                self.coalesce(&mut it, &waiting)
            }
            if let Some(q) = self.queue.iter_mut().find(|q| q["rid"] == it["rid"]) {
                *q = it.clone()
            }
            if yes(&self.send("startRun", json!({"item":it,"chat":self.rt.chat.get(id)}))) {
                self.rt.starting.insert(lane.into());
                self.rt.chat.remove(id);
            }
        }
    }
}
impl<P: Ports> Router<P> {
    pub fn closed_note(&self, lane: &str) -> String {
        if yes(&self.state["lanes"][lane]["close_requested"]) {
            CLOSED.into()
        } else {
            format!("{lane} 在收下這件事之前已關閉。")
        }
    }
    pub fn release_lane_item(&mut self, ev: &V, lane: &str) {
        let note = json!({"note":self.closed_note(lane)});
        if yes(&self.state["lanes"][lane]["close_requested"]) {
            let mut changed = false;
            for r in refs(ev) {
                if !yes(&self.q("canReceive", V::Null))
                    || self.report(std::slice::from_ref(r), "reassigned", note.clone()) == 0
                {
                    self.state["pending_lane_returns"][s(&r["onsen_item_id"])] =
                        r["onsen_version"].clone();
                    changed = true;
                }
            }
            if changed {
                self.save()
            }
        } else {
            self.report(refs(ev), "reassigned", note);
        }
        self.send(
            "settleUnrun",
            json!([ev["id"], "dropped", "lane closed before delivery"]),
        );
    }
    pub fn release_closed_queue(&mut self, it: &V) -> bool {
        let (local, released): (Vec<_>, Vec<_>) =
            run_events(it).into_iter().partition(|e| refs(e).is_empty());
        if released.is_empty() {
            return false;
        }
        for ev in released {
            self.release_lane_item(&ev, s(&it["lane"]))
        }
        self.end_run(it, "closed", json!({"why":"lane closed before take"}));
        if let Some((first, rest)) = local.split_first() {
            let mut next = plus(it.clone(), json!({"ev":first,"extra":rest}));
            remove(&mut next, "steered");
            self.queue_run(next)
        }
        self.gate_open();
        true
    }
    pub fn sweep_queue(&mut self) {
        self.return_closed();
        self.pump()
    }
    pub fn return_closed(&mut self) {
        if !yes(&self.q("canReceive", V::Null)) || yes(&self.q("claimsBlocked", V::Null)) {
            return;
        }
        if let V::Object(pending) = self.state["pending_lane_returns"].clone() {
            for (id, version) in pending {
                if !self.rt.returning.insert(id.clone()) {
                    continue;
                }
                if yes(&self.q("taking", json!(id))) {
                    self.finish_return(&id, &version, false);
                    continue;
                }
                self.send("returnDetail",json!({"id":id,"version":version,"method":"GET","path":format!("/v1/items/{}",crate::onsen::encode(&id))}));
            }
        }
    }
    pub fn return_retry(&mut self) {
        self.rt.retry_returns = false;
        self.return_closed()
    }
    pub async fn return_detail(&mut self, id: &str, version: &V, detail: &V) {
        let done = match n(&detail["status"]) {
            404 => true,
            200 => {
                let row = &detail["json"]["data"];
                let r = self.q("itemRef", row.clone());
                if yes(&r["main"]) || !matches!(s(&row["state"]), "waiting" | "claimed") {
                    true
                } else if r.is_null() {
                    false
                } else {
                    let granted = if row["state"] == "waiting" {
                        let result = self.ports.request("receive", json!({"refs":[r]})).await;
                        arr(&result["given"]).contains(&json!(id))
                    } else {
                        yes(&self.q("ownsVersion", json!([id, version])))
                    };
                    granted && self.report(&[r], "reassigned", json!({"note":CLOSED})) == 1
                }
            }
            _ => false,
        };
        self.finish_return(id, version, done)
    }
    fn finish_return(&mut self, id: &str, version: &V, done: bool) {
        if done && self.state["pending_lane_returns"][id] == *version {
            remove(&mut self.state["pending_lane_returns"], id);
            self.save()
        }
        self.rt.returning.remove(id);
        if !self.rt.stopping
            && !self.state["pending_lane_returns"][id].is_null()
            && !self.rt.retry_returns
        {
            self.rt.retry_returns = true;
            self.send("retryReturnsAfter", json!(2000));
        }
    }
}
