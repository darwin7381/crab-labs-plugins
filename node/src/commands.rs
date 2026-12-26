//! A person's slash commands, run by the node itself and never handed to the session (server.ts `connectorCommand`,
//! `authorizedCommandChat`; channel-bot-control.ts `handleControlSlash`). The texts are the per-agent daemon's, word for word.
#[path = "cmd1_node.rs"]
pub(crate) mod node;
#[path = "cmd1_process.rs"]
mod process;
#[path = "cmd1_keyboard.rs"]
pub(crate) mod keyboard;
#[path = "cmd1_actions.rs"]
pub(crate) mod actions;
#[path = "cmd1_claim.rs"]
pub(crate) mod claim;
#[path = "cmd1_entry.rs"]
pub(crate) mod entry;
#[path = "cmd1_reply.rs"]
pub(crate) mod reply;
#[path = "cmd1_handlers.rs"]
pub(crate) mod handlers;
#[cfg(test)]
#[path = "cmd1_tests.rs"]
mod fixtures;

use std::{
    path::PathBuf,
    sync::Arc,
    time::Duration,
};

use serde_json::{json, Value};

use crate::{
    now_ms,
    onsen::{encode, iso, uuid, Member},
};

/// What a command needs to know of its agent. The per-agent daemon read these from its environment once.
#[derive(Clone)]
pub struct Ctl {
    pub agent: String,
    /// `CHANNEL_BOT_TMUX_SESSION`: the tmux session the agent's Claude Code runs in.
    pub tmux: String,
    /// `CHANNEL_BOT_WRAPPER_LABEL`: the launchd label or systemd unit that keeps the session.
    pub wrapper_label: Option<String>,
    /// `CHANNEL_BOT_SERVICE_MANAGER`: systemd --user (Linux) or launchd (macOS).
    pub systemd: bool,
    /// The conversation daemon's state root (`inbox/pending` lies under it).
    pub state_dir: Option<PathBuf>,
    /// The member the agent answers to (`ONSEN_OWNER`).
    pub owner: Option<String>,
    pub http_port: Option<u16>,
    pub projects_dir: PathBuf,
    pub resume_chain_file: PathBuf,
    pub state: Arc<node::State>,
}

/// A slash command at the head of a message (entities.ts `telegramCommand`).
#[derive(Debug, PartialEq, Clone)] // [c1] A5 an async control keeps its reply context
pub struct Command {
    /// Lower case, with its slash.
    pub name: String,
    /// The bot it is addressed to (`/clear@bot`).
    pub target: Option<String>,
    /// The name, then whatever followed the head, as written.
    pub text: String,
}

pub fn parse(text: &str) -> Option<Command> {
    // /^(\/[a-z][\w-]*)(?:@([a-z0-9_]+))?(?=\s|$)/i on the trimmed text
    let trimmed = text.trim_matches(node::space); // [c1] A4
    let rest = trimmed.strip_prefix('/')?;
    if !rest.chars().next()?.is_ascii_alphabetic() {
        return None;
    }
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let name_len = rest.chars().take_while(|c| word(*c) || *c == '-').count();
    let after = &rest[name_len..];
    let (target, tail) = match after.strip_prefix('@') {
        Some(at) => {
            let n = at.chars().take_while(|c| word(*c)).count();
            if n == 0 {
                return None;
            }
            (Some(at[..n].to_string()), &at[n..])
        }
        None => (None, after),
    };
    if tail.chars().next().is_some_and(|c| !node::space(c)) {
        return None;
    }
    let name = format!("/{}", rest[..name_len].to_lowercase());
    Some(Command { text: format!("{name}{tail}"), name, target })
}

/// The commands typed into the session's own screen (channel-bot-control.ts `SHARED_TUI_SENDABLE`, …`_WITH_ARG`,
/// `SHARED_TUI_CTRL_KEY`, `/input`, `/codexgate`).
const SHARED_TUI: [&str; 14] = ["/input", "/codexgate", "/clear", "/agents", "/mcp", "/resume", "/help", "/init", "/compact", "/model", "/effort", "/sigint", "/stop", "/cancel"];
/// The control commands reported to Onsen's menu (`controlCommandsForBotApi`), and their other spellings.
const CONTROL: [&str; 17] = ["/input", "/clear", "/model", "/codexgate", "/effort", "/agents", "/mcp", "/sigint", "/restart", "/kill_stuck", "/status", "/resume_list", "/resume", "/resume_previous", "/kill-stuck", "/sessions", "/list"];
/// The commands the server answers itself.
const SERVER: [&str; 5] = ["/start", "/help", "/status", "/main", "/lanes"];
/// The commands this program runs so far. One it does not run yet goes on to the session as a message, as before.
const RUNS: [&str; 10] = ["/start", "/help", "/status", "/input", "/sigint", "/stop", "/cancel", "/restart", "/kill_stuck", "/kill-stuck"];

/// Is this a command the daemon would take for itself, and one this program runs?
pub fn known(name: &str) -> bool {
    (SHARED_TUI.contains(&name) || CONTROL.contains(&name) || SERVER.contains(&name)) && RUNS.contains(&name)
}

/// Where a command may run: a direct conversation, or a group where the owner addressed it to this bot.
#[derive(Debug, PartialEq, Clone, Copy)]
pub enum Place {
    Direct,
    Group,
}

// [c1] A3 Failed chats and bridge names belong to this agent.

/// server.ts `authorizedCommandChat`. None: not a command here; the text goes on to the session.
pub async fn authorized(member: &Member, ctl: &Ctl, chat: &str, sender: Option<&str>, command: &Command) -> Option<Place> {
    let web = chat.strip_prefix("onsen:").filter(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()));
    let mut group = chat.starts_with('-');
    if let Some(id) = web {
        let answer = member.get(&format!("/v1/conversations/{}", encode(id)), Duration::from_millis(3000)).await;
        let kind = match &answer {
            Ok((200, body)) => body["data"]["kind"].as_str().filter(|k| ["direct", "group", "channel", "call"].contains(k)).map(str::to_string),
            _ => None,
        };
        let Some(kind) = kind else {
            let mut failed = ctl.state.failed_chats.lock().unwrap();
            if failed.insert(chat.to_string()) {
                let why = match &answer {
                    Ok((200, _)) => "unknown conversation kind".to_string(),
                    Ok((status, body)) => node::why(*status, body),
                    Err(_) => "no response".to_string(),
                };
                tracing::warn!("{}: connector: could not determine the kind of {chat} ({why}). Delivering as text and retrying the lookup on the next command", ctl.agent);
            }
            return None;
        };
        ctl.state.failed_chats.lock().unwrap().remove(chat);
        if kind == "call" {
            return None;
        }
        group = kind != "direct";
    }
    if group && (command.target.is_none() || sender.is_none_or(|s| s.is_empty()) || sender != ctl.owner.as_deref()) {
        return None;
    }
    if let Some(target) = &command.target {
        if (group || command.name == "/model") && target.to_lowercase() != ctl.bot_name().await.to_lowercase() {
            return None;
        }
    }
    Some(if group { Place::Group } else { Place::Direct })
}

/// The username of the bot the bridge carries for this member, asked of Onsen and kept ten minutes, an empty answer
/// included (server.ts `bridgeBotName`, onsen-connector.ts `cachedBridgeBotName`).
async fn read_bot_name(member: &Member) -> String { // [c1] A3 share the lookup from its start
    let path = format!("/v1/members/{}/extension-records", encode(&member.name));
    let (mut seen, mut cursor, mut found) = (Vec::new(), String::new(), String::new());
    loop {
        seen.push(cursor.clone());
        let query = if cursor.is_empty() { path.clone() } else { format!("{path}?cursor={}", encode(&cursor)) };
        let page = match member.get(&query, Duration::from_millis(3000)).await {
            Ok((200, body)) => if body["data"].is_null() { body } else { body["data"].clone() },
            _ => break,
        };
        let Some(items) = page["items"].as_array() else { break };
        let endpoint = items.iter().find(|x| {
            x["collection"] == "endpoints" && x["member"] == member.name.as_str() && x["state"] == "ok" && truthy(&x["attributes"]["bot_id"]) && x["attributes"]["username"].as_str().is_some_and(|u| !u.is_empty())
        });
        if let Some(e) = endpoint {
            let name = e["attributes"]["username"].as_str().unwrap_or("");
            found = name.strip_prefix('@').unwrap_or(name).to_string();
            break;
        }
        cursor = page["next_cursor"].as_str().unwrap_or("").to_string();
        if cursor.is_empty() || seen.contains(&cursor) {
            break;
        }
    }
    found
}

/// [lanes-b] The same lookup for a caller that has the member but not the command control (a worker topic's link,
/// ln4 `topic_link`): kept ten minutes per member, an empty answer included, as `Ctl::bot_name` keeps it.
pub(crate) async fn bot_name(member: &Member) -> String {
    static KEPT: std::sync::Mutex<Vec<(String, std::time::Instant, String)>> = std::sync::Mutex::new(Vec::new());
    if let Some((_, _, name)) = KEPT.lock().unwrap().iter().find(|(m, at, _)| *m == member.name && at.elapsed() < Duration::from_secs(600)) {
        return name.clone();
    }
    let found = read_bot_name(member).await;
    let mut kept = KEPT.lock().unwrap();
    kept.retain(|(m, _, _)| *m != member.name);
    kept.push((member.name.clone(), std::time::Instant::now(), found.clone()));
    found
}

fn truthy(v: &Value) -> bool {
    !(v.is_null() || *v == false || *v == 0 || *v == "")
}

const START_TEXT: &str = "This bot bridges Telegram to a Claude Code session.\n\nTo pair:\n1. DM me anything — you'll get a 6-char code\n2. In Claude Code: /telegram:access pair <code>\n\nAfter that, DMs here reach that session.";
const HELP_TEXT: &str = "Messages you send here route to a paired Claude Code session. Text and photos are forwarded; replies and reactions come back.\n\n/start — pairing instructions\n/status — check your pairing state";

/// One command of a person, as it arrived.
#[derive(Clone)] // [c1] A5–A6 share pending verification and the notice sequence
pub struct Asked {
    pub command: Command,
    pub place: Place,
    /// The text as the person wrote it (trimmed), and the chat and message it came in.
    pub original: String,
    pub chat: String,
    pub reference: String,
    /// `client.user` and `client.user_id`.
    pub user: String,
    pub user_id: String,
    /// Onsen's thread of the message, when it has one.
    pub thread: Option<String>,
    /// The live event streams of the agent's conversation connection at this moment.
    pub streams: usize,
    /// The answering turn (`daemon:<chat>:<message>`), when the sender is a person of the allowlist.
    pub turn: Option<String>,
    pub sender: Option<String>,
    pub command_id: Option<String>,
    pub sent_at: Option<String>,
    pub switch: Option<Arc<claim::Switch>>,
    pub notice: Arc<std::sync::atomic::AtomicUsize>,
    pub stale: Option<String>,
    pub member_hook: Option<Arc<dyn handlers::MemberHook>>,
}

/// Runs the command. True: handled here. False: no handler took it, and the text goes on to the session.
pub async fn run(member: &Arc<Member>, ctl: &Ctl, a: &Asked) -> bool {
    let cmd = a.command.name.as_str();
    // The handlers below read the bare command in a group and for /model; elsewhere the text as written.
    let text = if a.place == Place::Group || cmd == "/model" { a.command.text.clone() } else { a.original.trim_matches(node::space).to_string() };
    let reply = |msg: String| say(member, ctl, a, msg);
    if let Some(stale) = &a.stale { reply(stale.clone()).await; return true; } // [c1] A6
    match cmd {
        "/start" => {
            reply(START_TEXT.to_string()).await;
            return true;
        }
        "/help" => {
            reply(HELP_TEXT.to_string()).await;
            return true;
        }
        "/status" => {
            let name = if a.user.is_empty() { a.user_id.clone() } else { format!("@{}", a.user) };
            reply(format!("Paired as {name}.\n\n📊 channel-bot status\n\n{}", status_text(ctl, a.streams).await)).await;
            return true;
        }
        "/main" | "/lanes" => return handlers::server(ctl, a, &text).await, // [c1] A5
        _ => {}
    }
    // channel-bot-control.ts `forwardSharedTuiSlash`: /input first, so that `/input /clear` types `/clear` literally.
    if let Some(rest) = text.strip_prefix("/input").filter(|r| r.is_empty() || r.starts_with(node::space)) {
        // The payload is everything after the one separator, kept as written.
        let payload: String = rest.chars().skip(1).collect();
        if payload.trim_matches(node::space).is_empty() {
            reply("usage: `/input <text>` — sends text as keystrokes to the claude TUI (multi-line supported, each line gets its own Enter). Example:\n```\n/input /plugin marketplace add anthropics/skills\n/plugin install document-skills@anthropic-agent-skills\n```".to_string()).await;
            return true;
        }
        let lines: Vec<&str> = payload.split('\n').collect();
        let (mut sent, mut failures) = (0, Vec::new());
        for (i, line) in lines.iter().enumerate() {
            match send_keys(ctl, &[line, "Enter"]).await {
                Ok(()) => sent += 1,
                Err(e) => failures.push(format!("line {}: {e}", i + 1)),
            }
        }
        reply(if failures.is_empty() {
            format!("✅ /input — sent {sent} line{} to {}", if sent == 1 { "" } else { "s" }, ctl.tmux)
        } else {
            format!("⚠️ /input — sent {sent}/{} lines to {}\nfailures:\n{}", lines.len(), ctl.tmux, failures.join("\n"))
        })
        .await;
        return true;
    }
    let trimmed = text.trim_matches(node::space); // [c1] A4
    if !trimmed.starts_with('/') {
        return false;
    }
    let mut words = trimmed.split(node::space).filter(|s| !s.is_empty()); // [c1] A4
    let inner = words.next().unwrap_or("").to_lowercase(); // [c1] A4
    let args = words.collect::<Vec<_>>().join(" "); // [c1] A4
    match inner.as_str() {
        "/sigint" | "/stop" | "/cancel" => {
            handlers::deliberate(ctl, Some(a), true); // [c1] A11
            match send_keys(ctl, &["C-c"]).await {
                Ok(()) => reply(format!("✅ 已送 C-c（{inner}）到 {}", ctl.tmux)).await,
                Err(e) => reply(format!("❌ {inner} 失敗: {e}")).await,
            }
            true
        }
        "/restart" => {
            match process::restart_command(ctl, a).await { // [c1] A13
                Ok(how) => reply(format!("🔁 restarting — tmux session 已砍，{how}。TUI 回線約 30–60s（監控 tick + 啟動等待）。")).await,
                Err(e) => reply(format!("❌ restart claude TUI failed: {e}")).await,
            }
            true
        }
        "/kill-stuck" | "/kill_stuck" => {
            handlers::deliberate(ctl, Some(a), false); // [c1] A12
            if !ctl.enabled() { reply("❌ pkill -9 claude TUI failed: CHANNEL_BOT_TMUX_SESSION is not set — no TUI to target".into()).await; return true; } // [c1] A12
            let mut killed = 0;
            for pid in own_claude_pids(ctl).await {
                if ctl.exec(&["kill", "-9", &pid], Duration::from_millis(5000)).await.0 == 0 {
                    killed += 1;
                }
            }
            reply(if killed > 0 { "⛔ kill -9 sent — wrapper will auto-respawn within ~30s".to_string() } else { "(no matching claude TUI to kill; wrapper may already be respawning)".to_string() }).await;
            true
        }
        _ => handlers::dispatch(ctl, a, &inner, &args).await, // [c1] A4
    }
}

/// The five lines of /status (channel-bot-control.ts `daemonStatus`).
async fn status_text(ctl: &Ctl, _streams: usize) -> String {
    use process::field; // [c1] A9 probe the live port, including JSON on non-2xx responses
    let health = match process::health(ctl).await {
        Ok(value) => value,
        Err(error) => return format!("(daemon health probe failed: {error})"),
    };
    let tui = own_claude_pids(ctl).await.into_iter().next().unwrap_or_else(|| "not running".to_string());
    [
        format!("daemon: pid={} uptime={}s sessions={}", field(&health, "pid", None), field(&health, "uptime_s", None), field(&health, "active_sessions", None)),
        format!("bot: {} polling={}", field(&health, "bot_username", Some("?")), field(&health, "polling", None)),
        format!("lastUpdate: {}", field(&health, "last_update_id", Some("0"))),
        format!("pending: {}", field(&health, "pending_disk_count", Some("0"))),
        format!("claude TUI pid: {tui}"),
    ]
    .join("\n")
}

/// Seconds since this program started. Called once at start, so that the clock starts there.
pub fn uptime_s() -> u64 {
    node::origin().1.elapsed().as_secs() // [c1] A1
}

/// The Claude Code processes of the agent's own tmux session: a pane's process, or a direct child of one, whose
/// command names claude (channel-bot-control.ts `ownClaudePids`).
pub async fn own_claude_pids(ctl: &Ctl) -> Vec<String> { // [c1] A9
    let tmux = &ctl.tmux;
    let panes = ctl.exec(&["tmux", "list-panes", "-t", &format!("={tmux}:"), "-F", "#{pane_pid}"], Duration::from_millis(5000)).await;
    if panes.0 != 0 {
        return Vec::new();
    }
    let pane_pids: Vec<&str> = panes.1.lines().map(str::trim).filter(|s| !s.is_empty()).collect();
    let ps = ctl.exec(&["ps", "-A", "-o", "pid=,ppid=,command="], Duration::from_millis(5000)).await;
    process::processes(&pane_pids, &ps.1) // [c1] A9 parse command after the complete PPID field
}

/// Closes the agent's tmux session and makes sure what keeps it is running (channel-bot-control.ts
/// `restartClaudeTUI`, `stopTuiForRestart`, `ensureWrapperSystemd`). This program starts nothing itself.
pub async fn restart(ctl: &Ctl, source: Option<&Asked>, retry_pid: Option<i64>, deliberate: bool) -> Result<String, String> { // [c1] A13
    if ctl.tmux.trim().is_empty() {
        return Err("未設定主對話 tmux session".into());
    }
    if deliberate { handlers::deliberate(ctl, source, false); } // [c1] A13
    let (stopped, action) = if let Some(pid) = retry_pid { // [c1] A13
        (process::stop_pid(pid).await?, "TUI restart")
    } else {
        let target = format!("={}", ctl.tmux);
        let kill = ctl.exec(&["tmux", "kill-session", "-t", &target], Duration::from_millis(8000)).await;
        if kill.0 != 0 && !process::missing_session(&kill.2) {
            return Err(format!("tmux kill-session {target} failed ({}): {}", kill.0, kill.2.trim()));
        }
        (format!("tmux kill: {}", kill.0), "TUI tmux session closed")
    };
    let label = ctl.wrapper_label.as_deref().unwrap_or("");
    if ctl.systemd {
        if label.is_empty() {
            return Err(format!("{action} ({stopped}), but CHANNEL_BOT_WRAPPER_LABEL is not set, so there is no wrapper unit to confirm a respawn"));
        }
        let probe = ctl.exec(&["systemctl", "--user", "is-active", label], Duration::from_millis(5000)).await;
        if probe.0 == 0 && probe.1.trim() == "active" {
            return Ok(format!("wrapper ({label}) 健在，監控 tick 會自動重啟 TUI"));
        }
        let start = ctl.exec(&["systemctl", "--user", "start", label], Duration::from_millis(25000)).await;
        if start.0 != 0 {
            let was = if probe.1.trim().is_empty() { probe.0.to_string() } else { probe.1.trim().to_string() };
            return Err(format!("wrapper {label} not active ({was}) AND systemctl --user start failed ({}): {} ({stopped})", start.0, clip(start.2.trim(), 200)));
        }
        return Ok(format!("wrapper ({label}) 剛才沒在跑，已重新拉起"));
    }
    if label.is_empty() {
        return Err(format!("{action} ({stopped}), but CHANNEL_BOT_WRAPPER_LABEL is not set, so there is no wrapper service to confirm a respawn"));
    }
    // SAFETY: getuid has no failure mode and touches no memory.
    let service = format!("gui/{}/{label}", unsafe { libc::getuid() });
    let probe = ctl.exec(&["launchctl", "print", &service], Duration::from_millis(5000)).await;
    if probe.0 == 0 && probe.1.contains("state = running") {
        return Ok(format!("wrapper ({label}) 健在，監控 tick 會自動重啟 TUI"));
    }
    let kick = ctl.exec(&["launchctl", "kickstart", &service], Duration::from_millis(25000)).await;
    if kick.0 != 0 {
        return Err(format!("wrapper {label} not running AND kickstart failed ({}): {} ({stopped})", kick.0, clip(kick.2.trim(), 200)));
    }
    Ok(format!("wrapper ({label}) 剛才沒在跑，已重新拉起"))
}

fn clip(s: &str, units: usize) -> String {
    let mut n = 0;
    s.chars().take_while(|c| { n += c.len_utf16(); n <= units }).collect()
}

/// `tmux send-keys -t <session> <keys…>` (channel-bot-control.ts `tmuxSendKeys`, `tmuxSendCtrlKey`).
pub async fn send_keys(ctl: &Ctl, keys: &[&str]) -> Result<(), String> { // [c1] A10
    let tmux = ctl.tmux.as_str();
    let mut argv = vec!["tmux", "send-keys", "-t", tmux];
    argv.extend_from_slice(keys);
    let (code, _, err) = ctl.exec(&argv, Duration::from_millis(8000)).await;
    if code == 0 {
        Ok(())
    } else {
        Err(format!("tmux send-keys failed ({code}): {}", clip(err.trim(), 200)))
    }
}

/// Runs a program and gives its exit code and what it wrote. Past the time it is killed: 124, with what it wrote so
/// far; one that could not be started is 127 (channel-bot-control.ts `runCommand`).
pub async fn exec(argv: &[&str], limit: Duration) -> (i32, String, String) {
    process::execute(argv, limit, &[]).await // [c1] A1 retain partial output, stop on exit or timeout
}

/// One plain answer of the daemon to the person, in the command's chat and topic, as `system:control` (server.ts
/// `connectorAnswer`, `connectorReply`). A failure is logged and swallowed: the command is not run again for it.
async fn say(_member: &Arc<Member>, ctl: &Ctl, a: &Asked, text: String) {
    let _ = a.answer(ctl, text, Vec::new(), None).await; // [c1] A6–A7, A16
}

// [c1] A7 Keep one key and timestamp even if the conversation lookup times out.
async fn plain(member: &Arc<Member>, ctl: &Ctl, a: &Asked, text: String, key: Option<String>) {
    let _queue = reply::queue(ctl, &a.chat).lock_owned().await;
    let sent_at = iso(now_ms());
    let cid = match reply::conversation(ctl, &a.chat).await {
        Ok(id) => Some(id),
        Err(crate::onsen::Fail::Network(e)) if reply::timeout(&e) => None,
        Err(crate::onsen::Fail::Refused(408 | 504, _)) => None,
        Err(_) => {
            tracing::warn!("{}: a command's answer was not sent: Onsen has no conversation for chat {}", ctl.agent, a.chat);
            return;
        }
    };
    let key = key.unwrap_or_else(|| format!("c:{}:{}:out:{}", ctl.agent, cid.as_deref().unwrap_or(&a.chat), uuid()));
    let mut body = json!({ "idem_key": key, "sender": "system:control", "body": text, "kind": "text", "sent_at": sent_at });
    if let Some(thread) = reply::target_topic(a) { // [c1] A7
        body["thread"] = json!(thread);
    }
    if let Some(turn) = &a.turn {
        body["turn_id"] = json!(turn);
    }
    if let Some(id) = cid { body["conversation_id"] = json!(id); } else { // [c1] A7
        body["_chat"] = json!(a.chat);
        member.push(false, "POST", "/v1/messages".into(), body, None).await;
        return;
    }
    let mut tries = 0;
    loop {
        match member.request(reqwest::Method::POST, "/v1/messages", Some(&body), None, Duration::from_millis(5000)).await {
            Ok((status, data)) if (200..300).contains(&status) => return reply::written(ctl, a, &data).await, // [c1] A7
            Err(crate::onsen::Fail::NoCredential) => { tracing::warn!("{}: command push failed: no mesh credential", ctl.agent); return; } // [c1] A7
            Ok((408 | 504, _)) => break,
            Err(crate::onsen::Fail::Network(e)) if e.to_lowercase().contains("timed out") || e.to_lowercase().contains("timeout") => break,
            Ok((400, refused)) if body.get("thread").is_some() && node::why(400, &refused).to_lowercase().contains("thread") => {
                body.as_object_mut().map(|b| b.remove("thread"));
            }
            Ok((status, refused)) if (400..500).contains(&status) => {
                tracing::warn!("{}: a command's answer was refused: {}", ctl.agent, node::why(status, &refused));
                return;
            }
            other => {
                if tries >= 1 {
                    tracing::warn!("{}: a command's answer was not sent: {}", ctl.agent, match other {
                        Ok((status, refused)) => node::why(status, &refused),
                        Err(e) => e.to_string(),
                    });
                    return;
                }
                tries += 1;
            }
        }
    }
    // Onsen gave no answer in time: sent by the outbox under the same key.
    member.push(false, "POST", "/v1/messages".into(), body, None).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_command_is_read_from_the_head_of_a_message() {
        let c = parse("  /MoDeL@AdaBot   opus  ").unwrap();
        assert_eq!((c.name.as_str(), c.target.as_deref(), c.text.as_str()), ("/model", Some("AdaBot"), "/model   opus"));
        assert_eq!(parse("/status").unwrap(), Command { name: "/status".into(), target: None, text: "/status".into() });
        assert_eq!(parse("/kill-stuck now").unwrap().name, "/kill-stuck");
        assert_eq!(parse("/HELP extra").unwrap().text, "/help extra");
        // Not commands: these go on to the session as they are.
        for text in ["/help?", "/ status", "/1x", "hello /status", "/clear@", "/clear@bot!", "上一回合被打斷，接著做。\n/status"] {
            assert!(parse(text).is_none(), "{text}");
        }
        assert!(known("/status") && known("/kill-stuck") && !known("/nosuch") && !known("/main"));
    }

    #[tokio::test]
    async fn a_program_is_run_with_a_time_limit() {
        assert_eq!(exec(&["sh", "-c", "printf abc; exit 3"], Duration::from_secs(5)).await, (3, "abc".to_string(), String::new()));
        assert_eq!(exec(&["sh", "-c", "sleep 5"], Duration::from_millis(200)).await.0, 124);
        assert_eq!(exec(&["/no/such/program"], Duration::from_secs(1)).await.0, 127);
    }
}
