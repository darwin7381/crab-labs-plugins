//! A10–A11. Only committed journal lines change the bound sets. Hooks
//! independently supply edges, compaction and the declared timeout.
use super::{facts::*, util::*};
use crate::onsen::iso;
use serde_json::{json, Value};
use std::collections::{HashSet, VecDeque};

pub trait Journal {
    fn thread(&self, _event: &str) -> Option<String> {
        None
    }
    fn thread_row(&self, _id: &str) -> Value {
        Value::Null
    }
    fn call(&self, _event: &str) -> bool {
        false
    }
    fn ended(&self, t: &Value) {
        let ids = array(&t["bound"])
            .iter()
            .map(string)
            .collect::<Vec<_>>()
            .join(",");
        tracing::info!(
            "onsen: turn_end {} {} {} bound=[{}] facts={}",
            text(&t["session"]),
            text(&t["turn_id"]),
            text(&t["outcome"]),
            ids,
            t["facts"]
        )
    }
}
pub struct NoJournal;
impl Journal for NoJournal {}
pub fn thread_kind(j: &dyn Journal, id: &str) -> Value {
    let t = j.thread_row(id);
    if truthy(&t["alias_of"]) {
        j.thread_row(text(&t["alias_of"]))["key_kind"].clone()
    } else {
        t["key_kind"].clone()
    }
}
pub fn trigger(j: &dyn Journal, row: &Value) -> (Value, Option<String>) {
    let m = &row["notif"]["params"]["meta"];
    let th = if truthy(&row["event"]) {
        j.thread(&string(&row["event"]))
    } else {
        None
    };
    let tk = th
        .as_deref()
        .map(|id| thread_kind(j, id))
        .unwrap_or_default();
    let trigger = if row["kind"] == "joey" && !m["chat_id"].is_null() && !m["message_id"].is_null()
    {
        json!({"kind":"message","conversation_id":string(&m["chat_id"]),"message_id":string(&m["message_id"])})
    } else if tk == "schedule" || !m["run_id"].is_null() && th.is_none() {
        json!({"kind":"schedule"})
    } else if row["kind"] != "alert" && th.is_some() && !truthy(&m["wake"]) {
        json!({"kind":"thread","thread_id":th})
    } else {
        json!({"kind":"other"})
    };
    (trigger, th)
}
#[derive(Default)]
struct Bound {
    rows: HashSet<String>,
    ids: Vec<String>,
    ending: Option<&'static str>,
    facts: usize,
}
struct Opener {
    prompt: String,
    trigger: Value,
    thread: Option<String>,
    lead: bool,
}
#[derive(Default)]
pub struct Tap {
    pub facts: DeliveryFacts,
    pub calls: Option<CallFacts>,
    pub allow: Allow,
    runs: HashSet<String>,
    call_bound: VecDeque<String>,
    bound: VecDeque<(String, Bound)>,
    turn: Option<(String, String)>,
    open: bool,
    opened: Option<Opener>,
    lead: Option<String>,
    lead_chosen: bool,
    pub last: Value,
    before: Value,
    failed: bool,
    tool: Option<(String, String)>,
    timeout: Option<(String, Option<f64>)>,
    subagents: usize,
    compacting_at: Option<i64>,
    started: Option<i64>,
    ended: Option<i64>,
}
impl Tap {
    fn prompt(&self) -> &str {
        self.turn.as_ref().map_or("", |p| &p.0)
    }
    fn get(&self, p: &str) -> Option<&Bound> {
        self.bound.iter().find(|(k, _)| k == p).map(|(_, v)| v)
    }
    fn bound(&mut self, p: &str) -> &mut Bound {
        if let Some(i) = self.bound.iter().position(|(k, _)| k == p) {
            return &mut self.bound[i].1;
        }
        self.bound.push_back((p.into(), Bound::default()));
        if self.bound.len() > 50 {
            self.bound.pop_front();
        }
        &mut self.bound.back_mut().unwrap().1
    }
    fn close(&mut self, j: &dyn Journal, fallback: &str, at: &str) {
        let p = self.prompt().to_owned();
        let b = self.get(&p);
        let outcome = b.and_then(|b| b.ending).unwrap_or(fallback);
        let ended = json!({"session":"main","turn_id":p,"outcome":outcome,"bound":b.map_or(&[][..],|b|b.ids.as_slice()),"ended_at":at,"facts":b.map_or(0,|b|b.facts)});
        if self.last["id"] != p {
            self.before = self.last.take()
        }
        self.last = json!({"id":p,"outcome":outcome,"ended_at":at});
        safe(|| j.ended(&ended));
    }
    pub fn journal(&mut self, j: &dyn Journal, row: &Value, line: &Value, now: i64) {
        let id = string(&row["id"]);
        let state = text(&line["state"]);
        let reason = text(&line["reason"]);
        let at = string(&row["ts"]);
        let has_call = |id: &str| !id.is_empty() && safe(|| j.call(id)).unwrap_or(false);
        match text(&row["rec"]) {
            "msg" => {
                if truthy(&line["handled_by"]) || reason == "call_already_final" {
                    return;
                }
                let digest = row["kind"] == "digest";
                let ev = string(&row["event"]);
                if let Some(c) = self.calls.as_mut().filter(|_| !digest && has_call(&ev)) {
                    let prev = self.call_bound.iter().position(|k| k == &id);
                    match state {
                        "bound" if reason == "turn_continued" => c.cancel(&ev),
                        "bound" => {
                            if prev.is_none() {
                                self.call_bound.push_back(id.clone());
                            }
                            c.running(&ev)
                        }
                        "done" => {
                            if let Some(i) = prev {
                                self.call_bound.remove(i);
                            }
                            c.complete_later(&ev)
                        }
                        "queued" => {
                            if let Some(i) = prev {
                                self.call_bound.remove(i);
                                c.put_back(&ev)
                            }
                        }
                        _ => (),
                    }
                    if self.call_bound.len() > 2000 {
                        self.call_bound.pop_front();
                    }
                }
                if state == "grouped" || reason == "handoff_done" {
                    return;
                }
                let meta = &row["notif"]["params"]["meta"];
                let person = if !array(&row["person_message_ids"]).is_empty()
                    && truthy(&meta["chat_id"])
                    && truthy(&meta["message_id"])
                {
                    Some((string(&meta["chat_id"]), string(&meta["message_id"])))
                } else {
                    self.allow.person(meta, now)
                };
                let prompt = string(&line["prompt_id"]);
                let current = self.prompt().to_owned();
                if let Some(p) = &person {
                    let retry = if truthy(&row["wall_blocked"]) {
                        string(&row["wall_blocked"])
                    } else {
                        String::new()
                    };
                    if state == "bound" && reason == "turn_continued" {
                        self.facts.cancel(p, "main")
                    } else if matches!(state, "offered" | "bound") {
                        self.facts.in_session(p, "main", &at, &retry, now);
                        if state == "bound" {
                            self.facts.seen(
                                p,
                                "main",
                                &at,
                                false,
                                if prompt.is_empty() { &current } else { &prompt },
                                &retry,
                            )
                        }
                    }
                }
                let end = match state {
                    "done" if truthy(&row["prompt_id"]) => string(&row["prompt_id"]),
                    "done" => current.clone(),
                    "queued" if self.get(&current).is_some_and(|b| b.rows.contains(&id)) => {
                        current.clone()
                    }
                    _ => String::new(),
                };
                if !end.is_empty() {
                    let b = self.bound(&end);
                    let outcome = *b.ending.get_or_insert(if state == "done" {
                        "done"
                    } else if reason == "interrupted" {
                        "interrupted"
                    } else {
                        "failed"
                    });
                    if let Some(p) = person.as_ref().filter(|_| !truthy(&line["wall_blocked"])) {
                        let detail = if state == "done" && truthy(&row["reason"]) {
                            json!({"reason":string(&row["reason"])})
                        } else {
                            Value::Null
                        };
                        let turn = json!({"turn_id":end,"outcome":outcome,"bound":b.ids});
                        b.facts += 1;
                        self.facts.turn_end(
                            p,
                            "main",
                            &at,
                            detail,
                            turn,
                            (state == "done").then_some(now),
                        )
                    }
                }
                if state == "offered" {
                    if !self.lead_chosen && !digest {
                        self.lead = Some(id.clone());
                        self.lead_chosen = true
                    }
                } else {
                    self.lead_chosen = false
                }
                if state == "bound" && reason != "turn_continued" && !prompt.is_empty() && !digest {
                    let b = self.bound(&prompt);
                    let mid = person.map_or_else(|| string(&meta["btcc_msg_id"]), |p| p.1);
                    if b.rows.insert(id.clone()) && !mid.is_empty() && !b.ids.contains(&mid) {
                        b.ids.push(mid)
                    }
                    let lead = self.lead.as_ref() == Some(&id);
                    if !truthy(&line["via_pull"])
                        && self
                            .opened
                            .as_ref()
                            .is_none_or(|o| o.prompt != prompt || lead && !o.lead)
                    {
                        let (trigger, thread) =
                            safe(|| trigger(j, row)).unwrap_or((json!({"kind":"other"}), None));
                        self.opened = Some(Opener {
                            prompt,
                            trigger,
                            thread,
                            lead,
                        })
                    }
                }
            }
            "event" => {
                if let Some(c) = &mut self.calls {
                    if array(&row["obligations"]).iter().any(|o| {
                        o["kind"] == "main" && matches!(text(&o["state"]), "open" | "requested")
                    }) && has_call(&id)
                    {
                        c.handed_over(&id)
                    }
                }
            }
            "run" => {
                let all: Vec<_> = std::iter::once(&row["ev"])
                    .chain(array(&row["extra"]))
                    .chain(array(&row["steered"]))
                    .filter(|e| truthy(e))
                    .collect();
                let evs: Vec<_> = all
                    .iter()
                    .filter(|e| e["source"] == "telegram")
                    .filter_map(|e| self.allow.person(&e["meta"], now))
                    .collect();
                let lane = row["lane"].as_str().unwrap_or("lane");
                let run = row["run"].as_str().unwrap_or(&id);
                if state == "running" {
                    self.runs.insert(id.clone());
                    for e in evs {
                        self.facts.in_session(&e, lane, &at, "", now);
                        self.facts.seen(&e, lane, &at, false, run, "")
                    }
                    if let Some(c) = &mut self.calls {
                        for e in all {
                            let ev = string(&e["id"]);
                            if has_call(&ev) {
                                c.running(&ev)
                            }
                        }
                    }
                } else if state == "exited" && self.runs.remove(&id) {
                    let outcome = match text(&row["reason"]) {
                        "normal" => "done",
                        "closed" => "interrupted",
                        _ => "failed",
                    };
                    let mut bound = vec![];
                    for e in all {
                        let p = if e["source"] == "telegram" {
                            self.allow.person(&e["meta"], now)
                        } else {
                            None
                        };
                        let mid = p.map_or_else(|| string(&e["btcc_msg_id"]), |p| p.1);
                        if !mid.is_empty() && !bound.contains(&mid) {
                            bound.push(mid)
                        }
                    }
                    for e in &evs {
                        let d = if truthy(&row["reason"]) {
                            json!({"reason":string(&row["reason"])})
                        } else {
                            Value::Null
                        };
                        self.facts.turn_end(
                            e,
                            lane,
                            &at,
                            d,
                            json!({"turn_id":run,"outcome":outcome,"bound":bound}),
                            None,
                        )
                    }
                    safe(|| {
                        j.ended(&json!({"session":lane,"turn_id":run,"outcome":outcome,"bound":bound,"ended_at":at,"facts":evs.len()}))
                    });
                }
            }
            "main" => {
                self.lead_chosen = false;
                if line["source"] == "clear" && truthy(&line["session_id"]) {
                    self.ended = Some(now)
                }
                if let Some(t) = line.get("tool_open") {
                    self.tool = t.as_str().map(|s| (s.into(), at.clone()))
                }
                if row["state"] == "in_turn" {
                    let p = string(&row["prompt_id"]);
                    if !p.is_empty() && self.prompt() != p {
                        if self.open && self.turn.is_some() {
                            self.close(j, "interrupted", &at)
                        }
                        self.turn = Some((p, at));
                        self.open = true;
                        self.failed = false;
                        self.subagents = 0;
                        self.facts.flush(Some("main"), i64::MAX);
                        if let Some(c) = &mut self.calls {
                            c.flush()
                        }
                    } else if !p.is_empty() && !self.open {
                        self.open = true;
                        if self.last["id"] == p {
                            self.last = self.before.clone()
                        }
                        if self.get(&p).is_some() {
                            let b = self.bound(&p);
                            b.ending = None;
                            b.facts = 0
                        }
                    }
                } else {
                    self.tool = None;
                    self.subagents = 0;
                    if self.open && self.turn.is_some() {
                        self.close(
                            j,
                            if line["ended_by"] == "interrupted" {
                                "interrupted"
                            } else if row["state"] == "walled" || self.failed {
                                "failed"
                            } else {
                                "done"
                            },
                            &at,
                        )
                    }
                    self.open = false;
                    self.failed = false;
                }
            }
            _ => (),
        }
        self.facts.kick()
    }
    pub fn turn_facts(&self, g: &Value, now: i64) -> Value {
        if g["state"] != "in_turn" || !truthy(&g["prompt_id"]) {
            return Value::Null;
        }
        let p = string(&g["prompt_id"]);
        let o = self.opened.as_ref().filter(|o| o.prompt == p);
        let at = self
            .turn
            .as_ref()
            .filter(|t| t.0 == p)
            .map(|t| t.1.clone())
            .or_else(|| g["ts"].as_str().map(String::from))
            .unwrap_or_else(|| iso(now));
        json!({"id":p,"started_at":at,"trigger":o.map(|o|o.trigger.clone()).unwrap_or_else(||json!({"kind":"other"})),"thread":o.and_then(|o|o.thread.as_ref())})
    }
    pub fn main_event(&mut self, ev: &crate::agent::HookEvent, pid: Option<i64>, now: i64) {
        if ev.sub || ev.agent_id.is_some() {
            return;
        }
        let name = if ev.event.is_empty() {
            &ev.hook_event_name
        } else {
            &ev.event
        };
        if name == "SessionStart" {
            self.compacting_at = None;
            self.facts.kick();
            return;
        }
        if ev.pid.is_none_or(|p| p == 0) || ev.pid != pid {
            return;
        }
        self.compacting_at = (name == "PreCompact").then_some(now);
        let stop = name == "Stop" && ev.phase.as_deref() == Some("final") || name == "StopFailure";
        if matches!(name.as_str(), "UserPromptSubmit" | "PreToolUse") {
            self.started = Some(now)
        } else if stop {
            self.ended = Some(now)
        }
        if name == "StopFailure" {
            if self.open {
                self.failed = true
            } else if !self.last.is_null() {
                self.last["outcome"] = json!("failed")
            }
        }
        if name == "Stop"
            && ev.interrupted == Some(true)
            && !self.open
            && !self.last.is_null()
            && self.last["id"] == self.prompt()
        {
            self.last["outcome"] = json!("interrupted")
        }
        let tool = ev.tool_name.as_deref().unwrap_or("");
        if name == "PreToolUse" {
            self.timeout = Some((
                tool.into(),
                ev.tool_timeout_ms
                    .as_ref()
                    .and_then(number)
                    .filter(|v| *v > 0.)
                    .map(|v| v / 1000.),
            ))
        } else if matches!(name.as_str(), "PostToolUse" | "Stop" | "StopFailure") {
            self.timeout = None
        }
        match (name.as_str(), matches!(tool, "Agent" | "Task")) {
            ("PreToolUse", true) => self.subagents += 1,
            ("PostToolUse", true) => self.subagents = self.subagents.saturating_sub(1),
            _ if stop => self.subagents = 0,
            _ => (),
        }
        self.facts.kick()
    }
    pub fn compacting(&self, now: i64) -> bool {
        self.compacting_at.is_some_and(|t| now - t < 15 * 60000)
    }
    pub fn turn_detail(&self, g: &Value) -> Value {
        if g["state"] != "in_turn" {
            return Value::Null;
        }
        let tool = if truthy(&g["tool_open"]) {
            let name = string(&g["tool_open"]);
            json!({"name":name,"started_at":self.tool.as_ref().filter(|t|t.0==name).map(|t|&t.1),"timeout_s":self.timeout.as_ref().filter(|t|t.0==name).and_then(|t|t.1).map(num)})
        } else {
            Value::Null
        };
        json!({"turn_started_at":self.turn.as_ref().filter(|t|g["prompt_id"]==t.0).map(|t|&t.1),"tool":tool,"subagents":self.subagents})
    }
    pub fn shared(
        &self,
        g: &Value,
        keeper: &Value,
        lanes: &[Value],
        queued: usize,
        now: i64,
    ) -> Value {
        let wall = if truthy(&keeper["walled"]) {
            json!({"until":keeper["resets_at"],"kind":keeper["kind"]})
        } else if g["state"] == "walled" {
            json!({"until":null,"kind":g["kind"]})
        } else {
            Value::Null
        };
        let mut v = json!({"queued_joey":queued,"walled":wall,"turn":self.turn_detail(g),"compacting":self.compacting(now),"edges":{"started_at":self.started,"ended_at":self.ended}});
        if !lanes.is_empty() {
            v["lanes"] = json!(lanes)
        }
        v
    }
}
pub fn queued_joey(rows: &[Value], offered: bool) -> usize {
    rows.iter()
        .filter(|r| {
            r["kind"] == "joey" && (r["state"] == "queued" || offered && r["state"] == "offered")
        })
        .count()
}
pub fn running_lane(
    j: &dyn Journal,
    id: &str,
    run: &Value,
    lane: &Value,
    queued: &Value,
    keyed: bool,
) -> Value {
    let mut row = json!({"id":id,"run":run["runId"],"since":run["at"]});
    if truthy(&lane["kind"]) {
        row["kind"] = lane["kind"].clone()
    }
    if keyed {
        if let Some(th) = queued["ev"]["tkey"]["thread"]
            .as_str()
            .or_else(|| lane["thread"].as_str())
            .filter(|s| !s.is_empty())
        {
            row["thread"] = json!(j.thread_row(th)["alias_of"].as_str().unwrap_or(th))
        }
    }
    if let Some(t) = array(&run["tools"]).last() {
        row["tool"] = json!({"name":t["name"],"since":t["since"]})
    } else if truthy(&run["back"]) {
        row["thinking_since"] = run["back"].clone()
    }
    row
}
