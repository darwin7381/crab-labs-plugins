//! Commands that use the agent's lane writer and picker.
//! Invoke after authorization and take. All mutations run on that writer,
//! never on the person-delivery path. Other writers supply the Host methods.
#![allow(dead_code)]

#[path = "cmd4_close.rs"]
pub mod close;
#[path = "cmd4_events.rs"]
pub mod events;
#[path = "cmd4_picker.rs"]
pub mod picker;
#[path = "cmd4_renew.rs"]
pub mod renew;
#[path = "cmd4_screen.rs"]
pub mod screen;
#[path = "cmd4_text.rs"]
mod text;

use crate::{
    commands::{Asked, Place},
    config::AgentConf,
    onsen::iso,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{env, fs, path::PathBuf, time::Duration};
use text::*;

#[derive(Default, Clone, Deserialize)]
#[serde(default)]
pub struct Settings {
    pub lanes_dir: Option<PathBuf>,
    pub lanes_agent: Option<String>,
    pub agent_inbox_self: Option<String>,
    pub agent_inbox_registry: Option<PathBuf>,
    pub genesis_logos_url: Option<String>,
    pub lanes_max: Value,
    pub lanes_quota_file: Option<PathBuf>,
    pub lanes_quota_used: Value,
    pub lanes_quota_max_age_min: Value,
    pub lanes_quota_one_slot_at: Value,
    pub lanes_quota_half_at: Value,
    pub lanes_notify_profile: Option<String>,
    pub lanes_tz: String,
    pub lanes_tz_label: String,
    pub lanes_block_facts: Value,
    pub lanes_close_grace_ms: Value,
    pub lanes_topic_sweep_ms: Value,
    pub startup_picker_poll_ms: Value,
    pub startup_picker_fast_ms: Value,
    pub onsen_picker_perm_grace_ms: Value,
}

pub struct Commands {
    pub agent: String,
    pub root: PathBuf,
    pub settings: Settings,
    zone: Zone,
    last_slots: f64,
    registry: PathBuf,
    inbox_self: String,
    owner_chat: String,
    closing: close::Closures,
    signals: Vec<renew::Signal>,
}

/// [cmd] The settings, built from AgentConf's own keys (lanes-b): every reader of them goes through here.
pub fn settings(a: &AgentConf) -> Settings {
    // [lanes-b] The settings come from AgentConf's own keys (one key per name in node.toml; several of these are
    // read by the lanes parts too). A key that is absent stays Null or empty here, as an unset env variable was.
    let text = |o: &Option<String>| o.clone().map(Value::String).unwrap_or(Value::Null);
    fn int<T: Into<serde_json::Number> + Copy>(o: &Option<T>) -> Value { o.map(|n| Value::Number(n.into())).unwrap_or(Value::Null) }
    Settings {
        lanes_dir: a.lanes_dir.clone(), lanes_agent: a.lanes_agent.clone(), agent_inbox_self: a.agent_inbox_self.clone(), agent_inbox_registry: a.agent_inbox_registry.clone(),
        genesis_logos_url: a.genesis_logos_url.clone(), lanes_max: int(&a.lanes_max), lanes_quota_file: a.lanes_quota_file.clone(), lanes_quota_used: a.lanes_quota_used.clone().unwrap_or(Value::Null),
        lanes_quota_max_age_min: int(&a.lanes_quota_max_age_min), lanes_quota_one_slot_at: a.lanes_quota_one_slot_at.map(|n| json!(n)).unwrap_or(Value::Null), lanes_quota_half_at: a.lanes_quota_half_at.map(|n| json!(n)).unwrap_or(Value::Null),
        lanes_notify_profile: a.lanes_notify_profile.clone(), lanes_tz: a.lanes_tz.clone().unwrap_or_default(), lanes_tz_label: a.lanes_tz_label.clone().unwrap_or_default(),
        lanes_block_facts: text(&a.lanes_block_facts), lanes_close_grace_ms: int(&a.lanes_close_grace_ms), lanes_topic_sweep_ms: int(&a.lanes_topic_sweep_ms),
        startup_picker_poll_ms: int(&a.startup_picker_poll_ms), startup_picker_fast_ms: int(&a.startup_picker_fast_ms), onsen_picker_perm_grace_ms: int(&a.onsen_picker_perm_grace_ms),
    }
}

fn agent_name(a: &AgentConf) -> String {
    let s = &settings(a);
    let configured = [s.lanes_agent.as_deref(), s.agent_inbox_self.as_deref()]
        .into_iter()
        .flatten()
        .map(trim)
        .find(|name| !name.is_empty());
    if let Some(name) = configured {
        return name.to_owned();
    }
    if let Some(ws) = &a.workspace {
        let base = ws.file_name().and_then(|n| n.to_str()).unwrap_or("unknown-agent");
        return base.strip_prefix("claude-").unwrap_or(base).to_owned();
    }
    a.name.clone()
}

impl Commands {
    pub fn new(a: &AgentConf) -> Self {
        let s = settings(a);
        let root = s
            .lanes_dir
            .clone()
            .unwrap_or_else(|| a.workspace.clone().unwrap_or_default().join(".lanes"));
        let registry = s.agent_inbox_registry.clone().unwrap_or_else(|| {
            PathBuf::from(env::var_os("HOME").unwrap_or_default()).join(".claude/agent-inbox/registry.json")
        });
        let inbox_self = s
            .lanes_agent
            .clone()
            .or_else(|| s.agent_inbox_self.clone())
            .unwrap_or_else(|| a.name.clone());
        Self {
            agent: agent_name(a),
            root,
            registry,
            inbox_self,
            zone: Zone::new(&s.lanes_tz),
            settings: s,
            last_slots: -1.0,
            owner_chat: a.owner_chat.clone().unwrap_or_default(),
            closing: Default::default(),
            signals: vec![],
        }
    }

    fn registered(&self, peer: &str) -> bool {
        fs::read(&self.registry)
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .is_some_and(|v| {
                v.as_object()
                    .is_some_and(|m| m.keys().any(|k| k != &self.inbox_self && k.to_lowercase() == peer))
            })
    }

    fn cap(&self) -> f64 {
        let cap = &self.settings.lanes_max;
        if cap.is_null() {
            4.0
        } else {
            num(cap)
        }
    }

    pub fn quota_used(&self, now: i64) -> Option<f64> {
        fn fraction(n: f64) -> Option<f64> {
            (n.is_finite() && n >= 0.0).then_some(if n > 1.0 { n / 100.0 } else { n })
        }
        let s = &self.settings;
        if !s.lanes_quota_used.is_null() && s.lanes_quota_used != "" {
            return fraction(num(&s.lanes_quota_used));
        }
        let file = s.lanes_quota_file.clone().unwrap_or_else(|| self.root.join("run/quota.json"));
        let raw = fs::read_to_string(file).ok()?;
        let j: Value = serde_json::from_str(trim(&raw)).ok()?;
        if j.is_number() {
            return fraction(num(&j));
        }
        if truth(&j["at"])
            && parse_time(&string(&j["at"]))
                .is_some_and(|at| (now - at) as f64 > finite(&s.lanes_quota_max_age_min, 30.0) * 60_000.0)
        {
            return None;
        }
        for (field, div) in [
            ("used", 1.0),
            ("weekly_used", 1.0),
            ("weekly_used_pct", 100.0),
            ("used_pct", 100.0),
        ] {
            if !j[field].is_null() {
                return fraction(num(&j[field]) / div);
            }
        }
        None
    }
}

/// The lane writer lends its existing state.json image for one call. A null
/// image means no TG state. The writer also supplies history in scan order.
/// No second state file, DB, router or lane actor is created here.
pub struct Live<'a> {
    pub commands: &'a mut Commands,
    pub state: &'a mut Value,
    pub host: &'a dyn Host,
}

pub trait Host {
    fn main(&self) -> &dyn renew::Main {
        &Absent
    }
    fn runs(&self) -> &dyn close::Runs {
        &Absent
    }
    fn member(&self) -> Option<std::sync::Arc<crate::onsen::Member>> {
        None
    }
    fn background(&self, _task: futures_util::future::BoxFuture<'static, close::Update>) {}
    fn now(&self) -> i64 {
        crate::now_ms()
    }
    fn stopping(&self) -> bool {
        false
    }
    fn save(&self, _state: &Value) {}
    fn append(&self, _file: &str, _record: Value) {}
    fn open_event(&self, _id: &str, _record: Value) {}
    fn note(&self, _id: &str, _fields: Value) {}
    fn events(&self, _scan: events::Scan<'_>) -> Vec<Value> {
        vec![]
    }
    fn archived_summary(&self, id: &str) -> Option<Value> {
        self.archived().into_iter().find(|l| l["id"] == id)
    }
    fn gate_open(&self) {}
    fn due_at(&self, _ms: f64) {}
    fn running_count(&self) -> usize {
        0
    }
    fn running(&self, _lane: &str) -> Option<Run> {
        None
    }
    fn opener(&self, _lane: &str) -> Option<(String, String)> {
        None
    }
    // Provide insertion order from the packed view, including restored rows.
    fn keys(&self, _field: &str, map: &Value) -> Vec<String> {
        map.as_object().map(|m| m.keys().cloned().collect()).unwrap_or_default()
    }
    fn archived(&self) -> Vec<Value> {
        vec![]
    }
    fn logos(&self, url: &str, agent: &str, kind: &str, record: Value) {
        logos(url, agent, kind, record)
    }
    fn route_tap(&self, _row: &Value, _ev: Option<&Value>) {}
    fn router(&self) -> &dyn Router {
        &Absent
    }
}
pub struct Absent;
impl Host for Absent {}
impl Router for Absent {}

pub struct Run {
    pub run_id: String,
    pub event_id: String,
}

/// Shared routing effects from the master-off and peer-hold branches only.
pub trait Router {
    fn decide(&self, _ev: &Value, _gate: Option<&str>) -> Option<Value> {
        None
    }
    fn mail_no_reply(&self, _ev: &Value) -> bool {
        false
    }
    fn meet_mail_answer(&self, _id: f64, _from: &str, _by: &str) {}
    fn recorded(&self, _ev: &Value, d: Value) -> Value {
        d
    }
    fn inbound(&self, _ev: &Value, _decision: &Value) {}
    fn record_inbound(&self, _ev: &Value, _fields: Value) {}
    fn to_main(&self, _ev: &Value, _decision: &Value) {}
}

fn logos(url: &str, agent: &str, kind: &str, record: Value) {
    let url = url.trim_end_matches('/');
    if url.is_empty() {
        return;
    }
    let url = format!("{url}/logos/record");
    let mut body = json!({"kind":kind,"agent":agent});
    if let (Some(to), Value::Object(from)) = (body.as_object_mut(), record) {
        to.extend(from)
    }
    tokio::spawn(async move {
        let _ = reqwest::Client::new()
            .post(url)
            .timeout(Duration::from_millis(3000))
            .json(&body)
            .send()
            .await;
    });
}

pub fn label(l: &Value) -> String {
    let kind = match l["kind"].as_str() {
        Some("reflex") => "反射線",
        Some("worker") => "工作線",
        Some("fork") => "分身線",
        Some("curator") => "整理線",
        Some("synthesis") => "綜合線",
        Some("mail") => "讀信線",
        _ => "undefined",
    };
    format!("{kind}#{}", string(&l["n"]))
}

const USAGE:&str="用法：/lanes（清單）、/lanes close <車道>、/lanes off、/lanes on、/lanes notify default|tiered、/lanes hold <同事> [分鐘]、/lanes release <同事>";
const HOLD_USAGE: &str =
    "用法：/lanes hold <同事> [分鐘]（暫停它的所有事件：只進帳本，不開車道、不回覆）、/lanes release <同事>。";

impl Live<'_> {
    fn save(&self) {
        if !self.host.stopping() {
            self.host.save(self.state)
        }
    }
    fn telemetry(&self, kind: &str, record: Value) {
        let c = &self.commands;
        self.host.logos(
            c.settings.genesis_logos_url.as_deref().unwrap_or_default(),
            &c.agent,
            kind,
            record,
        )
    }
    fn ledger(&self, record: Value) {
        let mut row = json!({"thread":null,"event":null,"refs":null,"detail":null});
        if let Value::Object(fields) = record {
            row.as_object_mut().unwrap().extend(fields)
        }
        self.host.append("ledger.jsonl", row.clone());
        self.telemetry("lane.ledger",json!({"lane":row["lane"],"thread":row["thread"],"event":row["event"],"ledger_kind":row["kind"],"text":head(&string(&row["text"]),300),"refs":row["refs"]}))
    }
    fn route_row(&self, mut row: Value, ev: Option<&Value>, decision: Option<&Value>) {
        if decision.is_some_and(|d| truth(&d["ledgerSummary"])) {
            row["batch"] = json!(true);
            row["wake_target"] = json!("main_after_step:batch");
        }
        if row["decided_by"] != "new" {
            row["decided_by"] = json!("old")
        }
        if let Some(t) = row["text"].as_str() {
            row["text"] = json!(head(t, 120))
        }
        self.host.append("routing.jsonl", row.clone());
        self.telemetry("lane.route", row.clone());
        self.host.route_tap(&row, ev);
    }
    fn stamp(&self, s: &Value) -> String {
        self.commands.zone.stamp(&string(s))
    }
    fn live_keys(&self, field: &str) -> Vec<String> {
        self.host.keys(field, &self.state[field])
    }
    fn summaries(&self) -> Vec<Value> {
        let lanes = &self.state["lanes"];
        let mut rows: Vec<_> = self
            .live_keys("lanes")
            .into_iter()
            .filter_map(|k| lanes.get(k).cloned())
            .collect();
        rows.extend(
            self.host
                .archived()
                .into_iter()
                .filter(|a| lanes.get(string(&a["id"])).is_none()),
        );
        rows
    }
    fn open_lanes(&self) -> Vec<Value> {
        self.summaries().into_iter().filter(|l| l["status"] != "closed").collect()
    }
    pub fn notify_profile(&self) -> &'static str {
        let env = trim(self.commands.settings.lanes_notify_profile.as_deref().unwrap_or("default"));
        if or(&self.state["notify_profile"], env) == "default" {
            "default"
        } else {
            "tiered"
        }
    }
    pub fn slots(&mut self) -> f64 {
        let quota = self.commands.quota_used(self.host.now());
        let cap = self.commands.cap();
        let s = &self.commands.settings;
        let n = match quota {
            _ if cap.is_nan() => f64::NAN,
            Some(u) if u >= finite(&s.lanes_quota_one_slot_at, 0.9) => cap.min(1.0),
            Some(u) if u >= finite(&s.lanes_quota_half_at, 0.75) => (cap / 2.0).ceil().max(1.0),
            _ => cap,
        };
        if self.commands.last_slots != n && !self.commands.root.as_os_str().is_empty() {
            if self.commands.last_slots != -1.0 {
                self.host.append(
                    "lanes.jsonl",
                    json!({"lane":"router","kind":"slots","slots":json_number(n),"quota_used":quota.map(json_number),"cap":json_number(cap)}),
                );
                self.telemetry(
                    "lane.slots",
                    json!({"slots":json_number(n),"quota_used":quota.map(json_number),"cap":json_number(cap)}),
                );
            }
            self.commands.last_slots = n;
        }
        n
    }
    fn lane_row(&self, l: &Value) -> String {
        let id = string(&l["id"]);
        let kind = string(&l["kind"]);
        let what = if truth(&l["title"]) {
            format!("「{}」", head(&string(&l["title"]), 40))
        } else {
            format!("thread {}", string(&l["thread"]))
        };
        let who = match self.host.opener(&id) {
            None => "?".to_owned(),
            Some((rule, _)) if rule == "open_worker" => "主線開的".into(),
            Some((rule, _)) if rule == "fork" => "主線分身".into(),
            Some((rule, sender)) => format!("分流器（{sender}・{rule}）"),
        };
        let busy = if self.host.running(&id).is_some() {
            "執行中".into()
        } else if l["status"] == "idle" {
            "閒置".into()
        } else {
            string(&l["status"])
        };
        format!(
            "{}（{kind}，{id}）{what}｜{who}｜{busy}｜{} 趟｜{}k token｜最後 {}",
            label(l),
            string(&l["runs"]),
            round(num(&l["tokens_in"]) / 1000.0),
            self.stamp(&l["last"])
        )
    }
    fn list(&mut self, who: &str) -> String {
        let open = self.open_lanes();
        let switch = if truth(&self.state["master_off"]) {
            format!(
                "總開關：關（{} 起，所有訊息進主線）",
                self.stamp(&self.state["master_off"]["since"])
            )
        } else {
            "總開關：開".into()
        };
        let n = self.slots();
        let c = &self.commands;
        let pct = if c.quota_used(self.host.now()).is_some() {
            format!(
                "（額度已用 {}%）",
                round(c.quota_used(self.host.now()).unwrap_or(0.0) * 100.0)
            )
        } else {
            String::new()
        };
        let head = format!("{switch}｜名額 {}/{}{pct}", number(n), number(c.cap()));
        let prof = if self.notify_profile() == "default" {
            "通知：全部照常推播"
        } else {
            "通知：分級（依事件類別）"
        };
        self.telemetry("lane.command", json!({"cmd":"list","by":who,"lanes":open.len()}));
        let mut lines = vec![
            head,
            prof.into(),
            if open.is_empty() {
                "目前沒有開著的車道。".into()
            } else {
                format!("車道 {} 條：", open.len())
            },
        ];
        lines.extend(open.iter().map(|l| self.lane_row(l)));
        lines.join("\n")
    }
    fn switch(&mut self, sub: &str, who: &str) -> String {
        let off = sub == "off";
        if off {
            if !truth(&self.state["master_off"]) {
                self.state["master_off"] = json!({"since":iso(self.host.now()),"by":who});
            }
        } else {
            self.state.as_object_mut().unwrap().remove("master_off");
            self.host.gate_open();
        }
        self.save();
        let n = self.host.running_count();
        let running = if n > 0 {
            format!("；正在執行的 {n} 條會做完手上那一件並回報")
        } else {
            String::new()
        };
        let count = if n > 0 {
            format!("（正在執行的 {n} 條做完手上那一件）")
        } else {
            String::new()
        };
        let did = if off {
            format!("Joey 關掉車道總開關：之後所有訊息都直接進主線{count}")
        } else {
            "Joey 打開車道總開關：分流規則恢復".into()
        };
        self.host.open_event(&format!("lanes-{sub}-{}",self.host.now()),json!({"class":"joey","owner":"router","from":who,"text":format!("/lanes {sub}"),"obligations":[],"fields":{"did":did}}));
        let action = if off {
            format!("Joey 關掉車道總開關：之後所有訊息都直接進主線，不再開車道{running}。")
        } else {
            "Joey 打開車道總開關：分流規則恢復。".into()
        };
        self.ledger(json!({"lane":"router","kind":"action","text":action}));
        self.route_row(json!({"event":format!("master-{sub}-{}",self.host.now()),"source":"joey","rule":format!("master-{sub}"),"target":"none","note":format!("by {who}")}),None,None);
        self.telemetry("lane.command", json!({"cmd":sub,"by":who,"running":n}));
        if off {
            format!("車道總開關已關閉。之後所有訊息都直接進主線，跟沒有車道時一樣{running}。用 /lanes on 打開。")
        } else {
            "車道總開關已打開，分流規則恢復。".into()
        }
    }
    fn notify(&mut self, want: &str, who: &str) -> String {
        let want = want.to_lowercase();
        if !matches!(want.as_str(), "default" | "tiered") {
            return "用法：/lanes notify default（全部照常推播）或 /lanes notify tiered（依事件類別分級）。".into();
        }
        self.state["notify_profile"] = json!(want);
        self.save();
        self.telemetry("lane.command", json!({"cmd":"notify","by":who,"profile":want}));
        if want == "default" {
            "通知改成全部照常推播。".into()
        } else {
            "通知改成分級：例行與同事的結果靜音，嚴重警報與要你決定的事照常推播。".into()
        }
    }
    fn end_hold(&mut self, peer: &str, how: &str) -> Option<Value> {
        let h = self.state["holds"].as_object_mut()?.remove(peer)?;
        self.save();
        self.host.gate_open();
        let count = &h["count"];
        let range = if truth(&h["first"]) {
            self.host.note(
                &string(&h["first"]),
                json!({"hold":{"peer":peer,"count":count,"reason":h["reason"],"ended":how,"last":h["last"]}}),
            );
            format!("（第一則 {}、最後一則 {}）", string(&h["first"]), or(&h["last"], "undefined"))
        } else {
            String::new()
        };
        let samples = rows(&h["samples"]).iter().map(string).collect::<Vec<_>>().join(" ｜ ");
        let samples = if samples.is_empty() { "（沒有）" } else { &samples };
        self.ledger(json!({"lane":"router","kind":"fyi",
            "text":format!("peer_hold {peer} 結束（{how}）：暫停期間擋下 {count} 則{range}；樣本：{samples}。原因：{}",string(&h["reason"])),
            "refs":{"peer_hold":peer,"ended":how,"count":count,"first":h["first"],"last":h["last"],"samples":h["samples"],"by":h["by"]}}));
        self.telemetry("lane.peer_hold_end", json!({"peer":peer,"how":how,"count":count}));
        Some(h)
    }
    fn hold(&mut self, sub: &str, peer: &str, minutes: Option<&str>, who: &str) -> String {
        let peer = peer.to_lowercase();
        if peer.is_empty() {
            return HOLD_USAGE.into();
        }
        if sub == "release" {
            let h = self.end_hold(&peer, &format!("Joey 解除（{who}）"));
            self.telemetry(
                "lane.command",
                json!({"cmd":"release","by":who,"peer":peer,"held":h.as_ref().map(|h|&h["count"])}),
            );
            return match h {
                Some(h) => format!("已解除 {peer} 的暫停；暫停期間擋下 {} 則，摘要在帳本。", h["count"]),
                None => format!("{peer} 沒有被暫停。"),
            };
        }
        if !self.commands.registered(&peer) {
            return format!("不認得這個同事：{peer}。");
        }
        let mins = minutes.map(numeric);
        if mins.is_some_and(|n| !n.is_finite() || n <= 0.0) {
            return "分鐘要是大於 0 的數字；不寫就是直到 /lanes release。".into();
        }
        let until = mins.map(|m| self.host.now() as f64 + m * 60_000.0);
        let reason = format!("Joey 用 /lanes hold 暫停（{who}）");
        self.state["holds"][&peer] = json!({"peer":peer,"since":iso(self.host.now()),"until":until.map(json_number),"reason":reason,"by":"joey","count":0,"samples":[]});
        self.save();
        let until = until.filter(|ms| *ms != 0.0).map(|ms| iso(ms as i64));
        let when = until
            .as_ref()
            .map(|s| format!("到 {}", self.commands.zone.stamp(s)))
            .unwrap_or_else(|| "直到解除".into());
        self.ledger(json!({"lane":"router","kind":"action","text":format!("Joey暫停 {peer} 的所有事件（只進帳本，不開車道、不回覆）：{reason}（{when}）"),
            "refs":{"peer_hold":peer,"by":"joey","until":until,"reason":reason}}));
        self.telemetry(
            "lane.peer_hold",
            json!({"peer":peer,"by":"joey","until":until,"reason":reason}),
        );
        self.telemetry(
            "lane.command",
            json!({"cmd":sub,"by":who,"peer":peer,"minutes":mins.map(json_number)}),
        );
        let end = mins
            .map(|n| format!("，{} 分鐘後自動解除", number(n)))
            .unwrap_or_else(|| format!("，直到你用 /lanes release {peer}"));
        format!("已暫停 {peer}：它的所有事件只進帳本，不開車道、不回覆{end}。主線下一次摘要會看到。")
    }

    /// A5 has already taken the command. Return its plain A7 answer.
    pub fn dispatch(&mut self, a: &Asked) -> Result<Option<String>, &'static str> {
        let text = if a.place == Place::Group {
            a.command.text.as_str()
        } else {
            trim(&a.original)
        };
        let who = if a.user.is_empty() { &a.user_id } else { &a.user };
        match a.command.name.as_str() {
            "/lanes" => self.lanes_command(text, who).map(Some),
            "/main" => Ok(Some(self.main_command(text, who))),
            _ => Ok(None),
        }
    }

    pub fn lanes_command(&mut self, text: &str, who: &str) -> Result<String, &'static str> {
        if self.host.stopping() {
            return Err("lanes stopped");
        }
        if !self.state.is_object() {
            return Ok("這個 daemon 不管車道。".into());
        }
        let args: Vec<_> = words(text).skip(1).collect();
        let sub = args.first().copied().unwrap_or("").to_lowercase();
        let arg = args.get(1).copied().unwrap_or("");
        Ok(match sub.as_str() {
            "" | "list" => self.list(who),
            "close" => self.close_command(&args[1..].join(" "), who),
            "off" | "on" => self.switch(&sub, who),
            "notify" => self.notify(arg, who),
            "hold" | "release" => self.hold(&sub, arg, args.get(2).copied(), who),
            _ => USAGE.into(),
        })
    }
}

fn words(s: &str) -> impl Iterator<Item = &str> {
    s.split(space).filter(|s| !s.is_empty())
}

// Only for the lane router. This is never part of sending a person's own message.
impl Live<'_> {
    fn decision_row(&self, ev: &Value, d: &Value, verdict: Option<&Value>, gate: bool) -> Value {
        let mut row = json!({"event":ev["id"],"source":ev["source"],"from":ev["from"],"text":ev["text"],"rule":d["rule"],
            "target":d["target"],"lane":null,"thread":null,"peer_thread":ev["thread"],"hop":ev["hop"],"note":d["note"],
            "class":null,"base_tier":null,"btcc_msg_id":ev["btcc_msg_id"],"tg_message_id":ev["meta"]["message_id"]});
        if let Some(v) = verdict {
            let rule = string(&v["rule"]);
            let mut tag = format!("wake:{rule}");
            if gate && rule != "peer-hold" && tag != "peer-hold" {
                tag.push_str("/peer-hold")
            }
            row["rule"] = json!(tag);
            row["decided_by"] = json!("new");
            row["wake_target"] = v["target"].clone();
            row["wake_urgency"] = v["urgency"].clone();
        }
        row
    }

    pub fn master_off_route(&self, ev: &Value) -> Option<Value> {
        let off = &self.state["master_off"];
        if !truth(off) {
            return None;
        }
        let router = self.host.router();
        if ev["source"] == "mail" && ev["kind"] == "mail_decision" && truth(&ev["mail_from"]) && router.mail_no_reply(ev) {
            router.meet_mail_answer(num(&ev["mail_id"]), &string(&ev["mail_from"]), "mailbox_decide");
        }
        let v = router.decide(ev, None);
        let ring = v.as_ref().map_or_else(
            || ev["wake"] == "mail" && ev["meta"]["ring"] == "true",
            |v| v["target"] == "ledger",
        );
        let by = string(&off["by"]);
        let (rule, target, note) = if ring {
            (
                "master-off-ring",
                "ledger",
                format!("lanes switched off by {by}: the mailbox's ring has no mail lane to wake"),
            )
        } else {
            (
                "master-off",
                "main",
                format!("lanes switched off by {by} at {}", self.stamp(&off["since"])),
            )
        };
        let rule = v
            .as_ref()
            .map(|v| format!("wake:{}", string(&v["rule"])))
            .unwrap_or_else(|| rule.into());
        let mut d = json!({"rule":rule,"target":target,"note":note});
        if ring {
            d = router.recorded(ev, d)
        }
        let mut row = self.decision_row(ev, &d, v.as_ref(), false);
        if v.is_none() {
            row["wake_target"] = json!(target)
        }
        if ring {
            row["peer_thread"] = Value::Null;
            row["hop"] = Value::Null;
            row["tg_message_id"] = Value::Null;
            row["wake"] = json!("mail");
        }
        self.route_row(row, Some(ev), ring.then_some(&d));
        if !ring {
            router.inbound(ev, &d)
        }
        router.to_main(ev, &d);
        Some(d)
    }

    pub fn peer_hold_route(&mut self, ev: &Value) -> Option<Value> {
        if truth(&self.state["master_off"]) || ev["source"] != "mesh" || truth(&ev["synthetic"]) || truth(&ev["fanout"]) {
            return None;
        }
        let from = ev["from"].as_str()?;
        if matches!(from, "" | "scheduler" | "alert-dispatcher" | "main") {
            return None;
        }
        let peer = from.to_lowercase();
        if !self.commands.registered(&peer) {
            return None;
        }
        let h = self.state["holds"].get(&peer)?;
        if let Some(until) = h["until"].as_f64() {
            if until <= self.host.now() as f64 {
                self.end_hold(&peer, "時間到");
                return None;
            }
            self.host.due_at(until);
        }
        let router = self.host.router();
        let v = router.decide(ev, Some("peer-hold"));
        let d = json!({"rule":"peer-hold","target":"ledger","note":format!("{peer} is on hold: leaving its Item waiting")});
        let mut row = self.decision_row(ev, &d, v.as_ref(), true);
        row["tg_message_id"] = Value::Null;
        row["episode"] = h["since"].clone();
        self.route_row(row, Some(ev), None);
        router.inbound(ev, &json!({"rule":"peer-hold","target":"ledger"}));
        if !truth(&ev["onsen_items"]) {
            router.record_inbound(
                ev,
                json!({"owner":"router","fields":{"gate":"peer-hold","episode":h["since"]}}),
            )
        }
        Some(d)
    }
}

#[cfg(test)]
#[path = "cmd4_tests.rs"]
mod tests;
