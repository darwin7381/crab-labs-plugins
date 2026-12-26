//! Screen status, conversation Actions and duty evidence (A26–A50).
//! A separate instance belongs to each agent. Values crossing the publication
//! boundary are snapshots, so removing a feature cannot mutate the local view.
use crate::{
    config::AgentConf,
    now_ms,
    onsen::{iso, Member},
    store::Store,
};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

mod patterns;
use patterns::*;
pub mod verdict;
pub mod work;

fn arr(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn s(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn js(v: &Value) -> String {
    v.as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| v.to_string())
}
fn truth(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.),
        Value::String(t) => !t.is_empty(),
        _ => true,
    }
}
fn num(v: &Value) -> f64 {
    v.as_f64()
        .or_else(|| s(v).trim().parse().ok())
        .unwrap_or(0.)
}
fn safe(v: &Value) -> Option<u64> {
    v.as_f64()
        .filter(|n| *n >= 0. && *n <= 9007199254740991. && n.fract() == 0.)
        .map(|n| n as u64)
}
fn or<'a>(a: &'a Value, b: &'a Value) -> &'a Value {
    if a.is_null() {
        b
    } else {
        a
    }
}
fn merge(a: &mut Value, b: &Value) {
    if let Some(o) = b.as_object() {
        if !a.is_object() {
            *a = json!({})
        }
        a.as_object_mut().unwrap().extend(o.clone())
    }
}
fn remove(a: &mut Value, names: &[&str]) {
    if let Some(o) = a.as_object_mut() {
        for k in names {
            o.remove(*k);
        }
    }
}
fn file_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}
fn cut(t: &str, n: usize) -> String {
    t.chars().take(n).collect()
}
fn slice(t: &str, n: usize) -> String {
    String::from_utf16_lossy(&t.encode_utf16().take(n).collect::<Vec<_>>())
}
fn nonempty(t: String) -> Option<String> {
    (!t.is_empty()).then_some(t)
}
fn flat(t: &str, n: usize) -> String {
    cut(&t.split_whitespace().collect::<Vec<_>>().join(" "), n)
}
fn base36(n: i64) -> String {
    let mut x = n.unsigned_abs();
    let mut out = String::new();
    loop {
        out.insert(0, char::from_digit((x % 36) as u32, 36).unwrap());
        x /= 36;
        if x == 0 {
            break;
        }
    }
    if n < 0 {
        out.insert(0, '-')
    }
    out
}
fn at(v: &Value) -> Option<i64> {
    let t = v.as_str()?;
    if t.len() == 10 {
        return crate::render::parse_iso(&format!("{t}T00:00:00Z"));
    }
    if t.len() > 100 || !t.is_ascii() {
        return None;
    }
    let u = t.to_ascii_uppercase();
    if !test(
        r"^\d{4}-\d\d-\d\d[T ](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$",
        &u,
    ) {
        return None;
    }
    let ms = crate::render::parse_iso(&u)?;
    (iso(crate::render::parse_iso(&u[..19])?).get(..10) == u.get(..10)).then_some(ms)
}
fn obs_time(v: &Value) -> Option<i64> {
    let t = v.as_str()?;
    (matches!(t.as_bytes().get(10), Some(b'T' | b't'))
        && (t.ends_with(['Z', 'z'])
            || matches!(
                t.as_bytes().get(t.len().saturating_sub(6)),
                Some(b'-' | b'+')
            )))
    .then(|| at(v))?
}
fn genuine(row: &Value) -> bool {
    row["type"] == "assistant"
        && !truth(&row["isApiErrorMessage"])
        && row["message"]["model"] != "<synthetic>"
}
fn listed(setting: Option<&str>, agent: &str) -> bool {
    setting
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .any(|x| !x.is_empty() && (x == "*" || x == agent))
}
fn feature(accepted: bool, setting: Option<&str>, agent: &str) -> bool {
    match setting.unwrap_or("").trim().to_ascii_lowercase().as_str() {
        "" => accepted,
        "1" | "true" | "on" => true,
        "0" | "false" | "off" => false,
        _ => listed(setting, agent),
    }
}
#[derive(Clone)]
pub struct Db {
    store: Store,
    agent: String,
}
impl Db {
    pub fn new(store: Store, agent: &str) -> Self {
        Self {
            store,
            agent: agent.into(),
        }
    }
    pub async fn load(&self, kind: &'static str) -> Value {
        let agent = self.agent.clone();
        self.store
            .call(move |c| {
                c.query_row(
                    "SELECT body FROM scr2_state WHERE agent=?1 AND kind=?2",
                    [agent.as_str(), kind],
                    |r| r.get::<_, String>(0),
                )
            })
            .await
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default()
    }
    pub async fn save(&self, kind: &'static str, value: &Value) {
        let agent = self.agent.clone();
        let body = value.to_string();
        let _ = self
            .store
            .call(move |c| {
                c.execute(
                    "INSERT OR REPLACE INTO scr2_state(agent,kind,body) VALUES(?1,?2,?3)",
                    [agent.as_str(), kind, body.as_str()],
                )
            })
            .await;
    }
}
#[cfg(test)]
pub fn temp() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("onwtest-s2-{}", crate::onsen::uuid()));
    std::fs::create_dir(&dir).unwrap();
    dir
}
pub mod status;

async fn append_log(p: &Path, line: &str) {
    use tokio::io::AsyncWriteExt;
    if let Some(dir) = p.parent() {
        let _ = tokio::fs::create_dir_all(dir).await;
    }
    if let Ok(mut f) = tokio::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(p)
        .await
    {
        let _ = f.write_all(line.as_bytes()).await;
    }
}

#[cfg(test)]
pub mod fake {
    use super::*;
    use axum::{extract::Request, http::StatusCode, Json, Router};
    use tokio::sync::{mpsc, oneshot};
    type Hit = (String, Value, oneshot::Sender<(u16, Value)>);
    pub struct Server {
        pub member: Arc<Member>,
        rx: mpsc::UnboundedReceiver<Hit>,
        dir: PathBuf,
        server: tokio::task::JoinHandle<()>,
    }
    impl Server {
        pub async fn start() -> Self {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base = format!("http://{}", listener.local_addr().unwrap());
            let (tx, rx) = mpsc::unbounded_channel();
            let app = Router::new().fallback(move |r: Request| {
                let tx = tx.clone();
                async move {
                    let path = r.uri().to_string();
                    let bytes = axum::body::to_bytes(r.into_body(), 1024 * 1024)
                        .await
                        .unwrap();
                    let body = serde_json::from_slice(&bytes).unwrap_or_default();
                    let (reply, answer) = oneshot::channel();
                    let _ = tx.send((path, body, reply));
                    let (code, v) = answer.await.unwrap_or((500, Value::Null));
                    (StatusCode::from_u16(code).unwrap(), Json(v))
                }
            });
            let server = tokio::spawn(async move {
                let _ = axum::serve(listener, app).await;
            });
            let dir = temp();
            let file = dir.join("fake");
            std::fs::write(&file, crate::onsen::hex(16)).unwrap();
            let member = Member::new(
                "alice",
                "mock".into(),
                crate::onsen::Net::new(&base).unwrap(),
                file,
                Store::open(Path::new(":memory:")).unwrap(),
                dir.join("rejected.jsonl"),
            );
            Self {
                member,
                rx,
                dir,
                server,
            }
        }
        pub async fn hit(&mut self) -> Hit {
            tokio::time::timeout(Duration::from_secs(8), self.rx.recv())
                .await
                .unwrap()
                .unwrap()
        }
    }
    impl Drop for Server {
        fn drop(&mut self) {
            self.server.abort();
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }
}
pub mod peek;

pub mod actions;
pub mod feed;
pub mod permissions;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex, OnceLock,
};
use tokio::sync::{mpsc, Notify};

/// Shared per-agent entry points. Only small in-memory snapshots cross the
/// actor boundary. SQLite, transcript reads and reports run on other tasks.
pub struct Screen {
    db: Db,
    conf: OnceLock<AgentConf>,
    starts: Mutex<work::Starts>,
    saves: mpsc::UnboundedSender<Value>,
    hooks: Mutex<verdict::Hooks>,
    generation: Mutex<Value>,
    kick: Notify,
    stopped: AtomicBool,
    latest: Mutex<Value>,
    pub permissions: permissions::Relay,
    pub actions: OnceLock<Arc<actions::Actions>>,
    pub sources: OnceLock<Arc<dyn feed::Sources>>,
}
impl Screen {
    pub fn new(name: &str, store: Store) -> Arc<Self> {
        let db = Db::new(store, name);
        let writer = db.clone();
        let (saves, mut rx) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            while let Some(state) = rx.recv().await {
                writer.save("starts", &state).await
            }
        });
        Arc::new(Self {
            db,
            conf: OnceLock::new(),
            starts: Mutex::default(),
            saves,
            hooks: Mutex::default(),
            generation: Mutex::default(),
            kick: Notify::new(),
            stopped: AtomicBool::new(false),
            latest: Mutex::default(),
            permissions: Default::default(),
            actions: OnceLock::new(),
            sources: OnceLock::new(),
        })
    }
    pub async fn configure(self: &Arc<Self>, a: &AgentConf, _member: Option<&Arc<Member>>) {
        let starts = work::Starts::load(&self.db, a.daemon_state("tg").as_deref()).await;
        *self.starts.lock().unwrap() = starts;
        let _ = self.conf.set(a.clone());
        if let Some(m) = _member {
            let _ = self.actions.set(actions::Actions::new(
                m.clone(),
                a.onsen_owner.clone().or_else(|| a.owner.clone()),
            ));
            if let Some(dir) = a.daemon_state("tg") {
                let _ = self
                    .actions
                    .get()
                    .unwrap()
                    .access
                    .set(dir.join("access.json"));
            }
            self.restore_permissions(a).await;
        }
    }
    pub fn configured(&self) -> bool {
        self.conf.get().is_some()
    }
    pub fn authority(&self, m: &Member, on: bool) {
        m.scr2_batch.on.store(on, Ordering::Relaxed);
        m.kick.notify_one();
        self.changed()
    }
    pub fn changed(&self) {
        self.kick.notify_one()
    }
    pub fn stop(&self) {
        self.stopped.store(true, Ordering::Relaxed);
        self.changed()
    }
    fn update_start<T>(&self, mutate: impl FnOnce(&mut work::Starts) -> T) -> T {
        let mut lock = self.starts.lock().unwrap();
        let result = mutate(&mut lock);
        let _ = self.saves.send(lock.state.clone());
        result
    }
    pub fn clear_request(
        &self,
        pid: i64,
        sid: &str,
        by: &str,
        message: Option<&str>,
    ) -> Option<u64> {
        self.update_start(|v| v.request(pid, sid, by, now_ms(), message))
    }
    pub fn rollback(&self, key: u64) {
        self.update_start(|v| v.rollback(key))
    }
    pub fn confirmed(&self) {
        self.update_start(|v| v.confirm())
    }
    pub fn arrived(&self, row: &crate::onsen::Row) {
        if row.kind != "message" {
            return;
        }
        let mut st = self.starts.lock().unwrap();
        if !truth(&st.state["quiet"]) {
            return;
        }
        let r = &row.raw;
        let p = &r["payload"];
        let kind = s(or(&r["from_kind"], &p["from_kind"]));
        let mut by = s(or(&r["from"], &p["from"])).to_string();
        if by.is_empty() && truth(&p["client"]["user_id"]) {
            by = format!("tg:{}", js(&p["client"]["user_id"]))
        }
        let clear = crate::commands::parse(s(&p["text"])).is_some_and(|v| v.name == "/clear");
        if st.arrived(
            &by,
            &js(&p["message_id"]),
            false,
            false,
            !matches!(kind, "agent" | "system"),
            clear,
        ) {
            let _ = self.saves.send(st.state.clone());
        }
    }
    pub fn hook(
        &self,
        event: &str,
        ev: &crate::agent::HookEvent,
        before: Option<&str>,
        pid: Option<i64>,
    ) {
        let Some(sid) = ev.session_id.as_deref() else {
            return;
        };
        let now = now_ms();
        if event == "SessionStart" {
            let Some(pid) = pid.filter(|p| *p > 0) else {
                return;
            };
            if !file_id(sid) {
                return;
            }
            let source = ev.source.as_deref();
            let time = iso(now);
            let previous = self.update_start(|v| v.register(pid, sid, source, &time, before));
            let gen = json!({"pid":pid,"session_id":sid,"source":source,"session_started_at":time,"transcript_path":ev.transcript_path,"task_list_id":ev.task_list_id});
            *self.generation.lock().unwrap() = gen;
            if let Some(src) = self.sources.get() {
                if source == Some("compact") {
                    src.compact()
                }
                if let Some(old) =
                    previous.filter(|x| source == Some("clear") && !x.is_empty() && x != sid)
                {
                    if let Some(launch) = src.launched_at(pid) {
                        src.clear_children(pid, launch, &old, sid, now)
                    }
                }
            }
        }
        let g = self.generation.lock().unwrap();
        if !ev.sub && ev.pid.is_some() && g["pid"] == ev.pid.unwrap() && g["session_id"] == sid {
            if event == "SessionEnd" && ev.reason.as_deref() == Some("clear") {
                self.confirmed()
            }
            self.hooks.lock().unwrap().hook(sid, event, ev, now);
        }
        drop(g);
        self.changed();
    }
    pub fn health(&self, body: &mut Value, m: Option<&Arc<Member>>) {
        let Some(m) = m else { return };
        let latest = self.latest.lock().unwrap();
        if latest.is_null() {
            return;
        }
        for k in ["verdict", "work", "children"] {
            body[k] = latest[k].clone()
        }
        let mut stats = m.scr2_batch.health();
        if let Some(a) = self.actions.get() {
            stats["actions"] = a.health()
        }
        stats["status"] = latest["status"].clone();
        stats["status"]["put"]["on"] = json!(m.scr2_batch.on.load(Ordering::Relaxed));
        body["onsen"] = stats;
    }
    pub fn local(&self) -> Value {
        let latest = self.latest.lock().unwrap();
        let mut v = latest["view"].clone();
        merge(&mut v, &latest["status"]);
        v["observation"] = latest["observation"].clone();
        v["verdict"] = latest["verdict"].clone();
        v
    }
}
pub fn node_health(seat: Option<&crate::http::Seat>, role: &str) -> Value {
    let mut v = json!({});
    if let Some(x) = seat.filter(|_| role != "inbox") {
        x.handle.screen.health(&mut v, x.member.as_ref())
    }
    v
}
pub fn health_body(screen: Value, mut body: Value) -> Value {
    merge(&mut body, &screen);
    body
}
impl Screen {
    fn permission_takeover(&self) {}
}
