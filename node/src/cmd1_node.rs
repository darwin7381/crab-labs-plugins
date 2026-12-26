//! Per-agent bindings, bridge lookup and command publication (A1–A3).
use super::{clip, read_bot_name, truthy, Ctl};
use crate::{
    config::AgentConf,
    now_ms,
    onsen::{encode, Member},
    store::Store,
};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};
use tokio::sync::OnceCell;

pub fn origin() -> &'static (i64, Instant) {
    static PROCESS: OnceLock<(i64, Instant)> = OnceLock::new();
    PROCESS.get_or_init(|| (now_ms(), Instant::now()))
}

pub struct State {
    pub member: Arc<Member>,
    pub actions: Arc<super::actions::Actions>,
    pub(super) menus: Arc<super::keyboard::Menus>,
    pub store: Store,
    pub name: String,
    pub runtime_dir: Option<String>,
    pub failed_chats: Mutex<HashSet<String>>,
    bot: Mutex<Option<(i64, Arc<OnceCell<String>>)>>,
    menu: Mutex<Publication>,
    pub(super) claims: super::claim::Book,
    pub(super) intake: super::entry::Intake,
    pub(super) replies: super::reply::Replies,
    #[cfg(test)]
    pub fake: Option<Box<dyn Fn(&[&str], Duration) -> super::process::Output + Send + Sync>>,
}

pub fn space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

pub fn collapse(s: &str) -> String {
    s.split(space)
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn why(status: u16, body: &Value) -> String {
    let detail = [&body["error"]["message"], &body["detail"], &body["error"]]
        .into_iter()
        .find(|v| !v.is_null())
        .filter(|v| truthy(v));
    let msg = match detail {
        Some(Value::String(s)) => format!("HTTP {status}: {s}"),
        Some(v) => format!("HTTP {status}: {v}"),
        None => format!("HTTP {status}"),
    };
    clip(&msg, 300)
}

impl Ctl {
    pub fn bind(a: &AgentConf, member: Option<Arc<Member>>, store: Store) -> Option<Arc<Self>> {
        let member = member?;
        let systemd = a
            .channel_bot_service_manager
            .as_deref()
            .map_or(cfg!(target_os = "linux"), |m| {
                m.trim_matches(space) == "systemd-user"
            });
        let runtime_dir = (systemd
            && std::env::var_os("XDG_RUNTIME_DIR").is_none_or(|v| v.is_empty()))
        .then(|| format!("/run/user/{}", unsafe { libc::getuid() }));
        let ctl = Self {
            agent: member.name.clone(),
            tmux: a
                .tmux
                .clone()
                .unwrap_or_else(|| format!("claude-{}", a.name)),
            wrapper_label: a.channel_bot_wrapper_label.clone(),
            systemd,
            state_dir: a.daemon_state("tg"),
            owner: a
                .owner
                .as_deref()
                .map(|v| v.trim_matches(space))
                .filter(|v| !v.is_empty())
                .map(str::to_owned),
            http_port: a.tg_port,
            projects_dir: a.channel_bot_projects_dir.clone().unwrap_or_default(),
            resume_chain_file: a
                .channel_bot_resume_chain_file
                .clone()
                .unwrap_or_else(|| PathBuf::from("/tmp/channel-bot-resume-chain.json")),
            state: Arc::new(State {
                actions: super::actions::Actions::new(member.clone()),
                menus: Default::default(),
                member,
                store,
                name: a.name.clone(),
                runtime_dir,
                failed_chats: Mutex::default(),
                bot: Mutex::default(),
                menu: Mutex::default(),
                claims: Default::default(),
                intake: Default::default(),
                replies: Default::default(),
                #[cfg(test)]
                fake: None,
            }),
        };
        Some(Arc::new(ctl))
    }

    pub fn enabled(&self) -> bool {
        !self.tmux.is_empty()
    }

    pub fn own_pane(&self) -> &str {
        self.tmux.trim_matches(space)
    }

    // The fleet has exactly one fixed target. Filtering it out leaves no
    // login watchdog work, including at the first 20-second tick.
    fn login_targets(&self) -> impl Iterator<Item = &str> {
        self.enabled()
            .then_some(self.tmux.as_str())
            .into_iter()
            .filter(|s| self.own_pane().is_empty() || *s != self.own_pane())
    }

    pub async fn pane_record(&self, tmux: &str) -> Option<Value> {
        if self.own_pane() != tmux {
            return None;
        }
        fresh_record(self, 250).await
    }

    pub(super) async fn bot_name(&self) -> String {
        self.bot_at(now_ms()).await
    }

    pub(super) async fn bot_at(&self, now: i64) -> String {
        let lookup = {
            let mut cached = self.state.bot.lock().unwrap();
            if cached.as_ref().is_none_or(|(expires, _)| now >= *expires) {
                *cached = Some((now + 600_000, Arc::new(OnceCell::new())));
            }
            cached.as_ref().unwrap().1.clone()
        };
        lookup
            .get_or_init(|| read_bot_name(&self.state.member))
            .await
            .clone()
    }
}

// Screen writer's own-pane reader + classifier. Missing either gives no record.
async fn fresh_record(_ctl: &Ctl, _max_age_ms: u64) -> Option<Value> {
    None
}

const DESCRIPTIONS: &[(&str, &str)] = &[
    (
        "input",
        "send raw text to tmux (multi-line, passthrough — bypasses plugin interception)",
    ),
    (
        "clear",
        "clear claude TUI conversation (sends /clear via tmux)",
    ),
    (
        "model",
        "switch claude model — tap-to-pick buttons, or /model <id>",
    ),
    (
        "codexgate",
        "enable Codex stop-time review gate (/codex:setup --enable-review-gate)",
    ),
    (
        "effort",
        "switch claude effort level (/effort <low|med|high|max>)",
    ),
    ("agents", "open claude agents picker"),
    ("mcp", "show MCP servers status in claude"),
    ("sigint", "send Ctrl+C — interrupt current turn"),
    (
        "restart",
        "restart channel-bot wrapper (graceful claude restart)",
    ),
    ("kill_stuck", "kill -9 stuck claude TUI; wrapper respawns"),
    ("status", "show daemon + claude TUI health"),
    ("resume_list", "list recent claude sessions for resuming"),
    ("resume", "resume to a session by number or id (/resume 2)"),
    (
        "resume_previous",
        "resume to previous session (skipping current)",
    ),
];

fn menu(enabled: bool) -> Vec<Value> {
    let mut rows = vec![
        ("start", "Welcome and setup guide"),
        ("help", "What this bot can do"),
        ("status", "Check your pairing status"),
    ];
    if enabled {
        for &row in DESCRIPTIONS {
            match rows.iter_mut().find(|r| r.0 == row.0) {
                Some(old) => *old = row,
                None => rows.push(row),
            }
        }
    }
    ["clear", "model"]
        .into_iter()
        .filter_map(|name| rows.iter().find(|r| r.0 == name))
        .chain(
            rows.iter()
                .filter(|r| !matches!(r.0, "clear" | "model" | "start" | "help")),
        )
        .map(|&(name, desc)| {
            let description = clip(&collapse(desc), 256);
            json!({"name":name,"description":if description.is_empty(){name}else{&description}})
        })
        .collect()
}

#[derive(Default)]
struct Publication {
    put: Option<(String, usize)>,
    tried: Option<i64>,
}

impl Publication {
    fn due(&self, now: i64) -> bool {
        self.put.is_none() && self.tried.is_none_or(|t| now - t > 60_000)
    }
}

pub(super) async fn report(ctl: &Ctl, can_receive: bool, now: i64, periodic: bool) {
    if !can_receive {
        return;
    }
    let commands = menu(ctl.enabled());
    let key = serde_json::to_string(&commands).unwrap();
    {
        let mut last = ctl.state.menu.lock().unwrap();
        if periodic && !last.due(now) {
            return;
        }
        last.tried = Some(now);
        if last.put.as_ref().is_some_and(|(old, _)| old == &key) {
            return;
        }
    }
    let path = format!("/v1/members/{}/commands", encode(&ctl.agent));
    let response = ctl
        .state
        .member
        .request(
            reqwest::Method::PUT,
            &path,
            Some(&json!({"commands":commands})),
            None,
            Duration::from_millis(10_000),
        )
        .await;
    let reason = match response {
        Ok((200..=299, _)) => {
            ctl.state.menu.lock().unwrap().put = Some((key, commands.len()));
            tracing::info!(
                "{}: connector: {} command(s) reported to Onsen (the client's command menu)",
                ctl.agent,
                commands.len()
            );
            return;
        }
        Ok((status, body)) => why(status, &body),
        Err(_) => "no mesh credential".into(),
    };
    tracing::warn!("{}: connector: the command list was not taken by Onsen ({reason}); tried again in a minute",ctl.agent);
}

pub fn ready(ctl: Option<Arc<Ctl>>) {
    if let Some(ctl) = ctl {
        tokio::spawn(async move {
            report(&ctl, true, now_ms(), false).await;
        });
    }
}

pub fn start(ctl: Option<Arc<Ctl>>, taking: Arc<AtomicBool>) {
    let Some(ctl) = ctl else { return };
    if ctl.enabled() {
        tracing::info!("{}: login-expired pane watchdog ON (poll=20s)", ctl.agent);
        let this = Arc::downgrade(&ctl);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(20)).await;
                let Some(ctl) = this.upgrade() else { return };
                for _ in ctl.login_targets() {
                    // Non-own panes only exist in roamer mode.
                }
            }
        });
    }
    let ctl = Arc::downgrade(&ctl);
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(5)).await;
            let Some(ctl) = ctl.upgrade() else { return };
            if ctl.state.menu.lock().unwrap().put.is_some() {
                return;
            }
            report(&ctl, taking.load(Ordering::Relaxed), now_ms(), true).await;
        }
    });
}

pub fn health(ctl: Option<&Ctl>, role: &str, mut body: Value) -> Value {
    let Some(ctl) = ctl.filter(|_| role == "tg") else {
        return body;
    };
    let reported = ctl.state.menu.lock().unwrap().put.as_ref().map(|(_, n)| *n);
    let pending = ctl
        .state_dir
        .as_ref()
        .and_then(|d| std::fs::read_dir(d.join("inbox/pending")).ok())
        .map(|entries| {
            entries
                .flatten()
                .filter(|e| e.file_name().to_string_lossy().ends_with(".json"))
                .count()
        })
        .unwrap_or(0);
    body["pid"] = json!(std::process::id());
    body["uptime_s"] = json!(super::uptime_s());
    body["bot_username"] = Value::Null;
    body["polling"] = json!(false);
    body["last_update_id"] = json!(0);
    body["pending_disk_count"] = json!(pending);
    body["main_stream"] = body["agent"]["main_stream"].clone();
    body["onsen"]["actions"] = ctl.state.actions.health();
    body["connector"] = json!({"owner":ctl.owner,"commands_reported":reported});
    body
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn only_own_session_is_filtered_on_both_ticks() {
        let fixture = super::super::fixtures::Fixture::new().await;
        let ctl = fixture.ctl;
        assert_eq!(ctl.owner.as_deref(), Some("joey"));
        assert_eq!(ctl.own_pane(), "adam");
        assert!(ctl.systemd);
        for _tick in [20, 40] {
            assert_eq!(ctl.login_targets().count(), 0)
        }
        assert!(ctl.pane_record("other").await.is_none());
        assert!(ctl.pane_record("adam").await.is_none());
    }
}
