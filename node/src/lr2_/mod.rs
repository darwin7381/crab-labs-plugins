//! Take-mode lane router, A23–A44. One Router per agent, on the routing
//! task. The direct person stream never waits for this task. The journal,
//! claims, main session and lane run services are supplied at the boundary.
#![allow(dead_code)]
use crate::{
    config::AgentConf,
    onsen::{hex, iso, uuid},
    render::parse_iso,
};
use serde_json::{json, Value as V};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
};
mod action;
mod alert;
mod control;
mod due;
pub mod hand;
pub mod mail;
mod own;
mod queue;
mod route;
mod steer;
mod thread;
mod worker;
use action::{recorded, tag, verdict_fields};
use queue::{clean_id, light, run_events, run_refs};
mod pattern;
#[cfg(test)]
mod tests;
use pattern::find_all;

#[allow(unused_variables)]
pub trait Ports {
    // A1–A5. All reads and writes below belong to the same agent.
    fn row(&self, table: &str, id: &str) -> V {
        V::Null
    }
    fn rows(&self, table: &str) -> Vec<V> {
        vec![]
    }
    fn write(&mut self, table: &str, id: &str, state: &str, delta: V) {}
    fn save(&mut self, state: &V) {}
    // Synchronous queries and enqueue-only operations on adjacent services.
    // No filesystem or network waits on the agent actor.
    fn hand_wake(&self) -> Option<(crate::wake::State, Vec<crate::wake::Rule>)> {
        None
    }
    // A13 may resolve a missing key on the event itself.
    fn decide_for(&mut self, ev: &mut V, cfg: &V, gate: Option<&str>) -> V {
        V::Null
    }
    fn query(&self, name: &str, input: V) -> V {
        V::Null
    }
    fn send(&mut self, name: &str, input: V) -> V {
        V::Null
    }
    fn request(&mut self, name: &str, input: V) -> impl std::future::Future<Output = V> + Send {
        async { V::Null }
    }
}
pub struct Missing;
impl Ports for Missing {}

#[derive(Default)]
struct Hand {
    ctx: V,
    seq: u64,
    warn_at: i64,
}
#[derive(Default)]
struct Runtime {
    hand: Hand,
    waiting_id: bool,
    waiting_events: HashSet<String>,
    steering_tick: bool,
    watches: HashMap<String, V>,
    view: String,
    refresh: i64,
    down: Option<i64>,
    spans: Vec<(i64, i64)>,
    held: HashSet<String>,
    sending: HashSet<String>,
    retries: HashMap<String, i64>,
    run_seq: u64,
    last_slots: Option<i64>,
    busy: HashMap<String, i64>,
    busy_retry: Option<i64>,
    sessions: Option<(i64, V)>,
    fetching: HashMap<String, String>,
    chat: HashMap<String, V>,
    starting: HashSet<String>,
    returning: HashSet<String>,
    retry_returns: bool,
    closing: HashMap<String, V>,
    conversations: HashMap<String, (String, i64)>,
    topic_refusal: String,
    stopping: bool,
    lane_order: Vec<String>,
    next_tick: Option<i64>,
}

pub struct Router<P: Ports> {
    pub conf: AgentConf,
    pub member: Option<std::sync::Arc<crate::onsen::Member>>,
    pub ports: P,
    /// A3 state.json, A29 queue and the run service's active runs.
    pub state: V,
    pub queue: Vec<V>,
    pub running: HashMap<String, V>,
    pub dir: PathBuf,
    pub transcripts: PathBuf,
    pub now: i64,
    rt: Runtime,
}
fn s(v: &V) -> &str {
    v.as_str().unwrap_or("")
}
fn strval(v: &V) -> String {
    match v {
        V::Null => String::new(),
        V::String(x) => x.clone(),
        _ => v.to_string(),
    }
}
fn or<'a>(v: &'a V, default: &'a str) -> &'a str {
    v.as_str().unwrap_or(default)
}
fn n(v: &V) -> i64 {
    v.as_i64().or_else(|| s(v).parse().ok()).unwrap_or_default()
}
fn num(v: &V) -> Option<f64> {
    v.as_f64()
        .or_else(|| s(v).trim().parse().ok())
        .filter(|x| x.is_finite())
}
fn yes(v: &V) -> bool {
    match v {
        V::Bool(b) => *b,
        V::String(t) => !t.is_empty(),
        V::Number(_) => v.as_f64() != Some(0.),
        V::Null => false,
        _ => true,
    }
}
fn arr(v: &V) -> &[V] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn obs(e: &V) -> &[V] {
    arr(&e["obligations"])
}
fn refs(e: &V) -> &[V] {
    arr(&e["onsen_items"])
}
fn pending(w: &V) -> bool {
    !yes(&w["checked"]) && !yes(&w["decided"])
}
fn owing(o: &V) -> bool {
    matches!(s(&o["state"]), "open" | "requested")
}
fn lane_owned(o: &V) -> bool {
    or(&o["owner"], "lane") == "lane"
}
fn main_debt(e: &V, o: &V) -> bool {
    (matches!(s(&o["kind"]), "joey" | "receipt") || o["kind"] == "peer" && o["level"] == "answer")
        && (o["state"] == "handed"
            || o["state"] == "open" && (o["owner"] == "main" || e["owner"] == "main"))
}
fn push(v: &mut V, x: V) {
    if !v.is_array() {
        *v = json!([])
    }
    v.as_array_mut().unwrap().push(x)
}
fn remove(v: &mut V, key: &str) {
    if let Some(m) = v.as_object_mut() {
        m.remove(key);
    }
}
fn extend(v: &mut V, fields: V) {
    if let V::Object(map) = fields {
        for (k, x) in map {
            v[k] = x;
        }
    }
}
fn plus(mut v: V, fields: V) -> V {
    extend(&mut v, fields);
    v
}
fn some(mut v: V) -> V {
    if let Some(m) = v.as_object_mut() {
        m.retain(|_, x| !x.is_null());
    }
    v
}
fn cut(t: &str, max: usize) -> &str {
    let mut len = 0;
    for (i, c) in t.char_indices() {
        len += c.len_utf16();
        if len > max {
            return &t[..i];
        }
    }
    t
}
fn units(t: &str) -> usize {
    t.encode_utf16().count()
}
fn flat(t: &str) -> String {
    t.split_whitespace().collect::<Vec<_>>().join(" ")
}
fn b36(mut n: u64) -> String {
    let mut chars = Vec::new();
    loop {
        chars.push(char::from_digit((n % 36) as u32, 36).unwrap());
        n /= 36;
        if n == 0 {
            break;
        }
    }
    chars.iter().rev().collect()
}
fn sim_time(ms: i64) -> String {
    iso(ms + 28_800_000)[..16].replace('T', " ")
}
fn stamp(t: &str) -> String {
    parse_iso(t)
        .map(|ms| sim_time(ms)[5..].into())
        .unwrap_or_else(|| t.into())
}
fn kind_name(kind: &str) -> &str {
    match kind {
        "reflex" => "反射線",
        "worker" => "工作線",
        "fork" => "分身線",
        "curator" => "整理線",
        "synthesis" => "綜合線",
        "mail" => "讀信線",
        _ => kind,
    }
}
fn label(l: &V) -> String {
    format!("{}#{}", kind_name(s(&l["kind"])), n(&l["n"]))
}
fn wait_limit(a: &V) -> i64 {
    if a["urgency"] == "can_wait" {
        n(&a["at"]) + 900_000
    } else {
        i64::MAX
    }
}
fn can_wait(a: &V, now: i64) -> bool {
    a["urgency"] == "can_wait" && (a["deadline"].is_null() || now < n(&a["deadline"]) - 3_600_000)
}
fn own_item(session: &str, text: &str, due: Option<i64>, refs: V) -> V {
    json!({"kind":"self","session_id":session,"body":{"format":"markdown","text":text},"refs":refs,"not_before":due.map(iso),"deadline":null,"expires_at":null})
}
fn item_links(e: &V) -> Vec<V> {
    refs(e)
        .iter()
        .map(|r| json!({"kind":"item","value":r["onsen_item_id"]}))
        .collect()
}
const CLOSED: &str = "分身被關掉";
impl<P: Ports> Router<P> {
    pub fn new(
        conf: AgentConf,
        ports: P,
        state: V,
        dir: PathBuf,
        transcripts: PathBuf,
        now: i64,
    ) -> Self {
        let mut rt = Runtime::default();
        rt.lane_order = state["lanes"]
            .as_object()
            .map(|m| m.keys().cloned().collect())
            .unwrap_or_default();
        rt.lane_order
            .sort_by_key(|id| strval(&state["lanes"][id]["created"]));
        Self {
            conf,
            member: None,
            ports,
            state,
            queue: vec![],
            running: HashMap::new(),
            dir,
            transcripts,
            now,
            rt,
        }
    }
    /// A55 sets this as soon as shutdown begins, before draining callbacks.
    pub fn begin_stop(&mut self) {
        self.rt.stopping = true;
        self.rt.next_tick = None;
    }
    fn q(&self, k: &str, v: V) -> V {
        self.ports.query(k, v)
    }
    fn send(&mut self, k: &str, v: V) -> V {
        self.ports.send(k, v)
    }
    fn save(&mut self) {
        self.ports.save(&self.state)
    }
    fn ledger(&mut self, v: V) {
        self.send("ledger", v);
    }
    fn log(&mut self, k: &str, v: V) {
        self.send("logos", json!({"name":k,"fields":v}));
    }
    fn line(&mut self, v: V) {
        self.send("lanes", v);
    }
    fn ev(&self, id: &str) -> V {
        self.ports.row("event", id)
    }
    fn msg(&self, id: &str) -> V {
        self.ports.row("msg", id)
    }
    fn lane(&self, id: &str) -> V {
        self.state["lanes"][id].clone()
    }
    fn thread(&self, id: &str) -> V {
        self.state["threads"][id].clone()
    }
    fn fallback(&self) -> i64 {
        self.conf.lanes_handoff_fallback_ms.unwrap_or(300_000)
    }
    fn promise(&self) -> i64 {
        self.now + self.conf.lanes_handoff_reply_min.unwrap_or(30) * 60_000
    }
    fn hops(&self) -> i64 {
        self.conf.lanes_hop_limit.unwrap_or(6)
    }
    fn budget(&self) -> i64 {
        self.conf.lanes_thread_budget.unwrap_or(1_000_000)
    }
    fn old(&self, l: &V) -> bool {
        n(&l["runs"]) > 0
            && parse_iso(s(&l["last"])).is_some_and(|t| {
                self.now - t > self.conf.lanes_resume_max_age_ms.unwrap_or(86_400_000)
            })
    }
    fn due(&self, a: &V) -> i64 {
        let wakes = self.q("handoffWakes", V::Null);
        let delay = if !can_wait(a, self.now) {
            0
        } else if n(&wakes["last_10m"]) >= 3 || n(&wakes["hour"]) >= 12 {
            900_000
        } else {
            300_000
        };
        (self.now + delay + self.fallback()).min(wait_limit(a))
    }
    fn store_obs(&mut self, id: &str, mut os: Vec<V>, mut fields: V) {
        for o in &mut os {
            if o["id"].is_null() {
                o["id"] = self.send("obId", o["kind"].clone());
            }
            if o["state"].is_null() {
                o["state"] = json!("open")
            }
        }
        let open = os.iter().any(|o| {
            owing(o)
                || o["state"] == "handed" && matches!(s(&o["kind"]), "joey" | "peer" | "receipt")
        });
        fields["obligations"] = V::Array(os);
        self.ports
            .write("event", id, if open { "open" } else { "closed" }, fields);
        if !self.rt.view.is_empty() {
            self.write_open_handoffs()
        }
    }
    fn note(&mut self, id: &str, fields: V) {
        let e = self.ev(id);
        if !e.is_null() {
            self.store_obs(id, obs(&e).to_vec(), fields)
        }
    }
    fn patch(&mut self, id: &str, select: impl Fn(&V) -> bool, fields: V) {
        let e = self.ev(id);
        if e.is_null() {
            return;
        }
        let mut os = obs(&e).to_vec();
        for o in os.iter_mut().filter(|o| select(o)) {
            extend(o, fields.clone());
        }
        self.store_obs(id, os, json!({}))
    }
    fn add(&mut self, id: &str, o: V) {
        let mut os = obs(&self.ev(id)).to_vec();
        os.push(o);
        self.store_obs(id, os, json!({}))
    }
    fn report(&mut self, rs: &[V], outcome: &str, extra: V) -> i64 {
        n(&self.send("report", json!({"refs":rs,"outcome":outcome,"extra":extra})))
    }
    fn owned(&self, r: &V) -> bool {
        yes(&self.q("owns", r["onsen_item_id"].clone()))
    }
    fn schedule_done(&self, r: &V) -> bool {
        r["kind"] == "schedule" && yes(&self.q("hasScheduleReceipt", r["onsen_item_id"].clone()))
    }
    fn handable(&self, rs: &[V]) -> bool {
        rs.is_empty() || rs.iter().any(|r| self.owned(r) && !self.schedule_done(r))
    }
    fn item_writer(&self) -> bool {
        yes(&self.q("hasWriter", V::Null))
    }
    fn gate_open(&mut self) {
        self.send("onGateOpen", V::Null);
    }
}

fn clip(text: &str, max: usize) -> String {
    let t = flat(text);
    if units(&t) > max {
        format!("{}…", cut(&t, max - 1))
    } else {
        t
    }
}
fn keys(v: &V) -> Vec<String> {
    v.as_object()
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default()
}
fn person(r: &V) -> bool {
    r["kind"] == "message" && !matches!(s(&r["from_kind"]), "agent" | "system")
}
fn mesh_call(ev: &V) -> bool {
    ev["source"] == "mesh" && or(&ev["line"], "call") == "call"
}
