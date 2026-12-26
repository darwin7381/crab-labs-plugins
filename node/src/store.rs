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

const SCHEMA: &str = "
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
CREATE TABLE IF NOT EXISTS file_ref(agent TEXT NOT NULL, ref TEXT NOT NULL, url TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(agent, ref));
CREATE INDEX IF NOT EXISTS item_open ON item(agent, id) WHERE state IN ('queued', 'offered', 'bound');
CREATE TABLE IF NOT EXISTS turn(
  agent TEXT PRIMARY KEY, phase TEXT NOT NULL, session TEXT, tool_open TEXT, since INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS watch(
  id TEXT PRIMARY KEY, agent TEXT NOT NULL, name TEXT NOT NULL, command TEXT NOT NULL,
  deadline INTEGER NOT NULL, pid INTEGER, born INTEGER, started INTEGER NOT NULL,
  state TEXT NOT NULL, exit_code INTEGER, ended INTEGER);
CREATE INDEX IF NOT EXISTS watch_running ON watch(agent) WHERE state = 'running';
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
