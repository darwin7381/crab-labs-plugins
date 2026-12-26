//! A12. Registry state corrected by the main hook edges. The stuck
//! threshold is a view only. It never controls delivery.
use super::util::*;
use serde_json::{json, Value};

pub fn status_of(i: &Value, now: i64, stuck_s: Option<f64>) -> Value {
    let mut extras = json!({"queued_joey":i["queued_joey"]});
    let w = &i["walled"];
    if truthy(w) {
        extras["walled"] = json!({"until":w["until"]});
        if truthy(&w["kind"]) {
            extras["walled"]["kind"] = w["kind"].clone()
        }
    }
    if truthy(&i["compacting"]) {
        extras["compacting"] = json!(true)
    }
    if !array(&i["lanes"]).is_empty() {
        extras["lanes"] = i["lanes"].clone()
    }
    let t = &i["turn"];
    let tool = &t["tool"];
    let timeout = number(&tool["timeout_s"]).filter(|n| *n > 0.);
    let turn = |mut d: Value, full: bool| {
        if truthy(t) {
            d["turn_started_at"] = t["turn_started_at"].clone();
            d["subagents"] = t["subagents"].clone();
            d["tool"] = if truthy(tool) {
                json!({"name":tool["name"],"since":tool["started_at"]})
            } else {
                Value::Null
            };
            if let Some(n) = timeout.filter(|_| full) {
                d["tool"]["timeout_s"] = num(n)
            }
        }
        d
    };
    let out = |state: &str, d: Value| json!({"state":state,"detail":merge(d,&extras),"last_activity_at":i["last_activity_at"]});
    let main = &i["main"];
    if !truthy(main) {
        return out(
            "offline",
            json!({"reason":i["offline"].as_str().unwrap_or("no_registration")}),
        );
    }
    let s = text(&main["status"]);
    let e = &i["edges"];
    let start = e["started_at"].as_i64();
    let end = e["ended_at"].as_i64();
    let closed = end.filter(|end| start.is_none_or(|start| start <= *end));
    if let Some(at) = number(&main["status_at"]).filter(|at| *at > 0.) {
        if let Some(end) = closed.filter(|end| *end as f64 > at && matches!(s, "busy" | "waiting"))
        {
            if now - end < 3000 {
                return out("idle", json!({}));
            }
            let mut d = json!({"registry_stale":s});
            if s == "busy" {
                d["background_agents"] = number(&main["background_agents"])
                    .filter(|n| *n > 0.)
                    .map(num)
                    .unwrap_or(json!(true))
            }
            return out("idle", d);
        }
        if matches!(s, "idle" | "shell")
            && start.is_some_and(|v| v as f64 > at && end.is_none_or(|end| end < v))
        {
            return out("busy", turn(json!({"registry_stale":s}), false));
        }
    }
    match s {
        "waiting" if main["waiting_for"] == "dialog open" && closed.is_some() => {
            out("idle", json!({"dialog_open":true}))
        }
        "idle" => out("idle", json!({})),
        "shell" => out("idle", json!({"background_shell":true})),
        "waiting" => out(
            "waiting",
            turn(json!({"waitingFor":main["waiting_for"]}), true),
        ),
        "busy" => {
            let lim = stuck_s
                .filter(|x| x.is_finite() && *x > 0.)
                .unwrap_or(600.)
                .max((timeout.unwrap_or(0.) * 1.25).round());
            if i["last_activity_at"]
                .as_str()
                .and_then(crate::render::parse_iso)
                .is_some_and(|t| (now - t) as f64 > lim * 1000.)
            {
                out("stuck", turn(json!({"threshold_s":num(lim)}), true))
            } else {
                out("busy", turn(json!({}), true))
            }
        }
        _ => out("busy", turn(json!({"registry_status":s}), true)),
    }
}
pub fn compute(
    input: &Value,
    now: i64,
    stuck_s: Option<f64>,
    queued_only: impl FnOnce() -> usize,
) -> Value {
    let mut v = status_of(input, now, stuck_s);
    if v["detail"]["queued_joey"].as_u64().unwrap_or(0) > 0
        && !matches!(text(&v["state"]), "idle" | "offline")
    {
        v["detail"]["queued_joey"] = json!(safe(queued_only).unwrap_or(0))
    }
    v
}

#[cfg(test)]
mod tests {
    use super::super::tap::*;
    use super::*;
    use std::sync::Mutex;
    #[test]
    fn edge_boundaries() {
        let mut i = json!({"main":{"status":"busy","status_at":1},"last_activity_at":crate::onsen::iso(0),"turn":{"tool":{"name":"Bash","timeout_s":900}},"queued_joey":1});
        assert_eq!(status_of(&i, 1125000, None)["state"], "busy");
        assert_eq!(status_of(&i, 1125001, None)["detail"]["threshold_s"], 1125);
        assert_eq!(compute(&i, 100, None, || 0)["detail"]["queued_joey"], 0);
        i["edges"] = json!({"ended_at":100});
        let a = status_of(&i, 3099, None);
        assert_eq!(a["state"], "idle");
        assert!(a["detail"].get("registry_stale").is_none());
        let b = status_of(&i, 3100, None);
        assert_eq!(b["detail"]["registry_stale"], "busy");
        assert_eq!(b["detail"]["background_agents"], true);
        i["main"] = json!({"status":"waiting","waiting_for":"dialog open","status_at":101});
        assert_eq!(status_of(&i, 3100, None)["detail"]["dialog_open"], true);
        i["main"]["waiting_for"] = json!("permission prompt");
        assert_eq!(status_of(&i, 3100, None)["state"], "waiting");
        i["main"]["status"] = json!("idle");
        i["edges"]["started_at"] = json!(102);
        assert_eq!(status_of(&i, 3100, None)["state"], "busy");
        assert!(status_of(&i, 3100, None)["detail"]["tool"]
            .get("timeout_s")
            .is_none());
    }
    #[test]
    fn hooks_and_tools() {
        let mut t = Tap::default();
        for ev in [
            json!({"event":"PreCompact","pid":42}),
            json!({"sub":true,"pid":42}),
            json!({"pid":43}),
        ] {
            t.main_event(&serde_json::from_value(ev).unwrap(), Some(42), 10)
        }
        assert!(t.compacting(900009));
        assert!(!t.compacting(900010));
        t.main_event(
            &serde_json::from_value(
                json!({"event":"PreToolUse","pid":42,"tool_name":"Bash","tool_timeout_ms":900000}),
            )
            .unwrap(),
            Some(42),
            20,
        );
        assert!(!t.compacting(21));
        let mut g = json!({"state":"in_turn","tool_open":"Bash"});
        assert_eq!(t.turn_detail(&g)["tool"]["timeout_s"], 900);
        g["tool_open"] = json!("Read");
        assert!(t.turn_detail(&g)["tool"]["timeout_s"].is_null());
        let q = [json!({"state":"offered","kind":"joey"})];
        assert_eq!(queued_joey(&q, true), 1);
        assert_eq!(queued_joey(&q, false), 0)
    }
    #[test]
    fn offered_lead_and_rollback() {
        let mut t = Tap::default();
        let gen = |p: &str| json!({"rec":"main","state":"in_turn","prompt_id":p,"ts":"start"});
        let close = json!({"rec":"main","state":"idle","ts":"end"});
        let row = |id: &str| json!({"rec":"msg","id":id,"kind":"joey","person_message_ids":[id],"notif":{"params":{"meta":{"chat_id":"17","message_id":id}}}});
        t.journal(&NoJournal, &gen("p1"), &json!({}), 0);
        t.journal(&NoJournal, &close, &json!({}), 1);
        for (state, id) in [
            ("offered", "42"),
            ("offered", "41"),
            ("bound", "41"),
            ("bound", "42"),
        ] {
            t.journal(
                &NoJournal,
                &row(id),
                &json!({"state":state,"prompt_id":"p2"}),
                2,
            )
        }
        t.journal(&NoJournal, &gen("p2"), &json!({}), 3);
        assert_eq!(t.turn_facts(&gen("p2"), 3)["trigger"]["message_id"], "42");
        t.journal(&NoJournal, &row("42"), &json!({"state":"done"}), 4);
        t.journal(&NoJournal, &close, &json!({}), 5);
        assert_eq!(t.last["id"], "p2");
        assert_eq!(t.facts.pending_later(), 1);
        t.journal(&NoJournal, &gen("p2"), &json!({}), 6);
        t.journal(
            &NoJournal,
            &row("42"),
            &json!({"state":"bound","reason":"turn_continued"}),
            7,
        );
        assert_eq!(t.last["id"], "p1");
        assert_eq!(t.facts.pending_later(), 0);
    }
    #[test]
    fn lane_really_ran() {
        struct J(Mutex<Vec<Value>>);
        impl Journal for J {
            fn ended(&self, t: &Value) {
                self.0.lock().unwrap().push(t.clone())
            }
        }
        let j = J(Mutex::default());
        let mut t = Tap::default();
        t.allow.ids.push("7".into());
        let r = json!({"rec":"run","id":"r","ev":{"source":"telegram","meta":{"user_id":7,"chat_id":17,"message_id":42}},"steered":[{"btcc_msg_id":"33"}],"reason":"normal"});
        for state in ["exited", "running", "exited", "exited"] {
            t.journal(&j, &r, &json!({"state":state}), 1)
        }
        let v = j.0.lock().unwrap();
        assert_eq!(v.len(), 1);
        assert_eq!(v[0]["bound"], json!(["42", "33"]));
        assert_eq!(v[0]["outcome"], "done")
    }
}
