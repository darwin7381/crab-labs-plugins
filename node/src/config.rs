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
    /// This machine's name in connector strings. Absent: the host name.
    #[serde(default)]
    pub machine: Option<String>,
    #[serde(default, rename = "agent")]
    pub agents: Vec<AgentConf>,
}

#[derive(Deserialize, Clone)]
pub struct AgentConf {
    pub name: String,
    /// File holding the bearer token this agent's Claude Code sends. Absent: no check (lab).
    #[serde(default)]
    pub token_file: Option<PathBuf>,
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
    /// The member name of the person this agent answers to.
    #[serde(default)]
    pub owner: Option<String>,
    /// That person's chat id: the default chat of chat_history.
    #[serde(default)]
    pub owner_chat: Option<String>,
}

pub fn load(path: &Path) -> Res<Config> {
    let conf: Config = toml::from_str(&std::fs::read_to_string(path)?)?;
    let mut seen = std::collections::HashSet::new();
    for a in &conf.agents {
        let ok = !a.name.is_empty() && a.name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
        if !ok || !seen.insert(a.name.as_str()) {
            return Err(format!("agent name {:?} is invalid or repeated", a.name).into());
        }
    }
    Ok(conf)
}
