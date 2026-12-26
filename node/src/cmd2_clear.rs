//! A51–A52. A clear without a timely "line" choice preserves startup history.
#![allow(dead_code)] // A14/A17 and A49 call these hooks.
use crate::{
    cmd2_lines::{self, Stats},
    cmd2_starts::Starts,
    cmd2_time::parse_iso,
    config::AgentConf,
    http::Seat,
    now_ms,
    onsen::{iso, Member},
    tools,
};
use futures_util::future::BoxFuture;
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
};

const NOT_PRESSED: &str = "沒按：新的一段看得到之前的對話";

/// The A14 handle lives across creation, presses and cancellation. A15 owns
/// serialized writes and the take claim is settled by the A17 caller.
pub(crate) trait Action: Send + Sync {
    fn id(&self) -> Option<String>;
    fn created(&self) -> BoxFuture<'_, Result<(), String>>;
    fn cancel(&self, reason: &str);
    fn applied(&self, at: &str);
}
pub(crate) trait Actions: Send + Sync {
    /// None when Actions are disabled or the Action was invalid.
    fn open(&self, key: &str, body: Value) -> Option<Arc<dyn Action>>;
}

#[derive(Default)]
pub(crate) struct ClearState {
    asks: Mutex<VecDeque<Ask>>,
    pub stats: Mutex<Stats>,
}
struct Ask {
    key: String,
    action: Arc<dyn Action>,
    clear: Clear,
    until: i64,
    done: bool,
}

pub(crate) fn recording(conf: &AgentConf) -> bool {
    let flag = conf
        .onsen_record
        .as_deref()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let agent = conf.member.as_deref().unwrap_or(&conf.name);
    !matches!(flag.as_str(), "0" | "off" | "false" | "no")
        && conf
            .onsen_agents
            .as_deref()
            .unwrap_or("*")
            .split(',')
            .map(str::trim)
            .any(|n| n == "*" || (!n.is_empty() && n == agent))
}

#[derive(Clone)]
pub(crate) struct Clear {
    chat: String,
    reference: String,
    by: String,
    at: String,
}

impl Clear {
    /// Capture the message timestamp on receipt, before the command waits in the control queue.
    pub fn capture(
        conf: &AgentConf,
        chat: &str,
        reference: &str,
        user_id: &str,
        user: &str,
        sent_at: Option<&str>,
    ) -> Option<Self> {
        if !recording(conf) {
            return None;
        }
        let by = if !user_id.is_empty() {
            format!("tg:{user_id}")
        } else {
            user.into()
        };
        Some(Self {
            chat: chat.into(),
            reference: reference.into(),
            by,
            at: iso(sent_at.and_then(parse_iso).unwrap_or_else(now_ms)),
        })
    }

    /// A49 sends the returned text through its existing reply closure in the
    /// original topic. None means the Action is the entire answer.
    pub async fn after_clear(
        self,
        member: &Member,
        starts: &Arc<Starts>,
        owner: Option<&str>,
        actions: Option<&dyn Actions>,
        text: &str,
    ) -> Option<String> {
        if !text.starts_with("✅") {
            return Some(text.into());
        }
        starts.confirmed().await;
        if let Some(view) = starts.monitor.get() {
            view.confirmed_clear()
        }
        let said = format!("{text}。它還查得到之前的對話。");
        let (Some(acts), Some(owner)) = (actions, owner.map(str::trim).filter(|s| !s.is_empty()))
        else {
            return Some(said);
        };
        let until = now_ms() + 5_000;
        let key = format!("clear:{}:{}:{}", member.name, self.chat, self.reference);
        let body = json!({
            "source":"menu","menu_kind":"other","session_id":"main","assignees":[owner],
            "summary":"要不要讓它看到 /clear 之前的對話？","body":said,
            "options":[{"id":"line","label":"開機不再附上之前的對話"}],
            "expires_at":iso(until),"expiry_note":NOT_PRESSED
        });
        let Some(action) = acts.open(&key, body) else {
            return Some(said);
        };
        {
            let mut asks = member.cmd2_clear.asks.lock().unwrap();
            let entry = Ask {
                key: key.clone(),
                action: action.clone(),
                clear: self,
                until,
                done: false,
            };
            if let Some(old) = asks.iter_mut().find(|a| a.key == key) {
                *old = entry;
            } else {
                asks.push_back(entry);
            }
            while asks.len() > 100 {
                asks.pop_front();
            }
        }
        let made = action.created().await;
        if made.is_err() || action.id().is_none_or(|s| s.is_empty()) {
            member
                .cmd2_clear
                .asks
                .lock()
                .unwrap()
                .retain(|a| !Arc::ptr_eq(&a.action, &action));
            return Some(if made.is_err() { text.into() } else { said });
        }
        None
    }
}

/// A17 has validated the Action and waited for pending creations. A miss belongs
/// to the next Action handler. A consumed answer (including false) never does.
pub(crate) async fn apply(
    seat: &Seat,
    conf: &AgentConf,
    id: &str,
    option: &str,
    now: i64,
) -> Option<bool> {
    let member = seat.member.as_deref()?;
    let (action, clear, invalid) = {
        let mut asks = member.cmd2_clear.asks.lock().unwrap();
        let ask = asks
            .iter_mut()
            .find(|a| a.action.id().as_deref() == Some(id))?;
        let invalid = ask.done || option != "line" || now > ask.until + 1_000;
        ask.done = true;
        (ask.action.clone(), ask.clear.clone(), invalid)
    };
    if invalid {
        action.cancel(NOT_PRESSED);
        return Some(false);
    }
    let conversation = tools::conversation(seat, member, &clear.chat)
        .await
        .ok()
        .and_then(|id| match id {
            Value::String(s) if !s.is_empty() => Some(s),
            Value::Number(n) => Some(n.to_string()),
            _ => None,
        });
    let Some(cid) = conversation else {
        action.cancel("沒畫上：Onsen 沒有這段對話");
        return Some(false);
    };
    if !recording(conf) {
        action.cancel("沒畫上：這一隻沒有記錄到 Onsen");
        return Some(false);
    }
    cmd2_lines::draw(
        member,
        &clear.chat,
        &clear.reference,
        &clear.by,
        &clear.at,
        &cid,
    )
    .await;
    action.applied(&iso(now_ms()));
    Some(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cmd2_test::Rig;
    use axum::{routing::post, Json, Router};
    use std::time::Duration;

    const OK: &str = "✅ 主對話已清除";
    const SAID: &str = "✅ 主對話已清除。它還查得到之前的對話。";
    #[derive(Default)]
    struct Button {
        id: Option<String>,
        result: Mutex<Vec<String>>,
        create: Mutex<Vec<(String, Value)>>,
    }
    impl Action for Button {
        fn id(&self) -> Option<String> {
            self.id.clone()
        }
        fn created(&self) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(async { Ok(()) })
        }
        fn cancel(&self, reason: &str) {
            self.result.lock().unwrap().push(reason.into())
        }
        fn applied(&self, _: &str) {
            self.result.lock().unwrap().push("applied".into())
        }
    }
    impl Actions for Arc<Button> {
        fn open(&self, key: &str, body: Value) -> Option<Arc<dyn Action>> {
            self.create.lock().unwrap().push((key.into(), body));
            Some(self.clone())
        }
    }
    fn capture(rig: &Rig) -> Clear {
        Clear::capture(
            rig.conf(),
            "18",
            "42",
            "18",
            "Joey",
            Some("2026-12-26T18:00:00+08:00"),
        )
        .unwrap()
    }
    async fn setup(rig: &Rig) -> (Arc<Button>, i64) {
        let a = Arc::new(Button {
            id: Some("1".into()),
            ..Default::default()
        });
        let start = now_ms();
        assert!(capture(rig)
            .after_clear(
                &rig.member,
                &rig.seat().handle.cmd2_controls.starts,
                Some("joey"),
                Some(&a),
                OK
            )
            .await
            .is_none());
        let until = rig.member.cmd2_clear.asks.lock().unwrap()[0].until;
        assert!((start + 5000..=now_ms() + 5000).contains(&until));
        (a, until)
    }

    #[tokio::test]
    async fn clear_is_one_action_only_and_no_default_cutoff() {
        let rig = Rig::new(Router::new()).await;
        let starts = &rig.seat().handle.cmd2_controls.starts;
        starts
            .before_person(77, "before", Some("joey"), "18", Some("10"))
            .await;
        let (a, until) = setup(&rig).await;
        assert!(starts.quiet());
        assert_eq!(
            *a.create.lock().unwrap(),
            [(
                "clear:adam:18:42".into(),
                json!({
                    "source":"menu","session_id":"main","menu_kind":"other","assignees":["joey"],
                    "summary":"要不要讓它看到 /clear 之前的對話？","body":SAID,"expires_at":iso(until),
                    "options":[{"id":"line","label":"開機不再附上之前的對話"}],"expiry_note":"沒按：新的一段看得到之前的對話"
                })
            )]
        );
        assert!(cmd2_lines::read(&rig.member).await.is_empty());
        assert!(a.result.lock().unwrap().is_empty());
        let refused = Arc::new(Button::default());
        for (owner, text, want) in [
            (None, OK, SAID),
            (Some("joey"), OK, SAID),
            (Some("joey"), "失敗", "失敗"),
        ] {
            assert_eq!(
                capture(&rig)
                    .after_clear(&rig.member, starts, owner, Some(&refused), text)
                    .await
                    .as_deref(),
                Some(want)
            );
        }
        assert_eq!(refused.create.lock().unwrap().len(), 1);
        assert!(rig.member.cmd2_clear.asks.lock().unwrap().is_empty());
        let mut conf = rig.conf().clone();
        for flag in [" no ", "0", "Off", "FALSE"] {
            conf.onsen_record = Some(flag.into());
            assert!(!recording(&conf));
        }
        conf.onsen_record = None;
        conf.onsen_agents = Some(" bob,, adam".into());
        assert!(recording(&conf));
        conf.onsen_agents = Some("bob".into());
        assert!(!recording(&conf));
    }

    #[tokio::test]
    async fn valid_grace_boundary_draws_once_at_original_time() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let rig = Rig::new(Router::new().route(
            "/restart-lines",
            post(move |Json(body): Json<Value>| async move {
                tx.send(body).unwrap();
                Json(json!({"id":"37"}))
            }),
        ))
        .await;
        let (a, until) = setup(&rig).await;
        assert_eq!(
            apply(rig.seat(), rig.conf(), "1", "line", until + 1000).await,
            Some(true)
        );
        assert_eq!(
            rx.try_recv().unwrap(),
            json!({"at":"2026-12-26T10:00:00.000Z","conversation_id":"54","client_msg_id":"42","idem_key":"tg:adam:18:line:42","by":"tg:18"})
        );
        assert_eq!(cmd2_lines::read(&rig.member).await[0]["id"], 37);
        assert_eq!(rig.member.cmd2_clear.stats.lock().unwrap().lines_drawn, 1);
        assert_eq!(
            apply(rig.seat(), rig.conf(), "1", "line", until).await,
            Some(false)
        );
        assert_eq!(*a.result.lock().unwrap(), ["applied", NOT_PRESSED]);
        assert!(rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn invalid_or_late_latches_even_before_a_valid_choice() {
        let rig = Rig::new(Router::new()).await;
        for (option, offset) in [("line", 1001), ("bogus", 0)] {
            let (a, until) = setup(&rig).await;
            assert_eq!(
                apply(rig.seat(), rig.conf(), "1", option, until + offset).await,
                Some(false)
            );
            assert_eq!(
                apply(rig.seat(), rig.conf(), "1", "line", until).await,
                Some(false)
            );
            assert_eq!(*a.result.lock().unwrap(), [NOT_PRESSED, NOT_PRESSED]);
        }
        assert!(cmd2_lines::read(&rig.member).await.is_empty());
        let (a, until) = setup(&rig).await;
        let mut conf = rig.conf().clone();
        conf.onsen_record = Some("no".into());
        assert_eq!(
            apply(rig.seat(), &conf, "1", "line", until).await,
            Some(false)
        );
        assert_eq!(
            *a.result.lock().unwrap(),
            ["沒畫上：這一隻沒有記錄到 Onsen"]
        );
        rig.seat().conversations.lock().unwrap().clear();
        let (a, until) = setup(&rig).await;
        assert_eq!(
            apply(rig.seat(), rig.conf(), "1", "line", until).await,
            Some(false)
        );
        assert_eq!(*a.result.lock().unwrap(), ["沒畫上：Onsen 沒有這段對話"]);
    }

    #[tokio::test]
    async fn timeout_spools_then_outbox_rejection_lifts_cutoff() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let attempts = Arc::new(AtomicUsize::new(0));
        let rig = Rig::new(Router::new().route(
            "/restart-lines",
            post(move |Json(body): Json<Value>| {
                let n = attempts.fetch_add(1, Ordering::SeqCst);
                async move {
                    assert_eq!(body["idem_key"], "tg:adam:18:line:42");
                    if n == 0 {
                        tokio::time::sleep(Duration::from_secs(5)).await;
                    }
                    (
                        axum::http::StatusCode::BAD_REQUEST,
                        Json(json!({"error":{"code":"bad","message":"invalid  time"}})),
                    )
                }
            }),
        ))
        .await;
        let (a, until) = setup(&rig).await;
        assert_eq!(
            apply(rig.seat(), rig.conf(), "1", "line", until).await,
            Some(true)
        );
        assert_eq!(*a.result.lock().unwrap(), ["applied"]);
        let line = cmd2_lines::read(&rig.member).await.remove(0);
        assert!(line["id"].is_null() && line["rejected"].is_null());
        let row = rig
            .member
            .store
            .call(|db| {
                db.query_row("SELECT body FROM outbox WHERE agent='adam'", [], |r| {
                    r.get::<_, String>(0)
                })
            })
            .await
            .unwrap();
        let record: Value = serde_json::from_str(&row).unwrap();
        assert_eq!(record["k"], "l");
        assert_eq!(record["r"]["idem_key"], line["idem_key"]);
        let task = tokio::spawn(rig.member.clone().run_outbox());
        tokio::time::timeout(Duration::from_secs(3), async {
            while rig
                .member
                .store
                .call(|db| db.query_row("SELECT count(*) FROM outbox", [], |r| r.get::<_, i64>(0)))
                .await
                .unwrap()
                != 0
            {
                tokio::time::sleep(Duration::from_millis(10)).await
            }
        })
        .await
        .unwrap();
        task.abort();
        assert_eq!(cmd2_lines::read(&rig.member).await[0]["rejected"], true);
        let stats = rig.member.cmd2_clear.stats.lock().unwrap();
        assert_eq!(
            (stats.lines_spooled, stats.skipped, stats.rejected),
            (1, 1, 1)
        );
        let rejected: Value =
            serde_json::from_str(&std::fs::read_to_string(&rig.member.rejected).unwrap()).unwrap();
        assert_eq!(rejected["why"], "HTTP 400 invalid time");
        assert_eq!(rejected["line"], record);
    }
}
