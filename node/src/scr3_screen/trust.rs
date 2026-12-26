//! A63. A launch companion. Only the launcher requests this watch.
use super::*;
use std::{fs, io::Write, os::unix::fs::OpenOptionsExt, path::Path, process::Stdio};

pub trait Tmux: Clock {
    fn capture(&self) -> Work<'_, Option<String>>;
    fn key<'a>(&'a self, k: &'a str) -> Work<'a, ()>;
}
pub fn binary(explicit: Option<&Path>) -> PathBuf {
    if let Some(bin) = explicit.filter(|p| !p.as_os_str().is_empty()) {
        return bin.into();
    }
    std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
        .filter(|d| !d.as_os_str().is_empty())
        .map(|d| d.join("tmux"))
        .chain(
            [
                "/opt/homebrew/bin/tmux",
                "/usr/local/bin/tmux",
                "/usr/bin/tmux",
            ]
            .map(PathBuf::from),
        )
        .find(|p| p.exists())
        .unwrap_or_else(|| "tmux".into())
}
struct Session {
    bin: PathBuf,
    target: String,
}
impl Clock for Session {}
impl Tmux for Session {
    fn capture(&self) -> Work<'_, Option<String>> {
        Box::pin(async {
            let (code, s, _) = crate::commands::exec(
                &[
                    &self.bin.to_string_lossy(),
                    "capture-pane",
                    "-pt",
                    &self.target,
                ],
                Duration::from_secs(15),
            )
            .await;
            (code == 0).then_some(s)
        })
    }
    fn key<'a>(&'a self, k: &'a str) -> Work<'a, ()> {
        Box::pin(async move {
            let _ = crate::commands::exec(
                &[
                    &self.bin.to_string_lossy(),
                    "send-keys",
                    "-t",
                    &self.target,
                    k,
                ],
                Duration::from_secs(15),
            )
            .await;
        })
    }
}
const TRUST: &str = "trust this folder";
fn selected(s: &str) -> bool {
    s.lines().any(|l| l.contains('❯') && l.contains(TRUST))
}
pub fn action(s: &str) -> Option<String> {
    if !s.contains(TRUST) {
        return None;
    }
    for line in s.lines() {
        if line.match_indices('.').any(|(i, _)| {
            line[..i].ends_with(|c: char| c.is_ascii_digit())
                && line[i + 1..].starts_with(char::is_whitespace)
                && line[i + 1..].contains(TRUST)
        }) {
            return line
                .split(|c: char| !c.is_ascii_digit())
                .find(|s| !s.is_empty())
                .map(str::to_owned);
        }
    }
    Some(if selected(s) { "enter" } else { "arrow" }.into())
}
pub async fn watch(io: &dyn Tmux, ms: i64, every: u64) -> Value {
    let end = io.now().saturating_add(ms);
    while io.now() < end {
        io.sleep(every).await;
        let Some(s) = io.capture().await else {
            return json!({"seen":false,"gone":true});
        };
        let Some(mut a) = action(&s) else { continue };
        match a.as_str() {
            "enter" => io.key("Enter").await,
            "arrow" => {
                for _ in 0..3 {
                    io.key("Down").await;
                    io.sleep(1000).await;
                    if selected(&io.capture().await.unwrap_or_default()) {
                        io.key("Enter").await;
                        break;
                    }
                }
            }
            digit => {
                io.key(digit).await;
                io.sleep(2000).await;
                if io.capture().await.unwrap_or_default().contains(TRUST) {
                    io.key("Enter").await
                }
                a = format!("pressed {digit}")
            }
        }
        return json!({"seen":true,"action":a});
    }
    json!({"seen":false})
}
fn write(file: &Path, v: &Value) -> std::io::Result<()> {
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent)?
    }
    let mut tmp = file.as_os_str().to_owned();
    tmp.push(".tmp");
    let mut f = fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .mode(0o644)
        .open(&tmp)?;
    serde_json::to_writer_pretty(&mut f, v)?;
    f.write_all(b"\n")?;
    fs::rename(tmp, file)
}
pub fn state_file(manifest: &Value, workspace: &Path, home: &Path) -> PathBuf {
    match string(&manifest["launch"]["state_file"]) {
        "" => workspace.join(".fleet-launch/state.json"),
        "~" => home.into(),
        path => path
            .strip_prefix("~/")
            .map(|p| home.join(p))
            .unwrap_or_else(|| path.into()),
    }
}
const MANAGED: &[&str] = &[
    "TELEGRAM_HTTP_PORT",
    "DISCORD_HTTP_PORT",
    "AGENT_INBOX_PORT",
    "AGENT_INBOX_HTTP_PORT",
    "DISABLE_AUTOUPDATER",
    "CLAUDE_CODE_ENABLE_TELEMETRY",
    "OTEL_METRICS_EXPORTER",
    "OTEL_LOGS_EXPORTER",
    "OTEL_EXPORTER_OTLP_LOGS_PROTOCOL",
    "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
];
pub fn start_state(p: &Value, exe: &Path, health: &Value, snapshot: &Value) -> Value {
    let now = now_ms();
    let mut launcher = json!({"file":exe,"pid":std::process::id()});
    if let Some(d) = fs::metadata(exe)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok())
    {
        launcher["mtime"] = json!(iso(d.as_millis() as i64))
    }
    let mut env = json!({});
    let mut names = vec![];
    for pair in array(&p["env"]) {
        let k = string(&pair[0]);
        names.push(k);
        if MANAGED.contains(&k) {
            env[k] = pair[1].clone()
        }
    }
    let mut state = json!({"version":1,"started_at":iso(now),"started_epoch":now/1000,"launcher":launcher,"env":env,"env_names":names,"healthz":health,"snapshot":snapshot,"trust":null});
    for k in [
        "name",
        "manifest",
        "tmux_session",
        "workspace",
        "host",
        "platform",
        "argv",
        "model",
        "model_source",
        "plugin_dir",
        "notes",
    ] {
        state[k] = p[k].clone()
    }
    for k in [
        "source",
        "why",
        "session_id",
        "resume",
        "fallback",
        "warnings",
    ] {
        state["session"][k] = p["session"][k].clone()
    }
    state
}
pub async fn after_launch(
    plan: &Value,
    health: &Value,
    snapshot: &Value,
    tmux: Option<&Path>,
    background: bool,
    ms: Option<i64>,
    every: Option<u64>,
) -> crate::Res<Value> {
    let session = string(&plan["tmux_session"]);
    let path = Path::new(string(&plan["files"]["state"]));
    let exe = std::env::current_exe()?;
    let mut state = start_state(plan, &exe, health, snapshot);
    write(path, &state)?;
    let secs = plan["startup_wait_secs"]
        .as_f64()
        .filter(|n| *n > 0.0)
        .unwrap_or(25.);
    let ms = ms.unwrap_or(((secs + 30.) * 1000.) as i64);
    let bin = binary(tmux);
    let trust = if background {
        let mut cmd = tokio::process::Command::new(exe);
        cmd.args([
            "trust-watch",
            "--session",
            session,
            "--for",
            &((ms + 500) / 1000).to_string(),
            "--state",
        ])
        .arg(path)
        .env("FLEET_LAUNCH_TMUX", bin)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
        // SAFETY: only setsid runs between fork and exec.
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() < 0 {
                    Err(std::io::Error::last_os_error())
                } else {
                    Ok(())
                }
            });
        }
        let mut child = cmd.spawn()?;
        let pid = child.id();
        tokio::spawn(async move {
            let _ = child.wait().await;
        });
        json!({"background_pid":pid})
    } else {
        watch(
            &Session {
                bin,
                target: format!("={session}:"),
            },
            ms,
            every.unwrap_or(5000),
        )
        .await
    };
    state["trust"] = trust.clone();
    write(path, &state)?;
    Ok(
        json!({"ok":true,"plan":plan,"state_file":path,"snapshot":snapshot,"healthz":health,"trust":trust}),
    )
}
pub async fn internal(args: &[String]) -> Option<i32> {
    if args.get(1).map(String::as_str) != Some("trust-watch") {
        return None;
    }
    let val = |k: &str| args.windows(2).find(|w| w[0] == k).map(|w| w[1].as_str());
    let Some(session) = val("--session").filter(|s| !s.is_empty()) else {
        return Some(2);
    };
    let secs = val("--for").unwrap_or("60").parse::<f64>().unwrap_or(0.);
    let bin = binary(
        std::env::var_os("FLEET_LAUNCH_TMUX")
            .as_deref()
            .map(Path::new),
    );
    let result = watch(
        &Session {
            bin,
            target: format!("={session}:"),
        },
        (secs * 1000.) as i64,
        5000,
    )
    .await;
    if let Some(path) = val("--state") {
        if let Some(mut state) = fs::read(path)
            .ok()
            .and_then(|v| serde_json::from_slice::<Value>(&v).ok())
            .filter(|v| v.is_object())
        {
            state["trust"] = result;
            let _ = write(Path::new(path), &state);
        }
    }
    Some(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicI64, Ordering::Relaxed},
        Mutex,
    };
    #[derive(Default)]
    struct Fake {
        ms: AtomicI64,
        panes: Mutex<std::collections::VecDeque<String>>,
        keys: Mutex<Vec<String>>,
    }
    impl Clock for Fake {
        fn now(&self) -> i64 {
            self.ms.load(Relaxed)
        }
        fn sleep(&self, n: u64) -> Work<'_, ()> {
            self.ms.fetch_add(n as i64, Relaxed);
            Box::pin(async {})
        }
    }
    impl Tmux for Fake {
        fn capture(&self) -> Work<'_, Option<String>> {
            Box::pin(async { self.panes.lock().unwrap().pop_front() })
        }
        fn key<'a>(&'a self, k: &'a str) -> Work<'a, ()> {
            self.keys.lock().unwrap().push(k.to_owned());
            Box::pin(async {})
        }
    }
    #[tokio::test]
    async fn affirmative_only() {
        let p = "❯ 1. No, exit Claude Code\n2. Yes, I trust this folder";
        for (screens, keys) in [
            (vec![p, p], vec!["2", "Enter"]),
            (vec![p, ""], vec!["2"]),
            (
                vec![TRUST, TRUST, "❯ trust this folder"],
                vec!["Down", "Down", "Enter"],
            ),
            (vec![TRUST], vec!["Down"; 3]),
        ] {
            let f = Fake::default();
            f.panes
                .lock()
                .unwrap()
                .extend(screens.into_iter().map(str::to_owned));
            assert_eq!(watch(&f, 60000, 5000).await["seen"], true);
            assert_eq!(*f.keys.lock().unwrap(), keys)
        }
        assert_eq!(action("TRUST THIS FOLDER"), None);
        assert_eq!(
            internal(&["node".into(), "trust-watch".into()]).await,
            Some(2)
        );
        let s = start_state(
            &json!({"env":[["OTHER","hidden"],["DISABLE_AUTOUPDATER","1"]]}),
            Path::new("."),
            &Value::Null,
            &Value::Null,
        );
        assert_eq!(s["env"], json!({"DISABLE_AUTOUPDATER":"1"}));
        assert_eq!(array(&s["env_names"]).len(), 2);
    }
}
