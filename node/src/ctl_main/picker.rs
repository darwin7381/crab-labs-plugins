//! A36–A38. The model picker reports the registered process. Effort uses
//! the CLI and legacy switch evidence when the session has no effort level.
use super::{
    document::Json,
    lines::MIB,
    model::Selection,
    observe::{answer, Observed, Source},
    *,
};
use std::fs;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Button {
    pub text: String,
    pub callback_data: String,
}
#[derive(Debug, Clone)]
pub struct Menu {
    pub text: String,
    pub keyboard: Vec<Vec<Button>>,
}
fn button(label: &str, callback_data: String, marked: bool) -> Vec<Button> {
    vec![Button {
        text: if marked {
            format!("✅ {label}（目前）")
        } else {
            label.into()
        },
        callback_data,
    }]
}

fn taipei(at: i64, now: i64) -> String {
    let local = |ms: i64| crate::onsen::iso(ms + 8 * 3600 * 1000);
    let day = local(at);
    let time = &day[11..16];
    if day[..10] == local(now)[..10] {
        time.into()
    } else {
        format!("{} {time}", &day[5..10])
    }
}
fn bare(s: &str) -> String {
    let id = s.trim().to_lowercase();
    id.strip_suffix("[1m]").unwrap_or(&id).into()
}
pub struct Status {
    pub observed: Option<Observed>,
    pub desired: Option<String>,
    pub children: Vec<String>,
}
impl Status {
    fn lines(&self, now: i64) -> String {
        let Some(m) = &self.observed else {
            return "目前模型：讀不到（主對話沒有登記，或它還沒有回過話）\n".into();
        };
        let how = match m.source {
            Source::Reply => format!("最近一則回話用的，{}", taipei(m.answered.unwrap_or(m.at), now)),
            Source::Command => format!("{} 換的，之後還沒有新的回話", taipei(m.at, now)),
            Source::Launch => format!("{} 啟動時指定的，之後還沒有回話", taipei(m.at, now)),
        };
        let mut out = format!("目前模型：`{}`（{how}）\n", m.id);
        let seen = Selection {
            id: bare(&m.id),
            default: m.default,
        };
        if let Some(id) = self.desired.as_ref().filter(|s| !s.is_empty() && !seen.matches(&bare(s))) {
            out.push_str(&format!(
                "⚠️ 設定檔記的是 `{id}`，跟實際在跑的不一樣；下次重開會用設定檔的。\n"
            ));
        }
        out
    }
    fn menu(&self, settings: &Settings, now: i64) -> Menu {
        let keyboard = choices(settings.choices.as_deref())
            .into_iter()
            .map(|(l, id)| {
                button(
                    l,
                    format!("model:{id}"),
                    self.observed.as_ref().is_some_and(|o| o.selection().matches(id)),
                )
            })
            .collect();
        let scope = if settings.session_scope {
            "這次選擇只套用於主對話。"
        } else {
            "⚠️ claude 的 /model 會把選擇存成「全域預設」— 這台機器所有 agent 下次重啟都會用它（有 --model pin 的除外）。"
        };
        let text = format!("🎛️ 點一個模型切換（或手動 `/model <id>`）：\n{}{scope}", self.lines(now));
        Menu { text, keyboard }
    }
}
fn choices(raw: Option<&str>) -> Vec<(&str, &str)> {
    let custom: Vec<_> = raw
        .unwrap_or("")
        .split('|')
        .filter_map(|p| p.split_once('='))
        .map(|(l, v)| (l.trim(), v.trim()))
        .filter(|(l, v)| !l.is_empty() && !v.is_empty())
        .collect();
    if !custom.is_empty() {
        return custom;
    }
    vec![
        ("✨ Fable 5.2", "claude-fable-5-2"),
        ("🏺 Opus 5.6", "claude-opus-5-6"),
        ("🎼 Sonnet 5.6", "claude-sonnet-5-6"),
        ("🏺 Opus 5.5", "claude-opus-5-5"),
        ("🎼 Sonnet 5.5", "claude-sonnet-5-5"),
        ("⚡ Haiku 5.5", "claude-haiku-5-5"),
        ("↩️ Default（回 TUI 預設）", "default"),
    ]
}
impl Controller {
    pub async fn status(&self) -> Status {
        let main = self.io().main();
        let observed = self.observed(true, 64 * MIB).await;
        let desired = self.trans(|t| t.desired()).await;
        let children = if let Lookup::Found(m) = main {
            let since = self.io().started(m.pid).await;
            let svc = self.services.clone();
            let own = self.settings.own_projects.clone();
            tokio::task::spawn_blocking(move || {
                let Some(dir) = m.transcript.parent() else { return vec![] };
                svc.children(dir, &m.sid, dir == own)
                    .into_iter()
                    .filter_map(|(id, last)| {
                        if let Some(at) = since {
                            let date = last.filter(|s| !s.is_empty() && s.is_ascii())?;
                            if crate::render::parse_iso(&date).is_some_and(|n| n < at) {
                                return None;
                            }
                        }
                        let path = dir.join(&m.sid).join("subagents").join(format!("agent-{id}.jsonl"));
                        Some(answer(&path, false, 8 * MIB)?.id)
                    })
                    .collect()
            })
            .await
            .unwrap_or_default()
        } else {
            vec![]
        };
        Status {
            observed,
            desired,
            children,
        }
    }
    pub async fn model_menu(&self) -> Menu {
        self.status().await.menu(&self.settings, self.io().now())
    }
    pub async fn effort_menu(&self) -> Menu {
        let s = self.settings.clone();
        let dir = transcript_dir(&s).await;
        let svc = self.services.clone();
        let hit = tokio::task::spawn_blocking(move || effort(&s, &*svc, dir.as_deref()))
            .await
            .unwrap_or_default();
        effort_menu(hit, self.settings.session_scope)
    }
}
const WINDOWS: [(usize, usize); 4] = [(80, 1 << 20), (320, 4 << 20), (1280, 16 << 20), (5120, 64 << 20)];
const REPLY: &str = "本 session 最近回覆實際使用";
fn switch(s: &Settings) -> Option<(String, f64)> {
    if s.tmux.is_empty() {
        return None;
    }
    let path = s
        .state_dir
        .as_ref()
        .filter(|d| !d.as_os_str().is_empty())
        .map(|d| d.join("last-model-switch.json"))
        .unwrap_or_else(|| PathBuf::from(format!("/tmp/channel-bot-last-model-switch-{}.json", s.tmux)));
    let j: Value = serde_json::from_str(&fs::read_to_string(path).ok()?).ok()?;
    let id = j["value"].as_str()?;
    (j["tmux"] == s.tmux && id != "default").then_some((id.into(), j["ts"].as_f64()?))
}
fn current_model(s: &Settings, svc: &dyn Services) -> Option<(String, &'static str)> {
    let mut best = switch(s).map(|(id, ts)| (id, "剛切換（TUI 已確認）", ts));
    if let Some(dir) = s.projects.as_ref() {
        if let Some(sid) = svc.current_cli(dir) {
            let path = dir.join(format!("{sid}.jsonl"));
            'outer: for (lines, bytes) in WINDOWS {
                for r in svc.tail(&path, lines, bytes).iter().rev() {
                    if r["type"] != "assistant" {
                        continue;
                    }
                    if let Some(id) = r["message"]["model"].as_str().filter(|s| !s.is_empty()) {
                        let ts = timestamp(r).unwrap_or(0) as f64;
                        if best.as_ref().is_none_or(|v| ts > v.2) {
                            best = Some((id.into(), REPLY, ts));
                        }
                        break 'outer;
                    }
                }
            }
        }
    }
    best.map(|(id, source, _)| (id, source)).or_else(|| {
        scope::home_model(&s.home_settings()).map(|id| (id, "全域預設（查無本 session 實跑紀錄，重啟後才保證生效）"))
    })
}

async fn transcript_dir(s: &Settings) -> Option<PathBuf> {
    if let Some(dir) = s.projects.as_ref().filter(|p| p.exists()) {
        return Some(dir.clone());
    }
    if s.tmux.is_empty() {
        return None;
    }
    let (code, out, _) = crate::commands::exec(
        &[
            "tmux",
            "display-message",
            "-p",
            "-t",
            &format!("={}:", s.tmux),
            "#{pane_current_path}",
        ],
        Duration::from_secs(5),
    )
    .await;
    let cwd = out.trim();
    if code != 0 || cwd.is_empty() {
        return None;
    }
    let dir = s.home.join(".claude/projects").join(cwd.replace(['/', '.'], "-"));
    dir.exists().then_some(dir)
}
fn newest(dir: &Path) -> Option<PathBuf> {
    let mut best = None;
    let mut time = None;
    for f in fs::read_dir(dir).ok()?.flatten() {
        if !f.file_name().to_string_lossy().ends_with(".jsonl") {
            continue;
        }
        let Ok(mtime) = fs::metadata(f.path()).and_then(|s| s.modified()) else {
            continue;
        };
        if time.is_none_or(|t| mtime > t) {
            best = Some(f.path());
            time = Some(mtime);
        }
    }
    best
}

fn effort_output(s: &str) -> Option<&str> {
    for (prefix, suffix) in [
        ("Set effort level to ", ""),
        ("set to '", "' instead"),
        ("Current effort level: ", ""),
        ("Effort level: auto (currently ", ""),
    ] {
        for (i, _) in s.match_indices(prefix) {
            let rest = &s[i + prefix.len()..];
            let n = rest.bytes().take_while(|&b| word(b)).count();
            if n > 0 && rest[n..].starts_with(suffix) {
                return Some(&rest[..n]);
            }
        }
    }
    let auto = "Effort level: auto";
    (s.contains("Effort level set to auto")
        || s.match_indices(auto)
            .any(|(i, _)| !s.as_bytes().get(i + auto.len()).is_some_and(|b| word(*b))))
    .then_some("auto")
}
#[derive(Debug)]
struct Effort {
    level: Option<String>,
    source: String,
}
fn session_effort(rows: &[Value]) -> Option<Effort> {
    let mut best: Option<(String, &str, i64)> = None;
    let mut switched = -1;
    let mut pending = None;
    for r in rows {
        if truthy(&r["isSidechain"]) {
            continue;
        }
        let ts = timestamp(r).unwrap_or(0);
        let newer = best.as_ref().is_none_or(|(_, _, at)| ts >= *at);
        if r["type"] == "assistant" {
            if let Some(level) = r["effort"]
                .as_str()
                .filter(|s| !s.is_empty() && newer && !truthy(&r["isApiErrorMessage"]))
            {
                best = Some((level.into(), REPLY, ts));
            }
            continue;
        }
        if r["type"] != "user" {
            continue;
        }
        let v = &r["message"]["content"];
        let text = if let Some(rows) = v.as_array() {
            rows.iter()
                .map(|b| b["text"].as_str().unwrap_or(""))
                .collect::<Vec<_>>()
                .join("\n")
        } else {
            v.as_str().unwrap_or("").into()
        };
        if text.contains("<command-name>/effort</command-name>") {
            pending = Some(true);
            continue;
        }
        if text.contains("<command-name>/model</command-name>") {
            pending = Some(false);
            continue;
        }
        if !text.contains("<local-command-stdout>") {
            continue;
        }
        match pending.take() {
            Some(true) => {
                if let Some(level) = effort_output(&text).filter(|_| newer) {
                    best = Some((level.into(), "本 session 的 /effort", ts));
                }
            }
            Some(false) if text.contains("Set model to ") || text.contains("Model set to ") => switched = switched.max(ts),
            _ => {}
        }
    }
    let (level, source, ts) = best?;
    if switched > ts {
        return Some(Effort {
            level: None,
            source: format!("/model 切換後還沒有回覆，無法確認（切換前是 `{level}`）"),
        });
    }
    Some(Effort {
        level: Some(level),
        source: source.into(),
    })
}
fn canonical(id: &str) -> String {
    let key = scope::normalize(id);
    key.rsplit_once('-')
        .filter(|(_, s)| s.len() == 8 && digits(s))
        .map(|(name, _)| name.into())
        .unwrap_or(key)
}
fn settings_effort(doc: &Json, id: Option<&str>) -> Option<(String, String)> {
    let level = |j: &Json| j.get("effortLevel")?.as_str().filter(|s| !s.is_empty()).map(str::to_owned);
    if let Some((id, map)) = id
        .filter(|s| !s.is_empty())
        .zip(doc.get("modelSettings").filter(|m| m.is_object()))
    {
        let key = if map.get(id).is_some() {
            Some(id.into())
        } else {
            map.keys().into_iter().find(|k| canonical(k) == canonical(id))
        };
        if let Some(k) = key {
            if let Some(v) = map.get(&k).and_then(level) {
                return Some((v, format!("modelSettings.{k}.effortLevel")));
            }
        }
    }
    Some((level(doc)?, "effortLevel".into()))
}
fn effort(s: &Settings, svc: &dyn Services, dir: Option<&Path>) -> Option<Effort> {
    if let Some(path) = dir.and_then(newest) {
        for (lines, bytes) in WINDOWS {
            if let Some(hit) = session_effort(&svc.tail(&path, lines, bytes)) {
                return Some(hit);
            }
        }
    }
    let id = current_model(s, svc).map(|v| v.0);
    let (level, key) = settings_effort(&Json::load(&s.home_settings()).ok()?, id.as_deref())?;
    Some(Effort {
        level: Some(level),
        source: format!(
            "本 session 還沒有 effort 紀錄；settings.json {key} 給 `{}` 的值",
            id.as_deref().unwrap_or("?")
        ),
    })
}

fn effort_menu(hit: Option<Effort>, session: bool) -> Menu {
    let labels = [
        ("🐢 low", "low"),
        ("⚖️ medium", "medium"),
        ("🚀 high", "high"),
        ("🔥 xhigh", "xhigh"),
        ("🏔️ max", "max"),
    ];
    let keyboard = labels
        .into_iter()
        .map(|(label, v)| {
            button(
                label,
                format!("effort:{v}"),
                hit.as_ref().and_then(|h| h.level.as_deref()) == Some(v),
            )
        })
        .collect();
    let line = match hit {
        Some(Effort {
            level: Some(level),
            source,
        }) => format!("目前 effort：`{level}`（{source}）\n"),
        Some(h) => format!("目前 effort：無法判定 — {}\n", h.source),
        None => "目前 effort：無法判定（本 session 沒有 effort 紀錄，settings.json 也沒有對應設定）\n".into(),
    };
    let note = if session {
        "🔒 scope=session：只改這個 TUI；claude 寫進全域 settings.json 的 effort 會被還原，其他 agent 不受影響。"
    } else {
        "⚠️ CHANNEL_BOT_MODEL_SCOPE=global：claude 的 /effort 會存進全域 settings.json（modelSettings.<model>.effortLevel），同一台機器跑同一模型的 agent 都會吃到。"
    };
    Menu {
        text: format!("🎚️ 點一個 effort 等級切換（或手動 `/effort <value>`）：\n{line}{note}"),
        keyboard,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ctl_main::tests::{Local, Temp};
    use serde_json::json;
    #[test]
    fn model_menu_uses_observed_reply_time_aliases_and_no_child_lines() {
        let t = Temp::new();
        let mut s = t.settings();
        let now = crate::render::parse_iso("2026-12-26T02:15:00Z").unwrap();
        let mut status = Status {
            observed: Some(Observed {
                id: "claude-opus-5-6".into(),
                default: false,
                at: now - 500000,
                answered: Some(now),
                source: Source::Reply,
            }),
            desired: Some("haiku".into()),
            children: vec!["child".into()],
        };
        let m = status.menu(&s, now);
        assert_eq!(m.keyboard.len(), 7);
        assert_eq!(m.keyboard[1][0].text, "✅ 🏺 Opus 5.6（目前）");
        assert!(m.text.contains("10:15") && m.text.contains("設定檔記的是 `haiku`") && !m.text.contains("child"));
        s.choices = Some("A=opus|broken| B =haiku".into());
        status.desired = Some("opus[1m]".into());
        let m = status.menu(&s, now + 86400000);
        assert_eq!(m.keyboard.len(), 2);
        assert_eq!(m.keyboard[0][0].text, "✅ A（目前）");
        assert_eq!(m.keyboard[1][0].text, "B");
        assert!(m.text.contains("12-26 10:15") && !m.text.contains("⚠️"));
    }
    #[test]
    fn effort_model_prefers_recent_matching_switch_then_cli_then_home() {
        let t = Temp::new();
        let mut s = t.settings();
        s.tmux = "adam".into();
        s.state_dir = Some(t.0.clone());
        let conf = t.0.join("last-model-switch.json");
        let file = t.0.join("a.jsonl");
        let write = |tmux: &str, v: &str| fs::write(&conf, json!({"tmux":tmux,"value":v,"ts":5000}).to_string()).unwrap();
        fs::write(&file,json!({"type":"assistant","isApiErrorMessage":true,"message":{"model":"haiku"},"timestamp":crate::onsen::iso(4000)}).to_string()).unwrap();
        write("adam", "opus");
        assert_eq!(current_model(&s, &Local).unwrap().0, "opus");
        write("bob", "opus");
        assert_eq!(current_model(&s, &Local).unwrap().0, "haiku");
        write("adam", "default");
        assert_eq!(current_model(&s, &Local).unwrap().0, "haiku");
        fs::write(&file, "").unwrap();
        fs::create_dir(t.0.join(".claude")).unwrap();
        fs::write(s.home_settings(), r#"{"model":"sonnet"}"#).unwrap();
        assert_eq!(current_model(&s, &Local).unwrap().0, "sonnet");
    }
    #[test]
    fn auto_and_model_switch_uncertainty() {
        let user =
            |body: &str, at| json!({"type":"user","timestamp":crate::onsen::iso(at),"message":{"content":[{"text":body}]}});
        let mut v = vec![
            user("<command-name>/effort</command-name>", 1),
            user("<local-command-stdout>Effort level: auto (currently high)", 2),
            user("<command-name>/model</command-name>", 3),
            user("<local-command-stdout>Kept model as opus", 4),
        ];
        let menu = effort_menu(session_effort(&v), true);
        assert_eq!(menu.keyboard[2][0].text, "✅ 🚀 high（目前）");
        v[3] = user("<local-command-stdout>Set model to opus", 4);
        let menu = effort_menu(session_effort(&v), true);
        assert!(menu.text.contains("切換前是 `high`") && menu.keyboard.iter().all(|r| !r[0].text.contains('✅')));
        assert_eq!(effort_output("Effort level: auto"), Some("auto"));
        assert_eq!(effort_output("set to 'low' instead"), Some("low"));
    }
    #[test]
    fn effort_settings_exact_then_first_canonical_skips_errors() {
        let t = Temp::new();
        let s = t.settings();
        fs::create_dir(t.0.join(".claude")).unwrap();
        fs::write(
            s.home_settings(),
            r#"{"modelSettings":{"opus-20261211":{"effortLevel":"medium"},"OPUS":{"effortLevel":"high"}}}"#,
        )
        .unwrap();
        fs::write(
            t.0.join("a.jsonl"),
            format!(
                "{}\n{}\n",
                json!({"type":"assistant","isSidechain":true,"effort":"max"}),
                json!({"type":"assistant","isApiErrorMessage":true,"effort":"low","message":{"model":"opus[1m]"}})
            ),
        )
        .unwrap();
        let menu = effort_menu(effort(&s, &Local, Some(&t.0)), true);
        assert!(menu.text.contains("modelSettings.opus-20261211.effortLevel"));
        assert_eq!(menu.keyboard[1][0].text, "✅ ⚖️ medium（目前）");
        let j = Json::load(&s.home_settings()).unwrap();
        assert_eq!(settings_effort(&j, Some("OPUS")).unwrap().0, "high");
    }
}
