//! A55–A56. Per-agent boot barrier, take clocks and live generation.
use super::*;
use std::{
    collections::{HashMap, HashSet},
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex},
};
use tokio::sync::watch;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Step {
    LoadPaths,
    Rotate,
    CancelTimers,
    StopMain,
    CloseStorage,
    ResetRetry,
    LoadJournal,
    QuarantineAlert,
    History,
    LoadState,
    Retitle,
    RestoreIds,
    ObserveJournal,
    Cards,
    CreateMain,
    CreateEvents,
    ObserveClaims,
    InitMain,
    PeerClaims,
    RestorePeerReplies,
    FlushQuarantine,
    RejectedReminders,
    Receipts,
    OpenHandoffs,
    LaneSettings,
    RotateMail,
    SnapshotSteering,
    RestoreRuns,
    RestoreSteering,
    Archive,
    TakeTimers,
    MenuOwner,
    CheckTranscript,
    CheckStalls,
    MainTick,
    Expire,
    TopicSweep,
    StatusChanged,
    RegistryChanged,
    Fail,
    Stop,
}
/// S35–S42 own the writer and projection tasks. Returning a future here
/// means this journal is still building and must be opened again afterwards.
type Projection = Pin<Box<dyn Future<Output = Result<(), String>> + Send>>;
pub trait Startup: Send + Sync + 'static {
    fn step(&self, _step: Step) -> Result<(), String> {
        Ok(())
    }
    fn projections(&self) -> Option<Projection> {
        None
    }
    fn failed(&self) -> bool {
        false
    }
    fn alert(&self, _message: &str, _state: &str) {}
}
pub struct NotInstalled;
impl Startup for NotInstalled {
    fn step(&self, _: Step) -> Result<(), String> {
        Err("lane journal unavailable".into())
    }
}
pub fn observe_claims(line: &V) -> bool {
    line["rec"] == "main" && line.get("peer_claims").is_none()
        || line["rec"] == "msg"
            && line["state"] == "bound"
            && !yes(&line["handled_by"])
            && !yes(&line["bound_at"])
}
#[derive(Default)]
struct State {
    owner: u64,
    starting: Option<&'static str>,
    stopping: bool,
    ready: bool,
    counts: V,
}
#[derive(Clone, Default)]
pub struct Service(Arc<Mutex<State>>);
impl Service {
    pub fn begin(&self) -> u64 {
        let mut state = self.0.lock().unwrap();
        let owner = state.owner + 1;
        *state = State {
            owner,
            ..State::default()
        };
        owner
    }
    pub fn stop(&self) {
        self.0.lock().unwrap().stopping = true
    }
    fn valid(&self, id: u64) -> bool {
        let state = self.0.lock().unwrap();
        state.owner == id && !state.stopping && state.starting != Some("failed")
    }
    pub fn publish(&self, id: u64, counts: V) {
        let mut state = self.0.lock().unwrap();
        if state.owner == id && state.ready && !state.stopping {
            state.counts = counts
        }
    }
    pub fn health(&self, tg: bool) -> V {
        let state = self.0.lock().unwrap();
        if let Some(status) = state.starting {
            return json!({"lanes_on":false,"lanes_state":status});
        }
        if !state.ready {
            return json!({});
        }
        if tg {
            state.counts.clone()
        } else {
            json!({"lanes_on":true,"wall":state.counts["wall"]})
        }
    }
    pub fn fail(&self, id: u64, io: &impl Startup, error: &str) {
        {
            let mut state = self.0.lock().unwrap();
            if state.owner != id || state.stopping || state.starting == Some("failed") {
                return;
            }
            state.starting = Some("failed");
            state.ready = false;
        }
        let _ = io.step(Step::Fail);
        let _ = io.step(Step::Stop);
        io.alert(
            &format!("lanes disabled: state failure. {error}"),
            "disabled",
        )
    }
    pub async fn start(&self, io: &impl Startup, tg: bool, picker: bool) -> Option<u64> {
        use Step::*;
        let id = self.begin();
        let step = |what| {
            if !self.valid(id) {
                return false;
            }
            if let Err(e) = io.step(what) {
                if what == History && !io.failed() || what == Rotate {
                    tracing::warn!("lanes: {what:?} unavailable");
                    return true;
                }
                self.fail(id, io, &e);
                return false;
            }
            true
        };
        loop {
            if !step(LoadPaths) {
                return None;
            }
            if !tg {
                break;
            }
            for what in [
                Rotate,
                CancelTimers,
                StopMain,
                CloseStorage,
                ResetRetry,
                LoadJournal,
            ] {
                if !step(what) {
                    return None;
                }
            }
            if let Some(wait) = io.projections() {
                {
                    let mut state = self.0.lock().unwrap();
                    if state.owner != id || state.stopping || state.starting == Some("failed") {
                        return None;
                    }
                    state.starting = Some("rebuilding");
                }
                if let Err(e) = wait.await {
                    self.fail(id, io, &e);
                    return None;
                }
                let mut state = self.0.lock().unwrap();
                if state.owner != id || state.stopping || state.starting == Some("failed") {
                    return None;
                }
                state.starting = None;
                continue;
            }
            for what in [
                QuarantineAlert,
                History,
                LoadState,
                Retitle,
                RestoreIds,
                ObserveJournal,
                Cards,
                CreateMain,
                CreateEvents,
                ObserveClaims,
                InitMain,
                PeerClaims,
                RestorePeerReplies,
                FlushQuarantine,
                RejectedReminders,
                Receipts,
                OpenHandoffs,
                LaneSettings,
                RotateMail,
                SnapshotSteering,
                RestoreRuns,
                RestoreSteering,
                Archive,
                TakeTimers,
            ] {
                if !step(what) {
                    return None;
                }
            }
            if picker && !step(MenuOwner) {
                return None;
            }
            break;
        }
        let mut state = self.0.lock().unwrap();
        if state.owner != id || state.stopping || state.starting.is_some() {
            return None;
        }
        state.ready = true;
        state.counts = json!({"lanes_on":true,"wall":null});
        Some(id)
    }
    pub fn changed(&self, id: u64, io: &impl Startup) {
        if self.valid(id) {
            let _ = io.step(Step::CheckTranscript);
            let _ = io.step(Step::StatusChanged);
        }
    }
    pub fn clocks(
        &self,
        id: u64,
        io: Arc<impl Startup>,
        mut stop: watch::Receiver<bool>,
        topic_ms: u64,
    ) {
        let service = self.clone();
        tokio::spawn(async move {
            let start = tokio::time::Instant::now();
            let every = |ms| {
                let d = Duration::from_millis(ms);
                let mut i = tokio::time::interval_at(start + d, d);
                i.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                i
            };
            let (mut tick, mut transcript, mut history) =
                (every(5000), every(2000), every(3600000));
            let (mut expiry, mut topics) = (true, true);
            while service.valid(id) && !*stop.borrow() {
                let steps: &[Step] = tokio::select! {
                    _=stop.changed()=>break,
                    _=tick.tick()=>&[Step::MainTick,Step::CheckStalls],
                    _=transcript.tick()=>&[Step::CheckTranscript],
                    _=history.tick()=>&[Step::Archive,Step::Expire],
                    _=tokio::time::sleep_until(start+Duration::from_millis(120000)),if expiry=>{expiry=false;&[Step::Expire]},
                    _=tokio::time::sleep_until(start+Duration::from_millis(topic_ms)),if topics=>{topics=false;&[Step::TopicSweep]},
                };
                for &step in steps {
                    if !service.valid(id) {
                        return;
                    }
                    if let Err(e) = io.step(step) {
                        if io.failed() {
                            service.fail(id, &*io, &e);
                            return;
                        }
                        tracing::warn!("lanes: {step:?} failed");
                    }
                }
            }
        });
    }
}
pub fn supplement(context: &context::MainContext, tg: bool, member: bool, mut out: V) -> V {
    let mut health = context.service.health(tg);
    if tg {
        if member {
            health["mentions"] = context.mentions.health()
        }
        let hook = context.version();
        if yes(&health["main_session"]) && hook["session_id"] == health["main_session"] {
            health["main_hook"] = hook
        }
    }
    if let Some(map) = out.as_object_mut() {
        map.extend(health.as_object().unwrap().clone())
    }
    out
}
#[derive(Default)]
pub struct Main {
    pub current: Option<String>,
    pub last: Option<String>,
    pub generations: HashMap<String, V>,
    pub pending_end: HashMap<String, String>,
    pub starts: HashMap<String, (String, String)>,
    pub tools: HashMap<String, V>,
    pub cursors: HashMap<String, V>,
    pub private: HashSet<String>,
    pub held_until: i64,
    pub resume_in_flight: Option<i64>,
    pub idle_since: Option<(String, i64)>,
    pub stuck: Option<V>,
}
impl Main {
    pub fn current(&self) -> Option<&V> {
        self.generations.get(self.current.as_ref()?)
    }
    pub fn latest(&self) -> Option<&V> {
        self.current()
            .or_else(|| self.last.as_ref().and_then(|k| self.generations.get(k)))
            .or_else(|| self.generations.get("unregistered"))
    }
    pub fn phase(&self) -> &str {
        self.current()
            .and_then(|g| g["state"].as_str())
            .unwrap_or("gone")
    }
    pub fn pid(&self) -> Option<i64> {
        self.current().map(|g| n(&g["pid"]))
    }
    /// Use the same S16 readiness verdict as the current pump snapshot.
    pub fn delivery_now<'a>(&'a self, can_take: bool, member: Option<&'a str>) -> &'a str {
        match self.phase() {
            "idle" if can_take => "offer",
            "idle" => member.unwrap_or("idle"),
            phase => phase,
        }
    }
    pub fn up(&self) -> bool {
        matches!(self.phase(), "idle" | "in_turn" | "starting")
    }
    pub fn session(&self) -> Option<V> {
        self.current().map(|g|json!({"session_id":st(&g["session_id"]),"pid":n(&g["pid"]),"transcript_path":st(&g["transcript_path"])}))
    }
    pub fn turn_start(&self) -> Option<&str> {
        let g = self.current()?;
        let (prompt, at) = self.starts.get(s(&g["id"]))?;
        (g["state"] == "in_turn" && g["prompt_id"] == *prompt).then_some(at)
    }
    pub fn tool(&self) -> Option<&V> {
        let g = self.current()?;
        if g["state"] != "in_turn" || !yes(&g["tool_open"]) {
            return None;
        }
        self.tools.get(s(&g["id"]))
    }
    pub fn hold(&mut self, now: i64, ms: i64, mut pump: impl FnMut(bool)) {
        if ms > 0 {
            self.held_until = now + ms
        } else {
            self.held_until = 0;
            pump(false)
        }
    }
    pub fn after_clear(&self, mut pump: impl FnMut(bool)) {
        pump(true)
    }
    pub fn mark_restart(&mut self) {
        if let Some(id) = &self.current {
            self.pending_end.insert(id.clone(), "asked".into());
        }
    }
    pub fn sync_resume(&self, io: &mut impl Transitions) {
        if let Some(g) = self.latest().filter(|g| {
            yes(&g["cut_turn"])
                && g["resume_sent"] != g["cut_turn"]["at"]
                && self.resume_in_flight != g["cut_turn"]["at"].as_i64()
        }) {
            self.set(
                g,
                s(&g["state"]),
                json!({"cut_turn":g["cut_turn"]}),
                false,
                io,
            );
        } else {
            io.sync()
        }
    }
    pub fn set(&self, g: &V, phase: &str, fields: V, turn: bool, io: &mut impl Transitions) {
        let mut patch = json!({});
        if turn {
            if let Some(c) = self.cursors.get(s(&g["id"])) {
                patch = c.clone()
            }
        }
        merge(&mut patch, fields);
        let cut = patch["cut_turn"].clone();
        if yes(&cut) {
            merge(&mut patch, io.cut_fields(g, &cut))
        }
        io.write("main", g, phase, patch);
        if yes(&cut) {
            io.sync()
        }
    }
    pub fn finish(
        &mut self,
        rows: &[V],
        pred: impl Fn(&V) -> bool,
        how: &V,
        io: &mut impl Transitions,
    ) -> Vec<V> {
        let mut ids = vec![];
        for r in rows.iter().filter(|r| r["state"] == "bound" && pred(r)) {
            let mut fields = json!({"reason":null});
            merge(&mut fields, how.clone());
            io.write("msg", r, "done", fields);
            if r["target"] == "main:private"
                && !matches!(s(&how["reason"]), "cut_twice" | "stop_failure_gave_up")
            {
                self.private.remove(s(&r["event"]));
            }
            io.done(s(&r["id"]));
            ids.push(r.clone());
        }
        ids
    }
    pub fn cut_session(&self, g: &V, prompt: &str, io: &mut impl Transitions) -> Vec<V> {
        let old = s(&g["interrupted_prompt"]);
        if prompt.is_empty() && old.is_empty() {
            return vec![];
        }
        let rows = io.unfinished(g, &[old, prompt]);
        let select = |p: &str| {
            rows.iter()
                .filter(|r| yes(&r["prompt_id"]) && r["prompt_id"] == p)
                .cloned()
                .collect::<Vec<_>>()
        };
        if !old.is_empty() {
            io.cut(g, select(old))
        }
        if prompt.is_empty() {
            vec![]
        } else {
            io.settle(g, select(prompt), "session_start")
        }
    }
    pub fn transcript(&mut self, io: &mut impl Clock, now: i64, confirm: i64) {
        let before = self.current().cloned();
        if io.interrupted() {
            if let Some(g) = before {
                io.event(
                    json!({"event":"Stop","phase":"final","pid":n(&g["pid"]),"interrupted":true}),
                )
            }
        }
        if let Some(status) = io.status() {
            self.idle(status == "idle", now, confirm, io);
        }
    }
    pub fn idle(&mut self, idle: bool, now: i64, confirm: i64, io: &mut impl Clock) -> bool {
        let Some(g) = self.current().filter(|g| {
            idle && g["state"] == "idle" && yes(&g["stopped_prompt"]) && !yes(&g["item_restart"])
        }) else {
            self.idle_since = None;
            return false;
        };
        let sid = st(&g["session_id"]);
        let ids = io.released(&sid);
        if ids.is_empty() {
            self.idle_since = None;
            return false;
        }
        if let Some((prev, t)) = &self.idle_since {
            if *prev == sid {
                if now - t >= confirm {
                    self.idle_since = None;
                    io.end_input(&sid, &ids)
                }
                return false;
            }
        }
        self.idle_since = Some((sid, now));
        false
    }
    pub async fn tick(&mut self, io: &mut impl Clock, now: i64, stuck_ms: i64) {
        if let Some(g) = self.current().filter(|g| !io.alive(n(&g["pid"]))) {
            let id = st(&g["id"]);
            let why = self
                .pending_end
                .remove(&id)
                .unwrap_or_else(|| "killed".into());
            io.end(&id, &why);
            self.current = None
        }
        io.registry(now);
        let g = self.current().cloned().unwrap_or_default();
        let id = s(&g["id"]);
        let member = io.status().unwrap_or_default();
        let held = member == "waiting"
            || io.wall()
            || !g.is_null() && io.model_refused(s(&g["session_id"]));
        let limit = if yes(&g["tool_open"]) {
            stuck_ms.max(io.tool_bound(&g))
        } else {
            stuck_ms
        };
        if yes(&g["item_restart"]) {
            if now - n(&g["item_restart_at"]) >= 5000 {
                io.retry_restart(&g, "old pid is still alive")
            }
            return;
        }
        if g["item_restart_retry"] == "usage_limit_probe" {
            io.restart(&g, "usage_limit_probe", now).await;
            return;
        }
        let new_episode = self
            .stuck
            .as_ref()
            .is_none_or(|r| r["gen"] != g["id"] || yes(&r["undelivered"]));
        if g["state"] == "in_turn"
            && (yes(&g["item_restart_retry"]) || new_episode)
            && !held
            && !matches!(member.as_str(), "compacting" | "starting" | "offline")
            && now - io.last_event(id).unwrap_or(now) > limit
        {
            let refs = io
                .unsettled(&g)
                .into_iter()
                .filter(|r| r["state"] == "bound")
                .flat_map(|r| arr(&r["onsen_items"]).to_vec())
                .collect::<Vec<_>>();
            if io.report_stuck(&refs) {
                self.stuck = Some(json!({"gen":id,"prompt":g["prompt_id"],"at":now}));
                io.restart(&g, "stuck", now).await
            }
        }
        io.pump().await;
        io.interrupt_wake(&g, now, held).await;
    }
}
fn merge(dst: &mut V, fields: V) {
    if let V::Object(map) = fields {
        dst.as_object_mut().unwrap().extend(map)
    }
}
pub trait Clock {
    fn alive(&self, _pid: i64) -> bool {
        false
    }
    fn end(&mut self, _id: &str, _why: &str) {}
    fn registry(&mut self, _now: i64) {}
    fn interrupted(&self) -> bool {
        false
    }
    fn event(&mut self, _event: V) {}
    fn status(&self) -> Option<String> {
        None
    }
    fn wall(&self) -> bool {
        false
    }
    fn model_refused(&self, _sid: &str) -> bool {
        false
    }
    fn released(&self, _sid: &str) -> Vec<String> {
        vec![]
    }
    fn end_input(&mut self, _sid: &str, _ids: &[String]) {}
    fn last_event(&self, _id: &str) -> Option<i64> {
        None
    }
    fn tool_bound(&self, _g: &V) -> i64 {
        0
    }
    fn retry_restart(&mut self, _g: &V, _why: &str) {}
    fn unsettled(&self, _g: &V) -> Vec<V> {
        vec![]
    }
    fn report_stuck(&mut self, _refs: &[V]) -> bool {
        false
    }
    async fn restart(&mut self, _g: &V, _why: &str, _now: i64) {}
    async fn pump(&mut self) {}
    async fn interrupt_wake(&mut self, _g: &V, _now: i64, _held: bool) {}
}
pub trait Transitions {
    fn cut_fields(&self, _g: &V, _cut: &V) -> V {
        json!({})
    }
    fn sync(&mut self) {}
    fn write(&mut self, _rec: &str, _r: &V, _state: &str, _fields: V) {}
    fn done(&mut self, _id: &str) {}
    fn unfinished(&self, _g: &V, _prompts: &[&str]) -> Vec<V> {
        vec![]
    }
    fn cut(&mut self, _g: &V, _rows: Vec<V>) {}
    fn settle(&mut self, _g: &V, _rows: Vec<V>, _why: &str) -> Vec<V> {
        vec![]
    }
}
impl Clock for NotInstalled {}
impl Transitions for NotInstalled {}

pub fn queued(tg: bool, rows: &[V], joey: bool, offered: bool) -> usize {
    if !tg {
        return 0;
    }
    rows.iter()
        .filter(|r| {
            (r["state"] == "queued" || offered && r["state"] == "offered")
                && if joey {
                    r["kind"] == "joey"
                } else {
                    r["kind"] != "digest"
                }
        })
        .count()
}
pub fn refresh_joey(status: &mut V, rows: &[V]) {
    if n(&status["detail"]["queued_joey"]) > 0 && !matches!(s(&status["state"]), "idle" | "offline")
    {
        status["detail"]["queued_joey"] = json!(queued(true, rows, true, false))
    }
}
pub fn counts(
    main: &Main,
    state: &V,
    running: usize,
    slots: Option<usize>,
    queue: &[V],
    events: &[V],
    delivery: &str,
) -> V {
    let values = |k: &str| state[k].as_object().into_iter().flat_map(|v| v.values());
    let wall = &state["wall"];
    let mut out = json!({"lanes_on":true,"main_phase":main.phase(),"main_delivery":if main.current().is_some(){delivery}else{"gone"},"main_session":main.session().map(|m|m["session_id"].clone()),
        "lanes_running":running,"lanes_queued":queue.iter().filter(|r|r["state"]=="queued").count(),
        "followups_pending":values("followups").filter(|r|r["state"]=="pending").count(),
        "handoffs_pending":events.iter().filter(|r|r["state"]=="open"&&arr(&r["obligations"]).iter().any(digest::open_main)).count(),
        "steering_pending":values("steering").map(|l|arr(l).len()).sum::<usize>(),"wall":null});
    if let Some(slots) = slots {
        out["lane_slots"] = json!(slots)
    }
    if yes(wall) {
        out["wall"] = json!({});
        for k in ["since", "kind", "probes"] {
            if let Some(v) = wall.get(k) {
                out["wall"][k] = v.clone()
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[derive(Default)]
    struct Fake {
        wait: Mutex<Option<Projection>>,
        steps: Mutex<Vec<Step>>,
        alerts: Mutex<Vec<String>>,
        restarts: usize,
        ended: usize,
    }
    impl Startup for Fake {
        fn step(&self, s: Step) -> Result<(), String> {
            self.steps.lock().unwrap().push(s);
            Ok(())
        }
        fn projections(&self) -> Option<Projection> {
            self.wait.lock().unwrap().take()
        }
        fn alert(&self, m: &str, _: &str) {
            self.alerts.lock().unwrap().push(m.into())
        }
    }
    impl Clock for Fake {
        fn alive(&self, _: i64) -> bool {
            true
        }
        fn last_event(&self, _: &str) -> Option<i64> {
            Some(0)
        }
        fn unsettled(&self, _: &V) -> Vec<V> {
            vec![json!({"state":"bound","onsen_items":[1,2]})]
        }
        fn report_stuck(&mut self, refs: &[V]) -> bool {
            assert_eq!(refs.len(), 2);
            true
        }
        async fn restart(&mut self, _: &V, _: &str, _: i64) {
            self.restarts += 1
        }
        fn released(&self, _: &str) -> Vec<String> {
            vec!["i".into()]
        }
        fn end_input(&mut self, _: &str, _: &[String]) {
            self.ended += 1
        }
    }
    #[tokio::test]
    async fn rebuild_and_failure() {
        let service = Service::default();
        let io = Fake::default();
        let (tx, rx) = tokio::sync::oneshot::channel();
        *io.wait.lock().unwrap() = Some(Box::pin(async move {
            rx.await.unwrap();
            Ok(())
        }));
        let (id, ()) = tokio::join!(biased;service.start(&io,true,false),async{
            assert_eq!(service.health(true)["lanes_state"],"rebuilding");
            assert!(!io.steps.lock().unwrap().contains(&Step::CreateMain));tx.send(()).unwrap()
        });
        let id = id.unwrap();
        for _ in 0..2 {
            service.fail(id, &io, "read");
            assert_eq!(service.health(true)["lanes_state"], "failed")
        }
        assert_eq!(io.alerts.lock().unwrap().len(), 1);
    }
    #[tokio::test]
    async fn live_only_counts_and_ticks() {
        let mut m = Main::default();
        let mut io = Fake::default();
        m.generations.insert(
            "g".into(),
            json!({"id":"g","session_id":"s","state":"in_turn","pid":123}),
        );
        m.last = Some("g".into());
        let v = counts(
            &m,
            &V::Null,
            1,
            Some(3),
            &[
                json!({"state":"queued"}),
                json!({"state":"leased"}),
                json!({"state":"queued"}),
            ],
            &[
                json!({"state":"open","obligations":[{"kind":"main","state":"open"},{"kind":"main","state":"open"}]}),
            ],
            "offer",
        );
        assert_eq!(v["lanes_queued"], 2);
        assert_eq!(v["handoffs_pending"], 1);
        assert!(v["main_session"].is_null());
        assert_eq!(m.phase(), "gone");
        assert_eq!(m.pid(), None);
        assert_eq!(m.delivery_now(true, None), "gone");
        m.current = m.last.clone();
        assert_eq!(m.pid(), Some(123));
        assert_eq!(m.delivery_now(true, None), "in_turn");
        for t in [600_001, 610_000] {
            m.tick(&mut io, t, 600000).await
        }
        assert_eq!(io.restarts, 1);
        let g = m.generations.get_mut("g").unwrap();
        g["state"] = json!("idle");
        g["stopped_prompt"] = json!("p");
        assert_eq!(m.delivery_now(false, Some("waiting")), "waiting");
        assert_eq!(m.delivery_now(true, Some("idle")), "offer");
        for t in [0, 3999, 4000] {
            assert!(!m.idle(true, t, 4000, &mut io))
        }
        assert_eq!(io.ended, 1)
    }
    #[test]
    fn transfer_only_an_unsent_cut() {
        #[derive(Default)]
        struct Resumes {
            writes: Vec<V>,
            syncs: usize,
        }
        impl Transitions for Resumes {
            fn cut_fields(&self, _g: &V, cut: &V) -> V {
                json!({"resume_sent":cut["at"]})
            }
            fn write(&mut self, rec: &str, _g: &V, phase: &str, fields: V) {
                assert_eq!((rec, phase), ("main", "gone"));
                self.writes.push(fields)
            }
            fn sync(&mut self) {
                self.syncs += 1
            }
        }
        let mut main = Main::default();
        let mut io = Resumes::default();
        main.generations.insert(
            "g".into(),
            json!({"id":"g","state":"gone","cut_turn":{"at":1234,"why":"killed"}}),
        );
        main.last = Some("g".into());
        main.sync_resume(&mut io);
        assert_eq!(io.writes[0]["resume_sent"], 1234);
        main.resume_in_flight = Some(1234);
        main.sync_resume(&mut io);
        main.resume_in_flight = None;
        main.generations.get_mut("g").unwrap()["resume_sent"] = json!(1234);
        main.sync_resume(&mut io);
        assert_eq!((io.writes.len(), io.syncs), (1, 3));
    }
}
