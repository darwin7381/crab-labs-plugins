//! Conversation screen control. One officer per conversation, one busy guard per pane.
//! All I/O runs outside the delivery actor. Interfaces to adjacent sheets are listed
//! in INTEGRATION-s3.md.
#![allow(dead_code)] // adapters for the screen, Action, launcher and lanes writers

use crate::{now_ms, onsen::iso};
use serde_json::{json, Value};
use std::{future::Future, path::PathBuf, pin::Pin, sync::Arc, time::Duration};

pub mod model;
pub mod press;

pub type Work<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
pub type Result<T> = std::result::Result<T, String>;

pub trait Clock: Send + Sync {
    fn now(&self) -> i64 {
        now_ms()
    }
    fn sleep(&self, ms: u64) -> Work<'_, ()> {
        Box::pin(tokio::time::sleep(Duration::from_millis(ms)))
    }
}

fn slice(text: &str, units: usize) -> String {
    String::from_utf16_lossy(&text.encode_utf16().take(units).collect::<Vec<_>>())
}

fn flat(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}
fn string(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}
fn array(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}
fn indent_one(v: &Value) -> Vec<u8> {
    use serde::Serialize;
    let mut bytes = vec![];
    let mut ser = serde_json::Serializer::with_formatter(
        &mut bytes,
        serde_json::ser::PrettyFormatter::with_indent(b" "),
    );
    v.serialize(&mut ser).expect("JSON value");
    bytes
}

#[derive(Clone, Debug, Default)]
pub struct Target {
    pub tmux: String,
    pub label: String,
    pub projects_dir: Option<PathBuf>,
    pub test: bool,
}

/// A48's look with the corresponding A48 classification of notices and hints.
#[derive(Clone, Default, Debug)]
pub struct Look {
    pub hash: String,
    pub screen_hash: Option<String>,
    pub state: String,
    pub lines: Vec<String>,
    pub pane: String,
    pub full: Option<String>,
    pub in_mode: bool,
    pub path: PathBuf,
    pub menu: Value,
    pub typed: Option<bool>,
    pub usage_limit: bool,
    pub rate_menu: bool,
    pub hints: bool,
}

impl Look {
    pub fn kind(&self) -> &str {
        string(&self.menu["kind"])
    }
    fn moved(&self, tail: &str, screen: Option<&str>) -> bool {
        !self.matches(tail, screen) || matches!(self.state.as_str(), "IDLE" | "WORKING")
    }
    fn matches(&self, tail: &str, screen: Option<&str>) -> bool {
        self.hash == tail && (screen.is_none() || self.screen_hash.as_deref() == screen)
    }
}

/// A47–50 are provided by s2. The disabled defaults perform no capture or input.
pub trait Pane: Clock {
    fn still_on(&self, _tmux: &str) -> bool {
        false
    }
    fn attended<'a>(&'a self, _tmux: &'a str) -> Work<'a, Option<i64>> {
        Box::pin(async { None })
    }
    fn look<'a>(&'a self, _tmux: &'a str, _age_ms: i64) -> Work<'a, Option<Look>> {
        Box::pin(async { None })
    }
    fn cancel_mode<'a>(&'a self, _tmux: &'a str) -> Work<'a, Result<()>> {
        Box::pin(async { Err("no pane".into()) })
    }
    fn send_key<'a>(&'a self, _tmux: &'a str, _key: &'a str) -> Work<'a, Result<()>> {
        Box::pin(async { Err("no pane".into()) })
    }
    fn send_text<'a>(&'a self, _tmux: &'a str, _text: &'a str) -> Option<Work<'a, Result<()>>> {
        None
    }
    // Do not expose screen text before the A50 redactor has been connected.
    fn redact(&self, _s: &str) -> String {
        "(hidden)".into()
    }
}

pub mod answer;
pub mod asks;
pub mod control;
pub mod judge;
pub mod limit;
pub mod menu;
pub mod officer;
#[cfg(test)]
mod tests;
pub mod tick;
pub mod trust;
