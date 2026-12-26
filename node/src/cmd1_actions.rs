//! A14–A15. Each handle has its own chain of calls. Changing the entry for
//! a repeated key never changes the chain already attached to an older handle.
use super::{clip, entry::string, node::collapse, truthy};
use crate::{
    now_ms,
    onsen::{Fail, Member},
};
use futures_util::{stream::FuturesUnordered, FutureExt, StreamExt};
use reqwest::Method;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    future::Future,
    panic::AssertUnwindSafe,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::watch;

pub fn line(s: &str, max: usize) -> String {
    shorten(&collapse(s), max)
}
fn shorten(s: &str, max: usize) -> String {
    if s.encode_utf16().count() > max {
        clip(s, max - 1) + "…"
    } else {
        s.into()
    }
}

#[derive(Default)]
pub struct NewAction {
    pub source: String,
    pub menu_kind: Option<String>,
    pub session_id: Option<String>,
    pub assignees: Vec<String>,
    pub summary: String,
    pub body: String,
    pub options: Vec<(String, String)>,
    pub expires_at: Option<String>,
    pub expiry_note: String,
}

impl NewAction {
    fn post(&self) -> Value {
        let options: Vec<_> = self
            .options
            .iter()
            .map(|(id, label)| {
                let label = line(label, 80);
                json!({"id":id,"label":if label.is_empty(){id}else{&label}})
            })
            .collect();
        let mut body = json!({"source":self.source,"assignees":self.assignees,"summary":line(&self.summary,200),"options":options});
        if let Some(k) = &self.menu_kind {
            body["menu_kind"] = json!(k);
        }
        if let Some(id) = self.session_id.as_ref().filter(|s| !s.is_empty()) {
            body["session_id"] = json!(clip(id, 120));
        }
        if !self.body.is_empty() {
            body["body"] = json!({"format":"markdown","text":shorten(&self.body,4000)});
        }
        if let Some(at) = self.expires_at.as_ref().filter(|s| !s.is_empty()) {
            body["expires_at"] = json!(at);
            let note = line(&self.expiry_note, 2000);
            if !note.is_empty() {
                body["expiry_note"] = json!(note);
            }
        }
        body
    }
}

#[derive(Clone, Default)]
pub struct Record {
    pub id: Option<String>,
    pub version: i64,
    pub state: String,
    pub applied_at: Option<String>,
    pub selected: Option<String>,
    pub assignees: Vec<String>,
    pub source: Option<String>,
    pub menu_kind: Option<String>,
}

pub struct Handle {
    pub key: String,
    pub made: i64,
    record: Mutex<Record>,
    tail: Mutex<watch::Receiver<bool>>,
}

impl Handle {
    fn new(key: String, record: Record) -> Arc<Self> {
        Arc::new(Self {
            key,
            made: now_ms(),
            record: Mutex::new(record),
            tail: Mutex::new(watch::channel(true).1),
        })
    }
    pub fn record(&self) -> Record {
        self.record.lock().unwrap().clone()
    }
    pub fn id(&self) -> Option<String> {
        self.record.lock().unwrap().id.clone()
    }
    fn snapshot(&self) -> watch::Receiver<bool> {
        self.tail.lock().unwrap().clone()
    }
    pub async fn settled(&self) {
        let _ = self.snapshot().wait_for(|v| *v).await;
    }
    pub fn assignee(&self, who: Option<&str>) -> String {
        let r = self.record.lock().unwrap();
        let who = who.filter(|w| !w.is_empty());
        who.filter(|w| r.assignees.iter().any(|s| s == w))
            .or_else(|| r.assignees.first().map(String::as_str))
            .or(who)
            .unwrap_or("joey")
            .to_owned()
    }
}

#[derive(Default)]
struct Stats {
    created: usize,
    cancelled: usize,
    conflicts: usize,
    failed: usize,
    skipped: usize,
    last_error: Option<String>,
    credential_warning: i64,
    retries: usize,
}
#[derive(Default)]
struct Registry {
    keys: VecDeque<Arc<Handle>>,
    ids: HashMap<String, Arc<Handle>>,
    stats: Stats,
}

impl Registry {
    fn keep(&mut self, h: Arc<Handle>) {
        if let Some(id) = h.id().filter(|id| !id.is_empty()) {
            self.ids.insert(id, h.clone());
        }
        if let Some(old) = self.keys.iter_mut().find(|old| old.key == h.key) {
            *old = h
        } else {
            self.keys.push_back(h)
        }
        while self.keys.len() > 500 {
            let old = self.keys.pop_front().unwrap();
            if let Some(id) = old.id() {
                if self.ids.get(&id).is_some_and(|v| Arc::ptr_eq(v, &old)) {
                    self.ids.remove(&id);
                }
            }
        }
    }
}

pub struct Actions {
    member: Arc<Member>,
    registry: Mutex<Registry>,
}

type Response = Result<(u16, Value), String>;

fn error(data: &Value) -> String {
    let error = &data["error"];
    if error.is_object() {
        format!(
            "{} {}",
            string(&error["code"]),
            line(&string(&error["message"]), 140)
        )
        .trim()
        .to_owned()
    } else {
        line(&string(&data["detail"]), 140)
    }
}

impl Actions {
    pub fn new(member: Arc<Member>) -> Arc<Self> {
        Arc::new(Self {
            member,
            registry: Mutex::default(),
        })
    }

    pub fn health(&self) -> Value {
        let reg = self.registry.lock().unwrap();
        let s = &reg.stats;
        json!({"on":true,"created":s.created,"resolved":0,"applied":0,"cancelled":s.cancelled,"conflicts":s.conflicts,"failed":s.failed,"skipped":s.skipped,"last_error":s.last_error,"followed":reg.keys.len()})
    }

    fn queue<F, Fut>(self: &Arc<Self>, h: &Arc<Handle>, job: F)
    where
        F: FnOnce(Arc<Self>, Arc<Handle>) -> Fut + Send + 'static,
        Fut: Future<Output = ()> + Send + 'static,
    {
        let (done, rx) = watch::channel(false);
        let mut previous = std::mem::replace(&mut *h.tail.lock().unwrap(), rx);
        let (acts, h) = (self.clone(), h.clone());
        tokio::spawn(async move {
            let _ = previous.wait_for(|v| *v).await;
            if AssertUnwindSafe(async { job(acts.clone(), h.clone()).await })
                .catch_unwind()
                .await
                .is_err()
            {
                acts.registry.lock().unwrap().stats.failed += 1;
                tracing::warn!(
                    "{}: onsen action {}: queued operation failed",
                    acts.member.name,
                    h.key
                );
            }
            done.send_replace(true);
        });
    }

    async fn call(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
        key: Option<&str>,
    ) -> Response {
        let mut last = None;
        let mut reason = String::new();
        for delay in [0, 1000, 4000] {
            if delay > 0 {
                tokio::time::sleep(Duration::from_millis(delay)).await;
                self.registry.lock().unwrap().stats.retries += 1;
            }
            match self
                .member
                .request(method.clone(), path, body, key, Duration::from_millis(5000))
                .await
            {
                Ok((status, v)) if status != 429 && status < 500 => return Ok((status, v)),
                Ok(r) => last = Some(r),
                Err(Fail::NoCredential) => {
                    let mut registry = self.registry.lock().unwrap();
                    if now_ms() - registry.stats.credential_warning > 3_600_000 {
                        registry.stats.credential_warning = now_ms();
                        tracing::warn!("{}: onsen action: no mesh credential; Actions are not reported to Onsen",self.member.name);
                    }
                    return Err("no answer".into());
                }
                Err(e) => reason = clip(&e.to_string(), 160),
            }
        }
        last.ok_or(reason)
    }

    fn fail(&self, what: &str, result: Response) {
        let why = match result {
            Ok((status, v)) => format!("HTTP {status} {}", error(&v)),
            Err(e) => e,
        };
        let msg = clip(&format!("{what}: {why}"), 200);
        let mut registry = self.registry.lock().unwrap();
        registry.stats.failed += 1;
        tracing::warn!("{}: onsen action: {msg}", self.member.name);
        registry.stats.last_error = Some(msg);
    }

    fn take(&self, h: &Arc<Handle>, data: &Value) {
        if !data.is_object() {
            return;
        }
        let mut registry = self.registry.lock().unwrap();
        let mut rec = h.record.lock().unwrap();
        if !data["id"].is_null() && rec.id.is_none() {
            let id = string(&data["id"]);
            registry.ids.insert(id.clone(), h.clone());
            rec.id = Some(id);
        }
        if let Some(v) = integer(&data["version"]) {
            rec.version = v
        }
        if let Some(s) = data["state"].as_str() {
            rec.state = s.into()
        }
        if let Some(at) = data.get("applied_at") {
            rec.applied_at = at.as_str().map(str::to_owned)
        }
        if let Some(selected) = data.get("selected_option_id") {
            rec.selected = selected.as_str().map(str::to_owned)
        }
        if let Some(users) = data["assignees"]
            .as_array()
            .filter(|users| users.iter().all(Value::is_string))
        {
            rec.assignees = users.iter().map(string).collect();
        }
        if rec.source.is_none() && matches!(data["source"].as_str(), Some("permission" | "menu")) {
            rec.source = Some(string(&data["source"]));
        }
        if rec.menu_kind.is_none() {
            rec.menu_kind = data["menu_kind"].as_str().map(str::to_owned);
        }
    }

    pub fn open(self: &Arc<Self>, action: NewAction, key: String) -> Option<Arc<Handle>> {
        let why = if action.assignees.is_empty() {
            "no assignee"
        } else if action.options.is_empty() {
            "no option"
        } else if action.options.len() > 10 {
            "more than 10 options"
        } else if line(&action.summary, 200).is_empty() {
            "no summary"
        } else {
            ""
        };
        if !why.is_empty() {
            self.registry.lock().unwrap().stats.skipped += 1;
            tracing::info!(
                "{}: onsen action: not made ({why}): {key}",
                self.member.name
            );
            return None;
        }
        let h = Handle::new(
            key,
            Record {
                source: Some(action.source.clone()),
                assignees: action.assignees.clone(),
                menu_kind: action.menu_kind.clone(),
                state: "pending".into(),
                ..Default::default()
            },
        );
        let mut reg = self.registry.lock().unwrap();
        reg.keep(h.clone());
        self.queue(&h, move |acts, h| async move {
            let result = acts
                .call(
                    Method::POST,
                    "/v1/actions",
                    Some(&action.post()),
                    Some(&h.key),
                )
                .await;
            match result {
                Ok((200 | 201, v)) if !v["data"]["id"].is_null() => {
                    acts.take(&h, &v["data"]);
                    acts.registry.lock().unwrap().stats.created += 1;
                    let r = h.record();
                    let menu = r.menu_kind.map(|s| format!(" {s}")).unwrap_or_default();
                    tracing::info!(
                        "{}: onsen action {}: made ({}{menu}, {}, for {})",
                        acts.member.name,
                        r.id.unwrap_or_default(),
                        action.source,
                        r.state,
                        action.assignees.join(",")
                    );
                }
                other => {
                    h.record.lock().unwrap().state = "failed".into();
                    acts.fail(&format!("create {}", h.key), other);
                }
            }
        });
        Some(h)
    }

    pub fn cancel(self: &Arc<Self>, h: &Arc<Handle>, reason: &str) {
        let why = line(reason, 300);
        self.queue(h, move |acts, h| async move {
            let r = h.record();
            let Some(id) = r.id.filter(|s| !s.is_empty()) else {
                return;
            };
            if matches!(r.state.as_str(), "cancelled" | "expired")
                || r.applied_at.is_some_and(|s| !s.is_empty())
            {
                return;
            }
            let base = format!("/v1/actions/{id}");
            let path = format!("{base}/cancel");
            let body = |version| json!({"expected_version":version,"note":why,"reason":why});
            let mut result = acts
                .call(Method::POST, &path, Some(&body(r.version)), None)
                .await;
            if matches!(result, Ok((409, _))) {
                if let Ok((200, v)) = acts.call(Method::GET, &base, None, None).await {
                    let d = &v["data"];
                    let version = d["version"]
                        .as_f64()
                        .or_else(|| d["version"].as_str()?.parse().ok());
                    let again = (d["state"] == "open"
                        || d["state"] == "resolved" && !truthy(&d["applied_at"]))
                        && version != Some(r.version as f64);
                    acts.take(&h, d);
                    if again {
                        result = acts
                            .call(Method::POST, &path, Some(&body(h.record().version)), None)
                            .await;
                    }
                }
            }
            match result {
                Ok((200, v)) => {
                    acts.take(&h, &v["data"]);
                    acts.registry.lock().unwrap().stats.cancelled += 1;
                    tracing::info!(
                        "{}: onsen action {id}: cancelled ({})",
                        acts.member.name,
                        line(&why, 120)
                    );
                }
                Ok((409, v)) => {
                    acts.registry.lock().unwrap().stats.conflicts += 1;
                    tracing::info!(
                        "{}: onsen action {id}: not cancelled, already over ({})",
                        acts.member.name,
                        error(&v)
                    );
                }
                other => acts.fail(&format!("cancel {id}"), other),
            }
        });
    }

    // The claim is the only acknowledgement in fleet take mode. Keep the
    // serial ordering without writing /applied or inventing an applied_at.
    pub fn applied(self: &Arc<Self>, h: &Arc<Handle>) {
        self.queue(h, |_, _| async {});
    }

    pub async fn resolver(&self, id: &str) -> Option<String> {
        match self
            .member
            .get(&format!("/v1/actions/{id}"), Duration::from_millis(3000))
            .await
        {
            Ok((200, v)) => v["data"]["resolved_by"].as_str().map(str::to_owned),
            _ => None,
        }
    }

    pub async fn wait_for_creation(&self, id: &str) {
        let mut pending = FuturesUnordered::new();
        {
            let reg = self.registry.lock().unwrap();
            if reg.ids.contains_key(id) {
                return;
            }
            for h in &reg.keys {
                let r = h.record();
                if r.id.is_some() || r.state != "pending" {
                    continue;
                }
                let h = h.clone();
                let mut tail = h.snapshot();
                pending.push(async move {
                    let _ = tail.wait_for(|v| *v).await;
                    h.id()
                });
            }
        }
        while let Some(made) = pending.next().await {
            if made.as_deref() == Some(id) {
                break;
            }
        }
    }

    pub fn adopt(&self, id: &str, version: i64) -> Arc<Handle> {
        let mut reg = self.registry.lock().unwrap();
        if let Some(h) = reg.ids.get(id) {
            let mut rec = h.record.lock().unwrap();
            rec.version = rec.version.max(version);
            return h.clone();
        }
        let h = Handle::new(
            format!("adopted:{id}"),
            Record {
                id: Some(id.to_owned()),
                version,
                state: "open".into(),
                ..Default::default()
            },
        );
        reg.keep(h.clone());
        h
    }
}

pub(super) fn integer(v: &Value) -> Option<i64> {
    v.as_i64()
        .or_else(|| v.as_f64().filter(|n| n.fract() == 0.0).map(|n| n as i64))
}

#[cfg(test)]
mod tests {
    use super::super::fixtures::Fixture;
    use super::*;

    fn menu() -> NewAction {
        NewAction {
            source: "menu".into(),
            menu_kind: Some("other".into()),
            session_id: Some("main".into()),
            assignees: vec!["joey".into()],
            summary: " \n choose\t one ".into(),
            body: "x".repeat(4001),
            options: vec![("one".into(), "  ".into())],
            expiry_note: "a\nb".into(),
            ..Default::default()
        }
    }
    #[tokio::test]
    async fn validate_normalize_and_reject_four_hundred_without_retry() {
        let f = Fixture::new().await;
        let acts = &f.ctl.state.actions;
        let mut bad = menu();
        bad.options.resize(11, ("x".into(), "xx".into()));
        assert!(acts.open(bad, "bad".into()).is_none());
        assert_eq!(acts.health()["skipped"], 1);
        assert!(f.calls().is_empty());
        f.answer(
            400,
            json!({"error":{"code":"bad","message":" no\nchoice "}}),
        );
        let h = acts.open(menu(), "try".into()).unwrap();
        acts.cancel(&h, "stop");
        h.settled().await;
        assert_eq!(f.calls().len(), 1);
        let body = &f.calls()[0].body;
        assert_eq!(body["summary"], "choose one");
        assert_eq!(body["options"][0]["label"], "one");
        assert_eq!(body["body"]["text"], "x".repeat(3999) + "…");
        assert!(body.get("expiry_note").is_none());
        assert_eq!(h.record().state, "failed");
        assert_eq!(
            acts.health()["last_error"],
            "create try: HTTP 400 bad no choice"
        );
        let mut long = menu();
        long.expiry_note = "y".repeat(2001);
        long.expires_at = Some("now".into());
        assert_eq!(long.post()["expiry_note"], "y".repeat(1999) + "…");
    }

    #[tokio::test]
    async fn action_retries_at_one_and_five_seconds_with_one_key() {
        let f = Fixture::new().await;
        let acts = &f.ctl.state.actions;
        f.answer(429, Value::Null);
        f.answer(503, Value::Null);
        f.answer(
            201,
            json!({"data":{"id":8,"version":1,"state":"open","assignees":["amy"]}}),
        );
        let h = acts.open(menu(), "cmd:test".into()).unwrap();
        h.settled().await;
        let calls = f.calls();
        assert_eq!(calls.len(), 3);
        assert!(calls.iter().all(|r| r.path == "/v1/actions"
            && r.method == Method::POST
            && r.key.as_deref() == Some("cmd:test")
            && r.body == calls[0].body));
        assert!(calls[1].at.duration_since(calls[0].at) >= Duration::from_millis(990));
        assert!(calls[2].at.duration_since(calls[1].at) >= Duration::from_millis(3990));
        assert!(h.made <= now_ms());
        assert_eq!(h.id().unwrap(), "8");
        assert_eq!(h.record().version, 1);
        assert_eq!(h.assignee(Some("joe")), "amy");
        assert_eq!(acts.health()["created"], 1);
        assert_eq!(acts.registry.lock().unwrap().stats.retries, 2);
    }

    #[tokio::test]
    async fn cancel_after_creation_refreshes_a_conflict_only_if_unapplied() {
        for applied in [false, true] {
            let f = Fixture::new().await;
            let acts = &f.ctl.state.actions;
            f.answer(201, json!({"data":{"id":"7","state":"open","version":1}}));
            f.answer(409, Value::Null);
            f.answer(200,json!({"data":{"state":"resolved","version":2,"applied_at":applied.then_some("now"),"selected_option_id":"1"}}));
            f.answer(200, json!({"data":{"state":"cancelled","version":3}}));
            let h = acts.open(menu(), "k".into()).unwrap();
            acts.applied(&h);
            acts.cancel(&h, " 已經\n 處理 ");
            h.settled().await;
            let calls = f.calls();
            assert_eq!(calls[1].path, "/v1/actions/7/cancel");
            assert_eq!(
                calls[1].body,
                json!({"expected_version":1,"reason":"已經 處理","note":"已經 處理"})
            );
            assert_eq!(calls[2].method, Method::GET);
            assert_eq!(calls.len(), if applied { 3 } else { 4 });
            assert_eq!(h.record().selected.as_deref(), Some("1"));
            assert!(!calls.iter().any(|r| r.path.ends_with("/applied")));
            if applied {
                assert_eq!(acts.health()["conflicts"], 1);
            } else {
                assert_eq!(calls[3].body["expected_version"], 2);
                assert_eq!(h.record().state, "cancelled");
                assert!(h.record().applied_at.is_none());
            }
        }
    }

    #[tokio::test]
    async fn adoption_keeps_the_highest_version_and_evicts_the_oldest_key() {
        let f = Fixture::new().await;
        let acts = &f.ctl.state.actions;
        let first = acts.adopt("0", 3);
        assert!(Arc::ptr_eq(&first, &acts.adopt("0", 1)));
        assert_eq!(first.record().version, 3);
        for id in 1..501 {
            acts.adopt(&id.to_string(), 2);
        }
        assert_eq!(acts.health()["followed"], 500);
        assert!(!Arc::ptr_eq(&first, &acts.adopt("0", 4)));
    }
}
