//! A50. Attribution follows the main selected at typing time, not the picker.
//! Quiet suppresses program offers. It never participates in direct delivery.
#![allow(dead_code)] // A49 and the child view are external consumers.
use crate::{
    agent::HookEvent,
    cmd2_time::parse_iso,
    commands, now_ms,
    onsen::{iso, Row},
    store::Store,
};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    path::Path,
    sync::{Arc, Mutex, OnceLock},
};

#[derive(Serialize, Deserialize)]
struct Pending {
    session_id_before: String,
    by: String,
    at: String,
    #[serde(rename = "personMessage", skip_serializing_if = "Option::is_none")]
    person_message: Option<String>,
    #[serde(skip)]
    identity: Arc<()>,
}
#[derive(Serialize, Deserialize, Clone)]
pub(crate) struct Registration {
    pub session_id: String,
    pub source: Option<String>,
    pub session_started_at: String,
    pub session_start_by: Option<String>,
}
#[derive(Serialize, Deserialize)]
struct Quiet {
    by: String,
    message: String,
}

#[derive(Default, Serialize, Deserialize)]
struct State {
    pid: i64,
    pending: Option<Pending>,
    registration: Option<Registration>,
    #[serde(skip_serializing_if = "Option::is_none")]
    quiet: Option<Quiet>,
}

impl State {
    fn confirm(&mut self) -> bool {
        let Some(p) = self.pending.as_mut() else {
            return false;
        };
        let Some(message) = p.person_message.take().filter(|s| !s.is_empty()) else {
            return false;
        };
        self.quiet = Some(Quiet {
            by: p.by.clone(),
            message,
        });
        true
    }

    fn register(
        &mut self,
        pid: i64,
        sid: &str,
        source: Option<&str>,
        at: &str,
        before: Option<&str>,
    ) -> Option<String> {
        let same = self.pid == pid;
        let pending = self.pending.as_ref().filter(|_| same);
        let previous = self.registration.as_ref().filter(|_| same);
        let clear = source == Some("clear");
        let attributed = pending.filter(|p| {
            clear
                && p.session_id_before != sid
                && before.is_none_or(|old| old.is_empty() || old == p.session_id_before)
                && parse_iso(at)
                    .zip(parse_iso(&p.at))
                    .is_some_and(|(end, start)| (0..=120_000).contains(&(end - start)))
        });
        let duplicate = previous.filter(|r| {
            pending.is_none()
                && clear
                && r.session_id == sid
                && r.source.as_deref() == Some("clear")
        });
        let by = attributed
            .map(|p| p.by.clone())
            .or_else(|| duplicate.and_then(|r| r.session_start_by.clone()));
        let old = before
            .or_else(|| attributed.map(|p| p.session_id_before.as_str()))
            .or_else(|| previous.map(|r| r.session_id.as_str()))
            .map(str::to_string);
        if attributed.is_some() {
            self.confirm();
        }
        self.pid = pid;
        self.pending = None;
        self.registration = Some(Registration {
            session_id: sid.into(),
            source: source.map(str::to_string),
            session_started_at: at.into(),
            session_start_by: by,
        });
        old
    }
}

/// Status registry / background agents. These callbacks use already collected facts.
pub(crate) trait Monitor: Send + Sync {
    fn launched_at(&self, pid: i64) -> Option<i64>;
    fn children_clear(&self, pid: i64, started: i64, before: &str, sid: &str, at: i64);
    fn confirmed_clear(&self);
}

pub(crate) struct Starts {
    agent: String,
    store: Store,
    state: Mutex<State>,
    pub monitor: OnceLock<Arc<dyn Monitor>>,
}

fn valid(pid: i64, sid: &str) -> bool {
    pid > 0
        && !sid.is_empty()
        && sid
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}

pub(crate) struct Cancel {
    starts: Arc<Starts>,
    identity: Arc<()>,
}
impl Cancel {
    pub async fn cancel(self) {
        {
            let mut state = self.starts.state.lock().unwrap();
            if !state
                .pending
                .as_ref()
                .is_some_and(|p| Arc::ptr_eq(&p.identity, &self.identity))
            {
                return;
            }
            state.pending = None;
        }
        self.starts.save().await;
    }
}

impl Starts {
    pub async fn load(agent: &str, store: &Store, dir: Option<&Path>) -> Arc<Self> {
        let name = agent.to_owned();
        let saved = store
            .call(move |db| {
                db.query_row(
                    "SELECT state FROM cmd2_starts WHERE agent=?1",
                    [name],
                    |row| row.get::<_, String>(0),
                )
            })
            .await
            .ok();
        let raw = match (saved, dir) {
            (None, Some(dir)) => tokio::fs::read_to_string(dir.join("watch-session-start.json"))
                .await
                .ok(),
            (saved, _) => saved,
        };
        let state = raw
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_default();
        Arc::new(Self {
            agent: agent.into(),
            store: store.clone(),
            state: Mutex::new(state),
            monitor: OnceLock::new(),
        })
    }

    async fn save(self: &Arc<Self>) {
        let starts = self.clone();
        // Snapshot at the writer, so even two racing saves can only write current state.
        let _ = self
            .store
            .call(move |db| {
                let raw = serde_json::to_string(&*starts.state.lock().unwrap()).unwrap();
                db.execute(
                    "INSERT OR REPLACE INTO cmd2_starts(agent,state) VALUES (?1,?2)",
                    params![starts.agent, raw],
                )
            })
            .await;
    }

    pub async fn request(
        self: &Arc<Self>,
        pid: i64,
        before: &str,
        by: &str,
        now: i64,
        person_message: Option<&str>,
    ) -> Option<Cancel> {
        if !valid(pid, before) || by.is_empty() {
            return None;
        }
        let identity = Arc::new(());
        {
            let mut state = self.state.lock().unwrap();
            state.pid = pid;
            state.pending = Some(Pending {
                session_id_before: before.into(),
                by: by.into(),
                at: iso(now),
                person_message: person_message.map(str::to_string),
                identity: identity.clone(),
            });
        }
        self.save().await;
        Some(Cancel {
            starts: self.clone(),
            identity,
        })
    }

    pub async fn before_person(
        self: &Arc<Self>,
        pid: i64,
        before: &str,
        sender: Option<&str>,
        user_id: &str,
        command_id: Option<&str>,
    ) -> Option<Cancel> {
        let fallback = if user_id.is_empty() {
            String::new()
        } else {
            format!("tg:{user_id}")
        };
        let by = sender.filter(|s| !s.is_empty()).unwrap_or(&fallback);
        self.request(pid, before, by, now_ms(), command_id).await
    }

    pub async fn confirmed(self: &Arc<Self>) {
        let changed = self.state.lock().unwrap().confirm();
        if changed {
            self.save().await
        }
    }

    pub async fn register(
        self: &Arc<Self>,
        pid: i64,
        sid: &str,
        source: Option<&str>,
        at: &str,
        before: Option<&str>,
    ) -> Option<String> {
        if !valid(pid, sid) {
            return None;
        }
        let previous = self
            .state
            .lock()
            .unwrap()
            .register(pid, sid, source, at, before);
        self.save().await;
        if source == Some("clear") {
            if let (Some(old), Some(view), Some(when)) = (
                previous.as_deref().filter(|s| !s.is_empty() && *s != sid),
                self.monitor.get(),
                parse_iso(at),
            ) {
                if let Some(started) = view.launched_at(pid) {
                    view.children_clear(pid, started, old, sid, when);
                }
            }
        }
        previous
    }

    pub fn registration(&self, sid: &str, generation_start: Option<&str>) -> Option<Registration> {
        let state = self.state.lock().unwrap();
        let mut r = state
            .registration
            .as_ref()
            .filter(|r| r.session_id == sid)?
            .clone();
        if generation_start.is_some_and(|at| r.session_started_at != at) {
            r.session_start_by = None
        }
        Some(r)
    }

    /// Called only after main/child checks and before the actor replaces the old PID.
    pub async fn hook(
        self: &Arc<Self>,
        name: &str,
        ev: &HookEvent,
        main: Option<i64>,
        previous: Option<&str>,
    ) {
        let (Some(pid), Some(sid)) = (ev.pid, ev.session_id.as_deref()) else {
            return;
        };
        if name == "SessionEnd"
            && ev.reason.as_deref() == Some("clear")
            && main == Some(pid)
            && previous == Some(sid)
        {
            self.confirmed().await;
        } else if name == "SessionStart" {
            let before = previous.filter(|_| main == Some(pid));
            self.register(pid, sid, ev.source.as_deref(), &iso(now_ms()), before)
                .await;
        }
    }

    pub fn quiet(&self) -> bool {
        self.state.lock().unwrap().quiet.is_some()
    }

    fn release(&self, by: &str, message: &str) -> bool {
        let mut state = self.state.lock().unwrap();
        if !state
            .quiet
            .as_ref()
            .is_some_and(|q| q.by == by && q.message != message)
        {
            return false;
        }
        state.quiet = None;
        true
    }

    /// The caller already removed done/busy rows. Persist off the push path.
    pub fn arrived(self: &Arc<Self>, row: &Row) -> bool {
        if !self.quiet() || row.kind != "message" {
            return false;
        }
        let raw = &row.raw;
        let p = &raw["payload"];
        if matches!(
            p["from_kind"].as_str().or(raw["from_kind"].as_str()),
            Some("agent" | "system")
        ) || commands::parse(p["text"].as_str().unwrap_or(""))
            .is_some_and(|c| c.name == "/clear")
        {
            return false;
        }
        let display = |v: &Value| {
            v.as_str()
                .map(str::to_string)
                .or_else(|| v.as_number().map(ToString::to_string))
        };
        let sender = raw["from"].as_str().or(p["from"].as_str()).unwrap_or("");
        let uid = display(&p["client"]["user_id"])
            .filter(|_| p["client"]["user_id"] != 0)
            .unwrap_or_default();
        let by = if sender.is_empty() && !uid.is_empty() {
            format!("tg:{uid}")
        } else {
            sender.to_owned()
        };
        let message = match p.get("message_id") {
            Some(v) => display(v).unwrap_or_else(|| v.to_string()),
            None => "undefined".into(),
        };
        if !self.release(&by, &message) {
            return false;
        }
        let this = self.clone();
        tokio::spawn(async move { this.save().await });
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::{self, Deps};
    use serde_json::json;
    use std::time::Duration;

    fn db() -> Store {
        Store::open(Path::new(":memory:")).unwrap()
    }
    fn message(by: &str, mid: i64, text: &str) -> Row {
        Row {
            id: mid.to_string(),
            version: 1,
            kind: "message".into(),
            raw: json!({"from":by,"from_kind":"human","payload":{"text":text,"message_id":mid,"client":{"chat":"18","msg_id":mid,"user_id":18}}}),
        }
    }

    #[tokio::test]
    async fn registration_after_restart_inclusive_deadline_and_duplicate() {
        let db = db();
        let starts = Starts::load("adam", &db, None).await;
        starts
            .request(77, "a", "joey", 500, Some("10"))
            .await
            .unwrap();
        let starts = Starts::load("adam", &db, None).await;
        let at = iso(120500);
        assert_eq!(
            starts
                .register(77, "b", Some("clear"), &at, Some("a"))
                .await
                .as_deref(),
            Some("a")
        );
        let starts = Starts::load("adam", &db, None).await;
        assert_eq!(
            starts
                .registration("b", Some(&at))
                .unwrap()
                .session_start_by
                .as_deref(),
            Some("joey")
        );
        assert!(starts
            .registration("b", Some("different"))
            .unwrap()
            .session_start_by
            .is_none());
        assert!(starts.registration("a", None).is_none());
        assert!(!Starts::load("eve", &db, None).await.quiet());
        starts
            .register(77, "b", Some("clear"), &iso(121000), None)
            .await;
        assert_eq!(
            starts
                .registration("b", None)
                .unwrap()
                .session_start_by
                .as_deref(),
            Some("joey")
        );
        assert!(starts.quiet());
        assert!(!starts.arrived(&message("other", 11, "hello")));
        assert!(!starts.arrived(&message("joey", 10, "hello")));
        assert!(!starts.arrived(&message("joey", 11, "  /CLEAR@bot")));
        let mut system = message("joey", 11, "ok");
        system.raw["from_kind"] = json!("system");
        assert!(!starts.arrived(&system));
        assert!(starts.arrived(&message("joey", 11, "ok")));
        starts.confirmed().await;
        assert!(!starts.quiet());
    }

    #[tokio::test]
    async fn failed_mismatched_and_member_clears() {
        let db = db();
        for (pid, sid, source, elapsed, before) in [
            (77, "b", "clear", 120001, "a"),
            (77, "b", "clear", -1, "a"),
            (77, "a", "clear", 0, "a"),
            (77, "b", "resume", 10, "a"),
            (78, "b", "clear", 1, "a"),
            (77, "b", "clear", 10, "other"),
        ] {
            let starts = Starts::load("adam", &db, None).await;
            starts.request(77, "a", "joey", 100, Some("10")).await;
            starts
                .register(pid, sid, Some(source), &iso(100 + elapsed), Some(before))
                .await;
            assert!(starts
                .registration(sid, None)
                .unwrap()
                .session_start_by
                .is_none());
            assert!(!starts.quiet());
        }
        let starts = Starts::load("adam", &db, None).await;
        assert!(starts.request(77, "../", "x", 1, None).await.is_none());
        assert!(starts.request(0, "a", "x", 1, None).await.is_none());
        assert!(starts.request(77, "a", "", 1, None).await.is_none());
        let cancel = starts
            .before_person(77, "a", Some("joey"), "18", Some("10"))
            .await
            .unwrap();
        cancel.cancel().await;
        starts
            .register(77, "b", Some("clear"), &iso(now_ms()), Some("a"))
            .await;
        assert!(!starts.quiet());
        let old = starts
            .request(77, "a", "joey", 10, Some("10"))
            .await
            .unwrap();
        starts.request(77, "a", "adam", 10, None).await.unwrap();
        old.cancel().await;
        starts
            .register(77, "b", Some("clear"), &iso(12), None)
            .await;
        assert_eq!(
            starts
                .registration("b", None)
                .unwrap()
                .session_start_by
                .as_deref(),
            Some("adam")
        );
        assert!(!starts.quiet());
    }

    #[tokio::test]
    async fn late_confirmation_does_not_rearm() {
        let starts = Starts::load("adam", &db(), None).await;
        starts.before_person(77, "a", None, "18", Some("10")).await;
        starts.confirmed().await;
        assert!(starts.arrived(&message("", 11, "hello")));
        starts
            .register(77, "b", Some("clear"), &iso(now_ms()), None)
            .await;
        assert!(!starts.quiet());
        assert_eq!(
            starts
                .registration("b", None)
                .unwrap()
                .session_start_by
                .as_deref(),
            Some("tg:18")
        );
    }

    #[tokio::test]
    async fn quiet_and_resume_never_hold_a_ready_person_stream() {
        let handle = agent::spawn("adam".into(), db(), Deps { lab: true, ..Default::default() }) // [lanes-a] p7: a main is registered by its launcher outside the lab
            .await
            .unwrap();
        let mut stream = handle.stream("tg", "s".into(), None).await.unwrap();
        let hook = |name: &str, sid: &str, sub: bool| HookEvent {
            event: name.into(),
            session_id: Some(sid.into()),
            pid: Some(77),
            sub,
            reason: Some("clear".into()),
            ..Default::default()
        };
        handle.hook(hook("SessionStart", "a", false)).await;
        let starts = &handle.cmd2_controls.starts;
        starts
            .before_person(77, "a", Some("joey"), "18", Some("10"))
            .await;
        handle.hook(hook("SessionEnd", "a", true)).await;
        handle.hook(hook("SessionEnd", "different", false)).await;
        assert!(!starts.quiet());
        handle.hook(hook("SessionEnd", "a", false)).await;
        assert!(starts.quiet());
        handle.hook(hook("SessionStart", "b", false)).await;
        handle.cmd2_offers.hold_until(now_ms() + 30_000);
        handle.waiting(vec![message("other", 11, "first")]).await;
        assert!(stream.try_recv().is_err());
        let recv = || Duration::from_secs(5);
        let first = tokio::time::timeout(recv(), stream.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(first["params"]["content"], "first");
        assert!(starts.quiet());
        handle.waiting(vec![message("joey", 12, "second")]).await;
        let second = tokio::time::timeout(recv(), stream.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(second["params"]["content"], "second");
        assert!(!starts.quiet() && handle.cmd2_offers.held());
        handle.hook(hook("SessionStart", "c", false)).await;
        assert!(!handle.cmd2_offers.held());
    }
}
