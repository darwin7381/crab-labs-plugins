//! A7–A8. The listing is shared by lock and cache on disk, while the
//! selection, connections and evidence of death belong to one agent.
use super::settings::{helper_settings, list_args, Manifests, SecretSource};
use crate::{now_ms, onsen::iso};
use futures_util::{
    future::{BoxFuture, Shared},
    FutureExt,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::{Duration, UNIX_EPOCH},
};
use tokio::{
    io::AsyncReadExt,
    process::Command,
    time::{sleep, timeout},
};

pub fn with_deadline(bin: &str, args: &[String], seconds: f64) -> (String, Vec<String>) {
    if let Some(p) = ["/usr/bin/perl", "/bin/perl", "/usr/local/bin/perl"]
        .into_iter()
        .find(|p| Path::new(p).exists())
    {
        let mut a = vec![
            "-e".into(),
            "alarm shift; exec @ARGV or exit 127".into(),
            seconds.ceil().max(1.).to_string(),
            bin.into(),
        ];
        a.extend_from_slice(args);
        (p.into(), a)
    } else {
        (bin.into(), args.to_vec())
    }
}
pub async fn run_cli(
    bin: &str,
    args: &[String],
    ms: u64,
    max: usize,
    spawn: impl FnOnce(u32),
) -> Option<String> {
    let mut child = Command::new(bin)
        .args(args)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    if let Some(pid) = child.id() {
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| spawn(pid)));
    }
    let mut out = vec![];
    timeout(Duration::from_millis(ms), async {
        child
            .stdout
            .take()?
            .take(max as u64 + 1)
            .read_to_end(&mut out)
            .await
            .ok()?;
        if out.len() > max || !child.wait().await.ok()?.success() {
            return None;
        }
        Some(String::from_utf8_lossy(&out).into_owned())
    })
    .await
    .ok()
    .flatten()
}
fn alive(pid: i32) -> bool {
    pid > 0
        && (unsafe { libc::kill(pid, 0) } == 0
            || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM))
}
async fn agents_run(pid: i32) -> bool {
    run_cli(
        "ps",
        &["-o".into(), "command=".into(), "-p".into(), pid.to_string()],
        3000,
        4 * 1024 * 1024,
        |_| {},
    )
    .await
    .is_some_and(|s| s.contains("agents") && s.contains("--json"))
}
fn read(path: &Path) -> Value {
    fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}
fn pid_of(j: &Value) -> Option<i32> {
    j["pid"].as_i64()?.try_into().ok()
}
fn mtime(p: &Path) -> Option<f64> {
    Some(
        p.metadata()
            .ok()?
            .modified()
            .ok()?
            .duration_since(UNIX_EPOCH)
            .ok()?
            .as_secs_f64()
            * 1000.,
    )
}
const LOCK: &str = "agents-cli.lock";
const RUN: &str = "agents-cli.run";
const CACHE: &str = "agents-cli.json";

struct Lease {
    dir: PathBuf,
    token: String,
}
impl Drop for Lease {
    fn drop(&mut self) {
        for n in [RUN, LOCK] {
            let path = self.dir.join(n);
            if read(&path)["token"] == self.token {
                let _ = fs::remove_file(path);
            }
        }
    }
}
type Listing = Shared<BoxFuture<'static, Option<String>>>;
pub struct SharedCli {
    pub dir: PathBuf,
    command: Box<dyn Fn() -> Option<(String, Vec<String>)> + Send + Sync>,
    inflight: Mutex<Option<Listing>>,
    clock: fn() -> i64,
}
impl SharedCli {
    pub fn new(
        dir: PathBuf,
        command: impl Fn() -> Option<(String, Vec<String>)> + Send + Sync + 'static,
    ) -> Arc<Self> {
        Arc::new(Self {
            dir,
            command: Box::new(command),
            inflight: Mutex::default(),
            clock: now_ms,
        })
    }
    pub fn for_agent(
        a: &crate::config::AgentConf,
        home: &Path,
        manifests: Arc<Manifests>,
        secrets: Arc<dyn SecretSource>,
    ) -> Option<Arc<Self>> {
        if a.onsen_registry_cli.as_deref() == Some("0") {
            return None;
        }
        let ws = a
            .workspace
            .clone()
            .or_else(|| a.tg_state_dir.as_ref()?.parent().map(Path::to_owned))?;
        let hint = a.tmux.clone().or_else(|| a.lanes_agent.clone());
        let lanes = a.lanes_dir.clone().unwrap_or_else(|| ws.join(".lanes"));
        let dir = a
            .onsen_shared_dir
            .clone()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| home.join(".claude/onsen-shared"));
        let bin = a
            .onsen_claude_bin
            .clone()
            .filter(|s| !s.is_empty())
            .or_else(|| {
                [
                    home.join(".local/bin/claude"),
                    "/opt/homebrew/bin/claude".into(),
                    "/usr/local/bin/claude".into(),
                ]
                .into_iter()
                .find(|p| p.exists())
                .map(|p| p.to_string_lossy().into_owned())
            })
            .unwrap_or_else(|| "claude".into());
        let home = home.to_owned();
        Some(Self::new(dir, move || {
            let p = manifests.prepare(&ws, hint.as_deref(), &home).ok()?;
            let settings = helper_settings(p.as_deref(), &lanes, secrets.as_ref()).ok()?;
            Some(with_deadline(&bin, &list_args(settings.as_deref()), 15.))
        }))
    }
    fn cached(&self, since: i64) -> Option<Option<String>> {
        let j = read(&self.dir.join(CACHE));
        (j["at"].as_f64()? >= since as f64).then(|| j["out"].as_str().map(String::from))
    }
    fn takeover(&self, token: &Value) -> bool {
        let path = self.dir.join(LOCK);
        let tmp = self.dir.join(format!(
            "{LOCK}.takeover.{}.{}",
            std::process::id(),
            crate::onsen::hex(3)
        ));
        if fs::rename(&path, &tmp).is_err() {
            return false;
        }
        let matched = &read(&tmp)["token"] == token;
        if !matched {
            let _ = fs::hard_link(&tmp, path);
        }
        let _ = fs::remove_file(tmp);
        matched
    }
    async fn end_run(&self, token: &Value) {
        let path = self.dir.join(RUN);
        let run = read(&path);
        let Some(pid) = pid_of(&run).filter(|_| &run["token"] == token) else {
            return;
        };
        if pid > 1
            && alive(pid)
            && agents_run(pid).await
            && unsafe { libc::kill(pid, libc::SIGKILL) } == 0
        {
            for _ in 0..150 {
                if !alive(pid) {
                    break;
                }
                sleep(Duration::from_millis(20)).await
            }
        }
        if &read(&path)["token"] == token {
            let _ = fs::remove_file(path);
        }
    }
    async fn lock(&self) -> Option<Lease> {
        let path = self.dir.join(LOCK);
        let token = format!("{}.{}", std::process::id(), crate::onsen::hex(4));
        for _ in 0..2 {
            match fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
            {
                Ok(mut f) => {
                    let lease = Lease {
                        dir: self.dir.clone(),
                        token,
                    };
                    write!(
                        f,
                        "{}",
                        json!({"pid":std::process::id(),"token":lease.token,"at":(self.clock)()})
                    )
                    .ok()?;
                    return Some(lease);
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    let Some(m) = mtime(&path) else { continue };
                    let j = read(&path);
                    let age = (self.clock)() as f64 - j["at"].as_f64().unwrap_or(m);
                    if !(age > 60000. || age > 25000. && pid_of(&j).is_some_and(|pid| !alive(pid)))
                    {
                        return None;
                    }
                    self.end_run(&j["token"]).await;
                    if !self.takeover(&j["token"]) {
                        return None;
                    }
                }
                Err(_) => return None,
            }
        }
        None
    }
    async fn do_read(self: &Arc<Self>, since: i64) -> Option<String> {
        let _ = fs::create_dir_all(&self.dir);
        let until = (self.clock)() + 40000;
        loop {
            if let Some(r) = self.cached(since) {
                return r;
            }
            if let Some(lease) = self.lock().await {
                if let Some(r) = self.cached(since) {
                    return r;
                }
                let at = (self.clock)();
                let this = self.clone();
                let cmd = tokio::task::spawn_blocking(move || (this.command)())
                    .await
                    .ok()
                    .flatten();
                let out = if let Some((bin, args)) = cmd {
                    run_cli(&bin, &args, 18000, 4 * 1024 * 1024, |pid| {
                        let _ = fs::write(
                            self.dir.join(RUN),
                            json!({"token":lease.token,"pid":pid,"at":(self.clock)()}).to_string(),
                        );
                    })
                    .await
                } else {
                    None
                };
                let tmp = self.dir.join(format!("{CACHE}.{}.tmp", std::process::id()));
                let _ = fs::write(&tmp, json!({"at":at,"out":out}).to_string())
                    .and_then(|_| fs::rename(&tmp, self.dir.join(CACHE)));
                return out;
            }
            if (self.clock)() >= until {
                return None;
            }
            sleep(Duration::from_millis(200)).await
        }
    }
    pub fn read(self: &Arc<Self>, since: i64) -> Listing {
        let mut busy = self.inflight.lock().unwrap();
        if let Some(task) = &*busy {
            return task.clone();
        }
        let this = self.clone();
        let task = tokio::spawn(async move {
            let result = std::panic::AssertUnwindSafe(this.do_read(since))
                .catch_unwind()
                .await
                .ok()
                .flatten();
            *this.inflight.lock().unwrap() = None;
            result
        });
        let result = async move { task.await.ok().flatten() }.boxed().shared();
        *busy = Some(result.clone());
        result
    }
    pub async fn cli_entries<T>(
        self: &Arc<Self>,
        since: i64,
        reg_entry: impl Fn(&Value) -> Option<T>,
    ) -> Option<Vec<T>> {
        let raw = self.read(since).await?;
        let a: Vec<Value> = serde_json::from_str(&raw).ok()?;
        Some(a.iter().filter_map(reg_entry).collect())
    }
}

pub fn transcript_dir(home: &Path, workspace: &Path) -> PathBuf {
    home.join(".claude/projects").join(
        workspace
            .to_string_lossy()
            .encode_utf16()
            .map(|c| {
                if c <= 127 && (c as u8).is_ascii_alphanumeric() {
                    c as u8 as char
                } else {
                    '-'
                }
            })
            .collect::<String>(),
    )
}
fn json_files(dir: &Path) -> impl Iterator<Item = PathBuf> {
    fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().ends_with(".jsonl"))
        .map(|e| e.path())
}
pub fn newest_jsonl(dir: &Path) -> Option<PathBuf> {
    let mut best = None;
    for p in json_files(dir) {
        if let Some(m) = mtime(&p) {
            if best.as_ref().is_none_or(|(at, _)| m > *at) {
                best = Some((m, p))
            }
        }
    }
    best.map(|(_, p)| p)
}
pub fn last_activity(dir: Option<&Path>, sid: Option<&str>) -> Option<String> {
    let dir = dir?;
    let path = if let Some(s) = sid.filter(|s| !s.is_empty()) {
        if s.contains('/') || s == ".." || s == "." {
            return None;
        }
        dir.join(format!("{s}.jsonl"))
    } else {
        newest_jsonl(dir)?
    };
    let mut latest = mtime(&path).unwrap_or(0.);
    for p in json_files(&dir.join(path.file_stem()?).join("subagents")) {
        if let Some(t) = mtime(&p) {
            latest = latest.max(t)
        }
    }
    (latest > 0.).then(|| iso(latest as i64))
}

// Registry.files/main/control and Streams are supplied by p1, p2, p5 and
// the lanes process lookup. This adapter owns only the selected evidence.
pub trait RegistrySource {
    fn start(&mut self, _cli: Option<Arc<SharedCli>>, _changed: Arc<dyn Fn() + Send + Sync>) {}
    fn stop(&mut self) {}
    fn main(&mut self, _cleared: Option<&Arc<Value>>) -> Option<Arc<Value>> {
        None
    }
    fn cached_control(&self, _peers: &[i32]) -> Option<Arc<Value>> {
        None
    }
    fn connected(&mut self, _pid: i32, _now: i64) -> bool {
        false
    }
    fn live_peer(&mut self, _sid: &str, _claude: Option<i32>, _control: Option<i32>) {}
    fn alive(&self, pid: i32) -> bool {
        alive(pid)
    }
    fn start_matches(&mut self, _pid: i32, _expected: &str) -> Option<bool> {
        None
    }
    fn background_agents(&mut self, _sid: &str) -> Option<usize> {
        None
    }
    fn lanes_changed(&self) {}
}
#[derive(Default)]
pub struct NoRegistry;
impl RegistrySource for NoRegistry {}
#[derive(Default)]
pub struct Registry {
    dead_since: HashMap<i32, i64>,
    pub last_main: Option<Arc<Value>>,
    cleared: Option<Arc<Value>>,
    pub transcripts: Option<PathBuf>,
    pub peer_lookup: bool,
}
impl Registry {
    pub fn note(
        &self,
        source: &mut dyn RegistrySource,
        sid: &str,
        claude: Option<i32>,
        holder: Option<i32>,
    ) {
        if self.peer_lookup {
            source.live_peer(sid, claude, claude.or(holder))
        }
    }
    pub fn confirmed_clear(
        &mut self,
        source: &dyn RegistrySource,
        peers: &[i32],
        kick: impl FnOnce(),
    ) {
        if let Some(e) = source.cached_control(peers) {
            self.cleared = Some(e)
        }
        kick();
        source.lanes_changed();
    }
    pub fn inputs(
        &mut self,
        source: &mut dyn RegistrySource,
        mut base: Value,
        lanes_sid: Option<&str>,
        now: i64,
    ) -> Value {
        self.last_main = source.main(self.cleared.as_ref());
        let entry = self.last_main.as_deref().unwrap_or(&Value::Null);
        let sid = entry["sessionId"].as_str().or(lanes_sid);
        base["last_activity_at"] = json!(last_activity(self.transcripts.as_deref(), sid));
        let mut off = |why: &str| {
            base["main"] = Value::Null;
            base["offline"] = json!(why);
            base.take()
        };
        let Some(pid) = pid_of(entry) else {
            return off("no_registration");
        };
        let mut main = json!({"status":entry["status"],"waiting_for":entry["waitingFor"],"status_at":entry["statusAt"]});
        if !source.alive(pid) {
            if now - *self.dead_since.entry(pid).or_insert(now) >= 3000 {
                return off("pid_gone");
            }
        } else {
            self.dead_since.remove(&pid);
            if entry["procStart"]
                .as_str()
                .is_some_and(|s| !s.is_empty() && source.start_matches(pid, s) == Some(false))
            {
                return off("pid_reused");
            }
            if !source.connected(pid, now) {
                return off("not_connected");
            }
            if entry["status"] == "busy" {
                main["background_agents"] = json!(source.background_agents(sid.unwrap_or("")))
            }
        }
        base["main"] = main;
        base
    }
}

#[cfg(test)]
mod tests {
    use super::super::util::temp;
    use super::*;
    #[tokio::test]
    async fn shared_listing() {
        let d = temp();
        let log = d.join("starts");
        let since = now_ms();
        let mut tasks = vec![];
        for _ in 0..20 {
            let l = log.clone();
            let c = SharedCli::new(d.clone(), move || {
                Some((
                    "/bin/sh".into(),
                    vec![
                        "-c".into(),
                        "echo x >> \"$1\"; printf '[1,2]'".into(),
                        "test".into(),
                        l.display().to_string(),
                    ],
                ))
            });
            tasks.push(tokio::spawn(async move {
                c.cli_entries(since, Value::as_i64).await
            }))
        }
        for t in tasks {
            assert_eq!(t.await.unwrap(), Some(vec![1, 2]))
        }
        assert_eq!(fs::read_to_string(log).unwrap(), "x\n");
        fs::remove_dir_all(d).unwrap()
    }
    #[tokio::test]
    async fn stale_lock_and_successor() {
        let d = temp();
        let mut c = SharedCli::new(d.clone(), || None);
        Arc::get_mut(&mut c).unwrap().clock = || 60000;
        let put = |at| {
            fs::write(
                d.join(LOCK),
                json!({"pid":0,"at":at,"token":"fixture"}).to_string(),
            )
            .unwrap()
        };
        put(36000);
        assert!(c.lock().await.is_none());
        put(35000);
        assert!(c.lock().await.is_none());
        put(34000);
        let lease = c.lock().await.unwrap();
        put(59000);
        assert!(!c.takeover(&json!(lease.token)));
        drop(lease);
        assert_eq!(read(&d.join(LOCK))["at"], 59000);
        fs::remove_dir_all(d).unwrap()
    }
    #[tokio::test]
    async fn timeout_and_size() {
        assert!(run_cli("/bin/sleep", &["10".into()], 30, 64, |_| {})
            .await
            .is_none());
        assert_eq!(
            run_cli("/bin/echo", &["ok".into()], 2000, 3, |_| {})
                .await
                .as_deref(),
            Some("ok\n")
        );
        assert!(run_cli("/bin/echo", &["ok".into()], 2000, 2, |_| {})
            .await
            .is_none());
    }
    #[test]
    fn evidence_and_death() {
        let d = temp();
        fs::create_dir_all(d.join("a/subagents")).unwrap();
        for (name, t) in [("a.jsonl", 36000), ("a/subagents/y.jsonl", 36060)] {
            fs::File::create(d.join(name))
                .unwrap()
                .set_modified(UNIX_EPOCH + Duration::from_secs(t))
                .unwrap()
        }
        assert_eq!(last_activity(Some(&d), None), Some(iso(36060000)));
        struct Fake(bool, bool);
        impl RegistrySource for Fake {
            fn main(&mut self, _: Option<&Arc<Value>>) -> Option<Arc<Value>> {
                Some(Arc::new(
                    json!({"pid":42,"sessionId":"a","status":"busy","procStart":"5"}),
                ))
            }
            fn alive(&self, _: i32) -> bool {
                self.0
            }
            fn start_matches(&mut self, _: i32, _: &str) -> Option<bool> {
                Some(self.1)
            }
        }
        let mut r = Registry {
            transcripts: Some(d.clone()),
            ..Default::default()
        };
        for t in [0, 2999] {
            assert_eq!(
                r.inputs(&mut Fake(false, false), json!({}), None, t)["main"]["status"],
                "busy"
            )
        }
        let x = r.inputs(
            &mut Fake(false, false),
            json!({"queued_joey":0}),
            None,
            3000,
        );
        assert_eq!(x["offline"], "pid_gone");
        assert_eq!(x["last_activity_at"], iso(36060000));
        assert_eq!(x["queued_joey"], 0);
        assert_eq!(
            r.inputs(&mut Fake(true, false), json!({}), None, 3001)["offline"],
            "pid_reused"
        );
        assert_eq!(
            r.inputs(&mut Fake(true, true), json!({}), None, 3002)["offline"],
            "not_connected"
        );
        fs::remove_dir_all(d).unwrap()
    }
}
