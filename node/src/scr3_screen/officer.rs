use super::*;
use std::{
    collections::{HashMap, HashSet},
    sync::{atomic::AtomicBool, Mutex},
};

pub const RENOTIFY: i64 = 3_600_000;
pub const STALL: i64 = 8000;
pub type Made = Box<dyn Fn(String, i64) + Send + Sync>;
pub type Joined = Box<dyn Fn(i64) + Send + Sync>;

/// A36–A40 callbacks are nonblocking. The handle belongs to the original prompt.
pub trait Actions: Send + Sync {
    fn pane(&self, _: &Target, _: &Value) -> Option<Value> {
        None
    }
    fn bind(&self, _: &Target, _: &Value) -> Result<Value> {
        Ok(Value::Null)
    }
    fn assignees(&self, _: &[String]) -> Vec<String> {
        vec![]
    }
    fn shared<'a>(&'a self, _: &'a Value, _: Joined) -> Work<'a, Option<Value>> {
        Box::pin(async { None })
    }
    fn open(&self, _: &str, _: Value, _: Made) -> Result<()> {
        Ok(())
    }
    fn cancel(&self, _: Value, _: &str) {}
    fn applied(&self, _: Value, _: Value) {}
    fn pressed(&self, _: &str, _: Value, _: &str, _: Value) -> Result<()> {
        Ok(())
    }
    fn pressed_permission<'a>(
        &'a self,
        _: &'a Target,
        _: &'a str,
        _: Value,
    ) -> Work<'a, Result<&'static str>> {
        Box::pin(async { Ok("none") })
    }
}
pub struct Rules {
    pub prompt: String,
    pub rulings: String,
    pub dir: PathBuf,
}

/// s2 config, machine claims/budget, evidence and event sink. All take an agent-local receiver.
pub trait Duty: Pane {
    fn actions(&self) -> Option<&dyn Actions> {
        None
    }
    fn handles(&self, _: &str) -> bool {
        false
    }
    fn config(&self) -> Value {
        Value::Null
    }
    fn recipients(&self) -> Vec<String> {
        vec![]
    }
    fn event(&self, _: &str, _: Value) {}
    fn targets(&self, _: &Value) -> Work<'_, Vec<Target>> {
        Box::pin(async { vec![] })
    }
    fn enabled(&self, _: &Target, _: &Value) -> bool {
        false
    }
    fn claim(&self, _: &str) -> bool {
        false
    }
    fn release(&self, _: &str) {}
    fn owner(&self, _: &Target, _: &Look) -> Option<String> {
        None
    }
    fn transcript_mtime(&self, _: &Target, _: &Look) -> Option<i64> {
        None
    }
    fn rules(&self) -> Option<Rules> {
        None
    }
    fn bundle<'a>(
        &'a self,
        _: &'a Target,
        _: &'a Look,
        _: i64,
        _: &'a str,
        _: usize,
    ) -> Work<'a, Result<Value>> {
        Box::pin(async { Err("no evidence".into()) })
    }
    fn budget(&self, _: &str) -> bool {
        false
    }
    fn pane_cap(&self) -> u32 {
        6
    }
    fn pin(&self) -> Result<Option<PathBuf>> {
        Ok(None)
    }
    fn model<'a>(
        &'a self,
        _: &'a Value,
        _: &'a str,
        _: &'a str,
    ) -> Option<Work<'a, model::ModelResult>> {
        None
    }
    fn mail<'a>(&'a self, _: &'a str, _: &'a str, _: Option<&'a str>) -> Work<'a, String> {
        Box::pin(async { "no duty-officer credential on this machine".into() })
    }
    fn alert(&self, _: Value) -> Work<'_, String> {
        Box::pin(async { "no alert sender in this daemon".into() })
    }
    fn rearm_picker(&self, _: &str) {}
}

#[derive(Clone, Default)]
pub struct Record {
    pub action: String,
    pub at: i64,
    pub ask: Option<String>,
    pub resolved: Option<bool>,
}
impl Record {
    pub fn new(action: &str, at: i64) -> Self {
        Self {
            action: action.into(),
            at,
            ..Self::default()
        }
    }
}
#[derive(Default, Clone)]
pub struct State {
    pub hash: String,
    pub state: String,
    pub since: i64,
    pub rec: Option<Record>,
    pub attended_logged: bool,
}
impl State {
    pub fn new(l: &Look, now: i64, rec: Option<Record>) -> Self {
        Self {
            hash: l.hash.clone(),
            state: l.state.clone(),
            since: now,
            rec,
            attended_logged: false,
        }
    }
}
#[derive(Default)]
pub struct Refusal {
    pub seen: Option<i64>,
    pub last_esc: i64,
    pub hits: Vec<i64>,
    pub escalated: bool,
}
#[derive(Default)]
pub struct Memory {
    pub states: HashMap<String, State>,
    pub labels: HashMap<String, String>,
    pub enabled: HashSet<String>,
    pub failed: HashMap<String, i64>,
    pub refusal: HashMap<String, Refusal>,
    pub busy: HashSet<String>,
    pub asks: HashMap<String, Value>,
    pub order: Vec<String>,
}

pub struct Officer {
    pub io: Arc<dyn Duty>,
    pub home: PathBuf,
    pub dir: PathBuf,
    pub host: String,
    pub bin: PathBuf,
    pub mem: Mutex<Memory>,
    pub ticking: AtomicBool,
    pub started: AtomicBool,
}
pub struct Busy(Arc<Officer>, String);
impl Drop for Busy {
    fn drop(&mut self) {
        self.0.mem.lock().unwrap().busy.remove(&self.1);
    }
}
impl Officer {
    pub fn new(
        io: Arc<dyn Duty>,
        home: PathBuf,
        host: &str,
        bin: Option<&std::path::Path>,
    ) -> Arc<Self> {
        Arc::new(Self {
            io,
            dir: home.join(".claude/duty-officer"),
            host: host.split('.').next().unwrap_or("").into(),
            bin: model::binary(bin, &home),
            home,
            mem: Mutex::default(),
            ticking: false.into(),
            started: false.into(),
        })
    }
    pub fn now(&self) -> i64 {
        self.io.now()
    }
    pub fn lock(self: &Arc<Self>, tmux: &str) -> Option<Busy> {
        self.mem
            .lock()
            .unwrap()
            .busy
            .insert(tmux.into())
            .then(|| Busy(self.clone(), tmux.into()))
    }
    pub fn set(&self, t: &Target, l: &Look, rec: Option<Record>) {
        if let Some(s) = self
            .mem
            .lock()
            .unwrap()
            .states
            .get_mut(&t.tmux)
            .filter(|s| s.hash == l.hash)
        {
            s.rec = rec
        }
    }
    pub fn mark(&self, t: &Target, l: &Look, action: &str) {
        self.set(t, l, Some(Record::new(action, self.now())))
    }
    pub fn event(&self, t: &Target, name: &str, mut fields: Value) {
        fields["agent"] = json!(t.label);
        fields["tmux"] = json!(t.tmux);
        self.io.event(name, fields)
    }
    pub fn action_pane(&self, t: &Target, b: &Value) -> Option<(Value, Value)> {
        let acts = self.io.actions()?;
        let pane = acts.pane(t, b)?;
        let bound = if pane["menu_kind"] == "permission" {
            acts.bind(t, b).unwrap_or(json!("unsure"))
        } else {
            Value::Null
        };
        Some((pane, bound))
    }
}
