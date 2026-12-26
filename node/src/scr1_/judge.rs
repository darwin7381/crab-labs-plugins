//! A13–A15. Per-agent switch provenance and Jev's versioned question schema.
use super::{
    screen::{screen_activity, Regions},
    settings::SecretSource,
    util::*,
};
use crate::config::AgentConf;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::Arc,
    time::SystemTime,
};

type Map = HashMap<String, String>;
pub fn parse_fleet_config(s: &str) -> Map {
    s.lines()
        .filter_map(|l| {
            let (key, value) = l.trim().split_once('=')?;
            let key = key.trim();
            if !re!(r"^[A-Z_][A-Z0-9_]*$").test(key) {
                return None;
            }
            let mut v = value.trim();
            if v.len() >= 2
                && v.starts_with(['\'', '"'])
                && v.as_bytes().first() == v.as_bytes().last()
            {
                v = &v[1..v.len() - 1]
            }
            Some((key.to_owned(), v.to_owned()))
        })
        .collect()
}
pub fn apply_fleet_config(mut env: Map, file: &Map) -> Map {
    for (k, v) in file {
        if k != "QUOTA_TEXT_AGENTS" {
            env.entry(k.clone()).or_insert_with(|| v.clone());
        }
    }
    env
}
pub struct Live {
    agent: String,
    fixed: Map,
    pub initial: Map,
    path: PathBuf,
    at: Option<i64>,
    file: Map,
    warned: String,
}
fn read_config(p: &Path) -> Map {
    // The fleet switch file is ~/.config/crab-labs-plugins/env. Never open
    // a dotenv or secret file as a substitute for that switch file.
    if p.file_name()
        .is_none_or(|n| n.to_string_lossy().ends_with(".env"))
    {
        return Map::new();
    }
    fs::read_to_string(p)
        .map(|s| parse_fleet_config(&s))
        .unwrap_or_default()
}
pub fn switch_on(setting: &str, agent: &str) -> bool {
    setting
        .split(',')
        .map(str::trim)
        .any(|s| s == "*" || !s.is_empty() && s == agent)
}
pub fn claude(cmd: &str, extra: &[String]) -> bool {
    matches!(cmd, "claude" | "node")
        || re!(r"^\d+\.\d+\.\d+$").test(cmd)
        || extra.iter().any(|s| s == cmd)
}
impl Live {
    pub fn new(a: &AgentConf, home: &Path) -> Self {
        let agent = a.member.clone().unwrap_or_else(|| a.name.clone());
        let path = a
            .crab_labs_plugins_env
            .clone()
            .unwrap_or_else(|| home.join(".config/crab-labs-plugins/env"));
        let mut fixed = Map::new();
        macro_rules! overrides{($($k:ident),*)=>{$(if let Some(v)=&a.$k{fixed.insert(stringify!($k).to_uppercase(),v.clone());})*}}
        overrides!(
            jev_screen,
            screen_judge,
            onsen_observation,
            lanes_mention_cards,
            onsen_inbound,
            onsen_agent_rows,
            onsen_verdict,
            onsen_work,
            onsen_job_rows
        );
        let initial = apply_fleet_config(fixed.clone(), &read_config(&path));
        Self {
            agent,
            fixed,
            initial,
            path,
            at: None,
            file: Map::new(),
            warned: String::new(),
        }
    }
    pub fn timing(&self, key: &str, fixed: Option<f64>, default: f64) -> f64 {
        fixed
            .or_else(|| self.initial.get(key)?.trim().parse().ok())
            .filter(|n| n.is_finite() && *n > 0.)
            .unwrap_or(default)
    }
    pub fn get(&mut self, k: &str, now: i64) -> Option<&str> {
        if let Some(v) = self.fixed.get(k) {
            return Some(v);
        }
        if self.at.is_none_or(|at| now - at >= 30000) {
            self.file = read_config(&self.path);
            self.at = Some(now)
        }
        self.file.get(k).map(String::as_str)
    }
    pub fn on(&mut self, k: &str, now: i64) -> bool {
        let a = self.agent.clone();
        switch_on(self.get(k, now).unwrap_or(""), &a)
    }
    pub fn judge(&mut self, now: i64) -> (&'static str, String) {
        let raw = self.get("SCREEN_JUDGE", now).unwrap_or("jev").to_owned();
        let key = raw.trim().to_lowercase();
        if key == "program" {
            return ("program", raw);
        }
        if !key.is_empty() && key != "jev" && self.warned != key {
            tracing::warn!("screen-status: SCREEN_JUDGE={key} names no judge (jev | program): jev");
            self.warned = key;
        }
        ("jev", raw)
    }
}
pub fn key(a: &AgentConf, secrets: &dyn SecretSource) -> Option<String> {
    if let Some(k) = a
        .typesafe_api_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(k.into());
    }
    let path = a
        .typesafe_key_file
        .clone()
        .filter(|p| !p.as_os_str().is_empty())
        .or_else(|| Some(a.workspace.as_ref()?.join(".secrets/typesafe.env")))?;
    let data = secrets.typesafe_lines(&path)?;
    for line in data.lines() {
        let l = re!(r"^export\s+").sub(line.trim(), "");
        if let Some(v) = l.strip_prefix("TYPESAFE_API_KEY=") {
            let v = re!(r#"^["']|["']$"#).sub(v.trim(), "");
            return (!v.is_empty()).then_some(v);
        }
    }
    None
}

pub const STATES: [&str; 8] = [
    "working",
    "idle",
    "idle_background_running",
    "waiting_for_human",
    "interrupted",
    "usage_limit",
    "compacting",
    "starting",
];
pub const MENUS: [&str; 11] = [
    "none",
    "permission",
    "model_picker",
    "trust_folder",
    "usage_limit_options",
    "resume_picker",
    "plan_or_question",
    "login",
    "refusal_fallback",
    "switch_confirm",
    "other",
];
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Verdict {
    pub state: String,
    pub menu: String,
    pub p: f64,
    pub by: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub menu_raw: Option<String>,
}
impl Verdict {
    pub fn validate(v: &Value) -> Option<Self> {
        if v.get("menu_raw")
            .is_some_and(|r| !r.is_string() || v["menu"] != "other")
        {
            return None;
        }
        let x: Self = serde_json::from_value(v.clone()).ok()?;
        (STATES.contains(&x.state.as_str())
            && MENUS.contains(&x.menu.as_str())
            && (0.0..=1.).contains(&x.p)
            && matches!(x.by.as_str(), "jev" | "program"))
        .then_some(x)
    }
    pub fn program(state: &str, menu: &str) -> Self {
        Self {
            state: state.into(),
            menu: menu.into(),
            p: 1.,
            by: "program".into(),
            menu_raw: None,
        }
    }
}
pub fn gone(v: &Value) -> bool {
    v["state"] == "offline" && matches!(text(&v["detail"]["reason"]), "pid_gone" | "pid_reused")
}

#[derive(Debug)]
pub struct Questions {
    pub questions: Value,
    pub setting: Option<String>,
    pub model: Option<String>,
    pub threshold: f64,
    pub version: Value,
    pub sha: String,
    pub path: PathBuf,
    pub rule: Option<(f64, String)>,
}
pub fn parse_questions(raw: &str, path: &Path) -> Option<Questions> {
    let j: Value = serde_json::from_str(raw).ok()?;
    let q = &j["questions"];
    let choice = |k: &str| {
        q[k]["type"] == "choice" && q[k]["criteria"].as_object().is_some_and(|o| !o.is_empty())
    };
    if !choice("state") || !choice("menu") || q["fits_any"]["type"] != "noul" {
        return None;
    }
    let threshold = |k: &str| number(&j[k]).filter(|p| *p > 0. && *p <= 1.);
    Some(Questions {
        questions: q.clone(),
        setting: j["setting"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .map(String::from),
        model: j["model"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from),
        threshold: threshold("publish_when_state_probability_at_least").unwrap_or(0.6),
        version: j["version"].clone(),
        sha: hash(raw, true),
        path: path.into(),
        rule: threshold("if_menu_is_not_none_with_probability_at_least").zip(
            j["then_state"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(String::from),
        ),
    })
}
#[derive(Default)]
pub struct QuestionFile {
    pub path: PathBuf,
    stamp: Option<(SystemTime, u64)>,
    pub cached: Option<Arc<Questions>>,
}
impl QuestionFile {
    pub fn new(path: Option<&Path>, home: &Path) -> Self {
        let path = path
            .and_then(Path::to_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                home.join("Development/Joey-Crablabs-Skills/screen-status/questions.json")
            });
        Self {
            path,
            ..Default::default()
        }
    }
    pub fn get(&mut self) -> Option<Arc<Questions>> {
        let stamp = self
            .path
            .metadata()
            .ok()
            .and_then(|m| Some((m.modified().ok()?, m.len())));
        if stamp.is_none() {
            self.stamp = None;
            self.cached = None;
            return None;
        }
        if self.stamp == stamp {
            return self.cached.clone();
        }
        self.stamp = stamp;
        let q = fs::read_to_string(&self.path)
            .ok()
            .and_then(|s| parse_questions(&s, &self.path))
            .map(Arc::new);
        match &q{
            None=>tracing::warn!("screen-status: {} is not in the expected shape (questions.state / fits_any / menu): not asked",self.path.display()),
            Some(q) if self.cached.as_ref().is_none_or(|p|p.sha!=q.sha)=>tracing::info!("screen-status: Jev's questions {} (version {}, sha {})",self.path.display(),if q.version.is_null(){"null".into()}else{string(&q.version)},q.sha),
            _=>()
        }
        self.cached = q.clone();
        q
    }
    pub fn ready(&mut self, key: bool) -> String {
        if !key {
            "no TypeSafe key (.secrets/typesafe.env)".into()
        } else if self.get().is_none() {
            format!("no readable questions file ({})", self.path.display())
        } else {
            String::new()
        }
    }
    pub fn version(&mut self) -> Option<String> {
        safe(|| self.get().map(|q| q.sha.clone())).flatten()
    }
}

pub fn round2(x: f64) -> f64 {
    (x * 100.).round() / 100.
}
pub struct Read {
    pub state: Option<String>,
    pub p: f64,
    pub conf: Option<f64>,
    pub probs: Value,
    pub fits: Option<f64>,
    pub menu: Option<String>,
    pub menu_p: Option<f64>,
    pub menu_probs: Value,
    pub by_menu: Option<Value>,
}
pub fn object(v: &Value) -> Value {
    if v.is_object() || v.is_array() {
        v.clone()
    } else {
        Value::Null
    }
}
pub fn read_answers(a: &Value) -> Read {
    let (s, m) = (&a["state"], &a["menu"]);
    let (probs, menu_probs) = (object(&s["probabilities"]), object(&m["probabilities"]));
    let state = s["choice"].as_str();
    let menu = m["choice"].as_str();
    let p = probs[state.unwrap_or("")].as_f64().unwrap_or(0.);
    let menu_p = menu
        .filter(|s| !s.is_empty())
        .and_then(|k| menu_probs[k].as_f64());
    Read {
        state: state.map(String::from),
        p,
        conf: s["confidence"].as_f64(),
        probs,
        fits: a["fits_any"]["noul"].as_f64(),
        menu: menu.map(String::from),
        menu_p,
        menu_probs,
        by_menu: None,
    }
}
impl Read {
    pub fn decide(mut self, q: &Questions) -> Self {
        if let (Some((threshold, st)), Some(p), Some(m)) = (&q.rule, self.menu_p, &self.menu) {
            if !m.is_empty() && m != "none" && p >= *threshold && self.state.as_ref() != Some(st) {
                self.by_menu = Some(json!({"state":self.state,"p":num(self.p)}));
                self.state = Some(st.clone());
                self.p = p;
            }
        }
        self
    }
    pub fn verdict(&self, threshold: f64) -> Option<Verdict> {
        let state = self.state.as_deref()?;
        if !STATES.contains(&state) || !(threshold..=1.).contains(&self.p) {
            return None;
        }
        let menu = self
            .menu
            .as_deref()
            .unwrap_or(if state == "waiting_for_human" {
                "other"
            } else {
                "none"
            });
        if menu.is_empty() {
            return None;
        }
        let raw = (!MENUS.contains(&menu)).then(|| units(menu, 60));
        Some(Verdict {
            state: state.into(),
            menu: if raw.is_some() { "other" } else { menu }.into(),
            p: self.p,
            by: "jev".into(),
            menu_raw: raw,
        })
    }
    pub fn exceptions(&self, st: &Regions, threshold: f64) -> Vec<String> {
        let mut k = vec![];
        let state = self.state.as_deref().unwrap_or("");
        let menu = self.menu.as_deref().unwrap_or("");
        if state == "other" || self.by_menu.as_ref().is_some_and(|m| m["state"] == "other") {
            k.push("state_other".into())
        }
        if menu == "other" {
            k.push("menu_other".into())
        }
        if !state.is_empty() && !STATES.contains(&state) && state != "other" {
            k.push(format!("state_unmapped:{state}"))
        }
        if !menu.is_empty() && !MENUS.contains(&menu) {
            k.push(format!("menu_unmapped:{menu}"))
        }
        if self.p < threshold {
            k.push("state_p_low".into())
        }
        if self.fits.is_none_or(|p| p < 0.5) {
            k.push("fits_any_low".into())
        }
        if let Some(b) = self
            .by_menu
            .as_ref()
            .filter(|b| b["p"].as_f64().unwrap_or(0.) >= threshold)
        {
            k.push(format!("menu_overrode_state:{}", text(&b["state"])))
        }
        let bg = st.counted_by_program != Default::default();
        if state == "idle_background_running" && !bg {
            k.push("jev_background_program_none".into())
        }
        if state == "idle" && bg {
            k.push("program_background_jev_idle".into())
        }
        if state == "waiting_for_human" && (menu == "none" || self.menu.is_none()) {
            k.push("waiting_menu_none".into())
        }
        k
    }
}
pub fn contradiction(v: &Verdict, st: &Regions, prog: &Value) -> Option<&'static str> {
    let f = &st.found_by_program;
    Some(match v.state.as_str(){
        "working" if !screen_activity(st).0=>"an activity fact (live_activity_line with no finished marker after it, tool_running_line, or esc_to_interrupt)",
        "compacting" if !screen_activity(st).1=>"live_activity_line saying Compacting, with no finished marker after it",
        "starting"|"waiting_for_human" if st.has_input_box=>"has_input_box === false",
        "usage_limit" if f.limit_message_is_latest_output!=Some(true)&&!truthy(&prog["detail"]["walled"])=>"limit_message_is_latest_output === true, or the program's wall",
        "interrupted" if f.interrupted_is_latest_output!=Some(true)=>"interrupted_is_latest_output === true",
        _=>return None
    })
}

#[cfg(test)]
pub fn fixture() -> Value {
    json!({"version":7,"model":"  custom ","questions":{"state":{"type":"choice","criteria":{"idle":null}},"menu":{"type":"choice","criteria":{"none":null}},"fits_any":{"type":"noul"}},"if_menu_is_not_none_with_probability_at_least":0.8,"then_state":"waiting_for_human"})
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn overrides_and_refresh() {
        let d = temp();
        let p = d.join("env");
        fs::write(&p,"# note\n invalid=x\nJEV_SCREEN='*'\nSCREEN_JUDGE=program\nONSEN_WORK=a\nQUOTA_TEXT_AGENTS=*\n").unwrap();
        let mut a: AgentConf =
            toml::from_str("name='a'\nscreen_judge=' Mystery '\nonsen_work=''").unwrap();
        a.crab_labs_plugins_env = Some(p.clone());
        let mut l = Live::new(&a, &d);
        assert_eq!(l.judge(0).0, "jev");
        assert_eq!(l.judge(1).0, "jev");
        assert_eq!(l.warned, "mystery");
        assert!(l.on("JEV_SCREEN", 0));
        assert!(!l.on("ONSEN_WORK", 1));
        assert!(!l.initial.contains_key("QUOTA_TEXT_AGENTS"));
        fs::remove_file(p).unwrap();
        assert!(l.on("JEV_SCREEN", 29999));
        assert!(!l.on("JEV_SCREEN", 30000));
        fs::remove_dir_all(d).unwrap()
    }
    #[test]
    fn questions_hash_and_validation() {
        let d = temp();
        let p = d.join("q");
        let mut q = QuestionFile::new(Some(&p), &d);
        let mut bad = fixture();
        bad["questions"]["state"]["criteria"] = json!({});
        fs::write(&p, bad.to_string()).unwrap();
        assert!(q.ready(true).starts_with("no readable"));
        let s = fixture().to_string();
        fs::write(&p, &s).unwrap();
        let h = q.version().unwrap();
        fs::write(&p, format!("{s}\n")).unwrap();
        assert_ne!(q.version().unwrap(), h);
        assert_eq!(q.get().unwrap().model.as_deref(), Some("custom"));
        fs::remove_dir_all(d).unwrap();
        assert!(q.version().is_none());
        for v in [
            json!({"state":"idle","menu":"permission","by":"jev","p":1.1}),
            json!({"state":"idle","menu":"permission","menu_raw":"x","by":"program","p":1}),
        ] {
            assert!(Verdict::validate(&v).is_none())
        }
    }
    #[test]
    fn menu_rule_before_program() {
        let q = parse_questions(&fixture().to_string(), Path::new("q")).unwrap();
        let r=read_answers(&json!({"state":{"choice":"idle","probabilities":{"idle":0.91}},"menu":{"choice":"model_picker","probabilities":{"model_picker":0.8}},"fits_any":{"noul":1}})).decide(&q);
        let v = r.verdict(0.6).unwrap();
        assert_eq!(v.p, 0.8);
        assert_eq!(v.state, "waiting_for_human");
        assert_eq!(
            r.exceptions(&Regions::default(), 0.6),
            ["menu_overrode_state:idle"]
        );
        assert_eq!(
            contradiction(
                &v,
                &Regions {
                    has_input_box: true,
                    ..Default::default()
                },
                &Value::Null
            ),
            Some("has_input_box === false")
        );
        let r = Read {
            menu: Some("new".into()),
            ..r
        };
        let v = r.verdict(0.6).unwrap();
        assert_eq!(v.menu, "other");
        assert_eq!(v.menu_raw.as_deref(), Some("new"))
    }
}
