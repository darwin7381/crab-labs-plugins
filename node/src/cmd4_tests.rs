use super::*;
use crate::onsen::Member;
use futures_util::future::BoxFuture;
use std::cell::{Cell, RefCell};
use std::sync::{Arc, Mutex};

struct Temp(PathBuf);
impl Temp {
    fn new() -> Self {
        let root = env::temp_dir().join(format!("onwtest-c4-{}", crate::onsen::uuid()));
        fs::create_dir_all(root.join("run")).unwrap();
        Self(root)
    }
    fn commands(&self) -> Commands {
        let a: AgentConf = toml::from_str(&format!(
            "name = 'ava'\nlanes_dir = '{}'\nagent_inbox_registry = '{}/registry.json'\nlanes_max=4\nowner_chat='onsen:77'",
            self.0.display(),
            self.0.display()
        ))
        .unwrap();
        let cmd = Commands::new(&a);
        assert_eq!(cmd.root, self.0);
        cmd
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[derive(Default)]
struct Fake {
    main_pid: Cell<Option<i32>>,
    gone: Cell<bool>,
    events: RefCell<Vec<Value>>,
    now: Cell<i64>,
    saved: RefCell<Value>,
    out: RefCell<Vec<(String, Value)>>,
    runs: RefCell<Vec<String>>,
    archive: RefCell<Vec<Value>>,
    decision: RefCell<Option<Value>>,
    stop: Cell<bool>,
    jobs: RefCell<Vec<Value>>,
    rx: Option<Arc<Claims>>,
    tasks: RefCell<Vec<BoxFuture<'static, close::Update>>>,
    sent: Arc<Mutex<Vec<Value>>>,
    run_id: Cell<Option<&'static str>>,
    disk: Option<PathBuf>,
}
impl Fake {
    fn record(&self, kind: &str, row: Value) {
        self.out.borrow_mut().push((kind.into(), row))
    }
    fn log(&self, kind: &str) -> Vec<Value> {
        self.out
            .borrow()
            .iter()
            .filter(|(k, _)| k == kind)
            .map(|(_, v)| v.clone())
            .collect()
    }
}
impl Host for Fake {
    fn main(&self) -> &dyn renew::Main {
        self
    }
    fn member(&self) -> Option<Arc<Member>> {
        self.rx.as_ref()?.member.clone()
    }
    fn runs(&self) -> &dyn close::Runs {
        self
    }
    fn background(&self, task: BoxFuture<'static, close::Update>) {
        self.tasks.borrow_mut().push(task)
    }
    fn events(&self, scan: events::Scan<'_>) -> Vec<Value> {
        use events::Scan;
        self.events
            .borrow()
            .iter()
            .filter(|e| match scan {
                Scan::Since(t) => e["updated"].as_i64().is_none_or(|at| at >= t),
                Scan::LaneTail(id, _) => e["lane"] == id,
                Scan::Event(id) => e["id"] == id,
                Scan::OpenProposals => e["proposals"].is_array(),
                Scan::Pending => e["state"] == "open",
                Scan::Promises => e["promised"].is_array(),
            })
            .cloned()
            .collect()
    }
    fn now(&self) -> i64 {
        self.now.get()
    }
    fn stopping(&self) -> bool {
        self.stop.get()
    }
    fn save(&self, state: &Value) {
        if let Some(p) = &self.disk {
            fs::write(p, state.to_string()).unwrap()
        }
        self.saved.replace(state.clone());
        self.record("save", json!(true))
    }
    fn append(&self, file: &str, row: Value) {
        self.record(file, row)
    }
    fn gate_open(&self) {
        self.record("gate", json!(true))
    }
    fn due_at(&self, ms: f64) {
        self.record("due", json!(ms))
    }
    fn logos(&self, _: &str, _: &str, kind: &str, row: Value) {
        self.record(kind, row)
    }
    fn archived(&self) -> Vec<Value> {
        self.archive.borrow().clone()
    }
    fn running_count(&self) -> usize {
        self.runs.borrow().len()
    }
    fn running(&self, lane: &str) -> Option<Run> {
        self.runs.borrow().iter().find(|id| *id == lane).map(|_| Run {
            run_id: self.run_id.get().unwrap_or("r7").into(),
            event_id: "e7".into(),
        })
    }
    fn opener(&self, lane: &str) -> Option<(String, String)> {
        (lane == "w").then(|| ("open_worker".into(), "ava".into()))
    }
    fn open_event(&self, id: &str, row: Value) {
        self.record("open", json!({"id":id,"row":row}))
    }
    fn note(&self, id: &str, row: Value) {
        self.record("note", json!({"id":id,"row":row}))
    }
    fn router(&self) -> &dyn Router {
        self
    }
}
impl Router for Fake {
    fn decide(&self, _: &Value, _: Option<&str>) -> Option<Value> {
        self.decision.borrow().clone()
    }
    fn recorded(&self, _: &Value, mut d: Value) -> Value {
        d["ledgerSummary"] = json!(true);
        d["target"] = json!("main");
        d
    }
    fn to_main(&self, _: &Value, d: &Value) {
        self.record("main", d.clone())
    }
    fn inbound(&self, _: &Value, d: &Value) {
        self.record("inbound", d.clone())
    }
    fn mail_no_reply(&self, _: &Value) -> bool {
        true
    }
    fn meet_mail_answer(&self, id: f64, from: &str, by: &str) {
        self.record("mail", json!([id, from, by]))
    }
}

fn worker() -> Value {
    json!({"id":"w","thread":"t","kind":"worker","n":2,"title":"WO-123","status":"idle","tokens_in":1499,"runs":7,"last":"2026-12-01T23:15:01Z","created":"2026-11-01"})
}

#[test]
fn list_quota_rows_order_and_startup_guards() {
    let temp = Temp::new();
    let mut c = temp.commands();
    let host = Fake::default();
    let now = parse_time("2026-12-01T12:00:00Z").unwrap();
    host.now.set(now);
    host.runs.replace(vec!["w".into()]);
    host.archive
        .replace(vec![worker(), json!({"id":"z","kind":"fork","status":"closed"})]);
    let file = temp.0.join("run/quota.json");
    fs::write(&file, r#"{"used_pct":80}"#).unwrap();
    let mut env = Live {
        commands: &mut c,
        host: &host,
        state: &mut json!({"lanes":{"w":worker()}}),
    };
    assert_eq!(env.lanes_command(" /lanes  LIST ","jj").unwrap(),"總開關：開｜名額 2/4（額度已用 80%）\n通知：全部照常推播\n車道 1 條：\n工作線#2（worker，w）「WO-123」｜主線開的｜執行中｜7 趟｜1k token｜最後 12-02 07:15");
    assert!(host.log("lane.slots").is_empty());
    fs::write(&file, r#"{"at":"2026-12-01T11:29:59Z","weekly_used":92}"#).unwrap();
    assert!(env.lanes_command("/lanes", "jj").unwrap().contains("名額 4/4\n"));
    assert_eq!(host.log("lane.slots").len(), 1);
    for (raw, want) in [
        ("75", 2.),
        ("0.90", 1.),
        ("{}", 4.),
        ("bad", 4.),
        ("-1", 4.),
        (r#"{"used":0.1,"weekly_used":95}"#, 4.),
        (r#"{"weekly_used_pct":"75","used_pct":0}"#, 2.),
        (r#"{"at":"2026-12-01T11:30:00Z","weekly_used":91}"#, 1.),
    ] {
        fs::write(&file, raw).unwrap();
        assert_eq!(env.slots(), want);
    }
    env.commands.settings.lanes_quota_used = json!("50");
    assert_eq!(env.slots(), 4.);
    assert_eq!(env.lanes_command("/lanes nonsense", "jj").unwrap(), USAGE);
    *env.state = Value::Null;
    assert_eq!(env.lanes_command("/lanes", "").unwrap(), "這個 daemon 不管車道。");
    host.stop.set(true);
    assert_eq!(env.lanes_command("/lanes", ""), Err("lanes stopped"));
}
#[test]
fn switch_preserves_original_off_and_reports_each_action() {
    let temp = Temp::new();
    let host = Fake::default();
    host.runs.replace(vec!["w".into(), "r".into()]);
    let mut env = Live {
        commands: &mut temp.commands(),
        host: &host,
        state: &mut json!({}),
    };
    assert!(env.lanes_command("/lanes OFF", "joe").unwrap().contains("正在執行的 2 條"));
    host.now.set(60_000);
    env.lanes_command("/lanes off", "jj").unwrap();
    assert_eq!(host.saved.borrow()["master_off"], json!({"since":iso(0),"by":"joe"}));
    assert_eq!(host.log("open").len(), 2);
    assert_eq!(host.log("ledger.jsonl").len(), 2);
    assert_eq!(host.log("routing.jsonl")[1]["note"], "by jj");
    let d = env.master_off_route(&json!({"source":"mesh","from":"fay"})).unwrap();
    assert_eq!(d["rule"], "master-off");
    assert_eq!(d["target"], "main");
    host.decision
        .replace(Some(json!({"target":"ledger","rule":"mail","urgency":"quiet"})));
    env.master_off_route(&json!({"source":"mail","kind":"mail_decision","mail_id":"71","mail_from":"a"}));
    assert_eq!(host.log("mail")[0], json!([71.0, "a", "mailbox_decide"]));
    assert_eq!(host.log("routing.jsonl")[3]["wake_target"], "main_after_step:batch");
    assert_eq!(host.log("main").len(), 2);
    assert_eq!(host.log("inbound").len(), 1);
    for _ in 0..2 {
        env.lanes_command("/lanes on", "jj").unwrap();
    }
    assert!(env.state.get("master_off").is_none());
    assert_eq!(host.log("gate").len(), 2);
    assert_eq!(host.running_count(), 2);
}

#[test]
fn notification_profile_persists_invalid_input_changes_nothing() {
    let temp = Temp::new();
    let host = Fake::default();
    let mut env = Live {
        commands: &mut temp.commands(),
        host: &host,
        state: &mut json!({}),
    };
    env.lanes_command("/lanes notify TIERED ignored", "jj").unwrap();
    assert!(env.lanes_command("/lanes notify quiet", "jj").unwrap().starts_with("用法："));
    assert_eq!(host.saved.borrow()["notify_profile"], "tiered");
    assert!(env
        .lanes_command("/lanes", "jj")
        .unwrap()
        .contains("通知：分級（依事件類別）"));
    assert_eq!(host.log("save").len(), 1);
    assert_eq!(
        env.lanes_command("/lanes notify DEFAULT", "jj").unwrap(),
        "通知改成全部照常推播。"
    );
}

#[test]
fn timed_peer_hold_does_not_take_or_count_waiting_items() {
    let t = Temp::new();
    let registry = t.0.join("registry.json");
    fs::write(&registry, r#"{"Fay":{},"ava":{},"main":{}}"#).unwrap();
    let host = Fake::default();
    let mut env = Live {
        commands: &mut t.commands(),
        host: &host,
        state: &mut json!({}),
    };
    for mins in ["0", "-1", "NaN", "Infinity"] {
        assert!(env
            .lanes_command(&format!("/lanes hold fay {mins}"), "jj")
            .unwrap()
            .starts_with("分鐘要是大於 0"));
    }
    assert_eq!(env.lanes_command("/lanes hold Ava", "jj").unwrap(), "不認得這個同事：ava。");
    env.lanes_command("/lanes hold FaY 0.5", "jj").unwrap();
    let ev = json!({"source":"mesh","from":"fAy","onsen_items":[{}]});
    assert_eq!(env.state["holds"]["fay"]["until"].as_i64(), Some(30000));
    host.now.set(29999);
    assert_eq!(env.peer_hold_route(&ev).unwrap()["rule"], "peer-hold");
    assert!(env
        .peer_hold_route(&json!({"source":"mesh","from":"fay","synthetic":true}))
        .is_none());
    assert_eq!(host.log("due"), vec![json!(30000.0)]);
    assert_eq!(env.state["holds"]["fay"]["count"], 0);
    assert_eq!(host.log("routing.jsonl")[0]["episode"], iso(0));
    host.now.set(30000);
    assert!(env.peer_hold_route(&ev).is_none());
    assert_eq!(host.log("lane.peer_hold_end")[0]["how"], "時間到");
    env.lanes_command("/lanes hold fay", "jj").unwrap();
    assert!(env.state["holds"]["fay"]["until"].is_null());
    fs::remove_file(registry).unwrap();
    assert!(env.lanes_command("/lanes release fay", "jj").unwrap().contains("擋下 0 則"));
    assert_eq!(env.lanes_command("/lanes release fay", "jj").unwrap(), "fay 沒有被暫停。");
    assert_eq!(host.log("gate").len(), 2);
}

#[test]
fn activity_is_unlimited_grouped_and_carries_fixed_lines() {
    let t = Temp::new();
    let host = Fake::default();
    let env = Live {
        commands: &mut t.commands(),
        host: &host,
        state: &mut json!({"lanes":{"w":worker()},"holds":{"fay":{"peer":"fay","since":"raw","by":"main","count":0,"reason":"quiet"}}}),
    };
    assert!(env.activity_list().contains("；這個範圍內沒有"));
    let mut events: Vec<_> = (0..12)
        .map(|i| json!({"owner":"w","created":"date","id":format!("e{i}"),"text":format!("text{i}")}))
        .collect();
    events[9]["obligations"] = json!([{"kind":"main","state":"open","id":"h","what":"一\n二"}]);
    events[6]["obligations"] = json!([{"kind":"joey","state":"met","level":"decision"}]);
    events[0]["text"] = json!("甲".repeat(260));
    events.extend([
        json!({"owner":"main","id":"a","tg":{"message_id":"1"},"text":"原話"}),
        json!({"owner":"w","id":"b","episode":"a"}),
        json!({"owner":"w","id":"c","repeat_of":"x"}),
        json!({"owner":"w","id":"d","updated":-86400001,"proposals":[{"id":"p","lane":"w","joey":true,"at":"date","text":"keep\n〔Jev private","joey_event":"a"}]})
    ]);
    host.events.replace(events);
    let s = env.activity_list();
    let lines: Vec<_> = s.lines().collect();
    assert_eq!(lines.len(), 16);
    assert!(s.starts_with("活動清單：12 件事（最近 24 小時）"));
    assert!(lines[1].ends_with("需主線：〔h〕一 二"));
    assert!(lines[2].ends_with("已請 Joey 決定，不要重複通知他"));
    assert!(lines[3].contains(&"甲".repeat(260)));
    assert!(lines[13].contains("記憶提案 p") && lines[13].contains("原話") && !s.contains("private"));
    assert_eq!(lines[14], "• fay：quiet（raw 起，主線；直到解除；已擋下 0 則）");
}

#[test]
fn short_event_status_order_and_original_words() {
    let t = Temp::new();
    let host = Fake::default();
    let env = Live {
        commands: &mut t.commands(),
        host: &host,
        state: &mut json!({"lanes":{"w":worker()},"topic_names":{"7":"測試"}}),
    };
    let mut e = json!({"lane":"w","id":"mesh-34","created":"raw","from":"Fay","text":"  甲\n乙","did":"done","outcome":"changed","must_know":true,"tg":{"message_id":"42","topic":"7"},
        "obligations":[{"kind":"peer","state":"met","to":"a","by":"reply_agent"},{"kind":"joey","state":"merged","into":"i"},{"kind":"receipt","state":"handed","run_id":"r","failed":"x"},{"kind":"peer","state":"waived","to":"b"},{"kind":"receipt","state":"waived"}],
        "answered":"ok","blocked":"blocked","forms_closed":[{"lane":"router","id":2}],"promised":["hi"],"proposals":[{"id":"p"}],"flags":["thread-not-yours"]});
    assert_eq!(env.digest_line(&e,false).line,"• raw｜工作線#2｜【主線必須知道】done（有變化）｜來自 Fay｜併入 i 一起處理；已回 a：「ok」；沒回 b（車道結帳時判這件不用回）；run r 的回執交給主線（排程器沒收下：x）；blocked；分流器關了你發給 Joey 的表單 #2；車道答應：hi；記憶提案待決定：p（memory_decide）；⚠️ Fay 用了別人的對話線｜〔Joey 原話｜分流器收到的原文，不是車道的轉述〕話題 #7「測試」，message_id 42：「甲 乙」");
    e["stopped_delivery"] = json!("mesh-34");
    assert_eq!(
        env.digest_line(&e, false).line,
        "• raw｜工作線#2｜甲 乙｜來自 Fay｜對話線已停止，不用回。全文：message(34)"
    );
    assert!(env.digest_line(&e, true).line.contains("Joey 原話"));
}

#[derive(Default)]
struct Claims {
    member: Option<Arc<Member>>,
    owned: Mutex<Vec<(String, i64, String)>>,
    bound: Mutex<Vec<(String, String)>>,
    reports: Mutex<Vec<Value>>,
}
impl close::Receiver for Claims {
    fn can_receive(&self) -> bool {
        true
    }
    fn blocked(&self) -> bool {
        false
    }
    fn taking(&self, _: &str) -> bool {
        false
    }
    fn owns(&self, id: &str, version: Option<i64>) -> bool {
        self.owned
            .lock()
            .unwrap()
            .iter()
            .any(|(i, v, _)| i == id && version.is_none_or(|t| t == *v))
    }
    fn receive<'a>(&'a self, row: &'a Value) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            let Some(m) = &self.member else { return false };
            let id = string(&row["id"]);
            let taken = m.take(std::slice::from_ref(&id), Duration::from_secs(2)).await;
            for t in taken {
                if t.row.id == id {
                    self.owned.lock().unwrap().push((id, t.row.version, t.claim));
                    return true;
                }
            }
            false
        })
    }
    fn report(&self, refs: &[Value], outcome: &str, fields: Value) -> usize {
        assert_eq!(outcome, "reassigned");
        assert_eq!(fields["note"], "分身被關掉");
        let id = string(&refs[0]["onsen_item_id"]);
        self.reports.lock().unwrap().push(json!(id));
        let mut owned = self.owned.lock().unwrap();
        let Some(i) = owned.iter().position(|(k, _, _)| k == &id) else {
            return 0;
        };
        let (_, _, claim) = owned.remove(i);
        if let Some(m) = self.member.clone() {
            tokio::spawn(async move {
                m.report(&id, &claim, "reassigned", fields).await;
            });
        }
        1
    }
    fn bind(&self, refs: &[Value], _: &str, _: &str, body: &str) {
        self.bound
            .lock()
            .unwrap()
            .push((string(&refs[0]["onsen_item_id"]), body.into()))
    }
}
impl close::Runs for Fake {
    fn archived_lane(&self, id: &str) -> Option<Value> {
        self.archived_summary(id)
    }
    fn archived_thread(&self, id: &str) -> Option<Value> {
        Some(json!({"value":{"id":id,"state":"open","lane":"w"},"indexedKey":"key","sent":{"at":10}}))
    }
    fn thread_key(&self, _: &str) -> Option<String> {
        Some("t".into())
    }
    fn receiver(&self) -> Option<Arc<dyn close::Receiver>> {
        self.rx.clone().map(|r| r as Arc<dyn close::Receiver>)
    }
    fn queue(&self, _: &str) -> Vec<Value> {
        self.jobs.borrow().clone()
    }
    fn job(&self, id: &str) -> Option<Value> {
        self.jobs.borrow().iter().find(|it| it["ev"]["id"] == id).cloned()
    }
    fn running_members(&self, job: &Value, field: &str, light: &[Value]) {
        self.record(field, json!({"job":job,"light":light}))
    }
    fn peer_delivery(&self, _: &str, ev: &Value, _: &Value) {
        self.record("delivered", ev["id"].clone())
    }
    fn confirm_mail(&self, id: &str, _: &Value, _: &str) {
        self.record("confirm", json!(id))
    }
    fn settle_unrun(&self, ev: &str, state: &str, why: &str) {
        self.record("settle", json!([ev, state, why]))
    }
    fn end_run(&self, _: &Value, state: &str, why: &str) {
        self.record("end", json!([state, why]))
    }
    fn queue_run(&self, it: Value) {
        self.record("queue", it)
    }
    fn terminate(&self, lane: &str, run: &str) {
        self.record("term", json!([lane, run]))
    }
    fn curator_wake(&self, w: Value, _: &str, _: String) {
        self.record("curator", w)
    }
    fn push_joey(&self, lane: Value, text: String, silent: bool) -> BoxFuture<'static, Option<i64>> {
        let sent = self.sent.clone();
        Box::pin(async move {
            sent.lock().unwrap().push(json!([lane["id"], text, silent]));
            Some(17)
        })
    }
}
async fn complete_one(host: &Fake, env: &mut Live<'_>) {
    let f = host.tasks.borrow_mut().remove(0);
    env.complete(f.await);
}

#[test]
fn selectors_restore_archive_and_prefer_ticket_then_latest_even_closed() {
    let t = Temp::new();
    let host = Fake::default();
    host.archive.replace(vec![worker()]);
    let mut env = Live {
        commands: &mut t.commands(),
        host: &host,
        state: &mut json!({
        "lanes":{"w2":{"kind":"worker","n":3,"id":"w2","status":"closed","title":"wo-123","created":"2026-11-10"},
        "worker99":{"id":"worker99"}}, "tickets":{"WO-123":"w"}}),
    };
    assert_eq!(
        env.lanes_command("/lanes close", "jj").unwrap(),
        "找不到這條車道：(沒寫)。用 /lanes 看清單。"
    );
    assert!(env.find_lane("worker99").is_none());
    assert_eq!(env.find_lane("WO123").as_deref(), Some("w"));
    assert_eq!(env.state["thread_keys"]["key"], "t");
    assert_eq!(env.state["thread_sent"]["t"]["at"], 10);
    assert_eq!(env.find_lane("W2").as_deref(), Some("w2"));
    assert!(env
        .lanes_command("/lanes close 工作線    #2", "jj")
        .unwrap()
        .starts_with("已關閉 工作線#2（w）"));
    assert_eq!(env.lanes_command("/lanes close wo-123", "jj").unwrap(), "工作線#3 已經關了。");
    assert!(env.state["tickets"].get("WO-123").is_none());
    assert_eq!(host.log("open").len(), 1);
}
#[test]
fn closing_folds_only_proven_steering_and_deduplicates_a_mixed_queue() {
    let t = Temp::new();
    let rx = Arc::new(Claims::default());
    rx.owned.lock().unwrap().extend([
        ("a".into(), 1, "".into()),
        ("b".into(), 1, "".into()),
        ("c".into(), 1, "".into()),
    ]);
    let host = Fake {
        rx: Some(rx.clone()),
        ..Default::default()
    };
    host.runs.replace(vec!["w".into()]);
    host.now.set(1234);
    let job = json!({"lane":"w","run":"r7","ev":{"id":"e7"},"state":"running"});
    let ev = |id: &str| json!({"id":id,"onsen_items":[{"onsen_item_id":id,"onsen_version":1}],"from":"f","text":"line","synthetic":"merge","ledger_text":"long"});
    host.jobs.replace(vec![job,json!({"lane":"w","state":"queued","ev":ev("d"),"extra":[ev("d"),{"id":"plain"}],"steered":[ev("d"),{"id":"other"}]})]);
    let mut env = Live {
        commands: &mut t.commands(),
        host: &host,
        state: &mut json!({"lanes":{"w":worker()},"steering":{"w":[
        {"run":"r7","ev":ev("a"),"sent":5},{"run":"r7","ev":ev("b"),"sent":6,"merged":true},
        {"run":"r7","ev":ev("c"),"sent":7},{"run":"r7","ev":{"id":"none"}}]}}),
    };
    fs::create_dir_all(t.0.join("run/steer")).unwrap();
    fs::write(t.0.join("run/steer/w.out.jsonl"),"bad\n{\"id\":\"a\",\"run\":\"r7\",\"event\":\"Stop\"}\n{\"id\":\"b\",\"run\":\"r7\"}\n{\"id\":\"c\",\"run\":\"r6\"}").unwrap();
    env.close_lane("w", "jj", close::Via::Joey);
    assert_eq!(host.log("delivered"), vec![json!("a"), json!("b")]);
    assert_eq!(host.log("confirm"), host.log("delivered"));
    assert_eq!(host.log("steered")[0]["job"]["steered"][0]["ledger_text"], "long");
    assert!(host.log("extra")[0]["job"]["extra"][0].get("ledger_text").is_none());
    assert_eq!(rx.bound.lock().unwrap()[1].1, "merge");
    assert_eq!(*rx.reports.lock().unwrap(), vec![json!("c"), json!("d")]);
    assert_eq!(host.log("settle")[0], json!(["c", "dropped", "lane closed before delivery"]));
    assert_eq!(host.log("end"), vec![json!(["closed", "lane closed before take"])]);
    assert!(host.log("queue")[0].get("steered").is_none());
    assert_eq!(host.log("queue")[0]["ev"]["id"], "plain");
    assert_eq!(host.log("queue")[0]["extra"][0]["id"], "other");
    assert_eq!(env.state["pending_lane_returns"], json!({"d":1}));
    assert_eq!(env.state["steering"]["w"][0]["ev"]["id"], "none");
}

#[tokio::test]
async fn return_retry_survives_outage_restart_and_version_race_and_closes_topic() {
    use crate::{onsen::Net, store::Store};
    use axum::{
        routing::{get, post, put},
        Json, Router as App,
    };
    let t = Temp::new();
    let path = t.0.join("state.json");
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (tx, mut recv) = tokio::sync::mpsc::unbounded_channel::<Value>();
    let tx2 = tx.clone();
    let healthy = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let ok = healthy.clone();
    let app = App::new()
        .route(
            "/v1/items/i7",
            get(move || async move {
                if !ok.load(std::sync::atomic::Ordering::Relaxed) {
                    return (axum::http::StatusCode::SERVICE_UNAVAILABLE, Json(json!({})));
                }
                (
                    axum::http::StatusCode::OK,
                    Json(json!({"data":{"id":"i7","state":"waiting","kind":"call","version":8}})),
                )
            }),
        )
        .route(
            "/v1/members/ava/items/take",
            post(|Json(v): Json<Value>| async move {
                assert_eq!(v["item_ids"], json!(["i7"]));
                Json(json!({"data":{"items":[{"id":"i7","version":9,"claim":{"id":"c7"}}]}}))
            }),
        )
        .route(
            "/v1/items/i7/report",
            put(move |Json(v): Json<Value>| {
                let tx = tx.clone();
                async move {
                    tx.send(v).unwrap();
                    Json(json!({"data":{"state":"waiting","version":10}}))
                }
            }),
        )
        .route(
            "/v1/conversations/77/threads/27",
            put(move |Json(v): Json<Value>| {
                let tx = tx2.clone();
                async move {
                    tx.send(v).unwrap();
                    Json(json!({}))
                }
            }),
        );
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let f = t.0.join("synthetic");
    fs::write(&f, crate::onsen::uuid()).unwrap();
    let m = Member::new(
        "ava",
        "test".into(),
        Net::new(&format!("http://{addr}")).unwrap(),
        f,
        Store::open(&t.0.join("node.db")).unwrap(),
        t.0.join("rejected"),
    );
    let outbox = tokio::spawn(m.clone().run_outbox());
    let make_host = || Fake {
        rx: Some(Arc::new(Claims {
            member: Some(m.clone()),
            ..Default::default()
        })),
        disk: Some(path.clone()),
        ..Default::default()
    };
    {
        let host = make_host();
        host.jobs.replace(vec![
            json!({"lane":"w","state":"queued","ev":{"id":"e","onsen_items":[{"onsen_item_id":"i7","onsen_version":7}]}}),
        ]);
        let mut env = Live {
            commands: &mut t.commands(),
            host: &host,
            state: &mut json!({"tickets":{"WO-123":"w"},"lanes":{"w":worker()}}),
        };
        env.lanes_command("/lanes close wo123", "jj").unwrap();
        env.return_closed_items();
        assert_eq!(host.tasks.borrow().len(), 1);
        complete_one(&host, &mut env).await;
        assert_eq!(env.commands.next_deadline(), Some(2000));
    }
    let host = make_host();
    let mut restored: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(restored["pending_lane_returns"]["i7"], 7);
    assert_eq!(restored["tickets"], json!({}));
    healthy.store(true, std::sync::atomic::Ordering::Relaxed);
    let mut env = Live {
        commands: &mut t.commands(),
        host: &host,
        state: &mut restored,
    };
    env.return_closed_items();
    complete_one(&host, &mut env).await;
    assert!(env.state["pending_lane_returns"].get("i7").is_none());
    let report = tokio::time::timeout(Duration::from_secs(4), recv.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(report["outcome"], "reassigned");
    assert_eq!(report["note"], "分身被關掉");
    env.state["lanes"]["w"] = worker();
    env.state["lanes"]["w"]["topic"] = json!(27);
    env.state["topics"] = json!({"27":"w","99":"other"});
    host.events.replace(
        (0..4)
            .map(|i| json!({"id":format!("e{i}"),"lane":"w","created":"time","text":format!("step{i}")}))
            .collect(),
    );
    env.lanes_command("/lanes close worker#2", "jj").unwrap();
    assert_eq!(host.saved.borrow()["lanes"]["w"]["status"], "closed");
    assert_eq!(env.state["topics"], json!({"99":"other"}));
    let text = string(&host.log("ledger.jsonl")[0]["text"]);
    assert!(!text.contains("step0") && !text.contains("• ") && text.contains("step1") && text.contains("step3"));
    complete_one(&host, &mut env).await;
    assert_eq!(recv.try_recv().unwrap(), json!({"state":"closed"}));
    assert_eq!(
        host.sent.lock().unwrap()[0],
        json!([
            "w",
            "這條工作線結束了（Joey 用 /lanes close）。話題留著、不會刪；之後在這裡說的話交給主線，主線會回在這個話題。",
            true
        ])
    );
    assert_eq!(
        host.log("ledger.jsonl")[1]["refs"]["icon"],
        "thread 27 closed in Onsen (the bridge sets the topic's icon)"
    );
    env.state["pending_lane_returns"]["i7"] = json!(11);
    env.complete(close::Update::Returned {
        id: "i7".into(),
        version: 7,
        done: true,
    });
    assert_eq!(env.state["pending_lane_returns"]["i7"], 11);
    outbox.abort();
    server.abort();
}

#[tokio::test]
async fn grace_targets_exact_run_and_final_record_precedes_ending_line() {
    for replaced in [true, false] {
        let t = Temp::new();
        let host = Fake::default();
        host.runs.replace(vec!["w".into()]);
        let mut env = Live {
            commands: &mut t.commands(),
            host: &host,
            state: &mut json!({"lanes":{"w":worker()}}),
        };
        env.state["lanes"]["w"]["topic"] = json!(7);
        assert!(env
            .lanes_command("/lanes close 工作線#2", "jj")
            .unwrap()
            .contains("30 秒收尾"));
        assert_eq!(env.state["lanes"]["w"]["topic_close"], "pending");
        let warning: Value = serde_json::from_slice(&fs::read(t.0.join("run/steer/w.in.jsonl")).unwrap()).unwrap();
        assert_eq!(warning["id"], "sys-r7-close");
        assert!(warning["text"].as_str().unwrap().contains("用 notify_joey 一句話"));
        host.now.set(29999);
        env.fire_due();
        assert!(host.log("term").is_empty());
        if replaced {
            host.run_id.set(Some("r8"))
        }
        host.now.set(30000);
        env.fire_due();
        env.fire_due();
        assert_eq!(host.log("term").len(), usize::from(!replaced));
        assert!(host.log("ledger.jsonl").is_empty() && host.tasks.borrow().is_empty());
        let run = json!({"evId":"e7","runId":"r7","signal":"SIGTERM","lastText":"finished\n here","lastResults":["a","b"],"tools":[
            {"name":"mcp__lane__ask_joey","input":{"text":"one\n two"}},{"name":"Bash"},{"name":"mcp__lane__receipt","input":{"did":"done"}}]});
        env.close_record("w", &run);
        env.close_record("w", &run);
        assert_eq!(host.log("note")[0]["row"]["lane_closed"]["reported"], 2);
        let s = string(&host.log("ledger.jsonl")[0]["text"]);
        assert!(
            s.contains("SIGTERM") && s.contains("ask_joey：one two；receipt：done") && s.contains("最後的工具結果：a ｜ b")
        );
        assert_eq!(host.tasks.borrow().len(), 1);
        complete_one(&host, &mut env).await;
        assert_eq!(host.sent.lock().unwrap().len(), 1);
    }
}

#[tokio::test]
async fn boot_sweeps_marked_topics_only_and_idle_curator_releases_grant() {
    let t = Temp::new();
    let host = Fake::default();
    let mut env = Live {
        commands: &mut t.commands(),
        host: &host,
        state: &mut json!({"lanes":{
        "w":{"kind":"worker","id":"w","status":"closed","topic_close":"pending","topic":7},
        "z":{"kind":"worker","id":"z","status":"closed","topic":8},
        "c":{"kind":"curator","id":"c","n":3,"status":"idle"}},"curator":{"lane":"c","event":"ec"}}),
    };
    env.start_topic_sweep();
    host.now.set(2999);
    env.fire_due();
    assert!(host.tasks.borrow().is_empty());
    host.now.set(3000);
    env.fire_due();
    assert_eq!(host.tasks.borrow().len(), 1);
    assert_eq!(env.state["lanes"]["w"]["topic_done"], iso(3000));
    assert!(env.state["lanes"]["z"].get("topic_done").is_none());
    complete_one(&host, &mut env).await;
    assert!(host.sent.lock().unwrap()[0][1].as_str().unwrap().contains("開機後補上"));
    let marker = t.0.join("run/memory-writer");
    fs::write(&marker, "c").unwrap();
    env.lanes_command("/lanes close C", "jj").unwrap();
    assert!(env.state.get("curator").is_none() && !marker.exists());
    assert_eq!(host.log("curator")[0]["rule"], "exit-curator");
}

impl renew::Main for Fake {
    fn main_session(&self) -> Option<(String, i32)> {
        self.main_pid.get().map(|p| ("abc45678-previous".into(), p))
    }
    fn enqueue(&self, kind: &str, notification: Value, options: Value) -> String {
        self.record("enqueue", json!({"kind":kind,"notif":notification,"options":options}));
        "carry-7".into()
    }
    fn set_main_item(&self, event: &str, item: &str) {
        self.record("set", json!([event, item]))
    }
    fn mark_end(&self, reason: &str) {
        self.record("mark", json!(reason))
    }
    fn remove_refusal(&self, pid: i32) {
        self.record("remove", json!(pid))
    }
    fn mapped_sessions(&self) -> Vec<String> {
        vec!["mcp-1".into(), "mcp-2".into()]
    }
    fn tools_changed(&self, sid: &str) {
        self.record("tools", json!(sid))
    }
    fn signal(&self, pid: i32, sig: i32) -> std::io::Result<()> {
        self.record("signal", json!([pid, sig]));
        if self.gone.get() {
            Err(std::io::Error::from_raw_os_error(libc::ESRCH))
        } else {
            Ok(())
        }
    }
}

#[test]
fn renew_targets_one_new_session_and_only_signals_the_old_pid() {
    let t = Temp::new();
    let host = Fake::default();
    host.main_pid.set(Some(90));
    host.now.set(36);
    let mut env = Live {
        commands: &mut t.commands(),
        host: &host,
        state: &mut json!({"main_gen":3}),
    };
    env.expect(" old \n");
    let text = "/MAIN@bot renew  more";
    let a = Asked {
        command: crate::commands::parse(text).unwrap(),
        place: Place::Group,
        original: text.into(),
        chat: "7".into(),
        reference: "10".into(),
        user: "".into(),
        user_id: "19".into(),
        thread: None,
        streams: 1,
        turn: None,
        sender: None, command_id: None, sent_at: None, switch: None, notice: Default::default(), stale: None, member_hook: None, // [cmd] c1 fields
    };
    let reply = env.dispatch(&a).unwrap().unwrap();
    assert!(reply.starts_with("主線換新中：舊 session abc45678 會結束"));
    let id = string(&env.state["renew"]["new_sid"]);
    assert_eq!(id.len(), 36);
    let marker = t.0.join("run/renew");
    assert_eq!(fs::read_to_string(&marker).unwrap(), format!("{id}\n"));
    assert_eq!(env.state["main_gen"], 4);
    assert_eq!(env.state["renew"]["by"], "19");
    assert_eq!(env.expected_sessions(), vec!["old".to_string(), id.clone()]);
    assert_eq!(host.log("mark"), vec![json!("replaced")]);
    assert_eq!(host.log("open")[0]["id"], "renew-10");
    assert_eq!(host.log("set")[0], json!(["renew-10", "carry-7"]));
    let carry = &host.log("enqueue")[0];
    assert_eq!(carry["kind"], "carry");
    assert!(!renew::for_generation(&carry["options"], "abc45678-previous"));
    assert!(renew::for_generation(&carry["options"], &id));
    let params = &carry["notif"]["params"];
    assert_eq!(params["meta"]["kind"], "handover");
    let content = string(&params["content"]);
    assert!(
        content.contains("第 4 代")
            && content.contains("（主線還沒有寫焦點卡。）")
            && !content.contains("## 主線待回覆與承諾")
    );
    assert_eq!(env.main_command("/main renew", "jj"), "主線交接已經在進行中。");
    assert_eq!(host.log("enqueue").len(), 1);
    assert_eq!(env.commands.next_deadline(), Some(536));
    host.now.set(535);
    env.fire_due();
    assert!(host.log("signal").iter().all(|r| r[1] == 0));
    host.now.set(536);
    env.fire_due();
    assert_eq!(host.log("signal").last().unwrap(), &json!([90, libc::SIGTERM]));
    env.generation_changed(None);
    assert!(marker.exists());
    host.main_pid.set(Some(91));
    env.generation_changed(Some(91));
    assert!(!marker.exists() && env.state.get("renew").is_none());
    assert_eq!(host.log("remove"), vec![json!(91)]);
    assert_eq!(host.log("tools").len(), 4);
    host.now.set(15036);
    env.fire_due();
    assert!(host.log("signal").ends_with(&[json!([90, 0]), json!([90, libc::SIGKILL])]));
    assert_eq!(env.commands.next_deadline(), None);
}

#[test]
fn renew_errors_do_not_send_carries_or_term_and_keep_increment() {
    let t = Temp::new();
    let host = Fake::default();
    let mut env = Live {
        commands: &mut t.commands(),
        host: &host,
        state: &mut Value::Null,
    };
    assert_eq!(
        env.main_command("/main RENEW", "a"),
        "用法：/main renew（把主線換成新的 session，交接焦點卡與帳本）"
    );
    assert_eq!(env.main_command("/main renew", "a"), "這個 daemon 不管主線。");
    *env.state = json!({});
    assert_eq!(env.main_command("/main renew", "a"), "目前沒有登記中、活著的主線可以交接。");
    host.main_pid.set(Some(90));
    host.gone.set(true);
    assert!(env.main_command("/main renew", "a").starts_with("目前沒有"));
    host.gone.set(false);
    fs::create_dir(t.0.join("run/renew")).unwrap();
    assert!(env.main_command("/main renew", "a").starts_with("交接失敗：寫不了交接標記（"));
    assert_eq!(*host.saved.borrow(), json!({"main_gen":2}));
    assert_eq!(env.commands.next_deadline(), None);
    assert!(host.log("enqueue").is_empty() && host.log("mark").is_empty());
}

#[test]
fn brief_includes_only_the_last_twelve_promises_and_eight_unmerged_handoffs() {
    let t = Temp::new();
    fs::write(t.0.join("focus.md"), " \n  做事 \n").unwrap();
    let host = Fake::default();
    host.runs.replace(vec!["w".into()]);
    let mut events: Vec<_> = (1..=13)
        .map(|i| {
            json!({"owner":"main","state":"open","promised":[format!("word{i}.")],"obligations":[
        {"kind":"main","owner":"main","state":"open","id":format!("h{i}"),"told":i==13,"what":"待辦"}]})
        })
        .collect();
    events.push(json!({"owner":"main","state":"open","obligations":[
        {"kind":"main","owner":"main","state":"open","id":"skip","into":"h7"},
        {"kind":"peer","owner":"main","state":"open","to":"fay","what":"ok","due_at":60000},
        {"level":"commitment","owner":"main","state":"open","to":"joe","what":"yes","due_at":60000}]}));
    host.events.replace(events);
    let env = Live {
        commands: &mut t.commands(),
        host: &host,
        state: &mut json!({"lanes":{"w":worker()}}),
    };
    let b = env.handover_brief(2);
    assert!(b.contains("\n做事\n") && b.contains("- word2.") && !b.contains("- word1."));
    assert!(b.contains("〔h6〕") && !b.contains("〔h5〕") && !b.contains("skip"));
    assert!(b.contains("（已直接告訴 Joey）〔h13〕待辦"));
    assert!(b.contains("- 待回覆 fay：「ok」（提醒時間 1970-01-01 08:01）"));
    assert!(b.contains("- 答應 joe：「yes」（期限 1970-01-01 08:01）"));
    assert!(b.contains("- 工作線#2（w）「WO-123」 執行中"));
}

#[test]
fn agent_settings_and_quota_history_are_independent() {
    let a: AgentConf = toml::from_str(
        "name='ava'\nlanes_agent=' jo '\nlanes_notify_profile=' default '\nlanes_quota_used='90'\nlanes_tz='Asia/Taipei'",
    )
    .unwrap();
    let b:AgentConf=toml::from_str("name='bea'\nworkspace='/tmp/claude-bea'\nlanes_max=5\nlanes_quota_used=0.81\nlanes_notify_profile='DEFAULT'\nlanes_tz='UTC'").unwrap();
    let host = Fake::default();
    let mut first = Live {
        commands: &mut Commands::new(&a),
        state: &mut json!({}),
        host: &host,
    };
    let mut second = Live {
        commands: &mut Commands::new(&b),
        state: &mut json!({}),
        host: &host,
    };
    assert_eq!(first.commands.agent, "jo");
    assert_eq!(second.commands.agent, "bea");
    assert_eq!(first.slots(), 1.);
    assert_eq!(second.slots(), 3.);
    assert!(host.log("lane.slots").is_empty());
    assert_eq!(first.notify_profile(), "default");
    assert_eq!(second.notify_profile(), "tiered");
    first.lanes_command("/lanes off", "x").unwrap();
    assert!(second.state.get("master_off").is_none());
    assert_eq!(first.stamp(&json!("2026-12-30T19:00:00.123Z")), "12-31 03:00");
    assert_eq!(second.stamp(&json!("2026-12-30T19:00:00.123Z")), "12-30 19:00");
    assert_eq!(first.stamp(&json!("bad")), "bad");
    first.commands.settings.lanes_quota_used = json!("10");
    assert_eq!(first.slots(), 4.);
    assert_eq!(host.log("lane.slots"), vec![json!({"slots":4,"quota_used":0.1,"cap":4})]);
}

#[tokio::test]
async fn return_sweep_skips_main_and_terminal_and_requires_the_saved_claim_version() {
    use crate::{onsen::Net, store::Store};
    use axum::{routing::get, Json, Router as App};
    let t = Temp::new();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = App::new().route(
        "/v1/items/{id}",
        get(|axum::extract::Path(id): axum::extract::Path<String>| async move {
            let mut data = json!({"id":id,"state":"claimed","version":8,"kind":"call"});
            match id.as_str() {
                "main" => data["reason"] = json!("reassigned"),
                "cut" => {
                    data["session_id"] = json!("main");
                    data["reason"] = json!("cut");
                }
                "prior" => {
                    data["session_id"] = json!("main");
                    data["events"] = json!([{"kind":"reassigned"}]);
                }
                "done" => data["state"] = json!("done"),
                "missing" => return (axum::http::StatusCode::NOT_FOUND, Json(json!({}))),
                _ => {}
            }
            (axum::http::StatusCode::OK, Json(json!({"data":data})))
        }),
    );
    let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let file = t.0.join("synthetic");
    fs::write(&file, crate::onsen::uuid()).unwrap();
    let m = Member::new(
        "ava",
        "test".into(),
        Net::new(&format!("http://{addr}")).unwrap(),
        file,
        Store::open(&t.0.join("node.db")).unwrap(),
        t.0.join("rejected"),
    );
    let rx = Arc::new(Claims {
        member: Some(m),
        ..Default::default()
    });
    rx.owned.lock().unwrap().push(("claimed".into(), 6, "".into()));
    let host = Fake {
        rx: Some(rx.clone()),
        ..Default::default()
    };
    let mut env = Live {
        commands: &mut t.commands(),
        host: &host,
        state: &mut json!({"pending_lane_returns":{"main":7,"cut":7,"prior":7,"done":7,"missing":7,"claimed":7}}),
    };
    env.return_closed_items();
    for _ in 0..6 {
        complete_one(&host, &mut env).await;
    }
    assert_eq!(env.state["pending_lane_returns"], json!({"claimed":7}));
    assert!(rx.reports.lock().unwrap().is_empty());
    assert_eq!(env.commands.next_deadline(), Some(2000));
    host.now.set(1999);
    env.fire_due();
    assert!(host.tasks.borrow().is_empty());
    rx.owned.lock().unwrap()[0].1 = 7;
    host.now.set(2000);
    env.commands.wait_due().await;
    env.fire_due();
    complete_one(&host, &mut env).await;
    assert_eq!(rx.reports.lock().unwrap().as_slice(), &[json!("claimed")]);
    assert_eq!(env.state["pending_lane_returns"], json!({}));
    assert_eq!(env.commands.next_deadline(), None);
    task.abort();
}
