//! A1–A2. The launcher supplies decoded account settings. Never read a login
//! or print JSON diagnostics from the account in this module.
use super::*;
use std::{collections::HashSet, os::unix::fs::PermissionsExt};

#[derive(Default)]
pub struct Pins {
    logged: HashSet<PathBuf>,
}
/// x1 supplies the lanes agent extracted from a legacy claude_command.
pub type CommandAgent = fn(&str) -> Option<String>;
pub fn no_command_agent(_: &str) -> Option<String> {
    None
}

/// Returns true when this call installed the empty settings object.
pub fn ensure_pin(path: &Path) -> Res<bool> {
    let dir = path.parent().ok_or("invalid agent id in manifest")?;
    mkdir(dir)?;
    let st = dir.symlink_metadata()?;
    if !st.is_dir() {
        return Err(format!("pin directory is not a directory: {}", dir.display()).into());
    }
    if st.permissions().mode() & 0o777 != 0o700 {
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?
    }
    match path.symlink_metadata() {
        Ok(m) if m.is_file() => return Ok(false),
        Ok(_) => return Err(format!("pin is not a regular file: {}", path.display()).into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    let tmp = dir.join(format!(".{}.tmp", uuid()));
    let mut f = private(&tmp)?;
    let result = (|| -> Res<bool> {
        f.set_permissions(fs::Permissions::from_mode(0o600))?;
        f.write_all(b"{}")?;
        match fs::hard_link(&tmp, path) {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
            Err(e) => Err(e.into()),
        }
    })();
    drop(f);
    fs::remove_file(tmp)?;
    result
}

impl Pins {
    pub fn prepare(
        &mut self,
        ws: &Path,
        hint: Option<&str>,
        home: &Path,
        parse: CommandAgent,
    ) -> Res<Option<(PathBuf, bool)>> {
        let dir = abs(ws)?;
        let files: Vec<_> = fs::read_dir(&dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| {
                let name = e.file_name();
                let n = name.to_string_lossy();
                n.starts_with(".cc-agent") && n.ends_with(".json")
            })
            .collect();
        let candidates: Vec<_> = files
            .iter()
            .filter_map(|f| {
                let m = read_json(&f.path())?;
                if !m.is_object() || !(m["name"].is_null() || m["name"].is_string()) {
                    return None;
                }
                let id = if !s(&m["name"]).is_empty() {
                    s(&m["name"]).to_owned()
                } else {
                    dir.file_name()?.to_string_lossy().into_owned()
                };
                Some((id, m))
            })
            .collect();
        let mut ids = HashSet::new();
        if files.len() <= 1 {
            ids.extend(candidates.iter().map(|(id, _)| id))
        } else if let Some(h) = hint.filter(|h| !h.is_empty()) {
            for (id, m) in &candidates {
                if h == id || m["tmux_session"] == h {
                    ids.insert(id);
                }
            }
            if ids.is_empty() {
                for (id, m) in &candidates {
                    if id.strip_prefix("claude-").unwrap_or(id) == h
                        || m["launch"]["lanes_agent"] == h
                        || m["claude_command"].as_str().and_then(parse).as_deref() == Some(h)
                    {
                        ids.insert(id);
                    }
                }
            }
        }
        if ids.len() != 1 {
            if self.logged.insert(dir.clone()) {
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
        if id.is_empty() || id.contains(['/', '\0']) || matches!(id.as_str(), "." | "..") {
            return Err("invalid agent id in manifest".into());
        }
        let path = abs(home)?
            .join(".claude/fleet-pins")
            .join(format!("{id}.json"));
        let fresh = ensure_pin(&path)?;
        Ok(Some((path, fresh)))
    }
}

pub fn merge(mut base: Value, account: &Value) -> Res<Value> {
    if !base.is_object() || !account.is_object() {
        return Err("cannot read a valid Claude settings object".into());
    }
    if account.as_object().unwrap().is_empty() {
        return Ok(base);
    }
    let login = &account["env"]["CLAUDE_CODE_OAUTH_TOKEN"];
    if s(login).is_empty() {
        return Err("invalid Claude account settings".into());
    }
    if base.get("env").is_some_and(|e| !e.is_object()) {
        return Err("invalid Claude settings env".into());
    }
    base["env"]["CLAUDE_CODE_OAUTH_TOKEN"] = login.clone();
    if let Some(hooks) = account.get("hooks") {
        if !hooks.is_object() || base.get("hooks").is_some_and(|h| !h.is_object()) {
            return Err("invalid Claude hooks".into());
        }
        if base.get("hooks").is_none() {
            base["hooks"] = json!({})
        }
        for (event, more) in hooks.as_object().unwrap() {
            let old = &mut base["hooks"][event];
            if old.is_null() {
                *old = json!([])
            }
            old.as_array_mut()
                .ok_or("invalid Claude hook groups")?
                .extend(
                    more.as_array()
                        .ok_or("invalid Claude hook groups")?
                        .iter()
                        .cloned(),
                );
        }
    }
    Ok(base)
}

pub fn settings(
    pin: &Path,
    role: &str,
    base: Option<&Path>,
    account: &Value,
    dry: bool,
) -> Res<Option<PathBuf>> {
    if !dry || pin.try_exists()? {
        if !pin.symlink_metadata().is_ok_and(|m| m.is_file()) {
            return Err("invalid Claude account file".into());
        }
    } else {
        return Ok(base.map(Path::to_owned));
    }
    let a = account
        .as_object()
        .ok_or("cannot read a valid Claude settings object")?;
    if a.is_empty() {
        return Ok(base.map(Path::to_owned));
    }
    if s(&account["env"]["CLAUDE_CODE_OAUTH_TOKEN"]).is_empty() {
        return Err("invalid Claude account settings".into());
    }
    let path = pin.with_extension(format!("{role}.json"));
    if !dry {
        // Both base files are generated by us, without account credentials.
        let v = match base {
            Some(p) => read_json(p).ok_or("cannot read a valid Claude settings object")?,
            None => json!({}),
        };
        let result = merge(v, account)?;
        let tmp = pin.with_file_name(format!(".{}.tmp", uuid()));
        let mut f = private(&tmp)?;
        let published = (|| -> Res<()> {
            f.set_permissions(fs::Permissions::from_mode(0o600))?;
            serde_json::to_writer(&mut f, &result)?;
            drop(f);
            fs::rename(&tmp, &path)?;
            Ok(())
        })();
        let _ = fs::remove_file(tmp);
        published?;
    }
    Ok(Some(path))
}
pub fn main_args(words: &[String], pin: &Path, account: &Value, dry: bool) -> Res<Vec<String>> {
    let base = words.get(1).map(Path::new).filter(|p| {
        words[0] == "--settings"
            && p.file_name() == Some("main-settings.json".as_ref())
            && p.parent() != pin.parent()
    });
    let mut rest = Vec::new();
    let mut it = words.iter().skip(if base.is_some() { 2 } else { 0 });
    while let Some(w) = it.next() {
        let value = if w == "--settings" {
            it.next().map(String::as_str)
        } else if let Some(path) = w.strip_prefix("--settings=") {
            Some(path)
        } else {
            rest.push(w.clone());
            continue;
        };
        if value != pin.to_str() {
            return Err("custom --settings conflicts with the manifest account pin".into());
        }
    }
    if let Some(path) = settings(pin, "main", base, account, dry)? {
        rest.splice(..0, ["--settings".into(), path.display().to_string()]);
    }
    Ok(rest)
}

pub fn project(ws: &Path, config: &Path) -> Res<PathBuf> {
    let key: String = abs(ws)?
        .to_string_lossy()
        .encode_utf16()
        .map(|c| {
            if c < 128 && (c as u8).is_ascii_alphanumeric() {
                c as u8 as char
            } else {
                '-'
            }
        })
        .collect();
    Ok(config.join("projects").join(key))
}
pub fn plugin_dir(home: &Path) -> PathBuf {
    home.join(".claude/plugins/crab-labs-1.59.71/plugins/telegram-http")
}

fn main_settings(plugin: &Path, python: &str, agent: Option<&str>) -> Res<String> {
    // Preserve insertion order, including command/type and matcher/hooks.
    #[derive(serde::Serialize)]
    struct Hook<'a> {
        r#type: &'a str,
        command: String,
        timeout: u32,
    }
    #[derive(serde::Serialize)]
    struct Group<'a> {
        matcher: &'a str,
        hooks: Vec<Hook<'a>>,
    }
    #[derive(serde::Serialize)]
    #[allow(non_snake_case)]
    struct Hooks<'a> {
        SessionStart: Vec<Group<'a>>,
        UserPromptSubmit: Vec<Group<'a>>,
        PreToolUse: Vec<Group<'a>>,
        PostToolUse: Vec<Group<'a>>,
        Stop: Vec<Group<'a>>,
        StopFailure: Vec<Group<'a>>,
        SessionEnd: Vec<Group<'a>>,
        PreCompact: Vec<Group<'a>>,
    }
    #[derive(serde::Serialize)]
    struct Settings<'a> {
        #[serde(skip_serializing_if = "Option::is_none")]
        env: Option<Value>,
        hooks: Hooks<'a>,
    }
    let group = |matcher, script: &str, timeout| Group {
        matcher,
        hooks: vec![Hook {
            r#type: "command",
            command: format!(
                "{python} {}",
                plugin.join("lanes-hooks").join(script).display()
            ),
            timeout,
        }],
    };
    let main = |t| vec![group("", "main-hook.py", t)];
    let mut post = main(15);
    post.push(group("Write|Edit", "memory-commit-hook.py", 15));
    let doc = Settings {
        env: agent
            .filter(|a| !a.is_empty())
            .map(|a| json!({"LANES_AGENT":a})),
        hooks: Hooks {
            SessionStart: main(15),
            UserPromptSubmit: main(15),
            PreToolUse: main(30),
            PostToolUse: post,
            Stop: main(30),
            StopFailure: main(15),
            SessionEnd: main(2),
            PreCompact: main(5),
        },
    };
    Ok(serde_json::to_string_pretty(&doc)? + "\n")
}

#[derive(serde::Serialize)]
pub struct Launch {
    pub args: Vec<String>,
    pub session_id: String,
    pub resume: bool,
    pub why: String,
    pub settings: PathBuf,
    pub expected: PathBuf,
}
pub struct Main<'a> {
    pub ws: &'a Path,
    pub home: &'a Path,
    pub plugin: &'a Path,
    pub agent: Option<&'a str>,
    pub conf: Option<&'a AgentConf>,
    pub fresh: bool,
    pub session: Option<&'a str>,
    pub fleet: bool,
    pub account: Option<&'a Value>,
    pub parse: CommandAgent,
}

impl Main<'_> {
    pub fn launch(&self, pins: &mut Pins) -> Res<Launch> {
        let ws = abs(self.ws)?;
        let pin = if self.fleet {
            None
        } else {
            pins.prepare(&ws, self.agent, self.home, self.parse)?
        };
        let lanes = self
            .conf
            .and_then(|a| a.lanes_dir.clone())
            .unwrap_or_else(|| ws.join(".lanes"));
        mkdir(&lanes.join("run"))?;
        let settings = lanes.join("main-settings.json");
        let text = main_settings(
            &abs(self.plugin)?,
            self.conf
                .and_then(|a| a.lanes_python.as_deref())
                .filter(|p| !p.is_empty())
                .unwrap_or("python3"),
            self.agent,
        )?;
        if read_trim(&settings) != text.trim() {
            replace(
                &suffixed(&settings, ".tmp"),
                &settings,
                text.as_bytes(),
                0o644,
            )?;
        }
        let cfg = self
            .conf
            .and_then(|a| a.claude_config_dir.clone())
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| self.home.join(".claude"));
        let proj = project(&ws, &cfg)?;
        let expected = lanes.join("main-expected");
        let fresh = lanes.join("run/fresh");
        let (sid, mut why) = if self.fresh || fresh.exists() {
            let _ = fs::remove_file(fresh);
            (uuid(), "fresh start asked (/new)".to_owned())
        } else if let Some(id) = self.session.filter(|x| valid_uuid(x)) {
            (id.to_string(), "the launcher named this session".into())
        } else {
            let renew = read_trim(&lanes.join("run/renew"));
            if valid_uuid(&renew) {
                (renew, "/main renew: the new main".into())
            } else {
                let last = read_trim(&expected);
                if valid_uuid(&last) {
                    (last, "the registered main (main-expected)".into())
                } else {
                    (uuid(), "no main yet: a new session".into())
                }
            }
        };
        let resume = proj.join(format!("{sid}.jsonl")).exists();
        if !resume && why == "the registered main (main-expected)" {
            why.push_str(", no transcript yet: started under the same id")
        }
        replace(
            &suffixed(&expected, ".tmp"),
            &expected,
            format!("{sid}\n").as_bytes(),
            0o600,
        )?;
        let mut args = vec![
            "--settings".into(),
            settings.display().to_string(),
            if resume { "--resume" } else { "--session-id" }.into(),
            sid.clone(),
        ];
        if let Some((p, new)) = pin {
            let empty = json!({});
            let account = self
                .account
                .or(new.then_some(&empty))
                .ok_or("cannot read a valid Claude settings object")?;
            args = main_args(&args, &p, account, false)?;
        }
        Ok(Launch {
            args,
            session_id: sid,
            resume,
            why,
            settings,
            expected,
        })
    }
}

pub fn cli(argv: &[String]) -> Res<()> {
    let val = |key: &str| {
        argv.iter()
            .position(|w| w == key)
            .and_then(|i| argv.get(i + 1))
            .map(String::as_str)
    };
    let flag = |key: &str| argv.iter().any(|w| w == key);
    let home = PathBuf::from(std::env::var_os("HOME").unwrap_or_default());
    let main = Main {
        ws: Path::new(val("--workspace").unwrap_or(".")),
        home: &home,
        plugin: &plugin_dir(&home),
        agent: val("--agent"),
        conf: None,
        fresh: flag("--fresh"),
        session: val("--session"),
        fleet: flag("--pin-managed-by-fleet"),
        account: None,
        parse: no_command_agent,
    };
    match main.launch(&mut Pins::default()) {
        Ok(r) => {
            eprintln!(
                "lanes-launch: {} {} ({})",
                if r.resume { "resume" } else { "new" },
                r.session_id,
                r.why
            );
            println!(
                "{}",
                if flag("--json") {
                    serde_json::to_string(&r)?
                } else {
                    r.args.join(" ")
                }
            );
            Ok(())
        }
        Err(e) => {
            eprintln!("lanes-launch: failed: {e}");
            std::process::exit(1)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pin_change_preserves_base_and_session() {
        let root = Temp::new();
        let ws = &root.0;
        fs::write(ws.join(".cc-agent.json"), r#"{"name":"channel-bot"}"#).unwrap();
        let mut guard = Pins::default();
        let mut m = Main {
            ws,
            home: ws,
            plugin: ws,
            agent: Some("sonn"),
            conf: None,
            fresh: false,
            session: None,
            fleet: false,
            account: None,
            parse: no_command_agent,
        };
        let a = m.launch(&mut guard).unwrap();
        assert_eq!(Path::new(&a.args[1]), a.settings);
        assert_eq!(read_trim(&a.expected), a.session_id);
        assert_eq!(a.args[2], "--session-id");
        let hooks = read_json(&a.settings).unwrap();
        let post = &hooks["hooks"]["PostToolUse"];
        assert!(s(&post[0]["hooks"][0]["command"]).ends_with("/main-hook.py"));
        assert_eq!(post[1]["matcher"], "Write|Edit");
        let cfg = project(ws, &ws.join(".claude")).unwrap();
        mkdir(&cfg).unwrap();
        fs::write(cfg.join(format!("{}.jsonl", a.session_id)), "").unwrap();
        fs::write(cfg.join(format!("{}.jsonl", uuid())), "").unwrap();
        let fixture = json!({"env":{"CLAUDE_CODE_OAUTH_TOKEN":"fixture","OTHER":"no"},"hooks":{"PostToolUse":[{"matcher":"extra"}]}});
        m.account = Some(&fixture);
        let b = m.launch(&mut guard).unwrap();
        assert!(b.args[1].ends_with("/channel-bot.main.json"));
        assert_eq!(&b.args[2..], ["--resume", &a.session_id]);
        let merged = merge(hooks, &fixture).unwrap();
        assert_eq!(merged["env"]["LANES_AGENT"], "sonn");
        assert!(merged["env"]["OTHER"].is_null());
        assert_eq!(merged["hooks"]["PostToolUse"][2]["matcher"], "extra");
        assert!(merge(json!({"env":[]}), &fixture).is_err());
        let pin = ws.join(".claude/fleet-pins/channel-bot.json");
        assert!(main_args(&["--settings=custom".into()], &pin, &fixture, true).is_err());
        assert!(main_args(
            &[format!("--settings={}", pin.display())],
            &pin,
            &json!({}),
            true
        )
        .unwrap()
        .is_empty());
        let renew = uuid();
        fs::write(ws.join(".lanes/run/renew"), &renew).unwrap();
        assert_eq!(m.launch(&mut guard).unwrap().session_id, renew);
        m.session = Some(&a.session_id);
        assert!(m.launch(&mut guard).unwrap().resume);
        fs::write(ws.join(".lanes/run/fresh"), "").unwrap();
        assert!(!m.launch(&mut guard).unwrap().resume);
        assert!(!ws.join(".lanes/run/fresh").exists());
    }
    #[test]
    fn unique_exact_hint_before_alias() {
        let r = Temp::new();
        for n in ["sonn", "claude-sonn"] {
            fs::write(
                r.0.join(format!(".cc-agent-{n}.json")),
                json!({"name":n}).to_string(),
            )
            .unwrap()
        }
        let mut p = Pins::default();
        assert!(p
            .prepare(&r.0, None, &r.0, no_command_agent)
            .unwrap()
            .is_none());
        assert!(p
            .prepare(&r.0, Some("sonn"), &r.0, no_command_agent)
            .unwrap()
            .unwrap()
            .0
            .ends_with("sonn.json"));
    }
}
