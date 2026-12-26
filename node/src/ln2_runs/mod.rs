//! One journal owner per seat. No lane lock, network operation or child is on the main actor.
#![allow(dead_code)] // Entry points used by the queue, exit and hook writers after integration.
use crate::{
    config::AgentConf,
    now_ms,
    onsen::{iso, Member},
    Res,
};
use futures_util::future::BoxFuture;
use serde_json::{json, Value as V};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::mpsc;

mod patterns;
use patterns::{captures, find, matches};
mod audit;
mod evidence;
mod launch;
mod mcp;
mod query;
mod read;
mod schemas;
mod status;
mod steering;
mod stream;
pub use status::{port_health, routes};
pub mod hook;
mod incident;
#[cfg(test)]
mod tests;

pub type Tool = Result<String, String>;
/// Synchronous operations are local journal/state accesses only. Network calls go through invoke.
/// No callback may re-enter this journal while an operation holds it.
pub trait Bridge: Send + Sync {
    fn local(&self, _op: &str, _arg: V) -> V {
        V::Null
    }
    fn invoke(&self, _op: &str, _arg: V) -> BoxFuture<'_, Result<V, String>> {
        Box::pin(async { Err("unavailable".into()) })
    }
}
pub struct Unconnected;
impl Bridge for Unconnected {}

#[derive(Clone)]
pub struct Lanes(pub Arc<Mutex<Book>>);
pub struct Book {
    pub conf: AgentConf,
    pub dir: PathBuf,
    pub member: Option<Arc<Member>>,
    pub io: Arc<dyn Bridge>,
    // Mirrors of the owner's journal rows. Never serialize the runs, sessions or bearers.
    pub state: V,
    pub events: V,
    pub queue: Vec<V>,
    pub runs: HashMap<String, Live>,
    pub order: Vec<String>,
    pub sessions: HashMap<String, (String, tokio::sync::watch::Sender<bool>)>,
    pub stopping: bool,
    pub steering_armed: bool,
}
impl Lanes {
    pub fn new(conf: &AgentConf, member: Option<Arc<Member>>, io: Arc<dyn Bridge>) -> Self {
        let dir = conf.workspace.clone().unwrap_or_default().join(".lanes");
        Self(Arc::new(Mutex::new(Book {
            conf: conf.clone(),
            dir,
            member,
            io,
            state: json!({}),
            events: json!({}),
            queue: vec![],
            runs: HashMap::new(),
            order: vec![],
            sessions: HashMap::new(),
            stopping: false,
            steering_armed: false,
        })))
    }
    pub fn lock(&self) -> std::sync::MutexGuard<'_, Book> {
        self.0.lock().unwrap()
    }
    pub fn stop(&self) {
        let mut b = self.lock();
        b.stopping = true;
        b.sessions.clear();
    }
}
pub struct Live {
    bearer: String,
    pub tok: V,
    pub data: stream::Stream,
    pub started: i64,
    pub kill: mpsc::UnboundedSender<i32>,
    pub killed: bool,
    pub exited: bool,
}
impl Live {
    fn signal(&mut self, sig: i32) {
        self.killed = true;
        let _ = self.kill.send(sig);
    }
}
impl Book {
    pub fn q(&self, id: &str) -> Option<usize> {
        self.queue.iter().position(|q| q["ev"]["id"] == id)
    }
    pub fn run_of_lane(&self, id: &str) -> Option<&str> {
        self.runs.get(id)?.tok["runId"].as_str()
    }
    fn emit(&self, op: &str, v: V) {
        self.io.local(op, v);
    }
    fn save(&self) {
        self.emit("saveState", self.state.clone())
    }
    fn rec(&self, i: usize, state: &str, fields: V) {
        self.emit(
            "runRec",
            json!({"item":self.queue[i],"state":state,"fields":fields}),
        )
    }
    fn ledger(&self, lane: &str, ev: &V, kind: &str, text: String, refs: V) {
        self.emit("ledger",json!({"lane":lane,"thread":self.state["lanes"][lane]["thread"],"event":ev,"kind":kind,"text":text,"refs":refs}))
    }
    fn report(&self, refs: &[V], outcome: &str, fields: V) {
        if !refs.is_empty() {
            self.emit(
                "report",
                json!({"refs":refs,"outcome":outcome,"fields":fields}),
            )
        }
    }
    fn bind(&self, ev: &V, lane: &str, run: &str, synthetic: bool) {
        for r in list(&ev["onsen_items"]) {
            if !yes(&self.io.local("owns", r.clone())) {
                continue;
            }
            let note = match s(&r["kind"]) {
                "mail" => Some("分流：已交車道（車道處理來信）"),
                "call" => Some("分流：已交車道（車道處理這次呼叫）"),
                _ => None,
            };
            let mut row = json!({"ref":r,"session_id":lane,"turn":run});
            if r["kind"] == "mail" {
                row["mailText"] = if synthetic && !ev["synthetic"].is_null() {
                    ev["synthetic"].clone()
                } else {
                    ev["text"].clone()
                }
            }
            // Claim owner performs the in_session compare-and-set with its durable report.
            if !yes(&self.io.local("in_session_at", r.clone())) {
                row["outcome"] = "in_session".into();
                if let Some(n) = note {
                    row["note"] = n.into()
                }
            }
            self.emit("bind", row)
        }
    }
    fn delivered(&self, lane: &str, ev: &V, at: V) {
        self.emit(
            "peerDelivery",
            json!({"session":lane,"meta":ev["meta"],"refs":ev["onsen_items"],"at":at}),
        );
        let call = s(&ev["mail_call"]);
        if !call.is_empty() && yes(&self.state["outbound"][call]) {
            if let Some(m) = find(r"^mail-([1-9]\d*)$", s(&ev["id"])) {
                self.emit("readMail", json!({"id":m[1],"session":lane}))
            }
        }
    }
}
fn events(q: &V) -> impl Iterator<Item = &V> {
    let mut seen = HashSet::new();
    std::iter::once(&q["ev"])
        .chain(list(&q["extra"]))
        .chain(list(&q["steered"]))
        .filter(move |e| seen.insert(s(&e["id"])))
}
fn refs(q: &V) -> Vec<V> {
    events(q)
        .flat_map(|e| list(&e["onsen_items"]))
        .cloned()
        .collect()
}
fn list(v: &V) -> &[V] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn values(v: &V) -> impl Iterator<Item = &V> {
    v.as_object().into_iter().flat_map(|m| m.values())
}
fn push(v: &mut V, row: V) {
    if !v.is_array() {
        *v = json!([])
    }
    v.as_array_mut().unwrap().push(row)
}
fn remove(v: &mut V, k: &str) {
    if let Some(m) = v.as_object_mut() {
        m.remove(k);
    }
}
fn merge(v: &mut V, o: V) {
    if let V::Object(obj) = o {
        for (k, x) in obj {
            v[k] = x
        }
    }
}
fn s(v: &V) -> &str {
    v.as_str().unwrap_or("")
}
fn string(v: &V) -> String {
    match v {
        V::Null => String::new(),
        V::String(x) => x.clone(),
        V::Object(_) => "[object Object]".into(),
        V::Array(a) => a.iter().map(string).collect::<Vec<_>>().join(","),
        _ => v.to_string(),
    }
}
fn num(v: &V) -> i64 {
    v.as_i64().or_else(|| s(v).parse().ok()).unwrap_or(0)
}
fn yes(v: &V) -> bool {
    match v {
        V::Null => false,
        V::Bool(x) => *x,
        V::String(x) => !x.is_empty(),
        V::Number(n) => n.as_f64() != Some(0.),
        _ => true,
    }
}
fn cut(t: &str, n: usize) -> String {
    String::from_utf16_lossy(&t.encode_utf16().take(n).collect::<Vec<_>>())
}
fn fold(t: &str) -> String {
    t.split_whitespace().collect::<Vec<_>>().join(" ")
}
fn clip(t: &str, n: usize) -> String {
    let t = fold(t);
    if t.encode_utf16().count() > n {
        cut(&t, n.saturating_sub(1)) + "…"
    } else {
        t
    }
}
fn safe(t: &str) -> String {
    t.replace(
        |c: char| !c.is_ascii_alphanumeric() && !"_.-".contains(c),
        "_",
    )
}
fn has(words: &str, v: &str) -> bool {
    words.split_ascii_whitespace().any(|w| w == v)
}
fn append(path: &Path, row: &V) -> std::io::Result<()> {
    use std::{
        io::Write,
        os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    };
    if let Some(parent) = path.parent() {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(parent)?
    }
    let mut f = fs::OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .open(path)?;
    f.write_all(format!("{row}\n").as_bytes())
}
fn jsonl(path: &Path) -> Vec<V> {
    fs::read(path)
        .map(|buf| {
            buf.split(|x| *x == b'\n')
                .filter_map(|x| serde_json::from_slice::<V>(x).ok().filter(V::is_object))
                .collect()
        })
        .unwrap_or_default()
}
