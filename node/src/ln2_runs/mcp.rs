use super::*;
use axum::{
    http::{HeaderMap, HeaderValue, Method, StatusCode},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    Json,
};

const SID: &str = "mcp-session-id";
impl Book {
    pub fn cleanup_transport(&mut self, id: &str) {
        if let Some(l) = self.runs.get(id) {
            self.sessions.retain(|_, (t, _)| *t != l.bearer)
        }
        self.order.retain(|x| x != id)
    }
    pub fn tools(&mut self, id: &str, token: &str) -> V {
        let Some(r) = self.runs.get_mut(id).filter(|r| r.bearer == token) else {
            return json!([]);
        };
        r.tok["toolsListed"] = true.into();
        schemas::tools(
            s(&self.state["lanes"][id]["kind"]),
            self.member.is_some() && !yes(&r.tok["fanout"]) && !yes(&r.tok["synthesis"]),
        )
    }
    fn prepare_call(&mut self, id: &str, token: &str, name: &str, a: &V) -> Result<V, String> {
        let Some(l) = self.runs.get_mut(id).filter(|l| l.bearer == token) else {
            return Err("lane run is over".into());
        };
        l.tok["toolCalled"] = true.into();
        let lane = &self.state["lanes"][id];
        if lane.is_null() {
            return Err("lane gone".into());
        }
        let mut ctx =
            json!({"name":name,"args":a,"lane":lane,"run":l.tok["runId"],"event":l.tok["evId"]});
        if !a["if_no_newer_from"].is_null() {
            ctx["before"] = self.io.local("assistantStart", lane["transcript"].clone())
        }
        if has("reply_agent mailbox_reply", name) {
            self.sync_steer(id, None, now_ms())
        }
        push(
            &mut self.runs.get_mut(id).unwrap().tok["calls"],
            json!({"name":format!("mcp__lane__{name}"),"input":a}),
        );
        Ok(ctx)
    }
}
impl Lanes {
    async fn dispatch(&self, ctx: V) -> Tool {
        let id = s(&ctx["lane"]["id"]);
        let a = &ctx["args"];
        let name = s(&ctx["name"]);
        let io = self.lock().io.clone();
        match name {
            "watch" => Ok(read::watch(&*io, s(&ctx["lane"]["session_id"]), a).await),
            "message" => {
                let member = self.lock().member.clone();
                let agent = self.lock().conf.name.clone();
                Ok(read::message(&*io, member.as_deref(), &agent, a).await)
            }
            "chat_history" => {
                let connected = self.lock().member.is_some();
                read::history(&*io, connected, a).await
            }
            "ledger_query" => Ok(self.lock().query(a, now_ms())),
            "claim_file" => self.lock().claim(id, &ctx["event"], a, now_ms()),
            "append_file" => {
                let v = io.local(
                    "appendTool",
                    json!({"args":a,"lane":id,"thread":ctx["lane"]["thread"],"event":ctx["event"]}),
                );
                let text = v.as_str().ok_or("append_file unavailable")?;
                if text.starts_with("added ") {
                    let mut b = self.lock();
                    if let Some(mut run) = b.runs.remove(id) {
                        b.clear_blocked(&mut run.tok, "append_file", a);
                        b.runs.insert(id.into(), run);
                    }
                }
                Ok(text.into())
            }
            "report_result" | "deliver_synthesis" | "curator_done" | "receipt" | "reply_agent"
            | "mailbox_reply" | "mailbox_open" | "mailbox_list" | "mailbox_check" | "followup"
            | "handoff_main" | "decide_later" | "mailbox_card" => {
                let reply = io.invoke("laneTool", ctx).await?;
                if let Some(msg) = reply["ImmutableReceiptError"].as_str() {
                    return Err(format!("\0{msg}"));
                }
                Ok(string(&reply))
            }
            _ => Err(format!("unknown lane tool {name}")),
        }
    }
    pub async fn call(&self, id: &str, token: &str, name: &str, a: V) -> V {
        let tool = if name == "send_to_agent" {
            "reply_agent"
        } else {
            name
        };
        let args = if a.is_null() { json!({}) } else { a };
        let ctx = self.lock().prepare_call(id, token, tool, &args);
        let result = match ctx {
            Ok(ctx) => self.dispatch(ctx).await,
            Err(e) => Err(e),
        };
        match result {
            Ok(mut out) => {
                let mut b = self.lock();
                if has("reply_agent send_to_agent mailbox_reply mailbox_open", name) {
                    let w = b.io.local("deliveryWarning", V::Null);
                    if yes(&w) && !out.contains(s(&w)) {
                        out += s(&w)
                    }
                }
                if let Some(l) = b.runs.get_mut(id).filter(|l| l.bearer == token) {
                    push(&mut l.tok["closers"], json!(name))
                }
                json!({"content":[{"type":"text","text":out}]})
            }
            Err(e) => {
                let msg = if e == "lane run is over" {
                    e
                } else if let Some(t) = e.strip_prefix('\0') {
                    t.into()
                } else {
                    format!("{name} failed: {e}")
                };
                json!({"content":[{"type":"text","text":msg}],"isError":true})
            }
        }
    }
    pub async fn mcp(&self, method: Method, h: HeaderMap, body: &[u8]) -> Response {
        let Some((id, token)) = self.lock().bearer(&h) else {
            return (
                StatusCode::FORBIDDEN,
                Json(json!({"error":"lane token required"})),
            )
                .into_response();
        };
        let sid = h
            .get(SID)
            .and_then(|v| v.to_str().ok())
            .filter(|x| !x.is_empty());
        let missing = if sid.is_some() {
            StatusCode::NOT_FOUND
        } else {
            StatusCode::BAD_REQUEST
        };
        if method != Method::POST {
            let mut b = self.lock();
            let Some(sid) = sid.filter(|v| b.sessions.contains_key(*v)) else {
                return missing.into_response();
            };
            if method == Method::DELETE {
                b.sessions.remove(sid);
                return StatusCode::OK.into_response();
            }
            if method == Method::GET {
                let mut closed = b.sessions[sid].1.subscribe();
                let stream = futures_util::stream::once(async move {
                    let _ = closed.changed().await;
                    None::<Result<Event, std::convert::Infallible>>
                });
                return Sse::new(futures_util::StreamExt::filter_map(
                    stream,
                    |v| async move { v },
                ))
                .keep_alive(KeepAlive::default())
                .into_response();
            }
            return missing.into_response();
        }
        let input = if body.is_empty() {
            V::Null
        } else {
            match serde_json::from_slice::<V>(body){Ok(v)=>v,Err(_)=>return (StatusCode::BAD_REQUEST,Json(json!({"jsonrpc":"2.0","error":{"code":-32700,"message":"Parse error"},"id":null}))).into_response()}
        };
        let batch = input.is_array();
        let messages = if batch {
            list(&input)
        } else {
            std::slice::from_ref(&input)
        };
        let init = messages.iter().any(|m| m["method"] == "initialize");
        let session = {
            let mut b = self.lock();
            if let Some((sid, (known, _))) = sid.and_then(|k| b.sessions.get(k).map(|v| (k, v))) {
                if known != &token {
                    return (
                        StatusCode::FORBIDDEN,
                        Json(json!({"error":"token/session mismatch"})),
                    )
                        .into_response();
                }
                sid.into()
            } else if sid.is_none() && init {
                let sid = crate::onsen::uuid();
                if let Some(l) = b.runs.get_mut(&id).filter(|l| l.bearer == token) {
                    l.tok["mcpInitialized"] = true.into();
                    b.sessions.insert(
                        sid.clone(),
                        (token.clone(), tokio::sync::watch::channel(false).0),
                    );
                }
                sid
            } else {
                return (missing,Json(json!({"jsonrpc":"2.0","error":{"code":-32001,"message":"Session not found"},"id":null}))).into_response();
            }
        };
        let mut out = vec![];
        for m in messages {
            if m["id"].is_null() {
                continue;
            }
            let p = &m["params"];
            let mut row = json!({"jsonrpc":"2.0","id":m["id"]});
            let result = match s(&m["method"]) {
                "initialize" => {
                    let asked = s(&p["protocolVersion"]);
                    json!({"protocolVersion":if has("2025-11-25 2025-06-18 2025-03-26 2024-11-05",asked){asked}else{"2025-11-25"},"capabilities":{"tools":{}},"serverInfo":{"name":"lane","version":"1.0.0"}})
                }
                "ping" => json!({}),
                "tools/list" => json!({"tools":self.lock().tools(&id,&token)}),
                "tools/call" => {
                    self.call(&id, &token, s(&p["name"]), p["arguments"].clone())
                        .await
                }
                _ => {
                    row["error"] = json!({"code":-32601,"message":"Method not found"});
                    out.push(row);
                    continue;
                }
            };
            row["result"] = result;
            out.push(row)
        }
        let mut response = if out.is_empty() {
            StatusCode::ACCEPTED.into_response()
        } else if batch {
            Json(out).into_response()
        } else {
            Json(out.remove(0)).into_response()
        };
        if let Ok(v) = HeaderValue::from_str(&session) {
            response.headers_mut().insert(SID, v);
        }
        response
    }
}
