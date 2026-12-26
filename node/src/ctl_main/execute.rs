//! A42–A46. One attempt owns a fresh deadline, binding, wait button and input
//! guard. A retry starts over and can never act on an earlier attempt's queue.
use super::{
    binding::{Bound, Capture, Dismiss, Pane, State, NO_PANE},
    job::{Error, Job, Wait},
    model::{receipt, selection},
    pane::SYNC_INPUT,
    proof::{self, Ownership, Queue},
    scope::ModelScope,
    screen::Kind,
    *,
};
pub const CLEARED: &str = "✅ 主對話已清除";
pub const SETTLE: i64 = 5000;
pub fn waited(ms: i64) -> String {
    if ms >= 60000 {
        format!("{} 分鐘", (ms + 30000) / 60000)
    } else {
        format!("{} 秒", ((ms + 500) / 1000).max(1))
    }
}
#[derive(Default)]
pub(super) struct Attempt {
    pub busy: bool,
    pub typed: Option<Main>,
    pub restore: Option<ModelScope>,
    pub receipted: bool,
}

type Outcome = Result<Option<String>, Error>;
struct Input<'a> {
    ctl: &'a Controller,
    wait: Arc<dyn Wait>,
    offered: bool,
    owns: bool,
    description: String,
    failed: String,
}
impl Drop for Input<'_> {
    fn drop(&mut self) {
        self.wait.abort();
        if self.owns {
            *self.ctl.submitted.lock().unwrap() = None;
        }
    }
}
impl Input<'_> {
    async fn offer(&mut self, job: &mut Job, text: String, typed: bool) -> Result<(), Error> {
        if self.offered {
            return Ok(());
        }
        self.offered = true;
        match job.notice(text, Some(self.wait.clone())).await {
            Err(e @ Error::WaitButtonUnavailable) if typed => {
                job.notice(format!("{}。Claude Code 處理後會回報結果。", e.reason()), None)
                    .await
            }
            result => result,
        }
    }
    fn acquire(&mut self, cmd: &str) -> Result<(), String> {
        let mut slot = self.ctl.submitted.lock().unwrap();
        if let Some(s) = &*slot {
            return Err(format!("沒送：主對話正在處理 {s}"));
        }
        *slot = Some(cmd.into());
        self.owns = true;
        Ok(())
    }
    fn screen_failure(&self) -> String {
        format!("{}，畫面上是{}", self.failed, self.description)
    }
}
struct Command<'a> {
    text: &'a str,
    model: Option<&'a str>,
    effort: Option<&'a str>,
    clear: bool,
    run_now: bool,
    deferred: bool,
    timeout: i64,
    away: bool,
}
impl<'a> Command<'a> {
    fn new(text: &'a str, timeout: i64) -> Self {
        let model = text.strip_prefix("/model ");
        let effort = text.strip_prefix("/effort ");
        let clear = text == "/clear";
        Self {
            text,
            model,
            effort,
            clear,
            run_now: model.is_some() || effort.is_some() || clear,
            deferred: text.starts_with("/codex:setup "),
            timeout,
            away: false,
        }
    }
    fn correct(&self, p: &Pane) -> bool {
        if p.kind != Kind::Confirm {
            return false;
        }
        if p.effort {
            return self
                .effort
                .zip(p.target.as_deref())
                .is_some_and(|(a, b)| a.eq_ignore_ascii_case(b));
        }
        self.model
            .zip(p.target.as_deref().and_then(selection))
            .is_some_and(|(v, s)| s.matches(v))
    }
    fn may_type(&self, p: &Pane, pressed: bool) -> bool {
        p.kind == Kind::Idle
            || p.kind == Kind::Busy
                && if self.deferred {
                    p.writable && pressed
                } else if self.run_now {
                    p.typable
                } else {
                    p.writable
                }
    }
}
impl Attempt {
    fn observe(&mut self, b: &Bound) {
        self.busy |= b.main.busy || b.pane.kind == Kind::Busy;
    }
    pub async fn execute(&mut self, ctl: &Controller, cmd: &str, job: &mut Job) -> Outcome {
        let io = ctl.io();
        let mut c = Command::new(cmd, io.now().saturating_add(ctl.settings.idle_ms));
        let failed = if c.model.is_some() {
            "沒換成".into()
        } else if c.clear {
            "沒清掉".into()
        } else {
            format!("{cmd} 沒執行")
        };
        let mut first = ctl.controls.first(c.timeout, c.model.is_some(), &mut self.busy).await;
        let started = io.now();
        while first.is_err() && io.now() < c.timeout {
            if !c.away {
                c.away = true;
                let doing = c.model.map_or_else(|| format!("執行 {cmd}"), |v| format!("換成 {v}"));
                job.notice(format!("主對話現在不在（正在重開），起來後自動{doing}，做完回報"), None)
                    .await?;
            }
            io.sleep((c.timeout - io.now()).clamp(1, ctl.settings.poll_ms)).await;
            first = ctl.controls.first(c.timeout, c.model.is_some(), &mut self.busy).await;
        }
        let (bound, mut capture) = match first {
            Ok(v) => v,
            Err(f) if c.model.is_some() && f.state == State::Absent => return Ok(None),
            Err(f) => {
                return Ok(Some(format!(
                    "{failed}：主對話等了 {}都沒起來（{}）",
                    waited(io.now() - started),
                    f.reason
                )))
            }
        };
        if let Some(model) = c.model.filter(|_| c.away) {
            if let Some(named) = io
                .launched(bound.main.pid)
                .await
                .as_deref()
                .and_then(selection)
                .filter(|s| s.matches(model))
            {
                return Ok(Some(format!("✅ 主對話已用 {} 開起來", named.id)));
            }
        }
        self.observe(&bound);
        job.bound(cmd);
        if bound.pane.kind == Kind::Synchronized {
            return Ok(Some(SYNC_INPUT.into()));
        }
        let mut input = Input {
            ctl,
            wait: job.hooks.wait(),
            offered: false,
            owns: false,
            description: NO_PANE.into(),
            failed,
        };
        let result = self.submit(&mut input, &c, job, bound, &mut capture).await;
        let typed = self.typed.is_some();
        match result {
            Err(e @ Error::WaitButtonUnavailable) if !typed => Ok(Some(format!("沒送：{}", e.reason()))),
            Err(e) if !input.owns && !typed => Err(e),
            Err(e) if e.reason() == SYNC_INPUT => Ok(Some(SYNC_INPUT.into())),
            Err(e) if typed => Ok(Some(format!("{}。{}", input.screen_failure(), e.reason()))),
            Err(e) => Ok(Some(format!("沒送：{}", e.reason()))),
            Ok(s) => Ok(Some(s)),
        }
    }

    async fn submit(
        &mut self,
        input: &mut Input<'_>,
        c: &Command<'_>,
        job: &mut Job,
        first: Bound,
        capture: &mut Capture,
    ) -> Result<String, Error> {
        let ctl = input.ctl;
        let io = ctl.io();
        let cmd = c.text;
        let starting = c.model.map_or_else(|| format!("正在執行 {cmd}"), |v| format!("正在換成 {v}"));
        if c.deferred {
            if first.pane.kind == Kind::Busy {
                input.offer(job, format!("{starting}，正在等這個回合結束"), false).await?;
            } else {
                job.notice(starting.clone(), None).await?;
            }
        } else if (c.model.is_some() || c.effort.is_some()) && !c.away && !self.receipted {
            job.notice(starting.clone(), None).await?;
        }
        let mut stopped = false;
        let mut queued = None;
        let bound = loop {
            let bound = match capture.read(c.timeout, c.model.is_some()).await {
                Ok(b) => b,
                Err(e) => return Ok(format!("{}：{}", input.failed, e.reason)),
            };
            self.observe(&bound);
            let p = &bound.pane;
            input.description = p.description.clone();
            if p.kind == Kind::Synchronized {
                return Ok(SYNC_INPUT.into());
            }
            if c.run_now && p.kind == Kind::Busy && p.queued.as_deref() == Some(cmd) {
                queued = Some(Queue::new(&bound.main, cmd)?);
                break bound;
            }
            if c.may_type(p, input.wait.requested()) {
                break bound;
            }
            if c.model.is_some() && p.kind == Kind::Limit && !stopped {
                if ctl.controls.stop_limit(&bound.main, &p.id).await? == Dismiss::Synchronized {
                    return Ok(SYNC_INPUT.into());
                }
                stopped = true;
                continue;
            }
            if c.away && p.kind == Kind::Blocked && io.now() < c.timeout {
                io.sleep((c.timeout - io.now()).clamp(1, ctl.settings.poll_ms)).await;
                continue;
            }
            if p.kind != Kind::Busy || io.now() >= c.timeout || input.wait.requested() || !c.deferred {
                return Ok(if input.wait.requested() {
                    input.screen_failure()
                } else {
                    format!("沒送：畫面上是{}", p.description)
                });
            }
            input.offer(job, format!("{starting}，正在等這個回合結束"), false).await?;
            io.sleep(200).await;
        };
        if let Err(reason) = input.acquire(cmd) {
            return Ok(reason);
        }
        job.before(cmd, &bound.main, queued.is_none(), ctl).await?;
        if let Some(model) = c.model {
            self.restore = Some(ModelScope::capture(&ctl.settings, model));
        }
        let will_type = queued.is_none();
        let own_queue = match queued {
            Some(q) => q,
            None => Queue::new(&bound.main, cmd)?,
        };
        let sent = io.now();
        let target = &first.pane.id;
        if will_type {
            io.key(target, &[cmd, "Enter"]).await?;
        }
        self.typed = Some(bound.main.clone());
        let mut submission = Submission {
            target,
            bound,
            own_queue,
            sent,
            deadline: sent + ctl.settings.verify_ms,
        };
        submission.verify(input, c, job, capture, self).await
    }
}
struct Submission<'a> {
    target: &'a str,
    bound: Bound,
    own_queue: Queue,
    sent: i64,
    deadline: i64,
}
impl Submission<'_> {
    async fn proof(&self, c: &Command<'_>, ctl: &Controller, now: &Bound, same: bool) -> Option<String> {
        let live = &now.pane;
        let fresh = |toast: &str| proof::fresh(&self.bound.pane.text, &live.text, toast, c.text);
        if let Some(model) = c.model {
            if let Some(named) = live
                .model_toast
                .as_deref()
                .filter(|s| same && fresh(s))
                .and_then(receipt)
                .filter(|s| s.matches(model))
            {
                return Some(format!("✅ 主對話已切換為 {}", named.id));
            }
            // Only paired local /model receipts enter this reader. It has no
            // direct-answer path in the fleet.
            let seen = ctl.read(&now.main.transcript, false).await?;
            return (seen.at > self.sent && seen.at <= self.deadline && seen.model.matches(model))
                .then(|| format!("✅ 主對話已切換為 {}", seen.model.id));
        }
        if let Some((level, toast)) = c.effort.zip(live.effort_toast.as_deref()).filter(|_| same) {
            if toast
                .to_lowercase()
                .starts_with(&format!("set effort level to {}", level.to_lowercase()))
                && fresh(toast)
            {
                return Some(format!("✅ 已執行 {}：{toast}", c.text));
            }
        }
        if c.clear {
            return (now.main.sid != self.bound.main.sid).then(|| CLEARED.into());
        }
        let (m, cmd, since, until) = (now.main.clone(), c.text.to_string(), self.sent, self.deadline);
        let out = tokio::task::spawn_blocking(move || proof::output(&m.transcript, &m.sid, &cmd, since, until))
            .await
            .ok()??;
        Some(if out.is_empty() {
            format!("✅ 已執行 {}", c.text)
        } else {
            format!("✅ 已執行 {}：{out}", c.text)
        })
    }
    async fn verify(
        &mut self,
        input: &mut Input<'_>,
        c: &Command<'_>,
        job: &mut Job,
        capture: &mut Capture,
        attempt: &mut Attempt,
    ) -> Result<String, Error> {
        let ctl = input.ctl;
        let io = ctl.io();
        let verify = ctl.settings.verify_ms;
        let again_after = 1500.min((verify + 2) / 3);
        let (mut answered, mut sent_now, mut resubmitted) = (false, false, false);
        let (mut unsettled, mut esc_at, mut escapes) = (0, 0, 0);
        loop {
            let next = match capture.read(self.deadline, c.model.is_some() || c.clear).await {
                Ok(v) => v,
                Err(f) => {
                    if c.clear && io.clear_applied(&self.bound.main) {
                        return Ok(CLEARED.into());
                    }
                    if f.state != State::Changed {
                        if unsettled == 0 {
                            unsettled = self.deadline.min(io.now() + SETTLE);
                        }
                        if io.now() < unsettled {
                            io.sleep((unsettled - io.now()).clamp(1, 100)).await;
                            continue;
                        }
                    }
                    return Ok(format!("{}：{}", input.failed, f.reason));
                }
            };
            unsettled = 0;
            attempt.observe(&next);
            let live = &next.pane;
            let same = next.main.sid == self.bound.main.sid && next.main.transcript == self.bound.main.transcript;
            input.description = live.description.clone();
            if let Some(done) = self.proof(c, ctl, &next, same).await {
                return Ok(done);
            }
            if live.kind == Kind::Synchronized {
                return Ok(SYNC_INPUT.into());
            }
            if sent_now && !resubmitted && same && live.kind == Kind::Blocked && live.draft.as_deref() == Some(c.text) {
                resubmitted = true;
                io.key(self.target, &["Enter"]).await?;
                self.deadline = io.now() + verify;
            }
            let own = same
                && !sent_now
                && (live.queued.as_deref() == Some(c.text)
                    || c.clear && live.kind == Kind::Busy && io.now() - self.sent >= again_after);
            let mut release = false;
            if own && io.now() < c.timeout {
                if c.run_now {
                    release = true;
                } else {
                    if !input.wait.requested() {
                        self.deadline = self.deadline.max(c.timeout.min(io.now() + verify));
                    }
                    if !input.offered {
                        input
                            .offer(job, format!("{} 已排隊，正在等這個回合結束", c.text), true)
                            .await?;
                        continue;
                    }
                    if input.wait.requested() {
                        match self.own_queue.check()? {
                            Ownership::Changed => {
                                input.description = "輸入佇列已變動".into();
                                break;
                            }
                            Ownership::Ours => release = true,
                            Ownership::Pending => {}
                        }
                    }
                }
            } else if sent_now
                && esc_at != 0
                && same
                && live.kind == Kind::Busy
                && escapes < 10
                && io.now() < c.timeout
                && io.now() - esc_at >= again_after
                && {
                    let m = next.main.clone();
                    tokio::task::spawn_blocking(move || proof::request_since(&m.transcript, &m.sid, esc_at))
                        .await
                        .unwrap_or(false)
                }
            {
                escapes += 1;
                release = true;
            } else if (same || c.model.is_some()) && live.kind == Kind::Confirm {
                if !c.correct(live) {
                    break;
                }
                if !answered && io.now() < self.deadline {
                    answered = true;
                    ctl.controls
                        .choose(&next.main, &live.id, |p| io.now() < self.deadline && c.correct(p))
                        .await?;
                }
            } else if input.wait.requested() && (live.kind == Kind::Blocked || live.kind == Kind::Busy && !live.writable) {
                break;
            }
            if release {
                sent_now = true;
                io.key(self.target, &["Escape"]).await?;
                esc_at = io.now();
                self.deadline = io.now() + verify;
            }
            if io.now() >= self.deadline {
                break;
            }
            io.sleep((self.deadline - io.now()).clamp(0, 200)).await;
        }
        Ok(input.screen_failure())
    }
}
