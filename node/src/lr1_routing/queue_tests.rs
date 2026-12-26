use super::{
    attention::*,
    journal::Journal,
    main_queue::{Duty, MainHooks},
    state::State,
    *,
};
use std::sync::{Arc, Mutex};
#[derive(Default)]
struct Hooks(Mutex<Vec<String>>, tokio::sync::Notify);
impl MainHooks for Hooks {
    fn pump(&self, why: Option<&str>) {
        self.0.lock().unwrap().push(why.unwrap_or("").into());
        self.1.notify_one()
    }
    fn is_main(&self, sid: &str, pid: i64) -> bool {
        sid == "registered" && pid == 91
    }
    fn open(&self, j: &mut Journal, id: &str, mut fields: V, now: i64) -> Res<()> {
        for ob in fields["obligations"].as_array_mut().into_iter().flatten() {
            ob["state"] = json!("open")
        }
        j.write(now, "event", id, "open", fields, &[])?;
        Ok(())
    }
    fn set(&self, j: &mut Journal, id: &str, which: Duty<'_>, patch: V, now: i64) -> Res<()> {
        let mut obs = j.get("event", id)?.unwrap()["obligations"].clone();
        for o in obs.as_array_mut().unwrap() {
            let take = match which {
                Duty::Main => o["kind"] == "main",
                Duty::Waiting => {
                    o["kind"] == "main"
                        && o["state"] == "open"
                        && yes(&o["handoff"])
                        && !yes(&o["item"])
                }
                Duty::Id(k) => o["id"] == k,
            };
            if take {
                extend(o, &patch)
            }
        }
        j.write(now, "event", id, "open", json!({"obligations":obs}), &[])?;
        Ok(())
    }
    fn queue_details(&self, entries: &[V], _: &V) -> Option<V> {
        Some(json!({"items":entries}))
    }
    fn record_inbound(&self, j: &mut Journal, ev: &V, opt: V, now: i64) -> Res<V> {
        let id = s(&ev["id"]);
        if let Some(row) = j.get("event", id)? {
            return Ok(row);
        }
        let mut fields = opt;
        fields["onsen_items"] = ev["onsen_items"].clone();
        self.open(j, id, fields, now)?;
        Ok(j.get("event", id)?.unwrap())
    }
    fn add(&self, j: &mut Journal, id: &str, mut ob: V, now: i64) -> Res<()> {
        ob["state"] = json!("open");
        j.write(now, "event", id, "open", json!({"obligations":[ob]}), &[])?;
        Ok(())
    }
    fn handed(&self, _ev: &V, _class: &str) -> Vec<V> {
        vec![json!({"kind":"peer"})]
    }
}
fn test_state(folder: &Path, h: &Arc<Hooks>) -> Res<State> {
    let mut st = State::test(folder)?;
    st.main = Some(json!({"id":"m","state":"idle","pid":91,"session_id":"s"}));
    st.delivery.hooks = Some(h.clone());
    Ok(st)
}
fn duty(st: &mut State, id: &str, at: i64) -> Res<()> {
    st.journal.write(
        at,
        "event",
        id,
        "open",
        json!({"obligations":[{"kind":"main","state":"open"}]}),
        &[],
    )?;
    Ok(())
}
#[test]
fn midnight_restoration_and_interrupts() -> Res<()> {
    let folder = temp();
    let now = timing::date("2026-12-14T23:55:00+08:00").unwrap();
    let h = Arc::new(Hooks::default());
    let mut st = test_state(&folder, &h)?;
    let args = json!({"until":"00:30","waiting_for":"  sync\n  "});
    assert_eq!(
        countdown::redact("waiting admin@example.org"),
        "waiting ad***@example.org"
    );
    assert!(countdown::parse(&json!({"minutes":0,"until":"00:00"}), now).is_none());
    assert!(countdown::parse(&json!({"minutes":1,"waiting_for":"🚲".repeat(80)}), now).is_some());
    assert!(st
        .countdown_call(&args, "other", now)?
        .starts_with("refused:"));
    assert!(st
        .countdown_call(&args, "registered", now)?
        .starts_with("倒數中・到 00:10・在等：sync（最長 15 分鐘）"));
    assert!(st
        .countdown_call(&args, "registered", now)?
        .contains("already waiting"));
    let id = st.delivery.alarm.clone().unwrap();
    let mut c = st.countdown(now).unwrap().clone();
    assert!(countdown::is_job(&countdown::job(&c, "nestor")));
    c["until"] = json!(now + HOUR);
    st.journal
        .write(now, "msg", &id, "queued", json!({"countdown":c}), &[])?;
    drop(st);
    let mut st = test_state(&folder, &h)?;
    st.delivery.alarm = Some(id);
    st.arm_countdown(now)?;
    assert_eq!(st.countdown(now).unwrap()["until"], now + WAIT_LIMIT);
    let now = now + 1_000; // New process and a new clock tick before the first inbound call.
    for (kind, wakes) in [("mail", false), ("call", true)] {
        duty(&mut st, kind, now)?;
        let id = st.enqueue(
            "peer",
            &json!({"params":{"meta":{"no_reply":"true"}}}),
            &json!({"event":kind,"fields":{"onsen_items":[{"kind":kind}],"wake_at":now+MINUTE}}),
            now,
        )?;
        let row = st.journal.get("msg", &id)?.unwrap();
        assert_eq!(st.held_for_countdown(&row, now), !wakes);
        assert!(!st.held_for_countdown(&row, now + MINUTE));
    }
    assert_eq!(st.delivery.timer_at, now + MINUTE);
    assert_eq!(h.0.lock().unwrap().as_slice(), ["own"]);
    assert!(st.countdown(now).is_some());
    assert_eq!(
        st.countdown_call(&json!({"minutes":0}), "registered", now)?,
        "倒數提前結束，等候中的訊息一起交給你。"
    );
    assert!(st.countdown(now).is_none());
    assert_eq!(st.queue_counts(false, &V::Null).unwrap()["pending"], 2);
    fs::remove_dir_all(folder)?;
    Ok(())
}
#[tokio::test]
async fn timer_wakes_without_traffic() -> Res<()> {
    let folder = temp();
    let h = Arc::new(Hooks::default());
    let mut st = test_state(&folder, &h)?;
    let now = crate::now_ms();
    duty(&mut st, "e", now)?;
    st.journal.write(
        now,
        "msg",
        "alarm",
        "queued",
        json!({"event":"e","countdown":{"start":now,"until":now+60}}),
        &[],
    )?;
    let slot = Arc::new(Mutex::new(Some(st)));
    replies::with_state(&slot, |st| st.start_queue(&slot, h.clone(), now))?;
    tokio::time::timeout(std::time::Duration::from_secs(3), h.1.notified()).await?;
    assert_eq!(h.0.lock().unwrap().as_slice(), ["own"]);
    assert!(crate::now_ms() >= now + 60);
    drop(slot);
    fs::remove_dir_all(folder)?;
    Ok(())
}
#[test]
fn batched_leads_ceiling_and_duties() -> Res<()> {
    let folder = temp();
    let h = Arc::new(Hooks::default());
    let mut st = test_state(&folder, &h)?;
    let now = timing::date("2026-12-15T09:00:00Z").unwrap();
    let g = st.main.clone().unwrap();
    for k in ["mail", "mention"] {
        duty(&mut st, k, now)?;
        let id=st.enqueue("peer",&json!({"params":{"meta":{"did":"old"}}}),&json!({"event":k,"batched":true,"fields":{"queue_sender":{"from":"a","from_kind":"agent"},"source_kind":"joey_tg"}}),now)?;
        let r = st.journal.get("msg", &id)?.unwrap();
        assert_eq!(r["notif"]["params"]["meta"]["did"], id);
        assert!(!st.queued_for_offer(&r, &g, now + 45 * MINUTE - 1));
        assert!(st.queued_for_offer(&r, &g, now + 45 * MINUTE));
        assert_eq!(main_queue::back_reason(&r, "cut"), "batched");
    }
    duty(&mut st, "next", now)?;
    let lead = st.enqueue("peer", &json!({}), &json!({"event":"next"}), now)?;
    let r = st.journal.get("msg", &lead)?.unwrap();
    assert!(st.queued_for_offer(&r, &g, now));
    assert_eq!(
        st.queue_counts(true, &V::Null).unwrap()["items"][0]["kind"],
        "peer_call"
    );
    st.journal.write(
        now,
        "msg",
        &lead,
        "offered",
        json!({"handoff_wakes":[now]}),
        &[],
    )?;
    st.journal
        .write(now, "event", "mail", "closed", json!({}), &[])?;
    assert_eq!(
        st.queue_counts(false, &V::Null).unwrap(),
        json!({"pending":1,"unread_by_member":1})
    );
    assert_eq!(st.journal.handoff_wakes(now - 1)?, [now]);
    st.journal
        .write(now, "msg", &lead, "done", json!({}), &[])?;
    assert_eq!(st.journal.handoff_wakes(now - 1)?, [now]);
    fs::remove_dir_all(folder)?;
    Ok(())
}

#[test]
fn notices_cancellations_forms_and_summaries() -> Res<()> {
    let folder = temp();
    let h = Arc::new(Hooks::default());
    let mut st = test_state(&folder, &h)?;
    let now = timing::date("2026-12-05T02:00:00Z").unwrap();
    let mut ev = json!({"source":"mesh","item_kind":"mention","text":"mention","from":"peer","id":"881","onsen_items":[{"kind":"mention","onsen_item_id":"881","onsen_version":4}]});
    let m = st
        .to_main(
            &mut ev,
            &json!({"target":"main","rule":"notice"}),
            false,
            now,
        )?
        .unwrap();
    let msg = st.journal.get("msg", &m)?.unwrap();
    let meta = &msg["notif"]["params"]["meta"];
    assert_eq!(meta["chat_id"], "lanes");
    assert_eq!(meta["no_reply"], "true");
    assert_eq!(
        list(&st.journal.get("event", "881")?.unwrap()["obligations"]).len(),
        1
    );
    extend(
        &mut ev,
        &json!({"item_kind":"peer_cancel","verified":true,"meta":{"onsen_peer_id":"123"}}),
    );
    ev["onsen_items"][0]["main"] = json!(true);
    let d = st.main_shortcut(&mut ev, &(), now)?.unwrap();
    assert_eq!(d["rule"], "peer-cancel");
    assert_eq!(ev["id"], "item-881-v4");
    assert_eq!(
        list(&st.journal.get("event", "item-881-v4")?.unwrap()["obligations"]).len(),
        1
    );
    let mut form = json!({"source":"telegram","id":"page","meta":{"form_id":"12"},"from":"user","text":"answer"});
    assert_eq!(
        st.to_main_form(&mut form, &(), now)?.unwrap()["note"],
        "a page answer (form 12): to the main"
    );
    assert_eq!(h.0.lock().unwrap().last().unwrap(), "own");
    let mut fyi = json!({"id":"mesh-65","source":"mesh","from":"bot","text":"body","ledger_text":"unabridged"});
    let summary = json!({"target":"main","ledgerSummary":true,"rule":"ledger\nflag"});
    let item = st.to_main(&mut fyi, &summary, false, now)?.unwrap();
    let r = st.journal.get("msg", &item)?.unwrap();
    assert_eq!(
        r["notif"]["params"]["content"],
        "• 12-05 10:00｜分流器｜ledger flag｜來自 bot｜全文：ledger_query(text=\"mesh-65\")"
    );
    assert_eq!(r["reason"], "batched");
    assert!(st.item_owed(&r));
    assert!(fs::read_to_string(folder.join("ledger.jsonl"))?.contains("unabridged"));
    assert_eq!(
        st.to_main(&mut fyi, &summary, false, now + 1)?.unwrap(),
        item
    );
    assert!(to_main::hop_warning(&json!(5), &json!("mesh-64"), 6).contains("message(64)"));
    fs::remove_dir_all(folder)?;
    Ok(())
}
#[test]
fn returned_mail_keeps_its_own_note_and_clock() -> Res<()> {
    let folder = temp();
    let h = Arc::new(Hooks::default());
    let mut st = test_state(&folder, &h)?;
    let now = timing::date("2026-12-05T02:00:00Z").unwrap();
    for id in ["one", "two", "deferred", "pending"] {
        let ob = match id {
            "deferred" => json!({"kind":"main","id":"d","handoff":id,"state":"open","defer":true}),
            "pending" => {
                json!({"kind":"main","id":"p","handoff":id,"state":"open","attention":{"at":now,"urgency":"now"}})
            }
            _ => {
                json!({"kind":"main","id":"o","handoff":id,"state":"met","item":id,"attention":{"at":now,"urgency":"can_wait"}})
            }
        };
        st.journal.write(now,"event",id,if ob["state"]=="met"{"closed"}else{"open"},json!({"obligations":[ob],"onsen_items":[{"kind":"mail","onsen_item_id":id,"note":format!("{id} note")}]}),&[])?;
        st.journal.write(
            now,
            "msg",
            id,
            "done",
            json!({"reason":"daemon-restart"}),
            &[],
        )?;
    }
    drop(st);
    let mut st = test_state(&folder, &h)?;
    for id in ["two", "one", "deferred", "pending"] {
        let mut ev = json!({"id":"incoming","source":"mesh","line":"mail","from":"peer","text":"body","notif":{"params":{"content":"body"}},"onsen_items":[{"kind":"mail","onsen_item_id":id,"onsen_version":8,"main":true,"reason":"not_taken"}]});
        if id == "pending" {
            ev["onsen_items"][0]["note"] = json!("preserve")
        }
        let d = st.main_shortcut(&mut ev, &(), now + 1000)?.unwrap();
        assert_eq!(ev["id"], id);
        assert_eq!(d["batch"], id == "deferred");
        let e = st.journal.get("event", id)?.unwrap();
        let msg = st
            .journal
            .get("msg", s(&e["obligations"][0]["item"]))?
            .unwrap();
        assert!(st.item_owed(&msg));
        assert!(msg.get("wake_at").is_none());
        assert_eq!(msg["event"], id);
        if id == "deferred" {
            assert_eq!(msg["reason"], "batched");
            assert_eq!(
                msg["onsen_items"][0]["route_note"],
                "分流：已交主線，併批（車道交回主線）"
            )
        } else {
            assert_eq!(msg["attention"]["at"], now);
            if id == "pending" {
                assert_eq!(msg["onsen_items"][0]["note"], "preserve")
            } else {
                assert_eq!(
                    msg["notif"]["params"]["content"],
                    format!("{id} note\nbody")
                )
            }
        }
    }
    fs::remove_dir_all(folder)?;
    Ok(())
}

#[test]
fn form_keeps_main_under_wall_and_binds_only_this_agent() -> Res<()> {
    struct Busy;
    impl decision::Inputs for Busy {
        fn status(&self) -> Option<V> {
            Some(json!({"state":"busy"}))
        }
    }
    let p = temp();
    let second = temp();
    let h = Arc::new(Hooks::default());
    let mut st = test_state(&p, &h)?;
    let mut other = test_state(&second, &Arc::new(Hooks::default()))?;
    other.agent = "kot".into();
    st.main.as_mut().unwrap()["state"] = json!("in_turn");
    st.wall_active = true;
    fs::write(p.join("router.json"), fleet::ROUTER)?;
    let mut ev = json!({"id":"tg-12-23","source":"telegram","from":"user","text":"in Onsen","meta":{"via":"onsen","chat_id":"12","message_id":"23"},"onsen_items":[{"kind":"message","onsen_item_id":"x","onsen_version":1,"from_kind":"human"}]});
    let d = st.to_main_form(&mut ev, &Busy, 9000)?.unwrap();
    assert_eq!(d["target"], "main");
    assert_eq!(ev["id"], "item-x-v1");
    assert_eq!(st.by_key("tg", "tg:12")?.unwrap()["lane"], "main");
    assert!(other.by_key("tg", "tg:12")?.is_none());
    assert_eq!(h.0.lock().unwrap().as_slice(), ["own"]);
    let r = &st.journal.pending("msg")[0];
    assert_eq!(r["kind"], "joey");
    assert!(r.get("reason").is_none());
    assert_eq!(other.journal.message_count, 0);
    let route: V = serde_json::from_str(&fs::read_to_string(p.join("routing.jsonl"))?)?;
    assert_eq!(route["decided_by"], "new");
    assert!(route["thread"].is_null());
    fs::remove_dir_all(p)?;
    fs::remove_dir_all(second)?;
    Ok(())
}
