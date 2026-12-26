//! The shared lanes archive is a concatenation of independent gzip members.
//! Bind each member to the installation and month using the LS extra field.
use super::*;
use std::collections::BTreeMap;

#[link(name = "z")]
extern "C" {
    fn compressBound(n: libc::c_ulong) -> libc::c_ulong;
    fn compress(out: *mut u8, len: *mut libc::c_ulong, input: *const u8, n: libc::c_ulong) -> i32;
    fn crc32_z(crc: libc::c_ulong, buf: *const u8, len: usize) -> libc::c_ulong;
}
#[cfg(not(target_os = "macos"))]
#[link(name = "crypto")]
extern "C" {
    fn SHA256(data: *const u8, n: usize, out: *mut u8) -> *mut u8;
}
#[cfg(target_os = "macos")]
extern "C" {
    fn CC_SHA256(data: *const u8, n: u32, out: *mut u8) -> *mut u8;
}
fn hash(buf: &[u8]) -> [u8; 32] {
    let mut out = [0; 32];
    // Both one-shot APIs read exactly buf.len() bytes and write 32.
    #[cfg(not(target_os = "macos"))]
    unsafe {
        SHA256(buf.as_ptr(), buf.len(), out.as_mut_ptr());
    }
    #[cfg(target_os = "macos")]
    unsafe {
        CC_SHA256(
            buf.as_ptr(),
            buf.len().try_into().expect("archive member too large"),
            out.as_mut_ptr(),
        );
    }
    out
}
fn hex(buf: &[u8]) -> String {
    buf.iter().map(|x| format!("{x:02x}")).collect()
}
fn crc(buf: &[u8]) -> u32 {
    unsafe { crc32_z(0, buf.as_ptr(), buf.len()) as u32 }
}
fn bind(db: &Connection, month: &str) -> Res<Vec<u8>> {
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
    let mut data = vec![59, 0, 76, 83, 55, 0];
    for i in (0..32).step_by(2) {
        data.push(u8::from_str_radix(&id[i..i + 2], 16)?);
    }
    data.extend_from_slice(month.as_bytes());
    Ok(data)
}
fn path(db: &Connection, month: &str) -> Res<PathBuf> {
    if month.len() != 7
        || !month.bytes().enumerate().all(|(i, b)| {
            if i == 4 {
                b == b'-'
            } else {
                b.is_ascii_digit()
            }
        })
    {
        return Err("invalid archive month".into());
    }
    let p = Path::new(db.path().ok_or("missing archive path")?);
    Ok(p.parent()
        .ok_or("missing archive directory")?
        .join(format!("archive/transitions-{month}.jsonl.gz")))
}
fn encode(db: &Connection, month: &str, entries: &[V]) -> Res<(Vec<u8>, String)> {
    let mut raw = vec![];
    for e in entries {
        serde_json::to_writer(&mut raw, e)?;
        raw.push(b'\n')
    }
    // zlib wraps the same deflate stream with a two-byte header and Adler trailer.
    let mut size = unsafe { compressBound(raw.len() as _) };
    let mut compressed = vec![0; size as usize];
    if unsafe {
        compress(
            compressed.as_mut_ptr(),
            &mut size,
            raw.as_ptr(),
            raw.len() as _,
        )
    } != 0
    {
        return Err("gzip compression failed".into());
    }
    let mut data = vec![31, 139, 8, 4, 0, 0, 0, 0, 0, 3];
    data.extend_from_slice(&compressed[2..size as usize - 4]);
    data.extend_from_slice(&crc(&raw).to_le_bytes());
    data.extend_from_slice(&u32::try_from(raw.len())?.to_le_bytes());
    let digest = hash(&data);
    let mut extra = bind(db, month)?;
    extra.extend_from_slice(&digest);
    data.splice(10..10, extra);
    Ok((data, hex(&digest)))
}
fn decode(data: &[u8]) -> Res<Vec<u8>> {
    let size = u32::from_le_bytes(data[data.len() - 4..].try_into()?) as usize;
    let check = u32::from_le_bytes(data[data.len() - 8..data.len() - 4].try_into()?);
    // gzip lacks the zlib checksum. Recover the raw stream with inflate in
    // gzip mode, which also verifies the CRC and uncompressed length.
    let mut raw = Vec::<u8>::new();
    raw.try_reserve_exact(size + 1)?;
    raw.resize(size + 1, 0);
    let mut stream: ZStream = unsafe { std::mem::zeroed() };
    stream.input = data.as_ptr();
    stream.avail_in = data.len().try_into()?;
    stream.output = raw.as_mut_ptr();
    stream.avail_out = raw.len().try_into()?;
    // The pointers refer to stable allocations, held until inflateEnd.
    unsafe {
        if inflateInit2_(
            &mut stream,
            31,
            zlibVersion(),
            std::mem::size_of::<ZStream>() as i32,
        ) != 0
        {
            return Err("gzip initialization failed".into());
        }
        let status = inflate(&mut stream, 4);
        inflateEnd(&mut stream);
        if status != 1 || stream.total_out as usize != size {
            return Err("cannot decode block".into());
        }
    }
    raw.truncate(size);
    if crc(&raw) != check {
        return Err("archive CRC mismatch".into());
    }
    Ok(raw)
}
// z_stream, as defined by zlib.h. Null callbacks select zlib's allocator.
#[repr(C)]
struct ZStream {
    input: *const u8,
    avail_in: u32,
    total_in: libc::c_ulong,
    output: *mut u8,
    avail_out: u32,
    total_out: libc::c_ulong,
    msg: *mut libc::c_char,
    state: *mut libc::c_void,
    alloc: *mut libc::c_void,
    free: *mut libc::c_void,
    opaque: *mut libc::c_void,
    data_type: i32,
    adler: libc::c_ulong,
    reserved: libc::c_ulong,
}
#[link(name = "z")]
extern "C" {
    fn zlibVersion() -> *const libc::c_char;
    fn inflateInit2_(s: *mut ZStream, bits: i32, version: *const libc::c_char, size: i32) -> i32;
    fn inflate(s: *mut ZStream, flush: i32) -> i32;
    fn inflateEnd(s: *mut ZStream) -> i32;
}
fn verified(db: &Connection, id: i64) -> Res<Vec<u8>> {
    let (month, start, size, digest): (String, i64, i64, String) = db.query_row(
        "SELECT month,start,bytes,sha256 FROM blocks WHERE block=?",
        [id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    )?;
    let (start, size) = (u64::try_from(start)?, usize::try_from(size)?);
    let f = File::open(path(db, &month)?)?;
    if size < 79
        || start
            .checked_add(size as u64)
            .is_none_or(|n| n > f.metadata().map(|m| m.len()).unwrap_or(0))
    {
        return Err("state archive short read".into());
    }
    let mut data = vec![0; size];
    f.read_exact_at(&mut data, start)?;
    let h = hash(&[&data[..10], &data[71..]].concat());
    if data[3] != 4 || digest != hex(&h) || data[10..39] != bind(db, &month)? || data[39..71] != h {
        return Err(format!("state archive missing or invalid block {id} for {month}").into());
    }
    Ok(data)
}
pub fn block(db: &Connection, id: i64) -> Res<Vec<V>> {
    let raw = decode(&verified(db, id)?)?;
    raw.split(|x| *x == b'\n')
        .filter(|v| !v.is_empty())
        .map(|v| Ok(serde_json::from_slice(v)?))
        .collect()
}
pub fn ordinal(e: &V) -> i64 {
    number(e.get("ordinal").unwrap_or(&e["row"]["n"]))
}
pub fn archived(db: &Connection, id: i64, n: i64, rec: &str, key: &str) -> Res<V> {
    block(db, id)?
        .into_iter()
        .find(|e| ordinal(e) == n && e["row"]["id"] == key && e["row"]["rec"] == rec)
        .map(|mut e| e["row"].take())
        .ok_or_else(|| "state archive row does not match catalog".into())
}
fn first(db: &Connection, month: &str, file: &File) -> Res<()> {
    let mut buf = vec![0; file.metadata()?.len().min(39) as usize];
    file.read_exact_at(&mut buf, 0)?;
    if ![31, 139, 8, 4].starts_with(&buf[..4.min(buf.len())])
        || !bind(db, month)?.starts_with(buf.get(10..).unwrap_or_default())
    {
        return Err(format!("state archive unrecognized uncommitted member for {month}").into());
    }
    Ok(())
}
fn retire(path: &Path) -> Res<()> {
    let m = match path.symlink_metadata() {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.into()),
    };
    if !m.is_file() {
        return Err("cannot retire non-file state input or index".into());
    }
    let mut dest = format!("{}.imported", path.display());
    if Path::new(&dest).exists() {
        dest.push_str(&format!(".{}", uuid()))
    }
    fs::rename(path, dest)?;
    Ok(())
}
pub fn finish_import(db: &Connection, p: &Path) -> Res<()> {
    let mut q = db.prepare("SELECT month,end FROM archive_files")?;
    for m in q.query_map([], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? as u64))
    })? {
        let (month, end) = m?;
        let file = path(db, &month)?;
        if end > 0 && (!file.exists() || file.metadata()?.len() < end) {
            return Err(format!("missing or truncated state archive for {month}").into());
        }
        if end == 0 && file.exists() {
            first(db, &month, &File::open(file)?)?
        }
        let mut off = 0;
        let mut q = db.prepare("SELECT block,start FROM blocks WHERE month=? ORDER BY start")?;
        for row in q.query_map([&month], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)? as u64))
        })? {
            let (id, start) = row?;
            if start != off {
                return Err(format!("non-contiguous state archive for {month}").into());
            }
            off += verified(db, id)?.len() as u64;
        }
        if off != end {
            return Err(format!("incomplete state archive catalog for {month}").into());
        }
    }
    let input = p.with_extension("jsonl");
    if p.extension().is_some_and(|e| e == "db") && input.exists() {
        if !input.symlink_metadata()?.is_file() {
            return Err("expected a regular state journal".into());
        }
        let mark: Option<String> = db
            .query_row(
                "SELECT identity FROM migration WHERE source=?",
                [std::path::absolute(&input)?.to_string_lossy()],
                |r| r.get(0),
            )
            .optional()?;
        let f = File::open(&input)?;
        let m = f.metadata()?;
        let time = m.mtime() as i128 * 1_000_000_000 + m.mtime_nsec() as i128;
        let mut tail = vec![0; m.len().min(65536) as usize];
        let offset = m.len() - tail.len() as u64;
        f.read_exact_at(&mut tail, offset)?;
        let base = format!("{}:{}:{}", m.dev(), m.ino(), m.len());
        if !mark.is_some_and(|v| {
            v == format!("{base}:{}", time as f64 / 1e6)
                || v == format!("{base}:{time}:{}", hex(&hash(&tail)))
        }) {
            return Err("both state.db and state.jsonl exist. Preserve both, reconcile downgrade writes and re-import before restarting lanes.".into());
        }
        retire(&input)?;
    }
    Ok(())
}
pub fn retire_indexes(dir: &Path) -> Res<()> {
    for name in [
        "journal-index.sqlite",
        "journal-index.v2.sqlite",
        "lanes-archive-index.sqlite",
        "state.jsonl.peer.sqlite",
    ] {
        for suffix in ["-wal", "-shm", "-journal", ""] {
            retire(&dir.join(format!("{name}{suffix}")))?
        }
    }
    Ok(())
}
pub(super) fn call_fields(rec: &str) -> &'static [&'static str] {
    match rec {
        "main" => &["state", "prompt_id", "peer_claims"],
        "msg" => &["gen", "prompt_id", "event", "onsen_items"],
        "event" => &["from", "btcc_msg_id", "no_reply", "onsen_items"],
        _ => &[],
    }
}
pub(super) fn call_value(k: &str, v: &V) -> V {
    if k == "onsen_items" && v.is_array() {
        V::Array(
            list(v)
                .iter()
                .filter(|x| x["kind"] == "call")
                .map(|x| {
                    let mut item = json!({"kind":"call"});
                    if let Some(id) = x.get("onsen_item_id") {
                        item["onsen_item_id"] = id.clone()
                    }
                    item
                })
                .collect(),
        )
    } else {
        v.clone()
    }
}
pub fn evidence(db: &Connection, seq: i64, c: &V) -> Res<()> {
    let rec = s(&c["rec"]);
    let mut d = json!({});
    if rec == "main" && !c["pid"].is_null() {
        d["pid"] = c["pid"].clone()
    }
    for &k in call_fields(rec) {
        if k != "state" {
            if let Some(v) = c.get(k) {
                d[k] = call_value(k, v)
            }
        }
    }
    if rec != "main" && d == json!({}) {
        return Ok(());
    }
    db.execute(
        "INSERT OR REPLACE INTO archive_evidence VALUES(?,?,?,?,?,?,?,?)",
        params![
            seq,
            s(&c["ts"]),
            rec,
            s(&c["id"]),
            s(&c["state"]),
            d.to_string(),
            (!d["pid"].is_null()).then_some(1),
            d["gen"].as_str()
        ],
    )?;
    Ok(())
}
fn append(db: &Connection, month: &str, entries: &[V]) -> Res<()> {
    let p = path(db, month)?;
    dir(p.parent().unwrap())?;
    let start: u64 = db.query_row(
        "SELECT end FROM archive_files WHERE month=?",
        [month],
        |r| r.get::<_, i64>(0).map(|n| n as u64),
    )?;
    let (data, digest) = encode(db, month, entries)?;
    if start > 0 {
        let id = db.query_row(
            "SELECT block FROM blocks WHERE month=? AND start+bytes=? ORDER BY start DESC LIMIT 1",
            params![month, start as i64],
            |r| r.get(0),
        )?;
        verified(db, id)?;
    }
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .read(true)
        .mode(0o600)
        .open(&p)?;
    let size = file.metadata()?.len();
    if size < start {
        return Err("state archive truncated archive".into());
    }
    if size > start {
        if start == 0 {
            first(db, month, &file)?
        }
        file.set_len(start)?
    }
    file.write_all(&data)?;
    file.sync_all()?;
    if start == 0 {
        for folder in p.ancestors().skip(1).take(2) {
            File::open(folder)?.sync_all()?
        }
    }
    db.execute(
        "UPDATE archive_files SET end=? WHERE month=?",
        params![start as i64 + data.len() as i64, month],
    )?;
    let seqs = entries
        .iter()
        .filter_map(|e| e["seq"].as_i64())
        .collect::<Vec<_>>();
    db.execute(
        "INSERT INTO blocks(month,start,bytes,first_seq,last_seq,sha256) VALUES(?,?,?,?,?,?)",
        params![
            month,
            start as i64,
            data.len() as i64,
            seqs.first(),
            seqs.last(),
            digest
        ],
    )?;
    let id = db.last_insert_rowid();
    for e in entries {
        if e["row"].is_object() {
            let n = ordinal(e);
            db.execute("INSERT INTO archived SELECT n,rec,id,state,created,version,ts,terminal,lane,event,session_id,prompt,thread,ms,run_ts,run_id,? FROM rows WHERE n=?",params![id,n])?;
            db.execute("DELETE FROM rows WHERE n=?", [n])?;
            continue;
        }
        let seq = number(&e["seq"]);
        let c = &e["change"];
        evidence(db, seq, c)?;
        let key = |kind: &str, value: &str| -> Res<()> {
            db.execute(
                "INSERT OR IGNORE INTO block_keys VALUES(?,?,?)",
                params![kind, value, id],
            )?;
            Ok(())
        };
        let rec = s(&c["rec"]);
        key(rec, s(&c["id"]))?;
        if rec == "main" && !c["pid"].is_null() {
            key("registration", "")?
        }
        if rec == "msg" {
            for (k, f) in [("gen", "gen"), ("prompt", "prompt_id")] {
                if let Some(v) = c[f].as_str() {
                    key(k, v)?
                }
            }
        }
        if matches!(rec, "msg" | "run") {
            for r in projections::message_refs(c) {
                key("message", &r)?
            }
        }
        db.execute("DELETE FROM message_refs WHERE seq=?", [seq])?;
        db.execute("DELETE FROM transitions WHERE seq=?", [seq])?;
    }
    Ok(())
}
pub fn expire(db: &mut Connection, now: i64, days: f64, limit: usize) -> Res<(usize, usize)> {
    if !days.is_finite() || days <= 0. || limit == 0 || limit > 9007199254740991 {
        return Err("invalid state retention".into());
    }
    let cutoff = now as f64 - days * 86_400_000.;
    let mut groups = BTreeMap::<String, Vec<V>>::new();
    let mut counts = [0, 0];
    for (i,sql) in ["SELECT seq,ts,rec,id,state,fields,ms FROM transitions WHERE ms<? ORDER BY ms,seq LIMIT ?","SELECT n,ts,rec,id,state,fields,ms FROM rows WHERE terminal=1 AND ms<? ORDER BY ms,n LIMIT ?"].into_iter().enumerate(){
        let mut q=db.prepare(sql)?;let mut rows=q.query(params![cutoff,limit as i64])?;let mut bytes=0;
        while let Some(r)=rows.next()?{
            let n:i64=r.get(0)?;let rec:String=r.get(2)?;let id:String=r.get(3)?;let fields:String=r.get(5)?;
            let e=if i==0{
                let mut c:V=serde_json::from_str(&fields)?;extend(&mut c,&json!({"ts":r.get::<_,String>(1)?,"rec":rec,"id":id,"state":r.get::<_,String>(4)?}));json!({"seq":n,"change":c})
            }else{
                let row=journal::lookup(db,&rec,&id)?.ok_or("missing row")?.1;
                let mut entry=json!({"row":row});if row["n"]!=n{entry["ordinal"]=json!(n)}entry
            };
            groups.entry(iso(r.get(6)?)[..7].to_owned()).or_default().push(e);counts[i]+=1;bytes+=fields.len();if bytes>=1024*1024{break}
        }
    }
    if groups.is_empty() {
        return Ok((0, 0));
    }
    for month in groups.keys() {
        if !db
            .prepare("SELECT 1 FROM archive_files WHERE month=?")?
            .exists([month])?
        {
            if path(db, month)?.exists() {
                return Err("state archive archive has no matching state catalog".into());
            }
            db.execute("INSERT INTO archive_files VALUES(?,0)", [month])?;
        }
    }
    let tx = db.transaction_with_behavior(Immediate)?;
    for (month, mut group) in groups {
        group.sort_by_key(|e| e["seq"].as_i64().unwrap_or(i64::MAX));
        append(&tx, &month, &group)?;
    }
    tx.commit()?;
    Ok((counts[0], counts[1]))
}

impl journal::Journal {
    pub fn history(&self) -> Res<Vec<(i64, V)>> {
        let db = &self.db;
        let mut out = vec![];
        let mut q =
            db.prepare("SELECT block FROM blocks WHERE first_seq IS NOT NULL ORDER BY first_seq")?;
        for id in q.query_map([], |r| r.get(0))? {
            for mut e in block(db, id?)? {
                if let Some(seq) = e["seq"].as_i64() {
                    out.push((seq, e["change"].take()))
                }
            }
        }
        let mut q =
            db.prepare("SELECT seq,ts,rec,id,state,fields FROM transitions ORDER BY seq")?;
        let mut rows = q.query([])?;
        while let Some(r) = rows.next()? {
            let mut fields: V = serde_json::from_str(&r.get::<_, String>(5)?)?;
            for (i, k) in ["ts", "rec", "id", "state"].into_iter().enumerate() {
                fields[k] = json!(r.get::<_, String>(i + 1)?)
            }
            out.push((r.get(0)?, fields));
        }
        out.sort_by_key(|(seq, _)| *seq);
        Ok(out)
    }
}
#[test]
fn retention_merges_months_in_commit_order() -> Res<()> {
    let p = temp();
    let mut j = journal::Journal::test(&p.join("state.db"))?;
    let day = 86_400_000;
    for (i, t) in [31 * day, day, 60 * day, 0].into_iter().enumerate() {
        j.write(
            t,
            "msg",
            &i.to_string(),
            if i == 2 { "queued" } else { "done" },
            json!({}),
            &[],
        )?;
    }
    assert_eq!(j.expire(62 * day, 1., 256)?, (4, 3));
    j.write(63 * day, "msg", "1", "queued", json!({}), &[])?;
    assert_eq!(
        j.history()?
            .iter()
            .map(|(_, c)| string(&c["id"]))
            .collect::<Vec<_>>(),
        ["0", "1", "2", "3", "1"]
    );
    assert_eq!(j.pending("msg").len(), 2);
    drop(j);
    fs::remove_dir_all(p)?;
    Ok(())
}
