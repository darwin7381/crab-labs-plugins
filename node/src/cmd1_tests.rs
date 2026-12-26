use super::*;
use crate::{
    config::AgentConf,
    onsen::{Member, Net},
    store::Store,
};
use axum::{
    body::Bytes,
    extract::State,
    http::{HeaderMap, Method, StatusCode, Uri},
    response::IntoResponse,
    Json, Router,
};
use std::{collections::VecDeque, sync::Mutex, time::Instant};

#[derive(Clone, Debug)]
pub(super) struct Call {
    pub path: String,
    pub method: Method,
    pub body: Value,
    pub key: Option<String>,
    pub at: Instant,
}
#[derive(Default)]
struct Server {
    calls: Mutex<Vec<Call>>,
    replies: Mutex<VecDeque<(u16, Value, u64)>>,
}

async fn serve(
    State(server): State<Arc<Server>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> impl IntoResponse {
    let key = headers
        .get("Idempotency-Key")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    server.calls.lock().unwrap().push(Call {
        path: uri.to_string(),
        method,
        body: serde_json::from_slice(&body).unwrap_or_default(),
        key,
        at: Instant::now(),
    });
    let (status, data, delay) =
        server
            .replies
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or((404, Value::Null, 0));
    if delay > 0 {
        tokio::time::sleep(Duration::from_millis(delay)).await
    }
    (StatusCode::from_u16(status).unwrap(), Json(data))
}
pub(super) struct Lab(PathBuf, tokio::task::JoinHandle<()>);
impl Drop for Lab {
    fn drop(&mut self) {
        self.1.abort();
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub(super) struct Fixture {
    pub ctl: Arc<Ctl>,
    server: Arc<Server>,
    _lab: Lab,
}

impl Fixture {
    pub async fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("onwtest-c1-{}", uuid()));
        std::fs::create_dir(&dir).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = Arc::new(Server::default());
        let app = Router::new().fallback(serve).with_state(server.clone());
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut a:AgentConf=toml::from_str("name='adam'\ntmux='adam'\nowner=' joey '\nchannel_bot_wrapper_label='adam.service'\nchannel_bot_service_manager=' systemd-user '").unwrap();
        a.tg_state_dir = Some(dir.clone());
        a.tg_port = Some(addr.port());
        std::fs::write(
            dir.join("access.json"),
            json!({"allowFrom":[4,"9"],"groups":{"-91":{}}}).to_string(),
        )
        .unwrap();
        let key = dir.join("test-only");
        std::fs::write(&key, crate::onsen::hex(24)).unwrap();
        let store = Store::open(std::path::Path::new(":memory:")).unwrap();
        let member = Member::new(
            &a.name,
            "test".into(),
            Net::new(&format!("http://{addr}")).unwrap(),
            key,
            store.clone(),
            dir.join("rejected"),
        );
        let ctl = Ctl::bind(&a, Some(member), store).unwrap();
        Self {
            ctl,
            server,
            _lab: Lab(dir, task),
        }
    }
    pub fn calls(&self) -> Vec<Call> {
        self.server.calls.lock().unwrap().clone()
    }
    pub fn answer(&self, code: u16, data: Value) {
        self.delay(code, data, 0);
    }
    pub fn delay(&self, code: u16, data: Value, ms: u64) {
        self.server
            .replies
            .lock()
            .unwrap()
            .push_back((code, data, ms));
    }
    pub async fn wait_calls(&self, n: usize) {
        tokio::time::timeout(Duration::from_secs(4), async {
            while self.calls().len() < n {
                tokio::time::sleep(Duration::from_millis(5)).await
            }
        })
        .await
        .unwrap();
    }
    async fn place(&self, chat: &str, sender: &str, text: &str) -> Option<Place> {
        authorized(
            &self.ctl.state.member,
            &self.ctl,
            chat,
            Some(sender),
            &parse(text).unwrap(),
        )
        .await
    }
}

#[tokio::test]
async fn subprocess_captures_both_pipes_until_timeout() {
    let result = exec(
        &["sh", "-c", "printf abc; printf warn >&2; exec sleep 9"],
        Duration::from_secs(8),
    )
    .await;
    assert_eq!(
        result,
        (124, "abc".into(), "warn\n[command timeout]".into())
    );
    let result = exec(&["/does/not/exist"], Duration::from_secs(8)).await;
    assert_eq!(result.0, 127);
    assert!(result.2.starts_with("\n[spawn failed: "));
}

#[tokio::test]
async fn publish_when_ready_and_only_retry_after_a_minute() {
    let f = Fixture::new().await;
    f.answer(503, json!({}));
    f.answer(204, Value::Null);
    node::report(&f.ctl, false, 0, false).await;
    assert_eq!(f.calls().len(), 0);
    node::report(&f.ctl, true, 0, false).await;
    node::report(&f.ctl, true, 60_000, true).await;
    assert_eq!(f.calls().len(), 1);
    assert_eq!(
        node::health(Some(&f.ctl), "tg", json!({}))["connector"]["commands_reported"],
        Value::Null
    );
    node::report(&f.ctl, true, 65_000, true).await;
    node::report(&f.ctl, true, 130_000, true).await;
    node::report(&f.ctl, true, 135_000, false).await;
    let calls = f.calls();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[1].method, Method::PUT);
    assert_eq!(calls[1].path, "/v1/members/adam/commands");
    let commands = calls[1].body["commands"].as_array().unwrap();
    assert_eq!(commands.iter().map(|v|v["name"].as_str().unwrap()).collect::<Vec<_>>().join(" "),"clear model status input codexgate effort agents mcp sigint restart kill_stuck resume_list resume resume_previous");
    assert_eq!(
        commands[2]["description"],
        "show daemon + claude TUI health"
    );
    assert_eq!(
        node::health(Some(&f.ctl), "tg", json!({}))["connector"],
        json!({"owner":"joey","commands_reported":14})
    );
}

#[tokio::test]
async fn addressed_group_and_shared_paginated_bot_lookup() {
    let f = Fixture::new().await;
    f.answer(200, json!({"items":[],"next_cursor":"page/2"}));
    f.answer(200,json!({"data":{"items":[{"collection":"endpoints","member":"adam","state":"ok","attributes":{"bot_id":1,"username":"@AdaBot"}}]}}));
    assert_eq!(f.place("-91", "max", "/clear@adabot").await, None);
    assert_eq!(f.place("-91", "joey", "/clear").await, None);
    assert!(f.calls().is_empty());
    let (one, two) = tokio::join!(
        f.place("-91", "joey", "/clear@adabot"),
        f.place("4", "joey", "/model@AdaBot")
    );
    assert_eq!((one, two), (Some(Place::Group), Some(Place::Direct)));
    assert_eq!(f.place("4", "joey", "/model@Other").await, None);
    assert_eq!(
        f.place("4", "joey", "/clear@Other").await,
        Some(Place::Direct)
    );
    assert_eq!(f.calls().len(), 2);
    assert!(f.calls()[1].path.ends_with("?cursor=page%2F2"));
}
#[tokio::test]
async fn failed_chat_flag_resets_and_call_never_authorizes() {
    let f = Fixture::new().await;
    for _ in 0..2 {
        f.answer(503, Value::Null);
        assert_eq!(f.place("onsen:9", "joey", "/status").await, None);
        assert_eq!(f.ctl.state.failed_chats.lock().unwrap().len(), 1);
    }
    f.answer(200, json!({"data":{"kind":"direct"}}));
    assert_eq!(
        f.place("onsen:9", "joey", "/status").await,
        Some(Place::Direct)
    );
    assert!(f.ctl.state.failed_chats.lock().unwrap().is_empty());
    assert_eq!(f.calls().len(), 3);
    f.answer(200, json!({"data":{"kind":"call"}}));
    assert_eq!(f.place("onsen:9", "joey", "/status").await, None);
}
#[tokio::test]
async fn empty_bot_is_cached_for_ten_minutes_from_lookup_start() {
    let f = Fixture::new().await;
    assert_eq!(f.place("4", "joey", "/model").await, Some(Place::Direct));
    f.answer(500, Value::Null);
    assert_eq!(f.ctl.bot_at(0).await, "");
    assert_eq!(f.ctl.bot_at(599_999).await, "");
    f.answer(200,json!({"items":[{"collection":"endpoints","member":"adam","state":"ok","attributes":{"bot_id":5,"username":"@@name"}}]}));
    assert_eq!(f.ctl.bot_at(600_000).await, "@name");
    assert_eq!(f.calls().len(), 2);
}

use crate::{
    agent::{self, Msg},
    onsen::Row,
};
use tokio::sync::mpsc;

pub(super) fn row(id: &str, text: &str) -> Row {
    let raw = json!({"id":id,"kind":"message","version":1,"member":"adam","from":"joey","from_kind":"human","message_id":"55","payload":{"text":text,"message_id":"55","conversation_id":44,"client":{"chat":"4","user_id":4,"user":"ann","msg_id":"90"}}});
    Row {
        id: id.into(),
        version: 1,
        kind: "message".into(),
        raw,
    }
}

impl Fixture {
    pub fn grant(&self, id: &str, claim: &str) {
        self.answer(
            200,
            json!({"data":{"items":[{"id":id,"claim":{"id":claim}}]}}),
        )
    }
    pub async fn reports(&self) -> Vec<Value> {
        self.ctl
            .state
            .store
            .call(|db| {
                let mut q = db.prepare("SELECT body FROM outbox WHERE report = 1 ORDER BY id")?;
                let rows = q
                    .query_map([], |r| {
                        Ok(serde_json::from_str::<Value>(&r.get::<_, String>(0)?).unwrap())
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                Ok(rows)
            })
            .await
            .unwrap()
    }
    pub async fn outcomes(&self) -> Vec<String> {
        self.reports()
            .await
            .iter()
            .map(|v| v["outcome"].as_str().unwrap().to_string())
            .collect()
    }
    pub async fn deliver(&self, row: Row) -> Option<Row> {
        let (tx, mut rx) = mpsc::channel(16);
        if !entry::intercept(Some(&self.ctl), &row, None, &tx) {
            return Some(row);
        }
        drop(tx);
        tokio::time::timeout(Duration::from_secs(6), async {
            while let Some(m) = rx.recv().await {
                if let Msg::CommandDone(mut rows) = m {
                    if !rows.is_empty() {
                        return rows.pop();
                    }
                }
            }
            None
        })
        .await
        .unwrap()
    }
    pub async fn actor(&self) -> agent::Handle {
        agent::spawn(
            "adam".into(),
            self.ctl.state.store.clone(),
            agent::Deps {
                owner: self.ctl.owner.clone(),
                member: Some(self.ctl.state.member.clone()),
                commands: Some(self.ctl.clone()),
                access: Some(self._lab.0.join("access.json")),
                lab: true, // [lanes-a] p7: outside the lab a stream counts only once its process is the registered main
                ..Default::default()
            },
        )
        .await
        .unwrap()
    }
}

#[tokio::test]
async fn ignores_unknown_prefixed_and_non_person_commands() {
    let f = Fixture::new().await;
    for text in ["  /nosuch x  ", "/help?", "hello"] {
        assert_eq!(
            f.deliver(row("1", text)).await.unwrap().raw["payload"]["text"],
            text
        );
    }
    let mut cut = row("2", "/status");
    cut.raw["half_done"] = json!(true);
    assert!(f.deliver(cut).await.is_some());
    for kind in ["agent", "system"] {
        let mut nonperson = row("3", "/help");
        nonperson.raw["payload"]["from_kind"] = json!(kind);
        assert!(f.deliver(nonperson).await.is_some());
    }
    assert!(f.calls().is_empty());
    f.grant("4", "c1");
    let unhandled = f.deliver(row("4", "/clear@Else")).await.unwrap();
    assert_eq!(unhandled.raw["payload"]["text"], "/clear@Else");
    assert_eq!(f.outcomes().await, ["not_applied"]);
}

#[tokio::test]
async fn normalized_model_in_control_with_message_id_and_invalid_effort() {
    let f = Fixture::new().await;
    let mut r = row("1", "/MoDeL@AdaBot   opus");
    r.kind = "control".into();
    r.raw["payload"]["from_kind"] = json!("human");
    r.raw["payload"]["sent_at"] = json!(iso(now_ms()));
    f.answer(200,json!({"items":[{"collection":"endpoints","member":"adam","state":"ok","attributes":{"bot_id":5,"username":"@AdaBot"}}]}));
    f.grant("1", "c1");
    assert!(f.deliver(r).await.is_some()); // c3 stand-in declines
    assert_eq!(handlers::typed("/model", "opus").unwrap(), "/model opus");
    assert_eq!(handlers::typed("/clear", "x").unwrap(), "/clear");
    assert_eq!(
        handlers::typed("/codexgate", "x").unwrap(),
        "/codex:setup --enable-review-gate"
    );
    assert!(handlers::typed("/resume", "4").is_none());
    f.grant("2", "c2");
    f.answer(200, json!({}));
    assert!(f.deliver(row("2", "/effort hi-1")).await.is_none());
    assert_eq!(f.calls()[3].body["body"], "沒送：effort 等級無效");
    assert_eq!(f.outcomes().await, ["not_applied", "completed"]);
}

#[tokio::test]
async fn a_stale_model_request_is_taken_once_even_if_the_answer_is_refused() {
    let f = Fixture::new().await;
    let start = node::origin().0;
    assert!(reply::stale(start, Some(&iso(start - 600_000))).is_none());
    for at in [None, Some("not a date"), Some("2099-00-30T99:99:99Z")] {
        assert_eq!(
            reply::stale(start, at).unwrap(),
            "沒做：這則 /model 是換版或重開之前送的，太舊了"
        )
    }
    let mut r = row("77", "/model opus");
    r.raw["payload"]["sent_at"] = json!(iso(start - 660_000));
    f.grant("77", "c1");
    f.answer(400, json!({"detail":"no"}));
    assert!(f.deliver(r.clone()).await.is_none());
    assert!(f.deliver(r).await.is_none());
    let calls = f.calls();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].path, "/v1/members/adam/items/take");
    assert_eq!(
        calls[0].body,
        json!({"connector":"test","item_ids":["77"],"wait":0,"limit":1})
    );
    assert_eq!(calls[0].key.as_ref().unwrap().len(), 36);
    assert_eq!(calls[1].body["idem_key"], "c:adam:4:model:55:stale");
    assert_eq!(
        calls[1].body["body"],
        "沒做：這則 /model 是換版或重開之前 11 分鐘送的，太舊了"
    );
    assert_eq!(f.outcomes().await, ["completed"]);
}

#[tokio::test]
async fn answering_turn_and_five_second_allowlist_refresh() {
    let f = Fixture::new().await;
    let turn = |id, uid, web, t| reply::turn(&f.ctl, "4", id, uid, web, t);
    assert_eq!(turn("90", "4", false, 0).unwrap(), "daemon:4:90");
    assert!(turn("form-90", "4", false, 0).is_none());
    assert!(turn("form-90", "", true, 0).is_none());
    assert_eq!(turn("form-90", "4", true, 0).unwrap(), "daemon:4:form-90");
    std::fs::remove_file(f._lab.0.join("access.json")).unwrap();
    assert!(turn("90", "4", false, 5001).is_some());
    std::fs::write(f._lab.0.join("access.json"), r#"{"allowFrom":[]}"#).unwrap();
    assert!(turn("90", "4", false, 10001).is_some());
    assert!(turn("90", "4", false, 10002).is_none());
}

#[tokio::test]
async fn help_and_start_reply_once_in_the_original_topic_and_turn() {
    let f = Fixture::new().await;
    for (id, cmd, answer) in [("1", "/HELP extra", HELP_TEXT), ("2", "/start", START_TEXT)] {
        f.grant(id, "grant");
        f.answer(201, json!({"data":{"message_id":"201","delivery":"sent"}}));
        let mut r = row(id, cmd);
        r.raw["payload"]["client"]["thread"] = json!(41);
        if id == "1" {
            r.raw["payload"]["thread"] = json!("007")
        }
        assert!(f.deliver(r).await.is_none());
        let calls = f.calls();
        let msg = calls.last().unwrap();
        assert_eq!(msg.path, "/v1/messages");
        assert_eq!(msg.body["sender"], "system:control");
        assert_eq!(msg.body["kind"], "text");
        assert_eq!(msg.body["conversation_id"], "44");
        assert_eq!(msg.body["thread"], "7");
        assert_eq!(msg.body["turn_id"], "daemon:4:90");
        assert_eq!(msg.body["body"], answer);
        assert_eq!(
            f.reports().await.last().unwrap()["response_message_ids"],
            json!(["201"])
        );
    }
    assert_eq!(f.calls().len(), 4);
    assert_eq!(f.outcomes().await, ["completed", "completed"]);
}

#[tokio::test]
async fn direct_delivery_proceeds_during_a_slow_command_and_repeats_only_its_receipt() {
    let f = Fixture::new().await;
    let h = f.actor().await;
    let mut stream = h.stream("tg", "s".into(), None).await.unwrap();
    tokio::time::sleep(Duration::from_millis(2550)).await;
    f.delay(
        200,
        json!({"data":{"items":[{"id":"1","claim":{"id":"taken"}}]}}),
        600,
    );
    f.grant("2", "direct");
    f.answer(200, json!({"data":{"delivery":"sent"}}));
    h.waiting(vec![row("1", "/help")]).await;
    f.wait_calls(1).await;
    h.waiting(vec![row("1", "/help"), row("2", "  /nosuch x  ")])
        .await;
    let note = tokio::time::timeout(Duration::from_millis(400), stream.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(note["params"]["content"], "  /nosuch x  ");
    f.wait_calls(3).await;
    tokio::time::timeout(Duration::from_secs(2), async {
        while !f.outcomes().await.contains(&"completed".to_owned()) {
            tokio::time::sleep(Duration::from_millis(5)).await
        }
    })
    .await
    .unwrap();
    h.acked(crate::onsen::Ack {
        item: "1".into(),
        claim: "taken".into(),
        outcome: "completed".into(),
        accepted: true,
        state: Some("completed".into()),
        version: Some(1),
    })
    .await;
    f.grant("1", "again");
    h.waiting(vec![row("1", "/help")]).await;
    f.wait_calls(4).await;
    assert_eq!(f.calls()[3].path, "/v1/members/adam/items/take");
    assert_eq!(
        f.calls()
            .iter()
            .filter(|c| c.path == "/v1/messages")
            .count(),
        1
    );
    assert!(stream.try_recv().is_err());
}

type Programs = Arc<Mutex<Vec<(Vec<String>, u128)>>>;
impl Fixture {
    fn fake(&mut self, results: Vec<(i32, &str, &str)>) -> Programs {
        let outputs = Mutex::new(
            results
                .into_iter()
                .map(|(c, o, e)| (c, o.to_owned(), e.to_owned()))
                .collect::<VecDeque<_>>(),
        );
        let calls = Programs::default();
        let got = calls.clone();
        Arc::get_mut(&mut Arc::get_mut(&mut self.ctl).unwrap().state)
            .unwrap()
            .fake = Some(Box::new(move |argv, limit| {
            got.lock().unwrap().push((
                argv.iter().map(|s| s.to_string()).collect(),
                limit.as_millis(),
            ));
            outputs
                .lock()
                .unwrap()
                .pop_front()
                .expect("unexpected program")
        }));
        calls
    }
    async fn simple(&self, text: &str) -> String {
        self.grant("1", "one");
        self.answer(200, json!({"data":{"delivery":"sent"}}));
        assert!(self.deliver(row("1", text)).await.is_none());
        assert_eq!(self.outcomes().await, ["completed"]);
        self.calls().last().unwrap().body["body"]
            .as_str()
            .unwrap()
            .to_owned()
    }
}

#[tokio::test]
async fn paired_status_uses_port_even_on_http_error_and_only_the_own_child() {
    let mut f = Fixture::new().await;
    let calls = f.fake(vec![
        (0, "  40\n", ""),
        (
            1,
            "  40   7 sh\n   41   40   claude\n42 41 claude\n53 11 claude\n",
            "",
        ),
    ]);
    let pending = f._lab.0.join("inbox/pending");
    std::fs::create_dir_all(&pending).unwrap();
    for file in ["one.json", "two.json", "other.txt"] {
        std::fs::write(pending.join(file), "").unwrap()
    }
    let mut health = node::health(
        Some(&f.ctl),
        "tg",
        json!({"active_sessions":3,"agent":{"main_stream":false}}),
    );
    assert_eq!(health["pending_disk_count"], 2);
    health["pid"] = json!(700);
    health["uptime_s"] = json!(45);
    f.grant("1", "st");
    f.answer(503, health);
    f.answer(200, json!({}));
    assert!(f.deliver(row("1", "/status")).await.is_none());
    assert_eq!(f.calls()[1].path, "/healthz");
    assert_eq!(f.calls()[2].body["body"],"Paired as @ann.\n\n📊 channel-bot status\n\ndaemon: pid=700 uptime=45s sessions=3\nbot: ? polling=false\nlastUpdate: 0\npending: 2\nclaude TUI pid: 41");
    assert_eq!(f.calls()[2].body["turn_id"], "daemon:4:90");
    let calls = calls.lock().unwrap();
    assert_eq!(
        calls[0].0,
        ["tmux", "list-panes", "-t", "=adam:", "-F", "#{pane_pid}"]
    );
    assert_eq!(calls[1].0, ["ps", "-A", "-o", "pid=,ppid=,command="]);
}

#[tokio::test]
async fn status_handles_missing_pane_and_bad_json() {
    let mut f = Fixture::new().await;
    let calls = f.fake(vec![(1, "", "gone")]);
    f.answer(200, json!({}));
    f.answer(204, Value::Null);
    assert!(status_text(&f.ctl, 0)
        .await
        .ends_with("claude TUI pid: not running"));
    assert!(status_text(&f.ctl, 0)
        .await
        .starts_with("(daemon health probe failed: "));
    assert_eq!(calls.lock().unwrap().len(), 1)
}

#[tokio::test]
async fn raw_input_preserves_empty_lines_and_continues_after_failure() {
    let mut f = Fixture::new().await;
    let calls = f.fake(vec![(0, "", ""), (1, "", " lost "), (0, "", "")]);
    assert_eq!(
        f.simple("/input  abc\n\nxyz").await,
        "⚠️ /input — sent 2/3 lines to adam\nfailures:\nline 2: tmux send-keys failed (1): lost"
    );
    let calls = calls.lock().unwrap();
    assert_eq!(calls.len(), 3);
    for (i, text) in [" abc", "", "xyz"].iter().enumerate() {
        assert_eq!(
            calls[i].0,
            ["tmux", "send-keys", "-t", "adam", text, "Enter"]
        );
        assert_eq!(calls[i].1, 8000);
    }
}

#[tokio::test]
async fn raw_input_is_case_sensitive_and_beats_commands() {
    let mut f = Fixture::new().await;
    let calls = f.fake(vec![(0, "", "")]);
    f.grant("2", "two");
    assert!(f.deliver(row("2", "/Input hello")).await.is_some());
    assert!(calls.lock().unwrap().is_empty());
    f.grant("3", "three");
    f.answer(200, json!({}));
    f.deliver(row("3", "/input")).await;
    assert!(f.calls()[2].body["body"]
        .as_str()
        .unwrap()
        .contains("/plugin install document-skills@anthropic-agent-skills"));
    f.grant("4", "four");
    f.answer(200, json!({}));
    f.deliver(row("4", "/input /clear")).await;
    assert_eq!(f.calls()[4].body["body"], "✅ /input — sent 1 line to adam");
    assert_eq!(calls.lock().unwrap()[0].0[4], "/clear");
}

#[tokio::test]
async fn cancel_stop_and_sigint_send_one_key_even_on_failure() {
    for cmd in ["/cancel", "/sigint", "/stop"] {
        let mut f = Fixture::new().await;
        let calls = f.fake(vec![(if cmd == "/stop" { 1 } else { 0 }, "", "lost")]);
        let msg = f.simple(&format!("{cmd} now")).await;
        let expected = if cmd == "/stop" {
            "❌ /stop 失敗: tmux send-keys failed (1): lost".to_owned()
        } else {
            format!("✅ 已送 C-c（{cmd}）到 adam")
        };
        assert_eq!(msg, expected);
        let calls = calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, ["tmux", "send-keys", "-t", "adam", "C-c"]);
    }
}
#[tokio::test]
async fn stop_without_sender_kind_looks_up_member_before_taking() {
    let mut f = Fixture::new().await;
    Arc::get_mut(&mut f.ctl).unwrap().tmux = "test-pane".into();
    let calls = f.fake(vec![(0, "", "")]);
    let mut r = row("1", "/stop");
    r.raw["from_kind"] = Value::Null;
    f.answer(200, json!({"data":{"kind":"human"}}));
    f.grant("1", "one");
    f.answer(200, json!({}));
    assert!(f.deliver(r).await.is_none());
    assert_eq!(f.calls()[0].path, "/v1/members/joey");
    assert_eq!(f.calls().len(), 3);
    assert_eq!(f.outcomes().await, ["completed"]);
    assert_eq!(
        calls.lock().unwrap()[0].0,
        ["tmux", "send-keys", "-t", "test-pane", "C-c"]
    );
}

#[tokio::test]
async fn kill_stuck_matches_direct_children_only_and_counts_successes() {
    for (cmd, code) in [("/kill-stuck", 0), ("/kill_stuck", 1)] {
        let mut f = Fixture::new().await;
        let calls = f.fake(vec![
            (0, "40\n", ""),
            (
                0,
                "40 1 sh\n41 40 claude\n53 30 claude\n56 41 claude\n30 40 CLAUDE\n",
                "",
            ),
            (code, "", ""),
        ]);
        let msg = f.simple(cmd).await;
        assert_eq!(
            msg,
            if code == 0 {
                "⛔ kill -9 sent — wrapper will auto-respawn within ~30s"
            } else {
                "(no matching claude TUI to kill; wrapper may already be respawning)"
            }
        );
        let calls = calls.lock().unwrap();
        assert_eq!(calls.len(), 3);
        assert_eq!(calls[2].0, ["kill", "-9", "41"]);
        assert_eq!(calls[2].1, 5000);
    }
}
#[tokio::test]
async fn restart_checks_the_wrapper_and_never_starts_an_active_unit() {
    let mut f = Fixture::new().await;
    let calls = f.fake(vec![(0, "", ""), (0, " active\n", "")]);
    let msg = f.simple("/restart").await;
    assert!(msg.contains("wrapper (adam.service) 健在"));
    let calls = calls.lock().unwrap();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].0, ["tmux", "kill-session", "-t", "=adam"]);
    assert_eq!(
        calls[1].0,
        ["systemctl", "--user", "is-active", "adam.service"]
    );
}
#[tokio::test]
async fn restart_handles_gone_session_and_failed_start() {
    let mut f = Fixture::new().await;
    let calls = f.fake(vec![
        (1, "", "can't find session: adam"),
        (3, "inactive", ""),
        (1, "", "broken unit"),
    ]);
    assert_eq!(f.simple("/restart").await,"❌ restart claude TUI failed: wrapper adam.service not active (inactive) AND systemctl --user start failed (1): broken unit (tmux kill: 1)");
    assert_eq!(calls.lock().unwrap()[2].1, 25000);
    assert!(!process::missing_session(
        "No such file or directory\nerror connecting to adam"
    ));
    assert!(process::missing_session(
        "error connecting to adam (No such file or directory)"
    ));
}
#[tokio::test]
async fn launchd_kickstart_has_no_force_flag_and_follows_a_successful_stop() {
    let mut f = Fixture::new().await;
    Arc::get_mut(&mut f.ctl).unwrap().systemd = false;
    let calls = f.fake(vec![(0, "", ""), (1, "", ""), (0, "", "")]);
    assert!(f.simple("/restart").await.contains("已重新拉起"));
    let calls = calls.lock().unwrap();
    assert_eq!(
        calls[2].0,
        [
            "launchctl",
            "kickstart",
            &format!("gui/{}/adam.service", unsafe { libc::getuid() })
        ]
    );
}

#[tokio::test]
async fn command_receipt_reaches_onsen_and_an_acknowledged_stop_is_never_repeated() {
    let mut f = Fixture::new().await;
    let argv = f.fake(vec![(0, "", "")]);
    let actor = f.actor().await;
    let member = f.ctl.state.member.clone();
    let mut acks = member.acks();
    let outbox = tokio::spawn(member.clone().run_outbox());
    for (i, claim) in ["first", "second"].into_iter().enumerate() {
        f.grant("5", claim);
        if i == 0 {
            f.answer(200, json!({"data":{"delivery":"sent","message_id":111}}));
        }
        f.answer(200, json!({"data":{"state":"completed","version":1}}));
        actor.waiting(vec![row("5", "/stop")]).await;
        let ack = tokio::time::timeout(Duration::from_secs(3), acks.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ack.claim, claim);
        actor.acked(ack).await;
        let calls = f.calls();
        let report = calls.last().unwrap();
        assert_eq!(report.path, "/v1/items/5/report");
        assert_eq!(report.method, Method::PUT);
        assert_eq!(
            report.key.as_ref().unwrap(),
            &format!("ir:5:{claim}:completed")
        );
        assert_eq!(report.body["outcome"], "completed");
        assert!(report.body.get("session_id").is_none());
        if i == 0 {
            assert_eq!(report.body["response_message_ids"], json!(["111"]))
        }
    }
    outbox.abort();
    assert_eq!(argv.lock().unwrap().len(), 1);
    assert_eq!(f.calls().len(), 5);
}

#[tokio::test]
async fn group_reference_uses_only_this_member_and_web_form_needs_no_uid() {
    let f = Fixture::new().await;
    let mut r = row("1", "/HELP@adabot");
    r.raw["payload"]["client"] = json!({"chat":"-91","user_id":4});
    f.answer(
        200,
        json!({"aliases":[
            {"client":"telegram","scope":"bob","client_ref":"-91:4"},
            {"client":"telegram","scope":"adam","client_ref":"-92:3"},
            {"client":"telegram","scope":"adam","client_ref":"-91:40"},
            {"client":"telegram","scope":"adam","client_ref":"-91:9"}
        ]}),
    );
    f.answer(200,json!({"items":[{"collection":"endpoints","member":"adam","state":"ok","attributes":{"bot_id":1,"username":"@AdaBot"}}]}));
    f.grant("1", "grant");
    f.answer(201, json!({}));
    let r = entry::group_client(r);
    let rendered = crate::render::render(
        &r,
        Some("joey"),
        Some(&crate::render::Access::load(&f._lab.0.join("access.json"))),
        "adam",
    );
    assert!(rendered.drop.is_none());
    assert!(f.deliver(r).await.is_none());
    assert_eq!(f.calls()[0].path, "/messages/55");
    assert_eq!(f.calls()[3].body["turn_id"], "daemon:-91:9");
    let mut r = row("2", "/start");
    r.raw["payload"]["client"] = Value::Null;
    r.raw["payload"]["via"] = json!("web");
    f.answer(200, json!({"data":{"kind":"direct"}}));
    f.grant("2", "another");
    f.answer(201, json!({}));
    assert!(f.deliver(r).await.is_none());
    assert_eq!(f.calls()[4].path, "/v1/conversations/44");
    assert!(f.calls()[6].body.get("turn_id").is_none());
}

#[tokio::test]
async fn learns_client_thread_and_repairs_a_refused_topic_without_changing_reply_identity() {
    let f = Fixture::new().await;
    let mut r = row("1", "/help");
    r.raw["payload"]["client"]["thread"] = json!("41");
    f.answer(200, json!({"items":[{"thread":"007"}]}));
    f.grant("1", "grant");
    f.answer(400, json!({"detail":"thread absent"}));
    f.answer(201, json!({"data":{"id":"12","delivery":"sent"}}));
    f.deliver(r).await;
    let calls = f.calls();
    assert_eq!(
        calls[0].path,
        "/v1/conversations/44/threads?client_thread=41"
    );
    assert_eq!(calls[2].body["thread"], "7");
    assert!(calls[3].body.get("thread").is_none());
    for field in ["idem_key", "sent_at", "turn_id", "body"] {
        assert_eq!(calls[2].body[field], calls[3].body[field]);
    }
    assert_eq!(f.outcomes().await, ["completed"]);
}

#[tokio::test]
async fn pending_control_renews_while_its_handler_waits_and_is_released_at_completion() {
    let f = Fixture::new().await;
    let actor = f.actor().await;
    f.grant("9", "one");
    f.delay(200, json!({}), 200);
    actor.waiting(vec![row("9", "/help")]).await;
    f.wait_calls(2).await;
    let mut status = actor.status.clone();
    tokio::time::timeout(Duration::from_secs(2), async {
        status.wait_for(|s| s.held == ["9"]).await.unwrap();
        status.wait_for(|s| s.held.is_empty()).await.unwrap();
    })
    .await
    .unwrap();
    assert_eq!(f.outcomes().await, ["completed"]);
}
