use super::*;
use std::{
    fs::File,
    io::{self, BufReader, Read, Seek, SeekFrom},
    os::unix::fs::{FileExt, MetadataExt},
};

/// A26. Keep the request nonce out of the saved format. Rollback is scoped to
/// the caller's particular request, even if two clears share a millisecond.
#[derive(Default)]
pub struct Starts {
    pub state: Value,
    nonce: u64,
}
impl Starts {
    pub async fn load(db: &Db, old: Option<&Path>) -> Self {
        let mut state = db.load("starts").await;
        if state.is_null() {
            if let Some(dir) = old {
                if let Ok(b) = tokio::fs::read(dir.join("watch-session-start.json")).await {
                    if let Ok(v) = serde_json::from_slice::<Value>(&b) {
                        if v.is_object() {
                            state = v;
                            db.save("starts", &state).await
                        }
                    }
                }
            }
        }
        Self { state, nonce: 0 }
    }
    pub fn request(
        &mut self,
        pid: i64,
        before: &str,
        by: &str,
        now: i64,
        message: Option<&str>,
    ) -> Option<u64> {
        if !file_id(before) || by.is_empty() || pid <= 0 {
            return None;
        }
        self.nonce += 1;
        let mut p = json!({"session_id_before":before,"by":by,"at":iso(now)});
        if let Some(m) = message {
            p["personMessage"] = json!(m)
        }
        self.state["pid"] = json!(pid);
        self.state["pending"] = p;
        if self.state.get("registration").is_none() {
            self.state["registration"] = Value::Null
        }
        Some(self.nonce)
    }
    pub fn rollback(&mut self, key: u64) {
        if key == self.nonce && truth(&self.state["pending"]) {
            self.state["pending"] = Value::Null
        }
    }
    pub fn confirm(&mut self) {
        let p = &self.state["pending"];
        if truth(&p["personMessage"]) {
            self.state["quiet"] = json!({"by":p["by"],"message":p["personMessage"]});
            remove(&mut self.state["pending"], &["personMessage"])
        }
    }
    pub fn arrived(
        &mut self,
        by: &str,
        message: &str,
        author: bool,
        done: bool,
        person: bool,
        clear: bool,
    ) -> bool {
        let q = &self.state["quiet"];
        if author || done || !person || clear || q["by"] != by || q["message"] == message {
            return false;
        }
        remove(&mut self.state, &["quiet"]);
        true
    }
    pub fn register(
        &mut self,
        pid: i64,
        sid: &str,
        source: Option<&str>,
        time: &str,
        before: Option<&str>,
    ) -> Option<String> {
        if !file_id(sid) || pid <= 0 {
            return None;
        }
        let state = if self.state["pid"] == pid {
            &self.state
        } else {
            &Value::Null
        };
        let (p, prev) = (&state["pending"], &state["registration"]);
        let elapsed = at(&json!(time)).zip(at(&p["at"])).map(|(t, b)| t - b);
        let clear = source == Some("clear");
        let by = if clear
            && truth(p)
            && p["session_id_before"] != sid
            && before.is_none_or(|x| x.is_empty() || p["session_id_before"] == x)
            && elapsed.is_some_and(|t| (0..=120000).contains(&t))
        {
            p["by"].clone()
        } else if clear && !truth(p) && prev["session_id"] == sid && prev["source"] == "clear" {
            prev["session_start_by"].clone()
        } else {
            Value::Null
        };
        let previous = before
            .or_else(|| {
                if truth(&by) {
                    p["session_id_before"].as_str()
                } else {
                    None
                }
            })
            .or_else(|| prev["session_id"].as_str())
            .map(String::from);
        if truth(&by) && truth(p) {
            self.confirm()
        }
        self.state["pid"] = json!(pid);
        self.state["pending"] = Value::Null;
        self.state["registration"] = json!({"session_id":sid,"source":source,"session_started_at":time,"session_start_by":by});
        previous
    }
    pub fn registration(&self, sid: &str) -> &Value {
        let r = &self.state["registration"];
        if r["session_id"] == sid {
            r
        } else {
            &Value::Null
        }
    }
}

// A27. Project oversized rows directly from a bounded reader. Unwanted
// payloads, including arbitrarily large tool outputs, never enter the DOM.
struct Project<R: Read>(std::iter::Peekable<io::Bytes<BufReader<R>>>);
impl<R: Read> Project<R> {
    fn peek(&mut self) -> Option<u8> {
        self.0.peek()?.as_ref().ok().copied()
    }
    fn byte(&mut self) -> Option<u8> {
        self.0.next()?.ok()
    }
    fn ws(&mut self) {
        while matches!(self.peek(), Some(9 | 10 | 13 | 32)) {
            self.byte();
        }
    }
    fn scalar(&mut self, max: usize) -> Option<Value> {
        let mut buf = Vec::new();
        if self.peek() == Some(b'"') {
            buf.push(self.byte()?);
            loop {
                let b = self.byte()?;
                if buf.len() <= max {
                    buf.push(b)
                }
                match b {
                    b'"' => break,
                    b'\\' => {
                        let n = self.byte()?;
                        if buf.len() <= max {
                            buf.push(n)
                        }
                    }
                    _ => (),
                }
            }
        } else {
            while self
                .peek()
                .is_some_and(|c| !matches!(c, 9 | 10 | 13 | 32 | 44 | 93 | 125))
            {
                let b = self.byte()?;
                if buf.len() <= max {
                    buf.push(b)
                }
            }
            if buf.is_empty() {
                return None;
            }
        }
        if buf.len() > max {
            Some(Value::Null)
        } else {
            serde_json::from_slice(&buf).ok()
        }
    }
    fn skip(&mut self) -> Option<()> {
        if !matches!(self.peek()?, b'{' | b'[') {
            self.scalar(0)?;
            return Some(());
        }
        let mut stack = Vec::new();
        loop {
            if self.peek()? == b'"' {
                self.scalar(0)?;
                continue;
            }
            match self.byte()? {
                b'{' => stack.push(b'}'),
                b'[' => stack.push(b']'),
                b @ (b'}' | b']') => {
                    if stack.pop() != Some(b) {
                        return None;
                    }
                }
                _ => (),
            }
            if stack.is_empty() {
                return Some(());
            }
        }
    }
    fn object(&mut self, fields: &Value) -> Option<Value> {
        if self.byte()? != b'{' {
            return None;
        }
        let mut out = json!({});
        self.ws();
        if self.peek() != Some(b'}') {
            loop {
                if self.peek() != Some(b'"') {
                    return None;
                }
                let key = self.scalar(256)?;
                let k = s(&key);
                self.ws();
                if self.byte()? != b':' {
                    return None;
                }
                self.ws();
                let f = &fields[k];
                if f.is_object() && self.peek() == Some(b'{') {
                    out[k] = self.object(f)?
                } else if f == true && !matches!(self.peek()?, b'{' | b'[') {
                    out[k] = self.scalar(65536)?
                } else {
                    self.skip()?;
                    if truth(f) {
                        out[k] = Value::Null
                    }
                }
                self.ws();
                if self.peek() == Some(b'}') {
                    break;
                }
                if self.byte()? != b',' {
                    return None;
                }
                self.ws();
            }
        }
        self.byte()?;
        Some(out)
    }
}
fn project(input: impl Read, fields: Value) -> Option<Value> {
    let mut p = Project(BufReader::with_capacity(65536, input).bytes().peekable());
    p.ws();
    let v = p.object(&fields)?;
    p.ws();
    p.0.next().is_none().then_some(v)
}
fn selected(f: &File, start: u64, len: u64) -> Option<Value> {
    let mut fd = f;
    fd.seek(SeekFrom::Start(start)).ok()?;
    project(
        fd.take(len),
        json!({"type":true,"subtype":true,"timestamp":true,"sessionId":true,"isSidechain":true,"agentId":true,"querySource":true,"isApiErrorMessage":true,"apiRefusalCategory":true,"compactMetadata":{"trigger":true,"preTokens":true,"postTokens":true},"message":{"model":true,"usage":{"input_tokens":true,"cache_read_input_tokens":true,"cache_creation_input_tokens":true}}}),
    )
}
pub fn context(dir: &Path, sid: &str) -> Value {
    let r=file_id(sid).then(||File::open(dir.join(format!("{sid}.json"))).ok()).flatten().and_then(|f|project(f,json!({"session_id":true,"context_window_size":true,"context_used_pct":true,"context_at":true}))).filter(|r|r["session_id"]==sid).unwrap_or_default();
    json!({"context_limit":safe(&r["context_window_size"]),"context_pct":r["context_used_pct"].as_number(),"context_at":obs_time(&r["context_at"]).map(|_|&r["context_at"])})
}
const WINDOW: u64 = 8 * 1024 * 1024;
#[derive(Default)]
pub struct Transcript {
    id: Option<(PathBuf, String, u64, u64)>,
    size: u64,
    mtime: (i64, i64),
    scanned: u64,
    start: u64,
    compactions: Value,
    last: Option<(u64, Value)>,
    partial: Option<(u64, Value)>,
    genuine: Option<i64>,
    refusals: Vec<(i64, u64, Value, Value)>,
}
fn belongs(r: &Value, sid: &str) -> bool {
    !truth(&r["isSidechain"])
        && !truth(&r["agentId"])
        && (!truth(&r["sessionId"]) || r["sessionId"] == sid)
}
fn for_work(r: &Value, main: bool) -> bool {
    !main || !truth(&r["querySource"]) || r["querySource"] == "repl_main_thread"
}
fn masked(t: &Value) -> Option<String> {
    nonempty(redact(s(t).trim()))
}
fn reply(r: &Value) -> Value {
    let m = &r["message"];
    let u = &m["usage"];
    let inputs = [
        "input_tokens",
        "cache_read_input_tokens",
        "cache_creation_input_tokens",
    ]
    .iter()
    .filter_map(|k| u.get(*k))
    .collect::<Vec<_>>();
    let sum = if inputs.is_empty() {
        None
    } else {
        inputs.into_iter().map(safe).sum::<Option<u64>>()
    };
    json!({"model":masked(&m["model"]),"context_tokens":sum})
}
impl Transcript {
    pub fn read(&mut self, path: Option<&Path>, sid: &str, main: bool) -> (Value, Value) {
        if let Some(p) = path {
            match self.fold(p, sid, main) {
                Ok(Some(v)) => return v,
                Err(_) => self.id = None,
                _ => {}
            }
        }
        (
            json!({"compactions":null,"model":null,"context_tokens":null}),
            Value::Null,
        )
    }
    fn fold(&mut self, p: &Path, sid: &str, main: bool) -> io::Result<Option<(Value, Value)>> {
        let f = File::open(p)?;
        let st = f.metadata()?;
        if !st.is_file() {
            return Ok(None);
        }
        let id = Some((p.to_owned(), sid.into(), st.dev(), st.ino()));
        let size = st.len();
        let mtime = (st.mtime(), st.mtime_nsec());
        if self.id != id || size < self.size || (size == self.size && mtime != self.mtime) {
            *self = Self {
                id,
                compactions: json!({"count":0,"last_at":null,"last_trigger":null,"last_pre_tokens":null,"last_post_tokens":null}),
                ..Self::default()
            }
        }
        if self.size == size && self.scanned == size {
            return Ok(Some(self.result()));
        }
        let end = size.min(self.scanned + 16 * 1024 * 1024);
        let mut buf = vec![0u8; 65536];
        while self.scanned < end {
            let n = (end - self.scanned).min(buf.len() as u64) as usize;
            f.read_exact_at(&mut buf[..n], self.scanned)?;
            for (i, _) in buf[..n].iter().enumerate().filter(|(_, b)| **b == 10) {
                let off = self.start;
                let len = self.scanned + i as u64 - off;
                self.start = off + len + 1;
                let row = if len > 256 * 1024 {
                    selected(&f, off, len)
                } else {
                    let mut tmp;
                    let bytes = if off >= self.scanned {
                        &buf[(off - self.scanned) as usize..i]
                    } else {
                        tmp = vec![0; len as usize];
                        f.read_exact_at(&mut tmp, off)?;
                        &tmp[..]
                    };
                    let text = String::from_utf8_lossy(bytes);
                    if ![
                        "\"compact_boundary\"",
                        "\"model_refusal_no_fallback\"",
                        "\"assistant\"",
                    ]
                    .iter()
                    .any(|v| text.contains(v))
                    {
                        continue;
                    }
                    serde_json::from_str(&text).ok()
                };
                if let Some(r) = row.filter(|r| belongs(r, sid)) {
                    self.consume(&r, off, main)
                }
            }
            self.scanned += n as u64;
        }
        self.size = size;
        self.mtime = mtime;
        if self.scanned < size {
            return Ok(None);
        }
        self.refusals.retain(|r| Some(r.0) > self.genuine);
        self.refusals.sort_by_key(|r| (r.0, r.1));
        self.partial = None;
        if self.start < size && size - self.start <= WINDOW {
            let mut b = [0];
            f.read_exact_at(&mut b, size - 1)?;
            if b[0] == 125 || b[0] <= 32 {
                if let Some(r) = selected(&f, self.start, size - self.start)
                    .filter(|r| belongs(r, sid) && genuine(r) && for_work(r, main))
                {
                    self.partial = Some((self.start, reply(&r)))
                }
            }
        }
        Ok(Some(self.result()))
    }
    fn consume(&mut self, r: &Value, off: u64, main: bool) {
        let t = obs_time(&r["timestamp"]);
        if r["type"] == "system" && r["subtype"] == "compact_boundary" {
            let m = &r["compactMetadata"];
            self.compactions = json!({"count":self.compactions["count"].as_u64().unwrap_or(0)+1,"last_at":t.map(|_|&r["timestamp"]),"last_trigger":m["trigger"].as_str().filter(|x|matches!(*x,"auto"|"manual")),"last_pre_tokens":safe(&m["preTokens"]),"last_post_tokens":safe(&m["postTokens"])})
        } else if r["type"] == "system" && r["subtype"] == "model_refusal_no_fallback" {
            if let Some(t) = t.filter(|t| Some(*t) > self.genuine) {
                self.refusals.push((
                    t,
                    off,
                    r["timestamp"].clone(),
                    json!(masked(&r["apiRefusalCategory"])),
                ))
            }
        } else if genuine(r) {
            self.genuine = self.genuine.max(t);
            if for_work(r, main) {
                self.last = Some((off, reply(r)))
            }
        }
    }
    fn result(&self) -> (Value, Value) {
        let last = self
            .partial
            .as_ref()
            .or(self.last.as_ref())
            .filter(|(off, _)| self.size <= WINDOW || *off > self.size - WINDOW);
        let mut stats = json!({"compactions":self.compactions,"model":null,"context_tokens":null});
        if let Some((_, r)) = last {
            merge(&mut stats, r)
        }
        let refusal=self.refusals.last().map(|r|json!({"since":self.refusals[0].2,"count":self.refusals.len(),"last_at":r.2,"category":r.3})).unwrap_or_default();
        (stats, refusal)
    }
}
pub fn with_refusal(session: &mut Value, r: &Value, member: &str) {
    let since = at(&r["since"]).unwrap();
    let time = iso(at(&r["last_at"]).unwrap());
    let cat = r["category"]
        .as_str()
        .map(|v| format!("，{v}"))
        .unwrap_or_default();
    let mut blocker = json!({"id":format!("{}:model_refused:{}",s(&session["id"]),base36(since)),"reason":"model_refused","until":null,"menu_kind":null,"assignee":member,"action_id":null,"summary":format!("被模型安全檢查擋下 {} 次（最近 {}Z{}）",r["count"],&time[11..16],cat)});
    merge(&mut blocker, r);
    session["activity"] = json!("stuck");
    session["activity_since"] = r["since"].clone();
    session["doing"] = Value::Null;
    if session["turn"].is_null() {
        session["turn"] =
            json!({"id":format!("turn-{since}"),"started_at":r["since"],"trigger":{"kind":"other"}})
    }
    session["blockers"]
        .as_array_mut()
        .unwrap()
        .insert(0, blocker);
}

// A28. Snapshot from the registry, children, ledger and task providers.
// None means the provider is unavailable (e.g. an unregistered main).
#[derive(Default, Clone)]
pub struct Inputs {
    pub generation: Value,
    pub registration: Value,
    pub sid: String,
    pub transcripts: PathBuf,
    pub quota: PathBuf,
    pub lanes: PathBuf,
    pub lane_paths: HashMap<String, PathBuf>,
    pub ledger: Vec<Value>,
    pub tasks: Option<Vec<Value>>,
    pub children: Value,
    pub wakes: Value,
    pub cleared_wall: Option<i64>,
}
impl Inputs {
    pub fn reg(&self) -> Value {
        let mut g = self.generation.clone();
        let r = &self.registration;
        if g.is_null() {
            return if r["session_id"] == self.sid {
                r.clone()
            } else {
                Value::Null
            };
        }
        g["session_start_by"] = if r["session_id"] == g["session_id"]
            && r["session_started_at"] == g["session_started_at"]
        {
            r["session_start_by"].clone()
        } else {
            Value::Null
        };
        g
    }
    pub fn transcript(&self, sid: &str) -> Option<PathBuf> {
        if !file_id(sid) {
            return None;
        }
        let name = format!("{sid}.jsonl");
        let reg = self.reg();
        if reg["session_id"] == sid {
            if let Some(p) = reg["transcript_path"]
                .as_str()
                .map(PathBuf::from)
                .filter(|p| p.file_name() == Some(name.as_ref()))
            {
                return Some(p);
            }
        }
        (!self.transcripts.as_os_str().is_empty()).then(|| self.transcripts.join(name))
    }
    pub fn target(&self, target: &str) -> Option<PathBuf> {
        if target == "main" {
            self.transcript(&self.sid)
        } else {
            self.lane_paths.get(target).cloned()
        }
    }
}
fn commitments(rows: &[Value]) -> (Vec<Value>, Vec<i64>) {
    let mut visits = Vec::new();
    let mut dues = Vec::new();
    for row in rows {
        let r = &row["refs"];
        if !truth(&r["id"]) || !r["who"].is_string() || !r["what"].is_string() {
            continue;
        }
        let due = at(&r["due"]);
        dues.extend(due);
        visits.push((
            due.unwrap_or(i64::MAX),
            std::cmp::Reverse(at(&row["ts"]).unwrap_or_default()),
            r,
            due,
        ));
        visits.sort_by_key(|v| (v.0, v.1));
        visits.truncate(5);
    }
    dues.sort_unstable();
    let visible=visits.into_iter().map(|(_,_,r,due)|json!({"id":redact(&js(&r["id"])),"who":redact(s(&r["who"])),"what":cut(&redact(s(&r["what"])),160),"due":due.map(iso)})).collect();
    (visible, dues)
}
#[derive(Default)]
pub struct Work {
    main: Transcript,
    lanes: HashMap<String, Transcript>,
    cache_key: Value,
    when: i64,
    sid: String,
    pub work: Value,
    pub dues: Vec<i64>,
}
impl Work {
    pub fn read(&mut self, i: &Inputs, now: i64) -> &Value {
        let reg = i.reg();
        let sid = reg["session_id"]
            .as_str()
            .filter(|v| !v.is_empty())
            .unwrap_or(&i.sid);
        let key = json!([
            sid,
            reg["transcript_path"],
            reg["source"],
            reg["session_started_at"],
            reg["session_start_by"]
        ]);
        if self.cache_key == key && now - self.when < 15000 {
            return &self.work;
        }
        self.cache_key = key;
        self.when = now;
        self.sid = sid.into();
        let (mut stats, _) = self.main.read(i.transcript(sid).as_deref(), sid, true);
        if !i.quota.as_os_str().is_empty() {
            merge(&mut stats, &context(&i.quota, sid))
        } else {
            merge(&mut stats, &context(Path::new(""), ""))
        }
        let source = s(&reg["source"]);
        let focus = (!i.lanes.as_os_str().is_empty())
            .then(|| std::fs::read_to_string(i.lanes.join("focus.md")).ok())
            .flatten()
            .and_then(|t| {
                let lines = t
                    .lines()
                    .map(|l| {
                        let l = l.trim();
                        l.strip_prefix('-')
                            .filter(|p| p.starts_with(char::is_whitespace))
                            .unwrap_or(l)
                            .trim()
                    })
                    .filter(|l| !l.is_empty())
                    .take(2)
                    .collect::<Vec<_>>()
                    .join("\n");
                nonempty(cut(&redact(&lines), 300))
            });
        let tasks = i.tasks.as_ref().filter(|_| !sid.is_empty()).map(|rows| {
            let active = rows
                .iter()
                .filter(|r| r["state"]["status"] == "in_progress")
                .take(3)
                .map(|r| cut(&redact(s(&r["subject"])), 120))
                .collect::<Vec<_>>();
            json!({"in_progress":active,"open":rows.len()})
        });
        let (visible, dues) = commitments(&i.ledger);
        self.dues = dues;
        merge(
            &mut stats,
            &json!({"session_start_by":if source=="clear"{&reg["session_start_by"]}else{&Value::Null},"session_started_at":if source=="adopt"{&Value::Null}else{&reg["session_started_at"]},"session_start":matches!(source,"startup"|"resume"|"clear"|"compact").then_some(source),"focus":focus,"tasks":tasks,"commitments":visible}),
        );
        self.work = stats;
        &self.work
    }
    pub fn main_refusal(&mut self, i: &Inputs, sid: &str) -> Value {
        self.main.read(i.transcript(sid).as_deref(), sid, true).1
    }
    pub fn sessions(&mut self, i: &Inputs, obs: &mut Observation, member: &str, now: i64) {
        let mut active = HashSet::new();
        let online = obs.body["presence"] == "online";
        let Some(sessions) = obs.body["sessions"].as_array_mut() else {
            return;
        };
        for (index, session) in sessions.iter_mut().enumerate() {
            restore(session, obs.before.remove(&index));
            let refusal = if session["kind"] == "main" {
                let mut v = self.read(i, now).clone();
                remove(&mut v, &["focus", "tasks", "commitments"]);
                session["work"] = v;
                self.main_refusal(i, &self.sid.clone())
            } else {
                let id = s(&session["id"]).to_owned();
                active.insert(id.clone());
                let path = i.lane_paths.get(&id);
                let sid = path.and_then(|p| p.file_stem()?.to_str()).unwrap_or("");
                let (mut stats, r) =
                    self.lanes
                        .entry(id)
                        .or_default()
                        .read(path.map(PathBuf::as_path), sid, false);
                merge(
                    &mut stats,
                    &context(
                        &i.quota,
                        if i.quota.as_os_str().is_empty() {
                            ""
                        } else {
                            sid
                        },
                    ),
                );
                merge(
                    &mut stats,
                    &json!({"session_start":null,"session_started_at":null,"session_start_by":null}),
                );
                session["work"] = stats;
                r
            };
            if online && truth(&refusal) {
                obs.before.insert(index, session.clone());
                with_refusal(session, &refusal, member)
            }
        }
        self.lanes.retain(|k, _| active.contains(k));
    }
}
fn restore(session: &mut Value, original: Option<Value>) {
    if let Some(v) = original.filter(|v| v["id"] == session["id"]) {
        *session = v
    } else if let Some(b) = session.get_mut("blockers").and_then(Value::as_array_mut) {
        b.retain(|x| x["reason"] != "model_refused")
    }
}
/// The unmodified sessions belong to this composition only. Constructing a
/// new observation from raw JSON has no saved originals (the WeakMap case).
pub struct Observation {
    pub body: Value,
    before: HashMap<usize, Value>,
}
impl Observation {
    pub fn new(body: Value) -> Self {
        Self {
            body,
            before: HashMap::new(),
        }
    }
}
const FEATURES: [&str; 11] = [
    "verdict",
    "work",
    "rows.detail",
    "rows.job",
    "rows.shell",
    "capabilities",
    "queue.priority",
    "work.context",
    "blockers.model_refused",
    "handoff_wakes",
    "background.reasons",
];
#[derive(Default)]
pub struct Accepts(HashSet<&'static str>);
impl Accepts {
    pub fn replace(&mut self, list: &Value) -> bool {
        let set = FEATURES
            .into_iter()
            .filter(|k| arr(list).iter().any(|v| v == k))
            .collect();
        if self.0 == set {
            return false;
        }
        self.0 = set;
        true
    }
    pub fn has(&self, name: &str) -> bool {
        self.0.contains(name)
    }
    pub fn allows(&self, name: &str, setting: Option<&str>, agent: &str) -> bool {
        feature(self.has(name), setting, agent)
    }
    pub fn wire(&self, obs: &Observation, had_main: bool) -> Value {
        let mut o = obs.body.clone();
        if let Some(rows) = o.get_mut("sessions").and_then(Value::as_array_mut) {
            let wakes = rows.iter().any(|r| truth(&r["handoff_wakes"]));
            let work = rows.iter().any(|r| truth(&r["work"]));
            for (index, r) in rows.iter_mut().enumerate() {
                if !self.has("blockers.model_refused") {
                    restore(r, obs.before.get(&index).cloned())
                }
                if !self.has("handoff_wakes") && wakes {
                    remove(r, &["handoff_wakes"])
                }
                if !self.has("work.context") && work {
                    remove(r, &["work"])
                }
            }
        }
        if !self.has("background.reasons")
            && (truth(&o["background"]["agents_reason"])
                || truth(&o["background"]["screen_reason"]))
        {
            remove(&mut o["background"], &["agents_reason", "screen_reason"])
        }
        if !self.has("work.context") && truth(&o["work"]) {
            remove(
                &mut o["work"],
                &[
                    "context_limit",
                    "context_pct",
                    "context_at",
                    "compactions",
                    "session_start_by",
                ],
            );
            if !had_main {
                o["work"]["session_start"] = Value::Null;
                o["work"]["session_started_at"] = Value::Null
            }
        }
        if !FEATURES[..7].iter().any(|v| self.has(v)) {
            o["queue"] = json!({"pending":o["queue"]["pending"],"unread_by_member":o["queue"]["unread_by_member"]})
        } else if !self.has("queue.priority") {
            remove(&mut o["queue"], &["from_owner", "from_supervisor"])
        }
        o
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    #[tokio::test]
    async fn clear_restart_boundary_rollback_and_quiet() {
        let db = Db::new(Store::open(Path::new(":memory:")).unwrap(), "a");
        let mut a = Starts::default();
        assert_eq!(a.request(0, "x", "joey", 1, None), None);
        let k = a.request(21, "x", "joey", 100, Some("8")).unwrap();
        a.request(21, "x", "joey", 100, Some("8"));
        a.rollback(k);
        db.save("starts", &a.state).await;
        let mut b = Starts::load(&db, None).await;
        assert_eq!(
            b.register(21, "y", Some("clear"), &iso(120100), None)
                .unwrap(),
            "x"
        );
        assert_eq!(b.registration("y")["session_start_by"], "joey");
        assert!(!b.arrived("joey", "8", false, false, true, false));
        assert!(b.arrived("joey", "9", false, false, true, false));
        b.confirm();
        b.register(21, "y", Some("clear"), &iso(120110), None);
        assert_eq!(b.registration("y")["session_start_by"], "joey");
        assert!(b.state["quiet"].is_null());
        a.register(21, "y", Some("clear"), &iso(120101), None);
        assert!(a.registration("y")["session_start_by"].is_null());
        assert!(Db::new(db.store.clone(), "b")
            .load("starts")
            .await
            .is_null())
    }
    #[test]
    fn split_counts_cold_large_inode_and_partial_reply() {
        let dir = temp();
        let path = dir.join("m.jsonl");
        let mut t = Transcript::default();
        let boundary = |trigger: &str| {
            json!({"type":"system","subtype":"compact_boundary","compactMetadata":{"trigger":trigger}}).to_string()
        };
        let mut text = format!("{}\n{}", boundary("manual"), boundary("auto"));
        fs::write(&path, &text).unwrap();
        assert_eq!(t.read(Some(&path), "m", true).0["compactions"]["count"], 1);
        text.push_str("\n{\"type\":\"assistant\",\"message\":{\"usage\":{\"input_tokens\":3,\"cache_creation_input_tokens\":4}}}");
        fs::write(&path, &text).unwrap();
        let v = t.read(Some(&path), "m", true).0;
        assert_eq!(v["compactions"]["last_trigger"], "auto");
        assert_eq!(v["compactions"]["count"], 2);
        assert_eq!(v["context_tokens"], 7);
        fs::write(
            dir.join("other"),
            format!(
                "{{\"pad\":\"{}\",\"type\":\"system\",\"subtype\":\"compact_boundary\"}}\n",
                "a".repeat(16 * 1024 * 1024)
            ),
        )
        .unwrap();
        fs::rename(dir.join("other"), &path).unwrap();
        assert!(t.read(Some(&path), "m", true).0["compactions"].is_null());
        assert_eq!(t.read(Some(&path), "m", true).0["compactions"]["count"], 1);
        fs::write(dir.join("m.json"),r#"{"session_id":"m","context_window_size":-1,"context_used_pct":98.3,"context_at":"2026-02-29T00:00:00Z"}"#).unwrap();
        assert_eq!(
            context(&dir, "m"),
            json!({"context_limit":null,"context_pct":98.3,"context_at":null})
        );
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn online_refusal_reverses_on_wire_and_clears_on_genuine() {
        let dir = temp();
        let path = dir.join("m.jsonl");
        let refusal = |n| json!({"timestamp":iso(n),"type":"system","subtype":"model_refusal_no_fallback","apiRefusalCategory":" x "});
        let text = format!(
            "{}\n{}\n{}\n",
            refusal(5),
            refusal(2),
            json!({"type":"assistant","message":{"model":"<synthetic>"},"timestamp":iso(10)})
        );
        fs::write(&path, &text).unwrap();
        let mut w = Work::default();
        let i = Inputs {
            sid: "m".into(),
            transcripts: dir.clone(),
            ledger: (1..=6)
                .map(|k| json!({"refs":{"id":k,"who":"J","what":"msg","due":iso(k)}}))
                .collect(),
            ..Default::default()
        };
        let mut obs = Observation::new(
            json!({"presence":"online","sessions":[{"kind":"main","id":"main","activity":"idle","blockers":[]}],"queue":{"pending":0,"unread_by_member":null,"from_owner":5}}),
        );
        w.sessions(&i, &mut obs, "a", 0);
        assert_eq!(w.dues.len(), 6);
        assert_eq!(arr(&w.work["commitments"]).len(), 5);
        assert_eq!(obs.body["sessions"][0]["blockers"][0]["count"], 2);
        let mut a = Accepts::default();
        let legacy = a.wire(&obs, false);
        assert!(legacy["sessions"][0].get("work").is_none());
        assert_eq!(legacy["sessions"][0]["activity"], "idle");
        assert!(a.replace(&json!([
            "work.context",
            "blockers.model_refused",
            "queue.priority"
        ])));
        assert_eq!(a.wire(&obs, true), obs.body);
        assert!(a.replace(&json!([])));
        assert_eq!(a.wire(&obs, false), legacy);
        fs::write(
            &path,
            format!(
                "{text}{}\n",
                json!({"type":"assistant","timestamp":iso(11)})
            ),
        )
        .unwrap();
        w.sessions(&i, &mut obs, "a", 1);
        assert_eq!(obs.body["sessions"][0]["activity"], "idle");
        fs::remove_dir_all(dir).unwrap();
    }
}
