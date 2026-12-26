//! Per-agent lane launch, storage and run admission (area-lanes-runs A1–A24).
//! The routing, child process and recovery entry points live in sibling ports.
#![allow(dead_code)]
use crate::{
    config::AgentConf,
    onsen::{iso, uuid},
    Res,
};
use serde_json::{json, Value};
use std::{
    fs::{self, File, OpenOptions},
    io::Write,
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::{Path, PathBuf},
    time::Duration,
};

pub mod audit;
pub mod catalog;
pub mod launch;
pub mod pairing;
pub mod replay;
pub mod retention;
pub mod snapshot;
pub mod state;

pub async fn cli() -> Option<Res<()>> {
    let mut words = std::env::args().skip(1);
    match words.next()?.as_str() {
        "--lanes-store" => Some(snapshot::cli(words.collect(), false)),
        "--lanes-auto-import" => Some(snapshot::cli(words.collect(), true)),
        "--lanes-launch" => Some(launch::cli(&words.collect::<Vec<_>>())),
        _ => None,
    }
}

fn abs(path: &Path) -> Res<PathBuf> {
    let mut out = PathBuf::new();
    for c in std::env::current_dir()?.join(path).components() {
        match c {
            std::path::Component::ParentDir => {
                out.pop();
            }
            _ => out.push(c),
        }
    }
    Ok(out)
}

fn mkdir(p: &Path) -> std::io::Result<()> {
    fs::DirBuilder::new().recursive(true).mode(0o700).create(p)
}
fn suffixed(path: &Path, s: &str) -> PathBuf {
    let mut p = path.as_os_str().to_owned();
    p.push(s);
    p.into()
}
fn private(path: &Path) -> std::io::Result<File> {
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
}
fn atomic(p: &Path, bytes: &[u8], mode: u32) -> Res<()> {
    let tmp = suffixed(p, &format!(".{}.tmp", std::process::id()));
    replace(&tmp, p, bytes, mode)
}
fn replace(tmp: &Path, p: &Path, bytes: &[u8], mode: u32) -> Res<()> {
    let mut f = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(mode)
        .custom_flags(libc::O_NOFOLLOW)
        .open(tmp)?;
    f.write_all(bytes)?;
    drop(f);
    fs::rename(tmp, p)?;
    Ok(())
}
fn read_trim(p: &Path) -> String {
    fs::read_to_string(p).unwrap_or_default().trim().to_owned()
}
fn read_json(p: &Path) -> Option<Value> {
    serde_json::from_slice(&fs::read(p).ok()?).ok()
}
fn s(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}
fn list(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn num(v: &Value) -> i64 {
    v.as_i64().unwrap_or_default()
}
fn truth(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.),
        Value::String(t) => !t.is_empty(),
        _ => true,
    }
}
fn or<'a>(v: &'a Value, f: &'a Value) -> &'a Value {
    if v.is_null() {
        f
    } else {
        v
    }
}
fn cut(t: &str, n: usize) -> String {
    String::from_utf16_lossy(&t.encode_utf16().take(n).collect::<Vec<_>>())
}
fn valid_uuid(t: &str) -> bool {
    t.len() == 36
        && t.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}

#[cfg(test)]
pub struct Temp(pub PathBuf);
#[cfg(test)]
impl Temp {
    pub fn new() -> Self {
        let root = std::env::temp_dir().join(format!("onwtest-n1-{}", uuid()));
        mkdir(&root).unwrap();
        Self(root)
    }
}
#[cfg(test)]
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn remove(v: &mut Value, key: &str) -> Option<Value> {
    v.as_object_mut()?.remove(key)
}
fn object(v: &Value) -> impl Iterator<Item = (&String, &Value)> {
    v.as_object().into_iter().flatten()
}
fn overlay(v: &mut Value, d: &Value) {
    for (k, x) in object(d) {
        v[k] = x.clone()
    }
}
fn js(v: &Value) -> String {
    match v {
        Value::String(t) => t.clone(),
        Value::Null => String::new(),
        _ => v.to_string(),
    }
}
fn fallback<'a>(v: &'a Value, d: &'a str) -> &'a str {
    v.as_str().unwrap_or(d)
}
fn units(t: &str) -> usize {
    t.encode_utf16().count()
}
fn clean(t: &str) -> String {
    t.split_whitespace().collect::<Vec<_>>().join(" ")
}
fn ts(v: &Value) -> Option<i64> {
    crate::render::parse_iso(s(v))
}
#[cfg(test)]
fn conf(name: &str) -> AgentConf {
    toml::from_str(&format!("name='{name}'")).unwrap()
}
