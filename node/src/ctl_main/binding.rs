//! A29–A30. Each attempt follows one registered process and one pane.
use super::{
    pane::{Binding, Snap, SYNC_INPUT},
    screen::{self, Kind, Screen},
    *,
};
use std::{path::Path, sync::Mutex};
use tokio::sync::watch;

pub const NO_PANE: &str = "找不到唯一的主對話 tmux pane";

#[derive(Default, Clone)]
pub struct Generation {
    pub pid: u32,
    pub session: String,
    pub source: String,
    pub in_turn: bool,
    pub transcript: Option<PathBuf>,
}
#[derive(Default)]
pub struct Registration {
    pub expected: Option<String>,
    pub generation: Option<Generation>,
    /// PIDs vouched for by currently live, ready peer streams.
    pub peers: Vec<u32>,
}
#[derive(Default, Clone)]
pub struct Entry {
    pub sid: String,
    pub pid: u32,
    pub tmux: Option<String>,
    pub transcript: Option<PathBuf>,
    pub busy: bool,
}
#[derive(Clone, Debug, PartialEq)]
pub enum Lookup<T> {
    Absent,
    Unidentified,
    Found(T),
}

/// The lanes row, stream peers and arbitration are supplied by the shared registry.
pub trait Registry: Send + Sync {
    fn registration(&self) -> Registration {
        Registration::default()
    }
    fn lookup(&self, _expected: Option<&str>, _peers: &[u32], _hook: Option<&Entry>) -> Lookup<Entry> {
        Lookup::Absent
    }
}

fn registered(registry: &dyn Registry, dir: &Path) -> Lookup<Main> {
    let state = registry.registration();
    let expected = state.expected.as_deref().filter(|s| !s.is_empty());
    let generation = state.generation.as_ref();
    let hook = expected.zip(generation).and_then(|(sid, g)| {
        let file = format!("{sid}.jsonl");
        let path = g
            .transcript
            .clone()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| dir.join(&file));
        (path.file_name()?.to_str()? == file).then(|| Entry {
            sid: sid.into(),
            pid: g.pid,
            transcript: Some(path),
            ..Default::default()
        })
    });
    let lookup = registry.lookup(expected, &state.peers, hook.as_ref());
    if generation.is_some() && hook.is_none() {
        return Lookup::Unidentified;
    }
    let entry = match lookup {
        Lookup::Absent => return Lookup::Absent,
        Lookup::Unidentified => return Lookup::Unidentified,
        Lookup::Found(e) => e,
    };
    if expected.is_none() || entry.sid.is_empty() || !entry.sid.bytes().all(|b| word(b) || b == b'-') {
        return Lookup::Unidentified;
    }
    let pane = entry
        .tmux
        .and_then(|s| s.rsplit_once('%').filter(|(_, n)| digits(n)).map(|(_, n)| format!("%{n}")));
    Lookup::Found(Main {
        pid: entry.pid,
        pane,
        transcript: entry.transcript.unwrap_or_else(|| dir.join(format!("{}.jsonl", entry.sid))),
        busy: entry.busy || generation.is_some_and(|g| g.in_turn),
        sid: entry.sid,
    })
}
fn clear_applied(registry: &dyn Registry, typed: &Main) -> bool {
    let state = registry.registration();
    if state
        .generation
        .is_some_and(|g| g.pid == typed.pid && g.source == "clear" && g.session != typed.sid)
    {
        return true;
    }
    matches!(registry.lookup(None,&state.peers,None),Lookup::Found(e) if e.pid==typed.pid&&e.sid!=typed.sid)
}

pub(super) trait Io: Send + Sync {
    fn main(&self) -> Lookup<Main>;
    fn launched(&self, pid: u32) -> BoxFuture<'_, Option<String>> {
        Box::pin(super::observe::launched(pid))
    }
    fn started(&self, pid: u32) -> BoxFuture<'_, Option<i64>> {
        Box::pin(super::observe::started(pid))
    }
    fn look<'a>(&'a self, main: &'a Main) -> BoxFuture<'a, Option<Snap>>;
    fn key<'a>(&'a self, id: &'a str, keys: &'a [&'a str]) -> BoxFuture<'a, Result<(), String>>;
    fn clear_applied(&self, _: &Main) -> bool {
        false
    }
    fn now(&self) -> i64 {
        crate::now_ms()
    }
    fn sleep(&self, ms: i64) -> BoxFuture<'_, ()> {
        Box::pin(tokio::time::sleep(Duration::from_millis(ms.max(0) as u64)))
    }
}
pub(super) struct Live {
    pub binding: Binding,
    pub registry: Arc<dyn Registry>,
    pub dir: PathBuf,
}
impl Io for Live {
    fn main(&self) -> Lookup<Main> {
        registered(&*self.registry, &self.dir)
    }
    fn look<'a>(&'a self, main: &'a Main) -> BoxFuture<'a, Option<Snap>> {
        Box::pin(self.binding.look(main))
    }
    fn key<'a>(&'a self, id: &'a str, keys: &'a [&'a str]) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(self.binding.tmux.send(id, keys))
    }
    fn clear_applied(&self, m: &Main) -> bool {
        clear_applied(&*self.registry, m)
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Dismiss {
    Ok,
    Stuck,
    Synchronized,
    Gone,
    Unbound,
}
impl Dismiss {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Stuck => "stuck",
            Self::Synchronized => "synchronized",
            Self::Gone => "gone",
            Self::Unbound => "unbound",
        }
    }
}

type Closing = Result<Dismiss, String>;
#[derive(Default)]
struct Stop {
    stopped: Option<String>,
    closing: Option<(String, watch::Receiver<Option<Closing>>)>,
}
pub struct Controls {
    pub(super) io: Arc<dyn Io>,
    stop: Mutex<Stop>,
}
#[derive(Debug)]
pub(super) struct Pane {
    pub id: String,
    pub text: String,
    pub screen: Screen,
}
impl std::ops::Deref for Pane {
    type Target = Screen;
    fn deref(&self) -> &Screen {
        &self.screen
    }
}
#[derive(Debug)]
pub(super) struct Bound {
    pub main: Main,
    pub pane: Pane,
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum State {
    Absent,
    Unidentified,
    Changed,
}
#[derive(Debug)]
pub(super) struct Failure {
    pub reason: &'static str,
    pub state: State,
}
pub(super) struct Capture {
    controls: Arc<Controls>,
    current: Main,
    followed: bool,
    bound: bool,
    pane: Option<String>,
}
impl Capture {
    pub async fn read(&mut self, until: i64, follow: bool) -> Result<Bound, Failure> {
        use State::*;
        loop {
            let io = &self.controls.io;
            let snap = io.look(&self.current).await;
            let now = match io.main() {
                Lookup::Found(m) => m,
                Lookup::Unidentified => {
                    return Err(Failure {
                        reason: "主對話已離線",
                        state: Unidentified,
                    })
                }
                Lookup::Absent => {
                    return Err(Failure {
                        reason: "主對話已離線",
                        state: Absent,
                    })
                }
            };
            let id = snap.as_ref().and_then(|s| s.pane_id.as_ref());
            if self.pane.is_none() {
                self.pane = id.cloned();
            }
            let moved = now.pane.as_ref().zip(self.pane.as_ref()).is_some_and(|(a, b)| a != b);
            if now.pid != self.current.pid {
                return Err(Failure {
                    reason: "主對話已重開",
                    state: if !self.bound && !self.followed && !moved {
                        Absent
                    } else {
                        Changed
                    },
                });
            }
            if moved || id.is_some() && id != self.pane.as_ref() {
                return Err(Failure {
                    reason: "主對話換成另一個 tmux pane",
                    state: Changed,
                });
            }
            if now.sid == self.current.sid && now.transcript == self.current.transcript {
                let shell = id.is_some() && snap.as_ref().is_some_and(|s| !screen::claude(&s.cmd));
                if let Some(pane) = self.controls.screen(snap, &now) {
                    self.bound = true;
                    return Ok(Bound { main: now, pane });
                }
                return Err(Failure {
                    reason: NO_PANE,
                    state: if self.followed {
                        Changed
                    } else if shell {
                        Absent
                    } else {
                        Unidentified
                    },
                });
            }
            if !follow || self.pane.is_none() || io.now() >= until {
                return Err(Failure {
                    reason: "無法確認主對話換過 session 後的畫面",
                    state: Changed,
                });
            }
            self.current = now;
            self.followed = true;
        }
    }
}
impl Controls {
    pub(super) fn new(io: Arc<dyn Io>) -> Arc<Self> {
        Arc::new(Self {
            io,
            stop: Mutex::default(),
        })
    }
    fn screen(&self, snap: Option<Snap>, main: &Main) -> Option<Pane> {
        let snap = snap.filter(|s| screen::claude(&s.cmd))?;
        let id = snap.pane_id.clone().filter(|p| !p.is_empty())?;
        let screen = screen::classify(&snap, main.busy);
        let mut stop = self.stop.lock().unwrap();
        if screen.kind != Kind::Limit && stop.stopped.as_ref() == Some(&id) {
            stop.stopped = None;
        }
        Some(Pane {
            screen,
            id,
            text: snap.text,
        })
    }
    pub(super) async fn pane(&self, main: &Main) -> Option<Pane> {
        let snap = self.io.look(main).await;
        let Lookup::Found(now) = self.io.main() else {
            return None;
        };
        if main.pid != now.pid || main.sid != now.sid || main.transcript != now.transcript {
            return None;
        }
        self.screen(snap, &now)
    }
    pub(super) async fn first(
        self: &Arc<Self>,
        until: i64,
        follow: bool,
        busy: &mut bool,
    ) -> Result<(Bound, Capture), Failure> {
        let main = match self.io.main() {
            Lookup::Absent => {
                return Err(Failure {
                    reason: NO_PANE,
                    state: State::Absent,
                })
            }
            Lookup::Unidentified => {
                return Err(Failure {
                    reason: NO_PANE,
                    state: State::Unidentified,
                })
            }
            Lookup::Found(main) => main,
        };
        *busy |= main.busy;
        let mut capture = Capture {
            controls: self.clone(),
            pane: main.pane.clone(),
            current: main,
            followed: false,
            bound: false,
        };
        let bound = capture.read(until, follow).await?;
        Ok((bound, capture))
    }
    pub(super) async fn choose(
        &self,
        main: &Main,
        id: &str,
        allowed: impl Fn(&Pane) -> bool + Sync,
    ) -> Result<bool, String> {
        let step = || async { self.pane(main).await.filter(|p| p.id == id && allowed(p)) };
        let Some(mut live) = step().await else { return Ok(false) };
        let Some(cursor) = live.options.iter().position(|o| o.cursor) else {
            return Ok(false);
        };
        let choice = live.choice;
        for n in 1..=choice.abs_diff(cursor) {
            let (key, expected) = if choice < cursor {
                ("Up", cursor - n)
            } else {
                ("Down", cursor + n)
            };
            self.io.key(id, &[key]).await?;
            self.io.sleep(100).await;
            let Some(next) = step().await else { return Ok(false) };
            if next.options.iter().position(|o| o.cursor) != Some(expected) {
                return Ok(false);
            }
            live = next;
        }
        if !live.options.get(live.choice).is_some_and(|o| o.cursor) {
            return Ok(false);
        }
        self.io.key(id, &["Enter"]).await?;
        Ok(true)
    }
    async fn close(&self, main: &Main, id: &str) -> Closing {
        if self.choose(main, id, |p| p.kind == Kind::Limit).await? {
            self.stop.lock().unwrap().stopped = Some(id.into());
        }
        for _ in 0..6 {
            self.io.sleep(400).await;
            if let Some(p) = self.pane(main).await {
                if p.kind == Kind::Synchronized {
                    return Ok(Dismiss::Synchronized);
                }
                if p.kind != Kind::Limit {
                    return Ok(Dismiss::Ok);
                }
            }
        }
        Ok(Dismiss::Stuck)
    }
    pub(super) async fn stop_limit(self: &Arc<Self>, main: &Main, id: &str) -> Closing {
        let mut rx = {
            let mut stop = self.stop.lock().unwrap();
            if let Some((_, rx)) = stop.closing.as_ref().filter(|(p, _)| p == id) {
                rx.clone()
            } else if stop.stopped.as_deref() == Some(id) {
                return Ok(Dismiss::Stuck);
            } else {
                let (tx, rx) = watch::channel(None);
                stop.closing = Some((id.into(), rx.clone()));
                let (controls, main, id) = (self.clone(), main.clone(), id.to_owned());
                tokio::spawn(async move {
                    let result = controls.close(&main, &id).await;
                    let mut stop = controls.stop.lock().unwrap();
                    if stop.closing.as_ref().is_some_and(|(p, _)| p == &id) {
                        stop.closing = None;
                    }
                    tx.send_replace(Some(result));
                });
                rx
            }
        };
        let done = rx.wait_for(Option::is_some).await.map_err(|_| NO_PANE.to_string())?;
        done.clone().unwrap()
    }
    pub async fn dismiss_limit(self: &Arc<Self>) -> Closing {
        let Lookup::Found(main) = self.io.main() else {
            return Ok(Dismiss::Unbound);
        };
        let Some(p) = self.pane(&main).await else {
            return Ok(Dismiss::Unbound);
        };
        match p.kind {
            Kind::Synchronized => Ok(Dismiss::Synchronized),
            Kind::Limit => match self.stop_limit(&main, &p.id).await {
                Err(e) if e == SYNC_INPUT => Ok(Dismiss::Synchronized),
                v => v,
            },
            Kind::Idle | Kind::Busy => Ok(Dismiss::Gone),
            _ => Ok(Dismiss::Stuck),
        }
    }
}

pub trait MenuOfficer: Send + Sync {
    fn handles(&self, _: &str) -> bool {
        false
    }
    fn startup(&self, _: &str) {}
    fn rearm<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Result<(String, Vec<String>), String>> {
        Box::pin(async { Err("unbound".into()) })
    }
}
pub fn rearm(officer: Arc<dyn MenuOfficer>, tmux: String) {
    if !officer.handles(&tmux) {
        officer.startup(&tmux);
        return;
    }
    tokio::spawn(async move {
        match officer.rearm(&tmux).await {
            Ok((result, options)) => {
                let suffix = if options.is_empty() {
                    String::new()
                } else {
                    format!(" ({})", options.join(" | "))
                };
                let line = format!("lanes: the main's menu re-armed through the duty officer: {result}{suffix}");
                if matches!(result.as_str(), "resent" | "asked" | "open") {
                    tracing::info!("{line}")
                } else {
                    tracing::warn!("{line}")
                }
            }
            Err(e) => tracing::warn!("lanes: the duty officer's re-arm failed: {e}"),
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Fixed(Vec<u32>, Option<PathBuf>);
    impl Registry for Fixed {
        fn registration(&self) -> Registration {
            Registration {
                expected: Some("a".into()),
                peers: self.0.clone(),
                generation: Some(Generation {
                    pid: 1,
                    in_turn: true,
                    transcript: self.1.clone(),
                    ..Default::default()
                }),
            }
        }
        fn lookup(&self, _: Option<&str>, peers: &[u32], hook: Option<&Entry>) -> Lookup<Entry> {
            if peers != [1] {
                return Lookup::Unidentified;
            }
            let Some(e) = hook else { return Lookup::Absent };
            Lookup::Found(Entry {
                tmux: Some("main:0.%7".into()),
                ..e.clone()
            })
        }
    }
    #[test]
    fn only_compatible_generation_and_identified_registry_bind() {
        let dir = Path::new("project");
        for peers in [vec![], vec![1, 2]] {
            assert_eq!(registered(&Fixed(peers, None), dir), Lookup::Unidentified);
        }
        assert_eq!(registered(&Fixed(vec![1], Some("b.jsonl".into())), dir), Lookup::Unidentified);
        let Lookup::Found(m) = registered(&Fixed(vec![1], None), dir) else {
            panic!()
        };
        assert!(m.busy);
        assert_eq!(m.transcript, dir.join("a.jsonl"));
        assert_eq!(m.pane.as_deref(), Some("%7"));
    }
}
