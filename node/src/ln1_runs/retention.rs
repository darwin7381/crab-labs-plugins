//! A9. External per-agent catalogs keep independently gzipped members.
//! No SQLite reference to a new member is committed before it is synced.
use super::catalog::{self, row_object, Projections};
use super::*;
use rusqlite::{params, Connection};
use std::{collections::BTreeMap, os::unix::fs::FileExt};

mod gzip {
    use super::*;
    use std::ffi::{c_char, c_int, c_uint, c_ulong, c_void};
    // zlib's public z_stream ABI. Null allocator callbacks select zlib's defaults.
    #[repr(C)]
    struct Stream {
        next_in: *const u8,
        avail_in: c_uint,
        total_in: c_ulong,
        next_out: *mut u8,
        avail_out: c_uint,
        total_out: c_ulong,
        msg: *const c_char,
        state: *mut c_void,
        zalloc: Option<unsafe extern "C" fn(*mut c_void, c_uint, c_uint) -> *mut c_void>,
        zfree: Option<unsafe extern "C" fn(*mut c_void, *mut c_void)>,
        opaque: *mut c_void,
        data_type: c_int,
        adler: c_ulong,
        reserved: c_ulong,
    }
    #[link(name = "z")]
    unsafe extern "C" {
        fn zlibVersion() -> *const c_char;
        fn deflateInit2_(
            z: *mut Stream,
            level: c_int,
            method: c_int,
            window: c_int,
            mem: c_int,
            strategy: c_int,
            v: *const c_char,
            size: c_int,
        ) -> c_int;
        fn deflate(z: *mut Stream, flush: c_int) -> c_int;
        fn deflateEnd(z: *mut Stream) -> c_int;
        fn inflateInit2_(z: *mut Stream, window: c_int, v: *const c_char, size: c_int) -> c_int;
        fn inflate(z: *mut Stream, flush: c_int) -> c_int;
        fn inflateEnd(z: *mut Stream) -> c_int;
    }
    pub fn transform(input: &[u8], compress: bool) -> Res<Vec<u8>> {
        let len = input.len().try_into()?;
        let mut out = Vec::new();
        let mut buf = [0; 32768];
        // z_stream remains at the same address until *End. Input and output
        // buffers are live through each call and have the advertised lengths.
        unsafe {
            let mut z: Stream = std::mem::zeroed();
            z.next_in = input.as_ptr();
            z.avail_in = len;
            let size = std::mem::size_of::<Stream>() as c_int;
            let status = if compress {
                deflateInit2_(&mut z, -1, 8, 31, 8, 0, zlibVersion(), size)
            } else {
                inflateInit2_(&mut z, 31, zlibVersion(), size)
            };
            if status != 0 {
                return Err("gzip initialization failed".into());
            }
            let result = loop {
                z.next_out = buf.as_mut_ptr();
                z.avail_out = buf.len() as _;
                let rc = if compress {
                    deflate(&mut z, 4)
                } else {
                    inflate(&mut z, 0)
                };
                out.extend_from_slice(&buf[..buf.len() - z.avail_out as usize]);
                if rc != 0 {
                    break rc;
                }
            };
            if compress {
                deflateEnd(&mut z);
            } else {
                inflateEnd(&mut z);
            }
            if result != 1 || z.avail_in != 0 {
                return Err("invalid gzip member".into());
            }
        }
        Ok(out)
    }
}

pub fn db_id(db: &Connection) -> Res<String> {
    let id: String = db.query_row(
        "SELECT uuid FROM state_identity WHERE singleton=1",
        [],
        |r| r.get(0),
    )?;
    if id.len() != 32
        || !id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return Err("invalid state.db identity".into());
    }
    Ok(id)
}
pub fn is_snapshot(n: &str) -> bool {
    n.rsplit_once(".import-").is_some_and(|(_, id)| {
        id.len() == 36
            && id
                .bytes()
                .all(|b| b == b'-' || (b.is_ascii_hexdigit() && !b.is_ascii_uppercase()))
    })
}
pub fn dir(path: &Path) -> PathBuf {
    let n = path.to_string_lossy();
    if n.ends_with(".pending") || is_snapshot(&n) {
        suffixed(path, ".archive")
    } else {
        path.parent().unwrap_or(Path::new(".")).join("archive")
    }
}
pub fn month_ok(m: &str) -> bool {
    m.len() == 7
        && m.bytes().enumerate().all(|(i, c)| {
            if i == 4 {
                c == b'-'
            } else {
                c.is_ascii_digit()
            }
        })
}
fn path(db: &Connection, m: &str) -> Res<PathBuf> {
    if !month_ok(m) {
        return Err("invalid archive month".into());
    }
    Ok(dir(Path::new(db.path().ok_or("missing archive")?))
        .join(format!("transitions-{m}.jsonl.gz")))
}
fn binding(db: &Connection, m: &str) -> Res<Vec<u8>> {
    let mut v = vec![59, 0, 76, 83, 55, 0];
    let id = db_id(db)?;
    for i in (0..32).step_by(2) {
        v.push(u8::from_str_radix(&id[i..i + 2], 16)?)
    }
    v.extend_from_slice(m.as_bytes());
    Ok(v)
}
fn verify_first(db: &Connection, m: &str, file: &File, size: u64) -> Res<()> {
    let key = binding(db, m)?;
    let mut buf = vec![0; (size as usize).min(10 + key.len())];
    file.read_exact_at(&mut buf, 0)?;
    if !buf.starts_with(&[31, 139, 8, 4][..buf.len().min(4)])
        || !key.starts_with(buf.get(10..).unwrap_or_default())
    {
        return Err(format!("state archive unrecognized uncommitted member for {m}").into());
    }
    Ok(())
}
fn encode(db: &Connection, m: &str, entries: &[Value]) -> Res<(Vec<u8>, String)> {
    let mut body = Vec::new();
    for e in entries {
        serde_json::to_writer(&mut body, e)?;
        body.push(b'\n');
    }
    let mut bytes = gzip::transform(&body, true)?;
    if bytes[3] != 0 {
        return Err("unexpected gzip flags".into());
    }
    bytes[3] = 4;
    let digest = replay::hash(&bytes);
    let mut extra = binding(db, m)?;
    extra.extend(digest);
    bytes.splice(10..10, extra);
    Ok((bytes, replay::hex(&digest)))
}
fn verified(db: &Connection, b: &Value) -> Res<Vec<u8>> {
    let m = s(&b["month"]);
    let verify = || -> Res<Vec<u8>> {
        let p = path(db, m)?;
        let file = File::open(p)?;
        let start = u64::try_from(num(&b["start"]))?;
        let size = usize::try_from(num(&b["bytes"]))?;
        if size < 71 || size as u64 > file.metadata()?.len().saturating_sub(start) {
            return Err("short read".into());
        }
        let mut data = vec![0; size];
        file.read_exact_at(&mut data, start)?;
        let digest = replay::hash(&[&data[..10], &data[71..]].concat());
        if data[3] != 4
            || data[10..39] != binding(db, m)?
            || data[39..71] != digest
            || replay::hex(&digest) != b["sha256"]
        {
            return Err("identity or checksum mismatch".into());
        }
        Ok(data)
    };
    verify().map_err(|_| {
        format!(
            "state archive missing or invalid block {} for {m}",
            b["block"]
        )
        .into()
    })
}
pub fn read_block(db: &Connection, id: i64) -> Res<Vec<Value>> {
    let b = db.query_row("SELECT * FROM blocks WHERE block=?", [id], row_object)?;
    let bytes = verified(db, &b)?;
    let parse = || -> Res<Vec<Value>> {
        let plain = gzip::transform(&bytes, false)?;
        Ok(std::str::from_utf8(&plain)?
            .trim_end()
            .split('\n')
            .map(serde_json::from_str)
            .collect::<Result<_, _>>()?)
    };
    parse().map_err(|_| format!("state archive cannot decode block {id}").into())
}
pub fn check_archive(db: &Connection) -> Res<()> {
    let mut files = db.prepare("SELECT month,end FROM archive_files")?;
    let mut rows = files.query([])?;
    while let Some(r) = rows.next()? {
        let m: String = r.get(0)?;
        let end: u64 = r.get::<_, i64>(1)?.try_into()?;
        let file = path(db, &m)?;
        if end > 0 && file.metadata().map_or(true, |s| s.len() < end) {
            return Err(format!("missing or truncated state archive for {m}").into());
        }
        if end == 0 && file.exists() {
            verify_first(db, &m, &File::open(&file)?, file.metadata()?.len())?
        }
        let mut offset = 0;
        for b in db
            .prepare("SELECT * FROM blocks WHERE month=? ORDER BY start")?
            .query_map([&m], row_object)?
        {
            let b = b?;
            if num(&b["start"]) != offset {
                return Err(format!("non-contiguous state archive for {m}").into());
            }
            verified(db, &b)?;
            offset += num(&b["bytes"]);
        }
        if offset as u64 != end {
            return Err(format!("incomplete state archive catalog for {m}").into());
        }
    }
    Ok(())
}
fn index(db: &Connection, block: i64, c: &Value) -> Res<()> {
    let key = |k: &str, v: &str| -> Res<()> {
        db.prepare_cached("INSERT OR IGNORE INTO block_keys VALUES(?,?,?)")?
            .execute(params![k, v, block])?;
        Ok(())
    };
    key(s(&c["rec"]), s(&c["id"]))?;
    if c["rec"] == "main" && !c["pid"].is_null() {
        key("registration", "")?
    }
    if c["rec"] == "msg" {
        if let Some(g) = c["gen"].as_str() {
            key("gen", g)?
        }
        if let Some(p) = c["prompt_id"].as_str() {
            key("prompt", p)?
        }
    }
    if matches!(s(&c["rec"]), "msg" | "run") {
        for id in catalog::message_refs(c) {
            key("message", &id)?
        }
    }
    Ok(())
}
fn append(db: &Connection, m: &str, entries: &[Value], projection: &dyn Projections) -> Res<()> {
    let p = path(db, m)?;
    let parent = p.parent().unwrap();
    mkdir(parent)?;
    let start: u64 = db
        .query_row("SELECT end FROM archive_files WHERE month=?", [m], |r| {
            r.get::<_, i64>(0)
        })?
        .try_into()?;
    let (bytes, sha) = encode(db, m, entries)?;
    if start > 0 {
        if !p.exists() {
            return Err("state archive missing archive".into());
        }
        let last = db.query_row(
            "SELECT * FROM blocks WHERE month=? ORDER BY start DESC LIMIT 1",
            [m],
            row_object,
        )?;
        if num(&last["start"]) + num(&last["bytes"]) != start as i64 {
            return Err("state archive invalid archive boundary".into());
        }
        verified(db, &last)?;
    }
    let mut f = OpenOptions::new()
        .append(true)
        .read(true)
        .create(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(&p)?;
    let len = f.metadata()?.len();
    if len < start {
        return Err("state archive truncated archive".into());
    }
    if len > start {
        if start == 0 {
            verify_first(db, m, &f, len)?
        }
        f.set_len(start)?
    }
    f.write_all(&bytes)?;
    f.sync_all()?;
    drop(f);
    if start == 0 {
        File::open(parent)?.sync_all()?;
        File::open(parent.parent().unwrap())?.sync_all()?;
    }
    db.execute(
        "UPDATE archive_files SET end=? WHERE month=?",
        params![start as i64 + bytes.len() as i64, m],
    )?;
    let mut seqs = entries.iter().filter_map(|e| e["seq"].as_i64());
    let first = seqs.next();
    let last = seqs.next_back().or(first);
    db.execute(
        "INSERT INTO blocks(month,start,bytes,first_seq,last_seq,sha256) VALUES(?,?,?,?,?,?)",
        params![m, start as i64, bytes.len() as i64, first, last, sha],
    )?;
    let block = db.last_insert_rowid();
    for entry in entries {
        if let Some(seq) = entry["seq"].as_i64() {
            let c = &entry["change"];
            projection.archive_evidence(db, seq, c)?;
            index(db, block, c)?;
            db.execute("DELETE FROM message_refs WHERE seq=?", [seq])?;
            db.execute("DELETE FROM transitions WHERE seq=?", [seq])?;
        } else {
            let n = num(or(&entry["ordinal"], &entry["row"]["n"]));
            db.execute(
                &format!(
                    "INSERT INTO archived SELECT {},? FROM rows WHERE n=?",
                    catalog::HEADERS
                ),
                params![block, n],
            )?;
            db.execute("DELETE FROM rows WHERE n=?", [n])?;
        }
    }
    Ok(())
}
#[derive(Default)]
pub struct Batch {
    pub rows: usize,
    pub transitions: usize,
}
impl Batch {
    pub fn progress(&self) -> bool {
        self.rows + self.transitions > 0
    }
}
pub fn expire(db: &Connection, now: i64, days: f64, projection: &dyn Projections) -> Res<Batch> {
    if !days.is_finite() || days <= 0. {
        return Err("invalid state retention".into());
    }
    let cutoff = now as f64 - days * 86_400_000.;
    let mut groups = BTreeMap::<String, Vec<Value>>::new();
    let mut batch = Batch::default();
    for (terminal, sql) in [
        (
            false,
            "SELECT * FROM transitions WHERE ms<? ORDER BY ms,seq LIMIT 256",
        ),
        (
            true,
            "SELECT * FROM rows WHERE terminal=1 AND ms<? ORDER BY ms,n LIMIT 256",
        ),
    ] {
        let mut bytes = 0;
        for r in db.prepare(sql)?.query_map([cutoff], row_object)? {
            let r = r?;
            let entry = if terminal {
                batch.rows += 1;
                let row = catalog::decode(db, &r)?;
                if row["n"] == r["n"] {
                    json!({"row":row})
                } else {
                    json!({"row":row,"ordinal":r["n"]})
                }
            } else {
                batch.transitions += 1;
                json!({"seq":r["seq"],"change":catalog::transition(&r)?})
            };
            groups
                .entry(iso(num(&r["ms"]))[..7].into())
                .or_default()
                .push(entry);
            bytes += s(&r["fields"]).len();
            if bytes >= 1 << 20 {
                break;
            }
        }
    }
    if groups.is_empty() {
        return Ok(batch);
    }
    for m in groups.keys() {
        if db
            .prepare("SELECT 1 FROM archive_files WHERE month=?")?
            .exists([m])?
        {
            continue;
        }
        if path(db, m)?.exists() {
            return Err("state archive archive has no matching state catalog".into());
        }
        db.execute("INSERT INTO archive_files VALUES(?,0)", [m])?;
    }
    replay::immediate(db, || {
        for (m, entries) in &mut groups {
            entries.sort_by_key(|e| e["seq"].as_i64().unwrap_or(i64::MAX));
            append(db, m, entries, projection)?;
        }
        Ok(batch)
    })
}
/// Return the delay to arm on the journal owner's own timer.
pub fn expire_state(
    db: &Connection,
    now: i64,
    days: f64,
    p: &dyn Projections,
    current: bool,
    stopping: bool,
    failed: bool,
) -> Option<Duration> {
    if !current || stopping || failed {
        return None;
    }
    match expire(db, now, days, p) {
        Ok(b) => b.progress().then(|| Duration::from_millis(25)),
        Err(e) => {
            tracing::error!("lanes: state archive failed: {e}");
            None
        }
    }
}

pub fn history(db: &Connection, mut emit: impl FnMut(i64, Value) -> Res<()>) -> Res<()> {
    let mut stmt = db.prepare("SELECT * FROM transitions ORDER BY seq")?;
    let mut hot = stmt.query_map([], row_object)?.peekable();
    let mut pending = BTreeMap::<i64, Value>::new();
    let mut blocks = db.prepare(
        "SELECT first_seq,block FROM blocks WHERE first_seq IS NOT NULL ORDER BY first_seq",
    )?;
    let mut rows = blocks.query([])?;
    loop {
        let next = rows.next()?;
        let boundary = next
            .map(|r| r.get::<_, i64>(0))
            .transpose()?
            .unwrap_or(i64::MAX);
        loop {
            let live = match hot.peek() {
                Some(Ok(v)) => num(&v["seq"]),
                Some(Err(_)) => return Err(hot.next().unwrap().unwrap_err().into()),
                None => i64::MAX,
            };
            let cold = pending.first_key_value().map_or(i64::MAX, |(&k, _)| k);
            if live.min(cold) >= boundary {
                break;
            }
            if cold < live {
                emit(cold, pending.pop_first().unwrap().1)?
            } else {
                emit(live, catalog::transition(&hot.next().unwrap()?)?)?
            }
        }
        let Some(b) = next else { break };
        for mut entry in read_block(db, b.get(1)?)? {
            if let Some(n) = entry["seq"].as_i64() {
                if pending.insert(n, entry["change"].take()).is_some() {
                    return Err("non-contiguous transition sequence".into());
                }
            }
        }
    }
    Ok(())
}
