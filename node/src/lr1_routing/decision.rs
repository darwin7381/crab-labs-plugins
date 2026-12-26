//! A13–A14. Read current registration edges, then apply the wake decision
//! using the current queue, owner, wall and running-lane count.
use super::{
    keys::lane_kind,
    pattern::{find, has},
    rules::{tag, Router},
    state::State,
    *,
};
use crate::wake;

pub fn status_of(i: &V, now: i64, stuck_s: f64) -> V {
    let mut extras = json!({});
    if let Some(q) = i.get("queued_joey") {
        extras["queued_joey"] = q.clone()
    }
    if yes(&i["walled"]) {
        extras["walled"] = json!({"until":i["walled"]["until"]});
        if yes(&i["walled"]["kind"]) {
            extras["walled"]["kind"] = i["walled"]["kind"].clone()
        }
    }
    if yes(&i["compacting"]) {
        extras["compacting"] = json!(true)
    }
    if !list(&i["lanes"]).is_empty() {
        extras["lanes"] = i["lanes"].clone()
    }
    let t = &i["turn"];
    let tool = &t["tool"];
    let timeout = string(&tool["timeout_s"])
        .parse::<f64>()
        .unwrap_or_default();
    let mut turn = json!({});
    if yes(t) {
        turn = json!({"tool":null});
        for k in ["turn_started_at", "subagents"] {
            if let Some(v) = t.get(k) {
                turn[k] = v.clone()
            }
        }
        if yes(tool) {
            turn["tool"] = json!({"name":tool["name"],"since":tool["started_at"]})
        }
    }
    let view = |state: &str, mut detail: V| {
        extend(&mut detail, &extras);
        json!({"state":state,"detail":detail,"last_activity_at":i["last_activity_at"]})
    };
    let main = &i["main"];
    if !yes(main) {
        return view(
            "offline",
            json!({"reason":i["offline"].as_str().unwrap_or("no_registration")}),
        );
    }
    let status = s(&main["status"]);
    let at = number(&main["status_at"]);
    let e = &i["edges"];
    let start = e["started_at"].as_i64();
    let end = e["ended_at"].as_i64();
    let complete = end.filter(|t| start.is_none_or(|s| s <= *t));
    if at > 0 {
        if matches!(status, "busy" | "waiting") {
            if let Some(done) = complete.filter(|t| *t > at) {
                let mut d = json!({});
                if now - done >= 3000 {
                    d["registry_stale"] = json!(status);
                    if status == "busy" {
                        let n = number(&main["background_agents"]);
                        d["background_agents"] = if n > 0 { json!(n) } else { json!(true) }
                    }
                }
                return view("idle", d);
            }
        }
        if matches!(status, "idle" | "shell")
            && start.is_some_and(|s| s > at && end.is_none_or(|e| e < s))
        {
            turn["registry_stale"] = json!(status);
            return view("busy", turn);
        }
    }
    if status == "waiting" && main["waiting_for"] == "dialog open" && complete.is_some() {
        return view("idle", json!({"dialog_open":true}));
    }
    if status == "idle" {
        return view("idle", json!({}));
    }
    if status == "shell" {
        return view("idle", json!({"background_shell":true}));
    }
    if timeout > 0. {
        turn["tool"]["timeout_s"] = if timeout.fract() == 0. {
            json!(timeout as i64)
        } else {
            json!(timeout)
        }
    }
    if status == "waiting" {
        turn["waitingFor"] = main["waiting_for"].clone();
        return view("waiting", turn);
    }
    if status != "busy" {
        turn["registry_status"] = json!(status);
        return view("busy", turn);
    }
    let limit = if stuck_s > 0. && stuck_s.is_finite() {
        stuck_s
    } else {
        600.
    }
    .max((timeout * 1.25).round());
    if timing::date(s(&i["last_activity_at"])).is_some_and(|t| (now - t) as f64 > limit * 1000.) {
        turn["threshold_s"] = if limit.fract() == 0. {
            json!(limit as i64)
        } else {
            json!(limit)
        };
        return view("stuck", turn);
    }
    view("busy", turn)
}
pub fn member<'a>(view: &'a V, main: &V) -> &'a str {
    match s(&view["state"]) {
        "" => match s(&main["state"]) {
            "idle" => "idle",
            "in_turn" => "busy",
            "walled" => "walled",
            _ => "offline",
        },
        "offline" => "offline",
        _ if yes(&view["detail"]["walled"]) => "walled",
        _ if yes(&view["detail"]["compacting"]) => "compacting",
        v => v,
    }
}
pub struct Decision {
    pub verdict: wake::Verdict,
    pub item: wake::Item,
    pub st: wake::State,
}
pub trait Inputs: Send {
    fn status(&self) -> Option<V> {
        None
    }
    fn can_probe(&self, _r: &V) -> bool {
        true
    }
    fn incident(&self, _ev: &V) -> Option<(String, String)> {
        None
    }
}
impl Inputs for () {}
fn read(input: &dyn Inputs) -> Option<V> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| input.status()))
        .ok()
        .flatten()
        .filter(V::is_object)
}
impl State {
    pub fn status(&self, inputs: &V, now: i64) -> V {
        status_of(inputs, now, self.conf.onsen_stuck_s.unwrap_or(600.))
    }
    pub fn running_lanes(&mut self, runs: &[(String, V)]) -> Res<Vec<V>> {
        let mut result = vec![];
        for (id, r) in runs {
            let lane = self.summary(false, id)?.unwrap_or_default();
            let mut info = json!({"id":id,"run":r["runId"],"since":r["at"]});
            if yes(&lane["kind"]) {
                info["kind"] = lane["kind"].clone()
            }
            if self.keys_on() {
                let thread = self
                    .queue
                    .iter()
                    .find(|q| q["ev"]["id"] == r["evId"])
                    .and_then(|q| q["ev"]["tkey"]["thread"].as_str())
                    .or(lane["thread"].as_str());
                if let Some(th) = thread.map(str::to_owned) {
                    let t = self.thread(&th)?.unwrap_or_default();
                    info["thread"] = json!(t["alias_of"].as_str().unwrap_or(&th))
                }
            }
            if let Some(tool) = list(&r["tools"]).last() {
                info["tool"] = json!({"name":tool["name"],"since":tool["since"]})
            } else if yes(&r["back"]) {
                info["thinking_since"] = r["back"].clone()
            }
            result.push(info)
        }
        Ok(result)
    }
    pub fn wake_state(&mut self, ev: &V, extra: &V, input: &dyn Inputs) -> Res<wake::State> {
        let status = read(input).unwrap_or_default();
        let mut st = wake::State {
            member: extra["member"]
                .as_str()
                .unwrap_or(member(&status, &V::Null))
                .into(),
            lane_free: Some(
                extra["lane_free"]
                    .as_bool()
                    .unwrap_or((self.running.len() as i64) < self.conf.lanes_max.unwrap_or(4)),
            ),
            gate: extra["gate"].as_str().map(str::to_owned),
            owner: extra["owner"].as_str().map(str::to_owned),
            worker_topics: extra["worker_topics"].as_bool(),
            lanes_off: yes(&extra["lanes_off"]) || yes(&self.data["master_off"]),
            person_target: extra["personTarget"].as_str().map(str::to_owned),
        };
        if !ev.is_null() {
            if let Some(g) = self.main.as_ref().filter(|_| self.wall_active) {
                st.member = "walled".into();
                if ev["source"] == "telegram" && !yes(&ev["synthetic"]) {
                    // Historical annotation only. The direct stream path never consults this.
                    let offered = self
                        .journal
                        .pending("msg")
                        .iter()
                        .any(|m| m["state"] == "offered" && m["gen"] == g["id"]);
                    st.person_target = Some(
                        if g["state"] == "starting" {
                            "held:starting"
                        } else if list(&ev["onsen_items"]).iter().any(|r| !input.can_probe(r)) {
                            "held:wall"
                        } else if g["state"] == "in_turn" || offered {
                            "main_after_step"
                        } else {
                            "main_now"
                        }
                        .into(),
                    );
                }
            }
            if extra.get("owner").is_none() {
                st.owner = if yes(&ev["tkey"]) && !yes(&ev["mail_call"]) {
                    self.tkey_owner(&ev["tkey"])?
                } else {
                    self.conv_owner(ev)?
                }
            }
        }
        Ok(st)
    }
    pub fn decide_for(
        &mut self,
        ev: &mut V,
        cfg: &Router,
        extra: &V,
        input: &dyn Inputs,
        now: i64,
    ) -> Res<Option<Decision>> {
        if !self.keys_on() {
            return Ok(None);
        }
        if read(input).is_none() {
            if now - self.no_status_warn_at > 3_600_000 {
                self.no_status_warn_at = now;
                tracing::warn!("lanes: LANES_WAKE_DECIDE is on but this daemon computes no main status (Onsen step 3 off): the old path decides")
            }
            return Ok(None);
        }
        let item = cfg.item(ev, &self.roster());
        if !yes(&ev["wake"]) && !yes(&ev["tkey"]) {
            ev["tkey"] = self.resolve(ev, &item.kind, now)?;
            self.note_key_missing(ev, &item.kind, input, now)?
        }
        let st = self.wake_state(ev, extra, input)?;
        let verdict = cfg.decide(&item, &st);
        Ok(Some(Decision { item, st, verdict }))
    }
    pub fn own_tag(&mut self, rule: &str, lane: &str, input: &dyn Inputs) -> V {
        let old = json!({"rule":rule,"decided_by":"old"});
        if !self.keys_on() || read(input).is_none() {
            return old;
        }
        (||->Res<V>{
            let kind=lane_kind(&self.lane(lane)?.unwrap_or_default()["kind"]);
            let st=self.wake_state(&V::Null,&json!({"owner":kind}),input)?;
            let v=wake::decide(&wake::Item{kind:"own".into(),sender:"main".into(),..Default::default()},&st,&wake::Table::fleet(),&[]);
            Ok(json!({"rule":tag(&v,rule),"decided_by":"new","wake_target":v.target,"wake_urgency":v.urgency}))
        })().unwrap_or(old)
    }
    pub fn action(&mut self, d: &Decision, ev: &V, cfg: &Router) -> Res<V> {
        let v = &d.verdict;
        let k = d.item.kind.as_str();
        let owner = d.st.owner.as_deref().unwrap_or("");
        let id = format!("wake:{}", v.rule);
        let rule = |to: &str, trigger: &str| {
            let mut r = json!({"id":id,"match":{},"to":to});
            if !trigger.is_empty() {
                r["trigger"] = json!(trigger)
            }
            r
        };
        if k == "mail_event" {
            return Ok(rule("mail_event", ""));
        }
        let dest = if v.target.starts_with("held:") {
            v.then.as_deref().unwrap_or("main")
        } else {
            &v.target
        };
        if dest == "ledger" {
            return Ok(rule("ledger", "no_reply"));
        }
        if cfg.batch(&v.rule) {
            let mut r = rule("main", "");
            r["batch"] = json!(true);
            return Ok(r);
        }
        let by_owner = matches!(
            v.rule.as_str(),
            "mail-call-reply" | "owner" | "owner-rest" | "joey-owner"
        ) || v.origin.starts_with("legacy:")
            && !owner.is_empty()
            && dest == format!("lane:{owner}");
        if by_owner && ev["source"] == "telegram" {
            let quote = yes(&ev["reply_to_message_id"])
                && yes(&self.data["botmsgs"][string(&ev["reply_to_message_id"])]);
            return Ok(rule(
                if quote { "quoted_lane" } else { "topic_worker" },
                "joey",
            ));
        }
        let key = &ev["tkey"];
        if by_owner && !owner.is_empty() {
            if yes(&key["thread"]) || yes(&key["lane"]) {
                if k == "alert" && key["key_kind"] == "incident" && alert(ev, &cfg.cfg) {
                    return Ok(alert_rule(&id, &cfg.cfg));
                }
                if yes(&key["lane"])
                    || self.thread_link(ev)?.unwrap_or_default()["thread"] != key["thread"]
                {
                    return Ok(rule(
                        "key_owner",
                        match k {
                            "scheduled" => "scheduled",
                            "board" => "board",
                            "peer_mail" => "mail",
                            _ => "thread",
                        },
                    ));
                }
            }
            return Ok(rule("thread_owner", "thread"));
        }
        Ok(match dest.strip_prefix("lane:") {
            None => rule("main", ""),
            Some("mail") => rule("mail_lane", "mail"),
            Some("worker") => rule("worker_for_ticket", "board"),
            Some("reflex") if k == "alert" => alert_rule(&id, &cfg.cfg),
            Some("reflex") => rule(
                "reflex",
                match k {
                    "scheduled" => "scheduled",
                    "board" => "board",
                    _ => "peer",
                },
            ),
            Some(_) => rule("thread_owner", "thread"),
        })
    }
    pub fn notify(&self, cfg: &V, class: &str, escalated: bool, thread: &str, now: i64) -> V {
        let profile = self.data["notify_profile"].as_str().unwrap_or_else(|| {
            self.conf
                .lanes_notify_profile
                .as_deref()
                .unwrap_or("default")
                .trim()
        });
        if profile == "default" {
            return json!({"tier":"push","rule":"profile.default"});
        }
        let n = &cfg["notify"];
        let row = &n["classes"][class];
        let col = if escalated { "escalated" } else { "plain" };
        let mut rule = if row.is_null() {
            format!("default.{col}")
        } else {
            format!("classes.{class}.{col}")
        };
        let mut tier = if row.is_null() { &n["default"] } else { row }[col]
            .as_str()
            .unwrap_or("push");
        let lim = &n["limits"];
        let exempt = escalated && lim["cap_exempt_escalated"] != false
            || list(&lim["cap_exempt_classes"]).iter().any(|c| c == class);
        if tier == "push" && yes(&lim["push_per_thread"]) && !exempt {
            let mins = lim["window_minutes"].as_i64().unwrap_or(10);
            let cap = number(&lim["push_per_thread"]);
            let count = list(&self.data["pushes"][thread])
                .iter()
                .filter(|at| now - number(at) < mins * 60000)
                .count();
            if count as i64 >= cap {
                tier = lim["over_limit_tier"].as_str().unwrap_or("silent");
                rule += &format!("+cap({cap}/{mins}min)")
            }
        }
        json!({"tier":tier,"rule":rule})
    }
    fn note_key_missing(&mut self, ev: &V, kind: &str, input: &dyn Inputs, now: i64) -> Res<()> {
        let refs = &ev["refs"];
        let txt = s(&ev["text"]);
        let wo = find(r"\[WO-(\d+)\]", txt).map(|m| m.g(1));
        let (field, old) = match kind {
            "board" if mesh::ticket(&refs["ticket"]).is_none() && wo.is_some() => {
                let wo = wo.unwrap();
                let id = string(&self.data["tickets"][format!("WO-{wo}")]);
                let owner =
                    if !id.is_empty() && self.lane(&id)?.is_none_or(|l| l["status"] != "closed") {
                        format!("its worker {id}")
                    } else {
                        "a worker opened for it".into()
                    };
                ("ticket", format!("ticket WO-{wo}: {owner}"))
            }
            "scheduled" if !yes(&ev["meta"]["run_id"]) => {
                let Some(m) = find(r"^\[scheduled\]\[[^\]]*\]\[run:(\d+)\]", txt) else {
                    return Ok(());
                };
                (
                    "run",
                    format!("run {}: the receipt owed to the scheduler", m.g(1)),
                )
            }
            "peer_mail" if !yes(&refs["conversation"]) => (
                "conversation",
                format!(
                    "the mail lane's one thread{}",
                    wo.map(|w| format!(" (the text names WO-{w})"))
                        .unwrap_or_default()
                ),
            ),
            "alert" if !yes(&refs["incident"]) => {
                let Some((ik, id)) = input.incident(ev) else {
                    return Ok(());
                };
                let Some(l) = self
                    .lane(&id)?
                    .filter(|l| l["status"] != "closed" && l["kind"] == "reflex")
                else {
                    return Ok(());
                };
                (
                    "incident",
                    format!(
                        "incident {ik}: merged into {id} (thread {})",
                        s(&l["thread"])
                    ),
                )
            }
            _ => return Ok(()),
        };
        let k = &ev["tkey"];
        let mut row =
            json!({"event":ev["id"],"sender":ev["from"],"item_kind":kind,"field":field,"old":old});
        self.logos("lane.thread_key_missing", &row);
        extend(
            &mut row,
            &json!({"lane":"router","kind":"thread_key_missing","now":format!("{}:{}",s(&k["key_kind"]),s(&k["key"])),"via":k["via"]}),
        );
        self.append(now, "lanes", &row, false)
    }
}
pub fn alert(ev: &V, cfg: &V) -> bool {
    ev["source"] == "mesh"
        && !yes(&ev["synthetic"])
        && list(&cfg["alert_senders"]).contains(&ev["from"])
}
fn alert_rule(id: &str, cfg: &V) -> V {
    let fleet: V = serde_json::from_str(fleet::ROUTER).unwrap_or_default();
    let found = list(&cfg["rules"])
        .iter()
        .find(|r| {
            r["to"] == "reflex"
                && list(&r["match"]["from"])
                    .iter()
                    .any(|f| list(&cfg["alert_senders"]).contains(f))
        })
        .or_else(|| {
            list(&fleet["rules"])
                .iter()
                .find(|r| r["id"] == "mesh-alert")
        });
    let mut rule = json!({"id":id,"match":{},"to":"reflex","trigger":"alert"});
    if let Some(r) = found {
        for k in ["critical_regex", "info_regex"] {
            if yes(&r[k]) {
                rule[k] = r[k].clone()
            }
        }
    }
    rule
}
pub fn trigger(rule: &V, ev: &V, cfg: &V) -> String {
    let r = if yes(&rule["trigger"]) {
        rule
    } else {
        list(&cfg["rules"])
            .iter()
            .find(|r| yes(&r["trigger"]) && list(&r["match"]["from"]).contains(&ev["from"]))
            .unwrap_or(rule)
    };
    let t = r["trigger"].as_str().unwrap_or(s(&r["id"]));
    for label in ["critical", "info"] {
        let re = s(&r[format!("{label}_regex")]);
        if !re.is_empty() && has(&format!("(?i){re}"), s(&ev["text"])) {
            return format!("{t}-{label}");
        }
    }
    t.into()
}
pub fn effective<'a>(cfg: &V, trigger: &'a str, asked: &'a str) -> &'a str {
    if cfg["notify"]["classes"][trigger]["inherit"] == "asking_run" && !asked.is_empty() {
        asked
    } else {
        trigger
    }
}
pub fn ev_class<'a>(ev: &'a V, lane: &V) -> &'a str {
    let tg = ev["source"] == "telegram";
    let trigger = s(&ev["trigger"]);
    if let Some(k) = ev["klass"].as_str() {
        k
    } else if tg && !yes(&ev["synthetic"]) {
        "joey"
    } else if yes(&lane["critical"]) || trigger.ends_with("-critical") {
        "critical"
    } else if tg
        || matches!(
            ev["trigger"].as_str().unwrap_or(s(&lane["kind"])),
            "joey" | "worker" | "fork"
        )
    {
        "joey"
    } else if trigger == "scheduled" {
        "scheduled"
    } else if trigger.starts_with("alert") {
        "alert"
    } else {
        "peer"
    }
}
#[test]
fn status_threshold_and_edges() {
    let mut i = json!({"main":{"status":"busy","status_at":100},"turn":{"tool":{"timeout_s":800}},"last_activity_at":iso(0)});
    assert_eq!(status_of(&i, 1000000, 600.)["state"], "busy");
    assert_eq!(status_of(&i, 1000001, 600.)["state"], "stuck");
    i["edges"] = json!({"ended_at":200});
    assert!(!yes(&status_of(&i, 3199, 600.)["detail"]["registry_stale"]));
    assert_eq!(
        status_of(&i, 3200, 600.)["detail"]["background_agents"],
        true
    );
    i["main"] = json!({"status":"waiting","waiting_for":"dialog open","status_at":300});
    assert_eq!(status_of(&i, 4010, 600.)["detail"]["dialog_open"], true);
}
#[test]
fn action_trigger_and_limits() -> Res<()> {
    struct Live;
    impl Inputs for Live {
        fn status(&self) -> Option<V> {
            Some(json!({"state":"offline"}))
        }
    }
    let p = temp();
    let mut st = State::test(&p)?;
    for i in 0..4 {
        st.running.insert(i.to_string());
    }
    let router = Router::parse(fleet::ROUTER)?;
    let mut ev = json!({"source":"mesh","from":"scheduler","verified":true,"item_kind":"scheduled","id":"e","text":"[scheduled][x][run:81] x"});
    let d = st
        .decide_for(&mut ev, &router, &V::Null, &Live, 0)?
        .unwrap();
    assert_eq!(d.verdict.wait, Some("lane_slot"));
    assert_eq!(st.action(&d, &ev, &router)?["to"], "reflex");
    assert_eq!(
        trigger(
            &json!({"trigger":"alert","critical_regex":"down","info_regex":"DOWN"}),
            &json!({"text":"DOWN"}),
            &router.cfg
        ),
        "alert-critical"
    );
    assert_eq!(effective(&router.cfg, "thread", "scheduled"), "scheduled");
    let cfg = json!({"notify":{"limits":{"push_per_thread":1}}});
    st.data["pushes"]["t"] = json!([0]);
    assert_eq!(
        st.notify(&cfg, "peer", false, "t", 1)["rule"],
        "profile.default"
    );
    st.data["notify_profile"] = json!("tiered");
    assert_eq!(st.notify(&cfg, "peer", false, "t", 1)["tier"], "silent");
    assert_eq!(st.notify(&cfg, "peer", true, "t", 1)["tier"], "push");
    assert_eq!(st.notify(&cfg, "peer", false, "t", 600000)["tier"], "push");
    drop(st);
    fs::remove_dir_all(p)?;
    Ok(())
}
