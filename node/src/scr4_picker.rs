//! A87–88. Presentation for s2's keyboard Action. A callback is a fresh
//! selection. It is deliberately stricter than a command typed by hand.
#![allow(dead_code)]
use crate::{
    onsen::iso,
    scr4_commands::{slice, truthy},
    scr4_models::{at, Model, Selection, Source},
};
use serde_json::{json, Value};

const DEFAULTS: [(&str, &str); 7] = [
    ("✨ Fable 5.2", "claude-fable-5-2"),
    ("🏺 Opus 5.6", "claude-opus-5-6"),
    ("🎼 Sonnet 5.6", "claude-sonnet-5-6"),
    ("🏺 Opus 5.5", "claude-opus-5-5"),
    ("🎼 Sonnet 5.5", "claude-sonnet-5-5"),
    ("⚡ Haiku 5.5", "claude-haiku-5-5"),
    ("↩️ Default（回 TUI 預設）", "default"),
];
const LEVELS: [(&str, &str); 5] = [
    ("🐢 low", "low"),
    ("⚖️ medium", "medium"),
    ("🚀 high", "high"),
    ("🔥 xhigh", "xhigh"),
    ("🏔️ max", "max"),
];

pub(crate) fn session_scope(scope: Option<&str>) -> bool {
    !scope.is_some_and(|s| s.trim().eq_ignore_ascii_case("global"))
}

fn when(at: i64, now: i64) -> String {
    const OFFSET: i64 = 8 * 3_600_000;
    let time = iso(at + OFFSET);
    if time[..10] == iso(now + OFFSET)[..10] {
        time[11..16].into()
    } else {
        time[5..16].replace('T', " ")
    }
}

fn model_status(observed: Option<&Model>, desired: Option<&str>, now: i64) -> String {
    let Some(model) = observed else {
        return "目前模型：讀不到（主對話沒有登記，或它還沒有回過話）\n".into();
    };
    let how = match model.source {
        Source::Reply => format!(
            "最近一則回話用的，{}",
            when(model.answered.unwrap_or(model.at), now)
        ),
        Source::Command => format!("{} 換的，之後還沒有新的回話", when(model.at, now)),
        Source::Launch => format!("{} 啟動時指定的，之後還沒有回話", when(model.at, now)),
    };
    let mut line = format!("目前模型：`{}`（{how}）\n", model.selection.id);
    if let Some(want) = desired.filter(|s| !s.is_empty()) {
        let bare = |s: &str| {
            let id = s.trim().to_lowercase();
            id.strip_suffix("[1m]").unwrap_or(&id).to_owned()
        };
        let seen = Selection {
            id: bare(&model.selection.id),
            default: model.selection.default,
        };
        if !seen.matches(&bare(want)) {
            line +=
                &format!("⚠️ 設定檔記的是 `{want}`，跟實際在跑的不一樣；下次重開會用設定檔的。\n");
        }
    }
    line
}

fn choice(kind: &str, label: &str, id: &str, current: bool) -> Value {
    let text = if current {
        format!("✅ {label}（目前）")
    } else {
        label.into()
    };
    json!([{"text":text,"callback_data":format!("{kind}:{id}")}])
}

pub(crate) fn model_menu(
    choices: Option<&str>,
    observed: Option<&Model>,
    desired: Option<&str>,
    scope: Option<&str>,
    now: i64,
) -> (String, Vec<Value>) {
    let mut buttons = choices
        .unwrap_or("")
        .split('|')
        .filter_map(|pair| {
            let (label, value) = pair.split_once('=')?;
            let (label, value) = (label.trim(), value.trim());
            (!label.is_empty() && !value.is_empty()).then_some((label, value))
        })
        .collect::<Vec<_>>();
    if buttons.is_empty() {
        buttons.extend(DEFAULTS);
    }
    let keyboard = buttons
        .into_iter()
        .map(|(label, value)| {
            choice(
                "model",
                label,
                value,
                observed.is_some_and(|m| m.selection.matches(value)),
            )
        })
        .collect();
    let scope = if session_scope(scope) {
        "這次選擇只套用於主對話。"
    } else {
        "⚠️ claude 的 /model 會把選擇存成「全域預設」— 這台機器所有 agent 下次重啟都會用它（有 --model pin 的除外）。"
    };
    (
        format!(
            "🎛️ 點一個模型切換（或手動 `/model <id>`）：\n{}{scope}",
            model_status(observed, desired, now)
        ),
        keyboard,
    )
}

#[derive(Debug)]
pub(crate) struct Effort {
    pub level: Option<String>,
    pub source: String,
}

fn word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}
fn output(s: &str) -> Option<&str> {
    for (prefix, tail) in [
        ("Set effort level to ", ""),
        ("set to '", "' instead"),
        ("Current effort level: ", ""),
        ("Effort level: auto (currently ", ""),
    ] {
        for (index, _) in s.match_indices(prefix) {
            let rest = &s[index + prefix.len()..];
            let end = rest.find(|c| !word(c)).unwrap_or(rest.len());
            if end > 0 && rest[end..].starts_with(tail) {
                return Some(&rest[..end]);
            }
        }
    }
    (s.contains("Effort level set to auto")
        || s.match_indices("Effort level: auto")
            .any(|(i, m)| !s[i + m.len()..].starts_with(word)))
    .then_some("auto")
}

fn session_effort(rows: &[Value]) -> Option<Effort> {
    let mut pending = None;
    let mut switched = -1;
    let mut best: Option<(String, &str, i64)> = None;
    for r in rows {
        if truthy(&r["isSidechain"]) {
            continue;
        }
        let time = at(r).unwrap_or(0);
        let newest = best.as_ref().is_none_or(|(_, _, t)| time >= *t);
        if r["type"] == "assistant" {
            if !truthy(&r["isApiErrorMessage"]) && newest {
                if let Some(level) = r["effort"].as_str().filter(|s| !s.is_empty()) {
                    best = Some((level.into(), "本 session 最近回覆實際使用", time));
                }
            }
            continue;
        }
        if r["type"] != "user" {
            continue;
        }
        let body = &r["message"]["content"];
        let text = match body.as_array() {
            Some(v) => v
                .iter()
                .map(|b| b["text"].as_str().unwrap_or(""))
                .collect::<Vec<_>>()
                .join("\n"),
            None => body.as_str().unwrap_or("").into(),
        };
        if text.contains("<command-name>/effort</command-name>") {
            pending = Some("effort");
            continue;
        }
        if text.contains("<command-name>/model</command-name>") {
            pending = Some("model");
            continue;
        }
        if !text.contains("<local-command-stdout>") {
            continue;
        }
        match pending.take() {
            Some("effort") if newest => {
                if let Some(level) = output(&text) {
                    best = Some((level.into(), "本 session 的 /effort", time));
                }
            }
            Some("model") if text.contains("Set model to ") || text.contains("Model set to ") => {
                switched = switched.max(time)
            }
            _ => {}
        }
    }
    let (level, source, time) = best?;
    if switched > time {
        Some(Effort {
            level: None,
            source: format!("/model 切換後還沒有回覆，無法確認（切換前是 `{level}`）"),
        })
    } else {
        Some(Effort {
            level: Some(level),
            source: source.into(),
        })
    }
}

pub(crate) fn normalize(id: &str) -> String {
    let mut key = id.trim().to_lowercase();
    if let Some((base, n)) = key.strip_suffix("m]").and_then(|s| s.rsplit_once('[')) {
        if !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()) {
            key.truncate(base.len());
        }
    }
    key
}

fn canonical(id: &str) -> String {
    let mut key = normalize(id);
    if let Some((base, n)) = key.rsplit_once('-') {
        if n.len() == 8 && n.bytes().all(|b| b.is_ascii_digit()) {
            key.truncate(base.len());
        }
    }
    key
}

// c3 supplies chronological tails from the newest JSONL and the newest
// interactive session separately. The settings keys keep insertion order.
pub(crate) trait EffortEvidence {
    fn tail(&self, _cli: bool, _rows: usize, _bytes: usize) -> Vec<Value> {
        vec![]
    }
    fn last_switch(&self) -> Option<Value> {
        None
    }
    fn settings(&self) -> Option<(Value, Vec<String>)> {
        None
    }
}
impl EffortEvidence for () {}

const WINDOWS: [(usize, usize); 4] = [
    (80, 1 << 20),
    (320, 4 << 20),
    (1280, 16 << 20),
    (5120, 64 << 20),
];

pub(crate) fn effort_evidence(source: &impl EffortEvidence, tmux: &str) -> Option<Effort> {
    for (rows, bytes) in WINDOWS {
        if let Some(e) = session_effort(&source.tail(false, rows, bytes)) {
            return Some(e);
        }
    }
    let mut best = source.last_switch().and_then(|s| {
        let value = s["value"].as_str()?;
        let ts = s["ts"].as_i64()?;
        (!tmux.is_empty() && s["tmux"] == tmux && value != "default")
            .then(|| (value.to_owned(), ts))
    });
    for (rows, bytes) in WINDOWS {
        let cli = source.tail(true, rows, bytes);
        if let Some((id, time)) = cli.iter().rev().find_map(|r| {
            let id = r["message"]["model"].as_str()?;
            (r["type"] == "assistant" && !id.is_empty()).then(|| (id, at(r).unwrap_or(0)))
        }) {
            if best.as_ref().is_none_or(|(_, t)| time > *t) {
                best = Some((id.into(), time));
            }
            break;
        }
    }
    let (settings, keys) = source.settings()?;
    let model = best
        .as_ref()
        .map(|(s, _)| s.as_str())
        .or_else(|| settings["model"].as_str().filter(|s| !s.is_empty()));
    let found = model
        .and_then(|id| {
            let key = keys
                .iter()
                .find(|s| s.as_str() == id)
                .or_else(|| keys.iter().find(|s| canonical(s) == canonical(id)))?;
            let level = settings["modelSettings"][key]["effortLevel"]
                .as_str()
                .filter(|s| !s.is_empty())?;
            Some((level, format!("modelSettings.{key}.effortLevel")))
        })
        .or_else(|| {
            Some((
                settings["effortLevel"].as_str().filter(|s| !s.is_empty())?,
                "effortLevel".to_owned(),
            ))
        });
    let (level, key) = found?;
    Some(Effort {
        level: Some(level.into()),
        source: format!(
            "本 session 還沒有 effort 紀錄；settings.json {key} 給 `{}` 的值",
            model.unwrap_or("?")
        ),
    })
}

pub(crate) fn effort_menu(current: Option<&Effort>, scope: Option<&str>) -> (String, Vec<Value>) {
    let level = current.and_then(|e| e.level.as_deref());
    let rows = LEVELS
        .into_iter()
        .map(|(label, id)| choice("effort", label, id, level == Some(id)))
        .collect();
    let line = match (current, level) {
        (Some(e), Some(level)) => format!("目前 effort：`{level}`（{}）\n", e.source),
        (Some(e), None) => format!("目前 effort：無法判定 — {}\n", e.source),
        _ => "目前 effort：無法判定（本 session 沒有 effort 紀錄，settings.json 也沒有對應設定）\n"
            .into(),
    };
    let scope = if session_scope(scope) {
        "🔒 scope=session：只改這個 TUI；claude 寫進全域 settings.json 的 effort 會被還原，其他 agent 不受影響。"
    } else {
        "⚠️ CHANNEL_BOT_MODEL_SCOPE=global：claude 的 /effort 會存進全域 settings.json（modelSettings.<model>.effortLevel），同一台機器跑同一模型的 agent 都會吃到。"
    };
    (
        format!("🎚️ 點一個 effort 等級切換（或手動 `/effort <value>`）：\n{line}{scope}"),
        rows,
    )
}

/// An error settles the switch false. On success reuse the normal slash path.
pub(crate) fn callback(data: &str) -> Option<Result<String, String>> {
    let (kind, value) = data.split_once(':')?;
    let value = value.trim();
    Some(match kind {
        "model" if value.is_empty() => Err("❌ empty model value in callback data".into()),
        "model"
            if value.len() > 48
                || !value
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._[]-".contains(&b)) =>
        {
            Err(format!(
                "❌ invalid model value in callback: `{}`",
                slice(value, 60)
            ))
        }
        "effort" if !LEVELS.iter().any(|&(_, id)| id == value) => Err(format!(
            "❌ invalid effort value in callback: `{}`",
            slice(value, 30)
        )),
        "model" | "effort" => Ok(format!("/{kind} {value}")),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a87_override_order_matches_and_round_trips_only_valid_buttons() {
        let model = Model::command(Selection::parse("Claude Opus 5.6").unwrap(), 0);
        let (text, rows) = model_menu(
            Some("One=opus|Two=sonnet|| =x"),
            Some(&model),
            Some("opus[1m]"),
            None,
            86_400_000,
        );
        assert!(text.contains("01-01 08:00 換的") && !text.contains("⚠️"));
        assert_eq!(rows[0][0]["text"], "✅ One（目前）");
        assert_eq!(
            callback(rows[1][0]["callback_data"].as_str().unwrap())
                .unwrap()
                .unwrap(),
            "/model sonnet"
        );
        assert_eq!(
            callback("model:x:y").unwrap().unwrap_err(),
            "❌ invalid model value in callback: `x:y`"
        );
        assert!(callback("model: ").unwrap().is_err());
        let (text, rows) = model_menu(Some("=x|broken"), None, None, Some(" GLOBAL "), 0);
        assert!(text.contains("目前模型：讀不到") && text.contains("全域預設"));
        assert_eq!(rows.len(), 7);
        assert_eq!(when(16 * 3_600_000, 16 * 3_600_000), "00:00");
    }

    fn user(at: i64, text: &str) -> Value {
        json!({"timestamp":iso(at),"type":"user","message":{"content":[{"text":text}]}})
    }
    #[test]
    fn a88_fresh_effort_command_assistant_and_later_model_switch_are_distinct() {
        let mut records = vec![
            user(1, "<command-name>/model</command-name>"),
            user(2, "<local-command-stdout>Set model to opus"),
            user(3, "<command-name>/effort</command-name>"),
            user(4, "<local-command-stdout>Set effort level to high"),
        ];
        let current = session_effort(&records);
        assert_eq!(
            effort_menu(current.as_ref(), None).1[2][0]["text"],
            "✅ 🚀 high（目前）"
        );
        records.push(json!({"type":"assistant","timestamp":iso(5),"effort":"low"}));
        assert_eq!(
            session_effort(&records).unwrap().level.as_deref(),
            Some("low")
        );
        records.extend([
            user(6, "<command-name>/model</command-name>"),
            user(7, "<local-command-stdout>Model set to sonnet"),
        ]);
        let e = session_effort(&records).unwrap();
        assert!(e.level.is_none() && e.source.contains("切換前是 `low`"));
        assert_eq!(
            output("Effort level: auto (currently xhigh)"),
            Some("xhigh")
        );
        assert_eq!(output("set to 'medium' instead"), Some("medium"));
        assert_eq!(output("Current effort level: high"), Some("high"));
        assert_eq!(output("Effort level set to auto"), Some("auto"));
        assert!(callback("effort:auto").unwrap().is_err());
        assert_eq!(callback("effort:max").unwrap().unwrap(), "/effort max");
    }

    #[test]
    fn a88_matching_model_settings_precede_top_level_and_other_tmux_switches_are_ignored() {
        struct Evidence;
        impl EffortEvidence for Evidence {
            fn last_switch(&self) -> Option<Value> {
                Some(json!({"tmux":"other","ts":9,"value":"opus"}))
            }
            fn settings(&self) -> Option<(Value, Vec<String>)> {
                Some((
                    json!({"model":"sonnet-20261226[1m]","effortLevel":"low","modelSettings":{"sonnet":{"effortLevel":"max"}}}),
                    vec!["sonnet".into()],
                ))
            }
        }
        let e = effort_evidence(&Evidence, "a").unwrap();
        assert_eq!(e.level.as_deref(), Some("max"));
        assert_eq!(
            effort_menu(Some(&e), None).1[4][0]["text"],
            "✅ 🏔️ max（目前）"
        );
        assert!(effort_evidence(&(), "a").is_none());
    }
}
