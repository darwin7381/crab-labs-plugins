//! A18–A19. No queue of past screens. A completion can only ask again
//! about the latest sample. Record reads for controls always bind to a look.
use super::{
    diagnostics::Logs,
    judge::{claude, gone, Questions, Verdict},
    pane::PaneLook,
    screen::{region_parts, screen_facts, Parts, ScreenFacts},
    util::*,
};
use crate::onsen::iso;
use serde::Serialize;
use serde_json::{json, Value};
use std::{collections::VecDeque, sync::Arc};

#[derive(Clone, Debug)]
pub struct Sample {
    pub hash: String,
    pub raw: String,
    pub parts: Parts,
    pub cmd: String,
    pub alive: bool,
    pub at: i64,
    pub facts: ScreenFacts,
    pub seq: u64,
    pub look: bool,
}
impl Sample {
    pub fn new(l: &PaneLook, extra: &[String]) -> Self {
        let parts = region_parts(&l.visible);
        Self {
            hash: parts.screen_hash(),
            raw: parts.raw_hash(),
            facts: screen_facts(&l.visible, Some(&l.visible_ansi), &parts.st, false),
            parts,
            cmd: l.cmd.clone(),
            alive: claude(&l.cmd, extra),
            at: l.at,
            seq: l.seq,
            look: l.seq > 0,
        }
    }
}
#[derive(Clone)]
pub struct Ask {
    pub sample: Arc<Sample>,
    pub at: i64,
    pub version: Option<String>,
}
#[derive(Clone)]
struct Answer {
    ask: Ask,
    at: i64,
    verdict: Option<Arc<Verdict>>,
    seq: u64,
}
#[derive(Default, Serialize)]
pub struct Stats {
    pub looks: u64,
    pub changes: u64,
    pub calls: u64,
    pub refreshes: u64,
    pub cache_hits: u64,
    pub failed: u64,
    pub capped: u64,
    pub not_verdict: u64,
    pub judged_jev: u64,
    pub judged_program: u64,
}
#[derive(Default)]
pub struct Selection {
    pub sample: Option<Arc<Sample>>,
    pub verdict: Option<Arc<Verdict>>,
    pub alive: Option<bool>,
    pub disabled: bool,
}
#[derive(Default)]
pub struct Reader {
    pub listed: bool,
    pub on: bool,
    judge: bool,
    checked: Option<i64>,
    why: String,
    version: Option<String>,
    pub cur: Option<Arc<Sample>>,
    answer: Option<Arc<Answer>>,
    cache: VecDeque<Arc<Answer>>,
    pub inflight: Option<Ask>,
    last_ask: Option<(i64, String)>,
    failure: Option<(String, u32, i64)>,
    calls: VecDeque<i64>,
    cap_told: i64,
    invalid_told: i64,
    pub looking: bool,
    last_look_at: i64,
    pokes: [Option<i64>; 2],
    prog_key: Option<Value>,
    pub seq: u64,
    pub poll_ms: f64,
    pub max_per_min: f64,
    pub stats: Stats,
    pub logs: Logs,
    pub extra: Vec<String>,
}
impl Reader {
    pub fn new(logs: Logs, poll_ms: f64, max_per_min: f64) -> Self {
        Self {
            logs,
            poll_ms,
            max_per_min,
            why: "not checked".into(),
            ..Default::default()
        }
    }
    pub fn needs_check(&self, now: i64) -> bool {
        self.checked.is_none_or(|at| now - at >= 10000)
    }
    pub fn active(
        &mut self,
        now: i64,
        listed: bool,
        judge: bool,
        setting: &str,
        ready: String,
        ver: Option<String>,
    ) -> bool {
        if !self.needs_check(now) {
            return self.on;
        }
        let judge = listed && judge;
        let why = if !listed {
            "JEV_SCREEN does not list this agent".into()
        } else if !judge {
            format!(
                "SCREEN_JUDGE={}: no screen judge",
                if setting.is_empty() {
                    "program"
                } else {
                    setting
                }
            )
        } else {
            ready
        };
        let on = why.is_empty();
        let ver = ver.filter(|_| on);
        let new_ver = on && self.on && judge == self.judge && ver != self.version;
        if self.on != on || self.why != why || self.judge != judge || new_ver {
            let agent = &self.logs.agent;
            if new_ver {
                tracing::info!("screen-status: judge jev now judges by version {} (was {}): its answers are dropped, the screen is asked again",ver.as_deref().unwrap_or("-"),self.version.as_deref().unwrap_or("-"))
            } else if on {
                tracing::info!(
                    "screen-status: ON for {agent} (judge jev{}; poll {} ms)",
                    ver.as_ref()
                        .map(|v| format!(" version {v}"))
                        .unwrap_or_default(),
                    self.poll_ms
                )
            } else {
                tracing::info!(
                    "screen-status: off for {agent} ({why}): the status is statusOf's{}",
                    if listed {
                        " and the screen's activity facts (judged_by program)"
                    } else {
                        ", unchanged"
                    }
                )
            }
            if !on || judge != self.judge || new_ver {
                self.answer = None;
                self.cur = None;
                self.failure = None;
                self.cache.clear()
            }
        }
        self.checked = Some(now);
        self.listed = listed;
        self.on = on;
        self.why = why;
        self.judge = judge;
        self.version = ver;
        on
    }
    pub fn tick_due(&self, now: i64) -> bool {
        self.listed && (now - self.last_look_at) as f64 >= self.poll_ms * 0.6
    }
    pub fn program_changed(&mut self, p: &Value, now: i64) -> Vec<u64> {
        let key = json!([p["state"], p["detail"]]);
        let mut result = vec![];
        if self.prog_key.as_ref().is_some_and(|k| k != &key) && self.listed {
            for (slot, ms) in self.pokes.iter_mut().zip([40, 450]) {
                if slot.is_none() {
                    *slot = Some(now + ms);
                    result.push(ms as u64)
                }
            }
        }
        self.prog_key = Some(key);
        result
    }
    pub fn start_look(&mut self, poke: Option<u64>) -> bool {
        if let Some(ms) = poke {
            self.pokes[usize::from(ms == 450)] = None
        }
        if self.looking || !self.listed {
            return false;
        }
        self.looking = true;
        true
    }
    pub fn end_look(&mut self, success: bool) -> bool {
        self.looking = false;
        !success && self.cur.take().is_some()
    }
    /// None means the look has already reached the listener, Some indicates
    /// whether to publish immediately, even before a possible classification.
    pub fn sample(&mut self, l: &PaneLook, now: i64) -> Option<bool> {
        if !self.listed || l.seq > 0 && self.cur.as_ref().is_some_and(|c| c.seq == l.seq) {
            return None;
        }
        self.last_look_at = now;
        self.stats.looks += 1;
        let c = Arc::new(Sample::new(l, &self.extra));
        let changed = self
            .cur
            .as_ref()
            .is_none_or(|old| old.hash != c.hash || old.alive != c.alive);
        self.cur = Some(c);
        if changed {
            self.stats.changes += 1
        }
        Some(changed)
    }
    fn hit(&self, hash: &str, now: i64) -> Option<Arc<Answer>> {
        self.cache
            .iter()
            .find(|a| a.ask.sample.hash == hash && now - a.at < 600000)
            .cloned()
    }
    /// A cache hit asks the publisher to run immediately.
    pub fn maybe_ask(
        &mut self,
        now: i64,
        prog: &Value,
        ready: impl FnOnce() -> bool,
    ) -> (Option<Ask>, bool) {
        let skip = (None, false);
        let Some(c) = self
            .cur
            .as_ref()
            .filter(|_| self.inflight.is_none() && self.on && self.judge)
        else {
            return skip;
        };
        let refresh = self
            .last_ask
            .as_ref()
            .is_some_and(|(at, raw)| now - *at >= 60000 && raw != &c.raw);
        if !refresh
            && self
                .answer
                .as_ref()
                .is_some_and(|a| a.ask.sample.hash == c.hash)
        {
            return skip;
        }
        if !c.alive {
            return skip;
        }
        if !refresh {
            if let Some(hit) = self.hit(&c.hash, now) {
                self.stats.cache_hits += 1;
                self.answer = Some(hit);
                return (None, true);
            }
        }
        if now < self.logs.paused_until {
            return skip;
        }
        if !refresh
            && self.failure.as_ref().is_some_and(|(h, n, t)| {
                h == &c.hash && now - *t < if *n >= 2 { 60000 } else { 10000 }
            })
        {
            return skip;
        }
        if gone(prog) {
            return skip;
        }
        self.calls.retain(|t| now - *t < 60000);
        if self.calls.len() as f64 >= self.max_per_min {
            self.stats.capped += 1;
            if now - self.cap_told >= 60000 {
                self.cap_told = now;
                tracing::warn!("screen-status: {} judge calls in the last minute: not asked until the minute frees (statusOf meanwhile)",self.max_per_min)
            }
            return skip;
        }
        if !ready() {
            return skip;
        }
        self.calls.push_back(now);
        if refresh {
            self.stats.refreshes += 1
        }
        self.last_ask = Some((now, c.raw.clone()));
        let ask = Ask {
            sample: c.clone(),
            at: now,
            version: self.version.clone(),
        };
        self.inflight = Some(ask.clone());
        (Some(ask), false)
    }
    pub fn validate(&mut self, v: &Value, now: i64) -> Option<Arc<Verdict>> {
        if v.is_null() {
            return None;
        }
        let result = Verdict::validate(v);
        if result.is_none() {
            self.stats.not_verdict += 1;
            if now - self.invalid_told >= 3600000 {
                self.invalid_told = now;
                tracing::warn!("screen-status: judge jev answered something that is not a ScreenVerdict ({}): no verdict",units(&super::diagnostics::redact(&v.to_string()),200))
            }
        }
        result.map(Arc::new)
    }
    /// (publish, reconsider the current sample). Version drift expires the
    /// active check even when the reader has just checked the switches.
    pub fn complete(
        &mut self,
        result: Result<Option<Arc<Verdict>>, ()>,
        version: Option<String>,
        now: i64,
    ) -> (bool, bool) {
        let Some(ask) = self.inflight.take() else {
            return (false, false);
        };
        self.stats.calls += 1;
        if !self.judge {
            return (false, true);
        }
        if version != ask.version {
            self.checked = None;
            return (false, true);
        }
        let h = ask.sample.hash.clone();
        let Ok(v) = result else {
            self.stats.failed += 1;
            let n = self
                .failure
                .as_ref()
                .filter(|f| f.0 == h)
                .map_or(1, |f| f.1 + 1);
            self.failure = Some((h, n, now));
            return (true, true);
        };
        let v = v.and_then(|v| {
            if Verdict::validate(&json!(&*v)).is_some() {
                Some(v)
            } else {
                self.validate(&json!(&*v), now)
            }
        });
        self.failure = None;
        self.seq += 1;
        let a = Arc::new(Answer {
            ask,
            at: now,
            verdict: v,
            seq: self.seq,
        });
        self.answer = Some(a.clone());
        self.cache.retain(|x| x.ask.sample.hash != h);
        self.cache.push_back(a.clone());
        if self.cache.len() > 16 {
            self.cache.pop_front();
        }
        if let Some(v) = &a.verdict {
            self.logs
                .bank(now, &h, a.ask.version.as_deref(), &a.ask.sample.parts.st, v)
        }
        (true, self.cur.as_ref().is_some_and(|c| c.hash != h))
    }
    pub fn selected(&mut self, p: &Value, fed: bool) -> Selection {
        if !self.listed {
            return Selection {
                disabled: true,
                ..Default::default()
            };
        }
        let alive = self.cur.as_ref().map(|c| c.alive);
        let mut sample = self.cur.clone().filter(|c| c.alive);
        let mut verdict = None;
        if let (Some(c), Some(a)) = (&sample, &self.answer) {
            let own = a.ask.sample.hash != c.hash;
            if self.on && !gone(p) && a.verdict.is_some() && (!own || self.inflight.is_some()) {
                verdict = a.verdict.clone();
                if own {
                    sample = Some(a.ask.sample.clone())
                }
            }
        }
        if fed {
            if verdict.as_ref().is_some_and(|v| v.by == "jev") {
                self.stats.judged_jev += 1
            } else {
                self.stats.judged_program += 1
            }
        }
        Selection {
            sample,
            verdict,
            alive,
            disabled: false,
        }
    }
    pub fn for_look(
        &self,
        l: &PaneLook,
        p: &Value,
        now: i64,
    ) -> Option<(Selection, String, ScreenFacts)> {
        if !self.listed {
            return None;
        }
        let mut c = Sample::new(l, &self.extra);
        c.look = true;
        let a = self
            .answer
            .clone()
            .filter(|a| a.ask.sample.hash == c.hash)
            .or_else(|| self.hit(&c.hash, now));
        let verdict = a
            .filter(|_| self.on && c.alive && !gone(p))
            .and_then(|a| a.verdict.clone());
        let (hash, facts, alive) = (c.hash.clone(), c.facts.clone(), c.alive);
        Some((
            Selection {
                sample: alive.then(|| Arc::new(c)),
                verdict,
                alive: Some(alive),
                disabled: false,
            },
            hash,
            facts,
        ))
    }
    pub fn holds(&self, hash: &str, v: &Arc<Verdict>) -> bool {
        self.cur.as_ref().is_some_and(|c| c.hash == hash)
            && self.answer.as_ref().is_some_and(|a| {
                a.ask.sample.hash == hash && a.verdict.as_ref().is_some_and(|x| Arc::ptr_eq(x, v))
            })
    }
    pub fn health(&self, q: Option<&Questions>, now: i64) -> Value {
        let mut h = merge(
            json!({"on":self.on,"reading":self.listed,"judge":self.judge.then_some("jev"),"judge_version":self.version,"poll_ms":num(self.poll_ms),"banked":self.logs.banked,
            "screen":self.cur.as_ref().map(|c|json!({"hash":c.hash,"alive":c.alive,"at":iso(c.at)})),
            "answer":self.answer.as_ref().and_then(|a|a.verdict.as_deref()),
            "answered":self.answer.as_ref().map(|a|json!({"hash":a.ask.sample.hash,"at":iso(a.at),"verdict":a.verdict.is_some(),"judge_version":a.ask.version})),
            "in_flight":self.inflight.is_some()}),
            &json!(self.stats),
        );
        if !self.on {
            h["why"] = json!(self.why)
        }
        if self.judge {
            h = merge(h, &self.logs.health(q, now))
        }
        h
    }
}
#[cfg(test)]
mod tests {
    use super::super::view::{cleared_limit, publish_view, record_view, Since};
    use super::*;
    fn look(s: &str, seq: u64) -> PaneLook {
        PaneLook {
            visible: s.into(),
            visible_ansi: s.into(),
            cmd: "claude".into(),
            seq,
            at: seq as i64,
            ..Default::default()
        }
    }
    fn active() -> Reader {
        let mut r = Reader::new(Logs::default(), 1000., 20.);
        r.active(0, true, true, "jev", "".into(), Some("v".into()));
        r
    }
    #[test]
    fn listener_pokes_and_version() {
        let mut r = active();
        let l = look("a", 1);
        assert_eq!(r.sample(&l, 1), Some(true));
        assert_eq!(r.sample(&l, 2), None);
        assert_eq!(r.stats.looks, 1);
        for n in 0..2 {
            assert!(r
                .program_changed(&json!({"state":"idle","last_activity_at":n}), n)
                .is_empty())
        }
        assert_eq!(r.program_changed(&json!({"state":"busy"}), 3), [40, 450]);
        assert!(r.program_changed(&json!({"state":"idle"}), 4).is_empty());
        r.maybe_ask(10, &Value::Null, || true);
        r.complete(Ok(None), Some("v".into()), 20);
        assert!(r.answer.is_some());
        r.active(10000, true, true, "jev", "".into(), Some("w".into()));
        assert!(r.answer.is_none() && r.cur.is_none() && r.cache.is_empty())
    }
    #[test]
    fn retry_intervals_and_null() {
        let mut r = active();
        let p = json!({"state":"idle"});
        r.sample(&look("x", 1), 0);
        let mut times = vec![];
        for t in (0..=200000).step_by(1000) {
            if r.maybe_ask(t, &p, || true).0.is_some() {
                times.push(t);
                r.complete(
                    if t == 130000 { Ok(None) } else { Err(()) },
                    Some("v".into()),
                    t,
                );
            }
        }
        assert_eq!(times, [0, 10000, 70000, 130000]);
        assert_eq!(r.stats.failed, 3)
    }
    #[test]
    fn busy_uses_last_answer_only_for_publishing() {
        let d = temp();
        let mut r = active();
        r.logs.dir = d.clone();
        let p = json!({"state":"idle","detail":{}});
        let a = look("Esc to cancel", 1);
        let c = look("C", 3);
        r.sample(&a, 1);
        let first = r.maybe_ask(1, &p, || true).0.unwrap();
        r.sample(&look("B", 2), 2);
        assert!(r.maybe_ask(2, &p, || true).0.is_none());
        r.sample(&c, 3);
        let v = Arc::new(Verdict {
            state: "waiting_for_human".into(),
            menu: "model_picker".into(),
            by: "jev".into(),
            p: 0.94,
            menu_raw: None,
        });
        assert_eq!(
            r.complete(Ok(Some(v.clone())), Some("v".into()), 4),
            (true, true)
        );
        let next = r.maybe_ask(4, &p, || true).0.unwrap();
        assert_eq!(next.sample.parts.st.screen_bottom.as_deref(), Some("C"));
        assert!(!r.holds(&first.sample.hash, &v));
        let sel = r.selected(&p, true);
        assert_eq!(sel.sample.unwrap().hash, first.sample.hash);
        assert_eq!(r.stats.judged_jev, 1);
        assert!(r.for_look(&c, &p, 5).unwrap().0.verdict.is_none());
        assert!(r.for_look(&a, &p, 5).unwrap().0.verdict.is_some());
        std::fs::remove_dir_all(d).unwrap();
    }
    #[test]
    fn idle_override_and_stuck_priority() {
        let mut r = active();
        r.active(10000, true, false, "program", "".into(), None);
        r.sample(&look("✻ Working…", 1), 10001);
        let idle = json!({"state":"idle","detail":{}});
        assert!(r.maybe_ask(10001, &idle, || panic!()).0.is_none());
        let s = r.selected(&idle, true);
        let mut clock = Since::default();
        let v = record_view(&s, &idle, 10001, Some(&mut clock), None, None);
        assert_eq!(v["state"], "busy");
        assert_eq!(v["detail"]["judged_by"], "program");
        let v = record_view(&s, &idle, 70001, Some(&mut clock), None, None);
        assert_eq!(v["state"], "idle");
        assert_eq!(v["detail"]["screen_overruled"]["registry_idle_s"], 60);
        let p = json!({"state":"stuck","detail":{"threshold_s":600,"tool":{"name":"Bash"}}});
        let v = record_view(&s, &p, 0, None, None, None);
        assert_eq!(v["state"], "stuck");
        assert_eq!(v["detail"]["threshold_s"], 600);
        assert_eq!(v["detail"]["tool"]["name"], "Bash");
        r.sample(&look("✻ Compacting…", 2), 10);
        assert_eq!(
            record_view(&r.selected(&p, false), &p, 0, None, None, None)["state"],
            "busy"
        );
        let w = json!({"clearedMs":3,"lastWallMs":3,"text":"hit limit"});
        let ss = Selection {
            sample: Some(Arc::new(Sample::new(&look("hit   limit", 1), &[]))),
            verdict: Some(Arc::new(Verdict::program("usage_limit", "none"))),
            ..Default::default()
        };
        assert_eq!(
            record_view(&ss, &idle, 0, None, None, cleared_limit(&w))["detail"]
                ["cleared_limit_on_screen"],
            true
        );
        assert_eq!(
            publish_view(
                &Verdict::program("starting", "none"),
                &region_parts("x").st,
                &p
            )["state"],
            "starting"
        );
    }
}
