use super::*;
use crate::{
    agent::{HookEvent, Msg},
    cmd2_test::Rig,
    mcp,
    onsen::iso,
};
use axum::{
    http::{HeaderMap, StatusCode},
    routing::post,
    Json, Router,
};
use std::sync::atomic::{AtomicI64, Ordering};
use tokio::sync::Notify;

const PATH: &str = "/v1/members/adam/controls";
fn args(cmd: &str) -> Value {
    json!({"command":cmd,"reason":" 交接好了 "})
}
fn item(cmd: &str) -> Value {
    json!({"id":"29","member":"adam","from":"adam","state":"waiting","kind":"control","session_id":"main",
        "payload":{"command":cmd,"turn_id":"p5","reason":"handoff"}})
}

async fn rpc(rig: &Rig, sid: &str, method: &str, params: Value) -> Value {
    let mut h = HeaderMap::new();
    h.insert("mcp-session-id", sid.parse().unwrap());
    let msg = json!({"id":5,"jsonrpc":"2.0","method":method,"params":params});
    let r = mcp::post(&rig.node, "adam", "tg", &h, msg, crate::pf7_proc::Socket::none()).await;
    assert_eq!(r.status(), 200);
    let bytes = axum::body::to_bytes(r.into_body(), 4_000_000)
        .await
        .unwrap();
    serde_json::from_slice::<Value>(&bytes).unwrap()["result"].clone()
}

#[tokio::test]
async fn live_get_ownership_schema_and_request_wire() {
    let (sent, mut seen) = mpsc::unbounded_channel();
    let rig = Rig::new(Router::new().route(
        PATH,
        post(
            move |headers: HeaderMap, Json(body): Json<Value>| async move {
                assert!(headers.get("Idempotency-Key").is_none());
                sent.send(body).unwrap();
                (StatusCode::CREATED, Json(json!({"data":{"id":"29"}})))
            },
        ),
    ))
    .await;
    let h = &rig.seat().handle;
    for sid in ["main", "lane"] {
        rig.node.remember_session("adam", "tg", sid)
    }
    let hook = |event: &str, prompt: Option<&str>| HookEvent {
        event: event.into(),
        pid: Some(77),
        session_id: Some("old".into()),
        prompt_id: prompt.map(str::to_owned),
        ..Default::default()
    };
    h.hook(hook("SessionStart", None)).await;
    let stream = h.stream("tg", "main".into(), None).await.unwrap();
    let _lane = h.stream("tg", "lane".into(), None).await.unwrap();
    let offered = |r: Value| r["tools"].as_array().unwrap().contains(&tool());
    assert!(!offered(rpc(&rig, "main", "tools/list", json!({})).await));
    h.tx.send(Msg::StreamPeer("tg:main".into(), 1, 77))
        .await
        .unwrap();
    h.tx.send(Msg::StreamPeer("tg:lane".into(), 2, 88))
        .await
        .unwrap();
    assert!(offered(rpc(&rig, "main", "tools/list", json!({})).await));
    assert!(!offered(rpc(&rig, "lane", "tools/list", json!({})).await));
    assert!(!offered(list(
        &rig.node,
        rig.seat(),
        "inbox",
        Some("main"),
        true
    )));
    assert_eq!(
        tool()["inputSchema"]["properties"]["command"]["enum"],
        json!(["/clear", "/restart"])
    );
    let request = json!({"name":"self_control","arguments":args("/clear")});
    let lane = rpc(&rig, "lane", "tools/call", request.clone()).await;
    assert_eq!(lane["isError"], true);
    assert_eq!(lane["content"][0]["text"], NOT_MAIN);
    for event in [None, Some("UserPromptSubmit")] {
        if let Some(e) = event {
            h.hook(hook(e, None)).await;
        }
        assert_eq!(
            rpc(&rig, "main", "tools/call", request.clone()).await["content"][0]["text"],
            NO_TURN
        );
    }
    h.hook(hook("UserPromptSubmit", Some("p5"))).await;
    for bad in [
        json!({"command":"/clear","reason":"a","target":"x"}),
        args("/clear now"),
        args("/kill_stuck"),
        json!({"command":"/clear","reason":"   "}),
        json!({"command":"/clear","reason":format!(" {}","🔵".repeat(500))}),
        Value::Null,
    ] {
        let response = rpc(
            &rig,
            "main",
            "tools/call",
            json!({"name":"self_control","arguments":bad}),
        )
        .await;
        assert_eq!(
            response,
            json!({"isError":true,"content":[{"type":"text","text":BAD_ARGS}]})
        )
    }
    assert!(arguments(&json!({"command":"/restart","reason":"🔵".repeat(500)})).is_some());
    assert!(seen.try_recv().is_err());
    let response = rpc(&rig, "main", "tools/call", request.clone()).await;
    assert_eq!(
        response,
        json!({"content":[{"type":"text","text":"Onsen 已記錄 #29，本回合結束、主線空閒後執行 /clear。"}]})
    );
    assert_eq!(
        seen.try_recv().unwrap(),
        json!({"command":"/clear","reason":"交接好了","session_id":"main","turn_id":"p5"})
    );
    assert!(h.cmd2_controls.state.lock().unwrap().pending.is_none());
    drop(stream);
    assert_eq!(
        rpc(&rig, "main", "tools/call", request).await["content"][0]["text"],
        NOT_MAIN
    );
    assert!(seen.try_recv().is_err());
}

struct Fixture {
    controls: Arc<Controls>,
    now: Arc<AtomicI64>,
    _live: mpsc::Sender<Value>,
    _stream: mpsc::Receiver<Value>,
}

impl Fixture {
    fn new(rig: &Rig) -> Self {
        let now = Arc::new(AtomicI64::new(10_000));
        let time = now.clone();
        let controls = Controls::with_clock(
            "adam",
            rig.seat().handle.cmd2_controls.starts.clone(),
            Arc::new(move || time.load(Ordering::SeqCst)),
        );
        let (tx, rx) = mpsc::channel(1);
        let st = Status {
            phase: "turn",
            turn: Some("p5".into()),
            stream: true,
            ..Default::default()
        };
        controls.prompt(Some("p5"));
        controls.publish(
            &st,
            Some(77),
            Some("old"),
            &HashMap::from([("tg:main".into(), (1, 5, "tg", tx.clone()))]),
            &HashMap::from([("tg:main".into(), (1, 77))]),
        );
        Self {
            controls,
            now,
            _live: tx,
            _stream: rx,
        }
    }
    fn finish(&self, at: i64) {
        let mut s = self.controls.state.lock().unwrap();
        s.prompt = None;
        s.phase = "idle";
        s.last = Some(("p5".into(), at));
    }
    fn tick(&self, ms: i64) {
        self.now.store(ms, Ordering::SeqCst);
        self.controls.status_record()
    }
    async fn bind(&self, rig: &Rig, command: &str) {
        self.controls
            .call(&rig.member, Some("main"), &args(command))
            .await
            .unwrap();
    }
}

fn backend() -> Router {
    Router::new().route(
        PATH,
        post(|| async { (StatusCode::CREATED, Json(json!({"data":{"id":"29"}}))) }),
    )
}

#[derive(Default)]
struct Executor {
    started: Notify,
    allow: Notify,
    calls: Mutex<Vec<String>>,
}
impl Slash for Executor {
    fn execute<'a>(
        &'a self,
        command: &'a str,
        by: &'a str,
        current: Arc<Current>,
    ) -> BoxFuture<'a, Result<bool, String>> {
        Box::pin(async move {
            self.started.notify_one();
            self.allow.notified().await;
            assert!(!current.current(Some(78), Some("old")));
            assert!(!current.current(Some(77), Some("new")));
            if command == "/clear" {
                current.before_clear(77, "old", true).await?;
            } else if !current.current(None, None) {
                return Err(CHANGED.into());
            }
            self.calls
                .lock()
                .unwrap()
                .push(format!("{command} by {by}"));
            Ok(true)
        })
    }
}

fn executor(f: &Fixture) -> Arc<Executor> {
    let e = Arc::new(Executor::default());
    assert!(f.controls.slash.set(e.clone()).is_ok());
    e
}

async fn delivered(c: &Arc<Controls>, row: Value) -> tokio::task::JoinHandle<bool> {
    let c = c.clone();
    let task = tokio::spawn(async move { c.accept(row).await });
    tokio::task::yield_now().await;
    task
}
async fn result(t: tokio::task::JoinHandle<bool>) -> bool {
    tokio::time::timeout(Duration::from_secs(2), t)
        .await
        .unwrap()
        .unwrap()
}

#[tokio::test]
async fn early_delivery_waits_for_confirmation_and_revocation() {
    for status in [StatusCode::INTERNAL_SERVER_ERROR, StatusCode::CREATED] {
        let (sent, mut started) = mpsc::unbounded_channel();
        let release = Arc::new(Notify::new());
        let signal = release.clone();
        let rig = Rig::new(Router::new().route(
            PATH,
            post(move || async move {
                sent.send(()).unwrap();
                signal.notified().await;
                (
                    status,
                    Json(json!({"data":{"id":"29"},"error":{"message":"下次 12:00"}})),
                )
            }),
        ))
        .await;
        let f = Fixture::new(&rig);
        let e = executor(&f);
        let controls = f.controls.clone();
        let member = rig.member.clone();
        let call = tokio::spawn(async move {
            controls
                .call(&member, Some("main"), &args("/restart"))
                .await
        });
        started.recv().await.unwrap();
        let first = delivered(&f.controls, item("/restart")).await;
        let second = delivered(&f.controls, item("/restart")).await;
        f.finish(7_000);
        f.tick(10_000);
        assert!(!first.is_finished() && !second.is_finished());
        assert!(e.calls.lock().unwrap().is_empty());
        e.allow.notify_one();
        release.notify_one();
        let answer = call.await.unwrap();
        if status == 201 {
            assert!(answer.is_ok());
            assert!(result(first).await && result(second).await);
            assert!(f.controls.accept(item("/restart")).await);
            assert_eq!(*e.calls.lock().unwrap(), ["/restart by adam"]);
        } else {
            assert_eq!(answer.unwrap_err(), "下次 12:00");
            assert!(!result(first).await && !result(second).await);
            assert!(e.calls.lock().unwrap().is_empty());
            assert!(f.controls.state.lock().unwrap().requester.is_none());
        }
        let mut redirected = item("/restart");
        redirected["id"] = json!("30");
        assert!(!f.controls.accept(redirected).await);
    }
}

#[tokio::test]
async fn invalid_rows_expiry_and_old_authority() {
    let rig = Rig::new(backend()).await;
    let f = Fixture::new(&rig);
    let c = &f.controls;
    f.bind(&rig, "/clear").await;
    for (k, v) in [
        ("kind", json!("message")),
        ("state", json!("taken")),
        ("session_id", json!("lane")),
        ("member", json!("other")),
        ("from", json!("other")),
        ("action_id", json!("1")),
        ("message_id", json!(1)),
        ("relay", json!("btcc")),
        ("id", json!("30")),
        ("expires_at", json!("bad")),
        ("expires_at", json!(iso(10_000))),
        ("created_at", json!(iso(-890_000))),
    ] {
        let mut r = item("/clear");
        r[k] = v;
        assert!(!c.accept(r).await, "{k}");
    }
    for (k, v) in [
        ("command", "/restart"),
        ("command", "/other"),
        ("reason", ""),
        ("turn_id", "p6"),
    ] {
        let mut r = item("/clear");
        r["payload"][k] = json!(v);
        assert!(!c.accept(r).await)
    }
    assert_eq!(expires(&item("/clear"), 100), Some(900_100));
    let fresh = Fixture::new(&rig);
    assert!(!fresh.controls.accept(item("/clear")).await);
    let mut r = item("/clear");
    r["expires_at"] = json!(iso(10_030));
    assert!(!result(delivered(c, r).await).await);
    assert!(c.state.lock().unwrap().pending.is_none());
    f.finish(7_000);
    f.tick(10_050);
    assert!(!c.accept(item("/clear")).await);
}

#[derive(Default)]
struct HeldClaim {
    result: Option<tokio::task::JoinHandle<bool>>,
    reports: Vec<&'static str>,
}
impl SwitchClaim for HeldClaim {
    fn switch_result(&mut self, result: BoxFuture<'static, bool>) {
        assert!(self.result.is_none());
        self.reports.push("deferred");
        self.result = Some(tokio::spawn(result));
    }
}
impl HeldClaim {
    async fn finish(&mut self) {
        let ok = result(self.result.take().unwrap()).await;
        self.reports
            .push(if ok { "completed" } else { "not_applied" });
    }
}

#[tokio::test]
async fn held_during_busy_turn_and_executed_once_after_settle() {
    let rig = Rig::new(backend()).await;
    for cmd in ["/clear", "/restart"] {
        let f = Fixture::new(&rig);
        let e = executor(&f);
        f.bind(&rig, cmd).await;
        let mut held = HeldClaim::default();
        f.controls.taken(item(cmd), &mut held);
        tokio::task::yield_now().await;
        for ms in [10_000, 30_000, 50_000, 70_000] {
            f.tick(ms);
            assert_eq!(held.reports, ["deferred"]);
            assert!(!held.result.as_ref().unwrap().is_finished());
            assert!(e.calls.lock().unwrap().is_empty())
        }
        f.finish(70_000);
        f.tick(72_999);
        assert!(f.controls.state.lock().unwrap().pending.is_some());
        for phase in ["walled", "compacting", "offline", "busy"] {
            f.controls.state.lock().unwrap().phase = phase;
            f.tick(73_000);
            assert!(f.controls.state.lock().unwrap().pending.is_some());
        }
        f.controls.state.lock().unwrap().phase = "idle";
        f.tick(73_000);
        assert!(f.controls.state.lock().unwrap().pending.is_none());
        e.allow.notify_one();
        held.finish().await;
        assert_eq!(held.reports, ["deferred", "completed"]);
        assert!(f.controls.accept(item(cmd)).await);
        let mut invalid = item(cmd);
        invalid["relay"] = json!("btcc");
        assert!(!f.controls.accept(invalid).await);
        assert_eq!(*e.calls.lock().unwrap(), [format!("{cmd} by adam")]);
        if cmd == "/clear" {
            let starts = &f.controls.starts;
            starts
                .register(77, "new", Some("clear"), &iso(73_500), Some("old"))
                .await;
            assert_eq!(
                starts
                    .registration("new", None)
                    .unwrap()
                    .session_start_by
                    .as_deref(),
                Some("adam")
            );
            assert!(!starts.quiet());
        }
        let mut expired = HeldClaim::default();
        let mut r = item(cmd);
        r["id"] = json!("31");
        r["expires_at"] = json!(iso(50_000));
        f.controls.taken(r, &mut expired);
        expired.finish().await;
        assert_eq!(expired.reports, ["deferred", "not_applied"]);
    }
}

#[tokio::test]
async fn changed_main_or_prompt_and_queued_clear_fail_closed() {
    let rig = Rig::new(backend()).await;
    for change in ["pid", "sid", "gone", "next", "last"] {
        let f = Fixture::new(&rig);
        let e = executor(&f);
        f.bind(&rig, "/restart").await;
        let t = delivered(&f.controls, item("/restart")).await;
        f.finish(10_000);
        {
            let mut s = f.controls.state.lock().unwrap();
            match change {
                "pid" => s.main.as_mut().unwrap().pid = 99,
                "sid" => s.main.as_mut().unwrap().session_id = "other".into(),
                "gone" => s.main = None,
                "next" => s.prompt = Some("p6".into()),
                _ => s.last = Some(("p6".into(), 10_000)),
            }
        }
        f.tick(13_000);
        assert!(!result(t).await);
        assert!(e.calls.lock().unwrap().is_empty());
    }
    let f = Fixture::new(&rig);
    let e = executor(&f);
    f.bind(&rig, "/clear").await;
    f.finish(7_000);
    let t = delivered(&f.controls, item("/clear")).await;
    tokio::time::timeout(Duration::from_secs(1), e.started.notified())
        .await
        .unwrap();
    f.controls.prompt(Some("p6"));
    e.allow.notify_one();
    assert!(!result(t).await);
    assert!(e.calls.lock().unwrap().is_empty());
}

#[tokio::test]
async fn deadline_wins_even_during_execution() {
    let rig = Rig::new(backend()).await;
    let f = Fixture::new(&rig);
    let e = executor(&f);
    f.bind(&rig, "/restart").await;
    f.finish(7_000);
    let mut row = item("/restart");
    row["expires_at"] = json!(iso(10_050));
    let t = delivered(&f.controls, row).await;
    tokio::time::timeout(Duration::from_secs(1), e.started.notified())
        .await
        .unwrap();
    assert!(!result(t).await);
    f.tick(10_050);
    e.allow.notify_one();
    tokio::task::yield_now().await;
    assert!(!f.controls.accept(item("/restart")).await);
    assert!(e.calls.lock().unwrap().is_empty());
}

#[test]
fn idle_is_exact_and_wall_precedes_compaction() {
    assert_eq!(member_state(None), "offline");
    for (state, walled, compacting, want) in [
        ("offline", true, true, "offline"),
        ("idle", true, true, "walled"),
        ("idle", false, true, "compacting"),
        ("idle", false, false, "idle"),
        ("stuck", false, false, "stuck"),
    ] {
        let view = json!({"state":state,"detail":{"walled":walled,"compacting":compacting}});
        assert_eq!(member_state(Some(&view)), want);
    }
}
