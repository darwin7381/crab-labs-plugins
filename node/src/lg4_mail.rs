//! A71, A74–76. Peer requests run on HTTP tasks or the seat's retry task.
use super::*;
use crate::{
    config::AgentConf,
    http::{Port, Seat},
    onsen::Member,
    store::Store,
};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use reqwest::{Client, Method};
use std::sync::{Arc, Mutex};
use tokio::sync::Mutex as AsyncMutex;

#[derive(Default)]
struct Saved {
    pending: VecDeque<Value>,
    due: Value,
}
struct Queue {
    agent: String,
    store: Store,
    saved: AsyncMutex<Saved>,
}
impl Queue {
    async fn open(agent: &str, store: Store, dir: Option<std::path::PathBuf>) -> crate::Res<Self> {
        let a = agent.to_owned();
        let row = store
            .call(move |c| {
                use rusqlite::OptionalExtension;
                c.query_row(
                    "SELECT body FROM lg4_mail_events WHERE agent=?1",
                    [a],
                    |r| r.get::<_, String>(0),
                )
                .optional()
            })
            .await?;
        let old = row.is_none();
        let body = match (row, dir) {
            (None, Some(d)) => tokio::fs::read_to_string(d.join("mail-events.json"))
                .await
                .ok(),
            (s, _) => s,
        };
        let data = body
            .as_deref()
            .and_then(|x| serde_json::from_str::<Value>(x).ok())
            .unwrap_or(Value::Null);
        let due = if data["due_sent"].is_object() || data["due_sent"].is_array() {
            data["due_sent"].clone()
        } else {
            json!({})
        };
        let q = Self {
            agent: agent.into(),
            store,
            saved: AsyncMutex::new(Saved {
                pending: arr(&data["pending"]).to_vec().into(),
                due,
            }),
        };
        if old && body.is_some() {
            q.save(&*q.saved.lock().await).await
        }
        Ok(q)
    }
    async fn save(&self, saved: &Saved) {
        let a = self.agent.clone();
        let text = json!({"pending":saved.pending,"due_sent":saved.due}).to_string();
        if let Err(e)=self.store.call(move|c|c.execute("INSERT INTO lg4_mail_events(agent,body) VALUES(?1,?2) ON CONFLICT(agent) DO UPDATE SET body=excluded.body",[a,text])).await{
            tracing::warn!("mail-events: cannot save {}: {e}",self.agent)
        }
    }
    async fn drain<F: std::future::Future<Output = bool>>(
        &self,
        saved: &mut Saved,
        send: &mut impl FnMut(Value) -> F,
    ) -> usize {
        let mut n = 0;
        while let Some(ev) = saved.pending.front() {
            if !send(ev.clone()).await {
                break;
            }
            saved.pending.pop_front();
            n += 1;
        }
        if n > 0 {
            self.save(saved).await;
            tracing::info!("mail-events: {n} waiting event(s) handed to the router")
        }
        n
    }
    async fn emit<F: std::future::Future<Output = bool>>(
        &self,
        event: Value,
        mut send: impl FnMut(Value) -> F,
    ) -> bool {
        let mut saved = self.saved.lock().await;
        self.drain(&mut saved, &mut send).await;
        if saved.pending.is_empty() && send(event.clone()).await {
            return true;
        }
        let id = string(&event["id"]);
        if !saved.pending.iter().any(|e| e["id"] == event["id"]) {
            saved.pending.push_back(event);
            if saved.pending.len() > 500 {
                tracing::warn!(
                    "mail-events: {} events wait for the router",
                    saved.pending.len()
                )
            }
        }
        self.save(&saved).await;
        tracing::warn!(
            "mail-events: {id} waits (the router did not take it); {} waiting",
            saved.pending.len()
        );
        false
    }
    async fn tick<F: std::future::Future<Output = bool>>(
        &self,
        mut send: impl FnMut(Value) -> F,
    ) -> (usize, usize) {
        (
            self.drain(&mut *self.saved.lock().await, &mut send).await,
            0,
        )
    }
}

struct Peer {
    port: u16,
    bearer: String,
}
impl Peer {
    async fn post(
        &self,
        http: &Client,
        path: &str,
        body: &Value,
        secs: u64,
    ) -> Result<(u16, Value), String> {
        let r = http
            .post(format!("http://127.0.0.1:{}{path}", self.port))
            .bearer_auth(&self.bearer)
            .timeout(Duration::from_secs(secs))
            .json(body)
            .send()
            .await
            .map_err(|e| e.without_url().to_string())?;
        Ok((r.status().as_u16(), r.json().await.unwrap_or(Value::Null)))
    }
}
pub struct Mail {
    queue: Queue,
    tg: Option<Peer>,
    inbox: Option<Peer>,
    http: Client,
    listed: Mutex<Value>,
    clock: Clock,
    zone: String,
    ms: u64,
    shown: Mutex<Option<String>>,
}
impl Mail {
    pub async fn start(conf: &AgentConf, store: Store, tokens: &[String]) -> crate::Res<Arc<Self>> {
        // Node::start has already resolved these in tg, inbox order after token_file.
        let mut it = tokens.iter().skip(usize::from(conf.token_file.is_some()));
        let mut peer = |port| {
            it.next().map(|v| Peer {
                port,
                bearer: v.clone(),
            })
        };
        let tg = conf.tg_port.and_then(&mut peer);
        let inbox = conf.inbox_port.and_then(&mut peer);
        let queue = Queue::open(&conf.name, store, conf.daemon_state("inbox")).await?;
        let zone = conf
            .lanes_tz
            .as_deref()
            .filter(|x| !x.is_empty())
            .unwrap_or("Asia/Taipei");
        let mail = Arc::new(Self {
            queue,
            tg,
            inbox,
            http: Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .build()?,
            listed: Mutex::new(Value::Null),
            clock: Clock::new(Some(zone), conf.lanes_tz_label.as_deref()),
            zone: zone.into(),
            ms: conf.lanes_mailbox_read_ms.unwrap_or(4000),
            shown: Mutex::new(None),
        });
        if mail.inbox.is_some() {
            let weak = Arc::downgrade(&mail);
            tokio::spawn(async move {
                let start = tokio::time::Instant::now();
                let mut ticks = tokio::time::interval_at(
                    start + Duration::from_secs(60),
                    Duration::from_secs(60),
                );
                tokio::time::sleep_until(start + Duration::from_secs(15)).await;
                loop {
                    {
                        let Some(m) = weak.upgrade() else { break };
                        m.queue.tick(|e| m.send(e)).await;
                    }
                    ticks.tick().await;
                }
            });
        }
        Ok(mail)
    }
    async fn send(&self, event: Value) -> bool {
        let Some(peer) = &self.tg else { return false };
        matches!(peer.post(&self.http,"/lanes/route",&event,15).await,Ok((200..=299,r)) if yes(&r["target"]))
    }
    pub fn listed(&self, sid: Option<String>) {
        *self.listed.lock().unwrap() = json!({"at":iso(now_ms()),"session":sid})
    }
    pub fn health(&self) -> Value {
        self.listed.lock().unwrap().clone()
    }
    pub async fn view(&self) -> cards::View {
        cards::View::read(&self.clock, self.ms, async {
            if let Some(peer) = &self.inbox {
                if let Ok((200..=299, r)) = peer
                    .post(&self.http, "/lanes/mail-waiting", &json!({}), 15)
                    .await
                {
                    return r;
                }
            }
            Value::Null
        })
        .await
    }
    pub async fn digest(&self) -> Option<cards::View> {
        if self.inbox.is_some() {
            Some(self.view().await)
        } else {
            None
        }
    }
    pub async fn decide(&self, args: &Value) -> Tool {
        let Some(peer) = &self.inbox else {
            return Err("mailbox_decide: this agent has no agent-inbox daemon (LANES_INBOX_PORT is not set); nothing was recorded.".into());
        };
        let mut b = json!({});
        for k in ["id", "decision", "note", "line", "because"] {
            if let Some(v) = args.get(k) {
                b[k] = v.clone()
            }
        }
        let result = match peer.post(&self.http, "/mail/decide", &b, 20).await {
            Ok((status, r)) => match r["text"].as_str() {
                Some(x) if yes(&r["isError"]) => Err(x.to_owned()),
                Some(x) => Ok(x.to_owned()),
                None => Err(format!(
                    "沒有記下：agent-inbox daemon 回 {status}。決定沒有送出，稍後再回一次。"
                )),
            },
            Err(e) => Err(format!(
                "沒有記下：agent-inbox daemon 連不上（{}）。決定沒有送出，稍後再回一次。",
                take(&e, 80)
            )),
        };
        if result.is_ok() {
            main_mail_handled(
                &self.queue.agent,
                num(&args["id"]),
                &["decision", "note"]
                    .iter()
                    .filter(|k| yes(&args[**k]))
                    .map(|k| string(&args[*k]))
                    .collect::<Vec<_>>()
                    .join(" "),
            )
        }
        result
    }
}
// S31 and A56 are supplied by p8 and g3 respectively.
fn main_mail_handled(_agent: &str, _id: i64, _text: &str) {}
fn body_deadline(_body: &str, _sent: i64, _zone: &str) -> Option<(i64, String)> {
    None
}
fn sent_routes(_seat: &Seat, _limit: i64, _rows: &[Value]) -> Vec<String> {
    vec![]
}
fn int_id(v: &Value) -> Option<i64> {
    if let Some(n) = v.as_f64() {
        return (n > 0. && n.fract() == 0.).then_some(n as i64);
    }
    let t = string(v);
    let t = t.trim_start().trim_start_matches('+');
    t[..t.bytes().take_while(u8::is_ascii_digit).count()]
        .parse()
        .ok()
        .filter(|i| *i > 0)
}
pub fn deadline(body: &mut Value) {
    if body["deadline"].is_null() || body["deadline"] == "" {
        body.as_object_mut().unwrap().remove("deadline");
        return;
    }
    if body["deadline"].is_number() {
        return;
    }
    let raw = string(&body["deadline"]);
    let x = raw.trim();
    let mut parts = x.strip_prefix('-').unwrap_or(x).split('.');
    let valid = parts
        .clone()
        .all(|p| !p.is_empty() && p.bytes().all(|c| c.is_ascii_digit()))
        && parts.nth(2).is_none();
    body["deadline"] = if valid {
        serde_json::from_str(x).unwrap_or_else(|_| json!(x.parse::<f64>().ok()))
    } else {
        json!(x)
    }
}
fn hm(v: &Value) -> String {
    if !yes(v) {
        return "—".into();
    }
    let t = string(v);
    parse_iso(&t)
        .map(|ms| iso(ms)[5..16].replace('T', " ") + "Z")
        .unwrap_or(t)
}
fn sent_text(rows: &[Value], routes: Vec<String>) -> String {
    if rows.is_empty() && routes.is_empty() {
        return "你還沒有寄出過信。".into();
    }
    rows.iter()
        .map(|m| {
            let (lane, read) = (&m["lane_read_at"], &m["read_at"]);
            let st = match s(&m["status"]) {
                "unread" => "未讀".into(),
                "lane_read" => format!("車道讀過 {}，主線還沒看", hm(lane)),
                "read" if yes(lane) => format!("主線已讀 {}（車道 {} 先讀）", hm(read), hm(lane)),
                "read" => format!("已讀 {}", hm(read)),
                "checked" if yes(read) => format!(
                    "勾掉了（{}已讀 {}）",
                    if yes(lane) { "主線" } else { "" },
                    hm(read)
                ),
                "checked" if yes(lane) => format!("勾掉了（車道讀過 {}，主線沒打開）", hm(lane)),
                "checked" => "勾掉了（沒打開過）".into(),
                "pushed" => "已送到收件匣".into(),
                x => x.into(),
            };
            format!(
                "#{}｜給 {}｜{}｜期限 {}｜{st}",
                string(&m["id"]),
                s(&m["to"]),
                s(&m["title"]),
                hm(&m["deadline"])
            )
        })
        .chain(routes)
        .collect::<Vec<_>>()
        .join("\n")
}
pub async fn sent(seat: &Seat, member: &Member, args: &Value) -> Tool {
    let lim = int_id(&args["limit"]).unwrap_or(20);
    let (status, r) = member
        .get(
            &format!("/mail/sent?limit={}", lim.min(50)),
            Duration::from_secs(10),
        )
        .await
        .map_err(|e| e.to_string())?;
    if status != 200 {
        return Err(detail(status, &r));
    }
    let rows = arr(&r["sent"]);
    Ok(sent_text(rows, sent_routes(seat, lim, rows)))
}
fn deadline_line(clock: &Clock, parsed: Option<(i64, String)>) -> String {
    parsed
        .map(|(at, phrase)| format!("讀到期限 {}（來自「{phrase}」）。", &clock.local(at)[6..]))
        .unwrap_or_default()
}
pub fn sent_note(seat: &Seat, body: &str, j: &Value) -> String {
    let mail = &seat.lg4_mail;
    let sent =
        parse_iso(j["sent_at"].as_str().unwrap_or(s(&j["created_at"]))).unwrap_or_else(now_ms);
    let mut line = deadline_line(&mail.clock, body_deadline(body, sent, &mail.zone));
    if yes(&j["warning"]) {
        line += &format!("（{}）", string(&j["warning"]))
    }
    if yes(&j["title_truncated"]) {
        line += "標題超過 50 字，已截短，完整標題在內容第一行。"
    }
    line
}
fn detail(status: u16, r: &Value) -> String {
    r["detail"]
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| format!("BTCC {status}"))
}
pub fn validate(args: &Value, lane: bool) -> Result<(i64, Value, Option<String>), String> {
    if lane {
        return Err(
            "只有主線回決定。這件做不下去，整件交給主線（handoff_main）；不能再開第二張卡。".into(),
        );
    }
    let choice = string(&args["decision"]);
    let Some(id) = int_id(&args["id"]).filter(|_| !choice.trim().is_empty()) else {
        return Err(
            "mailbox_decide: id 和 decision 都要填（as_recommended｜changed｜declined）".into(),
        );
    };
    let line = if args["line"].is_null() {
        "mail".into()
    } else {
        string(&args["line"])
    };
    let because = string(&args["because"]);
    let call =
        match line.trim() {
            "mail" => None,
            "call" if because.trim().is_empty() => return Err(
                "呼叫要填 because：晚一小時什麼會壞，或誰正在等。填不出來，這一則是信（line=mail）"
                    .into(),
            ),
            "call" => Some(because.trim().to_string()),
            _ => return Err("mailbox_decide: line 要填 mail 或 call。".into()),
        };
    let mut body = json!({"decision":choice.trim()});
    let note = string(&args["note"]);
    if !note.trim().is_empty() {
        body["note"] = json!(note.trim())
    }
    Ok((id, body, call))
}
async fn record<F: std::future::Future<Output = bool>>(
    id: i64,
    call: Option<String>,
    status: u16,
    mut d: Value,
    emit: impl FnOnce(Value) -> F,
) -> Tool {
    if status != 200 {
        return Err(format!("沒有記下：{}", detail(status, &d)));
    }
    let mut said = format!("#{id} 記下決定：{}。", decision::verdict(&d));
    if let Some(b) = call.filter(|_| {
        !yes(&d["from_lane"]) && !decision::waived(&d["card"], d["no_reply"] == true, &d)
    }) {
        d["delivery"] = json!({"line":"call","because":b});
        said += "回覆原寄件人時走呼叫。"
    }
    let who = decision::who(&d);
    if emit(decision::event(&d)).await {
        Ok(format!("{said}已交給 {who} 接著做完，它會向 Joey 回報。"))
    } else {
        Ok(format!(
            "{said}分流器現在連不上，決定排著，連上就交給 {who}；不用再回一次。"
        ))
    }
}
async fn inbox_decide(seat: &Seat, args: &Value) -> Tool {
    let (id, body, call) = validate(args, false)?;
    let member = seat.member.as_ref().ok_or("這隻 agent 沒有接 Onsen")?;
    let (status, d) = member
        .request(
            Method::POST,
            &format!("/mail/{id}/decide"),
            Some(&body),
            None,
            Duration::from_secs(15),
        )
        .await
        .map_err(|e| format!("tool error: {}", take(&e.to_string(), 200)))?;
    let m = &seat.lg4_mail;
    record(id, call, status, d, |e| m.queue.emit(e, |ev| m.send(ev))).await
}
pub async fn decide_http(
    State(p): State<Arc<Port>>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    if p.role != "inbox" {
        return StatusCode::NOT_FOUND.into_response();
    }
    let seat = match p.node.seat(&p.agent, &headers) {
        Ok(x) => x,
        Err(r) => return r,
    };
    let args = serde_json::from_slice(&body).unwrap_or(json!({}));
    let result = inbox_decide(seat, &args).await;
    Json(json!({"isError":result.is_err(),"text":result.unwrap_or_else(|e|e)})).into_response()
}
pub async fn waiting_http(
    State(p): State<Arc<Port>>,
    headers: HeaderMap,
    _body: axum::body::Bytes,
) -> Response {
    if p.role != "inbox" {
        return StatusCode::NOT_FOUND.into_response();
    }
    let seat = match p.node.seat(&p.agent, &headers) {
        Ok(x) => x,
        Err(r) => return r,
    };
    let result = match &seat.member {
        None => {
            json!({"ok":false,"why":"this agent-inbox daemon does not read the mailbox for the router"})
        }
        Some(m) => match m.get("/mail/list", Duration::from_secs(15)).await {
            Ok((200, r)) if r["mail"].is_array() => {
                json!({"ok":true,"items":cards::waiting(&r["mail"],now_ms())})
            }
            Ok((status, _)) => json!({"ok":false,"why":format!("BTCC {status}")}),
            Err(_) => json!({"ok":false,"why":"BTCC 連不上"}),
        },
    };
    Json(result).into_response()
}
pub fn list(tools: &mut Rows) {
    if let Some(t) = arr(&crate::tools::defs("tg")["tools"])
        .iter()
        .find(|t| t["name"] == "mailbox_decide")
    {
        tools.push(t.clone())
    }
}

pub async fn mcp_decide(seat: &Seat, msg: &Value) -> Option<Value> {
    let r = seat.lg4_mail.decide(&msg["params"]["arguments"]).await;
    let result = match r {
        Ok(text) => json!({"content":[{"type":"text","text":text}]}),
        Err(text) => json!({"content":[{"type":"text","text":text}],"isError":true}),
    };
    Some(json!({"jsonrpc":"2.0","id":msg.get("id").filter(|id|!id.is_null())?,"result":result}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn wire_deadline_independent_of_body() {
        let mut b = json!({"deadline":"6","body":"請 20 分鐘內交稿"});
        deadline(&mut b);
        assert_eq!(b["deadline"], 6);
        let sent = parse_iso("2026-12-01T02:00:00Z").unwrap();
        assert_eq!(
            deadline_line(
                &Clock::new(None, None),
                Some((sent + 1200000, "20 分鐘內".into()))
            ),
            "讀到期限 10:20（來自「20 分鐘內」）。"
        );
        let text = sent_text(
            &[
                json!({"status":"lane_read","lane_read_at":iso(sent),"card":{"decide":"secret question"}}),
            ],
            vec!["route".into()],
        );
        assert!(
            text.contains("車道讀過 12-01 02:00Z，主線還沒看")
                && !text.contains("question")
                && text.ends_with("route")
        )
    }
    #[tokio::test]
    async fn queue_reopens_and_never_polls_due() {
        let dir = std::env::temp_dir().join(uuid());
        std::fs::create_dir(&dir).unwrap();
        let db = dir.join("node.db");
        let store = Store::open(&db).unwrap();
        let q = Queue::open("x", store.clone(), None).await.unwrap();
        for i in [2, 3, 2] {
            assert!(!q.emit(json!({"id":i}), |_| async { false }).await)
        }
        let other = Queue::open("y", store, None).await.unwrap();
        assert!(other.saved.lock().await.pending.is_empty());
        drop(other);
        drop(q);
        let q = Queue::open("x", Store::open(&db).unwrap(), None)
            .await
            .unwrap();
        let mut log = vec![];
        assert_eq!(
            q.tick(|e| {
                log.push(num(&e["id"]));
                async { true }
            })
            .await,
            (2, 0)
        );
        assert_eq!(log, [2, 3]);
        assert!(Queue::open("x", q.store.clone(), None)
            .await
            .unwrap()
            .saved
            .lock()
            .await
            .pending
            .is_empty());
        drop(q);
        let _ = std::fs::remove_dir_all(dir);
    }
    #[tokio::test]
    async fn validation_precedes_record_and_result_precedes_emit() {
        let mut a =
            json!({"id":8,"decision":"changed","note":" 改到週四 ","line":"call","because":"   "});
        assert!(validate(&a, false).is_err());
        a["because"] = json!(" 有人在等 ");
        let (id, mut body, call) = validate(&a, false).unwrap();
        assert_eq!(body, json!({"decision":"changed","note":"改到週四"}));
        body["id"] = json!(id);
        let r = record(id, call, 200, body, |e| async move {
            assert_eq!(e["delivery"]["because"], "有人在等");
            false
        })
        .await
        .unwrap();
        assert!(r.ends_with("不用再回一次。"));
        let j = json!({"id":1,"decision":"as_recommended","lane":"kot.mail.1","thread":"kot#t-1"});
        let r = record(1, None, 200, j, |_| async { true }).await.unwrap();
        assert_eq!(
            r,
            "#1 記下決定：照建議。已交給 kot.mail.1（kot#t-1） 接著做完，它會向 Joey 回報。"
        );
        assert_eq!(
            record(1, None, 409, json!({"detail":"重複"}), |_| async {
                unreachable!()
            })
            .await
            .unwrap_err(),
            "沒有記下：重複"
        )
    }
    #[tokio::test]
    async fn local_router_drains_at_tick() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let router = axum::Router::new().route(
            "/lanes/route",
            axum::routing::post(|Json(ev): Json<Value>| async move {
                assert_eq!(ev["id"], "mail-decision-8");
                Json(json!({"target":"ledger"}))
            }),
        );
        let handle = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let mut conf: AgentConf = toml::from_str("name='x'").unwrap();
        conf.tg_port = Some(port);
        let mail = Mail::start(
            &conf,
            Store::open(std::path::Path::new(":memory:")).unwrap(),
            &[uuid()],
        )
        .await
        .unwrap();
        mail.queue
            .emit(decision::event(&json!({"id":8})), |_| async { false })
            .await;
        assert_eq!(mail.queue.tick(|ev| mail.send(ev)).await, (1, 0));
        handle.abort()
    }
}

use crate::agent::{Answer, HookEvent};
use std::sync::atomic::{AtomicBool, Ordering};
pub fn accepted(ev: &HookEvent) {
    if let Some(flag) = &ev.lg4_accepted {
        flag.store(true, Ordering::Release)
    }
}
fn hook_name(ev: &HookEvent) -> &str {
    if ev.hook_event_name.is_empty() {
        &ev.event
    } else {
        &ev.hook_event_name
    }
}
pub fn context_hook(seat: &Seat, ev: &HookEvent) -> bool {
    seat.lg4_mail.inbox.is_some()
        && !ev.sub
        && ev.agent_id.is_none()
        && matches!(hook_name(ev), "SessionStart" | "UserPromptSubmit")
}
async fn watch_line(_seat: &Seat) -> String {
    String::new()
}
pub async fn hook(seat: &Seat, mut ev: HookEvent, native: bool) -> Value {
    let mail = &seat.lg4_mail;
    let name = hook_name(&ev).to_owned();
    let start = name == "SessionStart";
    let show = matches!(ev.source.as_deref(), Some("startup" | "clear" | "compact"));
    let clear = start && ev.source.as_deref() == Some("clear");
    let sid = ev.session_id.clone().unwrap_or_default();
    let flag = Arc::new(AtomicBool::new(false));
    ev.lg4_accepted = Some(flag.clone());
    let answer = seat.handle.hook(ev).await;
    let mut result = json!({});
    if let Answer::Session(ok) = answer {
        if !native {
            result["accepted"] = json!(ok)
        }
        if !ok {
            return result;
        }
    } else if !flag.load(Ordering::Acquire) {
        return result;
    }
    let show_rules = {
        let mut shown = mail.shown.lock().unwrap();
        let show = if start {
            show
        } else {
            shown.as_deref() != Some(&sid)
        };
        if show {
            *shown = Some(sid.clone())
        } else if start {
            *shown = None
        }
        show
    };
    let reminder = if let Answer::Context(text) = answer {
        text
    } else {
        String::new()
    };
    let text = if show_rules {
        let mut rules = prompt::main_rules(&seat.name, &sid, 2700);
        if !reminder.is_empty() {
            rules.push('\n');
            rules += &reminder
        }
        cards::with_mailbox(Some(rules), true, clear, mail.view(), watch_line(seat))
            .await
            .unwrap_or_default()
    } else {
        reminder
    };
    if !text.is_empty() {
        if native {
            result["hookSpecificOutput"] = json!({"hookEventName":name,"additionalContext":text})
        } else {
            result["additionalContext"] = json!(text)
        }
    }
    result
}
