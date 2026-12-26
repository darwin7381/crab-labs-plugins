//! A45–A47. Launch cards, mailbox and main registration context.
use super::*;
use crate::{
    agent::{Answer, HookEvent},
    config::AgentConf,
    http::Seat,
    now_ms,
    onsen::Member,
    store::Store,
};
use std::future::Future;
use std::{
    collections::VecDeque,
    path::Path,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
};

pub const NO_FOCUS: &str = "（主線還沒有寫焦點卡。）";
pub fn focus(dir: &Path) -> Option<String> {
    let t = std::fs::read_to_string(dir.join("focus.md")).ok()?;
    let t = t.trim();
    (!t.is_empty() && t != NO_FOCUS).then(|| t.to_owned())
}
pub fn boundary(agent: &str, dir: &Path) -> V {
    let raw = std::fs::read_to_string(dir.join("boundary.md")).unwrap_or_default();
    let file = !raw.trim().is_empty();
    let body = if file {
        let start = raw[..raw.len() - raw.trim_start().len()]
            .rfind('\n')
            .map_or(0, |n| n + 1);
        raw[start..].trim_end()
    } else {
        "- （還沒有）"
    };
    let text = format!("{}\n{body}", words::CARD.replace("${agent}", agent));
    json!({"lines":text.split('\n').count(),"hash":file.then(||fingerprint(&raw)),"source":if file{"file"}else{"default"},"text":text})
}
/// Include after 此刻 and recent chat and before the previous ledger summary.
/// None reads from disk, Some(null) explicitly omits the boundary.
pub fn launch_cards(agent: &str, dir: &Path, state: &mut V, provided: Option<V>) -> String {
    let mut block = format!(
        "\n# 焦點卡（主線寫的，你只能讀）\n{}",
        focus(dir).as_deref().unwrap_or(NO_FOCUS)
    );
    let mut card = provided.unwrap_or_else(|| boundary(agent, dir));
    if let Some(text) = card["text"].as_str() {
        block.push_str("\n\n");
        block.push_str(text);
        card.as_object_mut().unwrap().remove("text");
        state["boundary"] = card;
    }
    block
}
pub fn long_card(state: &mut V, messages: &[V]) -> Option<(String, i64)> {
    let b = &state["boundary"];
    let hash = s(&b["hash"]).to_string();
    if hash.is_empty()
        || n(&b["lines"]) <= 40
        || arr(&state["boundary_told"]).iter().any(|v| v == &hash)
    {
        return None;
    }
    if messages.iter().any(|r| {
        r["kind"] == "digest"
            && matches!(s(&r["state"]), "offered" | "bound" | "done")
            && r["boundary_card"] == hash
    }) {
        let mut told = arr(&state["boundary_told"]).to_vec();
        told.push(json!(hash));
        state["boundary_told"] = V::Array(told.split_off(told.len().saturating_sub(50)));
        return None;
    }
    Some((hash, n(&b["lines"])))
}
pub fn tool_what(v: &V) -> String {
    for k in [
        "command",
        "file_path",
        "notebook_path",
        "path",
        "url",
        "pattern",
        "query",
        "description",
        "title",
        "to",
        "text",
        "prompt",
    ] {
        let t = fold(s(&v[k]));
        if t.is_empty() {
            continue;
        }
        let t = pattern::replace(
            r#"(?i)(authorization:\s*(?:bearer\s+|basic\s+)?|bearer\s+|(?:token|key|secret|password|passwd|api[_-]?key)\s*[=:]\s*)[^\s"']+"#,
            &t,
            |m| format!("{}…", m[1]),
        );
        let t = pattern::replace(
            r"\b(?:sk|pk|rk|ghp|gho|xox[abps]|AIza|mesh)[-_][A-Za-z0-9_\-]{8,}",
            &t,
            |_| "…".into(),
        );
        return pattern::replace("[A-Za-z0-9_-]{32,}", &t, |_| "…".into());
    }
    String::new()
}
pub fn newest(
    g: &V,
    tool: &V,
    reply: &V,
    focus: Option<&str>,
    turn_at: &str,
    max: usize,
) -> String {
    let mut parts = vec![];
    if !tool.is_null() || yes(&g["tool_open"]) {
        let name = if tool.is_null() {
            st(&g["tool_open"])
        } else {
            st(&tool["name"])
        };
        let mut w = format!(
            "正在用 {}",
            pattern::replace("^mcp__.*__", &name, |_| String::new())
        );
        let what = tool_what(&tool["input"]);
        if !what.is_empty() {
            w += &format!("：{what}")
        }
        if yes(&tool["at"]) {
            w += &format!("（自 {} 起）", hhmm(s(&tool["at"])))
        }
        parts.push(clip(&w, 110));
    }
    if yes(reply) && s(&reply["at"]) >= turn_at {
        let t = pattern::replace(r"\s*\n\s*", s(&reply["text"]), |_| " ⏎ ".into());
        parts.push(clip(
            &format!("最近回 Joey（{}）：{t}", hhmm(s(&reply["at"]))),
            110,
        ));
    }
    let f = focus
        .unwrap_or_default()
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .take(3)
        .collect::<Vec<_>>()
        .join(" / ");
    if !f.is_empty() {
        parts.push(clip(&format!("焦點卡：{f}"), 90))
    }
    clip(&parts.join("；"), max)
}

#[derive(Debug, Default, Clone)]
pub struct Mailbox {
    pub lines: Vec<String>,
    pub cards: Vec<V>,
}
impl Mailbox {
    pub fn context(&self) -> String {
        if self.lines.is_empty() {
            "〔信箱〕現在沒有等你決定的件。".into()
        } else {
            self.lines.join("\n")
        }
    }
}
pub fn waiting(mail: &[V], now: i64) -> V {
    let items:Vec<_>=mail.iter().filter(|m|yes(&m["card"])&&!yes(&m["decision"])&&m["status"]!="checked").map(|m|{
        let deadline=st(&m["card"]["deadline"]);
        json!({"id":n(&m["id"]),"title":st(&m["title"]),"decide":st(&m["card"]["decide"]),"deadline":deadline,"overdue":parse(&deadline).is_some_and(|v|v<now)})
    }).collect();
    json!({"ok":true,"items":items})
}
pub fn view(reply: &V, timeout_ms: u64) -> Mailbox {
    let items = arr(&reply["items"]);
    let mut out = Mailbox::default();
    if !yes(&reply["ok"]) || !reply["items"].is_array() {
        let why = if reply == "timeout" {
            format!("{} 秒內沒有回應", timeout_ms.saturating_add(500) / 1000)
        } else if yes(&reply["why"]) {
            cut(&st(&reply["why"]), 120).into()
        } else {
            "agent-inbox daemon 沒有回應".into()
        };
        out.lines.push(format!(
            "〔信箱〕等你決定的件現在讀不到（{why}）；用 mailbox_list 看。"
        ));
        return out;
    }
    if items.is_empty() {
        return out;
    }
    out.lines.push(format!("〔信箱有 {} 件等你決定（從信箱讀的；等得起的不會單獨叫醒你，快到期才會；用 mailbox_decide 回，要看卡用 mailbox_open）〕",items.len()));
    for m in items.iter().take(10) {
        out.cards.push(m["id"].clone());
        let title = if yes(&m["title"]) {
            format!("「{}」", clip(&st(&m["title"]), 60))
        } else {
            String::new()
        };
        let deadline = if yes(&m["deadline"]) {
            stamp(&st(&m["deadline"]))
        } else {
            "—".into()
        };
        out.lines.push(format!(
            "• #{}{title}｜要你決定：{}｜期限 {deadline}{}",
            st(&m["id"]),
            clip(&alt(&m["decide"], "（卡上沒寫）"), 160),
            if yes(&m["overdue"]) {
                "（已過期）"
            } else {
                ""
            }
        ));
    }
    if items.len() > 10 {
        out.lines
            .push(format!("另有 {} 件：用 mailbox_list 看", items.len() - 10))
    }
    out
}
async fn mail_waiting(member: Option<&Member>, agent: &str) -> V {
    let Some(m) = member else {
        return json!({"ok":false,"why":"this agent-inbox daemon does not read the mailbox for the router"});
    };
    let unreachable = || json!({"ok":false,"why":"BTCC 連不上"});
    let Some(key) = m.credential() else {
        return unreachable();
    };
    let Ok(response) = m
        .net
        .http
        .get(format!("{}/mail/list", m.net.base))
        .bearer_auth(key)
        .header("Content-Type", "application/json")
        .header("User-Agent", format!("agent-inbox/{agent}"))
        .timeout(Duration::from_secs(10))
        .send()
        .await
    else {
        return unreachable();
    };
    let status = response.status().as_u16();
    if status == 200 {
        if let Ok(body) = response.json::<V>().await {
            if let Some(mail) = body["mail"].as_array() {
                return waiting(mail, now_ms());
            }
        }
    }
    json!({"ok":false,"why":format!("BTCC {status}")})
}
pub async fn mail_route(
    axum::extract::State(port): axum::extract::State<Arc<crate::http::Port>>,
    headers: axum::http::HeaderMap,
    _body: axum::body::Bytes,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    let seat = match port.node.seat(&port.agent, &headers) {
        Ok(s) => s,
        Err(e) => return e,
    };
    if port.role != "inbox" {
        return axum::http::StatusCode::NOT_FOUND.into_response();
    }
    axum::Json(mail_waiting(seat.member.as_deref(), &port.agent).await).into_response()
}
pub async fn mailbox(read: impl Future<Output = V>, timeout: u64) -> Mailbox {
    view(
        &tokio::time::timeout(Duration::from_millis(timeout), read)
            .await
            .unwrap_or(json!("timeout")),
        timeout,
    )
}
pub async fn seat_mailbox(seat: &Seat) -> Mailbox {
    mailbox(
        mail_waiting(seat.member.as_deref(), &seat.name),
        seat.lanes.read_ms,
    )
    .await
}

pub fn rules(agent: &str, sid: &str, countdown: bool, wait_s: u64) -> String {
    words::RULES
        .replace(
            "${countdown}",
            if countdown { words::COUNTDOWN } else { "" },
        )
        .replace("${agent}", agent)
        .replace(
            "${minutes}",
            &((wait_s.saturating_add(30) / 60).max(1)).to_string(),
        )
        .replace("${sid}", sid)
}
pub fn not_main(agent: &str, reasons: &str) -> String {
    format!("[lanes] 注意：你不是 {agent} 的主線（{reasons}）。你不會收到 Joey 的訊息或 mesh 訊息，也不要用 reply / send_to_agent 代替主線發言。")
}
fn watch_line(names: &[String]) -> String {
    let t = if names.is_empty() {
        "你派出去的子 agent 和分身在做什麼：watch()；回看跟 Joey 講過的話：chat_history。".into()
    } else {
        format!("你有 {} 位下屬（{}）。看他們的現況用 watch()，看某一位最近幾分鐘用 watch(member, minutes)，回看跟 Joey 講過的話用 chat_history。不用翻他們的紀錄檔或進度檔。",names.len(),names.join("、"))
    };
    t + "（watch、chat_history 是延遲載入的工具：看不到就先用 ToolSearch 取它的名字。）"
}
#[derive(Default)]
pub struct Versions {
    pub hook: V,
    warned: VecDeque<String>,
}
impl Versions {
    pub fn observe(&mut self, sid: &str, v: &V, daemon: &str) {
        let ver = v.as_str().filter(|v| {
            (1..=64).contains(&v.len())
                && v.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_.+-".contains(&c))
        });
        if self.hook["session_id"] == sid && self.hook["version"].as_str() == ver {
            return;
        }
        self.hook = json!({"session_id":sid,"version":ver,"daemon_version":daemon,"status":match ver{None=>"unknown",Some(x) if x==daemon=>"ok",_=>"mismatch"}});
        if ver != Some(daemon) && !self.warned.iter().any(|i| i == sid) {
            tracing::warn!(
                "lanes: main hook version {}, daemon {daemon} session={sid}",
                ver.unwrap_or("missing")
            );
            if self.warned.len() == 50 {
                self.warned.pop_front();
            }
            self.warned.push_back(sid.into());
        }
    }
}
struct Registry {
    store: Store,
    agent: String,
    versions: Mutex<Versions>,
}
pub struct MainContext {
    registry: Arc<Registry>,
    pub epoch: AtomicU64,
    read_ms: u64,
    countdown: bool,
    wait_s: u64,
    desk: tokio::sync::Mutex<Option<(i64, Vec<String>)>>,
    pub mentions: Arc<mentions::Mentions>,
    pub service: service::Service,
    pub idle_confirm_ms: i64,
    pub main_stuck_ms: i64,
    pub topic_sweep_ms: u64,
    pub newest_ms: i64,
    pub chat_timeout_ms: u64,
    pub calls: calls::Take,
    pub extras: std::sync::OnceLock<Arc<dyn Extras>>,
}
#[derive(Clone)]
pub struct Ticket {
    registry: Arc<Registry>,
    plan: Arc<Mutex<Option<Plan>>>,
}
#[derive(Debug, PartialEq)]
struct Plan {
    sid: String,
    pid: i64,
    start: bool,
    show: bool,
    clear: bool,
}

impl Registry {
    async fn mark(&self, name: &str, source: &str, sid: &str) -> bool {
        let agent = self.agent.clone();
        let sid = sid.to_owned();
        let prompt = name == "UserPromptSubmit";
        let carry = name == "SessionStart" && matches!(source, "startup" | "clear" | "compact");
        self.store.call(move |db| {
            if prompt {
                let matched:bool=db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM lr3_rules WHERE agent=? AND rules_shown=?)",
                    (&agent,&sid), |r|r.get(0))?;
                if matched {return Ok(false)}
            }
            let next=(carry||prompt).then_some(&sid);
            db.execute("INSERT INTO lr3_rules(agent,rules_shown) VALUES(?,?) ON CONFLICT(agent) DO UPDATE SET rules_shown=excluded.rules_shown",(&agent,next))?;
            Ok(prompt||carry)
        }).await.unwrap_or(carry||prompt)
    }
}
/// Run only after agent.rs has accepted a non-sub main hook. Order the mark
/// with the registration, leaving all remote lookups to the HTTP task.
pub async fn accepted(ev: &HookEvent, name: &str, session: Option<&str>, pid: Option<i64>) {
    let Some(ticket) = &ev.lr3_rules else { return };
    let Some(sid) = ev.session_id.as_deref().or(session) else {
        return;
    };
    let start = name == "SessionStart";
    if !start && session.is_some_and(|s| s != sid) {
        return;
    }
    if ev.session_id.is_some() && ev.pid == pid && pid.is_some() {
        ticket
            .registry
            .versions
            .lock()
            .unwrap()
            .observe(sid, &ev.hook_version, "1.59.71");
    }
    if !matches!(name, "SessionStart" | "UserPromptSubmit" | "PreCompact") {
        return;
    }
    let src = ev.source.as_deref().unwrap_or_default();
    let show = ticket.registry.mark(name, src, sid).await;
    if show || name == "UserPromptSubmit" {
        *ticket.plan.lock().unwrap() = Some(Plan {
            sid: sid.into(),
            pid: ev.pid.unwrap_or(0),
            start,
            show,
            clear: start && src == "clear",
        });
    }
}
/// Watch ownership and consuming the process-specific restart note stay
/// with the watch and shell-view writers.
pub trait Extras: Send + Sync {
    fn main_event(&self, _event: &HookEvent) -> Result<(), String> {
        Ok(())
    }
    fn watch_names(&self) -> std::pin::Pin<Box<dyn Future<Output = Vec<String>> + Send + '_>> {
        Box::pin(async { vec![] })
    }
    fn restart_note(&self, _pid: i64, _sid: &str) -> String {
        String::new()
    }
}
impl Extras for service::NotInstalled {}

impl MainContext {
    pub fn new(conf: &AgentConf, store: Store) -> Self {
        Self {
            registry: Arc::new(Registry {
                agent: conf.name.clone(),
                store,
                versions: Mutex::default(),
            }),
            epoch: AtomicU64::new(0),
            desk: Default::default(),
            mentions: mentions::Mentions::new(conf),
            service: Default::default(),
            idle_confirm_ms: conf.lanes_main_idle_confirm_ms.unwrap_or(4000),
            main_stuck_ms: conf.lanes_main_stuck_ms.unwrap_or(600_000),
            topic_sweep_ms: conf.lanes_topic_sweep_ms.unwrap_or(3000),
            newest_ms: (conf
                .lanes_main_doing_newest_min
                .filter(|m| m.is_finite())
                .unwrap_or(10.0)
                .max(0.0)
                * 60_000.0) as i64,
            chat_timeout_ms: conf.lanes_main_chat_timeout_ms.unwrap_or(3000).max(100),
            calls: Default::default(),
            extras: Default::default(),
            read_ms: conf.lanes_mailbox_read_ms.unwrap_or(4000),
            countdown: on(
                conf.lanes_countdown.as_deref().unwrap_or("nestor"),
                &conf.name,
            ),
            wait_s: conf.lanes_defer_max_wait_s.map(|n| if n.is_finite() && n > 0.0 { n as u64 } else { 0 }).unwrap_or(2700),
        }
    }
    pub fn version(&self) -> V {
        self.registry.versions.lock().unwrap().hook.clone()
    }
    fn extras(&self) -> &dyn Extras {
        self.extras
            .get()
            .map(Arc::as_ref)
            .unwrap_or(&service::NotInstalled)
    }
    async fn watch(&self) -> String {
        let mut desk = self.desk.lock().await;
        if desk.as_ref().is_none_or(|(t, _)| now_ms() - t >= 60_000) {
            let names = self.extras().watch_names().await;
            *desk = Some((now_ms(), names));
        }
        watch_line(&desk.as_ref().unwrap().1)
    }
    pub async fn hook(&self, seat: &Seat, mut ev: HookEvent) -> Answer {
        if let Err(e) = self.extras().main_event(&ev) {
            tracing::error!("lanes: main event observer failed: {e}");
        }
        self.epoch.fetch_add(1, Ordering::Relaxed);
        let sid = ev.session_id.clone().unwrap_or_default();
        let ticket = Ticket {
            registry: self.registry.clone(),
            plan: Default::default(),
        };
        ev.lr3_rules = Some(ticket.clone());
        let answer = seat.handle.hook(ev).await;
        let Some(plan) = ticket.plan.lock().unwrap().take() else {
            return answer;
        };
        let mut parts = vec![];
        if !matches!(
            answer,
            Answer::Session(true) | Answer::Context(_) | Answer::Nothing
        ) {
            return answer;
        }
        if plan.show {
            parts.push(rules(&seat.name, &plan.sid, self.countdown, self.wait_s))
        }
        if let Answer::Context(text) = &answer {
            parts.push(text.clone())
        }
        if plan.show {
            let (mail, watch) = tokio::join!(
                async {
                    if plan.clear {
                        String::new()
                    } else {
                        seat_mailbox(seat).await.context()
                    }
                },
                self.watch()
            );
            parts.extend([mail, watch]);
        }
        parts.push(self.extras().restart_note(plan.pid, &sid));
        let text = parts
            .into_iter()
            .filter(|v| !v.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        if text.is_empty() {
            return answer;
        }
        if plan.start {
            Answer::Check(json!({"accepted":true,"additionalContext":text}))
        } else {
            Answer::Context(text)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn each_run_and_boundary_revision() {
        let dir = std::env::temp_dir().join(crate::onsen::uuid());
        std::fs::create_dir(&dir).unwrap();
        let mut state = json!({});
        for _ in 0..2 {
            let t = launch_cards("ada", &dir, &mut state, None);
            assert!(t.contains(NO_FOCUS) && t.ends_with("- （還沒有）"));
            assert_eq!(state["boundary"]["source"], "default");
        }
        let raw = format!("\n  - 案例七\n{}", "- 改\n".repeat(29));
        std::fs::write(dir.join("boundary.md"), raw).unwrap();
        let t = launch_cards("ada", &dir, &mut state, None);
        assert!(t.contains("3. 只有主對話才知道的事") && t.contains("照判例）：\n  - 案例七"));
        let (hash, count) = long_card(&mut state, &[]).unwrap();
        assert_eq!(count, 41);
        assert_eq!(fingerprint("abc"), "ba7816bf8f01cfea");
        assert!(long_card(
            &mut state,
            &[json!({"kind":"digest","state":"offered","boundary_card":hash})]
        )
        .is_none());
        assert!(long_card(&mut state, &[]).is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn tool_redacts_before_clipping() {
        assert_eq!(
            tool_what(
                &json!({"command":"  key=example  bearer x  \n sk-abcdefgh ","path":"ignored"})
            ),
            "key=… bearer … …"
        );
        assert_eq!(clip(" 𐐀   a b", 4), "𐐀 …");
    }
    #[test]
    fn cards_and_deadline() {
        let mail:Vec<_>=(1..=13).map(|id|json!({"id":id,"card":{"deadline":crate::onsen::iso(2000)},"status":if id==13{"checked"}else{"new"}})).collect();
        let v = view(&waiting(&mail, 2000), 4000);
        assert_eq!(v.cards, (1..=10).map(|x| json!(x)).collect::<Vec<_>>());
        assert!(
            v.context().contains("12 件")
                && v.context().contains("另有 2 件")
                && !v.context().contains("已過期")
        );
        assert!(view(&waiting(&mail, 2001), 4000)
            .context()
            .contains("已過期"));
        assert_eq!(
            view(&waiting(&[], 1), 4000).context(),
            "〔信箱〕現在沒有等你決定的件。"
        );
        assert!(view(&json!("timeout"), 4000)
            .context()
            .contains("4 秒內沒有回應"));
    }
    #[tokio::test]
    async fn timeout_has_no_cards() {
        let v = mailbox(std::future::pending(), 1).await;
        assert_eq!(v.lines.len(), 1);
        assert!(v.cards.is_empty());
    }
    #[tokio::test]
    async fn registration_compaction_and_scope() {
        let store = Store::open(Path::new(":memory:")).unwrap();
        for agent in ["alpha", "beta"] {
            let r = Registry {
                agent: agent.into(),
                store: store.clone(),
                versions: Mutex::default(),
            };
            assert!(!r.mark("SessionStart", "resume", "s7").await);
            assert!(r.mark("UserPromptSubmit", "", "s7").await);
            assert!(!r.mark("UserPromptSubmit", "", "s7").await);
            assert!(!r.mark("PreCompact", "", "s7").await);
            assert!(r.mark("SessionStart", "compact", "s7").await);
            assert!(!r.mark("UserPromptSubmit", "", "s7").await);
            assert!(r.mark("SessionStart", "clear", "s8").await);
        }
        let t = rules("ada", "s7", false, 2700);
        assert!(!t.contains("countdown") && !t.contains('$'));
        let lines = t.lines().collect::<Vec<_>>();
        let f = lines.iter().position(|l| l.contains("維護焦點卡")).unwrap();
        assert!(
            lines[f + 1].starts_with("- 邊界卡")
                && lines[f + 2].contains("決定卡")
                && lines[f + 3].contains("最晚 45 分鐘")
        );
        assert!(rules("nestor", "s7", true, 2700).contains("最長 15 分鐘"));
    }
}

#[tokio::test]
async fn enrich_accepted_hooks_only() {
    #[derive(Default)]
    struct Desk(AtomicU64);
    impl Extras for Desk {
        fn watch_names(&self) -> std::pin::Pin<Box<dyn Future<Output = Vec<String>> + Send + '_>> {
            self.0.fetch_add(1, Ordering::Relaxed);
            Box::pin(async { vec!["Ada".into(), "Lin".into()] })
        }
        fn restart_note(&self, pid: i64, sid: &str) -> String {
            if pid == std::process::id() as i64 && sid == "s7" {
                "restart".into()
            } else {
                String::new()
            }
        }
    }
    let (node, dir) = super::test_node().await;
    let seat = node.seat("test", &Default::default()).ok().unwrap();
    let lanes = &seat.lanes;
    let desk = Arc::new(Desk::default());
    assert!(lanes.extras.set(desk.clone()).is_ok());
    let ev = |name: &str, source: &str, sub: bool| HookEvent {
        event: name.to_owned(),
        source: Some(source.to_owned()),
        session_id: Some("s7".into()),
        pid: Some(std::process::id().into()),
        hook_version: json!("1.59.71"),
        sub,
        ..Default::default()
    };
    assert_eq!(
        lanes.hook(seat, ev("SessionStart", "startup", true)).await,
        Answer::Nothing
    );
    assert_eq!(
        lanes.hook(seat, ev("SessionStart", "resume", false)).await,
        Answer::Session(true)
    );
    assert_eq!(desk.0.load(Ordering::Relaxed), 0);
    let prompt = || lanes.hook(seat, ev("UserPromptSubmit", "", false));
    let Answer::Context(block) = prompt().await else {
        panic!("first prompt lacks context")
    };
    assert!(block.starts_with("[lanes] 你是 test 的主線"));
    assert!(
        block.contains("〔信箱〕") && block.contains("Ada、Lin") && block.ends_with("\nrestart")
    );
    assert_eq!(prompt().await, Answer::Context("restart".into()));
    lanes.hook(seat, ev("PreCompact", "", false)).await;
    let Answer::Check(start) = lanes.hook(seat, ev("SessionStart", "compact", false)).await else {
        panic!("compact lost context")
    };
    assert_eq!(start["additionalContext"], block);
    assert_eq!(prompt().await, Answer::Context("restart".into()));
    let Answer::Check(start) = lanes.hook(seat, ev("SessionStart", "clear", false)).await else {
        panic!("clear lost context")
    };
    let clear = s(&start["additionalContext"]);
    assert!(clear.contains("Ada、Lin") && !clear.contains("〔信箱〕"));
    assert_eq!(desk.0.load(Ordering::Relaxed), 1);
    assert_eq!(lanes.epoch.load(Ordering::Relaxed), 8);
    assert_eq!(lanes.version()["status"], "ok");
    std::fs::remove_dir_all(dir).unwrap()
}
