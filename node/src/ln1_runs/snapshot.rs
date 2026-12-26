//! A6–A7. Offline cutover of a per-agent legacy state database. Never call
//! this synchronous code on an actor or while serving that database.
use super::*;
use super::{
    catalog::{Projections, Standalone},
    replay::{migration, stats, verify, ResultMark},
    retention::{check_archive, db_id, dir, is_snapshot},
};
use rusqlite::{Connection, OpenFlags};
use std::{
    collections::BTreeSet,
    os::{fd::AsRawFd, unix::fs::MetadataExt},
    time::Instant,
};

fn parent(p: &Path) -> &Path {
    p.parent()
        .filter(|v| !v.as_os_str().is_empty())
        .unwrap_or(Path::new("."))
}
fn name(p: &Path) -> String {
    p.file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}
fn sync(dir: &Path) -> Res<()> {
    File::open(dir)?.sync_all()?;
    Ok(())
}
fn exists(p: &Path) -> bool {
    p.symlink_metadata().is_ok()
}
fn regular(p: &Path) -> bool {
    p.symlink_metadata().is_ok_and(|m| m.is_file())
}
fn same(a: &Path, b: &Path) -> bool {
    matches!((a.symlink_metadata(),b.symlink_metadata()),(Ok(a),Ok(b)) if a.is_file()&&b.is_file()&&a.ino()==b.ino()&&a.dev()==b.dev())
}
fn unsafe_sidecars(p: &Path) -> bool {
    suffixed(p, "-wal")
        .symlink_metadata()
        .is_ok_and(|m| !m.is_file() || m.len() > 0)
        || suffixed(p, "-shm")
            .symlink_metadata()
            .is_ok_and(|m| !m.is_file())
        || exists(&suffixed(p, "-journal"))
}
fn absent(p: &Path) -> Res<()> {
    if exists(p) || unsafe_sidecars(p) {
        return Err(format!("state database already exists: {}", p.display()).into());
    }
    Ok(())
}
fn journal(p: &Path) -> Res<()> {
    let n = name(p).to_lowercase();
    if n == "state.db" || n.starts_with("state.db-") || n.starts_with("state.db.") {
        return Err("reserved SQLite path for state journal".into());
    }
    if exists(p) && !regular(p) {
        return Err("expected a regular state journal".into());
    }
    Ok(())
}
fn lock(p: &Path, writer: bool, exclusive: bool) -> Res<File> {
    let path = if writer {
        suffixed(p, ".writer")
    } else {
        parent(p).to_owned()
    };
    if writer {
        mkdir(&path)?;
    }
    let fd = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
        .open(path)?;
    let how = if exclusive {
        libc::LOCK_EX
    } else {
        libc::LOCK_SH
    };
    // The descriptor owns this lease. Drop, including unwinding, releases it.
    if unsafe { libc::flock(fd.as_raw_fd(), how | libc::LOCK_NB) } != 0 {
        return Err(if writer {
            "state writer in use or directory locking unavailable, stop the daemon and retry"
        } else {
            "state snapshot in use or directory locking unavailable, close readers and retry"
        }
        .into());
    }
    Ok(fd)
}
fn check_paths(p: &Path) -> Res<()> {
    if name(p).to_lowercase().ends_with(".publishing") {
        return Err("cannot open a publication link".into());
    }
    for ext in ["", "-wal", "-shm", "-journal"] {
        if suffixed(p, ext)
            .symlink_metadata()
            .is_ok_and(|m| !m.is_file() || (!ext.is_empty() && m.nlink() > 1))
        {
            return Err("unsafe state.db file or sidecar".into());
        }
    }
    Ok(())
}
fn members(dir: &Path) -> Res<Vec<PathBuf>> {
    if !dir.symlink_metadata()?.is_dir() {
        return Err("unsafe snapshot archive".into());
    }
    let mut out = vec![];
    for entry in fs::read_dir(dir)? {
        let p = entry?.path();
        if !regular(&p)
            || !name(&p)
                .strip_prefix("transitions-")
                .and_then(|s| s.strip_suffix(".jsonl.gz"))
                .is_some_and(retention::month_ok)
        {
            return Err("unexpected snapshot archive entry".into());
        }
        out.push(p)
    }
    Ok(out)
}
fn disposable(path: &Path) -> bool {
    name(path).ends_with(".pending") || is_snapshot(&name(path))
}
fn remove_snapshot(path: &Path) -> Res<()> {
    if !disposable(path) {
        return Err("not a private state snapshot".into());
    }
    let archive = dir(path);
    if exists(&archive) {
        for p in members(&archive)? {
            fs::remove_file(p)?;
        }
        fs::remove_dir(archive)?;
    }
    for ext in ["-wal", "-shm", "-journal", ""] {
        let p = suffixed(path, ext);
        if exists(&p) {
            if !regular(&p) {
                return Err("unsafe state.db file or sidecar".into());
            }
            fs::remove_file(p)?;
        }
    }
    Ok(())
}
fn retire(p: &Path) -> Res<()> {
    if !exists(p) {
        return Ok(());
    }
    if !regular(p) {
        return Err("cannot retire non-file state input or index".into());
    }
    let mut to = suffixed(p, ".imported");
    if exists(&to) {
        to = suffixed(&to, &format!(".{}", uuid()))
    }
    fs::rename(p, to)?;
    Ok(())
}
pub fn retire_indexes(dir: &Path) -> Res<()> {
    for file in [
        "journal-index.sqlite",
        "journal-index.v2.sqlite",
        "lanes-archive-index.sqlite",
        "state.jsonl.peer.sqlite",
    ] {
        for ext in ["-wal", "-shm", "-journal", ""] {
            retire(&dir.join(format!("{file}{ext}")))?;
        }
    }
    Ok(())
}
fn marker(p: &Path, id: &str) -> Res<()> {
    let mark = suffixed(p, ".migrated");
    if mark.symlink_metadata().is_ok_and(|m| m.len() > 0) {
        if !regular(&mark) || fs::read_to_string(&mark)? != id {
            return Err("conflicting state.db installation marker".into());
        }
        return Ok(());
    }
    let tmp = suffixed(&mark, ".tmp");
    if let Ok(m) = tmp.symlink_metadata() {
        if !m.is_file() || m.nlink() != 1 {
            return Err("unsafe installation marker temporary file".into());
        }
        fs::remove_file(&tmp)?;
    }
    let mut f = private(&tmp)?;
    f.write_all(id.as_bytes())?;
    f.sync_all()?;
    drop(f);
    fs::rename(tmp, mark)?;
    sync(parent(p))
}
fn finish_import(db: &Connection, input: &Path) -> Res<()> {
    check_archive(db)?;
    if !exists(input) {
        return Ok(());
    }
    journal(input)?;
    let err="both state.db and state.jsonl exist. Preserve both, reconcile downgrade writes and re-import before restarting lanes.";
    let mark = migration(db, input)?.ok_or(err)?;
    if mark.split(':').nth(3) == Some("pending") {
        return Err(err.into());
    }
    verify(input, &mark).map_err(|_| err)?;
    retire(input)
}
fn checkpoint(db: &Connection) -> Res<()> {
    let (busy, log, checkpointed): (i64, i64, i64) =
        db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })?;
    if (busy, log, checkpointed) != (0, 0, 0) {
        return Err(format!(
            "incomplete import checkpoint (busy={busy}, log={log}, checkpointed={checkpointed})"
        )
        .into());
    }
    Ok(())
}
#[derive(serde::Serialize, serde::Deserialize)]
struct Snapshot {
    result: ResultMark,
    uuid: String,
}

fn run_import(
    path: &Path,
    create: bool,
    run: impl FnOnce(&Connection) -> Res<ResultMark>,
) -> Res<Snapshot> {
    let _lease = if disposable(path) {
        Some(lock(path, false, false)?)
    } else {
        None
    };
    check_paths(path)?;
    if create {
        absent(path)?;
        drop(private(path)?);
    } else if path.metadata()?.len() == 0 {
        return Err("empty state.db replacement".into());
    }
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    let answer = (|| -> Res<Snapshot> {
        db.set_prepared_statement_cache_capacity(128);
        db.busy_timeout(Duration::from_millis(100))?;
        if !create && db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))? != 1 {
            return Err("unsupported state.db version".into());
        }
        db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL")?;
        if create {
            replay::immediate(&db, || {
                db.execute_batch(catalog::SCHEMA)?;
                Ok(())
            })?;
        }
        let result = run(&db)?;
        let uuid = db_id(&db)?;
        check_archive(&db)?;
        checkpoint(&db)?;
        Ok(Snapshot { result, uuid })
    })();
    db.close().map_err(|(_, e)| e)?;
    answer
}

fn publish(tmp: &Path, target: &Path, input: &Path, snap: &Snapshot, live: bool) -> Res<()> {
    let _lease = lock(tmp, false, true)?;
    if unsafe_sidecars(tmp) {
        return Err("incomplete import checkpoint after close".into());
    }
    absent(target)?;
    verify(input, &snap.result.mark)?;
    let intent = suffixed(target, ".publishing");
    if !same(tmp, &intent) {
        fs::hard_link(tmp, &intent)?;
    }
    sync(parent(target))?;
    let src = dir(tmp);
    let dest = dir(target);
    if exists(&src) {
        mkdir(&dest)?;
        if !dest.symlink_metadata()?.is_dir() {
            return Err("unsafe snapshot archive".into());
        }
        for from in members(&src)? {
            let to = dest.join(name(&from));
            if !exists(&to) {
                fs::hard_link(&from, &to)?
            } else if !same(&from, &to) {
                return Err(format!("conflicting archive: {}", name(&from)).into());
            }
        }
        sync(&dest)?;
    }
    fs::hard_link(tmp, target)?;
    if !live {
        marker(target, &snap.uuid)?
    }
    sync(parent(target))?;
    if !live {
        verify(input, &snap.result.mark)?;
        retire(input)?;
        retire_indexes(parent(input))?;
        sync(parent(input))?;
    }
    fs::remove_file(intent)?;
    sync(parent(target))?;
    remove_snapshot(tmp)
}
fn builds(output: &Path) -> Res<BTreeSet<PathBuf>> {
    let prefix = format!("{}.import-", name(output));
    let mut out = BTreeSet::new();
    for e in fs::read_dir(parent(output))? {
        let e = e?;
        let n = name(&e.path());
        if !n.starts_with(&prefix) {
            continue;
        }
        for suffix in ["-wal", "-shm", "-journal", ".archive", ""] {
            if let Some(stem) = n
                .strip_suffix(suffix)
                .filter(|n| is_snapshot(n) && n.len() == prefix.len() + 36)
            {
                out.insert(parent(output).join(stem));
                break;
            }
        }
    }
    Ok(out)
}
fn fresh(output: &Path, input: &Path, skip: Option<&Path>) -> Res<()> {
    let pending = suffixed(output, ".pending");
    let conflict = exists(&dir(output))
        || unsafe_sidecars(output)
        || unsafe_sidecars(&pending)
        || [
            ".migrated",
            ".pending",
            ".pending.archive",
            ".migrated.tmp",
            ".publishing",
            ".pending.publishing",
        ]
        .iter()
        .any(|x| exists(&suffixed(output, x)))
        || builds(output)?.iter().any(|p| Some(p.as_path()) != skip)
        || fs::read_dir(parent(output))?
            .flatten()
            .any(|f| name(&f.path()).starts_with(&format!("{}.imported", name(input))));
    if conflict {
        return Err("missing state.db with migration, archive or SQLite files present. Restore the matching database and archive before restarting lanes.".into());
    }
    Ok(())
}
fn interrupted(output: &Path) -> Res<Option<PathBuf>> {
    let candidates = builds(output)?;
    if candidates.is_empty() {
        return Ok(None);
    }
    let _lease = lock(output, false, true)?;
    let mut found = None;
    for tmp in candidates {
        if same(output, &tmp) || same(&suffixed(output, ".pending"), &tmp) {
            remove_snapshot(&tmp)?;
            continue;
        }
        check_paths(&tmp)?;
        if tmp.metadata().is_ok_and(|m| m.len() > 0) {
            let db = pairing::reader(&tmp)?;
            let used=db.prepare("SELECT 1 FROM migration UNION ALL SELECT 1 FROM sqlite_sequence WHERE name='transitions' AND seq>0 UNION ALL SELECT 1 FROM evidence_gaps")?.exists([])?
                ||(table(&db,"import_progress")?&&db.prepare("SELECT 1 FROM import_progress")?.exists([])?);
            db.close().map_err(|(_, e)| e)?;
            if used {
                if found.replace(tmp).is_some() {
                    return Err("multiple interrupted state migrations".into());
                }
                continue;
            }
        } else if unsafe_sidecars(&tmp) || exists(&dir(&tmp)) {
            return Err(
                "missing interrupted state snapshot with SQLite data or unexpected archive entry"
                    .into(),
            );
        }
        remove_snapshot(&tmp)?;
    }
    Ok(found)
}

pub struct Migration<'a> {
    pub input: &'a Path,
    pub output: &'a Path,
    pub lanes: Option<&'a Path>,
    pub days: f64,
    pub projection: &'a dyn Projections,
}
impl<'a> Migration<'a> {
    pub fn new(input: &'a Path, output: &'a Path) -> Self {
        Self {
            input,
            output,
            lanes: None,
            days: 30.,
            projection: &Standalone,
        }
    }
    fn finish_retention(&self, db: &Connection, now: i64, live: bool) -> Res<()> {
        while retention::expire(db, now, self.days, self.projection)?.progress() {}
        if exists(&dir(Path::new(db.path().unwrap()))) {
            db.execute_batch("VACUUM")?;
        }
        if live {
            self.projection.stage_history(db, self.lanes)?
        }
        Ok(())
    }
    fn build_snapshot(&self, tmp: &Path, live: bool, now: i64) -> Res<Snapshot> {
        if !is_snapshot(&name(tmp)) {
            return Err("expected disposable import path".into());
        }
        run_import(tmp, true, |db| {
            let result = replay::import(db, self.input, live, self.projection)?;
            self.finish_retention(db, now, live)?;
            Ok(result)
        })
    }
    fn resume_publication(&self, live: bool) -> Res<Option<ResultMark>> {
        let output = self.output;
        let input = self.input;
        let pending = suffixed(output, ".pending");
        let target = if live { pending.as_path() } else { output };
        let intent = suffixed(target, ".publishing");
        let pinned = exists(&intent);
        let linked = exists(target);
        if !pinned && !linked {
            return Ok(None);
        }
        let source = if pinned { intent.as_path() } else { target };
        let tmp = std::iter::once(pending.clone())
            .chain(builds(output)?)
            .find(|p| p != target && same(p, source));
        let Some(tmp) = tmp else {
            if pinned {
                return Err("missing checkpointed state publication".into());
            }
            return Ok(None);
        };
        if linked && !same(target, &tmp) {
            return Err("conflicting published state database".into());
        }
        let snap = run_import(if linked { target } else { &tmp }, false, |db| {
            let mark = migration(db, input)?.ok_or("wrong state publication source")?;
            if !live && mark.split(':').nth(3) == Some("pending") {
                return Err("wrong state publication source".into());
            }
            if live || !linked {
                verify(input, &mark)?;
            }
            if live {
                self.projection.stage_history(db, self.lanes)?;
            }
            stats(db, mark, 0)
        })?;
        if !linked {
            publish(&tmp, target, input, &snap, live)?;
        } else {
            let _lease = lock(&tmp, false, true)?;
            if !live {
                let db = pairing::reader(target)?;
                finish_import(&db, input)?;
                drop(db);
                marker(target, &snap.uuid)?;
                retire_indexes(parent(input))?;
                sync(parent(input))?;
            }
            if pinned {
                fs::remove_file(intent)?;
            }
            sync(parent(target))?;
            remove_snapshot(&tmp)?;
        }
        Ok(Some(snap.result))
    }
    fn build(&self, live: bool, now: i64) -> Res<ResultMark> {
        let now_started = Instant::now();
        let (input, output) = (self.input, self.output);
        journal(input)?;
        absent(output)?;
        let target = if live {
            suffixed(output, ".pending")
        } else {
            output.to_owned()
        };
        if live {
            absent(&target)?
        }
        fresh(output, input, None)?;
        if exists(&dir(&target)) {
            return Err(format!("archive already exists: {}", dir(&target).display()).into());
        }
        let tmp = suffixed(output, &format!(".import-{}", uuid()));
        let snap = self.build_snapshot(&tmp, live, now)?;
        if live {
            absent(output)?
        }
        publish(&tmp, &target, input, &snap, live)?;
        eprintln!(
            "lanes: {} {} transitions in {} ms, {} malformed JSON lines {}",
            if live { "staged" } else { "imported" },
            snap.result.count,
            now_started.elapsed().as_millis(),
            snap.result.invalid,
            if live {
                "(pending; stop daemon and run catch-up)"
            } else {
                "(source retained)"
            }
        );
        Ok(snap.result)
    }
    pub fn offline(&self, now: i64) -> Res<ResultMark> {
        let _lease = lock(self.output, true, true)?;
        self.build(false, now)
    }
    /// Called only from lane startup, before the journal is served.
    pub async fn automatic(&self, now: i64) -> Res<ResultMark> {
        let _lease = lock(self.output, true, true)?;
        let start = Instant::now();
        journal(self.input)?;
        absent(self.output)?;
        fresh(self.output, self.input, None)?;
        let tmp = suffixed(self.output, &format!(".import-{}", uuid()));
        let cmd = tokio::process::Command::new(std::env::current_exe()?)
            .arg("--lanes-auto-import")
            .arg(self.input)
            .arg(&tmp)
            .arg(now.to_string())
            .arg(self.days.to_string())
            .kill_on_drop(true)
            .stderr(std::process::Stdio::null())
            .output();
        let result = tokio::time::timeout(Duration::from_secs(120), cmd).await;
        let out = match result {
            Ok(Ok(o)) if o.status.success() => o,
            other => {
                let why = other
                    .ok()
                    .and_then(Result::ok)
                    .and_then(|o| o.status.code())
                    .map(|n| n.to_string())
                    .unwrap_or_else(|| "SIGKILL".into());
                return Err(format!("automatic state import failed ({why}, 120s limit). Run offline import and catch-up.").into());
            }
        };
        let snap: Snapshot = serde_json::from_slice(&out.stdout)?;
        publish(&tmp, self.output, self.input, &snap, false)?;
        eprintln!(
            "lanes: imported {} transitions in {} ms, {} malformed JSON lines (source retained)",
            snap.result.count,
            start.elapsed().as_millis(),
            snap.result.invalid
        );
        Ok(snap.result)
    }
    pub fn stage(&self, now: i64) -> Res<ResultMark> {
        let (input, output) = (self.input, self.output);
        let _writer = lock(output, true, true)?;
        journal(input)?;
        let intent = suffixed(output, ".publishing");
        let pending = suffixed(output, ".pending");
        if exists(&intent) {
            absent(output)?;
            absent(&pending)?;
            absent(&suffixed(&pending, ".publishing"))?;
            let _lease = lock(output, false, true)?;
            if !regular(&intent) {
                return Err("invalid publication link".into());
            }
            fs::rename(intent, suffixed(&pending, ".publishing"))?;
            sync(parent(output))?;
        }
        if let Some(r) = self.resume_publication(true)? {
            eprintln!("lanes: resumed staged state publication, run catch-up");
            return Ok(r);
        }
        if let Some(tmp) = interrupted(output)? {
            absent(output)?;
            absent(&pending)?;
            fresh(output, input, Some(&tmp))?;
            let snap = run_import(&tmp, false, |db| {
                let mark = match migration(db, input)? {
                    Some(m) => m,
                    None => replay::resume(db, input, self.projection)?.mark,
                };
                verify(input, &mark)?;
                self.finish_retention(db, now, true)?;
                stats(db, mark, 0)
            })?;
            publish(&tmp, &pending, input, &snap, true)?;
            eprintln!("lanes: resumed interrupted import, run catch-up");
            return Ok(snap.result);
        }
        self.build(true, now)
    }
    pub fn catch_up(&self) -> Res<ResultMark> {
        let (input, output) = (self.input, self.output);
        let _writer = lock(output, true, true)?;
        journal(input)?;
        let start = Instant::now();
        let pending = suffixed(output, ".pending");
        let intent = suffixed(&pending, ".publishing");
        if exists(&intent) {
            if !exists(output) {
                return Err("interrupted stage, rerun import and catch-up".into());
            }
            if !same(&intent, output) {
                return Err("conflicting stage and published state database".into());
            }
            let snap = run_import(output, false, |db| {
                let mark = migration(db, input)?.ok_or("wrong state publication source")?;
                finish_import(db, input)?;
                stats(db, mark, 0)
            })?;
            self.resume_publication(false)?;
            let _lease = lock(output, false, true)?;
            fs::remove_file(intent)?;
            sync(parent(output))?;
            return Ok(snap.result);
        }
        if let Some(r) = self.resume_publication(false)? {
            eprintln!("lanes: resumed final state publication");
            return Ok(r);
        }
        absent(output)?;
        if !exists(&pending) {
            return Err("missing pending state database; run import first".into());
        }
        self.resume_publication(true)?;
        let snap = run_import(&pending, false, |db| {
            replay::catch_up(db, input, self.projection)
        })?;
        publish(&pending, output, input, &snap, false)?;
        let r = snap.result;
        eprintln!("lanes: caught up {} transitions in {} ms, {} total, {} malformed JSON lines (source retained)",r.added,start.elapsed().as_millis(),r.count,r.invalid);
        Ok(r)
    }
}

fn table(db: &Connection, t: &str) -> Res<bool> {
    Ok(db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")?
        .exists([t])?)
}
fn any(db: &Connection, t: &str) -> Res<bool> {
    Ok(table(db, t)?
        && db
            .prepare(&format!("SELECT 1 FROM {t} LIMIT 1"))?
            .exists([])?)
}
pub fn export(input: &Path, output: &Path) -> Res<i64> {
    let _writer = lock(input, true, true)?;
    if exists(output) {
        return Err("export destination already exists".into());
    }
    journal(output)?;
    check_paths(input)?;
    let _snapshot = if disposable(input) {
        Some(lock(input, false, false)?)
    } else {
        None
    };
    let db = pairing::reader(input)?;
    let tmp = suffixed(output, &format!(".export-{}", uuid()));
    let qtmp = suffixed(&tmp, ".quarantine");
    let side = suffixed(output, ".quarantined_items.jsonl");
    let result = (|| -> Res<i64> {
        db.execute_batch("BEGIN")?;
        if any(&db, "pending_items")? {
            return Err("cannot export pending_items. Start the daemon with its Item writer, drain pending reminders, stop it and retry.".into());
        }
        let quarantine = any(&db, "quarantined_items")?;
        if exists(&side) {
            return Err(
                "quarantine export destination already exists. Choose a new destination.".into(),
            );
        }
        if quarantine {
            if !db
                .prepare(
                    "SELECT 1 FROM pragma_table_info('quarantined_items') WHERE name='alerted'",
                )?
                .exists([])?
                || db
                    .prepare("SELECT 1 FROM quarantined_items WHERE alerted=0 LIMIT 1")?
                    .exists([])?
            {
                return Err("cannot export unalerted quarantined_items. Start the current daemon, allow quarantine alerts to drain, stop it and retry.".into());
            }
            let mut f = private(&qtmp)?;
            for row in db
                .prepare("SELECT * FROM quarantined_items ORDER BY id")?
                .query_map([], catalog::row_object)?
            {
                writeln!(f, "{}", row?)?;
            }
            f.sync_all()?;
        }
        let mut f = private(&tmp)?;
        let mut count = 0;
        let mut gaps =
            db.prepare("SELECT after_seq,ts,gen FROM evidence_gaps ORDER BY after_seq,rowid")?;
        let mut iter = gaps.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, Option<String>>(2)?.is_none(),
            ))
        })?;
        let mut gap = iter.next().transpose()?;
        let mut emit = |f: &mut File, count: i64| -> Res<()> {
            while let Some((_, ts, unknown)) = gap.as_ref().filter(|(n, _, _)| *n == count) {
                writeln!(f, "{}{}", replay::GAP, json!([ts, unknown]))?;
                gap = iter.next().transpose()?;
            }
            Ok(())
        };
        emit(&mut f, 0)?;
        retention::history(&db, |seq, change| {
            count += 1;
            if count != seq {
                return Err("non-contiguous transition sequence".into());
            }
            writeln!(f, "{change}")?;
            emit(&mut f, count)
        })?;
        if gap.is_some() {
            return Err("evidence gap outside transition history".into());
        }
        if count != catalog::count(&db)? {
            return Err("incomplete transition history".into());
        }
        f.sync_all()?;
        drop(f);
        if quarantine {
            fs::hard_link(&qtmp, &side)?;
            sync(parent(output))?;
        }
        fs::hard_link(&tmp, output)?;
        sync(parent(output))?;
        Ok(count)
    })();
    drop(db);
    let _ = fs::remove_file(tmp);
    let _ = fs::remove_file(qtmp);
    result
}
pub fn cli(args: Vec<String>, auto: bool) -> Res<()> {
    if auto {
        let [input, tmp, now, days] = args.as_slice() else {
            return Err("expected disposable import path".into());
        };
        let mut m = Migration::new(Path::new(input), Path::new(tmp));
        m.days = days.parse()?;
        println!(
            "{}",
            serde_json::to_string(&m.build_snapshot(m.output, false, now.parse()?)?)?
        );
        return Ok(());
    }
    let usage="usage: bun lanes-store.ts <import|catch-up> <state.jsonl> <state.db> or export <state.db> <state.jsonl>";
    let [cmd, i, o, ..] = args.as_slice() else {
        return Err(usage.into());
    };
    if i.is_empty() || o.is_empty() {
        return Err(usage.into());
    }
    let mut m = Migration::new(Path::new(i), Path::new(o));
    m.lanes = args
        .iter()
        .position(|w| w == "--lanes-dir")
        .and_then(|i| args.get(i + 1))
        .map(Path::new);
    match cmd.as_str() {
        "import" => {
            m.stage(crate::now_ms())?;
        }
        "catch-up" => {
            m.catch_up()?;
            if let Some(lanes) = m.lanes {
                retire_indexes(lanes)?;
            }
        }
        "export" => println!("exported transitions {}", export(m.input, m.output)?),
        _ => return Err(usage.into()),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture(dir: &Path) -> (PathBuf, PathBuf) {
        let i = dir.join("state.jsonl");
        let o = dir.join("state.db");
        fs::write(&i,format!("bad\n{}\n{}\n",json!({"ts":"2024-01-01T00:00:00.000Z","rec":"event","id":"a","state":"closed","from":"eve"}),json!({"ts":"2025-02-01T00:00:00.000Z","rec":"wake","id":"b","state":"open"}))).unwrap();
        (i, o)
    }
    #[test]
    fn busy_checkpoint_replays_once_and_exports_across_archive() {
        let r = Temp::new();
        let (i, o) = fixture(&r.0);
        let m = Migration::new(&i, &o);
        assert_eq!(m.stage(crate::now_ms()).unwrap().count, 2);
        let pending = suffixed(&o, ".pending");
        let held = pairing::reader(&pending).unwrap();
        held.execute_batch("BEGIN; SELECT * FROM meta").unwrap();
        let line = json!({"ts":"2026-01-01T00:00:00.000Z","rec":"event","id":"a","state":"open"});
        writeln!(OpenOptions::new().append(true).open(&i).unwrap(), "{line}").unwrap();
        let err = m.catch_up().unwrap_err().to_string();
        assert!(err.contains("incomplete import checkpoint"), "{err}");
        assert!(pending.exists() && !o.exists());
        drop(held);
        let r1 = m.catch_up().unwrap();
        assert_eq!((r1.count, r1.added), (3, 0));
        let db = Connection::open(&o).unwrap();
        let row = catalog::get(&db, "event", "a").unwrap().unwrap();
        assert_eq!(row["version"], 2);
        assert_eq!(row["from"], "eve");
        assert!(retention::expire(&db, crate::now_ms(), 30., &Standalone)
            .unwrap()
            .progress());
        assert_eq!(
            catalog::get(&db, "event", "a").unwrap().unwrap()["state"],
            "open"
        );
        assert_eq!(
            retention::read_block(&db, 1).unwrap()[0]["change"]["id"],
            "a"
        );
        db.execute_batch("CREATE TABLE quarantined_items(id INTEGER,alerted INTEGER); INSERT INTO quarantined_items VALUES(2,0),(1,1)").unwrap();
        let out = r.0.join("out.jsonl");
        assert!(export(&o, &out)
            .unwrap_err()
            .to_string()
            .contains("unalerted"));
        db.execute("UPDATE quarantined_items SET alerted=1", [])
            .unwrap();
        drop(db);
        assert_eq!(export(&o, &out).unwrap(), 3);
        assert!(export(&o, &out).is_err());
        let text = fs::read_to_string(&out).unwrap();
        let mut lines = text.lines();
        assert_eq!(lines.next(), Some("!lanes-evidence-gap [null,true]"));
        let order: Vec<_> = lines
            .map(|l| serde_json::from_str::<Value>(l).unwrap()["id"].clone())
            .collect();
        assert_eq!(order, ["a", "b", "a"]);
        assert!(read_trim(&suffixed(&out, ".quarantined_items.jsonl"))
            .lines()
            .next()
            .unwrap()
            .contains("\"id\":1"));
    }
    #[test]
    fn publication_requires_identical_source() {
        let r = Temp::new();
        let (i, o) = fixture(&r.0);
        let m = Migration::new(&i, &o);
        let tmp = suffixed(&o, &format!(".import-{}", uuid()));
        m.build_snapshot(&tmp, false, crate::now_ms()).unwrap();
        fs::hard_link(&tmp, suffixed(&o, ".publishing")).unwrap();
        fs::write(&i, "replacement").unwrap();
        assert!(m.catch_up().is_err());
        assert!(!o.exists() && tmp.exists());
        assert!(remove_snapshot(&o).is_err());
    }
}
