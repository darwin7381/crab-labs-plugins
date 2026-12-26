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
