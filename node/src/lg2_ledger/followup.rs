//! A44. Each check belongs to the original event, including its first receipt.
use super::*;
fn variable(b: &[u8], i: usize) -> usize {
    let r = &b[i..];
    let digits = |at: usize, n: usize| {
        r.get(at..at + n)
            .is_some_and(|t| t.iter().all(u8::is_ascii_digit))
    };
    if digits(0, 4)
        && r.get(4) == Some(&b'-')
        && digits(5, 2)
        && r.get(7) == Some(&b'-')
        && digits(8, 2)
    {
        return 10;
    }
    for n in [2, 1] {
        if digits(0, n) && r.get(n) == Some(&b':') && digits(n + 1, 2) {
            return n + if r.get(n + 3) == Some(&b':') && digits(n + 4, 2) {
                6
            } else {
                3
            };
        }
    }
    let word = |c: u8| c.is_ascii_alphanumeric() || c == b'_';
    if i == 0 || !word(b[i - 1]) {
        for p in ["fu", "run", "ev", "mesh"] {
            if r.get(..p.len())
                .is_some_and(|x| x.eq_ignore_ascii_case(p.as_bytes()))
            {
                let start = p.len() + usize::from(r.get(p.len()) == Some(&b'-'));
                let end = start
                    + r[start..]
                        .iter()
                        .take_while(|c| c.is_ascii_hexdigit())
                        .count();
                if end >= start + 2 && !r.get(end).is_some_and(|c| word(*c)) {
                    return end;
                }
            }
        }
    }
    0
}
pub fn fingerprint(outcome: &str, a: &V) -> String {
    let mut text = String::new();
    if let Some(t) = ["did", "summary", "happened"]
        .iter()
        .map(|k| s(&a[*k]))
        .find(|t| !t.trim().is_empty())
    {
        let mut skip = 0;
        for (i, c) in t.char_indices() {
            if i >= skip {
                let n = variable(t.as_bytes(), i);
                skip = i + n;
                text.push(if n == 0 { c } else { '#' })
            }
        }
    }
    format!(
        "{}|{}",
        outcome.trim().to_lowercase(),
        line(&text).to_lowercase()
    )
}
pub fn same(x: &str, y: &str) -> bool {
    let (Some((a, t)), Some((b, u))) = (x.split_once('|'), y.split_once('|')) else {
        return false;
    };
    if a != b || t.is_empty() || u.is_empty() {
        return false;
    }
    if t == u {
        return true;
    }
    let grams = |s: &str| {
        s.encode_utf16()
            .collect::<Vec<_>>()
            .windows(2)
            .map(|w| (w[0], w[1]))
            .collect::<HashSet<_>>()
    };
    let (x, y) = (grams(t), grams(u));
    let n = x.intersection(&y).count();
    n > 0 && n * 100 >= (x.len() + y.len() - n) * 85
}
fn text(f: &V, now: i64) -> String {
    format!("[車道事件｜後續檢查 {}｜thread {}｜原事件 {}]\n這是這條對話線先前排好的後續檢查，現在（{}）到時間了；排定時是 {}，要求 {} 分鐘後再看。\n當時留下的備註：{}\n這是同一件事的再一趟，不是新的事：Joey 已經有這件事的那一句。照備註與 runbook 重新檢查現況：條件還成立，就做可逆的小處理並確認結果（不可逆的事仍然只能 escalate）；真的還需要再等，可以再呼叫一次 followup。\n結果跟上一趟不同（outcome 變了：例如從 changed 變成恢復的 normal，或變成 failed）才用 notify_joey 告訴 Joey，並填 outcome；一樣的結果分流器會拒絕，不必再說。最後呼叫 receipt 收尾（不用再填 run_id：回執上一趟已送），happened / did / promised / needs_main 寫具體的數字與時間。",
    s(&f["id"]),s(&f["thread"]),s(&f["event"]),sim_time(now),sim_time(crate::render::parse_iso(s(&f["created"])).unwrap_or_default()),txt(&f["after_minutes"]),s(&f["note"]))
}
impl Lanes<'_> {
    fn cap(&self) -> f64 {
        self.live
            .followup_cap
            .filter(|c| *c != 0. && !c.is_nan())
            .unwrap_or(4.)
            .max(1.)
    }
    fn queued_check(&self, f: &V) -> bool {
        let q = self.queue(s(&f["event"]));
        f["onsen"] == "submitted"
            && q["state"] == "queued"
            && q["ev"]["followup"] == f["id"]
            && list(&q["ev"]["onsen_items"])
                .iter()
                .any(|r| !self.io.owns(s(&r["onsen_item_id"])))
    }
    fn chain_end(&mut self, lane: &V, tok: &mut V, why: &str, runs: i64) {
        if truth(&tok["chainEnded"]) {
            return;
        }
        tok["chainEnded"] = json!(true);
        let cap = self.cap();
        let th = s(&lane["thread"]);
        let id = s(&tok["evId"]);
        let text = if why == "cap" {
            format!("對話線 {th} 的後續檢查連續跑了 {runs} 次，到上限（{cap}）：不再排下一次，這條線等新事件或 Joey。")
        } else {
            format!("對話線 {th} 的後續檢查這一次的結果跟上一次一樣（已跑 {runs} 次後續檢查）：不再排下一次，這條線等新事件或 Joey。")
        };
        self.io
            .note(id, json!({"chain_end":why,"chain_runs":runs}), false);
        self.io.ledger(json!({"lane":lane["id"],"thread":th,"event":id,"kind":"fyi","text":text,"refs":{"followup_chain_ended":why,"runs":runs,"cap":cap}}));
        self.io.log(
            "lane.followup.chain_end",
            json!({"lane":lane["id"],"thread":th,"event":id,"why":why,"runs":runs,"cap":cap}),
        );
    }
    pub fn schedule(&mut self, lane: &V, tok: &mut V, a: &V) -> String {
        let pending = values(&self.state["followups"])
            .filter(|f| {
                f["thread"] == lane["thread"]
                    && (f["state"] == "pending" || self.live.taking && self.queued_check(f))
            })
            .count();
        let after = number(&a["after_minutes"]);
        let note = cut(&line(s(&a["note"])), 600);
        if !(1.0..=240.).contains(&after) {
            return "followup refused: after_minutes must be a number from 1 to 240 (minutes from now)".into();
        }
        if note.is_empty() {
            return "followup refused: note is required: what to check again and what to do if the condition still holds".into();
        }
        if pending >= 3 {
            return format!("followup refused: this thread already has {pending} pending follow-ups (max 3); finish, or escalate to the main");
        }
        let chain = if truth(&tok["followup"]) {
            self.state["followups"][s(&tok["followupId"])]["chain"]
                .as_i64()
                .unwrap_or(1)
                + 1
        } else {
            1
        };
        let cap = self.cap();
        if truth(&tok["unchanged"]) {
            self.chain_end(lane, tok, "no-change", chain - 1);
            return "followup refused: your outcome in this run is the same as the previous run's on this thread, so nothing new is being waited for. Do not schedule another check. Close this run (notify_joey with where it stands, then receipt); the thread waits for a new event or for Joey.".into();
        }
        if chain as f64 > cap {
            self.chain_end(lane, tok, "cap", chain - 1);
            return format!("followup refused: this thread's follow-up chain has already run {} follow-up runs (cap {cap}) with nothing new in between. Do not schedule another. Close this run (notify_joey with where it stands and what you are waiting for, then receipt); the thread waits for a new event or for Joey.",chain-1);
        }
        let id = format!("fu-{}", hex(3));
        let ev = s(&tok["evId"]);
        let due = self.now + (after * 60000.) as i64;
        let run = self.event(ev);
        let mut f = json!({"id":id,"thread":lane["thread"],"lane":lane["id"],"event":ev,"run":tok["runId"],
            "run_id":list(&run["obligations"]).iter().find(|o|o["kind"]=="receipt").map(|o|&o["run_id"]),
            "trigger":tok["trigger"],"cls":tok["cls"],"from":self.queue(ev)["ev"]["from"].as_str().unwrap_or("scheduler"),
            "after_minutes":after,"note":note,"created":iso(self.now),"due":due,"due_iso":iso(due),"state":"pending","chain":chain});
        let writer = self.live.taking && self.live.writer;
        let staged = writer && truth(&tok["followup"]) && !truth(&tok["receipt"]);
        if staged {
            f["onsen"] = json!("awaiting_receipt")
        }
        self.state["followups"][&id] = f;
        self.save();
        if writer && !staged {
            self.write_check(&id, false, &V::Null);
            self.save()
        }
        let when = sim_time(due);
        self.io.ledger(json!({"lane":lane["id"],"thread":lane["thread"],"event":ev,"kind":"action","text":format!("排了後續檢查 {id}：{after} 分鐘後（{when}）再查：{note}"),"refs":{"followup":id,"due":iso(due),"after_minutes":after}}));
        self.io.log("lane.followup",json!({"lane":lane["id"],"thread":lane["thread"],"event":ev,"followup":id,"after_minutes":after,"due":iso(due),"note":cut(&note,200)}));
        format!("followup {id} scheduled for {when}. A follow-up lane starts on this thread then. Now close this run as usual.")
    }
    pub(super) fn write_check(&mut self, id: &str, withdraw: bool, row: &V) {
        let f = &self.state["followups"][id];
        let mut refs = list(&self.event(s(&f["event"]))["onsen_items"])
            .iter()
            .map(|r| json!({"kind":"item","value":r["onsen_item_id"]}))
            .collect::<Vec<_>>();
        if truth(&f["run_id"]) {
            refs.push(json!({"kind":"run","value":f["run_id"]}))
        }
        let due = number(&f["due"]) as i64;
        let mut write = json!({"key":id,"item":{"kind":"self","session_id":f["lane"],"body":{"format":"markdown","text":text(f,due)},"refs":refs,"not_before":iso(due),"deadline":null,"expires_at":null}});
        if withdraw {
            write["outcome"] = json!("withdrawn");
            let item = or(&row["id"], &f["onsen_item_id"]);
            if !item.is_null() {
                write["id"] = item.clone()
            }
        }
        self.io.post("recordItemWrite", write);
        let f = &mut self.state["followups"][id];
        f["onsen"] = json!(if withdraw { "withdrawn" } else { "submitted" });
        if withdraw {
            if row["version"].is_null() {
                remove(f, "withdrawn_version")
            } else {
                f["withdrawn_version"] = row["version"].clone()
            }
        }
    }
    fn submit_staged(&mut self, run: &str) -> bool {
        if !self.live.taking || !self.live.writer {
            return false;
        }
        let ids: Vec<_> = values(&self.state["followups"])
            .filter(|f| {
                f["run"] == run && f["onsen"] == "awaiting_receipt" && f["state"] == "pending"
            })
            .map(|f| txt(&f["id"]))
            .collect();
        if ids.is_empty() {
            return false;
        }
        for id in ids {
            self.write_check(&id, false, &V::Null)
        }
        self.save();
        true
    }
    pub fn end_run_checks(&mut self, q: &V) {
        if let Some(run) = q["run"].as_str() {
            self.submit_staged(run);
        }
        if self.live.waiting_events.remove(s(&q["ev"]["id"])) {
            self.io.post("gateOpen", V::Null)
        }
    }
    pub fn check_receipt(
        &mut self,
        lane: &V,
        tok: &mut V,
        outcome: &str,
        args: &V,
    ) -> &'static str {
        let fp = fingerprint(outcome, args);
        let th = s(&lane["thread"]);
        let t = &mut self.state["threads"][th];
        let prev = t["fu_fp"].clone();
        let changed = !t.is_null() && prev != fp;
        if !t.is_null() {
            t["fu_fp"] = json!(fp)
        }
        let unchanged = truth(&tok["followup"]) && same(s(&prev), &fp);
        let mut suffix = "";
        if unchanged {
            tok["unchanged"] = json!(true);
            let dropped: Vec<_> = values(&self.state["followups"])
                .filter(|f| {
                    f["thread"] == th
                        && f["run"] == tok["runId"]
                        && (f["state"] == "pending" || self.queued_check(f))
                })
                .cloned()
                .collect();
            for f in &dropped {
                merge(
                    &mut self.state["followups"][s(&f["id"])],
                    json!({"state":"ended","ended":"no-change"}),
                )
            }
            if !dropped.is_empty() {
                self.save()
            }
            for f in &dropped {
                if self.queued_check(f) {
                    self.end_queued(
                        s(&f["event"]),
                        "dropped",
                        json!({"why":"followup ended before delivery"}),
                    )
                }
                if self.live.taking && self.live.writer && f["onsen"] == "submitted" {
                    self.write_check(s(&f["id"]), true, &V::Null)
                }
            }
            if let Some(n) = dropped
                .iter()
                .map(|f| f["chain"].as_i64().unwrap_or(1))
                .max()
            {
                self.chain_end(lane, tok, "no-change", n - 1);
                suffix="; the follow-up you scheduled in this run was cancelled: your outcome is the same as the previous run's, so this thread now waits for a new event or Joey"
            }
            self.save();
        }
        if !self.submit_staged(s(&tok["runId"])) && !unchanged && changed {
            self.io.save(self.state, true)
        }
        suffix
    }
    pub(super) fn end_queued(&mut self, ev: &str, reason: &str, fields: V) {
        if let Some(q) = self.live.queue.remove(ev) {
            if truth(&q["rid"]) {
                self.io.post(
                    "runExited",
                    json!({"item":q,"reason":reason,"fields":fields}),
                )
            }
            self.end_run_checks(&q)
        }
    }
    pub fn followup_tick(&mut self) {
        let mut due: Vec<_> = values(&self.state["followups"])
            .filter(|f| f["state"] == "pending" && number(&f["due"]) <= self.now as f64)
            .cloned()
            .collect();
        due.sort_by_key(|f| (number(&f["due"]) as i64, txt(&f["created"])));
        let mut changed = false;
        for f in due {
            if truth(&f["onsen"])
                || (self.live.checking || self.live.taking) && !truth(&f["local_reminder"])
                || self.live.queue.contains_key(s(&f["event"]))
            {
                continue;
            }
            self.fire(&f, None);
            changed = true
        }
        if changed {
            self.save()
        }
    }
    pub(super) fn fire(&mut self, f: &V, item: Option<&V>) {
        let (th, ev, id) = (s(&f["thread"]), s(&f["event"]), s(&f["id"]));
        let mut lane = txt(&self.state["threads"][th]["lane"]);
        if self.lane(&lane).is_null() || self.lane(&lane)["status"] == "closed" {
            let Some(id) = self.io.new_lane(self.state, "reflex", json!({"thread":th})) else {
                return;
            };
            lane = id
        }
        let mut body = Vec::new();
        if let Some(item) = item {
            if truth(&item["note"]) {
                body.push(txt(&item["note"]))
            }
            if truth(&item["half_done"]) {
                body.push("上一回合被打斷，接著做。".into())
            }
        }
        body.push(text(f, self.now));
        let mut event = json!({"id":ev,"source":"mesh","from":f["from"],"text":txt(or(&self.event(ev)["text"],&f["note"])),"meta":{},"notif":{"method":"","params":{}},"thread":th,"trigger":f["trigger"],"cls":f["cls"],"followup":id,"synthetic":body.join("\n")});
        if let Some(r) = item {
            event["onsen_items"] = json!([r]);
        }
        self.route(
            "followup",
            &event,
            &lane,
            "followup",
            &format!("follow-up {id} of {ev} (due {})", s(&f["due_iso"])),
        );
        self.io.log("lane.followup.fire",json!({"lane":lane,"thread":th,"followup":id,"origin_event":ev,"event":ev,"due":f["due_iso"],"late_s":(self.now-number(&f["due"]) as i64+500).div_euclid(1000)}));
        self.io.post(
            "dispatch",
            json!({"ev":event,"lane":lane,"rule":"followup"}),
        );
        merge(
            &mut self.state["followups"][id],
            json!({"state":"fired","fired":iso(self.now),"fired_event":ev}),
        );
    }
}
