//! A6. Resolve only the owning workspace. The shell grammar is descriptive,
//! even a command substitution is just a string.
use crate::Res;
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    fs,
    io::{ErrorKind, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::Mutex,
};

fn words(s: &str) -> Option<Vec<String>> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut any = false;
    let mut it = s.chars().peekable();
    while let Some(c) = it.next() {
        if c.is_whitespace() {
            if any {
                out.push(std::mem::take(&mut cur));
                any = false
            }
            continue;
        }
        any = true;
        match c {
            '\'' | '"' => loop {
                let ch = it.next()?;
                if ch == c {
                    break;
                }
                cur.push(if c == '"' && ch == '\\' {
                    it.next()?
                } else {
                    ch
                })
            },
            '\\' if it.peek().is_some() => cur.push(it.next()?),
            '$' if it.peek() == Some(&'(') => {
                cur.push('$');
                let mut depth = 0;
                loop {
                    let ch = it.next()?;
                    cur.push(ch);
                    if ch == '(' {
                        depth += 1
                    } else if ch == ')' {
                        depth -= 1;
                        if depth == 0 {
                            break;
                        }
                    }
                }
            }
            _ => cur.push(c),
        }
    }
    if any {
        out.push(cur)
    }
    Some(out)
}
fn launch_agent(s: &str) -> Option<String> {
    let mut found = None;
    for word in words(s)? {
        if let Some(body) = word.strip_prefix("$(").and_then(|s| s.strip_suffix(')')) {
            let w = words(body)?;
            if let Some(k) = w
                .iter()
                .position(|s| re!(r"(^|/)lanes-launch\.ts$").test(s))
            {
                found = w[k..]
                    .iter()
                    .position(|s| s == "--agent")
                    .and_then(|i| w.get(k + i + 1))
                    .cloned()
            }
        }
    }
    found
}
#[derive(Default)]
pub struct Manifests(Mutex<HashSet<PathBuf>>);
impl Manifests {
    pub fn prepare(&self, ws: &Path, hint: Option<&str>, home: &Path) -> Res<Option<PathBuf>> {
        let dir = std::path::absolute(ws)?;
        let files: Vec<_> = fs::read_dir(&dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| re!(r"^\.cc-agent[^/]*\.json$").test(&e.file_name().to_string_lossy()))
            .collect();
        let candidates: Vec<_> = files
            .iter()
            .filter_map(|e| {
                let m: Value = serde_json::from_slice(&fs::read(e.path()).ok()?).ok()?;
                if !m.is_object() || !m["name"].is_null() && !m["name"].is_string() {
                    return None;
                }
                let id = m["name"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| dir.file_name().and_then(|n| n.to_str()).unwrap_or(""))
                    .to_owned();
                Some((id, m))
            })
            .collect();
        let hint = hint.filter(|s| !s.is_empty());
        let mut ids: HashSet<_> = candidates
            .iter()
            .filter(|(id, m)| {
                files.len() <= 1 || hint.is_some_and(|h| id == h || m["tmux_session"] == h)
            })
            .map(|(id, _)| id)
            .collect();
        if files.len() > 1 && ids.is_empty() {
            if let Some(h) = hint {
                ids.extend(
                    candidates
                        .iter()
                        .filter(|(id, m)| {
                            id.strip_prefix("claude-").unwrap_or(id) == h
                                || m["launch"]["lanes_agent"] == h
                                || m["claude_command"]
                                    .as_str()
                                    .and_then(launch_agent)
                                    .as_deref()
                                    == Some(h)
                        })
                        .map(|(id, _)| id),
                )
            }
        }
        if ids.len() != 1 {
            if self.0.lock().unwrap().insert(dir.clone()) {
                let why = if files.is_empty() {
                    "no manifest"
                } else if candidates.is_empty() {
                    "no readable manifest"
                } else {
                    "ambiguous manifests"
                };
                tracing::warn!(
                    "fleet-pins: {why} in {}; launching without an account pin",
                    dir.display()
                );
            }
            return Ok(None);
        }
        let id = ids.into_iter().next().unwrap();
        if matches!(id.as_str(), "" | "." | "..") || id.contains(['/', '\0']) {
            return Err("invalid agent id in manifest".into());
        }
        let pin = home.join(".claude/fleet-pins").join(format!("{id}.json"));
        ensure_pin(&pin)?;
        Ok(Some(pin))
    }
}

fn private_temp(
    dir: &Path,
    bytes: &[u8],
    install: impl FnOnce(&Path) -> std::io::Result<()>,
) -> Res<()> {
    let tmp = dir.join(format!(".{}.tmp", crate::onsen::uuid()));
    let mut f = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)?;
    let result = (|| {
        f.set_permissions(fs::Permissions::from_mode(0o600))?;
        f.write_all(bytes)?;
        drop(f);
        install(&tmp)
    })();
    let _ = fs::remove_file(tmp);
    Ok(result?)
}
fn ensure_pin(pin: &Path) -> Res<()> {
    let dir = pin.parent().ok_or("invalid agent id in manifest")?;
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)?;
    let st = dir.symlink_metadata()?;
    if !st.is_dir() {
        return Err(format!("pin directory is not a directory: {}", dir.display()).into());
    }
    if st.permissions().mode() & 0o777 != 0o700 {
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?
    }
    match pin.symlink_metadata() {
        Ok(st) if st.is_file() => return Ok(()),
        Ok(_) => return Err(format!("pin is not a regular file: {}", pin.display()).into()),
        Err(e) if e.kind() == ErrorKind::NotFound => (),
        Err(e) => return Err(e.into()),
    }
    private_temp(dir, b"{}", |p| match fs::hard_link(p, pin) {
        Err(e) if e.kind() == ErrorKind::AlreadyExists => Ok(()),
        v => v,
    })
}

// The credential reader owns access to secret files. Never try to open a
// pin here. A newly installed empty object requires no account override.
pub trait SecretSource: Send + Sync {
    fn account(&self, path: &Path) -> Res<Value> {
        if path.symlink_metadata()?.len() == 2 {
            Ok(json!({}))
        } else {
            Err("cannot read a valid Claude settings object".into())
        }
    }
    fn typesafe_lines(&self, _: &Path) -> Option<String> {
        None
    }
}
pub struct Unavailable;
impl SecretSource for Unavailable {}

pub fn with_account(mut base: Value, pin: &Value) -> Res<Value> {
    if !base.is_object() || !pin.is_object() {
        return Err("cannot read a valid Claude settings object".into());
    }
    let key = "CLAUDE_CODE_OAUTH_TOKEN";
    if !pin["env"][key].as_str().is_some_and(|s| !s.is_empty()) {
        return Err("invalid Claude account settings".into());
    }
    if base.get("env").is_some_and(|e| !e.is_object()) {
        return Err("invalid Claude settings env".into());
    }
    base["env"][key] = pin["env"][key].clone();
    if let Some(h) = pin.get("hooks") {
        if !h.is_object() || base.get("hooks").is_some_and(|e| !e.is_object()) {
            return Err("invalid Claude hooks".into());
        }
        if base.get("hooks").is_none() {
            base["hooks"] = json!({})
        }
        for (event, g) in h.as_object().unwrap() {
            let prev = &mut base["hooks"][event];
            if prev.is_null() {
                *prev = json!([])
            }
            prev.as_array_mut()
                .ok_or("invalid Claude hook groups")?
                .extend_from_slice(g.as_array().ok_or("invalid Claude hook groups")?);
        }
    }
    Ok(base)
}
pub fn helper_settings(
    pin: Option<&Path>,
    lanes: &Path,
    secrets: &dyn SecretSource,
) -> Res<Option<PathBuf>> {
    let Some(pin) = pin else { return Ok(None) };
    if !pin.symlink_metadata()?.is_file() {
        return Err("invalid Claude account file".into());
    }
    let account = secrets.account(pin)?;
    if account.as_object().is_some_and(|m| m.is_empty()) {
        return Ok(None);
    }
    let base = lanes.join("main-settings.json");
    let base = if base.exists() {
        fs::read(&base)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .ok_or("cannot read a valid Claude settings object")?
    } else {
        json!({})
    };
    let merged = with_account(base, &account)?;
    let path = pin.with_extension("main.json");
    private_temp(
        pin.parent().unwrap(),
        &serde_json::to_vec(&merged)?,
        |tmp| fs::rename(tmp, &path),
    )?;
    Ok(Some(path))
}
pub fn list_args(settings: Option<&Path>) -> Vec<String> {
    let mut a = vec![];
    if let Some(path) = settings {
        a.extend(["--settings".into(), path.to_string_lossy().into_owned()])
    }
    a.extend(["agents".into(), "--json".into()]);
    a
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn owner_pin_and_main_groups() {
        let home = super::super::util::temp();
        let ws = home.join("owner");
        let lanes = ws.join(".lanes");
        fs::create_dir_all(&lanes).unwrap();
        fs::write(ws.join(".cc-agent.json"), r#"{"name":"other"}"#).unwrap();
        fs::write(ws.join(".cc-agent-b.json"),r#"{"name":"selected","claude_command":"claude $(bun '/with space/lanes-launch.ts' --agent 'named' --workspace $(pwd))"}"#).unwrap();
        let m = Manifests::default();
        let pin = m.prepare(&ws, Some("named"), &home).unwrap().unwrap();
        assert!(pin.ends_with("selected.json"));
        assert_eq!(
            list_args(
                helper_settings(Some(&pin), &lanes, &Unavailable)
                    .unwrap()
                    .as_deref()
            ),
            ["agents", "--json"]
        );
        let b = json!({"env":{"x":"x"},"hooks":{"Stop":[1]},"saved":true});
        let a = json!({"env":{"x":"y","CLAUDE_CODE_OAUTH_TOKEN":"fixture"},"hooks":{"Stop":[2],"PreToolUse":[]}});
        let merged = with_account(b.clone(), &a).unwrap();
        assert_eq!(merged["env"]["x"], "x");
        assert_eq!(merged["hooks"]["Stop"], json!([1, 2]));
        assert_eq!(merged["saved"], true);
        struct Fake(Value);
        impl SecretSource for Fake {
            fn account(&self, _: &Path) -> Res<Value> {
                Ok(self.0.clone())
            }
        }
        fs::write(lanes.join("main-settings.json"), b.to_string()).unwrap();
        let settings = helper_settings(Some(&pin), &lanes, &Fake(a))
            .unwrap()
            .unwrap();
        assert_eq!(list_args(Some(&settings))[0], "--settings");
        assert!(settings.ends_with("selected.main.json"));
        assert_eq!(
            settings.metadata().unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(m.prepare(&ws, None, &home).unwrap().is_none());
        assert!(with_account(json!({}), &json!({"env":{}})).is_err());
        fs::remove_dir_all(home).unwrap()
    }
}
