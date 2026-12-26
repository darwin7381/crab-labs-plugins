use super::*;
#[derive(Default)]
struct Fake {
    state: Mutex<V>,
    ops: Mutex<Vec<(String, V)>>,
}
impl Links for Fake {
    fn now(&self) -> i64 {
        1796785200000
    }
    fn local(&self, op: &str, args: V) -> V {
        let mut st = self.state.lock().unwrap();
        self.ops.lock().unwrap().push((op.into(), args.clone()));
        match op {
            "event" => st["events"][text(&args)].clone(),
            "events.note" => {
                let id = text(&args[0]);
                st["events"][&id] = mix(st["events"][&id].clone(), args[1].clone());
                V::Null
            }
            "events.add" => {
                push(
                    &mut st["events"][text(&args[0])]["obligations"],
                    args[1].clone(),
                );
                V::Null
            }
            "events.handOver" => json!({"id":args[1]["handoff"]}),
            "main.enqueue" => {
                st["itemSeq"] = json!(num(&st["itemSeq"]) + 1);
                st["messages"] = json!([{"id":"did","event":args[2]["event"],"n":st["itemSeq"]}]);
                json!("did")
            }
            "events.request" => json!({"ok":true,"ob":{"id":"ob"}}),
            _ => st[op].clone(),
        }
    }
    fn call<'a>(&'a self, op: &'a str, args: V) -> BoxFuture<'a, V> {
        Box::pin(async move { self.local(op, args) })
    }
}
impl Fake {
    fn got(&self, name: &str) -> Vec<V> {
        self.ops
            .lock()
            .unwrap()
            .iter()
            .filter(|(n, _)| n == name)
            .map(|(_, v)| v.clone())
            .collect()
    }
}
fn fixture() -> (Agent, Arc<Fake>, V, V) {
    let fake = Arc::new(Fake::default());
    *fake.state.lock().unwrap() = json!({"events":{"e":{"id":"e","class":"scheduled"}}});
    let conf: AgentConf = serde_json::from_value(json!({"name":"iris","inbox_port":2345})).unwrap();
    let agent = Agent::new(
        &conf,
        None,
        Store::open(std::path::Path::new(":memory:")).unwrap(),
        fake.clone(),
    );
    (
        agent,
        fake,
        json!({"evId":"e","runId":"r","cls":"scheduled","trigger":"scheduled","lane":"iris.mail.1"}),
        json!({"id":"iris.mail.1","thread":"th","kind":"mail"}),
    )
}
#[tokio::test]
async fn held_line_is_consumed_once_and_pending_is_an_answer() {
    let (agent, f, mut tok, lane) = fixture();
    f.state.lock().unwrap()["pushJoey"] = json!({"spooled":"s","said":"queued"});
    let mut r = Run {
        agent: &agent,
        tok: &mut tok,
        lane: &lane,
        bound: &[],
    };
    let x = "first\nsecond";
    let rendered = r.render_line(&agent.event(&json!("e")), false, &V::Null, x, "normal");
    assert_eq!(
        rendered,
        json!({"tier":"push","rule":"profile.default+one-line","body":"first"})
    );
    r.tok["heldLine"] = json!({"evId":"e","obId":"o","toJoey":x,"text":x,"r":rendered});
    r.tok["blocked"] = json!([{"target":"old","cleared":"t"},{"target":"new"}]);
    r.tok["stepList"] = json!([{"step":"send","done":false}]);
    assert_eq!(r.flush_held().await, "The line you sent before: queued");
    assert_eq!(r.flush_held().await, "");
    assert_eq!(f.got("pushJoey")[0][1],"first\n〔系統〕這一趟 1 次寫入或指令被擋：new\n〔系統〕這一趟 1 步裡 1 步沒做：第 1 步「send」");
    assert!(s(&f.got("ledger")[0]["text"]).contains(x));
    assert_eq!(f.got("events.result")[0][3]["ref"], "spool:s");
}
#[test]
fn projections_keep_lane_guard_and_distinguish_decisions() {
    let p = peer::project(
        &json!({"lane":"l","line":"page","turn_id":"x".repeat(130),"touches":[1,2,3,4,5,6],"if_no_newer_from":"seen","reply_to":"18","refs":{"conversation":"abc"},"because":"a","no_reply":true}),
    );
    assert_eq!(
        p["extra"],
        json!({"lane":"l","turn_id":"x".repeat(120),"mail_conversation":"abc"})
    );
    assert_eq!(p["send"]["touches"], json!(["1", "2", "3", "4", "5"]));
    assert_eq!(p["send"]["if_no_newer_from"], "seen");
    assert_eq!(
        peer::project(&json!({"no_reply":true,"reply_to":"item-a-v2-abc"}))["extra"]["quote"],
        "item-a-v2-abc"
    );
}
#[tokio::test]
async fn mail_default_and_guarded_refusal() {
    let (agent, f, mut tok, lane) = fixture();
    let mut r = Run {
        agent: &agent,
        tok: &mut tok,
        lane: &lane,
        bound: &[],
    };
    assert!(r
        .reply_agent(&json!({"to":"foo","text":"x"}))
        .await
        .unwrap()
        .contains("信要填 ask"));
    f.state.lock().unwrap()["sendToAgent"] = json!({"delivered":false,"text":"fresh updates"});
    assert_eq!(r.reply_agent(&json!({"line":"call","to":"Foo","text":"x","because":"urgent","if_no_newer_from":"seen"})).await.unwrap(),"fresh updates");
    assert_eq!(f.got("sendToAgent")[0]["text"], "因為：urgent\nx");
    assert_eq!(f.got("events.result")[0][2], false);
    assert!(f.got("thread.advance").is_empty());
}

#[test]
fn earliest_deadline_uses_sender_time_even_after_a_delayed_open() {
    let (agent, _, _, _) = fixture();
    let sent = date("2026-12-09T03:00:00Z").unwrap();
    let mut mail = json!({"sent_at":iso(sent),"body":"within 1h, 今天 11:15 前先交草稿，20 分鐘內定稿","deadline":"2026-12-09T06:00:00Z"});
    let t = agent.timing(&mail, sent + 3600000);
    assert_eq!(t["read_by"], "2026-12-09T03:15:00.000Z");
    assert_eq!(t["body_deadline"]["phrase"], "今天 11:15 前");
    mail["deadline"] = json!(0.1);
    assert_eq!(agent.timing(&mail, sent)["deadline"], 0.1);
    assert_eq!(agent.deadlines.lock().unwrap().len(), 1);
    for (x, mins) in [
        ("半小時後要用", 30),
        ("by noon", 60),
        ("we need this within one hour", 60),
        ("下午 1 點 15 分前", 135),
        ("晚上十二點前", 780),
        ("請 一個半小時內", 90),
        ("within 45 minutes", 45),
    ] {
        assert_eq!(
            timing::parse(x, sent, "", "Asia/Taipei")["at"],
            iso(sent + mins * 60000),
            "{x}"
        )
    }
    for x in [
        "我半小時後回覆",
        "昨天中午 12 點前的成交",
        "by 12:00 Mars/Olympus",
        "by 25 pm",
        "‘by 14:30’",
        "「他說『by 12:00』」",
        "<code>within 1h</code>",
        "> by 14:30\nOriginal Message\nby 14:30",
    ] {
        assert!(timing::parse(x, sent, "", "Asia/Taipei").is_null(), "{x}")
    }
    let spring = date("2026-03-08T06:00:00Z").unwrap();
    assert_eq!(
        timing::parse("by 03:30 America/New_York", spring, "", "Asia/Taipei")["at"],
        "2026-03-08T07:30:00.000Z"
    );
    assert!(timing::parse("by 02:30 America/New_York", spring, "", "Asia/Taipei").is_null());
}

struct Loopback {
    dir: std::path::PathBuf,
    calls: Arc<Mutex<Vec<V>>>,
    task: tokio::task::JoinHandle<()>,
}
impl Drop for Loopback {
    fn drop(&mut self) {
        self.task.abort();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}
async fn server(a: &mut Agent, replies: Vec<(u16, V)>) -> Loopback {
    use axum::{body::to_bytes, extract::Request};
    let dir = std::env::temp_dir().join(format!("onwtest-n3-{}", crate::onsen::uuid()));
    std::fs::create_dir(&dir).unwrap();
    std::fs::write(dir.join("fake"), crate::onsen::uuid()).unwrap();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let net =
        crate::onsen::Net::new(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
    a.member = Some(Member::new(
        "iris",
        "test".into(),
        net,
        dir.join("fake"),
        a.store.clone(),
        dir.join("rejected"),
    ));
    let calls = Arc::new(Mutex::new(vec![]));
    let log = calls.clone();
    let replies = Arc::new(Mutex::new(std::collections::VecDeque::from(replies)));
    let router = Router::new().fallback(move |req: Request| {
        let replies = replies.clone();
        let log = log.clone();
        async move {
            let (parts, b) = req.into_parts();
            let body: V =
                serde_json::from_slice(&to_bytes(b, 1024 * 1024).await.unwrap()).unwrap_or(V::Null);
            log.lock().unwrap().push(json!([
                parts.method.as_str(),
                parts.uri.to_string(),
                body,
                parts.headers.contains_key("idempotency-key")
            ]));
            let (status, j) = replies
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or((500, V::Null));
            (StatusCode::from_u16(status).unwrap(), Json(j))
        }
    });
    let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    Loopback { dir, calls, task }
}
#[tokio::test]
async fn no_read_on_guarded_missing_sender_or_newer_from() {
    let (mut a, f, _, _) = fixture();
    let net=server(&mut a,vec![(404,V::Null),(200,json!({"data":{"from":"bob"}})),(409,json!({"detail":{"code":"newer_from","newer_from":[{"id":1,"at":"now","preview":"a"}]}}))]).await;
    let b = json!({"name":"mailbox_reply","args":{"id":9,"body":"x","if_no_newer_from":"cm3"},"lane":"iris.mail.1","before":8});
    assert_eq!(
        a.mail_tool(&b).await["text"],
        "查不到原信的寄件人，沒有寄出。"
    );
    assert_eq!(net.calls.lock().unwrap().len(), 1);
    assert!(s(&a.mail_tool(&b).await["text"]).starts_with("沒有寄出。\n對方有更新的訊息"));
    let requests = net.calls.lock().unwrap();
    assert_eq!(requests.len(), 3);
    assert_eq!(requests[2][1], "/mail/9/reply/guarded");
    assert_eq!(requests[2][2]["sender_session"], "iris.mail.1");
    assert_eq!(
        f.got("peerDeliveries.options")[0],
        json!(["iris.mail.1", "bob", "cm3", 8])
    );
}
#[tokio::test]
async fn list_is_not_an_open_and_same_matter_blocks_check() {
    let (mut agent, f, mut tok, lane) = fixture();
    let net=server(&mut agent,vec![(200,json!({"mail":[]})),(200,json!({"id":7,"from":"bob","title":"【特急】","body":"within 1h","waited":"5m","peer_message_id":"cm3"})),(200,json!({"was":"unread"}))]).await;
    let mut r = Run {
        agent: &agent,
        tok: &mut tok,
        lane: &lane,
        bound: &[],
    };
    assert_eq!(
        r.mailbox("mailbox_list", &json!({})).await.unwrap(),
        "信箱是空的。"
    );
    assert!(f.got("events.add").is_empty());
    assert!(r
        .mailbox("mailbox_open", &json!({"id":7}))
        .await
        .unwrap()
        .contains("車道讀過"));
    assert_eq!(r.tok["mailSeen"]["7"]["express"], true);
    assert_eq!(
        f.got("events.add")[0][1],
        json!({"kind":"joey","level":"line"})
    );
    assert_eq!(
        net.calls.lock().unwrap()[1][1],
        "/mail/7?by=lane&lane=iris.mail.1"
    );
    f.state.lock().unwrap()["mainSameMatterGate"] = json!("busy");
    assert_eq!(
        r.mailbox("mailbox_check", &json!({"id":7})).await.unwrap(),
        "busy"
    );
    assert_eq!(net.calls.lock().unwrap().len(), 2);
    f.state.lock().unwrap()["mainSameMatterGate"] = V::Null;
    assert!(r
        .mailbox("mailbox_check", &json!({"id":7}))
        .await
        .unwrap()
        .contains("它還沒打開過"));
    assert_eq!(f.got("mailChecked")[0], json!([7, "iris.mail.1"]));
}
#[tokio::test]
async fn extra_call_preserves_conversation_even_if_it_fails() {
    let (mut agent, f, mut tok, lane) = fixture();
    let net = server(
        &mut agent,
        vec![
            (
                200,
                json!({"data":{"from":"bob","conversation_id":"mail-22"}}),
            ),
            (200, json!({"id":99,"stored":true})),
            (200, json!({})),
        ],
    )
    .await;
    tok["decision"] =
        json!({"mail_id":18,"from":"bob","delivery":{"line":"call","because":"timing"}});
    let mut r = Run {
        agent: &agent,
        tok: &mut tok,
        lane: &lane,
        bound: &[],
    };
    let out = r
        .mailbox("mailbox_reply", &json!({"id":18,"body":"能否確認？"}))
        .await
        .unwrap();
    assert!(out.ends_with("呼叫未確認送達，回信已寄出，不要重寄。"));
    let p = &f.got("sendToAgent")[0];
    assert_eq!(p["extra"]["mail_conversation"], "mail-22");
    assert!(p["extra"]["quote"].is_null());
    assert_eq!(p["no_reply"], false);
    assert_eq!(net.calls.lock().unwrap().len(), 3);
    assert!(!mailbox::asks("「能否確認？」不用回信。"));
}
#[tokio::test]
async fn paired_mail_and_feed_wire() {
    let (mut a, _, _, _) = fixture();
    let net = server(
        &mut a,
        vec![
            (200, json!({"id":12,"stored":true})),
            (200, json!({"id":13})),
        ],
    )
    .await;
    let mail=a.inbox_send(&json!({"line":"mail","to":"bob","title":"title","text":"body","ask":"ask","reply_to":11})).await;
    assert_eq!(mail["delivered"], true);
    let feed = a
        .inbox_send(&json!({"line":"feed","title":"title","text":"abc","touches":[1,2,3,4,5,6]}))
        .await;
    assert_eq!(feed["msgId"], 13);
    let calls = net.calls.lock().unwrap();
    assert_eq!(calls[0][1], "/mail/send");
    assert_eq!(calls[0][2]["refs"]["conversation"], "mesh-11");
    assert_eq!(calls[1][1], "/feed/posts");
    assert_eq!(list(&calls[1][2]["touches"]).len(), 5);
}

#[test]
fn attention_limits_and_observation() {
    let (agent, f, mut tok, lane) = fixture();
    let t = agent.now();
    let args = json!({"urgency":"can_wait"});
    let p = agent
        .plan(&args, &json!({"kind":"scheduled","line":"call"}))
        .unwrap();
    assert!(attention::wait_for_stop(&p, t + 899999));
    assert!(!attention::wait_for_stop(&p, t + 900000));
    assert_eq!(agent.handoff_due(&p), t + 600000);
    let p = agent
        .plan(&args, &json!({"kind":"mail","deadlines":[iso(t+3600000)]}))
        .unwrap();
    assert_eq!(p["urgency"], "now");
    assert_eq!(attention::counts(&[t - 600000, t, t + 1], t).1, 1);
    f.state.lock().unwrap()["wakeState"] = json!({"member":"idle"});
    let r = Run {
        agent: &agent,
        tok: &mut tok,
        lane: &lane,
        bound: &[],
    };
    r.as_wake(
        json!({"kind":"handoff","rule":"handoff_main","urgency":"ordered"}),
        |frame| {
            r.hand_to_main(
                frame,
                &"字".repeat(5000),
                "ho-1",
                &json!({"appendix":"appendix"}),
            )
        },
    );
    assert_eq!(f.got("wakeTap")[0][1]["decided_by"], "new");
    assert_eq!(f.got("wakeTap")[0][1]["did"], "did");
    let msg = f.got("main.enqueue");
    let sent = s(&msg[0][1]["params"]["content"]);
    assert!(sent.contains("appendix\n（這件事交給你了"));
    assert!(sent.contains("…（全文：message(\"ho-1\")）"));
    assert!(units(s(&f.got("ledger")[0]["text"])) > 5000);
}
#[test]
fn reassignment_and_pending_correction_have_one_original() {
    let (agent, f, mut tok, lane) = fixture();
    {
        let mut st = f.state.lock().unwrap();
        st["events"]["e"]["onsen_items"] = json!([{"kind":"call","onsen_item_id":"i"}]);
        st["claims.owns"] = json!(true);
        st["claims.report"] = json!(1);
        st["itemWriter.available"] = json!(true);
    }
    let r = Run {
        agent: &agent,
        tok: &mut tok,
        lane: &lane,
        bound: &[],
    };
    r.as_wake(json!({"kind":"handoff"}), |frame| {
        r.hand_to_main(frame, "take over", "h", &json!({"request":true}));
        assert!(frame.reassigned);
        assert!(f.got("main.enqueue").is_empty());
        assert!(s(&f.got("claims.report")[0][2]["note"]).contains("由你回報 Joey 一次"));
        assert_eq!(
            r.add_to_main(
                frame,
                &json!({"id":"h"}),
                "new",
                &V::Null,
                &json!({"urgency":"now"})
            )
            .unwrap(),
            "h"
        );
        let write = frame.write.as_ref().unwrap();
        assert!(s(&write["key"]).starts_with("handoff-correction:h:"));
        assert_eq!(write["item"]["refs"][0]["value"], "i");
        assert_eq!(f.got("events.push")[0][2]["key"], write["key"]);
        assert_eq!(
            f.got("main.enqueue")[0][2]["fields"]["pending_correction"],
            true
        )
    });
}
#[tokio::test]
async fn interim_is_silent_and_the_answer_is_mains() {
    let (agent, f, mut tok, lane) = fixture();
    {
        let mut st = f.state.lock().unwrap();
        st["events"]["e"]["obligations"] =
            json!([{"kind":"peer","state":"handed","level":"answer","to":"bob","id":"p"}]);
        st["thread"] = json!({"id":"th"});
        st["sendToAgent"] = json!({"delivered":true,"msgId":1});
    }
    let bound = [json!({"id":"e","btcc_msg_id":"5","text":"help"})];
    let r = Run {
        agent: &agent,
        tok: &mut tok,
        lane: &lane,
        bound: &bound,
    };
    assert!(r.interim("h", None).await.is_some());
    let sent = &f.got("sendToAgent")[0];
    assert_eq!(sent["no_reply"], true);
    assert_eq!(sent["extra"]["urgency"], "silent");
    assert_eq!(f.got("events.set")[0][2]["owner"], "main");
    f.state.lock().unwrap()["thread"]["hops"] = json!(6);
    assert!(r.interim("h", None).await.is_none());
    assert_eq!(f.got("stopThread").len(), 1);
    assert_eq!(f.got("sendToAgent").len(), 1);
}

#[tokio::test]
async fn cards_keep_read_deadline_and_park_without_offering() {
    let (mut agent, f, mut tok, lane) = fixture();
    let net = server(
        &mut agent,
        vec![(
            200,
            json!({"id":7,"no_reply":false,"deadline":iso(1796785200000i64+7200000)}),
        )],
    )
    .await;
    tok["mailSeen"]["7"] = json!({"from":"bob","read_by":iso(agent.now()+7200000)});
    let mut r = Run {
        agent: &agent,
        tok: &mut tok,
        lane: &lane,
        bound: &[],
    };
    let out = r
        .card(
            "mailbox_card",
            &json!({"id":7,"card":{"decide":"pick","recommend":"yes","no_reply":true}}),
        )
        .await
        .unwrap();
    assert!(out.contains("It can wait"));
    assert_eq!(r.tok["parked"], true);
    assert_eq!(r.tok["cards"][0]["from"], "bob");
    assert_eq!(f.got("events.handOver")[0][1]["defer"], true);
    assert!(f.got("main.enqueue").is_empty());
    let req = &net.calls.lock().unwrap()[0];
    assert_eq!(req[2]["card"]["deadline"], iso(agent.now() + 7200000));
    assert_eq!(req[2]["card"]["then"], "不用回信。");
    assert!(req[2]["card"].get("no_reply").is_none());
}
#[tokio::test]
async fn urgent_card_wakes_with_blockers_and_critical_lane_item_is_immediate() {
    let (mut agent, f, mut tok, lane) = fixture();
    let net = server(
        &mut agent,
        vec![
            (200, json!({"id":3,"no_reply":false})),
            (200, json!({"id":4})),
            (200, json!({"id":5})),
        ],
    )
    .await;
    tok["blocked"] = json!([{"target":"write"}]);
    let mut r = Run {
        agent: &agent,
        tok: &mut tok,
        lane: &lane,
        bound: &[],
    };
    let a = json!({"id":3,"card":{"decide":"pick","recommend":"yes","deadline":"2026-12-11T00:00:00Z"},"urgent_because":"  needs   answer "});
    r.card("mailbox_card", &a).await.unwrap();
    let carry = &f.got("main.enqueue")[0][1]["params"]["content"];
    assert!(s(carry).contains("needs answer"));
    assert!(s(carry).ends_with("被擋：write"));
    assert_eq!(r.tok["cards"][0]["handed"], true);
    let a = json!({"title":"question","card":{"decide":"pick","recommend":"y"}});
    r.card("decide_later", &a).await.unwrap();
    assert_eq!(f.got("main.enqueue").len(), 1);
    assert_eq!(r.tok["handedOver"], true);
    assert_eq!(
        f.got("events.handOver")[1][1]["answer_due"],
        agent.now() + 3600000
    );
    f.state.lock().unwrap()["events"]["e"]["class"] = json!("critical");
    r.card("decide_later", &a).await.unwrap();
    assert_eq!(f.got("main.enqueue").len(), 2);
    assert_eq!(net.calls.lock().unwrap()[2][1], "/mail/lane-item?by=lane");
    assert_eq!(
        agent.event(&json!("e"))["waits"][2]["urgent_by"],
        "critical"
    );
}
#[tokio::test]
async fn fork_refusal_and_decision_handback_with_call() {
    let (agent, f, mut tok, mut lane) = fixture();
    lane["kind"] = json!("fork");
    let mut r = Run {
        agent: &agent,
        tok: &mut tok,
        lane: &lane,
        bound: &[],
    };
    let a = json!({"text":"help"});
    assert!(r
        .handoff_main(&a)
        .await
        .unwrap()
        .starts_with("refused: a fork"));
    assert!(f.got("main.enqueue").is_empty());
    r.tok["decision"] =
        json!({"mail_id":5,"decision":"changed","note":"wait","card":{"decide":"pick"}});
    r.tok["calls"] = json!([{"name":"Bash","input":{"command":"echo hello"}}]);
    f.state.lock().unwrap()["events"]["e"]["call_id"] = json!("1");
    assert!(r.handoff_main(&a).await.unwrap().contains("不要帶 run_id"));
    let enq = f.got("main.enqueue");
    let body = s(&enq[0][1]["params"]["content"]);
    assert!(
        body.contains("帳本暫時無法讀取")
            && body.contains("echo hello")
            && body.contains("改成：wait")
    );
    assert!(r
        .card("decide_later", &a)
        .await
        .unwrap()
        .contains("one round trip"));
}
