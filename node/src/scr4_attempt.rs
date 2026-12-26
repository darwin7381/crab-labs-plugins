//! A91–92. Screen transitions for the connector's one attempt. Deciding
//! which effect is eligible does not itself send keys. c3 owns the attempt,
//! exclusivity, recapture, guarded sends, waits and cancellation.
#![allow(dead_code)]
use crate::{
    scr4_models::{Model, Selection},
    scr4_proof::{fresh_toast, Queue},
};

pub(crate) const SYNC: &str = "這一格開著同步輸入，沒送";
const NO_PANE: &str = "找不到唯一的主對話 tmux pane";

#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct Main {
    pub pid: i64,
    pub sid: String,
    pub transcript: String,
    pub pane: Option<String>,
    pub busy: bool,
}
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(crate) enum Kind {
    Idle,
    Busy,
    #[default]
    Blocked,
    Limit,
    Confirm,
    Synchronized,
}
#[derive(Clone, Default)]
pub(crate) struct View {
    pub id: String,
    pub kind: Kind,
    pub description: String,
    pub text: String,
    pub setting: Option<String>,
    pub target: Option<String>,
    pub writable: bool,
    pub typable: bool,
    pub queued: Option<String>,
    pub draft: Option<String>,
    pub model_toast: Option<String>,
    pub effort_toast: Option<String>,
}

#[derive(Debug, PartialEq, Clone, Copy)]
pub(crate) enum Failure {
    Absent,
    Unidentified,
    Changed,
}
#[derive(Debug, PartialEq)]
pub(crate) enum Capture {
    Ready,
    Recapture,
    Failed(Failure, &'static str),
}

pub(crate) struct Binding {
    pub main: Main,
    pane: Option<String>,
    bound: bool,
    followed: bool,
}
impl Binding {
    pub fn new(main: Main) -> Self {
        Self {
            pane: main.pane.clone(),
            main,
            bound: false,
            followed: false,
        }
    }

    /// After capturing the expected pane, compare the registration again.
    /// An identified session change invalidates that capture even when we
    /// are allowed to follow it within the original pane.
    pub fn after_look(
        &mut self,
        now: Result<Main, Failure>,
        pane_id: Option<&str>,
        is_claude: bool,
        usable: bool,
        follow: bool,
        before_deadline: bool,
    ) -> Capture {
        let now = match now {
            Ok(v) => v,
            Err(e) => return Capture::Failed(e, "主對話已離線"),
        };
        if self.pane.is_none() {
            self.pane = pane_id.map(String::from);
        }
        let conflict = |id: Option<&str>| id.zip(self.pane.as_deref()).is_some_and(|(a, b)| a != b);
        let moved = conflict(now.pane.as_deref());
        if now.pid != self.main.pid {
            let state = if !self.bound && !self.followed && !moved {
                Failure::Absent
            } else {
                Failure::Changed
            };
            return Capture::Failed(state, "主對話已重開");
        }
        if moved || conflict(pane_id) {
            return Capture::Failed(Failure::Changed, "主對話換成另一個 tmux pane");
        }
        if now.sid == self.main.sid && now.transcript == self.main.transcript {
            if usable && is_claude && pane_id.is_some() {
                self.bound = true;
                return Capture::Ready;
            }
            let state = if self.followed {
                Failure::Changed
            } else if pane_id.is_some() && !is_claude {
                Failure::Absent
            } else {
                Failure::Unidentified
            };
            return Capture::Failed(state, NO_PANE);
        }
        if !follow || self.pane.is_none() || !before_deadline {
            return Capture::Failed(Failure::Changed, "無法確認主對話換過 session 後的畫面");
        }
        self.followed = true;
        self.main = now;
        Capture::Recapture
    }
}

pub(crate) fn waited(ms: i64) -> String {
    if ms >= 60_000 {
        format!("{} 分鐘", (ms + 30_000) / 60_000)
    } else {
        format!("{} 秒", ((ms + 500) / 1000).max(1))
    }
}

#[derive(Debug, PartialEq)]
pub(crate) enum Step {
    Complete(String),
    Absent,
    Wait(i64),
    Offer(String),
    Notice(String),
    Recapture,
    StopLimit,
    Submit { will_type: bool },
    Resubmit,
    Escape,
    Choose,
}

pub(crate) struct Attempt {
    command: String,
    pub timeout: i64,
    verify: i64,
    poll: i64,
    away: bool,
    offered: bool,
    stopped: bool,
    pub busy: bool,
    pub requested: bool,
    pub typed: bool,
    pub description: String,
}
impl Attempt {
    pub fn new(command: &str, now: i64, wait_ms: Option<i64>) -> Self {
        let limit = wait_ms.filter(|t| *t > 0);
        Self {
            command: command.into(),
            timeout: now + limit.unwrap_or(600_000),
            verify: 45_000,
            poll: limit.map_or(1_000, |ms| (ms / 10).clamp(20, 1000)),
            away: false,
            offered: false,
            stopped: false,
            busy: false,
            requested: false,
            typed: false,
            description: NO_PANE.into(),
        }
    }
    fn model(&self) -> Option<&str> {
        self.command.strip_prefix("/model ")
    }
    fn effort(&self) -> Option<&str> {
        self.command.strip_prefix("/effort ")
    }
    fn run_now(&self) -> bool {
        self.model().is_some() || self.effort().is_some() || self.command == "/clear"
    }
    fn deferred(&self) -> bool {
        self.command.starts_with("/codex:setup ")
    }
    fn failed(&self) -> String {
        if self.model().is_some() {
            "沒換成".into()
        } else if self.command == "/clear" {
            "沒清掉".into()
        } else {
            format!("{} 沒執行", self.command)
        }
    }
    fn starting(&self) -> String {
        self.model()
            .map(|model| format!("正在換成 {model}"))
            .unwrap_or_else(|| format!("正在執行 {}", self.command))
    }
    fn poll(&self, now: i64) -> Step {
        Step::Wait(self.poll.min(self.timeout - now).max(1))
    }
    pub fn first_error(
        &mut self,
        now: i64,
        started: i64,
        state: Failure,
        reason: &str,
    ) -> (Option<String>, Step) {
        if now < self.timeout {
            let notice = (!self.away).then(|| {
                let what = self
                    .model()
                    .map(|m| format!("換成 {m}"))
                    .unwrap_or_else(|| format!("執行 {}", self.command));
                format!("主對話現在不在（正在重開），起來後自動{what}，做完回報")
            });
            self.away = true;
            return (notice, self.poll(now));
        }
        if self.model().is_some() && state == Failure::Absent {
            return (None, Step::Absent);
        }
        (
            None,
            Step::Complete(format!(
                "{}：主對話等了 {}都沒起來（{reason}）",
                self.failed(),
                waited(now - started)
            )),
        )
    }

    pub fn initial(
        &mut self,
        main: &Main,
        pane: &View,
        launched: Option<&str>,
        receipted: bool,
    ) -> Step {
        self.busy |= main.busy;
        if self.away {
            if let Some(s) = launched
                .and_then(Selection::parse)
                .filter(|s| self.model().is_some_and(|m| s.matches(m)))
            {
                return Step::Complete(format!("✅ 主對話已用 {} 開起來", s.id));
            }
        }
        self.busy |= pane.kind == Kind::Busy;
        if pane.kind == Kind::Synchronized {
            return Step::Complete(SYNC.into());
        }
        if self.deferred() && pane.kind == Kind::Busy {
            self.offered = true;
            return Step::Offer(format!("{}，正在等這個回合結束", self.starting()));
        }
        if self.deferred()
            || (self.model().is_some() || self.effort().is_some()) && !self.away && !receipted
        {
            return Step::Notice(self.starting());
        }
        Step::Recapture
    }

    pub fn before_submit(
        &mut self,
        main: &Main,
        pane: &View,
        now: i64,
        submitted: Option<&str>,
    ) -> Step {
        self.busy |= main.busy || pane.kind == Kind::Busy;
        self.description = pane.description.clone();
        if pane.kind == Kind::Synchronized {
            return Step::Complete(SYNC.into());
        }
        let adopt = self.run_now()
            && pane.kind == Kind::Busy
            && pane.queued.as_ref() == Some(&self.command);
        let allowed = pane.kind == Kind::Idle
            || pane.kind == Kind::Busy
                && if self.deferred() {
                    pane.writable && self.requested
                } else if self.run_now() {
                    pane.typable
                } else {
                    pane.writable
                };
        if adopt || allowed {
            if let Some(cmd) = submitted.filter(|c| !c.is_empty()) {
                return Step::Complete(format!("沒送：主對話正在處理 {cmd}"));
            }
            return Step::Submit { will_type: !adopt };
        }
        if self.model().is_some() && pane.kind == Kind::Limit && !self.stopped {
            self.stopped = true;
            return Step::StopLimit;
        }
        if self.away && pane.kind == Kind::Blocked && now < self.timeout {
            return self.poll(now);
        }
        if pane.kind != Kind::Busy || now >= self.timeout || self.requested || !self.deferred() {
            return Step::Complete(if self.requested {
                self.failure()
            } else {
                format!("沒送：畫面上是{}", self.description)
            });
        }
        if self.offered {
            return Step::Wait(200);
        }
        self.offered = true;
        Step::Offer(format!("{}，正在等這個回合結束", self.starting()))
    }
    fn failure(&self) -> String {
        format!("{}，畫面上是{}", self.failed(), self.description)
    }

    pub fn exception(
        &self,
        owns_input: bool,
        missing_button: bool,
        reason: &str,
    ) -> Result<Step, String> {
        if missing_button {
            return Ok(if self.typed {
                Step::Notice(format!("{reason}。Claude Code 處理後會回報結果。"))
            } else {
                Step::Complete(format!("沒送：{reason}"))
            });
        }
        if !owns_input && !self.typed {
            return Err(reason.into());
        }
        Ok(Step::Complete(if reason == SYNC {
            SYNC.into()
        } else if self.typed {
            format!("{}。{reason}", self.failure())
        } else {
            format!("沒送：{reason}")
        }))
    }

    /// Call only after the guarded type succeeds or the existing queue has
    /// been adopted. Both count as a submitted command.
    pub fn submitted(mut self, main: Main, before: String, sent: i64) -> Verification {
        self.typed = true;
        Verification {
            deadline: sent + self.verify,
            attempt: self,
            main,
            before,
            sent,
            answered: false,
            escaped: None,
            escapes: 0,
            resubmitted: false,
            settle: None,
        }
    }
}

#[derive(Default)]
pub(crate) struct Proof<'a> {
    pub receipt: Option<&'a Model>,
    pub receipt_has_request_ref: bool,
    pub direct: Option<&'a Model>,
    pub has_press: bool,
    pub output: Option<&'a str>,
    pub queue: Option<Queue>,
    pub request_after_escape: bool,
}

pub(crate) struct Verification {
    pub attempt: Attempt,
    pub main: Main,
    before: String,
    sent: i64,
    pub deadline: i64,
    answered: bool,
    escaped: Option<i64>,
    escapes: u8,
    resubmitted: bool,
    settle: Option<i64>,
}

impl Verification {
    pub fn capture_failed(
        &mut self,
        state: Failure,
        reason: &str,
        clear_applied: bool,
        now: i64,
    ) -> Step {
        if self.attempt.command == "/clear" && clear_applied {
            return Step::Complete("✅ 主對話已清除".into());
        }
        if state != Failure::Changed {
            let until = *self.settle.get_or_insert(self.deadline.min(now + 5000));
            if now < until {
                return Step::Wait((until - now).clamp(1, 100));
            }
        }
        Step::Complete(format!("{}：{reason}", self.attempt.failed()))
    }
    fn correct(&self, p: &View) -> bool {
        if p.kind != Kind::Confirm {
            return false;
        }
        let Some(target) = p.target.as_deref() else {
            return false;
        };
        if p.setting.as_deref() == Some("effort") {
            return self
                .attempt
                .effort()
                .is_some_and(|e| e.eq_ignore_ascii_case(target));
        }
        self.attempt
            .model()
            .is_some_and(|m| Selection::parse(target).is_some_and(|s| s.matches(m)))
    }
    /// c3's chooser must run this on every fresh capture before a key.
    pub fn still_correct(&self, p: &View, now: i64) -> bool {
        now < self.deadline && self.correct(p)
    }

    fn proof(&self, main: &Main, p: &View, same: bool, e: &Proof<'_>) -> Option<String> {
        let command = &self.attempt.command;
        if command == "/clear" {
            return (main.sid != self.main.sid).then(|| "✅ 主對話已清除".into());
        }
        let fresh = |toast: &str| same && fresh_toast(&self.before, &p.text, toast, command);
        if let Some(want) = self.attempt.model() {
            if let Some(s) = p
                .model_toast
                .as_deref()
                .filter(|toast| fresh(toast))
                .and_then(Selection::receipt)
                .filter(|s| s.matches(want))
            {
                return Some(format!("✅ 主對話已切換為 {}", s.id));
            }
            if let Some(v) = e.receipt.filter(|v| {
                !e.receipt_has_request_ref
                    && v.at > self.sent
                    && v.at <= self.deadline
                    && v.selection.matches(want)
            }) {
                return Some(format!("✅ 主對話已切換為 {}", v.selection.id));
            }
            if same && self.escaped.is_none() && e.receipt.is_none_or(|v| v.at <= self.sent) {
                if let Some(v) = e.direct.filter(|v| v.selection.matches(want)) {
                    return Some(format!("✅ 主對話已切換為 {}", v.selection.id));
                }
            }
            return None;
        }
        if let (Some(effort), Some(toast)) = (self.attempt.effort(), p.effort_toast.as_deref()) {
            if toast
                .to_lowercase()
                .starts_with(&format!("set effort level to {}", effort.to_lowercase()))
                && fresh(toast)
            {
                return Some(format!("✅ 已執行 {command}：{toast}"));
            }
        }
        e.output.map(|s| {
            if s.is_empty() {
                format!("✅ 已執行 {command}")
            } else {
                format!("✅ 已執行 {command}：{s}")
            }
        })
    }

    pub fn key_sent(&mut self, key: &Step, now: i64) {
        match key {
            Step::Escape => {
                self.escaped = Some(now);
            }
            Step::Resubmit => self.resubmitted = true,
            _ => return,
        }
        self.deadline = now + self.attempt.verify;
    }

    pub fn observe(&mut self, main: &Main, p: &View, e: Proof<'_>, now: i64) -> Step {
        self.settle = None;
        self.attempt.busy |= main.busy || p.kind == Kind::Busy;
        self.attempt.description = p.description.clone();
        let same = main.sid == self.main.sid && main.transcript == self.main.transcript;
        if let Some(success) = self.proof(main, p, same, &e) {
            return Step::Complete(success);
        }
        if p.kind == Kind::Synchronized {
            return Step::Complete(SYNC.into());
        }
        let a = &self.attempt;
        if self.escaped.is_some()
            && !self.resubmitted
            && same
            && p.kind == Kind::Blocked
            && p.draft.as_ref() == Some(&a.command)
        {
            return Step::Resubmit;
        }
        let elapsed = |at| (now - at) * 3 >= a.verify.min(4500);
        let queued = same
            && self.escaped.is_none()
            && (p.queued.as_ref() == Some(&a.command)
                || a.command == "/clear" && p.kind == Kind::Busy && elapsed(self.sent));
        if queued && now < a.timeout {
            if a.run_now() {
                return Step::Escape;
            }
            if !a.requested {
                self.deadline = self.deadline.max(a.timeout.min(now + a.verify));
            }
            if !a.offered {
                let msg = format!("{} 已排隊，正在等這個回合結束", a.command);
                self.attempt.offered = true;
                return Step::Offer(msg);
            }
            if a.requested {
                match e.queue {
                    Some(Queue::Changed) => {
                        return Step::Complete(format!("{}，畫面上是輸入佇列已變動", a.failed()))
                    }
                    Some(Queue::Ours) => return Step::Escape,
                    _ => {}
                }
            }
        } else if self.escaped.is_some_and(|at| at != 0 && elapsed(at))
            && same
            && p.kind == Kind::Busy
            && self.escapes < 10
            && now < a.timeout
            && e.request_after_escape
        {
            self.escapes += 1;
            return Step::Escape;
        } else if (same || a.model().is_some()) && p.kind == Kind::Confirm {
            if !self.correct(p) {
                return Step::Complete(a.failure());
            }
            if !self.answered && now < self.deadline {
                self.answered = true;
                return Step::Choose;
            }
        } else if a.requested
            && !e.has_press
            && (p.kind == Kind::Blocked || p.kind == Kind::Busy && !p.writable)
        {
            return Step::Complete(a.failure());
        }
        if now >= self.deadline {
            Step::Complete(a.failure())
        } else {
            Step::Wait(200.min(self.deadline - now))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn main() -> Main {
        Main {
            pid: 22,
            sid: "s".into(),
            pane: Some("%1".into()),
            transcript: "s.jsonl".into(),
            busy: false,
        }
    }
    fn pane(kind: Kind) -> View {
        View {
            id: "%1".into(),
            kind,
            description: "screen".into(),
            ..Default::default()
        }
    }
    fn verify(cmd: &str) -> Verification {
        Attempt::new(cmd, 0, None).submitted(main(), String::new(), 0)
    }
    fn observe(v: &mut Verification, p: &View, t: i64) -> Step {
        v.observe(&main(), p, Proof::default(), t)
    }
    #[test]
    fn a91_pin_before_binding_and_recapture_after_session_change() {
        let mut first = main();
        first.pane = None;
        let mut guard = Binding::new(first.clone());
        assert_eq!(
            guard.after_look(Ok(first.clone()), Some("%2"), true, false, true, true),
            Capture::Failed(Failure::Unidentified, NO_PANE)
        );
        assert!(matches!(
            guard.after_look(Ok(main()), Some("%1"), true, true, true, true),
            Capture::Failed(Failure::Changed, _)
        ));
        first.sid = "new".into();
        assert_eq!(
            guard.after_look(Ok(first.clone()), Some("%2"), true, true, true, true),
            Capture::Recapture
        );
        assert_eq!(
            guard.after_look(Ok(first), Some("%2"), true, true, true, true),
            Capture::Ready
        );
    }
    #[test]
    fn a91_no_input_for_an_old_dialog_copy_mode_or_concurrent_command() {
        let mut a = Attempt::new("/model opus", 0, None);
        for kind in [Kind::Confirm, Kind::Blocked, Kind::Synchronized] {
            assert!(matches!(
                a.before_submit(&main(), &pane(kind), 0, None),
                Step::Complete(_)
            ));
        }
        assert!(matches!(
            a.before_submit(&main(), &pane(Kind::Idle), 1, Some("/mcp")),
            Step::Complete(_)
        ));
        assert_eq!(
            a.before_submit(&main(), &pane(Kind::Limit), 2, None),
            Step::StopLimit
        );
        assert!(matches!(
            a.before_submit(&main(), &pane(Kind::Limit), 3, None),
            Step::Complete(_)
        ));
        let mut a = Attempt::new("/clear", 0, None);
        let mut p = pane(Kind::Busy);
        p.queued = Some("/clear".into());
        assert_eq!(
            a.before_submit(&main(), &p, 0, None),
            Step::Submit { will_type: false }
        );
    }

    #[test]
    fn a91_returned_launch_takes_precedence_over_typing() {
        let mut a = Attempt::new("/model opus", 0, None);
        let (notice, step) = a.first_error(0, 0, Failure::Absent, NO_PANE);
        assert!(notice.is_some());
        assert_eq!(step, Step::Wait(1000));
        assert!(a.first_error(1000, 0, Failure::Absent, NO_PANE).0.is_none());
        assert_eq!(
            a.initial(&main(), &pane(Kind::Idle), Some("claude-opus-5-6"), false),
            Step::Complete("✅ 主對話已用 claude-opus-5-6 開起來".into())
        );
    }

    #[test]
    fn a92_choose_only_matching_dialog_once_and_keep_looking_for_proof() {
        let mut v = verify("/model opus");
        let mut p = pane(Kind::Confirm);
        p.target = Some("Opus 5.6".into());
        assert_eq!(observe(&mut v, &p, 100), Step::Choose);
        assert_eq!(observe(&mut v, &p, 200), Step::Wait(200));
        assert!(!v.still_correct(&p, 45_000));
        p.target = Some("Sonnet 5.6".into());
        assert!(!v.still_correct(&p, 201));
        assert!(
            matches!(observe(&mut verify("/model opus"),&p,201),Step::Complete(s) if !s.starts_with('✅'))
        );
        p.setting = Some("effort".into());
        p.target = Some("low".into());
        assert!(
            matches!(observe(&mut verify("/effort high"),&p,202),Step::Complete(s) if !s.starts_with('✅'))
        );
        p.target = Some("HIGH".into());
        assert_eq!(observe(&mut verify("/effort high"), &p, 203), Step::Choose);
        p.kind = Kind::Synchronized;
        p.model_toast = Some("Set model to Opus 5.6".into());
        p.text = "⎿ Set model to Opus 5.6".into();
        assert_eq!(
            observe(&mut v, &p, 300),
            Step::Complete("✅ 主對話已切換為 claude-opus-5-6".into())
        );
    }

    #[test]
    fn a92_clear_only_escapes_again_after_a_new_request_and_one_returned_draft_is_resubmitted() {
        let mut v = verify("/clear");
        let p = pane(Kind::Busy);
        assert_eq!(observe(&mut v, &p, 1499), Step::Wait(200));
        assert_eq!(observe(&mut v, &p, 1500), Step::Escape);
        v.key_sent(&Step::Escape, 1500);
        let mut draft = pane(Kind::Blocked);
        draft.draft = Some("/clear".into());
        assert_eq!(observe(&mut v, &draft, 1600), Step::Resubmit);
        v.key_sent(&Step::Resubmit, 1600);
        assert_eq!(observe(&mut v, &draft, 1700), Step::Wait(200));
        assert_eq!(observe(&mut v, &p, 3000), Step::Wait(200));
        for n in 1..=11 {
            let now = (n + 1) * 1500;
            let result = v.observe(
                &main(),
                &p,
                Proof {
                    request_after_escape: true,
                    ..Default::default()
                },
                now,
            );
            if n <= 10 {
                assert_eq!(result, Step::Escape);
                v.key_sent(&result, now);
            } else {
                assert_eq!(result, Step::Wait(200));
            }
        }
        assert_eq!(
            v.capture_failed(Failure::Absent, NO_PANE, false, 19_000),
            Step::Wait(100)
        );
        assert_eq!(
            v.capture_failed(Failure::Changed, NO_PANE, true, 19_001),
            Step::Complete("✅ 主對話已清除".into())
        );
    }

    #[test]
    fn a92_receipt_must_be_new_non_request_and_within_the_window() {
        let p = pane(Kind::Busy);
        for (at, linked, ok) in [
            (0, false, false),
            (1, true, false),
            (45_000, false, true),
            (45_001, false, false),
        ] {
            let mut v = verify("/model opus");
            let receipt = Model::command(Selection::parse("opus").unwrap(), at);
            let step = v.observe(
                &main(),
                &p,
                Proof {
                    receipt: Some(&receipt),
                    receipt_has_request_ref: linked,
                    ..Default::default()
                },
                1,
            );
            assert_eq!(matches!(step, Step::Complete(_)), ok);
        }
    }
}
