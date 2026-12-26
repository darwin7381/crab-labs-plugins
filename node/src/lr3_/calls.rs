//! A66. A recorded Call can identify an interim notice. Only the current
//! main turn (S33) can authorize a peer result.
use super::*;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc, OnceLock,
};

fn digits(id: &str) -> bool {
    (1..=18).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit())
}
pub fn call_ref_of(ev: &V) -> Option<V> {
    if ev["source"] != "mesh"
        || ["synthetic", "wake", "reply_to_id", "answers_call"]
            .iter()
            .any(|&k| yes(&ev[k]))
        || ev["urgency"] == "silent"
    {
        return None;
    }
    let kind = s(&ev["item_kind"]);
    if !matches!(kind, "peer_call" | "scheduled" | "alert" | "board") {
        return None;
    }
    let id = &ev["call_id"];
    (yes(id) && digits(&st(id))).then(|| json!({"kind":kind,"id":id}))
}
pub fn call_of_event(event: &V) -> Option<&V> {
    let call = &event["call"];
    (call.is_object() && yes(&call["id"])).then_some(call)
}
pub fn call_id(event: &V) -> &V {
    call_of_event(event).map_or(&event["call_id"], |c| &c["id"])
}

/// A1 journal reads, including archived events, in record order.
pub trait Records {
    fn get(&self, _rec: &str, _id: &str) -> Option<V> {
        None
    }
    fn rows(&self, _reference: &str) -> Vec<V> {
        Vec::new()
    }
}
impl Records for service::NotInstalled {}
pub fn call_answered(
    events: Option<&dyn Records>,
    role: &str,
    to: &str,
    reply_to: &V,
) -> Option<V> {
    let quote = st(reply_to);
    let peer = to.trim().to_lowercase();
    if quote.trim().is_empty() || peer.is_empty() || role != "tg" {
        return None;
    }
    let events = events?;
    for part in quote
        .split(',')
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .take(8)
    {
        let numeric = digits(part);
        let id = if numeric {
            format!("mesh-{part}")
        } else if pattern::test(r"^m-[0-9a-z]+-[0-9a-z]+$", part) {
            events
                .get("msg", part)
                .map(|m| st(&m["event"]))
                .unwrap_or_default()
        } else {
            part.to_owned()
        };
        let event = events.get("event", &id).or_else(|| {
            if !numeric {
                return None;
            }
            events
                .rows(&format!("btcc:{part}"))
                .into_iter()
                .rev()
                .find(|e| {
                    e["btcc_msg_id"] == part
                        && s(&e["from"]).to_lowercase() == peer
                        && yes(&e["call"])
                })
        });
        if let Some(e) = event {
            if let Some(c) = call_of_event(&e) {
                if st(&e["from"]).trim().to_lowercase() == peer {
                    let mut out = json!({"id":st(&c["id"])});
                    if let Some(kind) = c.get("kind") {
                        out["kind"] = kind.clone()
                    }
                    return Some(out);
                }
            }
        }
    }
    None
}
pub trait Observer {
    fn routed(&self, event: &str, call: &V, session: Option<&str>) -> Result<(), String>;
}
pub fn routed(observer: &dyn Observer, event: &V, decision: &V, lane: Option<&str>) {
    let Some(call) = call_of_event(event) else {
        return;
    };
    let session = if decision["target"] == "main" || yes(&decision["handoff"]) {
        Some("main")
    } else if decision["target"] == "lane" {
        lane.filter(|id| !id.is_empty())
    } else {
        None
    };
    if let Err(err) = observer.routed(s(&event["id"]), call, session) {
        tracing::error!("lanes: Call route observer failed: {err}");
    }
}

/// In take mode there is no independent Call write or delayed completion.
#[derive(Default)]
pub struct Take {
    pub ledger: AtomicU64,
    pub held: OnceLock<Arc<dyn Held>>,
}
impl Observer for Take {
    fn routed(&self, _event: &str, _call: &V, session: Option<&str>) -> Result<(), String> {
        if session.is_none() {
            self.ledger.fetch_add(1, Ordering::Relaxed);
        }
        Ok(())
    }
}
pub fn receipt() -> V {
    json!({"ok":false,"fate":"over","why":"Onsen projects this Call from its Item."})
}
type Reply = Result<Option<V>, String>;
/// The p10 owner supplies the current turn and reserves keys inside the
/// claim transaction. An absent owner cannot name a Call, even on a hit above.
pub trait Held: Send + Sync {
    fn main_call_reply(
        &self,
        _to: &str,
        _reply_to: &V,
        _with_key: bool,
        _explicit_work: bool,
    ) -> Reply {
        Ok(None)
    }
    fn resolve_main_call(&self, _to: &str, _reply_to: &V, _explicit_work: bool) -> Reply {
        Ok(None)
    }
}
impl Held for service::NotInstalled {}
impl Take {
    fn owner(&self) -> &dyn Held {
        self.held
            .get()
            .map(Arc::as_ref)
            .unwrap_or(&service::NotInstalled)
    }
    pub fn inbox_call_reply(
        &self,
        onsen_send: bool,
        take_selected: bool,
        to: &str,
        reply_to: &V,
        explicit_work: bool,
    ) -> Reply {
        if !onsen_send || !take_selected {
            return Ok(None);
        }
        self.owner().resolve_main_call(to, reply_to, explicit_work)
    }
}
pub async fn route(
    axum::extract::State(port): axum::extract::State<Arc<crate::http::Port>>,
    headers: axum::http::HeaderMap,
    axum::Json(b): axum::Json<V>,
) -> axum::response::Response {
    use axum::{http::StatusCode, response::IntoResponse, Json};
    let seat = match port.node.seat(&port.agent, &headers) {
        Ok(s) => s,
        Err(e) => return e,
    };
    if port.role != "tg" {
        return StatusCode::NOT_FOUND.into_response();
    }
    match seat.lanes.calls.owner().main_call_reply(
        &st(&b["to"]),
        &b["reply_to"],
        true,
        b["explicit_work"] == true,
    ) {
        Ok(reply) => Json(reply.unwrap_or_else(|| json!({"call":null}))).into_response(),
        Err(message) => (StatusCode::CONFLICT, Json(json!({"error":message}))).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn original_call_only() {
        let mut ev = json!({"source":"mesh","item_kind":"peer_call","from":"chiron","call_id":"485","no_reply":true});
        let call = json!({"kind":"peer_call","id":"485"});
        assert_eq!(call_ref_of(&ev), Some(call.clone()));
        for (key, value) in [
            ("source", json!("telegram")),
            ("synthetic", json!("tag")),
            ("wake", json!({})),
            ("answers_call", json!("485")),
            ("reply_to_id", json!(175001)),
            ("urgency", json!("silent")),
            ("item_kind", json!("mail")),
            ("call_id", json!("1234567890123456789")),
            ("call_id", json!("485 ")),
            ("call_id", json!("")),
        ] {
            let mut other = ev.clone();
            other[key] = value;
            assert_eq!(call_ref_of(&other), None, "{key}");
        }
        ev["call_id"] = json!("0001");
        for k in ["board", "alert", "scheduled"] {
            ev["item_kind"] = json!(k);
            assert_eq!(call_ref_of(&ev), Some(json!({"kind":k,"id":"0001"})));
        }
        assert_eq!(call_id(&ev), "0001");
        ev["call"] = call;
        assert_eq!(call_id(&ev), "485");
        let take = Take::default();
        routed(&take, &ev, &json!({"target":"main"}), None);
        routed(&take, &ev, &json!({"target":"ledger","handoff":true}), None);
        routed(&take, &ev, &json!({"target":"lane"}), Some("l-abcdef"));
        routed(&take, &ev, &json!({"target":"lane"}), None);
        routed(&take, &ev, &json!({"target":"ledger"}), Some("l-other"));
        assert_eq!(take.ledger.load(Ordering::Relaxed), 2);
        assert_eq!(
            receipt(),
            json!({"ok":false,"fate":"over","why":"Onsen projects this Call from its Item."})
        );
    }
    struct Past;
    impl Records for Past {
        fn get(&self, rec: &str, id: &str) -> Option<V> {
            match (rec, id) {
                ("msg", "m-a-b3") => Some(json!({"event":"item-abc-v1"})),
                ("event", "mesh-9") => Some(json!({"from":"eve"})),
                ("event", "mesh-12601") => {
                    Some(json!({"from":"  Chiron ","call":{"kind":"peer_call","id":424}}))
                }
                ("event", "item-abc-v1") => {
                    Some(json!({"from":"chiron","call":{"kind":"board","id":"12"}}))
                }
                _ => None,
            }
        }
        fn rows(&self, r: &str) -> Vec<V> {
            assert_eq!(r, "btcc:10");
            [20,21].map(|id|json!({"from":"CHIRON","btcc_msg_id":"10","call":{"kind":"peer_call","id":id}})).into()
        }
    }
    #[test]
    fn notices_check_recipient_and_at_most_eight() {
        let notice =
            |q: &str| call_answered(Some(&Past), "tg", " ChIron ", &json!(q)).map(|c| st(&c["id"]));
        for q in ["12601", "mesh-12601", " , ,a,b,c,d,e,f,g, 12601, 10"] {
            assert_eq!(notice(q).as_deref(), Some("424"));
        }
        for q in ["item-abc-v1", "m-a-b3", "9, m-a-b3"] {
            assert_eq!(notice(q).as_deref(), Some("12"));
        }
        assert_eq!(notice("10").as_deref(), Some("21"));
        for q in [" ", ",,", "9", "a,b,c,d,e,f,g,h,12601", "m-A-b3"] {
            assert_eq!(notice(q), None)
        }
        assert_eq!(
            call_answered(Some(&Past), "tg", "eve", &json!("12601")),
            None
        );
        assert_eq!(
            call_answered(Some(&Past), "inbox", "chiron", &json!("12601")),
            None
        );
    }
    struct Turn;
    const AMBIGUOUS: &str = "請寫明你要回覆的同行 Call；你手上的是 Call 424、Call 425";
    impl Held for Turn {
        fn main_call_reply(&self, to: &str, q: &V, key: bool, explicit_work: bool) -> Reply {
            assert!(key);
            match (to, q.as_str()) {
                ("chiron", Some("12601" | "424")) => Ok(Some(
                    json!({"call":"424","reply_to":"12601","result":{"reserved":!explicit_work}}),
                )),
                ("chiron", None) => Err(AMBIGUOUS.to_owned()),
                (_, Some("999999999999999999")) => Ok(Some(json!({"reply_to":q}))),
                _ => Ok(None),
            }
        }
        fn resolve_main_call(&self, to: &str, q: &V, work: bool) -> Reply {
            self.main_call_reply(to, q, true, work)
        }
    }
    #[tokio::test]
    async fn current_turn_only_over_http() {
        use crate::http::Port;
        let (node, dir) = super::super::test_node().await;
        let seat = node.seat("test", &Default::default()).ok().unwrap();
        let listen = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!(
            "http://{}/lanes/call-answered",
            listen.local_addr().unwrap()
        );
        let port = Arc::new(Port {
            node: node.clone(),
            agent: "test".into(),
            role: "tg",
        });
        let app = axum::Router::new()
            .route("/lanes/call-answered", axum::routing::post(route))
            .with_state(port);
        let server = tokio::spawn(async move { axum::serve(listen, app).await.unwrap() });
        let client = reqwest::Client::new();
        let post = |b: V| client.post(&url).json(&b).send();
        let quote = json!({"to":"chiron","reply_to":"12601","explicit_work":"true"});
        let none = post(quote.clone())
            .await
            .unwrap()
            .json::<V>()
            .await
            .unwrap();
        assert_eq!(none, json!({"call":null}));
        assert!(seat.lanes.calls.held.set(Arc::new(Turn)).is_ok());
        let other = node.seat("other", &Default::default()).ok().unwrap();
        assert_eq!(
            other
                .lanes
                .calls
                .inbox_call_reply(true, true, "chiron", &quote["reply_to"], false),
            Ok(None)
        );
        for (send, take) in [(true, false), (false, true)] {
            assert_eq!(
                seat.lanes
                    .calls
                    .inbox_call_reply(send, take, "chiron", &quote["reply_to"], false),
                Ok(None)
            );
        }
        let reply = seat
            .lanes
            .calls
            .inbox_call_reply(true, true, "chiron", &quote["reply_to"], false)
            .unwrap()
            .unwrap();
        assert_eq!(reply["call"], "424");
        let response = post(quote).await.unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(response.json::<V>().await.unwrap(), reply);
        assert_eq!(reply["result"]["reserved"], true);
        let work = post(json!({"to":"chiron","reply_to":"424","explicit_work":true}))
            .await
            .unwrap()
            .json::<V>()
            .await
            .unwrap();
        assert_eq!(work["result"]["reserved"], false);
        assert_eq!(work["reply_to"], "12601");
        let ambiguous = post(json!({"to":"chiron"})).await.unwrap();
        assert_eq!(ambiguous.status(), 409);
        assert_eq!(
            ambiguous.json::<V>().await.unwrap(),
            json!({"error":AMBIGUOUS})
        );
        let ordinary = post(json!({"to":"eve","reply_to":"999999999999999999"}))
            .await
            .unwrap()
            .json::<V>()
            .await
            .unwrap();
        assert_eq!(ordinary, json!({"reply_to":"999999999999999999"}));
        server.abort();
        std::fs::remove_dir_all(dir).unwrap();
    }
}
