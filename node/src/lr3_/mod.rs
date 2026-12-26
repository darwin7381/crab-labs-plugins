//! Main side of take-mode lane routing. Other writers supply the journal,
//! run tokens and checked delivery transactions through the adapters below.
#![allow(dead_code)] // Public consumers in parallel branches.

pub mod context;
mod pattern;
mod words;

use serde_json::{json, Value as V};
use std::time::Duration;

pub fn on(list: &str, agent: &str) -> bool {
    list.split(',')
        .map(str::trim)
        .any(|x| x == "*" || (!x.is_empty() && x == agent))
}
fn s(v: &V) -> &str {
    v.as_str().unwrap_or_default()
}
fn st(v: &V) -> String {
    match v {
        V::String(t) => t.clone(),
        V::Null => String::new(),
        V::Object(_) => "[object Object]".into(),
        V::Array(a) => a.iter().map(st).collect::<Vec<_>>().join(","),
        _ => v.to_string(),
    }
}
fn alt<'a>(v: &'a V, d: &'a str) -> String {
    if v.is_null() {
        d.into()
    } else {
        st(v)
    }
}
fn n(v: &V) -> i64 {
    v.as_i64().or_else(|| s(v).parse().ok()).unwrap_or_default()
}
fn yes(v: &V) -> bool {
    match v {
        V::Null => false,
        V::Bool(b) => *b,
        V::Number(x) => x.as_f64() != Some(0.),
        V::String(t) => !t.is_empty(),
        _ => true,
    }
}
fn arr(v: &V) -> &[V] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn push(v: &mut V, row: V) {
    if !v.is_array() {
        *v = json!([])
    }
    v.as_array_mut().unwrap().push(row)
}
fn units(s: &str) -> usize {
    s.encode_utf16().count()
}
fn cut(s: &str, max: usize) -> &str {
    if s.len() <= max {
        return s;
    }
    let mut left = max;
    for (at, ch) in s.char_indices() {
        if left < ch.len_utf16() {
            return &s[..at];
        }
        left -= ch.len_utf16();
    }
    s
}
fn fold(s: &str) -> String {
    s.split(|c: char| c.is_whitespace() || c == '\u{feff}')
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}
fn clip(s: &str, m: usize) -> String {
    let t = fold(s);
    if units(&t) > m {
        format!("{}…", cut(&t, m.saturating_sub(1)))
    } else {
        t
    }
}
fn number_id(id: &str) -> bool {
    (1..=18).contains(&id.len()) && !id.starts_with('0') && id.bytes().all(|x| x.is_ascii_digit())
}
fn parse(t: &str) -> Option<i64> {
    let t = t.trim();
    if !t.is_ascii() {
        return None;
    }
    let mut iso = t.to_ascii_uppercase();
    if iso.len() == 10 {
        iso += "T00:00:00"
    }
    if iso.len() >= 16 && (iso.len() == 16 || iso.as_bytes()[16] != b':') {
        iso.insert_str(16, ":00")
    }
    if iso.len() < 19 || &iso[13..14] != ":" || &iso[16..17] != ":" {
        return None;
    }
    for (i, min, max) in [
        (5, 1, 12),
        (8, 1, 31),
        (11, 0, 24),
        (14, 0, 59),
        (17, 0, 59),
    ] {
        if !(min..=max).contains(&iso[i..i + 2].parse::<usize>().ok()?) {
            return None;
        }
    }
    let rest = &iso[19..];
    let tail = if let Some(f) = rest.strip_prefix('.') {
        let tail = f.trim_start_matches(|x: char| x.is_ascii_digit());
        if f == tail {
            return None;
        }
        tail
    } else {
        rest
    };
    if tail != "" && tail != "Z" {
        if !tail.starts_with(['+', '-'])
            || !(tail.len() == 5 || tail.len() == 6 && tail.as_bytes()[3] == b':')
            || tail[1..3].parse::<u8>().ok()? > 23
            || tail[tail.len() - 2..].parse::<u8>().ok()? > 59
        {
            return None;
        }
        if tail.len() == 5 {
            iso.insert(iso.len() - 2, ':')
        }
    }
    crate::render::parse_iso(&iso)
}
const ZONE: &str = "UTC+8";
const OFFSET: i64 = 8 * 3600_000;
fn stamp(iso: &str) -> String {
    parse(iso).map_or_else(
        || iso.to_string(),
        |ms| crate::onsen::iso(ms + OFFSET)[5..16].replace("T", " "),
    )
}
fn hhmm(iso: &str) -> String {
    stamp(iso).chars().skip(6).collect()
}

#[cfg_attr(not(target_os = "macos"), link(name = "crypto"))]
unsafe extern "C" {
    #[cfg_attr(target_os = "macos", link_name = "CC_SHA256")]
    fn SHA256(
        data: *const u8,
        #[cfg(not(target_os = "macos"))] len: usize,
        #[cfg(target_os = "macos")] len: u32,
        out: *mut u8,
    ) -> *mut u8;
}
fn fingerprint(text: &str) -> String {
    let mut digest = [0u8; 32];
    // Both system functions consume exactly len bytes and fill 32 bytes.
    unsafe {
        SHA256(text.as_ptr(), text.len() as _, digest.as_mut_ptr());
    }
    digest[..8].iter().map(|b| format!("{b:02x}")).collect()
}
pub mod calls;
pub mod cards;
pub mod delivery;
pub mod digest;
pub mod ledger;
pub mod matter;
pub mod mentions;
pub mod menu;
pub mod recent;
pub mod service;
pub mod tasks;

#[cfg(test)]
async fn test_node() -> (std::sync::Arc<crate::http::Node>, std::path::PathBuf) {
    use crate::{http::Node, store::Store, watch::Watches};
    use std::sync::Arc;
    let dir = std::env::temp_dir().join(crate::onsen::uuid());
    let store = Store::open(std::path::Path::new(":memory:")).unwrap();
    let (watches, ended) = Watches::start(store.clone(), dir.clone()).await.unwrap();
    let conf=serde_json::from_value(json!({"listen":"127.0.0.1:0","state_dir":dir,"machine":"test","test_inject":true,"agent":[{"name":"test"},{"name":"other"}]})).unwrap();
    let node = Arc::new(Node::start(conf, store, watches, ended).await.unwrap());
    (node, dir)
}
