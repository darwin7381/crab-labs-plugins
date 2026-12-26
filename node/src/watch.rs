//! watch_keep: long-running commands an agent leaves with the node.
//!
//! There is no wrapper process. A command is `/bin/sh -c` in its own process
//! group; a task sleeps on its exit, its deadline and its stop request. Output
//! goes to a file, so a command outlives a restart of the node: the next node
//! adopts it and is told of its exit by the kernel (pidfd or kqueue).

use std::{
    collections::HashMap,
    io::{Read, Seek, SeekFrom},
    os::unix::process::ExitStatusExt,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};

use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};

use crate::{now_ms, store::Store, Res};

pub const MAX_RUNNING: usize = 20;
const GRACE: Duration = Duration::from_secs(5);

pub struct Done {
    pub agent: String,
    pub id: String,
    pub name: String,
    pub how: &'static str,
    pub code: i32,
    pub tail: String,
}

#[derive(Clone)]
pub struct Watches {
    store: Store,
    dir: PathBuf,
    live: Arc<Mutex<HashMap<String, (String, oneshot::Sender<()>)>>>,
    done: mpsc::UnboundedSender<Done>,
}

enum End {
    Exit(i32),
    Timeout,
    Stopped,
}

impl Watches {
    pub async fn start(store: Store, dir: PathBuf) -> Res<(Self, mpsc::UnboundedReceiver<Done>)> {
        std::fs::create_dir_all(&dir)?;
        let (done, rx) = mpsc::unbounded_channel();
        let me = Self { store: store.clone(), dir, live: Arc::default(), done };
        let rows = store
            .call(|c| {
                let mut q = c.prepare("SELECT id, agent, name, deadline, pid, born FROM watch WHERE state = 'running'")?;
                let rows = q
                    .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, i64>(3)?, r.get::<_, i32>(4)?, r.get::<_, Option<i64>>(5)?)))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                Ok(rows)
            })
            .await?;
        for (id, agent, name, deadline, pid, born) in rows {
            me.adopt(id, agent, name, deadline, pid, born);
        }
        Ok((me, rx))
    }

    pub async fn run(&self, agent: &str, cwd: Option<&Path>, name: &str, command: &str, secs: u64) -> Res<String> {
        if self.live.lock().unwrap().values().filter(|(a, _)| a == agent).count() >= MAX_RUNNING {
            return Err(format!("already {MAX_RUNNING} watches running").into());
        }
        let id = new_id();
        let out = std::fs::File::create(self.dir.join(format!("{id}.out")))?;
        let mut cmd = tokio::process::Command::new("/bin/sh");
        // The trap leaves the exit code for a node that adopts this command after a restart.
        cmd.arg("-c").arg(format!("trap 'echo $? > \"$ONSEN_WATCH_EXIT\"' EXIT\n{command}"));
        cmd.stdin(Stdio::null()).stdout(out.try_clone()?).stderr(out).process_group(0).env_clear();
        for key in ["HOME", "PATH", "LANG", "LC_ALL", "USER", "LOGNAME", "SHELL", "TMPDIR", "TZ"] {
            if let Ok(v) = std::env::var(key) {
                cmd.env(key, v);
            }
        }
        cmd.env("ONSEN_WATCH_EXIT", self.dir.join(format!("{id}.exit")));
        if let Some(dir) = cwd {
            cmd.current_dir(dir);
        }
        let mut child = cmd.spawn()?;
        let pid = child.id().ok_or("the command ended before it started")? as i32;
        let (deadline, born) = (now_ms() + secs as i64 * 1000, start_time(pid));
        let row = (id.clone(), agent.to_string(), name.to_string(), command.to_string());
        self.store
            .call(move |c| {
                c.execute(
                    "INSERT INTO watch(id, agent, name, command, deadline, pid, born, started, state) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'running')",
                    rusqlite::params![row.0, row.1, row.2, row.3, deadline, pid, born, now_ms()],
                )
            })
            .await?;
        let (stop, stopped) = oneshot::channel();
        self.live.lock().unwrap().insert(id.clone(), (agent.to_string(), stop));
        let (me, id2, agent, name) = (self.clone(), id.clone(), agent.to_string(), name.to_string());
        tokio::spawn(async move {
            let end = tokio::select! {
                s = child.wait() => End::Exit(s.map(|s| s.code().unwrap_or(128 + s.signal().unwrap_or(0))).unwrap_or(-1)),
                _ = tokio::time::sleep(Duration::from_secs(secs)) => End::Timeout,
                _ = stopped => End::Stopped,
            };
            if !matches!(end, End::Exit(_)) {
                signal_group(pid, libc::SIGTERM);
                if tokio::time::timeout(GRACE, child.wait()).await.is_err() {
                    signal_group(pid, libc::SIGKILL);
                    let _ = child.wait().await;
                }
            }
            end_group(pid).await;
            me.finish(id2, agent, name, end).await;
        });
        Ok(id)
    }

    /// A command started by an earlier node. It is not our child, so its exit comes from the kernel, its code from the file.
    fn adopt(&self, id: String, agent: String, name: String, deadline: i64, pid: i32, born: Option<i64>) {
        let (stop, stopped) = oneshot::channel();
        self.live.lock().unwrap().insert(id.clone(), (agent.clone(), stop));
        let me = self.clone();
        tokio::spawn(async move {
            let ours = alive(pid) && born.is_some() && start_time(pid) == born;
            let mut end = End::Exit(-1);
            if ours {
                let left = Duration::from_millis((deadline - now_ms()).max(0) as u64);
                end = tokio::select! {
                    _ = wait_exit(pid) => End::Exit(-1),
                    _ = tokio::time::sleep(left) => End::Timeout,
                    _ = stopped => End::Stopped,
                };
                // Signal only while the start time still proves the group is this command's.
                if !matches!(end, End::Exit(_)) && start_time(pid) == born {
                    signal_group(pid, libc::SIGTERM);
                    if tokio::time::timeout(GRACE, wait_exit(pid)).await.is_err() && start_time(pid) == born {
                        signal_group(pid, libc::SIGKILL);
                    }
                }
            }
            if let End::Exit(_) = end {
                let code = std::fs::read_to_string(me.dir.join(format!("{id}.exit"))).ok().and_then(|s| s.trim().parse().ok());
                end = End::Exit(code.unwrap_or(-1));
            }
            me.finish(id, agent, name, end).await;
        });
    }

    async fn finish(&self, id: String, agent: String, name: String, end: End) {
        let (how, code) = match end {
            End::Exit(code) => ("exit", code),
            End::Timeout => ("timeout", 124),
            End::Stopped => ("stopped", 143),
        };
        let out = self.dir.join(format!("{id}.out"));
        let tail = tokio::task::spawn_blocking(move || tail_of(&out)).await.unwrap_or_default();
        let _ = std::fs::remove_file(self.dir.join(format!("{id}.out")));
        let _ = std::fs::remove_file(self.dir.join(format!("{id}.exit")));
        self.live.lock().unwrap().remove(&id);
        let row = id.clone();
        if let Err(e) = self.store.call(move |c| c.execute("UPDATE watch SET state = 'ended', exit_code = ?1, ended = ?2 WHERE id = ?3", rusqlite::params![code, now_ms(), row])).await {
            tracing::error!("watch {id}: the end could not be stored: {e}");
        }
        let _ = self.done.send(Done { agent, id, name, how, code, tail });
    }

    pub fn stop(&self, agent: &str, id: &str) -> bool {
        let mut live = self.live.lock().unwrap();
        match live.get(id) {
            Some((owner, _)) if owner == agent => live.remove(id).is_some_and(|(_, stop)| stop.send(()).is_ok()),
            _ => false,
        }
    }

    pub async fn list(&self, agent: &str) -> Res<Vec<Value>> {
        let agent = agent.to_string();
        self.store
            .call(move |c| {
                let mut q = c.prepare("SELECT id, name, started, deadline FROM watch WHERE agent = ?1 AND state = 'running' ORDER BY started")?;
                let rows = q
                    .query_map([agent], |r| Ok(json!({ "id": r.get::<_, String>(0)?, "name": r.get::<_, String>(1)?, "started_ms": r.get::<_, i64>(2)?, "deadline_ms": r.get::<_, i64>(3)? })))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                Ok(rows)
            })
            .await
    }

    pub fn running(&self) -> usize {
        self.live.lock().unwrap().len()
    }
}

fn new_id() -> String {
    let mut b = [0u8; 8];
    let _ = std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut b));
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// The last 12 lines within the last 4 KiB of the output.
fn tail_of(path: &Path) -> String {
    let Ok(mut f) = std::fs::File::open(path) else { return String::new() };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let _ = f.seek(SeekFrom::Start(len.saturating_sub(4096)));
    let mut buf = Vec::new();
    let _ = f.read_to_end(&mut buf);
    let text = String::from_utf8_lossy(&buf);
    let lines: Vec<&str> = text.lines().collect();
    lines[lines.len().saturating_sub(12)..].join("\n")
}

fn signal_group(pgid: i32, sig: i32) {
    unsafe { libc::killpg(pgid, sig) };
}

fn alive(pid: i32) -> bool {
    unsafe { libc::kill(pid, 0) == 0 }
}

/// After the leader is gone, later stages of a pipeline can live on in its group.
async fn end_group(pgid: i32) {
    if unsafe { libc::killpg(pgid, 0) } != 0 {
        return;
    }
    signal_group(pgid, libc::SIGTERM);
    for _ in 0..50 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        if unsafe { libc::killpg(pgid, 0) } != 0 {
            return;
        }
    }
    signal_group(pgid, libc::SIGKILL);
}

/// When the process started, in the kernel's own units. A pid alone can be reused; pid and start time cannot.
#[cfg(target_os = "linux")]
fn start_time(pid: i32) -> Option<i64> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    stat.rsplit_once(')')?.1.split_whitespace().nth(19)?.parse().ok()
}

#[cfg(target_os = "macos")]
fn start_time(pid: i32) -> Option<i64> {
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    let n = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, &mut info as *mut _ as *mut libc::c_void, size) };
    (n == size).then(|| info.pbi_start_tvsec as i64 * 1_000_000 + info.pbi_start_tvusec as i64)
}

/// Sleeps until the process is gone, woken by the kernel.
#[cfg(target_os = "linux")]
async fn wait_exit(pid: i32) {
    use std::os::fd::{FromRawFd, OwnedFd};
    let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) } as i32;
    if fd < 0 {
        return;
    }
    let fd = unsafe { OwnedFd::from_raw_fd(fd) };
    if let Ok(ready) = tokio::io::unix::AsyncFd::with_interest(fd, tokio::io::Interest::READABLE) {
        let _ = ready.readable().await;
    }
}

#[cfg(target_os = "macos")]
async fn wait_exit(pid: i32) {
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    let kq = unsafe { libc::kqueue() };
    if kq < 0 {
        return;
    }
    let kq = unsafe { OwnedFd::from_raw_fd(kq) };
    // The event record holds a raw pointer: it must be gone before this task sleeps, or the task could not move between threads.
    let registered = {
        let mut ev: libc::kevent = unsafe { std::mem::zeroed() };
        ev.ident = pid as libc::uintptr_t;
        ev.filter = libc::EVFILT_PROC;
        ev.flags = libc::EV_ADD | libc::EV_ONESHOT;
        ev.fflags = libc::NOTE_EXIT;
        let r = unsafe { libc::kevent(kq.as_raw_fd(), &ev, 1, std::ptr::null_mut(), 0, std::ptr::null()) };
        r >= 0
    };
    if !registered {
        return;
    }
    if let Ok(ready) = tokio::io::unix::AsyncFd::with_interest(kq, tokio::io::Interest::READABLE) {
        let _ = ready.readable().await;
    }
}
