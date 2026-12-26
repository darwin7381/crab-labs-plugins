use super::*;
use actions::Permission;
use drive::{drive, Drive};
use std::{collections::VecDeque, os::unix::fs::PermissionsExt, sync::MutexGuard};

const TMUX: &str = "onwtest-c4-1";
const MENU: &str = "Models\n❯ 1. First\n  2. Second";
const BELOW: &str = "Models\n  1. First\n❯ 2. Second";
const OTHER: &str = "Another\n❯ 1. Different\n  2. Options";
const PERM: &str = "Safe?\n❯ 1. Yes, once\n  2. No";
const NEXT: &str = "Safe?\n❯ 1. Yes, always\n  2. No";
const PAID: &str = "Usage limit\n❯ 1. Upgrade your plan\n2. Choose extra usage";
const WAIT: &str = "Usage limit\n❯ 1. Upgrade\n2. Stop and wait for limit to reset";
const NO_MENU: &str = "prompt";

#[derive(Default)]
struct State {
    time: i64,
    looks: VecDeque<Option<String>>,
    ages: Vec<u64>,
    keys: Vec<String>,
    sleeps: Vec<u64>,
    officer: bool,
    officer_rearm: usize,
    generation: Option<Value>,
    owner_error: bool,
    dismiss: Option<Result<Dismiss, ()>>,
    attempts: usize,
    prompts: Vec<Permission>,
    status: Option<Value>,
    actions: Vec<Value>,
    cancelled: Vec<(String, String)>,
    applied: Vec<(String, String)>,
    removed: Vec<String>,
    saved: usize,
    block: Option<u64>,
}
#[derive(Default)]
struct Fake {
    state: Mutex<State>,
    slept: tokio::sync::Notify,
    resume: tokio::sync::Notify,
}
impl Fake {
    fn data(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap()
    }
    fn looks(&self, looks: &[Option<&str>]) {
        self.data().looks.extend(looks.iter().map(|s| s.map(str::to_owned)))
    }
    fn prompt(&self, id: &str, at: i64, non_main: bool) {
        self.data().prompts.push(Permission {
            request_id: id.into(),
            opened: at,
            ended: false,
            non_main,
            action: Some(id.into()),
        });
    }
    fn screen(self: &Arc<Self>) -> Arc<Screen> {
        let conf: AgentConf = toml::from_str(&format!("name='ava'\ntmux='{TMUX}'\nowner=' joey '")).unwrap();
        Screen::new(&conf, self.clone())
    }
}
impl ScreenHost for Fake {
    fn now(&self) -> i64 {
        self.data().time
    }
    fn capture<'a>(&'a self, tmux: &'a str, age: u64) -> BoxFuture<'a, Option<String>> {
        Box::pin(async move {
            assert_eq!(tmux, TMUX);
            let mut f = self.data();
            f.ages.push(age);
            f.looks.pop_front().expect("unexpected capture")
        })
    }
    fn key<'a>(&'a self, tmux: &'a str, key: &'static str) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            assert_eq!(tmux, TMUX);
            self.data().keys.push(key.into());
        })
    }
    fn sleep(&self, ms: u64) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            let block = {
                let mut s = self.data();
                s.sleeps.push(ms);
                s.block == Some(ms)
            };
            if block {
                self.slept.notify_one();
                self.resume.notified().await
            }
            self.data().time += ms as i64;
        })
    }
    fn officer_handles(&self, _: &str) -> bool {
        self.data().officer
    }
    fn officer_rearm(&self, _: &str) {
        self.data().officer_rearm += 1
    }
    fn main_generation(&self) -> Result<Option<Value>, ()> {
        let d = self.data();
        if d.owner_error {
            Err(())
        } else {
            Ok(d.generation.clone())
        }
    }
    fn dismiss_limit(&self) -> BoxFuture<'_, Result<Dismiss, ()>> {
        Box::pin(async {
            let mut d = self.data();
            d.attempts += 1;
            d.dismiss.unwrap_or(Ok(Dismiss::Stuck))
        })
    }
    fn actions(&self) -> &dyn Actions {
        self
    }
}
impl Actions for Fake {
    fn on(&self) -> bool {
        true
    }
    fn open(&self, sender: &str, body: Value, key: &str) -> Option<String> {
        assert_eq!(sender, "system:startup-picker");
        let mut d = self.data();
        d.actions.push(json!({"body":body,"key":key}));
        Some(format!("h{}", d.actions.len()))
    }
    fn id(&self, h: &str) -> Option<String> {
        Some(format!("id-{h}"))
    }
    fn pending_or_open(&self, _: &str) -> bool {
        true
    }
    fn cancel(&self, h: &str, why: &str) {
        self.data().cancelled.push((h.into(), why.into()))
    }
    fn applied(&self, h: &str, at: &str) {
        self.data().applied.push((h.into(), at.into()))
    }
    fn status(&self) -> Option<Value> {
        self.data().status.clone()
    }
    fn prompts(&self) -> Vec<Permission> {
        self.data().prompts.clone()
    }
    fn remove_pending(&self, id: &str) {
        self.data().removed.push(id.into())
    }
    fn mark_gone(&self, id: &str, how: &str, via: &str, _: i64) -> bool {
        assert_eq!((how, via), ("gone", "daemon"));
        let mut d = self.data();
        let p = d.prompts.iter_mut().find(|p| p.request_id == id).unwrap();
        p.ended = true;
        true
    }
    fn save_perm_open(&self) {
        self.data().saved += 1
    }
}

fn spec(menu: &str) -> Surface {
    picker::detect(menu).unwrap().surface(TMUX, "channel-bot")
}

#[tokio::test]
async fn watchdog_observes_officer_panes_debounces_and_respects_hot_schedule() {
    let f = Arc::new(Fake::default());
    let screen = f.screen();
    let mut last = 0;
    f.data().time = 2000;
    assert!(screen.poll_targets(&mut last).is_none());
    f.data().time = 7000;
    assert_eq!(screen.poll_targets(&mut last), Some(None));
    assert_eq!(last, 7000);
    f.data().status = Some(json!({"state":"waiting","detail":{"waitingFor":"model_picker"}}));
    f.looks(&[
        Some(MENU),
        Some(MENU),
        None,
        Some(""),
        Some(NO_MENU),
        Some(NO_MENU),
        Some(NO_MENU),
        Some(MENU),
        Some(MENU),
    ]);
    screen.tick(None).await;
    f.data().time = 9000;
    let hot = screen.poll_targets(&mut last).unwrap().unwrap();
    assert!(hot.contains(TMUX));
    screen.tick(Some(hot)).await;
    {
        let d = f.data();
        assert_eq!(d.actions.len(), 1);
        let action = &d.actions[0];
        assert!(action["key"]
            .as_str()
            .unwrap()
            .starts_with("picker:ava:onwtest-c4-1:generic-"));
        let body = &action["body"];
        assert_eq!(body["source"], "menu");
        assert_eq!(body["assignees"], json!(["joey"]));
        assert_eq!(body["session_id"], "main");
        assert_eq!(body["menu_kind"], "model_picker");
        assert_eq!(body["summary"], format!("{TMUX}：claude 停在一個選單：Models"));
        assert_eq!(body["body"],format!("🔀 claude 停在一個選單，請選擇：\nModels\n（channel-bot）點下面選項，我幫你選：\n\n1. First\n2. Second\n\n（{TMUX} 的畫面；按了就照 Telegram 上點的那樣按鍵）"));
        assert_eq!(
            body["options"],
            json!([{"id":"1","label":"First"},{"id":"2","label":"Second"}])
        );
        assert!(body.get("expires_at").is_none());
    }
    f.data().officer = true;
    for _ in 0..3 {
        screen.tick(None).await
    }
    assert!(f.data().cancelled.is_empty());
    for _ in 0..2 {
        screen.tick(None).await
    }
    assert_eq!(
        f.data().cancelled,
        vec![("h1".into(), "選單已經不在畫面上了（在畫面上選過，或逾時），沒有按".into())]
    );
    assert!(screen.hot_panes().is_empty());
    f.data().officer = false;
    screen.tick(None).await;
    assert_eq!(f.data().actions.len(), 1);
    screen.rearm(TMUX);
    screen.tick(None).await;
    assert_eq!(f.data().actions.len(), 2);
    assert_eq!(f.data().ages, vec![1000; 9]);
}

#[tokio::test]
async fn latch_does_not_reset_for_a_changed_key_or_ask_a_seen_generic_again() {
    let f = Arc::new(Fake::default());
    let s = f.screen();
    f.looks(&[Some(MENU), Some(OTHER), Some(NO_MENU), Some(MENU), Some(MENU)]);
    for _ in 0..4 {
        s.tick(None).await
    }
    assert_eq!(f.data().actions.len(), 1);
    assert_eq!(f.data().cancelled[0].1, "畫面換了一個選單，這個已經不在了，沒有按");
    s.rearm(TMUX);
    s.tick(None).await;
    assert_eq!(f.data().actions.len(), 2);
    let mut p = Pane::default();
    let target = Target {
        tmux: TMUX.into(),
        label: "channel-bot".into(),
    };
    for i in 0..201 {
        let mut pk = picker::detect(MENU).unwrap();
        pk.key = format!("generic-{i}");
        p.surface(&target, Some(pk), |_| false).unwrap();
        p.surface(&target, None, |_| false);
    }
    assert!(p.sent.is_empty());
}

#[tokio::test]
async fn wall_defers_by_key_then_forces_only_one_surface_and_never_spends() {
    let f = Arc::new(Fake::default());
    let s = f.screen();
    f.data().generation = Some(json!({"state":"idle","wall_since":11}));
    f.looks(&[Some(PAID), Some(PAID), Some(PAID), Some(PAID)]);
    s.tick(None).await;
    assert!(s.panes.lock().unwrap()[TMUX].deferred.is_some());
    assert!(f.data().actions.is_empty());
    let res = s.inspect_main_menu(true, "probe").await.unwrap();
    assert!(res.resurfaced && res.chose.is_none());
    assert_eq!(f.data().attempts, 0);
    s.tick(None).await;
    s.tick(None).await;
    assert_eq!(f.data().actions.len(), 1);
    assert!(f.data().keys.is_empty());
    let mut p = Pane::default();
    let pk = picker::detect(WAIT).unwrap();
    let target = Target {
        tmux: TMUX.into(),
        label: "main".into(),
    };
    p.surface(&target, Some(pk.clone()), |_| true);
    p.surface(&target, None, |_| true);
    assert!(p.deferred.is_none());
    assert!(p.surface(&target, Some(pk), |_| false).is_some());
}

#[tokio::test]
async fn wall_drive_delegates_to_the_strict_driver_and_rearms_the_officer() {
    let f = Arc::new(Fake::default());
    let s = f.screen();
    f.data().officer = true;
    for r in [
        Ok(Dismiss::Ok),
        Ok(Dismiss::Gone),
        Ok(Dismiss::Unbound),
        Ok(Dismiss::Stuck),
        Ok(Dismiss::Synchronized),
        Err(()),
    ] {
        f.data().dismiss = Some(r);
        f.looks(&[Some(WAIT)]);
        let res = s.inspect_main_menu(true, "wall").await.unwrap();
        assert_eq!(res.chose, Some(1));
        assert_eq!(res.result, Some(r.unwrap_or(Dismiss::Error)));
        assert_eq!(res.resurfaced, !matches!(r, Ok(Dismiss::Ok | Dismiss::Gone)));
    }
    assert_eq!(f.data().officer_rearm, 4);
    f.looks(&[Some(WAIT), Some("❯ 1. Wait here\n2. Leave"), None, Some(NO_MENU)]);
    assert!(s.inspect_main_menu(false, "read").await.unwrap().resurfaced);
    assert!(s.inspect_main_menu(true, "unrelated").await.unwrap().resurfaced);
    assert!(s.inspect_main_menu(true, "unreadable").await.is_none());
    assert!(s.inspect_main_menu(true, "normal").await.is_none());
    assert_eq!(f.data().attempts, 6);
    assert!(f.data().keys.is_empty());
    assert!(f.data().ages.iter().all(|age| *age == 250));
}

#[test]
fn wait_exclusions_and_ownership() {
    for forbidden in [
        "continue",
        "resume automatically",
        "keep going",
        "upgrade",
        "extra usage",
        "switch",
        "request more",
        "add funds",
        "purchase",
        "buy",
        "billing",
        "payment",
        "pay",
        "credit",
        "$",
        "€",
        "£",
        "¥",
        "plan",
        "Opus",
        "sonnet",
        "haiku",
        "fable",
        "model",
        "don’t continue",
        "do not continue",
        "never",
        "exit",
        "quit",
        "trust",
        "delete",
        "remove",
    ] {
        assert_eq!(pick_wait(&[format!("Wait here then {forbidden}")]), None, "{forbidden}");
    }
    assert_eq!(
        pick_wait(&[
            "Wait here, then continue automatically".into(),
            "Stop and wait for reset".into()
        ]),
        Some(1)
    );
    let options = vec!["limit".to_string()];
    assert!(main_menu_owned(&json!({"state":"in_turn"}), &options));
    assert!(!main_menu_owned(&json!({"state":"idle"}), &options));
    assert!(!main_menu_owned(&json!({"state":"gone","wall_since":9}), &options));
    assert!(main_menu_owned(&json!({"state":"idle","wall_since":9}), &[]));
}

#[test]
fn menu_owner_liveness_freshness_and_conditional_cleanup() {
    let home = std::env::temp_dir().join(format!("onwtest-c4-{}", crate::onsen::uuid()));
    let owner = MenuOwner::new(&home, "pane:5", "ava");
    let path = owner.path.clone();
    assert!(path.ends_with(".claude/lanes/menu-owner/pane_5.json"));
    owner.write(12);
    assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o644);
    let mtime = fs::metadata(&path)
        .unwrap()
        .modified()
        .unwrap()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    assert_eq!(menu_owner_of(&home, "pane:5", mtime + 120000).as_deref(), Some("lanes-wall"));
    assert!(menu_owner_of(&home, "pane:5", mtime + 120001).is_none());
    assert_eq!(read_json(&path).unwrap()["agent"], "ava");
    fs::write(&path, json!({"pid":2147483647}).to_string()).unwrap();
    assert!(menu_owner_of(&home, "pane:5", mtime).is_none());
    drop(owner);
    assert!(path.exists());
    let owner = MenuOwner::new(&home, "pane:5", "ava");
    owner.write(15);
    drop(owner);
    assert!(!path.exists());
    fs::remove_dir_all(home).unwrap();
}

#[tokio::test]
async fn permission_arrives_during_grace_and_old_prompts_retire_only_on_proof() {
    let f = Arc::new(Fake::default());
    let s = f.screen();
    f.data().block = Some(2000);
    f.looks(&[Some(PERM)]);
    s.tick(None).await;
    f.slept.notified().await;
    f.prompt("remote", 0, true);
    f.prompt("main", 500, false);
    f.resume.notify_one();
    tokio::task::yield_now().await;
    assert_eq!(f.data().sleeps, [2000]);
    assert!(f.data().actions.is_empty());
    assert_eq!(f.data().ages, [1000]);
    assert!(s.hot_panes().contains(TMUX));
    for at in [2000, 2499, 2500] {
        s.observe(TMUX, None, at)
    }
    assert!(f.data().cancelled.is_empty());
    s.observe(TMUX, None, 2800);
    assert_eq!(f.data().removed, ["main"]);
    assert_eq!(f.data().saved, 1);
    assert_eq!(f.data().cancelled[0].1, "畫面上已經沒有這個詢問了（在畫面上回答了，或逾時）");
    assert!(s.hot_panes().is_empty());
    f.prompt("old", 3000, false);
    s.observe(TMUX, picker::detect(PERM).as_ref(), 3050);
    s.observe(TMUX, picker::detect(PERM).as_ref(), 4100);
    f.prompt("new", 4000, false);
    s.observe(TMUX, picker::detect(NEXT).as_ref(), 4200);
    assert_eq!(f.data().removed, ["main", "old"]);
    assert_eq!(f.data().cancelled[1].1, "畫面上已經換成下一個詢問（這一個在畫面上回答了）");
}

#[tokio::test]
async fn permission_grace_needs_a_matching_fresh_look_and_a_non_main_request_does_not_own_it() {
    let f = Arc::new(Fake::default());
    let s = f.screen();
    f.data().status = Some(json!({"state":"waiting","detail":{"waitingFor":"ToolPermissionDialog"}}));
    f.prompt("other", 0, true);
    f.looks(&[None, Some(OTHER), Some(PERM), Some(PERM)]);
    for _ in 0..4 {
        s.after_grace(spec(PERM)).await
    }
    assert_eq!(f.data().actions.len(), 1);
    assert_eq!(f.data().actions[0]["body"]["menu_kind"], "permission");
    assert_eq!(f.data().ages, [0; 4]);
}

#[tokio::test]
async fn action_sends_ten_options_but_keeps_the_full_menu() {
    let f = Arc::new(Fake::default());
    let s = f.screen();
    let menu = (1..=11)
        .map(|i| format!("{}{i}. item {i}", if i == 11 { "❯ " } else { "" }))
        .collect::<Vec<_>>()
        .join("\n");
    let pk = spec(&menu);
    assert_eq!(pk.buttons.len(), 11);
    assert_eq!(pk.buttons[10].text, "11. item 11");
    assert!(pk.buttons[10].callback_data.ends_with(":10"));
    s.open_picker(pk);
    {
        let d = f.data();
        let body = &d.actions[0]["body"];
        assert_eq!(body["options"].as_array().unwrap().len(), 10);
        assert_eq!(body["options"][9]["id"], "10");
        assert!(string(&body["body"]).contains("11. item 11"));
    }
    for option in ["", "001", "0", "１２", "12", "1a"] {
        assert_eq!(s.apply("id-h1", "adopted", option).await, Some(false));
        assert_eq!(f.data().cancelled.last().unwrap().1, format!("不認得的選項 {option}，沒有按"));
    }
    f.looks(&[Some(&menu), Some(&menu), Some(NO_MENU)]);
    assert_eq!(s.apply("id-h1", "adopted", "11").await, Some(true));
    assert_eq!(f.data().keys, ["Enter"]);
    assert_eq!(s.apply("id-h1", "adopted", "1").await, Some(false));
    assert_eq!(s.apply("another", "unused", "1").await, None);
}

#[tokio::test]
async fn press_uses_relative_cursor_checks_the_label_and_counts_failed_looks() {
    let f = Arc::new(Fake::default());
    let s = f.screen();
    s.open_picker(spec(BELOW));
    f.looks(&[Some(BELOW), Some(MENU), None, Some(NO_MENU)]);
    assert_eq!(s.apply("id-h1", "a", "01").await, Some(true));
    assert_eq!(f.data().keys, ["Up", "Enter"]);
    assert_eq!(f.data().sleeps, [100, 150, 400, 400]);
    assert_eq!(f.data().applied, [("a".into(), iso(1050))]);
    assert!(f.data().ages.iter().all(|age| *age == 0));
    let f = Arc::new(Fake::default());
    f.looks(&[Some(MENU), Some(BELOW), None, None, Some(OTHER), Some(MENU), None, Some(MENU)]);
    assert_eq!(drive(&*f, TMUX, 1, &spec(MENU).picker.key).await.unwrap(), Drive::Stuck);
    assert_eq!(f.data().keys, ["Down", "Enter"]);
    assert_eq!(f.data().sleeps, [100, 150, 400, 400, 400, 400, 400, 400]);
    let old = "This session is 4d old and 5k tokens.\n❯ 1. Resume from summary\n2. Full";
    let swapped = old.replace("❯ 1.", "1.").replace("2. Full", "❯ 2. Other");
    f.looks(&[Some(old), Some(&swapped)]);
    assert_eq!(drive(&*f, TMUX, 1, "resume-large-session").await.unwrap(), Drive::Stuck);
    assert_eq!(f.data().keys, ["Down", "Enter", "Down"]);
}

#[tokio::test]
async fn capture_errors_changed_keys_and_wrong_cursor_differ_before_enter() {
    for (looks, applied, keys, forced) in [
        (vec![None], false, vec![], true),
        (vec![Some(OTHER)], false, vec![], false),
        (vec![Some(BELOW), Some(OTHER)], false, vec!["Up"], false),
        (vec![Some(BELOW), None], true, vec!["Up"], false),
        (vec![Some(BELOW), Some(BELOW)], true, vec!["Up"], false),
    ] {
        let f = Arc::new(Fake::default());
        let s = f.screen();
        s.open_picker(spec(BELOW));
        f.looks(&looks);
        assert_eq!(s.apply("id-h1", "adopted", "1").await, Some(applied));
        assert_eq!(s.panes.lock().unwrap()[TMUX].forced, forced);
        assert_eq!(f.data().keys, keys);
        if applied {
            assert_eq!(f.data().applied.len(), 1);
            assert!(f.data().cancelled.is_empty());
        } else {
            let why = if forced {
                "這一刻讀不到畫面，沒有按；選單還在的話會再問一次"
            } else {
                "選單已經不在畫面上了（在別處選過、逾時、或畫面已變），沒有按"
            };
            assert_eq!(f.data().cancelled[0].1, why);
        }
    }
}

#[tokio::test]
async fn while_pressing_ignore_observer_absence_and_refuse_a_second_control() {
    let f = Arc::new(Fake::default());
    let s = f.screen();
    f.data().block = Some(150);
    s.open_picker(spec(MENU));
    f.looks(&[Some(MENU), Some(MENU), Some(NO_MENU)]);
    let screen = s.clone();
    let task = tokio::spawn(async move { screen.apply("id-h1", "a", "1").await });
    f.slept.notified().await;
    s.observe(TMUX, None, 100);
    s.observe(TMUX, None, 200);
    assert!(f.data().cancelled.is_empty());
    assert_eq!(s.apply("id-h1", "b", "1").await, Some(false));
    assert_eq!(f.data().cancelled[0], ("b".into(), "選單已經不在畫面上了，沒有按".into()));
    f.resume.notify_one();
    assert_eq!(task.await.unwrap(), Some(true));
    assert_eq!(f.data().keys, ["Enter"]);
}
