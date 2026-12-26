//! A93–94. Result displayed by the control and disposition of its Action.
//! No process starts or timer sleeps here. c3 owns the per-tmux command tail.
#![allow(dead_code)]
use crate::{
    scr4_attempt::{waited, Main, SYNC},
    scr4_models::{valid_id, Model, Selection},
};
use serde_json::{json, Value};
use tokio::sync::oneshot;

fn reason(result: &str) -> &str {
    if let Some(s) = result.strip_prefix("沒送：") {
        return s.strip_prefix("畫面上是").unwrap_or(s);
    }
    let rest = result
        .strip_prefix("沒換成")
        .or_else(|| result.strip_prefix("沒清掉"))
        .or_else(|| {
            result
                .split_once(" 沒執行")
                .filter(|(cmd, _)| !cmd.is_empty() && !cmd.contains(char::is_whitespace))
                .map(|(_, s)| s)
        });
    rest.and_then(|s| {
        s.strip_prefix('：')
            .or_else(|| s.strip_prefix("，畫面上是"))
    })
    .unwrap_or(result)
}

pub(crate) fn clear_proof(
    typed: &Main,
    registered: Option<&Main>,
    until: i64,
    now: i64,
) -> Result<bool, i64> {
    if let Some(live) = registered {
        return Ok(live.pid == typed.pid && live.sid != typed.sid);
    }
    if now >= until {
        return Ok(false);
    }
    Err((until - now).clamp(1, 100))
}

pub(crate) struct Attempts {
    pub count: u32,
    max: u32,
    typed_any: bool,
    final_busy: bool,
    note: String,
}

impl Attempts {
    pub fn new(command: &str, max: Option<u32>) -> Result<Self, String> {
        if let Some(id) = command.strip_prefix("/model ").filter(|s| !valid_id(s)) {
            return Err(format!("沒送：模型代號無效（{id}）"));
        }
        Ok(Self {
            count: 0,
            max: max.unwrap_or(3).max(1),
            typed_any: false,
            final_busy: false,
            note: String::new(),
        })
    }

    pub fn refused(&self, command: &str, delivery: bool, why: &str) -> Result<String, String> {
        let model = command.starts_with("/model ");
        if self.count == 0 && (!model || delivery) {
            return Err(why.into());
        }
        Ok(if model {
            format!("沒送：{why}")
        } else {
            format!("{command} 沒執行：{why}")
        })
    }

    /// Called once per finished attempt, after any missing-clear proof check.
    pub fn retry(
        &mut self,
        result: Option<&str>,
        typed: bool,
        busy: bool,
        restore: Option<&str>,
    ) -> Option<(String, i64)> {
        self.count += 1;
        self.typed_any |= typed;
        self.final_busy = busy;
        if let Some(note) = restore {
            self.note = note.into();
        }
        let result = result?;
        if result.starts_with('✅')
            || self.count >= self.max
            || result == SYNC
            || ["輸入框已有文字", "模型代號無效", "都沒起來"]
                .iter()
                .any(|part| result.contains(part))
        {
            return None;
        }
        Some((
            format!(
                "第 {} 次沒成功（{}），自己再試一次",
                self.count,
                reason(result)
            ),
            2000,
        ))
    }

    pub fn finish_model(
        &self,
        model: &str,
        result: Option<&str>,
        write_error: Option<&str>,
        idle_ms: i64,
    ) -> Decision {
        let note = &self.note;
        if let Some(text) = result.filter(|s| s.starts_with('✅')) {
            let warning = write_error
                .map(|s| format!("（設定檔沒寫進去：{s}，重開後會回到原本的模型）"))
                .unwrap_or_default();
            return Decision::Reply(format!("{text}{note}{warning}"));
        }
        let reason = result
            .map(reason)
            .map(String::from)
            .unwrap_or_else(|| format!("主對話等了 {}都沒起來", waited(idle_ms)));
        if let Some(e) = write_error {
            return Decision::Reply(format!(
                "沒換成：設定檔寫不進去（{e}），也沒辦法直接換：{reason}{note}"
            ));
        }
        if result.is_none() {
            return Decision::Reply(format!("{reason}，已記下：開起來就用 {model}{note}"));
        }
        let tried = if self.count > 1 {
            format!("直接換 {} 次都沒成功", self.count)
        } else {
            "直接換沒成功".into()
        };
        let suffix = if note.is_empty() { "。" } else { note };
        if self.final_busy {
            return Decision::Reply(format!("已記下：{model}（之後重開也會用）。{tried}（{reason}）；它還在跑這個回合，沒替它重開{suffix}"));
        }
        if !self.typed_any {
            return Decision::Reply(format!(
                "已記下：{model}（開起來就用）。{tried}（{reason}），沒替它重開{suffix}"
            ));
        }
        Decision::Restart(Restart {
            model: model.into(),
            failed: format!("{tried}（{reason}）"),
            note: note.clone(),
        })
    }
}

pub(crate) enum Decision {
    Reply(String),
    Restart(Restart),
}
pub(crate) struct Restart {
    model: String,
    failed: String,
    note: String,
}
impl Restart {
    pub fn reply(self, result: Result<(), String>) -> String {
        let Self {
            model,
            failed,
            note,
        } = self;
        match result {
            Ok(()) => format!("{failed}，已強制重開：開起來就用 {model}{note}"),
            Err(e) => format!("已記下 {model}，{failed}，強制重開失敗：{e}{note}"),
        }
    }
}

pub(crate) fn switched(result: &str, registered: Option<&Main>, now: i64) -> Option<(i64, Model)> {
    let name = result
        .strip_prefix("✅ 主對話已切換為 ")
        .filter(|s| !s.is_empty() && !s.contains(char::is_whitespace))?;
    let selection = Selection::parse(name).unwrap_or_else(|| Selection {
        id: name.into(),
        default: false,
    });
    Some((registered?.pid, Model::command(selection, now)))
}

/// A94. The raw /input check has already run. Leave resume with an argument
/// to c2, bare model/effort to the picker, and other commands to c1.
pub(crate) fn shared_command(input: &str) -> Result<Option<String>, &'static str> {
    let mut words = input.split_whitespace();
    let Some(cmd) = words.next() else {
        return Ok(None);
    };
    let cmd = cmd.to_lowercase();
    let args = words.collect::<Vec<_>>().join(" ");
    Ok(match cmd.as_str() {
        "/model" | "/effort" if !args.is_empty() => {
            if cmd == "/effort" && !args.bytes().all(|b| b.is_ascii_alphabetic()) {
                return Err("沒送：effort 等級無效");
            }
            Some(format!("{cmd} {args}"))
        }
        "/codexgate" => Some("/codex:setup --enable-review-gate".into()),
        "/resume" if !args.is_empty() => None,
        "/clear" | "/agents" | "/mcp" | "/resume" | "/help" | "/init" | "/compact" => Some(cmd),
        _ => None,
    })
}

pub(crate) fn wait_button() -> Value {
    json!([[{"text":"⚡ 立即執行","callback_data":"control-now"}]])
}

pub(crate) struct Receipt {
    command: String,
    member: bool,
    told: bool,
    result: Option<oneshot::Sender<bool>>,
}

impl Receipt {
    pub fn new(command: &str, member: bool) -> Self {
        Self {
            command: command.into(),
            member,
            told: false,
            result: None,
        }
    }
    /// Only a person behind another control gets an early queue receipt.
    pub fn queued(&self, ahead: bool) -> Option<String> {
        (ahead && !self.member).then(|| format!("前一個指令還在做，做完接著做 {}", self.command))
    }
    pub fn return_on_notice(&self) -> bool {
        !self.member
    }

    /// The Action receives one verification promise at first binding only,
    /// even when that binding is retried. No hook when merely enqueued.
    pub fn on_bound(&mut self) -> Option<oneshot::Receiver<bool>> {
        if self.told
            || !(self.command.starts_with("/model ") || self.command.starts_with("/effort "))
        {
            return None;
        }
        self.told = true;
        let (tx, rx) = oneshot::channel();
        self.result = Some(tx);
        Some(rx)
    }
    /// Call before adding the restoration suffix or sending the final text.
    pub fn settle(&mut self, actual: Option<&str>) -> bool {
        let ok = actual.is_some_and(|s| s.starts_with('✅'));
        if let Some(tx) = self.result.take() {
            let _ = tx.send(ok);
        }
        ok
    }
}
impl Drop for Receipt {
    fn drop(&mut self) {
        self.settle(None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scr4_attempt::{Attempt, Kind, Step, View};

    #[test]
    fn a93_one_retry_then_verified_switch_and_no_clear_replay_on_replaced_session() {
        let mut attempts = Attempts::new("/model opus", None).unwrap();
        assert_eq!(
            attempts.retry(Some("沒換成，畫面上是忙碌"), true, true, None),
            Some(("第 1 次沒成功（忙碌），自己再試一次".into(), 2000))
        );
        let ok = "✅ 主對話已切換為 claude-opus-5-6";
        assert_eq!(attempts.retry(Some(ok), true, false, None), None);
        assert_eq!(attempts.count, 2);
        assert!(
            matches!(attempts.finish_model("opus",Some(ok),None,20),Decision::Reply(s) if s==ok)
        );
        let old = Main {
            pid: 9,
            sid: "a".into(),
            ..Default::default()
        };
        let mut changed = Main {
            sid: "b".into(),
            ..old.clone()
        };
        assert!(switched(ok, Some(&changed), 0).is_some());
        assert!(switched("✅ 主對話已用 opus 開起來", Some(&old), 1).is_none());
        assert_eq!(clear_proof(&old, None, 5000, 0), Err(100));
        assert_eq!(clear_proof(&old, None, 5000, 4999), Err(1));
        assert_eq!(clear_proof(&old, Some(&changed), 5000, 5000), Ok(true));
        changed.pid += 1;
        assert_eq!(clear_proof(&old, Some(&changed), 5000, 5000), Ok(false));
    }

    #[test]
    fn a93_restart_needs_a_saved_model_any_typed_attempt_and_a_nonbusy_last_one() {
        for typed in [false, true] {
            for busy in [false, true] {
                for error in [None, Some("changed")] {
                    let mut attempts = Attempts::new("/model opus", Some(2)).unwrap();
                    let result = Some("沒換成：no proof");
                    assert!(attempts.retry(result, typed, !busy, None).is_some());
                    assert!(attempts.retry(result, false, busy, None).is_none());
                    let restart = typed && !busy && error.is_none();
                    match attempts.finish_model("opus", result, error, 10) {
                        Decision::Reply(text) => {
                            assert!(!restart);
                            if error.is_none() {
                                assert!(text.contains("沒替它重開"));
                            }
                        }
                        Decision::Restart(r) => {
                            assert!(restart);
                            assert_eq!(
                                r.reply(Ok(())),
                                "直接換 2 次都沒成功（no proof），已強制重開：開起來就用 opus"
                            );
                        }
                    }
                }
            }
        }
        for reason in [
            SYNC,
            "沒送：輸入框已有文字",
            "模型代號無效",
            "主對話等了 1 秒都沒起來",
        ] {
            assert!(Attempts::new("/clear", None)
                .unwrap()
                .retry(Some(reason), false, false, None)
                .is_none());
        }
    }

    #[tokio::test]
    async fn a94_queue_ack_is_not_a_switch_result_and_the_action_is_told_only_once() {
        let mut first = Receipt::new("/model opus", false);
        let mut verified = first.on_bound().unwrap();
        assert!(first.on_bound().is_none());
        let mut next = Receipt::new("/model sonnet", false);
        assert_eq!(
            next.queued(true).unwrap(),
            "前一個指令還在做，做完接著做 /model sonnet"
        );
        assert!(next.return_on_notice());
        assert!(!next.told);
        assert_eq!(
            verified.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        );
        assert!(first.settle(Some("✅ 主對話已切換為 opus")));
        assert!(verified.await.unwrap());
        let result = next.on_bound().unwrap();
        drop(next);
        assert!(!result.await.unwrap());
        let member = Receipt::new("/clear", true);
        assert!(!member.return_on_notice() && member.queued(true).is_none());
    }

    #[test]
    fn a94_busy_effort_and_picker_switch_now_codexgate_waits_for_its_button() {
        let p = View {
            kind: Kind::Busy,
            writable: true,
            typable: true,
            ..Default::default()
        };
        for text in ["/effort auto", "/model sonnet"] {
            let cmd = shared_command(text).unwrap().unwrap();
            let mut attempt = Attempt::new(&cmd, 0, None);
            assert!(matches!(
                attempt.initial(&Main::default(), &p, None, false),
                Step::Notice(_)
            ));
            assert_eq!(
                attempt.before_submit(&Main::default(), &p, 1, None),
                Step::Submit { will_type: true }
            );
        }
        assert_eq!(shared_command("/effort x-2"), Err("沒送：effort 等級無效"));
        assert_eq!(shared_command("/resume 2"), Ok(None));
        let cmd = shared_command("/codexgate").unwrap().unwrap();
        let mut a = Attempt::new(&cmd, 0, None);
        assert!(matches!(
            a.initial(&Main::default(), &p, None, false),
            Step::Offer(_)
        ));
        assert_eq!(wait_button()[0][0]["callback_data"], "control-now");
        assert_eq!(
            a.before_submit(&Main::default(), &p, 100, None),
            Step::Wait(200)
        );
        a.requested = true;
        assert_eq!(
            a.before_submit(&Main::default(), &p, 200, None),
            Step::Submit { will_type: true }
        );
    }
}
