//! A58. Only control Items leave the ordinary waiting path here.
use super::{
    answer::Mail,
    officer::{Duty, Officer},
    *,
};
use crate::{
    agent::{Handle, Status},
    config::{AgentConf, Config},
    http::Port,
    onsen::{Member, Row, Taken},
    store::Store,
};
use axum::{
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use futures_util::FutureExt;
use std::{
    collections::{HashMap, HashSet},
    panic::AssertUnwindSafe,
    sync::Mutex,
};

#[derive(Debug, PartialEq)]
pub struct Control {
    pub id: String,
    pub option: String,
    pub version: i64,
}
pub fn parse(v: &Value) -> Option<Control> {
    let id = match &v["action_id"] {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.as_f64()?.to_string(),
        _ => return None,
    };
    let option = v["option_id"].as_str()?;
    let version = v["version"].as_f64()?;
    if !(1..=18).contains(&id.len())
        || !id.bytes().all(|b| b.is_ascii_digit())
        || !(1..=40).contains(&option.len())
        || !option.as_bytes()[0].is_ascii_alphanumeric()
        || !option
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
        || version.fract() != 0.0
        || version < 1.0
    {
        return None;
    }
    Some(Control {
        id,
        option: option.into(),
        version: version as i64,
    })
}

#[derive(PartialEq, Debug, Copy, Clone)]
pub enum Handler {
    Permission,
    Picker,
    Keyboard,
    Clear,
}
pub enum Applied {
    Done(bool),
    Switch(Work<'static, bool>),
}

/// A37–45 and the member-control receiver. Implementations keep the adopted handle
/// through dispatch, and consume a permission leftover before cancelling an unknown.
pub trait Routes: Send + Sync {
    fn wait<'a>(&'a self, _: &'a str) -> Work<'a, ()> {
        Box::pin(async {})
    }
    fn has(&self, _: Handler, _: &str) -> bool {
        false
    }
    fn adopt(&self, _: &Control) -> Value {
        Value::Null
    }
    fn handle<'a>(
        &'a self,
        _: Handler,
        _: &'a Control,
        _: Value,
        _: bool,
        _: Option<&'a str>,
    ) -> Work<'a, Result<Applied>> {
        Box::pin(async { Ok(Applied::Done(false)) })
    }
    fn resolver<'a>(&'a self, _: &'a str) -> Work<'a, Option<String>> {
        Box::pin(async { None })
    }
    fn remove_leftover(&self, _: &str) {}
    fn cancel(&self, _: Value, _: &str) {}
    fn accept(&self, _: &Row) -> Work<'static, bool> {
        Box::pin(async { false })
    }
    fn cancel_deadline(&self, _: &str) {}
}

pub struct Controls {
    pub officer: Arc<Officer>,
    pub routes: Arc<dyn Routes>,
    pub agent: String,
    pub member: Arc<Member>,
    pub store: Store,
    taking: Mutex<HashSet<String>>,
    held: Mutex<HashMap<String, String>>,
}
impl Controls {
    pub fn new(
        agent: String,
        member: Arc<Member>,
        store: Store,
        officer: Arc<Officer>,
        routes: Arc<dyn Routes>,
    ) -> Arc<Self> {
        Arc::new(Self {
            agent,
            member,
            store,
            officer,
            routes,
            taking: Mutex::default(),
            held: Mutex::default(),
        })
    }
    pub async fn apply(
        &self,
        c: &Control,
        taken: bool,
        destination: Option<&str>,
    ) -> Result<Applied> {
        let routes = &self.routes;
        routes.wait(&c.id).await;
        let permission = routes.has(Handler::Permission, &c.id);
        let handle = routes.adopt(c);
        for kind in [
            Handler::Permission,
            Handler::Picker,
            Handler::Keyboard,
            Handler::Clear,
        ] {
            if if kind == Handler::Permission {
                permission
            } else {
                routes.has(kind, &c.id)
            } {
                return routes.handle(kind, c, handle, taken, destination).await;
            }
        }
        if let Some(out) = self
            .officer
            .on_onsen(&c.id, &c.option, c.version, routes.resolver(&c.id))
            .await?
        {
            return Ok(Applied::Done(out.applied));
        }
        routes.remove_leftover(&c.id);
        routes.cancel(handle, "選單已經不在了（常駐程式沒有這個詢問）");
        Ok(Applied::Done(false))
    }
    async fn taken(&self, row: &Row) -> Result<Applied> {
        let payload = &row.raw["payload"];
        if !truthy(&row.raw["action_id"]) && truthy(&payload["command"]) {
            return Ok(Applied::Switch(self.routes.accept(row)));
        }
        let Some(c) = parse(payload).filter(|c| row.raw["action_id"] == c.id) else {
            return Ok(Applied::Done(false));
        };
        self.apply(&c, true, row.raw["destination"].as_str()).await
    }
    pub async fn wait_for_switch(
        &self,
        id: &str,
        claim: &str,
        control: bool,
        verified: Work<'static, bool>,
    ) {
        if !self.owns(id, claim) {
            return;
        }
        let (agent, item, key) = (self.agent.clone(), id.to_owned(), claim.to_owned());
        let kind = if control { "control" } else { "command" };
        let saved=self.store.call(move|db|db.execute("INSERT OR REPLACE INTO scr3_switch(agent,item,claim,pending_switch) VALUES (?1,?2,?3,?4)",[&agent,&item,&key,kind])).await;
        if saved.is_err() || !self.owns(id, claim) {
            return;
        }
        self.routes.cancel_deadline(id);
        if control {
            self.member.report(id, claim, "deferred", json!({})).await
        }
        let ok = AssertUnwindSafe(verified)
            .catch_unwind()
            .await
            .unwrap_or(false);
        let (agent, item, key) = (self.agent.clone(), id.to_owned(), claim.to_owned());
        let still = self
            .store
            .call(move |db| {
                db.execute(
                    "DELETE FROM scr3_switch WHERE agent=?1 AND item=?2 AND claim=?3",
                    [agent, item, key],
                )
            })
            .await;
        if matches!(still, Ok(1)) && self.owns(id, claim) {
            self.member
                .report(
                    id,
                    claim,
                    if ok || !control {
                        "completed"
                    } else {
                        "not_applied"
                    },
                    json!({}),
                )
                .await
        }
    }
    fn owns(&self, id: &str, claim: &str) -> bool {
        self.held
            .lock()
            .unwrap()
            .get(id)
            .is_some_and(|k| k == claim)
    }
    /// Called only with a row returned by take (the receiver's given set).
    pub async fn given(&self, t: Taken) {
        let (id, claim) = (&t.row.id, &t.claim);
        self.held.lock().unwrap().insert(id.clone(), claim.clone());
        let result = AssertUnwindSafe(self.taken(&t.row)).catch_unwind().await;
        match result {
            Ok(Ok(Applied::Switch(f))) => self.wait_for_switch(id, claim, true, f).await,
            out if self.owns(id, claim) => {
                let applied = matches!(out, Ok(Ok(Applied::Done(true))));
                self.member
                    .report(
                        id,
                        claim,
                        if applied { "completed" } else { "not_applied" },
                        json!({}),
                    )
                    .await
            }
            _ => {}
        }
        let mut held = self.held.lock().unwrap();
        if held.get(id) == Some(claim) {
            held.remove(id);
        }
    }
}

pub fn separate(h: &Handle, mut rows: Vec<Row>) -> Vec<Row> {
    let Some(c) = &h.controls else { return rows };
    rows.retain(|r| {
        if r.kind != "control" {
            return true;
        }
        let id = r.id.clone();
        if c.taking.lock().unwrap().insert(id.clone()) {
            let c = c.clone();
            tokio::spawn(async move {
                for t in c
                    .member
                    .take(std::slice::from_ref(&id), Duration::from_secs(5))
                    .await
                {
                    if t.row.id == id && t.row.kind == "control" {
                        c.given(t).await
                    }
                }
                c.taking.lock().unwrap().remove(&id);
            });
        }
        false
    });
    rows
}
pub fn with_held(h: &Handle, mut status: Status) -> Status {
    if let Some(c) = &h.controls {
        status.held.extend(c.held.lock().unwrap().keys().cloned())
    }
    status
}

pub async fn post(State(port): State<Arc<Port>>, headers: HeaderMap, bytes: Bytes) -> Response {
    if port.role != "tg" {
        return StatusCode::NOT_FOUND.into_response();
    }
    let seat = match port.node.seat(&port.agent, &headers) {
        Ok(s) => s,
        Err(r) => return r,
    };
    accept_body(seat.handle.controls.clone(), bytes)
}
pub(super) fn accept_body(controls: Option<Arc<Controls>>, bytes: Bytes) -> Response {
    let Some(c) = serde_json::from_slice::<Value>(&bytes)
        .ok()
        .as_ref()
        .and_then(parse)
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error":"body is {action_id, option_id, version}"})),
        )
            .into_response();
    };
    let Some(controls) = controls else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"error":"no Onsen client in this daemon"})),
        )
            .into_response();
    };
    tokio::spawn(async move {
        if controls.apply(&c, false, None).await.is_err() {
            tracing::warn!(
                "onsen action {}: applying the press from Onsen failed",
                c.id
            )
        }
    });
    (StatusCode::ACCEPTED, Json(json!({"accepted":true}))).into_response()
}

pub struct Local {
    pub mailer: Mail,
    pub btcc: Option<String>,
    pub alert_token: Option<String>,
}
impl Clock for Local {}
impl Pane for Local {}
impl Routes for Local {}
impl Duty for Local {
    fn mail<'a>(&'a self, t: &'a str, b: &'a str, to: Option<&'a str>) -> Work<'a, String> {
        Box::pin(self.mailer.send(t, b, to))
    }
    fn alert(&self, a: Value) -> Work<'_, String> {
        Box::pin(self.send_alert(a))
    }
}
impl Local {
    pub async fn send_alert(&self, mut a: Value) -> String {
        let token = self.alert_token.as_deref().unwrap_or("").trim();
        let base = self
            .btcc
            .as_deref()
            .unwrap_or("")
            .trim()
            .trim_end_matches('/');
        if base.is_empty() || token.is_empty() {
            return "not sent: this daemon has no BTCC alert token (CHANNEL_INJECT_TOKEN) or no BTCC_API_BASE".into();
        }
        a["source"] = json!("duty-officer");
        match reqwest::Client::new()
            .post(format!("{base}/api/alerts/ingest"))
            .header("X-Alert-Token", token)
            .timeout(Duration::from_secs(10))
            .json(&a)
            .send()
            .await
        {
            Ok(r) => format!("HTTP {}", r.status().as_u16()),
            Err(e) => format!("failed: {}", slice(&e.without_url().to_string(), 120)),
        }
    }
}
pub fn install(
    mut h: Handle,
    a: &AgentConf,
    conf: &Config,
    machine: &str,
    member: Option<Arc<Member>>,
    store: Store,
) -> Handle {
    let Some(member) = member else { return h };
    let home = PathBuf::from(std::env::var_os("HOME").unwrap_or_default());
    let local = Arc::new(Local {
        mailer: Mail {
            member: Some(member.clone()),
            fallback: None,
            base: a
                .fleet_core_base
                .clone()
                .unwrap_or_else(|| "https://core.kbro.ai".into()),
            to: a
                .duty_officer_rulings_to
                .clone()
                .unwrap_or_else(|| "chiron".into()),
        },
        btcc: conf.btcc_base.clone(),
        alert_token: a.channel_inject_token.clone(),
    });
    let officer = Officer::new(
        local.clone(),
        home,
        machine,
        a.duty_officer_claude.as_deref(),
    );
    officer.start();
    h.controls = Some(Controls::new(a.name.clone(), member, store, officer, local));
    h
}
