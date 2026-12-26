//! Take-mode lane lifecycle (A73–A95). A caller is the lane runtime of ONE agent.
//! The journal writer owns the durable rows. Keep the wire names on the extensible
//! records (in particular InEvent and ItemRef) so unknown fields survive a retry.
#![allow(dead_code)] // Entry points for the concurrent lane, ledger and routing ports.

use crate::onsen::iso;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

pub(crate) mod close;
pub(crate) mod exit;
pub(crate) mod receipt;
pub(crate) mod settle;
pub(crate) mod stop;
pub(crate) mod tasks;
pub(crate) mod topics;
mod unicode;

fn cut(s: &str, units: usize) -> &str {
    let mut n = 0;
    for (p, c) in s.char_indices() {
        n += c.len_utf16();
        if n > units {
            return &s[..p];
        }
    }
    s
}
fn folded(s: &str) -> String {
    let mut space = false;
    s.chars()
        .filter_map(|c| {
            let ws = c.is_whitespace() || c == '\u{feff}';
            let keep = !ws || !space;
            space = ws;
            keep.then_some(if ws { ' ' } else { c })
        })
        .collect()
}
fn js(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Array(a) => a.iter().map(string).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
        Value::Number(n) if n.is_f64() => n.as_f64().unwrap().to_string(),
        _ => v.to_string(),
    }
}
fn string(v: &Value) -> String {
    if v.is_null() {
        String::new()
    } else {
        js(v)
    }
}
fn field<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or("")
}
fn flag(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}
fn number(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::Bool(b) => Some(*b as u8 as f64),
        Value::String(s) if s.trim().is_empty() => Some(0.),
        _ => string(v).trim().parse().ok(),
    }
}
fn list(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn short_id() -> String {
    crate::onsen::hex(3)
}

/// View of the shared lane and queue rows. A8 supplies the lane, session and thread IDs.
#[derive(Default, Clone, Debug)]
pub struct Lane {
    pub id: String,
    pub kind: String,
    pub n: u64,
    pub thread: String,
    pub title: Option<String>,
    pub created: String,
    pub status: String,
    pub session_id: String,
    pub transcript: PathBuf,
    pub topic: Option<u64>,
    pub topic_name: Option<String>,
    pub anchor: Option<String>,
    pub topic_close: Option<String>,
    pub topic_done: Option<String>,
    pub closed_at: Option<String>,
    pub close_requested: bool,
    pub fork_from: Option<String>,
    pub runs: u64,
    pub tokens_in: u64,
    pub tokens_out: u64,
    pub last: String,
    pub last_fresh: u64,
    pub last_limit_refusal: Option<i64>,
    pub keeper_clear_used: Option<i64>,
}
impl Lane {
    pub fn label(&self) -> String {
        let kind = match self.kind.as_str() {
            "reflex" => "反射線",
            "worker" => "工作線",
            "fork" => "分身線",
            "curator" => "整理線",
            "synthesis" => "綜合線",
            "mail" => "讀信線",
            other => other,
        };
        format!("{kind}#{}", self.n)
    }
}
#[derive(Default, Clone, Debug)]
pub struct Item {
    pub ev: Value,
    pub lane: String,
    pub state: String,
    pub attempts: i64,
    pub priority: f64,
    pub summary: Value,
    pub enqueued: String,
    pub rid: String,
    pub extra: Vec<Value>,
    pub deaths: Vec<Value>,
    pub steered: Vec<Value>,
    pub reconnect: bool,
    pub stuck_restart: bool,
    pub keeper_probe: bool,
    pub not_before: Option<i64>,
    pub run: Option<String>,
}
impl Item {
    pub fn id(&self) -> &str {
        field(&self.ev, "id")
    }
    pub fn events(&self) -> impl Iterator<Item = &Value> {
        let mut seen = HashSet::new();
        std::iter::once(&self.ev)
            .chain(&self.extra)
            .chain(&self.steered)
            .filter(move |e| seen.insert(field(e, "id")))
    }
    pub fn refs(&self) -> impl Iterator<Item = &Value> {
        self.events().flat_map(|e| list(&e["onsen_items"]))
    }
}
/// Shared snapshot fields, in journal enumeration order where the order is observable.
#[derive(Default)]
pub struct State {
    pub lanes: Vec<Lane>,
    pub threads: HashMap<String, Value>,
    pub followups: Vec<Value>,
    pub topics: HashMap<String, String>,
    pub topic_names: HashMap<String, String>,
    pub tickets: HashMap<String, String>,
    pub fanouts: HashMap<String, Value>,
    pub curator: Option<Value>,
    pub wall: Option<Value>,
    pub steering: Vec<(String, Vec<Value>)>,
    pub boundary: Value,
    pub boundary_told: Vec<String>,
}
impl State {
    fn lane(&self, id: &str) -> Option<&Lane> {
        self.lanes.iter().find(|l| l.id == id)
    }
    fn lane_mut(&mut self, id: &str) -> Option<&mut Lane> {
        self.lanes.iter_mut().find(|l| l.id == id)
    }
}

/// Supplied by the shared snapshot, event and audit journals. Saves are barriers:
/// later effects must not be submitted if the owner failed its write.
pub trait Journal {
    /// A10 overrides this when the agent has a different time zone.
    fn stamp(&self, ts: &str) -> String {
        crate::render::parse_iso(ts)
            .map(|ms| iso(ms + 28800000)[5..16].replace('T', " "))
            .unwrap_or_else(|| ts.into())
    }
    fn now(&self) -> i64 {
        crate::now_ms()
    }
    fn save(&mut self, state: &State);
    fn snapshot(&mut self, state: &State) {
        self.save(state)
    }
    fn ledger(&mut self, row: Value);
    fn audit(&mut self, row: Value);
    fn logos(&mut self, name: &str, row: Value);
    fn event(&self, id: &str) -> Option<Value>;
    fn note(&mut self, id: &str, patch: Value);
    fn open_text(&self, _id: &str) -> String {
        String::new()
    }
    fn open_obs(&self, id: &str) -> Vec<Value> {
        self.event(id)
            .map(|e| {
                list(&e["obligations"])
                    .iter()
                    .filter(|o| {
                        matches!(field(o, "state"), "open" | "requested")
                            && o["kind"] != "main"
                            && (o["owner"].is_null() || o["owner"] == "lane")
                    })
                    .cloned()
                    .collect()
            })
            .unwrap_or_default()
    }
}

#[cfg(test)]
mod tests;
