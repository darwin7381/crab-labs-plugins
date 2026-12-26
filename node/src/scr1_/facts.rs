//! A9. The take-mode Item owns the report. The projections below are
//! process-local, including during a pause in intake.
use super::util::*;
use crate::onsen::iso;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    future::Future,
    path::PathBuf,
    sync::Arc,
};

#[derive(Default)]
pub struct Allow {
    pub path: Option<PathBuf>,
    pub ids: Vec<String>,
    pub at: i64,
}
pub type Person = (String, String);
impl Allow {
    pub fn person(&mut self, meta: &Value, now: i64) -> Option<Person> {
        let (chat, id, user) = (
            string(&meta["chat_id"]),
            string(&meta["message_id"]),
            string(&meta["user_id"]),
        );
        if chat.is_empty()
            || user.is_empty()
            || !(re!(r"^\d+$").test(&id)
                || matches!(text(&meta["via"]), "web-form" | "onsen")
                    && re!(r"^form-\d+$").test(&id))
        {
            return None;
        }
        if now - self.at > 5000 {
            if let Some(v) = self
                .path
                .as_ref()
                .and_then(|p| std::fs::read(p).ok())
                .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            {
                if let Some(a) = v["allowFrom"].as_array() {
                    self.ids = a.iter().map(string).collect()
                }
            }
            self.at = now
        }
        self.ids.contains(&user).then_some((chat, id))
    }
}

#[derive(Default)]
pub struct Open {
    pub at: i64,
    pub session: bool,
    pub turn: bool,
    pub session_at: Option<i64>,
    pub item: Value,
}
#[derive(Clone)]
struct End {
    person: Person,
    by: String,
    at: String,
    detail: Value,
    turn: Value,
    stop_ms: i64,
}

#[derive(Default)]
pub struct DeliveryFacts {
    pub agent: String,
    sent: HashSet<String>,
    order: VecDeque<String>,
    groups: VecDeque<(Person, Vec<String>)>,
    pub open: HashMap<Person, Open>,
    open_order: VecDeque<Person>,
    later: Vec<End>,
    pub changed: Option<Arc<dyn Fn() + Send + Sync>>,
    pub on_seen: Option<Arc<dyn Fn(&str, &str, &str) + Send + Sync>>,
    #[cfg(test)]
    pub facts: Vec<Value>,
}
impl DeliveryFacts {
    pub fn kick(&self) {
        if let Some(f) = &self.changed {
            safe(|| f());
        }
    }
    pub fn album(&mut self, chat: &str, mut ids: Vec<String>) {
        ids.retain(|s| !s.is_empty());
        if ids.len() < 2 {
            return;
        }
        let key = (chat.into(), ids[0].clone());
        if let Some((_, prev)) = self.groups.iter_mut().find(|(p, _)| *p == key) {
            *prev = ids;
            return;
        }
        self.groups.push_back((key, ids));
        if self.groups.len() > 500 {
            self.groups.pop_front();
        }
    }
    fn ids(&self, p: &Person) -> Vec<String> {
        self.groups
            .iter()
            .find(|(k, _)| k == p)
            .map_or_else(|| vec![p.1.clone()], |(_, ids)| ids.clone())
    }
    fn emit(
        &mut self,
        p: &Person,
        state: &str,
        by: &str,
        at: &str,
        detail: &Value,
        turn: &Value,
        retry: &str,
    ) {
        for id in self.ids(p) {
            let mut key = format!("tg:{}:{}:dlv:{id}:{state}", self.agent, p.0);
            if !retry.is_empty() {
                key.push_str(&format!(":after:{retry}"))
            }
            if !self.sent.insert(key.clone()) {
                continue;
            }
            self.order.push_back(key.clone());
            if self.order.len() > 20000 {
                for k in self.order.drain(..5000) {
                    self.sent.remove(&k);
                }
            }
            let mut fact = json!({"idem_key":key,"agent":self.agent,"client":"telegram","chat":p.0,"client_msg_id":id,"state":state,"at":at});
            if !by.is_empty() {
                fact["by"] = json!(by)
            }
            if detail.as_object().is_some_and(|m| !m.is_empty()) {
                fact["detail"] = detail.clone()
            }
            for k in ["turn_id", "outcome", "bound"] {
                if truthy(&turn[k]) {
                    fact[k] = turn[k].clone()
                }
            }
            // The fleet sink suppresses recordDelivery while taking.
            #[cfg(test)]
            self.facts.push(fact);
        }
    }
    pub fn delivered(&mut self, p: &Person, at: &str, item: Value, now: i64) {
        self.emit(p, "delivered", "", at, &Value::Null, &Value::Null, "");
        if !self.open.contains_key(p) {
            self.open.insert(
                p.clone(),
                Open {
                    at: now,
                    item,
                    ..Default::default()
                },
            );
            self.open_order.push_back(p.clone());
            if self.open_order.len() > 2000 {
                self.open.remove(&self.open_order.pop_front().unwrap());
            }
        }
        self.kick()
    }
    pub fn in_session(&mut self, p: &Person, by: &str, at: &str, retry: &str, now: i64) {
        self.emit(p, "in_session", by, at, &Value::Null, &Value::Null, retry);
        for mid in self.ids(p) {
            if let Some(o) = self.open.get_mut(&(p.0.clone(), mid)) {
                o.session = true;
                o.session_at = Some(now)
            }
        }
        self.kick()
    }
    pub fn seen(&mut self, p: &Person, by: &str, at: &str, quiet: bool, turn: &str, retry: &str) {
        self.emit(
            p,
            "seen",
            by,
            at,
            &Value::Null,
            &json!({"turn_id":turn}),
            retry,
        );
        let ids = self.ids(p);
        for id in &ids {
            if let Some(o) = self.open.get_mut(&(p.0.clone(), id.clone())) {
                o.session = true;
                o.turn = true
            }
        }
        if let Some(f) = self.on_seen.as_ref().filter(|_| !quiet) {
            for id in ids {
                safe(|| f(&p.0, &id, by));
            }
        }
        self.kick()
    }
    pub fn cancel(&mut self, p: &Person, by: &str) {
        self.later.retain(|l| l.person != *p || l.by != by)
    }
    pub fn turn_end(
        &mut self,
        p: &Person,
        by: &str,
        at: &str,
        detail: Value,
        turn: Value,
        defer: Option<i64>,
    ) {
        if let Some(stop_ms) = defer {
            let e = End {
                person: p.clone(),
                by: by.into(),
                at: at.into(),
                detail,
                turn,
                stop_ms,
            };
            if let Some(prev) = self.later.iter_mut().find(|l| l.person == *p && l.by == by) {
                *prev = e
            } else {
                self.later.push(e)
            }
            return;
        }
        self.cancel(p, by);
        self.emit(p, "turn_end", by, at, &detail, &turn, "");
        for id in self.ids(p) {
            let key = (p.0.clone(), id);
            self.open.remove(&key);
            self.open_order.retain(|k| k != &key)
        }
        self.kick()
    }
    pub fn flush(&mut self, by: Option<&str>, now: i64) {
        for e in self.later.clone() {
            if by.is_none_or(|s| s == e.by) && e.stop_ms <= now {
                self.turn_end(&e.person, &e.by, &e.at, e.detail, e.turn, None)
            }
        }
    }
    pub fn status_record(&mut self, member: &str, now: i64) {
        if !matches!(member, "busy" | "stuck" | "compacting") {
            self.flush(None, now)
        }
    }
    pub fn pending_later(&self) -> usize {
        self.later.len()
    }
    /// The command wrapper passes the response turn into the answering scope.
    pub async fn handled_here<T, E, F: Future<Output = Result<T, E>>>(
        &mut self,
        p: Option<Person>,
        how: &str,
        run: impl FnOnce(Option<String>) -> F,
        mine: impl FnOnce(Option<&T>) -> bool,
    ) -> Result<T, E> {
        let turn = p.as_ref().map(|p| {
            self.emit(
                p,
                "delivered",
                "",
                &iso(crate::now_ms()),
                &Value::Null,
                &Value::Null,
                "",
            );
            units(&format!("daemon:{}:{}", p.0, p.1), 120)
        });
        let result = run(turn.clone()).await;
        if let Some(p) = p.filter(|_| mine(result.as_ref().ok())) {
            self.emit(
                &p,
                "turn_end",
                "daemon",
                &iso(crate::now_ms()),
                &json!({"handled_here":how}),
                &json!({"turn_id":turn,"outcome":if result.is_ok(){"done"}else{"failed"}}),
                "",
            )
        }
        result
    }
}
pub fn call_state_on(value: Option<&str>, agent: &str) -> bool {
    let v = value.unwrap_or("").trim();
    v.is_empty()
        || !matches!(
            v.to_ascii_lowercase().as_str(),
            "0" | "off" | "false" | "no"
        ) && v.split(',').map(str::trim).any(|s| s == "*" || s == agent)
}
pub const CALL_LEDGER_RESULT: &str = "只記錄，沒有交給任何一條 session";
#[derive(Default)]
pub struct CallFacts {
    pub ledger: u64,
    later: HashMap<String, i64>,
    sent: HashMap<String, Value>,
}
impl CallFacts {
    pub fn routed(&mut self, _event: &str, session: Option<&str>) {
        if session.is_none() {
            self.ledger += 1
        }
    }
    pub fn running(&mut self, event: &str) {
        self.cancel(event)
    }
    pub fn handed_over(&mut self, event: &str) {
        if self.sent.get(event).is_some_and(|v| {
            v["session"] != "main" && matches!(text(&v["state"]), "running" | "accepted")
        }) {
            self.cancel(event)
        }
    }
    pub fn put_back(&mut self, event: &str) {
        self.cancel(event)
    }
    pub fn ended(&mut self, event: &str) -> Option<String> {
        self.cancel(event);
        None
    }
    pub fn complete_later(&mut self, _: &str) {} // Active take never schedules a separate line.
    pub fn cancel(&mut self, event: &str) {
        self.later.remove(event);
    }
    pub fn status_record(&mut self, member: &str, now: i64) {
        if !matches!(member, "busy" | "stuck" | "compacting") {
            self.later.retain(|_, &mut at| at > now)
        }
    }
    pub fn flush(&mut self) {
        self.later.clear()
    }
    pub fn receipt(&self) -> Value {
        json!({"ok":false,"fate":"over","why":"Onsen projects this Call from its Item."})
    }
    pub async fn find_run<F: Future<Output = Value>>(
        &self,
        run: &str,
        lookup: Option<impl FnOnce(&str) -> F>,
    ) -> Value {
        match lookup {
            Some(f) => f(run).await,
            None => json!({"none":true}),
        }
    }
    pub fn health(&self) -> Value {
        json!({"moments":0,"skipped":0,"ledger":self.ledger,"settling":self.later.len(),"followed":self.sent.len()})
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn command_is_its_own_turn() {
        let mut f = DeliveryFacts::default();
        let result = f
            .handled_here(
                Some(("17".into(), "42".into())),
                "command",
                |turn| async { Ok::<_, ()>(turn.unwrap()) },
                |_| true,
            )
            .await
            .unwrap();
        assert_eq!(result, "daemon:17:42");
        assert!(f.open.is_empty());
        assert_eq!(f.facts.len(), 2);
        assert_eq!(f.facts[1]["by"], "daemon");
        assert_eq!(f.facts[1]["turn_id"], result);
        let e = f
            .handled_here(
                Some(("17".into(), "43".into())),
                "menu",
                |_| async { Err::<(), _>("error") },
                |r| r.is_none(),
            )
            .await;
        assert!(e.is_err());
        assert_eq!(f.facts[3]["outcome"], "failed");
        let mut c = CallFacts::default();
        c.later.insert("e".into(), 1);
        c.status_record("busy", 2);
        assert_eq!(c.health()["settling"], 1);
        c.routed("e", None);
        c.status_record("idle", 2);
        assert_eq!(c.health()["moments"], 0);
        assert_eq!(c.health()["ledger"], 1);
        assert_eq!(c.receipt()["fate"], "over");
    }
    #[test]
    fn album_settlement_and_allowlist() {
        let mut a = Allow {
            ids: vec!["7".into()],
            ..Default::default()
        };
        let p = a
            .person(
                &json!({"chat_id":17,"message_id":"form-1","user_id":7,"via":"onsen"}),
                5000,
            )
            .unwrap();
        assert!(a
            .person(
                &json!({"chat_id":17,"message_id":"form-1","user_id":7}),
                5001
            )
            .is_none());
        let mut f = DeliveryFacts::default();
        f.album("17", vec![p.1.clone(), "2".into()]);
        for retry in ["", "", "r"] {
            f.in_session(&p, "main", "t", retry, 1)
        }
        assert_eq!(f.facts.len(), 4);
        assert!(text(&f.facts[3]["idem_key"]).ends_with(":after:r"));
        f.turn_end(&p, "main", "t", Value::Null, Value::Null, Some(2));
        f.status_record("stuck", 3);
        assert_eq!(f.pending_later(), 1);
        f.cancel(&p, "main");
        f.flush(None, 10);
        assert_eq!(f.facts.len(), 4)
    }
}
