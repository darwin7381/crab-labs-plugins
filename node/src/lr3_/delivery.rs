//! A53–A54. The caller invokes this on a serialized program pump, never
//! on the agent actor. Person pushes bypass this pump entirely.
use super::*;
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
};
use tokio::sync::mpsc;

type Sessions = HashMap<String, (i64, mpsc::WeakSender<V>)>;
#[derive(Clone, Default)]
pub struct Streams(Arc<Mutex<Sessions>>);
impl Streams {
    pub fn register(&self, key: &str, pid: i64, tx: &mpsc::Sender<V>) {
        let mut sessions = self.0.lock().unwrap();
        let role = key.split_once(':').map(|(r, _)| r);
        sessions.retain(|k, (p, _)| *p != pid || k.split_once(':').map(|(r, _)| r) != role);
        sessions.insert(key.into(), (pid, tx.downgrade()));
    }
    pub fn remove(&self, key: &str) {
        self.0.lock().unwrap().remove(key);
    }
    pub fn clear(&self) {
        self.0.lock().unwrap().clear()
    }
    pub fn offer(&self, role: &str, pid: i64, notif: V) -> bool {
        let map = self.0.lock().unwrap();
        let stream = map
            .iter()
            .find(|(k, (p, _))| *p == pid && k.split_once(':').is_some_and(|(r, _)| r == role))
            .and_then(|(_, (_, tx))| tx.upgrade());
        pid > 0 && yes(&notif) && stream.is_some_and(|tx| tx.try_send(notif).is_ok())
    }
}
pub async fn offer_route(
    axum::extract::State(port): axum::extract::State<Arc<crate::http::Port>>,
    headers: axum::http::HeaderMap,
    axum::Json(b): axum::Json<V>,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    let seat = match port.node.seat(&port.agent, &headers) {
        Ok(s) => s,
        Err(e) => return e,
    };
    if port.role != "inbox" {
        return axum::http::StatusCode::NOT_FOUND.into_response();
    }
    axum::Json(
        json!({"offered":seat.handle.lr3_streams.offer("inbox",n(&b["pid"]),b["notif"].clone())}),
    )
    .into_response()
}
fn refs(r: &V) -> &[V] {
    arr(&r["onsen_items"])
}
fn has_refs(r: &V) -> bool {
    r["onsen_items"].is_array()
}
fn handback(r: &V) -> bool {
    refs(r).iter().any(|x| yes(&x["main"]))
}
fn held(r: &V) -> bool {
    r["reason"] == "interrupted"
}
fn retry(r: &V, now: i64) -> bool {
    r["reason"] == "stop_failure_cap" || n(&r["fail_retry_at"]) > now
}
fn account(v: &V) -> bool {
    matches!(
        s(v).strip_prefix("stop_failure:"),
        Some(
            "rate_limit"
                | "billing_error"
                | "account_on_hold"
                | "authentication_failed"
                | "oauth_org_not_allowed"
                | "cloud_credential_error"
        )
    )
}
fn calls(r: &V) -> impl Iterator<Item = &str> {
    refs(r)
        .iter()
        .filter(|x| x["kind"] == "call")
        .map(|x| s(&x["from"]))
}
fn nonperson(kind: &V) -> bool {
    matches!(s(kind), "agent" | "system")
}
fn waiting(h: &V, now: i64) -> bool {
    digest::can_wait(h, now) && now < n(&h["at"]) + 900_000
}
fn same_matter(a: &V, b: &V, now: i64) -> bool {
    yes(&a["key"])
        && yes(&a["peer"])
        && ["key", "peer", "urgency"].iter().all(|&k| a[k] == b[k])
        && digest::can_wait(a, now) == digest::can_wait(b, now)
        && n(&a["at"]).abs_diff(n(&b["at"])) <= 300_000
}

/// Verdicts supplied by A19–20 and S14–22 for a journal snapshot. The
/// generation and version include the registration identity, not just PID.
#[derive(Default, Clone)]
pub struct Snapshot {
    pub g: V,
    pub agent: String,
    pub rows: Vec<V>,
    pub version: u64,
    pub now: i64,
    pub delivery: String,
    pub member: String,
    pub held_until: i64,
    pub quiet: bool,
    pub stopped: bool,
    pub failed: bool,
    pub can_take: bool,
    pub active_wall: bool,
    pub wall_person: bool,
    pub probe: bool,
    pub clear: Option<i64>,
    pub alarm: Option<String>,
    pub countdown: bool,
    pub handback_claim: bool,
    pub task_idle: bool,
    pub idle_delay: i64,
    pub defer_ms: Option<i64>,
    pub owed: HashSet<String>,
    pub held_countdown: HashSet<String>,
    pub wall_denied: HashSet<String>,
    pub in_flight: HashSet<String>,
    pub private: HashSet<String>,
}
impl Snapshot {
    fn compatible(&self, r: &V) -> bool {
        !yes(&r["target"])
            || r["target"] == self.g["session_id"]
            || r["target"] == "main:private" && self.private.contains(s(&r["event"]))
    }
    fn queued(&self, r: &V) -> bool {
        r["state"] == "queued" && self.owed.contains(s(&r["id"])) && self.compatible(r)
    }
    fn alarm(&self, r: &V) -> bool {
        self.alarm.as_deref() == r["id"].as_str() && self.alarm.is_some()
    }
    fn resume(&self, r: &V) -> bool {
        refs(r)
            .first()
            .is_some_and(|x| x["kind"] == "resume" && x["from"] == self.agent)
    }
    fn batched(&self, r: &V) -> bool {
        let t = parse(&alt(&r["batched_at"], s(&r["ts"])))
            .filter(|t| *t != 0)
            .unwrap_or(self.now);
        let limit = self.defer_ms.unwrap_or(2700_000);
        r["reason"] == "batched"
            && !(r["wake_at"].is_number() && self.now >= n(&r["wake_at"]))
            && !(limit > 0 && self.now - t >= limit)
    }
    fn waiting_batch(&self, r: &V) -> bool {
        let h = &r["attention"];
        waiting(h, self.now) && self.now - n(&h["at"]) < n(&r["idle_delay"]).max(self.idle_delay)
    }
    fn eligible(&self, r: &V) -> bool {
        if handback(r) && !yes(&r["attention"]) && self.handback_claim {
            return false;
        }
        if refs(r).iter().any(|x| x["kind"] == "keepwarm")
            && (self.g["state"] != "idle" || self.active_wall || !self.can_take)
        {
            return false;
        }
        if yes(&r["task_checks"])
            && (self.g["state"] != "idle" || self.active_wall || !self.task_idle)
        {
            return false;
        }
        !self.wall_denied.contains(s(&r["id"]))
    }
    fn may_offer(&self) -> bool {
        !self.stopped
            && !self.failed
            && !self.quiet
            && self.now >= self.held_until
            && !yes(&self.g["item_restart"])
            && matches!(s(&self.g["state"]), "idle" | "walled")
            && (self.probe
                || if self.active_wall {
                    self.wall_person
                } else {
                    self.can_take
                })
    }
    fn still_ready(&self, old: &Self) -> bool {
        self.g["id"] == old.g["id"]
            && self.version == old.version
            && self.active_wall == old.active_wall
            && self.wall_person == old.wall_person
            && self.probe == old.probe
            && self.may_offer()
    }
    pub fn candidates(&self) -> Vec<V> {
        if !self.may_offer()
            || self
                .rows
                .iter()
                .any(|r| r["state"] == "offered" && r["gen"] == self.g["id"])
        {
            return vec![];
        }
        let mut leads = vec![];
        let mut cuts = vec![];
        for r in self
            .rows
            .iter()
            .filter(|r| self.queued(r) && self.eligible(r) && !retry(r, self.now))
        {
            if self.countdown {
                if self.alarm(r) || self.held_countdown.contains(s(&r["id"])) {
                    continue;
                }
            } else if self.waiting_batch(r) || self.batched(r) {
                continue;
            }
            if has_refs(r) && r["missed_state"] == self.delivery && r["missed_gen"] == self.g["id"]
            {
                continue;
            }
            let released = account(&r["cut_by"])
                && self
                    .clear
                    .zip(parse(&alt(&r["cut_at"], s(&r["ts"]))))
                    .is_some_and(|(c, t)| c >= t.div_euclid(1000) * 1000);
            if (!held(r) || released) && !refs(r).iter().any(|x| x["reason"] == "cut_person") {
                leads.push(r.clone())
            }
            if held(r) && r["cut_by"] == "gen_end" {
                cuts.push(r.clone())
            }
        }
        leads.extend(cuts);
        leads.sort_by_key(|r| (!self.alarm(r), self.resume(r)));
        leads
    }
    pub fn group(&self, lead: &V) -> Vec<V> {
        let mut out = vec![lead.clone()];
        let peers: HashSet<_> = calls(lead).collect();
        let mut took_back = false;
        for r in &self.rows {
            if r["id"] == lead["id"]
                || !self.queued(r)
                || yes(&r["task_checks"])
                || self.held_countdown.contains(s(&r["id"]))
                || !self.eligible(r)
            {
                continue;
            }
            let a = &lead["attention"];
            let b = &r["attention"];
            let common = calls(r).any(|x| peers.contains(x));
            if self.alarm(lead) {
                if retry(r, self.now) {
                    continue;
                }
            } else if yes(b) && (!held(r) || digest::can_wait(b, self.now)) {
                if !yes(a)
                    || retry(r, self.now)
                    || digest::can_wait(a, self.now) != digest::can_wait(b, self.now)
                {
                    continue;
                }
                if !digest::can_wait(b, self.now) && !same_matter(a, b, self.now) && !common {
                    continue;
                }
            } else {
                let cut_person = refs(r).iter().any(|x| {
                    x["reason"] == "cut_person"
                        && refs(lead)
                            .iter()
                            .any(|l| l["kind"] == "message" && l["from"] == x["from"])
                });
                if handback(lead)
                    || (handback(r) && !self.batched(r))
                    || !(common
                        || held(r)
                        || yes(&r["review_ids"]) && !retry(r, self.now)
                        || r["reason"] == "batched"
                        || cut_person
                        || self.clear.is_some() && account(&r["reason"]))
                {
                    continue;
                }
            }
            if !self.alarm(lead) && !yes(b) && handback(r) {
                if took_back {
                    continue;
                }
                took_back = true
            }
            out.push(r.clone())
        }
        out
    }
    fn same_turn(&self, old: &Self) -> bool {
        !self.stopped
            && !self.failed
            && self.g["id"] == old.g["id"]
            && self.g["prompt_id"] == old.g["prompt_id"]
            && self.g["state"] == "in_turn"
    }
    pub fn pullable(&self, closing: bool, only: Option<&HashSet<String>>) -> Vec<V> {
        if self.quiet || self.g["state"] != "in_turn" || self.stopped || self.failed {
            return vec![];
        }
        self.rows
            .iter()
            .filter(|r| {
                let id = s(&r["id"]);
                only.is_none_or(|set| set.contains(id))
                    && self.queued(r)
                    && !self.in_flight.contains(id)
                    && !yes(&r["task_checks"])
                    && !retry(r, self.now)
                    && if self.alarm.is_some() {
                        !self.held_countdown.contains(id)
                    } else {
                        closing || !waiting(&r["attention"], self.now)
                    }
            })
            .cloned()
            .collect()
    }
    pub fn restrict(&self, mut got: Vec<V>) -> Vec<V> {
        if !got.iter().any(has_refs) {
            return got;
        }
        let bound = self
            .rows
            .iter()
            .filter(|r| {
                r["state"] == "bound"
                    && r["gen"] == self.g["id"]
                    && r["prompt_id"] == self.g["prompt_id"]
            })
            .collect::<Vec<_>>();
        let peers = bound.iter().flat_map(|r| calls(r)).collect::<HashSet<_>>();
        let alarm = got.iter().any(|r| self.alarm(r));
        let next = if self.handback_claim || bound.iter().any(|r| handback(r)) {
            None
        } else {
            got.iter().find(|r| handback(r)).map(|r| r["id"].clone())
        };
        got.retain(|r| {
            if !alarm && !yes(&r["attention"]) && handback(r) && Some(&r["id"]) != next.as_ref() {
                return false;
            }
            if calls(r).any(|x| peers.contains(x))
                || has_refs(r) && self.in_flight.contains(s(&r["id"]))
            {
                return false;
            }
            if self.alarm.is_some() || yes(&r["attention"]) {
                return true;
            }
            if !has_refs(r) {
                return !nonperson(&r["notif"]["params"]["meta"]["from_kind"]);
            }
            refs(r).iter().all(|x| match s(&x["kind"]) {
                "message" => !nonperson(&x["from_kind"]),
                "call" | "control" => true,
                _ => parse(s(&x["deadline"])).is_some_and(|t| t <= self.now),
            })
        });
        got
    }
    fn row(&self, id: &V) -> Option<&V> {
        self.rows.iter().find(|r| r["id"] == *id)
    }
    fn notice(&self, r: &V, stuck_ms: i64) -> bool {
        let alarm = self.rows.iter().find(|x| self.alarm(x));
        let quiet_alarm = alarm.is_some_and(|a| {
            self.now < n(&a["countdown"]["until"]) + stuck_ms
                && (self.alarm(r) || self.held_countdown.contains(s(&r["id"])))
        });
        r["state"] == "queued"
            && self.owed.contains(s(&r["id"]))
            && !quiet_alarm
            && !self.waiting_batch(r)
            && !held(r)
            && !self.batched(r)
            && !retry(r, self.now)
    }
    pub fn delivered(&self, ids: &[String], latest: &V, stuck: bool, stuck_ms: i64) -> (V, Vec<V>) {
        let mut patch = json!({});
        let peers=ids.iter().filter_map(|id|self.row(&json!(id))).filter(|r|r["state"]=="bound").map(|r|json!({"target":"main","meta":r["notif"]["params"]["meta"],"refs":r["onsen_items"],"at":parse(s(&r["bound_at"]))})).collect();
        let mut pending = latest["undelivered_notice"].clone();
        let arrived = |r: &V| ids.iter().any(|id| r["id"] == *id);
        let reserved = !yes(&pending)
            && self.rows.iter().any(|r| {
                self.notice(r, stuck_ms)
                    && yes(&r["target"])
                    && r["target"] != self.g["session_id"]
                    && !arrived(r)
            });
        let outstanding = arr(&pending["items"]).iter().any(|i| {
            !yes(&i["delivered"])
                && !arrived(i)
                && self
                    .row(&i["id"])
                    .is_some_and(|r| r["state"] == "queued" && self.owed.contains(s(&r["id"])))
        });
        if stuck && !reserved && !outstanding {
            patch["undelivered_since"] = V::Null
        }
        if let Some(items) = pending.get_mut("items").and_then(V::as_array_mut) {
            if items.iter().any(|i| !yes(&i["delivered"]) && arrived(i)) {
                for it in items.iter_mut().filter(|i| arrived(i)) {
                    it["delivered"] = json!(true)
                }
                patch["undelivered_notice"] = pending;
            }
        }
        (patch, peers)
    }
}

/// S9/S10/S12/S16/S20/S40 adapters. The transaction consumes the deltas
/// in order, binding work/peer claims and Stop before publishing delivery.
pub trait Port {
    fn snapshot(&self) -> Snapshot {
        Snapshot::default()
    }
    async fn prefetch(&self) -> mentions::Info {
        Default::default()
    }
    async fn menu(&self) -> Option<(String, bool)> {
        None
    }
    fn tg_open(&self, _pid: i64) -> bool {
        false
    }
    async fn checked(&self, _rows: Vec<V>) -> Vec<V> {
        vec![]
    }
    async fn receive(&self, _rows: Vec<V>, _hook: bool) -> Vec<V> {
        vec![]
    }
    fn hand_back(&self, _rows: &[V]) {}
    fn attach(&self, _extra: &mentions::Info, _wake: Option<i64>) -> Option<V> {
        None
    }
    fn render(&self, _rows: &mut [V], _prompt: Option<&str>) -> String {
        String::new()
    }
    fn in_flight(&self, _ids: &[String], _start: bool) {}
    async fn offer(&self, _pid: i64, _via: &str, _notif: V) -> bool {
        false
    }
    fn awaiting_input(&self, _id: &str) -> bool {
        false
    }
    fn resolve_input(&self, _id: &str) -> bool {
        false
    }
    fn supersede(&self, _refs: &[V]) {}
    fn write(&self, _delta: V) {}
    fn commit(&self, _delivery: Commit) -> bool {
        false
    }
    fn mentions(&self, _d: &V) {}
}
pub struct Unavailable;
impl Port for Unavailable {}
#[derive(Default)]
pub struct Commit {
    pub main: V,
    pub deltas: Vec<V>,
    pub work: Vec<V>,
    pub ids: Vec<String>,
    pub via_pull: bool,
    pub probe: bool,
    pub wake: Option<i64>,
}
fn delta(r: &V, state: &str, fields: V) -> V {
    json!({"rec":"msg","id":r["id"],"state":state,"fields":fields})
}
fn wake(r: &V, state: &str, reason: String) -> V {
    json!({"rec":"wake","id":r["id"],"state":state,"reason":reason})
}
fn ids(rows: &[V], dg: Option<&V>) -> Vec<String> {
    rows.iter().chain(dg).map(|r| st(&r["id"])).collect()
}
fn failure(io: &impl Port, snap: &Snapshot, group: &[V], via: &str) {
    let Some(lead) = snap.row(&group[0]["id"]) else {
        return;
    };
    if lead["state"] == "queued" && yes(&group[0]["carried_resume"]) {
        io.write(delta(lead, "queued", json!({"carried_resume":null})))
    }
    for r in group
        .iter()
        .filter_map(|r| snap.row(&r["id"]))
        .filter(|r| has_refs(r) && !matches!(s(&r["state"]), "bound" | "done"))
    {
        let item = s(&r["onsen_items"][0]["onsen_item_id"]);
        if io.awaiting_input(item) {
            io.supersede(refs(r))
        } else {
            io.hand_back(std::slice::from_ref(r))
        }
        if yes(&r["resume_input_gen"]) && !io.resolve_input(item) {
            io.write(delta(r, s(&r["state"]), json!({"resume_input_gen":null})))
        }
    }
    if lead["state"] == "queued" && lead["last_no_wake"] != "unreachable" {
        io.write(delta(lead, "queued", json!({"last_no_wake":"unreachable"})));
        io.write(wake(
            lead,
            "no_wake",
            format!("main gen {} has no open {via} stream", st(&snap.g["id"])),
        ));
    }
}
fn offered(
    old: &Snapshot,
    now: &Snapshot,
    work: Vec<V>,
    ids: Vec<String>,
    at: Option<i64>,
    digest: bool,
    menu: &Option<(String, bool)>,
) -> Commit {
    let mut deltas = vec![];
    let mut main = json!({});
    if old.probe && now.g["state"] == "walled" && now.version == old.version {
        main["uw_clear_used"] = json!(old.clear);
        if let Some((text, false)) = menu {
            main["wall_menu"] = json!(text)
        }
    }
    let lead = &work[0];
    for id in &ids {
        let Some(r) = now.row(&json!(id)) else {
            continue;
        };
        let mut fields = json!({});
        if let Some(t) = at.filter(|_| lead["id"] == *id) {
            fields["handoff_wakes"] = r["handoff_wakes"].clone();
            push(&mut fields["handoff_wakes"], json!(t))
        }
        if r["state"] == "queued" {
            fields["gen"] = old.g["id"].clone();
            fields["last_no_wake"] = V::Null;
            fields["person_wall_offer"] = json!((old.active_wall && !old.probe).then_some(true));
            deltas.push(delta(r, "offered", fields))
        } else if yes(&fields["handoff_wakes"]) {
            deltas.push(delta(r, s(&r["state"]), fields))
        }
    }
    let g = st(&old.g["id"]);
    if mentions::first(&now.g) && old.g["session_id"] == now.g["session_id"] {
        main["clear_first"] = V::Null
    }
    deltas.push(wake(
        lead,
        "wake",
        format!(
            "main {} (gen {g}); offered {}{}{}",
            if old.probe {
                "walled: its probe"
            } else {
                "idle"
            },
            st(&lead["kind"]),
            if digest { " with the digest" } else { "" },
            if work.len() > 1 {
                format!(", {} item(s) riding", work.len() - 1)
            } else {
                String::new()
            }
        ),
    ));
    for r in work.iter().skip(1) {
        deltas.push(wake(
            r,
            "wake",
            format!(
                "{}: rides the offer of {} (gen {g})",
                alt(&r["reason"], "undefined"),
                st(&lead["id"])
            ),
        ))
    }
    Commit {
        main,
        deltas,
        work,
        ids,
        via_pull: false,
        probe: old.probe,
        wake: at,
    }
}
pub async fn offer_next(io: &impl Port) -> bool {
    let old = io.snapshot();
    let mut leads = old.candidates();
    if leads.is_empty() {
        return false;
    }
    let info_allowed = !old.active_wall || old.probe;
    let extra = if info_allowed && !old.countdown && !mentions::first(&old.g) {
        io.prefetch().await
    } else {
        Default::default()
    };
    if !io.snapshot().still_ready(&old) {
        return false;
    }
    let menu = if old.probe {
        let m = io.menu().await;
        let refreshed = io.snapshot();
        if !refreshed.still_ready(&old) {
            return false;
        }
        leads = refreshed.candidates();
        m
    } else {
        None
    };
    let mut down = HashSet::new();
    for candidate in leads {
        let start = io.snapshot();
        if !start.still_ready(&old) {
            return false;
        }
        let Some(lead) = start
            .row(&candidate["id"])
            .filter(|l| l["state"] == "queued")
        else {
            continue;
        };
        let via = if handback(lead) {
            "tg"
        } else {
            s(&lead["via"])
        };
        if down.contains(via) {
            continue;
        }
        let pid = n(&old.g["pid"]);
        let mut group = io.checked(start.group(lead)).await;
        let checked = io.snapshot();
        if !checked.still_ready(&old) {
            return false;
        }
        group.retain(|r| {
            checked
                .row(&r["id"])
                .is_some_and(|v| v["state"] == "queued")
        });
        if group.first().is_none_or(|r| r["id"] != lead["id"]) {
            continue;
        }
        if group.iter().any(has_refs) {
            if via == "tg" && !io.tg_open(pid) {
                continue;
            }
            if has_refs(lead) && group[1..].iter().any(has_refs) {
                let riders = group.split_off(1);
                group = io.receive(group, false).await;
                if group.first().is_none_or(|r| r["id"] != lead["id"]) {
                    continue;
                }
                if !io.snapshot().still_ready(&old) {
                    io.hand_back(&group);
                    return false;
                }
                group.extend(io.receive(riders, false).await);
            } else {
                group = io.receive(group, false).await
            }
        }
        let ready = io.snapshot();
        if !ready.still_ready(&old)
            || group.first().is_none_or(|r| r["id"] != lead["id"])
            || ready.row(&lead["id"]).is_none_or(|l| {
                l["state"] != "queued" || yes(&l["task_checks"]) && !ready.eligible(l)
            })
        {
            io.hand_back(&group);
            continue;
        }
        let at = (yes(&lead["attention"]) || lead["kind"] == "handoff").then_some(ready.now);
        let dg = (info_allowed && !ready.countdown && !mentions::first(&ready.g))
            .then(|| io.attach(&extra, at))
            .flatten();
        let ids = ids(&group, dg.as_ref());
        let own = io.render(&mut group, None);
        let mut notif = lead["notif"].clone();
        let p = &mut notif["params"];
        if let Some(d) = &dg {
            let text = s(&d["notif"]["params"]["content"]);
            p["content"] = json!(if start.alarm(lead) {
                format!("{own}\n〔車道摘要（只讓你知道，不是新的指示）〕\n{text}")
            } else {
                format!(
                    "{text}\n〔以上是系統附上的車道摘要，只附這一次；以下才是這則訊息本身〕\n{own}"
                )
            });
            p["meta"]["lane_digest"] = json!("rides");
        } else {
            p["content"] = json!(own)
        }
        p["meta"]["did"] = json!(ids.join(","));
        for r in &group {
            if has_refs(r) && (old.probe || yes(&r["keeper_probe"])) {
                io.write(delta(r, "queued", json!({"keeper_probe":old.probe})))
            }
            if old.resume(r) {
                io.write(delta(r, "queued", json!({"resume_input_gen":old.g["id"]})))
            }
        }
        io.in_flight(&ids, true);
        let ok = io.offer(pid, via, notif).await;
        io.in_flight(&ids, false);
        if ok && yes(&lead["task_checks"]) {
            io.write(delta(
                lead,
                "done",
                json!({"gen":old.g["id"],"prompt_id":null,"reason":"task_check_delivered"}),
            ))
        }
        let now = io.snapshot();
        if old.g["id"] != now.g["id"] {
            return false;
        }
        if !ok {
            failure(io, &now, &group, via);
            down.insert(via.to_owned());
            continue;
        }
        if !io.commit(offered(&old, &now, group, ids, at, dg.is_some(), &menu)) {
            return false;
        }
        if let Some(d) = dg {
            io.mentions(&d)
        }
        return true;
    }
    false
}
pub fn is_info(r: &V) -> bool {
    matches!(s(&r["kind"]), "digest" | "ledger_summary")
        || r["notif"]["params"]["meta"]["kind"] == "mention"
}
/// S9 has already proved this is the main's boundary. S40 must commit all
/// bindings or none. A rejected or stale pull never acknowledges mentions.
pub async fn pull(io: &impl Port, closing: bool, only: Option<&HashSet<String>>) -> Option<String> {
    let old = io.snapshot();
    if only.is_none() && old.pullable(closing, None).is_empty() {
        return None;
    }
    let extra = if only.is_none() && !old.countdown && !mentions::first(&old.g) {
        io.prefetch().await
    } else {
        Default::default()
    };
    let pre = io.snapshot();
    if !pre.same_turn(&old) {
        return None;
    }
    let mut got = pre.pullable(closing, only);
    got.retain(|r| !pre.wall_denied.contains(s(&r["id"])));
    got = io.checked(got).await;
    let fresh = io.snapshot();
    if !fresh.same_turn(&old) {
        return None;
    }
    got.retain(|r| {
        fresh.row(&r["id"]).is_some_and(|v| v["state"] == "queued")
            && !fresh.wall_denied.contains(s(&r["id"]))
    });
    got = fresh.restrict(got);
    let receive = got.iter().any(has_refs);
    if receive {
        got = io.receive(got, true).await
    }
    let now = io.snapshot();
    if !now.same_turn(&old) || receive && !matches!(now.member.as_str(), "idle" | "busy") {
        io.hand_back(&got);
        return None;
    }
    got.retain(|r| now.row(&r["id"]).is_some_and(|v| v["state"] == "queued"));
    if got.is_empty() {
        return None;
    }
    let g = &now.g;
    let dg = if only.is_some() || now.active_wall || now.countdown || mentions::first(g) {
        None
    } else {
        io.attach(&extra, None)
    };
    let ids = ids(&got, None);
    let mut all = got.clone();
    all.extend(dg.iter().cloned());
    let rendered = io.render(&mut all, Some(s(&g["prompt_id"])));
    let mut main = json!({});
    if closing {
        main["stop_held"] = json!(true)
    }
    if mentions::first(g) {
        main["clear_first"] = V::Null
    }
    let deltas=all.iter().map(|r|{
        let mut fields=json!({"gen":g["id"],"prompt_id":g["prompt_id"],"via_pull":true,"bound_at":crate::onsen::iso(now.now)});
        if yes(&r["carried_resume"]){fields["resume_told"]=g["prompt_id"].clone()}
        delta(r,"bound",fields)
    }).collect();
    if !io.commit(Commit {
        main,
        deltas,
        work: got,
        ids,
        via_pull: true,
        ..Default::default()
    }) {
        return None;
    }
    if let Some(d) = dg {
        io.mentions(&d)
    }
    Some(rendered)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    fn snap(rows: Vec<V>) -> Snapshot {
        Snapshot {
            g: json!({"id":"g","pid":9,"session_id":"s","state":"idle","prompt_id":"p"}),
            now: parse("2026-12-20T09:45:00Z").unwrap(),
            can_take: true,
            member: "idle".into(),
            owed: rows.iter().map(|r| st(&r["id"])).collect(),
            rows,
            ..Default::default()
        }
    }
    struct Fake {
        state: Snapshot,
        log: RefCell<Vec<String>>,
        ok: bool,
    }
    impl Port for Fake {
        fn snapshot(&self) -> Snapshot {
            self.state.clone()
        }
        async fn checked(&self, r: Vec<V>) -> Vec<V> {
            r
        }
        fn tg_open(&self, _: i64) -> bool {
            true
        }
        async fn receive(&self, rows: Vec<V>, _: bool) -> Vec<V> {
            self.log.borrow_mut().push(ids(&rows, None).join(","));
            rows
        }
        fn attach(&self, _: &mentions::Info, _: Option<i64>) -> Option<V> {
            Some(
                json!({"id":"info","kind":"digest","mentions":["41"],"notif":{"params":{"content":"news"}}}),
            )
        }
        async fn offer(&self, _: i64, _: &str, notif: V) -> bool {
            self.log
                .borrow_mut()
                .push(st(&notif["params"]["meta"]["did"]));
            self.ok
        }
        fn commit(&self, c: Commit) -> bool {
            if c.via_pull {
                assert_eq!(c.deltas.last().unwrap()["fields"]["via_pull"], true);
                assert!(!c.ids.contains(&"info".to_string()));
                assert!(c.wake.is_none())
            }
            self.log.borrow_mut().push("commit".into());
            true
        }
        fn mentions(&self, d: &V) {
            self.log.borrow_mut().push(st(&d["mentions"][0]))
        }
    }
    #[tokio::test]
    async fn due_batch_and_receipt_order() {
        let mut state=snap(["09:00","09:30"].into_iter().map(|t|json!({"id":t,"via":"tg","state":"queued","reason":"batched","ts":format!("2026-12-20T{t}:00Z"),"onsen_items":[{"kind":"call"}],"notif":{"params":{}}})).collect());
        state.can_take = false;
        assert!(state.candidates().is_empty());
        state.can_take = true;
        assert_eq!(state.candidates().len(), 1);
        let mut f = Fake {
            state,
            log: Default::default(),
            ok: false,
        };
        assert!(!offer_next(&f).await);
        assert_eq!(*f.log.borrow(), ["09:00", "09:30", "09:00,09:30,info"]);
        f.log.borrow_mut().clear();
        f.ok = true;
        assert!(offer_next(&f).await);
        assert_eq!(
            *f.log.borrow(),
            ["09:00", "09:30", "09:00,09:30,info", "commit", "41"]
        );
    }
    #[tokio::test]
    async fn routine_stop_and_failed_schedule() {
        let mut state=snap(["a","b"].into_iter().map(|id|json!({"id":id,"state":"queued","kind":"handoff","onsen_items":[{"main":true,"kind":"call"}]})).collect());
        assert_eq!(state.group(&state.rows[0]).len(), 1);
        state.g["state"] = json!("in_turn");
        assert_eq!(state.restrict(state.rows.clone()).len(), 1);
        state.rows.truncate(1);
        state.rows[0]["attention"] = json!({"at":state.now-60000,"urgency":"can_wait"});
        let mut f = Fake {
            state,
            log: Default::default(),
            ok: true,
        };
        assert!(pull(&f, false, None).await.is_none());
        assert!(pull(&f, true, None).await.is_some());
        assert_eq!(*f.log.borrow(), ["a", "commit", "41"]);
        f.state.rows[0]["attention"]["urgency"] = json!("now");
        assert!(pull(&f, false, None).await.is_some());
    }
    #[tokio::test]
    async fn ungranted_lead_never_takes_a_rider() {
        struct Denied(Snapshot, RefCell<Vec<String>>);
        impl Port for Denied {
            fn snapshot(&self) -> Snapshot {
                self.0.clone()
            }
            fn tg_open(&self, _: i64) -> bool {
                true
            }
            async fn checked(&self, rows: Vec<V>) -> Vec<V> {
                rows
            }
            async fn receive(&self, rows: Vec<V>, _: bool) -> Vec<V> {
                self.1.borrow_mut().extend(ids(&rows, None));
                vec![]
            }
        }
        let f = Denied(
            snap(vec![
                json!({"id":"lead","via":"tg","state":"queued","onsen_items":[{"kind":"call"}]}),
                json!({"id":"rider","via":"tg","state":"queued","reason":"batched","onsen_items":[{"kind":"message"}]}),
            ]),
            Default::default(),
        );
        assert_eq!(f.0.group(&f.0.rows[0]).len(), 2);
        assert!(!offer_next(&f).await);
        assert_eq!(*f.1.borrow(), ["lead"]);
    }
    #[test]
    fn concurrent_binding_preserves_work_and_wake() {
        let old = snap(vec![
            json!({"id":"a","kind":"handoff","state":"queued","handoff_wakes":[1]}),
        ]);
        let mut now = old.clone();
        now.rows[0]["state"] = json!("bound");
        let c = offered(
            &old,
            &now,
            old.rows.clone(),
            vec!["a".into()],
            Some(20),
            false,
            &None,
        );
        assert_eq!(c.deltas[0]["state"], "bound");
        assert_eq!(c.deltas[0]["fields"], json!({"handoff_wakes":[1,20]}));
        let pending = json!({"undelivered_notice":{"items":[{"id":"a"},{"id":"b"}]}});
        now.rows.push(json!({"id":"b","state":"queued"}));
        now.owed.insert("b".into());
        let (delta, peers) = now.delivered(&c.ids, &pending, true, 600000);
        assert_eq!(peers.len(), 1);
        assert_eq!(delta["undelivered_notice"]["items"][0]["delivered"], true);
        assert!(delta.get("undelivered_since").is_none());
        let (delta, _) = now.delivered(&["a".into(), "b".into()], &pending, true, 600000);
        assert_eq!(delta.get("undelivered_since"), Some(&V::Null));
    }
    #[test]
    fn reserved_and_stale_stream() {
        let s = snap(vec![
            json!({"id":"r","state":"queued","target":"different"}),
        ]);
        assert!(s.candidates().is_empty());
        assert!(s
            .delivered(&[], &V::Null, true, 1000)
            .0
            .get("undelivered_since")
            .is_none());
        let streams = Streams::default();
        let (tx, _rx) = mpsc::channel(1);
        streams.register("inbox:s", 1, &tx);
        assert!(!streams.offer("tg", 1, json!({})));
        assert!(streams.offer("inbox", 1, json!({})));
        streams.remove("inbox:s");
        assert!(!streams.offer("inbox", 1, json!({})));
    }
}
