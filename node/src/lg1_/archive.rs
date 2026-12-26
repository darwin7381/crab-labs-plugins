use super::*;
use history::{forward, ident};
use state::{key_id, projection, thread_matches};
pub(super) const SCHEMA:&str="
CREATE TABLE IF NOT EXISTS lg1_cursor(agent TEXT PRIMARY KEY,ino TEXT,bytes INTEGER);
CREATE TABLE IF NOT EXISTS lg1_lane(agent TEXT,id TEXT,kind TEXT,n INTEGER,thread TEXT,status TEXT,last TEXT,topic INTEGER,start INTEGER,bytes INTEGER,summary TEXT,PRIMARY KEY(agent,id));
CREATE INDEX IF NOT EXISTS lg1_topic ON lg1_lane(agent,topic);
CREATE INDEX IF NOT EXISTS lg1_last ON lg1_lane(agent,last);
CREATE TABLE IF NOT EXISTS lg1_thread(agent TEXT,id TEXT,lane TEXT,peer TEXT,state TEXT,indexed_key TEXT,start INTEGER,bytes INTEGER,summary TEXT,PRIMARY KEY(agent,id));
CREATE INDEX IF NOT EXISTS lg1_key ON lg1_thread(agent,indexed_key);
CREATE INDEX IF NOT EXISTS lg1_peer ON lg1_thread(agent,peer,id);";
const LF: &str =
    "id kind n thread status last runs tokens_in topic title anchor closed_at topic_done created";
const TF: &str = "id lane peer state stopped stopped_at last key_kind alias_of";
fn parse(raw: &str) -> Res<V> {
    let v: V = serde_json::from_str(raw).map_err(|_| "invalid lane archive JSON")?;
    let scalar = |x: &V| !x.is_array() && !x.is_object();
    if !v["id"].is_string()
        || !LF.split_whitespace().all(|k| scalar(&v[k]))
        || !scalar(&v["rotated"]["at"])
    {
        return Err("invalid lane archive projection".into());
    }
    let saved = &v["archived_thread"];
    let t = &saved["value"];
    if truth(saved)
        && (!t["id"].is_string()
            || !TF.split_whitespace().all(|k| scalar(&t[k]))
            || !scalar(&saved["indexedKey"]))
    {
        return Err("invalid thread archive projection".into());
    }
    Ok(v)
}
fn read(f: &File, start: i64, n: i64) -> Res<V> {
    if start < 0
        || n <= 0
        || start.saturating_add(n) > 9007199254740991
        || start.saturating_add(n) as u64 > f.metadata()?.len()
    {
        return Err("invalid lane archive offset".into());
    }
    let mut buf = vec![0; n as usize];
    f.read_exact_at(&mut buf, start as u64)
        .map_err(|_| "short lane archive record")?;
    parse(&String::from_utf8_lossy(&buf))
}
fn index(db: &Connection, agent: &str, l: &V, start: u64, n: u64) -> Res<()> {
    let mut view = projection(l, LF);
    if view["closed_at"].is_null() {
        view["closed_at"] = l["rotated"]["at"].clone()
    }
    db.prepare_cached("INSERT OR REPLACE INTO lg1_lane VALUES(?,?,?,?,?,?,?,?,?,?,?)")?
        .execute(params![
            agent,
            s(&l["id"]),
            l["kind"].as_str(),
            l["n"].as_i64(),
            l["thread"].as_str(),
            l["status"].as_str(),
            l["last"].as_str(),
            l["topic"].as_i64(),
            start as i64,
            n as i64,
            view.to_string()
        ])?;
    let saved = &l["archived_thread"];
    let t = &saved["value"];
    if truth(saved) {
        db.prepare_cached("INSERT OR REPLACE INTO lg1_thread VALUES(?,?,?,?,?,?,?,?,?)")?
            .execute(params![
                agent,
                s(&t["id"]),
                t["lane"].as_str(),
                t["peer"].as_str(),
                t["state"].as_str(),
                saved["indexedKey"].as_str(),
                start as i64,
                n as i64,
                projection(t, TF).to_string()
            ])?;
    }
    Ok(())
}
fn cursor(db: &Connection, agent: &str, ino: String, end: u64) -> Res<()> {
    db.execute(
        "INSERT OR REPLACE INTO lg1_cursor VALUES(?,?,?)",
        params![agent, ino, end as i64],
    )?;
    Ok(())
}
fn archive(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .create(true)
        .append(true)
        .read(true)
        .mode(0o600)
        .open(path)
}
impl Ledger {
    pub(super) fn archive_file(&self) -> PathBuf {
        self.dir.join("lanes-archive.jsonl")
    }
    pub(super) fn sync_archive(&mut self, rebuild: bool) -> Res<()> {
        let f = archive(&self.archive_file())?;
        let m = f.metadata()?;
        let ino = ident(&m);
        let saved: Option<(String, i64)> = self
            .db
            .query_row(
                "SELECT ino,bytes FROM lg1_cursor WHERE agent=?",
                [&self.agent],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let start = saved
            .filter(|(i, n)| !rebuild && i == &ino && (*n as u64) <= m.len())
            .map(|p| p.1 as u64);
        if start == Some(m.len()) {
            return Ok(());
        }
        let tx = self.db.transaction_with_behavior(Immediate)?;
        if start.is_none() {
            for t in ["lane", "thread"] {
                tx.execute(&format!("DELETE FROM lg1_{t} WHERE agent=?"), [&self.agent])?;
            }
        }
        let end = forward(&f, start.unwrap_or(0), m.len(), |at, n, text| {
            match parse(text) {
                Ok(v) => index(&tx, &self.agent, &v, at, n)?,
                Err(e) => tracing::warn!("lanes: skipping archive entry at {at}: {e}"),
            }
            Ok(())
        })?;
        cursor(&tx, &self.agent, ino, end)?;
        tx.commit()?;
        Ok(())
    }
    fn append_archive(&mut self, cold: &[V]) -> Res<()> {
        let mut f = archive(&self.archive_file())?;
        let tx = self.db.transaction_with_behavior(Immediate)?;
        let m = f.metadata()?;
        let mut pos = m.len();
        let mut b = [0];
        if pos > 0 && f.read_at(&mut b, pos - 1)? == 1 && b[0] != 10 {
            writeln!(f)?;
            pos += 1
        }
        for row in cold {
            let line = format!("{row}\n");
            f.write_all(line.as_bytes())?;
            index(&tx, &self.agent, row, pos, line.len() as u64)?;
            pos += line.len() as u64;
        }
        f.sync_all()?;
        cursor(&tx, &self.agent, ident(&m), pos)?;
        tx.commit()?;
        Ok(())
    }
    pub fn compact_archive(&mut self) -> Res<bool> {
        let path = self.archive_file();
        if !path.exists() {
            return Ok(false);
        }
        let input = File::open(&path)?;
        let m = input.metadata()?;
        if !self.db.prepare("SELECT 1 FROM lg1_cursor WHERE agent=?1 AND ino=?2 AND bytes=?3 AND bytes>(SELECT sum(bytes) FROM lg1_lane WHERE agent=?1)")?.exists(params![self.agent,ident(&m),m.len() as i64])?{return Ok(false)}
        let tmp = path.with_file_name(format!("lanes-archive.jsonl.{}", uuid()));
        let bak = tmp.with_extension(format!(
            "{}.bak",
            tmp.extension().unwrap().to_string_lossy()
        ));
        let result = (|| -> Res<bool> {
            let mut f = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp)?;
            let mut copied = 0;
            {
                let mut stmt=self.db.prepare("SELECT l.id,l.start,l.bytes,t.start,t.bytes FROM lg1_lane l LEFT JOIN lg1_thread t ON l.agent=t.agent AND l.thread=t.id AND l.id=t.lane WHERE l.agent=? ORDER BY COALESCE(t.start,l.start)")?;
                let mut rows = stmt.query([&self.agent])?;
                while let Some(r) = rows.next()? {
                    let mut v = read(&input, r.get(1)?, r.get(2)?)?;
                    if v["id"] != r.get::<_, String>(0)? {
                        return Err("unsafe lane offset during compaction".into());
                    }
                    if let Some(start) = r.get::<_, Option<i64>>(3)? {
                        let saved = read(&input, start, r.get(4)?)?["archived_thread"].take();
                        if saved["value"]["id"] != v["thread"]
                            || saved["value"]["lane"] != v["id"]
                            || !saved.is_object()
                        {
                            return Err("unsafe thread offset during compaction".into());
                        }
                        v["archived_thread"] = saved;
                        copied += 1;
                    } else {
                        remove(&mut v, "archived_thread")
                    }
                    writeln!(f, "{v}")?;
                }
            }
            if self.db.query_row(
                "SELECT count(*) FROM lg1_thread WHERE agent=?",
                [&self.agent],
                |r| r.get::<_, i64>(0),
            )? != copied
            {
                return Err("unmatched thread during compaction".into());
            }
            f.sync_all()?;
            drop(f);
            fs::copy(&path, &bak)?;
            fs::rename(&bak, path.with_extension("jsonl.bak"))?;
            fs::rename(&tmp, &path)?;
            self.sync_archive(true)?;
            Ok(true)
        })();
        let _ = fs::remove_file(tmp);
        let _ = fs::remove_file(bak);
        result
    }
    fn archived(&mut self, t: &str, id: &str) -> Option<V> {
        let read_one = || -> Res<Option<V>> {
            let row: Option<(i64, i64)> = self
                .db
                .query_row(
                    &format!("SELECT start,bytes FROM lg1_{t} WHERE agent=? AND id=?"),
                    [&self.agent, id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let Some((start, n)) = row else {
                return Ok(None);
            };
            let mut v = read(&File::open(self.archive_file())?, start, n)?;
            if t == "thread" {
                v = v["archived_thread"].take()
            } else {
                remove(&mut v, "archived_thread")
            }
            if (if t == "thread" {
                &v["value"]["id"]
            } else {
                &v["id"]
            }) != id
            {
                return Err(format!("{t} archive index mismatch").into());
            }
            Ok(Some(v))
        };
        match read_one() {
            Ok(v) => v,
            Err(e) => {
                tracing::warn!("lanes: archive {t} lookup failed: {e}");
                if self.archive_file().exists() {
                    if let Err(e) = self.sync_archive(true) {
                        tracing::warn!("lanes: archive rebuild failed: {e}")
                    }
                }
                None
            }
        }
    }
    pub fn lane(&mut self, id: &str) -> Res<Option<V>> {
        if let Some(v) = self.state.get("lanes", id)? {
            return Ok(Some(v.clone()));
        }
        let Some(v) = self.archived("lane", id) else {
            return Ok(None);
        };
        self.state.data["lanes"][id] = v.clone();
        self.thread(s(&v["thread"]))?;
        Ok(Some(v))
    }
    pub fn thread(&mut self, id: &str) -> Res<Option<V>> {
        if let Some(v) = self.state.get("threads", id)? {
            return Ok(Some(v.clone()));
        }
        let Some(saved) = self.archived("thread", id) else {
            return Ok(None);
        };
        let v = &saved["value"];
        self.state.data["threads"][id] = v.clone();
        if truth(&v["lane"]) && v["lane"] != "main" {
            self.lane(s(&v["lane"]))?;
        }
        if truth(&saved["sent"]) && self.state.data["thread_sent"][id].is_null() {
            self.state.data["thread_sent"][id] = saved["sent"].clone()
        }
        let k = s(&saved["indexedKey"]);
        if !k.is_empty()
            && v["state"] != "closed"
            && !truth(&v["alias_of"])
            && self.archived_key(k)?.as_deref() == Some(id)
            && self.state.data["thread_keys"][k].is_null()
        {
            self.state.data["thread_keys"][k] = json!(id)
        }
        Ok(Some(v.clone()))
    }
    pub(super) fn archived_key(&self, k: &str) -> Res<Option<String>> {
        Ok(self.db.query_row("SELECT id FROM lg1_thread WHERE agent=? AND indexed_key=? ORDER BY state IS 'closed',start DESC LIMIT 1",[&self.agent,k],|r|r.get(0)).optional()?)
    }
    pub fn summary(&self, threads: bool, id: &str) -> Option<V> {
        let table = if threads { "thread" } else { "lane" };
        self.state.view(&format!("{table}s"), id).or_else(|| {
            let raw = self
                .db
                .query_row(
                    &format!("SELECT summary FROM lg1_{table} WHERE agent=? AND id=?"),
                    [&self.agent, id],
                    |r| r.get::<_, String>(0),
                )
                .ok()?;
            serde_json::from_str(&raw).ok()
        })
    }
    pub fn summaries(&self, threads: bool, peer: Option<&str>) -> Res<Vec<V>> {
        let t = if threads { "thread" } else { "lane" };
        let table = format!("{t}s");
        let mut out: Vec<_> = self
            .state
            .views(&table)
            .into_iter()
            .filter(|v| peer.is_none_or(|p| v["peer"] == p))
            .collect();
        let end: Option<String> = self.db.query_row(
            &format!("SELECT max(id) FROM lg1_{t} WHERE agent=?"),
            [&self.agent],
            |r| r.get(0),
        )?;
        if let Some(end) = end {
            let mut after = None::<String>;
            loop {
                let cond = if after.is_some() { ">" } else { ">=" };
                let mut stmt=self.db.prepare(&format!("SELECT id,summary FROM lg1_{t} WHERE agent=? AND id{cond}? AND id<=?{} ORDER BY id LIMIT 128",if peer.is_some(){" AND peer=?"}else{""}))?;
                let mut args = vec![self.agent.as_str(), after.as_deref().unwrap_or(""), &end];
                args.extend(peer);
                let mut rows = stmt.query(rusqlite::params_from_iter(args))?;
                let mut count = 0;
                while let Some(r) = rows.next()? {
                    let id: String = r.get(0)?;
                    count += 1;
                    if self.state.data[&table].get(&id).is_none() {
                        out.push(serde_json::from_str(&r.get::<_, String>(1)?)?)
                    }
                    after = Some(id)
                }
                if count < 128 || after.as_ref() == Some(&end) {
                    break;
                }
            }
        }
        Ok(out)
    }
    pub fn topic(&self, topic: i64) -> Res<Option<V>> {
        Ok(self
            .summaries(false, None)?
            .into_iter()
            .filter(|l| l["kind"] == "worker" && l["topic"] == topic)
            .max_by_key(|l| l["n"].as_i64()))
    }
    pub fn thread_owner(&self, t: &V) -> V {
        if t["lane"] == "main" {
            return json!("main");
        }
        self.summary(false, s(&t["lane"]))
            .filter(|l| l["status"] != "closed")
            .map_or(V::Null, |l| l["id"].clone())
    }
    pub fn archive_old(&mut self) -> Res<()> {
        if self.stopping || self.failed {
            return Ok(());
        }
        let days = if self.archive_days.is_finite() && self.archive_days >= 0. {
            self.archive_days
        } else {
            7.
        };
        let cutoff = self.now() as f64 - days * 86400000.;
        let old = |v: &V| date(s(&v["last"])).is_some_and(|ms| (ms as f64) < cutoff);
        let busy: HashSet<_> = self
            .queue
            .values()
            .filter(|q| q["state"] != "done")
            .map(|q| s(&q["lane"]))
            .collect();
        let mut cold = vec![];
        let mut shared = HashSet::new();
        for v in self.state.views("lanes") {
            let id = s(&v["id"]);
            if matches!(s(&v["status"]), "closed" | "idle")
                && old(&v)
                && (v["runs"].as_i64().unwrap_or(0) > 0 || truth(&v["closed_at"]))
                && !self.running.contains(id)
                && !busy.contains(id)
                && list(&self.state.data["steering"][id]).is_empty()
                && self.state.data["curator"]["lane"] != id
                && !(v["topic_close"] == "pending" && !truth(&v["topic_done"]))
            {
                if let Some(body) = self.state.peek("lanes", id)? {
                    cold.push(body)
                }
            } else {
                shared.insert(strval(&v["thread"]));
            }
        }
        if !cold.is_empty() {
            for v in &mut cold {
                let id = s(&v["thread"]);
                let Some(t) = self.state.peek("threads", id)? else {
                    continue;
                };
                if t["lane"] != v["id"] || shared.contains(id) || !old(&t) {
                    continue;
                }
                let sent = self.state.peek("thread_sent", id)?;
                if truth(&t["key_kind"])
                    && (sent.is_none()
                        || t["key_kind"] == "tg"
                            && truth(&t["key"])
                            && !s(&t["key"]).starts_with("tg:-")
                        || t["title_v"] != 4
                        || sent.as_ref().is_some_and(|w| {
                            w["owner"] != self.thread_owner(&t) || !thread_matches(&t, w)
                        }))
                {
                    continue;
                }
                let mut saved = json!({"value":t});
                if let Some(was) = sent {
                    saved["sent"] = was
                }
                let key = key_id(s(&t["key_kind"]), s(&t["key"]));
                if truth(&t["key_kind"])
                    && truth(&t["key"])
                    && self.state.data["thread_keys"][&key] == id
                {
                    saved["indexedKey"] = json!(key)
                }
                v["archived_thread"] = saved;
            }
            self.append_archive(&cold)?;
            for lane in cold {
                remove(&mut self.state.data["lanes"], s(&lane["id"]));
                let saved = &lane["archived_thread"];
                if let Some(id) = saved["value"]["id"].as_str() {
                    for t in ["threads", "thread_sent"] {
                        remove(&mut self.state.data[t], id)
                    }
                    self.state.synced.remove(id);
                    if let Some(k) = saved["indexedKey"].as_str() {
                        remove(&mut self.state.data["thread_keys"], k)
                    }
                }
            }
            self.save_state(None)?;
        }
        self.compact_archive()?;
        Ok(())
    }
    pub fn status_json(&mut self, main: &V) -> Res<V> {
        let queued:Vec<_>=self.queue.values().map(|i|json!({"ev":i["ev"]["id"],"lane":i["lane"],"state":i["state"],"attempts":i["attempts"]})).collect();
        let mut result =
            json!({"main":main,"running":self.running,"queued":queued,"lanes":{},"threads":{}});
        for threads in [false, true] {
            let t = if threads { "threads" } else { "lanes" };
            for summary in self.summaries(threads, None)? {
                let id = s(&summary["id"]);
                if let Some(row) = self.state.peek(t, id)?.or_else(|| {
                    if threads {
                        self.archived("thread", id).map(|x| x["value"].clone())
                    } else {
                        self.archived("lane", id)
                    }
                }) {
                    result[t][id] = row
                }
            }
        }
        Ok(result)
    }
}
pub fn recent(dir: &Path, path: &Path, agent: &str, since: &str) -> Res<Vec<V>> {
    if !path.exists() || !dir.join("lanes-archive.jsonl").exists() {
        return Ok(vec![]);
    }
    let db = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let f = File::open(dir.join("lanes-archive.jsonl"))?;
    let mut out = vec![];
    let mut q=db.prepare("SELECT id,start,bytes FROM lg1_lane WHERE agent=?1 AND last>=?2 AND (SELECT ino FROM lg1_cursor WHERE agent=?1)=?3")?;
    let mut rows = q.query(params![agent, since, ident(&f.metadata()?)])?;
    while let Some(r) = rows.next()? {
        let at = r.get(1)?;
        match read(&f, at, r.get(2)?) {
            Ok(mut v) if v["id"] == r.get::<_, String>(0)? => {
                remove(&mut v, "archived_thread");
                out.push(v)
            }
            _ => tracing::warn!(
                "lanes: skipping archived child at {at}: lane archive index mismatch"
            ),
        }
    }
    Ok(out)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn torn_tail_rearchive_compact_and_restore() {
        let lab = Lab::new();
        let mut l = lab.open();
        let mut v = json!({"id":"agent.worker.1","kind":"worker","n":1,"thread":"t","runs":2,"status":"idle","last":iso(0),"archived_thread":{"value":{"id":"t","lane":"agent.worker.1","state":"open","last":iso(0)},"indexedKey":"k","sent":{"n":2}}});
        l.append_archive(&[v.clone()]).unwrap();
        append(&l.archive_file()).unwrap().write_all(b"{").unwrap();
        remove(&mut v, "archived_thread");
        v["runs"] = json!(3);
        l.append_archive(&[v]).unwrap();
        drop(l);
        let mut l = lab.open();
        assert_eq!(l.summaries(false, None).unwrap().len(), 1);
        assert_eq!(l.summary(false, "agent.worker.1").unwrap()["runs"], 3);
        assert!(l.compact_archive().unwrap());
        assert!(l.archive_file().with_extension("jsonl.bak").exists());
        assert_eq!(l.archived_key("k").unwrap().unwrap(), "t");
        assert_eq!(
            l.status_json(&V::Null).unwrap()["lanes"]["agent.worker.1"]["runs"],
            3
        );
        assert!(l.state.data["lanes"]["agent.worker.1"].is_null());
        l.thread("t").unwrap();
        assert_eq!(l.state.data["lanes"]["agent.worker.1"]["runs"], 3);
        assert_eq!(l.state.data["thread_sent"]["t"]["n"], 2);
        l.archive_old().unwrap();
        assert!(l.state.data["threads"]["t"].is_null());
    }
}
