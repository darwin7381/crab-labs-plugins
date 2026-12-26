//! A4. The archive index stores offsets, never the only copy of a lane.
use super::{
    state::{dm, key_id, matches_sent, State, TITLE_V},
    *,
};
use rusqlite::Transaction;
use std::io::{BufRead, BufReader, Seek, SeekFrom};

const SCHEMA:&str="
CREATE TABLE IF NOT EXISTS cursor(ino TEXT, bytes INTEGER);
CREATE TABLE IF NOT EXISTS lane(id TEXT PRIMARY KEY,kind TEXT,n INTEGER,thread TEXT,status TEXT,last TEXT,
  runs INTEGER,tokens_in INTEGER,topic INTEGER,title TEXT,anchor TEXT,closed_at TEXT,topic_done TEXT,start INTEGER,bytes INTEGER,created TEXT);
CREATE INDEX IF NOT EXISTS lane_topic ON lane(topic);
CREATE INDEX IF NOT EXISTS lane_last ON lane(last);
CREATE TABLE IF NOT EXISTS thread(id TEXT PRIMARY KEY,lane TEXT,peer TEXT,state TEXT,stopped TEXT,stopped_at TEXT,
  indexed_key TEXT,start INTEGER,bytes INTEGER,last TEXT,key_kind TEXT,alias_of TEXT);
CREATE INDEX IF NOT EXISTS thread_key ON thread(indexed_key);
CREATE INDEX IF NOT EXISTS thread_peer_id ON thread(peer,id);
DROP INDEX IF EXISTS thread_peer;";
const LANE: &str =
    "id,kind,n,thread,status,last,runs,tokens_in,topic,title,anchor,closed_at,topic_done,created";
const THREAD: &str = "id,lane,peer,state,stopped,stopped_at,last,key_kind,alias_of";
fn parse(raw: &[u8]) -> Res<V> {
    let l: V = serde_json::from_slice(raw).map_err(|_| "invalid lane archive JSON")?;
    let scalar = |v: &V| !v.is_array() && !v.is_object();
    if !l["id"].is_string()
        || !LANE.split(',').all(|k| scalar(&l[k]))
        || !scalar(&l["rotated"]["at"])
    {
        return Err("invalid lane archive projection".into());
    }
    let a = &l["archived_thread"];
    let t = &a["value"];
    if yes(a)
        && (!t["id"].is_string()
            || !THREAD.split(',').all(|k| scalar(&t[k]))
            || !scalar(&a["indexedKey"]))
    {
        return Err("invalid thread archive projection".into());
    }
    Ok(l)
}
fn read(f: &File, start: i64, size: i64) -> Res<V> {
    if start < 0
        || size <= 0
        || start
            .checked_add(size)
            .is_none_or(|end| end as u64 > f.metadata().map(|m| m.len()).unwrap_or(0))
    {
        return Err("invalid lane archive offset".into());
    }
    let mut buf = vec![0; size as usize];
    f.read_exact_at(&mut buf, start as u64)?;
    parse(&buf)
}
fn index(db: &Connection, l: &V, start: i64, size: i64) -> Res<()> {
    db.execute(
        "INSERT OR REPLACE INTO lane VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        params![
            s(&l["id"]),
            l["kind"].as_str(),
            l["n"].as_i64(),
            l["thread"].as_str(),
            l["status"].as_str(),
            l["last"].as_str(),
            l["runs"].as_i64(),
            l["tokens_in"].as_i64(),
            l["topic"].as_i64(),
            l["title"].as_str(),
            l["anchor"].as_str(),
            l["closed_at"].as_str().or(l["rotated"]["at"].as_str()),
            l["topic_done"].as_str(),
            start,
            size,
            l["created"].as_str()
        ],
    )?;
    if yes(&l["archived_thread"]) {
        let a = &l["archived_thread"];
        let t = &a["value"];
        db.execute(
            "INSERT OR REPLACE INTO thread VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
            params![
                s(&t["id"]),
                t["lane"].as_str(),
                t["peer"].as_str(),
                t["state"].as_str(),
                t["stopped"].as_str(),
                t["stopped_at"].as_str(),
                a["indexedKey"].as_str(),
                start,
                size,
                t["last"].as_str(),
                t["key_kind"].as_str(),
                t["alias_of"].as_str()
            ],
        )?;
    }
    Ok(())
}
fn identity(f: &File) -> Res<(String, i64)> {
    let m = f.metadata()?;
    Ok((format!("{}:{}", m.dev(), m.ino()), m.len().try_into()?))
}
fn cursor(db: &Connection, ino: &str, pos: i64) -> Res<()> {
    db.execute("DELETE FROM cursor", [])?;
    db.execute("INSERT INTO cursor VALUES(?,?)", params![ino, pos])?;
    Ok(())
}
pub struct Archive {
    path: PathBuf,
}
impl Archive {
    pub fn open(dir: &Path, db: &Connection) -> Res<Self> {
        db.execute_batch(SCHEMA)?;
        let a = Self {
            path: dir.join("lanes-archive.jsonl"),
        };
        a.sync(db, false)?;
        Ok(a)
    }
    fn file(&self) -> Res<File> {
        Ok(OpenOptions::new()
            .create(true)
            .append(true)
            .read(true)
            .mode(0o600)
            .open(&self.path)?)
    }
    fn sync(&self, db: &Connection, rebuild: bool) -> Res<()> {
        let mut file = self.file()?;
        let (ino, size) = identity(&file)?;
        let start: Option<i64> = db
            .query_row(
                "SELECT bytes FROM cursor WHERE ino=? AND bytes<=?",
                params![ino, size],
                |r| r.get(0),
            )
            .optional()?;
        if !rebuild && start == Some(size) {
            return Ok(());
        }
        let tx = Transaction::new_unchecked(db, Immediate)?;
        let mut pos = if rebuild || start.is_none() {
            tx.execute_batch("DELETE FROM lane;DELETE FROM thread;")?;
            0
        } else {
            start.unwrap_or(0)
        };
        file.seek(SeekFrom::Start(pos as u64))?;
        let mut reader = BufReader::with_capacity(65536, file);
        let mut buf = vec![];
        while pos < size {
            buf.clear();
            let len = reader.read_until(b'\n', &mut buf)? as i64;
            if buf.last() != Some(&b'\n') {
                break;
            }
            match parse(&buf) {
                Ok(row) => index(&tx, &row, pos, len)?,
                Err(e) => tracing::warn!("lanes: skipping archive entry at {pos}: {e}"),
            }
            pos += len;
        }
        cursor(&tx, &ino, pos)?;
        tx.commit()?;
        Ok(())
    }
    fn append(&self, db: &Connection, rows: &[V]) -> Res<()> {
        let mut f = self.file()?;
        let tx = Transaction::new_unchecked(db, Immediate)?;
        let (ino, mut pos) = identity(&f)?;
        if pos > 0 {
            let mut last = [0];
            f.read_exact_at(&mut last, pos as u64 - 1)?;
            if last[0] != 10 {
                f.write_all(b"\n")?;
                pos += 1
            }
        }
        for row in rows {
            let mut bytes = serde_json::to_vec(row)?;
            bytes.push(10);
            f.write_all(&bytes)?;
            let len = bytes.len() as i64;
            index(&tx, row, pos, len)?;
            pos += len;
        }
        f.sync_all()?;
        cursor(&tx, &ino, pos)?;
        tx.commit()?;
        Ok(())
    }
    fn compact(&self, db: &Connection) -> Res<bool> {
        if !db
            .prepare("SELECT 1 FROM cursor WHERE bytes>(SELECT sum(bytes) FROM lane)")?
            .exists([])?
        {
            return Ok(false);
        }
        let input = File::open(&self.path)?;
        let (ino, size) = identity(&input)?;
        if !db
            .prepare("SELECT 1 FROM cursor WHERE ino=? AND bytes=?")?
            .exists(params![ino, size])?
        {
            return Ok(false);
        }
        let tmp = format!("{}.{}", self.path.display(), uuid());
        let bak = format!("{tmp}.bak");
        let result = (|| -> Res<bool> {
            let mut out = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp)?;
            let mut copied = 0i64;
            let mut q=db.prepare("SELECT l.id,l.start,l.bytes,t.start,t.bytes FROM lane l LEFT JOIN thread t ON l.thread=t.id AND l.id=t.lane ORDER BY coalesce(t.start,l.start)")?;
            let mut rs = q.query([])?;
            while let Some(r) = rs.next()? {
                let mut row = read(&input, r.get(1)?, r.get(2)?)?;
                if row["id"] != r.get::<_, String>(0)? {
                    return Err("unsafe lane offset during compaction".into());
                }
                if let Some(start) = r.get::<_, Option<i64>>(3)? {
                    let a = read(&input, start, r.get(4)?)?["archived_thread"].clone();
                    if a["value"]["id"] != row["thread"] || a["value"]["lane"] != row["id"] {
                        return Err("unsafe thread offset during compaction".into());
                    }
                    row["archived_thread"] = a;
                    copied += 1;
                } else {
                    remove(&mut row, "archived_thread")
                }
                serde_json::to_writer(&mut out, &row)?;
                out.write_all(b"\n")?;
            }
            if db.query_row("SELECT count(*) FROM thread", [], |r| r.get::<_, i64>(0))? != copied {
                return Err("unmatched thread during compaction".into());
            }
            out.sync_all()?;
            drop(out);
            fs::copy(&self.path, &bak)?;
            fs::rename(&bak, format!("{}.bak", self.path.display()))?;
            fs::rename(&tmp, &self.path)?;
            self.sync(db, true)?;
            Ok(true)
        })();
        let _ = fs::remove_file(tmp);
        let _ = fs::remove_file(bak);
        result
    }
    pub(super) fn record(&self, db: &Connection, threads: bool, id: &str) -> Option<V> {
        let table = if threads { "thread" } else { "lane" };
        let result = (|| -> Res<Option<V>> {
            let Some((pos, size)) = db
                .query_row(
                    &format!("SELECT start,bytes FROM {table} WHERE id=?"),
                    [id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?
            else {
                return Ok(None);
            };
            let mut row = read(&File::open(&self.path)?, pos, size)?;
            if (if threads {
                &row["archived_thread"]["value"]["id"]
            } else {
                &row["id"]
            }) != id
            {
                return Err(format!("{table} archive index mismatch").into());
            }
            let a = row["archived_thread"].take();
            remove(&mut row, "archived_thread");
            Ok(Some(if threads { a } else { row }))
        })();
        match result {
            Ok(v) => v,
            Err(e) => {
                tracing::warn!("lanes: archive {table} lookup failed: {e}");
                if self.path.exists() {
                    if let Err(e) = self.sync(db, true) {
                        tracing::warn!("lanes: archive rebuild failed: {e}")
                    }
                }
                None
            }
        }
    }
    fn summaries(
        &self,
        db: &Connection,
        thread: bool,
        id: Option<&str>,
        peer: Option<&str>,
    ) -> Res<Vec<V>> {
        let (table, fields) = if thread {
            ("thread", THREAD)
        } else {
            ("lane", LANE)
        };
        let upper: Option<String> =
            db.query_row(&format!("SELECT max(id) FROM {table}"), [], |r| r.get(0))?;
        let Some(end) = upper else { return Ok(vec![]) };
        let mut rows = vec![];
        let mut after = None::<String>;
        let filter = if thread {
            " AND (?4 IS NULL OR peer=?4)"
        } else {
            " AND ?4 IS NULL"
        };
        let mut q=db.prepare(&format!("SELECT {fields} FROM {table} WHERE (?1 IS NULL OR id>?1) AND id<=?2 AND (?3 IS NULL OR id=?3){filter} ORDER BY id LIMIT 128"))?;
        loop {
            let len = rows.len();
            let mut page = q.query(params![after, end, id, peer])?;
            while let Some(r) = page.next()? {
                let mut out = json!({});
                for (i, k) in fields.split(',').enumerate() {
                    out[k] = match r.get_ref(i)? {
                        rusqlite::types::ValueRef::Text(v) => json!(std::str::from_utf8(v)?),
                        rusqlite::types::ValueRef::Integer(n) => json!(n),
                        _ => V::Null,
                    };
                }
                after = Some(string(&out["id"]));
                rows.push(out)
            }
            if rows.len() - len < 128 || after.as_ref() == Some(&end) {
                break;
            }
        }
        Ok(rows)
    }
}
impl State {
    pub fn archived_key(&self, key: &str) -> Res<Option<String>> {
        if self.archive.is_none() {
            return Ok(None);
        }
        Ok(self.journal.db.query_row("SELECT id FROM thread WHERE indexed_key=? ORDER BY state IS 'closed',start DESC LIMIT 1",[key],|r|r.get(0)).optional()?)
    }
    pub fn passive(&mut self, thread: bool, id: &str) -> Res<Option<V>> {
        if let Some(v) = self.peek(if thread { "threads" } else { "lanes" }, id)? {
            return Ok(Some(v));
        }
        Ok(self
            .archive
            .as_ref()
            .and_then(|a| a.record(&self.journal.db, thread, id))
            .map(|v| if thread { v["value"].clone() } else { v }))
    }
    pub fn summary(&self, thread: bool, id: &str) -> Res<Option<V>> {
        if let Some(v) = self.view(if thread { "threads" } else { "lanes" }, id) {
            return Ok(Some(v.clone()));
        }
        if let Some(a) = &self.archive {
            return Ok(a.summaries(&self.journal.db, thread, Some(id), None)?.pop());
        }
        Ok(None)
    }
    pub fn summaries(&self, thread: bool, peer: Option<&str>) -> Res<Vec<V>> {
        let table = if thread { "threads" } else { "lanes" };
        let mut rows: Vec<_> = entries(&self.data[table])
            .filter(|(_, r)| peer.is_none_or(|p| r["peer"] == p))
            .map(|(_, r)| r.clone())
            .collect();
        if let Some(a) = &self.archive {
            rows.extend(
                a.summaries(&self.journal.db, thread, None, peer)?
                    .into_iter()
                    .filter(|v| self.view(table, s(&v["id"])).is_none()),
            )
        }
        Ok(rows)
    }
    pub fn lane(&mut self, id: &str) -> Res<Option<V>> {
        if let Some(row) = self.edit("lanes", id)? {
            return Ok(Some(row.clone()));
        }
        let Some(row) = self
            .archive
            .as_ref()
            .and_then(|a| a.record(&self.journal.db, false, id))
        else {
            return Ok(None);
        };
        self.put("lanes", id, row.clone());
        self.thread(s(&row["thread"]))?;
        Ok(Some(row))
    }
    pub fn thread(&mut self, id: &str) -> Res<Option<V>> {
        if let Some(row) = self.edit("threads", id)? {
            return Ok(Some(row.clone()));
        }
        let Some(a) = self
            .archive
            .as_ref()
            .and_then(|a| a.record(&self.journal.db, true, id))
        else {
            return Ok(None);
        };
        let t = &a["value"];
        self.put("threads", id, t.clone());
        let l = s(&t["lane"]);
        if !l.is_empty() && l != "main" {
            self.lane(l)?;
        }
        if yes(&a["sent"]) && self.view("thread_sent", id).is_none() {
            self.put("thread_sent", id, a["sent"].clone())
        }
        let k = s(&a["indexedKey"]);
        if !k.is_empty()
            && t["state"] != "closed"
            && !yes(&t["alias_of"])
            && self.archived_key(k)?.as_deref() == Some(id)
            && self.view("thread_keys", k).is_none()
        {
            self.put("thread_keys", k, json!(id))
        }
        Ok(Some(t.clone()))
    }
    pub fn thread_owner(&mut self, t: &V) -> Res<V> {
        let id = s(&t["lane"]);
        if id == "main" {
            return Ok(json!("main"));
        }
        if id.is_empty() {
            return Ok(V::Null);
        }
        let open = |l: &V| {
            if l["status"] == "closed" {
                V::Null
            } else {
                l["id"].clone()
            }
        };
        if let Some(l) = self.view("lanes", id) {
            return Ok(open(l));
        }
        if self.archive.is_none() {
            return Ok(V::Null);
        }
        if let Some((_, owner)) = self.owners.iter().find(|(k, _)| k == id) {
            return Ok(owner.clone());
        }
        let owner = self
            .summary(false, id)?
            .as_ref()
            .map(open)
            .unwrap_or_default();
        if self.owners.len() >= 512 {
            self.owners.pop_front();
        }
        self.owners.push_back((id.into(), owner.clone()));
        Ok(owner)
    }
    pub fn archive_old(&mut self, now: i64) -> Res<usize> {
        if self.stopping || self.journal.failed.is_some() {
            return Ok(0);
        }
        let days = self
            .conf
            .lanes_archive_days
            .filter(|v| v.is_finite() && *v >= 0.)
            .unwrap_or(7.);
        let cutoff = now as f64 - days * 86_400_000.;
        let old = |r: &V| parse_iso(s(&r["last"])).is_some_and(|t| (t as f64) < cutoff);
        let mut cold = vec![];
        let mut shared = HashSet::new();
        for (id, l) in entries(&self.data["lanes"]) {
            if matches!(s(&l["status"]), "closed" | "idle")
                && old(l)
                && (number(&l["runs"]) > 0 || yes(&l["closed_at"]))
                && !self.running.contains(id)
                && !self
                    .queue
                    .iter()
                    .any(|q| q["lane"] == *id && q["state"] != "done")
                && list(&self.data["steering"][id]).is_empty()
                && self.data["curator"]["lane"] != *id
                && !(l["topic_close"] == "pending" && !yes(&l["topic_done"]))
            {
                cold.push(id.clone())
            } else {
                shared.insert(string(&l["thread"]));
            }
        }
        if cold.is_empty() {
            if let Some(a) = &self.archive {
                a.compact(&self.journal.db)?;
            }
            return Ok(0);
        }
        if self.archive.is_none() {
            self.archive = Some(Archive::open(&self.dir, &self.journal.db)?)
        }
        let mut rows = vec![];
        for id in &cold {
            let mut l = self.peek("lanes", id)?.ok_or("missing lane")?;
            let tid = s(&l["thread"]);
            if let Some(t) = self
                .peek("threads", tid)?
                .filter(|t| t["lane"] == *id && !shared.contains(tid) && old(t))
            {
                let sent = self.peek("thread_sent", tid)?;
                if !yes(&t["key_kind"])
                    || sent.is_some()
                        && !dm(&t)
                        && t["title_v"] == TITLE_V
                        && sent.as_ref().unwrap()["owner"] == self.thread_owner(&t)?
                        && matches_sent(&t, sent.as_ref().unwrap())
                {
                    let mut a = json!({"value":t});
                    if let Some(was) = sent {
                        a["sent"] = was
                    }
                    let k = key_id(s(&t["key_kind"]), s(&t["key"]));
                    if yes(&t["key_kind"]) && yes(&t["key"]) && self.data["thread_keys"][&k] == tid
                    {
                        a["indexedKey"] = json!(k)
                    }
                    l["archived_thread"] = a;
                }
            }
            rows.push(l)
        }
        self.archive
            .as_ref()
            .unwrap()
            .append(&self.journal.db, &rows)?;
        self.owners.clear();
        for row in rows {
            self.delete("lanes", s(&row["id"]));
            let a = &row["archived_thread"];
            if yes(a) {
                let id = s(&a["value"]["id"]);
                self.delete("threads", id);
                self.synced.remove(id);
                self.delete("thread_sent", id);
                if let Some(k) = a["indexedKey"].as_str() {
                    self.delete("thread_keys", k)
                }
            }
        }
        self.save(false)?;
        self.archive.as_ref().unwrap().compact(&self.journal.db)?;
        if cold.len() >= 512 {
            self.owners.shrink_to_fit();
            self.synced.shrink_to_fit();
        }
        Ok(cold.len())
    }
}
#[test]
fn restart_restores_archived_owner_but_listing_does_not() -> Res<()> {
    let p = temp();
    let mut st = State::test(&p)?;
    st.put(
        "lanes",
        "w",
        json!({"id":"w","kind":"worker","status":"idle","runs":2,"last":iso(0),"thread":"t"}),
    );
    st.put(
        "threads",
        "t",
        json!({"id":"t","lane":"w","last":iso(0),"key_kind":"ticket","key":"WO-1","title_v":4}),
    );
    st.put("thread_keys", &key_id("ticket", "WO-1"), json!("t"));
    st.put("thread_sent", "t", json!({"owner":"w","state":"open"}));
    let now = 7 * 86400000;
    assert_eq!(st.archive_old(now)?, 0);
    assert_eq!(st.archive_old(now + 1)?, 1);
    drop(st);
    let mut st = State::test(&p)?;
    assert_eq!(st.summaries(false, None)?.len(), 1);
    assert!(st.view("lanes", "w").is_none());
    assert_eq!(st.thread("t")?.unwrap()["lane"], "w");
    assert_eq!(st.view("lanes", "w").unwrap()["kind"], "worker");
    assert_eq!(st.data["thread_keys"][key_id("ticket", "WO-1")], "t");
    st.archive_old(now + 1)?;
    assert!(p.join("lanes-archive.jsonl.bak").exists());
    drop(st);
    fs::remove_dir_all(p)?;
    Ok(())
}

/// A4 clocks are tied to this particular owner, including through reconfiguration.
pub fn start_clocks(slot: &super::audit::Slot, owner: String) {
    use std::time::Duration;
    let weak = std::sync::Arc::downgrade(slot);
    tokio::spawn(async move {
        let mut hourly = tokio::time::interval(Duration::from_secs(3600));
        hourly.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut first = true;
        let mut next = Some(tokio::time::Instant::now() + Duration::from_secs(120));
        loop {
            let lanes = tokio::select! {
                _=hourly.tick()=>true,
                _=async{if let Some(at)=next{tokio::time::sleep_until(at).await}else{std::future::pending::<()>().await}}=>false
            };
            let expire = !lanes || !first;
            first = false;
            let Some(slot) = weak.upgrade() else { break };
            let id = owner.clone();
            let job = tokio::task::spawn_blocking(move || {
                let mut guard = slot.lock().ok()?;
                let st = guard
                    .as_mut()
                    .filter(|s| s.instance == id && !s.stopping && s.journal.check().is_ok())?;
                let now = crate::now_ms();
                if lanes {
                    if let Err(e) = st.archive_old(now) {
                        tracing::error!("lanes: archive failed: {e}")
                    }
                }
                if !expire {
                    return Some(false);
                }
                match st
                    .journal
                    .expire(now, st.conf.lanes_state_retention_days.unwrap_or(30.), 256)
                {
                    Ok((a, b)) => Some(a + b != 0),
                    Err(e) => {
                        tracing::error!("lanes: state archive failed: {e}");
                        None
                    }
                }
            })
            .await;
            let Ok(Some(moved)) = job else { break };
            if expire {
                next = moved.then(|| tokio::time::Instant::now() + Duration::from_millis(25))
            }
        }
    });
}
