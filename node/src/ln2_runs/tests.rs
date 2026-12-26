use super::*;
use std::os::unix::fs::PermissionsExt;
struct Temp(PathBuf);
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
#[derive(Default)]
struct Fake {
    rows: Mutex<Vec<(String, V)>>,
    answers: Mutex<HashMap<String, V>>,
}
impl Fake {
    fn set(&self, k: &str, v: V) {
        self.answers.lock().unwrap().insert(k.into(), v);
    }
    fn rows(&self, k: &str) -> Vec<V> {
        self.rows
            .lock()
            .unwrap()
            .iter()
            .filter(|r| r.0 == k)
            .map(|r| r.1.clone())
            .collect()
    }
}
impl Bridge for Fake {
    fn local(&self, op: &str, v: V) -> V {
        self.rows.lock().unwrap().push((op.into(), v.clone()));
        self.answers
            .lock()
            .unwrap()
            .get(op)
            .cloned()
            .unwrap_or_else(|| match op {
                "owns" | "canReceive" => true.into(),
                "lightEv" => v,
                _ => V::Null,
            })
    }
    fn invoke(&self, op: &str, v: V) -> BoxFuture<'_, Result<V, String>> {
        let mut r = self.local(op, v.clone());
        if op == "receiveForSession" && r.is_null() {
            r = json!({"given":list(&v["refs"]).iter().map(|r|&r["onsen_item_id"]).collect::<Vec<_>>()})
        }
        Box::pin(async move {
            if r.is_null() {
                Err("unavailable".into())
            } else {
                Ok(r)
            }
        })
    }
}
fn setup() -> (Temp, Lanes, Arc<Fake>) {
    let ws = std::env::temp_dir().join(format!("onwtest-n2-{}", crate::onsen::uuid()));
    fs::create_dir_all(&ws).unwrap();
    let mut conf: AgentConf = toml::from_str("name='a'\ntg_port=12345").unwrap();
    conf.workspace = Some(ws.clone());
    conf.lanes_claude_bin = Some(ws.join("child"));
    let io = Arc::new(Fake::default());
    let owner = Lanes::new(&conf, None, io.clone());
    {
        let mut b = owner.lock();
        b.state = json!({"lanes":{"l":{"id":"l","kind":"reflex","runs":0,"session_id":"sid","thread":"th","transcript":ws.join("sid.jsonl")}}});
        b.queue.push(json!({"ev":{"id":"e","text":"hello","source":"mesh","onsen_items":[{"onsen_item_id":"X","kind":"call","from":"bob"}]},"lane":"l","state":"queued","attempts":0}));
    }
    (Temp(ws), owner, io)
}
fn install(b: &mut Book) -> mpsc::UnboundedReceiver<i32> {
    let (kill, rx) = mpsc::unbounded_channel();
    b.runs.insert(
        "l".into(),
        Live {
            bearer: "test-only".into(),
            tok: json!({"lane":"l","runId":"l.r1","evId":"e","closers":[]}),
            data: stream::Stream::new(&b.state["lanes"]["l"], &V::Null, 0),
            started: 0,
            kill,
            killed: false,
            exited: false,
        },
    );
    b.order.push("l".into());
    b.queue[0]["run"] = "l.r1".into();
    b.queue[0]["state"] = "leased".into();
    rx
}
#[tokio::test]
async fn settings_retry_then_lease_spawn_bind_and_timeout() {
    let (ws, owner, io) = setup();
    assert!(owner.start_run("e", true).unwrap().is_none());
    assert_eq!(io.rows("report")[0]["outcome"], "not_taken");
    assert_eq!(owner.lock().queue[0]["attempts"], 0);
    let bin = ws.0.join("child");
    fs::write(
        &bin,
        r#"#!/bin/sh
[ "$LANES_HTTP_PORT" = 12345 ] && [ "$ONLY" = yes ] && [ $# -gt 10 ] || exit 1
printf "%s\n" "$@" > argv
printf 'bad\n{"type":"result","result":"好"}\n{"type":"result","result":"not terminated"}'
exec /bin/sleep 5
"#,
    )
    .unwrap();
    fs::set_permissions(&bin, fs::Permissions::from_mode(0o700)).unwrap();
    io.set("launchSettings", json!("pin"));
    io.set("prepareRun",json!({"model":"test","prompt":"go","session":["--session-id","sid"],"turns":12,"usd":5,"tools":"Bash,Read,ToolSearch","system":"system","env":{"ONLY":"yes"}}));
    owner.lock().conf.lanes_max_run_ms = Some(250);
    assert_eq!(owner.start_run("e", true).unwrap().unwrap(), "l.r1");
    tokio::time::timeout(Duration::from_secs(3), async {
        while io.rows("childExit").is_empty() {
            tokio::time::sleep(Duration::from_millis(10)).await
        }
    })
    .await
    .unwrap();
    assert_eq!(io.rows("runRec")[0]["state"], "leased");
    assert_eq!(io.rows("runRec")[1]["state"], "running");
    let bind = &io.rows("bind")[0];
    assert_eq!(bind["turn"], "l.r1");
    assert_eq!(bind["session_id"], "l");
    assert_eq!(bind["outcome"], "in_session");
    let b = owner.lock();
    let l = &b.runs["l"];
    assert!(l.data.timed_out);
    assert_eq!(l.data.result, "好");
    assert_eq!(l.bearer.len(), 32);
    let mcp = b.dir.join("run/l.r1.mcp.json");
    assert_eq!(
        fs::metadata(&mcp).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert!(b.dir.join("run/sid/sid.pid").is_file());
    let args = fs::read_to_string(ws.0.join("argv")).unwrap();
    assert!(args.contains(
        "system\n--settings\npin\n--setting-sources\nproject,local\n--output-format\nstream-json\n"
    ));
    assert!(args.ends_with(
        "--max-turns\n12\n--max-budget-usd\n5\n--disallowedTools\nAskUserQuestion\nExitPlanMode\n"
    ));
}
#[test]
fn fresh_budget_ignores_reads_settles_transcript_and_warns_once() {
    let (ws, owner, _) = setup();
    let mut b = owner.lock();
    let mut rx = install(&mut b);
    b.conf.lanes_thread_budget = Some(1000);
    for i in 0..5 {
        b.consume("l","l.r1",json!({"type":"assistant","message":{"id":i.to_string(),"usage":{"cache_read_input_tokens":620000}}}),1)
    }
    assert!(rx.try_recv().is_err());
    fs::write(
        ws.0.join("sid.jsonl"),
        "{\"type\":\"assistant\",\"message\":{\"id\":\"3\",\"usage\":{\"output_tokens\":800}}}\n",
    )
    .unwrap();
    for n in [0, 1, 200, 300] {
        b.consume(
            "l",
            "l.r1",
            json!({"type":"assistant","message":{"id":"last","usage":{"input_tokens":n}}}),
            10,
        )
    }
    assert_eq!(jsonl(&b.steer_file("l", "in")).len(), 1);
    assert_eq!(rx.try_recv().unwrap(), libc::SIGTERM);
    assert!(rx.try_recv().is_err());
    assert_eq!(b.runs["l"].data.budget_stop, Some((1000, 10)));
}
#[test]
fn restart_journal_failed_then_unknown_and_remote_mutations() {
    let (_ws, owner, io) = setup();
    let mut b = owner.lock();
    let _rx = install(&mut b);
    for id in ["a", "b"] {
        b.consume("l","l.r1",json!({"type":"assistant","message":{"content":[{"type":"tool_use","id":id,"name":"Bash","input":{"command":"systemctl restart demo.service"}}]}}),0)
    }
    b.consume("l","l.r1",json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"a","content":"blocked"}]}}),1);
    b.finish_stream("l", None, Some("SIGKILL"));
    let r = io.rows("ledger");
    assert_eq!(r[2]["refs"]["ok"], false);
    assert_eq!(r[1]["refs"]["record"], r[3]["refs"]["settles"]);
    assert_eq!(r[3]["refs"]["state"], "unknown");
    assert_eq!(
        audit::restart("svc POST test.service/restart").unwrap(),
        "test.service"
    );
    let cmd="ssh -p 22 h 'cat a; docker compose restart x; touch /tmp/scratch'; rsync -an f h:dest; ssh h 'docker compose restart x'";
    assert_eq!(
        audit::remote(cmd)[0]["what"],
        json!(["docker compose restart"])
    );
    assert_eq!(
        audit::remote("ssh h <<'END'\nsudo systemctl restart x\nEND")[0]["what"][0],
        "systemctl restart"
    );
}
#[test]
fn blocked_evidence_is_per_target() {
    let (_ws, owner, _) = setup();
    let mut b = owner.lock();
    let _rx = install(&mut b);
    for target in ["a", "a", "b", "c", "d"] {
        b.blocked("l", &json!({"target":target}), 0);
    }
    let mut t = b.runs["l"].tok.clone();
    assert_eq!(
        evidence::blocked_line(&t),
        "〔系統〕這一趟 5 次寫入或指令被擋：a、b、c 等 4 個"
    );
    b.clear_blocked(&mut t, "Bash", &json!({"command":"cat a; echo ok > b"}));
    assert!(evidence::blocked_line(&t).contains("4 次"));
    b.clear_blocked(&mut t, "Write", &json!({"file_path":"a"}));
    assert!(evidence::blocked_line(&t).contains("2 次"))
}

#[tokio::test]
async fn active_incident_steers_whole_groups_and_resumes_in_window() {
    let (_ws, owner, io) = setup();
    let now = now_ms();
    let mut e = json!({"id":"e","source":"mesh","from":"alerts","tkey":{"thread":"th"},"refs":{"incident":"HOST"},"text":"alert 40","trigger":"alert-critical"});
    {
        let mut b = owner.lock();
        let _rx = install(&mut b);
        b.state["alert_senders"] = json!(["alerts"]);
        b.events["e"] = json!({"class":"alert","obligations":[{"kind":"joey","state":"open"}]});
        b.note_incident(&e, "l", now);
    }
    e["id"] = "next".into();
    e["text"] = "alert 41".into();
    e["onsen_items"] = (0..101)
        .map(|i| json!({"kind":"control","onsen_item_id":i.to_string()}))
        .collect::<Vec<_>>()
        .into();
    assert_eq!(
        owner.incident_merge(e.clone(), true, now).unwrap()["rule"],
        "incident-merge"
    );
    {
        let b = owner.lock();
        assert_eq!(b.events["e"]["obligations"][0]["due_at"], now + 45000);
        assert_eq!(
            jsonl(&b.steer_file("l", "in"))[0],
            json!({"id":"next","take":true,"run":"l.r1"})
        )
    }
    assert!(owner
        .take_steering("l".into(), "wrong".into(), vec!["next".into()])
        .await
        .is_empty());
    let v = owner
        .take_steering("l".into(), "test-only".into(), vec!["next".into()])
        .await;
    assert_eq!(v[0]["kind"], "merged");
    assert_eq!(
        io.rows("receiveForSession")
            .iter()
            .map(|v| list(&v["refs"]).len())
            .collect::<Vec<_>>(),
        vec![100, 1]
    );
    {
        let mut b = owner.lock();
        let out = b.steer_file("l", "out");
        append(&out, &json!({"id":"next","run":"old"})).unwrap();
        b.sync_steer("l", Some(0), now);
        assert!(b.queue[0]["extra"].is_null());
        append(
            &out,
            &json!({"id":"next","run":"l.r1","at":now,"event":"Stop"}),
        )
        .unwrap();
        b.sync_steer("l", Some(0), now + 200);
        assert_eq!(b.queue[0]["extra"][0]["id"], "next");
        b.runs.clear();
        b.queue.clear();
        b.state["lanes"]["l"]["last"] = iso(now).into();
        b.state["lanes"]["l"]["runs"] = 1.into();
    }
    assert!(owner
        .incident_merge(e.clone(), false, now + 20000)
        .is_some());
    assert!(owner.incident_merge(e, false, now + 600001).is_none());
}
#[tokio::test]
async fn hook_skips_stop_notices_and_marks_take_by_run() {
    let (_ws, owner, _) = setup();
    let path = owner.lock().steer_file("l", "in");
    let dir = owner.lock().dir.clone();
    let stop = json!({"hook_event_name":"Stop"});
    let tool = json!({"hook_event_name":"PostToolUse","tool_name":"Bash"});
    append(&path, &json!({"id":"sys","kind":"system","text":"limit"})).unwrap();
    assert!(hook::deliver(&dir, "l", 0, "", &stop).await.is_none());
    assert_eq!(
        hook::deliver(&dir, "l", 0, "", &tool).await.unwrap()["hookSpecificOutput"]
            ["additionalContext"],
        "〔系統通知｜車道上限〕limit"
    );
    assert!(hook::deliver(&dir, "l", 0, "", &tool).await.is_none());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        axum::serve(
            listener,
            axum::Router::new().route(
                "/lane-steer",
                axum::routing::post(|| async {
                    axum::Json(
                        json!({"items":[{"id":"m","run":"r","kind":"merged","text":"alert"}]}),
                    )
                }),
            ),
        )
        .await
        .unwrap()
    });
    append(&path, &json!({"id":"m","run":"r","take":true})).unwrap();
    assert_eq!(
        hook::deliver(&dir, "l", port, "local", &stop)
            .await
            .unwrap()["reason"],
        "這一輪先不要結束。alert"
    );
    assert!(hook::deliver(&dir, "l", port, "local", &stop)
        .await
        .is_none());
    server.abort();
}
#[tokio::test]
async fn ungranted_album_return_and_queue_local() {
    let (_ws, owner, io) = setup();
    {
        let mut b = owner.lock();
        let _rx = install(&mut b);
        b.state["steering"]["l"] = json!([{"run":"l.r1","ev":{"id":"album","onsen_items":[{"onsen_item_id":"a"},{"onsen_item_id":"b"}]}},{"run":"l.r1","ev":{"id":"local"}}])
    }
    io.set("receiveForSession", json!({"given":["a"]}));
    assert!(owner
        .take_steering("l".into(), "test-only".into(), vec!["album".into()])
        .await
        .is_empty());
    assert_eq!(io.rows("report")[0]["outcome"], "not_taken");
    let mut b = owner.lock();
    let left = b.settle_steering("l");
    b.queue_steering("l", left, "ended", 0);
    assert_eq!(b.queue[1]["ev"]["id"], "local");
    assert_eq!(b.queue[1]["priority"], 0);
    assert_eq!(io.rows("onGateOpen").len(), 1)
}
#[test]
fn all_tool_deadlines_and_live_pid_turn() {
    let (_ws, owner, io) = setup();
    let mut b = owner.lock();
    let mut rx = install(&mut b);
    b.consume("l","l.r1",json!({"type":"assistant","message":{"content":[{"type":"tool_use","name":"WebFetch","id":"f"},{"type":"tool_use","name":"Bash","id":"b","input":{"timeout":1000}}]}}),10);
    assert_eq!(b.running_lanes()[0]["tool"]["name"], "Bash");
    b.check_stalls(900000);
    assert!(rx.try_recv().is_err());
    b.consume("l","l.r1",json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"f"},{"type":"tool_result","tool_use_id":"b"}]}}),900001);
    b.check_stalls(1500001);
    assert!(rx.try_recv().is_err());
    b.check_stalls(1500002);
    b.check_stalls(1600000);
    assert_eq!(rx.try_recv().unwrap(), libc::SIGKILL);
    assert_eq!(io.rows("report").len(), 1);
    assert_eq!(io.rows("report")[0]["outcome"], "stuck");
    let a = json!({"turn":"P9","phase":"turn","main_pid":111});
    assert_eq!(
        b.identity("/lanes/not-main", &a, &json!({"pid":222}))["not_main"],
        true
    );
    assert_eq!(b.identity("/lanes/turn", &a, &V::Null)["main"], "P9");
    assert!(b.identity("/lanes/turn", &json!({"phase":"idle"}), &V::Null)["main"].is_null())
}

#[tokio::test]
async fn mcp_identity_schema_and_closers() {
    use axum::http::{HeaderMap, HeaderValue, Method};
    let (_ws, owner, io) = setup();
    let _rx = install(&mut owner.lock());
    let mut h = HeaderMap::new();
    h.insert(
        "authorization",
        HeaderValue::from_static("Bearer test-only"),
    );
    assert_eq!(
        owner.mcp(Method::POST, h.clone(), b"{}").await.status(),
        400
    );
    let init = owner
        .mcp(
            Method::POST,
            h.clone(),
            br#"[{"method":"initialize","id":1}]"#,
        )
        .await;
    assert_eq!(init.status(), 200);
    h.insert("mcp-session-id", init.headers()["mcp-session-id"].clone());
    let r = owner
        .mcp(
            Method::POST,
            h.clone(),
            br#"{"id":2,"method":"tools/list"}"#,
        )
        .await;
    assert_eq!(r.status(), 200);
    for kind in ["worker", "mail"] {
        let tools = schemas::tools(kind, true);
        assert_eq!(
            list(&tools)
                .iter()
                .filter(|t| s(&t["name"]).starts_with("mailbox_"))
                .count(),
            if kind == "mail" { 5 } else { 0 }
        );
        let receipt = list(&tools)
            .iter()
            .find(|t| t["name"] == "receipt")
            .unwrap();
        assert!(
            receipt["inputSchema"]["properties"]["call_id"].is_object()
                && receipt["inputSchema"]["properties"]["steps"].is_object()
        );
        let decide = list(&tools)
            .iter()
            .find(|t| t["name"] == "decide_later")
            .unwrap();
        assert!(decide["inputSchema"]["properties"]["ref"].is_null());
        assert!(decide["inputSchema"]["properties"]["urgent_because"].is_object())
    }
    io.set("laneTool", json!("refused"));
    io.set("deliveryWarning", json!("!"));
    let r = owner.call("l", "test-only", "send_to_agent", V::Null).await;
    assert_eq!(r["content"][0]["text"], "refused!");
    assert!(r["isError"].is_null());
    assert_eq!(
        owner.call("l", "test-only", "bogus", V::Null).await["isError"],
        true
    );
    {
        let b = owner.lock();
        let t = &b.runs["l"].tok;
        assert_eq!(t["closers"], json!(["send_to_agent"]));
        assert_eq!(t["calls"][0]["name"], "mcp__lane__reply_agent");
        assert!(yes(&t["mcpInitialized"]) && yes(&t["toolsListed"]) && yes(&t["toolCalled"]))
    }
    assert_eq!(
        owner.mcp(Method::DELETE, h.clone(), b"").await.status(),
        200
    );
    assert_eq!(owner.mcp(Method::POST, h, b"{}").await.status(), 404)
}
#[tokio::test]
async fn watch_uses_session_and_history_validates_before_io() {
    #[derive(Default)]
    struct Watch(Mutex<HashSet<String>>);
    impl Bridge for Watch {
        fn invoke(&self, _: &str, arg: V) -> BoxFuture<'_, Result<V, String>> {
            let first = self.0.lock().unwrap().insert(string(&arg["caller"]));
            Box::pin(async move { Ok(json!(if first { "first" } else { "same" })) })
        }
    }
    let w = Watch::default();
    for (sess, expected) in [("S1", "first"), ("S1", "same"), ("S2", "first")] {
        assert_eq!(
            read::watch(&w, sess, &json!({"changed":true})).await,
            expected
        )
    }
    let io = Fake::default();
    assert_eq!(
        read::history(&io, false, &json!({})).await.unwrap(),
        "chat_history：這個常駐程式沒有接上 Onsen。"
    );
    assert_eq!(
        read::history(&io, true, &json!({"id":"1","ids":"1,2"}))
            .await
            .unwrap_err(),
        "id、ids、id_range 請擇一。"
    );
    assert!(io.rows("readHistory").is_empty());
    assert!(read::history_validate(&json!({"limti":5}))
        .unwrap_err()
        .contains("你可能要用 limit"))
}
#[tokio::test]
async fn message_collision_and_unicode_pages() {
    let io = Fake::default();
    io.set("messageEvidence",json!({"saved":[{"number":8,"line":"mail","from":"b","to":"a","text":"mail"},{"number":8,"line":"call","from":"b","to":"a","text":"🌱".repeat(60001)}]}));
    assert_eq!(
        read::message(&io, None, "a", &json!({"id":8})).await,
        "通話和信件都有編號 8，請指定 mesh 8 或 mail-8。"
    );
    assert_eq!(
        read::message(&io, None, "a", &json!({"id":"mesh 8","part":2})).await,
        "b → a｜call｜時間不詳｜mesh 8\n🌱"
    );
    assert!(read::message(&io, None, "a", &json!({"id":"mesh 8"}))
        .await
        .contains("還有 1 字"));
}
#[tokio::test]
async fn ledger_folds_restarts_claim_has_owner_and_append_clears() {
    let (_ws, owner, io) = setup();
    let now = now_ms();
    let mut raw = vec![];
    for id in ["x", "y"] {
        raw.push(json!({"kind":"action","ts":iso(now),"refs":{"record":id}}));
        raw.push(json!({"kind":"action","ts":iso(now),"text":"restart db","refs":{"settles":id}}))
    }
    io.set("ledgerRows", json!(raw));
    {
        let mut b = owner.lock();
        let _rx = install(&mut b);
        assert!(b
            .query(&json!({"since":"-24h","text":"RESTART db"}), now)
            .contains("符合 2 筆"));
        assert!(b
            .claim("l", &json!("e"), &json!({"path":"foo","why":"note"}), now)
            .unwrap()
            .starts_with("claimed "));
        assert!(b
            .claim("b", &json!("f"), &json!({"path":"./foo"}), now)
            .unwrap()
            .contains("for \"note\""));
        b.release_claims("l", "done");
        assert!(b
            .claim("b", &json!("f"), &json!({"path":"./foo"}), now)
            .unwrap()
            .starts_with("claimed"));
        b.blocked("l", &json!({"target":"log.md"}), now);
    }
    io.set("appendTool", json!("added log.md"));
    owner
        .call("l", "test-only", "append_file", json!({"path":"log.md"}))
        .await;
    assert!(evidence::blocked_line(&owner.lock().runs["l"].tok).is_empty())
}
