//! A4. Compatibility catalog for a single external Telegram state.db.
//! All applies run inside the caller's transaction, including reference writes.
use super::*;
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::BTreeSet;
pub const SCHEMA: &str = r#"-- Execute in a single IMMEDIATE transaction on an empty store.
CREATE TABLE meta(singleton INTEGER PRIMARY KEY CHECK(singleton=1), n INTEGER NOT NULL,
  messages INTEGER NOT NULL, last_message INTEGER NOT NULL, last_main TEXT, pid INTEGER, invalid INTEGER NOT NULL,
  projection_version INTEGER NOT NULL, projection_target INTEGER NOT NULL, projection_cursor INTEGER NOT NULL);
INSERT INTO meta VALUES(1,0,0,0,NULL,NULL,0,3,3,0);
CREATE TABLE state_identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1), uuid TEXT NOT NULL);
INSERT INTO state_identity VALUES(1,lower(hex(randomblob(16))));
CREATE TABLE migration(source TEXT PRIMARY KEY, identity TEXT NOT NULL);
CREATE TABLE sessions(session_id TEXT PRIMARY KEY, transcript TEXT, at_ms INTEGER);
CREATE TABLE resumes(key TEXT PRIMARY KEY, text TEXT);

CREATE TABLE transitions(seq INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, rec TEXT NOT NULL,
  id TEXT NOT NULL, state TEXT NOT NULL, fields TEXT NOT NULL, registration INTEGER, gen TEXT, ms INTEGER);
CREATE INDEX change_time ON transitions(ms,seq);
CREATE INDEX change_record ON transitions(rec,id,seq);
CREATE INDEX change_gen ON transitions(gen,seq) WHERE gen IS NOT NULL;
CREATE INDEX change_prompt ON transitions(json_extract(fields,'$.prompt_id'),seq) WHERE rec='msg';
CREATE TABLE evidence_gaps(after_seq INTEGER NOT NULL, ts TEXT, gen TEXT, prompt TEXT);
CREATE INDEX gaps_by_seq ON evidence_gaps(after_seq);
CREATE INDEX registrations ON transitions(seq) WHERE registration=1;
CREATE TABLE message_refs(ref TEXT, seq INTEGER, PRIMARY KEY(ref,seq)) WITHOUT ROWID;
CREATE INDEX message_change ON message_refs(seq);

CREATE TABLE archive_files(month TEXT PRIMARY KEY, end INTEGER NOT NULL);
CREATE TABLE blocks(block INTEGER PRIMARY KEY, month TEXT NOT NULL, start INTEGER NOT NULL, bytes INTEGER NOT NULL,
  first_seq INTEGER, last_seq INTEGER, sha256 TEXT NOT NULL, UNIQUE(month,start));
CREATE TABLE block_keys(kind TEXT, key TEXT, block INTEGER REFERENCES blocks, PRIMARY KEY(kind,key,block)) WITHOUT ROWID;

-- The cold catalog preserves the lookup columns and substitutes a block number for fields.
CREATE TABLE rows(n INTEGER PRIMARY KEY, rec TEXT NOT NULL, id TEXT NOT NULL, state TEXT NOT NULL,
  created TEXT NOT NULL, version INTEGER NOT NULL, ts TEXT NOT NULL, terminal INTEGER NOT NULL,
  lane TEXT, event TEXT, session_id TEXT, prompt TEXT, thread TEXT, ms INTEGER, run_ts TEXT, run_id TEXT,
  fields TEXT NOT NULL, UNIQUE(rec,id));
CREATE INDEX rows_by_rec ON rows(terminal,rec,n);
CREATE INDEX rows_by_time ON rows(terminal,rec,ms);
CREATE INDEX rows_by_event ON rows(terminal,rec,event,n) WHERE event IS NOT NULL;
CREATE INDEX rows_by_session ON rows(session_id,n) WHERE session_id IS NOT NULL;
CREATE INDEX rows_by_prompt ON rows(prompt,n) WHERE prompt IS NOT NULL;
CREATE INDEX rows_by_thread ON rows(thread,n) WHERE thread IS NOT NULL;
CREATE INDEX rows_by_lane ON rows(rec,lane,n) WHERE lane IS NOT NULL;
CREATE INDEX rows_last_run ON rows(lane,run_ts DESC,n DESC,run_id) WHERE run_ts IS NOT NULL;

CREATE TABLE archived(n INTEGER PRIMARY KEY, rec TEXT NOT NULL, id TEXT NOT NULL, state TEXT NOT NULL,
  created TEXT NOT NULL, version INTEGER NOT NULL, ts TEXT NOT NULL, terminal INTEGER NOT NULL,
  lane TEXT, event TEXT, session_id TEXT, prompt TEXT, thread TEXT, ms INTEGER, run_ts TEXT, run_id TEXT,
  block INTEGER NOT NULL REFERENCES blocks, UNIQUE(rec,id));
CREATE INDEX archived_by_rec ON archived(terminal,rec,n);
CREATE INDEX archived_by_time ON archived(rec,ms);
CREATE INDEX archived_by_event ON archived(rec,event,n) WHERE event IS NOT NULL;
CREATE INDEX archived_by_session ON archived(session_id,n) WHERE session_id IS NOT NULL;
CREATE INDEX archived_by_prompt ON archived(prompt,n) WHERE prompt IS NOT NULL;
CREATE INDEX archived_by_thread ON archived(thread,n) WHERE thread IS NOT NULL;
CREATE INDEX archived_by_lane ON archived(rec,lane,n) WHERE lane IS NOT NULL;
CREATE INDEX archived_last_run ON archived(lane,run_ts DESC,n DESC,run_id) WHERE run_ts IS NOT NULL;

CREATE INDEX expiration ON rows(terminal,ms);
CREATE VIEW all_rows AS SELECT n,rec,id,state,created,version,ts,terminal,lane,event,session_id,prompt,thread,ms,run_ts,run_id,fields,NULL AS block FROM rows
  UNION ALL SELECT n,rec,id,state,created,version,ts,terminal,lane,event,session_id,prompt,thread,ms,run_ts,run_id,NULL,block FROM archived;
CREATE VIEW finished AS SELECT * FROM all_rows WHERE terminal=1;

-- Terminal projections. Reopening a record retracts its evidence.
CREATE TABLE handoff_wakes(n INTEGER, at_ms INTEGER);
CREATE INDEX wake_time ON handoff_wakes(at_ms);
CREATE INDEX wake_msg ON handoff_wakes(n);
CREATE TABLE waiting_events(n INTEGER PRIMARY KEY, body TEXT NOT NULL);
CREATE TABLE tagged(tag TEXT, n INTEGER, PRIMARY KEY(tag,n)) WITHOUT ROWID;
CREATE INDEX by_row ON tagged(n);
CREATE TABLE matters(subject TEXT, met TEXT, n INTEGER, PRIMARY KEY(subject,met,n)) WITHOUT ROWID;
CREATE INDEX by_matter_row ON matters(n);
CREATE TABLE shown(event TEXT, version INTEGER, n INTEGER, PRIMARY KEY(event,version,n)) WITHOUT ROWID;
CREATE INDEX by_digest ON shown(n);
CREATE TABLE news(n INTEGER PRIMARY KEY, event TEXT UNIQUE, threshold INTEGER, visible INTEGER, pending INTEGER);
CREATE INDEX unseen ON news(n) WHERE pending=1;
CREATE INDEX digest_news ON news(n) WHERE pending=1 AND visible=1;
CREATE TRIGGER mark_shown AFTER INSERT ON shown BEGIN
  UPDATE news SET pending=0 WHERE event=NEW.event AND threshold<=NEW.version;
END;
CREATE TRIGGER retract_shown AFTER DELETE ON shown BEGIN
  UPDATE news SET pending=(threshold>COALESCE((SELECT max(version) FROM shown WHERE event=OLD.event),0))
    WHERE event=OLD.event AND threshold<=OLD.version;
END;

PRAGMA user_version=1;
"#;

pub const HEADERS:&str="n,rec,id,state,created,version,ts,terminal,lane,event,session_id,prompt,thread,ms,run_ts,run_id";
pub fn database_path(p: &Path) -> PathBuf {
    if p.extension() == Some("jsonl".as_ref()) {
        p.with_extension("db")
    } else {
        p.to_owned()
    }
}
pub fn peer_reference(v: &Value) -> Option<(String, Option<&'static str>)> {
    let text = match v {
        Value::String(t) => t.trim().to_ascii_lowercase(),
        Value::Number(n) => {
            let f = n.as_f64()?;
            if f.fract() != 0. || !(1.0..=9007199254740991.).contains(&f) {
                return None;
            }
            (f as u64).to_string()
        }
        _ => return None,
    };
    let (digits, line) = if let Some(t) = text
        .strip_prefix("mail-")
        .or_else(|| text.strip_prefix('#'))
    {
        (t, Some("mail"))
    } else if let Some(t) = text
        .strip_prefix("mesh-")
        .or_else(|| text.strip_prefix("mesh "))
    {
        (t, Some("call"))
    } else if let Some(t) = text.strip_prefix("btcc_msg_id") {
        let d = t.trim_start_matches(|c: char| c.is_whitespace() || c == ':' || c == '=');
        if d.len() == t.len() {
            return None;
        }
        (d, Some("call"))
    } else {
        (text.as_str(), None)
    };
    (!digits.starts_with('0')
        && (1..=18).contains(&digits.len())
        && digits.bytes().all(|b| b.is_ascii_digit()))
    .then(|| (digits.to_string(), line))
}
pub fn message_refs(v: &Value) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    let mut add = |x: &Value| {
        if let Some((id, _)) = peer_reference(x) {
            out.insert(id);
        }
    };
    add(&v["notif"]["params"]["meta"]["btcc_msg_id"]);
    if truth(&v["ev"]) {
        for e in std::iter::once(&v["ev"])
            .chain(list(&v["extra"]))
            .chain(list(&v["steered"]))
        {
            add(or(&e["btcc_msg_id"], &e["id"]))
        }
    }
    out
}
pub fn count(db: &Connection) -> Res<i64> {
    Ok(db
        .query_row(
            "SELECT seq FROM sqlite_sequence WHERE name='transitions'",
            [],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or(0))
}
pub fn row_object(r: &rusqlite::Row) -> rusqlite::Result<Value> {
    use rusqlite::types::ValueRef;
    let mut out = json!({});
    for (i, key) in r.as_ref().column_names().enumerate() {
        out[key] = match r.get_ref(i)? {
            ValueRef::Text(t) => json!(String::from_utf8_lossy(t)),
            ValueRef::Null => Value::Null,
            ValueRef::Integer(v) => json!(v),
            ValueRef::Real(v) => json!(v),
            ValueRef::Blob(bytes) => json!(bytes),
        }
    }
    Ok(out)
}
pub fn meta(db: &Connection) -> Res<Value> {
    Ok(db.query_row("SELECT * FROM meta", [], row_object)?)
}
pub fn decode(db: &Connection, v: &Value) -> Res<Value> {
    if let Some(block) = v["block"].as_i64() {
        for entry in retention::read_block(db, block)? {
            let row = &entry["row"];
            if !row.is_null()
                && or(&entry["ordinal"], &row["n"]) == &v["n"]
                && row["rec"] == v["rec"]
                && row["id"] == v["id"]
            {
                return Ok(row.clone());
            }
        }
        return Err("state archive row does not match catalog".into());
    }
    let mut out = json!({});
    for k in ["id", "rec", "ts", "state", "created", "n", "version"] {
        out[k] = v[k].clone()
    }
    let delta: serde_json::Map<String, Value> = serde_json::from_str(s(&v["fields"]))?;
    let o = out.as_object_mut().unwrap();
    o.extend(delta);
    for k in ["n", "created"] {
        if o[k].is_null() {
            o.remove(k);
        }
    }
    Ok(out)
}
pub fn get(db: &Connection, rec: &str, id: &str) -> Res<Option<Value>> {
    db.query_row(
        "SELECT * FROM all_rows WHERE rec=? AND id=?",
        [rec, id],
        row_object,
    )
    .optional()?
    .map(|v| decode(db, &v))
    .transpose()
}
pub fn transition(v: &Value) -> Res<Value> {
    let mut delta: Value = serde_json::from_str(s(&v["fields"]))?;
    for k in ["ts", "rec", "id", "state"] {
        delta[k] = v[k].clone()
    }
    Ok(delta)
}
pub fn delta(v: &Value) -> Value {
    let mut d = v.clone();
    if let Some(obj) = d.as_object_mut() {
        for k in ["ts", "rec", "id", "state"] {
            obj.remove(k);
        }
    }
    d
}

/// Adapters for the shared main projection and terminal tags (p9 S7/S12).
/// Replay owns the cursor and reference index, never a second projection version.
pub trait Projections {
    fn main(&self, _db: &Connection, _line: &Value, _fields: &mut Value) -> Res<()> {
        Ok(())
    }
    fn project(&self, _db: &Connection, _row: &Value, _terminal: bool, _ordinal: i64) -> Res<()> {
        Ok(())
    }
    fn archive_evidence(&self, _db: &Connection, _seq: i64, _line: &Value) -> Res<()> {
        Ok(())
    }
    fn stage_history(&self, _db: &Connection, _lanes: Option<&Path>) -> Res<()> {
        Ok(())
    }
}
/// For isolated migration keep enough registration information to reconstruct
/// gaps. Mark derived projections stale so the writer rebuilds before service.
pub struct Standalone;
impl Projections for Standalone {
    fn main(&self, db: &Connection, v: &Value, row: &mut Value) -> Res<()> {
        if !v["pid"].is_null() {
            row["session_started_at"] = v["ts"].clone();
            db.execute(
                "UPDATE meta SET last_main=?,pid=?",
                params![s(&v["id"]), v["pid"].as_i64()],
            )?;
        }
        Ok(())
    }
    fn project(&self, db: &Connection, _: &Value, _: bool, _: i64) -> Res<()> {
        db.execute(
            "UPDATE meta SET projection_version=0,projection_cursor=0 WHERE projection_version<>0",
            [],
        )?;
        Ok(())
    }
}
pub fn apply(db: &Connection, line: &Value, projections: &dyn Projections) -> Res<Option<Value>> {
    let (ts, rec, id, state) = (
        s(&line["ts"]),
        s(&line["rec"]),
        s(&line["id"]),
        s(&line["state"]),
    );
    let d = delta(line);
    let ms = crate::render::parse_iso(ts);
    let registration = (rec == "main" && !d["pid"].is_null()).then_some(1);
    let gen = (rec == "msg").then(|| d["gen"].as_str()).flatten();
    db.prepare_cached("INSERT INTO transitions(ts,rec,id,state,fields,registration,gen,ms) VALUES(?,?,?,?,?,?,?,?)")?.execute(params![ts,rec,id,state,d.to_string(),registration,gen,ms])?;
    let seq = db.last_insert_rowid();
    if matches!(rec, "msg" | "run") {
        for r in message_refs(&d) {
            db.prepare_cached("INSERT INTO message_refs VALUES(?,?)")?
                .execute(params![r, seq])?;
        }
    }
    let end = match rec {
        "main" => "gone",
        "msg" => "done",
        "event" => "closed",
        "run" => "exited",
        _ => return Ok(None),
    };
    let saved = db
        .prepare_cached("SELECT * FROM all_rows WHERE rec=? AND id=?")?
        .query_row([rec, id], row_object)
        .optional()?;
    let (n, mut row) = if let Some(saved) = saved {
        let row = decode(db, &saved)?;
        let n = num(&saved["n"]);
        if !saved["block"].is_null() {
            db.execute("DELETE FROM archived WHERE n=?", [n])?;
        }
        (n, row)
    } else {
        let n: i64 = db.query_row("UPDATE meta SET n=n+1 RETURNING n", [], |r| r.get(0))?;
        if rec == "msg" {
            db.execute("UPDATE meta SET messages=messages+1,last_message=n", [])?;
        }
        (n, json!({"created":ts,"n":n}))
    };
    let was = row["state"] == end;
    let version = num(&row["version"]) + 1;
    let fields = row.as_object_mut().unwrap();
    for (k, v) in d.as_object().ok_or("invalid change")? {
        if v.is_null() {
            fields.remove(k);
        } else {
            fields.insert(k.clone(), v.clone());
        }
    }
    for key in ["ts", "rec", "id", "state", "version"] {
        fields.remove(key);
    }
    if rec == "main" {
        projections.main(db, line, &mut row)?
    }
    let created = s(&row["created"]).to_owned();
    let mut fields = row.clone();
    let f = fields.as_object_mut().unwrap();
    if row["created"].is_string() {
        f.remove("created");
    } else {
        f.entry("created").or_insert(Value::Null);
    }
    if row["n"] == n {
        f.remove("n");
    } else {
        f.entry("n").or_insert(Value::Null);
    }
    row["ts"] = json!(ts);
    row["rec"] = json!(rec);
    row["id"] = json!(id);
    row["state"] = json!(state);
    row["version"] = json!(version);
    let done = state == end;
    let exit = done && rec == "run" && truth(&row["run"]);
    let run_id = exit.then(|| {
        row["run"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| row["run"].to_string())
    });
    db.prepare_cached("INSERT INTO rows VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(rec,id) DO UPDATE SET
    state=excluded.state,created=excluded.created,version=excluded.version,ts=excluded.ts,terminal=excluded.terminal,lane=excluded.lane,event=excluded.event,session_id=excluded.session_id,prompt=excluded.prompt,thread=excluded.thread,ms=excluded.ms,run_ts=excluded.run_ts,run_id=excluded.run_id,fields=excluded.fields")?.execute(params![n,rec,id,state,created,version,ts,done,row["lane"].as_str(),row["event"].as_str(),row["session_id"].as_str(),row["prompt_id"].as_str(),row["thread"].as_str(),ms,exit.then_some(ts),run_id,fields.to_string()])?;
    if done || was {
        projections.project(db, &row, done, n)?
    }
    Ok(Some(row))
}

#[cfg(test)]
pub fn memory() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(SCHEMA).unwrap();
    db
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn references_belong_to_one_delta() {
        let db = memory();
        let first = json!({"rec":"run","id":"x","state":"queued","ev":{"id":"mesh-100"},"extra":[{"id":"mail-100"},{"id":"mesh-101"}],"steered":[{"id":"#0"}]});
        apply(&db, &first, &Standalone).unwrap();
        apply(
            &db,
            &json!({"rec":"run","id":"x","state":"exited","reason":"ok","run":3}),
            &Standalone,
        )
        .unwrap();
        let refs: Vec<(String, i64)> = db
            .prepare("SELECT * FROM message_refs ORDER BY ref")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(refs, [("100".into(), 1), ("101".into(), 1)]);
        assert_eq!(
            db.query_row("SELECT run_id FROM rows", [], |r| r.get::<_, String>(0))
                .unwrap(),
            "3"
        );
        apply(&db, &first, &Standalone).unwrap();
        assert!(db
            .prepare("SELECT 1 FROM rows WHERE run_id IS NULL AND terminal=0 AND version=3")
            .unwrap()
            .exists([])
            .unwrap());
        assert!(message_refs(&json!({"extra":[{"id":123}]})).is_empty());
        for bad in [
            json!("0"),
            json!("001"),
            json!("mesh-1f"),
            json!("1234567890123456789"),
            json!(9007199254740992u64),
        ] {
            assert!(peer_reference(&bad).is_none())
        }
        assert_eq!(
            peer_reference(&json!(" BTCC_msg_id : = 12 ")).unwrap().0,
            "12"
        );
    }
}
