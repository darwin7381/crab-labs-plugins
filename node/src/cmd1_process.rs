//! A1. Run a program directly. A child may leave pipes open in a descendant,
//! so waiting for EOF must never keep an exited command alive.
use std::{process::Stdio, time::Duration};
use tokio::io::AsyncReadExt;

pub(super) type Output = (i32, String, String);

pub(super) async fn execute(argv: &[&str], limit: Duration, env: &[(&str, &str)]) -> Output {
    let mut child = match tokio::process::Command::new(argv[0])
        .args(&argv[1..])
        .envs(env.iter().copied())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
    {
        Ok(child) => child,
        Err(error) => return (127, String::new(), format!("\n[spawn failed: {error}]")),
    };
    let (mut out, mut err) = (String::new(), String::new());
    let (mut stdout, mut stderr) = (child.stdout.take().unwrap(), child.stderr.take().unwrap());
    let (mut ob, mut eb) = ([0; 8192], [0; 8192]);
    let (mut o, mut e) = (true, true);
    let timer = tokio::time::sleep(limit);
    tokio::pin!(timer);
    let code = loop {
        tokio::select! {
            biased;
            _ = &mut timer => {
                let _ = child.start_kill();
                err.push_str("\n[command timeout]");
                break 124;
            }
            n = stdout.read(&mut ob), if o => match n {
                Ok(n) if n>0 => out.push_str(&String::from_utf8_lossy(&ob[..n])),
                _ => o=false,
            },
            n = stderr.read(&mut eb), if e => match n {
                Ok(n) if n>0 => err.push_str(&String::from_utf8_lossy(&eb[..n])),
                _ => e=false,
            },
            status = child.wait() => break status.ok().and_then(|s| s.code()).unwrap_or(-1),
        }
    };
    (code, out, err)
}

impl super::Ctl {
    pub(super) async fn exec(&self, argv: &[&str], limit: Duration) -> Output {
        #[cfg(test)]
        if let Some(fake) = &self.state.fake {
            return fake(argv, limit);
        }
        if let Some(runtime) = &self.state.runtime_dir {
            return execute(argv, limit, &[("XDG_RUNTIME_DIR", runtime.as_str())]).await;
        }
        super::exec(argv, limit).await
    }
}

use super::{Asked, Ctl};
use serde_json::Value;

pub(super) async fn health(ctl: &Ctl) -> Result<Value, String> {
    let port = ctl
        .http_port
        .ok_or_else(|| "TELEGRAM_HTTP_PORT required".to_owned())?;
    let url = format!("http://127.0.0.1:{port}/healthz");
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())?;
    let bytes = client
        .get(url)
        .send()
        .await
        .map_err(|e| e.to_string())?
        .bytes()
        .await
        .map_err(|e| e.to_string())?;
    serde_json::from_slice(&bytes).map_err(|e| e.to_string())
}

pub(super) fn field(json: &Value, key: &str, default: Option<&str>) -> String {
    match json.get(key) {
        Some(Value::String(s)) => s.to_owned(),
        Some(v) if !v.is_null() => v.to_string(),
        Some(_) => default.unwrap_or("null").to_owned(),
        None => default.unwrap_or("undefined").to_owned(),
    }
}

pub(super) fn processes(pane_pids: &[&str], stdout: &str) -> Vec<String> {
    stdout
        .lines()
        .filter_map(|line| {
            let line = line.trim_start();
            let (pid, rest) = line.split_once(char::is_whitespace)?;
            let (ppid, command) = rest.trim_start().split_once(char::is_whitespace)?;
            if !pid.bytes().all(|b| b.is_ascii_digit()) || !ppid.bytes().all(|b| b.is_ascii_digit())
            {
                return None;
            }
            ((pane_pids.contains(&pid) || pane_pids.contains(&ppid)) && command.contains("claude"))
                .then(|| pid.to_owned())
        })
        .collect()
}

pub(super) async fn restart_command(ctl: &Ctl, a: &Asked) -> Result<String, String> {
    if a.member_hook.as_ref().is_some_and(|h| !h.current()) {
        return Err("主線或回合已變動".to_owned());
    }
    let how = super::restart(ctl, Some(a), None, true).await?;
    if let Some(h) = &a.member_hook {
        h.applied()
    }
    Ok(how)
}

pub(super) fn missing_session(stderr: &str) -> bool {
    let e = stderr.to_ascii_lowercase();
    e.contains("can't find session")
        || e.contains("no server running")
        || e.lines().any(|line| {
            line.split_once("error connecting to ")
                .is_some_and(|(_, rest)| rest.contains("no such file or directory"))
        })
}

#[cfg(any(test, target_os = "linux"))]
fn stat_start(stat: &str) -> Option<String> {
    let value = stat.rsplit_once(") ")?.1.split(' ').nth(19)?;
    (!value.is_empty() && value.bytes().all(|b| b.is_ascii_digit())).then(|| value.to_owned())
}

#[cfg(target_os = "linux")]
async fn start(pid: i32) -> Option<String> {
    stat_start(
        &tokio::fs::read_to_string(format!("/proc/{pid}/stat"))
            .await
            .ok()?,
    )
}
#[cfg(not(target_os = "linux"))]
async fn start(pid: i32) -> Option<String> {
    let (code, out, _) = execute(
        &["ps", "-o", "lstart=", "-p", &pid.to_string()],
        Duration::from_secs(3),
        &[("TZ", "UTC"), ("LC_ALL", "C")],
    )
    .await;
    (code == 0 && !out.trim().is_empty()).then(|| out.trim().to_owned())
}

fn signal(pid: i32, sig: i32) -> std::io::Result<()> {
    // pid was checked to be a positive process ID, never a process group.
    if unsafe { libc::kill(pid, sig) } == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

fn same_process(before: Option<&str>, after: Option<&str>) -> bool {
    before.is_none() || before == after
}

pub(super) async fn stop_pid(pid: i64) -> Result<String, String> {
    if pid <= 1 || pid == i64::from(std::process::id()) || pid > i64::from(i32::MAX) {
        return Err(format!("invalid main PID: {pid}"));
    }
    let pid = pid as i32;
    let started = start(pid).await;
    let result = async {
        signal(pid, libc::SIGTERM)?;
        tokio::time::sleep(Duration::from_secs(3)).await;
        let alive = match signal(pid, 0) {
            Ok(()) => true,
            Err(e) => e.raw_os_error() == Some(libc::EPERM),
        };
        if alive && same_process(started.as_deref(), start(pid).await.as_deref()) {
            signal(pid, libc::SIGKILL)?;
        }
        Ok::<(), std::io::Error>(())
    }
    .await;
    if let Err(e) = result {
        if e.raw_os_error() != Some(libc::ESRCH) {
            return Err(e.to_string());
        }
    }
    Ok(format!("old TUI pid: {pid}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn pid_guard_requires_unchanged_start_when_known() {
        for pid in [-42, 0, 1, i64::from(std::process::id()), i64::MAX] {
            assert_eq!(
                stop_pid(pid).await.unwrap_err(),
                format!("invalid main PID: {pid}")
            );
        }
        let stat = format!("45 (a) b) S {}12345 0", "0 ".repeat(18));
        assert_eq!(stat_start(&stat).as_deref(), Some("12345"));
        assert!(!same_process(Some("12345"), Some("54321")));
        assert!(!same_process(Some("12345"), None));
        assert!(same_process(None, Some("54321")));
        assert!(same_process(Some("12345"), Some("12345")));
    }
}
