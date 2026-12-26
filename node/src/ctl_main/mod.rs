//! Per-agent controls for the fixed main TUI (area-commands A25–A49).
#![allow(dead_code)] // Entry points used by the command, registration and picker branches at integration.

pub(crate) mod binding;
mod command;
mod document;
mod execute;
pub(crate) mod job;
mod lines;
pub(crate) mod model;
pub(crate) mod observe;
pub(crate) mod pane;
pub(crate) mod picker;
mod proof;
mod scope;
mod screen;
#[cfg(test)]
mod tests;
mod transcript;

use crate::{config::AgentConf, store::Store};
use binding::{Controls, Io, Lookup};
use futures_util::future::BoxFuture;
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use transcript::Transcript;

#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct Main {
    pub sid: String,
    pub pid: u32,
    pub transcript: PathBuf,
    pub pane: Option<String>,
    pub busy: bool,
}

fn digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

fn word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn after_space(s: &str) -> Option<&str> {
    s.starts_with(char::is_whitespace).then(|| s.trim_start())
}

fn last<T>(rows: &[T], n: usize) -> &[T] {
    &rows[rows.len().saturating_sub(n)..]
}

/// Integration surface for the shared writer (p10), CLI history (c2) and
/// background children (s1). Each adapter is bound to one agent.
pub trait Services: binding::Registry {
    fn replace(&self, _path: &Path, _pretty: &str, _previous: Option<&str>) -> Result<bool, String> {
        Err("atomic JSON writer unavailable".into())
    }
    fn current_cli(&self, _dir: &Path) -> Option<String> {
        None
    }
    fn tail(&self, _path: &Path, _lines: usize, _bytes: usize) -> Vec<Value> {
        vec![]
    }
    fn children(&self, _dir: &Path, _sid: &str, _own: bool) -> Vec<(String, Option<String>)> {
        vec![]
    }
}

fn truthy(v: &Value) -> bool {
    !v.is_null() && v != false && v.as_f64() != Some(0.0) && v != ""
}

fn timestamp(r: &Value) -> Option<i64> {
    let s = r["timestamp"].as_str()?.trim();
    // CLI records are ISO instants. Reject malformed fields before calling
    // the node's byte-indexed converter, which expects a well-formed offset.
    if !s.is_ascii() || s.len() < 19 || s.as_bytes()[13] != b':' || s.as_bytes()[16] != b':' {
        return None;
    }
    let n = |a, b| s.get(a..b)?.parse::<u8>().ok();
    let (month, day, hour, minute, second) = (n(5, 7)?, n(8, 10)?, n(11, 13)?, n(14, 16)?, n(17, 19)?);
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 24 || minute > 59 || second > 59 {
        return None;
    }
    let mut zone = &s[19..];
    if let Some(rest) = zone.strip_prefix('.') {
        zone = rest.trim_start_matches(|c: char| c.is_ascii_digit());
        if rest.len() == zone.len() {
            return None;
        }
    }
    if !zone.is_empty() && !zone.eq_ignore_ascii_case("Z") {
        let offset = zone.strip_prefix(['+', '-'])?;
        let (h, m) = if offset.len() == 4 {
            offset.split_at(2)
        } else {
            offset.split_once(':')?
        };
        if h.len() != 2 || m.len() != 2 || !digits(h) || !digits(m) || h > "23" || m > "59" {
            return None;
        }
        if offset.len() == 4 {
            let i = s.len() - 2;
            return crate::render::parse_iso(&format!("{}:{}", &s[..i], &s[i..]));
        }
    }
    if hour == 24 && (minute != 0 || second != 0) {
        return None;
    }
    if s.ends_with('z') || s.as_bytes()[10] == b't' {
        return crate::render::parse_iso(&s.to_ascii_uppercase());
    }
    crate::render::parse_iso(s)
}

/// Replaced with an agent's shared services at the connector seat.
pub struct Unconnected;
impl binding::Registry for Unconnected {}
impl Services for Unconnected {}

#[derive(Clone)]
struct Settings {
    agent: String,
    tmux: String,
    workspace: PathBuf,
    home: PathBuf,
    state_dir: Option<PathBuf>,
    projects: Option<PathBuf>,
    own_projects: PathBuf,
    model_path: PathBuf,
    session_scope: bool,
    choices: Option<String>,
    idle_ms: i64,
    poll_ms: i64,
    verify_ms: i64,
    retry_ms: i64,
    tries: usize,
}
impl Settings {
    fn new(a: &AgentConf, home: PathBuf) -> Option<Self> {
        let workspace = a.workspace.clone()?;
        let slug: String = workspace
            .to_string_lossy()
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
            .collect();
        let own_projects = home.join(".claude/projects").join(slug);
        let projects = a.channel_bot_projects_dir.clone().filter(|p| !p.as_os_str().is_empty());
        let model_path = a
            .claude_config_dir
            .clone()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| home.join(".claude"))
            .join("settings.json");
        let session_scope = !a
            .channel_bot_model_scope
            .as_deref()
            .is_some_and(|s| s.trim().eq_ignore_ascii_case("global"));
        let wait = a
            .channel_bot_control_wait_ms
            .and_then(|n| i64::try_from(n).ok())
            .filter(|&n| n > 0);
        Some(Self {
            agent: a.name.clone(),
            tmux: a.tmux.clone().unwrap_or_else(|| format!("claude-{}", a.name)),
            workspace,
            state_dir: a.daemon_state("tg"),
            home,
            projects,
            own_projects,
            model_path,
            session_scope,
            choices: a.channel_bot_model_choices.clone(),
            idle_ms: wait.unwrap_or(600_000),
            poll_ms: wait.map_or(1000, |n| (n / 10).clamp(20, 1000)),
            verify_ms: 45_000,
            retry_ms: 2000,
            tries: 3,
        })
    }
    fn home_settings(&self) -> PathBuf {
        self.home.join(".claude/settings.json")
    }
}
pub struct Controller {
    settings: Settings,
    pub controls: Arc<Controls>,
    services: Arc<dyn Services>,
    store: Store,
    transcript: Arc<Mutex<Transcript>>,
    evidence: tokio::sync::Mutex<observe::Evidence>,
    polling: tokio::sync::Mutex<()>,
    submitted: Mutex<Option<String>>,
    tail: Mutex<Option<job::Tail>>,
}
pub fn origin() -> i64 {
    static ORIGIN: std::sync::OnceLock<i64> = std::sync::OnceLock::new();
    *ORIGIN.get_or_init(crate::now_ms)
}
impl Controller {
    pub fn start(a: &AgentConf, store: Store, services: Arc<dyn Services>) -> Option<Arc<Self>> {
        let settings = Settings::new(a, std::env::var_os("HOME")?.into())?;
        let io = binding::Live {
            binding: pane::Binding::new(settings.tmux.clone(), pane::Tmux::default()),
            registry: services.clone(),
            dir: settings.projects.clone().unwrap_or_else(|| settings.own_projects.clone()),
        };
        let poll = !settings.tmux.is_empty() || settings.workspace.join(".cc-agent.json").exists();
        let ctl = Self::new(settings, store, services, Arc::new(io), origin());
        if poll {
            ctl.start_poll();
        }
        Some(ctl)
    }
    fn new(settings: Settings, store: Store, services: Arc<dyn Services>, io: Arc<dyn Io>, origin: i64) -> Arc<Self> {
        let main = io.main();
        let path = if let Lookup::Found(m) = &main {
            Some(m.transcript.as_path())
        } else {
            None
        };
        let transcript = Transcript::new(
            settings.workspace.join(".cc-agent.json"),
            settings.tmux.clone(),
            services.clone(),
            path,
            origin,
        );
        Arc::new(Self {
            settings,
            controls: Controls::new(io),
            services,
            store,
            transcript: Arc::new(Mutex::new(transcript)),
            evidence: Default::default(),
            polling: Default::default(),
            submitted: Mutex::default(),
            tail: Mutex::default(),
        })
    }
    fn io(&self) -> &dyn Io {
        &*self.controls.io
    }
    async fn trans<T: Send + 'static>(&self, f: impl FnOnce(&mut Transcript) -> T + Send + 'static) -> T {
        let transcript = self.transcript.clone();
        tokio::task::spawn_blocking(move || f(&mut transcript.lock().unwrap()))
            .await
            .expect("transcript reader")
    }
    async fn read(&self, path: &Path, history: bool) -> Option<transcript::Change> {
        let path = path.to_owned();
        self.trans(move |t| t.read(&path, history)).await
    }
    pub async fn current(&self, history: bool) -> Option<model::Selection> {
        let Lookup::Found(m) = self.io().main() else { return None };
        self.controls.pane(&m).await?;
        Some(self.read(&m.transcript, history).await?.model)
    }
}
