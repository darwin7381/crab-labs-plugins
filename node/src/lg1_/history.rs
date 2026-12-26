use super::*;
use std::io::{BufRead, BufReader, Seek, SeekFrom};
const NAMES: [&str; 3] = ["lanes", "ledger", "routing"];
const CHUNK: usize = 64 * 1024;
const SCHEMA:&str="
CREATE TABLE IF NOT EXISTS lg1_src(id INTEGER PRIMARY KEY,agent TEXT NOT NULL,journal TEXT,ident TEXT,name TEXT,bytes INTEGER DEFAULT 0,size INTEGER DEFAULT 0,mtime REAL DEFAULT 0,tail TEXT DEFAULT '',UNIQUE(agent,journal,ident));
CREATE TABLE IF NOT EXISTS lg1_life(agent TEXT,src INTEGER REFERENCES lg1_src ON DELETE CASCADE,lane TEXT,kind TEXT,ts TEXT,fresh INTEGER);
CREATE INDEX IF NOT EXISTS lg1_life_lane ON lg1_life(agent,lane,kind);
CREATE INDEX IF NOT EXISTS lg1_life_closed ON lg1_life(agent,lane) WHERE kind!='exit';
CREATE TABLE IF NOT EXISTS lg1_route(agent TEXT,src INTEGER REFERENCES lg1_src ON DELETE CASCADE,lane TEXT,rule TEXT,sender TEXT);
CREATE INDEX IF NOT EXISTS lg1_route_lane ON lg1_route(agent,lane);
CREATE TABLE IF NOT EXISTS lg1_ledger(id INTEGER PRIMARY KEY,agent TEXT NOT NULL,src INTEGER REFERENCES lg1_src ON DELETE CASCADE,start INTEGER,bytes INTEGER,ms INTEGER,lane TEXT,event TEXT,kind TEXT,record TEXT,settles TEXT,handoff TEXT,msg TEXT,promise TEXT);
CREATE INDEX IF NOT EXISTS lg1_kind_ms ON lg1_ledger(agent,kind,ms);
CREATE INDEX IF NOT EXISTS lg1_ms ON lg1_ledger(agent,ms);
CREATE INDEX IF NOT EXISTS lg1_event ON lg1_ledger(agent,event,lane);
CREATE INDEX IF NOT EXISTS lg1_record ON lg1_ledger(agent,record,id) WHERE record IS NOT NULL;
CREATE INDEX IF NOT EXISTS lg1_settles ON lg1_ledger(agent,settles,id) WHERE settles IS NOT NULL;
CREATE INDEX IF NOT EXISTS lg1_handoff ON lg1_ledger(agent,handoff) WHERE handoff IS NOT NULL;
CREATE INDEX IF NOT EXISTS lg1_promises ON lg1_ledger(agent,promise,id DESC) WHERE promise IS NOT NULL;
CREATE INDEX IF NOT EXISTS lg1_msg ON lg1_ledger(agent,msg) WHERE msg IS NOT NULL;
CREATE VIEW IF NOT EXISTS lg1_folded AS SELECT l.agent,l.id,l.ms,l.kind,l.src,l.start,l.bytes,
 s.src AS settledSrc,s.start AS settledStart,s.bytes AS settledBytes
 FROM lg1_ledger l LEFT JOIN lg1_ledger s ON l.record IS NOT NULL AND s.id =
 (SELECT MAX(x.id) FROM lg1_ledger x WHERE x.agent=l.agent AND x.settles=l.record AND x.id>l.id AND x.id <
 COALESCE((SELECT MIN(y.id) FROM lg1_ledger y WHERE y.agent=l.agent AND y.record=l.record AND y.id>l.id),9223372036854775807))
 WHERE l.settles IS NULL OR NOT EXISTS(SELECT 1 FROM lg1_ledger p WHERE p.agent=l.agent AND p.record=l.settles AND p.id<l.id);";
const PROMISES:&str="
CREATE TABLE lg1_open_promise(agent TEXT,promise TEXT,id INTEGER UNIQUE,PRIMARY KEY(agent,promise)) WITHOUT ROWID;
INSERT INTO lg1_open_promise SELECT agent,promise,id FROM lg1_ledger WHERE id IN (SELECT max(id) FROM lg1_ledger WHERE promise IS NOT NULL GROUP BY agent,promise) AND kind='commitment';
CREATE TRIGGER lg1_promise_append AFTER INSERT ON lg1_ledger WHEN NEW.promise IS NOT NULL BEGIN
 DELETE FROM lg1_open_promise WHERE agent=NEW.agent AND promise=NEW.promise;
 INSERT INTO lg1_open_promise SELECT NEW.agent,NEW.promise,NEW.id WHERE NEW.kind='commitment'; END;
CREATE TRIGGER lg1_promise_remove AFTER DELETE ON lg1_ledger WHEN OLD.promise IS NOT NULL BEGIN
 DELETE FROM lg1_open_promise WHERE agent=OLD.agent AND promise=OLD.promise;
 INSERT INTO lg1_open_promise SELECT agent,promise,id FROM lg1_ledger WHERE kind='commitment' AND id=(SELECT max(id) FROM lg1_ledger WHERE agent=OLD.agent AND promise=OLD.promise); END;";
fn init(db: &mut Connection) -> Res<()> {
    let tx = db.transaction_with_behavior(Immediate)?;
    tx.execute_batch(SCHEMA)?;
    if !tx
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lg1_open_promise'")?
        .exists([])?
    {
        tx.execute_batch(PROMISES)?
    }
    tx.commit()?;
    Ok(())
}
pub(super) fn rotate(path: &Path, incoming: u64, limit: u64, now: i64) -> Res<()> {
    let m = match path.symlink_metadata() {
        Ok(m) => m,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.into()),
    };
    if !m.is_file() {
        return Err("cannot rotate a non-file journal".into());
    }
    if m.len() == 0 || m.len().saturating_add(incoming) <= limit {
        return Ok(());
    }
    let day = iso(now)[..10].replace('-', "");
    for part in 0.. {
        let name = if part == 0 {
            format!("{day}.jsonl")
        } else {
            format!("{part}.{day}.jsonl")
        };
        let dst = path.with_extension(name);
        if !dst.try_exists()? {
            fs::rename(path, dst)?;
            append(path)?;
            break;
        }
    }
    Ok(())
}
fn files(dir: &Path, name: &str) -> Res<Vec<PathBuf>> {
    let entries = match fs::read_dir(dir) {
        Ok(d) => d,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(e.into()),
    };
    let mut found = vec![];
    for entry in entries {
        let path = entry?.path();
        let file = path.file_name().unwrap().to_string_lossy();
        let parts: Vec<_> = file.split('.').collect();
        let (day, part) = match parts.as_slice() {
            [base, "jsonl"] if *base == name => ("z", "0"),
            [base, d, "jsonl"] if *base == name && d.len() == 8 => (*d, "0"),
            [base, p, d, "jsonl"] if *base == name && d.len() == 8 && !p.is_empty() => (*d, *p),
            _ => continue,
        };
        if (day == "z" || day.bytes().all(|b| b.is_ascii_digit()))
            && part.bytes().all(|b| b.is_ascii_digit())
        {
            found.push((
                day.to_owned(),
                part.parse::<u64>().unwrap_or(u64::MAX),
                path,
            ))
        }
    }
    found.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));
    Ok(found.into_iter().map(|e| e.2).collect())
}
pub(super) fn ident(m: &fs::Metadata) -> String {
    format!("{}:{}", m.dev(), m.ino())
}
fn mtime(m: &fs::Metadata) -> f64 {
    m.mtime() as f64 * 1000. + m.mtime_nsec() as f64 / 1e6
}
fn marker(f: &File, end: u64) -> Res<String> {
    let mut buf = [0; 96];
    let len = end.min(96) as usize;
    let n = f.read_at(&mut buf[..len], end - len as u64)?;
    Ok(buf[..n].iter().map(|b| format!("{b:02x}")).collect())
}
pub(super) fn forward(
    f: &File,
    from: u64,
    end: u64,
    mut line: impl FnMut(u64, u64, &str) -> Res<()>,
) -> Res<u64> {
    let mut f = f;
    f.seek(SeekFrom::Start(from))?;
    let mut r = BufReader::with_capacity(CHUNK, Read::take(f, end - from));
    let mut start = from;
    let mut buf = vec![];
    while start < end {
        buf.clear();
        let n = r.read_until(b'\n', &mut buf)? as u64;
        if n == 0 {
            return Err("short read of journal".into());
        }
        if buf.last() != Some(&b'\n') {
            if start + n < end {
                return Err("short read of journal".into());
            }
            break;
        }
        if n > 1 {
            line(start, n, &String::from_utf8_lossy(&buf[..buf.len() - 1]))?
        }
        start += n;
    }
    Ok(start)
}
fn backward(f: &File, mut pos: u64, from: u64, mut visit: impl FnMut(V) -> bool) -> Res<bool> {
    let floor = from.saturating_sub(1);
    let mut buf = vec![0; CHUNK];
    let mut row = vec![];
    let mut complete = false;
    while pos > floor {
        let n = (pos - floor).min(CHUNK as u64) as usize;
        pos -= n as u64;
        if f.read_at(&mut buf[..n], pos)? != n {
            return Err("transcript changed during read".into());
        }
        for &b in buf[..n].iter().rev() {
            if b == b'\n' {
                if complete {
                    row.reverse();
                    if let Some(v) = parse(&String::from_utf8_lossy(&row)) {
                        if !visit(v) {
                            return Ok(false);
                        }
                    }
                    row.clear()
                }
                complete = true
            } else if complete {
                row.push(b)
            }
        }
    }
    if from == 0 && complete {
        row.reverse();
        if let Some(v) = parse(&String::from_utf8_lossy(&row)) {
            return Ok(visit(v));
        }
    }
    Ok(true)
}
fn parse(t: &str) -> Option<V> {
    let mut r: V = serde_json::from_str(t).ok()?;
    r["kind"].as_str()?;
    if r["kind"] == "commitment" && r["refs"]["from"] == "handoff-interim" {
        r["kind"] = json!("action")
    }
    for k in ["text", "lane", "ts"] {
        r[k] = V::String(strval(&r[k]))
    }
    Some(r)
}
fn record(
    db: &Connection,
    agent: &str,
    name: &str,
    id: i64,
    start: u64,
    bytes: u64,
    t: &str,
) -> Res<()> {
    if name == "ledger" {
        let Some(r) = parse(t) else { return Ok(()) };
        let refs = &r["refs"];
        let p = match (s(&r["lane"]), s(&r["kind"])) {
            ("main", "action") => refs["commitment_done"].as_str(),
            ("main", "commitment") if refs["from"] == "main-tool" => refs["id"].as_str(),
            _ => None,
        };
        let key = |v: &V| (!v.is_null()).then(|| js(v));
        db.prepare_cached("INSERT INTO lg1_ledger(agent,src,start,bytes,ms,lane,event,kind,record,settles,handoff,msg,promise) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)")?.execute(params![agent,id,start as i64,bytes as i64,date(s(&r["ts"])),s(&r["lane"]),key(&r["event"]),s(&r["kind"]),key(&refs["record"]),key(&refs["settles"]),key(&refs["handoff"]),peer_number(&refs["btcc_msg_id"]),p])?;
    } else if let Ok(r) = serde_json::from_str::<V>(t) {
        let Some(lane) = r["lane"].as_str() else {
            return Ok(());
        };
        if name == "routing" {
            let sender = ["from", "source"]
                .iter()
                .find_map(|k| (!r[k].is_null()).then(|| js(&r[k])))
                .unwrap_or_else(|| "?".into());
            db.prepare_cached("INSERT INTO lg1_route VALUES(?,?,?,?,?)")?
                .execute(params![
                    agent,
                    id,
                    lane,
                    r.get("rule").map(js).unwrap_or_else(|| "undefined".into()),
                    sender
                ])?;
        } else if matches!(
            s(&r["kind"]),
            "closed" | "mail_lane_renewed" | "mail_lane_rotated"
        ) || r["kind"] == "exit" && r["tokens_fresh"].is_number()
        {
            db.prepare_cached("INSERT INTO lg1_life VALUES(?,?,?,?,?,?)")?
                .execute(params![
                    agent,
                    id,
                    lane,
                    s(&r["kind"]),
                    r["ts"].as_str(),
                    r["tokens_fresh"].as_f64()
                ])?;
        }
    }
    Ok(())
}
struct Source {
    id: i64,
    ident: String,
    name: String,
    bytes: u64,
    size: u64,
    mtime: f64,
    tail: String,
}
impl Source {
    fn read(r: &rusqlite::Row) -> rusqlite::Result<Self> {
        Ok(Self {
            id: r.get("id")?,
            ident: r.get("ident")?,
            name: r.get("name")?,
            bytes: r.get::<_, i64>("bytes")? as u64,
            size: r.get::<_, i64>("size")? as u64,
            mtime: r.get("mtime")?,
            tail: r.get("tail")?,
        })
    }
    fn exact(&self, m: &fs::Metadata) -> bool {
        self.size == m.len() && self.mtime == mtime(m)
    }
}
fn sources(db: &Connection, agent: &str, name: &str) -> Res<Vec<Source>> {
    Ok(db
        .prepare("SELECT * FROM lg1_src WHERE agent=? AND journal=?")?
        .query_map([agent, name], Source::read)?
        .collect::<rusqlite::Result<_>>()?)
}
fn index(
    db: &Connection,
    agent: &str,
    path: &Path,
    journal: &str,
    expected: Option<&str>,
) -> Res<Option<String>> {
    let f = match File::open(path) {
        Ok(f) => f,
        Err(e) if expected.is_some() && e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let m = f.metadata()?;
    let key = ident(&m);
    if expected.is_some_and(|e| e != key) {
        return Ok(None);
    }
    let name = path.file_name().unwrap().to_string_lossy();
    let mut src = db
        .query_row(
            "SELECT * FROM lg1_src WHERE agent=? AND journal=? AND ident=?",
            [agent, journal, &key],
            Source::read,
        )
        .optional()?;
    if let Some(x) = &src {
        if x.name != name {
            db.execute("UPDATE lg1_src SET name=? WHERE id=?", params![name, x.id])?;
        }
        if x.exact(&m) {
            return Ok(Some(key));
        }
        if m.len() <= x.size || marker(&f, x.bytes)? != x.tail {
            db.execute("DELETE FROM lg1_src WHERE id=?", [x.id])?;
            src = None
        }
    }
    let (id, from) = if let Some(x) = src {
        (x.id, x.bytes)
    } else {
        db.execute(
            "INSERT INTO lg1_src(agent,journal,ident,name) VALUES(?,?,?,?)",
            [agent, journal, &key, &name],
        )?;
        (db.last_insert_rowid(), 0)
    };
    let end = forward(&f, from, m.len(), |start, n, t| {
        record(db, agent, journal, id, start, n, t)
    })?;
    db.execute(
        "UPDATE lg1_src SET bytes=?,size=?,mtime=?,tail=? WHERE id=?",
        params![end as i64, m.len() as i64, mtime(&m), marker(&f, end)?, id],
    )?;
    Ok(Some(key))
}
fn sync_one(
    db: &mut Connection,
    agent: &str,
    dir: &Path,
    name: &str,
    before: Option<&(String, String)>,
    staging: bool,
) -> Res<(String, String)> {
    let path = dir.join(format!("{name}.jsonl"));
    let mark = match path.metadata() {
        Ok(m) => (ident(&m), format!("{}:{}", m.len(), mtime(&m))),
        Err(e) if e.kind() == io::ErrorKind::NotFound => (
            "-".into(),
            format!("{:?}", dir.metadata().ok().map(|m| mtime(&m))),
        ),
        Err(e) => return Err(e.into()),
    };
    if Some(&mark) == before {
        return Ok(mark);
    }
    let tx = db.transaction_with_behavior(Immediate)?;
    if mark.0 != "-" && before.is_some_and(|old| old.0 == mark.0) {
        index(&tx, agent, &path, name, None)?;
    } else {
        let mut ids = HashSet::new();
        for p in files(dir, name)? {
            if let Some(id) = index(
                &tx,
                agent,
                &p,
                name,
                (staging && p == path).then_some(mark.0.as_str()),
            )? {
                ids.insert(id);
            }
        }
        for src in sources(&tx, agent, name)? {
            if !ids.contains(&src.ident) {
                tx.execute("DELETE FROM lg1_src WHERE id=?", [src.id])?;
            }
        }
    }
    tx.commit()?;
    Ok(mark)
}
pub fn stage(db: &mut Connection, agent: &str, dir: Option<&Path>) -> Res<()> {
    if let Some(d) = dir {
        init(db)?;
        for n in NAMES {
            sync_one(db, agent, d, n, None, true)?;
        }
    }
    Ok(())
}
impl Ledger {
    pub(super) fn start_history(&mut self) -> Res<()> {
        for n in NAMES {
            if let Err(e) = rotate(
                &self.dir.join(format!("{n}.jsonl")),
                0,
                self.limit,
                self.now(),
            ) {
                tracing::warn!("lanes: rotation of {n} failed: {e}")
            }
        }
        if let Err(e) =
            init(&mut self.db).and_then(|_| NAMES.into_iter().try_for_each(|n| self.sync(n)))
        {
            if self.failed {
                return Err(e);
            }
            tracing::warn!("lanes: journal index unavailable: {e}");
        }
        Ok(())
    }
    pub fn sync(&mut self, name: &'static str) -> Res<()> {
        if self.failed || self.stopping {
            return Err("lane history writer unavailable".into());
        }
        let mark = sync_one(
            &mut self.db,
            &self.agent,
            &self.dir,
            name,
            self.marks.get(name),
            false,
        )?;
        self.marks.insert(name, mark);
        Ok(())
    }
    pub fn last_fresh(&self, lane: &str) -> Res<i64> {
        Ok(self.db.query_row("SELECT fresh FROM lg1_life WHERE agent=? AND lane=? AND kind='exit' ORDER BY rowid DESC LIMIT 1",[&self.agent,lane],|r|r.get(0)).optional()?.unwrap_or(0))
    }
    pub fn closed_at(&self, lane: &str) -> Res<Option<String>> {
        Ok(self.db.query_row("SELECT ts FROM lg1_life WHERE agent=? AND lane=? AND kind!='exit' ORDER BY rowid DESC LIMIT 1",[&self.agent,lane],|r|r.get(0)).optional()?.flatten())
    }
    pub fn opener(&self, lane: &str) -> Res<Option<(String, String)>> {
        Ok(self
            .db
            .query_row(
                "SELECT rule,sender FROM lg1_route WHERE agent=? AND lane=? ORDER BY rowid LIMIT 1",
                [&self.agent, lane],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?)
    }
}

pub(super) struct Reader<'a> {
    pub db: &'a Connection,
    pub agent: &'a str,
    pub dir: &'a Path,
}
impl Ledger {
    pub(super) fn reader(&self) -> Reader<'_> {
        Reader {
            db: &self.db,
            agent: &self.agent,
            dir: &self.dir,
        }
    }
    pub fn actions(&self, event: &str, lane: &str) -> Res<Vec<V>> {
        let mut rows = vec![];
        self.reader().rows("SELECT src,start,bytes FROM lg1_ledger WHERE agent=? AND event=? AND lane=? AND kind IN ('action','commitment','notify','receipt','fyi') ORDER BY id",[self.agent.as_str(),event,lane],|v|{rows.push(json!({"text":v["text"]}));true})?;
        Ok(rows)
    }
    pub fn receipt(&self, event: &str) -> Res<Option<V>> {
        let mut hit = None;
        self.reader().rows("SELECT src,start,bytes FROM lg1_ledger WHERE agent=? AND event=? AND kind='receipt' ORDER BY id DESC LIMIT 1",[self.agent.as_str(),event],|v|{hit=Some(v);false})?;
        Ok(hit)
    }
}
fn matches(r: &V, id: &str, handoff: bool) -> bool {
    if handoff {
        r["kind"] == "escalation" && r["refs"]["handoff"] == id
    } else {
        r["kind"] == "action" && peer_number(&r["refs"]["btcc_msg_id"]).as_deref() == Some(id)
    }
}
impl Reader<'_> {
    pub(super) fn rows(
        &self,
        sql: &str,
        args: impl rusqlite::Params,
        mut visit: impl FnMut(V) -> bool,
    ) -> Res<()> {
        let mut stmt = self.db.prepare(sql)?;
        let folded = stmt.column_count() == 6;
        let mut rows = stmt.query(args)?;
        let mut source = None;
        let mut file = None;
        let mut buf = vec![0; 16 * 1024];
        let mut read = |src: i64, start: i64, n: i64| -> Res<V> {
            let start = u64::try_from(start)?;
            let n = usize::try_from(n)?;
            if source != Some(src) {
                drop(file.take());
                let (name, key): (String, String) = self
                    .db
                    .query_row(
                        "SELECT name,ident FROM lg1_src WHERE agent=? AND id=?",
                        params![self.agent, src],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?
                    .ok_or("unknown ledger segment")?;
                if Path::new(&name).file_name().and_then(|n| n.to_str()) != Some(&name) {
                    return Err("unknown ledger segment".into());
                }
                let f = File::open(self.dir.join(name))?;
                if ident(&f.metadata()?) != key {
                    return Err("ledger segment changed during lookup".into());
                }
                source = Some(src);
                file = Some(f);
            }
            let f = file.as_ref().unwrap();
            if n > buf.len() {
                if start.saturating_add(n as u64) > f.metadata()?.len() {
                    return Err("short ledger record".into());
                }
                buf.resize(n, 0);
            }
            f.read_exact_at(&mut buf[..n], start)
                .map_err(|_| "short ledger record")?;
            parse(&String::from_utf8_lossy(&buf[..n])).ok_or_else(|| "invalid ledger record".into())
        };
        while let Some(hit) = rows.next()? {
            let mut row = read(hit.get(0)?, hit.get(1)?, hit.get(2)?)?;
            if folded {
                if let Some(id) = hit.get::<_, Option<i64>>(3)? {
                    let settlement = read(id, hit.get(4)?, hit.get(5)?)?;
                    row["text"] = settlement["text"].clone();
                    row["refs"] = merge(
                        merge(json!({}), &settlement["refs"]),
                        &json!({"record":js(&row["refs"]["record"]),"settled_at":settlement["ts"]}),
                    );
                }
            }
            if !visit(row) {
                break;
            }
        }
        Ok(())
    }
    fn index(&self) -> Res<Option<Source>> {
        let saved = sources(self.db, self.agent, "ledger")?;
        let paths = files(self.dir, "ledger")?;
        if paths.len() != saved.len() {
            return Err("ledger index is out of date".into());
        }
        let mut tail = None;
        for p in paths {
            let m = p.metadata()?;
            let x = saved
                .iter()
                .find(|x| {
                    Some(x.name.as_str()) == p.file_name().and_then(|n| n.to_str())
                        && ident(&m) == x.ident
                })
                .ok_or("ledger index is out of date")?;
            if x.exact(&m) {
                continue;
            }
            if x.name != "ledger.jsonl" || m.len() < x.size {
                return Err("ledger index is out of date".into());
            }
            tail = Some(x.id)
        }
        Ok(saved.into_iter().find(|x| Some(x.id) == tail))
    }
    fn indexed(
        &self,
        id: Option<&str>,
        handoff: bool,
        seen: &mut HashSet<String>,
        visit: &mut impl FnMut(V) -> bool,
    ) -> Res<()> {
        let tail = self.index()?;
        let Some(id) = id else {
            if tail.is_some() {
                return Err("ledger index is out of date".into());
            }
            return self.rows("SELECT src,start,bytes FROM lg1_ledger WHERE agent=?1 AND id IN (SELECT id FROM lg1_open_promise WHERE agent=?1) ORDER BY id DESC",[self.agent],|v|{seen.insert(js(&v["refs"]["id"]));visit(v)});
        };
        let mut hits = vec![];
        if let Some(src) = &tail {
            let f = File::open(self.dir.join(&src.name))?;
            let m = f.metadata()?;
            if src.ident != ident(&m) || m.len() < src.size || marker(&f, src.bytes)? != src.tail {
                return Err("ledger index is out of date".into());
            }
            backward(&f, m.len(), src.bytes, |r| {
                if matches(&r, id, handoff) {
                    hits.push(r)
                }
                true
            })?;
        }
        let mut valid = true;
        let add = |v| {
            valid = tail.is_none() || matches(&v, id, handoff);
            hits.push(v);
            valid
        };
        if handoff {
            self.rows("SELECT src,start,bytes FROM lg1_ledger WHERE agent=? AND handoff=? AND kind='escalation' ORDER BY id DESC",[self.agent,id],add)?;
        } else {
            let seek="SELECT src,start,bytes,id FROM lg1_ledger INDEXED BY lg1_msg WHERE agent=?1 AND msg=";
            self.rows(&format!("{seek}?2 AND kind='action' UNION ALL {seek}?3 AND kind='action' ORDER BY id DESC"),[self.agent,id,&format!("mail-{id}")],add)?;
        }
        if !valid {
            return Err("ledger index is out of date".into());
        }
        for h in hits {
            if !visit(h) {
                break;
            }
        }
        Ok(())
    }
}
pub enum Snapshot<'a> {
    Path(&'a Path),
    Borrowed(&'a Connection),
    None,
}
/// Return false from the visitor to stop at the first complete answer.
pub fn read_ledger(
    dir: &Path,
    agent: &str,
    snapshot: Snapshot<'_>,
    id: Option<&str>,
    handoff: bool,
    mut visit: impl FnMut(V) -> bool,
) -> Res<()> {
    let mut seen = HashSet::new();
    let lookup = || -> Res<()> {
        let owned;
        let db = match snapshot {
            Snapshot::Borrowed(db) => db,
            Snapshot::Path(path) if path.try_exists()? => {
                owned =
                    Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
                owned.execute_batch("PRAGMA query_only=ON; BEGIN")?;
                &owned
            }
            _ => return Err("ledger index is out of date".into()),
        };
        Reader { dir, agent, db }.indexed(id, handoff, &mut seen, &mut visit)
    };
    match {
        let mut f = lookup;
        f()
    } {
        Ok(()) => return Ok(()),
        Err(e) if e.to_string() != "ledger index is out of date" => {
            tracing::warn!("lanes: ledger index read failed: {e}")
        }
        _ => {}
    }
    let live = dir.join("ledger.jsonl");
    let inode = || live.metadata().ok().map(|m| m.ino());
    let mut ino = inode();
    let mut paths = files(dir, "ledger")?;
    let mut refresh = true;
    let mut parts = vec![];
    while let Some(p) = paths.pop() {
        let res = (|| -> Res<bool> {
            let f = File::open(&p)?;
            let m = f.metadata()?;
            if p == live && Some(m.ino()) != ino {
                return Err("ledger rotated during lookup".into());
            }
            refresh = false;
            backward(&f, m.len(), 0, |v| {
                let refs = &v["refs"];
                if let Some(id) = id {
                    if matches(&v, id, handoff) {
                        if handoff {
                            parts.push(v)
                        } else {
                            return visit(v);
                        }
                    }
                } else if v["lane"] == "main" {
                    if v["kind"] == "action" && truth(&refs["commitment_done"]) {
                        seen.insert(js(&refs["commitment_done"]));
                    }
                    if v["kind"] == "commitment"
                        && refs["from"] == "main-tool"
                        && seen.insert(js(&refs["id"]))
                    {
                        return visit(v);
                    }
                }
                true
            })
        })();
        match res {
            Ok(true) => {}
            Ok(false) => return Ok(()),
            Err(e) => {
                if refresh && p == live && ino != inode() {
                    refresh = false;
                    ino = inode();
                    paths = files(dir, "ledger")?;
                    continue;
                }
                tracing::warn!(
                    "lanes: cannot read {}: {e}",
                    p.file_name().unwrap().to_string_lossy()
                );
                if handoff {
                    return Err(e);
                }
            }
        }
    }
    for v in parts {
        if !visit(v) {
            break;
        }
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    fn read(l: &Ledger, id: Option<&str>, handoff: bool) -> Vec<String> {
        let mut out = vec![];
        read_ledger(
            &l.dir,
            &l.agent,
            Snapshot::Path(Path::new(l.db.path().unwrap())),
            id,
            handoff,
            |v| {
                out.push(js(&v["text"]));
                true
            },
        )
        .unwrap();
        out
    }
    #[test]
    fn rolls_and_parse() {
        let lab = Lab::new();
        let mut l = lab.open();
        l.limit = 60;
        for day in [1, 2, 2, 3] {
            l.clock = date(&format!("2026-12-0{day}"));
            l.ledger(
                json!({"lane":"a","event":"x","text":day.to_string(),"kind":"action"}),
                None,
            )
            .unwrap()
        }
        assert_eq!(
            files(&l.dir, "ledger")
                .unwrap()
                .iter()
                .map(|p| p.file_name().unwrap().to_str().unwrap())
                .collect::<Vec<_>>(),
            [
                "ledger.20261202.jsonl",
                "ledger.1.20261202.jsonl",
                "ledger.20261203.jsonl",
                "ledger.jsonl"
            ]
        );
        drop(l);
        assert_eq!(
            lab.open().actions("x", "a").unwrap(),
            json!([{"text":"1"},{"text":"2"},{"text":"2"},{"text":"3"}])
                .as_array()
                .unwrap()
                .clone()
        );
        assert!(parse("x").is_none());
        assert!(parse(r#"{"kind":1}"#).is_none());
        assert_eq!(
            parse(r#"{"kind":"commitment","refs":{"from":"handoff-interim"}}"#).unwrap()["kind"],
            "action"
        );
        assert_eq!(
            parse(r#"{"kind":"intent","text":45}"#).unwrap()["text"],
            "45"
        );
    }
    #[test]
    fn unfinished_and_replaced() {
        let lab = Lab::new();
        let mut l = lab.open();
        let p = l.dir.join("lanes.jsonl");
        let row = |n| json!({"lane":"old","kind":"exit","tokens_fresh":n});
        fs::write(&p, format!("{}\n{}", row(99), row(111))).unwrap();
        for n in [99, 111, 777] {
            if n == 111 {
                writeln!(append(&p).unwrap()).unwrap()
            }
            if n == 777 {
                fs::write(&p, format!("{}\n", row(n))).unwrap()
            }
            l.sync("lanes").unwrap();
            assert_eq!(l.last_fresh("old").unwrap(), n)
        }
    }
    #[test]
    fn staging_tail_and_fallback() {
        let lab = Lab::new();
        let mut l = lab.open();
        let live = l.dir.join("ledger.jsonl");
        for n in NAMES {
            fs::write(l.dir.join(format!("{n}.jsonl")), "\n").unwrap()
        }
        let row = |n, t: &str| {
            format!(
                "{}\n",
                json!({"kind":"action","text":t,"refs":{"btcc_msg_id":n}})
            )
        };
        let second = row(2, "中");
        let i = second.find('中').unwrap() + 1;
        let mut f = append(&live).unwrap();
        write!(f, "{}", row(1, "a")).unwrap();
        f.write_all(&second.as_bytes()[..i]).unwrap();
        stage(&mut l.db, &l.agent, Some(&l.dir)).unwrap();
        f.write_all(&second.as_bytes()[i..]).unwrap();
        drop(f);
        rotate(&live, 100, 1, l.now()).unwrap();
        fs::write(&live, row(3, "c")).unwrap();
        l.sync("ledger").unwrap();
        assert_eq!(
            l.db.query_row(
                "SELECT group_concat(msg) FROM (SELECT * FROM lg1_ledger ORDER BY id)",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
            "1,2,3"
        );
        for n in NAMES {
            assert!(!sources(&l.db, &l.agent, n).unwrap().is_empty())
        }
        for hand in [false, true] {
            for t in ["first", "same", "same", "last"] {
                if t == "last" {
                    rotate(&live, 1, 1, l.now()).unwrap()
                }
                l.ledger(json!({"kind":if hand{"escalation"}else{"action"},"text":t,"refs":{"btcc_msg_id":"mesh-17","handoff":"ho-17"}}),None).unwrap();
            }
            let id = Some(if hand { "ho-17" } else { "17" });
            assert_eq!(read(&l, id, hand), ["last", "same", "same", "first"]);
            l.db.execute(
                "UPDATE lg1_ledger SET start=9999999 WHERE id=(SELECT max(id)-2 FROM lg1_ledger)",
                [],
            )
            .unwrap();
            assert_eq!(read(&l, id, hand), ["last", "same", "same", "first"]);
        }
    }
    #[test]
    fn split_handoff() {
        let lab = Lab::new();
        let mut l = lab.open();
        let p = l.dir.join("ledger.jsonl");
        let rows = ["原文", "補充一", "補充二", "補充三", "unfinished"]
            .map(|t| json!({"kind":"escalation","text":t,"refs":{"handoff":"ho-17"}}).to_string())
            .join("\n");
        let i = rows.find('補').unwrap() + 2;
        fs::write(&p, &rows.as_bytes()[..i]).unwrap();
        l.sync("ledger").unwrap();
        append(&p)
            .unwrap()
            .write_all(&rows.as_bytes()[i..])
            .unwrap();
        assert_eq!(
            read(&l, Some("ho-17"), true),
            ["補充三", "補充二", "補充一", "原文"]
        );
    }
    #[test]
    fn upgrade_promises_replacement_and_isolation() {
        let lab = Lab::new();
        let mut l = lab.open();
        let p = l.dir.join("ledger.jsonl");
        let open = |id: &str| json!({"lane":"main","kind":"commitment","text":id,"refs":{"id":id,"from":"main-tool"}});
        let done = |id: &str| json!({"lane":"main","kind":"action","refs":{"commitment_done":id}});
        let mut f = append(&p).unwrap();
        for i in 0..3000 {
            writeln!(f, "{}\n{}", open(&i.to_string()), done(&i.to_string())).unwrap()
        }
        writeln!(f, "{}", open("old")).unwrap();
        drop(f);
        l.sync("ledger").unwrap();
        l.db.execute_batch("DROP TRIGGER lg1_promise_append; DROP TRIGGER lg1_promise_remove; DROP TABLE lg1_open_promise").unwrap();
        init(&mut l.db).unwrap();
        assert_eq!(read(&l, None, false), ["old"]);
        rotate(&p, 1, 1, l.now()).unwrap();
        fs::write(&p, format!("{}\n{}\n", done("old"), open("fresh"))).unwrap();
        l.sync("ledger").unwrap();
        assert_eq!(read(&l, None, false), ["fresh"]);
        fs::write(&p, format!("{}\n", open("new"))).unwrap();
        l.sync("ledger").unwrap();
        assert_eq!(read(&l, None, false), ["new", "old"]);
        let mut other = Ledger::new(
            "other",
            &lab.0,
            &lab.0.join("two"),
            &lab.0.join("node.db"),
            0,
        )
        .unwrap();
        other.ledger(done("new"), None).unwrap();
        assert_eq!(read(&l, None, false), ["new", "old"]);
    }
}
