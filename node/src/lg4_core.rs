//! Live lane ledger extensions. Input rows use the same keys as the journal.
//! Each caller owns its seat's rows and applies returned effects in order.
#![allow(dead_code)] // Entry points shared with the ledger, router and run branches.
use crate::{
    now_ms,
    onsen::{iso, uuid},
    render::parse_iso,
};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    time::Duration,
};
#[path = "lg4_cards.rs"]
pub mod cards;
#[path = "lg4_decision.rs"]
pub mod decision;
#[path = "lg4_digest.rs"]
pub mod digest;
#[path = "lg4_mail.rs"]
pub mod mail;

pub type Tool = Result<String, String>;
pub type Rows = Vec<Value>;

fn s(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}
fn string(v: &Value) -> String {
    match v {
        Value::String(x) => x.clone(),
        Value::Null => String::new(),
        Value::Object(_) => "[object Object]".into(),
        Value::Array(xs) => xs.iter().map(string).collect::<Vec<_>>().join(","),
        _ => v.to_string(),
    }
}
fn yes(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.),
        Value::String(x) => !x.is_empty(),
        _ => true,
    }
}
fn arr(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn push(v: &mut Value, row: Value) {
    if !v.is_array() {
        *v = json!([])
    }
    v.as_array_mut().unwrap().push(row);
}
fn merge(mut v: Value, fields: Value) -> Value {
    if let Value::Object(map) = fields {
        for (k, x) in map {
            v[k] = x
        }
    }
    v
}
fn without(mut v: Value, keys: &[&str]) -> Value {
    if let Some(obj) = v.as_object_mut() {
        for k in keys {
            obj.remove(*k);
        }
    }
    v
}
fn take(x: &str, n: usize) -> String {
    String::from_utf16_lossy(&x.encode_utf16().take(n).collect::<Vec<_>>())
}
fn fold(x: &str) -> String {
    x.split_whitespace().collect::<Vec<_>>().join(" ")
}
fn clip(x: &str, n: usize) -> String {
    let x = fold(x);
    if x.encode_utf16().count() > n {
        take(&x, n.saturating_sub(1)) + "…"
    } else {
        x
    }
}
fn num(v: &Value) -> i64 {
    v.as_i64().or_else(|| s(v).trim().parse().ok()).unwrap_or(0)
}
fn pending(w: &Value) -> bool {
    !yes(&w["decided"]) && !yes(&w["checked"])
}
fn owing(o: &Value) -> bool {
    matches!(s(&o["state"]), "open" | "requested")
}
fn main_owed(e: &Value, o: &Value) -> bool {
    (matches!(s(&o["kind"]), "joey" | "receipt") || (o["kind"] == "peer" && o["level"] == "answer"))
        && (o["state"] == "handed"
            || (o["state"] == "open" && (o["owner"] == "main" || e["owner"] == "main")))
}
fn can_wait(h: &Value, now: i64) -> bool {
    h["urgency"] == "can_wait"
        && (h["deadline"].is_null() || now < num(&h["deadline"]).saturating_sub(3600000))
}

/// Ordered calls to the shared A1/A8/A10/A18 stores. No private ledger copy.
#[derive(Debug, PartialEq)]
pub enum Effect {
    Ledger(Value),
    Run(Value),
    Route(Value),
    Logos(&'static str, Value),
    Add(String, Value),
    Note(String, Value, Option<bool>),
    Set(String, Value, Value),
    Open(String, Value),
    Inbound(Value, Value),
    Enqueue(Value),
    Save,
    Pump,
    After(u64),
    Report(Value, &'static str, String),
    Gate,
    Terminal(Value),
    Exit(Value),
    MeetAnswer(Value),
    CheckMail(Value),
    Main(Value),
    Signal(i32),
    System(String),
}
use Effect::*;
pub type Effects = Vec<Effect>;

/// Per-seat IANA zone. Read the OS transition table once, never change process TZ.
#[derive(Clone)]
pub struct Clock {
    pub label: String,
    offsets: Vec<(i64, i32)>,
}
impl Default for Clock {
    fn default() -> Self {
        Self {
            label: "UTC+8".into(),
            offsets: vec![(i64::MIN, 28800)],
        }
    }
}
impl Clock {
    pub fn new(zone: Option<&str>, label: Option<&str>) -> Self {
        let mut c = Self::default();
        if let Some(label) = label.filter(|x| !x.is_empty()) {
            c.label = label.into()
        }
        let zone = zone.filter(|v| !v.is_empty()).unwrap_or("Asia/Taipei");
        if zone.split('/').all(|p| {
            !p.is_empty()
                && p.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_+-".contains(&b))
        }) {
            if let Some(t) = std::fs::read(std::path::Path::new("/usr/share/zoneinfo").join(zone))
                .ok()
                .and_then(|b| transitions(&b))
            {
                c.offsets = t
            }
        }
        c
    }
    pub fn local(&self, ms: i64) -> String {
        let idx = self
            .offsets
            .partition_point(|&(t, _)| t <= ms.div_euclid(1000))
            .saturating_sub(1);
        iso(ms + 1000 * i64::from(self.offsets[idx].1))[5..16].replace('T', " ")
    }
    pub fn stamp(&self, x: &str) -> String {
        parse_iso(x)
            .map(|t| self.local(t))
            .unwrap_or_else(|| x.to_owned())
    }
    pub fn when(&self, x: &str) -> String {
        parse_iso(x)
            .map(|t| format!("{}（{}）", self.local(t), self.label))
            .unwrap_or_else(|| x.to_owned())
    }
}
fn transitions(b: &[u8]) -> Option<Vec<(i64, i32)>> {
    if b.get(..4)? != b"TZif" {
        return None;
    }
    let int = |i| Some(u32::from_be_bytes(b.get(i..i + 4)?.try_into().ok()?) as usize);
    let second = 44 + int(20)? + int(24)? + 8 * int(28)? + 5 * int(32)? + 6 * int(36)? + int(40)?;
    let len = int(second + 32)?;
    let times = second + 44;
    let types = times + 9 * len;
    let mut result = vec![(i64::MIN, int(types)? as i32)];
    for i in 0..len {
        let start = times + 8 * i;
        let t = i64::from_be_bytes(b.get(start..start + 8)?.try_into().ok()?);
        result.push((
            t,
            int(types + 6 * usize::from(*b.get(times + 8 * len + i)?))? as i32,
        ));
    }
    Some(result)
}

#[path = "lg4_prompt.rs"]
pub mod prompt;

#[path = "lg4_renew.rs"]
pub mod renew;
