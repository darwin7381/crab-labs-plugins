//! A58. Attention affects only handovers. No main message passes through here.
use super::*;
use crate::wake;
const HOUR: i64 = 3600000;
fn person(k: &str) -> bool {
    matches!(k, "human" | "guest")
}
fn halt(k: &str) -> bool {
    person(k)
        || matches!(
            k,
            "person_message"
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
fn alert(k: &str) -> bool {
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
fn call(k: &str) -> bool {
    matches!(k, "peer_call" | "mesh-peer-call" | "call")
}
fn failed(k: &str) -> bool {
    matches!(k, "failed" | "stuck" | "timeout")
}
fn safety(k: &str) -> bool {
    halt(k) || alert(k) || failed(k) || k == "failure"
}
pub fn can_wait(h: &V, now: i64) -> bool {
    h["urgency"] == "can_wait" && h["deadline"].as_i64().is_none_or(|d| now < d - HOUR)
}
pub fn limit(h: &V) -> i64 {
    if h["urgency"] == "can_wait" {
        num(&h["at"]) + 900000
    } else {
        i64::MAX
    }
}
pub fn wait_for_stop(h: &V, now: i64) -> bool {
    can_wait(h, now) && now < limit(h)
}
pub fn counts(times: &[i64], now: i64) -> (usize, usize) {
    let count = |since: i64| times.iter().filter(|&&t| t <= now && t >= since).count();
    (count(now.div_euclid(HOUR) * HOUR), count(now - 600000 + 1))
}
pub fn wake_line(hour: usize, last: usize) -> String {
    format!("交接喚醒主線 本小時 {hour} 次，近 10 分鐘 {last} 次")
}
impl Agent {
    pub fn handoff_due(&self, h: &V) -> i64 {
        let delay = if can_wait(h, self.now()) {
            let w = self.local("main.handoffWakes", V::Null);
            if num(&w["last_10m"]) >= 3 || num(&w["hour"]) >= 12 {
                900000
            } else {
                300000
            }
        } else {
            0
        };
        (self.now() + delay + self.conf.lanes_handoff_fallback_ms.unwrap_or(300000)).min(limit(h))
    }
    pub fn plan(&self, a: &V, o: &V) -> Result<V, String> {
        let now = self.now();
        let wait = a["urgency"] == "can_wait";
        if !a["urgency"].is_null() && !wait && a["urgency"] != "now" {
            return Err("handoff_main: urgency must be now or can_wait".into());
        }
        let mut due = date(&squash(s(&a["deadline"])));
        if !a["deadline"].is_null() && due.is_none() {
            return Err("handoff_main: deadline must be a timestamp".into());
        }
        let k = s(&o["kind"]);
        let mail = o["line"] == "mail" || matches!(k, "mail" | "peer_mail" | "mesh-peer-mail");
        let mut consider = |v: &V| {
            if let Some(t) = date(s(v)) {
                due = Some(t.min(due.unwrap_or(i64::MAX)))
            }
        };
        if mail {
            consider(&timing::parse(s(&a["text"]), now, "", self.tz())["at"])
        }
        consider(&o["deadline"]);
        for v in list(&o["deadlines"]) {
            consider(v)
        }
        let express = yes(&o["express"]) || s(&a["text"]).contains("【特急】");
        let immediate = !wait
            || express
            || due.is_some_and(|d| d - HOUR <= now)
            || safety(k)
            || call(k)
            || yes(&o["waiting"])
            || yes(&o["failed"])
            || if matches!(k, "scheduled" | "schedule" | "mesh-scheduled") {
                failed(s(&o["status"]))
            } else {
                o["line"] == "call"
            };
        let routine = if alert(k) {
            matches!(s(&o["line"]), "mail" | "feed")
        } else {
            yes(&o["noReply"]) && !call(k) && o["line"] != "call"
        };
        let hold = wait && routine && !express && !halt(k);
        let label = |key: &str| {
            let v = squash(s(&a[key]));
            if v.is_empty() {
                text(&o[key])
            } else {
                v
            }
        };
        let mut p = json!({"at":now,"urgency":if immediate{"now"}else{"can_wait"},"interruptCountdown":immediate&&!hold,"peer":label("peer").to_lowercase(),"key":label("key"),"source":label("source")});
        if let Some(t) = due {
            p["deadline"] = json!(t)
        }
        Ok(p)
    }
}
impl Run<'_> {
    pub fn handoff_plan(&self, a: &V) -> Result<V, String> {
        let e = self.event(self.id());
        let i = self.primary();
        let first = &e["onsen_items"][0];
        let mail = or(
            &i["mail_id"],
            or(&first["mail_id"], &self.tok["decision"]["mail_id"]),
        );
        let joey = yes(&self.local("byJoeyRun", self.tok.clone()));
        let refs = list(or(&e["onsen_items"], &i["onsen_items"]))
            .iter()
            .chain(
                self.bound
                    .iter()
                    .skip(1)
                    .flat_map(|b| list(&b["onsen_items"])),
            )
            .collect::<Vec<_>>();
        let human = joey
            || e["class"] == "joey"
            || refs.iter().any(|r| {
                person(s(&r["from_kind"]))
                    || r["kind"] == "message" && !matches!(s(&r["from_kind"]), "agent" | "system")
            })
            || self.bound.iter().any(|v| {
                person(s(or(
                    &v["from_kind"],
                    or(&v["meta"]["from_kind"], &v["queue_sender"]["from_kind"]),
                )))
            });
        let critical = yes(&self.tok["critical"])
            || matches!(s(&e["class"]), "critical" | "alert")
            || e["call"]["kind"] == "alert"
            || self
                .bound
                .iter()
                .any(|v| v["item_kind"] == "alert" || v["wake"] == "stall")
            || refs.iter().any(|r| r["kind"] == "alert");
        let sched = e["class"] == "scheduled"
            || e["call"]["kind"] == "scheduled"
            || self.schedule()
            || i["item_kind"] == "scheduled"
            || first["kind"] == "schedule";
        let call = e["call"]["kind"] == "peer_call"
            || refs.iter().any(|r| r["kind"] == "call")
            || self.bound.iter().enumerate().any(|(n, v)| {
                v["item_kind"] == "peer_call"
                    || n > 0 && v["line"] == "call" && v["item_kind"] != "scheduled"
            });
        let signal = self
            .bound
            .iter()
            .map(|v| s(&v["item_kind"]))
            .find(|k| safety(k));
        let source = s(or(
            &i["item_kind"],
            or(&first["kind"], &self.tok["trigger"]),
        ));
        let k = if human {
            "human"
        } else if critical {
            "alert"
        } else if let Some(sig) = signal {
            sig
        } else if call {
            "call"
        } else if sched {
            "scheduled"
        } else if i["wake"] == "mail" {
            "mail_ring"
        } else {
            source
        };
        let opened = values(&self.tok["mailSeen"])
            .filter(|m| yes(&m["opened"]))
            .collect::<Vec<_>>();
        let mut deadlines = vec![e["body_deadline"]["at"].clone()];
        deadlines.extend(opened.iter().map(|v| v["deadline"].clone()));
        deadlines.extend(refs.iter().map(|r| r["deadline"].clone()));
        for b in self.bound {
            deadlines.push(if !yes(&b["wake"])&&b["source"]=="mesh"&&(b["line"]=="mail"||b["item_kind"]=="peer_mail"){
       if b["mail_timing"].is_null(){self.mail_read_time(&json!({"body":b["text"],"sent_at":or(&b["sent_at"],&b["meta"]["ts"]),"sender_tz":b["sender_tz"],"deadline":b["deadline"]}))["read_by"].clone()}else{b["mail_timing"]["read_by"].clone()}
     }else{b["deadline"].clone()});
        }
        let key = if yes(&i["refs"]["ticket"]) {
            format!("ticket:{}", text(&i["refs"]["ticket"]))
        } else if yes(mail) {
            format!("mail:{}", text(mail))
        } else if yes(&i["refs"]["incident"]) {
            text(&i["refs"]["incident"])
        } else if yes(&i["incident_key"]) {
            text(&i["incident_key"])
        } else if yes(&first["onsen_item_id"]) {
            format!("item:{}", text(&first["onsen_item_id"]))
        } else {
            String::new()
        };
        let peer = [&i["mail_from"], &e["from"], &i["from"]]
            .into_iter()
            .find(|v| yes(v))
            .map(text)
            .unwrap_or_default();
        let express = opened.iter().any(|v| yes(&v["express"]))
            || self
                .bound
                .iter()
                .any(|v| s(or(&v["ledger_text"], &v["text"])).contains("【特急】"))
            || s(&e["text"]).contains("【特急】");
        self.plan(a,&json!({"kind":k,"line":if yes(&i["wake"]){&V::Null}else{&i["line"]},"noReply":yes(&i["no_reply"])||i["meta"]["no_reply"]=="true","status":or(&i["run_status"],&e["run_status"]),"failed":e["outcome"]=="failed"||yes(&self.local("queue",self.id().clone())["stuckRestart"]),"waiting":refs.iter().any(|v|v["waiter"]=="joey"),"express":express,"deadlines":deadlines,"peer":peer,"key":key,"source":format!("{source} {}",text(&self.lane["id"])).trim()}))
    }
}
#[derive(Default)]
pub struct Wakes {
    seq: u64,
    warn: i64,
}
pub struct Frame {
    pub ctx: V,
    pub reassigned: bool,
    pub write: Option<V>,
}
impl Agent {
    fn verdict(&self, c: &V) -> Option<wake::Verdict> {
        let state = self.local("wakeState", V::Null);
        if state.is_null() {
            return None;
        }
        let own = c["kind"] == "own";
        let rules: Vec<wake::Rule> = if own {
            vec![]
        } else {
            serde_json::from_value(self.local("agentWakeRules", V::Null)).unwrap_or_default()
        };
        let state = wake::State {
            member: text(&state["member"]),
            owner: c["owner"].as_str().map(str::to_owned),
            gate: state["gate"].as_str().map(str::to_owned),
            worker_topics: state["worker_topics"].as_bool(),
            lanes_off: false,
            lane_free: state["lane_free"].as_bool(),
            person_target: None,
        };
        let item = wake::Item {
            kind: text(&c["kind"]),
            sender: if own {
                "main".into()
            } else {
                c["lane"].as_str().unwrap_or("router").into()
            },
            urgency: c["urgency"].as_str().map(str::to_owned),
            ..Default::default()
        };
        Some(wake::decide(&item, &state, &wake::Table::fleet(), &rules))
    }
    pub fn own_tag(&self, rule: &str, lane: &V) -> V {
        let kind = match s(&lane["kind"]) {
            "worker" | "fork" | "mail" | "curator" | "synthesis" => s(&lane["kind"]),
            _ => "reflex",
        };
        let Some(v) = self.verdict(&json!({"kind":"own","owner":kind})) else {
            return json!({"rule":rule,"decided_by":"old"});
        };
        let mut tag = format!("wake:{}", v.rule);
        if !rule.is_empty() && rule != tag && rule != v.rule {
            tag += "/";
            tag += rule
        }
        json!({"rule":tag,"decided_by":"new","wake_target":v.target,"wake_urgency":v.urgency})
    }
    /// A frame is scoped to the synchronous action so nested decisions and
    /// concurrent lanes cannot overwrite each other's observer context.
    pub fn as_wake<T>(&self, mut c: V, action: impl FnOnce(&mut Frame) -> T) -> T {
        let verdict = self.verdict(&c);
        let n0 = num(&self.local("itemSeq", V::Null));
        let seq = {
            let mut w = self.wakes.lock().unwrap();
            w.seq += 1;
            w.seq
        };
        c["n0"] = json!(n0);
        c["decided_by"] = json!("old");
        if let Some(v) = &verdict {
            c["decided_by"] = json!("new");
            c["wake_rule"] = json!(v.rule);
            c["wake_target"] = json!(v.target)
        }
        let mut frame = Frame {
            ctx: c,
            reassigned: false,
            write: None,
        };
        let out = action(&mut frame);
        if let Some(v) = verdict {
            let gave = frame.reassigned || num(&self.local("itemSeq", V::Null)) > n0;
            let now = self.now();
            let mut w = self.wakes.lock().unwrap();
            if seq == w.seq && gave != (v.target != "ledger") && now - w.warn > HOUR {
                w.warn = now;
                tracing::warn!(
                    "lanes: hand-over {} {}; decideWake said {} ({})",
                    s(&frame.ctx["rule"]),
                    if gave {
                        "gave the main an item"
                    } else {
                        "gave the main nothing"
                    },
                    v.target,
                    v.rule
                )
            }
        }
        out
    }
    pub fn tap_wake(&self, line: &V, frame: Option<&Frame>) {
        let id = &line["id"];
        if !yes(id) || yes(&self.local("msg", id.clone())) {
            return;
        }
        let e = self.event(id);
        let mut c = frame
            .map(|f| f.ctx.clone())
            .unwrap_or_else(|| json!({"kind":"other","rule":"wake-row","decided_by":"old"}));
        let n = num(&c["n0"]);
        c.as_object_mut().unwrap().remove("n0");
        let rows = self.local("messages", id.clone());
        c["did"] = list(&rows)
            .iter()
            .filter(|m| frame.is_some() && m["event"] == *id && num(&m["n"]) > n)
            .max_by_key(|m| num(&m["n"]))
            .map_or(V::Null, |m| m["id"].clone());
        c["main"] = self.local("main.generationAndOffer", V::Null);
        let t = &e["tg"];
        let tg = if !t["chat_id"].is_null() && !t["message_id"].is_null() {
            Some(format!(
                "{}:{}",
                text(&t["chat_id"]),
                text(&t["message_id"])
            ))
        } else {
            None
        };
        let run = list(&e["obligations"])
            .iter()
            .find(|o| o["kind"] == "receipt" && yes(&o["run_id"]))
            .map(|o| text(&o["run_id"]));
        c["rec"] = if e.is_null() {
            V::Null
        } else {
            json!({"from":e["from"],"text":e["text"],"thread":e["thread"],"tg":tg,"run_id":run,"mail_id":e["mail_id"].as_i64()})
        };
        for k in ["lane", "mail_id"] {
            if c.get(k).is_none() {
                c[k] = V::Null
            }
        }
        self.local("wakeTap", json!([line, c]));
    }
}
