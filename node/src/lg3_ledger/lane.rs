//! Per-run view of the event journal. Changes are emitted in write order so
//! the journal owner can index each version before the next operation.
use super::*;
use futures_util::future::BoxFuture;
pub trait Runtime: Send + Sync {
    fn write(&self, _stream: &str, _record: &Value) {}
    fn lookup(&self, _operation: &str, _input: &Value) -> Value {
        Value::Null
    }
    fn send<'a>(
        &'a self,
        _operation: &'static str,
        _input: Value,
    ) -> BoxFuture<'a, Result<Value, String>> {
        Box::pin(async { Ok(Value::Null) })
    }
}
impl Runtime for Absent {}
pub struct Lane {
    pub tok: Value,
    pub lane: Value,
    pub events: Vec<Value>,
    pub queue: Value,
    pub state: Value,
    pub cfg: Value,
    pub io: Arc<dyn Runtime>,
    pub clock: Option<i64>,
    pub seq: u64,
}
impl Default for Lane {
    fn default() -> Self {
        Self {
            tok: json!({}),
            lane: json!({}),
            events: vec![],
            queue: json!({}),
            state: json!({}),
            cfg: json!({}),
            io: Arc::new(Absent),
            clock: None,
            seq: 0,
        }
    }
}
pub fn owing(o: &Value) -> bool {
    matches!(s(&o["state"]), "open" | "requested")
}
pub fn owed(o: &Value) -> bool {
    owing(o) || o["state"] == "handed" && matches!(s(&o["kind"]), "peer" | "joey" | "receipt")
}
pub fn own(o: &Value) -> bool {
    o["owner"].is_null() || o["owner"] == "lane"
}
pub fn obs(e: &Value) -> &[Value] {
    entries(&e["obligations"])
}
pub fn open(e: &Value) -> impl Iterator<Item = &Value> {
    obs(e)
        .iter()
        .filter(|o| owing(o) && o["kind"] != "main" && own(o))
}
pub fn pending(w: &Value) -> bool {
    !yes(&w["decided"]) && !yes(&w["checked"])
}
pub fn extend(v: &mut Value, patch: Value) {
    if !v.is_object() {
        *v = json!({})
    }
    if let Value::Object(map) = patch {
        v.as_object_mut().unwrap().extend(map)
    }
}
pub fn inc(v: &mut Value, k: &str) {
    v[k] = json!(v[k].as_u64().unwrap_or(0) + 1)
}
fn base36(mut n: u64) -> String {
    let mut out = String::new();
    loop {
        out.insert(0, char::from_digit((n % 36) as u32, 36).unwrap());
        n /= 36;
        if n == 0 {
            return out;
        }
    }
}
pub fn open_text(e: &Value) -> String {
    let lines = open(e)
        .map(|o| match s(&o["kind"]) {
            "joey" => format!(
                "a {} for Joey (notify_joey; ask_joey if he must decide)",
                s(&o["level"])
            ),
            "peer" => format!("an answer to {} (reply_agent)", s(&o["to"])),
            _ => format!(
                "the receipt of scheduler run {} (receipt run_id={})",
                js(&o["run_id"]),
                js(&o["run_id"])
            ),
        })
        .collect::<Vec<_>>();
    if lines.is_empty() {
        "nothing else is open for this event: close with receipt (no run_id) or just end.".into()
    } else {
        format!("still open: {}.", lines.join("; "))
    }
}
impl Lane {
    pub fn now(&self) -> i64 {
        self.clock.unwrap_or_else(now_ms)
    }
    pub fn id(&self) -> &str {
        s(&self.tok["evId"])
    }
    pub fn event(&self, id: &str) -> &Value {
        self.events
            .iter()
            .find(|e| e["id"] == id)
            .unwrap_or(&Value::Null)
    }
    pub fn current(&self) -> &Value {
        self.event(self.id())
    }
    pub fn run_ids(&self) -> Vec<String> {
        let mut ids = vec![self.id().to_string()];
        for x in entries(&self.queue[self.id()]["extra"])
            .iter()
            .chain(entries(&self.queue[self.id()]["steered"]))
        {
            let id = js(&x["id"]);
            if !ids.contains(&id) {
                ids.push(id)
            }
        }
        ids
    }
    pub fn run_number(&self) -> String {
        self.run_ids()
            .iter()
            .find_map(|id| {
                obs(self.event(id))
                    .iter()
                    .find(|o| o["kind"] == "receipt" && yes(&o["run_id"]))
                    .map(|o| js(&o["run_id"]))
            })
            .unwrap_or_default()
    }
    pub fn ob(&mut self, kind: &str) -> String {
        if let Some(id) = self.io.lookup("ob_id", &json!(kind)).as_str() {
            return id.into();
        }
        self.seq += 1;
        format!("{kind}-{}-{}", base36(self.now() as u64), base36(self.seq))
    }
    pub fn save(&mut self, e: Value) {
        if e.is_null() {
            return;
        }
        self.io.write("event", &e);
        if let Some(prev) = self.events.iter_mut().find(|x| x["id"] == e["id"]) {
            *prev = e
        } else {
            self.events.push(e)
        }
    }
    pub fn audit(&self, kind: &str, text: &str, refs: Value) {
        self.io.write("ledger",&json!({"event":self.id(),"thread":self.lane["thread"],"lane":self.lane["id"],"kind":kind,"text":text,"refs":refs,"detail":self.lane["transcript"]}));
    }
    pub fn log(&self, kind: &str, more: Value) {
        let mut log =
            json!({"lane":self.tok["lane"],"kind":kind,"event":self.id(),"run":self.tok["runId"]});
        extend(&mut log, more);
        self.io.write("lanes", &log);
        remove(&mut log, "kind");
        self.io.write(&format!("lane.{kind}"), &log)
    }
    pub fn blocked(&self) -> Option<(Value, String)> {
        let live = entries(&self.tok["blocked"])
            .iter()
            .filter(|v| !yes(&v["cleared"]))
            .collect::<Vec<_>>();
        if live.is_empty() {
            return None;
        }
        let mut ts = vec![];
        for b in &live {
            let t = js(&b["target"]);
            if !ts.contains(&t) {
                ts.push(t)
            }
        }
        let suffix = if ts.len() > 3 {
            format!(" 等 {} 個", ts.len())
        } else {
            String::new()
        };
        Some((
            json!({"n":live.len(),"targets":ts}),
            format!(
                "〔系統〕這一趟 {} 次寫入或指令被擋：{}{suffix}",
                live.len(),
                ts[..ts.len().min(3)].join("、")
            ),
        ))
    }
    pub fn count(&mut self, why: &str) {
        if !yes(&self.tok["receiptRefused"]) {
            self.tok["receiptRefused"] =
                json!({"missing_steps":0,"not_done_success":0,"cli_blocked":0})
        }
        inc(&mut self.tok["receiptRefused"], why)
    }
    pub fn main_veto(&mut self, tool: &str) -> Option<String> {
        let mut e = self.current().clone();
        let reason = if obs(&e)
            .iter()
            .find(|o| o["kind"] == "main")
            .is_some_and(owing)
        {
            "this event is already handed to the main"
        } else if obs(&e)
            .iter()
            .find(|o| o["kind"] == "joey")
            .is_some_and(|o| o["state"] == "met" && o["level"] == "decision")
        {
            "Joey was asked to decide this event (ask_joey): he owns it; do not also hand it to the main"
        } else {
            return None;
        };
        extend(
            &mut e,
            json!({"tool":tool,"refused":reason,"refused_kind":"main"}),
        );
        self.save(e);
        Some(format!("refused: {reason}. {}", open_text(self.current())))
    }
}
