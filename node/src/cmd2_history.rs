//! A53. Startup history on the conversation port and the restart boundary
//! used by the shared history reader. A tool lookup ignores this boundary.
#![allow(dead_code)] // S28–S29 consume the cutoff helpers.
use crate::{
    cmd2_lines,
    cmd2_time::parse_iso,
    http::{Port, Seat},
    onsen::{iso, Member},
};
use axum::{
    extract::{RawQuery, State},
    http::{
        header::{AUTHORIZATION, CONTENT_TYPE, USER_AGENT},
        HeaderMap, Method, StatusCode,
    },
    response::{IntoResponse, Response},
};
use futures_util::future::BoxFuture;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{Arc, OnceLock},
};

/// p10 S36 supplies the per-port gate. Until installed the node's existing
/// seat gate remains required.
pub(crate) trait Gate: Send + Sync {
    fn check(&self, authorization: Option<&str>, method: &str, user_agent: Option<&str>) -> bool;
}

/// p2 S28–S29 owns query validation, history transport, spool events and rendering.
pub(crate) trait History: Send + Sync {
    fn query_history<'a>(
        &'a self,
        seat: &'a Seat,
        args: Value,
        via: &'static str,
    ) -> BoxFuture<'a, Result<String, String>>;
}
#[derive(Default)]
pub(crate) struct Endpoints {
    pub gate: OnceLock<Arc<dyn Gate>>,
    pub reader: OnceLock<Arc<dyn History>>,
}

fn args(query: &str) -> Value {
    let mut args = json!({});
    // URLSearchParams.get returns the first occurrence, even when it is empty.
    let mut seen = std::collections::HashSet::new();
    let mut url = reqwest::Url::parse("http://localhost/").unwrap();
    url.set_query(Some(query));
    for (key, v) in url.query_pairs() {
        if !matches!(
            key.as_ref(),
            "limit" | "since" | "until" | "q" | "id" | "chat"
        ) || !seen.insert(key.clone())
            || v.is_empty()
        {
            continue;
        }
        args[&*key] = if key == "limit" { number(&v) } else { json!(v) };
    }
    args
}

// A non-finite Number has no JSON representation. It travels as null.
fn number(text: &str) -> Value {
    let s = text.trim_matches(crate::cmd2_resume::space);
    if s.is_empty() {
        return json!(0);
    }
    for (prefix, base) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if let Some(rest) = s.to_ascii_lowercase().strip_prefix(prefix) {
            return json!(u64::from_str_radix(rest, base).ok());
        }
    }
    match s.parse::<f64>() {
        Ok(n) if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 => json!(n as i64),
        Ok(n) => json!(n),
        Err(_) => Value::Null,
    }
}

fn refusal(blank: bool) -> Response {
    let (status, body) = if blank {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            r#"{"jsonrpc":"2.0","id":null,"error":{"code":-32001,"message":"loopback MCP token required (no Authorization header; headersHelper not run yet?)"}}"#,
        )
    } else {
        (
            StatusCode::FORBIDDEN,
            r#"{"error":"loopback MCP token required"}"#,
        )
    };
    (status, [(CONTENT_TYPE, "application/json")], body).into_response()
}

// Scope the marker to this query future, including the /me and alias lookups.
// Other requests made concurrently on the same Member do not inherit it.
tokio::task_local! { static HOOK_QUERY: String; }

pub(crate) fn via_header(agent: &str, request: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
    if HOOK_QUERY.try_with(|name| name == agent).unwrap_or(false) {
        request.header("X-Onsen-Via", "hook")
    } else {
        request
    }
}

pub(crate) async fn history(
    State(port): State<Arc<Port>>,
    method: Method,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Response {
    let Some(seat) = port
        .node
        .seats
        .get(&port.agent)
        .filter(|s| method == Method::GET && port.role != "inbox" && s.member.is_some())
    else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let auth = headers.get(AUTHORIZATION);
    let supplied = auth.and_then(|h| h.to_str().ok());
    let ua = headers.get(USER_AGENT).and_then(|v| v.to_str().ok());
    let accepted = if let Some(gate) = seat.cmd2_history.gate.get() {
        gate.check(supplied, method.as_str(), ua)
    } else {
        port.node.seat(&port.agent, &headers).is_ok()
    };
    if !accepted {
        return refusal(auth.is_none() || supplied.is_some_and(|a| a.trim().is_empty()));
    }
    let result = match seat.cmd2_history.reader.get() {
        Some(reader) => {
            let member = seat.member.as_ref().unwrap();
            HOOK_QUERY
                .scope(
                    member.name.clone(),
                    reader.query_history(seat, args(query.as_deref().unwrap_or("")), "hook"),
                )
                .await
        }
        None => Err("history reader unavailable".into()),
    };
    let text = result.unwrap_or_else(|e| format!("chat_history failed: {e}"));
    ([(CONTENT_TYPE, "text/plain; charset=utf-8")], text).into_response()
}

fn truthy(v: &Value) -> bool {
    !matches!(v, Value::Null | Value::Bool(false))
        && v.as_str() != Some("")
        && v.as_f64() != Some(0.)
}

fn when(at: &str) -> String {
    let Some(t) = parse_iso(at) else {
        return "??-?? ??:??Z".into();
    };
    let stamp = iso(t);
    format!("{} {}Z", &stamp[5..10], &stamp[11..16])
}
pub(crate) fn restart_head(at: &str) -> String {
    format!("Joey 在 {} 叫你重新開始：這次開機沒附上那之前的對話；要看，用 chat_history 自己查（查得到全部）",when(at))
}
pub(crate) fn behind_line(at: &str) -> String {
    format!("這一則在 Joey 叫你重新開始（{}）之前，看不到", when(at))
}

pub(crate) fn remote_miss(response: &Value) -> Option<String> {
    let line = &response["detail"]["restart_line"];
    truthy(line).then(|| {
        format!(
            "{}\n標籤上的 message_id 用純數字或 tg:N，清單上的 Onsen 編號用 #N。",
            behind_line(line.as_str().unwrap_or(""))
        )
    })
}
pub(crate) fn remote_header(page: &Value) -> String {
    let at = &page["restart_line"]["at"];
    if truthy(&page["restart_line_applied"]) && truthy(at) {
        format!("{}\n", restart_head(at.as_str().unwrap_or("")))
    } else {
        String::new()
    }
}

/// One read, one cache. An unparseable first selection behaves like JS NaN
/// during comparison, then yields no boundary.
#[derive(Default)]
pub(crate) struct Cutoffs(HashMap<String, Option<i64>>);
impl Cutoffs {
    pub async fn read(member: &Member, via: &str) -> Self {
        if via != "hook" {
            return Self::default();
        }
        Self::select(&cmd2_lines::read(member).await)
    }
    fn select(lines: &[Value]) -> Self {
        let mut selected = Self::default();
        for l in lines {
            if truthy(&l["lifted_at"]) || truthy(&l["rejected"]) {
                continue;
            }
            let Some(chat) = l["chat"].as_str() else {
                continue;
            };
            let t = l["at"].as_str().and_then(parse_iso);
            selected
                .0
                .entry(chat.to_string())
                .and_modify(|old| {
                    if old.zip(t).is_some_and(|(a, b)| b >= a) {
                        *old = t
                    }
                })
                .or_insert(t);
        }
        selected
    }
    pub fn at(&self, chat: &str) -> Option<i64> {
        self.0.get(chat).copied().flatten()
    }
    pub fn after(&self, message: &Value) -> bool {
        let Some(at) = message["chat"].as_str().and_then(|c| self.at(c)) else {
            return true;
        };
        message["at"]
            .as_str()
            .and_then(parse_iso)
            .is_some_and(|t| t > at)
    }

    /// S29 handles hidden or missing ids before rendering either result.
    pub fn detail(&self, message: &Value, all: &[Value]) -> Detail {
        if truthy(&message["hidden"]) {
            return Detail::Missing;
        }
        if self.after(message)
            || all.iter().any(|m| {
                m["chat"] == message["chat"]
                    && self.after(m)
                    && !m["reply_to_client_msg_id"].is_null()
                    && m["reply_to_client_msg_id"] == message["client_msg_id"]
            })
        {
            return Detail::Visible;
        }
        let at = self
            .at(message["chat"].as_str().unwrap_or_default())
            .unwrap();
        Detail::Hidden(behind_line(&iso(at)))
    }

    pub fn header(&self, chat: Option<&str>, in_scope: &[Value]) -> String {
        let newest = match chat.filter(|c| !c.is_empty()) {
            Some(c) => self.at(c),
            None => in_scope
                .iter()
                .filter_map(|m| m["chat"].as_str().and_then(|c| self.at(c)))
                .max(),
        };
        newest
            .map(|at| format!("{}\n", restart_head(&iso(at))))
            .unwrap_or_default()
    }
}
#[derive(Debug, PartialEq)]
pub(crate) enum Detail {
    Missing,
    Visible,
    Hidden(String),
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{cmd2_test::Rig, http::port_router};
    use axum::{routing::get, Router};
    use std::{
        sync::atomic::{AtomicUsize, Ordering},
        time::Duration,
    };

    #[test]
    fn only_first_values_and_known_query_names() {
        assert_eq!(
            args(
                "limit=0x10&chat=18&chat=19&id=&id=99&since=2h&until=1m&q=a+b%7Cc&agent=x&from=me"
            ),
            json!({"limit":16,"chat":"18","since":"2h","until":"1m","q":"a b|c"})
        );
        assert_eq!(args("limit=2.5"), json!({"limit":2.5}));
    }

    const AT: &str = "2026-12-26T03:04:00Z";
    const HEAD:&str="Joey 在 12-26 03:04Z 叫你重新開始：這次開機沒附上那之前的對話；要看，用 chat_history 自己查（查得到全部）\n";
    fn rows() -> Vec<Value> {
        vec![
            json!({"client_msg_id":"42","chat":"18","at":AT,"body":"first"}),
            json!({"client_msg_id":"43","chat":"18","at":"2026-12-26T03:05:00Z","body":"second"}),
        ]
    }

    #[test]
    fn active_line_and_the_single_quoted_exception() {
        let cut = Cutoffs::select(&[
            json!({"chat":"18","at":AT}),
            json!({"chat":"18","at":"2026-12-26T04:00:00Z","rejected":true}),
            json!({"chat":"18","at":"2026-12-26T04:00:00Z","lifted_at":"x"}),
            json!({"chat":"19","at":"2026-12-26T03:05:00Z"}),
            json!({"chat":"20","at":"bad"}),
            json!({"chat":"20","at":AT}),
        ]);
        assert_eq!(cut.at("20"), None);
        let mut msgs = rows();
        assert!(!cut.after(&msgs[0]) && cut.after(&msgs[1]));
        assert_eq!(cut.header(None, &msgs), HEAD);
        assert_eq!(
            cut.detail(&msgs[0], &msgs),
            Detail::Hidden("這一則在 Joey 叫你重新開始（12-26 03:04Z）之前，看不到".into())
        );
        msgs[1]["reply_to_client_msg_id"] = json!("42");
        msgs[1]["chat"] = json!("19");
        assert!(cut.header(None, &msgs).contains("03:05Z"));
        assert!(matches!(cut.detail(&msgs[0], &msgs), Detail::Hidden(_)));
        msgs[1]["chat"] = json!("18");
        assert_eq!(cut.detail(&msgs[0], &msgs), Detail::Visible);
        assert!(!cut.after(&msgs[0]));
        msgs[0]["hidden"] = json!(true);
        assert_eq!(cut.detail(&msgs[0], &msgs), Detail::Missing);
        assert!(Cutoffs::select(&[json!({"chat":"18","at":AT,"rejected":true})]).after(&msgs[0]));
        assert_eq!(
            remote_header(&json!({"restart_line_applied":true,"restart_line":{"at":AT}})),
            HEAD
        );
        assert_eq!(remote_miss(&json!({"detail":{"restart_line":AT}})).unwrap(),"這一則在 Joey 叫你重新開始（12-26 03:04Z）之前，看不到\n標籤上的 message_id 用純數字或 tg:N，清單上的 Onsen 編號用 #N。");
        assert_eq!(when(""), "??-?? ??:??Z");
    }

    struct FakeGate;
    impl Gate for FakeGate {
        fn check(&self, auth: Option<&str>, method: &str, ua: Option<&str>) -> bool {
            assert_eq!(method, "GET");
            assert_eq!(ua, Some("fixture"));
            auth == Some("Bearer ok")
        }
    }
    struct FakeReader(AtomicUsize);
    impl History for FakeReader {
        fn query_history<'a>(
            &'a self,
            seat: &'a Seat,
            args: Value,
            via: &'static str,
        ) -> BoxFuture<'a, Result<String, String>> {
            Box::pin(async move {
                self.0.fetch_add(1, Ordering::SeqCst);
                assert_eq!(via, "hook");
                if args["q"] == "error" {
                    return Err("test".into());
                }
                let m = seat.member.as_ref().unwrap();
                assert_eq!(
                    m.get("/messages", Duration::from_secs(1)).await.unwrap().0,
                    503
                );
                let cut = Cutoffs::read(m, via).await;
                let mut msgs = rows();
                msgs[1]["reply_to_client_msg_id"] = json!("42");
                if args["id"] == "42" && cut.detail(&msgs[0], &msgs) == Detail::Visible {
                    return Ok("first".into());
                }
                assert_eq!(args["limit"], 20);
                let mut answer = cut.header(args["chat"].as_str(), &msgs);
                for m in msgs.iter().filter(|m| cut.after(m)) {
                    answer.push_str(m["body"].as_str().unwrap())
                }
                Ok(answer)
            })
        }
    }

    #[tokio::test]
    async fn hook_port_auth_and_history_when_remote_unavailable() {
        let rig = Rig::new(Router::new().route(
            "/messages",
            get(|headers: HeaderMap| async move {
                assert_eq!(headers["X-Onsen-Via"], "hook");
                StatusCode::SERVICE_UNAVAILABLE
            }),
        ))
        .await;
        let ep = &rig.seat().cmd2_history;
        let reader = Arc::new(FakeReader(AtomicUsize::new(0)));
        assert!(ep.gate.set(Arc::new(FakeGate)).is_ok());
        assert!(ep.reader.set(reader.clone()).is_ok());
        std::fs::write(
            rig.dir.join("lines.json"),
            json!({"lines":[{"chat":"18","at":AT}]}).to_string(),
        )
        .unwrap();
        let router = port_router(Arc::new(Port {
            node: rig.node.clone(),
            role: "tg",
            agent: "adam".into(),
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/onsen/history", listener.local_addr().unwrap());
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let client = reqwest::Client::builder()
            .user_agent("fixture")
            .build()
            .unwrap();
        for (auth, status) in [
            (None, 503),
            (Some(" "), 503),
            (Some("wrong"), 403),
            (Some("Bearer wrong"), 403),
        ] {
            let mut req = client.get(&url);
            if let Some(auth) = auth {
                req = req.header(AUTHORIZATION, auth)
            }
            let r = req.send().await.unwrap();
            assert_eq!(r.status(), status);
            assert_eq!(r.headers()[CONTENT_TYPE], "application/json");
            let j = r.json::<Value>().await.unwrap();
            if status == 503 {
                assert_eq!(j["error"]["code"], -32001)
            } else {
                assert_eq!(j["error"], "loopback MCP token required")
            }
        }
        assert_eq!(reader.0.load(Ordering::SeqCst), 0);
        for (q, expected) in [
            ("chat=18&limit=20", format!("{HEAD}second")),
            ("chat=18&id=42", "first".into()),
            ("q=error", "chat_history failed: test".into()),
        ] {
            let r = client
                .get(format!("{url}?{q}"))
                .bearer_auth("ok")
                .send()
                .await
                .unwrap();
            assert_eq!(r.status(), 200);
            assert_eq!(r.headers()[CONTENT_TYPE], "text/plain; charset=utf-8");
            assert_eq!(r.text().await.unwrap(), expected);
        }
        let tool = Cutoffs::read(&rig.member, "tool").await;
        assert!(rows().iter().all(|m| tool.after(m)));
        task.abort();
    }
}
