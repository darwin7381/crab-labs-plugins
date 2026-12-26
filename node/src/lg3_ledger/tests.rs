use super::*;
use crate::{
    onsen::{uuid, Net},
    store::Store,
};
use axum::{http::StatusCode, Json, Router};
use std::{collections::VecDeque, path::PathBuf, sync::Mutex};

#[derive(Default)]
struct Fake {
    rows: Mutex<Vec<Claim>>,
    main: Mutex<Vec<Held>>,
    requests: Mutex<Vec<(String, String, Value)>>,
    replies: Mutex<VecDeque<(u16, Value)>>,
}
impl Codec for Fake {
    fn steps(&self, v: &Value) -> Result<Vec<Value>, String> {
        if v.is_array() || v.is_null() {
            Ok(entries(v).to_vec())
        } else {
            Err("bad steps".into())
        }
    }
    fn outcome(&self, v: &Value) -> String {
        if v == "done" || v.is_null() {
            "ok".into()
        } else {
            js(v)
        }
    }
    fn encode(&self, o: Option<&str>, text: &str, steps: &[Value]) -> Option<Value> {
        Some(json!({"outcome":o,"body":{"text":text},"test_steps":steps}))
    }
    fn clean(&self, t: &str) -> String {
        flat(t)
    }
    fn report(&self, a: &Value) -> Option<Value> {
        a.get("happened").map(|_| a.clone())
    }
}
impl Bridge for Fake {
    fn bindings(&self, _: &rusqlite::Connection) -> rusqlite::Result<Bindings> {
        Ok(Bindings {
            owned: self.rows.lock().unwrap().clone(),
            main: self.main.lock().unwrap().clone(),
            fifo: vec![],
        })
    }
    fn save_main(&self, _: &rusqlite::Connection, h: &Held) -> rusqlite::Result<()> {
        let mut rows = self.main.lock().unwrap();
        if let Some(c) = rows.iter_mut().find(|x| x.call == h.call) {
            *c = h.clone()
        } else {
            rows.push(h.clone())
        }
        Ok(())
    }
    fn events(&self) -> bool {
        true
    }
}
struct Lab {
    dir: PathBuf,
    port: Arc<Fake>,
    base: String,
    m: Arc<Member>,
    task: tokio::task::JoinHandle<()>,
}
impl Lab {
    fn open(dir: &std::path::Path, port: &Arc<Fake>, base: &str) -> Arc<Member> {
        let m = Member::new(
            "a",
            "lab".into(),
            Net::new(base).unwrap(),
            dir.join("dummy"),
            Store::open(&dir.join("node.db")).unwrap(),
            dir.join("rejected.jsonl"),
        );
        assert!(m.lg3.bridge.set(port.clone()).is_ok());
        m
    }
    fn reopen(&mut self) {
        self.m = Self::open(&self.dir, &self.port, &self.base)
    }
    async fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("onwtest-g3-{}", uuid()));
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(dir.join("dummy"), uuid()).unwrap();
        let port = Arc::new(Fake::default());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let m = Self::open(&dir, &port, &base);
        let p = port.clone();
        let app = Router::new().fallback(
            move |method: reqwest::Method,
                  uri: axum::http::Uri,
                  headers: axum::http::HeaderMap,
                  body: axum::body::Bytes| {
                let p = p.clone();
                async move {
                    let idem = headers
                        .get("idempotency-key")
                        .map(|h| h.to_str().unwrap())
                        .unwrap_or_default();
                    p.requests.lock().unwrap().push((
                        format!("{method} {uri}"),
                        idem.into(),
                        serde_json::from_slice(&body).unwrap_or_default(),
                    ));
                    let (status, value) = p
                        .replies
                        .lock()
                        .unwrap()
                        .pop_front()
                        .unwrap_or((200, json!({"data":{"state":"running"}})));
                    (StatusCode::from_u16(status).unwrap(), Json(value))
                }
            },
        );
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self {
            dir,
            port,
            base,
            m,
            task,
        }
    }
    fn answer(&self, status: u16, v: Value) {
        self.port.replies.lock().unwrap().push_back((status, v))
    }
    fn own(&self, session: &str, turn: &str, id: &str, scheduled: bool, awaiting: bool) {
        let h = Held {
            item: format!("i{id}"),
            claim: format!("c{id}"),
            run: if scheduled { id.into() } else { String::new() },
            call: id.into(),
            turn: turn.into(),
            scheduled,
            ..Default::default()
        };
        if session == "main" {
            self.port.main.lock().unwrap().push(h.clone())
        }
        self.port.rows.lock().unwrap().push(Claim {
            held: h,
            session: session.into(),
            delivered: true,
            awaiting,
            replies: vec!["saved".into()],
            ..Default::default()
        })
    }
    async fn reports(&self) -> Vec<Value> {
        self.m
            .store
            .call(|c| {
                let mut q = c.prepare("SELECT body FROM outbox ORDER BY id")?;
                let rows = q
                    .query_map([], |r| {
                        Ok(serde_json::from_str(&r.get::<_, String>(0)?).unwrap())
                    })?
                    .collect();
                rows
            })
            .await
            .unwrap()
    }
}
impl Drop for Lab {
    fn drop(&mut self) {
        self.task.abort();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[tokio::test]
async fn a47_recover_owed_and_first_receipt() {
    let mut lab = Lab::new().await;
    lab.own("lane", "old", "9", true, true);
    assert!(lab
        .m
        .record_turn_result("i9", "lane", "new", json!({"x":1}))
        .await
        .unwrap());
    lab.m
        .book(|b| {
            remove(&mut b.rows[0].1, "completion");
            Ok(())
        })
        .await
        .unwrap();
    lab.reopen();
    lab.m.import_results().await.unwrap();
    assert!(!lab
        .m
        .record_turn_result("i9", "lane", "new", json!({"x":2}))
        .await
        .unwrap());
    assert!(lab.reports().await.is_empty());
    lab.m.sync_results(true).await.unwrap();
    assert_eq!(
        lab.reports().await[0]["response_message_ids"],
        json!(["saved"])
    );
    assert_eq!(lab.port.requests.lock().unwrap()[0].2["result"]["x"], 1);
    let h = lab.port.rows.lock().unwrap()[0].held.clone();
    lab.port.main.lock().unwrap().push(h);
    assert!(!lab
        .m
        .record_turn_result("i9", "lane", "new", json!({}))
        .await
        .unwrap());
}
#[tokio::test]
async fn a47_placeholder_restores_missing_main() {
    let lab = Lab::new().await;
    let e = json!({"receipt":{"claim":{"claim_id":"c","item_id":"i"},"event":"i","idem":"call:run:25:result:missing","call_id":"5","run_id":"25","missingForMain":"s","body":{"result":{"body":{"format":"markdown","text":"排程 run 25 正常結束，沒有回執。"}}}},"completion":{"item_id":"i","waitForResult":true,"body":{"claim_id":"c","outcome":"completed","at":"a","session_id":"main","ignore":1}}});
    std::fs::write(
        lab.dir.join("scheduled-results.json"),
        json!({"x":e}).to_string(),
    )
    .unwrap();
    lab.m.import_results().await.unwrap();
    lab.m.sync_results(true).await.unwrap();
    assert_eq!(lab.port.main.lock().unwrap()[0].call, "5");
    assert_eq!(
        lab.reports().await[0],
        json!({"claim_id":"c","outcome":"owed","at":"a","session_id":"main"})
    );
}
#[tokio::test]
async fn a48_only_200_releases_completion() {
    let lab = Lab::new().await;
    lab.own("lane", "turn", "30", false, false);
    assert!(lab
        .m
        .record_turn_result("i30", "lane", "turn", json!({"x":1}))
        .await
        .unwrap());
    lab.m.report("i30", "c30", "completed", json!({})).await;
    lab.answer(202, json!({}));
    lab.m.sync_results(false).await.unwrap();
    lab.m.sync_results(false).await.unwrap();
    assert!(lab.reports().await.is_empty());
    lab.m.sync_results(true).await.unwrap();
    assert_eq!(lab.reports().await.len(), 1);
    let requests = lab.port.requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].0, "PUT /v1/calls/30/state");
    assert_eq!(requests[0].1, "call:item:i30:c30:result");
    assert_eq!(requests[0], requests[1]);
}
#[tokio::test]
async fn a48_persistent_refusal_and_404() {
    let mut lab = Lab::new().await;
    lab.own("lane", "turn", "4", true, true);
    lab.m
        .record_turn_result("i4", "lane", "turn", json!({}))
        .await
        .unwrap();
    for n in [401, 408, 425, 429, 403, 422, 422, 422, 422] {
        lab.answer(n, json!({"error":{"code":"not_authenticated"}}));
        lab.m.sync_results(true).await.unwrap();
    }
    assert!(lab.reports().await.is_empty());
    lab.reopen();
    lab.answer(422, json!({"error":{"message":"bad"}}));
    lab.m.sync_results(true).await.unwrap();
    assert_eq!(lab.reports().await.len(), 1);
    let mut rx = lab.m.notices();
    lab.m.sync_results(true).await.unwrap();
    assert_eq!(rx.try_recv().unwrap().1,"Call 4（排程 run 4） 的回執上傳遭拒 5 次（HTTP 422），已存入 rejected.jsonl，停止重送。請勿重跑工作。");
    lab.own("lane", "turn", "5", true, true);
    lab.m
        .record_turn_result("i5", "lane", "turn", json!({}))
        .await
        .unwrap();
    lab.answer(404, json!({}));
    lab.m.sync_results(true).await.unwrap();
    assert_eq!(
        std::fs::read_to_string(lab.dir.join("rejected.jsonl"))
            .unwrap()
            .lines()
            .count(),
        2
    );
    assert!(rx.try_recv().is_err());
}
#[tokio::test]
async fn a48_exact_item_and_claim_only() {
    let lab = Lab::new().await;
    lab.m.book(|b|{b.rows.push(("x".into(),json!({"receipt":{"claim":{"item_id":"i","claim_id":"old"},"run_id":"7","idem":"key","body":{"result":{}}}})));Ok(())}).await.unwrap();
    lab.answer(200,json!({"data":{"id":"i","kind":"schedule","call_id":"bad","claim":{"id":"new"},"payload":{"run_id":7}}}));
    lab.m.sync_results(true).await.unwrap();
    assert_eq!(lab.port.requests.lock().unwrap().len(), 1);
    lab.answer(200,json!({"data":{"id":"i","kind":"schedule","call_id":"actual","events":[{"kind":"claimed","claim_id":"old"}],"payload":{"run_id":7}}}));
    lab.m.sync_results(true).await.unwrap();
    let req = lab.port.requests.lock().unwrap();
    assert_eq!(req[0].0, "GET /v1/items/i");
    assert_eq!(req[2].0, "PUT /v1/calls/actual/state");
}
#[tokio::test]
async fn a49_only_owner_and_named_previous() {
    let lab = Lab::new().await;
    assert!(lab
        .m
        .lane_target("L", "now", &json!({}), true)
        .await
        .unwrap()
        .is_none());
    lab.own("L", "now", "5", false, false);
    assert_eq!(
        lab.m
            .lane_target("L", "now", &json!({}), true)
            .await
            .unwrap_err(),
        "請寫明 run 或 Call 編號；你手上的是 Call 5"
    );
    lab.own("L", "old", "9", true, true);
    assert!(lab
        .m
        .lane_target("other", "now", &json!({"run_id":9}), true)
        .await
        .is_err());
    assert!(
        lab.m
            .lane_target("L", "now", &json!({"run_id":" 9 "}), true)
            .await
            .unwrap()
            .unwrap()
            .previous
    );
    assert!(!lab
        .m
        .record_turn_result("i9", "other", "now", json!({}))
        .await
        .unwrap());
}
#[tokio::test]
async fn a50_main_priority_ambiguity_and_read_only() {
    let lab = Lab::new().await;
    lab.own("main", "old", "20", true, false);
    lab.own("main", "now", "21", true, false);
    assert_eq!(
        lab.m.main_receipt(Some("now"), &json!({})).await.unwrap(),
        "Call result queued for scheduler run 21."
    );
    lab.own("main", "now", "22", true, false);
    lab.own("main", "now", "23", true, false);
    assert!(lab
        .m
        .main_receipt(Some("now"), &json!({}))
        .await
        .unwrap_err()
        .starts_with("請寫明"));
    lab.own("lane", "now", "35", true, false);
    lab.m
        .record_turn_result("i35", "lane", "now", json!({"first":true}))
        .await
        .unwrap();
    assert_eq!(
        lab.m
            .main_receipt(None, &json!({"run_id":"35"}))
            .await
            .unwrap(),
        "Call 35 回執已記錄，無須重送。\n{\"first\":true}"
    );
    lab.answer(200, json!({"data":{"state":"running","result":{}}}));
    assert_eq!(
        lab.m
            .main_receipt(None, &json!({"call_id":"22"}))
            .await
            .unwrap(),
        "Call 22 已有回執，無須重送。"
    );
    assert_eq!(lab.reports().await.len(), 1);
    assert_eq!(
        lab.m
            .main_receipt(None, &json!({"steps":0}))
            .await
            .unwrap_err(),
        "bad steps"
    );
    assert!(lab
        .port
        .requests
        .lock()
        .unwrap()
        .iter()
        .all(|r| r.0.starts_with("GET ")));
}

use super::lane::{Lane, Runtime};
#[derive(Default)]
struct Tape {
    writes: Mutex<Vec<(String, Value)>>,
    facts: Value,
}
impl Tape {
    fn of(&self, op: &str) -> Vec<Value> {
        self.writes
            .lock()
            .unwrap()
            .iter()
            .filter(|x| x.0 == op)
            .map(|x| x.1.clone())
            .collect()
    }
}
impl Runtime for Tape {
    fn write(&self, k: &str, v: &Value) {
        self.writes.lock().unwrap().push((k.into(), v.clone()))
    }
    fn lookup(&self, k: &str, v: &Value) -> Value {
        self.write(k, v);
        self.facts[k].clone()
    }
    fn send<'a>(
        &'a self,
        k: &'static str,
        v: Value,
    ) -> futures_util::future::BoxFuture<'a, Result<Value, String>> {
        self.write(k, &v);
        Box::pin(async move { Ok(self.facts[k].clone()) })
    }
}
fn lane_with(facts: Value) -> (Lane, Arc<Tape>) {
    let tape = Arc::new(Tape {
        facts,
        ..Default::default()
    });
    let l = Lane {
        io: tape.clone(),
        clock: Some(1796817600000),
        tok: json!({"evId":"e","lane":"L","runId":"turn","cls":"scheduled"}),
        lane: json!({"id":"L","thread":"t","kind":"reflex"}),
        events: vec![
            json!({"id":"e","class":"scheduled","obligations":[{"kind":"joey","level":"line","state":"open","id":"j"}]}),
        ],
        ..Default::default()
    };
    (l, tape)
}
#[tokio::test]
async fn a51_one_held_line_and_duplicate_counts_as_done() {
    let lab = Lab::new().await;
    let (mut l, t) = lane_with(json!({"push_joey":{"id":123}}));
    lab.own("L", "turn", "6910", true, false);
    let a = json!({"outcome":"normal","service":"  Foo  ","check":"A"});
    assert!(l
        .notify(&a, "okay\nlong", false, "normal")
        .await
        .unwrap()
        .starts_with("held for"));
    assert!(t.of("push_joey").is_empty());
    let r=l.receipt(&lab.m,&json!({"outcome":"failed","steps":[{"step":"A","done":true},{"step":"B","done":false}]})).await.unwrap();
    assert!(r.contains("The line you sent before: sent to Joey"));
    assert_eq!(
        t.of("push_joey")[0]["body"],
        "okay\n〔系統〕這一趟 2 步裡 1 步沒做：第 2 步「B」"
    );
    assert_eq!(l.flush_held().await, "");
    let (mut second, _) = lane_with(json!({}));
    second.tok["evId"] = json!("new");
    second.events[0]["id"] = json!("new");
    second.events.push(l.current().clone());
    assert!(second
        .notify(&a, "okay", false, "normal")
        .await
        .unwrap()
        .contains("同一則"));
    second.tok["runId"] = json!("other");
    second
        .receipt(
            &lab.m,
            &json!({"steps":[{"step":"回報 Joey 一行","done":false}]}),
        )
        .await
        .unwrap();
    assert_eq!(second.tok["stepList"][0]["done"], true);
}
#[tokio::test]
async fn a52_refusal_persists_and_late_receipt_does_not_close_current() {
    let lab = Lab::new().await;
    let (mut l, t) = lane_with(json!({"commitment_from_report":{"who":"a","text":"明天給你報告"}}));
    assert!(l
        .receipt(&lab.m, &json!({}))
        .await
        .unwrap()
        .starts_with("沒有記錄"));
    assert_eq!(l.tok["receiptRefused"]["missing_steps"], 1);
    let mut a =
        json!({"outcome":"ok","steps":[{"step":"A","done":true},{"step":"B","done":false}]});
    assert!(l.receipt(&lab.m, &a).await.unwrap().contains("第 2 步"));
    a["steps"][1]["done"] = json!(true);
    assert!(l.receipt(&lab.m, &a).await.unwrap().contains("稍早"));
    a["steps"][1]["done"] = json!(false);
    a["outcome"] = json!("failed");
    assert!(l.receipt(&lab.m, &a).await.unwrap().contains("still open"));
    lab.own("L", "old", "9", true, true);
    let old = l.tok.clone();
    a["run_id"] = json!(9);
    assert_eq!(
        l.receipt(&lab.m, &a).await.unwrap(),
        "Call result queued for scheduler run 9."
    );
    assert_eq!(old, l.tok);
    let (mut l, t) = lane_with(t.facts.clone());
    l.tok["cls"] = json!("peer");
    l.receipt(
        &lab.m,
        &json!({"happened":"來信","promised":"明天給你報告"}),
    )
    .await
    .unwrap();
    assert!(t.of("ledger").iter().any(|r| r["kind"] == "commitment"));
}
#[tokio::test]
async fn a53_guard_and_lane_endpoint() {
    let lab = Lab::new().await;
    lab.own("L", "turn", "6910", true, false);
    let (mut l, _) = lane_with(json!({}));
    let r = guard::lane_response(&lab.m, &mut l, &json!({"run_id":"6910","via":"api"})).await;
    assert!(s(&r["text"]).contains("receipt(run_id=6910, outcome, steps)"));
    assert_eq!(r["cli_blocked"], true);
    let guard = guard::Guard {
        port: None,
        bearer: None,
    };
    for (command, part) in [
        ("echo before && btcc-receipt complete 6910", "NOTHING"),
        ("cd / && sh -c 'btcc-receipt complete 6910'", "steps=[...]"),
        ("curl /api/scheduler/runs/6910/complete", "Nothing was sent"),
        ("btcc-receipt complete 6910 > out", "NOTHING"),
    ] {
        let r = guard
            .bash(command, || Ok(Default::default()))
            .await
            .unwrap()
            .unwrap();
        assert!(s(&r["hookSpecificOutput"]["permissionDecisionReason"]).contains(part));
    }
    assert!(guard
        .bash("btcc-receipt ack 6910", || Ok(Default::default()))
        .await
        .unwrap()
        .is_none());
    let store = lab.m.store.clone();
    let (watches, ended) = crate::watch::Watches::start(store.clone(), lab.dir.join("watch"))
        .await
        .unwrap();
    let conf = toml::from_str("listen='127.0.0.1:0'\nstate_dir='.'").unwrap();
    let node = crate::http::Node::start(conf, store, watches, ended)
        .await
        .unwrap();
    let port = crate::http::Port {
        node: Arc::new(node),
        agent: "a".into(),
        role: "tg",
    };
    let r = guard::endpoint(
        axum::extract::State(Arc::new(port)),
        Default::default(),
        Default::default(),
    )
    .await;
    assert_eq!(r.status(), 403);
    assert_eq!(
        axum::body::to_bytes(r.into_body(), 100).await.unwrap(),
        "{\"error\":\"lane token required\"}"
    );
}
#[tokio::test]
async fn a54_main_bash_gate() {
    let lab = Lab::new().await;
    lab.own("main", "turn", "31", false, false);
    let gate = |command: &str| {
        guard::main_gate(
            Some(&lab.m),
            &crate::agent::HookEvent {
                tool_name: Some("Bash".into()),
                tool_input: Some(json!({"command":command})),
                ..Default::default()
            },
        )
    };
    assert!(gate("cat <<'END'\nbtcc-receipt complete 6985\nEND").is_none());
    assert!(gate("echo btcc-receipt complete 99").is_none());
    let Some(crate::agent::Answer::Check(v)) = gate(
        "env X=1 timeout 5 python3 /bin/btcc-receipt complete --call-id=31 --note='all clear'",
    ) else {
        panic!()
    };
    assert_eq!(v["lg3_bash"]["summary"], "all clear");
    let (tx, rx) = tokio::sync::oneshot::channel();
    guard::submit(Some(lab.m.clone()), Some("turn".into()), v, tx);
    assert_eq!(
        rx.await.unwrap(),
        crate::agent::Answer::Check(json!({"deny":"Call result queued for Call 31."}))
    );
    let Some(crate::agent::Answer::Check(v)) =
        gate("cd . && sh -c 'btcc-receipt complete --call-id=31'")
    else {
        panic!()
    };
    assert_eq!(
        v["deny"],
        "請單獨執行 btcc-receipt complete，或使用 receipt 工具提交回執。"
    );
}
#[test]
fn a55_legacy_repair_and_cut_match() {
    let (mut l, t) = lane_with(
        json!({"indexed_receipt":{"text":"run -: done — summary\n步驟 1 步","refs":{"steps":[{"step":"X","done":true}]}}}),
    );
    l.events.clear();
    for (run, by, answer) in [
        (6804, "receipt", "complete run 6804: HTTP 422"),
        (6804, "already completed by x", ""),
        (7, "btcc-receipt", "ack run 7: HTTP 409 is completed"),
        (8, "main (btcc-receipt)", "complete run 8: HTTP 400"),
    ] {
        l.events.push(json!({"id":by,"obligations":[{"id":"o","kind":"receipt","by":by,"run_id":run,"state":"met","ref":answer}]}))
    }
    assert_eq!(l.restore_receipts(), 1);
    assert_eq!(l.restore_receipts(), 0);
    assert_eq!(t.of("event")[0]["obligations"][0]["state"], "merged");
    assert_eq!(l.events[0]["obligations"][0]["state"], "handed");
    l.events[0]["call_id"] = json!("c");
    l.events[0]["onsen_items"] = json!([{"onsen_item_id":"i"}]);
    let f = Fake::default();
    assert!(l.cut_receipt(&f, "i", "z").is_none());
    assert_eq!(
        l.cut_receipt(&f, "i", "c").unwrap()["body"]["text"],
        "summary"
    );
}

#[test]
fn a56_calendar_offsets_quotes_and_earliest() {
    let sent = deadline::parse("2026-12-09T03:00:00Z").unwrap();
    let mut timing = deadline::Timing::default();
    assert_eq!(
        timing.mail(
            &json!({"body":"by 14:30","sent_at":"2026-12-09T12:00:00+09:00"}),
            0
        )["read_by"],
        "2026-12-09T05:30:00.000Z"
    );
    for (field, expect) in [("06:00", "03:15"), ("03:01", "03:01")] {
        let v=timing.mail(&json!({"body":"within 1h, 今天 11:15 前先交草稿，20 分鐘內定稿","sent_at":iso(sent),"deadline":format!("2026-12-09T{field}:00Z")}),sent+3600000);
        assert_eq!(v["body_deadline"]["phrase"], "今天 11:15 前");
        assert_eq!(v["read_by"], format!("2026-12-09T{expect}:00.000Z"));
    }
    for phrase in [
        "> please reply within 2h",
        "我半小時後回覆",
        "I need to reply in 30 minutes",
        "昨天中午 12 點前的成交",
        "by 14:30 Mars/Olympus",
        "20 minutes ago",
        "會議下午 1 點開始",
        "by 25 pm",
        "by 12:00 UTC+25",
        "by 09:00",
        "<code>by noon</code>",
        "「前文\n20 分鐘內」",
        "On Tue, Iris wrote:\nwithin 1h",
    ] {
        assert_eq!(
            deadline::body_deadline(phrase, sent, "", ""),
            None,
            "{phrase}"
        );
    }
    for (phrase, minutes) in [
        ("半小時後要用", 30),
        ("中午 12 點前", 60),
        ("下午一點", 120),
        ("晚上十二點前", 780),
        ("請一個半小時內", 90),
        ("within an hour", 60),
        ("請二十五分鐘後給我", 25),
        ("I need it in half an hour", 30),
        ("by 14:30 PST", 1170),
        ("by 1 pm tomorrow", 1560),
        ("It's due within 5 minutes", 5),
    ] {
        assert_eq!(
            deadline::body_deadline(phrase, sent, "", "").unwrap_or_default()["at"],
            iso(sent + minutes * 60000),
            "{phrase}"
        );
    }
    let dst = deadline::parse("2026-03-08T06:00:00Z").unwrap();
    assert!(deadline::body_deadline("by 02:30 America/New_York", dst, "", "").is_none());
    assert_eq!(
        deadline::body_deadline("by 03:30 America/New_York", dst, "", "").unwrap()["at"],
        "2026-03-08T07:30:00.000Z"
    );
    let mut ev = json!({"source":"mesh","line":"mail","text":"within 1h","onsen_items":[{"kind":"mail","deadline":iso(sent+5000)},{"kind":"mail"}]});
    timing.prepare(&mut ev, sent);
    assert_eq!(ev["onsen_items"][1]["deadline"], iso(sent + 5000));
}
#[test]
fn a57_boot_rotation_threshold_and_one_budget_retry() {
    use rotate::Limits;
    let d = Limits::default();
    let (mut l, t) = lane_with(
        json!({"last_fresh":138489,"new_lane":{"id":"B","thread":"b","runs":0,"kind":"mail"},"thread_summary":"before","decision_run_text":"new decision"}),
    );
    l.lane["kind"] = json!("mail");
    l.lane["runs"] = json!(1);
    l.state = json!({"mail_lane":"L","lanes":{"L":l.lane,"other":{"kind":"reflex","runs":2}},"threads":{"t":{"fresh":1}}});
    l.rotate_boot(&d);
    assert_eq!(l.state["lanes"]["L"]["rotated"]["where"], "boot");
    assert_ne!(l.state["lanes"]["other"]["status"], "closed");
    assert_eq!(l.mail_lane(&d).unwrap()["id"], "B");
    assert_eq!(t.of("new_lane")[0]["prev_thread"], "t");
    l.state["mail_lane"] = json!("L");
    l.state["lanes"]["L"] = l.lane.clone();
    l.state["threads"]["t"]["fresh"] = json!(600000);
    assert_eq!(l.mail_lane(&d).unwrap()["id"], "B");
    assert!(s(&l.state["lanes"]["L"]["rotated"]["why"]).contains("600000"));
    let mut it = json!({"ev":{"id":"e","decided":true},"lane":"L","priority":1});
    l.tok["decision"] = json!({"decision":"changed","mail_id":1});
    assert!(l.mail_exit(
        &d,
        it.clone(),
        json!({"reason":"budget"}),
        &[json!({"name":"Read","result":"X"}), json!({"name":"Bash"})]
    ));
    assert_eq!(l.queue["e"]["ev"]["synthetic"], "new decision");
    assert!(s(&l.queue["e"]["summary"]).contains("1. Read → X\n2. Bash"));
    assert!(!l.mail_exit(&d, l.queue["e"].clone(), json!({"reason":"budget"}), &[]));
    it["ev"]["onsen_items"] = json!([{}]);
    assert!(!l.mail_exit(&d, it, json!({"reason":"budget"}), &[]));
}
