use std::path::{Path, PathBuf};

use serde::Deserialize;

use crate::Res;

#[derive(Deserialize, Clone)]
pub struct Config {
    /// Loopback address for hooks and MCP, for example 127.0.0.1:17800.
    pub listen: String,
    pub state_dir: PathBuf,
    /// Lab only: accept messages on /a/{agent}/inject without Onsen.
    #[serde(default)]
    pub test_inject: bool,
    /// Onsen's base URL, for example https://core.kbro.ai/api/onsen. Absent: no Onsen (lab).
    #[serde(default)]
    pub onsen_base: Option<String>,
    /// BTCC's base URL (the per-agent daemons' `BTCC_API_BASE`): where a refused forged message is filed for review.
    #[serde(default)]
    pub btcc_base: Option<String>,
    /// This machine's name in connector strings. Absent: the host name.
    #[serde(default)]
    pub machine: Option<String>,
    /// Where the loopback token of each agent port lives, one file named by the port. Absent: ~/.claude/agent-inbox/mcp-tokens.
    #[serde(default)]
    pub token_dir: Option<PathBuf>,
    #[serde(default, rename = "agent")]
    pub agents: Vec<AgentConf>,
}

impl Config {
    pub fn token_dir(&self) -> PathBuf {
        self.token_dir.clone().unwrap_or_else(|| PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".claude/agent-inbox/mcp-tokens"))
    }
}

#[derive(Deserialize, Clone)]
pub struct AgentConf {
    pub name: String,
    /// File holding the bearer token this agent's Claude Code sends. Absent: no check (lab).
    #[serde(default)]
    pub token_file: Option<PathBuf>,
    /// The two ports of the per-agent daemons this agent used before. The node listens on them
    /// and answers the same paths, so the agent's Claude Code needs no change.
    #[serde(default)]
    pub tg_port: Option<u16>,
    #[serde(default)]
    pub inbox_port: Option<u16>,
    /// The agent's workspace: where its watch commands run.
    #[serde(default)]
    pub workspace: Option<PathBuf>,
    /// The member's name in Onsen. Absent: the agent's name.
    #[serde(default)]
    pub member: Option<String>,
    /// File holding the member's Onsen credential. Absent: this agent does not talk to Onsen.
    #[serde(default)]
    pub credential_file: Option<PathBuf>,
    /// File holding the installation's connector suffix. An agent that moves here from the
    /// per-agent daemon keeps that daemon's file, so Onsen sees the same connector.
    #[serde(default)]
    pub connector_id_file: Option<PathBuf>,
    /// The state directories of the agent's two per-agent daemons. Absent: `.telegram-state` and
    /// `.agent-inbox-state` in the workspace. The node keeps their lists of session ids current,
    /// so that the agent can be moved back to those daemons with its session still connected.
    #[serde(default)]
    pub tg_state_dir: Option<PathBuf>,
    #[serde(default)]
    pub inbox_state_dir: Option<PathBuf>,
    /// The tmux session of the agent's Claude Code. Absent: `claude-<name>`.
    #[serde(default)]
    pub tmux: Option<String>,
    /// The member name of the person this agent answers to.
    #[serde(default)]
    pub owner: Option<String>,
    /// That person's chat id: the default chat of chat_history.
    #[serde(default)]
    pub owner_chat: Option<String>,
}

impl AgentConf {
    pub fn daemon_state(&self, role: &str) -> Option<PathBuf> {
        let (set, default) = match role {
            "tg" => (&self.tg_state_dir, ".telegram-state"),
            "inbox" => (&self.inbox_state_dir, ".agent-inbox-state"),
            _ => return None,
        };
        set.clone().or_else(|| self.workspace.as_ref().map(|ws| ws.join(default)))
    }
}

pub fn load(path: &Path) -> Res<Config> {
    let conf: Config = toml::from_str(&std::fs::read_to_string(path)?)?;
    let mut seen = std::collections::HashSet::new();
    for a in &conf.agents {
        let ok = !a.name.is_empty() && a.name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
        if !ok || !seen.insert(a.name.as_str()) {
            return Err(format!("agent name {:?} is invalid or repeated", a.name).into());
        }
        // Port 0 would bind whatever port the system picks: never what an agent's Claude Code connects to.
        if a.tg_port == Some(0) || a.inbox_port == Some(0) {
            return Err(format!("agent {:?}: port 0 is not a port", a.name).into());
        }
    }
    Ok(conf)
}
