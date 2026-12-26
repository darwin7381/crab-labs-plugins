//! The only state of the node. One connection, owned by one thread; every
//! caller hands it a closure and awaits the answer, so writes are serial and no
//! async worker ever blocks on the disk.

use std::{path::Path, sync::mpsc, thread};

use rusqlite::Connection;
use tokio::sync::oneshot;

use crate::Res;

type Job = Box<dyn FnOnce(&mut Connection) + Send>;

#[derive(Clone)]
pub struct Store {
    tx: mpsc::Sender<Job>,
}

pub(crate) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS pf7_review(
  agent TEXT NOT NULL, event TEXT NOT NULL, entries TEXT NOT NULL, PRIMARY KEY(agent,event));
CREATE TABLE IF NOT EXISTS pf7_recovery(
  agent TEXT PRIMARY KEY, legacy_cuts_skipped INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS pf7_ref(
  agent TEXT NOT NULL, delivery TEXT NOT NULL, item TEXT NOT NULL, ref TEXT NOT NULL,
  binding TEXT NOT NULL DEFAULT '{}', PRIMARY KEY(agent,delivery,item));
CREATE TABLE IF NOT EXISTS pf7_wall(
  agent TEXT PRIMARY KEY, since INTEGER NOT NULL, refusal INTEGER NOT NULL, detail TEXT NOT NULL, refused TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS pf7_resume(
  agent TEXT NOT NULL, item TEXT NOT NULL, receipt TEXT NOT NULL, PRIMARY KEY(agent,item));
CREATE TABLE IF NOT EXISTS pf7_private_outbox(
  agent TEXT NOT NULL, event TEXT NOT NULL, label TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(agent,event));
CREATE TABLE IF NOT EXISTS ctl_model(agent TEXT PRIMARY KEY, seen TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS item(
  id INTEGER PRIMARY KEY, agent TEXT NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL,
  body TEXT NOT NULL, meta TEXT NOT NULL, state TEXT NOT NULL,
  queued_at INTEGER NOT NULL, bound_at INTEGER, done_at INTEGER,
  onsen_item TEXT, claim TEXT, from_owner INTEGER NOT NULL DEFAULT 0, UNIQUE(agent, key));
CREATE TABLE IF NOT EXISTS outbox(
  id INTEGER PRIMARY KEY, agent TEXT NOT NULL, report INTEGER NOT NULL DEFAULT 0, method TEXT NOT NULL,
  path TEXT NOT NULL, body TEXT NOT NULL, idem TEXT, created INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS outbox_next ON outbox(agent, report, id);
CREATE TABLE IF NOT EXISTS finished(agent TEXT NOT NULL, item TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(agent, item));
CREATE TABLE IF NOT EXISTS cmd1_claim(
  agent TEXT NOT NULL, item TEXT NOT NULL, claim_id TEXT NOT NULL, pending_switch TEXT, PRIMARY KEY(agent, item));
CREATE TABLE IF NOT EXISTS file_ref(agent TEXT NOT NULL, ref TEXT NOT NULL, url TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(agent, ref));
CREATE INDEX IF NOT EXISTS item_open ON item(agent, id) WHERE state IN ('queued', 'offered', 'bound');
CREATE TABLE IF NOT EXISTS lr3_rules(agent TEXT PRIMARY KEY, rules_shown TEXT);
CREATE TABLE IF NOT EXISTS turn(
  agent TEXT PRIMARY KEY, phase TEXT NOT NULL, session TEXT, tool_open TEXT, since INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS scr2_state(agent TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(agent,kind));
CREATE TABLE IF NOT EXISTS ln3_item_spool(
  n INTEGER PRIMARY KEY, agent TEXT NOT NULL, key TEXT NOT NULL, body TEXT NOT NULL, creating INTEGER NOT NULL, rejected INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS ln3_item_receipt(
  agent TEXT NOT NULL, key TEXT NOT NULL, id TEXT NOT NULL, signature TEXT NOT NULL, PRIMARY KEY(agent,key));
CREATE TABLE IF NOT EXISTS lg3_results(
  id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, key TEXT NOT NULL,
  entry TEXT NOT NULL, UNIQUE(agent,key));
CREATE TABLE IF NOT EXISTS lr2_mail_events(
  ordinal INTEGER PRIMARY KEY, agent TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(agent, id));
CREATE TABLE IF NOT EXISTS watch(
  id TEXT PRIMARY KEY, agent TEXT NOT NULL, name TEXT NOT NULL, command TEXT NOT NULL,
  deadline INTEGER NOT NULL, pid INTEGER, born INTEGER, started INTEGER NOT NULL,
  state TEXT NOT NULL, exit_code INTEGER, ended INTEGER);
CREATE INDEX IF NOT EXISTS watch_running ON watch(agent) WHERE state = 'running';
CREATE TABLE IF NOT EXISTS lg4_mail_events(agent TEXT PRIMARY KEY, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS cmd2_chain(
  agent TEXT NOT NULL, project TEXT NOT NULL, chain TEXT NOT NULL, PRIMARY KEY(agent, project));
CREATE TABLE IF NOT EXISTS cmd2_starts(agent TEXT PRIMARY KEY, state TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS cmd2_lines(agent TEXT PRIMARY KEY, lines TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS scr3_switch(
  agent TEXT NOT NULL, item TEXT NOT NULL, claim TEXT NOT NULL,
  pending_switch TEXT NOT NULL, PRIMARY KEY(agent, item));
";

impl Store {
    pub fn open(path: &Path) -> Res<Self> {
        let mut conn = Connection::open(path)?;
        conn.query_row("PRAGMA journal_mode = WAL", [], |r| r.get::<_, String>(0))?;
        conn.execute_batch("PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;")?;
        conn.execute_batch(SCHEMA)?;
        // The version of a finished row, as Onsen confirmed it (added after the first installations).
        let versioned = conn.prepare("SELECT 1 FROM pragma_table_info('finished') WHERE name = 'version'")?.exists([])?;
        if !versioned {
            conn.execute_batch("ALTER TABLE finished ADD COLUMN version INTEGER")?;
        }
        // A queued reply's notice of delay was given.
        if !conn.prepare("SELECT 1 FROM pragma_table_info('outbox') WHERE name = 'notified'")?.exists([])? {
            conn.execute_batch("ALTER TABLE outbox ADD COLUMN notified INTEGER NOT NULL DEFAULT 0")?;
        }
        // What a stopped turn answered with, kept until its claims are completed.
        if !conn.prepare("SELECT 1 FROM pragma_table_info('item') WHERE name = 'replies'")?.exists([])? {
            conn.execute_batch("ALTER TABLE item ADD COLUMN replies TEXT; ALTER TABLE item ADD COLUMN session TEXT")?;
        }
        let (tx, rx) = mpsc::channel::<Job>();
        thread::Builder::new().name("store".into()).spawn(move || {
            for job in rx {
                job(&mut conn)
            }
        })?;
        Ok(Self { tx })
    }

    pub async fn call<T, F>(&self, f: F) -> Res<T>
    where
        T: Send + 'static,
        F: FnOnce(&mut Connection) -> rusqlite::Result<T> + Send + 'static,
    {
        let (tx, rx) = oneshot::channel();
        self.tx.send(Box::new(move |c| drop(tx.send(f(c))))).map_err(|_| "store thread is gone")?;
        Ok(rx.await.map_err(|_| "store dropped the request")??)
    }
}
