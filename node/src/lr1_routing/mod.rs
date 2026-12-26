//! Per-agent lanes state and routing used by the TG-side receiver and main pump.
//! All disk operations run on the owning lane worker, never in Agent::on.
#![allow(dead_code)] // Entry points also used by the paired router and run writers.
use crate::{
    onsen::{iso, uuid},
    render::parse_iso,
    Res,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior::Immediate};
use serde_json::{json, Value as V};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::Write,
    os::unix::fs::{DirBuilderExt, FileExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
};

mod history;
pub mod journal;
mod projections;
pub mod reminders;
pub mod schema;

fn s(v: &V) -> &str {
    v.as_str().unwrap_or_default()
}
fn string(v: &V) -> String {
    match v {
        V::Null => String::new(),
        V::String(t) => t.clone(),
        _ => v.to_string(),
    }
}
fn number(v: &V) -> i64 {
    v.as_i64().or_else(|| s(v).parse().ok()).unwrap_or_default()
}
fn yes(v: &V) -> bool {
    match v {
        V::Null => false,
        V::Bool(b) => *b,
        V::Number(n) => n.as_f64() != Some(0.),
        V::String(t) => !t.is_empty(),
        _ => true,
    }
}
fn list(v: &V) -> &[V] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn entries(v: &V) -> impl Iterator<Item = (&String, &V)> {
    v.as_object().into_iter().flatten()
}
fn remove(v: &mut V, k: &str) {
    if let Some(m) = v.as_object_mut() {
        m.remove(k);
    }
}
fn extend(v: &mut V, extras: &V) {
    for (k, x) in entries(extras) {
        v[k] = x.clone()
    }
}
fn clip(t: &str, units: usize) -> String {
    String::from_utf16_lossy(&t.encode_utf16().take(units).collect::<Vec<_>>())
}
fn dir(path: &Path) -> Res<()> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path)?;
    Ok(())
}
#[cfg(test)]
fn temp() -> PathBuf {
    let p = std::env::temp_dir().join(format!("onwtest-r1-{}", uuid()));
    dir(&p).unwrap();
    p
}
pub mod archive;
pub mod attention;
pub mod audit;
pub mod binding;
pub mod decision;
mod fleet;
#[cfg(test)]
mod journal_tests;
pub mod keys;
pub mod mesh;
pub mod pattern;
pub mod replies;
pub mod rules;
pub mod state;
pub mod sync;
pub mod timing;
pub mod titles;
fn coalesce<'a>(values: &[&'a V]) -> &'a V {
    values
        .iter()
        .copied()
        .find(|v| !v.is_null())
        .unwrap_or(&V::Null)
}
pub mod countdown;
pub mod main_queue;

pub mod peer_history;
#[cfg(test)]
mod queue_tests;
pub mod to_main;
