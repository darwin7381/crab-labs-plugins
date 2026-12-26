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
    #[serde(default)]
    pub lanes_agent: Option<String>,
    #[serde(default)]
    pub lanes_dir: Option<PathBuf>,
    #[serde(default)]
    pub lanes_python: Option<String>,
    #[serde(default)]
    pub claude_config_dir: Option<PathBuf>,
    #[serde(default)]
    pub lanes_tg_state_dir: Option<PathBuf>,
    #[serde(default)]
    pub lanes_tg_port: Option<u16>,
    #[serde(default)]
    pub lanes_archive_days: Option<f64>,
    #[serde(default)]
    pub lanes_state_retention_days: Option<f64>,
    #[serde(default)]
    pub lanes_journal_max_bytes: Option<i64>,
    #[serde(default)]
    pub genesis_logos_url: Option<String>,
    #[serde(default)]
    pub lanes_router: Option<PathBuf>,
    #[serde(default)]
    pub lanes_wake_decide: Option<String>,
    #[serde(default)]
    pub lanes_tz: Option<String>,
    #[serde(default)]
    pub onsen_stuck_s: Option<f64>,
    #[serde(default)]
    pub lanes_max: Option<i64>,
    #[serde(default)]
    pub lanes_notify_profile: Option<String>,
    #[serde(default)]
    pub lanes_handoff_fallback_ms: Option<i64>,
    #[serde(default)]
    pub lanes_handoff_reply_min: Option<i64>,
    #[serde(default)]
    pub lanes_countdown: Option<String>,
    #[serde(default)]
    pub lanes_defer_max_wait_s: Option<f64>,
    #[serde(default)]
    pub lanes_hop_limit: Option<i64>,
    #[serde(default)]
    pub lanes_thread_budget: Option<i64>,
    #[serde(default)]
    pub lanes_resume_max_age_ms: Option<i64>,
    #[serde(default)]
    pub lanes_critical_deadline_ms: Option<i64>,
    #[serde(default)]
    pub lanes_quota_max_age_min: Option<i64>,
    #[serde(default)]
    pub lanes_session_busy_retry_ms: Option<i64>,
    #[serde(default)]
    pub lanes_mail_rotate_tokens: Option<i64>,
    #[serde(default)]
    pub lanes_mail_rotate_fresh: Option<i64>,
    #[serde(default)]
    pub lanes_alert_repeat_minutes: Option<i64>,
    #[serde(default)]
    pub lanes_alert_rerun_gap_s: Option<i64>,
    #[serde(default)]
    pub lanes_incident_window_s: Option<i64>,
    #[serde(default)]
    pub lanes_close_grace_ms: Option<i64>,
    #[serde(default)]
    pub lanes_quota_one_slot_at: Option<f64>,
    #[serde(default)]
    pub lanes_quota_half_at: Option<f64>,
    #[serde(default)]
    pub lanes_alert_worse_frac: Option<f64>,
    #[serde(default)]
    pub lanes_model: Option<String>,
    #[serde(default)]
    pub lanes_model_worker: Option<String>,
    #[serde(default)]
    pub lanes_worker_topics: Option<String>,
    #[serde(default)]
    pub lanes_quota_file: Option<PathBuf>,
    #[serde(default)]
    pub lanes_quota_used: Option<serde_json::Value>,
    #[serde(default)]
    pub lanes_mailbox_read_ms: Option<u64>,
    #[serde(default)]
    pub lanes_mention_cards: Option<String>,
    #[serde(default)]
    pub lanes_mention_timeout_ms: Option<u64>,
    #[serde(default)]
    pub mcp_require_token: Option<bool>,
    #[serde(default)]
    pub onsen_sessions_dir: Option<PathBuf>,
    #[serde(default)]
    pub lanes_peer_disclosure_check: Option<bool>,
    #[serde(default)]
    pub lanes_peer_disclosure_p: Option<f64>,
    #[serde(default)]
    pub lanes_peer_disclosure_window_s: Option<f64>,
    #[serde(default)]
    pub lanes_triage_timeout_ms: Option<u64>,
    #[serde(default)]
    pub usage_wall_dir: Option<PathBuf>,
    #[serde(default)]
    pub usage_wall_read: Option<String>,
    #[serde(default)]
    pub usage_wall_cache_ms: Option<i64>,
    #[serde(default)]
    pub lanes_tz_label: Option<String>,
    #[serde(default)]
    pub onsen_wake_log: Option<String>,
    #[serde(default)]
    pub lanes_claude_bin: Option<PathBuf>,
    #[serde(default)]
    pub lanes_retry_backoff_ms: Option<u64>,
    #[serde(default)]
    pub lanes_max_run_ms: Option<u64>,
    #[serde(default)]
    pub lanes_main_stuck_ms: Option<i64>,
    #[serde(default)]
    pub lanes_budget_warn_frac: Option<f64>,
    #[serde(default)]
    pub bash_default_timeout_ms: Option<f64>,
    #[serde(default)]
    pub mcp_tool_timeout: Option<f64>,
    #[serde(default)]
    pub lanes_main_same_matter_p: Option<f64>,
    #[serde(default)]
    pub lanes_main_commit_p: Option<f64>,
    #[serde(default)]
    pub lanes_main_commit_deadline_p: Option<f64>,
    #[serde(default)]
    pub lanes_line_news_p: Option<f64>,
    #[serde(default)]
    pub lanes_svc_allow: Option<String>,
    #[serde(default)]
    pub lanes_topic_sweep_ms: Option<u64>,
    #[serde(default)]
    pub channel_bot_wrapper_label: Option<String>,
    #[serde(default)]
    pub channel_bot_service_manager: Option<String>,
    #[serde(default)]
    pub channel_bot_projects_dir: Option<PathBuf>,
    #[serde(default)]
    pub channel_bot_resume_chain_file: Option<PathBuf>,
    #[serde(default)]
    pub channel_bot_control_wait_ms: Option<u64>,
    #[serde(default)]
    pub channel_bot_model_scope: Option<String>,
    #[serde(default)]
    pub channel_bot_model_choices: Option<String>,
    #[serde(default)]
    pub onsen_record: Option<String>,
    #[serde(default)]
    pub onsen_agents: Option<String>,
    #[serde(default)]
    pub onsen_registry_cli: Option<String>,
    #[serde(default)]
    pub onsen_claude_bin: Option<String>,
    #[serde(default)]
    pub onsen_shared_dir: Option<PathBuf>,
    #[serde(default)]
    pub onsen_peer_lookup: Option<String>,
    #[serde(default)]
    pub onsen_registry_first_check_ms: Option<i64>,
    #[serde(default)]
    pub onsen_call_state: Option<String>,
    #[serde(default)]
    pub crab_labs_plugins_env: Option<PathBuf>,
    #[serde(default)]
    pub lanes_log_root: Option<String>,
    #[serde(default)]
    pub jev_screen_questions: Option<PathBuf>,
    #[serde(default)]
    pub typesafe_key_file: Option<PathBuf>,
    #[serde(default)]
    pub typesafe_api_key: Option<String>,
    #[serde(default)]
    pub typesafe_base_url: Option<String>,
    #[serde(default)]
    pub typesafe_default_model: Option<String>,
    #[serde(default)]
    pub jev_screen_poll_ms: Option<f64>,
    #[serde(default)]
    pub jev_screen_timeout_ms: Option<f64>,
    #[serde(default)]
    pub jev_screen_max_per_min: Option<f64>,
    #[serde(default)]
    pub jev_screen: Option<String>,
    #[serde(default)]
    pub screen_judge: Option<String>,
    #[serde(default)]
    pub onsen_observation: Option<String>,
    #[serde(default)]
    pub onsen_inbound: Option<String>,
    #[serde(default)]
    pub onsen_agent_rows: Option<String>,
    #[serde(default)]
    pub onsen_verdict: Option<String>,
    #[serde(default)]
    pub onsen_work: Option<String>,
    #[serde(default)]
    pub onsen_job_rows: Option<String>,
    #[serde(default)]
    pub screen_registry_grace_ms: Option<f64>,
    #[serde(default)] pub watch_menu_s: Option<f64>, // [s2]
    #[serde(default)] pub watch_sleep_s: Option<f64>, // [s2]
    #[serde(default)] pub watch_idle_work_s: Option<f64>, // [s2]
    #[serde(default)] pub watch_quiet_warn_s: Option<f64>, // [s2]
    #[serde(default)] pub watch_quiet_red_s: Option<f64>, // [s2]
    #[serde(default)] pub onsen_status_heartbeat_s: Option<f64>, // [s2]
    #[serde(default)] pub onsen_status_throttle_ms: Option<i64>, // [s2]
    #[serde(default)] pub onsen_status_fast: Option<String>, // [s2]
    #[serde(default)] pub onsen_owner: Option<String>, // [s2]
    #[serde(default)] pub onsen_perm_restart_grace_ms: Option<i64>, // [s2]
    #[serde(default)]
    pub duty_officer_claude: Option<PathBuf>,
    #[serde(default)]
    pub duty_officer_rulings_to: Option<String>,
    #[serde(default)]
    pub fleet_core_base: Option<String>,
    #[serde(default)]
    pub channel_inject_token: Option<String>,
    #[serde(default)]
    pub fleet_launch_tmux: Option<PathBuf>,
    #[serde(default)]
    pub agent_inbox_self: Option<String>,
    #[serde(default)]
    pub agent_inbox_registry: Option<PathBuf>,
    #[serde(default)]
    pub lanes_block_facts: Option<String>,
    #[serde(default)]
    pub startup_picker_poll_ms: Option<i64>,
    #[serde(default)]
    pub startup_picker_fast_ms: Option<i64>,
    #[serde(default)]
    pub onsen_picker_perm_grace_ms: Option<i64>,
    #[serde(default)]
    pub lanes_main_idle_confirm_ms: Option<i64>,
    #[serde(default)]
    pub lanes_main_doing_newest_min: Option<f64>,
    #[serde(default)]
    pub quota_text_agents: Option<String>,
    #[serde(default)]
    pub lanes_main_chat_timeout_ms: Option<u64>,
    #[serde(default)]
    pub lanes_offer_lease_ms: Option<i64>,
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
