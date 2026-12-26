//! A person's slash commands, run by the node itself and never handed to the session (server.ts `connectorCommand`,
//! `authorizedCommandChat`; channel-bot-control.ts `handleControlSlash`). The texts are the per-agent daemon's, word for word.
#![allow(dead_code)] // not wired into the agent yet

use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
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
}

/// A slash command at the head of a message (entities.ts `telegramCommand`).
#[derive(Debug, PartialEq)]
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
    let trimmed = text.trim();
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
    if tail.chars().next().is_some_and(|c| !c.is_whitespace()) {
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

/// Chats whose kind Onsen could not say: warned of once each, until an answer comes.
static FAILED_CHATS: Mutex<Vec<String>> = Mutex::new(Vec::new());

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
            let mut failed = FAILED_CHATS.lock().unwrap();
            if !failed.iter().any(|c| c == chat) {
                failed.push(chat.to_string());
                let why = match &answer {
                    Ok((200, _)) => "unknown conversation kind".to_string(),
                    Ok((status, body)) => crate::tools::why(*status, body),
                    Err(_) => "no response".to_string(),
                };
                tracing::warn!("{}: connector: could not determine the kind of {chat} ({why}). Delivering as text and retrying the lookup on the next command", ctl.agent);
            }
            return None;
        };
        FAILED_CHATS.lock().unwrap().retain(|c| c != chat);
        if kind == "call" {
            return None;
        }
        group = kind != "direct";
    }
    if group && (command.target.is_none() || sender.is_none_or(|s| s.is_empty()) || sender != ctl.owner.as_deref()) {
        return None;
    }
    if let Some(target) = &command.target {
        if (group || command.name == "/model") && target.to_lowercase() != bot_name(member).await.to_lowercase() {
            return None;
        }
    }
    Some(if group { Place::Group } else { Place::Direct })
}

/// The username of the bot the bridge carries for this member, asked of Onsen and kept ten minutes, an empty answer
/// included (server.ts `bridgeBotName`, onsen-connector.ts `cachedBridgeBotName`).
pub async fn bot_name(member: &Member) -> String {
    static KEPT: Mutex<Vec<(String, Instant, String)>> = Mutex::new(Vec::new());
    if let Some((_, _, name)) = KEPT.lock().unwrap().iter().find(|(m, at, _)| *m == member.name && at.elapsed() < Duration::from_secs(600)) {
        return name.clone();
    }
    let path = format!("/v1/members/{}/extension-records", encode(&member.name));
    let (mut seen, mut cursor, mut found) = (Vec::new(), String::new(), String::new());
    loop {
        seen.push(cursor.clone());
        let query = if cursor.is_empty() { path.clone() } else { format!("{path}?cursor={}", encode(&cursor)) };
        let page = match member.get(&query, Duration::from_millis(3000)).await {
            Ok((200, body)) => if body["data"].is_object() { body["data"].clone() } else { body },
            _ => break,
        };
        let Some(items) = page["items"].as_array() else { break };
        let endpoint = items.iter().find(|x| {
            x["collection"] == "endpoints" && x["member"] == member.name.as_str() && x["state"] == "ok" && truthy(&x["attributes"]["bot_id"]) && x["attributes"]["username"].as_str().is_some_and(|u| !u.is_empty())
        });
        if let Some(e) = endpoint {
            found = e["attributes"]["username"].as_str().unwrap_or("").trim_start_matches('@').to_string();
            break;
        }
        cursor = page["next_cursor"].as_str().unwrap_or("").to_string();
        if cursor.is_empty() || seen.contains(&cursor) {
            break;
        }
    }
    let mut kept = KEPT.lock().unwrap();
    kept.retain(|(m, ..)| *m != member.name);
    kept.push((member.name.clone(), Instant::now(), found.clone()));
    found
}

fn truthy(v: &Value) -> bool {
    !(v.is_null() || *v == false || *v == 0 || *v == "")
}

const START_TEXT: &str = "This bot bridges Telegram to a Claude Code session.\n\nTo pair:\n1. DM me anything — you'll get a 6-char code\n2. In Claude Code: /telegram:access pair <code>\n\nAfter that, DMs here reach that session.";
const HELP_TEXT: &str = "Messages you send here route to a paired Claude Code session. Text and photos are forwarded; replies and reactions come back.\n\n/start — pairing instructions\n/status — check your pairing state";

/// One command of a person, as it arrived.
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
}

/// Runs the command. True: handled here. False: no handler took it, and the text goes on to the session.
pub async fn run(member: &Arc<Member>, ctl: &Ctl, a: &Asked) -> bool {
    let cmd = a.command.name.as_str();
    // The handlers below read the bare command in a group and for /model; elsewhere the text as written.
    let text = if a.place == Place::Group || cmd == "/model" { a.command.text.clone() } else { a.original.trim().to_string() };
    let reply = |msg: String| say(member, ctl, a, msg);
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
        _ => {}
    }
    // channel-bot-control.ts `forwardSharedTuiSlash`: /input first, so that `/input /clear` types `/clear` literally.
    if let Some(rest) = text.strip_prefix("/input").filter(|r| r.is_empty() || r.starts_with(char::is_whitespace)) {
        // The payload is everything after the one separator, kept as written.
        let payload: String = rest.chars().skip(1).collect();
        if payload.trim().is_empty() {
            reply("usage: `/input <text>` — sends text as keystrokes to the claude TUI (multi-line supported, each line gets its own Enter). Example:\n```\n/input /plugin marketplace add anthropics/skills\n/plugin install document-skills@anthropic-agent-skills\n```".to_string()).await;
            return true;
        }
        let lines: Vec<&str> = payload.split('\n').collect();
        let (mut sent, mut failures) = (0, Vec::new());
        for (i, line) in lines.iter().enumerate() {
            match send_keys(&ctl.tmux, &[line, "Enter"]).await {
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
    let trimmed = text.trim();
    if !trimmed.starts_with('/') {
        return false;
    }
    let inner = trimmed.split_whitespace().next().unwrap_or("").to_lowercase();
    match inner.as_str() {
        "/sigint" | "/stop" | "/cancel" => {
            match send_keys(&ctl.tmux, &["C-c"]).await {
                Ok(()) => reply(format!("✅ 已送 C-c（{inner}）到 {}", ctl.tmux)).await,
                Err(e) => reply(format!("❌ {inner} 失敗: {e}")).await,
            }
            true
        }
        "/restart" => {
            match restart(ctl).await {
                Ok(how) => reply(format!("🔁 restarting — tmux session 已砍，{how}。TUI 回線約 30–60s（監控 tick + 啟動等待）。")).await,
                Err(e) => reply(format!("❌ restart claude TUI failed: {e}")).await,
            }
            true
        }
        "/kill-stuck" | "/kill_stuck" => {
            let mut killed = 0;
            for pid in own_claude_pids(&ctl.tmux).await {
                if exec(&["kill", "-9", &pid], Duration::from_millis(5000)).await.0 == 0 {
                    killed += 1;
                }
            }
            reply(if killed > 0 { "⛔ kill -9 sent — wrapper will auto-respawn within ~30s".to_string() } else { "(no matching claude TUI to kill; wrapper may already be respawning)".to_string() }).await;
            true
        }
        _ => false,
    }
}

/// The five lines of /status (channel-bot-control.ts `daemonStatus`).
async fn status_text(ctl: &Ctl, streams: usize) -> String {
    let pending = ctl
        .state_dir
        .as_ref()
        .and_then(|d| std::fs::read_dir(d.join("inbox/pending")).ok())
        .map(|entries| entries.flatten().filter(|e| e.file_name().to_string_lossy().ends_with(".json")).count())
        .unwrap_or(0);
    let tui = own_claude_pids(&ctl.tmux).await.into_iter().next().unwrap_or_else(|| "not running".to_string());
    [
        format!("daemon: pid={} uptime={}s sessions={streams}", std::process::id(), uptime_s()),
        "bot: ? polling=false".to_string(),
        "lastUpdate: 0".to_string(),
        format!("pending: {pending}"),
        format!("claude TUI pid: {tui}"),
    ]
    .join("\n")
}

/// Seconds since this program started. Called once at start, so that the clock starts there.
pub fn uptime_s() -> u64 {
    static STARTED: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
    STARTED.get_or_init(Instant::now).elapsed().as_secs()
}

/// The Claude Code processes of the agent's own tmux session: a pane's process, or a direct child of one, whose
/// command names claude (channel-bot-control.ts `ownClaudePids`).
pub async fn own_claude_pids(tmux: &str) -> Vec<String> {
    let panes = exec(&["tmux", "list-panes", "-t", &format!("={tmux}:"), "-F", "#{pane_pid}"], Duration::from_millis(5000)).await;
    if panes.0 != 0 {
        return Vec::new();
    }
    let pane_pids: Vec<&str> = panes.1.lines().map(str::trim).filter(|s| !s.is_empty()).collect();
    let ps = exec(&["ps", "-A", "-o", "pid=,ppid=,command="], Duration::from_millis(5000)).await;
    let mut out = Vec::new();
    for line in ps.1.lines() {
        let mut parts = line.split_whitespace();
        let (Some(pid), Some(ppid)) = (parts.next(), parts.next()) else { continue };
        if !pid.bytes().all(|b| b.is_ascii_digit()) || !ppid.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        let command = line.trim_start().splitn(3, char::is_whitespace).nth(2).unwrap_or("");
        if (pane_pids.contains(&pid) || pane_pids.contains(&ppid)) && command.contains("claude") {
            out.push(pid.to_string());
        }
    }
    out
}

/// Closes the agent's tmux session and makes sure what keeps it is running (channel-bot-control.ts
/// `restartClaudeTUI`, `stopTuiForRestart`, `ensureWrapperSystemd`). This program starts nothing itself.
pub async fn restart(ctl: &Ctl) -> Result<String, String> {
    if ctl.tmux.trim().is_empty() {
        return Err("未設定主對話 tmux session".into());
    }
    let target = format!("={}", ctl.tmux);
    let kill = exec(&["tmux", "kill-session", "-t", &target], Duration::from_millis(8000)).await;
    let gone = |e: &str| {
        let e = e.to_lowercase();
        e.contains("can't find session") || e.contains("no server running") || (e.contains("error connecting to ") && e.contains("no such file or directory"))
    };
    if kill.0 != 0 && !gone(&kill.2) {
        return Err(format!("tmux kill-session {target} failed ({}): {}", kill.0, kill.2.trim()));
    }
    let stopped = format!("tmux kill: {}", kill.0);
    let action = "TUI tmux session closed";
    let label = ctl.wrapper_label.as_deref().unwrap_or("");
    if ctl.systemd {
        if label.is_empty() {
            return Err(format!("{action} ({stopped}), but CHANNEL_BOT_WRAPPER_LABEL is not set, so there is no wrapper unit to confirm a respawn"));
        }
        let probe = exec(&["systemctl", "--user", "is-active", label], Duration::from_millis(5000)).await;
        if probe.0 == 0 && probe.1.trim() == "active" {
            return Ok(format!("wrapper ({label}) 健在，監控 tick 會自動重啟 TUI"));
        }
        let start = exec(&["systemctl", "--user", "start", label], Duration::from_millis(25000)).await;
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
    let probe = exec(&["launchctl", "print", &service], Duration::from_millis(5000)).await;
    if probe.0 == 0 && probe.1.contains("state = running") {
        return Ok(format!("wrapper ({label}) 健在，監控 tick 會自動重啟 TUI"));
    }
    let kick = exec(&["launchctl", "kickstart", &service], Duration::from_millis(25000)).await;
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
pub async fn send_keys(tmux: &str, keys: &[&str]) -> Result<(), String> {
    let mut argv = vec!["tmux", "send-keys", "-t", tmux];
    argv.extend_from_slice(keys);
    let (code, _, err) = exec(&argv, Duration::from_millis(8000)).await;
    if code == 0 {
        Ok(())
    } else {
        Err(format!("tmux send-keys failed ({code}): {}", clip(err.trim(), 200)))
    }
}

/// Runs a program and gives its exit code and what it wrote. Past the time it is killed: 124, with what it wrote so
/// far; one that could not be started is 127 (channel-bot-control.ts `runCommand`).
pub async fn exec(argv: &[&str], limit: Duration) -> (i32, String, String) {
    use tokio::io::AsyncReadExt;
    let mut child = match tokio::process::Command::new(argv[0]).args(&argv[1..]).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).kill_on_drop(true).spawn() {
        Ok(child) => child,
        Err(e) => return (127, String::new(), e.to_string()),
    };
    let (mut out, mut err) = (child.stdout.take(), child.stderr.take());
    let read = async {
        let (mut o, mut e) = (Vec::new(), Vec::new());
        let _ = tokio::join!(
            async { if let Some(s) = out.as_mut() { let _ = s.read_to_end(&mut o).await; } },
            async { if let Some(s) = err.as_mut() { let _ = s.read_to_end(&mut e).await; } }
        );
        let status = child.wait().await;
        (status.ok().and_then(|s| s.code()).unwrap_or(-1), String::from_utf8_lossy(&o).into_owned(), String::from_utf8_lossy(&e).into_owned())
    };
    match tokio::time::timeout(limit, read).await {
        Ok(done) => done,
        Err(_) => (124, String::new(), format!("timed out after {} ms", limit.as_millis())),
    }
}

/// One plain answer of the daemon to the person, in the command's chat and topic, as `system:control` (server.ts
/// `connectorAnswer`, `connectorReply`). A failure is logged and swallowed: the command is not run again for it.
async fn say(member: &Arc<Member>, ctl: &Ctl, a: &Asked, text: String) {
    let sent_at = iso(now_ms());
    let cid = match member.get(&format!("/v1/conversations/by-chat/{}", encode(&a.chat)), Duration::from_millis(5000)).await {
        _ if a.chat.starts_with("onsen:") => a.chat.trim_start_matches("onsen:").to_string(),
        Ok((200, body)) => match &body["data"]["id"] {
            Value::String(s) => s.clone(),
            Value::Number(n) => n.to_string(),
            _ => String::new(),
        },
        _ => String::new(),
    };
    if cid.is_empty() {
        tracing::warn!("{}: a command's answer was not sent: Onsen has no conversation for chat {}", ctl.agent, a.chat);
        return;
    }
    let mut body = json!({ "conversation_id": cid, "idem_key": format!("c:{}:{cid}:out:{}", ctl.agent, uuid()), "sender": "system:control", "body": text, "kind": "text", "sent_at": sent_at });
    if let Some(thread) = &a.thread {
        body["thread"] = json!(thread);
    }
    if let Some(turn) = &a.turn {
        body["turn_id"] = json!(turn);
    }
    let mut tries = 0;
    loop {
        match member.request(reqwest::Method::POST, "/v1/messages", Some(&body), None, Duration::from_millis(5000)).await {
            Ok((status, _)) if (200..300).contains(&status) => return,
            Ok((408 | 504, _)) => break,
            Err(crate::onsen::Fail::Network(e)) if e.to_lowercase().contains("timed out") || e.to_lowercase().contains("timeout") => break,
            Ok((400, refused)) if body.get("thread").is_some() && crate::tools::why(400, &refused).to_lowercase().contains("thread") => {
                body.as_object_mut().map(|b| b.remove("thread"));
            }
            Ok((status, refused)) if (400..500).contains(&status) => {
                tracing::warn!("{}: a command's answer was refused: {}", ctl.agent, crate::tools::why(status, &refused));
                return;
            }
            other => {
                if tries >= 1 {
                    tracing::warn!("{}: a command's answer was not sent: {}", ctl.agent, match other {
                        Ok((status, refused)) => crate::tools::why(status, &refused),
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
