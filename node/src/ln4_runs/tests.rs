use super::*;
use std::fs;

pub(super) struct Temp(pub(super) PathBuf);
impl Temp {
    pub(super) fn new() -> Self {
        let p = std::env::temp_dir().join(format!("onwtest-n4-{}", crate::onsen::uuid()));
        fs::create_dir_all(&p).unwrap();
        Self(p)
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[derive(Default)]
pub(super) struct Fake {
    now: i64,
    run: Option<String>,
    stale: bool,
    claims: HashMap<String, settle::Claim>,
    filed: HashSet<String>,
    calls: HashMap<String, Value>,
    events: Vec<Value>,
    rows: Vec<(&'static str, Value)>,
    queue: Vec<Item>,
}
impl Fake {
    fn record(&mut self, k: &'static str, v: Value) {
        self.rows.push((k, v))
    }
    pub(super) fn of(&self, k: &str) -> Vec<&Value> {
        self.rows
            .iter()
            .filter(|(n, _)| *n == k)
            .map(|(_, v)| v)
            .collect()
    }
    fn names(&self) -> Vec<&str> {
        self.rows.iter().map(|(n, _)| *n).collect()
    }
}
impl Journal for Fake {
    fn now(&self) -> i64 {
        self.now
    }
    fn save(&mut self, s: &State) {
        self.record("save", json!(s.followups))
    }
    fn ledger(&mut self, r: Value) {
        self.record("ledger", r)
    }
    fn audit(&mut self, r: Value) {
        self.record("audit", r)
    }
    fn logos(&mut self, n: &str, r: Value) {
        self.record("logos", json!([n, r]))
    }
    fn event(&self, id: &str) -> Option<Value> {
        self.events.iter().find(|r| r["id"] == id).cloned()
    }
    fn note(&mut self, id: &str, patch: Value) {
        if let Some(e) = self.events.iter_mut().find(|r| r["id"] == id) {
            e.as_object_mut()
                .unwrap()
                .extend(patch.as_object().unwrap().clone())
        }
        self.record("note", patch)
    }
    fn open_text(&self, _: &str) -> String {
        "still open".into()
    }
}
impl receipt::ReceiptIo for Fake {
    fn queued_check(&self, f: &Value) -> Option<Item> {
        self.queue
            .iter()
            .find(|it| it.ev["followup"] == f["id"])
            .cloned()
    }
    fn drop_check(&mut self, it: Item, why: &str) {
        self.queue.retain(|i| i.id() != it.id());
        self.record("drop", json!(why))
    }
    fn withdraw_check(&mut self, f: &Value) {
        self.record("withdraw", f.clone())
    }
    fn chain_ended(&mut self, _: &Lane, _: &mut Value, why: &str, n: i64) {
        self.record("chain", json!([why, n]))
    }
    fn promise(&mut self, id: &str, data: Value) {
        self.record("promise", json!([id, data]))
    }
    async fn flush_held(&mut self, _: &Lane, t: &mut Value) -> String {
        assert_eq!(t["stepList"][2]["done"], false);
        self.record("flush", t["heldLine"].take());
        "The line you sent before: sent".into()
    }
}

#[tokio::test]
async fn receipt_cancels_before_withdraw_and_flushes_after_commitment() {
    use receipt::*;
    let mut io = Fake::default();
    io.queue.push(Item {
        ev: json!({"id":"q","followup":"f"}),
        ..Default::default()
    });
    let mut s = State::default();
    s.threads
        .insert("t".into(), json!({"peer":"eve","fu_fp":"done|ok #"}));
    s.followups = vec![
        json!({"id":"f","thread":"t","run":"r","chain":7,"onsen":"submitted","state":"sent"}),
        json!({"thread":"t","run":"r","state":"pending"}),
        json!({"thread":"t","run":"other","state":"pending"}),
    ];
    let lane = Lane {
        id: "worker".into(),
        thread: "t".into(),
        ..Default::default()
    };
    let steps = json!([{"done":true},{"done":true},{"done":false,"step":"寫信"}]);
    let mut tok = json!({"runId":"r","evId":"e","cls":"test","followup":true,"stepList":steps,"heldLine":"held"});
    let args = json!({"did":"OK 12:34:56","summary":"<a> test </a>","promised":"明天回來"});
    let reply = finish(
        &mut io,
        &mut s,
        &lane,
        &mut tok,
        Accepted {
            args: &args,
            outcome: "done",
            run_id: "17",
            scheduled: true,
            report: Some(&args),
            summary: "test",
            steps: steps.as_array().map(Vec::as_slice),
            not_done: "第 3 步「寫信」",
            blocked: None,
            sender: "bob",
        },
    )
    .await;
    assert!(reply.starts_with("Call result queued for scheduler run 17.; the follow-up"));
    assert!(reply.ends_with("The line you sent before: sent"));
    assert_eq!(
        io.names(),
        [
            "save", "drop", "withdraw", "chain", "save", "note", "ledger", "promise", "ledger",
            "flush"
        ]
    );
    assert_eq!(io.of("save")[0][1]["ended"], "no-change");
    assert_eq!(io.of("save")[0][2]["state"], "pending");
    assert_eq!(io.of("chain")[0], &json!(["no-change", 6]));
    assert_eq!(
        io.of("ledger")[0]["text"],
        "run 17: done — test\n步驟 3 步，沒做：第 3 步「寫信」"
    );
    assert_eq!(io.of("ledger")[1]["refs"]["who"], "eve");
    assert_eq!(tok["unchanged"], true);
    assert!(io.queue.is_empty());
}
#[test]
fn receipt_similarity_and_priority() {
    use receipt::*;
    assert_eq!(
        fingerprint(
            " OK ",
            &json!({"did":" ","summary":"2026-02-09 9:01 ev-AB mesh1a FUa2 runner run-10g"})
        ),
        "ok|# # # # # runner run-10g"
    );
    assert!(!same_outcome("a|", "a|"));
    assert!(!same_outcome("a|x", "a|y"));
    assert!(!same_outcome("b|x", "a|x"));
    assert!(same_outcome("a|hello|🙂", "a|hello|🙂"));
    assert!(same_outcome(
        "a|abcdefghijklmnopqr",
        "a|abcdefghijklmnopqrstu"
    ));
    assert!(!same_outcome(
        "a|abcdefghijklmnopq",
        "a|abcdefghijklmnopqrstu"
    ));
}

impl tasks::TaskIo for Fake {
    fn allocate(&mut self, s: &mut State, kind: &str, opts: Value) -> Option<String> {
        let n = s.lanes.iter().filter(|l| l.kind == kind).count() as u64 + 1;
        let id = format!("test.{kind}.{n}");
        let thread = opts["thread"]
            .as_str()
            .map(str::to_string)
            .unwrap_or_else(|| format!("t-{}", s.lanes.len()));
        s.threads
            .entry(thread.clone())
            .or_insert(json!({"id":thread,"lane":id}));
        s.lanes.push(Lane {
            id: id.clone(),
            n,
            kind: kind.to_string(),
            thread,
            title: opts["title"].as_str().map(str::to_string),
            topic: opts["topic"].as_u64(),
            topic_name: opts["topic_name"].as_str().map(str::to_string),
            fork_from: opts["fork_from"].as_str().map(str::to_string),
            ..Default::default()
        });
        Some(id)
    }
    fn enqueue(&mut self, ev: &Value, lane: &str, p: u8) {
        self.record("enqueue", json!([ev, lane, p]))
    }
    fn route(&mut self, row: Value, _: Option<&Value>) {
        self.record("route", row)
    }
    fn hand_to_main(&mut self, wake: Value, event: &str, why: &str, options: Value) {
        self.record("hand", json!([wake, event, why, options]))
    }
    fn proposals(&self) -> Vec<Value> {
        self.events.clone()
    }
    fn terminate(&mut self, lane: &str, run: Option<&str>) {
        self.record("term", json!([lane, run]))
    }
}
#[test]
fn fork_requires_registration_and_keeps_source() {
    let (mut io, mut s) = (Fake::default(), State::default());
    assert_eq!(
        tasks::fork(&mut io, &mut s, "x", None).unwrap(),
        "fork needs a task and a registered main"
    );
    tasks::fork(&mut io, &mut s, " 查帳 ", Some("S")).unwrap();
    assert_eq!(s.lanes[0].fork_from.as_deref(), Some("S"));
    let e = io.of("enqueue")[0];
    assert_eq!(e[2], 3);
    assert!(field(&e[0], "synthetic").contains("查帳"));
    assert_eq!(io.of("route")[0]["note"], "fork of S")
}
#[test]
fn first_parts_ordered_synthesis_and_handoff_on_own_event() {
    use tasks::*;
    let (mut io, mut s) = (Fake::default(), State::default());
    fan_out(
        &mut io,
        &mut s,
        &json!({"tasks":["A"," ","B","C"],"conclusion":" yes "}),
    )
    .unwrap();
    let id = s.fanouts.keys().next().unwrap().clone();
    assert!(report_result(&mut io, &mut s, None, "x", "")
        .unwrap()
        .starts_with("refused"));
    assert_eq!(
        report_result(&mut io, &mut s, Some(&id), "x", " "),
        Err("empty text")
    );
    for (i, t) in [(3, "C1"), (3, "C2"), (2, "B1"), (1, "A1")] {
        report_result(&mut io, &mut s, Some(&id), &format!("test.reflex.{i}"), t).unwrap();
    }
    assert_eq!(io.of("enqueue").len(), 4);
    let syn = io.of("enqueue")[3][0].clone();
    assert!(field(&syn, "synthetic")
        .ends_with("## 第 1 塊：A\nA1\n\n## 第 2 塊：B\nB1\n\n## 第 3 塊：C\nC1"));
    let lane = s.lanes[3].clone();
    deliver_synthesis(
        &mut io,
        &mut s,
        &lane,
        field(&syn, "id"),
        Some(&id),
        "mock-backup",
    )
    .unwrap();
    assert!(s.fanouts[&id]["done"].is_string());
    let row = io.of("hand")[0];
    assert_eq!(row[0]["urgency"], "ordered");
    assert_eq!(row[1], syn["id"]);
    assert_eq!(row[3]["meta"]["kind"], "synthesis");
    assert!(field(&row[3], "content").contains("mock-backup"));
    assert_eq!(io.of("hand").len(), 1)
}
#[test]
fn eighth_part_is_required() {
    let (mut io, mut s) = (Fake::default(), State::default());
    tasks::fan_out(
        &mut io,
        &mut s,
        &json!({"tasks":[1,2,3,4,5,6,7,8,9],"conclusion":"go"}),
    );
    let id = s.fanouts.keys().next().unwrap().clone();
    for i in 1..=7 {
        tasks::fanout_result(&mut io, &mut s, &id, &format!("test.reflex.{i}"), "ok")
    }
    assert_eq!(io.of("enqueue").len(), 8);
    assert!(s.fanouts[&id]["synthesis"].is_null())
}
#[test]
fn curator_only_decides_given_open_proposals_and_returns_once() {
    use tasks::*;
    let (mut io, mut s) = (Fake::default(), State::default());
    let dir = Temp::new();
    let marker = dir.0.join("run/memory-writer");
    io.events
        .push(json!({"id":"e","proposals":[{"id":"P1","joey":true},{"id":"P2"}]}));
    curate_memory(&mut io, &mut s, &dir.0, &dir.0, "").unwrap();
    let l = s.lanes[0].clone();
    assert_eq!(fs::read_to_string(&marker).unwrap(), l.id);
    assert!(curate_memory(&mut io, &mut s, &dir.0, &dir.0, "")
        .unwrap()
        .contains("already holds"));
    io.events[0]["proposals"][1]["decision"] = json!("veto");
    io.events[0]["proposals"]
        .as_array_mut()
        .unwrap()
        .push(json!({"id":"P3"}));
    curator_done(&mut io, &mut s, &dir.0, &l, " done ");
    curator_done(&mut io, &mut s, &dir.0, &l, "stale");
    assert_eq!(io.of("audit").len(), 2);
    let p = &io.events[0]["proposals"];
    assert_eq!(p[0]["decision"], "curated");
    assert_eq!(p[1]["decision"], "veto");
    assert!(p[2]["decision"].is_null());
    assert_eq!(io.of("ledger").last().unwrap()["kind"], "memory_decision");
    assert!(!marker.exists());
    curate_memory(&mut io, &mut s, &dir.0, &dir.0, "").unwrap();
    curate_stop(&mut io, &mut s, &dir.0);
    assert!(!marker.exists());
    assert_eq!(io.names().last(), Some(&"term"));
    assert!(io.events[0]["proposals"][2]["decision"].is_null());
}

async fn server(
    dir: &Temp,
    router: axum::Router,
) -> (
    std::sync::Arc<crate::onsen::Member>,
    String,
    tokio::task::JoinHandle<()>,
) {
    use crate::{
        onsen::{Member, Net},
        store::Store,
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let file = dir.0.join("test-member");
    fs::write(&file, crate::onsen::uuid()).unwrap();
    let store = Store::open(&dir.0.join("test.db")).unwrap();
    (
        Member::new(
            "test",
            String::new(),
            Net::new(&url).unwrap(),
            file,
            store,
            dir.0.join("reject"),
        ),
        url,
        task,
    )
}
#[derive(Default)]
struct Push(std::sync::Mutex<Vec<Value>>);
impl topics::FinishIo for Push {
    async fn push_joey(&self, l: &Lane, text: String, silent: bool) -> Option<Value> {
        self.0.lock().unwrap().push(json!([l.topic, text, silent]));
        Some(json!("m"))
    }
    fn ledger(&self, row: Value) {
        self.0.lock().unwrap().push(row)
    }
}
#[tokio::test]
async fn bridge_admission_and_single_topic_close() {
    use axum::{
        http::StatusCode,
        routing::{post, put},
        Json, Router,
    };
    use topics::*;
    let dir = Temp::new();
    let put_count = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let count = put_count.clone();
    let router = Router::new()
        .route(
            "/v1/conversations/42/threads",
            post(|Json(b): Json<Value>| async move {
                if b == json!({"name":"查帳"}) {
                    (StatusCode::CREATED, Json(json!({"data":{"thread":"17"}})))
                } else {
                    (StatusCode::OK, Json(json!({"thread":"17x"})))
                }
            })
            .get(|| async { Json(json!({"items":[{"thread":17,"client_thread":"0098"}]})) }),
        )
        .route(
            "/v1/conversations/42/threads/17",
            put(move |Json(b): Json<Value>| async move {
                assert_eq!(b, json!({"state":"closed"}));
                count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Json(json!({}))
            }),
        );
    let (m, url, server) = server(&dir, router).await;
    let bridge = Bridge::new(m, url, "@bot".into());
    let mut w = Workers {
        workspace: &dir.0,
        chat: "onsen:42",
        bridge: Some(&bridge),
        next_worker: 1,
        refusal: String::new(),
        verdict: None,
    };
    let (mut s, mut io) = (State::default(), Fake::default());
    let bad = w.open_worker(&mut io, &mut s, "bad", "brief", &[]).await;
    assert!(bad.starts_with("refused"));
    assert_eq!(s.lanes.len(), 0);
    assert!(field(io.of("ledger")[0], "text").contains("Onsen did not open the thread (HTTP 200)"));
    let good = w
        .open_worker(&mut io, &mut s, "✅  查帳", "brief", &["words".into()])
        .await;
    assert!(good.contains("topic #17 「查帳」 (https://t.me/bot/98)"));
    assert!(field(&io.of("enqueue")[0][0], "synthetic").contains("跟 Joey 打個招呼"));
    let lane = s.lanes[0].clone();
    let path = dir.0.join(lane.anchor.unwrap());
    let text = fs::read_to_string(&path).unwrap();
    assert!(text.contains("- words") && text.contains("https://t.me/bot/17"));
    let f = reserve(&mut io, &mut s, &lane.id, "main", true).unwrap();
    assert!(reserve(&mut io, &mut s, &lane.id, "main", true).is_none());
    let push = Push::default();
    f.send(Some(&bridge), w.chat, &push).await;
    let seen = push.0.lock().unwrap();
    assert_eq!(put_count.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert_eq!(seen[0][0], 17);
    assert_eq!(seen[0][2], true);
    assert_eq!(seen[1]["refs"]["message_id"], "m");
    assert!(path.exists());
    server.abort()
}

impl close::CloseIo for Fake {
    fn running(&self, _: &str) -> Option<String> {
        self.run.clone()
    }
    fn recent_digest_lines(&self, _: &str, _: usize) -> Vec<String> {
        vec!["old", "• 1", "• 2", "• 3"]
            .into_iter()
            .map(str::to_string)
            .collect()
    }
    fn release_steering(&mut self, _: &mut State, _: &Lane) {
        self.record("release_steer", Value::Null)
    }
    fn release_queue(&mut self, _: &str) {
        self.record("release_queue", Value::Null)
    }
    fn return_closed(&mut self) {
        self.record("return", Value::Null)
    }
    fn steer_close(&mut self, l: &str, r: &str, text: String) {
        self.record("steer", json!([l, r, text]))
    }
    fn open_event(&mut self, _: &str, row: Value) {
        self.record("open", row)
    }
    fn finish_topic(&mut self, job: topics::Finish) {
        self.record("finish", json!([job.topic, job.by]))
    }
}
fn conf() -> crate::config::AgentConf {
    toml::from_str("name='test'").unwrap()
}
fn closing() -> close::Closing {
    close::Closing::new(&conf(), tokio::sync::mpsc::unbounded_channel().0)
}
fn worker() -> State {
    let mut s = State::default();
    s.lanes.push(Lane {
        id: "l".into(),
        kind: "worker".into(),
        n: 2,
        title: Some("WO-12".into()),
        topic: Some(17),
        thread: "t".into(),
        ..Default::default()
    });
    s.threads.insert("t".into(), json!({"id":"t","lane":"l"}));
    s.topics.insert("17".into(), "l".into());
    s.tickets.insert("WO-12".into(), "l".into());
    s
}
#[test]
fn idle_close_unbinds_and_includes_the_last_three_lines() {
    let (mut io, mut s, dir) = (Fake::default(), worker(), Temp::new());
    s.steering
        .push(("l".into(), vec![json!({"ev":{"onsen_items":[1]}})]));
    assert_eq!(close::find_lane(&s, " 工作線 # 02 ").unwrap().id, "l");
    assert!(closing()
        .command(&mut io, &mut s, &dir.0, "/lanes close wo12", "J")
        .starts_with("已關閉 工作線#2"));
    assert!(s.topics.is_empty() && s.tickets.is_empty());
    assert_eq!(io.of("finish").len(), 1);
    assert_eq!(io.of("open").len(), 1);
    assert!(field(io.of("ledger")[0], "text").contains("紀錄：1；2；3。"));
    assert_eq!(
        &io.names()[..5],
        ["save", "release_steer", "save", "release_queue", "return"]
    );
    assert_eq!(
        closing().lane_close(&mut io, &mut s, &dir.0, "l"),
        "l is already closed"
    )
}
#[tokio::test]
async fn close_only_signals_same_run_and_finishes_after_its_report() {
    use close::*;
    let (mut io, mut s, dir) = (Fake::default(), worker(), Temp::new());
    io.run = Some("r".into());
    let mut c = closing();
    assert!(c.lane_close(&mut io, &mut s, &dir.0, "l").contains("30 s"));
    assert_eq!(io.of("audit")[0]["grace_ms"], 30000);
    assert_eq!(s.lanes[0].topic_close.as_deref(), Some("pending"));
    assert!(io.of("finish").is_empty());
    c.timeout(&mut io, "l", "other");
    c.timeout(&mut io, "l", "r");
    assert_eq!(io.of("term").len(), 1);
    let l = s.lanes[0].clone();
    for _ in 0..2 {
        c.record(
            &mut io,
            &mut s,
            &l,
            CloseRecord {
                run: "r",
                event: "e",
                tools: &[json!({"name":"mcp__lane__receipt","input":{"did":"ok"}})],
                last_text: "end",
                results: &["ok".into()],
                signal: Some("SIGTERM"),
            },
        )
    }
    assert_eq!(io.of("note")[0]["lane_closed"]["reported"], 1);
    assert_eq!(io.of("finish").len(), 1);
    assert!(field(io.of("ledger")[0], "text").contains("receipt：ok"));
    assert_eq!(io.names().last(), Some(&"finish"))
}
#[test]
fn idle_curator_close_relinquishes_once() {
    let (mut io, mut s, dir) = (Fake::default(), State::default(), Temp::new());
    io.events.push(json!({"id":"e","proposals":[{"id":"p"}]}));
    tasks::curate_memory(&mut io, &mut s, &dir.0, &dir.0, "");
    let id = s.lanes[0].id.clone();
    for _ in 0..2 {
        closing().lane_close(&mut io, &mut s, &dir.0, &id);
    }
    assert_eq!(io.of("hand").len(), 1);
    assert!(!dir.0.join("run/memory-writer").exists());
}

impl exit::ExitIo for Fake {
    fn has_schedule_receipt(&self, id: &str) -> bool {
        self.filed.contains(id)
    }
    fn live_owner(&self) -> bool {
        !self.stale
    }
    fn current_journal(&self) -> bool {
        !self.stale
    }
    fn remove_running_if_same(&mut self, _: &str, run: &str) -> bool {
        if self.run.as_deref() != Some(run) {
            return false;
        }
        self.run = None;
        self.record("remove", Value::Null);
        true
    }
    fn forget_token(&mut self, run: &str) {
        self.record("forget", json!(run))
    }
    fn drained(&mut self, run: &str) {
        self.record("drain", json!(run))
    }
    async fn flush_line(&mut self, _: &Lane, _: &mut Value) {
        self.record("flush", Value::Null)
    }
    fn restart_unknown(&mut self, _: &Item, _: &str, _: &Value, why: &str) {
        self.record("unknown", json!(why))
    }
    fn sync_steer(&mut self, _: &mut State, _: &mut Item) {
        self.record("sync", Value::Null)
    }
    fn release_claims(&mut self, _: &str, why: &str) {
        self.record("release", json!(why))
    }
    fn end_run(&mut self, _: &Item, reason: &str, facts: Value) {
        self.record("end", json!([reason, facts]))
    }
    fn pump(&mut self, delay: u64) {
        self.record("pump", json!(delay))
    }
    fn move_mail(&mut self, it: &mut Item, _: &Lane, why: &str, steps: Vec<String>) {
        self.record("move", json!([it.ev, why, steps]))
    }
}
use exit::{Attempt, ChildEvent, Process, Usage};
fn attempt() -> Attempt {
    Attempt {
        run: "r".into(),
        item: Item {
            ev: json!({"id":"e","from":"eve","text":"job"}),
            lane: "l".into(),
            attempts: 1,
            ..Default::default()
        },
        ..Default::default()
    }
}
fn ok() -> Process {
    Process {
        code: Some(0),
        ..Default::default()
    }
}
#[tokio::test]
async fn settle_once_totals_and_first_fork_transcript() {
    let (mut io, mut a, mut s, dir) = (Fake::default(), attempt(), worker(), Temp::new());
    io.run = Some("r".into());
    s.lanes[0].kind = "fork".into();
    a.session_seen = "new".into();
    a.transcript_dir = dir.0.clone();
    a.calls = vec![Usage {
        input: 80,
        output: 20,
        fresh: 45,
    }];
    a.result_usage = Some(Usage {
        input: 100,
        output: 24,
        fresh: 80,
    });
    a.restarts = vec![json!({}), json!({"settled":true})];
    a.tok = json!({"heldLine":{}});
    a.result = "結".repeat(700);
    let e = a
        .finish(&mut io, &mut s, &mut closing(), ChildEvent::Exit, ok())
        .await
        .unwrap();
    assert_eq!(e.reason, "normal");
    assert_eq!(
        &io.names()[..7],
        ["flush", "unknown", "sync", "remove", "forget", "drain", "release"]
    );
    assert_eq!(s.threads["t"]["fresh"], 49);
    assert_eq!(s.lanes[0].tokens_out, 24);
    assert_eq!(s.lanes[0].tokens_in, 100);
    assert_eq!(io.of("end")[0][1]["budget"]["used"], 49);
    assert_eq!(io.of("note")[0]["result"], "結".repeat(600));
    assert_eq!(io.of("ledger")[0]["detail"], json!(dir.0.join("new.jsonl")));
    assert!(a
        .finish(&mut io, &mut s, &mut closing(), ChildEvent::Exit, ok())
        .await
        .is_none());
    assert_eq!(s.lanes[0].runs, 1)
}
#[tokio::test]
async fn failed_spawn_and_stale_owner() {
    let (mut io, mut s, mut a) = (Fake::default(), worker(), attempt());
    io.run = Some("r".into());
    s.lanes[0].status = "running".into();
    let e = a
        .finish(
            &mut io,
            &mut s,
            &mut closing(),
            ChildEvent::Error("spawn".into()),
            ok(),
        )
        .await
        .unwrap();
    assert_eq!(e.reason, "died");
    assert_eq!(s.lanes[0].runs, 0);
    assert!(io.of("audit")[0]["exit_code"].is_null());
    let dir = Temp::new();
    let lock = dir.0.join("lock");
    fs::write(&lock, "25").unwrap();
    io.stale = true;
    io.run = Some("replacement".into());
    let mut a = attempt();
    a.pid = Some(24);
    a.lock_file = Some(lock.clone());
    assert!(a
        .finish(&mut io, &mut s, &mut closing(), ChildEvent::Exit, ok())
        .await
        .is_none());
    assert_eq!(io.run.as_deref(), Some("replacement"));
    assert!(lock.exists());
    assert_eq!(io.of("drain").len(), 2);
    assert_eq!(io.of("audit").len(), 1)
}
#[test]
fn process_precedence_and_status() {
    for (code, reason) in [
        (401, "wall:authentication_failed"),
        (403, "wall:authentication_failed"),
        (429, "wall:rate_limit"),
        (402, "wall:api_error"),
        (503, "wall:server_error"),
    ] {
        let mut p = ok();
        p.result = json!({"is_error":true,"api_error_status":code.to_string()});
        assert_eq!(p.reason(), reason);
        p.result["subtype"] = json!("error_max_budget_usd");
        assert_eq!(p.reason(), "cap_usd");
        p.result["terminal_reason"] = json!("max_turns");
        assert_eq!(p.reason(), "cap_turns");
        p.timed_out = true;
        assert_eq!(p.reason(), "timeout");
        p.budget_stop = Some(0);
        assert_eq!(p.reason(), "budget")
    }
}
#[tokio::test]
async fn discovery_preserves_real_exits_and_cap_keeps_last_results() {
    for (p, expected) in [
        (ok(), "no_lane_tools"),
        (
            Process {
                signal: Some("SIGKILL".into()),
                ..ok()
            },
            "died",
        ),
        (
            Process {
                result: json!({"terminal_reason":"max_turns"}),
                ..ok()
            },
            "cap_turns",
        ),
        (
            Process {
                result: json!({"terminal_reason":"max_budget_usd"}),
                ..ok()
            },
            "cap_usd",
        ),
    ] {
        let (mut io, mut s, mut a) = (Fake::default(), worker(), attempt());
        a.limits.http_port = 1;
        a.discovery_failed = true;
        a.tools = vec![json!({"name":"Bash","result":"OK"})];
        a.tok = json!({"decision":{"mail_id":4,"decision":"do"},"closers":["notify_joey"],"cardUrgency":["urgent"],"decideLater":[1,2]});
        let e = a
            .finish(&mut io, &mut s, &mut closing(), ChildEvent::Exit, p)
            .await
            .unwrap();
        assert_eq!(e.reason, expected);
        assert!(e.half_done);
        let row = io.of("audit")[0];
        assert_eq!(row["tools_listed"], false);
        assert_eq!(row["card_urgency"], "urgent");
        assert_eq!(row["decide_later_mail_id"], json!([1, 2]));
        if expected.starts_with("cap") {
            assert_eq!(row["decision_outcome_from"], "tools");
            assert_eq!(row["decision_outcome"], "done");
            assert!(e.reached.ends_with("最後的工具結果：OK"))
        }
    }
}
#[tokio::test]
async fn budget_mail_moves_only_once_and_takes_every_step() {
    let (mut io, mut s, mut a) = (Fake::default(), worker(), attempt());
    s.lanes[0].kind = "mail".into();
    s.wall = Some(json!({"since":"x","probes":1}));
    a.tools = vec![
        json!({"name":"Bash","input":{"command":"date"},"result":"OK"}),
        json!({"name":"Write","error":true,"result":""}),
        json!({"name":"Read"}),
    ];
    let p = || Process {
        budget_stop: Some(123),
        ..ok()
    };
    assert!(a
        .finish(&mut io, &mut s, &mut closing(), ChildEvent::Exit, p())
        .await
        .is_none());
    let row = io.of("move")[0];
    assert_eq!(row[0]["budget_requeued"], true);
    assert_eq!(
        row[2],
        json!([
            "Bash `date` → OK",
            "Write → （錯誤）（空）",
            "Read → （沒有結果：死在這一步）"
        ])
    );
    assert!(s.wall.is_none());
    assert_eq!(io.of("pump"), vec![&json!(20), &json!(0)]);
    let mut b = attempt();
    b.item = a.item;
    assert_eq!(
        b.finish(&mut io, &mut s, &mut closing(), ChildEvent::Exit, p())
            .await
            .unwrap()
            .reason,
        "budget"
    );
    assert_eq!(io.of("move").len(), 1)
}

use settle::{Claim, Settlement};
impl settle::SettleIo for Fake {
    fn claim(&self, id: &str) -> Claim {
        self.claims.get(id).cloned().unwrap_or_default()
    }
    fn report(&mut self, refs: &[Value], outcome: &str, fields: Value) {
        // Fake the shared receiver's synchronous ownership and receipt updates.
        for r in refs {
            let id = field(r, "onsen_item_id");
            let Some(c) = self.claims.get_mut(id).filter(|c| c.owned) else {
                continue;
            };
            let (out, extra) = if self.filed.contains(id) {
                ("completed", json!({}))
            } else if outcome == "completed" && c.missing_receipt {
                ("owed", json!({}))
            } else {
                (outcome, fields.clone())
            };
            c.owned = out == "owed";
            self.record("report", json!([id, out, extra]))
        }
    }
    fn no_wake(&mut self, ctx: Value, id: &str, note: &str) {
        self.record("silent", json!([ctx, id, note]))
    }
    fn queue_run(&mut self, it: &mut Item) {
        it.rid = format!("run-{}", self.queue.len() + 1);
        it.state = "queued".into();
        self.queue.push(it.clone());
        self.record("queue", json!(it.id()))
    }
    fn keeper(&self, _: &str) -> Option<Value> {
        Some(json!({"clearedMs":20,"resets_at":"soon"}))
    }
    fn call_of_event(&self, id: &str) -> Option<Value> {
        self.calls.get(id).cloned()
    }
    fn calls_ended(
        &mut self,
        id: &str,
        _: &Value,
        lane: &str,
        how: &str,
        res: Option<Value>,
    ) -> Result<(), String> {
        self.calls.remove(id);
        self.record("call", json!([id, lane, how, res]));
        Ok(())
    }
}
fn ended(reason: &str) -> exit::Ended {
    exit::Ended {
        reason: reason.into(),
        ..Default::default()
    }
}
fn owed(id: &str) -> Value {
    json!({"id":id,"obligations":[{"kind":"peer","state":"open","to":"eve"}]})
}
fn held(io: &mut Fake) -> Item {
    io.claims.insert(
        "i".into(),
        Claim {
            owned: true,
            ..Default::default()
        },
    );
    let mut it = attempt().item;
    it.ev["onsen_items"] = json!([{"onsen_item_id":"i","kind":"schedule"}]);
    it
}
#[test]
fn overlapping_schedule_and_complete_event_set() {
    let (mut io, mut s, dir) = (Fake::default(), worker(), Temp::new());
    let settle = Settlement::new(&dir.0, &conf());
    let mut it = attempt().item;
    it.ev["tkey"] = json!({"thread":"old"});
    it.ev["cls"] = json!("x");
    it.extra = vec![json!({"id":"other","from":"bob","text":"abc"})];
    it.steered = it.extra.clone();
    s.threads.insert(
        "old".into(),
        json!({"id":"old","key_kind":"schedule","lane":"new"}),
    );
    io.events = vec![json!({"id":"e"}), owed("other")];
    settle.run_ended(&mut io, &mut s, &mut it, ended("gone"));
    assert_eq!(s.threads["old"]["lane"], "new");
    assert!(io.of("audit").is_empty());
    assert_eq!(io.of("hand").len(), 1);
    let row = io.of("hand")[0];
    assert_eq!(row[1], "other");
    assert_eq!(row[3]["cls"], "x");
    assert!(row[2].as_str().unwrap().contains("eve 還在等回答"));
    s.threads.get_mut("old").unwrap()["lane"] = json!("l");
    settle.run_ended(&mut io, &mut s, &mut it, ended("gone"));
    assert!(s.threads["old"]["lane"].is_null());
}
#[test]
fn last_attempt_supplies_missing_parts_and_synthesis_and_returns_curator() {
    let (mut io, mut s, dir) = (Fake::default(), State::default(), Temp::new());
    let settle = Settlement::new(&dir.0, &conf());
    tasks::fan_out(
        &mut io,
        &mut s,
        &json!({"tasks":["one","two"],"conclusion":"all"}),
    );
    for (i, reason) in ["closed", "budget", "normal"].into_iter().enumerate() {
        let row = io.of("enqueue")[i].clone();
        let mut it = Item {
            ev: row[0].clone(),
            lane: string(&row[1]),
            ..Default::default()
        };
        settle.run_ended(&mut io, &mut s, &mut it, ended(reason));
    }
    let syn = io.of("enqueue")[2];
    assert_eq!(field(&syn[0], "synthetic").matches("沒有結果").count(), 2);
    assert_eq!(io.of("hand")[0][0]["rule"], "exit-synthesis");
    io.events = vec![json!({"id":"e","proposals":[{"id":"p"}]})];
    tasks::curate_memory(&mut io, &mut s, &dir.0, &dir.0, "");
    let mut it = Item {
        lane: s.lanes.last().unwrap().id.clone(),
        ev: io.of("enqueue")[3][0].clone(),
        ..Default::default()
    };
    settle.run_ended(&mut io, &mut s, &mut it, ended("normal"));
    assert_eq!(io.of("hand")[1][0]["rule"], "exit-curator");
    assert!(s.curator.is_none());
}
#[test]
fn reconnect_keeps_claim_once_or_hands_over_side_effect() {
    for half in [false, true] {
        let (mut io, mut s, dir) = (Fake::default(), worker(), Temp::new());
        let settle = Settlement::new(&dir.0, &conf());
        let mut it = held(&mut io);
        it.attempts = 4;
        let mut e = ended("no_lane_tools");
        e.half_done = half;
        io.claims.get_mut("i").unwrap().missing_receipt = true;
        settle.run_ended(&mut io, &mut s, &mut it, e);
        if !half {
            assert!(it.reconnect);
            assert_eq!(io.names(), ["queue"]);
            settle.run_ended(&mut io, &mut s, &mut it, ended("no_lane_tools"))
        }
        assert!(io.of("report").is_empty());
        assert_eq!(io.of("hand").len(), 1);
        assert_eq!(io.of("hand")[0][0]["rule"], "exit-failed");
        assert!(io.of("hand")[0][2].as_str().unwrap().contains(if half {
            "可能已有操作生效"
        } else {
            "續接後"
        }));
    }
}
#[test]
fn local_backoffs_then_handover_with_attempt_record() {
    let (mut io, mut s, dir) = (Fake::default(), worker(), Temp::new());
    io.events.push(owed("e"));
    let settle = Settlement::new(&dir.0, &conf());
    let mut it = attempt().item;
    for n in 1..=3 {
        it.attempts = n;
        io.now = 100;
        it.deaths
            .push(json!({"run":n,"how":"failed","after_s":1,"calls":2}));
        settle.run_ended(&mut io, &mut s, &mut it, ended("died"))
    }
    assert_eq!(
        io.queue.iter().map(|it| it.not_before).collect::<Vec<_>>(),
        [Some(5100), Some(10100)]
    );
    assert_eq!(io.of("pump"), vec![&json!(5020), &json!(10020)]);
    assert!(io.of("hand")[0][2]
        .as_str()
        .unwrap()
        .contains("第 3 次（3）：failed"));
}
#[test]
fn prior_owed_settled_first_missing_receipt_and_main_call_guards() {
    for missing in [false, true] {
        let (mut io, mut s, dir) = (Fake::default(), worker(), Temp::new());
        io.events.push(owed("e"));
        let settle = Settlement::new(&dir.0, &conf());
        let mut it = held(&mut io);
        let c = io.claims.get_mut("i").unwrap();
        c.missing_receipt = missing;
        c.was_owed = !missing;
        io.calls.insert("e".into(), json!({"kind":"scheduled"}));
        it.extra
            .push(json!({"id":"extra","onsen_items":[{"onsen_item_id":"main"}]}));
        io.claims.insert(
            "main".into(),
            Claim {
                owned: true,
                main_owns_call: true,
                ..Default::default()
            },
        );
        let mut e = ended("normal");
        e.receipt = Some("nothing-to-do".into());
        settle.run_ended(&mut io, &mut s, &mut it, e);
        assert_eq!(io.of("report").len(), 1);
        assert_eq!(
            io.of("report")[0][1],
            if missing { "owed" } else { "completed" }
        );
        assert_eq!(io.of("call")[0][3]["outcome"], "nothing_to_do");
        assert!(io.calls.is_empty());
        assert!(io.of("hand").is_empty());
        assert_eq!(io.names()[0], if missing { "silent" } else { "report" });
    }
    assert_eq!(settle::Main(None).unbound_outcome("i"), "not_taken")
}
#[test]
fn limit_error_and_receipt_report_order() {
    for (reason, outcome) in [
        ("wall:server_error", "error"),
        ("wall:rate_limit", "usage_limit"),
        ("cap_turns", "completed"),
        ("closed", "reassigned"),
    ] {
        let (mut io, mut s, dir) = (Fake::default(), worker(), Temp::new());
        io.now = 80;
        let mut it = held(&mut io);
        let mut e = ended(reason);
        e.half_done = true;
        if reason == "cap_turns" {
            io.filed.insert("i".into());
        }
        if reason == "closed" {
            s.lanes[0].close_requested = true
        }
        Settlement::new(&dir.0, &conf()).run_ended(&mut io, &mut s, &mut it, e);
        assert_eq!(io.of("report").len(), 1);
        let r = io.of("report")[0];
        assert_eq!(r[1], outcome);
        if reason == "wall:rate_limit" {
            assert_eq!(r[2]["retry_after"], "soon");
            assert_eq!(s.lanes[0].last_limit_refusal, Some(80));
            assert_eq!(s.lanes[0].keeper_clear_used, Some(20));
            assert_eq!(it.attempts, 0)
        } else {
            assert!(s.lanes[0].last_limit_refusal.is_none())
        }
        if reason == "cap_turns" {
            assert_eq!(r[2], json!({}))
        }
        if reason == "closed" {
            assert_eq!(r[2]["note"], "分身被關掉")
        }
    }
}
#[test]
fn a_second_owned_ref_still_authorizes_the_same_event() {
    let (mut io, mut s, dir) = (Fake::default(), worker(), Temp::new());
    io.events.push(owed("e"));
    let mut it = held(&mut io);
    io.claims.get_mut("i").unwrap().was_owed = true;
    it.ev["onsen_items"]
        .as_array_mut()
        .unwrap()
        .push(json!({"onsen_item_id":"other"}));
    io.claims.insert(
        "other".into(),
        Claim {
            owned: true,
            ..Default::default()
        },
    );
    Settlement::new(&dir.0, &conf()).run_ended(&mut io, &mut s, &mut it, ended("normal"));
    assert_eq!(io.names()[..2], ["report", "hand"])
}
