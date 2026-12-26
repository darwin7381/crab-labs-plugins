pub const SCHEMA: &str = r#"
-- Execute in a single IMMEDIATE transaction on an empty store.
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

pub const WRITER: &str = r#"
CREATE TABLE IF NOT EXISTS pending_items(serial INTEGER PRIMARY KEY, event TEXT NOT NULL,
  payload TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, item_key TEXT);
CREATE INDEX IF NOT EXISTS pending_items_event ON pending_items(event,serial);
CREATE TABLE IF NOT EXISTS quarantined_items(id INTEGER PRIMARY KEY, serial INTEGER NOT NULL,
  event TEXT NOT NULL, payload TEXT NOT NULL, reason TEXT NOT NULL, item_key TEXT,
  alerted INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS archive_evidence(seq INTEGER PRIMARY KEY, ts TEXT NOT NULL, rec TEXT NOT NULL,
    id TEXT NOT NULL, state TEXT NOT NULL, fields TEXT NOT NULL, registration INTEGER, gen TEXT);
CREATE INDEX IF NOT EXISTS evidence_record ON archive_evidence(rec,id,seq);
CREATE INDEX IF NOT EXISTS evidence_gen ON archive_evidence(gen,seq) WHERE gen IS NOT NULL;
CREATE INDEX IF NOT EXISTS evidence_prompt ON archive_evidence(json_extract(fields,'$.prompt_id'),seq) WHERE rec='msg';
CREATE INDEX IF NOT EXISTS evidence_registrations ON archive_evidence(seq) WHERE registration=1;
"#;
