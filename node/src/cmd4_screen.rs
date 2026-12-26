//! A67. One watcher per TG agent. It observes the officer's panes as well,
//! including when it cannot itself offer a menu there.
use super::{
    picker::{self, Picker, Surface},
    renew::send_signal,
    text::*,
    Absent,
};
use crate::{config::AgentConf, onsen::iso};
use futures_util::future::BoxFuture;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::Write,
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, UNIX_EPOCH},
};
use tokio::{
    task::JoinSet,
    time::{interval_at, Instant, MissedTickBehavior},
};

#[path = "cmd4_actions.rs"]
pub mod actions;
use actions::Actions;
#[path = "cmd4_drive.rs"]
pub mod drive;

#[cfg(test)]
#[path = "cmd4_screen_tests.rs"]
mod tests;

const POLL_MS: u64 = 8_000;
const FAST_MS: u64 = 2_000;
const OWNER_INTERVAL: u64 = 30_000;
const OWNER_FRESH: i64 = 120_000;

pub struct Target {
    pub tmux: String,
    pub label: String,
}

/// The shared pane reader returns None on a failed look. Keys for a person's
/// explicit press go to tmux directly. A wall probe always uses dismiss_limit.
pub trait ScreenHost: Send + Sync {
    fn now(&self) -> i64 {
        crate::now_ms()
    }
    fn targets(&self, tmux: &str) -> Result<Vec<Target>, ()> {
        if tmux.is_empty() {
            return Ok(vec![]);
        }
        Ok(vec![Target {
            tmux: tmux.into(),
            label: "channel-bot".into(),
        }])
    }
    fn capture<'a>(&'a self, _tmux: &'a str, _max_age_ms: u64) -> BoxFuture<'a, Option<String>> {
        Box::pin(async { None })
    }
    fn key<'a>(&'a self, tmux: &'a str, name: &'static str) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            let _ = crate::commands::exec(&["tmux", "send-keys", "-t", tmux, name], Duration::from_millis(8000)).await;
        })
    }
    fn sleep(&self, ms: u64) -> BoxFuture<'_, ()> {
        Box::pin(tokio::time::sleep(Duration::from_millis(ms)))
    }
    fn officer_handles(&self, _tmux: &str) -> bool {
        false
    }
    fn officer_rearm(&self, _tmux: &str) {}
    fn main_generation(&self) -> Result<Option<Value>, ()> {
        Ok(None)
    }
    fn dismiss_limit(&self) -> BoxFuture<'_, Result<Dismiss, ()>> {
        Box::pin(async { Ok(Dismiss::Stuck) })
    }
    fn actions(&self) -> &dyn Actions {
        &Absent
    }
}
impl ScreenHost for Absent {}

#[derive(Default)]
struct Pane {
    surfaced: bool,
    sent: HashSet<String>,
    forced: bool,
    deferred: Option<String>,
    look: Option<actions::Look>,
    ask: Option<actions::Ask>,
}
impl Pane {
    fn rearm(&mut self) {
        self.surfaced = false;
        self.forced = true;
    }
    fn surface(&mut self, target: &Target, pk: Option<Picker>, owner: impl FnOnce(&Picker) -> bool) -> Option<Surface> {
        let tmux = &target.tmux;
        let Some(pk) = pk else {
            if self.deferred.take().is_some() {
                tracing::info!("startup picker cleared on pane {tmux} (its owner dealt with it)");
            } else if self.surfaced {
                self.surfaced = false;
                tracing::info!("startup picker cleared on pane {tmux}");
            }
            return None;
        };
        if self.surfaced {
            return None;
        }
        if !self.forced && owner(&pk) {
            if self.deferred.as_ref() != Some(&pk.key) {
                self.deferred = Some(pk.key.clone());
                tracing::info!(
                    "{} — the lanes main-wall probe owns it now; not sent to TG from here",
                    pk.describe(tmux)
                );
            }
            return None;
        }
        self.deferred = None;
        self.surfaced = true;
        let generic = pk.key.starts_with("generic-");
        if generic && self.sent.contains(&pk.key) && !self.forced {
            tracing::info!("{} — already sent to TG once on this pane; not sent again", pk.describe(tmux));
            return None;
        }
        self.forced = false;
        if generic {
            self.sent.insert(pk.key.clone());
            if self.sent.len() > 200 {
                self.sent.clear()
            }
        }
        tracing::warn!("{} — surfacing to TG", pk.describe(tmux));
        Some(pk.surface(tmux, &target.label))
    }
}

pub struct Screen {
    host: Arc<dyn ScreenHost>,
    tmux: String,
    own: String,
    agent: String,
    owner: Option<String>,
    logos: String,
    poll_ms: u64,
    fast_ms: u64,
    permission_grace: u64,
    panes: Mutex<HashMap<String, Pane>>,
}

fn interval_ms(setting: &Value, default: u64) -> u64 {
    let n = num(setting);
    if n == 0. || n.is_nan() {
        default
    } else {
        (n as u64).max(1)
    }
}

impl Screen {
    pub fn new(conf: &AgentConf, host: Arc<dyn ScreenHost>) -> Arc<Self> {
        let tmux = conf.tmux.clone().unwrap_or_else(|| format!("claude-{}", conf.name));
        let s = &super::settings(conf); // [cmd] AgentConf's own keys
        let poll_ms = interval_ms(&s.startup_picker_poll_ms, POLL_MS);
        let fast_ms = interval_ms(&s.startup_picker_fast_ms, FAST_MS).min(poll_ms);
        Arc::new(Self {
            host,
            own: trim(&tmux).into(),
            tmux,
            agent: super::agent_name(conf),
            owner: conf.owner.as_deref().map(trim).filter(|s| !s.is_empty()).map(str::to_owned),
            logos: s.genesis_logos_url.clone().unwrap_or_default(),
            poll_ms,
            fast_ms,
            permission_grace: interval_ms(&s.onsen_picker_perm_grace_ms, 2000),
            panes: Mutex::default(),
        })
    }
    pub fn rearm(&self, tmux: &str) {
        self.panes.lock().unwrap().entry(tmux.into()).or_default().rearm()
    }

    /// Run from a cancellable TG startup task. Dropping this future stops
    /// polling and retires only a heartbeat still owned by this process.
    pub async fn watch(self: Arc<Self>, home: &Path) {
        if self.tmux.is_empty() {
            return;
        }
        let owner = MenuOwner::new(home, &self.tmux, &self.agent);
        let mut last = self.host.now();
        owner.write(last);
        let period = |ms| {
            let d = Duration::from_millis(ms);
            let mut clock = interval_at(Instant::now() + d, d);
            clock.set_missed_tick_behavior(MissedTickBehavior::Skip);
            clock
        };
        let mut beat = period(OWNER_INTERVAL);
        let mut ticks = period(self.fast_ms);
        let mut running = JoinSet::new();
        tracing::info!(
            "startup-picker interceptor ON (poll={}s; {}s for a pane with an open Onsen Action)",
            self.poll_ms as f64 / 1000.,
            self.fast_ms as f64 / 1000.
        );
        loop {
            tokio::select! {
                _=beat.tick()=>owner.write(self.host.now()),
                _=ticks.tick()=>{
                    while running.try_join_next().is_some(){}
                    if !running.is_empty(){continue}
                    let Some(only)=self.poll_targets(&mut last) else {continue};
                    let screen=self.clone();
                    running.spawn(async move {screen.tick(only).await;});
                }
            }
        }
    }

    fn poll_targets(&self, last: &mut i64) -> Option<Option<HashSet<String>>> {
        let now = self.host.now();
        if (now - *last) as f64 >= self.poll_ms as f64 - self.fast_ms as f64 / 2.0 {
            *last = now;
            return Some(None);
        }
        let hot = self.hot_panes();
        (!hot.is_empty()).then_some(Some(hot))
    }

    async fn tick(self: &Arc<Self>, only: Option<HashSet<String>>) {
        let Ok(targets) = self.host.targets(&self.tmux) else { return };
        for target in targets {
            if only.as_ref().is_some_and(|s| !s.contains(&target.tmux)) {
                continue;
            }
            let skipped = self.host.officer_handles(&target.tmux);
            let at = self.host.now();
            let Some(pane) = self
                .host
                .capture(&target.tmux, if target.tmux == self.own { 1000 } else { 0 })
                .await
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let pk = picker::detect(&pane);
            self.observe(&target.tmux, pk.as_ref(), at);
            if skipped {
                continue;
            }
            let spec = self
                .panes
                .lock()
                .unwrap()
                .entry(target.tmux.clone())
                .or_default()
                .surface(&target, pk, |p| {
                    if target.tmux != self.tmux {
                        return false;
                    }
                    match self.host.main_generation() {
                        Ok(Some(g)) => main_menu_owned(&g, &p.options),
                        Ok(None) => false,
                        Err(()) => {
                            tracing::warn!("startup picker owner check failed; the watchdog sends it");
                            false
                        }
                    }
                });
            if let Some(spec) = spec {
                self.ask(spec)
            }
        }
    }

    pub async fn inspect_main_menu(&self, drive: bool, why: &str) -> Option<MenuResult> {
        if self.tmux.is_empty() {
            return None;
        }
        let Some(pane) = self.host.capture(&self.tmux, 250).await else {
            tracing::warn!("lanes: main pane not readable ({why}): the main's pane could not be read");
            return None;
        };
        let pk = picker::detect(&pane)?;
        tracing::warn!(
            "lanes: the main is parked on a menu '{}' ({why}): {}",
            pk.key,
            picker::numbered(&pk.options).join(" | ")
        );
        let chose = if drive && limit(&pane) { pick_wait(&pk.options) } else { None };
        let result = if chose.is_some() {
            Some(self.host.dismiss_limit().await.unwrap_or_else(|_| {
                tracing::warn!("lanes: driving the main's menu failed");
                Dismiss::Error
            }))
        } else {
            None
        };
        let resurfaced = !matches!(result, Some(Dismiss::Ok | Dismiss::Gone));
        if resurfaced {
            if self.host.officer_handles(&self.tmux) {
                self.host.officer_rearm(&self.tmux)
            } else {
                self.rearm(&self.tmux)
            }
        }
        super::logos(
            &self.logos,
            &self.agent,
            "lane.main_menu",
            json!({"why":why,"key":pk.key,"options":pk.options,
            "chose":chose.map(|i|json!({"idx":i,"label":pk.options[i]})),"result":result.map(Dismiss::name),"resurfaced":resurfaced}),
        );
        Some(MenuResult {
            key: pk.key,
            options: pk.options,
            chose,
            result,
            resurfaced,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Dismiss {
    Ok,
    Gone,
    Stuck,
    Unbound,
    Synchronized,
    Error,
}
impl Dismiss {
    fn name(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Gone => "gone",
            Self::Stuck => "stuck",
            Self::Unbound => "unbound",
            Self::Synchronized => "synchronized",
            Self::Error => "error",
        }
    }
}
pub struct MenuResult {
    pub key: String,
    pub options: Vec<String>,
    pub chose: Option<usize>,
    pub result: Option<Dismiss>,
    pub resurfaced: bool,
}

fn limit(s: &str) -> bool {
    let s = s.to_ascii_lowercase();
    ["limit", "usage", "reset"].iter().any(|w| s.contains(w))
}
pub fn main_menu_owned(g: &Value, options: &[String]) -> bool {
    !g.is_null()
        && g["state"] != "gone"
        && (truth(&g["wall_since"]) || (g["state"] == "in_turn" && options.iter().any(|s| limit(s))))
}
pub fn pick_wait(options: &[String]) -> Option<usize> {
    options.iter().position(|label| {
        let s = label.to_ascii_lowercase();
        let any = |words: &[&str]| words.iter().any(|w| s.contains(w));
        if !any(&["stop and wait", "wait here", "wait for"]) && !picker::starts_word(&s, "wait") {
            return false;
        }
        if any(&[
            "continue automatically",
            "resume automatically",
            "keep going",
            "upgrade",
            "extra usage",
            "switch",
            "request more",
            "add funds",
            "purchase",
            "billing",
            "payment",
            "credit",
            "$",
            "€",
            "£",
            "¥",
            "opus",
            "sonnet",
            "haiku",
            "fable",
            "don’t continue",
            "don't continue",
            "dont continue",
            "do not continue",
            "never",
            "exit",
            "quit",
            "trust",
            "delete",
            "remove",
        ]) {
            return false;
        }
        !s.split(|c| !picker::word(c))
            .any(|w| matches!(w, "continue" | "buy" | "pay" | "plan" | "model"))
    })
}

pub fn menu_owner_file(home: &Path, tmux: &str) -> PathBuf {
    home.join(".claude/lanes/menu-owner")
        .join(format!("{}.json", safe_file(tmux)))
}
struct MenuOwner {
    path: PathBuf,
    agent: String,
    tmux: String,
}
fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}
impl MenuOwner {
    fn new(home: &Path, tmux: &str, agent: &str) -> Self {
        Self {
            path: menu_owner_file(home, tmux),
            agent: agent.into(),
            tmux: tmux.into(),
        }
    }
    fn write(&self, now: i64) {
        let pid = std::process::id();
        let path = &self.path;
        let tmp = path.with_extension(format!("json.{pid}.tmp"));
        let row = json!({"owner":"lanes-wall","menus":["usage-limit"],"agent":self.agent,"tmux":self.tmux,"pid":pid,"at":iso(now)});
        let write = || -> std::io::Result<()> {
            fs::create_dir_all(path.parent().unwrap())?;
            let mut f = fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .mode(0o644)
                .open(&tmp)?;
            f.write_all(serde_json::to_string_pretty(&row)?.as_bytes())?;
            fs::rename(&tmp, path)
        };
        if let Err(e) = write() {
            tracing::warn!("lanes: menu owner file {}: {e}", path.display())
        }
    }
}
impl Drop for MenuOwner {
    fn drop(&mut self) {
        if read_json(&self.path).is_some_and(|v| v["pid"] == std::process::id()) {
            let _ = fs::remove_file(&self.path);
        }
    }
}
pub fn menu_owner_of(home: &Path, tmux: &str, now: i64) -> Option<String> {
    let path = menu_owner_file(home, tmux);
    let row = read_json(&path)?;
    let pid = num(&row["pid"]) as i32;
    let modified = fs::metadata(path)
        .ok()?
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis() as i64;
    if pid <= 0 || now - modified > OWNER_FRESH {
        return None;
    }
    if send_signal(pid, 0).is_err_and(|e| e.raw_os_error() != Some(libc::EPERM)) {
        return None;
    }
    Some(or(&row["owner"], "lanes-wall"))
}
