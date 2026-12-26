//! Lane receipts, mail and transfers. All mutable state belongs to the member or
//! to a specific running lane. The bridge methods are filled in by the owners of
//! the claim ledger, receipt codec and lane runtime at integration time.
#![allow(dead_code)]

use crate::{
    now_ms,
    onsen::{iso, Member},
    Res,
};
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};

pub(crate) mod calls;
pub(crate) mod deadline;
pub(crate) mod guard;
pub(crate) mod lane;
pub(crate) mod notice;
mod pattern;
pub(crate) mod receipt;
pub(crate) mod results;
pub(crate) mod rotate;
pub(crate) use results::Results;

fn js(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Object(_) => "[object Object]".into(),
        Value::Array(a) => a.iter().map(js).collect::<Vec<_>>().join(","),
        Value::Null => String::new(),
        _ => v.to_string(),
    }
}
fn s(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}
fn yes(v: &Value) -> bool {
    match v {
        Value::Null | Value::Bool(false) => false,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(t) => !t.is_empty(),
        _ => true,
    }
}
fn cut(t: &str, max: usize) -> String {
    String::from_utf16_lossy(&t.encode_utf16().take(max).collect::<Vec<_>>())
}
fn flat(t: &str) -> String {
    t.split_whitespace().collect::<Vec<_>>().join(" ")
}
fn put(v: &mut Value, key: &str, x: impl Into<Value>) {
    v[key] = x.into();
}
fn remove(v: &mut Value, key: &str) {
    if let Some(o) = v.as_object_mut() {
        o.remove(key);
    }
}
fn entries(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or(&[])
}
fn push(v: &mut Value, key: &str, x: Value) {
    if !v[key].is_array() {
        v[key] = json!([]);
    }
    v[key].as_array_mut().unwrap().push(x);
}
fn component(text: &str) -> String {
    // encodeURIComponent also leaves these five punctuation marks alone.
    crate::onsen::encode(text)
        .replace("%21", "!")
        .replace("%27", "'")
        .replace("%28", "(")
        .replace("%29", ")")
        .replace("%2A", "*")
}

#[derive(Default, Clone, Debug, PartialEq)]
pub(crate) struct Held {
    pub item: String,
    pub call: String,
    pub run: String,
    pub claim: String,
    pub scheduled: bool,
    pub turn: String,
    pub retired: Option<i64>,
    pub final_state: Option<String>,
    pub previous: bool,
    pub existing: Option<String>,
}

/// A46 returns only owned rows. Main bindings are independent of row lifetime.
#[derive(Clone, Default)]
pub(crate) struct Claim {
    pub held: Held,
    pub session: String,
    pub delivered: bool,
    pub awaiting: bool,
    pub alert_call: bool,
    pub replies: Vec<String>,
}
#[derive(Default)]
pub(crate) struct Bindings {
    pub owned: Vec<Claim>,
    pub main: Vec<Held>,
    pub fifo: Vec<Value>,
}
impl Bindings {
    fn row(&self, item: &str) -> Option<&Claim> {
        self.owned.iter().find(|r| r.held.item == item)
    }
}

/// A45 owns the representation. The unavailable codec never invents a result.
pub(crate) trait Codec: Send + Sync {
    fn steps(&self, input: &Value) -> Result<Vec<Value>, String> {
        if input.is_null() || input.as_array().is_some_and(Vec::is_empty) {
            Ok(vec![])
        } else {
            Err("receipt steps unavailable".into())
        }
    }
    fn clean(&self, _text: &str) -> String {
        String::new()
    }
    fn report(&self, _args: &Value) -> Option<Value> {
        None
    }
    fn outcome(&self, _o: &Value) -> String {
        String::new()
    }
    fn encode(&self, _outcome: Option<&str>, _text: &str, _steps: &[Value]) -> Option<Value> {
        None
    }
    fn result(&self, o: &Value, text: &str, steps: &[Value]) -> Option<Value> {
        self.encode(
            Some(&self.outcome(o).replace('-', "_")),
            &self.clean(text),
            steps,
        )
    }
}

/// Called synchronously on the SQLite writer for admission and recovery. The
/// implementation must use the supplied transaction and never re-enter Store.
pub(crate) trait Bridge: Codec {
    fn bindings(&self, _db: &rusqlite::Connection) -> rusqlite::Result<Bindings> {
        Ok(Bindings::default())
    }
    fn save_main(&self, _db: &rusqlite::Connection, _main: &Held) -> rusqlite::Result<()> {
        Ok(())
    }
    fn replay(&self, _db: &rusqlite::Connection, _report: &Value) -> rusqlite::Result<()> {
        Ok(())
    }
    fn missing(
        &self,
        _db: &rusqlite::Connection,
        _item: &str,
        _claim: &str,
    ) -> rusqlite::Result<()> {
        Ok(())
    }
    fn settled(&self, _idem: &str, _fate: Value) {}
    fn skipped(&self, _idem: &str, _info: Value) {}
    fn can_sync(&self) -> bool {
        true
    }
    fn recording(&self) -> bool {
        true
    }
    fn lane(&self, _bearer: &str) -> Option<Arc<tokio::sync::Mutex<lane::Lane>>> {
        None
    }
    fn events(&self) -> bool {
        false
    }
}
struct Absent;
impl Codec for Absent {}
impl Bridge for Absent {}

#[cfg(test)]
mod tests;
