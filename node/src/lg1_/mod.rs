//! Lanes ledger. A seat owns one writer. The index is rebuildable, the workspace
//! journals are authoritative. Do all file/SQLite work on a blocking worker.
#![allow(dead_code)] // Entry points for the router, lane runner and independent readers.
use crate::{
    now_ms,
    onsen::{hex, iso, uuid},
    Res,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior::Immediate};
use serde_json::{json, Value as V};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::unix::fs::{DirBuilderExt, FileExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

pub mod archive;
pub mod digest;
pub mod events;
pub mod history;
mod patterns;
pub mod query;
pub mod restart;
pub mod spool;
pub mod state;
mod strings;
mod time;
use patterns::{matches_re, sha, Re};
use strings::*;
use time::*;

pub struct Ledger {
    pub agent: String,
    pub dir: PathBuf,
    pub workspace: PathBuf,
    db: Connection,
    marks: HashMap<&'static str, (String, String)>,
    limit: u64,
    logos: String,
    owner: String,
    stopping: bool,
    failed: bool,
    ob_seq: u64,
    flushing: bool,
    quarantine_after: i64,
    pub alert: Option<Arc<dyn Fn(&str) -> Res<()> + Send + Sync>>,
    pub spool_ready: Arc<tokio::sync::Notify>,
    pub take_writer: bool,
    pub member: String,
    pub state: state::State,
    pub queue: HashMap<String, V>,
    pub running: HashSet<String>,
    pub thread_sink: Option<Arc<dyn Fn(&[V]) -> bool + Send + Sync>>,
    archive_days: f64,
    zone: Zone,
    label: String,
    clock: Option<i64>,
}
fn mkdir(dir: &Path) -> io::Result<()> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)
}
fn append(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(path)
}
fn temp(path: &Path) -> PathBuf {
    path.with_file_name(format!(
        "{}.{}.tmp",
        path.file_name().unwrap().to_string_lossy(),
        std::process::id()
    ))
}
fn atomic(path: &Path, bytes: &[u8], mode: u32) -> io::Result<()> {
    let t = temp(path);
    let _ = fs::remove_file(&t);
    OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(mode)
        .open(&t)?
        .write_all(bytes)?;
    fs::rename(t, path)
}
impl Ledger {
    fn new(agent: &str, workspace: &Path, dir: &Path, path: &Path, limit: u64) -> Res<Self> {
        mkdir(&dir.join("run"))?;
        let db = Connection::open(path)?;
        db.execute_batch(
            "PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;",
        )?;
        let mut s = Self {
            agent: agent.into(),
            workspace: workspace.into(),
            dir: dir.into(),
            db,
            marks: HashMap::new(),
            limit: if (1..=9007199254740991).contains(&limit) {
                limit
            } else {
                8 * 1024 * 1024
            },
            logos: String::new(),
            owner: uuid(),
            stopping: false,
            failed: false,
            ob_seq: 0,
            flushing: false,
            quarantine_after: 0,
            alert: None,
            spool_ready: Default::default(),
            take_writer: true,
            member: agent.into(),
            state: state::State::load(dir),
            queue: HashMap::new(),
            running: HashSet::new(),
            thread_sink: None,
            archive_days: 7.,
            zone: Zone::new("Asia/Taipei"),
            label: "UTC+8".into(),
            clock: None,
        };
        s.start_history()?;
        s.db.execute_batch(events::SCHEMA)?;
        s.db.execute_batch(spool::SCHEMA)?;
        s.db.execute_batch(archive::SCHEMA)?;
        if s.archive_file().exists() {
            if let Err(e) = s.sync_archive(false) {
                tracing::warn!("lanes: archive index unavailable: {e}")
            }
        }
        Ok(s)
    }
    pub fn now(&self) -> i64 {
        self.clock.unwrap_or_else(now_ms)
    }
    pub fn admit(&self) -> Res<String> {
        if self.stopping {
            return Err("lanes stopped".into());
        }
        if self.failed {
            return Err("outbound writer unavailable".into());
        }
        Ok(self.owner.clone())
    }
    fn may_persist(&self, admitted: Option<&str>) -> Res<bool> {
        match admitted {
            Some(a) if a != self.owner || self.failed => Err("outbound writer unavailable".into()),
            Some(_) => Ok(true),
            None => Ok(!self.stopping && !self.failed),
        }
    }
    fn mirror(&self, kind: &str, row: &V) {
        if self.logos.is_empty() {
            return;
        }
        let url = format!("{}/logos/record", self.logos.trim_end_matches('/'));
        let body = merge(json!({"kind":kind,"agent":self.agent}), row);
        if let Ok(h) = tokio::runtime::Handle::try_current() {
            h.spawn(async move {
                let _ = reqwest::Client::new()
                    .post(url)
                    .timeout(Duration::from_millis(3000))
                    .json(&body)
                    .send()
                    .await;
            });
        }
    }
    pub fn append_jsonl(&mut self, name: &'static str, row: &V, admitted: Option<&str>) -> Res<()> {
        if !self.may_persist(admitted)? {
            return Ok(());
        }
        let now = self.now();
        let path = self.dir.join(format!("{name}.jsonl"));
        let write = || -> Res<()> {
            let mut line = serde_json::to_vec(&merge(json!({"ts":iso(now)}), row))?;
            line.push(b'\n');
            history::rotate(&path, line.len() as u64, self.limit, now)?;
            append(&path)?.write_all(&line)?;
            Ok(())
        };
        if let Err(e) = write() {
            tracing::error!("lanes: append {name}.jsonl failed: {e}");
            return Ok(());
        }
        if !self.stopping {
            if let Err(e) = self.sync(name) {
                tracing::warn!("lanes: index sync for {name}.jsonl failed: {e}")
            }
        }
        Ok(())
    }
    pub fn ledger(&mut self, e: V, admitted: Option<&str>) -> Res<()> {
        let row = json!({"lane":e["lane"],"thread":e["thread"],"event":e["event"],"kind":e["kind"],"text":e["text"],"refs":e["refs"],"detail":e["detail"]});
        self.append_jsonl("ledger", &row, admitted)?;
        self.mirror("lane.ledger",&json!({"lane":e["lane"],"thread":e["thread"],"event":e["event"],"ledger_kind":e["kind"],"text":cut(s(&e["text"]),300),"refs":e["refs"]}));
        Ok(())
    }
    pub fn route_row(&mut self, mut r: V, summary: bool, tap: Option<&dyn Fn(&V)>) {
        if summary {
            r["batch"] = json!(true);
            r["wake_target"] = json!("main_after_step:batch")
        }
        r["decided_by"] = json!(if r["decided_by"] == "new" {
            "new"
        } else {
            "old"
        });
        if let Some(t) = r["text"].as_str() {
            r["text"] = json!(cut(t, 120))
        }
        let _ = self.append_jsonl("routing", &r, None);
        self.mirror("lane.route", &r);
        if let Some(f) = tap {
            f(&r)
        }
    }
}
#[cfg(test)]
struct Lab(PathBuf);
#[cfg(test)]
impl Lab {
    fn new() -> Self {
        let p = std::env::temp_dir().join(format!("onwtest-g1-{}", hex(8)));
        mkdir(&p).unwrap();
        Self(p)
    }
    fn open(&self) -> Ledger {
        Ledger::new(
            "test",
            &self.0,
            &self.0.join(".lanes"),
            &self.0.join("node.db"),
            0,
        )
        .unwrap()
    }
}
#[cfg(test)]
impl Drop for Lab {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
#[derive(Clone)]
pub struct Handle(Arc<Mutex<Ledger>>);
impl Handle {
    pub async fn call<T: Send + 'static>(
        &self,
        f: impl FnOnce(&mut Ledger) -> Res<T> + Send + 'static,
    ) -> Res<T> {
        let h = self.0.clone();
        tokio::task::spawn_blocking(move || {
            let mut l = h.lock().map_err(|_| "lane history writer unavailable")?;
            f(&mut l)
        })
        .await?
    }
    pub async fn drain(&self) -> Res<()> {
        let owner = self.call(|l| l.admit()).await?;
        loop {
            let id = owner.clone();
            if !self
                .call(move |l| {
                    if l.stopping || l.owner != id {
                        Ok(false)
                    } else {
                        l.flush_items(None)
                    }
                })
                .await?
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        Ok(())
    }
}
