//! Registry evidence can repair a missed start. A saved phase alone cannot.
use super::pf7_registration::{alive, project, read, valid};
use super::*;
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    time::SystemTime,
};

#[derive(Default)]
pub(super) struct Gap {
    since: Option<i64>,
    open: Option<bool>,
}
impl Gap {
    fn changed(&mut self, now: i64, issue: bool) -> bool {
        if self.open == Some(true) {
            return false;
        }
        if !issue {
            self.since = None;
            return false;
        }
        if now - *self.since.get_or_insert(now) < 60_000 {
            return false;
        }
        self.open = Some(true);
        true
    }
    fn clear(&mut self) -> bool {
        self.since = None;
        self.open.replace(false) != Some(false)
    }
}
pub(crate) struct Candidate {
    sid: String,
    pid: i64,
    why: Option<&'static str>,
}
fn comparable(a: &str, b: &str) -> Option<bool> {
    let normal = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ");
    let (a, b) = (normal(a), normal(b));
    if a.is_empty() || b.is_empty() {
        return None;
    }
    if a == b {
        return Some(true);
    }
    let ticks = |s: &str| s.bytes().all(|c| c.is_ascii_digit());
    if ticks(&a) || ticks(&b) {
        return (ticks(&a) && ticks(&b)).then_some(false);
    }
    let date = |s: &str| -> Option<i64> {
        if let Some(v) = crate::render::parse_iso(s) {
            return Some(v);
        }
        let parts: Vec<_> = s.split_whitespace().collect();
        if parts.len() != 5 {
            return None;
        }
        let month = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec"
            .split(' ')
            .position(|m| m == parts[1])?
            + 1;
        let day = parts[2].parse::<u32>().ok()?;
        crate::render::parse_iso(&format!("{}-{month:02}-{day:02}T{}Z", parts[4], parts[3]))
    };
    Some(date(&a)?.abs_diff(date(&b)?) <= 2000)
}

#[derive(Default)]
struct Files {
    cache: HashMap<PathBuf, (SystemTime, u64, Value)>,
    bad: Vec<String>,
    unsettled: HashSet<i64>,
}
fn same(ws: &Path, cwd: &str) -> bool {
    if Path::new(cwd) == ws {
        return true;
    }
    let (Ok(a), Ok(b)) = (ws.canonicalize(), Path::new(cwd).canonicalize()) else {
        return false;
    };
    a == b
}
fn mine(row: &Value, ws: &Path) -> bool {
    row["kind"] == "interactive"
        && row["entrypoint"] != "sdk-cli"
        && row["cwd"].as_str().is_some_and(|s| same(ws, s))
}
fn entry(v: &Value) -> bool {
    v["pid"].as_i64().is_some_and(|n| n > 0)
        && ["sessionId", "cwd", "kind", "status"]
            .iter()
            .all(|k| v[k].is_string())
}
impl Files {
    fn load(&mut self, dir: &Path, ws: &Path) -> Vec<Value> {
        self.bad.clear();
        self.unsettled.clear();
        let mut seen = HashSet::new();
        let mut rows = vec![];
        for f in fs::read_dir(dir).into_iter().flatten().flatten() {
            let name = f.file_name().to_string_lossy().to_string();
            let Some(pid) = name
                .strip_suffix(".json")
                .filter(|s| s.bytes().all(|b| b.is_ascii_digit()))
                .and_then(|s| s.parse::<i64>().ok())
            else {
                continue;
            };
            let path = f.path();
            seen.insert(path.clone());
            let Ok(m) = f.metadata() else { continue };
            let Ok(at) = m.modified() else { continue };
            let age = at.elapsed().unwrap_or_default().as_millis();
            if !self
                .cache
                .get(&path)
                .is_some_and(|c| c.0 == at && c.1 == m.len())
            {
                match fs::read(&path)
                    .ok()
                    .and_then(|data| serde_json::from_slice(&data).ok())
                {
                    None => {
                        if let Some((_, _, old)) = self.cache.get(&path).filter(|c| entry(&c.2)) {
                            rows.push(old.clone())
                        }
                        continue;
                    }
                    Some(row) => {
                        self.cache.insert(path.clone(), (at, m.len(), row));
                    }
                }
            }
            let row = &self.cache[&path].2;
            let valid = entry(row);
            if mine(row, ws)
                && (!valid
                    || !matches!(
                        row["status"].as_str(),
                        Some("idle" | "busy" | "waiting" | "shell")
                    )
                    || !row["procStart"].is_string())
            {
                if age < 5000 {
                    self.cache.remove(&path);
                    continue;
                }
                self.bad.push(name);
                if age < 60_000 {
                    self.unsettled.insert(pid);
                }
            }
            if valid {
                rows.push(row.clone())
            }
        }
        self.cache.retain(|path, _| seen.contains(path));
        rows
    }
}
fn pick<'a>(
    rows: &'a [Value],
    ws: &Path,
    tmux: Option<&str>,
    want: Option<&str>,
    target: Option<(i64, &str)>,
) -> Option<&'a Value> {
    if let Some((pid, sid)) = target {
        return rows
            .iter()
            .find(|v| v["pid"] == pid && v["sessionId"] == sid);
    }
    let mut candidates = rows
        .iter()
        .filter(|v| {
            mine(v, ws)
                && tmux.is_none_or(|tm| {
                    v["tmux"]
                        .as_str()
                        .is_none_or(|s| s.split(':').next() == Some(tm))
                })
        })
        .collect::<Vec<_>>();
    if let Some(named) = want.and_then(|sid| candidates.iter().find(|v| v["sessionId"] == sid)) {
        return Some(named);
    }
    candidates.sort_by_key(|v| {
        std::cmp::Reverse((
            alive(v["pid"].as_i64().unwrap_or_default()),
            v["startedAt"].as_i64().unwrap_or(0),
        ))
    });
    candidates.first().copied()
}
async fn candidate(row: Value) -> Option<Candidate> {
    let pid = row["pid"].as_i64()?;
    if !alive(pid) {
        return None;
    }
    #[cfg(target_os = "linux")]
    let os = crate::pf7_proc::stat(pid, 19);
    #[cfg(not(target_os = "linux"))]
    let os = crate::pf7_proc::run("ps", &["-o", "lstart=", "-p", &pid.to_string()]).await;
    let why = match os.and_then(|start| comparable(&start, row["procStart"].as_str()?)) {
        Some(true) => None,
        Some(false) => Some("procStart mismatch"),
        None => Some("procStart unavailable or incomparable"),
    };
    Some(Candidate {
        sid: row["sessionId"].as_str()?.into(),
        pid,
        why,
    })
}

#[cfg(target_os = "linux")]
fn changes(path: &Path) -> Option<tokio::io::unix::AsyncFd<std::os::fd::OwnedFd>> {
    use std::os::{
        fd::{AsRawFd, FromRawFd, OwnedFd},
        unix::ffi::OsStrExt,
    };
    let name = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    let fd = unsafe { libc::inotify_init1(libc::IN_CLOEXEC | libc::IN_NONBLOCK) };
    if fd < 0 {
        return None;
    }
    let owned = unsafe { OwnedFd::from_raw_fd(fd) };
    let mask = libc::IN_CLOSE_WRITE | libc::IN_MOVED_TO | libc::IN_DELETE | libc::IN_DELETE_SELF;
    if unsafe { libc::inotify_add_watch(owned.as_raw_fd(), name.as_ptr(), mask) } < 0 {
        return None;
    }
    // OwnedFd is moved into the registration and cannot be closed independently.
    unsafe { tokio::io::unix::AsyncFd::register(owned) }.ok()
}
pub(super) fn watch(agent: &Agent) {
    let Some(ws) = agent.deps.workspace.clone() else {
        return;
    };
    let tmux = agent.deps.tmux.clone();
    let dir = agent
        .deps
        .settings
        .as_ref()
        .and_then(|a| a.onsen_sessions_dir.clone())
        .unwrap_or_else(|| {
            PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".claude/sessions")
        });
    let tx = agent.tx.clone();
    tokio::spawn(async move {
        let mut files = Files::default();
        let mut tick = tokio::time::interval(Duration::from_secs(5));
        #[cfg(target_os = "linux")]
        let mut watcher = changes(&dir);
        loop {
            #[cfg(target_os = "linux")]
            tokio::select! {
                _=tick.tick()=>if watcher.is_none(){watcher=changes(&dir)},
                _=async{
                    use std::os::fd::AsRawFd;
                    let Some(w)=&watcher else{return std::future::pending().await};
                    if let Ok(mut guard)=w.readable().await{
                        let mut buf=[0u8;8192];
                        unsafe{libc::read(w.as_raw_fd(),buf.as_mut_ptr().cast(),buf.len())};
                        guard.clear_ready();
                    }
                }=>{}
            }
            #[cfg(not(target_os = "linux"))]
            tick.tick().await;
            let want = read(&ws, "main-expected");
            let rows = files.load(&dir, &ws);
            let chosen = pick(&rows, &ws, tmux.as_deref(), want.as_deref(), None);
            let candidate = match chosen {
                Some(r) => candidate(r.clone()).await,
                None => None,
            };
            if tx.send(Msg::Registry(candidate)).await.is_err() {
                break;
            }
        }
    });
}
impl Agent {
    fn page(&self, mut body: Value) {
        let (Some(member), Some(base)) = (self.deps.member.clone(), self.deps.btcc_base.clone())
        else {
            return;
        };
        body["machine"] = json!(self.deps.machine);
        tokio::spawn(async move {
            if !member.registry_alert(&base, body).await {
                tracing::warn!("{}: registry alert failed", member.name)
            }
        });
    }
    pub(super) fn registration_clear(&mut self) {
        if self.gap.clear() {
            self.page(json!({"state":"clear"}))
        }
    }
    pub(super) async fn registry_changed(&mut self, candidate: Option<Candidate>) {
        self.dead_main().await;
        if self.main_pid.is_some() {
            return;
        }
        let now = now_ms();
        let Some(Candidate { sid, pid, why }) = candidate else {
            self.gap.changed(now, false);
            return;
        };
        let why = if let Some(issue) = why {
            issue
        } else if !self.expected().contains(&sid) {
            "not expected (main-expected)"
        } else if !valid(&sid) {
            "adoption refused"
        } else {
            let path = self.deps.workspace.as_ref().map(|ws| {
                project(ws, self.deps.settings.as_ref())
                    .join(format!("{sid}.jsonl"))
                    .to_string_lossy()
                    .to_string()
            });
            let hook = HookEvent {
                pid: Some(pid),
                session_id: Some(sid.clone()),
                source: Some("adopt".into()),
                transcript_path: path,
                ..Default::default()
            };
            if self.register(&hook).await == Answer::Session(true) {
                return;
            }
            "adoption refused"
        };
        if self.gap.changed(now, true) {
            self.page(json!({"state":"open","session":sid.chars().take(64).collect::<String>(),"pid":pid,"why":why}));
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn starts_and_one_page_per_gap() {
        assert_eq!(comparable(" 100 ", "101"), Some(false));
        assert_eq!(comparable("100", "Jan 1"), None);
        assert_eq!(
            comparable("Thu Jan  1 12:00:01 2026", "Thu Jan 1 12:00:03 2026"),
            Some(true)
        );
        let mut g = Gap::default();
        assert_eq!(
            [0, 55, 60, 65].map(|s| g.changed(s * 1000, true)),
            [false, false, true, false]
        );
        assert!(g.clear());
        assert!(!g.clear());
        let rows = [
            json!({"kind":"interactive","cwd":"/lab","sessionId":"A","status":"busy","pid":700}),
            json!({"kind":"interactive","cwd":"/lab","sessionId":"B","pid":701,"entrypoint":"sdk-cli"}),
        ];
        assert_eq!(
            pick(&rows, Path::new("/lab"), None, Some("A"), None).unwrap()["pid"],
            700
        );
    }
}
