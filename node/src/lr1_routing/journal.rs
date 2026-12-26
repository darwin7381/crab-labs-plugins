//! A1. One Journal per TG state directory. The registration, transition,
//! projections and any pending reminders commit together.
use super::*;
use std::time::Duration;

fn terminal(rec: &str) -> Option<&'static str> {
    Some(match rec {
        "msg" => "done",
        "event" => "closed",
        "main" => "gone",
        "run" => "exited",
        _ => return None,
    })
}
pub fn line(now: i64, rec: &str, id: &str, state: &str, fields: &V) -> V {
    let mut out = json!({"ts":iso(now),"rec":rec,"id":id,"state":state});
    for (k, v) in entries(fields) {
        if out.get(k).is_none() {
            out[k] = v.clone()
        }
    }
    out
}
#[derive(Clone, Copy)]
pub enum Select<'a> {
    All,
    Recent,
    Unseen,
    Digest,
    Tag(&'a str, usize),
    Matter(&'a str),
    Since(i64),
    Prompt(&'a str),
    Event(&'a str),
    Thread(&'a str),
    Lane(&'a str, usize),
}
impl Select<'_> {
    fn live(&self, r: &V) -> bool {
        match *self {
            Self::All | Self::Recent | Self::Unseen => true,
            Self::Digest => projections::in_views(r),
            Self::Tag(k, _) => projections::tags(r).contains(k),
            Self::Matter(m) => {
                r["class"] != "joey"
                    && list(&r["obligations"])
                        .iter()
                        .any(|o| o["kind"] == "joey" && o["state"] == "met" && o["subject"] == m)
            }
            Self::Since(t) => parse_iso(s(&r["ts"])).is_some_and(|n| n >= t),
            Self::Event(e) => r["event"] == e,
            Self::Prompt(p) => r["prompt_id"] == p,
            Self::Thread(t) => r["thread"] == t,
            Self::Lane(l, _) => r["lane"] == l,
        }
    }
}
type Hook = Box<dyn FnMut(Option<&V>, &V) -> Res<()> + Send>;
pub struct Journal {
    pub(super) db: Connection,
    pub(super) reader: bool,
    pub(super) closed: bool,
    pub(super) failed: Option<String>,
    pub(super) flushing: bool,
    pub(super) quarantine_after: i64,
    pub rebuilding: bool,
    active: HashMap<String, HashMap<String, V>>,
    heads: HashMap<String, Option<V>>,
    pub message_count: i64,
    pub last_message: i64,
    pub last_main: Option<V>,
    pub high_water: i64,
    observers: Vec<(bool, bool, Hook)>,
}
impl Journal {
    /// Pass the p8 leased connection to attach in production.
    pub fn attach(db: Connection, reader: bool) -> Res<Self> {
        let folder = db
            .path()
            .filter(|p| !p.is_empty())
            .and_then(|p| Path::new(p).parent())
            .map(Path::to_owned);
        Self::attach_at(db, reader, folder.as_deref())
    }
    pub fn attach_at(mut db: Connection, reader: bool, index_dir: Option<&Path>) -> Res<Self> {
        if !reader {
            let tx = db.transaction_with_behavior(Immediate)?;
            tx.execute_batch(schema::WRITER)?;
            for (table, col, ty) in [
                ("pending_items", "attempts", "INTEGER NOT NULL DEFAULT 0"),
                ("pending_items", "item_key", "TEXT"),
                ("quarantined_items", "item_key", "TEXT"),
                ("quarantined_items", "alerted", "INTEGER NOT NULL DEFAULT 0"),
            ] {
                if !tx
                    .prepare("SELECT 1 FROM pragma_table_info(?) WHERE name=?")?
                    .exists([table, col])?
                {
                    tx.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {col} {ty}"))?;
                }
            }
            tx.execute_batch("CREATE INDEX IF NOT EXISTS quarantine_alerts ON quarantined_items(id) WHERE alerted=0")?;
            tx.commit()?;
            if let Some(path) = db.path().filter(|p| !p.is_empty()) {
                history::finish_import(&db, Path::new(path))?
            }
        }
        if !reader {
            if let Some(folder) = index_dir {
                history::retire_indexes(folder)?
            }
        }
        let mut j = Self {
            db,
            reader,
            closed: false,
            failed: None,
            flushing: false,
            quarantine_after: 0,
            rebuilding: false,
            active: HashMap::new(),
            heads: HashMap::new(),
            message_count: 0,
            last_message: 0,
            last_main: None,
            high_water: 0,
            observers: vec![],
        };
        j.load()?;
        Ok(j)
    }
    pub fn load(&mut self) -> Res<i64> {
        self.check()?;
        let (version, count, last, main): (i64, i64, i64, Option<String>) = self.db.query_row(
            "SELECT projection_version,messages,last_message,last_main FROM meta",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )?;
        if version > 3 || self.reader && version != 3 {
            return Err("unsupported lane projection version".into());
        }
        self.rebuilding = version < 3;
        self.message_count = count;
        self.last_message = last;
        self.active.clear();
        self.heads.clear();
        self.last_main = None;
        let mut q = self
            .db
            .prepare("SELECT * FROM all_rows WHERE terminal=0 ORDER BY rec,n")?;
        let mut hits = q.query([])?;
        while let Some(hit) = hits.next()? {
            let (_, r) = decode(&self.db, hit)?;
            self.active
                .entry(string(&r["rec"]))
                .or_default()
                .insert(string(&r["id"]), r);
        }
        if let Some(id) = main {
            self.last_main = self.get("main", &id)?
        }
        self.high_water = high(&self.db)?;
        Ok(self.high_water)
    }
    pub fn close(&mut self) {
        self.closed = true;
        self.rebuilding = false;
        self.observers.clear();
        self.active.clear();
        self.heads.clear();
    }
    pub fn check(&self) -> Res<()> {
        if let Some(e) = &self.failed {
            return Err(e.clone().into());
        }
        if self.closed {
            return Err("lane Journal closed".into());
        }
        Ok(())
    }
    pub(super) fn writer(&self) -> Res<()> {
        self.check()?;
        if self.reader {
            return Err("read-only journal".into());
        }
        Ok(())
    }
    pub(super) fn latch<T>(&mut self, r: Res<T>) -> Res<T> {
        if let Err(ref e) = r {
            self.failed.get_or_insert_with(|| e.to_string());
        }
        r
    }
    pub fn rebuild_batch(&mut self) -> Res<bool> {
        self.writer()?;
        let done = rebuild(&mut self.db);
        let done = self.latch(done)?;
        self.rebuilding = !done;
        Ok(done)
    }
    pub async fn ready(&mut self, current: impl Fn() -> bool) -> Res<bool> {
        while self.rebuilding {
            tokio::time::sleep(Duration::from_millis(5)).await;
            if !current() || self.closed {
                return Ok(false);
            }
            self.rebuild_batch()?;
        }
        Ok(true)
    }
    pub fn expire(&mut self, now: i64, days: f64, limit: usize) -> Res<(usize, usize)> {
        self.writer()?;
        let result = history::expire(&mut self.db, now, days, limit);
        self.latch(result)
    }
    pub fn observe(&mut self, lines: bool, required: bool, f: Hook) {
        self.observers.push((lines, required, f))
    }
    pub fn write(
        &mut self,
        now: i64,
        rec: &str,
        id: &str,
        state: &str,
        fields: V,
        pending: &[V],
    ) -> Res<Option<V>> {
        Ok(self
            .commit(&[(line(now, rec, id, state, &fields), pending)])?
            .pop()
            .flatten())
    }
    pub fn commit(&mut self, batch: &[(V, &[V])]) -> Res<Vec<Option<V>>> {
        self.writer()?;
        let tx = self.db.transaction_with_behavior(Immediate)?;
        let mut results = vec![];
        for (line, writes) in batch {
            results.push(apply(&tx, line)?);
            for w in *writes {
                tx.execute(
                    "INSERT INTO pending_items(event,payload,item_key) VALUES(?,?,?)",
                    params![s(&line["id"]), w.to_string(), w["key"].as_str()],
                )?;
            }
        }
        let seq = high(&tx)?;
        tx.commit()?;
        self.high_water = seq;
        // Publish the entire batch before running even the first observer.
        for ((line, _), result) in batch.iter().zip(&results) {
            let Some((n, r, old)) = result else { continue };
            let rec = s(&r["rec"]);
            let id = s(&r["id"]);
            if rec == "run" {
                self.heads.remove(old);
                self.heads.remove(s(&r["lane"]));
            }
            if rec == "msg" && r["version"] == 1 {
                self.message_count += 1;
                self.last_message = *n;
            }
            if rec == "main"
                && (!line["pid"].is_null()
                    || self.last_main.as_ref().is_some_and(|m| m["id"] == id))
            {
                self.last_main = Some(r.clone())
            }
            let map = self.active.entry(rec.to_owned()).or_default();
            if terminal(rec) == r["state"].as_str() {
                map.remove(id);
            } else {
                map.insert(id.to_owned(), r.clone());
            }
        }
        for ((line, _), result) in batch.iter().zip(&results) {
            for all in [false, true] {
                for (lines, required, hook) in &mut self.observers {
                    if *lines != all || !all && result.is_none() {
                        continue;
                    }
                    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        hook(result.as_ref().map(|(_, r, _)| r), line)
                    }))
                    .unwrap_or_else(|_| Err("lanes: journal observer failed".into()));
                    if let Err(e) = result {
                        if *required {
                            self.failed.get_or_insert_with(|| e.to_string());
                        } else {
                            tracing::error!("lanes: journal observer failed")
                        }
                    }
                }
            }
        }
        Ok(results.into_iter().map(|v| v.map(|(_, r, _)| r)).collect())
    }
    pub(super) fn historical(&mut self, r: V) {
        if r["rec"] == "main" {
            self.last_main = Some(r.clone())
        }
        self.active
            .entry(string(&r["rec"]))
            .or_default()
            .insert(string(&r["id"]), r);
    }
    pub fn active(&self, rec: &str, id: &str) -> Option<&V> {
        self.active.get(rec)?.get(id)
    }
    pub fn get(&self, rec: &str, id: &str) -> Res<Option<V>> {
        self.check()?;
        if let Some(r) = self.active(rec, id).or_else(|| {
            self.last_main
                .as_ref()
                .filter(|m| rec == "main" && m["id"] == id)
        }) {
            return Ok(Some(r.clone()));
        }
        Ok(lookup(&self.db, rec, id)?.map(|(_, r)| r))
    }
    pub fn pending(&self, rec: &str) -> Vec<V> {
        let mut v = self
            .active
            .get(rec)
            .into_iter()
            .flat_map(|m| m.values())
            .cloned()
            .collect::<Vec<_>>();
        v.sort_by_key(|r| number(&r["n"]));
        v
    }
    pub fn scan(&self, rec: &str, selection: Select) -> Res<Vec<V>> {
        self.check()?;
        if self.rebuilding && !matches!(selection, Select::All | Select::Recent) {
            return Err("lane projections are rebuilding".into());
        }
        use Select::*;
        let mut rows = self.pending(rec);
        rows.retain(|r| selection.live(r));
        let mut sql = "SELECT * FROM finished WHERE rec=?1".to_string();
        let mut args = vec![rusqlite::types::Value::Text(rec.into())];
        let mut text = |t: &str| args.push(rusqlite::types::Value::Text(t.into()));
        match selection{
            All=>{},Recent=>sql.push_str(" AND block IS NULL AND n IN (SELECT n FROM rows WHERE rec=?1 AND terminal=1 ORDER BY n DESC LIMIT 128)"),
            Unseen=>sql.push_str(" AND n IN (SELECT n FROM news WHERE pending=1)"),
            Digest=>sql.push_str(" AND n IN (SELECT n FROM news WHERE pending=1 AND visible=1)"),
            Tag("waiting",_) if rec=="event"=>{
                let mut stmt=self.db.prepare("SELECT body FROM waiting_events WHERE n IN (SELECT n FROM tagged WHERE tag='waiting') ORDER BY n")?;
                for row in stmt.query_map([],|r|r.get::<_,String>(0))?{rows.push(serde_json::from_str(&row?)?)}
                sql.push_str(" AND 0");
            }
            Tag(k,tail)=>{text(k);sql.push_str(" AND n IN (SELECT n FROM tagged WHERE tag=?2");if tail>0{sql.push_str(" ORDER BY n DESC LIMIT ?3");args.push((tail as i64).into())}sql.push(')');}
            Matter(m)=>{text(m);sql.push_str(" AND n=(SELECT n FROM matters WHERE subject=?2 ORDER BY met DESC,n DESC LIMIT 1)")}
            Since(t)=>{args.push(t.into());sql.push_str(" AND ms>=?2")}
            Prompt(p)=>{text(p);sql.push_str(" AND prompt=?2")}
            Event(e)=>{text(e);sql.push_str(" AND event=?2")}
            Thread(t)=>{text(t);sql.push_str(" AND thread=?2")}
            Lane(l,tail)=>{text(l);sql.push_str(" AND lane=?2");if tail>0{sql.push_str(" AND n IN (SELECT n FROM finished WHERE rec=?1 AND lane=?2 ORDER BY n DESC LIMIT ?3)");args.push((tail as i64).into())}}
        }
        let mut q = self.db.prepare(&(sql + " ORDER BY n"))?;
        let mut hits = q.query(rusqlite::params_from_iter(args))?;
        while let Some(hit) = hits.next()? {
            rows.push(decode(&self.db, hit)?.1)
        }
        rows.sort_by_key(|r| number(&r["n"]));
        Ok(rows)
    }
    pub fn rows(&self, rec: &str, selection: Select, pred: impl Fn(&V) -> bool) -> Res<Vec<V>> {
        Ok(self
            .scan(rec, selection)?
            .into_iter()
            .filter(pred)
            .collect())
    }
    pub fn message_done(&self, id: &str) -> Res<bool> {
        Ok(self
            .db
            .prepare("SELECT 1 FROM finished WHERE rec='msg' AND id=?")?
            .exists([id])?)
    }
    pub fn has_batch(&self, mail: i64) -> Res<bool> {
        Ok(!self
            .scan("event", Select::Tag(&format!("batched:{mail}"), 0))?
            .is_empty())
    }
    pub fn has_task_check(&self, k: &str) -> Res<bool> {
        Ok(!self
            .scan("msg", Select::Tag(&format!("check:{k}"), 0))?
            .is_empty())
    }
    pub fn deliveries(&self, item: &str) -> Res<Vec<V>> {
        self.scan("msg", Select::Tag(&format!("item:{item}"), 0))
    }
    pub fn runs_for(&self, event: &str) -> Res<Vec<V>> {
        self.scan("run", Select::Tag(&format!("run:{event}"), 0))
    }
    pub fn last_exit(&self, event: &str) -> Res<i64> {
        Ok(self.db.query_row(
            "SELECT coalesce(max(n),0) FROM finished WHERE rec='run' AND event=?",
            [event],
            |r| r.get(0),
        )?)
    }
    pub fn child_runs(&mut self, lanes: &[String], since: i64) -> Res<Vec<V>> {
        let mut rows = self.pending("run");
        rows.retain(|r| r["state"] == "running");
        let mut visible = HashMap::new();
        for id in lanes {
            let head = if let Some(h) = self.heads.get(id) {
                h.clone()
            } else {
                self.db.query_row("SELECT run_ts,run_id,n FROM all_rows WHERE lane=? AND run_ts IS NOT NULL ORDER BY run_ts DESC,n DESC LIMIT 1",[id],|r|Ok(json!({"ts":r.get::<_,String>(0)?,"run":r.get::<_,String>(1)?,"n":r.get::<_,i64>(2)?}))).optional()?
            };
            visible.insert(id.clone(), head.clone());
            let Some(mut h) = head else { continue };
            if parse_iso(s(&h["ts"])).is_none_or(|t| t >= since) {
                let mut q = self
                    .db
                    .prepare("SELECT * FROM all_rows WHERE n=? AND block IS NULL")?;
                let mut rs = q.query([number(&h["n"])])?;
                if let Some(row) = rs.next()? {
                    let r = decode(&self.db, row)?.1;
                    if r["n"] == h["n"] {
                        rows.push(r);
                        continue;
                    }
                }
            }
            h["lane"] = json!(id);
            h["state"] = json!("exited");
            rows.push(h)
        }
        self.heads = visible;
        Ok(rows)
    }
    pub fn resume_text(&self, key: &str) -> Res<Option<String>> {
        resume(&self.db, key)
    }
    pub fn main_transcripts(&self, pid: i64, since: i64) -> Res<Vec<V>> {
        let mut q=self.db.prepare("SELECT session_id,transcript,at_ms FROM sessions WHERE (SELECT pid FROM meta)=? AND at_ms>=? ORDER BY rowid")?;
        let rows=q.query_map([pid,since],|r|Ok(json!({"session_id":r.get::<_,String>(0)?,"transcript":r.get::<_,String>(1)?,"at":r.get::<_,i64>(2)?})))?.collect::<Result<_,_>>()?;
        Ok(rows)
    }
    pub fn snapshot(&self, mut extra: V) -> Res<V> {
        for rec in ["msg", "main", "event", "run"] {
            let mut rows = self.scan(rec, Select::All)?;
            for r in &mut rows {
                remove(r, "n");
                remove(r, "watch_result")
            }
            extra[rec] = V::Array(rows)
        }
        Ok(extra)
    }
    #[cfg(test)]
    pub fn test(path: &Path) -> Res<Self> {
        let fresh = !path.exists();
        let db = Connection::open(path)?;
        if fresh {
            db.execute_batch(schema::SCHEMA)?
        }
        Self::attach(db, false)
    }
}
fn high(db: &Connection) -> Res<i64> {
    Ok(db
        .query_row(
            "SELECT seq FROM sqlite_sequence WHERE name='transitions'",
            [],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or_default())
}
fn resume(db: &Connection, key: &str) -> Res<Option<String>> {
    Ok(db
        .query_row("SELECT text FROM resumes WHERE key=?", [key], |r| r.get(0))
        .optional()?)
}
fn decode(db: &Connection, hit: &rusqlite::Row) -> Res<(i64, V)> {
    let n: i64 = hit.get("n")?;
    let rec: String = hit.get("rec")?;
    let id: String = hit.get("id")?;
    if let Some(block) = hit.get::<_, Option<i64>>("block")? {
        return Ok((n, history::archived(db, block, n, &rec, &id)?));
    }
    let mut out = json!({"n":n,"rec":rec,"id":id,"state":hit.get::<_,String>("state")?,"created":hit.get::<_,String>("created")?,"version":hit.get::<_,i64>("version")?,"ts":hit.get::<_,String>("ts")?});
    let fields: V = serde_json::from_str(&hit.get::<_, String>("fields")?)?;
    if !fields.is_object() {
        return Err("invalid state object".into());
    }
    extend(&mut out, &fields);
    for k in ["n", "created"] {
        if out[k].is_null() {
            remove(&mut out, k)
        }
    }
    Ok((n, out))
}
pub fn lookup(db: &Connection, rec: &str, id: &str) -> Res<Option<(i64, V)>> {
    let mut q = db.prepare("SELECT * FROM all_rows WHERE rec=? AND id=?")?;
    let mut hits = q.query([rec, id])?;
    hits.next()?.map(|r| decode(db, r)).transpose()
}
fn register(db: &Connection, c: &V, fields: &mut V) -> Res<()> {
    if let Some(items) = c.get("resume_items") {
        let mut pending = HashMap::new();
        for e in list(items) {
            let key = s(&e["key"]);
            let text = e["create"]["body"]["text"]
                .as_str()
                .or(e["text"].as_str())
                .map(str::to_string)
                .or(resume(db, key)?);
            if let Some(t) =
                text.filter(|t| !t.is_empty() && !yes(&e["withdrawn"]) && !yes(&e["superseded"]))
            {
                pending.insert(key, t);
            }
        }
        db.execute("DELETE FROM resumes", [])?;
        for (k, v) in pending {
            db.execute("INSERT INTO resumes VALUES(?,?)", [k, &v])?;
        }
    }
    if c["pid"].is_null() {
        return Ok(());
    }
    fields["session_started_at"] = c["ts"].clone();
    let pid = number(&c["pid"]);
    db.execute(
        "DELETE FROM sessions WHERE (SELECT pid FROM meta) IS NOT ?",
        [pid],
    )?;
    db.execute(
        "UPDATE meta SET last_main=?,pid=?",
        params![s(&c["id"]), pid],
    )?;
    if let (Some(id), Some(path)) = (c["session_id"].as_str(), c["transcript_path"].as_str()) {
        db.execute("INSERT INTO sessions VALUES(?,?,?) ON CONFLICT(session_id) DO UPDATE SET transcript=excluded.transcript,at_ms=excluded.at_ms",params![id,path,parse_iso(s(&c["ts"]))])?;
    }
    Ok(())
}
fn apply(db: &Connection, c: &V) -> Res<Option<(i64, V, String)>> {
    let (ts, rec, id, state) = (s(&c["ts"]), s(&c["rec"]), s(&c["id"]), s(&c["state"]));
    let mut delta = c.clone();
    for k in ["ts", "rec", "id", "state"] {
        remove(&mut delta, k)
    }
    let ms = parse_iso(ts);
    db.execute("INSERT INTO transitions(ts,rec,id,state,fields,registration,gen,ms) VALUES(?,?,?,?,?,?,?,?)",params![ts,rec,id,state,delta.to_string(),(rec=="main"&&!delta["pid"].is_null()).then_some(1),if rec=="msg"{delta["gen"].as_str()}else{None},ms])?;
    let seq = db.last_insert_rowid();
    if matches!(rec, "msg" | "run") {
        for r in projections::message_refs(&delta) {
            db.execute("INSERT INTO message_refs VALUES(?,?)", params![r, seq])?;
        }
    }
    let Some(end) = terminal(rec) else {
        return Ok(None);
    };
    let (n, mut fields) = if let Some((n, prev)) = lookup(db, rec, id)? {
        db.execute("DELETE FROM archived WHERE n=?", [n])?;
        (n, prev)
    } else {
        let n: i64 = db.query_row("UPDATE meta SET n=n+1 RETURNING n", [], |r| r.get(0))?;
        if rec == "msg" {
            db.execute("UPDATE meta SET messages=messages+1,last_message=n", [])?;
        }
        (n, json!({"n":n,"created":ts}))
    };
    let version = number(&fields["version"]) + 1;
    let old_lane = string(&fields["lane"]);
    let was = fields["state"] == end;
    for (k, v) in entries(&delta) {
        if v.is_null() {
            remove(&mut fields, k)
        } else {
            fields[k] = v.clone()
        }
    }
    for k in ["ts", "rec", "id", "state", "version"] {
        remove(&mut fields, k)
    }
    if rec == "main" {
        register(db, c, &mut fields)?
    }
    let mut row = json!({"ts":ts,"rec":rec,"id":id,"state":state,"version":version});
    extend(&mut row, &fields);
    if fields["created"].is_string() {
        remove(&mut fields, "created")
    } else if fields.get("created").is_none() {
        fields["created"] = V::Null
    }
    if fields["n"] == n {
        remove(&mut fields, "n")
    } else if fields.get("n").is_none() {
        fields["n"] = V::Null
    }
    let exit = state == end && rec == "run" && yes(&row["run"]);
    db.execute(
        "INSERT OR REPLACE INTO rows VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        params![
            n,
            rec,
            id,
            state,
            s(&row["created"]),
            version,
            ts,
            state == end,
            row["lane"].as_str(),
            row["event"].as_str(),
            row["session_id"].as_str(),
            row["prompt_id"].as_str(),
            row["thread"].as_str(),
            ms,
            exit.then_some(ts),
            exit.then(|| string(&row["run"])),
            fields.to_string()
        ],
    )?;
    if state == end || was {
        projections::project(db, &row, state == end, n)?
    }
    Ok(Some((n, row, old_lane)))
}
fn rebuild(db: &mut Connection) -> Res<bool> {
    let tx = db.transaction_with_behavior(Immediate)?;
    let (version,mut cursor):(i64,i64)=tx.query_row("SELECT projection_version,CASE WHEN projection_target=3 THEN projection_cursor ELSE 0 END FROM meta",[],|r|Ok((r.get(0)?,r.get(1)?)))?;
    if version == 3 {
        return Ok(true);
    }
    if cursor >= 0 {
        let mut q =
            tx.prepare("SELECT * FROM all_rows WHERE block IS NULL AND n>? ORDER BY n LIMIT 64")?;
        let mut hits = q.query([cursor])?;
        cursor = -1;
        while let Some(hit) = hits.next()? {
            let (n, row) = decode(&tx, hit)?;
            projections::project(&tx, &row, hit.get("terminal")?, n)?;
            cursor = n;
        }
    } else if let Some(id) = tx
        .query_row(
            "SELECT block FROM blocks WHERE block>? ORDER BY block LIMIT 1",
            [-cursor - 1],
            |r| r.get::<_, i64>(0),
        )
        .optional()?
    {
        for e in history::block(&tx, id)? {
            if e["row"].is_object() {
                let n = history::ordinal(&e);
                if let Some((rec, key)) = tx
                    .query_row(
                        "SELECT rec,id FROM archived WHERE n=? AND block=?",
                        [n, id],
                        |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                    )
                    .optional()?
                {
                    if e["row"]["rec"] != rec || e["row"]["id"] != key {
                        return Err("state archive row does not match catalog".into());
                    }
                    projections::project(&tx, &e["row"], true, n)?;
                }
            } else {
                history::evidence(&tx, number(&e["seq"]), &e["change"])?
            }
        }
        cursor = -id - 1;
    } else {
        tx.execute(
            "UPDATE meta SET projection_version=3,projection_cursor=0",
            [],
        )?;
        tx.commit()?;
        return Ok(true);
    }
    tx.execute(
        "UPDATE meta SET projection_target=3,projection_cursor=?",
        [cursor],
    )?;
    tx.commit()?;
    Ok(false)
}
