//! A20. Priority of evidence in the local status view.
use super::{
    diagnostics::redact,
    judge::{gone, round2, Verdict},
    reader::Selection,
    screen::{screen_activity, Regions, ScreenFacts},
    util::*,
};
use crate::onsen::iso;
use serde_json::{json, Value};
use std::collections::HashMap;
#[derive(Default)]
pub struct Since(HashMap<String, (String, i64)>);
impl Since {
    pub fn at(&mut self, key: &str, val: &str, now: i64) -> i64 {
        if let Some((prev, at)) = self.0.get(key) {
            if prev == val {
                return *at;
            }
        }
        self.0.insert(key.into(), (val.into(), now));
        now
    }
}
pub fn cleared_limit(w: &Value) -> Option<&str> {
    if truthy(&w["walled"]) || !truthy(&w["text"]) {
        return None;
    }
    (w["clearedMs"].as_i64()? >= w["lastWallMs"].as_i64().or_else(|| w["sinceMs"].as_i64())?)
        .then(|| text(&w["text"]))
}
fn pick(v: &Value, keys: &[&str]) -> Value {
    let mut o = json!({});
    for &k in keys {
        if let Some(x) = v.get(k) {
            o[k] = x.clone()
        }
    }
    o
}
fn program(p: &Value) -> Value {
    let mut v = p.clone();
    v["detail"]["judged_by"] = json!("program");
    v
}
fn program_verdict(st: &Regions, f: Option<&ScreenFacts>) -> Option<Verdict> {
    if let Some(f) = f.filter(|f| f.menu_open && !st.has_input_box) {
        return Some(Verdict::program(
            "waiting_for_human",
            f.menu_kind.unwrap_or("other"),
        ));
    }
    let (busy, compacting) = screen_activity(st);
    busy.then(|| Verdict::program(if compacting { "compacting" } else { "working" }, "none"))
}
fn no_pct(t: &str) -> String {
    re!(r"\d+(?:[.,]\d+)?\s*%").sub(&redact(t), "#%")
}
fn menu_detail(v: &Verdict, st: &Regions, f: Option<&ScreenFacts>) -> Value {
    let question = f.map(|f| f.question.as_str()).filter(|q| !q.is_empty());
    let q = no_pct(
        question
            .or(if st.has_input_box {
                st.above_input_box.as_deref()
            } else {
                st.screen_bottom.as_deref()
            })
            .unwrap_or(""),
    );
    let waiting = if question.is_none() {
        cut(&q, 200)
    } else if q.chars().count() > 300 {
        format!(
            "{}…{}",
            cut(&q, 100),
            q.chars().skip(q.chars().count() - 199).collect::<String>()
        )
    } else {
        q
    };
    let kind = if v.state == "waiting_for_human" && v.menu != "none" && v.menu != "other" {
        v.menu.as_str()
    } else {
        f.and_then(|f| f.menu_kind).unwrap_or(
            if v.state != "waiting_for_human" || v.menu == "none" {
                "other"
            } else {
                &v.menu
            },
        )
    };
    let mut detail = json!({"waitingFor":kind,"waiting_text":waiting});
    if let Some(f) = f.filter(|f| !f.options.is_empty()) {
        detail["menu_options"] = Value::Array(
            f.options
                .iter()
                .map(|o| json!({"n":o.n,"text":cut(&no_pct(&o.text),200),"cursor":o.cursor}))
                .collect(),
        )
    }
    if let Some(raw) = &v.menu_raw {
        detail["menu_raw"] = json!(raw)
    }
    detail
}
pub fn record_view(
    sel: &Selection,
    p: &Value,
    now: i64,
    since: Option<&mut Since>,
    grace: Option<f64>,
    cleared: Option<&str>,
) -> Value {
    if sel.disabled {
        return p.clone();
    }
    let st = sel.sample.as_ref().map(|s| &s.parts.st);
    compose(
        sel.verdict.as_deref(),
        st,
        p,
        sel,
        now,
        since,
        grace,
        cleared,
    )
}
pub fn publish_view(v: &Verdict, st: &Regions, p: &Value) -> Value {
    compose(
        Some(v),
        Some(st),
        p,
        &Selection::default(),
        crate::now_ms(),
        None,
        None,
        None,
    )
}
fn compose(
    judged: Option<&Verdict>,
    st: Option<&Regions>,
    p: &Value,
    sel: &Selection,
    now: i64,
    since: Option<&mut Since>,
    grace: Option<f64>,
    cleared: Option<&str>,
) -> Value {
    if gone(p) {
        return program(p);
    }
    let facts = sel
        .sample
        .as_ref()
        .filter(|_| st.is_some())
        .map(|s| &s.facts);
    let v = judged
        .filter(|v| {
            !(v.state == "waiting_for_human"
                && st.is_some_and(|s| s.has_input_box)
                && facts.is_some_and(|f| f.usage_notice))
        })
        .cloned()
        .or_else(|| program_verdict(st?, facts));
    let pd = &p["detail"];
    let idle = p["state"] == "idle" && pd["registry_stale"].is_null() && pd["dialog_open"] != true;
    let idle_since =
        since.map(|s| s.at("registry_file_idle", if idle { "idle" } else { "not" }, now));
    let mut seen = json!({});
    if let Some(c) = sel.sample.as_ref().filter(|s| s.look) {
        seen["screen"] = json!({"hash":c.hash,"seen_at":iso(c.at)})
    }
    if let (Some(v), Some(at)) = (&v, idle_since) {
        let ms = (now - at) as f64;
        if idle
            && st.is_some()
            && matches!(v.state.as_str(), "working" | "compacting")
            && ms
                >= grace
                    .filter(|n| n.is_finite() && *n >= 0.)
                    .unwrap_or(60000.)
        {
            let mut out = program(p);
            seen["screen_overruled"] =
                json!({"said":v.state,"by":v.by,"registry_idle_s":num((ms/1000.).round())});
            out["detail"] = merge(out["detail"].take(), &seen);
            return out;
        }
    }
    if let Some(t) = facts
        .and_then(|f| f.input_typed)
        .filter(|_| st.is_some_and(|r| r.has_input_box))
    {
        seen["input_typed"] = json!(t)
    }
    let registering = p["state"] == "offline"
        && pd["reason"] == "no_registration"
        && (v.is_some() || sel.alive == Some(true));
    let mut base = pick(pd, &["queued_joey", "walled", "lanes"]);
    if p["state"] == "offline" {
        base["program_offline"] = pd["reason"].clone()
    }
    let (Some(v), Some(st)) = (v, st) else {
        if !registering {
            let mut pv = program(p);
            pv["detail"] = merge(pv["detail"].take(), &seen);
            return pv;
        }
        base["judged_by"] = json!("program");
        return json!({"state":"starting","detail":merge(base,&seen),"last_activity_at":p["last_activity_at"]});
    };
    let turn = if matches!(text(&p["state"]), "busy" | "stuck" | "waiting") {
        pick(pd, &["turn_started_at", "tool"])
    } else {
        json!({})
    };
    seen["judged_by"] = json!(v.by);
    seen["judge_p"] = num(round2(v.p));
    let out = |state: &str, detail: Value| json!({"state":state,"detail":merge(detail,&seen),"last_activity_at":p["last_activity_at"]});
    let md = if v.state == "waiting_for_human"
        || facts.is_some_and(|f| f.menu_open) && !st.has_input_box
    {
        menu_detail(&v, st, facts)
    } else {
        json!({})
    };
    if registering || v.state == "starting" {
        return out("starting", merge(base, &md));
    }
    if v.state == "usage_limit"
        && !truthy(&pd["walled"])
        && cleared.filter(|s| !s.is_empty()).is_some_and(|s| {
            squash(&format!(
                "{}\n{}",
                st.above_input_box.as_deref().unwrap_or(""),
                st.screen_bottom.as_deref().unwrap_or("")
            ))
            .contains(&squash(s))
        })
    {
        base["cleared_limit_on_screen"] = json!(true);
        return out("idle", base);
    }
    if v.state == "usage_limit" || truthy(&pd["walled"]) {
        base["walled"] = json!({"until":pd["walled"]["until"]});
        if truthy(&pd["walled"]["kind"]) {
            base["walled"]["kind"] = pd["walled"]["kind"].clone()
        }
        return out("walled", merge(base, &md));
    }
    let c = st.counted_by_program;
    match v.state.as_str() {
        "waiting_for_human" => out("waiting", merge(merge(md, &turn), &base)),
        "compacting" => {
            base["compacting"] = json!(true);
            out("busy", merge(base, &turn))
        }
        "working" => {
            base["subagents"] = json!(c.running_agents);
            if p["state"] == "stuck" {
                base["threshold_s"] = pd["threshold_s"].clone();
                out("stuck", merge(base, &turn))
            } else {
                out("busy", merge(base, &turn))
            }
        }
        "idle_background_running" => {
            base["background"] = json!({"agents":c.running_agents,"shells":c.shells,"monitors":c.monitors,"tasks":c.background_tasks});
            out("idle", base)
        }
        "interrupted" => {
            base["interrupted"] = json!(true);
            out("idle", base)
        }
        _ => out("idle", base),
    }
}
