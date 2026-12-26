//! A89. Pure restoration of the field paths covered by a session control.
//! The settings owner supplies the snapshot and current contents and does
//! the final atomic write only for a nonempty edit.
#![allow(dead_code)]
use crate::{scr4_models::Selection, scr4_picker::normalize};
use serde::{
    de::{MapAccess, Visitor},
    Deserialize, Serialize,
};
use serde_json::Value;
use std::fmt;

pub(crate) const MODEL_WARNING: &str = "。無法還原整機的模型預設，請檢查 settings.json。";

pub(crate) fn model_changed_by_control(
    requested: &str,
    before: Option<&str>,
    now: Option<&str>,
) -> bool {
    if before == now {
        return false;
    }
    let target = normalize(requested);
    match now {
        None => target == "default",
        Some(model) => Selection {
            id: normalize(model),
            default: model == "default",
        }
        .matches(&target),
    }
}

// serde_json::Map normally sorts keys. Preserve the order of settings
// explicitly, including when Claude removed a key between two others.
#[derive(Clone, PartialEq, Deserialize, Serialize)]
#[serde(untagged)]
enum Field {
    Object(Fields),
    Other(Value),
}

#[derive(Default, Clone, PartialEq)]
pub(crate) struct Fields(Vec<(String, Field)>);

impl Serialize for Fields {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.collect_map(self.0.iter().map(|(k, v)| (k, v)))
    }
}
impl<'de> Deserialize<'de> for Fields {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct Entries;
        impl<'de> Visitor<'de> for Entries {
            type Value = Fields;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("settings.json is not a JSON object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Fields, A::Error> {
                let mut fields = vec![];
                while let Some(entry) = map.next_entry()? {
                    fields.push(entry);
                }
                Ok(Fields(fields))
            }
        }
        d.deserialize_map(Entries)
    }
}

fn show(v: Option<&Field>) -> String {
    match v {
        None => "(移除)".into(),
        Some(Field::Other(Value::String(s))) => s.clone(),
        Some(Field::Other(v)) => v.to_string(),
        Some(Field::Object(_)) => "[object Object]".into(),
    }
}

impl Fields {
    fn get(&self, key: &str) -> Option<&Field> {
        self.0.iter().find(|(k, _)| k == key).map(|(_, v)| v)
    }
    fn object(&self, key: &str) -> Option<&Self> {
        match self.get(key) {
            Some(Field::Object(obj)) => Some(obj),
            _ => None,
        }
    }
    fn keys(&self) -> Vec<String> {
        self.0.iter().map(|(k, _)| k.clone()).collect()
    }
    fn restore(&mut self, key: &str, want: Option<&Field>, order: &[String]) -> bool {
        if self.get(key) == want {
            return false;
        }
        if let Some(value) = want {
            if let Some((_, entry)) = self.0.iter_mut().find(|(k, _)| k == key) {
                *entry = value.clone();
            } else {
                self.0.push((key.into(), value.clone()));
                self.0
                    .sort_by_key(|(k, _)| order.iter().position(|s| s == k).unwrap_or(usize::MAX));
            }
        } else {
            self.0.retain(|(k, _)| k != key);
        }
        true
    }
    fn ensure(&mut self, key: &str, create: bool, order: &[String]) -> Option<&mut Self> {
        if create && self.get(key).is_none() {
            self.restore(key, Some(&Field::Object(Fields::default())), order);
        }
        match &mut self.0.iter_mut().find(|(k, _)| k == key)?.1 {
            Field::Object(obj) => Some(obj),
            _ => None,
        }
    }

    /// An effort snapshot retains no other top-level settings values.
    pub fn snapshot(&self) -> EffortSnapshot {
        EffortSnapshot {
            effort: self.get("effortLevel").cloned(),
            models: self.get("modelSettings").cloned(),
            order: self.keys(),
        }
    }

    pub fn restore_effort(&mut self, before: &EffortSnapshot) -> Vec<String> {
        let mut changes = vec![];
        let level = before.effort.as_ref();
        if self.restore("effortLevel", level, &before.order) {
            changes.push(format!("effortLevel → {}", show(level)));
        }
        let empty = Fields::default();
        let old = match &before.models {
            Some(Field::Object(v)) => v,
            _ => &empty,
        };
        let old_keys = old.keys();
        let mut keys = self
            .object("modelSettings")
            .map(Self::keys)
            .unwrap_or_default();
        for key in &old_keys {
            if !keys.contains(key) {
                keys.push(key.clone());
            }
        }
        for key in keys {
            let previous = old.object(&key).unwrap_or(&empty);
            let level = previous.get("effortLevel");
            let Some(models) = self.ensure("modelSettings", level.is_some(), &before.order) else {
                continue;
            };
            let Some(entry) = models.ensure(&key, level.is_some(), &old_keys) else {
                continue;
            };
            if entry.restore("effortLevel", level, &previous.keys()) {
                changes.push(format!("modelSettings.{key}.effortLevel → {}", show(level)));
            }
            if entry.0.is_empty() && old.get(&key).is_none() {
                models.restore(&key, None, &[]);
                changes.push(format!("modelSettings.{key} → (移除空項)"));
            }
        }
        if before.models.is_none() && self.object("modelSettings").is_some_and(|m| m.0.is_empty()) {
            self.restore("modelSettings", None, &[]);
            changes.push("modelSettings → (移除空項)".into());
        }
        changes
    }
}

pub(crate) struct EffortSnapshot {
    effort: Option<Field>,
    models: Option<Field>,
    order: Vec<String>,
}

pub(crate) fn note(level: &str, success: bool, changes: Result<&[String], &str>) -> String {
    match (success,changes){
        (true,Err(e))=>format!("\n⚠️ scope=session 還原全域 effort 失敗（{e}）— 請手動檢查 ~/.claude/settings.json 的 effortLevel / modelSettings。"),
        (true,Ok([]))=>format!("\n🔒 scope=session：全域 settings.json 的 effort 沒有被改動 — `{level}` 只用在本 TUI 這個 session。"),
        (true,Ok(c))=>format!("\n🔒 scope=session：全域 effort 已還原（{}）— 本 TUI 內用 `{level}`，其他 agent 不受影響。",c.join("、")),
        (false,Err(e))=>format!("\n⚠️ 還原全域 effort 失敗（{e}）— 請手動檢查 ~/.claude/settings.json。"),
        (false,Ok([]))=>String::new(),
        (false,Ok(c))=>format!("\n🔒 TUI 已改了全域 effort，已還原（{}）。",c.join("、")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fields(s: &str) -> Fields {
        serde_json::from_str(s).unwrap()
    }
    #[test]
    fn a89_restore_only_effort_preserving_concurrent_edits_and_order() {
        let before = fields(
            r#"{"x":4,"effortLevel":"high","y":1,"modelSettings":{"opus":{"x":1,"effortLevel":"low","y":2}}}"#,
        );
        let mut current = fields(
            r#"{"x":8,"y":1,"z":0,"modelSettings":{"opus":{"x":3,"y":4},"sonnet":{"effortLevel":"high"}}}"#,
        );
        let changed = current.restore_effort(&before.snapshot());
        assert_eq!(
            changed,
            [
                "effortLevel → high",
                "modelSettings.opus.effortLevel → low",
                "modelSettings.sonnet.effortLevel → (移除)",
                "modelSettings.sonnet → (移除空項)"
            ]
        );
        assert_eq!(
            serde_json::to_string(&current).unwrap(),
            r#"{"x":8,"effortLevel":"high","y":1,"modelSettings":{"opus":{"x":3,"effortLevel":"low","y":4}},"z":0}"#
        );
        assert!(current.restore_effort(&before.snapshot()).is_empty());
        assert!(note("auto", false, Ok(&changed)).contains("已還原"));
        assert!(note("high", true, Err("disk")).contains("失敗（disk）"));
    }
    #[test]
    fn a89_absent_original_keys_are_removed_and_nonobjects_are_left_alone() {
        let before = fields(r#"{"x":2}"#).snapshot();
        let mut current = fields(
            r#"{"x":8,"effortLevel":"high","modelSettings":{"opus":{"effortLevel":"high"}}}"#,
        );
        current.restore_effort(&before);
        assert_eq!(serde_json::to_string(&current).unwrap(), r#"{"x":8}"#);
        let mut invalid = fields(r#"{"modelSettings":false}"#);
        assert!(invalid
            .restore_effort(&fields(r#"{"modelSettings":{"x":{"effortLevel":5}}}"#).snapshot())
            .is_empty());
    }
    #[test]
    fn a89_only_the_requested_model_is_restored() {
        assert!(model_changed_by_control(
            "opus",
            Some("sonnet"),
            Some("Claude-Opus-5-6[1m]")
        ));
        assert!(!model_changed_by_control(
            "opus",
            Some("sonnet"),
            Some("haiku")
        ));
        assert!(!model_changed_by_control(
            "opus",
            Some("opus"),
            Some("opus")
        ));
        assert!(model_changed_by_control("default", Some("opus"), None));
    }
}
