use super::*;
use std::{fs, path::PathBuf};
const A: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
struct Lab {
    ws: PathBuf,
    actor: Handle,
    store: Store,
}
impl Drop for Lab {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.ws);
    }
}
impl Lab {
    async fn new() -> Self {
        let ws = std::env::temp_dir().join(crate::onsen::uuid());
        fs::create_dir_all(ws.join(".lanes")).unwrap();
        fs::create_dir_all(ws.join("sessions")).unwrap();
        fs::write(ws.join(".lanes/main-expected"), A).unwrap();
        let store = Store::open(PathBuf::from(":memory:").as_path()).unwrap();
        let mut cfg: crate::config::AgentConf = toml::from_str("name='test'").unwrap();
        cfg.claude_config_dir = Some(ws.clone());
        cfg.usage_wall_dir = Some(ws.join("keeper"));
        cfg.onsen_sessions_dir = Some(ws.join("sessions"));
        let actor = spawn(
            "test".into(),
            store.clone(),
            Deps {
                workspace: Some(ws.clone()),
                settings: Some(cfg),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let _ = actor.snapshot().await;
        Self { ws, actor, store }
    }
    async fn hook(&self, name: &str, extra: Value) -> Answer {
        let mut ev = json!({"event":name,"pid":std::process::id(),"session_id":A});
        ev.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        self.actor.hook(serde_json::from_value(ev).unwrap()).await
    }
    async fn enqueue(&self, key: &str, meta: Value) {
        assert!(
            self.actor
                .enqueue(NewItem {
                    key: key.into(),
                    body: "content".into(),
                    kind: "test".into(),
                    meta
                })
                .await
        )
    }
}
#[tokio::test]
async fn only_a_registered_process_and_session_drive_the_turn() {
    let l = Lab::new().await;
    l.hook("UserPromptSubmit", json!({"pid":null,"prompt_id":"P"}))
        .await;
    assert!(l.actor.snapshot().await["main_pid"].is_null());
    l.hook(
        "UserPromptSubmit",
        json!({"prompt_id":"P","pid":std::process::id().to_string()}),
    )
    .await;
    l.hook("Stop", json!({"pid":701,"prompt_id":"P"})).await;
    l.hook("UserPromptSubmit", json!({"session_id":B,"prompt_id":"Q"}))
        .await;
    assert_eq!(l.actor.snapshot().await["turn"], "P");
    l.hook("SessionStart", json!({})).await;
    assert_eq!(l.actor.snapshot().await["turn"], "P");
    l.hook("SessionEnd", json!({"reason":"clear"})).await;
    l.hook("UserPromptSubmit", json!({"prompt_id":"Q"})).await;
    assert!(l.actor.snapshot().await["turn"].is_null());
    l.hook("SessionStart", json!({"source":"clear","session_id":B}))
        .await;
    l.hook("SessionEnd", json!({"reason":"clear"})).await;
    assert_eq!(l.actor.snapshot().await["session"], B);
    assert_eq!(
        fs::read_to_string(l.ws.join(".lanes/main-expected")).unwrap(),
        B
    );
}
#[tokio::test]
async fn ownership_reconnect_refusal_and_acceptance() {
    let replacement = i64::from(unsafe { libc::getppid() });
    let l = Lab::new().await;
    l.hook("SessionStart", json!({})).await;
    let mut stream = l.actor.stream("tg", "T".into(), None).await.unwrap();
    l.actor
        .tx
        .send(Msg::StreamPeer("tg:T".into(), 1, replacement))
        .await
        .unwrap();
    assert_eq!(
        stream.recv().await.unwrap()["method"],
        "notifications/tools/list_changed"
    );
    l.hook("SessionStart", json!({"pid":replacement,"session_id":B}))
        .await;
    l.hook("SessionEnd", json!({})).await;
    drop(stream);
    let mut again = l.actor.stream("tg", "T".into(), None).await.unwrap();
    assert!(l.actor.authority("tg", "T").await.denied);
    fs::write(l.ws.join(".lanes/main-expected"), B).unwrap();
    l.hook("SessionStart", json!({"pid":replacement,"session_id":B}))
        .await;
    assert!(l.actor.authority("tg", "T").await.positive);
    assert_eq!(
        again.recv().await.unwrap()["method"],
        "notifications/tools/list_changed"
    );
    l.actor.close_stream("tg", "T".into()).await;
    assert!(!l.actor.authority("tg", "T").await.positive);
}
#[tokio::test]
async fn child_denials_and_watch_evidence() {
    let l = Lab::new().await;
    for tool in ["mcp__telegram__watch_keep", "mcp__telegram__reply"] {
        let Answer::Check(result) = l
            .hook("PreToolUse", json!({"agent_id":"child1","tool_name":tool}))
            .await
        else {
            panic!()
        };
        assert_eq!(result["hookSpecificOutput"]["permissionDecision"], "deny");
    }
    l.hook("UserPromptSubmit", json!({"prompt_id":"P"})).await;
    l.hook("PreToolUse", json!({"prompt_id":"P","tool_name":"Agent"}))
        .await;
    l.enqueue("d7", json!({})).await;
    assert_eq!(
        l.hook("PostToolUse", json!({"sub":true,"prompt_id":"Q"}))
            .await,
        Answer::Nothing
    );
    let state = l.actor.snapshot().await;
    assert_eq!(state["queued"], 1);
    assert_eq!(state["tool_open"], "Agent");
    l.hook("PostToolUse",json!({"tool_name":"watch_keep","prompt_id":"P","tool_input":{"command":"marker-C"},"tool_response":"marker-R"})).await;
    let Answer::Check(check) = l
        .hook(
            "PreToolUse",
            json!({"prompt_id":"P","tool_name":"tg__reply"}),
        )
        .await
    else {
        panic!()
    };
    assert!(!check.to_string().contains("marker-"));
    assert_eq!(check["turn"]["calls"][0]["result"], "null");
}

#[tokio::test]
async fn private_watch_waits_for_supply_and_completes_once() {
    let l = Lab::new().await;
    assert!(
        !l.actor
            .watch_notice("17", "watch_keep「A」\nsecret-tail-17".into())
            .await
    );
    assert!(!l.actor.watch_notice("17", "duplicate".into()).await);
    let body: String = l
        .store
        .call(|c| {
            c.query_row("SELECT body FROM item WHERE key='watch-keep-17'", [], |r| {
                r.get(0)
            })
        })
        .await
        .unwrap();
    assert_eq!(body, "watch_keep");
    l.hook("UserPromptSubmit", json!({"prompt_id":"P"})).await;
    let Answer::Block(text) = l.hook("Stop", json!({"prompt_id":"P"})).await else {
        panic!()
    };
    assert_eq!(text.matches("secret-tail-17").count(), 1);
    l.hook("Stop", json!({"prompt_id":"P","phase":"final"}))
        .await;
    assert!(l.actor.watch_notice("17", "duplicate".into()).await);
    assert_eq!(l.actor.snapshot().await["queued"], 0);
}
#[tokio::test]
async fn task_text_cannot_bind_and_continuation_preserves_parent_facts() {
    let l = Lab::new().await;
    l.hook("UserPromptSubmit", json!({"prompt_id":"P"})).await;
    l.enqueue("d7", json!({})).await;
    l.hook("PostToolUse", json!({"prompt_id":"P","tool_name":"Bash"}))
        .await;
    l.hook(
        "UserPromptSubmit",
        json!({"prompt_id":"P","prompt":"<task-notification>did=\"d7\"</task-notification>"}),
    )
    .await;
    assert_eq!(l.actor.snapshot().await["queued"], 1);
    l.hook(
        "UserPromptSubmit",
        json!({"prompt_id":"P","channel_dids":[" d7, d7 "]}),
    )
    .await;
    assert_eq!(l.actor.snapshot().await["bound"], 1);
    let Answer::Check(facts) = l
        .hook(
            "PreToolUse",
            json!({"prompt_id":"P","tool_name":"tg__reply"}),
        )
        .await
    else {
        panic!()
    };
    assert_eq!(facts["turn"]["calls"][0]["name"], "Bash");
    l.hook("Stop", json!({"prompt_id":"P","phase":"final"}))
        .await;
    l.hook("UserPromptSubmit", json!({"prompt_id":"P"})).await;
    assert_eq!(l.actor.snapshot().await["bound"], 1);
}
#[tokio::test]
async fn only_the_mains_own_regular_record_proves_post() {
    let l = Lab::new().await;
    let path = l.ws.join("a.jsonl");
    let row = json!({"type":"assistant","sessionId":A,"promptId":"P","message":{"content":[{"type":"tool_use","id":"u1"}]}});
    fs::write(&path, row.to_string()).unwrap();
    assert_eq!(main_tool_use(&path, Some(A), Some("P"), "u1"), "not_found");
    assert_eq!(main_tool_use(&path, None, None, " "), "missing_id");
    assert_eq!(main_tool_use(&l.ws, None, None, "u1"), "unreadable");
    l.hook(
        "UserPromptSubmit",
        json!({"prompt_id":"P","transcript_path":path}),
    )
    .await;
    l.enqueue("k", json!({})).await;
    fs::write(&path, format!("{row}\n")).unwrap();
    let event = json!({"prompt_id":"P","transcript_path":l.ws.join("fake"),"tool_use_id":"u1"});
    assert_eq!(
        l.hook("PostToolUseFailure", event.clone()).await,
        Answer::Nothing
    );
    assert!(matches!(
        l.hook("PostToolUse", event).await,
        Answer::Context(_)
    ));
}

#[tokio::test]
async fn full_stream_reoffers_once_when_capacity_returns() {
    let l = Lab::new().await;
    l.hook("SessionStart", json!({})).await;
    let mut stream = l.actor.stream("tg", "T".into(), None).await.unwrap();
    l.actor
        .tx
        .send(Msg::StreamPeer(
            "tg:T".into(),
            1,
            i64::from(std::process::id()),
        ))
        .await
        .unwrap();
    tokio::time::sleep(STREAM_READY + Duration::from_millis(20)).await;
    for _ in 0..64 {
        l.hook("SessionStart", json!({})).await;
    }
    assert_eq!(stream.len(), 64);
    l.enqueue("program", json!({})).await;
    for _ in 0..2 {
        l.actor.tx.send(Msg::Wake).await.unwrap();
    }
    assert_eq!(l.actor.snapshot().await["offered"], 0);
    stream.recv().await.unwrap();
    tokio::time::timeout(Duration::from_secs(2), async {
        while l.actor.snapshot().await["offered"] != 1 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let mut writes = vec![];
    while let Ok(v) = stream.try_recv() {
        if v["method"] == "notifications/claude/channel" {
            writes.push(v);
        }
    }
    assert_eq!(writes.len(), 1);
    assert_eq!(writes[0]["params"]["meta"]["did"], "program");
}

#[tokio::test]
async fn newer_version_edits_only_queued_delivery_and_preserves_main_note() {
    let l = Lab::new().await;
    l.enqueue(
        "old",
        json!({"onsen_items":[{"onsen_item_id":"X","onsen_version":4,"main":true,"note":"N"}]}),
    )
    .await;
    for (v, text) in [(5, "blue"), (5, "stale"), (4, "older")] {
        l.actor.waiting(vec![Row{id:"X".into(),kind:"mail".into(),version:v,raw:json!({"updated_at":"now","events":[{"kind":"edited"}],"payload":{"text":text}})}]).await;
    }
    assert_eq!(l.actor.snapshot().await["waiting"], 0);
    let body: String = l
        .store
        .call(|db| db.query_row("SELECT body FROM item WHERE key='old'", [], |r| r.get(0)))
        .await
        .unwrap();
    assert_eq!(body, "N\nblue");
    l.enqueue("message", json!({"chat_id":"c","message_id":23}))
        .await;
    assert_eq!(
        l.actor
            .edit_queued("c".into(), "23".into(), "blue".into(), json!("T"))
            .await,
        ["message"]
    );
    l.hook(
        "UserPromptSubmit",
        json!({"prompt_id":"P","channel_dids":["message"]}),
    )
    .await;
    assert!(l
        .actor
        .edit_queued("c".into(), "23".into(), "other".into(), json!("T"))
        .await
        .is_empty());
}

fn person_row(id: &str) -> Row {
    Row {
        id: id.into(),
        kind: "notice".into(),
        version: 1,
        raw: json!({"conversation_id":8,"message_id":id,"from_kind":"human","from":"other","reason":"usage_limit","payload":{"text":"web"}}),
    }
}
#[tokio::test]
async fn fresh_person_uses_own_stream_while_busy_under_a_wall() {
    let l = Lab::new().await;
    l.hook("UserPromptSubmit", json!({"prompt_id":"P"})).await;
    let mut stream = l.actor.stream("tg", "mine".into(), None).await.unwrap();
    let mut other = l.actor.stream("tg", "other".into(), None).await.unwrap();
    for (key, no, pid) in [
        ("mine", 1, i64::from(std::process::id())),
        ("other", 2, 701),
    ] {
        l.actor
            .tx
            .send(Msg::StreamPeer(format!("tg:{key}"), no, pid))
            .await
            .unwrap();
    }
    l.actor.waiting(vec![person_row("41")]).await;
    assert_eq!(l.actor.snapshot().await["waiting"], 1);
    assert!(stream.try_recv().is_err());
    let recv = |mut stream: mpsc::Receiver<Value>| async move {
        let note = tokio::time::timeout(Duration::from_secs(4), stream.recv())
            .await
            .unwrap()
            .unwrap();
        (stream, note)
    };
    let (stream, note) = recv(stream).await;
    assert_eq!(note["params"]["meta"]["chat_id"], "onsen:8");
    assert_eq!(note["params"]["meta"]["message_id"], "form-41");
    assert_eq!(l.actor.snapshot().await["turn"], "P");
    l.hook("StopFailure", json!({"prompt_id":"P","error":"rate_limit"}))
        .await;
    l.actor
        .waiting(vec![person_row("41"), person_row("42")])
        .await;
    let (mut stream, note) = recv(stream).await;
    assert_eq!(note["params"]["meta"]["did"], "o42");
    assert_eq!(l.actor.snapshot().await["waiting"], 1);
    assert!(stream.try_recv().is_err());
    while let Ok(msg) = other.try_recv() {
        assert_ne!(msg["method"], "notifications/claude/channel");
    }
    l.actor
        .waiting_group(vec![person_row("43"), person_row("44")])
        .await;
    let (mut stream, note) = recv(stream).await;
    assert_eq!(note["params"]["meta"]["did"], "o43,o44");
    assert_eq!(l.actor.snapshot().await["waiting"], 1);
    let saved:i64=l.store.call(|db|db.query_row("SELECT count(*) FROM pf7_ref WHERE json_extract(binding,'$.delivery_ids')='[\"43\",\"44\"]'",[],|r|r.get(0))).await.unwrap();
    assert_eq!(saved, 2);
    assert!(stream.try_recv().is_err());
}

#[tokio::test]
async fn successful_stop_clears_a_wall_across_replacement() {
    let replacement = unsafe { libc::getppid() };
    let l = Lab::new().await;
    l.hook("UserPromptSubmit", json!({"prompt_id":"P"})).await;
    l.hook(
        "StopFailure",
        json!({"prompt_id":"P","error":"billing_error"}),
    )
    .await;
    let clocks = || async {
        l.store
            .call(|c| {
                c.query_row(
                    "SELECT since,refusal FROM pf7_wall WHERE agent='test'",
                    [],
                    |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
                )
                .optional()
            })
            .await
            .unwrap()
    };
    let first = clocks().await;
    let (_, refusal) = first.unwrap();
    let clear = refusal.div_euclid(1000) * 1000;
    l.actor.keeper_changed(Some(clear)).await;
    let _ = l.actor.snapshot().await;
    let saved: i64 = l
        .store
        .call(|db| {
            db.query_row(
                "SELECT json_extract(detail,'$.observed') FROM pf7_wall WHERE agent='test'",
                [],
                |r| r.get(0),
            )
        })
        .await
        .unwrap();
    assert_eq!(saved, clear);
    fs::write(l.ws.join(".lanes/main-expected"), B).unwrap();
    l.hook("SessionStart", json!({"session_id":B,"pid":replacement}))
        .await;
    assert_eq!(clocks().await, first);
    l.hook(
        "UserPromptSubmit",
        json!({"session_id":B,"pid":replacement,"prompt_id":"Q"}),
    )
    .await;
    l.hook(
        "Stop",
        json!({"session_id":B,"pid":replacement,"prompt_id":"Q","phase":"final"}),
    )
    .await;
    assert!(clocks().await.is_none());
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn matching_busy_registry_file_repairs_a_missed_start() {
    let l = Lab::new().await;
    let pid = i64::from(std::process::id());
    let start = crate::pf7_proc::stat(pid, 19).unwrap();
    let row = json!({"kind":"interactive","sessionId":A,"pid":pid,"status":"busy","procStart":start,"cwd":l.ws});
    fs::write(
        l.ws.join("sessions").join(format!("{pid}.json")),
        row.to_string(),
    )
    .unwrap();
    tokio::time::timeout(Duration::from_secs(7), async {
        loop {
            let s = l.actor.snapshot().await;
            if s["main_pid"] == pid {
                assert_eq!(s["session"], A);
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn named_unowned_resume_keeps_original_stop_during_a_new_prompt() {
    let l = Lab::new().await;
    assert!(l.actor.enqueue(NewItem{key:"carry".into(),kind:"resume".into(),body:"first".into(),
        meta:json!({"user":"test","awaiting_input":true,"onsen_items":[{"kind":"resume","from":"test","onsen_item_id":"R","onsen_version":5}]})}).await);
    l.hook(
        "UserPromptSubmit",
        json!({"prompt_id":"P","channel_dids":["R"]}),
    )
    .await;
    assert_eq!(l.actor.snapshot().await["bound"], 1);
    l.hook("Stop", json!({"prompt_id":"P","phase":"final"}))
        .await;
    l.hook("UserPromptSubmit", json!({"prompt_id":"Q"})).await;
    let data: String = l
        .store
        .call(|c| {
            c.query_row(
                "SELECT receipt FROM pf7_resume WHERE agent='test' AND item='R'",
                [],
                |r| r.get(0),
            )
        })
        .await
        .unwrap();
    let receipt: Value = serde_json::from_str(&data).unwrap();
    assert_eq!(receipt["session"], A);
    assert_eq!(receipt["prompt"], "P");
    assert_eq!(receipt["text"], "first");
    assert_eq!(receipt["stop"]["session_id"], "main");
}

#[tokio::test]
async fn private_results_cannot_be_exposed_before_resupply_after_restart() {
    let l = Lab::new().await;
    l.actor
        .watch_notice("91", "watch_keep「job」\nfull body".into())
        .await;
    let mut cfg: crate::config::AgentConf = toml::from_str("name='test'").unwrap();
    cfg.usage_wall_dir = Some(l.ws.join("keeper"));
    cfg.onsen_sessions_dir = Some(l.ws.join("sessions"));
    let new = spawn(
        "test".into(),
        l.store.clone(),
        Deps {
            settings: Some(cfg),
            workspace: Some(l.ws.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let prompt = |p: &str| HookEvent {
        event: "UserPromptSubmit".into(),
        pid: Some(i64::from(std::process::id())),
        session_id: Some(A.into()),
        prompt_id: Some(p.into()),
        ..Default::default()
    };
    new.hook(prompt("P")).await;
    assert_eq!(
        new.hook(HookEvent {
            event: "Stop".into(),
            ..prompt("P")
        })
        .await,
        Answer::Nothing
    );
    assert_eq!(new.snapshot().await["queued"], 1);
    new.resupply("test", &l.store).await;
    new.hook(prompt("Q")).await;
    let Answer::Block(t) = new
        .hook(HookEvent {
            event: "Stop".into(),
            ..prompt("Q")
        })
        .await
    else {
        panic!()
    };
    assert_eq!(t.matches("full body").count(), 1);
}

// ---- Epeius's review tests (mesh 71773 / 71862)
async fn note_in(stream: &mut mpsc::Receiver<Value>, secs: u64) -> Option<Value> {
    let end = tokio::time::Instant::now() + Duration::from_secs(secs);
    loop {
        match tokio::time::timeout_at(end, stream.recv()).await {
            Ok(Some(n)) if n["method"] == "notifications/claude/channel" => return Some(n),
            Ok(Some(_)) => continue,
            _ => return None,
        }
    }
}
fn versioned(id: &str, v: i64) -> Row { let mut r = person_row(id); r.version = v; r.raw["version"] = json!(v); r }
#[tokio::test]
async fn ep_wall_clear_pushes_the_refused_message_to_an_idle_main() {
    let l = Lab::new().await;
    l.hook("SessionStart", json!({})).await;
    let mut s = l.actor.stream("tg", "mine".into(), None).await.unwrap();
    l.actor.tx.send(Msg::StreamPeer("tg:mine".into(), 1, i64::from(std::process::id()))).await.unwrap();
    l.actor.waiting(vec![versioned("41", 1)]).await;
    assert!(note_in(&mut s, 5).await.is_some(), "first push");
    l.hook("UserPromptSubmit", json!({"prompt_id":"P","prompt":"<channel did=\"o41\">"})).await;
    l.hook("StopFailure", json!({"prompt_id":"P","error":"rate_limit"})).await;
    l.actor.waiting(vec![versioned("41", 3)]).await;
    assert!(note_in(&mut s, 3).await.is_none(), "refused by this process: held");
    fs::create_dir_all(l.ws.join("keeper")).unwrap();
    let t = |ms: i64| crate::onsen::iso(now_ms() + ms);
    fs::write(l.ws.join("keeper/x.json"), json!({"agent":"test","episode":"e","in_wall":false,"updated_at":t(0),"cleared_at":t(1500),"last_wall_at":t(-5000)}).to_string()).unwrap();
    assert!(note_in(&mut s, 15).await.is_some(), "the keeper's clear pushes it with no other event");
}
#[tokio::test]
async fn ep_after_clear_the_message_reaches_the_new_session() {
    let l = Lab::new().await;
    l.hook("SessionStart", json!({})).await;
    let mut s = l.actor.stream("tg", "mine".into(), None).await.unwrap();
    l.actor.tx.send(Msg::StreamPeer("tg:mine".into(), 1, i64::from(std::process::id()))).await.unwrap();
    l.actor.waiting(vec![versioned("51", 1)]).await;
    assert!(note_in(&mut s, 5).await.is_some());
    l.hook("SessionEnd", json!({"reason":"clear"})).await;
    l.hook("SessionStart", json!({"source":"clear","session_id":B})).await;
    l.actor.waiting(vec![versioned("51", 3)]).await;
    assert!(note_in(&mut s, 5).await.is_some(), "offered again: pushed into the new session");
}
#[tokio::test]
async fn ep_a_stream_whose_process_lookup_failed_still_gets_the_message() {
    let l = Lab::new().await;
    l.hook("SessionStart", json!({})).await;
    // the lookup gave no answer (3 s timeout on a loaded machine): no StreamPeer ever comes
    let mut s = l.actor.stream("tg", "mine".into(), None).await.unwrap();
    l.actor.waiting(vec![versioned("61", 1)]).await;
    assert!(note_in(&mut s, 45).await.is_some(), "an idle main with one open stream, held for ever");
}
#[tokio::test]
async fn ep_many_messages_go_in_at_once_while_offers_are_held() {
    let l = Lab::new().await;
    l.hook("UserPromptSubmit", json!({"prompt_id":"P"})).await;
    let mut s = l.actor.stream("tg", "mine".into(), None).await.unwrap();
    l.actor.tx.send(Msg::StreamPeer("tg:mine".into(), 1, i64::from(std::process::id()))).await.unwrap();
    l.actor.hold_offers(60_000).await;
    tokio::time::sleep(Duration::from_millis(2700)).await;
    l.actor.waiting((71..81).map(|i| versioned(&i.to_string(), 1)).collect()).await;
    let t0 = std::time::Instant::now();
    for _ in 0..10 { assert!(note_in(&mut s, 2).await.is_some()); }
    eprintln!("ten messages in {:?}", t0.elapsed());
}
#[tokio::test]
async fn ep_a_message_only_queued_in_a_session_that_ends_is_delivered_to_the_next() {
    use std::io::Write;
    let l = Lab::new().await;
    let path = l.ws.join(format!("{A}.jsonl"));
    fs::write(&path, "").unwrap();
    let rec = |v: Value| { let mut f = fs::OpenOptions::new().append(true).open(&path).unwrap(); writeln!(f, "{v}").unwrap(); };
    l.hook("SessionStart", json!({"transcript_path": path})).await;
    let mut s = l.actor.stream("tg", "mine".into(), None).await.unwrap();
    l.actor.tx.send(Msg::StreamPeer("tg:mine".into(), 1, i64::from(std::process::id()))).await.unwrap();
    l.hook("UserPromptSubmit", json!({"prompt_id":"P","transcript_path": path})).await;
    l.actor.waiting(vec![versioned("81", 1)]).await;
    assert!(note_in(&mut s, 5).await.is_some());
    // Claude Code took it into its queue; the answer that was already being written goes on. The model has not read it.
    rec(json!({"type":"queue-operation","operation":"enqueue","timestamp":crate::onsen::iso(now_ms()),"content":"<channel source=\"telegram\" did=\"o81\">\nx\n</channel>"}));
    tokio::time::sleep(Duration::from_millis(300)).await;
    rec(json!({"type":"assistant","timestamp":crate::onsen::iso(now_ms()),"message":{"role":"assistant","model":"m","content":[{"type":"text","text":"older answer"}]}}));
    tokio::time::sleep(Duration::from_millis(4500)).await;
    // The session ends with the message still in its queue (/clear, a restart).
    l.hook("SessionEnd", json!({"reason":"clear"})).await;
    l.hook("SessionStart", json!({"source":"clear","session_id":B,"transcript_path": l.ws.join(format!("{B}.jsonl"))})).await;
    tokio::time::sleep(Duration::from_millis(4000)).await;
    eprintln!("after: {}", l.actor.snapshot().await);
    let states: Vec<String> = l.store.call(|c| { let mut q = c.prepare("SELECT onsen_item||':'||state FROM item")?; let r = q.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<Vec<String>>>()?; Ok(r) }).await.unwrap();
    eprintln!("rows: {states:?}");
    l.actor.waiting(vec![versioned("81", 3)]).await;
    assert!(note_in(&mut s, 100).await.is_some(), "never read, and never delivered again");
}
