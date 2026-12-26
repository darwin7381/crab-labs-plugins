//! Run-side tools, area-lanes-runs A49–72. One Agent per seat. A Run borrows
//! the live token exclusively from the lane MCP server, never the main actor.
#![allow(dead_code)] // The lane MCP server and journal are parallel ports.
use crate::{
    config::AgentConf,
    onsen::{encode, iso, Member},
    store::Store,
};
use futures_util::future::BoxFuture;
use serde_json::{json, Value as V};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
mod pattern;
use pattern::re;
mod attention;
mod cards;
mod handoff;
mod inbox;
mod items;
mod mailbox;
mod notify;
mod peer;
mod timing;
use timing::date;

type Answer = Result<String, String>;
type Wire = Result<(u16, V), String>;

/// Synchronous hooks are in-memory reads or journal transitions (including
/// enqueueing background work). Never wait for a remote peer in one of them.
/// Names and payloads match the corresponding journal / router operations.
pub trait Links: Send + Sync {
    fn local(&self, _op: &str, _args: V) -> V {
        V::Null
    }
    fn call<'a>(&'a self, _op: &'a str, _args: V) -> BoxFuture<'a, V> {
        Box::pin(async { V::Null })
    }
    fn now(&self) -> i64 {
        crate::now_ms()
    }
}
pub struct Missing;
impl Links for Missing {}
pub struct Agent {
    pub conf: AgentConf,
    pub member: Option<Arc<Member>>,
    pub store: Store,
    pub links: Arc<dyn Links>,
    wakes: Mutex<attention::Wakes>,
    deadlines: Mutex<std::collections::VecDeque<(V, V)>>,
}
impl Agent {
    pub fn new(
        conf: &AgentConf,
        member: Option<Arc<Member>>,
        store: Store,
        links: Arc<dyn Links>,
    ) -> Self {
        Self {
            conf: conf.clone(),
            member,
            store,
            links,
            wakes: Mutex::default(),
            deadlines: Mutex::default(),
        }
    }
    fn local(&self, op: &str, args: V) -> V {
        self.links.local(op, args)
    }
    fn now(&self) -> i64 {
        self.links.now()
    }
    fn stamp(&self) -> String {
        iso(self.now())
    }
    fn event(&self, id: &V) -> V {
        self.local("event", id.clone())
    }
    fn note(&self, id: &V, patch: V) {
        self.local("events.note", json!([id, patch]));
    }
    fn set(&self, id: &V, ob: &V, patch: V) {
        self.local("events.set", json!([id, ob, patch]));
    }
    fn add(&self, id: &V, ob: V) {
        self.local("events.add", json!([id, ob]));
    }
    fn save(&self) {
        self.local("saveState", V::Null);
    }
    fn logos(&self, name: &str, data: V) {
        self.local("logos", json!([name, data]));
    }
    async fn wire(&self, method: &str, path: &str, body: Option<&V>, idem: Option<&str>) -> Wire {
        let member = self.member.as_ref().ok_or("no Onsen member")?;
        member
            .request(
                method.parse().map_err(|_| "invalid method")?,
                path,
                body,
                idem,
                Duration::from_secs(10),
            )
            .await
            .map_err(|e| e.to_string())
    }
}
pub struct Run<'a> {
    pub agent: &'a Agent,
    pub tok: &'a mut V,
    pub lane: &'a V,
    /// Primary first, then extra and steered events in delivery order.
    pub bound: &'a [V],
}
impl std::ops::Deref for Run<'_> {
    type Target = Agent;
    fn deref(&self) -> &Agent {
        self.agent
    }
}
impl Run<'_> {
    fn id(&self) -> &V {
        &self.tok["evId"]
    }
    fn primary(&self) -> &V {
        self.bound.first().unwrap_or(&V::Null)
    }
    fn schedule(&self) -> bool {
        self.tok["cls"] == "scheduled" && !yes(&self.tok["followup"])
    }
    fn ledger(&self, kind: &str, text: String, refs: V) {
        self.local("ledger",json!({"lane":self.lane["id"],"thread":self.lane["thread"],"event":self.id(),"kind":kind,"text":text,"refs":refs}));
    }
    fn promise(&self, to: &V, text: &V, event: &V, reference: &V, peer: bool) {
        let mut p = json!({"who":self.lane["id"],"to":to,"text":text,"ev":event,"thread":self.lane["thread"],"ref":reference,"run":self.tok["runId"],"detail":self.lane["transcript"]});
        if peer {
            p["relay"] = self.local("byJoeyRun", self.tok.clone());
        }
        self.local("promiseCheck.background", p);
    }
    async fn gate(&self, op: &str, tool: &str, args: V) -> Option<String> {
        self.links
            .call(op, json!([self.tok, self.lane, tool, args]))
            .await
            .as_str()
            .map(str::to_owned)
            .filter(|s| !s.is_empty())
    }
    fn result(&self, event: &V, ob: &V, ok: bool, facts: V) {
        self.local("events.result", json!([event, ob, ok, facts]));
    }
    fn cutoff(&self, a: &V) -> V {
        if a["if_no_newer_from"].is_null() {
            V::Null
        } else {
            self.local("assistantStart", self.lane["transcript"].clone())
        }
    }
}
fn list(v: &V) -> &[V] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn push(v: &mut V, x: V) {
    if !v.is_array() {
        *v = json!([])
    }
    v.as_array_mut().unwrap().push(x);
}
fn s(v: &V) -> &str {
    v.as_str().unwrap_or("")
}
fn text(v: &V) -> String {
    match v {
        V::Null => String::new(),
        V::String(x) => x.clone(),
        V::Object(_) => "[object Object]".into(),
        V::Array(a) => a.iter().map(text).collect::<Vec<_>>().join(","),
        _ => v.to_string(),
    }
}
fn yes(v: &V) -> bool {
    match v {
        V::Null | V::Bool(false) => false,
        V::String(x) => !x.is_empty(),
        V::Number(n) => n.as_f64() != Some(0.),
        _ => true,
    }
}
fn has(v: &V) -> bool {
    !text(v).trim().is_empty()
}
fn or<'a>(a: &'a V, b: &'a V) -> &'a V {
    if a.is_null() {
        b
    } else {
        a
    }
}
fn number(v: &V) -> f64 {
    match v {
        V::Bool(b) => i32::from(*b) as f64,
        _ if text(v).trim().is_empty() => 0.,
        _ => text(v).trim().parse().unwrap_or(f64::NAN),
    }
}
fn num(v: &V) -> i64 {
    number(v) as i64
}
fn digits(x: &str) -> bool {
    !x.is_empty() && x.bytes().all(|b| b.is_ascii_digit())
}
fn units(x: &str) -> usize {
    x.encode_utf16().count()
}
fn cut(x: &str, n: usize) -> &str {
    let mut k = 0;
    for (i, c) in x.char_indices() {
        k += c.len_utf16();
        if k > n {
            return &x[..i];
        }
    }
    x
}
fn squash(x: &str) -> String {
    x.split_whitespace().collect::<Vec<_>>().join(" ")
}
fn mix(mut a: V, b: V) -> V {
    if let Some(m) = a.as_object_mut() {
        if let V::Object(b) = b {
            m.extend(b)
        }
    }
    a
}
fn copy(a: &mut V, b: &V, keys: &[&str]) {
    for k in keys {
        if !b[*k].is_null() {
            a[*k] = b[*k].clone();
        }
    }
}
fn values(v: &V) -> impl Iterator<Item = &V> {
    v.as_object().into_iter().flat_map(|m| m.values())
}

use crate::http::Port;
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
pub fn routes() -> Router<Arc<Port>> {
    Router::new()
        .route("/lanes/send", post(send_route))
        .route("/lanes/mail-tool", post(inbox::mail_route))
}
async fn send_route(
    State(port): State<Arc<Port>>,
    headers: HeaderMap,
    Json(body): Json<V>,
) -> Response {
    if port.role != "inbox" {
        return StatusCode::NOT_FOUND.into_response();
    }
    let seat = match port.node.seat(&port.agent, &headers) {
        Ok(s) => s,
        Err(r) => return r,
    };
    Json(seat.ln3.inbox_send(&body).await).into_response()
}
impl Agent {
    async fn inbox_send(&self, b: &V) -> V {
        let mut p = peer::project(b);
        if matches!(s(&p["send"]["line"]), "mail" | "feed") {
            return self.send_mail_feed(&p).await;
        }
        if yes(&p["send"]["because"]) {
            p["text"] = json!(format!(
                "因為：{}\n{}",
                text(&p["send"]["because"]),
                text(&p["text"])
            ))
        }
        if !p["send"]["if_no_newer_from"].is_null() {
            p["extra"]["if_no_newer_from"] = p["send"]["if_no_newer_from"].clone()
        }
        let mut r = self.links.call("sendToAgent", p).await;
        if !r.is_null() {
            r["text"] = json!(text(&r["text"]) + s(&self.local("peerDeliveries.warning", V::Null)))
        }
        r
    }
}
#[cfg(test)]
mod tests;
