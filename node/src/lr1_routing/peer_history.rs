//! A1. A peer turn sees only ownership evidence as of submission. The
//! selection fence is a timestamp, but the last writer wins by commit order.
use super::{journal::Journal, *};

pub fn database_path(file: &Path) -> PathBuf {
    if file.extension().is_some_and(|ext| ext == "jsonl") {
        file.with_extension("db")
    } else {
        file.to_owned()
    }
}
pub fn journal_path(conf: &crate::config::AgentConf) -> Option<PathBuf> {
    let dir = conf.daemon_state("tg").or_else(|| conf.lanes_dir.clone())?;
    Some(dir.join("lanes/state.db"))
}
fn select(columns: &str, where_: &str, unordered: bool) -> String {
    let query = |table: &str| format!("SELECT {columns} FROM {table} WHERE {where_} AND ts<=?1");
    format!(
        "{} UNION ALL {}{}",
        query("transitions"),
        query("archive_evidence"),
        if unordered { "" } else { " ORDER BY seq DESC" }
    )
}
fn fields(raw: &str) -> Res<V> {
    serde_json::from_str::<V>(raw)?
        .as_object()
        .cloned()
        .map(V::Object)
        .ok_or_else(|| "invalid state object".into())
}
struct Reader<'a> {
    db: &'a Connection,
    at: &'a str,
    n: i64,
    seq: HashMap<&'static str, i64>,
}
impl Reader<'_> {
    fn row(&mut self, rec: &str, id: &str) -> Res<V> {
        self.n += 1;
        let mut row = json!({"rec":rec,"id":id,"state":"","ts":self.at,"created":self.at,"n":self.n,"version":1});
        let mut missing = history::call_fields(rec).to_vec();
        let sql = select("seq,state,fields", "rec=?2 AND id=?3", false);
        let mut q = self.db.prepare_cached(&sql)?;
        let mut rows = q.query([self.at, rec, id])?;
        while let Some(r) = rows.next()? {
            let seq: i64 = r.get(0)?;
            let mut delta = fields(&r.get::<_, String>(2)?)?;
            delta["state"] = json!(r.get::<_, String>(1)?);
            missing.retain(|&k| {
                let Some(v) = delta.get(k) else { return true };
                if rec == "main" {
                    self.seq.insert(k, seq);
                }
                if !v.is_null() {
                    row[k] = history::call_value(k, v)
                }
                false
            });
            if missing.is_empty() {
                break;
            }
        }
        Ok(row)
    }
    fn check_unclaimed(&mut self, main: &V) -> Res<()> {
        let (filter, key) = if let Some(p) = main["prompt_id"].as_str() {
            ("rec='msg' AND json_extract(fields,'$.prompt_id')=?2", p)
        } else {
            ("gen=?2", s(&main["id"]))
        };
        let mut q = self.db.prepare(&select("id", filter, true))?;
        let mut checked = HashSet::new();
        let mut hits = q.query([self.at, key])?;
        while let Some(hit) = hits.next()? {
            let id: String = hit.get(0)?;
            if checked.contains(&id) {
                continue;
            }
            if checked.len() >= 128 {
                checked.clear()
            }
            let msg = self.row("msg", &id)?;
            checked.insert(id);
            if msg["gen"] == main["id"]
                && msg["prompt_id"] == main["prompt_id"]
                && !list(&msg["onsen_items"]).is_empty()
            {
                return Err(format!(
                    "missing peer claim evidence for the submitting turn {}",
                    main["prompt_id"].as_str().unwrap_or("undefined")
                )
                .into());
            }
        }
        Ok(())
    }
    fn load(&mut self, reference: &str, past: &mut Journal) -> Res<()> {
        let version = self
            .db
            .query_row("SELECT projection_version FROM meta", [], |r| {
                r.get::<_, i64>(0)
            })
            .optional()?;
        if version != Some(3) {
            return Err("incomplete peer claim evidence: projections not ready".into());
        }
        let sql = select("seq,id,fields", "registration=1", false) + " LIMIT 1";
        let gen = self
            .db
            .query_row(&sql, [self.at], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })
            .optional()?;
        if let Some((seq, id, raw)) = gen {
            let mut main = self.row("main", &id)?;
            let turn = main["state"] == "in_turn";
            let mut start = self
                .seq
                .get(if turn { "prompt_id" } else { "state" })
                .copied()
                .unwrap_or(seq);
            if turn && !list(&main["peer_claims"]).is_empty() {
                start = start.min(self.seq["peer_claims"])
            }
            if self.db.prepare("SELECT 1 FROM evidence_gaps WHERE after_seq>=? AND (ts<=? OR julianday(ts) IS NULL) LIMIT 1")?.exists(params![start,self.at])?{
                return Err("incomplete peer claim evidence for the submitting turn".into())
            }
            main["pid"] = fields(&raw)?["pid"].clone();
            past.historical(main.clone());
            if turn {
                if !yes(&main["peer_claims"]) {
                    self.check_unclaimed(&main)?
                }
                for c in list(&main["peer_claims"]) {
                    past.historical(self.row("event", s(&c["event"]))?)
                }
            }
        }
        if !reference.is_empty() {
            let msg = self.row("msg", reference)?;
            let event = msg["event"].as_str().unwrap_or(reference).to_owned();
            past.historical(msg);
            past.historical(self.row("event", &event)?);
        }
        Ok(())
    }
}
impl Journal {
    /// Supply p8's read-only opener. Never create or recover a missing file.
    pub fn peer_turn(
        file: &Path,
        at: &str,
        reference: &str,
        open: impl FnOnce(&Path) -> Res<Connection>,
    ) -> Res<Self> {
        let p = database_path(file);
        if p.extension().is_some_and(|e| e == "db") && p.with_extension("jsonl").exists() {
            return Err(
                "incomplete peer claim evidence: state journal has not been reconciled".into(),
            );
        }
        let empty = Connection::open_in_memory()?;
        empty.execute_batch(schema::SCHEMA)?;
        let mut past = Self::attach(empty, true)?;
        if p.exists() {
            let mut db = open(&p)?;
            let tx = db.transaction()?;
            Reader {
                db: &tx,
                at,
                n: 0,
                seq: HashMap::new(),
            }
            .load(reference.trim(), &mut past)?;
            tx.rollback()?;
        }
        Ok(past)
    }
}
#[test]
fn ownership_at_submission_survives_retention_and_clock_reversal() -> Res<()> {
    let dir = temp();
    let path = dir.join("state.db");
    let reader = |p: &Path| -> Res<Connection> {
        Ok(Connection::open_with_flags(
            p,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )?)
    };
    let mut j = Journal::test(&path)?;
    j.write(
        10,
        "main",
        "g",
        "in_turn",
        json!({"pid":8,"prompt_id":"p","peer_claims":[{"event":"e"}]}),
        &[],
    )?;
    j.write(20,"event","e","open",json!({"from":"before","onsen_items":[{"kind":"mail"},{"kind":"call","onsen_item_id":"x","extra":"gone"}]}),&[])?;
    j.write(15, "event", "e", "closed", json!({"from":"after"}), &[])?;
    j.write(40, "event", "e", "closed", json!({"from":"future"}), &[])?;
    j.write(40, "main", "g", "gone", json!({}), &[])?;
    j.expire(3 * 86_400_000, 1., 256)?;
    let p = Journal::peer_turn(&path.with_extension("jsonl"), &iso(30), "", reader)?;
    assert_eq!(p.last_main.as_ref().unwrap()["pid"], 8);
    let e = p.active("event", "e").unwrap();
    assert_eq!(e["from"], "after");
    assert_eq!(
        e["onsen_items"],
        json!([{"kind":"call","onsen_item_id":"x"}])
    );
    j.db.execute("INSERT INTO evidence_gaps(after_seq,ts) VALUES(1,NULL)", [])?;
    assert!(Journal::peer_turn(&path, &iso(30), "", reader).is_err());
    fs::remove_dir_all(dir)?;
    Ok(())
}
