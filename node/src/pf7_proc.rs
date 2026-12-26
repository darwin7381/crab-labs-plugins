//! Socket facts belong to one accepted connection, including HTTP keep-alive.
use axum::{extract::connect_info::Connected, serve::IncomingStream};
use std::{fs, path::Path, sync::Arc};
use tokio::sync::OnceCell;

#[derive(Clone)]
pub struct Socket {
    client: u16,
    server: u16,
    holder: Arc<OnceCell<i64>>,
    owner: Arc<OnceCell<i64>>,
}

impl Connected<IncomingStream<'_, tokio::net::TcpListener>> for Socket {
    fn connect_info(stream: IncomingStream<'_, tokio::net::TcpListener>) -> Self {
        Self {
            client: stream.remote_addr().port(),
            server: stream.io().local_addr().map(|a| a.port()).unwrap_or(0),
            holder: Default::default(),
            owner: Default::default(),
        }
    }
}

impl Socket {
    /// No connection behind the call: one made inside the process.
    pub fn none() -> Self {
        Self { client: 0, server: 0, holder: Default::default(), owner: Default::default() }
    }
    pub async fn holder(&self) -> Option<i64> {
        let (client, server) = (self.client, self.server);
        if client == 0 || server == 0 {
            return None;
        }
        self.holder
            .get_or_try_init(|| async {
                #[cfg(target_os = "linux")]
                return tokio::task::spawn_blocking(move || {
                    linux_peer(Path::new("/proc"), client, server)
                })
                .await
                .ok()
                .flatten()
                .ok_or(());
                #[cfg(target_os = "macos")]
                return lsof(
                    &run(
                        "lsof",
                        &[
                            "-nP",
                            "-w",
                            &format!("-iTCP:{client}"),
                            "-sTCP:ESTABLISHED",
                            "-Fpn",
                        ],
                    )
                    .await
                    .ok_or(())?,
                    client,
                    server,
                )
                .ok_or(());
                #[cfg(not(any(target_os = "linux", target_os = "macos")))]
                Err(())
            })
            .await
            .ok()
            .copied()
    }
    pub async fn claude(&self) -> Option<i64> {
        self.owner
            .get_or_try_init(|| async {
                let holder = self.holder().await.ok_or(())?;
                #[cfg(target_os = "linux")]
                return tokio::task::spawn_blocking(move || ancestor(holder, linux_facts))
                    .await
                    .ok()
                    .flatten()
                    .ok_or(());
                #[cfg(target_os = "macos")]
                {
                    let mut pid = holder;
                    for _ in 0..24 {
                        if pid <= 1 {
                            break;
                        }
                        let fact = |field: &'static str| async move {
                            let out = run("ps", &["-o", field, "-p", &pid.to_string()]).await?;
                            first(&out).map(str::to_owned)
                        };
                        let cmd = fact("command=").await.unwrap_or_default();
                        if is_claude(
                            cmd.split_whitespace().next().unwrap_or_default(),
                            &fact("comm=").await.unwrap_or_default(),
                        ) {
                            return Ok(pid);
                        }
                        pid = fact("ppid=").await.and_then(|s| s.parse().ok()).ok_or(())?;
                    }
                    Err(())
                }
                #[cfg(not(any(target_os = "linux", target_os = "macos")))]
                Err(())
            })
            .await
            .ok()
            .copied()
    }
}

#[cfg(not(target_os = "linux"))]
pub async fn run(cmd: &str, args: &[&str]) -> Option<String> {
    let path = ["/usr/sbin", "/usr/bin", "/bin", "/sbin"]
        .into_iter()
        .map(|d| Path::new(d).join(cmd))
        .find(|p| p.exists())
        .unwrap_or_else(|| cmd.into());
    let out = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        tokio::process::Command::new(path)
            .args(args)
            .env("LC_ALL", "C")
            .env("TZ", "UTC")
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    out.status.code()?;
    Some(String::from_utf8_lossy(&out.stdout).into_owned())
}
#[cfg(any(target_os = "macos", test))]
fn first(text: &str) -> Option<&str> {
    text.lines().map(str::trim).find(|s| !s.is_empty())
}
#[cfg(any(target_os = "macos", test))]
fn lsof(text: &str, client: u16, server: u16) -> Option<i64> {
    let mut pid = None;
    for line in text.lines() {
        if let Some(id) = line.strip_prefix('p') {
            pid = id.parse::<i64>().ok().filter(|p| *p > 0);
            continue;
        }
        let Some((a, b)) = line.strip_prefix('n').and_then(|n| n.split_once("->")) else {
            continue;
        };
        let port = |s: &str| s.rsplit_once(':')?.1.parse::<u16>().ok();
        if pid.is_some() && port(a) == Some(client) && port(b) == Some(server) {
            return pid;
        }
    }
    None
}
fn linux_peer(root: &Path, client: u16, server: u16) -> Option<i64> {
    let (src, dst) = (format!("{client:04X}"), format!("{server:04X}"));
    let inode = ["net/tcp", "net/tcp6"].into_iter().find_map(|file| {
        let rows = fs::read_to_string(root.join(file)).ok()?;
        rows.lines().skip(1).find_map(|row| {
            let cols: Vec<_> = row.split_ascii_whitespace().take(10).collect();
            (cols.len() == 10
                && cols[1].rsplit(':').next() == Some(&src)
                && cols[2].rsplit(':').next() == Some(&dst))
            .then(|| cols[9].to_string())
        })
    })?;
    let want = format!("socket:[{inode}]");
    for p in fs::read_dir(root).ok()?.flatten() {
        let Ok(id) = p.file_name().to_string_lossy().parse::<i64>() else {
            continue;
        };
        let Ok(fds) = fs::read_dir(p.path().join("fd")) else {
            continue;
        };
        if fds
            .flatten()
            .any(|fd| fs::read_link(fd.path()).is_ok_and(|t| t == Path::new(&want)))
        {
            return Some(id);
        }
    }
    None
}

pub fn stat(pid: i64, index: usize) -> Option<String> {
    fs::read_to_string(format!("/proc/{pid}/stat"))
        .ok()?
        .rsplit_once(") ")?
        .1
        .split_whitespace()
        .nth(index)
        .map(str::to_owned)
}
fn linux_facts(pid: i64) -> (String, String, Option<i64>) {
    let argv = fs::read(format!("/proc/{pid}/cmdline")).unwrap_or_default();
    let exe = fs::read_link(format!("/proc/{pid}/exe")).unwrap_or_default();
    (
        String::from_utf8_lossy(argv.split(|b| *b == 0).next().unwrap_or_default()).to_string(),
        exe.to_string_lossy().to_string(),
        stat(pid, 1).and_then(|p| p.parse().ok()),
    )
}
fn is_claude(arg: &str, exe: &str) -> bool {
    let matches = |s: &str| s == "claude" || s.ends_with("/claude");
    matches(arg) || matches(exe) || exe.contains("/claude/versions/")
}
fn ancestor(mut pid: i64, facts: impl Fn(i64) -> (String, String, Option<i64>)) -> Option<i64> {
    for _ in 0..24 {
        if pid <= 1 {
            break;
        }
        let (arg, exe, parent) = facts(pid);
        if is_claude(&arg, &exe) {
            return Some(pid);
        }
        pid = parent?;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn socket_direction_and_ancestry() {
        let path = std::env::temp_dir().join(crate::onsen::uuid());
        fs::create_dir_all(path.join("net")).unwrap();
        fs::create_dir_all(path.join("801/fd")).unwrap();
        fs::write(path.join("net/tcp6"),format!("header\n0: 0:{:04X} 0:{:04X} a b c d e f 12\n1: 0:{:04X} 0:{:04X} a b c d e f 13\n",52344,17630,52344,17631)).unwrap();
        std::os::unix::fs::symlink("socket:[13]", path.join("801/fd/5")).unwrap();
        assert_eq!(linux_peer(&path, 52344, 17630), None);
        assert_eq!(linux_peer(&path, 52344, 17631), Some(801));
        fs::remove_dir_all(path).unwrap();
        assert_eq!(
            ancestor(801, |p| if p == 801 {
                ("helper".into(), "".into(), Some(700))
            } else {
                ("".into(), "/opt/claude/versions/2".into(), None)
            }),
            Some(700)
        );
        assert_eq!(ancestor(100, |p| ("".into(), "".into(), Some(p - 1))), None);
        assert_eq!(
            lsof(
                "p91\nn[::1]:17631->[::1]:52344\np700\nn[::1]:52344->[::1]:17631",
                52344,
                17631
            ),
            Some(700)
        );
        assert_eq!(first(" \n  700 \n 91"), Some("700"));
    }
}
