//! One member's standing conversation with Onsen: confirm take mode, listen
//! for what waits, keep the status record and the leases fresh.

use std::{
    sync::{atomic::{AtomicBool, Ordering}, Arc},
    time::Duration,
};

use serde_json::{json, Value};

use crate::{
    agent::{Handle, Status},
    onsen::{code_of, iso, Member, PeekFail, Probe},
};

pub fn start(member: Arc<Member>, agent: Handle) {
    let taking = Arc::new(AtomicBool::new(false));
    crate::commands::node::start(agent.commands.clone(), taking.clone()); // [c1] A2
    tokio::spawn(member.clone().run_outbox());
    tokio::spawn(observe(member.clone(), agent.clone(), taking.clone()));
    tokio::spawn(listen(member, agent, taking));
}

async fn listen(member: Arc<Member>, agent: Handle, taking: Arc<AtomicBool>) {
    loop {
        taking.store(false, Ordering::Relaxed);
        agent.screen.authority(&member, false); // [s2] A34
        if let Probe::NotYet(wait) = member.probe().await {
            tokio::time::sleep(wait).await;
            continue;
        }
        tracing::info!("{}: Onsen confirms take mode for {}", member.name, member.connector);
        member.lg3.start(&member); // [g3] A47–48
        taking.store(true, Ordering::Relaxed);
        crate::commands::node::ready(agent.commands.clone()); // [c1] A2
        agent.screen.authority(&member, true); // [s2] A34
        let mut changed_after: Option<String> = None;
        'pass: while taking.load(Ordering::Relaxed) {
            // Looking is never held back: a person's message is delivered from what is listed here, whatever is still owed
            // to Onsen (the owner's ruling). Asking Onsen for a program's row is what waits for the reports (`may_take`).
            let (mut cursor, mut first): (Option<String>, Option<String>) = (None, None);
            loop {
                let page = tokio::select! { // [p7] S20
                    _ = member.pf7_revisit.notified() => { changed_after = None; continue 'pass; }, // [p7] S20
                    page = member.peek(changed_after.as_deref(), cursor.as_deref()) => page, // [p7] S20
                }; // [p7] S20
                if !taking.load(Ordering::Relaxed) { break 'pass; } // [p7] S19
                match page { // [p7] S20
                    Ok(page) => {
                        first = first.or(page.changed_after);
                        if !page.rows.is_empty() {
                            agent.waiting(page.rows).await;
                        }
                        match page.next_cursor {
                            Some(next) => cursor = Some(next),
                            None => break,
                        }
                    }
                    Err(PeekFail::Mode) => break 'pass,
                    Err(PeekFail::Again(e)) => {
                        tracing::warn!("{}: {e}", member.name);
                        tokio::time::sleep(Duration::from_secs(2)).await;
                        continue 'pass;
                    }
                }
            }
            changed_after = first.or(changed_after);
        }
    }
}

/// The status record goes out when it changes and every 15 seconds. Each one renews the lease of the claims it lists.
async fn observe(member: Arc<Member>, agent: Handle, taking: Arc<AtomicBool>) {
    if agent.screen.configured() { return crate::scr2_::feed::run(member, agent, taking).await; } // [s2] A34 A35
    let mut status = agent.status.clone();
    let mut refused = String::new();
    // The record is the agent's own account of itself, and it renews every claim it lists. One that the agent could
    // not have refreshed is sent once more at most (onsen-observation.ts: a beat's fallback, never a second one).
    let mut fresh = std::time::Instant::now();
    loop {
        let now = status.borrow_and_update().clone();
        let now = crate::scr3_screen::control::with_held(&agent, now); // [s3]
        if agent.alive(Duration::from_millis(1000)).await {
            fresh = std::time::Instant::now();
        }
        let stale = fresh.elapsed() > Duration::from_secs(16);
        if stale {
            tracing::warn!("{}: the agent has not answered for {} s: its status record is not sent again, so its claims are not renewed from a stale account", member.name, fresh.elapsed().as_secs());
        }
        if taking.load(Ordering::Relaxed) && !stale {
            match member.observation(body(&now), &now.held).await {
                Ok((200, _)) => refused.clear(),
                Ok((409, answer)) if code_of(&answer) == "not_current_connector" => taking.store(false, Ordering::Relaxed),
                Ok((code, answer)) => {
                    let why = format!("{code} {} {}", code_of(&answer), answer["error"]["message"].as_str().unwrap_or(""));
                    if why != refused {
                        tracing::warn!("{}: Onsen refused the status record: {why}", member.name);
                        refused = why;
                    }
                }
                Err(_) => {}
            }
        }
        tokio::select! {
            changed = status.changed() => {
                if changed.is_err() {
                    return;
                }
                // Several changes within one moment are one record.
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            _ = tokio::time::sleep(Duration::from_secs(15)) => {}
        }
    }
}

/// The status record of one agent, in the shape Onsen's contract gives it. Unknown is null, never a guess.
pub fn body(s: &Status) -> Value {
    let time = |ms: i64| if ms > 0 { json!(iso(ms)) } else { Value::Null };
    // Hook events prove a live session even while its stream is reconnecting.
    let online = s.stream || s.phase == "turn";
    let (activity, turn, doing, blockers) = match s.phase {
        // Offline is offline for every session: nothing is claimed about what it does.
        _ if !online => ("unknown", Value::Null, Value::Null, json!([])),
        "turn" => {
            // Times this program did not see (it started while the turn ran) fall back to when it first saw the turn:
            // Onsen refuses a record with a time missing, and a refused record renews no claim.
            let seen = match s.turn_since.max(s.since) {
                0 => crate::now_ms(),
                at => at,
            };
            let doing = match &s.tool {
                Some(tool) => json!({ "kind": "tool", "tool": tool, "since": time(if s.tool_since > 0 { s.tool_since } else { seen }) }),
                None => json!({ "kind": "thinking", "tool": null, "since": time(seen) }),
            };
            // A turn whose prompt id is not known (this program started while it ran) still has an id of its own: Onsen
            // refuses a record whose turn has none, and a refused record renews no claim.
            let id = s.turn.clone().unwrap_or_else(|| format!("turn-{seen}"));
            ("running", json!({ "id": id, "started_at": time(seen), "trigger": { "kind": "other" } }), doing, json!([]))
        }
        "idle" => ("idle", Value::Null, Value::Null, json!([])),
        "walled" => (
            "idle",
            Value::Null,
            Value::Null,
            json!([{ "id": format!("main:usage_limit:-:{}", s.since), "reason": "usage_limit", "since": time(s.since), "until": null,
                     "menu_kind": null, "assignee": null, "action_id": null, "summary": null }]),
        ),
        // Connected, and no event yet: starting. A starting main is idle, never "processing".
        _ => ("idle", Value::Null, Value::Null, json!([])),
    };
    let last_turn = match &s.last_turn {
        Some((id, outcome, at)) => json!({ "id": id, "outcome": outcome, "ended_at": time(*at) }),
        None => Value::Null,
    };
    json!({
        "presence": if online { "online" } else { "offline" },
        "presence_reason": if online { Value::Null } else { json!("disconnected") },
        "lifecycle": if !online { "stopped" } else if s.phase == "unknown" { "starting" } else { "ready" },
        "main_session_id": "main",
        "sessions": [{ "id": "main", "kind": "main", "thread_id": null, "activity": activity, "activity_since": time(s.since),
                       "turn": turn, "doing": doing, "blockers": blockers, "last_turn": last_turn }],
        "background": null,
        "queue": { "pending": s.pending, "unread_by_member": null },
        "last_activity_at": time(s.since.max(s.turn_since).max(s.tool_since)),
        "evidence": { "source": "runtime", "confidence": null },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_running_turn_has_a_turn_and_a_doing() {
        let s = Status { phase: "turn", since: 1000, turn: Some("p1".into()), turn_since: 2000, tool: Some("Bash".into()), tool_since: 3000, stream: true, ..Default::default() };
        let b = body(&s);
        assert_eq!(b["sessions"][0]["activity"], "running");
        assert_eq!(b["sessions"][0]["turn"]["id"], "p1");
        assert_eq!(b["sessions"][0]["doing"]["tool"], "Bash");
        assert_eq!(b["presence"], "online");
    }

    #[test]
    fn the_combinations_the_contract_allows() {
        // Not connected: offline, stopped, and nothing said about the session.
        let b = body(&Status { phase: "idle", since: 1000, ..Default::default() });
        assert_eq!((b["presence"].as_str(), b["lifecycle"].as_str(), b["sessions"][0]["activity"].as_str()), (Some("offline"), Some("stopped"), Some("unknown")));
        assert_eq!(b["presence_reason"], "disconnected");
        // Connected before any event: starting, with an idle main.
        let b = body(&Status { phase: "unknown", stream: true, ..Default::default() });
        assert_eq!((b["presence"].as_str(), b["lifecycle"].as_str(), b["sessions"][0]["activity"].as_str()), (Some("online"), Some("starting"), Some("idle")));
        // Idle may carry a blocker: at the usage limit there is no turn, and no new input is taken.
        let b = body(&Status { phase: "walled", stream: true, since: 5, ..Default::default() });
        assert_eq!(b["sessions"][0]["activity"], "idle");
        assert_eq!(b["sessions"][0]["blockers"][0]["reason"], "usage_limit");
        assert!(b["sessions"][0]["turn"].is_null());
    }
}
