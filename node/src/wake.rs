//! Where an incoming item goes: the one decision of the per-agent daemon (`wake-decide.ts`, 1.59.71), unchanged.
//!
//! The table is the daemon's own file, `lanes-wake-rules.json`, compiled in as it is. A rule that an agent's
//! `router.json` adds is read before the table's. The function is pure: the item, the receiver's state, the tables.

// Not called yet: the lane runs it decides for are not in this client so far.
#![allow(dead_code)]

use serde::Deserialize;
use serde_json::Value;
use std::collections::HashMap;

/// The fleet table of the per-agent daemon, byte for byte.
pub const FLEET_TABLE: &str = include_str!("lanes-wake-rules.json");
/// A batched mail leads its own delivery this long before its deadline (`WITHIN_S`, mail-events.ts:29).
const WITHIN_MS: i64 = 900_000;
const LANE_KINDS: [&str; 6] = ["reflex", "mail", "worker", "fork", "curator", "synthesis"];

#[derive(Deserialize, Clone, Debug, Default)]
pub struct When {
    pub kind: Option<Vec<String>>,
    pub urgency: Option<Vec<String>>,
    pub sender: Option<Vec<String>>,
    pub no_reply: Option<bool>,
    pub unverified: Option<bool>,
    pub sub: Option<Vec<String>>,
    pub member: Option<Vec<String>>,
    /// `any`, `none`, `lane`, one name, or a list of names.
    pub owner: Option<Value>,
    /// `any` (or any other string): a gate is set; a list: the gate is one of these.
    pub gate: Option<Value>,
    pub worker_topics: Option<bool>,
    pub lanes_off: Option<bool>,
    pub lane_free: Option<bool>,
}

#[derive(Deserialize, Clone, Debug)]
pub struct Rule {
    pub id: String,
    #[serde(default)]
    pub when: When,
    pub to: String,
    pub map: Option<String>,
    pub origin: Option<String>,
}

#[derive(Deserialize, Clone, Debug)]
pub struct Table {
    /// kind → urgency. The file also holds a `doc` entry, which is no kind.
    pub urgency_default: HashMap<String, Value>,
    /// map name → member state → target (a string, or `{target, tell}`).
    pub maps: HashMap<String, Value>,
    pub rules: Vec<Rule>,
}

impl Table {
    pub fn fleet() -> Table {
        serde_json::from_str(FLEET_TABLE).expect("the compiled-in wake table parses")
    }
}

#[derive(Clone, Debug, Default)]
pub struct Item {
    pub kind: String,
    pub urgency: Option<String>,
    pub no_reply: bool,
    pub sender: String,
    pub sub: Option<String>,
    pub deadline: Option<String>,
    pub unverified: bool,
}

#[derive(Clone, Debug, Default)]
pub struct State {
    /// idle, busy, compacting, waiting, menu, stuck, walled, starting, offline, gone.
    pub member: String,
    /// Who owns the item's thread: `main`, a lane kind, or nobody.
    pub owner: Option<String>,
    pub gate: Option<String>,
    pub worker_topics: Option<bool>,
    pub lanes_off: bool,
    pub lane_free: Option<bool>,
    /// Under a wall, where a person's own message goes (it is never held for the wall's pace).
    pub person_target: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Default)]
pub struct Verdict {
    pub target: String,
    pub then: Option<String>,
    pub urgency: String,
    pub rule: String,
    pub origin: String,
    pub wait: Option<&'static str>,
    pub wake_at: Option<i64>,
    pub tell: Option<String>,
}

fn lc(s: &str) -> String {
    s.trim().to_lowercase() // [r1] A9
}

fn owner_matches(want: &Value, owner: Option<&str>) -> bool {
    let o = owner.map(lc).unwrap_or_default();
    match want {
        Value::Array(list) => !o.is_empty() && list.iter().filter_map(Value::as_str).any(|w| lc(w) == o),
        Value::String(w) if w == "any" => !o.is_empty(),
        Value::String(w) if w == "none" => o.is_empty(),
        Value::String(w) if w == "lane" => !o.is_empty() && o != "main",
        Value::String(w) => o == lc(w),
        _ => false,
    }
}

/// Does the rule apply to this item in this state? Every named condition must hold.
pub fn rule_matches(r: &Rule, item: &Item, state: &State, urgency: &str) -> bool {
    let w = &r.when;
    let has = |list: &Option<Vec<String>>, value: &str| list.as_ref().is_none_or(|l| l.iter().any(|x| x == value));
    if !has(&w.kind, &item.kind) || !has(&w.urgency, urgency) {
        return false;
    }
    if w.sender.as_ref().is_some_and(|l| !l.iter().any(|x| lc(x) == lc(&item.sender))) {
        return false;
    }
    if w.no_reply.is_some_and(|b| b != item.no_reply) || w.unverified.is_some_and(|b| b != item.unverified) {
        return false;
    }
    if !has(&w.sub, item.sub.as_deref().unwrap_or("")) || !has(&w.member, &state.member) {
        return false;
    }
    if w.owner.as_ref().is_some_and(|want| !owner_matches(want, state.owner.as_deref())) {
        return false;
    }
    if let Some(gate) = &w.gate {
        let Some(set) = state.gate.as_ref().filter(|s| !s.is_empty()) else { return false }; // [r1] A9
        if let Value::Array(list) = gate {
            if !list.iter().filter_map(Value::as_str).any(|g| g == set) {
                return false;
            }
        }
    }
    if w.worker_topics.is_some_and(|b| (state.worker_topics != Some(false)) != b) {
        return false;
    }
    if w.lanes_off.is_some_and(|b| state.lanes_off != b) {
        return false;
    }
    if w.lane_free.is_some_and(|b| (state.lane_free != Some(false)) != b) {
        return false;
    }
    true
}

fn cell(map: Option<&Value>, key: &str) -> Option<(String, Option<String>)> {
    match map?.get(key)? {
        Value::String(target) => Some((target.clone(), None)),
        Value::Object(o) => Some((o.get("target")?.as_str()?.to_string(), o.get("tell").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string))), // [r1] A9
        _ => None,
    }
}

/// A destination (`main`, `lane:<kind>`, `ledger`) through a state map: the target, and where a held one goes afterwards.
fn resolve(dest: &str, map: Option<&str>, state: &State, t: &Table) -> (String, Option<String>, Option<String>) {
    if dest == "ledger" {
        return ("ledger".into(), None, None);
    }
    let member = if state.member.is_empty() { "offline" } else { state.member.as_str() };
    if dest == "main" {
        let named = t.maps.get(map.unwrap_or("main")).or(t.maps.get("main"));
        let (target, tell) = cell(named, member).or_else(|| cell(t.maps.get("main"), member)).unwrap_or(("held:offline".into(), None));
        let then = target.starts_with("held:").then(|| "main".to_string());
        return (target, then, tell);
    }
    // A lane goes on, except where the lane map holds it.
    match cell(t.maps.get(map.unwrap_or("lane")).or(t.maps.get("lane")), member) {
        Some((target, tell)) if target.starts_with("held:") => (target, Some(dest.to_string()), tell),
        _ => (dest.to_string(), None, None),
    }
}

/// The one decision. `agent_rules` are read before the fleet table's.
pub fn decide(item: &Item, state: &State, table: &Table, agent_rules: &[Rule]) -> Verdict {
    let urgency = item
        .urgency
        .clone()
        .or_else(|| table.urgency_default.get(&item.kind).and_then(Value::as_str).map(str::to_string))
        .unwrap_or_else(|| "ordered".into());
    if state.member == "walled" {
        if let Some(target) = state.person_target.as_ref().filter(|s| !s.is_empty()) { // [r1] A9
            let then = target.starts_with("held:").then(|| "main".to_string());
            return Verdict { target: target.clone(), then, urgency, rule: "person-wall".into(), origin: "fleet".into(), ..Default::default() };
        }
    }
    for r in agent_rules.iter().chain(&table.rules) {
        if !rule_matches(r, item, state, &urgency) {
            continue;
        }
        let mut dest = r.to.clone();
        if dest == "owner" {
            let o = state.owner.as_deref().map(lc).unwrap_or_default();
            dest = if LANE_KINDS.contains(&o.as_str()) { format!("lane:{o}") } else { "main".into() };
        }
        // A lane goes through the lane map; the main through the rule's own map (main, joey, state, batch). An `owner`
        // rule names the main's map and its owner may turn out to be a lane: the lane map then.
        let map = if dest.starts_with("lane:") {
            Some("lane")
        } else if dest == "main" {
            Some(r.map.as_deref().filter(|m| !m.is_empty() && *m != "lane").unwrap_or("main")) // [r1] A9
        } else {
            None
        };
        let (target, then, tell) = resolve(&dest, map, state, table);
        let wait = (target.starts_with("lane:") && state.lane_free == Some(false)).then_some("lane_slot");
        let wake_at = match (map, item.kind.as_str(), &item.deadline) {
            (Some("batch"), "peer_mail", Some(deadline)) => crate::lr1_routing::timing::date(deadline).map(|due| due - WITHIN_MS), // [r1] A9
            _ => None,
        };
        return Verdict { target, then, urgency, rule: r.id.clone(), origin: r.origin.clone().unwrap_or_else(|| "fleet".into()), wait, wake_at, tell };
    }
    let (target, ..) = resolve("main", Some("main"), state, table);
    Verdict { target, urgency, rule: "none".into(), origin: "fleet".into(), ..Default::default() }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(kind: &str) -> Item {
        Item { kind: kind.into(), sender: "eve".into(), ..Default::default() }
    }
    fn state(member: &str) -> State {
        State { member: member.into(), ..Default::default() }
    }
    fn go(i: &Item, s: &State) -> Verdict {
        decide(i, s, &Table::fleet(), &[])
    }

    #[test]
    fn the_table_is_the_daemons_own() {
        let t = Table::fleet();
        assert_eq!(t.rules.len(), 30);
        assert_eq!(t.rules[0].id, "gate");
        assert_eq!(t.rules[29].id, "default");
        assert_eq!(t.urgency_default["joey_tg"], "interrupt");
        assert_eq!(t.maps["batch"]["idle"], "main_after_step:batch");
    }

    /// The examples of the daemon's own tests (wake-decide.test.ts, wake-decide-router.test.ts).
    #[test]
    fn the_daemons_examples() {
        // The person's message: now when idle, after this step when busy; to the lane that owns its thread; held at a wall.
        let v = go(&item("joey_tg"), &state("idle"));
        assert_eq!((v.rule.as_str(), v.target.as_str(), v.urgency.as_str()), ("joey", "main_now", "interrupt"));
        assert_eq!(go(&item("joey_tg"), &state("busy")).target, "main_after_step");
        let owned = State { owner: Some("worker".into()), ..state("busy") };
        let v = go(&item("joey_tg"), &owned);
        assert_eq!((v.rule.as_str(), v.target.as_str()), ("joey-owner", "lane:worker"));
        let v = go(&item("joey_tg"), &state("walled"));
        assert_eq!((v.rule.as_str(), v.target.as_str(), v.then.as_deref()), ("joey", "held:wall", Some("main")));
        // Under a wall the person's own target wins over every rule.
        let v = go(&item("joey_tg"), &State { person_target: Some("main_now".into()), ..state("walled") });
        assert_eq!((v.rule.as_str(), v.target.as_str()), ("person-wall", "main_now"));
        // A colleague's call and mail, a scheduled run.
        let v = go(&item("peer_call"), &state("busy"));
        assert_eq!((v.rule.as_str(), v.target.as_str(), v.urgency.as_str()), ("peer-call", "lane:reflex", "interrupt"));
        let v = go(&item("peer_mail"), &state("busy"));
        assert_eq!((v.rule.as_str(), v.target.as_str(), v.urgency.as_str()), ("mail", "lane:mail", "ordered"));
        let v = go(&item("scheduled"), &state("idle"));
        assert_eq!((v.rule.as_str(), v.target.as_str()), ("scheduled", "lane:reflex"));
        let v = go(&item("scheduled"), &state("walled"));
        assert_eq!((v.target.as_str(), v.then.as_deref()), ("held:wall", Some("lane:reflex")));
        assert_eq!(go(&item("scheduled"), &state("offline")).target, "lane:reflex");
        // A mail on a thread the main owns rides the next delivery, and leads one 15 minutes before its deadline.
        let mail = Item { deadline: Some("2026-12-09T11:21:00Z".into()), ..item("peer_mail") };
        let v = go(&mail, &State { owner: Some("main".into()), ..state("idle") });
        assert_eq!((v.rule.as_str(), v.target.as_str()), ("owner-mail-main", "main_after_step:batch"));
        assert_eq!(v.wake_at, crate::render::parse_iso("2026-12-09T11:06:00Z"));
        // Recorded only.
        let v = go(&Item { sub: Some("due".into()), ..item("mail_event") }, &state("busy"));
        assert_eq!((v.rule.as_str(), v.target.as_str()), ("mail-due", "ledger"));
        assert_eq!(go(&item("wd_keepwarm"), &state("busy")).rule, "keepwarm-busy");
        assert_eq!(go(&Item { no_reply: true, ..item("peer_call") }, &state("idle")).rule, "peer-no-reply");
        let v = go(&Item { urgency: Some("silent".into()), ..item("peer_call") }, &State { owner: Some("main".into()), ..state("idle") });
        assert_eq!((v.rule.as_str(), v.target.as_str()), ("record-only", "ledger"));
        assert_eq!(go(&item("peer_call"), &State { gate: Some("peer_flood".into()), ..state("idle") }).rule, "gate");
        assert_eq!(go(&item("mail_ring"), &State { lanes_off: true, ..state("idle") }).rule, "lanes-off-ring");
        // An answer to our own call reaches the main even when marked no_reply.
        let v = go(&Item { no_reply: true, ..item("peer_call") }, &State { owner: Some("main".into()), ..state("idle") });
        assert_eq!((v.rule.as_str(), v.target.as_str()), ("owner", "main_now"));
        // An unverified sender never starts a lane.
        let v = go(&Item { unverified: true, ..item("peer_call") }, &state("idle"));
        assert_eq!((v.rule.as_str(), v.target.as_str()), ("unverified", "main_now"));
        // A work order: a worker lane unless the bot has no topics.
        assert_eq!(go(&item("board"), &state("busy")).target, "lane:worker");
        let v = go(&item("board"), &State { worker_topics: Some(false), ..state("busy") });
        assert_eq!((v.rule.as_str(), v.target.as_str()), ("board-main", "main_after_step"));
        // A program outside the roster; an agent's own rule is read first.
        let slack = Item { sender: "iris-slack".into(), no_reply: true, ..item("external") };
        assert_eq!(go(&slack, &state("busy")).target, "lane:reflex");
        let own: Rule = serde_json::from_str(r#"{"id":"legacy:iris-slack-wake","when":{"sender":["iris-slack"]},"to":"main","map":"main","origin":"agent"}"#).unwrap();
        let v = decide(&slack, &state("busy"), &Table::fleet(), &[own]);
        assert_eq!((v.rule.as_str(), v.target.as_str(), v.origin.as_str()), ("legacy:iris-slack-wake", "main_after_step", "agent"));
        // No lane slot free: the verdict says what it waits for.
        assert_eq!(go(&item("peer_call"), &State { lane_free: Some(false), ..state("idle") }).wait, Some("lane_slot"));
    }
}
