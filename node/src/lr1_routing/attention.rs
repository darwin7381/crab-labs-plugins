//! A18. Use the original work and clock, including opened or steered mail.
use super::{journal::Journal, state::State, timing::date, *};
pub const MINUTE: i64 = 60_000;
pub const HOUR: i64 = 60 * MINUTE;
pub const MERGE_MS: i64 = 5 * MINUTE;
pub const WAIT_LIMIT: i64 = 15 * MINUTE;
#[derive(Default, Clone, Copy, Debug, PartialEq)]
pub struct Wakes {
    pub hour: usize,
    pub last_10m: usize,
}
impl Wakes {
    pub fn count(times: &[i64], now: i64) -> Self {
        let mut w = Self::default();
        let start = now.div_euclid(HOUR) * HOUR;
        for &t in times.iter().filter(|&&t| t <= now) {
            if t >= start {
                w.hour += 1
            }
            if t > now - 10 * MINUTE {
                w.last_10m += 1
            }
        }
        w
    }
    pub fn delay(&self) -> i64 {
        if self.last_10m >= 3 || self.hour >= 12 {
            15 * MINUTE
        } else {
            5 * MINUTE
        }
    }
    pub fn line(&self) -> String {
        format!(
            "交接喚醒主線 本小時 {} 次，近 10 分鐘 {} 次",
            self.hour, self.last_10m
        )
    }
}
impl Journal {
    pub fn handoff_wakes(&self, since: i64) -> Res<Vec<i64>> {
        self.check()?;
        if self.rebuilding {
            return Err("lane projections are rebuilding".into());
        }
        let mut times = self
            .db
            .prepare("SELECT at_ms FROM handoff_wakes WHERE at_ms>? ORDER BY at_ms")?
            .query_map([since], |r| r.get(0))?
            .collect::<Result<Vec<_>, _>>()?;
        for row in self.pending("msg") {
            times.extend(
                list(&row["handoff_wakes"])
                    .iter()
                    .map(number)
                    .filter(|t| *t > since),
            )
        }
        times.sort_unstable();
        Ok(times)
    }
}
pub fn label(v: &V) -> String {
    s(v).split_whitespace().collect::<Vec<_>>().join(" ")
}
pub fn person_or_halt(k: &str) -> bool {
    matches!(
        k,
        "human"
            | "guest"
            | "person_message"
            | "person_edit"
            | "joey"
            | "joey_tg"
            | "joey_edit"
            | "joey_form"
            | "telegram"
            | "halt"
            | "halted"
            | "stop"
            | "stopped"
            | "wd_stall"
            | "wd_down"
    )
}
pub fn alert(k: &str) -> bool {
    matches!(
        k,
        "alert"
            | "critical"
            | "alert-critical"
            | "alert-info"
            | "mesh-alert"
            | "mesh-alert-critical"
            | "mesh-alert-info"
    )
}
pub fn call(k: &str) -> bool {
    matches!(k, "peer_call" | "mesh-peer-call" | "call")
}
fn failed(k: &str) -> bool {
    matches!(k, "failed" | "stuck" | "timeout")
}
fn signal(k: &str) -> bool {
    person_or_halt(k) || alert(k) || k == "failure" || failed(k)
}
pub fn person(k: &str) -> bool {
    matches!(k, "human" | "guest")
}
pub fn plan(args: &V, origin: &V, at: i64, tz: &str) -> Res<V> {
    let choice = &args["urgency"];
    if !choice.is_null() && choice != "now" && choice != "can_wait" {
        return Err("handoff_main: urgency must be now or can_wait".into());
    }
    let mut due = date(&label(&args["deadline"]));
    if !args["deadline"].is_null() && due.is_none() {
        return Err("handoff_main: deadline must be a timestamp".into());
    }
    let (kind, line, text) = (s(&origin["kind"]), s(&origin["line"]), s(&args["text"]));
    let mail = line == "mail" || matches!(kind, "mail" | "peer_mail" | "mesh-peer-mail");
    let body = if mail {
        timing::parse(text, at, "", tz).and_then(|t| date(s(&t["at"])))
    } else {
        None
    };
    due = due
        .into_iter()
        .chain(body)
        .chain(date(s(&origin["deadline"])))
        .chain(list(&origin["deadlines"]).iter().filter_map(|t| date(s(t))))
        .min();
    let express = yes(&origin["express"]) || text.contains("【特急】");
    let immediate = express
        || due.is_some_and(|d| d - HOUR <= at)
        || choice != "can_wait"
        || signal(kind)
        || call(kind)
        || yes(&origin["waiting"])
        || yes(&origin["failed"])
        || if matches!(kind, "scheduled" | "schedule" | "mesh-scheduled") {
            failed(s(&origin["status"]))
        } else {
            line == "call"
        };
    let routine = if alert(kind) {
        matches!(line, "mail" | "feed")
    } else {
        yes(&origin["noReply"]) && !call(kind) && line != "call"
    };
    let hold = choice == "can_wait" && routine && !express && !person_or_halt(kind);
    let name = |k: &str| {
        let l = label(&args[k]);
        if l.is_empty() {
            string(&origin[k])
        } else {
            l
        }
    };
    let mut plan = json!({"at":at,"urgency":if immediate{"now"}else{"can_wait"},"interruptCountdown":immediate&&!hold,
        "peer":name("peer").to_lowercase(),"key":name("key"),"source":name("source")});
    if let Some(t) = due {
        plan["deadline"] = json!(t)
    }
    Ok(plan)
}
pub fn can_wait(h: &V, now: i64) -> bool {
    h["urgency"] == "can_wait" && (h["deadline"].is_null() || now < number(&h["deadline"]) - HOUR)
}
pub fn wait_limit(h: &V) -> i64 {
    if h["urgency"] == "can_wait" {
        number(&h["at"]).saturating_add(WAIT_LIMIT)
    } else {
        i64::MAX
    }
}
pub fn wait_for_stop(h: &V, now: i64) -> bool {
    can_wait(h, now) && now < wait_limit(h)
}
pub fn same_matter(a: &V, b: &V, now: i64) -> bool {
    yes(&a["key"])
        && yes(&a["peer"])
        && a["peer"] == b["peer"]
        && a["key"] == b["key"]
        && a["urgency"] == b["urgency"]
        && can_wait(a, now) == can_wait(b, now)
        && number(&a["at"]).abs_diff(number(&b["at"])) <= MERGE_MS as u64
}
pub fn run_events(work: &V) -> Vec<&V> {
    let mut seen = HashSet::new();
    work.get("ev")
        .into_iter()
        .chain(list(&work["extra"]))
        .chain(list(&work["steered"]))
        .filter(|e| seen.insert(s(&e["id"])))
        .collect()
}
fn choose<'a>(vals: &[&'a V]) -> &'a V {
    vals.iter().copied().find(|v| yes(v)).unwrap_or(&V::Null)
}
impl State {
    pub fn promise_min(&self) -> i64 {
        self.conf.lanes_handoff_reply_min.unwrap_or(30)
    }
    pub fn handoff_due(&self, h: &V, now: i64) -> i64 {
        let delay = if can_wait(h, now) {
            self.wakes(now).delay()
        } else {
            0
        };
        (now + delay + self.conf.lanes_handoff_fallback_ms.unwrap_or(300_000)).min(wait_limit(h))
    }
    pub fn wakes(&self, now: i64) -> Wakes {
        Wakes::count(&self.delivery.wake_times, now)
    }
    pub fn lane_handoff(
        &mut self,
        tok: &V,
        lane: &V,
        args: &V,
        work: &mut V,
        steer: impl FnOnce(&str, &mut V),
        now: i64,
    ) -> Res<V> {
        let event = self
            .journal
            .get("event", s(&tok["evId"]))?
            .unwrap_or_default();
        let mut joey =
            tok["trigger"] == "joey" || tok["cls"] == "joey" || work["ev"]["source"] == "telegram";
        if !joey {
            steer(s(&tok["lane"]), work);
            joey = run_events(work).iter().any(|ev| ev["source"] == "telegram")
        }
        let incoming = &work["ev"];
        let first = &event["onsen_items"][0];
        let mail = coalesce(&[
            &incoming["mail_id"],
            &first["mail_id"],
            &tok["decision"]["mail_id"],
        ]);
        let ticket = &incoming["refs"]["ticket"];
        let opened: Vec<_> = entries(&tok["mailSeen"])
            .map(|(_, m)| m)
            .filter(|m| yes(&m["opened"]))
            .collect();
        let bound = run_events(work);
        let refs: Vec<_> = list(coalesce(&[&event["onsen_items"], &incoming["onsen_items"]]))
            .iter()
            .chain(bound.iter().skip(1).flat_map(|e| list(&e["onsen_items"])))
            .collect();
        let human = joey
            || event["class"] == "joey"
            || refs
                .iter()
                .any(|r| mesh::person(r) || person(s(&r["from_kind"])))
            || bound.iter().any(|e| {
                person(s(coalesce(&[
                    &e["from_kind"],
                    &e["meta"]["from_kind"],
                    &e["queue_sender"]["from_kind"],
                ])))
            });
        let urgent = yes(&tok["critical"])
            || matches!(s(&event["class"]), "critical" | "alert")
            || event["call"]["kind"] == "alert"
            || bound
                .iter()
                .any(|e| e["item_kind"] == "alert" || e["wake"] == "stall")
            || refs.iter().any(|r| r["kind"] == "alert");
        let schedule = event["class"] == "scheduled"
            || event["call"]["kind"] == "scheduled"
            || tok["cls"] == "scheduled" && !yes(&tok["followup"])
            || incoming["item_kind"] == "scheduled"
            || first["kind"] == "schedule";
        let is_call = event["call"]["kind"] == "peer_call"
            || refs.iter().any(|r| r["kind"] == "call")
            || bound.iter().enumerate().any(|(i, e)| {
                e["item_kind"] == "peer_call"
                    || i != 0 && e["line"] == "call" && e["item_kind"] != "scheduled"
            });
        let safety = bound.iter().map(|e| s(&e["item_kind"])).find(|k| signal(k));
        let kind = if human {
            "human"
        } else if urgent {
            "alert"
        } else if let Some(k) = safety {
            k
        } else if is_call {
            "call"
        } else if schedule {
            "scheduled"
        } else if incoming["wake"] == "mail" {
            "mail_ring"
        } else {
            s(coalesce(&[
                &incoming["item_kind"],
                &first["kind"],
                &tok["trigger"],
            ]))
        };
        let mut deadlines = vec![event["body_deadline"]["at"].clone()];
        deadlines.extend(
            opened
                .iter()
                .chain(refs.iter())
                .map(|r| r["deadline"].clone()),
        );
        let tz = self.conf.lanes_tz.as_deref().unwrap_or("");
        for e in &bound {
            if !yes(&e["wake"]) && keys::peer_mail(e) {
                let timing = if e["mail_timing"].is_null() {
                    self.timing.read_time(&json!({"body":e["text"],"sent_at":coalesce(&[&e["sent_at"],&e["meta"]["ts"]]),"sender_tz":e["sender_tz"],"deadline":e["deadline"]}),now,tz)
                } else {
                    e["mail_timing"].clone()
                };
                deadlines.push(timing["read_by"].clone())
            } else {
                deadlines.push(e["deadline"].clone())
            }
        }
        let express = opened.iter().any(|m| yes(&m["express"]))
            || bound
                .iter()
                .any(|e| s(coalesce(&[&e["ledger_text"], &e["text"]])).contains("【特急】"))
            || s(&event["text"]).contains("【特急】");
        let incident = choose(&[&incoming["refs"]["incident"], &incoming["incident_key"]]);
        let key = if yes(ticket) {
            format!("ticket:{}", string(ticket))
        } else if yes(mail) {
            format!("mail:{}", string(mail))
        } else if yes(incident) {
            string(incident)
        } else if yes(&first["onsen_item_id"]) {
            format!("item:{}", string(&first["onsen_item_id"]))
        } else {
            String::new()
        };
        let source = [
            s(choose(&[
                &incoming["item_kind"],
                &first["kind"],
                &tok["trigger"],
            ])),
            s(&lane["id"]),
        ]
        .into_iter()
        .filter(|k| !k.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
        plan(
            args,
            &json!({"kind":kind,"line":if yes(&incoming["wake"]){&V::Null}else{&incoming["line"]},
            "noReply":yes(&incoming["no_reply"])||incoming["meta"]["no_reply"]=="true","status":coalesce(&[&incoming["run_status"],&event["run_status"]]),
            "failed":event["outcome"]=="failed"||yes(&work["stuckRestart"]),"waiting":refs.iter().any(|r|r["waiter"]=="joey"),
            "express":express,"deadlines":deadlines,"peer":choose(&[&incoming["mail_from"],&event["from"],&incoming["from"]]),"key":key,"source":source}),
            now,
            tz,
        )
    }
}

#[test]
fn rolling_wakes_and_due_window() -> Res<()> {
    let t = date("2026-03-12T10:01:00Z").unwrap();
    let w = Wakes::count(
        &[t - 10 * MINUTE, t - 6 * MINUTE, t - 4 * MINUTE, t, t + 5],
        t,
    );
    assert_eq!(w.line(), "交接喚醒主線 本小時 1 次，近 10 分鐘 3 次");
    assert_eq!(w.delay(), 15 * MINUTE);
    let a = json!({"urgency":"can_wait","deadline":"2026-03-12T15:00:00Z"});
    let h = plan(
        &a,
        &json!({"kind":"mail","deadlines":["2026-03-12T11:00:00Z"]}),
        t - MINUTE,
        "",
    )?;
    assert_eq!(h["urgency"], "now");
    let h = plan(&a, &json!({"kind":"alert","line":"feed"}), t, "")?;
    assert_eq!(h["interruptCountdown"], false);
    let p = temp();
    let mut st = State::test(&p)?;
    let mut work = json!({"ev":{"id":"a","item_kind":"scheduled","line":"call","run_status":"failed","refs":{"ticket":"X"}}});
    let tok = json!({"evId":"a","cls":"scheduled"});
    let h = st.lane_handoff(&tok, &V::Null, &a, &mut work, |_, _| {}, t)?;
    assert_eq!(h["urgency"], "now");
    assert_eq!(h["key"], "ticket:X");
    work["ev"]["run_status"] = json!("ok");
    let h = st.lane_handoff(&tok, &V::Null, &a, &mut work, |_, _| {}, t)?;
    assert!(wait_for_stop(&h, t));
    assert!(!wait_for_stop(&h, t + WAIT_LIMIT));
    let h = st.lane_handoff(
        &tok,
        &V::Null,
        &a,
        &mut work,
        |_, w| w["steered"] = json!([{"id":"b","source":"telegram"}]),
        t,
    )?;
    assert_eq!(h["urgency"], "now");
    fs::remove_dir_all(p)?;
    Ok(())
}
