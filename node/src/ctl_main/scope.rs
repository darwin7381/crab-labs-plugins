//! Session-scoped restoration of shared settings (A35, A39).
use super::{document::Json, model::Selection, *};
use std::{fs, io::ErrorKind};

pub fn normalize(value: &str) -> String {
    let mut id = value.trim().to_lowercase();
    if let Some((bare, _)) = id
        .strip_suffix("m]")
        .and_then(|s| s.rsplit_once('['))
        .filter(|(_, n)| digits(n))
    {
        let end = bare.len();
        id.truncate(end);
    }
    id
}
pub fn home_model(path: &Path) -> Option<String> {
    Json::load(path)
        .ok()?
        .get("model")?
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}
fn object(path: &Path) -> Result<Json, String> {
    let j = match fs::read_to_string(path) {
        Ok(raw) => Json::parse(&raw)?,
        Err(e) if e.kind() == ErrorKind::NotFound => Json::empty(),
        Err(e) => return Err(e.to_string()),
    };
    if !j.is_object() {
        return Err("settings.json is not a JSON object".into());
    }
    Ok(j)
}
fn read_model(path: &Path) -> Result<Option<String>, String> {
    let doc = object(path)?;
    doc.get("model")
        .filter(|j| !j.is_null())
        .map(|j| {
            j.as_str()
                .map(str::to_owned)
                .ok_or_else(|| "invalid model setting".to_string())
        })
        .transpose()
}

pub(super) const WARN: &str = "。無法還原整機的模型預設，請檢查 settings.json。";
pub struct ModelScope {
    path: PathBuf,
    before: Option<Result<Option<String>, String>>,
    target: String,
}
impl ModelScope {
    pub(super) fn capture(settings: &Settings, value: &str) -> Self {
        let path = settings.model_path.clone();
        let before = settings.session_scope.then(|| read_model(&path));
        Self {
            path,
            before,
            target: normalize(value),
        }
    }
    fn apply(self, services: &dyn Services) -> Result<(), String> {
        let Some(before) = self.before else { return Ok(()) };
        let before = before?;
        let now = read_model(&self.path)?;
        if now == before {
            return Ok(());
        }
        let owns = match now {
            None => self.target == "default",
            Some(s) => Selection {
                id: normalize(&s),
                default: s == "default",
            }
            .matches(&self.target),
        };
        if !owns {
            return Ok(());
        }
        let mut j = Json::load(&self.path)?;
        if !j.is_object() {
            return Err(WARN.into());
        }
        j.set("model", before.as_deref().map(Json::string).as_ref(), &[]);
        j.save(services, &self.path, None)?;
        Ok(())
    }
    pub fn restore(self, services: &dyn Services) -> &'static str {
        if self.apply(services).is_ok() {
            ""
        } else {
            WARN
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::ctl_main::tests::{Local, Temp};
    #[test]
    fn model_restoration_only_reverts_our_change() {
        let t = Temp::new();
        let mut s = t.settings();
        s.model_path = t.0.join("settings.json");
        fs::write(&s.model_path, r#"{"model":"sonnet"}"#).unwrap();
        let scope = ModelScope::capture(&s, "opus[1m]");
        fs::write(&s.model_path, r#"{"model":"claude-opus-5-6","other":32}"#).unwrap();
        assert_eq!(scope.restore(&Local), "");
        assert_eq!(home_model(&s.model_path).as_deref(), Some("sonnet"));
        assert!(fs::read_to_string(&s.model_path).unwrap().contains("32"));
        let scope = ModelScope::capture(&s, "opus");
        fs::write(&s.model_path, r#"{"model":"haiku"}"#).unwrap();
        assert_eq!(scope.restore(&Local), "");
        assert_eq!(home_model(&s.model_path).as_deref(), Some("haiku"));
        fs::write(&s.model_path, "[").unwrap();
        assert_eq!(ModelScope::capture(&s, "opus").restore(&Local), WARN);
        s.session_scope = false;
        assert_eq!(ModelScope::capture(&s, "opus").restore(&Local), "");
    }
}

// Only snapshot the fields that this TUI can overwrite. Never restore a
// complete settings object over unrelated changes made during a command.
pub struct EffortSnapshot {
    level: Option<Json>,
    models: Option<Json>,
    order: Vec<String>,
}
const EFFORT: &str = "effortLevel";
const MODELS: &str = "modelSettings";
fn show(value: Option<&Json>) -> String {
    match value {
        None => "(移除)".into(),
        Some(Json::Object(_)) => "[object Object]".into(),
        Some(Json::Array(a)) => a
            .iter()
            .map(|j| if j.is_null() { String::new() } else { show(Some(j)) })
            .collect::<Vec<_>>()
            .join(","),
        Some(Json::Scalar(Value::String(s))) => s.clone(),
        Some(Json::Scalar(v)) => v.to_string(),
    }
}
fn container<'a>(doc: &'a mut Json, key: &str, needed: bool, order: &[String]) -> Option<&'a mut Json> {
    if needed && doc.get(key).is_none() {
        doc.set(key, Some(&Json::empty()), order);
    }
    doc.get_mut(key).filter(|m| m.is_object())
}
pub type Restoration = Result<Vec<String>, String>;
impl EffortSnapshot {
    pub fn read(path: &Path) -> Option<Self> {
        let doc = object(path).ok()?;
        Some(Self {
            level: doc.get(EFFORT).cloned(),
            models: doc.get(MODELS).cloned(),
            order: doc.keys(),
        })
    }
    fn fields(&self, doc: &mut Json) -> Vec<String> {
        let mut changed = Vec::new();
        if doc.set(EFFORT, self.level.as_ref(), &self.order) {
            changed.push(format!("effortLevel → {}", show(self.level.as_ref())));
        }
        let before = self.models.as_ref().filter(|m| m.is_object());
        let old_keys = before.map(Json::keys).unwrap_or_default();
        let mut keys = doc.get(MODELS).map(Json::keys).unwrap_or_default();
        for k in &old_keys {
            if !keys.contains(k) {
                keys.push(k.clone());
            }
        }
        for key in keys {
            let previous = before.and_then(|m| m.get(&key));
            let want = previous.and_then(|j| j.get(EFFORT));
            let Some(map) = container(doc, MODELS, want.is_some(), &self.order) else {
                continue;
            };
            let Some(entry) = container(map, &key, want.is_some(), &old_keys) else {
                continue;
            };
            let order = previous.map(Json::keys).unwrap_or_default();
            if entry.set(EFFORT, want, &order) {
                changed.push(format!("modelSettings.{key}.effortLevel → {}", show(want)));
            }
            if entry.keys().is_empty() && previous.is_none() {
                map.set(&key, None, &[]);
                changed.push(format!("modelSettings.{key} → (移除空項)"));
            }
        }
        if self.models.is_none() && doc.get(MODELS).is_some_and(|m| m.is_object() && m.keys().is_empty()) {
            doc.set(MODELS, None, &[]);
            changed.push("modelSettings → (移除空項)".into());
        }
        changed
    }
    pub fn restore(self, path: &Path, services: &dyn Services) -> Restoration {
        if !path.exists() {
            return Ok(vec![]);
        }
        let mut doc = Json::load(path)?;
        if !doc.is_object() {
            return Err("settings.json is not a JSON object".into());
        }
        let changed = self.fields(&mut doc);
        if !changed.is_empty() {
            doc.save(services, path, None)?;
        }
        Ok(changed)
    }
}

pub fn effort_note(result: Restoration, success: bool, value: &str) -> String {
    match result{
        Err(e) if success=>format!("\n⚠️ scope=session 還原全域 effort 失敗（{e}）— 請手動檢查 ~/.claude/settings.json 的 effortLevel / modelSettings。"),
        Err(e)=>format!("\n⚠️ 還原全域 effort 失敗（{e}）— 請手動檢查 ~/.claude/settings.json。"),
        Ok(v) if v.is_empty()&&success=>format!("\n🔒 scope=session：全域 settings.json 的 effort 沒有被改動 — `{value}` 只用在本 TUI 這個 session。"),
        Ok(v) if v.is_empty()=>String::new(),
        Ok(v) if success=>format!("\n🔒 scope=session：全域 effort 已還原（{}）— 本 TUI 內用 `{value}`，其他 agent 不受影響。",v.join("、")),
        Ok(v)=>format!("\n🔒 TUI 已改了全域 effort，已還原（{}）。",v.join("、"))
    }
}

#[cfg(test)]
mod effort_tests {
    use super::*;
    use crate::ctl_main::tests::{Local, Temp};
    #[test]
    fn added_maps_disappear_but_concurrent_keys_survive() {
        let t = Temp::new();
        let path = t.0.join("settings.json");
        let read = || EffortSnapshot::read(&path).unwrap();
        let snapshot = read();
        fs::write(&path, r#"{"modelSettings":{"opus":{"effortLevel":"high"}}}"#).unwrap();
        assert_eq!(
            snapshot.restore(&path, &Local).unwrap(),
            [
                "modelSettings.opus.effortLevel → (移除)",
                "modelSettings.opus → (移除空項)",
                "modelSettings → (移除空項)"
            ]
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), "{}\n");
        let snapshot = read();
        fs::write(&path, r#"{"modelSettings":{"opus":{"effortLevel":"high","color":"blue"}}}"#).unwrap();
        assert_eq!(snapshot.restore(&path, &Local).unwrap().len(), 1);
        assert!(fs::read_to_string(&path).unwrap().contains("blue"));
    }
    #[test]
    fn restored_order_and_error_notes() {
        let t = Temp::new();
        let path = t.0.join("settings.json");
        let read = || EffortSnapshot::read(&path).unwrap();
        let before = r#"{"x":1,"effortLevel":"low","modelSettings":{"a":{"effortLevel":"max","x":2}},"a":3}"#;
        fs::write(&path, before).unwrap();
        assert!(read().restore(&path, &Local).unwrap().is_empty());
        assert_eq!(fs::read_to_string(&path).unwrap(), before);
        let initial = read();
        fs::write(&path, r#"{"x":1,"a":4,"new":2,"modelSettings":{"a":{"x":9}}}"#).unwrap();
        let changes = initial.restore(&path, &Local).unwrap();
        assert_eq!(changes, ["effortLevel → low", "modelSettings.a.effortLevel → max"]);
        assert_eq!(
            serde_json::to_string(&Json::load(&path).unwrap()).unwrap(),
            r#"{"x":1,"effortLevel":"low","modelSettings":{"a":{"effortLevel":"max","x":9}},"a":4,"new":2}"#
        );
        let snapshot = read();
        fs::write(&path, "{").unwrap();
        let note = effort_note(snapshot.restore(&path, &Local), false, "auto");
        assert!(note.starts_with("\n⚠️ 還原全域 effort 失敗"));
        assert_eq!(fs::read_to_string(&path).unwrap(), "{");
        assert!(EffortSnapshot::read(&path).is_none());
        assert!(effort_note(Ok(vec![]), false, "high").is_empty());
        assert!(effort_note(Ok(vec![]), true, "high").contains("沒有被改動"));
    }
}
