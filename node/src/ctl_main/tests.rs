use super::{
    binding::*,
    pane::Snap,
    screen::{prompt_snap, snap},
    *,
};
use std::{
    collections::VecDeque,
    sync::{
        atomic::{AtomicI64, Ordering},
        Mutex,
    },
};

fn main_for(sid: &str) -> Main {
    Main {
        pid: 151,
        sid: sid.into(),
        transcript: PathBuf::from(format!("{sid}.jsonl")),
        pane: Some("%7".into()),
        busy: false,
    }
}
fn idle() -> Snap {
    prompt_snap("", "", "")
}
fn busy() -> Snap {
    prompt_snap("", "", "esc to interrupt")
}

struct Fake {
    now: AtomicI64,
    birth: AtomicI64,
    launch: Mutex<Option<String>>,
    launch_count: AtomicI64,
    on_sleep: Mutex<Option<Lookup<Main>>>,
    main: Mutex<Lookup<Main>>,
    looks: Mutex<VecDeque<(Option<Lookup<Main>>, Option<Snap>)>>,
    keys: Mutex<Vec<Vec<String>>>,
    events: Mutex<VecDeque<(PathBuf, String)>>,
    clear_applied: AtomicBool,
    key_error: Mutex<Option<String>>,
}
impl Fake {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            now: AtomicI64::new(10000),
            birth: AtomicI64::new(9000),
            launch: Mutex::default(),
            launch_count: AtomicI64::new(0),
            on_sleep: Mutex::default(),
            main: Mutex::new(Lookup::Found(main_for("a"))),
            looks: Mutex::default(),
            keys: Mutex::default(),
            events: Mutex::default(),
            clear_applied: AtomicBool::new(false),
            key_error: Mutex::default(),
        })
    }
    fn push(&self, s: Snap) {
        self.looks.lock().unwrap().push_back((None, Some(s)));
    }
    fn change(&self, m: Lookup<Main>, s: Snap) {
        self.looks.lock().unwrap().push_back((Some(m), Some(s)));
    }
    fn keys(&self) -> Vec<String> {
        self.keys.lock().unwrap().iter().map(|keys| keys.join("|")).collect()
    }
}
impl Io for Fake {
    fn launched(&self, _: u32) -> BoxFuture<'_, Option<String>> {
        self.launch_count.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { self.launch.lock().unwrap().clone() })
    }
    fn started(&self, _: u32) -> BoxFuture<'_, Option<i64>> {
        Box::pin(async { Some(self.birth.load(Ordering::SeqCst)) })
    }

    fn main(&self) -> Lookup<Main> {
        self.main.lock().unwrap().clone()
    }
    fn look<'a>(&'a self, _: &'a Main) -> BoxFuture<'a, Option<Snap>> {
        Box::pin(async move {
            let mut q = self.looks.lock().unwrap();
            let (next, s) = if q.len() > 1 { q.pop_front()? } else { q.front()?.clone() };
            if let Some(m) = next {
                *self.main.lock().unwrap() = m;
            }
            s
        })
    }
    fn clear_applied(&self, _: &Main) -> bool {
        self.clear_applied.load(Ordering::SeqCst)
    }
    fn key<'a>(&'a self, id: &'a str, keys: &'a [&'a str]) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            assert_eq!(id, "%7");
            if let Some(e) = self.key_error.lock().unwrap().take() {
                return Err(e);
            }
            if let Some((p, data)) = self.events.lock().unwrap().pop_front() {
                use std::io::Write;
                std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(p)
                    .unwrap()
                    .write_all(data.as_bytes())
                    .unwrap();
            }
            self.keys.lock().unwrap().push(keys.iter().map(|s| s.to_string()).collect());
            Ok(())
        })
    }
    fn now(&self) -> i64 {
        self.now.load(Ordering::SeqCst)
    }
    fn sleep(&self, ms: i64) -> BoxFuture<'_, ()> {
        self.now.fetch_add(ms, Ordering::SeqCst);
        if let Some(m) = self.on_sleep.lock().unwrap().take() {
            *self.main.lock().unwrap() = m;
        }
        Box::pin(tokio::task::yield_now())
    }
}

#[tokio::test]
async fn a29_rebinds_same_process_and_rejects_moved_or_missing_main() {
    let io = Fake::new();
    let ctl = Controls::new(io.clone());
    let b = main_for("b");
    io.change(Lookup::Found(b.clone()), busy());
    io.push(idle());
    io.change(
        Lookup::Found(Main {
            pane: Some("%4".into()),
            ..b.clone()
        }),
        idle(),
    );
    let (bound, mut capture) = ctl.first(20_000, true, &mut false).await.unwrap();
    assert_eq!(bound.main, b);
    assert_eq!(bound.pane.kind, screen::Kind::Idle);
    assert_eq!(capture.read(20_000, true).await.unwrap_err().state, State::Changed);
    *io.main.lock().unwrap() = Lookup::Unidentified;
    assert!(matches!(
        ctl.first(20_000, true, &mut false).await,
        Err(Failure {
            state: State::Unidentified,
            ..
        })
    ));
    assert!(io.keys().is_empty());
}
fn limit(n: usize) -> Snap {
    let mut text = "▔▔▔▔▔▔▔▔\nWhat do you want to do?\n".to_string();
    for (i, label) in [
        "Stop and wait for limit to reset",
        "Upgrade your plan",
        "Switch to usage credits",
    ]
    .iter()
    .enumerate()
    {
        text.push_str(&format!("{} {}. {label}\n", if i == n { "❯" } else { " " }, i + 1));
    }
    snap(&(text + "Enter to confirm · Esc to cancel"))
}
#[tokio::test]
async fn a30_concurrent_watch_and_control_share_one_stop_and_latch() {
    let io = Fake::new();
    for pos in [2, 2, 2, 1, 0] {
        io.push(limit(pos));
    }
    let ctl = Controls::new(io.clone());
    let (a, b) = tokio::join!(ctl.dismiss_limit(), ctl.dismiss_limit());
    assert_eq!(a, Ok(Dismiss::Stuck));
    assert_eq!(b, a);
    assert_eq!(ctl.dismiss_limit().await, Ok(Dismiss::Stuck));
    assert_eq!(io.keys(), ["Up", "Up", "Enter"]);
    io.looks.lock().unwrap().clear();
    io.push(idle());
    assert_eq!(ctl.dismiss_limit().await, Ok(Dismiss::Gone));
}
#[tokio::test]
async fn a30_cursor_deviation_stops_immediately() {
    let io = Fake::new();
    io.push(limit(2));
    io.push(limit(2));
    io.push(limit(0));
    io.push(idle());
    assert_eq!(Controls::new(io.clone()).dismiss_limit().await, Ok(Dismiss::Ok));
    assert_eq!(io.keys(), ["Up"]);
}

pub(super) struct Temp(pub PathBuf);
impl Temp {
    pub fn new() -> Self {
        let p = std::env::temp_dir().join(format!("onwtest-c3-{}", crate::onsen::uuid()));
        std::fs::create_dir(&p).unwrap();
        Self(p)
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub(super) struct Local;
impl Registry for Local {}
impl Services for Local {
    fn replace(&self, path: &Path, pretty: &str, previous: Option<&str>) -> Result<bool, String> {
        if previous.is_some_and(|s| std::fs::read_to_string(path).as_deref().ok() != Some(s)) {
            return Ok(false);
        }
        std::fs::write(path, pretty).map_err(|e| e.to_string())?;
        Ok(true)
    }
    fn current_cli(&self, _: &Path) -> Option<String> {
        Some("a".into())
    }
    fn tail(&self, path: &Path, lines: usize, _: usize) -> Vec<Value> {
        let text = std::fs::read_to_string(path).unwrap_or_default();
        let v: Vec<_> = text.lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
        last(&v, lines).to_vec()
    }
}

pub(super) fn pair(id: &str, at: i64) -> String {
    let cmd = serde_json::json!({"type":"user","message":{"content":"<command-name>/model</command-name>"}});
    let receipt = serde_json::json!({"type":"user","timestamp":crate::onsen::iso(at),"message":{"content":[{"type":"text","text":format!("<local-command-stdout>Set model to {id}</local-command-stdout>")}]}});
    format!("{cmd}\n{receipt}\n")
}
#[test]
fn a32_manifest_is_guarded_and_matches_by_family() {
    use std::fs;
    let t = Temp::new();
    let p = t.0.join(".cc-agent.json");
    let mut r = transcript::Transcript::new(p.clone(), "a".into(), Arc::new(Local), None, 0);
    fs::write(&p, r#"{"model":"opus","model_override":"haiku"}"#).unwrap();
    assert_eq!(r.desired().as_deref(), Some("haiku"));
    assert_eq!(r.begin("claude-opus-5-6", || 1), None);
    assert!(!fs::read_to_string(&p).unwrap().contains("override"));
    r.finish(2);
    assert_eq!(r.begin("FABLE", || 3), None);
    assert_eq!(r.desired().as_deref(), Some("fable"));
    for bad in [r#"{"tmux_session":"b"}"#, "[1]", "{"] {
        fs::write(&p, bad).unwrap();
        assert!(r.begin("opus", || 4).is_some());
        assert_eq!(fs::read_to_string(&p).unwrap(), bad);
    }
}
#[test]
fn a33_partial_rollout_replacement_and_competing_manual_switch() {
    use std::{fs, io::Write};
    let t = Temp::new();
    let manifest = t.0.join(".cc-agent.json");
    let path = t.0.join("s.jsonl");
    fs::write(&manifest, r#"{"model":"opus"}"#).unwrap();
    let old = pair("Haiku 4.5", 200);
    fs::write(&path, &old[..old.len() - 5]).unwrap();
    let mut r = transcript::Transcript::new(manifest, "t".into(), Arc::new(Local), Some(&path), 100);
    let append = |s: &str| {
        fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap()
            .write_all(s.as_bytes())
            .unwrap()
    };
    append(&old[old.len() - 5..]);
    assert!(r.read(&path, true).unwrap().model.matches("haiku"));
    assert_eq!(r.desired().as_deref(), Some("opus"));
    fs::rename(&path, t.0.join("old")).unwrap();
    fs::write(&path, pair("Fable 4", 50)).unwrap();
    r.read(&path, false);
    assert_eq!(r.desired().as_deref(), Some("opus"));
    append(&pair("Fable 5", 300));
    r.read(&path, false);
    assert_eq!(r.desired().as_deref(), Some("claude-fable-5"));
    r.begin("opus", || 400);
    append(&pair("Haiku 4", 500));
    r.read(&path, false);
    assert_eq!(r.desired().as_deref(), Some("opus"));
    append(&pair("Opus 5.5", 600));
    r.read(&path, false);
    r.finish(700);
    append(&pair("Haiku 5", 701));
    r.read(&path, false);
    assert_eq!(r.desired().as_deref(), Some("claude-haiku-5"));
}

impl Temp {
    pub(super) fn settings(&self) -> Settings {
        let mut a: AgentConf = toml::from_str("name='test'\nchannel_bot_control_wait_ms=2000").unwrap();
        a.workspace = Some(self.0.clone());
        a.channel_bot_projects_dir = Some(self.0.clone());
        let mut settings = Settings::new(&a, self.0.clone()).unwrap();
        settings.verify_ms = 600;
        settings.tries = 1;
        settings
    }
    fn controller(&self, io: &Arc<Fake>, settings: Settings) -> Arc<Controller> {
        if let Lookup::Found(m) = &mut *io.main.lock().unwrap() {
            m.transcript = self.0.join(format!("{}.jsonl", m.sid));
        }
        Controller::new(
            settings,
            Store::open(&self.0.join("test.db")).unwrap(),
            Arc::new(Local),
            io.clone(),
            0,
        )
    }
}
#[tokio::test]
async fn a34_reply_with_older_request_loses_and_saved_evidence_needs_same_birth() {
    use std::fs;
    let tmp = Temp::new();
    let io = Fake::new();
    io.push(limit(0));
    let path = tmp.0.join("a.jsonl");
    let reply = serde_json::json!({"type":"assistant","requestRef":"q","timestamp":crate::onsen::iso(13000),"message":{"model":"haiku"}});
    let request = serde_json::json!({"type":"api-request","id":"q","timestamp":crate::onsen::iso(11000)});
    fs::write(&path, format!("{request}\n{}{reply}\n", pair("Opus 5", 12000))).unwrap();
    let ctl = tmp.controller(&io, tmp.settings());
    ctl.poll().await;
    assert!(io.keys().is_empty());
    assert_eq!(ctl.observed(true, 64 * lines::MIB).await.unwrap().id, "claude-opus-5");
    assert_eq!(io.launch_count.load(Ordering::SeqCst), 1);
    fs::write(&path, format!("{reply}\n")).unwrap();
    assert_eq!(ctl.observed(true, lines::MIB).await.unwrap().id, "haiku");
    *io.main.lock().unwrap() = Lookup::Found(main_for("b"));
    let second = tmp.controller(&io, tmp.settings());
    assert_eq!(second.observed(true, lines::MIB).await.unwrap().id, "haiku");
    io.birth.store(9500, Ordering::SeqCst);
    let third = tmp.controller(&io, tmp.settings());
    assert!(third.observed(true, lines::MIB).await.is_none());
    io.birth.store(9000, Ordering::SeqCst);
    let mut settings = tmp.settings();
    settings.agent = "other".into();
    assert!(tmp.controller(&io, settings).observed(true, lines::MIB).await.is_none());
}

use execute::Attempt;
use job::{Error, Hooks, Job, Reply, Wait};
use std::sync::atomic::AtomicBool;
use tokio::sync::oneshot;

#[derive(Default)]
struct Press {
    pressed: bool,
    aborted: AtomicBool,
}
impl Wait for Press {
    fn requested(&self) -> bool {
        self.pressed
    }
    fn abort(&self) {
        self.aborted.store(true, Ordering::SeqCst);
    }
}
#[derive(Default)]
struct Client {
    replies: Mutex<Vec<String>>,
    wait: Arc<Press>,
    unavailable: bool,
    refused: bool,
    member: bool,
    stale: bool,
    switches: Mutex<Vec<oneshot::Receiver<bool>>>,
    applied: AtomicBool,
    restarts: AtomicI64,
    clears: AtomicI64,
    cancels: Arc<AtomicI64>,
    after: bool,
    block: Mutex<Option<oneshot::Receiver<()>>>,
}
impl Client {
    fn messages(&self) -> Vec<String> {
        self.replies.lock().unwrap().clone()
    }
    fn pressing() -> Arc<Self> {
        Arc::new(Self {
            wait: Arc::new(Press {
                pressed: true,
                ..Default::default()
            }),
            ..Default::default()
        })
    }
}
impl Hooks for Client {
    fn reply(&self, r: Reply) -> BoxFuture<'_, Result<(), Error>> {
        Box::pin(async move {
            self.replies.lock().unwrap().push(r.text.clone());
            if r.wait.is_some() {
                assert_eq!(r.keyboard[0][0].callback_data, "control-now");
                if self.unavailable {
                    return Err(Error::WaitButtonUnavailable);
                }
            } else {
                assert!(r.keyboard.is_empty());
            }
            if self.refused {
                return Err(Error::Delivery("refused".into()));
            }
            if r.text.starts_with('✅') {
                let pause = self.block.lock().unwrap().take();
                if let Some(rx) = pause {
                    let _ = rx.await;
                }
            }
            Ok(())
        })
    }
    fn wait(&self) -> Arc<dyn Wait> {
        self.wait.clone()
    }
    fn member(&self) -> bool {
        self.member
    }
    fn current(&self, pid: u32, sid: &str) -> bool {
        !self.stale && pid == 151 && sid == "a"
    }
    fn applied(&self) {
        self.applied.store(true, Ordering::SeqCst);
    }
    fn switch_result(&self, proof: oneshot::Receiver<bool>) {
        self.switches.lock().unwrap().push(proof);
    }
    fn restart(&self) -> BoxFuture<'_, Result<(), String>> {
        self.restarts.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { Ok(()) })
    }
    fn before_clear(&self, _: u32, _: &str) -> Option<job::Cancel> {
        self.clears.fetch_add(1, Ordering::SeqCst);
        let c = self.cancels.clone();
        Some(Box::new(move || {
            c.fetch_add(1, Ordering::SeqCst);
        }))
    }
    fn after_clear<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Result<bool, String>> {
        Box::pin(async { Ok(self.after) })
    }
}
fn queued(cmd: &str) -> Snap {
    prompt_snap(
        &format!("❯ {cmd}\n⎿ Queued · ctrl+x ctrl+s to send now"),
        "\x1b[2mPress up to edit queued messages",
        "",
    )
}
async fn attempt(ctl: &Controller, cmd: &str, client: &Arc<Client>) -> Option<String> {
    Attempt::default()
        .execute(ctl, cmd, &mut Job::new(client.clone()))
        .await
        .unwrap()
}
#[tokio::test]
async fn a42_away_and_actual_launch_are_not_a_submitted_switch() {
    let t = Temp::new();
    let io = Fake::new();
    let ctl = t.controller(&io, t.settings());
    let client = Arc::new(Client::default());
    *io.on_sleep.lock().unwrap() = Some(io.main());
    *io.main.lock().unwrap() = Lookup::Absent;
    *io.launch.lock().unwrap() = Some("claude-opus-5-6".into());
    io.push(idle());
    assert_eq!(
        attempt(&ctl, "/model opus", &client).await.unwrap(),
        "✅ 主對話已用 claude-opus-5-6 開起來"
    );
    assert_eq!(
        client.messages(),
        ["主對話現在不在（正在重開），起來後自動換成 opus，做完回報"]
    );
    assert!(client.switches.lock().unwrap().is_empty());
    *io.main.lock().unwrap() = Lookup::Unidentified;
    assert_eq!(
        attempt(&ctl, "/model opus", &client).await.unwrap(),
        "沒換成：主對話等了 2 秒都沒起來（找不到唯一的主對話 tmux pane）"
    );
    *io.main.lock().unwrap() = Lookup::Absent;
    assert!(attempt(&ctl, "/model opus", &client).await.is_none());
    assert!(io.keys().is_empty());
}
#[tokio::test]
async fn a42_a43_busy_typing_and_wait_button_rules() {
    let t = Temp::new();
    for (cmd, pressed, typed) in [
        ("/codex:setup --enable-review-gate", false, false),
        ("/codex:setup --enable-review-gate", true, true),
        ("/mcp", false, true),
        ("/effort high", false, true),
        ("/model opus", false, true),
    ] {
        let io = Fake::new();
        let ctl = t.controller(&io, t.settings());
        let client = if pressed {
            Client::pressing()
        } else {
            Arc::new(Client::default())
        };
        io.push(if cmd == "/model opus" { queued("other") } else { busy() });
        attempt(&ctl, cmd, &client).await;
        assert_eq!(!io.keys().is_empty(), typed, "{cmd}");
        if cmd.starts_with("/codex") {
            assert_eq!(
                client.messages(),
                ["正在執行 /codex:setup --enable-review-gate，正在等這個回合結束"]
            );
        }
        if cmd == "/effort high" {
            assert_eq!(client.messages(), ["正在執行 /effort high"]);
        }
        if cmd == "/mcp" {
            assert!(client.messages().is_empty());
        }
        assert!(client.wait.aborted.load(Ordering::SeqCst));
        assert!(ctl.submitted.lock().unwrap().is_none());
    }
}
#[tokio::test]
async fn a43_a44_existing_clear_and_short_gap() {
    let t = Temp::new();
    let io = Fake::new();
    let ctl = t.controller(&io, t.settings());
    io.push(queued("/clear"));
    io.push(queued("/clear"));
    io.change(Lookup::Absent, idle());
    io.change(Lookup::Unidentified, idle());
    io.change(Lookup::Absent, idle());
    io.change(Lookup::Found(main_for("b")), idle());
    io.push(idle());
    let client = Arc::new(Client::default());
    assert_eq!(attempt(&ctl, "/clear", &client).await.unwrap(), execute::CLEARED);
    assert_eq!(io.now(), 10300);
    assert!(io.keys().is_empty());
    assert!(client.messages().is_empty());
}
#[tokio::test]
async fn a44_model_new_session_receipt_must_be_strictly_later() {
    for (at, ok) in [(10000, false), (10001, true), (10601, false)] {
        let t = Temp::new();
        let io = Fake::new();
        let ctl = t.controller(&io, t.settings());
        let mut b = main_for("b");
        b.transcript = t.0.join("b.jsonl");
        io.events
            .lock()
            .unwrap()
            .push_back((b.transcript.clone(), pair("Opus 5.5", at)));
        io.push(idle());
        io.push(idle());
        io.change(Lookup::Found(b), idle());
        io.push(idle());
        let result = attempt(&ctl, "/model opus", &Arc::new(Client::default())).await.unwrap();
        assert_eq!(result.starts_with('✅'), ok, "{result}");
        assert_eq!(io.keys(), ["/model opus|Enter"]);
    }
}
#[tokio::test]
async fn a44_toast_is_proof_ordinary_answer_is_not() {
    let t = Temp::new();
    let io = Fake::new();
    let ctl = t.controller(&io, t.settings());
    io.push(busy());
    io.push(busy());
    io.push(prompt_snap("Set effort level to high", "", "esc to interrupt"));
    let client = Arc::new(Client::default());
    assert_eq!(
        attempt(&ctl, "/effort high", &client).await.unwrap(),
        "✅ 已執行 /effort high：Set effort level to high"
    );
    io.events.lock().unwrap().push_back((
        t.0.join("a.jsonl"),
        format!(
            "{}\n",
            serde_json::json!({"type":"assistant","timestamp":crate::onsen::iso(io.now()+1),"message":{"model":"opus"}})
        ),
    ));
    assert!(!attempt(&ctl, "/model opus", &client).await.unwrap().starts_with('✅'));
}
#[tokio::test]
async fn a45_mixed_queue_one_escape_and_one_returned_draft_enter() {
    let t = Temp::new();
    let io = Fake::new();
    let mut s = t.settings();
    s.verify_ms = 45000;
    s.idle_ms = 5000;
    let ctl = t.controller(&io, s);
    io.push(busy());
    io.push(busy());
    for _ in 0..9 {
        io.push(queued("other"));
    }
    for _ in 0..3 {
        io.push(prompt_snap("", "/clear", ""));
    }
    io.change(Lookup::Found(main_for("b")), idle());
    io.push(idle());
    assert_eq!(
        attempt(&ctl, "/clear", &Arc::new(Client::default())).await.unwrap(),
        execute::CLEARED
    );
    assert_eq!(io.keys(), ["/clear|Enter", "Escape", "Enter"]);
}
#[tokio::test]
async fn a45_only_a_new_request_releases_another_escape() {
    for newer in [false, true] {
        let t = Temp::new();
        let io = Fake::new();
        let ctl = t.controller(&io, t.settings());
        let row = serde_json::json!({"type":"api-request","sessionId":"a","timestamp":crate::onsen::iso(if newer{10120}else{9990})});
        io.events.lock().unwrap().push_back((t.0.join("a.jsonl"), format!("{row}\n")));
        io.push(queued("/clear"));
        attempt(&ctl, "/clear", &Arc::new(Client::default())).await;
        assert_eq!(io.keys().len(), if newer { 2 } else { 1 });
    }
}
#[tokio::test]
async fn a45_pressed_queue_requires_exclusive_enqueue() {
    for events in [1, 2] {
        let t = Temp::new();
        let io = Fake::new();
        let ctl = t.controller(&io, t.settings());
        let event = serde_json::json!({"type":"queue-operation","sessionId":"a","operation":"enqueue","content":"/agents"});
        io.events
            .lock()
            .unwrap()
            .push_back((t.0.join("a.jsonl"), format!("{event}\n").repeat(events)));
        io.push(idle());
        io.push(idle());
        io.push(queued("/agents"));
        let result = attempt(&ctl, "/agents", &Client::pressing()).await.unwrap();
        assert_eq!(io.keys().contains(&"Escape".into()), events == 1);
        assert_eq!(result.contains("輸入佇列已變動"), events == 2);
    }
}
#[tokio::test]
async fn a46_confirm_once_only_matching_target_and_abort_wait() {
    let t = Temp::new();
    for level in ["low", "high"] {
        let io = Fake::new();
        let ctl = t.controller(&io, t.settings());
        io.push(idle());
        io.push(idle());
        io.push(snap(&format!(
            "Change effort level?\n❯ 1. Yes, switch to {level}\n  2. No, go back"
        )));
        let client = Arc::new(Client::default());
        attempt(&ctl, "/effort high", &client).await;
        assert_eq!(io.keys().len(), if level == "high" { 2 } else { 1 });
        assert!(client.wait.aborted.load(Ordering::SeqCst));
        assert!(ctl.submitted.lock().unwrap().is_none());
    }
    let io = Fake::new();
    let ctl = t.controller(&io, t.settings());
    io.push(busy());
    let client = Arc::new(Client {
        unavailable: true,
        ..Default::default()
    });
    assert_eq!(
        attempt(&ctl, "/codex:setup --enable-review-gate", &client).await.unwrap(),
        "沒送：無法送出「⚡ 立即執行」按鈕"
    );
    assert!(client.wait.aborted.load(Ordering::SeqCst));
    assert!(ctl.submitted.lock().unwrap().is_none());
    assert!(io.keys().is_empty());
}

fn manifest(t: &Temp, contents: &str) {
    std::fs::write(t.0.join(".cc-agent.json"), contents).unwrap();
}
async fn run_command(ctl: &Controller, cmd: &str, client: &Arc<Client>) -> String {
    ctl.command(cmd, &mut Job::new(client.clone())).await.unwrap()
}
#[tokio::test]
async fn a47_registry_at_failure_prevents_a_second_clear_and_real_failure_retries() {
    let t = Temp::new();
    let mut s = t.settings();
    s.tries = 2;
    let io = Fake::new();
    let ctl = t.controller(&io, s.clone());
    let client = Arc::new(Client::default());
    io.push(idle());
    io.push(idle());
    // The last capture itself fails but the same process now reports session b.
    io.change(
        Lookup::Found(Main {
            pane: Some("%9".into()),
            ..main_for("b")
        }),
        idle(),
    );
    assert_eq!(run_command(&ctl, "/clear", &client).await, execute::CLEARED);
    assert_eq!(io.keys(), ["/clear|Enter"]);
    assert!(client.messages().is_empty());
    let io = Fake::new();
    let ctl = t.controller(&io, s.clone());
    io.push(idle());
    assert_eq!(run_command(&ctl, "/clear", &client).await, "沒清掉，畫面上是空白輸入框");
    assert_eq!(client.messages(), ["第 1 次沒成功（空白輸入框），自己再試一次"]);
    assert_eq!(io.keys().len(), 2);
    assert_eq!(io.now(), 13200);
    let io = Fake::new();
    let ctl = t.controller(&io, s);
    io.push(prompt_snap("", "mine", ""));
    assert_eq!(run_command(&ctl, "/clear", &client).await, "沒送：畫面上是輸入框已有文字");
    assert_eq!(client.messages().len(), 1);
}
#[tokio::test]
async fn a48_restart_needs_saved_typed_and_nonbusy_final_attempt() {
    for busy_last in [false, true] {
        let t = Temp::new();
        manifest(&t, r#"{"model":"haiku"}"#);
        let io = Fake::new();
        let mut s = t.settings();
        s.tries = 3;
        let ctl = t.controller(&io, s);
        // Each attempt has two preflight and four verification looks.
        for _ in 0..12 {
            io.push(if busy_last { idle() } else { busy() });
        }
        io.push(if busy_last { busy() } else { idle() });
        let client = Arc::new(Client::default());
        let result = run_command(&ctl, "/model opus", &client).await;
        assert!(result.contains("直接換 3 次都沒成功"), "{result}");
        assert_eq!(result.contains("它還在跑這個回合，沒替它重開"), busy_last);
        assert_eq!(result.contains("已強制重開"), !busy_last);
        assert!(!result.starts_with('✅'));
        assert_eq!(client.restarts.load(Ordering::SeqCst), i64::from(!busy_last));
        assert_eq!(client.switches.lock().unwrap().len(), 1);
        assert_eq!(io.keys(), ["/model opus|Enter", "/model opus|Enter", "/model opus|Enter"]);
        assert_eq!(ctl.transcript.lock().unwrap().desired().as_deref(), Some("opus"));
        assert_eq!(client.messages().len(), 3);
    }
}
#[tokio::test]
async fn a48_manifest_failure_does_not_prevent_live_proof_and_invalid_never_writes() {
    for good in [false, true] {
        let t = Temp::new();
        manifest(&t, "{");
        let io = Fake::new();
        let ctl = t.controller(&io, t.settings());
        let client = Arc::new(Client::default());
        if good {
            io.push(idle());
            io.push(idle());
            io.push(prompt_snap("⎿ Set model to Opus 5.5", "", ""));
        } else {
            io.push(prompt_snap("", "draft", ""));
        }
        let result = run_command(&ctl, "/model opus", &client).await;
        if good {
            assert!(result.starts_with("✅ 主對話已切換為 claude-opus-5-5（設定檔沒寫進去："));
            assert_eq!(ctl.observed(false, lines::MIB).await.unwrap().id, "claude-opus-5-5");
        } else {
            assert!(result.contains("設定檔寫不進去") && result.contains("也沒辦法直接換：輸入框已有文字"));
        }
        assert_eq!(client.restarts.load(Ordering::SeqCst), 0);
        assert_eq!(std::fs::read_to_string(t.0.join(".cc-agent.json")).unwrap(), "{");
        manifest(&t, "{}");
        assert_eq!(
            run_command(&ctl, "/model no way", &client).await,
            "沒送：模型代號無效（no way）"
        );
        assert_eq!(std::fs::read_to_string(t.0.join(".cc-agent.json")).unwrap(), "{}");
    }
}
#[tokio::test]
async fn a48_absent_main_and_warning_suffix() {
    let t = Temp::new();
    manifest(&t, "{}");
    let io = Fake::new();
    let ctl = t.controller(&io, t.settings());
    let client = Arc::new(Client::default());
    let m = io.main();
    *io.main.lock().unwrap() = Lookup::Absent;
    assert_eq!(
        run_command(&ctl, "/model opus", &client).await,
        "主對話等了 2 秒都沒起來，已記下：開起來就用 opus"
    );
    *io.main.lock().unwrap() = m;
    io.push(busy());
    std::fs::create_dir(t.0.join(".claude")).unwrap();
    std::fs::write(t.0.join(".claude/settings.json"), "{").unwrap();
    let reply = run_command(&ctl, "/model haiku", &client).await;
    assert!(reply.ends_with(scope::WARN));
    assert_eq!(client.restarts.load(Ordering::SeqCst), 0);
}
#[tokio::test]
async fn a49_fifo_notice_proof_and_final_reply_are_distinct() {
    let t = Temp::new();
    manifest(&t, "{}");
    let io = Fake::new();
    let ctl = t.controller(&io, t.settings());
    let (release, pause) = oneshot::channel();
    let first = Arc::new(Client {
        block: Mutex::new(Some(pause)),
        ..Default::default()
    });
    let next = Arc::new(Client::default());
    let member = Arc::new(Client {
        member: true,
        after: true,
        ..Default::default()
    });
    io.push(busy());
    io.push(busy());
    io.push(prompt_snap("Set model to Opus 5.5", "", "esc to interrupt"));
    io.push(idle());
    io.push(idle());
    io.push(prompt_snap("Set effort level to high", "", ""));
    io.push(idle());
    io.push(idle());
    io.change(Lookup::Found(main_for("b")), idle());
    io.push(idle());
    io.events
        .lock()
        .unwrap()
        .push_back((t.0.join("a.jsonl"), pair("Opus 5.5", 10001)));
    ctl.run("/model opus".into(), first.clone()).await.unwrap();
    let proof = first.switches.lock().unwrap().pop().unwrap();
    ctl.run("/effort high".into(), next.clone()).await.unwrap();
    assert_eq!(next.messages(), ["前一個指令還在做，做完接著做 /effort high"]);
    let c = ctl.clone();
    let m = member.clone();
    let done = tokio::spawn(async move { c.run("/clear".into(), m).await });
    assert!(proof.await.unwrap());
    assert_eq!(io.keys(), ["/model opus|Enter"]);
    assert!(!done.is_finished());
    assert!(member.messages().is_empty());
    release.send(()).unwrap();
    done.await.unwrap().unwrap();
    assert_eq!(io.keys(), ["/model opus|Enter", "/effort high|Enter", "/clear|Enter"]);
    assert!(next.messages().last().unwrap().contains("scope=session"));
    assert!(member.applied.load(Ordering::SeqCst));
    assert!(member.messages().is_empty());
    assert!(ctl.tail.lock().unwrap().is_none());
    ctl.read(&t.0.join("a.jsonl"), false).await;
    assert_eq!(ctl.transcript.lock().unwrap().desired().as_deref(), Some("claude-opus-5-5"));
}
#[tokio::test]
async fn a49_stale_member_and_failed_switch_never_signal_applied() {
    let t = Temp::new();
    manifest(&t, "{}");
    let io = Fake::new();
    let ctl = t.controller(&io, t.settings());
    io.push(idle());
    let member = Arc::new(Client {
        member: true,
        stale: true,
        ..Default::default()
    });
    ctl.run("/clear".into(), member.clone()).await.unwrap();
    assert_eq!(member.messages(), ["沒送：主線或回合已變動"]);
    assert!(!member.applied.load(Ordering::SeqCst));
    assert!(io.keys().is_empty());
    let action = Arc::new(Client::default());
    ctl.run("/model opus".into(), action.clone()).await.unwrap();
    let proof = action.switches.lock().unwrap().pop().unwrap();
    assert!(!proof.await.unwrap());
    assert_eq!(ctl.transcript.lock().unwrap().desired().as_deref(), Some("opus"));
}
#[tokio::test]
async fn a49_refused_notice_resolves_false_no_keys_and_preserves_selection() {
    let t = Temp::new();
    manifest(&t, "{}");
    let io = Fake::new();
    let ctl = t.controller(&io, t.settings());
    io.push(idle());
    let client = Arc::new(Client {
        refused: true,
        ..Default::default()
    });
    assert_eq!(
        ctl.run("/model opus".into(), client.clone()).await,
        Err(Error::Delivery("refused".into()))
    );
    let proof = client.switches.lock().unwrap().pop().unwrap();
    assert!(!proof.await.unwrap());
    assert!(io.keys().is_empty());
    assert_eq!(ctl.transcript.lock().unwrap().desired().as_deref(), Some("opus"));
    assert!(ctl.tail.lock().unwrap().is_none());
    assert!(ctl.submitted.lock().unwrap().is_none());
}
#[tokio::test]
async fn a49_clear_cancellation_and_input_guard_after_send_failure() {
    let t = Temp::new();
    let io = Fake::new();
    let ctl = t.controller(&io, t.settings());
    io.push(idle());
    *io.key_error.lock().unwrap() = Some(pane::SYNC_INPUT.into());
    let client = Arc::new(Client::default());
    ctl.run("/clear".into(), client.clone()).await.unwrap();
    assert_eq!(client.messages(), [pane::SYNC_INPUT]);
    assert_eq!(client.cancels.load(Ordering::SeqCst), 1);
    assert_eq!(client.clears.load(Ordering::SeqCst), 1);
    assert!(ctl.submitted.lock().unwrap().is_none());
}

#[tokio::test]
async fn a34_poll_skips_overlapping_tick_and_caches_successful_mark() {
    let t = Temp::new();
    let io = Fake::new();
    let file = t.0.join("a.jsonl");
    let row = |id: &str| {
        format!(
            "{}\n",
            serde_json::json!({"type":"assistant","timestamp":crate::onsen::iso(18000),"message":{"model":id}})
        )
    };
    std::fs::write(&file, row("opus")).unwrap();
    let ctl = t.controller(&io, t.settings());
    io.push(idle());
    io.push(idle());
    let reading = ctl.polling.lock().await;
    ctl.poll().await;
    assert_eq!(io.looks.lock().unwrap().len(), 2);
    drop(reading);
    ctl.poll().await;
    assert_eq!(io.looks.lock().unwrap().len(), 1);
    std::fs::write(&file, row("test")).unwrap(); // identical path, inode and byte count
    assert_eq!(ctl.observed(true, 64 * lines::MIB).await.unwrap().id, "opus");
    assert_eq!(io.launch_count.load(Ordering::SeqCst), 1);
    assert!(io.keys().is_empty());
}

#[tokio::test]
async fn a48_quota_enter_sync_refusal_is_a_no_send_not_a_delivery_error() {
    let t = Temp::new();
    manifest(&t, "{}");
    let io = Fake::new();
    let ctl = t.controller(&io, t.settings());
    io.push(limit(0));
    *io.key_error.lock().unwrap() = Some(pane::SYNC_INPUT.into());
    let client = Arc::new(Client::default());
    let result = run_command(&ctl, "/model sonnet", &client).await;
    assert!(result.contains(pane::SYNC_INPUT) && result.contains("沒替它重開"));
    assert!(io.keys().is_empty());
    assert_eq!(client.restarts.load(Ordering::SeqCst), 0);
}
#[tokio::test]
async fn a46_already_owned_input_and_missing_post_type_wait_button() {
    let t = Temp::new();
    let io = Fake::new();
    let ctl = t.controller(&io, t.settings());
    io.push(idle());
    *ctl.submitted.lock().unwrap() = Some("/clear".into());
    let client = Arc::new(Client {
        unavailable: true,
        ..Default::default()
    });
    assert_eq!(
        attempt(&ctl, "/agents", &client).await.unwrap(),
        "沒送：主對話正在處理 /clear"
    );
    assert_eq!(ctl.submitted.lock().unwrap().as_deref(), Some("/clear"));
    *ctl.submitted.lock().unwrap() = None;
    io.push(idle());
    io.push(queued("/agents"));
    attempt(&ctl, "/agents", &client).await;
    assert_eq!(io.keys(), ["/agents|Enter"]);
    assert_eq!(
        client.messages(),
        [
            "/agents 已排隊，正在等這個回合結束",
            "無法送出「⚡ 立即執行」按鈕。Claude Code 處理後會回報結果。"
        ]
    );
    assert!(ctl.submitted.lock().unwrap().is_none());
}

#[test]
fn a33_compare_conflict_keeps_pending_even_when_size_stays_the_same() {
    struct Conflict(AtomicBool);
    impl Registry for Conflict {}
    impl Services for Conflict {
        fn replace(&self, path: &Path, pretty: &str, previous: Option<&str>) -> Result<bool, String> {
            if self.0.swap(false, Ordering::SeqCst) {
                Ok(false)
            } else {
                Local.replace(path, pretty, previous)
            }
        }
    }
    let t = Temp::new();
    manifest(&t, "{}");
    let path = t.0.join("a.jsonl");
    let mut r = transcript::Transcript::new(
        t.0.join(".cc-agent.json"),
        "t".into(),
        Arc::new(Conflict(AtomicBool::new(true))),
        None,
        0,
    );
    std::fs::write(&path, pair("Sonnet 5.6", 1000)).unwrap();
    r.read(&path, false);
    assert_eq!(r.desired(), None);
    r.read(&path, false);
    assert_eq!(r.desired().as_deref(), Some("claude-sonnet-5-6"));
}

#[tokio::test]
async fn a38_typed_effort_rejects_punctuation_but_allows_cli_extensions() {
    let t = Temp::new();
    let io = Fake::new();
    let ctl = t.controller(&io, t.settings());
    let client = Arc::new(Client {
        member: true,
        ..Default::default()
    });
    ctl.run("/effort hi-1".into(), client.clone()).await.unwrap();
    assert_eq!(client.messages(), ["沒送：effort 等級無效"]);
    assert!(io.keys().is_empty());
    io.push(idle());
    io.push(idle());
    io.push(prompt_snap("Set effort level to auto", "", ""));
    ctl.run("/effort auto".into(), client.clone()).await.unwrap();
    assert_eq!(io.keys(), ["/effort auto|Enter"]);
    assert!(client.applied.load(Ordering::SeqCst));
}

#[tokio::test]
async fn a44_clear_applied_hook_can_bridge_a_lost_registration() {
    let t = Temp::new();
    let io = Fake::new();
    let ctl = t.controller(&io, t.settings());
    io.push(idle());
    io.push(idle());
    io.change(Lookup::Unidentified, idle());
    io.clear_applied.store(true, Ordering::SeqCst);
    assert_eq!(
        attempt(&ctl, "/clear", &Arc::new(Client::default())).await.unwrap(),
        execute::CLEARED
    );
    assert_eq!(io.now(), 10000);
    assert_eq!(io.keys(), ["/clear|Enter"]);
}
#[tokio::test]
async fn a49_dropped_proof_is_distinct_from_a_failed_switch() {
    let action = Arc::new(Client::default());
    let mut job = Job::new(action.clone());
    job.bound("/model opus");
    let proof = action.switches.lock().unwrap().pop().unwrap();
    drop(job);
    assert!(proof.await.is_err());
    assert!(!action.applied.load(Ordering::SeqCst));
}
#[test]
fn cli_timestamps_require_a_valid_instant() {
    let parse = |v: &str| timestamp(&serde_json::json!({"timestamp":v}));
    assert_eq!(parse("2026-12-26T11:00:00.123+0800"), parse("2026-12-26T03:00:00.123Z"));
    for bad in [
        "2026-99-30T00:00:00Z",
        "2026-12-26T10:61:00Z",
        "2026-12-26T10:00:00Zx",
        "2026-12-26T10:00:00+999999999999999999",
    ] {
        assert!(parse(bad).is_none());
    }
}
