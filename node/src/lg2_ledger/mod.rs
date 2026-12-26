//! Ledger transitions borrow the owning seat's journal, queue and snapshot.
#![allow(dead_code)] // The lane executor and A4 registry land on other branches.

use crate::onsen::{hex, iso};
use serde_json::{json, Value as V};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
};

pub mod commitments;
pub mod followup;
pub mod reminders;

fn s(v: &V) -> &str {
    v.as_str().unwrap_or("")
}
fn txt(v: &V) -> String {
    match v {
        V::String(t) => t.clone(),
        V::Null => String::new(),
        V::Array(a) => a.iter().map(txt).collect::<Vec<_>>().join(","),
        V::Object(_) => "[object Object]".into(),
        V::Number(n) if n.is_f64() => n.as_f64().unwrap().to_string(),
        _ => v.to_string(),
    }
}
fn truth(v: &V) -> bool {
    match v {
        V::Null => false,
        V::Bool(b) => *b,
        V::Number(n) => n.as_f64() != Some(0.),
        V::String(t) => !t.is_empty(),
        _ => true,
    }
}
fn or<'a>(v: &'a V, alt: &'a V) -> &'a V {
    if v.is_null() {
        alt
    } else {
        v
    }
}
fn number(v: &V) -> f64 {
    match v {
        V::Bool(true) => 1.,
        V::Bool(false) | V::Null => 0.,
        V::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        _ => {
            let t = txt(v);
            let n = t.trim();
            if n.is_empty() {
                return 0.;
            }
            for (prefix, base) in [("0x", 16), ("0o", 8), ("0b", 2)] {
                if n.to_lowercase().starts_with(prefix) {
                    return u64::from_str_radix(&n[2..], base)
                        .map(|i| i as f64)
                        .unwrap_or(f64::NAN);
                }
            }
            n.parse().unwrap_or(f64::NAN)
        }
    }
}
fn list(v: &V) -> &[V] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn values(v: &V) -> impl Iterator<Item = &V> {
    v.as_object().into_iter().flat_map(|m| m.values())
}
fn remove(v: &mut V, key: &str) {
    if let Some(m) = v.as_object_mut() {
        m.remove(key);
    }
}
fn push(v: &mut V, x: V) {
    if !v.is_array() {
        *v = json!([])
    }
    v.as_array_mut().unwrap().push(x);
}
fn merge(v: &mut V, fields: V) {
    if let V::Object(m) = fields {
        for (k, x) in m {
            v[k] = x;
        }
    }
}
fn line(t: &str) -> String {
    t.split_whitespace().collect::<Vec<_>>().join(" ")
}
fn cut(t: &str, max: usize) -> String {
    String::from_utf16_lossy(&t.encode_utf16().take(max).collect::<Vec<_>>())
}
fn sim_time(ms: i64) -> String {
    iso(ms.saturating_add(28_800_000))[..16].replace('T', " ")
}
fn stamp(ts: &str) -> String {
    crate::render::parse_iso(ts)
        .map(|ms| sim_time(ms)[5..].into())
        .unwrap_or_else(|| ts.into())
}
fn kind_name(k: &str) -> &str {
    match k {
        "reflex" => "反射線",
        "worker" => "工作線",
        "fork" => "分身線",
        "curator" => "整理線",
        "synthesis" => "綜合線",
        "mail" => "讀信線",
        _ => k,
    }
}
fn label(l: &V) -> String {
    format!("{}#{}", kind_name(s(&l["kind"])), txt(&l["n"]))
}
fn run_events(q: &V) -> Vec<&V> {
    let mut seen = HashSet::new();
    std::iter::once(&q["ev"])
        .chain(list(&q["extra"]))
        .chain(list(&q["steered"]))
        .filter(|e| !e.is_null() && seen.insert(s(&e["id"])))
        .collect()
}

/// g1 supplies journal projection reads in creation order and the shared write
/// path. Patches go through A18, including self planning. These callbacks are
/// local. Anything requiring I/O is posted to its owning task.
pub trait Services {
    fn get(&self, _table: &str, _id: &str) -> V {
        V::Null
    }
    fn scan(&self, _table: &str, _index: &str) -> Vec<V> {
        vec![]
    }
    fn save(&mut self, _state: &V, _force: bool) {}
    fn note(&mut self, _event: &str, _patch: V, _by_main: bool) {}
    fn set_ob(&mut self, _event: &str, _id: &str, _patch: V, _tool: Option<&str>) {}
    fn ledger(&mut self, _record: V) {}
    fn log(&mut self, _name: &str, _record: V) {}
    fn written(&self, _key: &str) -> Option<String> {
        None
    }
    fn pending(&self, _key: &str) -> bool {
        false
    }
    fn owns(&self, _item: &str) -> bool {
        false
    }
    fn new_lane(&mut self, _state: &mut V, _kind: &str, _args: V) -> Option<String> {
        None
    }
    fn enqueue_main(&mut self, _kind: &str, _notification: V, _options: V) -> Option<String> {
        None
    }
    fn handoff_preview(&self, text: &str, max: usize, _id: &str) -> String {
        cut(text, max)
    }
    fn post(&mut self, _action: &'static str, _body: V) {}
}
pub struct Absent;
impl Services for Absent {}

#[derive(Default)]
pub struct Runtime {
    pub stopped: bool,
    pub failed: bool,
    pub checking: bool,
    pub receiving: bool,
    pub taking: bool,
    pub writer: bool,
    pub client: u64,
    pub journal: u64,
    pub waiting_id: bool,
    pub waiting_events: HashSet<String>,
    pub queue: HashMap<String, V>,
    pub running: HashMap<String, V>,
    pub main: V,
    pub member_state: String,
    pub due: reminders::DueState,
    pub followup_cap: Option<f64>,
    pub topic_finishing: HashSet<String>,
}

/// Borrow the A8 snapshot and the current run state on each transition, including
/// async completions. The clock is the sweep/callback time in Unix milliseconds.
pub struct Lanes<'a> {
    pub agent: &'a str,
    pub workspace: &'a Path,
    pub dir: &'a Path,
    pub state: &'a mut V,
    pub live: &'a mut Runtime,
    pub io: &'a mut dyn Services,
    pub now: i64,
}
impl Lanes<'_> {
    fn save(&mut self) {
        self.io.save(self.state, false)
    }
    fn queue(&self, event: &str) -> &V {
        self.live.queue.get(event).unwrap_or(&V::Null)
    }
    fn lane(&self, id: &str) -> &V {
        &self.state["lanes"][id]
    }
    fn event(&self, id: &str) -> V {
        self.io.get("event", id)
    }
    fn append(&mut self, event: &str, field: &str, value: V) {
        let mut records = self.event(event)[field].take();
        push(&mut records, value);
        self.io.note(event, json!({(field):records}), false)
    }
    fn enqueue(&mut self, event: &V, lane: &str, priority: u8) {
        self.io.post(
            "enqueue",
            json!({"ev":event,"lane":lane,"priority":priority}),
        )
    }
    fn route(&mut self, rule: &str, ev: &V, lane: &str, source: &str, note: &str) {
        let mut row = json!({"event":ev["id"],"source":source,"from":ev["from"],"target":"lane","lane":lane,"thread":self.lane(lane)["thread"],"note":note});
        if truth(&ev["followup"]) {
            row["followup"] = ev["followup"].clone();
        }
        self.io
            .post("routeRow", json!({"ownTag":rule,"row":row,"ev":ev}))
    }
}
#[cfg(test)]
mod fixtures;
pub mod memory;
pub mod repository;
pub mod settings;
pub mod topics;
mod unicode;
