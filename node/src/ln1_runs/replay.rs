//! A5. Durable byte cursor and break-in-evidence reconstruction.
use super::catalog::{apply, count, get, meta, Projections};
use super::*;
use rusqlite::{params, Connection, OptionalExtension};
use std::{
    collections::HashMap,
    fs::Metadata,
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    os::unix::fs::{FileExt, MetadataExt},
};

pub const GAP: &str = "!lanes-evidence-gap ";
const SAFE: i64 = 9_007_199_254_740_991;
pub fn hash(bytes: &[u8]) -> [u8; 32] {
    #[cfg(not(target_os = "macos"))]
    #[link(name = "crypto")]
    unsafe extern "C" {
        fn SHA256(p: *const u8, n: usize, d: *mut u8) -> *mut u8;
    }
    #[cfg(target_os = "macos")]
    unsafe extern "C" {
        fn CC_SHA256(p: *const u8, n: u32, d: *mut u8) -> *mut u8;
    }
    let mut digest = [0u8; 32];
    // The system's one-shot primitive writes exactly 32 bytes; neither
    // borrowed pointer escapes the call.
    #[cfg(not(target_os = "macos"))]
    unsafe {
        SHA256(bytes.as_ptr(), bytes.len(), digest.as_mut_ptr());
    }
    #[cfg(target_os = "macos")]
    unsafe {
        CC_SHA256(
            bytes.as_ptr(),
            bytes.len().try_into().unwrap(),
            digest.as_mut_ptr(),
        );
    }
    digest
}
pub fn hex(data: &[u8]) -> String {
    data.iter().map(|b| format!("{b:02x}")).collect()
}
fn window(file: &File, end: u64) -> Res<Vec<u8>> {
    let n = end.min(65536);
    let mut bytes = vec![0; n as usize];
    if n > 0 && file.read_at(&mut bytes, end - n)? != n as usize {
        return Err("short read of state journal (truncated?)".into());
    }
    Ok(bytes)
}
fn complete(file: &File, mut end: u64) -> Res<u64> {
    while end > 0 {
        let w = window(file, end)?;
        end -= w.len() as u64;
        if let Some(i) = w.iter().rposition(|&b| b == 10) {
            return Ok(end + i as u64 + 1);
        }
    }
    Ok(0)
}
fn mtime(m: &Metadata) -> String {
    (i128::from(m.mtime()) * 1_000_000_000 + i128::from(m.mtime_nsec())).to_string()
}
fn fingerprint(f: &File, m: &Metadata, end: u64, size: Option<u64>) -> Res<String> {
    let digest = |offset| -> Res<String> { Ok(hex(&hash(&window(f, offset)?))) };
    let when = if size.is_some() {
        "pending".into()
    } else {
        mtime(m)
    };
    let mut mark = format!("{}:{}:{end}:{when}:{}", m.dev(), m.ino(), digest(end)?);
    if let Some(n) = size.filter(|&n| n > end) {
        mark += &format!(":{n}:{}", digest(n)?);
    }
    Ok(mark)
}
fn check(f: &File, mark: &str) -> Res<(Metadata, u64, bool)> {
    let m = f.metadata()?;
    let parts: Vec<_> = mark.split(':').collect();
    let number = |i: usize| {
        parts
            .get(i)
            .and_then(|p| p.parse::<u64>().ok())
            .filter(|n| *n <= SAFE as u64)
            .ok_or("invalid migration offset")
    };
    let offset = number(2)?;
    let end = if parts.len() > 5 { number(5)? } else { offset };
    if end < offset {
        return Err("invalid migration offset".into());
    }
    if parts[0] != m.dev().to_string() || parts[1] != m.ino().to_string() {
        return Err("state journal replaced (dev/ino mismatch)".into());
    }
    if m.len() < end {
        return Err("state journal truncated below snapshot size".into());
    }
    let time = parts.get(3).ok_or("invalid migration offset")?;
    let live = *time == "pending";
    if !live && (m.len() != offset || *time != mtime(&m)) {
        return Err("state journal changed during cutover; stop the daemon before catch-up".into());
    }
    if mark != fingerprint(f, &m, offset, live.then_some(end))? {
        return Err("state journal SHA-256 mismatch at migration boundary".into());
    }
    Ok((m, offset, live))
}
pub fn verify(path: &Path, mark: &str) -> Res<()> {
    check(&File::open(path)?, mark)?;
    Ok(())
}
pub fn migration(db: &Connection, path: &Path) -> Res<Option<String>> {
    Ok(db
        .query_row(
            "SELECT identity FROM migration WHERE source=?",
            [abs(path)?.to_string_lossy()],
            |r| r.get(0),
        )
        .optional()?)
}
fn leading_time(line: &str) -> Option<String> {
    let t = line
        .trim_start()
        .strip_prefix('{')?
        .trim_start()
        .strip_prefix("\"ts\"")?
        .trim_start()
        .strip_prefix(':')?
        .trim_start()
        .strip_prefix('"')?
        .split_once('"')?
        .0;
    if t.len() != 24
        || !t.bytes().zip(b"0000-00-00T00:00:00.000Z").all(|(a, &b)| {
            if b == b'0' {
                a.is_ascii_digit()
            } else {
                a == b
            }
        })
    {
        return None;
    }
    let ms = crate::render::parse_iso(t)?;
    (iso(ms) == t).then(|| t.to_string())
}
fn gap_info(text: &str) -> (Option<String>, bool) {
    if let Some(rest) = text.strip_prefix(GAP) {
        if let Ok(Value::Array(a)) = serde_json::from_str(rest) {
            return (
                a.first().and_then(Value::as_str).map(str::to_owned),
                a.get(1).is_some_and(truth),
            );
        }
        return (None, true);
    }
    (leading_time(text), false)
}
fn lines(
    file: &mut File,
    start: u64,
    end: u64,
    mut visit: impl FnMut(&str, u64, bool) -> Res<()>,
) -> Res<()> {
    file.seek(SeekFrom::Start(start))?;
    let mut reader = BufReader::with_capacity(65536, file.take(end - start));
    let mut buf = Vec::new();
    let mut pos = start;
    loop {
        buf.clear();
        let n = reader.read_until(b'\n', &mut buf)?;
        if n == 0 {
            break;
        }
        pos += n as u64;
        let terminated = buf.last() == Some(&10);
        if terminated {
            buf.pop();
        }
        visit(&String::from_utf8_lossy(&buf), pos, terminated)?;
    }
    if pos != end {
        return Err("short read of state journal".into());
    }
    Ok(())
}
pub fn immediate<T>(db: &Connection, f: impl FnOnce() -> Res<T>) -> Res<T> {
    let tx = rusqlite::Transaction::new_unchecked(db, rusqlite::TransactionBehavior::Immediate)?;
    let result = f()?;
    tx.commit()?;
    Ok(result)
}
fn replay(
    db: &Connection,
    file: &mut File,
    from: u64,
    end: u64,
    stage: bool,
    projection: &dyn Projections,
) -> Res<()> {
    let mut batch: Vec<Value> = Vec::new();
    let mut bytes = from;
    let flush =
        |batch: &mut Vec<Value>, at: u64, gap: Option<(Option<String>, bool, bool)>| -> Res<()> {
            let save = || -> Res<()> {
                for line in batch.drain(..) {
                    apply(db, &line, projection)?;
                }
                if let Some((ts, unknown, invalid)) = gap {
                    let gen = if unknown {
                        None
                    } else {
                        meta(db)?["last_main"].as_str().map(str::to_owned)
                    };
                    let main = match &gen {
                        Some(g) => get(db, "main", g)?,
                        None => None,
                    };
                    let prompt = main.as_ref().and_then(|v| v["prompt_id"].as_str());
                    db.execute(
                        "INSERT INTO evidence_gaps VALUES(?,?,?,?)",
                        params![count(db)?, ts, gen, prompt],
                    )?;
                    if invalid {
                        db.execute("UPDATE meta SET invalid=invalid+1", [])?;
                    }
                }
                if stage {
                    db.execute("UPDATE import_progress SET offset=?", [at as i64])?;
                }
                Ok(())
            };
            if stage {
                immediate(db, save)
            } else {
                save()
            }
        };
    lines(file, from, end, |text, next, terminated| {
        if text.is_empty() {
            return Ok(());
        }
        let Ok(mut v) = serde_json::from_str::<Value>(text) else {
            let (ts, unknown) = gap_info(text);
            return flush(&mut batch, next, Some((ts, unknown, true)));
        };
        if !v["rec"].is_string() || !v["id"].is_string() {
            return Ok(());
        }
        let ts = v["ts"].as_str().map(str::to_owned);
        for k in ["ts", "state"] {
            if v[k].is_null() {
                v[k] = json!("");
            }
        }
        batch.push(v);
        if !terminated {
            flush(&mut batch, next, Some((ts, false, false)))?
        }
        if batch.len() >= 2000 || next - bytes >= 1 << 20 {
            flush(&mut batch, next, None)?;
            bytes = next;
        }
        Ok(())
    })?;
    flush(&mut batch, end, None)
}

#[derive(serde::Serialize, serde::Deserialize, Debug)]
pub struct ResultMark {
    pub count: i64,
    pub invalid: i64,
    pub mark: String,
    pub added: i64,
}
pub fn stats(db: &Connection, mark: String, added: i64) -> Res<ResultMark> {
    Ok(ResultMark {
        count: count(db)?,
        invalid: num(&meta(db)?["invalid"]),
        mark,
        added,
    })
}

pub fn import(db: &Connection, path: &Path, live: bool, p: &dyn Projections) -> Res<ResultMark> {
    if count(db)? != 0 {
        return Err("cannot import into a populated store".into());
    }
    let mut file = File::open(path)?;
    let m = file.metadata()?;
    let end = if live {
        complete(&file, m.len())?
    } else {
        m.len()
    };
    let mark = fingerprint(&file, &m, end, live.then_some(m.len()))?;
    immediate(db, || {
        db.execute_batch("CREATE TABLE import_progress(source TEXT PRIMARY KEY,identity TEXT NOT NULL,offset INTEGER NOT NULL)")?;
        db.execute(
            "INSERT INTO import_progress VALUES(?,?,0)",
            params![abs(path)?.to_string_lossy(), mark],
        )?;
        Ok(())
    })?;
    finish(db, &mut file, path, mark, 0, end, p)
}
pub fn resume(db: &Connection, path: &Path, p: &dyn Projections) -> Res<ResultMark> {
    if !db
        .prepare("SELECT 1 FROM sqlite_master WHERE name='import_progress'")?
        .exists([])?
    {
        return Err("interrupted legacy replay has committed data but no source fingerprint. Preserve snapshot and reconcile manually.".into());
    }
    let (mark, offset): (String, i64) = db
        .query_row(
            "SELECT identity,offset FROM import_progress WHERE source=?",
            [abs(path)?.to_string_lossy()],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .ok_or("wrong interrupted state migration source")?;
    let mut file = File::open(path)?;
    let (_, end, _) = check(&file, &mark)?;
    if !(0..=SAFE).contains(&offset) || offset as u64 > end {
        return Err("invalid interrupted replay offset".into());
    }
    finish(db, &mut file, path, mark, offset as u64, end, p)
}
fn finish(
    db: &Connection,
    file: &mut File,
    path: &Path,
    mark: String,
    offset: u64,
    end: u64,
    p: &dyn Projections,
) -> Res<ResultMark> {
    replay(db, file, offset, end, true, p)?;
    verify(path, &mark)?;
    immediate(db, || {
        db.execute(
            "INSERT INTO migration VALUES(?,?)",
            params![abs(path)?.to_string_lossy(), mark],
        )?;
        db.execute_batch("DROP TABLE import_progress")?;
        Ok(())
    })?;
    stats(db, mark, 0)
}
pub fn catch_up(db: &Connection, path: &Path, p: &dyn Projections) -> Res<ResultMark> {
    immediate(db, || {
        let mark = migration(db, path)?.ok_or("no pending import for this source path")?;
        let mut file = File::open(path)?;
        let (m, offset, live) = check(&file, &mark)?;
        if !live {
            return stats(db, mark, 0);
        }
        let before = count(db)?;
        let end = m.len();
        let final_mark = fingerprint(&file, &m, end, None)?;
        replay(db, &mut file, offset, end, false, p)?;
        verify(path, &mark)?;
        verify(path, &final_mark)?;
        db.execute(
            "UPDATE migration SET identity=? WHERE source=?",
            params![final_mark, abs(path)?.to_string_lossy()],
        )?;
        stats(db, final_mark, count(db)? - before)
    })
}
pub fn locate_legacy_gaps(db: &Connection, dir: &Path) -> Res<()> {
    let Some(mark) = db
        .query_row("SELECT identity FROM migration LIMIT 1", [], |r| {
            r.get::<_, String>(0)
        })
        .optional()?
    else {
        return Ok(());
    };
    for e in fs::read_dir(dir)? {
        let e = e?;
        let name = e.file_name();
        if !(name == "state.jsonl" || name.to_string_lossy().starts_with("state.jsonl.imported"))
            || !e.file_type()?.is_file()
        {
            continue;
        }
        let mut file = File::open(e.path())?;
        let Ok((_, end, _)) = check(&file, &mark) else {
            continue;
        };
        let mut prompts = HashMap::<String, Option<String>>::new();
        let mut gen: Option<String> = None;
        let mut seq = 0i64;
        lines(&mut file, 0, end, |text, _, terminated| {
            if text.is_empty() {
                return Ok(());
            }
            let (ts, unknown) = match serde_json::from_str::<Value>(text) {
                Err(_) => gap_info(text),
                Ok(line) => {
                    let (Some(rec), Some(id)) = (line["rec"].as_str(), line["id"].as_str()) else {
                        return Ok(());
                    };
                    seq += 1;
                    let serialized = catalog::delta(&line).to_string();
                    if !db.prepare_cached("SELECT 1 FROM transitions WHERE seq=?1 AND ts=?2 AND rec=?3 AND id=?4 AND state=?5 AND (fields=?6 OR fields=json_remove(?7,'$.ts','$.rec','$.id','$.state'))")?.exists(params![seq,s(&line["ts"]),rec,id,s(&line["state"]),serialized,text])?{return Err("retained history conflicts with the committed legacy transitions".into())}
                    if rec == "main" {
                        if !line["pid"].is_null() {
                            gen = Some(id.into());
                        }
                        if line.get("prompt_id").is_some() {
                            prompts
                                .insert(id.into(), line["prompt_id"].as_str().map(str::to_owned));
                        }
                    }
                    if terminated {
                        return Ok(());
                    }
                    (line["ts"].as_str().map(str::to_owned), false)
                }
            };
            let generation = gen.as_ref().filter(|_| !unknown);
            db.execute(
                "INSERT INTO evidence_gaps VALUES(?,?,?,?)",
                params![
                    seq,
                    ts,
                    generation,
                    generation
                        .and_then(|g| prompts.get(g))
                        .and_then(Option::as_ref)
                ],
            )?;
            Ok(())
        })?;
        verify(&e.path(), &mark)?;
        return Ok(());
    }
    db.execute("INSERT INTO evidence_gaps SELECT seq,NULL,NULL,NULL FROM transitions ORDER BY seq DESC LIMIT 1",[])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use catalog::{memory, Standalone};
    #[test]
    fn split_utf8_and_unterminated_main() {
        let t = Temp::new();
        let path = t.0.join("state.jsonl");
        let db = memory();
        let data="{\"rec\":\"event\",\"id\":\"a\"}\n{\"rec\":\"main\",\"id\":\"g\",\"pid\":3,\"prompt_id\":\"字\"}";
        let n = data.find('字').unwrap() + 1;
        fs::write(&path, &data.as_bytes()[..n]).unwrap();
        assert_eq!(import(&db, &path, true, &Standalone).unwrap().count, 1);
        OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap()
            .write_all(&data.as_bytes()[n..])
            .unwrap();
        assert_eq!(catch_up(&db, &path, &Standalone).unwrap().added, 1);
        assert_eq!(catch_up(&db, &path, &Standalone).unwrap().added, 0);
        assert_eq!(get(&db, "main", "g").unwrap().unwrap()["prompt_id"], "字");
        assert!(db
            .prepare("SELECT 1 FROM evidence_gaps WHERE after_seq=2 AND gen='g' AND prompt='字'")
            .unwrap()
            .exists([])
            .unwrap());
        let db = memory();
        assert_eq!(import(&db, &path, false, &Standalone).unwrap().invalid, 0);
        assert_eq!(count(&db).unwrap(), 2);
        assert!(db
            .prepare("SELECT 1 FROM evidence_gaps WHERE after_seq=2")
            .unwrap()
            .exists([])
            .unwrap());
    }
    #[test]
    fn changed_tail_and_bad_gap_timestamp() {
        let root = Temp::new();
        let p = root.0.join("state.jsonl");
        let db = memory();
        fs::write(&p, "{\"ts\":\"2026-01-01T00:00:00.000Z\"\npartial").unwrap();
        assert_eq!(import(&db, &p, true, &Standalone).unwrap().invalid, 1);
        fs::write(&p, "{\"ts\":\"2026-01-01T00:00:00.000Z\"\nCHANGED").unwrap();
        assert!(catch_up(&db, &p, &Standalone)
            .unwrap_err()
            .to_string()
            .contains("SHA-256"));
        assert_eq!(gap_info("!lanes-evidence-gap ?"), (None, true));
        assert!(leading_time("{\"ts\":\"2026-13-01T00:00:00.000Z\"").is_none());
    }
}
