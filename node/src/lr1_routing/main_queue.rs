//! A20. Main delivery state lives with each TG journal, across generations.
use super::{attention::*, journal::Journal, state::State, *};
use std::sync::{Arc, Mutex, Weak};
pub type Main = Arc<dyn MainHooks>;
/// Journal-side adapters. Pump only signals the owner. It must not block or
/// call back into a locked State. None indicates that a service is absent.
pub trait MainHooks: Send + Sync {
    fn is_main(&self, _session: &str, _pid: i64) -> bool {
        false
    }
    fn pump(&self, _why: Option<&str>) {}
    fn member(&self) -> Option<String> {
        None
    }
    fn call_id(&self, _journal: &Journal, _event: &str) -> Option<String> {
        None
    }
    fn private_text(&self, _event: &str) -> Option<String> {
        None
    }
    fn resume_owed(&self, _r: &V) -> bool {
        false
    }
    fn queue_details(&self, _entries: &[V], _priority: &V) -> Option<V> {
        None
    }
    fn open(&self, _j: &mut Journal, _id: &str, _fields: V, _now: i64) -> Res<()> {
        Err("main events unavailable".into())
    }
    fn set(&self, _j: &mut Journal, _id: &str, _which: Duty<'_>, _patch: V, _now: i64) -> Res<()> {
        Err("main events unavailable".into())
    }
    fn add(&self, _j: &mut Journal, _id: &str, _ob: V, _now: i64) -> Res<()> {
        Err("main events unavailable".into())
    }
    fn record_inbound(&self, _j: &mut Journal, _ev: &V, _opt: V, _now: i64) -> Res<V> {
        Err("inbound events unavailable".into())
    }
    fn main_obs(&self, _j: &Journal, _id: &str) -> Vec<V> {
        vec![]
    }
    fn handed(&self, _ev: &V, _class: &str) -> Vec<V> {
        vec![]
    }
    fn hand_to_main(
        &self,
        _j: &mut Journal,
        _id: &str,
        _text: &str,
        _wake: V,
        _now: i64,
    ) -> Res<()> {
        Err("main handoff unavailable".into())
    }
}
impl MainHooks for () {}
pub enum Duty<'a> {
    Main,
    Waiting,
    Id(&'a str),
}
#[derive(Default)]
pub struct MainQueue {
    pub hooks: Option<Main>,
    pub wake_times: Vec<i64>,
    pub seq: u64,
    did_seq: u64,
    pub take_since: Option<(String, i64)>,
    pub take_epoch: u64,
    pub(super) slot: Weak<Mutex<Option<State>>>,
    pub(super) alarm: Option<String>,
    pub(super) timer: Option<tokio::task::AbortHandle>,
    pub(super) timer_at: i64,
    pub(super) arm: u64,
}
impl Drop for MainQueue {
    fn drop(&mut self) {
        if let Some(t) = self.timer.take() {
            t.abort()
        }
    }
}
impl State {
    pub fn start_queue(&mut self, slot: &audit::Slot, hooks: Main, boot: i64) -> Res<()> {
        self.delivery.hooks = Some(hooks);
        self.delivery.slot = Arc::downgrade(slot);
        self.delivery.wake_times = self.journal.handoff_wakes(boot - HOUR)?;
        self.delivery.alarm = self
            .journal
            .pending("msg")
            .iter()
            .rev()
            .find(|r| yes(&r["countdown"]) && r["state"] == "queued")
            .map(|r| string(&r["id"]));
        self.arm_countdown(boot)
    }
    pub(super) fn main_hooks(&self) -> Res<Main> {
        self.delivery
            .hooks
            .clone()
            .ok_or_else(|| "main unavailable".into())
    }
    pub fn item_owed(&self, r: &V) -> bool {
        !yes(&r["pending_correction"])
            && r["kind"] != "digest"
            && yes(&r["event"])
            && self
                .journal
                .active("event", s(&r["event"]))
                .is_some_and(|ev| {
                    list(&ev["obligations"]).iter().any(|o| {
                        o["kind"] == "main"
                            && o["state"] == "open"
                            && (!yes(&o["item"])
                                || o["item"] == r["id"]
                                || list(&o["earlier"]).contains(&r["id"]))
                    })
                })
    }
    pub fn owed(&self, r: &V) -> bool {
        let first = &r["onsen_items"][0];
        if first["kind"] == "resume" && first["from"] == self.agent {
            return self
                .delivery
                .hooks
                .as_ref()
                .is_some_and(|m| m.resume_owed(r));
        }
        self.item_owed(r)
    }
}

fn base36(mut n: u64) -> String {
    let mut digits = vec![];
    loop {
        digits.push(char::from_digit((n % 36) as u32, 36).unwrap());
        n /= 36;
        if n == 0 {
            break;
        }
    }
    digits.into_iter().rev().collect()
}
pub fn held_cut(r: &V) -> bool {
    r["state"] == "queued" && r["reason"] == "interrupted"
}
pub fn waits_retry(r: &V, now: i64) -> bool {
    r["state"] == "queued"
        && (r["reason"] == "stop_failure_cap" || number(&r["fail_retry_at"]) > now)
}
pub fn handback(r: &V) -> bool {
    list(&r["onsen_items"]).iter().any(|a| a["main"] == true)
}
pub fn back_reason<'a>(r: &'a V, why: &'a str) -> &'a str {
    match s(&r["reason"]) {
        "interrupted" | "batched" => s(&r["reason"]),
        _ => why,
    }
}
impl State {
    fn batch_wait(&self) -> i64 {
        let n = self
            .conf
            .lanes_defer_max_wait_s
            .filter(|n| n.is_finite())
            .unwrap_or(2700.);
        (n.max(0.) * 1000.) as i64
    }
    pub fn batched_rider(&self, r: &V, now: i64) -> bool {
        if r["state"] != "queued"
            || r["reason"] != "batched"
            || r["wake_at"].as_f64().is_some_and(|t| now as f64 >= t)
        {
            return false;
        }
        let wait = self.batch_wait();
        let at = timing::date(s(coalesce(&[&r["batched_at"], &r["ts"]])))
            .filter(|t| *t != 0)
            .unwrap_or(now);
        wait <= 0 || now - at < wait
    }
    pub fn waiting_for_batch(&self, r: &V, now: i64) -> bool {
        wait_for_stop(&r["attention"], now)
            && now - number(&r["attention"]["at"])
                < number(&r["idle_delay"]).max(self.wakes(now).delay())
    }
    pub fn for_gen(&self, r: &V, g: &V) -> bool {
        !yes(&r["target"])
            || r["target"] == g["session_id"]
            || r["target"] == "main:private"
                && self
                    .delivery
                    .hooks
                    .as_ref()
                    .and_then(|m| m.private_text(s(&r["event"])))
                    .is_some()
    }
    pub fn can_take(&mut self, g: &V, now: i64) -> bool {
        let member = self.delivery.hooks.as_ref().and_then(|h| h.member());
        if member.as_deref() != Some("idle") {
            self.delivery.take_since = None;
            return member.is_none() && g["state"] == "idle";
        }
        if self
            .delivery
            .take_since
            .as_ref()
            .is_none_or(|(id, _)| g["id"] != *id)
        {
            self.delivery.take_since = Some((string(&g["id"]), now))
        }
        true
    }
    pub fn delivery_now(&mut self, now: i64) -> String {
        let Some(g) = self.main.clone() else {
            return "gone".into();
        };
        if g["state"] != "idle" {
            return string(&g["state"]);
        }
        if self.can_take(&g, now) {
            "offer".into()
        } else {
            self.delivery
                .hooks
                .as_ref()
                .and_then(|h| h.member())
                .unwrap_or_else(|| string(&g["state"]))
        }
    }
    pub fn status_changed(&mut self, cleared: Option<i64>, now: i64) -> Res<()> {
        if self.journal.failed.is_some() {
            return Ok(());
        }
        self.delivery.take_epoch += 1;
        if let Some(g) = self.main.clone() {
            if let Some(at) = cleared.filter(|t| {
                g["state"] == "walled"
                    && *t >= number(&g["wall_refused_at"]).div_euclid(1000) * 1000
            }) {
                self.main = self.journal.write(
                    now,
                    "main",
                    s(&g["id"]),
                    "walled",
                    json!({"wall_clear_at":at}),
                    &[],
                )?;
            }
            self.can_take(&g, now);
            for r in self.journal.pending("msg") {
                if r["state"] == "queued"
                    && yes(&r["missed_state"])
                    && r["missed_state"] != self.delivery_now(now)
                {
                    self.journal.write(
                        now,
                        "msg",
                        s(&r["id"]),
                        "queued",
                        json!({"missed_state":null}),
                        &[],
                    )?;
                }
            }
        }
        self.main_hooks()?.pump(cleared.map(|_| "wall-clear"));
        Ok(())
    }
    pub fn queued_for_offer(&mut self, r: &V, g: &V, now: i64) -> bool {
        r["state"] == "queued"
            && self.owed(r)
            && (if self.countdown(now).is_some() {
                !self.held_for_countdown(r, now)
            } else {
                !self.waiting_for_batch(r, now) && !self.batched_rider(r, now)
            })
            && !(yes(&r["onsen_items"])
                && r["missed_state"] == self.delivery_now(now)
                && r["missed_gen"] == g["id"])
            && self.for_gen(r, g)
            && !waits_retry(r, now)
    }
    pub fn enqueue(&mut self, kind: &str, notif: &V, o: &V, now: i64) -> Res<String> {
        let hooks = self.main_hooks()?;
        self.delivery.did_seq += 1;
        let id = format!("m-{}-{}", base36(now as u64), base36(self.delivery.did_seq));
        let mut params = json!({});
        extend(&mut params, &notif["params"]);
        let mut meta = json!({});
        extend(&mut meta, &params["meta"]);
        meta["did"] = json!(id);
        params["meta"] = meta;
        let g = self.main.clone().unwrap_or_default();
        let event = s(&o["event"]);
        let ev = if event.is_empty() {
            V::Null
        } else {
            self.journal.get("event", event)?.unwrap_or_default()
        };
        let attention = list(&ev["obligations"])
            .iter()
            .find(|ob| ob["kind"] == "main" && ob["state"] == "open" && yes(&ob["attention"]))
            .map(|ob| &ob["attention"])
            .unwrap_or(&V::Null);
        let call = if !o["fields"]["call_id"].is_null() {
            o["fields"]["call_id"].clone()
        } else if !event.is_empty() {
            json!(hooks.call_id(&self.journal, event))
        } else {
            V::Null
        };
        let mut fields = json!({"kind":kind,"via":o["via"].as_str().unwrap_or("tg"),"event":o["event"],"notif":{"method":notif["method"],"params":params}});
        if yes(attention) {
            fields["attention"] = attention.clone();
            fields["idle_delay"] = json!(self.wakes(now).delay())
        }
        if yes(&call) {
            fields["call_id"] = call;
            if yes(&g) {
                fields["queued_gen"] = g["id"].clone()
            }
            if !yes(&g) || g["state"] == "starting" || hooks.member().as_deref() == Some("offline")
            {
                fields["waited"] = json!("offline")
            } else if self.wall_active {
                fields["waited"] = json!("wall")
            }
        }
        if yes(&o["target"]) {
            fields["target"] = o["target"].clone()
        }
        extend(&mut fields, &o["fields"]);
        let batch = yes(&o["batched"]);
        if batch {
            fields["reason"] = json!("batched");
            fields["batched_at"] = json!(iso(now))
        }
        let r = self
            .journal
            .write(now, "msg", &id, "queued", fields, &[])?
            .ok_or("missing queued message")?;
        self.delivery.seq += 1;
        if yes(&r["countdown"]) {
            self.delivery.alarm = Some(id.clone());
            self.arm_countdown(now)?
        }
        let held = self.held_for_countdown(&r, now);
        if held
            && self.delivery.alarm.as_deref() != Some(&id)
            && countdown::limit(&r, self.event_of(&r)) < self.delivery.timer_at
        {
            self.arm_countdown(now)?
        }
        let reason = if held {
            "countdown: rides the timed wake".into()
        } else if kind == "digest" {
            "information: rides the next delivery".into()
        } else if wait_for_stop(attention, now) {
            "handoff waits for Stop, the busy limit or an idle batch".into()
        } else if batch {
            if let Some(t) = o["fields"]["wake_at"].as_f64() {
                format!("batched: rides the next delivery until the batch limit or the mail due window at {}",iso(t as i64))
            } else {
                let wait = self.batch_wait();
                let suffix = if wait > 0 {
                    format!(
                        " (it leads one after {} min)",
                        (wait as f64 / MINUTE as f64).round() as i64
                    )
                } else {
                    String::new()
                };
                format!(
                    "batched: rides the next delivery to the main and never wakes it alone{suffix}"
                )
            }
        } else if !yes(&g) {
            "main gone: offered to the next gen".into()
        } else if g["state"] == "in_turn" {
            "main in a turn: pulled at its next tool boundary or Stop".into()
        } else if g["state"] != "idle" {
            format!("main {}", s(&g["state"]))
        } else if !self.can_take(&g, now) {
            format!(
                "main {} (the status record): offered when the record says it can take it",
                hooks.member().unwrap_or_else(|| "null".into())
            )
        } else {
            String::new()
        };
        if !reason.is_empty() {
            self.journal
                .write(now, "wake", &id, "no_wake", json!({"reason":reason}), &[])?;
        }
        if kind != "digest" && !held {
            hooks.pump(Some(if kind == "joey" || self.countdown(now).is_some() {
                "own"
            } else {
                "person"
            }))
        }
        Ok(id)
    }

    pub fn queue_counts(&self, details: bool, priority: &V) -> Option<V> {
        let main = self.delivery.hooks.as_ref()?;
        self.journal.check().ok()?;
        let rows: Vec<_> = self
            .journal
            .pending("msg")
            .into_iter()
            .filter(|r| {
                matches!(s(&r["state"]), "queued" | "offered")
                    && !yes(&r["countdown"])
                    && self.item_owed(r)
            })
            .collect();
        let n = rows.iter().filter(|r| r["state"] == "queued").count();
        let mut counts = json!({"pending":n,"unread_by_member":rows.len()-n});
        if details {
            let entries: Vec<_> = rows
                .iter()
                .map(|r| {
                    let p = &r["notif"]["params"];
                    let ev = self.event_of(r);
                    let sender = r
                        .get("queue_sender")
                        .filter(|v| !v.is_null())
                        .or_else(|| {
                            list(&r["onsen_items"])
                                .iter()
                                .find(|a| a["kind"] == "message")
                        })
                        .unwrap_or(&V::Null);
                    let mut kind = coalesce(&[
                        &r["source_kind"],
                        &p["meta"]["kind"],
                        &ev["call"]["kind"],
                        &r["kind"],
                    ])
                    .clone();
                    let mut from = coalesce(&[&r["from"], &p["meta"]["user"], &ev["from"]]);
                    if !s(&sender["from"]).trim().is_empty() {
                        if matches!(s(&kind), "joey_tg" | "joey_form" | "joey_edit" | "joey")
                            && s(&sender["from"]).to_lowercase() != "joey"
                        {
                            kind = json!(if sender["from_kind"] == "agent" {
                                "peer_call"
                            } else {
                                "other"
                            })
                        }
                        from = &sender["from"];
                    }
                    json!({"at":r["created"],"kind":kind,"from":from,"text":p["content"]})
                })
                .collect();
            extend(&mut counts, &main.queue_details(&entries, priority)?)
        }
        Some(counts)
    }
}
