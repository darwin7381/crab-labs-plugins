//! A54–A56. A self-control needs both the requesting MCP main and the
//! corresponding waiting Onsen item. Neither binding survives a process restart.
#![allow(dead_code)] // A5/A17, status and slash adapters are installed at integration.
use crate::{
    agent::Status,
    cmd2_resume::space,
    cmd2_starts::{Cancel, Starts},
    cmd2_time::parse_iso,
    http::{Node, Seat},
    now_ms,
    onsen::{encode, Member},
    tools,
};
use futures_util::future::BoxFuture;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};
use tokio::sync::{mpsc, watch};

const NO_CONTROL: &str = "此處無法要求主線清對話或重啟。";
const NOT_MAIN: &str = "只有登記中的主線能要求清對話或重啟自己。";
const NO_TURN: &str = "無法確認主線目前的回合，沒有送出。";
const BAD_ARGS: &str = "只收 /clear 或 /restart 和 1–500 字的原因。";
const NO_CONFIRMATION: &str = "未收到 Onsen 的確認，請查收件。";
const CHANGED: &str = "主線或回合已變動";

fn tool() -> Value {
    json!({
        "name":"self_control",
        "description":"只限主線。請 Onsen 在本回合結束後清除自己的對話（/clear）或重啟自己（/restart）。先寫完交接，原因會記在 Onsen。",
        "inputSchema":{"type":"object","additionalProperties":false,"properties":{
            "command":{"type":"string","enum":["/clear","/restart"]},
            "reason":{"type":"string","minLength":1,"maxLength":500}
        },"required":["command","reason"]}
    })
}

fn enabled(node: &Node, seat: &Seat, role: &str) -> bool {
    role != "inbox"
        && seat.member.is_some()
        && node
            .conf
            .agents
            .iter()
            .any(|a| a.name == seat.name && a.tmux.as_deref() != Some(""))
}
pub(crate) fn list(node: &Node, seat: &Seat, role: &str, sid: Option<&str>, main: bool) -> Value {
    let mut list = if main {
        tools::list(seat, role)
    } else {
        json!([])
    };
    if main && enabled(node, seat, role) && seat.handle.cmd2_controls.is_mapped(sid) {
        if let Some(items) = list.as_array_mut() {
            items.push(tool())
        }
    }
    json!({"tools":list})
}
pub(crate) async fn mcp_call(
    node: &Node,
    seat: &Seat,
    role: &str,
    sid: Option<String>,
    msg: &Value,
) -> Option<Value> {
    let result = match &seat.member {
        Some(member) if enabled(node, seat, role) => {
            seat.handle
                .cmd2_controls
                .call(member, sid.as_deref(), &msg["params"]["arguments"])
                .await
        }
        _ => Err(NO_CONTROL.into()),
    };
    let body = match result {
        Ok(text) => json!({"content":[{"type":"text","text":text}]}),
        Err(text) => json!({"content":[{"type":"text","text":text}],"isError":true}),
    };
    Some(json!({"jsonrpc":"2.0","id":msg.get("id").filter(|id|!id.is_null())?,"result":body}))
}

fn truthy(v: &Value) -> bool {
    !matches!(v, Value::Null | Value::Bool(false))
        && v.as_str() != Some("")
        && v.as_f64() != Some(0.)
}
fn command(v: &Value) -> Option<&str> {
    v.as_str().filter(|s| matches!(*s, "/clear" | "/restart"))
}
fn arguments(args: &Value) -> Option<(&str, &str)> {
    if args
        .as_object()?
        .keys()
        .any(|k| k != "command" && k != "reason")
    {
        return None;
    }
    let cmd = command(&args["command"])?;
    let reason = args["reason"].as_str()?;
    let trimmed = reason.trim_matches(space);
    (!trimmed.is_empty() && reason.chars().count() <= 500).then_some((cmd, trimmed))
}

#[derive(Clone, PartialEq, Debug)]
pub(crate) struct Main {
    pub pid: i64,
    pub session_id: String,
}

/// The registry must return None when missing or ambiguous. A tap, when
/// installed, owns turn evidence even if it has no current prompt.
pub(crate) trait Source: Send + Sync {
    fn registered_main(&self) -> Option<Main>;
    fn turn(&self) -> Option<String>;
    fn last(&self) -> Option<(String, i64)>;
    fn view(&self) -> Option<Value>;
}

fn member_state(view: Option<&Value>) -> &str {
    let Some(v) = view else { return "offline" };
    let state = v["state"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("offline");
    if state != "offline" && truthy(&v["detail"]["walled"]) {
        "walled"
    } else if state != "offline" && truthy(&v["detail"]["compacting"]) {
        "compacting"
    } else {
        state
    }
}

#[derive(Clone)]
struct Snapshot {
    main: Main,
    turn: Option<String>,
    last: Option<String>,
    ready: bool,
}
impl Snapshot {
    fn new(
        main: Main,
        turn: Option<String>,
        last: Option<(String, i64)>,
        state: &str,
        now: i64,
    ) -> Self {
        let ready = last
            .as_ref()
            .is_some_and(|(_, at)| now >= at.saturating_add(3000))
            && state == "idle";
        Self {
            main,
            turn: turn.filter(|id| !id.is_empty()),
            last: last.map(|(id, _)| id),
            ready,
        }
    }
    fn turn_or_last(&self) -> Option<&str> {
        self.turn.as_deref().or(self.last.as_deref())
    }
}

struct Request {
    caller: Snapshot,
    cmd: String,
    // None while POST is in flight. Null means revoked. A real id is compared
    // without coercion, even for an item that beat the HTTP response.
    confirmation: watch::Receiver<Option<Value>>,
}

#[derive(Default)]
struct State {
    main: Option<Main>,
    prompt: Option<String>,
    last: Option<(String, i64)>,
    phase: &'static str,
    streams: HashMap<String, (i64, mpsc::WeakSender<Value>)>,
    requester: Option<Arc<Request>>,
    pending: Option<Pending>,
    latest: Option<(Value, Arc<Outcome>)>,
}

type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;
pub(crate) struct Controls {
    agent: String,
    pub(crate) starts: Arc<Starts>,
    state: Mutex<State>,
    clock: Clock,
    pub source: OnceLock<Arc<dyn Source>>,
    pub slash: OnceLock<Arc<dyn Slash>>,
}

type Streams = HashMap<String, (u64, i64, &'static str, mpsc::Sender<Value>)>;
impl Controls {
    pub fn new(agent: &str, starts: Arc<Starts>) -> Arc<Self> {
        Self::with_clock(agent, starts, Arc::new(now_ms))
    }
    fn with_clock(agent: &str, starts: Arc<Starts>, clock: Clock) -> Arc<Self> {
        Arc::new(Self {
            agent: agent.into(),
            starts,
            state: Mutex::new(State::default()),
            clock,
            source: OnceLock::new(),
            slash: OnceLock::new(),
        })
    }

    /// Remember actual hook prompt ids only. Agent's synthetic turn label is
    /// useful for observation but cannot authenticate a self request.
    pub fn prompt(&self, id: Option<&str>) {
        if let Some(id) = id {
            self.state.lock().unwrap().prompt = Some(id.into());
        }
    }

    pub fn publish(
        self: &Arc<Self>,
        status: &Status,
        pid: Option<i64>,
        session: Option<&str>,
        streams: &Streams,
        peers: &HashMap<String, (u64, i64)>,
    ) {
        let pending = {
            let mut s = self.state.lock().unwrap();
            s.main = pid
                .filter(|p| *p > 0)
                .zip(session.filter(|id| !id.is_empty()))
                .map(|(pid, id)| Main {
                    pid,
                    session_id: id.into(),
                });
            if status.phase != "turn" || status.turn != s.prompt {
                s.prompt = None
            }
            s.last = status
                .last_turn
                .as_ref()
                .map(|(id, _, at)| (id.clone(), *at));
            s.phase = if !status.stream {
                "offline"
            } else {
                status.phase
            };
            s.streams.clear();
            for (key, (n, pid)) in peers {
                if let Some((no, _, role, tx)) = streams.get(key) {
                    if no == n && *role != "inbox" {
                        if let Some((_, sid)) = key.split_once(':') {
                            s.streams.insert(sid.into(), (*pid, tx.downgrade()));
                        }
                    }
                }
            }
            s.pending.is_some()
        };
        if pending {
            self.status_record()
        }
    }

    fn snapshot(&self, state: &State) -> Option<Snapshot> {
        let now = (self.clock)();
        if let Some(source) = self.source.get() {
            return Some(Snapshot::new(
                source.registered_main()?,
                source.turn(),
                source.last(),
                member_state(source.view().as_ref()),
                now,
            ));
        }
        Some(Snapshot::new(
            state.main.clone()?,
            state.prompt.clone(),
            state.last.clone(),
            state.phase,
            now,
        ))
    }

    fn is_mapped(&self, sid: Option<&str>) -> bool {
        let s = self.state.lock().unwrap();
        let Some(main) = s.main.as_ref() else {
            return false;
        };
        sid.and_then(|sid| s.streams.get(sid))
            .is_some_and(|(pid, _)| main.pid == *pid)
    }

    async fn call(
        &self,
        member: &Member,
        sid: Option<&str>,
        args: &Value,
    ) -> Result<String, String> {
        let (send, confirmation) = watch::channel(None);
        let (binding, body) = {
            let mut s = self.state.lock().unwrap();
            let main = self.snapshot(&s).ok_or(NOT_MAIN)?;
            let owned = sid
                .filter(|sid| !sid.is_empty())
                .and_then(|sid| s.streams.get(sid))
                .is_some_and(|(pid, tx)| {
                    s.main.as_ref().is_some_and(|m| m.pid == *pid)
                        && *pid == main.main.pid
                        && tx.upgrade().is_some_and(|tx| !tx.is_closed())
                });
            if !owned {
                return Err(NOT_MAIN.into());
            }
            let turn = main.turn.as_deref().ok_or(NO_TURN)?;
            let (cmd, reason) = arguments(args).ok_or(BAD_ARGS)?;
            let body = json!({"command":cmd,"reason":reason,"session_id":"main","turn_id":turn});
            let binding = Arc::new(Request {
                caller: main,
                cmd: cmd.into(),
                confirmation,
            });
            s.requester = Some(binding.clone());
            (binding, body)
        };
        let path = format!("/v1/members/{}/controls", encode(&self.agent));
        let (status, response) = member
            .request(
                reqwest::Method::POST,
                &path,
                Some(&body),
                None,
                Duration::from_secs(15),
            )
            .await
            .unwrap_or((0, Value::Null));
        let id = &response["data"]["id"];
        if status != 201 || !truthy(id) {
            let mut s = self.state.lock().unwrap();
            if s.requester
                .as_ref()
                .is_some_and(|current| Arc::ptr_eq(current, &binding))
            {
                s.requester = None
            }
            send.send_replace(Some(Value::Null));
            return Err(response["error"]["message"]
                .as_str()
                .unwrap_or(NO_CONFIRMATION)
                .into());
        }
        send.send_replace(Some(id.clone()));
        let display = id
            .as_str()
            .map(str::to_string)
            .unwrap_or_else(|| id.to_string());
        Ok(format!(
            "Onsen 已記錄 #{display}，本回合結束、主線空閒後執行 {}。",
            binding.cmd
        ))
    }
}

/// A5 owns the durable pendingSwitch record, the deferred report and renewal.
/// Install the future synchronously, before the dispatcher's finally block.
pub(crate) trait SwitchClaim {
    fn switch_result(&mut self, result: BoxFuture<'static, bool>);
}

struct Outcome(watch::Sender<Option<bool>>);
impl Outcome {
    fn new() -> Arc<Self> {
        Arc::new(Self(watch::channel(None).0))
    }
    fn finish(&self, ok: bool) {
        self.0.send_if_modified(|done| {
            if done.is_some() {
                return false;
            }
            *done = Some(ok);
            true
        });
    }
    async fn wait(&self) -> bool {
        let mut rx = self.0.subscribe();
        let result = rx.wait_for(Option::is_some).await;
        result.ok().and_then(|r| *r).unwrap_or(false)
    }
}
struct Pending {
    item: Value,
    main: Main,
    expires: i64,
    result: Arc<Outcome>,
}

fn eligible(item: &Value, agent: &str) -> bool {
    let p = &item["payload"];
    item["kind"] == "control"
        && item["member"] == agent
        && item["session_id"] == "main"
        && item["state"] == "waiting"
        && !truthy(&item["message_id"])
        && !truthy(&item["action_id"])
        && !truthy(&item["relay"])
        && truthy(&item["from"])
        && command(&p["command"]).is_some()
        && truthy(&p["turn_id"])
        && truthy(&p["reason"])
}

fn expires(item: &Value, now: i64) -> Option<i64> {
    if !item["expires_at"].is_null() {
        return parse_iso(item["expires_at"].as_str()?);
    }
    let created = if truthy(&item["created_at"]) {
        parse_iso(item["created_at"].as_str()?)?
    } else {
        now
    };
    created.checked_add(15 * 60_000)
}

impl Controls {
    /// Invoke with the original waiting row after take, never the claim response.
    pub fn taken(self: &Arc<Self>, item: Value, claim: &mut impl SwitchClaim) {
        let controls = self.clone();
        claim.switch_result(Box::pin(async move { controls.accept(item).await }))
    }

    async fn accept(self: &Arc<Self>, item: Value) -> bool {
        if !eligible(&item, &self.agent) {
            return false;
        }
        let payload = &item["payload"];
        let (duplicate, by) = {
            let state = self.state.lock().unwrap();
            (
                state
                    .latest
                    .as_ref()
                    .filter(|(id, _)| id == &item["id"])
                    .map(|(_, result)| result.clone()),
                state.requester.clone(),
            )
        };
        if let Some(result) = duplicate {
            return result.wait().await;
        }
        if let Some(by) = &by {
            if by.caller.turn.as_deref() == payload["turn_id"].as_str()
                && by.confirmation.borrow().is_none()
            {
                let mut rx = by.confirmation.clone();
                if !rx
                    .wait_for(Option::is_some)
                    .await
                    .is_ok_and(|id| id.as_ref().is_some_and(truthy))
                {
                    return false;
                }
                if !self
                    .state
                    .lock()
                    .unwrap()
                    .requester
                    .as_ref()
                    .is_some_and(|r| Arc::ptr_eq(r, by))
                {
                    return false;
                }
            }
        }
        let now = (self.clock)();
        let Some(expiry) = expires(&item, now).filter(|t| *t > now) else {
            return false;
        };
        self.status_record();
        let outcome = {
            let mut state = self.state.lock().unwrap();
            // Two arrivals may have raced the same confirmation.
            if let Some((_, result)) = state.latest.as_ref().filter(|(id, _)| id == &item["id"]) {
                result.clone()
            } else {
                let Some(main) = self.snapshot(&state) else {
                    return false;
                };
                let Some(binding) = &state.requester else {
                    return false;
                };
                if state.pending.is_some()
                    || item["from"] != self.agent
                    || binding.caller.turn.as_deref() != payload["turn_id"].as_str()
                    || binding.confirmation.borrow().as_ref() != Some(&item["id"])
                    || !truthy(&item["id"])
                    || binding.cmd != payload["command"]
                    || binding.caller.main != main.main
                    || main.turn_or_last() != payload["turn_id"].as_str()
                {
                    return false;
                }
                let result = Outcome::new();
                state.latest = Some((item["id"].clone(), result.clone()));
                state.pending = Some(Pending {
                    item,
                    main: main.main,
                    expires: expiry,
                    result: result.clone(),
                });
                self.arm_timer(expiry, result.clone());
                result
            }
        };
        self.status_record();
        outcome.wait().await
    }

    fn arm_timer(self: &Arc<Self>, expiry: i64, result: Arc<Outcome>) {
        let weak = Arc::downgrade(self);
        let delay = Duration::from_millis(expiry.saturating_sub((self.clock)()).max(0) as u64);
        let deadline = tokio::time::Instant::now() + delay;
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _=result.wait()=>return,
                    _=tokio::time::sleep_until(deadline)=>{
                        if let Some(this)=weak.upgrade() {
                            let mut state=this.state.lock().unwrap();
                            if state.pending.as_ref().is_some_and(|p|Arc::ptr_eq(&p.result,&result)) {state.pending=None;}
                        }
                        result.finish(false);
                        return;
                    }
                    _=tokio::time::sleep(Duration::from_secs(2))=>{
                        let Some(this)=weak.upgrade() else {result.finish(false);return};
                        this.status_record();
                    }
                }
            }
        });
    }

    /// Consume the slot before starting a slash task. Its own deadline stays
    /// armed while that task waits in the shared per-pane FIFO.
    pub fn status_record(self: &Arc<Self>) {
        let job = {
            let mut state = self.state.lock().unwrap();
            let Some(p) = state.pending.as_ref() else {
                return;
            };
            let live = self.snapshot(&state);
            if (self.clock)() >= p.expires
                || !live.as_ref().is_some_and(|m| {
                    m.main == p.main && m.turn_or_last() == p.item["payload"]["turn_id"].as_str()
                })
            {
                state.pending.take().unwrap().result.finish(false);
                return;
            }
            let live = live.unwrap();
            if live.turn.is_some() || !live.ready {
                return;
            }
            state.pending.take().unwrap()
        };
        let this = self.clone();
        tokio::spawn(async move {
            let current = Arc::new(Current {
                controls: this.clone(),
                target: job.main,
                turn: job.item["payload"]["turn_id"].as_str().unwrap().into(),
                expires: job.expires,
                cancel: Mutex::new(None),
            });
            let command = job.item["payload"]["command"].as_str().unwrap();
            let execution = match this.slash.get() {
                Some(_) if command == "/restart" && !current.current(None, None) => {
                    Err(CHANGED.into())
                }
                Some(slash) => slash.execute(command, &this.agent, current.clone()).await,
                None => Ok(false),
            };
            let applied = match execution {
                Ok(applied) => applied,
                Err(_) => {
                    tracing::warn!("onsen: control #{} failed", job.item["id"]);
                    false
                }
            };
            if !applied {
                let cancel = current.cancel.lock().unwrap().take();
                if let Some(cancel) = cancel {
                    cancel.cancel().await
                }
            }
            job.result.finish(applied && (this.clock)() < job.expires);
        });
    }
}

/// c1/c3 execute through the normal slash handler with only the member hooks.
/// Return true only after a verified clear or successful supervisor restart.
pub(crate) trait Slash: Send + Sync {
    fn execute<'a>(
        &'a self,
        command: &'a str,
        by: &'a str,
        current: Arc<Current>,
    ) -> BoxFuture<'a, Result<bool, String>>;
}
pub(crate) struct Current {
    controls: Arc<Controls>,
    target: Main,
    turn: String,
    expires: i64,
    cancel: Mutex<Option<Cancel>>,
}
impl Current {
    pub fn current(&self, pid: Option<i64>, sid: Option<&str>) -> bool {
        let state = self.controls.state.lock().unwrap();
        let live = self.controls.snapshot(&state);
        (self.controls.clock)() < self.expires
            && live.is_some_and(|m| {
                m.ready
                    && m.turn.is_none()
                    && m.last.as_deref() == Some(&self.turn)
                    && pid.unwrap_or(self.target.pid) == self.target.pid
                    && sid.unwrap_or(&self.target.session_id) == self.target.session_id
                    && m.main == self.target
            })
    }

    /// Call inside the queue on each bound attempt. An already applied member
    /// clear must not arm a second registration.
    pub async fn before_clear(&self, pid: i64, sid: &str, will_type: bool) -> Result<(), String> {
        if !self.current(Some(pid), Some(sid)) {
            return Err(CHANGED.into());
        }
        if will_type {
            let cancel = self
                .controls
                .starts
                .request(
                    pid,
                    sid,
                    &self.controls.agent,
                    (self.controls.clock)(),
                    None,
                )
                .await;
            *self.cancel.lock().unwrap() = cancel;
            if !self.current(Some(pid), Some(sid)) {
                return Err(CHANGED.into());
            }
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "cmd2_self_tests.rs"]
mod tests;
