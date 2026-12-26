use super::{asks::*, officer::*, *};
use std::{
    collections::VecDeque,
    fs,
    sync::{
        atomic::{AtomicI64, Ordering::Relaxed},
        Mutex,
    },
};
#[derive(Default)]
struct Fake {
    time: AtomicI64,
    screen: Mutex<Look>,
    next: Mutex<VecDeque<Look>>,
    keys: Mutex<Vec<String>>,
    made: Mutex<Vec<Value>>,
    cancel: Mutex<Vec<String>>,
    applied: Mutex<Vec<Value>>,
    shared: Mutex<Option<Value>>,
    bound: Mutex<Value>,
    pressed: Mutex<Vec<Value>>,
    calls: Mutex<Vec<String>>,
    models: Mutex<VecDeque<model::ModelResult>>,
    alerts: Mutex<Vec<Value>>,
    attended: Mutex<Option<i64>>,
}
impl Clock for Fake {
    fn now(&self) -> i64 {
        self.time.load(Relaxed)
    }
    fn sleep(&self, ms: u64) -> Work<'_, ()> {
        self.time.fetch_add(ms as i64, Relaxed);
        Box::pin(async {})
    }
}
impl Pane for Fake {
    fn still_on(&self, _: &str) -> bool {
        true
    }
    fn look<'a>(&'a self, _: &'a str, _: i64) -> Work<'a, Option<Look>> {
        Box::pin(async {
            Some(
                self.next
                    .lock()
                    .unwrap()
                    .pop_front()
                    .unwrap_or_else(|| self.screen.lock().unwrap().clone()),
            )
        })
    }
    fn attended<'a>(&'a self, _: &'a str) -> Work<'a, Option<i64>> {
        Box::pin(async { *self.attended.lock().unwrap() })
    }
    fn send_key<'a>(&'a self, _: &'a str, k: &'a str) -> Work<'a, Result<()>> {
        self.keys.lock().unwrap().push(k.into());
        Box::pin(async { Ok(()) })
    }
    fn send_text<'a>(&'a self, t: &'a str, k: &'a str) -> Option<Work<'a, Result<()>>> {
        Some(self.send_key(t, k))
    }
    fn redact(&self, s: &str) -> String {
        s.into()
    }
}
impl Actions for Fake {
    fn pane(&self, t: &Target, b: &Value) -> Option<Value> {
        (t.tmux == "p").then(|| json!({"menu_kind":b["_menu_kind"],"session_id":"main"}))
    }
    fn bind(&self, _: &Target, _: &Value) -> Result<Value> {
        Ok(self.bound.lock().unwrap().clone())
    }
    fn shared<'a>(&'a self, _: &'a Value, _: Joined) -> Work<'a, Option<Value>> {
        Box::pin(async { self.shared.lock().unwrap().clone() })
    }
    fn assignees(&self, _: &[String]) -> Vec<String> {
        vec!["joey".into()]
    }
    fn open(&self, _: &str, v: Value, cb: Made) -> Result<()> {
        self.made.lock().unwrap().push(v);
        cb("41".into(), 1);
        Ok(())
    }
    fn cancel(&self, _: Value, why: &str) {
        self.cancel.lock().unwrap().push(why.into())
    }
    fn applied(&self, _: Value, v: Value) {
        self.applied.lock().unwrap().push(v)
    }
    fn pressed(&self, _: &str, v: Value, _: &str, _: Value) -> Result<()> {
        self.pressed.lock().unwrap().push(v);
        Ok(())
    }
    fn pressed_permission<'a>(
        &'a self,
        _: &'a Target,
        k: &'a str,
        v: Value,
    ) -> Work<'a, Result<&'static str>> {
        self.pressed
            .lock()
            .unwrap()
            .push(json!({"choice":k,"data":v}));
        Box::pin(async { Ok("done") })
    }
}
impl Duty for Fake {
    fn actions(&self) -> Option<&dyn Actions> {
        Some(self)
    }
    fn handles(&self, _: &str) -> bool {
        true
    }
    fn targets(&self, _: &Value) -> Work<'_, Vec<Target>> {
        Box::pin(async { vec![target_p()] })
    }
    fn enabled(&self, _: &Target, _: &Value) -> bool {
        true
    }
    fn claim(&self, _: &str) -> bool {
        true
    }
    fn rules(&self) -> Option<Rules> {
        Some(Rules {
            prompt: "p".into(),
            rulings: "r".into(),
            dir: PathBuf::new(),
        })
    }
    fn config(&self) -> Value {
        json!({"fallback_model":model::FALLBACK,"refusal_fallback":"officer"})
    }
    fn budget(&self, _: &str) -> bool {
        true
    }
    fn bundle<'a>(
        &'a self,
        _: &'a Target,
        _: &'a Look,
        _: i64,
        _: &'a str,
        _: usize,
    ) -> Work<'a, Result<Value>> {
        Box::pin(async { Ok(json!({})) })
    }
    fn model<'a>(
        &'a self,
        _: &'a Value,
        _: &'a str,
        name: &'a str,
    ) -> Option<Work<'a, model::ModelResult>> {
        self.calls.lock().unwrap().push(name.into());
        Some(Box::pin(async {
            self.models
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or(model::ModelResult::failed("failed", json!({})))
        }))
    }
    fn alert(&self, v: Value) -> Work<'_, String> {
        self.alerts.lock().unwrap().push(v);
        Box::pin(async { "HTTP 200".into() })
    }
}
fn target_p() -> Target {
    Target {
        tmux: "p".into(),
        label: "main".into(),
        ..Default::default()
    }
}
pub struct Home(pub PathBuf);
impl Home {
    pub fn new() -> Self {
        let home = std::env::temp_dir().join(format!("s3-{}", crate::onsen::hex(10)));
        fs::create_dir_all(home.join(".claude/duty-officer/ask")).unwrap();
        Self(home)
    }
}
impl Drop for Home {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn fixture() -> (Home, Arc<Fake>, Arc<Officer>, Look) {
    let h = Home::new();
    let f = Arc::new(Fake::default());
    let o = Officer::new(f.clone(), h.0.clone(), "host.test", None);
    let l = Look {
        hash: "tail".into(),
        state: "OTHER".into(),
        pane: "❯ 1. Yes\n 2. No │".into(),
        screen_hash: Some("record".into()),
        ..Default::default()
    };
    *f.screen.lock().unwrap() = l.clone();
    (h, f, o, l)
}

#[test]
fn option_mapping_and_blocks() {
    assert_eq!(
        permission(&json!({"screen":"❯ 2. No","button":"Yes"})),
        Some("deny")
    );
    assert_eq!(permission(&json!({"button":"Yesterday"})), None);
    assert_eq!(permission(&json!({"button":"允許一次"})), Some("allow"));
    for id in ["00", "01", "100", "-1", "+1", "0"] {
        assert_eq!(option_index(id), None)
    }
    assert_eq!(option_index("99"), Some(98));
    let s = ask_body("a\n\n— 畫面最後幾行 —\n\x60\x60\x60\n\n— 等待中的工具呼叫 —\nb");
    assert!(s.contains("'''") && s.matches("\x60\x60\x60").count() == 4);
    assert_eq!(
        numbered_menu("❯ 1. old\n1. Yes\n❯ 2. No")[0]["keys"],
        json!(["Up", "Enter"])
    );
    assert!(numbered_menu("● 1. yes\n2. no").is_empty());
}
#[tokio::test]
async fn original_number_after_typing_downgrade() {
    let (_h, f, o, l) = fixture();
    o.ask_joey(&target_p(),&l,&Value::Null,&json!({"action":"do","to_joey":"DRAFT","options":[{"button":"type","keys":[{"type":"hello"}]},{"button":"go","keys":["Enter"]}]}),"bad",None).await;
    let ask = o.ask_of_action("41").unwrap();
    assert!(
        string(&ask["text"]).contains("要打字的選項沒有按鈕（type）")
            && !string(&ask["text"]).contains("DRAFT")
    );
    assert_eq!(
        f.made.lock().unwrap()[0]["options"],
        json!([{"id":"2","label":"go"}])
    );
    assert!(string(&Officer::keyboard(&ask)[0][0]["callback_data"]).ends_with(":1"));
    assert_eq!(o.open_ask_for("p", None).unwrap()["assignee"], "joey");
}
#[tokio::test]
async fn shared_permission_and_raw_slot() {
    let (_h, f, o, mut l) = fixture();
    *f.shared.lock().unwrap() = Some(json!({"key":"channel"}));
    *f.bound.lock().unwrap() = json!({"key":"prompt"});
    let a = o
        .program_ask(
            &target_p(),
            &l,
            "why",
            "lead",
            vec![],
            &json!({"_menu_kind":"permission"}),
            true,
        )
        .await;
    assert_eq!(a["action_key"], "channel");
    assert_eq!(a["perm_bind"]["key"], "prompt");
    assert!(a["action_id"].is_null() && a["no_ruling"] == true);
    l.pane = "Resume".into();
    o.raw_ask(&target_p(), &l, "error", &Value::Null).await;
    let path = o.dir.join("raw-last");
    fs::File::open(path)
        .unwrap()
        .set_modified(std::time::SystemTime::now() - Duration::from_secs(1800))
        .unwrap();
    o.raw_ask(&target_p(), &l, "error", &Value::Null).await;
    assert!(f.made.lock().unwrap().is_empty());
    let m = o.mem.lock().unwrap();
    assert_eq!(m.asks.len(), 2);
    assert_eq!(m.states["p"].rec.as_ref().unwrap().action, "suppressed");
}
#[tokio::test]
async fn rearm_and_restart_once() {
    let (h, f, o, _l) = fixture();
    assert_eq!(o.rearm("p", true).await.0, "asked");
    assert_eq!(o.rearm("p", true).await.0, "open");
    assert_eq!(f.made.lock().unwrap().len(), 1);
    let new = Officer::new(f.clone(), h.0.clone(), "host", None);
    assert_eq!(new.cancel_orphans(), 1);
    assert_eq!(new.cancel_orphans(), 0);
    assert_eq!(new.ask_of_action("41").unwrap()["action_closed"], true);
    f.screen.lock().unwrap().usage_limit = true;
    assert_eq!(new.rearm("p", true).await.0, "not_mine");
    assert!(new.load("../oops").is_none());
}

#[tokio::test]
async fn answers_once_even_when_unmoved_and_never_on_stale_hash() {
    for stale in [true, false] {
        let (_h, f, o, l) = fixture();
        let a = o
            .program_ask(
                &target_p(),
                &l,
                "why",
                "lead",
                numbered_menu(&l.pane),
                &Value::Null,
                true,
            )
            .await;
        *f.attended.lock().unwrap() = Some(1);
        if stale {
            f.screen.lock().unwrap().hash = "gone".into()
        } else {
            let mut x = l.clone();
            x.state = "WORKING".into();
            f.next.lock().unwrap().extend([l, x]);
        }
        for i in 1..=2 {
            let r = o
                .on_onsen("41", "2", i, Box::pin(async { Some("joey".into()) }))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(r.applied, !stale)
        }
        let saved = o.load(string(&a["id"])).unwrap();
        assert_eq!(saved["action_version"], 2);
        assert_eq!(saved["closed"]["member"], "joey");
        assert_eq!(saved["closed"]["via"], "onsen");
        if stale {
            assert!(f.keys.lock().unwrap().is_empty());
            assert_eq!(f.cancel.lock().unwrap().len(), 2)
        } else {
            assert_eq!(*f.keys.lock().unwrap(), ["Down", "Enter"]);
            assert_eq!(f.applied.lock().unwrap()[1]["option_id"], "2")
        }
    }
    let (_h, f, o, l) = fixture();
    o.program_ask(
        &target_p(),
        &l,
        "why",
        "lead",
        numbered_menu(&l.pane),
        &Value::Null,
        true,
    )
    .await;
    let r = o
        .on_onsen("41", "1", 1, Box::pin(async { None }))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(r.result, "按了兩次，前後等了 30 秒畫面都沒變");
    assert!(r.applied);
    assert_eq!(*f.keys.lock().unwrap(), ["Enter", "Enter"]);
}

struct MailFake(answer::Mail);
impl Clock for MailFake {}
impl Pane for MailFake {
    fn redact(&self, s: &str) -> String {
        s.into()
    }
}
impl Duty for MailFake {
    fn mail<'a>(&'a self, t: &'a str, b: &'a str, to: Option<&'a str>) -> Work<'a, String> {
        Box::pin(self.0.send(t, b, to))
    }
}
async fn member(home: &Home, base: &str) -> Arc<crate::onsen::Member> {
    let path = home.0.join("dummy");
    fs::write(&path, crate::onsen::hex(16)).unwrap();
    crate::onsen::Member::new(
        "alice",
        "node".into(),
        crate::onsen::Net::new(base).unwrap(),
        path,
        crate::store::Store::open(&home.0.join("db")).unwrap(),
        home.0.join("rejected"),
    )
}
#[tokio::test]
async fn mail_ack_or_local_ruling() {
    use axum::{
        http::{HeaderMap, StatusCode},
        routing::post,
        Json, Router,
    };
    let home = Home::new();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let router = Router::new().route(
        "/api/onsen/mail/send",
        post(|h: HeaderMap, Json(v): Json<Value>| async move {
            assert!(h.contains_key("authorization"));
            assert_eq!(h["user-agent"], "duty-officer");
            assert_eq!(v["to"], "chiron");
            assert_eq!(v["no_reply"], true);
            let code = if string(&v["body"]).contains("選了「A」") {
                StatusCode::CREATED
            } else {
                StatusCode::SERVICE_UNAVAILABLE
            };
            (code, Json(json!({"id":72})))
        }),
    );
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let mail = answer::Mail {
        member: Some(member(&home, &base).await),
        fallback: None,
        base,
        to: "chiron".into(),
    };
    let o = Officer::new(Arc::new(MailFake(mail)), home.0.clone(), "host", None);
    let path = o.dir.join("rulings-unsent.jsonl");
    let ask = json!({"id":"aabbccdd","label":"L","host":"h","reason":"one\n two","screen_tail":"old","options":[{"button":"A"}]});
    o.mail_ruling(&ask, "A", "ok", "").await;
    assert!(!path.exists());
    o.mail_ruling(&ask, "B", "ok", "after").await;
    let v: Value = serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap();
    assert_eq!(v["title"], "裁決：L｜one two");
    assert!(string(&v["body"]).contains("Joey 在 L（h）的畫面上選了「B」，ok。"));
    assert!(string(&v["body"]).ends_with("h:~/.claude/duty-officer/ask/aabbccdd.json"));
    server.abort();
}

#[derive(Default)]
struct RoutesFake(Mutex<Vec<Value>>);
impl control::Routes for RoutesFake {
    fn has(&self, _: control::Handler, id: &str) -> bool {
        id == "12"
    }
    fn adopt(&self, c: &control::Control) -> Value {
        json!([c.id, c.version])
    }
    fn handle<'a>(
        &'a self,
        k: control::Handler,
        _: &'a control::Control,
        _: Value,
        _: bool,
        _: Option<&'a str>,
    ) -> Work<'a, Result<control::Applied>> {
        assert_eq!(k, control::Handler::Permission);
        Box::pin(async { Ok(control::Applied::Done(true)) })
    }
    fn cancel(&self, h: Value, _: &str) {
        self.0.lock().unwrap().push(h)
    }
}
#[tokio::test]
async fn control_validation_routing_and_terminal_claim() {
    use crate::onsen::{Row, Taken};
    for (id, opt, ver) in [
        (json!(""), "ok", 1.),
        (json!(12), "_bad", 1.),
        (json!(1), "x", 0.),
        (json!("1234567890123456789"), "x", 1.),
        (json!(3), "x", 1.5),
    ] {
        assert!(control::parse(&json!({"action_id":id,"option_id":opt,"version":ver})).is_none());
    }
    let (home, _f, o, _l) = fixture();
    let store = crate::store::Store::open(&home.0.join("db")).unwrap();
    let routes = Arc::new(RoutesFake::default());
    let c = control::Controls::new(
        "a".into(),
        member(&home, "http://127.0.0.1:0").await,
        store.clone(),
        o,
        routes.clone(),
    );
    for (i, raw) in [
        json!({"action_id":"12","payload":{"action_id":13,"option_id":"x","version":1}}),
        json!({"action_id":"12","payload":{"action_id":12,"option_id":"x","version":1}}),
        json!({"payload":{"command":"clear"}}),
    ]
    .into_iter()
    .enumerate()
    {
        c.given(Taken {
            claim: "claim".into(),
            row: Row {
                id: i.to_string(),
                version: 1,
                kind: "control".into(),
                raw,
            },
        })
        .await;
    }
    let rows = store
        .call(|db| {
            let mut stmt = db.prepare("SELECT path,body FROM outbox ORDER BY id")?;
            let rows = stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows)
        })
        .await
        .unwrap();
    let outcomes: Vec<_> = rows
        .iter()
        .map(|(path, body)| {
            assert!(path.ends_with("/report"));
            serde_json::from_str::<Value>(body).unwrap()["outcome"].clone()
        })
        .collect();
    assert_eq!(
        outcomes,
        ["not_applied", "completed", "deferred", "not_applied"]
    );
    let v = json!({"action_id":88,"option_id":"A-1:q._","version":3}).to_string();
    assert_eq!(control::accept_body(None, "{}".into()).status(), 400);
    assert_eq!(control::accept_body(None, v.clone().into()).status(), 503);
    assert_eq!(control::accept_body(Some(c), v.into()).status(), 202);
    tokio::task::yield_now().await;
    assert_eq!(routes.0.lock().unwrap()[0], json!(["88", 3]));
}

fn decision() -> Value {
    json!({"action":"do","choose":"Yes","what":"go","reason":"rule","options":[{"button":"Yes","keys":["Enter"]}]})
}
#[tokio::test]
async fn permission_bound_before_and_program_esc() {
    let (_h, f, o, l) = fixture();
    let p = json!({"menu_kind":"permission"});
    for b in [json!("unsure"), json!({"key":"bash"}), json!("none")] {
        o.record_press(&target_p(), &l, &decision(), Some((p.clone(), b)), 1, 9)
            .await;
    }
    o.program_press(
        &target_p(),
        &l,
        0,
        &["Esc".into()],
        "switch_confirm",
        "summary",
    )
    .await
    .unwrap();
    let data = f.pressed.lock().unwrap();
    assert_eq!(data.len(), 3);
    assert_eq!(data[0]["choice"], "allow");
    assert_eq!(data[0]["data"]["bound"]["key"], "bash");
    assert_eq!(data[0]["data"]["opened_at"], iso(1));
    assert_eq!(data[1]["assignees"][0], "duty-officer");
    assert_eq!(data[2]["options"], json!([{"id":"1","label":"Esc"}]));
}
#[tokio::test]
async fn refused_once_and_no_action_for_failed_movement() {
    let (_h, f, o, l) = fixture();
    f.models.lock().unwrap().extend([
        model::ModelResult::failed("refused", json!({"refused":true})),
        model::ModelResult {
            decision: Some(decision()),
            fail: None,
            meta: json!({}),
        },
    ]);
    o.handle(&target_p(), &l, 0).await;
    assert_eq!(*f.calls.lock().unwrap(), [model::MODEL, model::FALLBACK]);
    assert!(f.pressed.lock().unwrap().is_empty());
    assert!(string(&f.made.lock().unwrap()[0]["body"]).contains("前後等了 30 秒"));
    let (_h, f, o, mut l) = fixture();
    l.pane = "Resume list".into();
    o.handle(&target_p(), &l, 0).await;
    assert!(f.made.lock().unwrap().is_empty());
    assert!(f.keys.lock().unwrap().is_empty());
    assert_eq!(
        o.mem.lock().unwrap().asks.values().next().unwrap()["kind"],
        "unreadable"
    );
}
#[tokio::test]
async fn three_automatic_dialogs_then_escalate() {
    let (_h, f, o, l) = fixture();
    let mut before = l.clone();
    for i in 1..=3 {
        let mut after = l.clone();
        after.hash = i.to_string();
        let mut q = f.next.lock().unwrap();
        q.push_back(before);
        for _ in 0..9 {
            q.push_back(after.clone())
        }
        before = after;
        f.models.lock().unwrap().push_back(model::ModelResult {
            decision: Some(decision()),
            fail: None,
            meta: json!({}),
        });
    }
    o.handle(&target_p(), &l, 0).await;
    assert_eq!(f.calls.lock().unwrap().len(), 3);
    assert_eq!(f.pressed.lock().unwrap().len(), 3);
    assert_eq!(
        o.ask_of_action("41").unwrap()["reason"],
        "3 chained dialogs already answered"
    );
}

#[tokio::test]
async fn refusal_clock_and_escalation() {
    let (_h, f, o, l) = fixture();
    let t = Target {
        tmux: "claude-x".into(),
        ..target_p()
    };
    let s = State::new(&l, 0, None);
    o.refusal(&t, &l, &s, 0).await.unwrap();
    o.refusal(&t, &l, &s, 119000).await.unwrap();
    assert!(f.keys.lock().unwrap().is_empty());
    for now in [121000, 421000] {
        let x = Look {
            state: "IDLE".into(),
            typed: Some(now > 121000),
            ..l.clone()
        };
        f.next.lock().unwrap().extend([l.clone(), x.clone(), x]);
        o.refusal(&t, &l, &s, now).await.unwrap();
        o.refusal(&t, &l, &s, now + 299999).await.unwrap();
    }
    for now in [721000, 1021000] {
        o.refusal(&t, &l, &s, now).await.unwrap()
    }
    let keys = f.keys.lock().unwrap();
    assert_eq!(keys.len(), 4);
    assert!(keys[1].starts_with("[modal-guard]"));
    assert_eq!(keys[0], "Escape");
    assert_eq!(keys[2], "Enter");
    assert_eq!(keys[3], "Escape");
    let alerts = f.alerts.lock().unwrap();
    assert_eq!(alerts.len(), 1);
    assert_eq!(alerts[0]["chart"], "session.flagged");
    assert_eq!(alerts[0]["node"], "agent:x");
    o.refusal_gone(&t);
    assert!(o.mem.lock().unwrap().refusal.is_empty());
}
#[tokio::test]
async fn guard_file_takes_priority_without_override() {
    struct Guard;
    impl Clock for Guard {}
    impl Pane for Guard {}
    impl Duty for Guard {}
    let h = Home::new();
    fs::create_dir_all(h.0.join(".claude/scripts")).unwrap();
    fs::write(h.0.join(".claude/scripts/ratelimit-modal-guard.sh"), "").unwrap();
    let o = Officer::new(Arc::new(Guard), h.0.clone(), "h", None);
    let l = Look::default();
    let s = State::new(&l, 1, None);
    o.mem.lock().unwrap().states.insert("p".into(), s.clone());
    o.refusal(&target_p(), &l, &s, 999999).await.unwrap();
    assert_eq!(
        o.mem.lock().unwrap().states["p"]
            .rec
            .as_ref()
            .unwrap()
            .action,
        "left_to_modal_guard"
    );
}
#[tokio::test]
async fn tick_attended_switch_and_gone() {
    let (_h, f, o, l) = fixture();
    f.screen.lock().unwrap().menu = json!({"kind":"switch_confirm"});
    for at in [0, 4000] {
        f.time.store(at, Relaxed);
        o.tick().await
    }
    f.time.store(9000, Relaxed);
    *f.attended.lock().unwrap() = Some(-110000);
    o.tick().await;
    assert!(f.keys.lock().unwrap().is_empty());
    *f.attended.lock().unwrap() = None;
    let idle = Look {
        state: "IDLE".into(),
        ..l.clone()
    };
    f.next
        .lock()
        .unwrap()
        .extend([f.screen.lock().unwrap().clone(), l.clone(), idle.clone()]);
    o.tick().await;
    tokio::task::yield_now().await;
    assert_eq!(*f.keys.lock().unwrap(), ["Escape"]);
    assert!(f.calls.lock().unwrap().is_empty());
    o.program_ask(
        &target_p(),
        &l,
        "ask",
        "lead",
        numbered_menu(&l.pane),
        &Value::Null,
        false,
    )
    .await;
    *f.screen.lock().unwrap() = idle;
    o.tick().await;
    assert_eq!(o.ask_of_action("41").unwrap()["closed"]["how"], "gone");
    assert_eq!(f.cancel.lock().unwrap().len(), 1);
}
