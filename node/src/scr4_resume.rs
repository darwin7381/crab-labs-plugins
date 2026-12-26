//! A83–84. Project c2's session records onto the connector keyboard and
//! resolve an answer against a *new* listing. No tmux, offer or journal IO.
#![allow(dead_code)]

use crate::{onsen::iso, scr4_commands::slice};
use serde_json::{json, Value};

#[derive(Clone, Debug)]
pub(crate) struct Session {
    pub id: String,
    pub mtime_ms: i64,
    pub first: Option<String>,
    pub last: Vec<String>,
}

fn question(rec: &Value, first: bool) -> Option<String> {
    let field = |k: &str| {
        if rec[k].is_null() {
            &rec["message"][k]
        } else {
            &rec[k]
        }
    };
    if field("role") != "user" {
        return None;
    }
    let body = field("content");
    let raw = if let Some(v) = body.as_str() {
        v.into()
    } else {
        body.as_array()?
            .iter()
            .filter_map(|c| {
                c.as_str().or_else(|| {
                    if c["type"] == "text" {
                        c["text"].as_str()
                    } else {
                        None
                    }
                })
            })
            .take(if first { 1 } else { usize::MAX })
            .collect::<Vec<_>>()
            .join(" ")
    };
    let mut text = raw.trim();
    if text.is_empty() || first && text.starts_with("<system") {
        return None;
    }
    if let Some(tag) = text.strip_prefix("<channel") {
        if !tag.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_') {
            if let Some((_, inner)) = tag.split_once('>') {
                if let Some(inner) = inner.strip_suffix("</channel>") {
                    text = inner.trim();
                }
            }
        }
    }
    if !first
        && ([
            "<system",
            "<command-",
            "<local-command-",
            "Caveat: The messages below",
            "Continue from where you left off",
        ]
        .iter()
        .any(|s| text.starts_with(s))
            || text.contains("<user-prompt-submit-hook"))
    {
        return None;
    }
    let collapse = |s: &str| {
        let mut ws = false;
        s.chars()
            .filter_map(|c| {
                if c.is_whitespace() {
                    let old = ws;
                    ws = true;
                    (!old).then_some(' ')
                } else {
                    ws = false;
                    Some(c)
                }
            })
            .collect::<String>()
    };
    Some(if first {
        collapse(&slice(text, 100))
    } else {
        slice(&collapse(text), 120)
    })
}

impl Session {
    /// The head and chronological tail come from the project reader. Only
    /// interactive sessions are eligible, even if a newer SDK file exists.
    pub fn preview(id: String, mtime_ms: i64, head: &str, tail: &[Value]) -> Option<Self> {
        let mut entry = None;
        let mut first = None;
        for line in slice(head, 32 * 1024)
            .split('\n')
            .filter(|s| s.starts_with('{'))
        {
            let Ok(row) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            if entry.is_none() {
                entry = row["entrypoint"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(String::from);
            }
            if first.as_ref().is_none_or(String::is_empty) {
                first = question(&row, true);
            }
            if entry.is_some() && first.as_ref().is_some_and(|s| !s.is_empty()) {
                break;
            }
        }
        if entry.as_deref() != Some("cli") {
            return None;
        }
        let mut last = tail
            .iter()
            .rev()
            .take(200)
            .filter_map(|r| question(r, false))
            .take(2)
            .collect::<Vec<_>>();
        last.reverse();
        Some(Self {
            id,
            mtime_ms,
            first,
            last,
        })
    }
    fn title(&self, n: usize) -> String {
        slice(self.first.as_deref().unwrap_or("(no preview)"), n)
    }
}

/// c2 supplies the project reader and the per-agent chain store. None
/// means no projects directory was configured, Some([]) means no CLI rows.
pub(crate) trait Sessions {
    fn list(&self, _limit: usize) -> Option<Vec<Session>> {
        None
    }
    fn chain(&self) -> Vec<String> {
        vec![]
    }
}
impl Sessions for () {}

fn recent(source: &impl Sessions, limit: usize) -> Option<Vec<Session>> {
    let mut sessions = source.list(limit)?;
    sessions.sort_by_key(|s| std::cmp::Reverse(s.mtime_ms));
    sessions.truncate(limit);
    Some(sessions)
}

/// A41 receives all keyboard rows and applies its ten-option Action limit.
pub(crate) fn menu(source: &impl Sessions) -> Result<(String, Vec<Value>), &'static str> {
    let list = recent(source, 15)
        .ok_or("CHANNEL_BOT_PROJECTS_DIR env var not set — cannot list claude sessions.")?;
    let Some(first) = list.first() else {
        return Err("no claude TUI sessions in project dir (entrypoint=cli).");
    };
    let current = recent(source, 1)
        .and_then(|v| v.into_iter().next())
        .map(|s| s.id);
    let matches = |s: &Session| current.as_ref() == Some(&s.id);
    let cur = list.iter().find(|s| matches(s)).unwrap_or(first);
    let mut lines = vec![
        format!("📍 *current session*  `{}`", cur.id),
        format!("   started: {}", cur.title(90)),
    ];
    if !cur.last.is_empty() {
        lines.push("   last user questions:".into());
        lines.extend(cur.last.iter().map(|q| format!("     • {q}")));
    }
    let chain = source.chain();
    if chain.len() > 1 && chain.last() == current.as_ref() {
        lines.push(format!(
            "   walk-back chain depth: {} (next /resume_previous → step {})",
            chain.len(),
            chain.len() + 1
        ));
    }
    lines.extend([
        String::new(),
        format!(
            "claude TUI sessions ({}, newest first — matches /resume picker):",
            list.len()
        ),
        String::new(),
    ]);
    let mut rows = vec![];
    for (i, s) in list.iter().enumerate() {
        let (tag, mark) = if matches(s) {
            ("  ← current", "📍")
        } else {
            ("", "↩️")
        };
        let time = iso(s.mtime_ms);
        lines.push(format!("{}. {}  {}{tag}", i + 1, &time[..16], s.title(60)));
        lines.push(format!("   `{}`", s.id));
        lines.extend(s.last.iter().map(|m| format!("   ↳ {m}")));
        rows.push(
            json!([{"text":format!("{mark} #{} {} {}",i+1,time[5..16].replace('T'," "),s.title(40)),
            "callback_data":format!("resume:{}",slice(&s.id,8))}]),
        );
    }
    lines.extend([
        String::new(),
        "👇 Tap a button to resume that session (UUID passed directly, no off-by-one risk).".into(),
        "Or use `/resume <number>`, `/resume <session-id>`, `/resume_previous`.".into(),
    ]);
    Ok((lines.join("\n"), rows))
}

#[derive(Debug)]
pub(crate) struct Pick {
    pub target: Session,
    index: usize,
    walk: Option<Value>,
}

pub(crate) fn callback(data: &str) -> Option<Result<String, &'static str>> {
    let suffix = data.strip_prefix("resume:")?.trim();
    Some(if suffix.is_empty() {
        Err("❌ empty UUID prefix in callback data")
    } else {
        Ok(format!("/resume {suffix}"))
    })
}

impl Pick {
    /// None is a walk-back. Dispatch bare /resume to the main TUI.
    pub fn resolve(source: &impl Sessions, args: Option<&str>, now: i64) -> Result<Self, String> {
        let list = recent(source, 50)
            .ok_or("CHANNEL_BOT_PROJECTS_DIR env var not set — cannot resume.")?;
        if list.is_empty() {
            return Err("no claude TUI sessions found.".into());
        }
        if list.len() < 2 {
            return Err(if args.is_some() {
                "only one session exists — nothing to switch to."
            } else {
                "only one session exists — nothing to walk back to."
            }
            .into());
        }
        let Some(arg) = args else {
            let mut chain = source.chain();
            if chain.last() != Some(&list[0].id) {
                chain = vec![list[0].id.clone()];
            }
            let Some((index, s)) = list
                .iter()
                .enumerate()
                .find(|(_, s)| !chain.contains(&s.id))
            else {
                return Err(format!("walked back through all {} session(s) — no older history. use `/resume_list` to jump anywhere.",chain.len()));
            };
            chain.push(s.id.clone());
            return Ok(Self {
                target: s.clone(),
                index,
                walk: Some(json!({"ids":chain,"ts":now})),
            });
        };
        let index = if (1..=2).contains(&arg.len()) && arg.bytes().all(|c| c.is_ascii_digit()) {
            arg.parse::<usize>()
                .ok()
                .and_then(|i| i.checked_sub(1))
                .filter(|&i| i < list.len())
                .ok_or_else(|| {
                    format!(
                        "number out of range (1-{}); use `/resume_list` to see ids.",
                        list.len()
                    )
                })?
        } else if arg.len() >= 8 && arg.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-') {
            let prefix = arg.to_ascii_lowercase();
            let matches = list
                .iter()
                .enumerate()
                .filter(|(_, s)| s.id.starts_with(&prefix))
                .map(|(i, _)| i)
                .collect::<Vec<_>>();
            match matches.as_slice() {
                [] => {
                    return Err(format!(
                        "no session matched prefix `{arg}` — see `/resume_list`"
                    ))
                }
                [i] => *i,
                _ => {
                    return Err(format!(
                        "prefix `{arg}` ambiguous (matched {}); use more chars or numeric index.",
                        matches.len()
                    ))
                }
            }
        } else {
            return Err(format!("unrecognized session ref `{arg}` — use number from /resume_list or a session-id prefix."));
        };
        if index == 0 {
            return Err("that is already the current session — nothing to do.".into());
        }
        Ok(Self {
            target: list[index].clone(),
            index,
            walk: None,
        })
    }

    /// Only hand the caller a chain to save on success (including an
    /// unregistered main, where the original switch returns null).
    pub fn finish(
        self,
        ok: Option<bool>,
        current: Option<&str>,
        now: i64,
    ) -> (String, Option<Value>) {
        let target = slice(&self.target.id, 8);
        if ok == Some(false) {
            let seen = current
                .filter(|s| !s.is_empty())
                .map(|s| format!("`{}`", slice(s, 8)))
                .unwrap_or_else(|| "（還沒登記）".into());
            return (format!("⚠️ 沒切成 `{target}`：主線現在是 {seen}。其他都沒動；用 /resume_list 再選一次。"),None);
        }
        let (header, footer, chain) = if let Some(chain) = self.walk {
            let depth = chain["ids"].as_array().unwrap().len();
            (
                format!("↩️ walk-back step {}", depth - 1),
                format!("_(chain depth {depth}; `/resume_previous` again to go further back)_"),
                chain,
            )
        } else {
            (
                format!("↩️ inline-switched to session #{}", self.index + 1),
                "_(same TUI process — chain reset)_".to_owned(),
                json!({"ids":[self.target.id],"ts":now}),
            )
        };
        let mut lines = vec![
            format!("{header} → `{target}…`"),
            format!("started: {}", self.target.title(100)),
        ];
        if !self.target.last.is_empty() {
            lines.extend([String::new(), "last user questions:".into()]);
            lines.extend(self.target.last.iter().map(|q| format!("  • {q}")));
        }
        lines.extend([String::new(), footer]);
        (lines.join("\n"), Some(chain))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Project(Vec<Session>, Vec<String>);
    impl Sessions for Project {
        fn list(&self, _: usize) -> Option<Vec<Session>> {
            Some(self.0.clone())
        }
        fn chain(&self) -> Vec<String> {
            self.1.clone()
        }
    }
    fn session(n: i64) -> Session {
        let head = json!({"entrypoint":if n>16 {"sdk"} else {"cli"},"message":{"role":"user","content":["<channel a='x'> hello    world </channel>","extra"]}});
        Session::preview(
            format!("{n:08}-abc"),
            n,
            &head.to_string(),
            &[
                json!({"role":"user","content":"a"}),
                json!({"role":"user","content":["b",{"type":"text","text":"c"}]}),
                json!({"role":"user","content":"<channel>d</channel>"}),
                json!({"role":"user","content":"<command-x>"}),
                json!({"role":"assistant","content":"reply"}),
            ],
        )
        .unwrap()
    }

    #[test]
    fn a83_cli_only_latest_fifteen_current_depth_and_newest_two_questions() {
        let mut rows = (1..=16).map(session).collect::<Vec<_>>();
        rows.extend(Session::preview(
            "sdk".into(),
            17,
            r#"{"entrypoint":"sdk"}"#,
            &[],
        ));
        let mut project = Project(rows, vec!["a".into(), session(16).id]);
        let (text, keyboard) = menu(&project).unwrap();
        assert_eq!(keyboard.len(), 15);
        assert_eq!(keyboard[0][0]["callback_data"], "resume:00000016");
        assert_eq!(keyboard[14][0]["callback_data"], "resume:00000002");
        assert!(
            text.contains("started: hello world\n   last user questions:\n     • b c\n     • d")
        );
        assert!(text.contains("walk-back chain depth: 2 (next /resume_previous → step 3)"));
        assert!(!text.contains("sdk"));
        project.0[0].mtime_ms = 18;
        assert!(!menu(&project).unwrap().0.contains("chain depth"));
        assert_ne!(
            menu(&()).unwrap_err(),
            menu(&Project(vec![], vec![])).unwrap_err()
        );
    }

    #[test]
    fn a84_numeric_prefix_re_resolves_and_ambiguity_never_returns_a_target() {
        let mut project = Project(vec![session(1), session(2)], vec![]);
        let data = menu(&project).unwrap().1[1][0]["callback_data"]
            .as_str()
            .unwrap()
            .to_string();
        let cmd = callback(&data).unwrap().unwrap();
        assert_eq!(cmd, "/resume 00000001");
        assert_eq!(
            Pick::resolve(&project, Some(&cmd[8..]), 0)
                .unwrap()
                .target
                .id,
            session(1).id
        );
        for row in &mut project.0 {
            row.id = format!("deadbeef-{}", row.id);
        }
        assert_eq!(
            Pick::resolve(&project, Some("DEADBEEF"), 0).unwrap_err(),
            "prefix `DEADBEEF` ambiguous (matched 2); use more chars or numeric index."
        );
        assert!(callback("resume: ").unwrap().is_err());
    }

    #[test]
    fn a84_only_verified_or_uncheckable_switches_change_the_chain() {
        let project = Project(
            vec![session(1), session(2), session(3)],
            vec!["a".into(), session(3).id],
        );
        let (failure, unchanged) = Pick::resolve(&project, Some("2"), 0).unwrap().finish(
            Some(false),
            Some(&session(3).id),
            1,
        );
        assert!(failure.contains("沒切成 `00000002`"));
        assert_eq!(unchanged, None);
        let (_, chain) = Pick::resolve(&project, Some("2"), 0)
            .unwrap()
            .finish(Some(true), None, 1);
        assert_eq!(chain, Some(json!({"ids":[session(2).id],"ts":1})));
        let (_, chain) = Pick::resolve(&project, None, 0)
            .unwrap()
            .finish(None, None, 1);
        assert_eq!(
            chain,
            Some(json!({"ids":["a",session(3).id,session(2).id],"ts":0}))
        );
    }
}
