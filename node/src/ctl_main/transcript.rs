//! A32–A33. The displayed change and the change eligible for the next
//! launch have different watermarks, particularly at process takeover.
use super::{
    document::Json,
    lines::{self, Mark, MIB},
    model::{receipt, selection, valid_model, Selection},
    *,
};
use std::fs::{self, File};

pub fn stdout(body: &str) -> Option<&str> {
    body.strip_prefix("<local-command-stdout>")?
        .strip_suffix("</local-command-stdout>")
        .filter(|s| !s.contains(['<', '>']))
}
pub fn main_source(r: &Value) -> bool {
    !truthy(&r["querySource"]) || r["querySource"] == "repl_main_thread"
}
pub fn main_row(r: &Value, sid: &str) -> bool {
    !truthy(&r["isSidechain"]) && (!truthy(&r["sessionId"]) || r["sessionId"] == sid) && main_source(r)
}
pub fn sid(path: &Path) -> &str {
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
    name.strip_suffix(".jsonl").unwrap_or(name)
}

#[derive(Debug, Clone)]
pub struct Change {
    pub model: Selection,
    pub at: i64,
    start: u64,
}

fn newest(f: &File, mark: &Mark, from: u64) -> std::io::Result<(Option<Change>, u64)> {
    let mut through = 0;
    let (mut newest, mut output): (Option<Change>, Option<Change>) = (None, None);
    let floor = mark.size.saturating_sub(8 * MIB).max(from.saturating_sub(256 * 1024));
    let session = sid(&mark.path);
    lines::back(f, mark.size, floor, |line| {
        if through == 0 {
            through = line.next;
        }
        if line.start < from && output.is_none() {
            return false;
        }
        let Ok(r) = serde_json::from_str::<Value>(line.text) else {
            output = None;
            return true;
        };
        if !main_row(&r, session) || truthy(&r["isApiErrorMessage"]) {
            return true;
        }
        if r["type"] == "assistant" {
            output = None;
        }
        if r["type"] != "user" {
            return true;
        }
        let c = &r["message"]["content"];
        let body = if c.as_array().is_some_and(|a| a.len() == 1 && a[0]["type"] == "text") {
            c[0]["text"].as_str()
        } else {
            c.as_str()
        };
        if body
            .and_then(|s| s.strip_prefix("<command-name>/model</command-name>"))
            .is_some_and(|s| s.is_empty() || s.starts_with('<') || s.starts_with(char::is_whitespace))
        {
            if let Some(hit) = output.take().filter(|v| newest.as_ref().is_none_or(|n| v.at >= n.at)) {
                newest = Some(hit);
            }
        }
        output = body
            .and_then(stdout)
            .and_then(receipt)
            .zip(timestamp(&r))
            .filter(|_| line.start >= from)
            .map(|(model, at)| Change {
                model,
                at,
                start: line.start,
            });
        true
    })?;
    Ok((newest, through))
}

pub struct Transcript {
    pub manifest: PathBuf,
    tmux: String,
    services: Arc<dyn Services>,
    mark: Option<Mark>,
    through: u64,
    current: Option<Change>,
    pending: Option<Change>,
    requested: Option<(String, bool)>,
    accepted_at: i64,
    history_read: bool,
}
impl Transcript {
    pub fn new(manifest: PathBuf, tmux: String, services: Arc<dyn Services>, initial: Option<&Path>, origin: i64) -> Self {
        let mark = initial.and_then(|p| Mark::read(p).inspect_err(|e| tracing::warn!("model control: {e}")).ok());
        Self {
            manifest,
            tmux,
            services,
            through: mark.as_ref().map_or(0, |m| m.size),
            mark,
            current: None,
            pending: None,
            requested: None,
            accepted_at: origin,
            history_read: false,
        }
    }
    pub fn desired(&self) -> Option<String> {
        let m = Json::load(&self.manifest).ok()?;
        let v = m
            .get("model_override")
            .filter(|x| !x.is_null())
            .or_else(|| m.get("model"))?
            .as_str()?;
        valid_model(v).then(|| v.into())
    }
    fn apply(&self, change: &Selection) -> Result<bool, String> {
        let prev = fs::read_to_string(&self.manifest).map_err(|e| e.to_string())?;
        let mut m = Json::parse(&prev)?;
        if !m.is_object()
            || !self.tmux.is_empty()
                && m.get("tmux_session")
                    .is_some_and(|v| v.truthy() && v.as_str() != Some(&self.tmux))
        {
            return Err("主對話的 .cc-agent.json 不符".into());
        }
        let base = match m.get("model").filter(|x| !x.is_null()) {
            None => "default",
            Some(v) => v.as_str().ok_or("value.toLowerCase is not a function")?,
        };
        let target = (!change.matches(base)).then(|| Json::string(&change.id));
        if !m.set("model_override", target.as_ref(), &[]) {
            return Ok(true);
        }
        m.save(&*self.services, &self.manifest, Some(&prev))
    }
    fn remember(&mut self, value: &str, now: impl FnOnce() -> i64) -> Result<(), String> {
        if !valid_model(value) {
            return Err("模型代號無效".into());
        }
        if !self.apply(&selection(value).ok_or("模型代號無效")?)? {
            return Err("主對話的 .cc-agent.json 已變動".into());
        }
        self.pending = None;
        self.accepted_at = self.accepted_at.max(now());
        Ok(())
    }
    pub fn begin(&mut self, value: &str, now: impl FnOnce() -> i64) -> Option<String> {
        let error = self.remember(value, now).err();
        self.requested = Some((value.into(), error.is_none()));
        error
    }
    pub fn finish(&mut self, now: i64) {
        self.accepted_at = self.accepted_at.max(now);
        self.requested = None;
    }
    pub fn read(&mut self, path: &Path, history: bool) -> Option<Change> {
        if path.as_os_str().is_empty() {
            return None;
        }
        let mut read = || -> Result<Option<Change>, String> {
            let hit = self.scan(path, history).map_err(|e| e.to_string())?;
            if let Some(p) = &self.pending {
                let can = self.requested.as_ref().is_none_or(|(v, saved)| *saved && p.model.matches(v));
                if !can || self.apply(&p.model)? {
                    self.pending = None;
                }
            }
            Ok(hit)
        };
        match read() {
            Ok(hit) => hit,
            Err(e) => {
                tracing::warn!("model control: {e}");
                self.mark.as_ref().filter(|m| m.path == path).and(self.current.clone())
            }
        }
    }
    fn scan(&mut self, path: &Path, history: bool) -> std::io::Result<Option<Change>> {
        let end = Mark::read(path)?;
        let prev = self.mark.as_ref().filter(|m| m.path == path);
        let same = prev.filter(|m| m.ino == end.ino && m.size <= end.size);
        if prev.is_none() {
            self.current = None;
            self.pending = None;
            self.history_read = false;
        }
        let need = history && !self.history_read && self.current.is_none();
        if !need && same.is_some_and(|m| m.size == end.size) {
            return Ok(self.current.clone());
        }
        let from = if same.is_some() { self.through } else { 0 };
        let (hit, through) = if end.ino.is_some() {
            let Some(f) = end.open()? else { return Ok(None) };
            newest(&f, &end, if need { 0 } else { from })?
        } else {
            (None, 0)
        };
        if let Some(hit) = hit.filter(|h| self.current.as_ref().is_none_or(|c| h.at > c.at)) {
            if hit.start >= from && hit.at > self.accepted_at {
                self.accepted_at = hit.at;
                self.pending = Some(hit.clone());
            }
            self.current = Some(hit);
        }
        self.history_read |= need || same.is_none();
        self.mark = Some(end);
        self.through = from.max(through);
        Ok(self.current.clone())
    }
}
