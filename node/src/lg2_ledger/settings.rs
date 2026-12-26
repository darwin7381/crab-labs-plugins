//! Lane settings and the memory write exception used by the file guard.
use super::*;
use std::{
    fs::{self, OpenOptions, Permissions},
    io::{self, Write},
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
};
pub fn atomic(path: &Path, value: &V, mode: u32) -> io::Result<()> {
    let temp = path.with_file_name(format!(".{}.tmp", crate::onsen::uuid()));
    let mut f = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(mode)
        .open(&temp)?;
    let result = (|| {
        f.set_permissions(Permissions::from_mode(mode))?;
        f.write_all(value.to_string().as_bytes())?;
        drop(f);
        fs::rename(&temp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}
pub fn user_env(user: &V) -> V {
    let mut out = json!({});
    for (k, v) in user["env"].as_object().into_iter().flatten() {
        if v.is_string() {
            out[k] = v.clone()
        }
    }
    out
}
pub fn write_settings(
    dir: &Path,
    plugin: &Path,
    python: Option<&str>,
    user: &V,
    guards: &str,
    skip: &str,
) -> io::Result<PathBuf> {
    let hook = |file: &str, timeout: i32| json!({"type":"command","command":format!("{} {}",python.unwrap_or("/usr/bin/python3"),plugin.join("lanes-hooks").join(file).display()),"timeout":timeout});
    let mut settings = json!({"autoMemoryEnabled":false,"hooks":{
        "Stop":[{"matcher":"","hooks":[hook("lane-stop-hook.py",20)]}],
        "PreToolUse":[{"matcher":"Write|Edit|MultiEdit|NotebookEdit|Bash","hooks":[hook("lane-guard-hook.py",10)]},{"matcher":"Agent|Task","hooks":[hook("lane-agent-hook.py",10)]}],
        "PostToolUse":[{"matcher":"Write|Edit|MultiEdit","hooks":[hook("memory-commit-hook.py",20)]},{"matcher":"","hooks":[hook("lane-steer-hook.py",10)]}]
    }});
    fn names(a: &str) -> Vec<&str> {
        a.split(',')
            .map(str::trim)
            .filter(|n| !n.is_empty())
            .collect()
    }
    if guards.trim() != "none" {
        let names = names(guards);
        let mut found = HashSet::new();
        let mut exclude = vec![
            "check_tg_reply.py",
            "check_scheduled_receipt.py",
            "reanchor_hook.py",
        ];
        exclude.extend(skip.split(',').map(str::trim).filter(|n| !n.is_empty()));
        for (ev, groups) in user["hooks"].as_object().into_iter().flatten() {
            for group in list(groups) {
                let mut hooks = vec![];
                for h in list(&group["hooks"])
                    .iter()
                    .filter(|h| h["type"] == "command")
                {
                    let words: Vec<_> = s(&h["command"])
                        .split(|c: char| c.is_whitespace() || c == '/')
                        .collect();
                    if names.is_empty() {
                        if !matches!(
                            ev.as_str(),
                            "SessionStart" | "UserPromptSubmit" | "PreToolUse" | "PostToolUse"
                        ) || exclude.iter().any(|n| words.contains(n))
                        {
                            continue;
                        }
                    } else if let Some(n) = names.iter().find(|n| words.contains(n)) {
                        found.insert(*n);
                    } else {
                        continue;
                    }
                    let mut row = json!({"type":"command","command":h["command"]});
                    if truth(&h["timeout"]) {
                        row["timeout"] = h["timeout"].clone()
                    }
                    hooks.push(row)
                }
                if !hooks.is_empty() {
                    push(
                        &mut settings["hooks"][ev],
                        json!({"matcher":group["matcher"].as_str().unwrap_or(""),"hooks":hooks}),
                    )
                }
            }
        }
        for n in names {
            if !found.contains(n) {
                tracing::warn!("lanes: LANES_USER_GUARDS names {n}, which is not a command hook in the user's settings: lanes run without it")
            }
        }
    }
    let path = dir.join("lane-settings.json");
    atomic(&path, &settings, 0o644)?;
    Ok(path)
}

pub fn curator_prompt(dir: &Path) -> String {
    format!("\n# 你是整理線（例外規則，優先於上面的權限上限）\n- 主線把長期記憶的寫入權暫時交給你。記憶目錄：{}。你可以在那裡新增記憶檔，或用 Edit 在既有內容旁加上標記（每次寫入會自動提交，提交訊息帶你的車道與對話編號）；覆寫或刪掉既有內容會被擋下。\n- 只整理記憶提案：把有根據的提案寫進記憶。不刪、不改寫主線寫的內容；提案跟主線寫的內容衝突時，不動那個檔，改用 ledger_write(kind=memory_proposal) 寫一筆「建議刪除：…（理由）」留給主線。\n- 整理完用 curator_done(summary) 交回寫入權。主線隨時可以收回；收回後你寫不了記憶，沒處理的提案留在帳本。",dir.display())
}
/// Resolve symlinks even when the final file or an ancestor is new.
pub fn real(path: &Path) -> Option<PathBuf> {
    fn walk(path: &Path, depth: u8) -> Option<PathBuf> {
        use std::path::Component;
        if depth > 40 {
            return None;
        }
        let mut out = PathBuf::new();
        for part in path.components() {
            match part {
                Component::CurDir => continue,
                Component::ParentDir => {
                    out.pop();
                }
                _ => {
                    out.push(part);
                    if let Ok(target) = fs::read_link(&out) {
                        out.pop();
                        out = walk(&out.join(target), depth + 1)?;
                    }
                }
            }
        }
        Some(out)
    }
    walk(&std::env::current_dir().ok()?.join(path), 0)
}
pub enum Guard {
    Other,
    Allow,
    Deny(String),
}
pub fn memory_guard(
    dir: &Path,
    mem: &Path,
    home: &Path,
    cwd: &Path,
    lane: &V,
    tool: &str,
    input: &V,
) -> Guard {
    if !matches!(tool, "Write" | "Edit" | "MultiEdit" | "NotebookEdit") {
        return Guard::Other;
    }
    let f = input["file_path"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(s(&input["notebook_path"]));
    let path = f
        .strip_prefix("~/")
        .map(|t| home.join(t))
        .unwrap_or_else(|| cwd.join(f));
    let deny = || {
        Guard::Deny(format!("lanes cannot write {f}: memory, the focus card and .lanes/ have a single writer (the main). Use ledger_write(kind=memory_proposal) for something worth remembering, or escalate."))
    };
    let (Some(p), Some(mem), Some(root)) = (real(&path), real(mem), real(dir)) else {
        return deny();
    };
    if p.starts_with(&mem)
        && lane["kind"] == "curator"
        && fs::read_to_string(dir.join("run/memory-writer")).is_ok_and(|id| id.trim() == lane["id"])
    {
        let keep="the curator only adds to memory: a new file, or an Edit whose new_string keeps the old text (a mark such as 建議刪除 added next to it). What the main wrote is not overwritten or removed: file a memory_proposal 「建議刪除：…（理由）」 for the main instead.";
        let edits = match tool {
            "Write" => {
                return if p.exists() {
                    Guard::Deny(format!(
                        "{keep} ({} exists: a Write would replace it.)",
                        p.file_name().unwrap_or_default().to_string_lossy()
                    ))
                } else {
                    Guard::Allow
                }
            }
            "Edit" => std::slice::from_ref(input),
            "MultiEdit" => list(&input["edits"]),
            _ => return Guard::Deny(keep.into()),
        };
        for e in edits {
            let old = txt(&e["old_string"]);
            if !old.is_empty() && !txt(&e["new_string"]).contains(&old) {
                return Guard::Deny(format!(
                    "{keep} (this edit removes 「{}」.)",
                    old.chars().take(80).collect::<String>()
                ));
            }
        }
        return Guard::Allow;
    }
    if p.starts_with(mem)
        || p.starts_with(root)
        || real(&cwd.join("CLAUDE.md")).as_ref() == Some(&p)
    {
        deny()
    } else {
        Guard::Other
    }
}
