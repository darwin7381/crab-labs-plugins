use super::*;
use crate::http::Port;
use axum::{
    body::{Body, Bytes},
    extract::State,
    http::{HeaderMap, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::any,
    Json, Router,
};
impl Book {
    pub fn check_stalls(&mut self, now: i64) {
        if self.stopping
            || yes(&self.state["startup"])
            || !yes(&self.io.local("canReceive", V::Null))
        {
            return;
        }
        for id in self.order.clone() {
            let Some(run) = self.runs.get(&id) else {
                continue;
            };
            let Some(i) = self.q(s(&run.tok["evId"])) else {
                continue;
            };
            if yes(&self.queue[i]["stuckRestart"])
                || run.killed
                || run.exited
                || !run
                    .data
                    .silent(now, self.conf.lanes_main_stuck_ms.unwrap_or(600000))
            {
                continue;
            }
            self.sync_steer(&id, None, now);
            let refs = refs(&self.queue[i]);
            if refs.is_empty() {
                continue;
            }
            self.report(&refs, "stuck", json!({}));
            self.queue[i]["stuckRestart"] = true.into();
            self.rec(i, "running", json!({"stuck_restart":true}));
            if let Some(l) = self.runs.get_mut(&id) {
                l.signal(libc::SIGKILL)
            }
        }
    }
    pub fn running_lanes(&self) -> Vec<V> {
        self.order
            .iter()
            .filter_map(|id| {
                let r = self.runs.get(id)?;
                let lane = &self.state["lanes"][id];
                let mut row = json!({"id":id,"run":r.tok["runId"],"since":iso(r.started)});
                if yes(&lane["kind"]) {
                    row["kind"] = lane["kind"].clone()
                }
                if self.state["threadKeys"] != false {
                    let thread = self
                        .q(s(&r.tok["evId"]))
                        .and_then(|i| self.queue[i]["ev"]["tkey"]["thread"].as_str())
                        .unwrap_or(s(&lane["thread"]));
                    if !thread.is_empty() {
                        row["thread"] = self.state["threads"][thread]["alias_of"]
                            .as_str()
                            .unwrap_or(thread)
                            .into()
                    }
                }
                if let Some(t) = r.data.open.last() {
                    row["tool"] = json!({"name":t.name,"since":iso(t.since)})
                } else if let Some(back) = r.data.back {
                    row["thinking_since"] = iso(back).into()
                }
                Some(row)
            })
            .collect()
    }
    fn generation(&self, a: &V) -> V {
        let g = self.io.local("currentGen", V::Null);
        if !g.is_null() {
            return g;
        }
        if a["session"].is_null() && a["turn"].is_null() {
            return V::Null;
        }
        json!({"id":a["session"],"session_id":a["session"],"state":if a["phase"]=="turn"{"in_turn"}else{s(&a["phase"])},"prompt_id":a["turn"],"pid":a["main_pid"]})
    }
    pub fn health(&self, tg: bool, a: &V) -> V {
        let st = &self.state;
        if yes(&st["journalFailed"]) || yes(&st["startup"]) {
            return json!({"lanes_on":false,"lanes_state":if yes(&st["journalFailed"]){"failed".into()}else{st["startup"].clone()}});
        }
        let w = &st["wall"];
        let mut v = json!({"lanes_on":true,"wall":if yes(w){json!({"since":w["since"],"kind":w["kind"],"probes":w["probes"]})}else{V::Null}});
        if tg {
            let session = &a["session"];
            let phase = self.io.local("mainPhase", V::Null);
            merge(
                &mut v,
                json!({"main_phase":phase.as_str().unwrap_or(s(&a["phase"])),"main_session":session,
                "lanes_running":self.runs.len(),"lanes_queued":self.queue.iter().filter(|r|r["state"]=="queued").count(),
                "followups_pending":values(&st["followups"]).filter(|r|r["state"]=="pending").count(),
                "handoffs_pending":values(&self.events).filter(|e|e["state"]=="open"&&list(&e["obligations"]).iter().any(|o|o["kind"]=="main"&&o["state"]=="open")).count(),
                "steering_pending":values(&st["steering"]).map(|v|list(v).len()).sum::<usize>()}),
            );
            if yes(session) && st["mainHook"]["session_id"] == *session {
                v["main_hook"] = st["mainHook"].clone()
            }
            for (k, op) in [
                ("main_delivery", "deliveryNow"),
                ("lane_slots", "laneSlots"),
            ] {
                let value = self.io.local(op, V::Null);
                if !value.is_null() {
                    v[k] = value
                }
            }
        }
        v
    }
    pub fn identity(&self, path: &str, a: &V, body: &V) -> V {
        let g = self.generation(a);
        if path == "/lanes/turn" {
            return json!({"main":if g["state"]=="in_turn"&&yes(&g["prompt_id"]){Some(string(&g["prompt_id"]))}else{None}});
        }
        let mp = g["pid"]
            .as_i64()
            .or_else(|| a["main_pid"].as_i64())
            .unwrap_or_default();
        let pid = num(&body["pid"]);
        json!({"not_main":pid!=mp&&(mp!=0||yes(&self.state["refusedPids"][pid.to_string()]))})
    }
    fn status(&self, a: &V) -> Response {
        let q=self.queue.iter().map(|q|json!({"ev":q["ev"]["id"],"lane":q["lane"],"state":q["state"],"attempts":q["attempts"]})).collect::<Vec<_>>();
        let header = json!({"main":self.generation(a),"running":self.order,"queued":q});
        let mut head = header.to_string();
        head.pop();
        let mut chunks = vec![head];
        for key in ["lanes", "threads"] {
            chunks.push(format!(",\"{key}\":{{"));
            let mut keys = list(&self.io.local("summaryIds", json!(key)))
                .iter()
                .map(string)
                .collect::<Vec<_>>();
            if keys.is_empty() {
                keys.extend(
                    self.state[key]
                        .as_object()
                        .into_iter()
                        .flat_map(|m| m.keys().cloned()),
                )
            }
            let mut sep = "";
            for id in keys {
                let mut row = &self.state[key][&id];
                let archived;
                if row.is_null() {
                    archived = self.io.local("archive", json!({"kind":key,"id":id}));
                    row = &archived
                }
                if !row.is_null() {
                    chunks.push(format!("{sep}{}:{row}", json!(id)));
                    sep = ","
                }
            }
            chunks.push("}".into())
        }
        chunks.push("}".into());
        (
            [("content-type", "application/json")],
            Body::from_stream(tokio_stream::iter(
                chunks.into_iter().map(Ok::<_, std::convert::Infallible>),
            )),
        )
            .into_response()
    }
    pub fn bearer(&self, h: &HeaderMap) -> Option<(String, String)> {
        let raw = h.get("authorization")?.to_str().ok()?;
        let token = find(r"(?i)^Bearer\s+(\S+)$", raw)?[1];
        self.runs
            .iter()
            .find(|(_, r)| r.bearer == token)
            .map(|(id, _)| (id.clone(), token.into()))
    }
}
impl Lanes {
    pub fn arm_stalls(&self) {
        let owner = Arc::downgrade(&self.0);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(5000)).await;
                let Some(owner) = owner.upgrade() else { return };
                let mut b = owner.lock().unwrap();
                if b.stopping {
                    return;
                }
                b.check_stalls(now_ms())
            }
        });
    }
}
pub fn port_health(p: &Port, mut v: V) -> Json<V> {
    if let Some(seat) = p.node.seats.get(&p.agent) {
        let fields = seat.lane_runs.lock().health(p.role == "tg", &v["agent"]);
        merge(&mut v, fields)
    }
    Json(v)
}
pub fn routes() -> Router<Arc<Port>> {
    Router::new()
        .route("/lane-mcp", any(serve))
        .route("/lane-steer", any(serve))
        .route("/lane-blocked", any(serve))
        .route("/lanes/{*suffix}", any(serve))
}
async fn serve(
    State(p): State<Arc<Port>>,
    uri: Uri,
    method: Method,
    h: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(seat) = p.node.seats.get(&p.agent) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let owner = &seat.lane_runs;
    if owner.lock().stopping {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"error":"lanes unavailable","retry":true})),
        )
            .into_response();
    }
    let path = uri.path();
    let tg = p.role == "tg";
    if path == "/lane-mcp" {
        return if tg {
            owner.mcp(method, h, &body).await
        } else {
            StatusCode::NOT_FOUND.into_response()
        };
    }
    let body: V = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    if path.starts_with("/lanes/") {
        if p.node.seat(&p.agent, &h).is_err() {
            return (
                StatusCode::FORBIDDEN,
                Json(json!({"error":"loopback token required"})),
            )
                .into_response();
        }
        if tg {
            let a = seat.handle.snapshot().await;
            let b = owner.lock();
            match (path, &method) {
                ("/lanes/not-main", &Method::POST) | ("/lanes/turn", &Method::GET) => {
                    return Json(b.identity(path, &a, &body)).into_response()
                }
                ("/lanes/state", &Method::GET) => {
                    let extra =
                        json!({"current_gen":b.generation(&a)["id"],"wall":b.state["wall"]});
                    let mut v = b.io.local("snapshot", extra.clone());
                    if v.is_null() {
                        v = b.state.clone();
                        merge(&mut v, extra)
                    }
                    return Json(v).into_response();
                }
                ("/lanes/status", _) => return b.status(&a),
                _ => (),
            }
        }
        return (
            StatusCode::NOT_FOUND,
            Json(json!({"error":"no such lanes route"})),
        )
            .into_response();
    }
    if !tg
        || method != Method::POST
        || path == "/lane-steer" && !yes(&owner.lock().io.local("canReceive", V::Null))
    {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Some((id, token)) = owner.lock().bearer(&h) else {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({"error":"lane token required"})),
        )
            .into_response();
    };
    if path == "/lane-blocked" {
        let mut b = owner.lock();
        let ok =
            b.runs.get(&id).is_some_and(|l| l.bearer == token) && b.blocked(&id, &body, now_ms());
        return Json(json!({"ok":ok})).into_response();
    }
    let items = owner
        .take_steering(id, token, list(&body["ids"]).to_vec())
        .await;
    Json(json!({"items":items})).into_response()
}
