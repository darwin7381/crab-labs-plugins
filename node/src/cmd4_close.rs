//! A62–64. The writer owns the run and the claim; its callbacks below stay
//! synchronous. GET, take, and topic I/O finish as updates on that same writer.
use super::{
    events::{clip, Scan},
    label,
    text::*,
    Absent, Commands, Live,
};
use crate::onsen::{encode, iso, Member};
use futures_util::future::BoxFuture;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::Write,
    os::unix::fs::DirBuilderExt,
    path::PathBuf,
    sync::Arc,
    time::Duration,
};

pub const CLOSED_NOTE: &str = "分身被關掉";
pub const BEFORE_DELIVERY: &str = "lane closed before delivery";

/// Adapter to the member's shared claims and take-mode receiver. report returns
/// the number accepted by the claim spool. A single waiting row uses receive.
pub trait Receiver: Send + Sync {
    fn can_receive(&self) -> bool;
    fn blocked(&self) -> bool;
    fn taking(&self, id: &str) -> bool;
    fn owns(&self, id: &str, version: Option<i64>) -> bool;
    fn receive<'a>(&'a self, item: &'a Value) -> BoxFuture<'a, bool>;
    fn report(&self, refs: &[Value], outcome: &str, fields: Value) -> usize;
    fn bind(&self, refs: &[Value], lane: &str, run: &str, body: &str);
}

pub trait Runs {
    fn archived_lane(&self, _id: &str) -> Option<Value> {
        None
    }
    fn archived_thread(&self, _id: &str) -> Option<Value> {
        None
    }
    fn thread_key(&self, _key: &str) -> Option<String> {
        None
    }
    fn receiver(&self) -> Option<Arc<dyn Receiver>> {
        None
    }
    fn queue(&self, _lane: &str) -> Vec<Value> {
        vec![]
    }
    fn job(&self, _event: &str) -> Option<Value> {
        None
    }
    fn running_members(&self, _job: &Value, _field: &str, _light: &[Value]) {}
    fn peer_delivery(&self, _lane: &str, _event: &Value, _at: &Value) {}
    fn confirm_mail(&self, _id: &str, _call: &Value, _lane: &str) {}
    fn settle_unrun(&self, _ev: &str, _state: &str, _why: &str) {}
    fn end_run(&self, _it: &Value, _state: &str, _why: &str) {}
    fn queue_run(&self, _it: Value) {}
    fn terminate(&self, _lane: &str, _run: &str) {}
    fn curator_wake(&self, _wake: Value, _event: &str, _text: String) {}
    fn push_joey(&self, _lane: Value, _text: String, _silent: bool) -> BoxFuture<'static, Option<i64>> {
        Box::pin(async { None })
    }
}
impl Runs for Absent {}

#[derive(Clone, Copy, PartialEq)]
pub enum Via {
    Joey,
    Main,
}
impl Via {
    fn name(self) -> &'static str {
        match self {
            Self::Joey => "joey",
            Self::Main => "main",
        }
    }
    fn actor(self) -> &'static str {
        match self {
            Self::Joey => "Joey",
            Self::Main => "主線",
        }
    }
    fn by(self) -> &'static str {
        match self {
            Self::Joey => "Joey 用 /lanes close",
            Self::Main => "主線用 lane_close",
        }
    }
    fn ledger(self) -> &'static str {
        match self {
            Self::Joey => "router",
            Self::Main => "main",
        }
    }
}
struct Closing {
    run: String,
    by: String,
    via: Via,
    at: i64,
    last: Vec<String>,
    deadline: Option<i64>,
}
#[derive(Default)]
pub(super) struct Closures {
    returning: HashSet<String>,
    retry: Option<i64>,
    active: HashMap<String, Closing>,
    sweep: Option<i64>,
}
pub enum Update {
    Returned { id: String, version: i64, done: bool },
    Topic(Value),
}

fn selector(a: &str) -> Option<(&'static str, f64)> {
    for (prefix, kind) in [
        ("worker", "worker"),
        ("工作線", "worker"),
        ("reflex", "reflex"),
        ("反射線", "reflex"),
        ("fork", "fork"),
        ("分身線", "fork"),
    ] {
        if let Some(tail) = a.strip_prefix(prefix) {
            let t = trim(tail);
            let n = trim(t.strip_prefix('#').unwrap_or(t));
            if digits(n) {
                return Some((kind, numeric(n)));
            }
        }
    }
    None
}
fn digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}
fn light(mut e: Value) -> Value {
    if let Some(m) = e.as_object_mut() {
        m.remove("ledger_text");
    }
    e["notif"] = json!({"method":or(&e["notif"]["method"],""),"params":{}});
    e
}
fn name_of(l: &Value) -> String {
    let title = if truth(&l["title"]) {
        format!("，「{}」", string(&l["title"]))
    } else {
        String::new()
    };
    format!("{}（{}{title}）", label(l), string(&l["id"]))
}
fn joined(lines: &[String], empty: &str) -> String {
    let s = lines.join("；");
    if s.is_empty() {
        empty.into()
    } else {
        s
    }
}

impl Commands {
    fn steer_file(&self, lane: &str, side: &str) -> PathBuf {
        self.root.join("run/steer").join(format!("{}.{side}.jsonl", safe_file(lane)))
    }
    fn grace(&self) -> f64 {
        finite(&self.settings.lanes_close_grace_ms, 30_000.0)
    }
    fn seconds(&self) -> String {
        round(self.grace() / 1_000.0)
    }

    /// Arm only the next outstanding deadline in the lane writer's select loop.
    pub fn next_deadline(&self) -> Option<i64> {
        let c = &self.closing;
        c.active
            .values()
            .filter_map(|r| r.deadline)
            .chain(self.signals.iter().map(|s| s.at))
            .chain(c.sweep)
            .chain(c.retry)
            .min()
    }

    /// Recreate this branch of the writer's select! after any command, run
    /// update or completion. No repeating tick is needed while it is idle.
    pub async fn wait_due(&self) {
        match self.next_deadline() {
            Some(at) => {
                let ms = at.saturating_sub(crate::now_ms()).max(0) as u64;
                tokio::time::sleep(Duration::from_millis(ms)).await;
            }
            None => std::future::pending().await,
        }
    }
}

impl Live<'_> {
    fn lane_by_id(&mut self, id: &str) -> Option<String> {
        if truth(&self.state["lanes"][id]) {
            return Some(id.into());
        }
        if id.is_empty() {
            return None;
        }
        let lane = self.host.runs().archived_lane(id)?;
        let thread = or(&lane["thread"], "");
        self.state["lanes"][id] = lane;
        self.restore_thread(&thread);
        Some(id.into())
    }
    fn restore_thread(&mut self, id: &str) {
        if id.is_empty() || truth(&self.state["threads"][id]) {
            return;
        }
        let Some(saved) = self.host.runs().archived_thread(id) else {
            return;
        };
        let t = &saved["value"];
        self.state["threads"][id] = t.clone();
        if truth(&t["lane"]) && t["lane"] != "main" {
            self.lane_by_id(&string(&t["lane"]));
        }
        if truth(&saved["sent"]) && self.state["thread_sent"][id].is_null() {
            self.state["thread_sent"][id] = saved["sent"].clone();
        }
        if let Some(k) = saved["indexedKey"].as_str().filter(|s| !s.is_empty()) {
            if t["state"] != "closed"
                && !truth(&t["alias_of"])
                && self.host.runs().thread_key(k).as_deref() == Some(id)
                && self.state["thread_keys"][k].is_null()
            {
                self.state["thread_keys"][k] = json!(id);
            }
        }
    }
    pub fn find_lane(&mut self, arg: &str) -> Option<String> {
        let a = trim(arg).to_lowercase();
        if let Some((kind, n)) = selector(&a) {
            let l = self
                .summaries()
                .into_iter()
                .find(|l| l["kind"] == kind && l["n"].as_f64() == Some(n))?;
            return self.lane_by_id(l["id"].as_str()?);
        }
        if let Some(wo) = a
            .strip_prefix("wo")
            .map(|t| t.strip_prefix('-').unwrap_or(t))
            .filter(|n| digits(n))
        {
            let key = format!("WO-{wo}");
            if let Some(id) = self.state["tickets"][&key].as_str().map(str::to_owned) {
                if let Some(owner) = self.lane_by_id(&id) {
                    return Some(owner);
                }
            }
            let key = key.to_lowercase();
            let newest = self
                .summaries()
                .into_iter()
                .filter(|l| l["title"].as_str().is_some_and(|s| s.to_lowercase().contains(&key)))
                .max_by(|l, r| l["created"].as_str().cmp(&r["created"].as_str()))?;
            return self.lane_by_id(newest["id"].as_str()?);
        }
        let l = self.summaries().into_iter().find(|l| string(&l["id"]).to_lowercase() == a)?;
        self.lane_by_id(l["id"].as_str()?)
    }

    pub(super) fn close_command(&mut self, arg: &str, who: &str) -> String {
        let Some(id) = (!arg.is_empty()).then(|| self.find_lane(arg)).flatten() else {
            return format!(
                "找不到這條車道：{}。用 /lanes 看清單。",
                if arg.is_empty() { "(沒寫)" } else { arg }
            );
        };
        let l = &self.state["lanes"][&id];
        let name = label(l);
        if l["status"] == "closed" {
            return format!("{name} 已經關了。");
        }
        let running = self.close_lane(&id, who, Via::Joey);
        self.telemetry(
            "lane.command",
            json!({"cmd":"close","by":who,"lane":id,"was_running":running}),
        );
        if running {
            format!("正在關閉 {name}（{id}）：它正在跑的那一趟有 {} 秒收尾，已請它先告訴你它做到哪，時間到還沒結束就停掉。它結束後，做到哪（它最後回報的、最後的工具結果）會寫進帳本，主線下一次摘要會看到。",self.commands.seconds())
        } else {
            format!("已關閉 {name}（{id}）。它沒有在執行；它在帳本裡最後的紀錄已附在給主線的那一筆裡。")
        }
    }

    fn set_pending(&mut self, id: &str, left: Vec<Value>) {
        if left.is_empty() {
            if let Some(m) = self.state["steering"].as_object_mut() {
                m.remove(id);
            }
        } else {
            self.state["steering"][id] = Value::Array(left)
        }
    }

    fn sync_steering(&mut self, id: &str) {
        let list = rows(&self.state["steering"][id]);
        if !list.iter().any(|s| !rows(&s["ev"]["onsen_items"]).is_empty()) {
            return;
        }
        let receipts: HashMap<String, Value> = fs::read_to_string(self.commands.steer_file(id, "out"))
            .unwrap_or_default()
            .lines()
            .filter_map(|s| serde_json::from_str::<Value>(s).ok())
            .map(|r| (string(&r["id"]), r))
            .collect();
        let runs = self.host.runs();
        let receiver = runs.receiver();
        let mut current = self.host.running(id).and_then(|r| runs.job(&r.event_id));
        let mut left = vec![];
        for s in list {
            let ev = &s["ev"];
            let refs = rows(&ev["onsen_items"]);
            let q = current.as_mut().filter(|q| q["run"] == s["run"]);
            let receipt = receipts.get(&string(&ev["id"])).filter(|r| {
                refs.is_empty()
                    || (q.is_some()
                        && r["run"] == s["run"]
                        && refs.iter().all(|it| {
                            receiver
                                .as_ref()
                                .is_some_and(|rx| rx.owns(&string(&it["onsen_item_id"]), None))
                        }))
            });
            let Some(m) = receipt else {
                left.push(s.clone());
                continue;
            };
            let wait = self.host.now() - s["sent"].as_i64().unwrap_or_default();
            let merged = truth(&s["merged"]);
            let field = if merged { "extra" } else { "steered" };
            self.steer_evidence(id, s, m, wait, merged);
            if let Some(q) = q.filter(|q| !rows(&q[field]).iter().any(|x| x["id"] == ev["id"])) {
                let mut members = rows(&q[field]).to_vec();
                members.push(if merged { light(ev.clone()) } else { ev.clone() });
                let record: Vec<_> = members.iter().cloned().map(light).collect();
                q[field] = Value::Array(members);
                runs.running_members(q, field, &record);
            }
            if let Some(rx) = &receiver {
                let body = if merged && !ev["synthetic"].is_null() {
                    &ev["synthetic"]
                } else {
                    &ev["text"]
                };
                rx.bind(refs, id, &string(&s["run"]), &string(body));
            }
            runs.peer_delivery(id, ev, &m["at"]);
            runs.confirm_mail(&string(&ev["id"]), &ev["mail_call"], id);
        }
        if left.len() != list.len() {
            self.set_pending(id, left.clone());
            self.save();
        }
        let mut keep = vec![];
        for s in &left {
            if rows(&s["ev"]["onsen_items"]).is_empty() {
                keep.push(s.clone())
            } else {
                self.release_item(&s["ev"], id)
            }
        }
        if keep.len() != left.len() {
            self.host.gate_open()
        }
        self.set_pending(id, keep);
    }

    fn steer_evidence(&self, id: &str, s: &Value, m: &Value, wait: i64, merged: bool) {
        let ev = &s["ev"];
        let thread = &self.state["lanes"][id]["thread"];
        let tool = truth(&m["tool"]).then_some(&m["tool"]);
        let when = if m["event"] == "Stop" {
            "它要結束時攔下來".into()
        } else {
            format!("工具 {} 之後", tool.map(string).unwrap_or_else(|| "-".into()))
        };
        let (kind, noun) = if merged {
            ("incident merge", "警報")
        } else {
            ("steering", "訊息")
        };
        let elapsed = number(rounded(wait as f64 / 100.0) / 10.);
        let mut refs = json!({"id":ev["id"],"run":s["run"],"wait_ms":wait,"via":m["event"],"tool":tool});
        if merged {
            refs["incident"] = json!("delivered")
        } else {
            refs["steer"] = json!("delivered");
            refs["message_id"] = ev["meta"]["message_id"].clone();
        }
        let text = format!(
            "{kind} delivered：{} 的{noun}在 {elapsed} 秒後交給 {} 正在跑的那一趟（{when}）：{}",
            string(&ev["from"]),
            string(&s["run"]),
            clip(&string(&ev["text"]), 160)
        );
        self.ledger(json!({"lane":id,"thread":thread,"event":ev["id"],"kind":"action","text":text,"refs":refs}));
        if !merged {
            self.telemetry("lane.steer",json!({"lane":id,"thread":thread,"event":ev["id"],"run":s["run"],"phase":"delivered","wait_ms":wait,"via":m["event"]}));
        }
    }

    fn release_item(&mut self, ev: &Value, lane: &str) {
        let refs = rows(&ev["onsen_items"]);
        let rx = self.host.runs().receiver();
        if truth(&self.state["lanes"][lane]["close_requested"]) {
            let mut waiting = false;
            for r in refs {
                if !rx.as_ref().is_some_and(|x| {
                    x.can_receive() && x.report(std::slice::from_ref(r), "reassigned", json!({"note":CLOSED_NOTE})) > 0
                }) {
                    self.state["pending_lane_returns"][string(&r["onsen_item_id"])] = r["onsen_version"].clone();
                    waiting = true;
                }
            }
            if waiting {
                self.save()
            }
        } else if let Some(rx) = rx {
            rx.report(refs, "reassigned", json!({"note":format!("{lane} 在收下這件事之前已關閉。")}));
        }
        self.host.runs().settle_unrun(&string(&ev["id"]), "dropped", BEFORE_DELIVERY);
    }

    pub fn release_queue(&mut self, it: &Value) -> bool {
        let mut seen = HashSet::new();
        let mut keep = vec![];
        let mut any = false;
        let lane = string(&it["lane"]);
        for e in std::iter::once(&it["ev"])
            .chain(rows(&it["extra"]))
            .chain(rows(&it["steered"]))
        {
            if !seen.insert(string(&e["id"])) {
                continue;
            }
            if rows(&e["onsen_items"]).is_empty() {
                keep.push(e.clone())
            } else {
                self.release_item(e, &lane);
                any = true;
            }
        }
        if !any {
            return false;
        }
        let runs = self.host.runs();
        runs.end_run(it, "closed", "lane closed before take");
        if !keep.is_empty() {
            let mut next = it.clone();
            next["ev"] = keep.remove(0);
            next["extra"] = Value::Array(keep);
            next.as_object_mut().unwrap().remove("steered");
            runs.queue_run(next);
        }
        self.host.gate_open();
        true
    }

    /// Also called from every shared run queue sweep (including recovery).
    pub fn return_closed_items(&mut self) {
        let Some(pending) = self.state["pending_lane_returns"].as_object() else {
            return;
        };
        let Some(rx) = self.host.runs().receiver().filter(|r| r.can_receive() && !r.blocked()) else {
            return;
        };
        let Some(member) = self.host.member() else { return };
        for (id, v) in pending {
            let Some(version) = v.as_i64() else { continue };
            if !self.commands.closing.returning.insert(id.clone()) {
                continue;
            }
            let (id, rx, member) = (id.clone(), rx.clone(), member.clone());
            self.host.background(Box::pin(async move {
                let done = match return_one(&member, &*rx, &id, version).await {
                    Ok(done) => done,
                    Err(e) => {
                        tracing::warn!("lanes: hand back closed lane Item {id}: {e}");
                        false
                    }
                };
                Update::Returned { id, version, done }
            }));
        }
    }

    pub fn complete(&mut self, update: Update) {
        match update {
            Update::Returned { id, version, done } => {
                let pending = &mut self.state["pending_lane_returns"];
                if done && pending[&id].as_i64() == Some(version) {
                    pending.as_object_mut().unwrap().remove(&id);
                    self.save();
                }
                let c = &mut self.commands.closing;
                c.returning.remove(&id);
                if !self.host.stopping() && self.state["pending_lane_returns"].get(&id).is_some() && c.retry.is_none() {
                    c.retry = Some(self.host.now() + 2000);
                }
            }
            Update::Topic(record) => self.ledger(record),
        }
    }
}

async fn return_one(member: &Member, rx: &dyn Receiver, id: &str, version: i64) -> Result<bool, crate::onsen::Fail> {
    if rx.taking(id) {
        return Ok(false);
    }
    let (status, body) = member
        .get(&format!("/v1/items/{}", encode(id)), Duration::from_secs(15))
        .await?;
    if status == 404 {
        return Ok(true);
    }
    if status != 200 {
        return Ok(false);
    }
    let row = &body["data"];
    if !row.is_object() {
        return Ok(false);
    }
    let main = row["reason"] == "reassigned"
        || (row["session_id"] == "main"
            && (row["reason"] == "cut" || rows(&row["events"]).iter().any(|e| e["kind"] == "reassigned")));
    if main || !matches!(row["state"].as_str(), Some("waiting" | "claimed")) {
        return Ok(true);
    }
    if row["state"] == "waiting" {
        if !rx.receive(row).await {
            return Ok(false);
        }
    } else if !rx.owns(id, Some(version)) {
        return Ok(false);
    }
    let item = json!({"onsen_item_id":row["id"],"onsen_version":row["version"],"kind":row["kind"],"from":row["from"]});
    Ok(rx.report(&[item], "reassigned", json!({"note":CLOSED_NOTE})) == 1)
}

impl Live<'_> {
    /// The resolved lane is resident in the writer. Snapshot its events and
    /// current run before making any mutation visible to the router.
    pub fn close_lane(&mut self, id: &str, who: &str, via: Via) -> bool {
        let events = self.host.events(Scan::LaneTail(id, 3));
        let last: Vec<_> = events[events.len().saturating_sub(3)..]
            .iter()
            .map(|e| {
                let s = self.digest_line(e, false).line;
                s.strip_prefix("• ").unwrap_or(&s).to_owned()
            })
            .collect();
        let run = self.host.running(id);
        let l = &mut self.state["lanes"][id];
        l["status"] = json!("closed");
        if l["closed_at"].is_null() {
            l["closed_at"] = json!(iso(self.host.now()))
        }
        l["close_requested"] = json!(true);
        self.save();
        self.sync_steering(id);
        for field in ["topics", "tickets"] {
            if let Some(m) = self.state[field].as_object_mut() {
                m.retain(|_, v| *v != id)
            }
        }
        let l = &mut self.state["lanes"][id];
        if l["kind"] == "worker" && !l["topic"].is_null() && !truth(&l["topic_done"]) {
            l["topic_close"] = json!("pending")
        }
        self.save();
        for it in self.host.runs().queue(id) {
            if it["lane"] == id && it["state"] == "queued" {
                self.release_queue(&it);
            }
        }
        self.return_closed_items();
        let grace = self.commands.grace();
        self.host.append(
            "lanes.jsonl",
            json!({"lane":id,"kind":"closed","by":who,"was_running":run.is_some(),
            "title":self.state["lanes"][id]["title"],"grace_ms":json_number(if run.is_some(){grace}else{0.0})}),
        );
        let by = via.by();
        if let Some(run) = run {
            self.steer_close(id, &run.run_id, via);
            let at = self.host.now();
            self.commands.closing.active.insert(
                id.to_owned(),
                Closing {
                    run: run.run_id,
                    by: who.into(),
                    via,
                    at,
                    last,
                    deadline: Some(at.saturating_add(grace as i64)),
                },
            );
            return true;
        }
        self.finish_topic(id, by);
        if self.state["curator"]["lane"] == id {
            self.end_curator(id, &format!("{by} 關閉了它"))
        }
        let lane = &self.state["lanes"][id];
        let name = name_of(lane);
        let last = joined(&last, "（沒有）");
        if via == Via::Joey {
            self.host.open_event(&format!("lanes-close-{id}-{}",self.host.now()),json!({
                "class":"joey","owner":"router","lane":id,"thread":lane["thread"],"from":who,"text":format!("/lanes close {id}"),
                "obligations":[],"fields":{"did":format!("Joey 關閉 {name}，當時沒有在執行；它最後的紀錄：{last}")}
            }));
        }
        self.ledger(json!({"lane":via.ledger(),"thread":lane["thread"],"kind":"action",
            "text":format!("{by} 關閉 {name}，當時沒有在執行。它在帳本裡最後的紀錄：{last}。這件事如果還沒做完，由主線決定要不要接手。"),
            "refs":{"closed":id,"by":who,"was_running":false}}));
        false
    }

    fn end_curator(&mut self, id: &str, summary: &str) {
        let c = self.state.as_object_mut().unwrap().remove("curator").unwrap();
        self.save();
        let event = c["event"].as_str().filter(|s| !s.is_empty());
        if let Some(e) = event {
            self.host.note(e,json!({"did":format!("整理線沒有用 curator_done 交回寫入權就結束了（{}）；寫入權已回到主線，還沒處理的記憶提案留著",head(summary,200))}));
        }
        let _ = fs::remove_file(self.commands.root.join("run/memory-writer"));
        self.host.append(
            "lanes.jsonl",
            json!({"lane":id,"kind":"write_right","to":"main","how":"ended"}),
        );
        let summary = head(summary, 300);
        self.ledger(json!({"lane":id,"kind":"action",
            "text":format!("整理線 {id} 沒有交回記憶寫入權就結束了（{summary}）；寫入權回到主線，還沒處理的記憶提案留在帳本，沒有丟。"),
            "refs":{"write_right":"main","from":id,"how":"ended"}}));
        if let Some(e) = event {
            self.host.runs().curator_wake(json!({"kind":"lane_exit","rule":"exit-curator","urgency":"ordered","lane":id}),e,
                format!("整理線 {id} 沒有用 curator_done 交回寫入權就結束了（{summary}）。寫入權已經回到你手上，記憶目錄又只有你寫；它沒處理的記憶提案還開著（memory_decide 決定，或之後再 curate_memory）。"));
        }
    }

    fn steer_close(&self, id: &str, run: &str, via: Via) {
        let path = self.commands.steer_file(id, "in");
        let text=format!("{}關閉了這條車道。現在停手，不要開始新的步驟：用 notify_joey 一句話說你做到哪（做完了什麼、還剩什麼、結果在哪裡），再 receipt，然後結束。{} 秒後這一趟會被停掉。",via.actor(),self.commands.seconds());
        let record =
            json!({"id":format!("sys-{run}-close"),"kind":"system","ts":iso(self.host.now()),"text":text,"run":run});
        let write = || -> std::io::Result<()> {
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(path.parent().unwrap())?;
            fs::OpenOptions::new()
                .append(true)
                .create(true)
                .open(path)?
                .write_all(format!("{record}\n").as_bytes())
        };
        if let Err(e) = write() {
            tracing::warn!("lanes: limit warning for {run} not written: {e}");
            return;
        }
        self.host.append(
            "lanes.jsonl",
            json!({"lane":id,"kind":"limit_warning","run":run,"which":"close"}),
        );
        self.telemetry("lane.limit_warning", json!({"lane":id,"run":run,"which":"close"}));
    }

    pub fn close_record(&mut self, id: &str, run: &Value) {
        let Some(c) = self.commands.closing.active.remove(id) else {
            return;
        };
        let reported: Vec<_> = rows(&run["tools"])
            .iter()
            .filter_map(|t| {
                let name = t["name"].as_str()?.strip_prefix("mcp__lane__")?;
                if !matches!(name, "notify_joey" | "ask_joey" | "handoff_main" | "receipt") {
                    return None;
                }
                let input = &t["input"];
                let txt = ["text", "did", "summary"]
                    .iter()
                    .map(|k| &input[*k])
                    .find(|v| !v.is_null())
                    .map(string)
                    .unwrap_or_default();
                Some(format!("{name}：{}", head(&collapsed(&txt), 240)))
            })
            .collect();
        let signal = &run["signal"];
        let stopped = if truth(signal) {
            format!(
                "寬限 {} 秒到了還沒結束，已停掉（{}）",
                self.commands.seconds(),
                string(signal)
            )
        } else {
            "它自己收尾結束了".into()
        };
        let lane = &self.state["lanes"][id];
        let run_id = string(&run["runId"]);
        let event = string(&run["evId"]);
        let last = collapsed(&or(&run["lastText"], ""));
        let last = head(&last, 240);
        self.host.note(
            &event,
            json!({"lane_closed":{"by":c.by,"via":c.via.name(),"run":run_id,"reported":reported.len(),"stopped":signal,
            "last":(!last.is_empty()).then_some(last)}}),
        );
        let results = rows(&run["lastResults"]);
        let result = if results.is_empty() {
            String::new()
        } else {
            format!(
                "最後的工具結果：{}。",
                head(&results.iter().map(string).collect::<Vec<_>>().join(" ｜ "), 400)
            )
        };
        let text=format!("{} 關閉 {}，當時正在執行 {run_id}；{stopped}。它在這一趟最後回報的：{}。最後的文字：{}。{result}之前的帳本紀錄：{}。這件事如果還沒做完，由主線決定要不要接手。",
            c.via.by(),name_of(lane),joined(&reported,"（沒有回報）"),if last.is_empty(){"（沒有）"}else{last},joined(&c.last,"（沒有）"));
        self.ledger(
            json!({"lane":c.via.ledger(),"thread":lane["thread"],"event":event,"kind":"action","text":text,
            "refs":{"closed":id,"by":c.by,"was_running":true,"run":run_id,"reported":reported.len(),"stopped":signal}}),
        );
        self.telemetry(
            "lane.closed",
            json!({"lane":id,"run":run_id,"reported":reported.len(),"signal":signal,"by":c.by}),
        );
        self.finish_topic(id, c.via.by());
    }

    fn finish_topic(&mut self, id: &str, by: &str) {
        let lane = &mut self.state["lanes"][id];
        if lane["kind"] != "worker" || lane["topic"].is_null() || truth(&lane["topic_done"]) {
            return;
        }
        lane["topic_done"] = json!(iso(self.host.now()));
        lane.as_object_mut().unwrap().remove("topic_close");
        let lane = lane.clone();
        self.save();
        let chat = self.commands.owner_chat.clone();
        let topic = lane["topic"].clone();
        let name = lane["topic_name"]
            .as_str()
            .or_else(|| self.topic_name(&topic))
            .filter(|name| !name.is_empty())
            .map(|n| format!("「{n}」"))
            .unwrap_or_default();
        let member = self.host.member();
        let by = by.to_owned();
        let line = format!("這條工作線結束了（{by}）。話題留著、不會刪；之後在這裡說的話交給主線，主線會回在這個話題。");
        // push_joey returns a lazy future. The PUT must finish before the line is sent.
        let send = self.host.runs().push_joey(lane.clone(), line, true);
        self.host.background(Box::pin(async move {
            let icon = match member.filter(|_| !chat.is_empty()) {
                None => "the icon was not changed (this daemon cannot)".into(),
                Some(m) => thread_closed(&m, &chat, &string(&topic))
                    .await
                    .unwrap_or_else(|e| format!("the icon was not set: {}", head(&e, 160))),
            };
            let msg = send.await;
            let text = format!(
                "工作線結束：話題 #{}{name}，{icon}；結束句 {}（{by}）。話題沒有刪。",
                string(&topic),
                msg.map(|m| m.to_string()).unwrap_or_else(|| "沒送出".into())
            );
            Update::Topic(json!({"lane":lane["id"],"thread":lane["thread"],"kind":"action","text":text,
                "refs":{"topic":topic,"topic_done":true,"message_id":msg,"icon":icon}}))
        }));
    }

    pub fn start_topic_sweep(&mut self) {
        self.commands.closing.sweep = Some(
            self.host
                .now()
                .saturating_add(finite(&self.commands.settings.lanes_topic_sweep_ms, 3000.) as i64),
        )
    }

    pub fn fire_due(&mut self) {
        self.signal_due();
        if self.host.stopping() {
            return;
        }
        let now = self.host.now();
        for (id, c) in &mut self.commands.closing.active {
            if c.deadline.is_some_and(|at| at <= now) {
                c.deadline = None;
                if self.host.running(id).is_some_and(|r| r.run_id == c.run) {
                    self.host.runs().terminate(id, &c.run)
                }
            }
        }
        if self.commands.closing.retry.is_some_and(|at| at <= now) {
            self.commands.closing.retry = None;
            self.return_closed_items()
        }
        if self.commands.closing.sweep.is_some_and(|at| at <= now) {
            self.commands.closing.sweep = None;
            for id in self.live_keys("lanes") {
                let l = &self.state["lanes"][&id];
                if l["status"] == "closed"
                    && l["topic_close"] == "pending"
                    && !truth(&l["topic_done"])
                    && self.host.running(&id).is_none()
                {
                    self.finish_topic(&id, "關閉時 daemon 重啟，開機後補上");
                }
            }
        }
    }
}

fn why(response: Option<&(u16, Value)>) -> String {
    let Some((status, body)) = response else {
        return "no mesh credential".into();
    };
    let detail = [&body["error"]["message"], &body["detail"], &body["error"]]
        .into_iter()
        .find(|v| !v.is_null())
        .filter(|v| truth(v));
    let text = detail
        .map(|d| format!(": {}", d.as_str().map(str::to_owned).unwrap_or_else(|| d.to_string())))
        .unwrap_or_default();
    head(&format!("HTTP {status}{text}"), 300).into()
}
async fn thread_closed(m: &Member, chat: &str, thread: &str) -> Result<String, String> {
    let cid = if let Some(cid) = chat.strip_prefix("onsen:").filter(|s| digits(s)) {
        cid.to_string()
    } else {
        let r = m
            .get(
                &format!("/v1/conversations/by-chat/{}", encode(chat)),
                Duration::from_millis(5000),
            )
            .await
            .ok();
        match &r {
            Some((200, b)) if !b["data"]["id"].is_null() => string(&b["data"]["id"]),
            _ => {
                return Err(format!(
                    "Error: Onsen has no conversation for chat {chat} ({})",
                    why(r.as_ref())
                ))
            }
        }
    };
    let path = format!("/v1/conversations/{}/threads/{thread}", encode(&cid));
    let r = m
        .request(
            reqwest::Method::PUT,
            &path,
            Some(&json!({"state":"closed"})),
            None,
            Duration::from_millis(10000),
        )
        .await
        .ok();
    if r.as_ref().is_none_or(|(status, _)| *status >= 300) {
        return Err(format!("Error: Onsen did not take the thread's closed ({})", why(r.as_ref())));
    }
    Ok(format!("thread {thread} closed in Onsen (the bridge sets the topic's icon)"))
}
