//! Main registration, trusted paths, and the pre-dispatch child boundary.
use super::*;
use std::{
    fs,
    path::{Path, PathBuf},
};

pub(super) fn pid<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<i64>, D::Error> {
    let v = Value::deserialize(d)?;
    Ok(v.as_i64()
        .or_else(|| v.as_str()?.trim().parse().ok())
        .filter(|p| *p != 0))
}
pub(super) fn alive(pid: i64) -> bool {
    pid > 0 && i32::try_from(pid).is_ok_and(|p| unsafe { libc::kill(p, 0) == 0 })
}
pub(super) fn valid(s: &str) -> bool {
    s.len() == 36
        && s.bytes()
            .all(|b| b == b'-' || b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}
pub(super) fn read(ws: &Path, what: &str) -> Option<String> {
    fs::read_to_string(ws.join(".lanes").join(what))
        .ok()
        .map(|s| s.trim().into())
        .filter(|s: &String| !s.is_empty())
}
pub(super) fn project(ws: &Path, settings: Option<&crate::config::AgentConf>) -> PathBuf {
    let root = settings
        .and_then(|s| s.claude_config_dir.clone())
        .unwrap_or_else(|| {
            PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".claude")
        });
    let path = std::path::absolute(ws).unwrap_or_else(|_| ws.into());
    let slug: String = path
        .to_string_lossy()
        .encode_utf16()
        .map(|c| {
            if c < 128 && (c as u8).is_ascii_alphanumeric() {
                c as u8 as char
            } else {
                '-'
            }
        })
        .collect();
    root.join("projects").join(slug)
}

fn denied(agent: &str, reason: &str) -> Answer {
    Answer::Check(
        json!({"accepted":false,"additionalContext":format!("[lanes] 注意：你不是 {agent} 的主線（{reason}）。你不會收到 Joey 的訊息或 mesh 訊息，也不要用 reply / send_to_agent 代替主線發言。")}),
    )
}
fn refuse_push(agent: &str, sid: &str, pid: i64, main: Option<&str>) -> String {
    let state = match main {
        Some(main) => format!(
            "主線還是 session {:.8}，照常運作；那個 session 拿不到 Telegram 的回覆工具。",
            main
        ),
        None => "目前沒有登記中的主線；那個 session 拿不到 Telegram 的回覆工具。".into(),
    };
    format!("有另一個 claude session 想登記成 {agent} 的主線，被我拒絕了（session {sid:.8}，行程 {pid}）。{state}如果不是你開的，請把它關掉；要換主線請用 /main renew。")
}
fn child_deny(name: &str, tool: &str) -> Option<Answer> {
    if name != "PreToolUse" {
        return None;
    }
    let why = if tool.rsplit("__").next() == Some("watch_keep") {
        "watch_keep 只限主線使用。"
    } else if tool.ends_with("__reply") {
        "refused: the reply tool belongs to the main session; a subagent returns its result to the main, and the main answers Joey."
    } else {
        return None;
    };
    Some(Answer::Check(
        json!({"hookSpecificOutput":{"hookEventName":name,"permissionDecision":"deny","permissionDecisionReason":why}}),
    ))
}
impl Agent {
    pub(super) fn expected(&self) -> Vec<String> {
        let Some(ws) = &self.deps.workspace else {
            return vec![];
        };
        ["main-expected", "run/renew"]
            .into_iter()
            .filter_map(|p| read(ws, p))
            .collect()
    }
    pub(super) fn transcript_file(&self) -> Option<PathBuf> {
        if let Some(path) = &self.transcript {
            return Some(path.clone());
        }
        let ws = self.deps.workspace.as_ref()?;
        let sid = self
            .session
            .clone()
            .filter(|_| self.main_pid.is_some())
            .or_else(|| read(ws, "main-expected").filter(|s| valid(&s.to_ascii_lowercase())))?;
        Some(project(ws, self.deps.settings.as_ref()).join(format!("{sid}.jsonl")))
    }
    pub(super) fn owner_notice(&self, text: String) {
        let (Some(member), Some(chat)) = (
            self.deps.member.clone(),
            self.deps
                .settings
                .as_ref()
                .and_then(|c| c.owner_chat.clone()),
        ) else {
            return;
        };
        tokio::spawn(async move {
            let body = json!({"idem_key":format!("c:{}:{chat}:out:{}",member.name,crate::onsen::uuid()),"_chat":chat,"sender":"main","body":text,"kind":"text","sent_at":crate::onsen::iso(now_ms())});
            member
                .push(false, "POST", "/v1/messages".into(), body, None)
                .await;
        });
    }
    async fn end_generation(&mut self) {
        self.give_back("cut").await;
        self.drop_direct("cut").await;
        self.close_turn_facts();
        self.carried = Default::default();
        self.prev_turn_since = None;
        self.main_pid = None;
        self.session = None;
        self.transcript = None;
        self.turn = None;
        self.tool_open = None;
        self.last_turn = None;
        self.auth.ended = false;
        self.auth.generation += 1;
        self.auth.watched.clear();
        self.set_phase(Phase::Unknown);
        self.changed(None);
    }
    pub(super) async fn dead_main(&mut self) {
        if self.main_pid.is_some_and(|p| !alive(p)) {
            self.end_generation().await;
            self.save_turn().await;
        }
    }
    async fn switch(&mut self) {
        if self.turn.is_some() {
            let offers = std::mem::take(&mut self.offered);
            self.give_back("cut").await;
            self.offered = offers;
            self.drop_direct("cut").await;
            self.turn = None;
            self.tool_open = None;
            self.last_turn = None;
            self.auth.ended = true;
            self.set_phase(Phase::Unknown);
        }
    }
    pub(super) async fn register(&mut self, ev: &HookEvent) -> Answer {
        let sid = ev.session_id.as_deref().unwrap_or_default();
        let pid = ev.pid.unwrap_or_default();
        if !self.deps.lab {
            if !valid(sid) || pid == 0 {
                return denied(&self.name, "bad session id or pid");
            }
            let expected = self.expected();
            if !expected.iter().any(|s| s == sid) && self.main_pid != Some(pid) {
                let named = if expected.is_empty() {
                    "(none)".into()
                } else {
                    expected.join(" / ")
                };
                let reason = format!(
                    "not the registered main (expected {named}; main {})",
                    self.session.as_deref().unwrap_or("(none)")
                );
                self.changed(Some(pid));
                if self.auth.told.insert(sid.into()) {
                    self.owner_notice(refuse_push(&self.name, sid, pid, self.session.as_deref()));
                }
                return denied(&self.name, &reason);
            }
        }
        if self.main_pid.is_some_and(|p| p != pid) {
            self.end_generation().await;
        }
        let same = self.main_pid == Some(pid) && self.session.as_deref() == Some(sid);
        let source = ev.source.as_deref();
        let continuing = same
            && self.phase == Phase::Turn
            && self.turn.as_ref().is_some_and(|p| {
                source == Some("compact")
                    || (matches!(source, None | Some("startup")) && self.auth.watched.contains(p))
            });
        if self.main_pid != Some(pid) {
            self.auth.generation += 1;
            if self.wall.pid != Some(pid) {
                self.wall_refused.clear();
            }
        }
        self.auth.hold_until = 0;
        self.main_pid = ev.pid;
        if !continuing {
            self.switch().await;
            self.transcript = None;
            self.turn = None;
            self.tool_open = None;
            self.last_turn = None;
            self.set_phase(if self.deps.lab || self.ready("tg").is_some() {
                Phase::Idle
            } else {
                Phase::Unknown
            });
        }
        self.auth.ended = false;
        if source == Some("clear") {
            self.auth.clear_first = !same;
            self.carried = Default::default();
            self.turn_outputs.clear();
            self.turn_items.clear();
            self.turn_calls.clear();
        }
        if ev.task_list_id.is_some() || !same {
            self.auth.task_list = Some(
                ev.task_list_id
                    .clone()
                    .filter(|t| !t.is_empty())
                    .unwrap_or_else(|| sid.to_owned()),
            );
        }
        if let Some(path) = ev.transcript_path.as_deref().filter(|p| !p.is_empty()) {
            self.transcript = Some(path.into())
        }
        self.session = Some(sid.to_owned());
        self.auth.last_event = now_ms();
        self.stalled = false;
        let mut stale = vec![];
        self.queued.retain(|i| {
            if i.meta["task_checks"].is_array()
                && i.meta["target"]
                    .as_str()
                    .is_some_and(|t| !t.is_empty() && t != sid)
            {
                stale.push(i.id);
                false
            } else {
                true
            }
        });
        self.mark(stale, "done").await;
        if let Some(ws) = &self.deps.workspace {
            let _ = fs::write(ws.join(".lanes/main-expected"), sid);
            let _ = fs::remove_file(ws.join(".lanes/run/renew"));
        }
        self.changed(None);
        self.registration_clear();
        self.save_turn().await;
        if matches!(source, Some("startup" | "clear" | "compact")) {
            if let Some(text) = start_context(&self.name, sid, source == Some("clear")) {
                return Answer::Check(json!({"accepted":true,"additionalContext":text}));
            }
        }
        Answer::Session(true)
    }
    pub(super) async fn guard_hook(&mut self, name: &str, ev: &mut HookEvent) -> Option<Answer> {
        let child = ev.sub || ev.agent_id.as_ref().is_some_and(|a| !a.is_empty());
        let tool = ev.tool_name.as_deref().unwrap_or_default();
        let deny = child.then(|| child_deny(name, tool)).flatten();
        if tool.rsplit("__").next() == Some("watch_keep") {
            if deny.is_some() {
                return deny;
            }
            ev.tool_input = Some(json!({}));
            ev.tool_response = Some(json!("null"));
            ev.tool_error = Some(json!(false));
        }
        if name == "SessionStart" && !child {
            return Some(self.register(ev).await);
        }
        if name == "StopHeld" && (ev.prompt_id.is_none() || ev.prompt_id != self.turn) {
            return Some(Answer::Nothing);
        }
        if matches!(name, "PreToolUse" | "PostToolUse" | "PostToolUseFailure") || child {
            ev.transcript_path = None
        }
        if !self.deps.lab {
            if !child
                && self.main_pid.is_none()
                && ev.pid.is_some()
                && ev
                    .session_id
                    .as_ref()
                    .is_some_and(|id| self.expected().contains(id))
            {
                let start = HookEvent {
                    pid: ev.pid,
                    session_id: ev.session_id.clone(),
                    transcript_path: ev.transcript_path.clone(),
                    source: Some("adopt".into()),
                    ..Default::default()
                };
                self.register(&start).await;
            }
            if ev.pid.is_none()
                || ev.pid != self.main_pid
                || (self.auth.ended && name != "SessionEnd")
            {
                return Some(deny.unwrap_or(Answer::Nothing));
            }
            if ev
                .session_id
                .as_ref()
                .is_some_and(|id| !id.is_empty() && Some(id) != self.session.as_ref())
            {
                if !child
                    && name == "PreToolUse"
                    && self.phase == Phase::Turn
                    && ev.prompt_id.is_some()
                    && ev.prompt_id == self.turn
                    && (tool.ends_with("__reply") || tool.ends_with("__send_to_agent"))
                {
                    return Some(Answer::Check(json!({"turn":self.turn_facts()})));
                }
                return Some(deny.unwrap_or(Answer::Nothing));
            }
        }
        if child {
            if self.phase == Phase::Turn {
                self.auth.last_event = now_ms();
                self.stalled = false;
                if name == "PostToolUse" && (!self.queued.is_empty() || !self.waiting.is_empty()) {
                    tracing::info!(
                        "{}: pull BLOCKED event=PostToolUse check=subagent",
                        self.name
                    );
                }
            }
            return Some(deny.unwrap_or(Answer::Nothing));
        }
        if let Some(p) = ev.prompt_id.as_ref().filter(|p| !p.is_empty()) {
            if self.auth.watched.len() > 2000 {
                self.auth.watched.clear()
            }
            self.auth.watched.insert(p.clone());
        }
        self.auth.last_event = now_ms();
        self.stalled = false;
        if let Some(path) = ev.transcript_path.as_deref().filter(|p| !p.is_empty()) {
            self.transcript = Some(path.into());
        }
        if name == "SessionEnd" {
            if matches!(ev.reason.as_deref(), Some("clear" | "resume")) {
                self.switch().await
            } else {
                self.end_generation().await
            }
            self.save_turn().await;
            return Some(Answer::Nothing);
        }
        None
    }
}

// c2/g4 supply the session rules and mailbox context at integration.
fn start_context(_agent: &str, _sid: &str, _omit_mail: bool) -> Option<String> {
    None
}
