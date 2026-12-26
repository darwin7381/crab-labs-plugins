//! Per-agent runtime. Actor hooks enqueue small messages only. All disk,
//! process and HTTP work runs outside the delivery actor.
use super::{
    diagnostics::{redact_regions, Logs, Request, Response, Settlement},
    facts::{call_state_on, CallFacts},
    judge::{key, Live, QuestionFile},
    pane::{PaneLook, PaneReader},
    program,
    reader::{Ask, Reader, Selection},
    registry::{transcript_dir, NoRegistry, Registry, RegistrySource, SharedCli},
    settings::{Manifests, SecretSource, Unavailable},
    tap::Tap,
    util::*,
    view,
};
use crate::{
    agent::{Handle, HookEvent},
    config::AgentConf,
    now_ms,
};
use futures_util::FutureExt;
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::Duration,
};
use tokio::sync::{mpsc, watch};

fn random() -> f64 {
    u32::from_str_radix(&crate::onsen::hex(4), 16).unwrap_or(0) as f64 / 4294967296.
}
fn delay(ms: u64) -> Duration {
    Duration::from_millis(ms)
}

#[derive(Default, Clone)]
pub struct Hub(Arc<OnceLock<Arc<Runtime>>>);
enum Signal {
    Hook(HookEvent, Option<i64>, i64),
    Peer(String, i32),
    Kick,
}
impl Hub {
    pub fn start(&self, a: &AgentConf, handle: &Handle, manifests: Arc<Manifests>) {
        let home = PathBuf::from(std::env::var_os("HOME").unwrap_or_default());
        let Some(ws) = a
            .workspace
            .clone()
            .or_else(|| a.tg_state_dir.as_ref()?.parent().map(Path::to_owned))
        else {
            return;
        };
        self.0.get_or_init(|| {
            let (tx, rx) = mpsc::unbounded_channel();
            let rt = Runtime::new(a.clone(), &home, &ws, tx, Arc::new(Unavailable));
            rt.start(
                rx,
                handle.status.clone(),
                manifests,
                Box::new(NoRegistry),
                home,
            );
            rt
        });
    }
    pub fn get(&self) -> Option<&Arc<Runtime>> {
        self.0.get()
    }
    pub fn main_event(&self, ev: &HookEvent, pid: Option<i64>) {
        if let Some(rt) = self.get() {
            let b = HookEvent {
                event: ev.event.clone(),
                hook_event_name: ev.hook_event_name.clone(),
                pid: ev.pid,
                phase: ev.phase.clone(),
                sub: ev.sub || ev.agent_id.is_some(),
                tool_name: ev.tool_name.clone(),
                tool_timeout_ms: ev.tool_timeout_ms.clone(),
                interrupted: ev.interrupted,
                ..Default::default()
            };
            let _ = rt.tx.send(Signal::Hook(b, pid, now_ms()));
        }
    }
    pub fn note_peer(&self, sid: &str, pid: i64) {
        if let Some(rt) = self
            .get()
            .filter(|r| r.conf.onsen_peer_lookup.as_deref() != Some("0"))
        {
            if !sid.starts_with("inbox:") {
                let _ = rt.tx.send(Signal::Peer(
                    sid.split_once(':').map_or(sid, |(_, s)| s).into(),
                    pid as i32,
                ));
            }
        }
    }
    pub fn snapshot(&self, v: &mut Value) {
        if let Some(rt) = self.get() {
            if let Ok(s) = rt.inner.try_lock() {
                if rt.pane.is_some() {
                    v["screen_status"] = s.reader.health(s.q.cached.as_deref(), now_ms())
                }
            }
        }
    }
    pub fn stop(&self) {
        if let Some(rt) = self.get() {
            rt.stopped.store(true, Ordering::Release);
            rt.kick()
        }
    }
}

struct Inner {
    reader: Reader,
    live: Live,
    q: QuestionFile,
    timeout_ms: u64,
    program: Value,
    cleared: Option<String>,
}
impl Inner {
    fn active(&mut self, now: i64, conf: &AgentConf, secrets: &dyn SecretSource) {
        if !self.reader.needs_check(now) {
            return;
        }
        let listed = self.live.on("JEV_SCREEN", now);
        let (name, setting) = if listed {
            self.live.judge(now)
        } else {
            ("program", String::new())
        };
        let ready = if name == "jev" {
            self.q.ready(key(conf, secrets).is_some())
        } else {
            String::new()
        };
        let ver = if name == "jev" && ready.is_empty() {
            self.q.version()
        } else {
            None
        };
        self.reader
            .active(now, listed, name == "jev", &setting, ready, ver);
    }
    fn view(&mut self, now: i64) -> Value {
        let s = self.reader.selected(&self.program, false);
        view::record_view(&s, &self.program, now, None, None, self.cleared.as_deref())
    }
}
pub struct Runtime {
    pub pane: Option<Arc<PaneReader>>,
    pub conf: AgentConf,
    pub tap: Mutex<Tap>,
    pub registry: Mutex<Registry>,
    pub home: PathBuf,
    secrets: Arc<dyn SecretSource>,
    client: reqwest::Client,
    inner: Mutex<Inner>,
    tx: mpsc::UnboundedSender<Signal>,
    published: watch::Sender<u64>,
    stopped: AtomicBool,
    started: AtomicBool,
}
impl Runtime {
    fn new(
        a: AgentConf,
        home: &Path,
        workspace: &Path,
        tx: mpsc::UnboundedSender<Signal>,
        secrets: Arc<dyn SecretSource>,
    ) -> Arc<Self> {
        let pane = PaneReader::own(a.tmux.as_deref().unwrap_or(&format!("claude-{}", a.name)));
        let agent = a.member.as_ref().unwrap_or(&a.name);
        let live = Live::new(&a, home);
        let lanes = a
            .lanes_dir
            .clone()
            .unwrap_or_else(|| workspace.join(".lanes"));
        let logs = Logs::new(
            agent,
            &lanes,
            a.lanes_log_root
                .as_deref()
                .or_else(|| live.initial.get("LANES_LOG_ROOT").map(String::as_str))
                .unwrap_or(""),
            home,
        );
        let poll = live.timing("JEV_SCREEN_POLL_MS", a.jev_screen_poll_ms, 1000.);
        let max = live.timing("JEV_SCREEN_MAX_PER_MIN", a.jev_screen_max_per_min, 20.);
        let timeout_ms =
            live.timing("JEV_SCREEN_TIMEOUT_MS", a.jev_screen_timeout_ms, 3000.) as u64;
        let q = QuestionFile::new(
            a.jev_screen_questions
                .as_deref()
                .or_else(|| live.initial.get("JEV_SCREEN_QUESTIONS").map(Path::new)),
            home,
        );
        let mut tap = Tap::default();
        tap.facts.agent = agent.clone();
        tap.allow.path = a.daemon_state("tg").map(|p| p.join("access.json"));
        if call_state_on(a.onsen_call_state.as_deref(), agent) {
            tap.calls = Some(CallFacts::default())
        }
        let mut registry = Registry::default();
        registry.transcripts = Some(transcript_dir(home, workspace));
        registry.peer_lookup = a.onsen_peer_lookup.as_deref() != Some("0");
        let inner = Inner {
            reader: Reader::new(logs, poll, max),
            live,
            q,
            timeout_ms,
            program: program::status_of(&json!({"queued_joey":0}), now_ms(), a.onsen_stuck_s),
            cleared: None,
        };
        Arc::new(Self {
            pane,
            conf: a,
            tap: Mutex::new(tap),
            registry: Mutex::new(registry),
            home: home.into(),
            secrets,
            client: reqwest::Client::new(),
            inner: Mutex::new(inner),
            tx,
            published: watch::channel(0).0,
            stopped: AtomicBool::new(false),
            started: AtomicBool::new(false),
        })
    }
    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.published.subscribe()
    }
    fn publish(&self) {
        self.published.send_modify(|n| *n = n.wrapping_add(1))
    }
    pub fn kick(&self) {
        let _ = self.tx.send(Signal::Kick);
    }
    pub fn set_claude_commands(&self, extra: Vec<String>) {
        self.inner.lock().unwrap().reader.extra = extra
    }
    pub fn setting(&self, k: &str, now: i64) -> Option<String> {
        self.inner
            .lock()
            .unwrap()
            .live
            .get(k, now)
            .map(String::from)
    }
    pub fn read(&self, feed: bool) -> (Value, Selection) {
        let mut s = self.inner.lock().unwrap();
        let p = s.program.clone();
        let selected = if self.pane.is_some() {
            s.reader.selected(&p, feed)
        } else {
            Selection {
                disabled: true,
                ..Default::default()
            }
        };
        (p, selected)
    }
    pub fn current_status(&self) -> Value {
        self.inner.lock().unwrap().view(now_ms())
    }
    pub fn record_of(&self, l: &PaneLook) -> Option<Value> {
        let s = self.inner.lock().unwrap();
        let now = now_ms();
        let (sel, hash, facts, alive) = {
            let (sel, h, f) = s.reader.for_look(l, &s.program, now)?;
            let alive = sel.alive;
            (sel, h, f, alive)
        };
        let view = view::record_view(&sel, &s.program, now, None, None, s.cleared.as_deref());
        Some(json!({"view":view,"hash":hash,"facts":facts,"alive":alive}))
    }
    pub async fn pane_record(&self, tmux: &str) -> Option<Value> {
        let pane = self.pane.as_ref().filter(|p| p.tmux == tmux)?;
        let l = pane.fresh(250).await?;
        let r = self.record_of(&l)?;
        Some(
            json!({"text":l.visible,"state":r["view"]["state"],"detail":r["view"].get("detail").cloned().unwrap_or(json!({}))}),
        )
    }

    fn start(
        self: &Arc<Self>,
        mut rx: mpsc::UnboundedReceiver<Signal>,
        mut status: watch::Receiver<crate::agent::Status>,
        manifests: Arc<Manifests>,
        mut source: Box<dyn RegistrySource + Send>,
        home: PathBuf,
    ) {
        if self.started.swap(true, Ordering::AcqRel) {
            return;
        }
        if let Some(pane) = &self.pane {
            let weak = Arc::downgrade(self);
            pane.on_look(move |look| {
                if let (Some(rt), Some(l)) = (weak.upgrade(), look) {
                    rt.sample(&l)
                }
            });
            let mut s = self.inner.lock().unwrap();
            s.active(now_ms(), &self.conf, self.secrets.as_ref());
            let poll = s.reader.poll_ms;
            let first = (random() * poll.max(5000.)).floor() as u64;
            let rt = self.clone();
            tokio::spawn(async move {
                tokio::time::sleep(delay(first)).await;
                let mut interval = tokio::time::interval(delay((poll as u64).max(1)));
                interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                loop {
                    interval.tick().await;
                    if rt.stopped.load(Ordering::Acquire) {
                        return;
                    }
                    let now = now_ms();
                    let mut s = rt.inner.lock().unwrap();
                    s.active(now, &rt.conf, rt.secrets.as_ref());
                    let due = s.reader.tick_due(now);
                    drop(s);
                    if due {
                        rt.look_now(None)
                    }
                }
            });
        }
        let rt = self.clone();
        tokio::spawn(async move {
            let weak = Arc::downgrade(&rt);
            let cli = SharedCli::for_agent(&rt.conf, &home, manifests, rt.secrets.clone());
            source.start(
                cli,
                Arc::new(move || {
                    if let Some(r) = weak.upgrade() {
                        r.kick()
                    }
                }),
            );
            rt.kick();
            loop {
                tokio::select! {
                    ev=rx.recv()=>match ev{
                        Some(Signal::Hook(h,pid,now))=>rt.tap.lock().unwrap().main_event(&h,pid,now),
                        Some(Signal::Peer(sid,pid))=>rt.registry.lock().unwrap().note(&mut *source,&sid,Some(pid),Some(pid)),
                        Some(Signal::Kick)=>source.lanes_changed(),
                        None=>break
                    },
                    changed=status.changed()=>if changed.is_err(){break}
                }
                if rt.stopped.load(Ordering::Acquire) {
                    break;
                }
                let now = now_ms();
                let session = status.borrow().screen_session.clone();
                let base = rt
                    .tap
                    .lock()
                    .unwrap()
                    .shared(&Value::Null, &Value::Null, &[], 0, now);
                let input =
                    rt.registry
                        .lock()
                        .unwrap()
                        .inputs(&mut *source, base, session.as_deref(), now);
                rt.program_changed(
                    program::compute(&input, now, rt.conf.onsen_stuck_s, || 0),
                    None,
                );
            }
            source.stop();
        });
    }
    pub fn program_changed(self: &Arc<Self>, p: Value, cleared: Option<String>) {
        let pokes = {
            let mut s = self.inner.lock().unwrap();
            let pokes = s.reader.program_changed(&p, now_ms());
            s.program = p;
            s.cleared = cleared;
            pokes
        };
        for ms in pokes {
            let rt = self.clone();
            tokio::spawn(async move {
                tokio::time::sleep(delay(ms)).await;
                rt.look_now(Some(ms))
            });
        }
        self.publish()
    }
    fn look_now(self: &Arc<Self>, poke: Option<u64>) {
        let Some(pane) = self.pane.clone() else {
            return;
        };
        if self.stopped.load(Ordering::Acquire)
            || !self.inner.lock().unwrap().reader.start_look(poke)
        {
            return;
        }
        let rt = self.clone();
        tokio::spawn(async move {
            let look = pane.look().await;
            let publish = rt.inner.lock().unwrap().reader.end_look(look.is_some());
            if let Some(l) = look {
                rt.sample(&l)
            } else if publish {
                rt.publish()
            }
        });
    }
    fn sample(self: &Arc<Self>, l: &PaneLook) {
        let changed = self.inner.lock().unwrap().reader.sample(l, now_ms());
        if let Some(changed) = changed {
            self.maybe_ask();
            if changed {
                self.publish()
            }
        }
    }
    fn maybe_ask(self: &Arc<Self>) {
        let mut s = self.inner.lock().unwrap();
        let Inner {
            q,
            reader,
            program,
            timeout_ms,
            ..
        } = &mut *s;
        let mut secret = None;
        let (ask, publish) = reader.maybe_ask(now_ms(), program, || {
            secret = key(&self.conf, self.secrets.as_ref());
            q.ready(secret.is_some()).is_empty()
        });
        if publish {
            self.publish()
        }
        let (Some(ask), Some(q)) = (ask, q.cached.clone()) else {
            return;
        };
        let timeout = *timeout_ms;
        drop(s);
        let req = Request {
            q,
            hash: ask.sample.hash.clone(),
            masked: redact_regions(&ask.sample.parts.st),
        };
        let rt = self.clone();
        tokio::spawn(async move {
            let base = rt
                .conf
                .typesafe_base_url
                .as_deref()
                .unwrap_or("https://api.typesafe.ai");
            let model = rt
                .conf
                .typesafe_default_model
                .as_deref()
                .unwrap_or("jev-1.14.0");
            let resp = std::panic::AssertUnwindSafe(req.ask(
                &rt.client,
                base,
                secret.as_deref(),
                model,
                timeout,
            ))
            .catch_unwind()
            .await
            .unwrap_or_else(|_| Response {
                error: Some("Error: no answers".into()),
                ..Default::default()
            });
            rt.finish(ask, req, resp);
        });
    }
    fn finish(self: &Arc<Self>, _ask: Ask, req: Request, resp: Response) {
        let now = now_ms();
        let mut s = self.inner.lock().unwrap();
        let published = s.view(now);
        let p = s.program.clone();
        let settlement = s
            .reader
            .logs
            .evaluate(req, resp, &p, &published, now, random());
        let result = settlement
            .as_ref()
            .map(|x| x.verdict.clone())
            .map_err(|_| ());
        let version = if s.reader.listed { s.q.version() } else { None };
        let (publish, retry) = s.reader.complete(result, version, now);
        if retry && s.reader.needs_check(now) {
            s.active(now, &self.conf, self.secrets.as_ref())
        }
        drop(s);
        if let Ok(event) = settlement {
            let rt = self.clone();
            tokio::spawn(async move {
                tokio::time::sleep(delay(1500)).await;
                rt.settle(event);
            });
        }
        if publish {
            self.publish()
        }
        if retry {
            self.maybe_ask()
        }
    }
    fn settle(&self, event: Settlement) {
        let now = now_ms();
        let mut s = self.inner.lock().unwrap();
        let p = s.program.clone();
        let differs = event.verdict.as_ref().is_some_and(|v| {
            s.reader.holds(&event.req.hash, v)
                && view::publish_view(v, &event.req.masked, &p)["state"] != p["state"]
        });
        let published = safe(|| s.view(now)).unwrap_or_default();
        s.reader.logs.settle(event, differs, &p, &published, now)
    }
}
