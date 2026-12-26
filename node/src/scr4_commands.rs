//! The views at the command/connector boundary (A78–A80). The caller owns
//! admission, claims, the timer and the reply. Never run a second dispatcher.
#![allow(dead_code)] // called by the command and connector branches at integration

use crate::{
    commands::{Command, Place},
    onsen::{encode, Member},
    render::parse_iso,
};
use serde_json::{json, Value};
use std::{future::Future, time::Duration};

pub(crate) fn slice(s: &str, units: usize) -> String {
    String::from_utf16_lossy(&s.encode_utf16().take(units).collect::<Vec<_>>())
}

pub(crate) fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::String(s) => !s.is_empty(),
        Value::Number(n) => n.as_f64() != Some(0.0),
        _ => true,
    }
}

fn displayed(v: &Value) -> String {
    v.as_str()
        .map(String::from)
        .unwrap_or_else(|| v.to_string())
}

/// A78. The enabled command descriptions are supplied by c1, in declaration
/// order. None means no client. An empty slice still gives the basic menu.
pub(crate) trait ControlMenu {
    fn controls(&self) -> Option<&[(&str, &str)]> {
        None
    }
}
impl ControlMenu for () {}

pub(crate) const MENU_TICK_MS: i64 = 5_000;
#[derive(Default)]
pub(crate) struct Menu {
    accepted: Option<String>,
    tried_at: i64,
}

impl Menu {
    pub fn retry_due(&self, now: i64) -> bool {
        self.accepted.is_none() && now - self.tried_at > 60_000
    }

    fn ordered(controls: &[(&str, &str)]) -> Vec<Value> {
        let mut entries = vec![
            ("start", "Welcome and setup guide"),
            ("help", "What this bot can do"),
            ("status", "Check your pairing status"),
        ];
        for &(name, description) in controls {
            if let Some(entry) = entries.iter_mut().find(|c| c.0 == name) {
                entry.1 = description;
            } else {
                entries.push((name, description));
            }
        }
        entries.sort_by_key(|c| match c.0 {
            "clear" => 0,
            "model" => 1,
            _ => 2,
        });
        entries
            .into_iter()
            .filter(|c| !matches!(c.0, "start" | "help"))
            .map(|(name, desc)| {
                let collapsed = desc
                    .split(|c: char| c.is_whitespace() || c == '\u{feff}')
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
                    .join(" ");
                let desc = slice(&collapsed, 256);
                json!({"name":name,"description":if desc.is_empty() {name} else {&desc}})
            })
            .collect()
    }

    /// Called at start, on a ready receiver edge, or at a due retry tick.
    /// Mark the attempt even if the ordering has already been accepted.
    pub fn prepare(
        &mut self,
        source: &impl ControlMenu,
        can_sync: Option<bool>,
        now: i64,
    ) -> Option<Value> {
        if can_sync == Some(false) {
            return None;
        }
        let controls = source.controls()?;
        self.tried_at = now;
        let commands = Self::ordered(controls);
        let key = serde_json::to_string(&commands).ok()?;
        (self.accepted.as_ref() != Some(&key)).then(|| json!({"commands":commands}))
    }

    pub fn completed(&mut self, body: &Value, response: Option<(u16, &Value)>) {
        if matches!(response, Some((200..=299, _))) {
            self.accepted = Some(body["commands"].to_string());
            let count = body["commands"].as_array().map_or(0, Vec::len);
            tracing::info!(
                "connector: {count} command(s) reported to Onsen (the client's command menu)"
            );
        } else {
            let why = match response {
                None => "no mesh credential".to_owned(),
                Some((status, v)) => {
                    let detail = [&v["error"]["message"], &v["detail"], &v["error"]]
                        .into_iter()
                        .find(|n| !n.is_null());
                    let tail = detail
                        .filter(|d| truthy(d))
                        .map(|d| format!(": {}", displayed(d)))
                        .unwrap_or_default();
                    slice(&format!("HTTP {status}{tail}"), 300)
                }
            };
            tracing::warn!("connector: the command list was not taken by Onsen ({why}); tried again in a minute");
        }
    }

    pub async fn put(member: &Member, agent: &str, body: &Value) -> Option<(u16, Value)> {
        member
            .request(
                reqwest::Method::PUT,
                &format!("/v1/members/{}/commands", encode(agent)),
                Some(body),
                None,
                Duration::from_secs(10),
            )
            .await
            .ok()
    }
}

/// A79. Only after c1 has admitted a command. The command's first token
/// keeps its spelling in direct chats, except for an addressed model switch.
pub(crate) fn control_text<'a>(cmd: &'a Command, place: Place, original: &'a str) -> &'a str {
    if place == Place::Group || cmd.name == "/model" {
        &cmd.text
    } else {
        original.trim()
    }
}

pub(crate) struct ModelNotices {
    prefix: String,
    pub stale: Option<String>,
    pub require_acceptance: bool,
    count: u32,
}

impl ModelNotices {
    pub fn new(
        agent: &str,
        chat: &str,
        command_id: Option<&str>,
        reference: &str,
        has_item: bool,
        started: i64,
        sent: Option<&str>,
    ) -> Self {
        let id = command_id.filter(|s| !s.is_empty()).unwrap_or(reference);
        let at = sent.and_then(parse_iso);
        let stale = if at.is_some_and(|at| at >= started - 600_000) {
            None
        } else {
            let age = at
                .map(|at| format!(" {} 分鐘", (started - at + 30_000) / 60_000))
                .unwrap_or_default();
            Some(format!(
                "沒做：這則 /model 是換版或重開之前{age}送的，太舊了"
            ))
        };
        Self {
            prefix: format!("c:{agent}:{chat}:model:{id}:"),
            stale,
            require_acceptance: !has_item,
            count: 0,
        }
    }

    pub fn next_key(&mut self) -> String {
        if self.stale.is_some() {
            return format!("{}stale", self.prefix);
        }
        self.count += 1;
        format!("{}{}", self.prefix, self.count)
    }
}

/// A80. Probe on a command task. The PID lookup is c1's exact-session
/// own_claude_pids and runs only after a successful JSON parse.
pub(crate) async fn paired_status<F, Fut>(
    user: &str,
    user_id: &str,
    port: u16,
    session: &str,
    pids: F,
) -> String
where
    F: FnOnce(String) -> Fut,
    Fut: Future<Output = Result<Vec<String>, String>>,
{
    let name = if user.is_empty() {
        user_id.to_owned()
    } else {
        format!("@{user}")
    };
    let mut line = format!("Paired as {name}.");
    if session.is_empty() {
        return line;
    }
    line.push_str("\n\n📊 channel-bot status\n\n");
    let probe=async {
        let h=reqwest::Client::builder().no_proxy().build().map_err(|e|e.to_string())?
            .get(format!("http://127.0.0.1:{port}/healthz")).send().await
            .map_err(|e|e.without_url().to_string())?.json::<Value>().await.map_err(|e|e.without_url().to_string())?;
        let tui=pids(session.to_owned()).await?.into_iter().next().unwrap_or_else(||"not running".into());
        let field=|key:&str|h.get(key).map(displayed).unwrap_or_else(||"undefined".into());
        let fallback=|key:&str,default:&str| if h[key].is_null(){default.to_owned()}else{displayed(&h[key])};
        Ok::<_,String>(format!("daemon: pid={} uptime={}s sessions={}\nbot: {} polling={}\nlastUpdate: {}\npending: {}\nclaude TUI pid: {tui}",
          field("pid"),field("uptime_s"),field("active_sessions"),fallback("bot_username","?"),field("polling"),
          fallback("last_update_id","0"),fallback("pending_disk_count","0")))
    }.await;
    line.push_str(&probe.unwrap_or_else(|e| format!("(daemon health probe failed: {e})")));
    line
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        commands::{self, Ctl},
        onsen::iso,
        scr4_test::{Server, Temp},
    };

    struct Commands;
    impl ControlMenu for Commands {
        fn controls(&self) -> Option<&[(&str, &str)]> {
            Some(&[
                ("input", "input"),
                ("clear", "clear"),
                ("model", "pick\ta   model"),
                ("status", " health "),
                ("agents", " "),
            ])
        }
    }

    #[tokio::test]
    async fn a78_menu_retries_only_before_acceptance_and_on_the_first_tick_past_a_minute() {
        let server = Server::new([(503, json!({})), (204, Value::Null)]).await;
        let root = Temp::new();
        let member = server.member(&root, "adam");
        let mut menu = Menu::default();
        assert!(menu.prepare(&(), None, 1).is_none());
        assert!(menu.prepare(&Commands, Some(false), 1).is_none());
        assert_eq!(menu.tried_at, 0);
        for now in [0, 65_000] {
            let body = menu.prepare(&Commands, None, now).unwrap();
            let answer = Menu::put(&member, "adam", &body).await;
            menu.completed(&body, answer.as_ref().map(|(s, v)| (*s, v)));
            assert!(!menu.retry_due(now + 60_000));
            assert_eq!(menu.retry_due(now + 60_000 + MENU_TICK_MS), now == 0);
        }
        assert!(menu.prepare(&Commands, Some(true), 80_000).is_none());
        assert_eq!(menu.tried_at, 80_000);
        let calls = server.calls();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].0, reqwest::Method::PUT);
        assert_eq!(calls[0].1, "/v1/members/adam/commands");
        let menu = calls[0].2["commands"].as_array().unwrap();
        assert_eq!(
            menu.iter()
                .map(|e| e["name"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["clear", "model", "status", "input", "agents"]
        );
        assert_eq!(menu[1]["description"], "pick a model");
        assert_eq!(menu[2]["description"], "health");
        assert_eq!(menu[4]["description"], "agents");
        let long = "🦀".repeat(160);
        assert_eq!(
            Menu::ordered(&[("x", &long)])[1]["description"],
            "🦀".repeat(128)
        );
    }

    #[tokio::test]
    async fn a79_group_and_addressed_model_use_the_authorized_bot_only() {
        let root = Temp::new();
        let agent = crate::onsen::uuid();
        let server=Server::new([(200,json!({"data":{"items":[{"collection":"endpoints","member":agent,"state":"ok","attributes":{"bot_id":1,"username":"@AdaBot"}}]}}))]).await;
        let member = server.member(&root, &agent);
        let conf: crate::config::AgentConf = toml::from_str("name=\"ada\"\ntmux=\"onwtest-s4-1\"\nowner=\"joey\"\nchannel_bot_service_manager=\"launchd\"").unwrap(); // [cmd] c1 binds Ctl from the agent settings
        let ctl = Ctl::bind(&conf, Some(member.clone()), crate::store::Store::open(std::path::Path::new(":memory:")).unwrap()).unwrap();
        for (text, chat, sender, place) in [
            ("/status", "-3", "joey", None),
            ("/status@adabot", "-3", "other", None),
            ("/status@ADABOT", "-3", "joey", Some(Place::Group)),
            ("/model@other opus", "8", "joey", None),
            ("/MoDel@AdaBot opus", "8", "joey", Some(Place::Direct)),
        ] {
            let cmd = commands::parse(text).unwrap();
            let got = commands::authorized(&member, &ctl, chat, Some(sender), &cmd).await;
            assert_eq!(got, place);
            if let Some(place) = got {
                assert_eq!(
                    control_text(&cmd, place, text),
                    if chat == "8" {
                        "/model opus"
                    } else {
                        "/status"
                    }
                );
            }
        }
        assert!(!commands::known(
            &commands::parse("/nosuch x").unwrap().name
        ));
        assert_eq!(server.calls().len(), 1);
    }

    #[test]
    fn a79_stale_unparseable_and_exact_cutoff_use_the_command_identity() {
        let mut stale = ModelNotices::new(
            "ada",
            "8",
            Some("2001"),
            "other",
            true,
            660_000,
            Some(&iso(0)),
        );
        assert_eq!(
            stale.stale.as_deref(),
            Some("沒做：這則 /model 是換版或重開之前 11 分鐘送的，太舊了")
        );
        assert_eq!(stale.next_key(), "c:ada:8:model:2001:stale");
        assert_eq!(stale.next_key(), "c:ada:8:model:2001:stale");
        assert!(!stale.require_acceptance);
        let invalid = ModelNotices::new("ada", "8", None, "x", false, 1, Some("?"));
        assert_eq!(
            invalid.stale.as_deref(),
            Some("沒做：這則 /model 是換版或重開之前送的，太舊了")
        );
        let mut fresh = ModelNotices::new("ada", "8", Some(""), "x", false, 600_000, Some(&iso(0)));
        assert!(fresh.require_acceptance && fresh.stale.is_none());
        assert_eq!(fresh.next_key(), "c:ada:8:model:x:1");
        assert_eq!(fresh.next_key(), "c:ada:8:model:x:2");
    }

    #[tokio::test]
    async fn a80_reads_health_even_on_non_success_and_only_uses_the_first_matching_pid() {
        let server = Server::new([
            (
                503,
                json!({"pid":11,"uptime_s":3,"active_sessions":1,"polling":false}),
            ),
            (200, json!({})),
        ])
        .await;
        let port = server.base.rsplit_once(':').unwrap().1.parse().unwrap();
        let status = paired_status("joey", "8", port, "onwtest-s4-1", |tmux| async move {
            assert_eq!(tmux, "onwtest-s4-1");
            Ok(vec!["92".into(), "93".into()])
        })
        .await;
        assert_eq!(status,"Paired as @joey.\n\n📊 channel-bot status\n\ndaemon: pid=11 uptime=3s sessions=1\nbot: ? polling=false\nlastUpdate: 0\npending: 0\nclaude TUI pid: 92");
        let failure = paired_status("", "8", port, "onwtest-s4-1", |_| async {
            Err("gone".into())
        })
        .await;
        assert_eq!(
            failure,
            "Paired as 8.\n\n📊 channel-bot status\n\n(daemon health probe failed: gone)"
        );
        assert!(server.calls().iter().all(|call| call.1 == "/healthz"));
    }
}
