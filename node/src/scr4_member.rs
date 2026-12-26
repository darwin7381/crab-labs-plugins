//! A81–82. Status evidence for a single self-control item. c2 owns the MCP
//! invocation, pending item, expiry timer and execution. s3 owns its claim.
//! These checks never run for a person's messages or the person's commands.
#![allow(dead_code)]

use crate::{onsen::encode, render::parse_iso, scr4_commands::truthy};
use serde_json::{json, Value};
use tokio::sync::watch;

const SETTLE_MS: i64 = 3000;

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Identity {
    pub pid: i64,
    pub session: String,
}

/// The connector's registered main, tap and latest published member view
/// must all come from the same agent. No registry evidence means no main.
pub(crate) trait MainFeed {
    fn registered(&self) -> Option<Identity> {
        None
    }
    fn live_main_stream(&self, _sid: &str) -> bool {
        false
    }
    fn turn(&self) -> Option<String> {
        None
    }
    fn last_turn(&self) -> Option<(String, String)> {
        None
    }
    fn published(&self) -> Option<&Value> {
        None
    }
}
impl MainFeed for () {}

struct Sample {
    main: Identity,
    turn: Option<String>,
    last: Option<String>,
    ready: bool,
}

fn read(feed: &impl MainFeed, now: i64) -> Option<Sample> {
    let main = feed.registered()?;
    let (last, ended) = feed.last_turn().unzip();
    let ready = ended
        .as_deref()
        .and_then(parse_iso)
        .is_some_and(|t| now >= t + SETTLE_MS)
        && feed.published().is_some_and(|v| {
            v["state"] == "idle"
                && !truthy(&v["detail"]["walled"])
                && !truthy(&v["detail"]["compacting"])
        });
    Some(Sample {
        main,
        turn: feed.turn(),
        last,
        ready,
    })
}

#[derive(Debug)]
pub(crate) struct Request {
    main: Identity,
    turn: String,
    agent: String,
    command: String,
    reason: String,
    // The receiver can be cloned by a racing delivery, never by another
    // requester. A dropped sender without an answer also revokes the item.
    answer: watch::Sender<Option<Result<String, ()>>>,
}

#[derive(PartialEq, Debug)]
pub(crate) enum Verdict {
    Wait,
    Execute,
    Refuse,
}

#[derive(Debug)]
pub(crate) struct Bound {
    main: Identity,
    turn: String,
    expires: i64,
}

fn command(s: &Value) -> bool {
    matches!(s.as_str(), Some("/restart" | "/clear"))
}

impl Request {
    /// Publish this value to c2's requester slot *before* posting body().
    pub fn bind(
        agent: &str,
        sid: Option<&str>,
        args: &Value,
        feed: &impl MainFeed,
        now: i64,
    ) -> Result<Self, &'static str> {
        let sample = read(feed, now)
            .filter(|_| sid.is_some_and(|sid| !sid.is_empty() && feed.live_main_stream(sid)))
            .ok_or("只有登記中的主線能要求清對話或重啟自己。")?;
        let turn = sample
            .turn
            .filter(|s| !s.is_empty())
            .ok_or("無法確認主線目前的回合，沒有送出。")?;
        let reason = args["reason"].as_str().unwrap_or("");
        if args
            .as_object()
            .is_none_or(|o| o.keys().any(|s| s != "command" && s != "reason"))
            || !command(&args["command"])
            || reason.trim().is_empty()
            || reason.chars().count() > 500
        {
            return Err("只收 /clear 或 /restart 和 1–500 字的原因。");
        }
        Ok(Self {
            main: sample.main,
            turn,
            agent: agent.into(),
            command: args["command"].as_str().unwrap().into(),
            reason: reason.trim().into(),
            answer: watch::channel(None).0,
        })
    }
    pub fn body(&self) -> (String, Value) {
        (
            format!("/v1/members/{}/controls", encode(&self.agent)),
            json!({"command":self.command,"reason":self.reason,"session_id":"main","turn_id":self.turn}),
        )
    }

    pub fn confirm(&self, response: Option<(u16, &Value)>) -> Result<String, String> {
        if let Some((201, v)) = response {
            let item = &v["data"]["id"];
            if truthy(item) {
                let id = item
                    .as_str()
                    .map(String::from)
                    .unwrap_or_else(|| item.to_string());
                self.answer.send_replace(Some(Ok(id.clone())));
                return Ok(format!(
                    "Onsen 已記錄 #{id}，本回合結束、主線空閒後執行 {}。",
                    self.command
                ));
            }
        }
        self.answer.send_replace(Some(Err(())));
        Err(response
            .and_then(|(_, v)| v["error"]["message"].as_str())
            .unwrap_or("未收到 Onsen 的確認，請查收件。")
            .into())
    }

    // c2 rechecks that this binding is still the current one after this
    // future completes and returns the existing result for a duplicate ID.
    pub async fn confirmed_id(&self) -> Option<String> {
        let mut rx = self.answer.subscribe();
        let result = rx.wait_for(Option::is_some).await.ok()?.clone()?;
        result.ok()
    }

    pub fn matches_item(&self, item: &Value, feed: &impl MainFeed, now: i64) -> Option<Bound> {
        let payload = &item["payload"];
        if item["kind"] != "control"
            || item["member"] != self.agent
            || item["session_id"] != "main"
            || item["state"] != "waiting"
            || truthy(&item["message_id"])
            || truthy(&item["action_id"])
            || truthy(&item["relay"])
            || !truthy(&item["from"])
            || !command(&payload["command"])
            || !truthy(&payload["turn_id"])
            || !truthy(&payload["reason"])
        {
            return None;
        }
        let expires = if !item["expires_at"].is_null() {
            parse_iso(item["expires_at"].as_str()?)?
        } else {
            let at = if truthy(&item["created_at"]) {
                parse_iso(item["created_at"].as_str()?)?
            } else {
                now
            };
            at + 900_000
        };
        if expires <= now {
            return None;
        }
        let sample = read(feed, now)?;
        let id = self.answer.borrow().clone()?.ok()?;
        if item["from"] != self.agent
            || payload["turn_id"] != self.turn
            || item["id"] != id
            || payload["command"] != self.command
            || sample.main != self.main
            || sample.turn.or(sample.last).as_deref() != Some(&self.turn)
        {
            return None;
        }
        Some(Bound {
            main: sample.main,
            turn: self.turn.clone(),
            expires,
        })
    }
}

impl Bound {
    pub fn status(&self, feed: &impl MainFeed, now: i64) -> Verdict {
        let Some(sample) = read(feed, now) else {
            return Verdict::Refuse;
        };
        if now >= self.expires
            || sample.main != self.main
            || sample.turn.as_ref().or(sample.last.as_ref()) != Some(&self.turn)
        {
            return Verdict::Refuse;
        }
        if sample.turn.is_some() || !sample.ready {
            Verdict::Wait
        } else {
            Verdict::Execute
        }
    }

    /// Take the pending slot before dispatch. This guard is invoked again
    /// immediately before typing, possibly after waiting for an earlier slash.
    pub fn current(&self, feed: &impl MainFeed, now: i64, typing: Option<&Identity>) -> bool {
        typing.is_none_or(|main| main == &self.main) && self.status(feed, now) == Verdict::Execute
    }
}

/// One feed edge consumes the pending slot on either terminal outcome.
/// The owner still uses its original deadline to settle an in-flight result.
pub(crate) fn edge(
    pending: &mut Option<Bound>,
    feed: &impl MainFeed,
    now: i64,
) -> Option<Result<Bound, ()>> {
    match pending.as_ref()?.status(feed, now) {
        Verdict::Wait => None,
        Verdict::Refuse => {
            *pending = None;
            Some(Err(()))
        }
        Verdict::Execute => pending.take().map(Ok),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        onsen::iso,
        scr4_test::{Server, Temp},
    };
    struct Feed {
        pid: i64,
        turn: bool,
        view: Value,
    }
    impl Default for Feed {
        fn default() -> Self {
            Self {
                pid: 22,
                turn: true,
                view: json!({"state":"busy"}),
            }
        }
    }
    impl MainFeed for Feed {
        fn registered(&self) -> Option<Identity> {
            Some(Identity {
                pid: self.pid,
                session: "s".into(),
            })
        }
        fn live_main_stream(&self, sid: &str) -> bool {
            sid == "stream"
        }
        fn turn(&self) -> Option<String> {
            self.turn.then(|| "t1".into())
        }
        fn last_turn(&self) -> Option<(String, String)> {
            (!self.turn).then(|| ("t1".into(), iso(60_000)))
        }
        fn published(&self) -> Option<&Value> {
            Some(&self.view)
        }
    }
    fn args() -> Value {
        json!({"command":"/restart","reason":" handoff "})
    }
    fn item() -> Value {
        json!({"id":"27","member":"pheme","from":"pheme","session_id":"main","state":"waiting","kind":"control",
          "payload":{"command":"/restart","turn_id":"t1","reason":"handoff"},"created_at":iso(0)})
    }
    fn bind(feed: &Feed) -> Request {
        Request::bind("pheme", Some("stream"), &args(), feed, 0).unwrap()
    }

    #[tokio::test]
    async fn a81_matching_post_only_acknowledges_and_failed_confirmation_revokes_racing_delivery() {
        let server = Server::new([
            (201, json!({"data":{"id":"27"}})),
            (503, json!({"error":{"message":"later"}})),
        ])
        .await;
        let root = Temp::new();
        let member = server.member(&root, "pheme");
        let feed = Feed::default();
        for ok in [true, false] {
            let request = bind(&feed);
            let (path, body) = request.body();
            assert!(request.matches_item(&item(), &feed, 0).is_none());
            let (id, reply) = tokio::join!(biased;request.confirmed_id(),async{
                let (status,v)=member.request(reqwest::Method::POST,&path,Some(&body),None,std::time::Duration::from_secs(3)).await.unwrap();
                request.confirm(Some((status,&v)))
            });
            if ok {
                assert_eq!(id.as_deref(), Some("27"));
                assert_eq!(
                    reply.unwrap(),
                    "Onsen 已記錄 #27，本回合結束、主線空閒後執行 /restart。"
                );
                assert_eq!(
                    request
                        .matches_item(&item(), &feed, 0)
                        .unwrap()
                        .status(&feed, 0),
                    Verdict::Wait
                );
            } else {
                assert!(id.is_none());
                assert_eq!(reply.unwrap_err(), "later");
                assert!(request.matches_item(&item(), &feed, 0).is_none());
            }
        }
        let calls = server.calls();
        assert_eq!(calls[0].1, "/v1/members/pheme/controls");
        assert_eq!(
            calls[0].2,
            json!({"command":"/restart","reason":"handoff","turn_id":"t1","session_id":"main"})
        );
    }

    #[test]
    fn a81_rejects_a_lane_extra_arguments_and_overlong_untrimmed_reasons_before_post() {
        let feed = Feed::default();
        assert!(Request::bind("pheme", Some("stream"), &args(), &(), 0).is_err());
        assert!(Request::bind("pheme", Some("lane"), &args(), &feed, 0).is_err());
        let mut a = args();
        a["target"] = json!("main");
        assert!(Request::bind("pheme", Some("stream"), &a, &feed, 0).is_err());
        let mut a = args();
        a["reason"] = json!("🦀".repeat(500));
        assert!(Request::bind("pheme", Some("stream"), &a, &feed, 0).is_ok());
        a["reason"] = json!(format!("{} ", "🦀".repeat(500)));
        assert!(Request::bind("pheme", Some("stream"), &a, &feed, 0).is_err());
    }

    #[test]
    fn a82_only_the_same_idle_record_after_settlement_consumes_the_item_once() {
        let mut feed = Feed::default();
        let request = bind(&feed);
        request
            .confirm(Some((201, &json!({"data":{"id":"27"}}))))
            .unwrap();
        let mut pending = request.matches_item(&item(), &feed, 0);
        assert!(edge(&mut pending, &feed, 60_000).is_none());
        feed.turn = false;
        feed.view = json!({"state":"idle"});
        assert!(edge(&mut pending, &feed, 62_999).is_none());
        for key in ["walled", "compacting"] {
            feed.view = json!({"state":"idle","detail":{key:true}});
            assert!(edge(&mut pending, &feed, 63_000).is_none());
        }
        feed.view = json!({"state":"idle"});
        let ready = edge(&mut pending, &feed, 63_000).unwrap().unwrap();
        assert!(edge(&mut pending, &feed, 63_001).is_none());
        assert!(ready.current(&feed, 63_001, None));
        assert!(!ready.current(&feed, 900_000, None));
        feed.pid += 1;
        assert!(!ready.current(&feed, 63_002, None));
        assert!(request.matches_item(&item(), &feed, 63_002).is_none());
    }

    #[test]
    fn a82_expiry_while_busy_and_redirected_controls_cannot_run_after_stop() {
        let mut feed = Feed::default();
        let request = bind(&feed);
        request
            .confirm(Some((201, &json!({"data":{"id":"27"}}))))
            .unwrap();
        for (field, value) in [
            ("id", "28"),
            ("from", "other"),
            ("relay", "x"),
            ("message_id", "1"),
            ("session_id", "child"),
            ("kind", "message"),
        ] {
            let mut other = item();
            other[field] = json!(value);
            assert!(request.matches_item(&other, &feed, 0).is_none());
        }
        let mut item = item();
        item["expires_at"] = json!(iso(500));
        let mut pending = request.matches_item(&item, &feed, 0);
        assert!(edge(&mut pending, &feed, 500).unwrap().is_err());
        feed.turn = false;
        feed.view = json!({"state":"idle"});
        assert!(edge(&mut pending, &feed, 63_000).is_none());
    }
}
