use super::{
    journal::{Journal, Select},
    *,
};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};

#[test]
fn rollback_and_reopen() -> Res<()> {
    let mut j = Journal::test(Path::new(":memory:"))?;
    let count = Arc::new(AtomicUsize::new(0));
    let n = count.clone();
    j.observe(
        false,
        true,
        Box::new(move |_, _| {
            n.fetch_add(1, Ordering::Relaxed);
            Ok(())
        }),
    );
    for (i, state) in ["queued", "bound", "done", "queued"].iter().enumerate() {
        let fields = match i {
            0 => json!({"gen":"7","id":"ignored","onsen_items":[{"onsen_item_id":"a"}]}),
            1 => json!({"gen":null}),
            _ => json!({}),
        };
        j.write(i as i64, "msg", "m1", state, fields, &[])?;
        assert_eq!(j.deliveries("a")?.len(), 1);
        assert_eq!(j.message_done("m1")?, i == 2);
    }
    j.db.execute_batch(
        "CREATE TRIGGER fail BEFORE INSERT ON rows BEGIN SELECT raise(abort,'fail'); END;",
    )?;
    assert!(j.write(5, "msg", "m1", "done", json!({}), &[]).is_err());
    let r = j.get("msg", "m1")?.unwrap();
    assert_eq!(r["n"], 1);
    assert_eq!(r["version"], 4);
    assert!(r.get("gen").is_none());
    assert_eq!(r["created"], iso(0));
    assert_eq!(count.load(Ordering::Relaxed), 4);
    assert_eq!(j.load()?, 4);
    assert_eq!(j.message_count, 1);
    Ok(())
}
#[tokio::test]
async fn rebuild_resumes_across_cold_and_live_rows() -> Res<()> {
    let p = temp();
    let file = p.join("state.db");
    let mut j = Journal::test(&file)?;
    let now = 86_400_000 * 3;
    j.write(0,"event","old","closed",json!({"onsen_items":[{"onsen_item_id":"8"}],"batch":{"cards":[33]},"obligations":[{"kind":"joey","state":"met","subject":"x"}]}),&[])?;
    j.write(
        1,
        "msg",
        "old",
        "done",
        json!({"onsen_items":[{"onsen_item_id":"7"}]}),
        &[],
    )?;
    j.write(
        now,
        "msg",
        "new",
        "queued",
        json!({"onsen_items":[{"onsen_item_id":"7"}]}),
        &[],
    )?;
    j.write(now,"main","gen","idle",json!({"pid":9,"session_id":"sess","transcript_path":"transcript","resume_items":[{"key":"r","text":"test"}]}),&[])?;
    j.write(
        now,
        "main",
        "gen",
        "gone",
        json!({"resume_items":[{"key":"r"}]}),
        &[],
    )?;
    assert_eq!(j.expire(now, 1., 256)?, (2, 2));
    assert!(j.message_done("old")?);
    j.db.execute_batch("UPDATE meta SET projection_version=2;DELETE FROM tagged;DELETE FROM news;DELETE FROM matters;")?;
    j.load()?;
    assert!(j.has_batch(33).is_err());
    assert!(!j.rebuild_batch()?);
    drop(j);
    let mut j = Journal::test(&file)?;
    assert!(j.ready(|| true).await?);
    assert_eq!(j.high_water, 5);
    assert_eq!(j.last_main.as_ref().unwrap()["state"], "gone");
    assert_eq!(j.resume_text("r")?.unwrap(), "test");
    assert_eq!(j.main_transcripts(9, now)?.len(), 1);
    assert!(j.has_batch(33)?);
    assert_eq!(j.deliveries("7")?.len(), 2);
    assert_eq!(j.scan("event", Select::Matter("x"))?.len(), 1);
    assert_eq!(j.scan("event", Select::Digest)?.len(), 1);
    let reopened = j
        .write(now, "msg", "old", "queued", json!({}), &[])?
        .unwrap();
    assert_eq!(reopened["version"], 2);
    assert_eq!(reopened["n"], 2);
    drop(j);
    fs::remove_dir_all(p)?;
    Ok(())
}
struct Writer(Vec<String>);
impl reminders::Items for Writer {
    fn write(&mut self, w: &V) -> Res<()> {
        let k = string(&w["key"]);
        if k == "bad" {
            return Err("refused".into());
        }
        self.0.push(k);
        Ok(())
    }
}
fn reminder(key: &str) -> V {
    json!({"key":key,"item":{"kind":"self","refs":[],"body":{"text":"note"}}})
}
#[test]
fn quarantine_restart_and_event_order() -> Res<()> {
    let p = temp();
    let file = p.join("state.db");
    let mut j = Journal::test(&file)?;
    j.write(0,"event","a","open",json!({"obligations":[{"state":"open","self":{"key":"x"}},{"state":"handed","self":{"key":"y"}}]}),&[reminder("x")])?;
    j.db.execute("UPDATE pending_items SET payload='X'", [])?;
    j.write(1, "event", "b", "open", json!({}), &[reminder("b")])?;
    let mut sink = Writer(vec![]);
    assert!(!j.flush_items(2, &mut sink, None, None)?);
    assert_eq!(sink.0, ["b"]);
    drop(j);
    let mut j = Journal::test(&file)?;
    let mut alerts = vec![];
    j.flush_quarantine(
        3,
        Some(&mut |t| {
            alerts.push(t.to_string());
            Ok(())
        }),
    )?;
    assert_eq!(
        alerts,
        ["lanes: reminder 1 quarantined #1 (invalid payload)"]
    );
    let obs = &j.active("event", "a").unwrap()["obligations"];
    assert_eq!(obs[0]["local_reminder"], true);
    assert_eq!(obs[1]["self"]["key"], "y");
    j.write(
        4,
        "event",
        "c",
        "open",
        json!({}),
        &[reminder("bad"), reminder("after")],
    )?;
    j.write(5, "event", "d", "open", json!({}), &[reminder("d")])?;
    for _ in 0..2 {
        assert!(j.flush_items(6, &mut sink, None, None).is_err());
        assert_eq!(sink.0, ["b", "d"])
    }
    assert!(!j.flush_items(7, &mut sink, None, None)?);
    assert_eq!(sink.0, ["b", "d", "after"]);
    drop(j);
    fs::remove_dir_all(p)?;
    Ok(())
}

#[test]
fn retire_only_workspace_indexes_on_writer_load() -> Res<()> {
    let p = temp();
    let dir = p.join(".lanes");
    fs::create_dir(&dir)?;
    let db = Connection::open(p.join("state.db"))?;
    db.execute_batch(schema::SCHEMA)?;
    for folder in [&p, &dir] {
        fs::write(folder.join("journal-index.sqlite"), b"old")?
    }
    let j = Journal::attach_at(db, false, Some(&dir))?;
    assert!(dir.join("journal-index.sqlite.imported").is_file());
    assert!(p.join("journal-index.sqlite").is_file());
    drop(j);
    fs::remove_dir_all(p)?;
    Ok(())
}
