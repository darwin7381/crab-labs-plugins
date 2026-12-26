//! A16–A18. A keyboard is an expiring Onsen Action. Its callback data stays
//! in the agent process, so a later control can only select a stored option.
use super::{
    actions::{integer, Handle, NewAction},
    claim::Switch,
    clip, handlers,
    node::space,
    plain, truthy, Asked, Ctl, Place,
};
use crate::{
    now_ms,
    onsen::{hex, iso, Row},
};
use futures_util::FutureExt;
use serde_json::Value;
use std::{
    collections::VecDeque,
    panic::AssertUnwindSafe,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};

pub const SEND_NOW: &str = "control-now";
pub const SEND_NOW_LABEL: &str = "⚡ 立即執行";
pub const UNAVAILABLE: &str = "無法送出「⚡ 立即執行」按鈕";

type Callback = Box<dyn FnOnce() + Send>;
type Retire = Box<dyn FnOnce(bool) + Send>;

#[derive(Default)]
struct WaitState {
    requested: bool,
    finished: bool,
    on_press: Option<Callback>,
    retire: Option<Retire>,
}
#[derive(Default)]
pub struct ControlWait(Mutex<WaitState>);
impl ControlWait {
    pub fn new(on_press: impl FnOnce() + Send + 'static) -> Arc<Self> {
        Arc::new(Self(Mutex::new(WaitState {
            on_press: Some(Box::new(on_press)),
            ..Default::default()
        })))
    }
    pub fn requested(&self) -> bool {
        self.0.lock().unwrap().requested
    }
    pub fn press(&self) -> bool {
        let cb = {
            let mut st = self.0.lock().unwrap();
            if st.finished || st.requested {
                return false;
            }
            st.requested = true;
            st.on_press.take()
        };
        if let Some(cb) = cb {
            cb()
        }
        true
    }
    pub fn finish(&self) {
        let mut st = self.0.lock().unwrap();
        if st.finished {
            return;
        }
        st.finished = true;
        let requested = st.requested;
        let cb = st.retire.take();
        drop(st);
        if let Some(cb) = cb {
            cb(requested)
        }
    }
    fn on_finish(&self, retire: Retire) {
        let mut st = self.0.lock().unwrap();
        if st.finished {
            let requested = st.requested;
            drop(st);
            retire(requested);
        } else {
            st.retire = Some(retire)
        }
    }
}

pub struct Button {
    pub text: String,
    pub callback_data: String,
}

struct Ask {
    h: Arc<Handle>,
    data: Vec<String>,
    chat: String,
    thread: Option<String>,
    sender: Option<String>,
    wait: Option<Arc<ControlWait>>,
    ended: AtomicBool,
}

#[derive(Default)]
pub(super) struct Menus(Mutex<VecDeque<Arc<Ask>>>);
impl Menus {
    fn keep(rows: &mut VecDeque<Arc<Ask>>, ask: Arc<Ask>) {
        if let Some(old) = rows.iter_mut().find(|old| old.h.key == ask.h.key) {
            *old = ask
        } else {
            rows.push_back(ask)
        }
        if rows.len() > 200 {
            rows.pop_front();
        }
    }
    fn remove(&self, key: &str) {
        self.0.lock().unwrap().retain(|a| a.h.key != key)
    }
    fn by_id(&self, id: &str) -> Option<Arc<Ask>> {
        self.0
            .lock()
            .unwrap()
            .iter()
            .find(|a| a.h.id().as_deref() == Some(id))
            .cloned()
    }
}

fn choice_not_offered(text: &str) -> String {
    // Match a complete typed placeholder between adjacent backticks.
    let mut typed = Vec::new();
    let mut spans = text.split('`').skip(1).peekable();
    while let Some(t) = spans.next() {
        if spans.peek().is_none() {
            break;
        }
        let Some((name, arg)) = t.strip_prefix('/').and_then(|s| s.split_once(" <")) else {
            continue;
        };
        let Some(arg) = arg.strip_suffix('>') else {
            continue;
        };
        if name.is_empty()
            || !name.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
            || arg.is_empty()
            || arg.contains(['<', '>', '\n'])
        {
            continue;
        }
        let shown = format!("`{t}`");
        if !typed.contains(&shown) {
            typed.push(shown)
        }
        spans.next();
    }
    if typed.is_empty() {
        "（選項沒辦法列出來）".into()
    } else {
        format!("（選項沒辦法列出來；可以直接打 {}）", typed.join("、"))
    }
}

fn kind(data: &[String]) -> &'static str {
    if data.iter().any(|s| s.starts_with("model:")) {
        "model_picker"
    } else if data.iter().any(|s| s.starts_with("resume:")) {
        "resume_picker"
    } else {
        "other"
    }
}

impl Asked {
    /// c2/c3 may emit several notices or a keyboard from the same handler.
    /// A refused wait is surfaced to the control so it can release its guard.
    pub async fn answer(
        &self,
        ctl: &Ctl,
        mut text: String,
        keyboard: Vec<Vec<Button>>,
        wait: Option<Arc<ControlWait>>,
    ) -> Result<(), &'static str> {
        let key = self.idem(ctl);
        let buttons = keyboard
            .into_iter()
            .flatten()
            .filter(|b| !b.callback_data.is_empty())
            .collect::<Vec<_>>();
        if !buttons.is_empty() {
            if ask(ctl, self, &text, buttons, wait.clone(), key.clone()).await {
                return Ok(());
            }
            if wait.is_some() {
                return Err(UNAVAILABLE);
            }
            text = format!("{text}\n{}", choice_not_offered(&text));
        }
        plain(&ctl.state.member, ctl, self, text, key).await;
        Ok(())
    }
}

async fn ask(
    ctl: &Ctl,
    a: &Asked,
    text: &str,
    buttons: Vec<Button>,
    wait: Option<Arc<ControlWait>>,
    key: Option<String>,
) -> bool {
    let chat = &a.chat;
    let personal = wait.is_some()
        || buttons.iter().any(|b| {
            b.callback_data.starts_with("model:") || b.callback_data.starts_with("effort:")
        });
    let assignee = if personal && a.sender.as_ref().is_some_and(|s| !s.is_empty()) {
        a.sender.clone()
    } else if wait.is_some() {
        None
    } else {
        ctl.owner.clone()
    };
    let Some(assignee) = assignee else {
        tracing::warn!("{}: connector: a command's choice in chat {chat}: no Action (no owner); the answer sent as a message",ctl.agent);
        return false;
    };
    if buttons.len() > 10 {
        tracing::warn!("{}: connector: a choice of {} options in chat {chat}: an Action takes 10; the first 10 are asked",ctl.agent,buttons.len());
    }
    let (options, data): (Vec<_>, Vec<_>) = buttons
        .into_iter()
        .take(10)
        .enumerate()
        .map(|(i, b)| {
            let id = if wait.is_some() {
                SEND_NOW.into()
            } else {
                (i + 1).to_string()
            };
            ((id, b.text), b.callback_data)
        })
        .unzip();
    let body = text.trim_matches(space);
    let summary = body
        .split('\n')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("請選一個");
    let menu_kind = kind(&data);
    let action = NewAction {
        source: "menu".into(),
        menu_kind: Some(menu_kind.into()),
        session_id: Some("main".into()),
        summary: summary.into(),
        body: body.into(),
        assignees: vec![assignee],
        options,
        expires_at: Some(iso(now_ms() + 600_000)),
        expiry_note: if wait.is_some() {
            "已經處理"
        } else {
            "沒選：沒有更動"
        }
        .into(),
    };
    let key = key.unwrap_or_else(|| format!("cmd:{}:{chat}:{}:{}", ctl.agent, now_ms(), hex(3)));
    let acts = &ctl.state.actions;
    let menus = &ctl.state.menus;
    // Another runtime worker may see the new id immediately after the POST.
    // Publish the callback before that worker can look it up.
    let (h, ask) = {
        let mut rows = menus.0.lock().unwrap();
        let Some(h) = acts.open(action, key) else {
            tracing::warn!("{}: connector: a command's choice in chat {chat}: not a valid Action; the answer sent as a message",ctl.agent);
            return false;
        };
        let ask = Arc::new(Ask {
            h: h.clone(),
            chat: chat.clone(),
            thread: a.thread.clone(),
            sender: a.sender.clone(),
            wait: wait.clone(),
            data,
            ended: AtomicBool::new(false),
        });
        Menus::keep(&mut rows, ask.clone());
        (h, ask)
    };
    h.settled().await;
    let Some(id) = h.id().filter(|s| !s.is_empty()) else {
        ask.ended.store(true, Ordering::Release);
        menus.remove(&h.key);
        tracing::warn!("{}: connector: a command's choice in chat {chat}: Onsen did not make the Action ({}); the answer sent as a message",ctl.agent,h.record().state);
        return false;
    };
    if let Some(wait) = wait {
        let (menus, acts) = (Arc::downgrade(menus), acts.clone());
        wait.on_finish(Box::new(move |requested| {
            if !requested {
                acts.cancel(&h, "已經處理")
            }
            if let Some(menus) = menus.upgrade() {
                menus.remove(&h.key);
            }
        }));
    }
    tracing::info!("{}: connector: a command's choice in chat {chat} asked in Onsen as an Action ({menu_kind}, {} options; {id})",ctl.agent,ask.data.len());
    true
}

pub struct Control {
    pub id: String,
    pub option: String,
    pub version: i64,
}
fn parse(p: &Value) -> Option<Control> {
    let id = match &p["action_id"] {
        Value::String(id) => id.clone(),
        n if n.is_number() => integer(n)?.to_string(),
        _ => return None,
    };
    if !(1..=18).contains(&id.len()) || !id.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let option = p["option_id"].as_str()?;
    if !(1..=40).contains(&option.len())
        || !option.as_bytes()[0].is_ascii_alphanumeric()
        || !option
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
    {
        return None;
    }
    let version = integer(&p["version"]).filter(|n| *n >= 1)?;
    Some(Control {
        id,
        option: option.into(),
        version,
    })
}

pub(super) async fn route(ctl: &Ctl, row: &Row, hooks: &Arc<Switch>) -> bool {
    let p = &row.raw["payload"];
    let row_id = &row.raw["action_id"];
    if !truthy(row_id) && truthy(&p["command"]) {
        hooks.switch_result(handlers::self_control(ctl.clone(), row.clone()));
        return true;
    }
    let Some(c) = parse(p).filter(|c| row_id.as_str() == Some(c.id.as_str())) else {
        return false;
    };
    let acts = &ctl.state.actions;
    acts.wait_for_creation(&c.id).await;
    let h = acts.adopt(&c.id, c.version);
    if let Some(applied) = handlers::permission(ctl, &h, &c).await {
        return applied;
    }
    if let Some(applied) = handlers::screen_picker(ctl, &h, &c).await {
        return applied;
    }
    if let Some(ask) = ctl.state.menus.by_id(&c.id) {
        return apply(ctl, hooks, &h, &c, &ask).await;
    }
    if let Some(applied) = handlers::clear_choice(ctl, &h, &c).await {
        return applied;
    }
    if let Some(applied) = handlers::duty(ctl, &c).await {
        return applied;
    }
    tracing::warn!("{}: onsen action {}: Onsen pressed {} on an Action this daemon has no prompt or menu for (gone, or made before a restart); nothing pressed, cancelled",ctl.agent,c.id,c.option);
    handlers::forget_permission(ctl, &c.id);
    acts.cancel(&h, "選單已經不在了（常駐程式沒有這個詢問）");
    false
}

async fn apply(ctl: &Ctl, hooks: &Arc<Switch>, h: &Arc<Handle>, c: &Control, ask: &Ask) -> bool {
    let acts = &ctl.state.actions;
    if let Some(wait) = &ask.wait {
        if c.option != SEND_NOW
            || ask.sender.as_deref().is_none_or(str::is_empty)
            || acts.resolver(&c.id).await != ask.sender
            || !wait.press()
        {
            return false;
        }
        acts.applied(h);
        return true;
    }
    let idx = if c.option.len() <= 2 && c.option.bytes().all(|b| b.is_ascii_digit()) {
        c.option
            .parse::<usize>()
            .ok()
            .and_then(|n| n.checked_sub(1))
            .filter(|i| *i < ask.data.len())
    } else {
        None
    };
    let Some(i) = idx else {
        if ask.ended.load(Ordering::Acquire) {
            acts.cancel(h, "這個選項已經按過了")
        } else {
            acts.cancel(h, &format!("不認得的選項 {}", c.option))
        }
        return false;
    };
    if ask.ended.swap(true, Ordering::AcqRel) {
        acts.cancel(h, "這個選項已經按過了");
        return false;
    }
    let ok = AssertUnwindSafe(callback(ctl, ask, &ask.data[i], hooks))
        .catch_unwind()
        .await
        .is_ok();
    if hooks.pending() {
        return true;
    }
    if !ok {
        tracing::warn!(
            "{}: connector: the choice {} of action {} failed",
            ctl.agent,
            c.option,
            c.id
        );
        acts.cancel(h, "選項未能套用");
        return false;
    }
    acts.applied(h);
    true
}

fn callback_command(data: &str) -> Option<(&'static str, &str, Option<String>)> {
    let (name, suffix) = data.split_once(':')?;
    let value = suffix.trim_matches(space);
    let error = match name {
        "model" if value.is_empty() => Some("❌ empty model value in callback data".into()),
        "model"
            if value.len() > 48
                || !value
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._[]-".contains(&b)) =>
        {
            Some(format!(
                "❌ invalid model value in callback: `{}`",
                clip(value, 60)
            ))
        }
        "effort" if !matches!(value, "low" | "medium" | "high" | "xhigh" | "max") => Some(format!(
            "❌ invalid effort value in callback: `{}`",
            clip(value, 30)
        )),
        "resume" if value.is_empty() => Some("❌ empty UUID prefix in callback data".into()),
        _ => None,
    };
    let cmd = match name {
        "model" => "/model",
        "effort" => "/effort",
        "resume" => "/resume",
        _ => return None,
    };
    Some((cmd, value, error))
}

async fn callback(ctl: &Ctl, ask: &Ask, data: &str, hooks: &Arc<Switch>) {
    let Some((cmd, value, error)) = callback_command(data) else {
        return;
    };
    let original = format!("{cmd} {value}");
    let a = Asked {
        command: super::parse(&original).unwrap(),
        place: Place::Direct,
        original,
        chat: ask.chat.clone(),
        reference: String::new(),
        user: String::new(),
        user_id: String::new(),
        thread: ask.thread.clone(),
        streams: 0,
        turn: None,
        sender: ask.sender.clone(),
        command_id: None,
        sent_at: None,
        switch: (cmd != "/resume").then(|| hooks.clone()),
        notice: Default::default(),
        stale: None,
        member_hook: None,
    };
    if let Some(message) = error {
        if let Some(s) = &a.switch {
            s.switch_result(async { false });
        }
        super::say(&ctl.state.member, ctl, &a, message).await;
        return;
    }
    // The callback wrapper ignores a normal refusal from the inner slash
    // handler. A switch result, when registered, decides the claim instead.
    let _ = super::run(&ctl.state.member, ctl, &a).await;
}

#[cfg(test)]
mod tests {
    use super::super::fixtures::Fixture;
    use super::*;
    use serde_json::json;
    use std::sync::atomic::AtomicUsize;

    fn asked(cmd: &str) -> Asked {
        Asked {
            command: super::super::parse(cmd).unwrap(),
            place: Place::Direct,
            original: cmd.into(),
            chat: "onsen:9".into(),
            thread: Some("7".into()),
            sender: Some("amy".into()),
            user: "Ann".into(),
            user_id: "4".into(),
            reference: "90".into(),
            turn: Some("daemon:4:90".into()),
            command_id: Some("55".into()),
            sent_at: None,
            notice: Default::default(),
            stale: None,
            streams: 0,
            member_hook: None,
            switch: None,
        }
    }
    fn button(data: &str) -> Button {
        Button {
            text: data.into(),
            callback_data: data.into(),
        }
    }
    fn control(id: &str, option: &str) -> Row {
        Row {
            id: id.into(),
            kind: "control".into(),
            version: 1,
            raw: json!({"kind":"control","action_id":"7","payload":{"action_id":7,"option_id":option,"version":2}}),
        }
    }
    fn created() -> Value {
        json!({"data":{"id":7,"version":1,"state":"open"}})
    }

    #[tokio::test]
    async fn personal_effort_and_owner_resume_with_first_ten_in_order() {
        let f = Fixture::new().await;
        let before = now_ms();
        f.answer(201, created());
        asked("/effort")
            .answer(
                &f.ctl,
                "  One\n two ".into(),
                vec![vec![button(""), button("effort:medium")]],
                None,
            )
            .await
            .unwrap();
        let req = &f.calls()[0];
        assert_eq!(req.path, "/v1/actions");
        assert_eq!(req.body["assignees"], json!(["amy"]));
        assert_eq!(req.body["menu_kind"], "other");
        assert_eq!(req.body["summary"], "One");
        assert_eq!(req.body["body"]["text"], "One\n two");
        assert_eq!(req.body["expiry_note"], "沒選：沒有更動");
        let at = crate::render::parse_iso(req.body["expires_at"].as_str().unwrap()).unwrap();
        assert!(at >= before + 600000 && at <= now_ms() + 600000);
        assert_eq!(
            req.body["options"],
            json!([{"id":"1","label":"effort:medium"}])
        );
        f.answer(200, json!({"data":{"id":"8"}}));
        let rows = (1..=15)
            .map(|n| vec![button(&format!("resume:{n}"))])
            .collect();
        asked("/list")
            .answer(&f.ctl, " ".into(), rows, None)
            .await
            .unwrap();
        let mut calls = f.calls();
        assert_eq!(calls.len(), 2);
        let r = calls.pop().unwrap();
        assert_eq!(r.body["assignees"], json!(["joey"]));
        assert_eq!(r.body["summary"], "請選一個");
        assert_eq!(r.body["menu_kind"], "resume_picker");
        assert_eq!(r.body["options"].as_array().unwrap().len(), 10);
        assert_eq!(r.body["options"][9], json!({"id":"10","label":"resume:10"}));
    }

    #[tokio::test]
    async fn refused_model_menu_falls_back_once_with_the_same_notice_number() {
        let f = Fixture::new().await;
        let a = asked("/model");
        f.answer(400, json!({}));
        f.answer(200, json!({"data":{"delivery":"sent"}}));
        let text = "Choose `/model <id>` or `/model <id>` and `/other_name <arg>`";
        a.answer(&f.ctl, text.into(), vec![vec![button("model:opus")]], None)
            .await
            .unwrap();
        let calls = f.calls();
        assert_eq!(calls.len(), 2);
        let key = "c:adam:onsen:9:model:55:1";
        assert_eq!(calls[0].key.as_deref(), Some(key));
        assert_eq!(calls[0].body["menu_kind"], "model_picker");
        assert_eq!(calls[1].path, "/v1/messages");
        assert_eq!(calls[1].body["idem_key"], key);
        assert_eq!(
            calls[1].body["body"],
            format!("{text}\n（選項沒辦法列出來；可以直接打 `/model <id>`、`/other_name <arg>`）")
        );
        assert_eq!(calls[1].body["turn_id"], "daemon:4:90");
        assert!(f.ctl.state.menus.0.lock().unwrap().is_empty());
        assert_eq!(a.idem(&f.ctl).unwrap(), "c:adam:onsen:9:model:55:2");
        assert_eq!(
            choice_not_offered("`/ABC <id>` `/x <>` `/y <id>"),
            "（選項沒辦法列出來）"
        );
    }

    #[tokio::test]
    async fn wait_finished_during_creation_retires_without_press() {
        let f = Fixture::new().await;
        let w = Arc::new(ControlWait::default());
        let a = asked("/effort high");
        f.delay(201, created(), 75);
        f.answer(200, json!({"data":{"state":"cancelled"}}));
        let mut b = button(SEND_NOW);
        b.text = SEND_NOW_LABEL.into();
        let opening = a.answer(&f.ctl, "wait".into(), vec![vec![b]], Some(w.clone()));
        let retire = async {
            f.wait_calls(1).await;
            w.finish();
            w.finish();
        };
        let (result, _) = tokio::join!(opening, retire);
        result.unwrap();
        f.wait_calls(2).await;
        assert!(!w.press());
        let calls = f.calls();
        assert_eq!(calls[0].body["options"][0]["id"], "control-now");
        assert_eq!(calls[0].body["expiry_note"], "已經處理");
        assert_eq!(calls[1].body["reason"], "已經處理");
        assert_eq!(calls[1].body["note"], "已經處理");
        assert!(f.ctl.state.menus.0.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn wait_requires_the_original_sender_and_only_the_first_press() {
        let f = Fixture::new().await;
        let count = Arc::new(AtomicUsize::new(0));
        let got = count.clone();
        let w = ControlWait::new(move || {
            got.fetch_add(1, Ordering::Relaxed);
        });
        let mut a = asked("/effort high");
        a.sender = None;
        let b = || vec![vec![button(SEND_NOW)]];
        assert_eq!(
            a.answer(&f.ctl, "wait".into(), b(), Some(w.clone())).await,
            Err("無法送出「⚡ 立即執行」按鈕")
        );
        assert!(f.calls().is_empty());
        a.sender = Some("amy".into());
        f.answer(201, created());
        a.answer(&f.ctl, "wait".into(), b(), Some(w.clone()))
            .await
            .unwrap();
        for (id, name) in [("1", "joey"), ("2", "amy"), ("3", "amy")] {
            f.grant(id, id);
            f.answer(200, json!({"data":{"resolved_by":name}}));
            assert!(f.deliver(control(id, SEND_NOW)).await.is_none());
            assert_eq!(w.requested(), id != "1");
        }
        assert_eq!(count.load(Ordering::Relaxed), 1);
        assert_eq!(
            f.outcomes().await,
            ["not_applied", "completed", "not_applied"]
        );
        w.finish();
        assert_eq!(f.calls().len(), 7);
        assert!(f
            .calls()
            .iter()
            .all(|r| !r.path.ends_with("/applied") && !r.path.ends_with("/cancel")));
    }

    #[test]
    fn accepts_only_wire_action_ids_options_and_versions() {
        let good = control("1", "A.z_-:08").raw["payload"].clone();
        assert_eq!(parse(&good).unwrap().id, "7");
        for (field, bad) in [
            ("action_id", json!("1234567890123456789")),
            ("action_id", json!("+1")),
            ("action_id", json!(1.5)),
            ("option_id", json!(1)),
            ("option_id", json!("-1")),
            ("option_id", json!("x".repeat(41))),
            ("version", json!("2")),
            ("version", json!(0)),
            ("version", json!(1.5)),
        ] {
            let mut p = good.clone();
            p[field] = bad;
            assert!(parse(&p).is_none(), "{p}");
        }
    }

    #[tokio::test]
    async fn invalid_and_mismatched_controls_do_not_adopt_or_dispatch() {
        let f = Fixture::new().await;
        let mut r = control("1", "1");
        r.raw["payload"]["version"] = json!("2");
        f.grant("1", "c1");
        f.deliver(r).await;
        let mut r = control("2", "1");
        r.raw["action_id"] = json!(7);
        f.grant("2", "c2");
        f.deliver(r).await;
        assert_eq!(f.ctl.state.actions.health()["followed"], 0);
        assert_eq!(f.outcomes().await, ["not_applied", "not_applied"]);
        assert_eq!(f.calls().len(), 2);
    }

    #[tokio::test]
    async fn control_waits_for_creation_and_repeats_cancel_instead_of_running_again() {
        let f = Fixture::new().await;
        f.delay(201, created(), 120);
        f.grant("1", "c1");
        f.answer(200, json!({}));
        let a = asked("/list");
        let open = a.answer(
            &f.ctl,
            "menu".into(),
            vec![vec![button("resume:"), button("resume:abc")]],
            None,
        );
        let tap = async {
            f.wait_calls(1).await;
            f.deliver(control("1", "01")).await
        };
        let (opened, _) = tokio::join!(open, tap);
        opened.unwrap();
        assert_eq!(f.outcomes().await, ["completed"]);
        let c = f.calls();
        assert_eq!(c.len(), 3);
        assert_eq!(c[2].path, "/v1/messages");
        assert_eq!(c[2].body["body"], "❌ empty UUID prefix in callback data");
        assert_eq!(c[2].body["conversation_id"], "9");
        assert_eq!(c[2].body["thread"], "7");
        assert!(c[2].body.get("turn_id").is_none());
        f.grant("2", "c2");
        f.answer(200, json!({"data":{"state":"cancelled"}}));
        f.deliver(control("2", "01")).await;
        f.wait_calls(5).await;
        assert_eq!(f.calls()[4].body["reason"], "這個選項已經按過了");
        assert_eq!(f.outcomes().await, ["completed", "not_applied"]);
    }

    #[tokio::test]
    async fn unknown_after_restart_cancels_and_bad_effort_defers_then_fails() {
        let f = Fixture::new().await;
        f.grant("1", "c1");
        f.answer(200, json!({"data":{"state":"cancelled"}}));
        f.deliver(control("1", "1")).await;
        f.wait_calls(2).await;
        assert_eq!(
            f.calls()[1].body["reason"],
            "選單已經不在了（常駐程式沒有這個詢問）"
        );
        assert_eq!(f.outcomes().await, ["not_applied"]);
        let f = Fixture::new().await;
        f.answer(201, created());
        asked("/effort")
            .answer(
                &f.ctl,
                "choose".into(),
                vec![vec![button("effort:HIGH")]],
                None,
            )
            .await
            .unwrap();
        f.grant("2", "c2");
        f.answer(200, json!({}));
        f.deliver(control("2", "1")).await;
        assert_eq!(f.outcomes().await, ["deferred", "not_applied"]);
        assert_eq!(
            f.calls()[2].body["body"],
            "❌ invalid effort value in callback: `HIGH`"
        );
        assert_eq!(f.calls().len(), 3);
    }

    #[test]
    fn strict_callback_values() {
        for level in ["low", "medium", "high", "xhigh", "max"] {
            assert!(callback_command(&format!("effort:{level}"))
                .unwrap()
                .2
                .is_none());
        }
        for value in ["", "bad;id", "a/b", "é", &"x".repeat(49)] {
            assert!(callback_command(&format!("model:{value}"))
                .unwrap()
                .2
                .is_some());
        }
        assert_eq!(
            callback_command("model: opus[1m] ").unwrap(),
            ("/model", "opus[1m]", None)
        );
    }
}
