//! A8–A9. The launcher, hooks and workspace readers share these exact files.
//! Scratch rows and the archive index have no authority after a restart.
use super::*;
use std::{
    collections::{BTreeMap, HashMap, HashSet, VecDeque},
    io::{BufRead, BufReader, BufWriter},
    os::unix::fs::FileExt,
    sync::Arc,
};

pub fn kind_name(kind: &str) -> &str {
    match kind {
        "reflex" => "反射線",
        "worker" => "工作線",
        "fork" => "分身線",
        "curator" => "整理線",
        "synthesis" => "綜合線",
        "mail" => "讀信線",
        _ => kind,
    }
}
pub fn label(l: &Value) -> String {
    format!("{}#{}", kind_name(s(&l["kind"])), l["n"])
}
pub fn fresh(t: &Value) -> i64 {
    (num(&t["fresh"]) - num(&t["fresh_base"])).max(0)
}
pub fn fresh_run(t: &mut Value) {
    t["fresh_base"] = json!(num(&t["fresh"]));
    t["hops"] = json!(0)
}
pub fn key_id(kind: &str, key: &str) -> String {
    format!("{kind}\u{1}{key}")
}
fn key(t: &Value) -> Option<String> {
    (truth(&t["key_kind"]) && truth(&t["key"])).then(|| key_id(s(&t["key_kind"]), s(&t["key"])))
}
fn open(t: &Value) -> bool {
    t["state"] != "closed" && !truth(&t["alias_of"])
}
fn matches(t: &Value, was: &Value) -> bool {
    was["state"] == fallback(&t["state"], "open")
        && (!truth(&t["last_item"]) || t["last_item"]["id"] == was["item"])
        && (was.get("title").is_none()
            || !truth(&t["title"])
            || t["title"] == was["title"]
            || t["state"] == "closed")
}
const LANE_FIELDS: &[&str] = &[
    "id",
    "kind",
    "n",
    "thread",
    "status",
    "created",
    "last",
    "runs",
    "tokens_in",
    "topic",
    "title",
    "anchor",
    "closed_at",
    "topic_done",
    "topic_close",
    "session_id",
    "transcript",
    "topic_name",
    "rotated",
];
const THREAD_FIELDS: &[&str] = &[
    "id",
    "lane",
    "peer",
    "last",
    "state",
    "stopped",
    "stopped_at",
    "key_kind",
    "key",
    "alias_of",
    "title_v",
];
fn view(row: &Value, fields: &[&str]) -> Value {
    let mut v = json!({});
    for &k in fields {
        if let Some(x) = row.get(k) {
            v[k] = x.clone()
        }
    }
    v
}
fn read_at(f: &File, offset: u64, len: usize) -> Res<Vec<u8>> {
    let mut data = vec![0; len];
    f.read_exact_at(&mut data, offset)?;
    Ok(data)
}
type Offset = (u64, usize);
#[derive(Default)]
struct Packed {
    file: Option<File>,
    rows: HashMap<String, HashMap<String, Offset>>,
}
impl Packed {
    fn pack(dir: &Path, v: &mut Value) -> Res<Self> {
        let big = |t: &Value| t.as_object().is_some_and(|a| a.len() >= 256);
        if !["lanes", "threads", "outbound", "inbound"]
            .iter()
            .any(|&k| big(&v[k]))
        {
            return Ok(Self::default());
        }
        let path = dir.join(format!("run/state-rows-{}", uuid()));
        let f = OpenOptions::new()
            .create_new(true)
            .read(true)
            .write(true)
            .mode(0o600)
            .open(&path)?;
        fs::remove_file(&path)?;
        let mut w = BufWriter::with_capacity(32768, &f);
        let mut index = HashMap::new();
        let mut at = 0;
        for table in ["lanes", "threads", "outbound", "inbound", "thread_sent"] {
            if !big(&v[table]) {
                continue;
            }
            let mut offsets = HashMap::new();
            for (id, row) in object(&v[table]) {
                let bytes = serde_json::to_vec(row)?;
                offsets.insert(id.clone(), (at, bytes.len()));
                w.write_all(&bytes)?;
                at += bytes.len() as u64;
            }
            index.insert(table.to_owned(), offsets);
        }
        w.flush()?;
        drop(w);
        // Mutate only after the entire scratch file has succeeded.
        for k in index.keys() {
            for row in v[k].as_object_mut().unwrap().values_mut() {
                *row = match k.as_str() {
                    "lanes" => view(row, LANE_FIELDS),
                    "threads" => view(row, THREAD_FIELDS),
                    _ => Value::Null,
                };
            }
        }
        Ok(Self {
            file: Some(f),
            rows: index,
        })
    }
    fn offset(&self, table: &str, id: &str) -> Option<Offset> {
        self.rows.get(table)?.get(id).copied()
    }
    fn forget(&mut self, table: &str, id: &str) {
        if let Some(t) = self.rows.get_mut(table) {
            t.remove(id);
        }
    }
    fn bytes(&self, table: &str, id: &str) -> Res<Option<Vec<u8>>> {
        let Some((at, len)) = self.offset(table, id) else {
            return Ok(None);
        };
        Ok(Some(read_at(self.file.as_ref().unwrap(), at, len)?))
    }
}

#[derive(Default)]
struct Archive {
    file: Option<File>,
    lanes: BTreeMap<String, (Value, Offset)>,
    threads: BTreeMap<String, (Value, Offset)>,
    keys: HashMap<String, String>,
    bytes: u64,
}
impl Archive {
    fn load(path: &Path) -> Res<Self> {
        let mut a = Self::default();
        if !path.exists() {
            return Ok(a);
        }
        let f = File::open(path)?;
        let mut reader = BufReader::new(&f);
        let mut buf = Vec::new();
        loop {
            buf.clear();
            let n = reader.read_until(b'\n', &mut buf)?;
            if n == 0 {
                break;
            }
            let at = a.bytes;
            a.bytes += n as u64;
            if let Ok(v) = serde_json::from_slice::<Value>(&buf) {
                a.index(&v, (at, n))
            }
        }
        a.file = Some(f);
        Ok(a)
    }
    fn index(&mut self, v: &Value, pos: Offset) {
        if let Some(id) = v["id"].as_str() {
            self.lanes.insert(id.into(), (view(v, LANE_FIELDS), pos));
        }
        let saved = &v["archived_thread"];
        let t = &saved["value"];
        if let Some(id) = t["id"].as_str() {
            self.threads
                .insert(id.into(), (view(t, THREAD_FIELDS), pos));
            if let Some(k) = saved["indexedKey"].as_str() {
                self.keys.insert(k.into(), id.into());
            }
        }
    }
    fn read(&self, pos: Offset) -> Res<Value> {
        Ok(serde_json::from_slice(&read_at(
            self.file.as_ref().ok_or("missing archive")?,
            pos.0,
            pos.1,
        )?)?)
    }
    fn append(&mut self, path: &Path, records: &[Value]) -> Res<()> {
        let mut f = OpenOptions::new()
            .create(true)
            .append(true)
            .read(true)
            .mode(0o600)
            .open(path)?;
        let mut at = f.metadata()?.len();
        let mut positions = Vec::new();
        if at > 0 && read_at(&f, at - 1, 1)? != b"\n" {
            f.write_all(b"\n")?;
            at += 1;
        }
        for row in records {
            let mut bytes = serde_json::to_vec(row)?;
            bytes.push(10);
            f.write_all(&bytes)?;
            positions.push((at, bytes.len()));
            at += bytes.len() as u64;
        }
        f.sync_all()?;
        self.file = Some(f);
        self.bytes = at;
        for (row, pos) in records.iter().zip(positions) {
            self.index(row, pos);
        }
        Ok(())
    }
    fn compact(&mut self, path: &Path) -> Res<()> {
        if self.bytes
            <= self
                .lanes
                .values()
                .map(|(_, (_, n))| *n as u64)
                .sum::<u64>()
            || self.lanes.is_empty()
        {
            return Ok(());
        }
        if path.metadata()?.len() != self.bytes {
            return Ok(());
        }
        let mut order = Vec::new();
        for (id, (lane, pos)) in &self.lanes {
            let thread = self
                .threads
                .get(s(&lane["thread"]))
                .filter(|(t, _)| t["lane"] == id.as_str())
                .map(|(_, p)| *p);
            order.push((thread.unwrap_or(*pos).0, id.clone(), *pos, thread))
        }
        order.sort_by_key(|r| r.0);
        let tmp = suffixed(path, &format!(".{}", uuid()));
        let mut f = private(&tmp)?;
        let mut copied = 0;
        let result = (|| -> Res<()> {
            for (_, id, pos, thread) in order {
                let mut row = self.read(pos)?;
                if row["id"] != id.as_str() {
                    return Err("unsafe lane offset during compaction".into());
                }
                remove(&mut row, "archived_thread");
                if let Some(offset) = thread {
                    let mut saved = self.read(offset)?["archived_thread"].take();
                    if saved["value"]["id"] != row["thread"] || saved["value"]["lane"] != row["id"]
                    {
                        return Err("unsafe thread offset during compaction".into());
                    }
                    row["archived_thread"] = saved.take();
                    copied += 1;
                }
                writeln!(f, "{row}")?;
            }
            if copied != self.threads.len() {
                return Err("unmatched thread during compaction".into());
            }
            f.sync_all()?;
            drop(f);
            fs::copy(path, suffixed(&tmp, ".bak"))?;
            fs::rename(suffixed(&tmp, ".bak"), suffixed(path, ".bak"))?;
            fs::rename(&tmp, path)?;
            *self = Self::load(path)?;
            Ok(())
        })();
        let _ = fs::remove_file(tmp);
        result
    }
}

/// r1 supplies threadEvents and the local, nonblocking spool append.
pub trait ThreadSink: Send + Sync {
    fn changes(&self, view: &Value, was: &Value, at: &str, epoch: &str) -> (Vec<Value>, Value);
    fn record(&self, events: &[Value]) -> bool;
}
pub struct State {
    pub agent: String,
    pub dir: PathBuf,
    pub project: PathBuf,
    pub data: Value,
    pub new_lanes: Vec<String>,
    pub stopping: bool,
    pub failed: bool,
    pub journal: String,
    pub sink: Option<Arc<dyn ThreadSink>>,
    packed: Packed,
    archive: Archive,
    synced: HashMap<String, Value>,
    owners: VecDeque<(String, Value)>,
}
impl State {
    pub fn load(agent: &str, dir: PathBuf, project: PathBuf) -> Self {
        let archive = Archive::load(&dir.join("lanes-archive.jsonl")).unwrap_or_else(|e| {
            tracing::warn!("lanes: archive index unavailable: {e}");
            Archive::default()
        });
        let mut v = read_json(&dir.join("state.json"))
            .filter(Value::is_object)
            .unwrap_or_else(|| json!({}));
        for k in [
            "counters",
            "lanes",
            "threads",
            "outbound",
            "botmsgs",
            "topics",
            "tickets",
            "pushes",
            "followups",
        ] {
            if v[k].is_null() {
                v[k] = json!({});
            }
        }
        let interrupted: Vec<_> = object(&v["lanes"])
            .filter(|(_, l)| l["status"] == "running")
            .map(|(k, l)| (k.clone(), l.clone()))
            .collect();
        let mut keys = json!({});
        let mut synced = HashMap::new();
        for (id, t) in object(&v["threads"]) {
            if open(t) {
                if let Some(k) = key(t) {
                    keys[k] = t["id"].clone()
                }
            }
            let was = &v["thread_sent"][id];
            if !was.is_null() && matches(t, was) {
                synced.insert(id.clone(), was["owner"].clone());
            }
        }
        v["thread_keys"] = keys;
        let mut packed = Packed::pack(&dir, &mut v).unwrap_or_else(|e| {
            tracing::warn!("lanes: keeping decoded state after cache initialization failed: {e}");
            Packed::default()
        });
        if !packed.rows.contains_key("thread_sent") || !packed.rows.contains_key("threads") {
            synced.clear();
        }
        for (id, mut lane) in interrupted {
            packed.forget("lanes", &id);
            lane["status"] = json!("idle");
            v["lanes"][id] = lane;
        }
        Self {
            agent: agent.into(),
            dir,
            project,
            data: v,
            new_lanes: vec![],
            packed,
            archive,
            synced,
            owners: VecDeque::new(),
            sink: None,
            journal: uuid(),
            stopping: false,
            failed: false,
        }
    }
    pub fn may_persist(&self, admitted: Option<&str>) -> Res<bool> {
        match admitted {
            None => Ok(!self.stopping),
            Some(id) if id != self.journal || self.failed => {
                Err("outbound writer unavailable".into())
            }
            _ => Ok(true),
        }
    }
    pub fn peek(&self, table: &str, id: &str) -> Res<Value> {
        match self.packed.bytes(table, id) {
            Ok(Some(bytes)) => Ok(serde_json::from_slice(&bytes)?),
            Ok(None) => Ok(self.data[table][id].clone()),
            Err(e) => {
                tracing::warn!("lanes: state cache read failed: {e}");
                let mut disk = read_json(&self.dir.join("state.json"))
                    .ok_or("cannot recover packed lane state")?;
                remove(&mut disk[table], id)
                    .ok_or_else(|| "cannot recover packed lane state".into())
            }
        }
    }
    pub fn put(&mut self, table: &str, id: &str, value: Value) {
        self.packed.forget(table, id);
        self.data[table][id] = value;
    }
    pub fn delete(&mut self, table: &str, id: &str) {
        self.packed.forget(table, id);
        remove(&mut self.data[table], id);
    }
    pub fn touch(&mut self, table: &str, id: &str) -> Res<()> {
        if self.packed.offset(table, id).is_some() {
            self.put(table, id, self.peek(table, id)?);
        }
        Ok(())
    }
    pub fn lane(&mut self, id: &str) -> Res<Value> {
        if !id.is_empty() && self.data["lanes"][id].is_null() {
            if let Some((_, pos)) = self.archive.lanes.get(id) {
                let mut lane = self.archive.read(*pos)?;
                remove(&mut lane, "archived_thread");
                let thread = s(&lane["thread"]).to_owned();
                self.put("lanes", id, lane);
                self.thread(&thread)?;
            }
        }
        self.touch("lanes", id)?;
        Ok(self.data["lanes"][id].clone())
    }
    pub fn thread(&mut self, id: &str) -> Res<Value> {
        if !id.is_empty() && self.data["threads"][id].is_null() {
            if let Some((_, pos)) = self.archive.threads.get(id) {
                let saved = &self.archive.read(*pos)?["archived_thread"];
                let t = &saved["value"];
                self.put("threads", id, t.clone());
                if let Some(owner) = t["lane"].as_str().filter(|o| !o.is_empty() && *o != "main") {
                    self.lane(owner)?;
                }
                if truth(&saved["sent"]) && self.peek("thread_sent", id)?.is_null() {
                    self.put("thread_sent", id, saved["sent"].clone())
                }
                if let Some(k) = saved["indexedKey"]
                    .as_str()
                    .filter(|k| open(t) && self.archive.keys.get(*k).is_some_and(|v| v == id))
                {
                    if self.data["thread_keys"][k].is_null() {
                        self.data["thread_keys"][k] = json!(id)
                    }
                }
            }
        }
        self.touch("threads", id)?;
        Ok(self.data["threads"][id].clone())
    }
    pub fn summary(&self, id: &str) -> Option<&Value> {
        self.data["lanes"]
            .get(id)
            .or_else(|| self.archive.lanes.get(id).map(|(v, _)| v))
    }
    pub fn summaries(&self, threads: bool) -> Vec<&Value> {
        let (table, arch) = if threads {
            ("threads", &self.archive.threads)
        } else {
            ("lanes", &self.archive.lanes)
        };
        object(&self.data[table])
            .map(|(_, v)| v)
            .chain(
                arch.iter()
                    .filter(|(k, _)| self.data[table].get(*k).is_none())
                    .map(|(_, v)| &v.0),
            )
            .collect()
    }
    pub fn by_key(&mut self, kind: &str, k: &str) -> Res<Value> {
        let key = key_id(kind, k);
        let id = self.data["thread_keys"][&key]
            .as_str()
            .map(str::to_owned)
            .or_else(|| self.archive.keys.get(&key).cloned());
        let Some(id) = id else { return Ok(Value::Null) };
        let mut t = self.thread(&id)?;
        if let Some(alias) = t["alias_of"].as_str() {
            t = self.thread(alias)?
        }
        Ok(
            if t["state"] != "closed" && t["key_kind"] == kind && t["key"] == k {
                t
            } else {
                Value::Null
            },
        )
    }
    pub fn stamp(&mut self, id: &str, kind: &str, k: &str, title: Option<&str>) -> Res<bool> {
        let t = self.thread(id)?;
        if truth(&t["key_kind"]) {
            return Ok(t["key_kind"] == kind && t["key"] == k);
        }
        let other = self.by_key(kind, k)?;
        if !other.is_null() && other["id"] != id {
            return Ok(false);
        }
        let t = &mut self.data["threads"][id];
        t["key_kind"] = json!(kind);
        t["key"] = json!(k);
        if t["state"].is_null() {
            t["state"] = json!("open")
        }
        if let Some(title) = title.filter(|t1| !t1.is_empty() && !truth(&t["title"])) {
            t["title"] = json!(title)
        }
        self.data["thread_keys"][key_id(kind, k)] = json!(id);
        Ok(true)
    }
    pub fn ensure_thread(
        &mut self,
        id: &str,
        lane: Option<&str>,
        peer: Option<&str>,
        hops: i64,
        now: i64,
    ) -> Res<()> {
        if self.thread(id)?.is_null() {
            self.put("threads",id,json!({"id":id,"lane":lane,"peer":peer,"hops":hops,"tokens":0,"created":iso(now),"last":iso(now)}));
        }
        Ok(())
    }
    pub fn new_lane(&mut self, kind: &str, opts: &Value, now: i64) -> Res<Value> {
        let n = num(&self.data["counters"][kind]) + 1;
        self.data["counters"][kind] = json!(n);
        let id = format!("{}.{kind}.{n}", self.agent);
        let tid = opts["thread"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| format!("{}#t-{}", self.agent, crate::onsen::hex(3)));
        let sid = uuid();
        let mut l = json!({"id":id,"kind":kind,"n":n,"session_id":sid,"thread":tid,"status":"new","created":iso(now),"last":iso(now),"transcript":self.project.join(format!("{sid}.jsonl")),"runs":0,"tokens_in":0,"tokens_out":0});
        for (k, v) in object(opts) {
            if k != "thread" {
                l[k] = v.clone()
            }
        }
        self.put("lanes", &id, l.clone());
        self.ensure_thread(&tid, Some(&id), None, 0, now)?;
        if !truth(&self.data["threads"][&tid]["lane"]) {
            self.data["threads"][&tid]["lane"] = json!(id)
        }
        self.new_lanes.push(id);
        if !truth(&opts["thread"]) && kind != "reflex" {
            self.stamp(
                &tid,
                "item",
                &tid,
                Some(fallback(&l["title"], kind_name(kind))),
            )?;
        }
        self.save(None, now)?;
        Ok(l)
    }
    fn owner(&mut self, t: &Value) -> Value {
        let id = s(&t["lane"]);
        if id == "main" {
            return json!("main");
        }
        if id.is_empty() {
            return Value::Null;
        }
        let active = |l: &Value| {
            if l["status"] == "closed" {
                Value::Null
            } else {
                l["id"].clone()
            }
        };
        if let Some(l) = self.data["lanes"].get(id) {
            return active(l);
        }
        if let Some((_, v)) = self.owners.iter().find(|(k, _)| k == id) {
            return v.clone();
        }
        let owner = self
            .archive
            .lanes
            .get(id)
            .map(|(v, _)| active(v))
            .unwrap_or_default();
        if self.owners.len() >= 512 {
            self.owners.pop_front();
        }
        self.owners.push_back((id.to_owned(), owner.clone()));
        owner
    }
    fn sync_threads(&mut self, now: i64) -> Res<()> {
        let Some(sink) = self.sink.clone() else {
            return Ok(());
        };
        if self.data["thread_sent"].is_null() {
            self.data["thread_sent"] = json!({})
        }
        if self.data["thread_epoch"].is_null() {
            self.data["thread_epoch"] = json!(crate::onsen::hex(4))
        }
        let mut out = vec![];
        let ids: Vec<_> = object(&self.data["threads"])
            .filter(|(_, v)| key(v).is_some() && !truth(&v["alias_of"]))
            .map(|(id, _)| id.clone())
            .collect();
        for id in ids {
            let owner = self.owner(&self.data["threads"][&id].clone());
            if self.synced.get(&id) == Some(&owner)
                && self.packed.offset("threads", &id).is_some()
                && self.packed.offset("thread_sent", &id).is_some()
            {
                continue;
            }
            let t = self.thread(&id)?;
            self.touch("thread_sent", &id)?;
            let was = &self.data["thread_sent"][&id];
            if !was.is_null() && was["owner"] == owner && matches(&t, was) {
                continue;
            }
            let v = json!({"thread":id,"key_kind":t["key_kind"],"key":t["key"],"title":t["title"],"owner":owner,"state":fallback(&t["state"],"open"),"last_item":t["last_item"]});
            let (events, sent) = sink.changes(&v, was, &iso(now), s(&self.data["thread_epoch"]));
            if !events.is_empty() {
                out.extend(events);
                self.put("thread_sent", &id, sent);
            }
        }
        if !out.is_empty() && !sink.record(&out) {
            for e in out {
                self.delete("thread_sent", s(&e["thread"]));
            }
        }
        Ok(())
    }
    fn write_snapshot(&self) -> Res<()> {
        let p = self.dir.join("state.json");
        let tmp = suffixed(&p, &format!(".{}.tmp", std::process::id()));
        let write = || -> Res<()> {
            let mut f = BufWriter::with_capacity(
                32768,
                OpenOptions::new()
                    .create(true)
                    .truncate(true)
                    .write(true)
                    .mode(0o600)
                    .custom_flags(libc::O_NOFOLLOW)
                    .open(&tmp)?,
            );
            write!(f, "{{")?;
            for (i, (k, v)) in object(&self.data).enumerate() {
                if i > 0 {
                    write!(f, ",")?
                }
                write!(f, "{}:", json!(k))?;
                if self.packed.rows.contains_key(k) {
                    write!(f, "{{")?;
                    for (j, (id, row)) in object(v).enumerate() {
                        if j > 0 {
                            write!(f, ",")?
                        }
                        write!(f, "{}:", json!(id))?;
                        match self.packed.bytes(k, id) {
                            Ok(Some(bytes)) => f.write_all(&bytes)?,
                            Ok(None) => serde_json::to_writer(&mut f, row)?,
                            Err(_) => serde_json::to_writer(&mut f, &self.peek(k, id)?)?,
                        }
                    }
                    write!(f, "}}")?;
                } else {
                    serde_json::to_writer(&mut f, v)?;
                }
            }
            writeln!(f, "}}")?;
            f.flush()?;
            drop(f);
            fs::rename(&tmp, &p)?;
            Ok(())
        };
        let result = write();
        if result.is_err() {
            let _ = fs::remove_file(tmp);
        }
        result
    }
    pub fn save(&mut self, admitted: Option<&str>, now: i64) -> Res<()> {
        if !self.may_persist(admitted)? {
            return Ok(());
        }
        if let Err(e) = self.sync_threads(now) {
            tracing::warn!("lanes: thread sync: {e}")
        }
        if let Err(e) = self.write_snapshot() {
            tracing::error!("lanes: state save failed: {e}");
            if admitted.is_some() {
                return Err(e);
            }
        }
        Ok(())
    }
    pub fn archive_old(&mut self, now: i64, days: f64, busy: &HashSet<String>) -> usize {
        if self.stopping || self.failed {
            return 0;
        }
        self.archive_batch(now, days, busy).unwrap_or_else(|e| {
            tracing::error!("lanes: archive failed: {e}");
            0
        })
    }
    fn archive_batch(&mut self, now: i64, days: f64, busy: &HashSet<String>) -> Res<usize> {
        let days = if days.is_finite() && days >= 0. {
            days
        } else {
            7.
        };
        let cutoff = now as f64 - days * 86_400_000.;
        let old = |v: &Value| ts(&v["last"]).is_some_and(|ms| (ms as f64) < cutoff);
        let mut cold = vec![];
        let mut shared = HashSet::new();
        for (id, l) in object(&self.data["lanes"]) {
            if matches!(s(&l["status"]), "closed" | "idle")
                && old(l)
                && (num(&l["runs"]) > 0 || truth(&l["closed_at"]))
                && !busy.contains(id)
                && list(&self.data["steering"][id]).is_empty()
                && self.data["curator"]["lane"] != id.as_str()
                && !(l["topic_close"] == "pending" && !truth(&l["topic_done"]))
            {
                cold.push(self.peek("lanes", id)?);
            } else {
                shared.insert(s(&l["thread"]).to_owned());
            }
        }
        let file = self.dir.join("lanes-archive.jsonl");
        if cold.is_empty() {
            self.archive.compact(&file)?;
            return Ok(0);
        }
        for l in &mut cold {
            let id = s(&l["thread"]);
            let t = self.peek("threads", id)?;
            if t.is_null() || t["lane"] != l["id"] || shared.contains(id) || !old(&t) {
                continue;
            }
            let sent = self.peek("thread_sent", id)?;
            let dm = t["key_kind"] == "tg" && truth(&t["key"]) && !s(&t["key"]).starts_with("tg:-");
            if truth(&t["key_kind"])
                && (sent.is_null()
                    || dm
                    || t["title_v"] != 4
                    || sent["owner"] != self.owner(&t)
                    || !matches(&t, &sent))
            {
                continue;
            }
            let mut saved = json!({"value":t});
            if !sent.is_null() {
                saved["sent"] = sent;
            }
            if let Some(k) = key(&t).filter(|k| self.data["thread_keys"][k] == id) {
                saved["indexedKey"] = json!(k)
            }
            l["archived_thread"] = saved;
        }
        self.archive.append(&file, &cold)?;
        self.owners.clear();
        for l in &cold {
            self.delete("lanes", s(&l["id"]));
            let saved = &l["archived_thread"];
            if let Some(id) = saved["value"]["id"].as_str() {
                self.delete("threads", id);
                self.synced.remove(id);
                self.delete("thread_sent", id);
                if let Some(k) = saved["indexedKey"].as_str() {
                    self.delete("thread_keys", k)
                }
            }
        }
        let moved = cold.len();
        drop(cold);
        self.save(None, now)?;
        self.archive.compact(&file)?;
        if moved >= 512 {
            self.synced.shrink_to_fit();
        }
        Ok(moved)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn counters_restore_and_return_from_archive() {
        let d = Temp::new();
        mkdir(&d.0.join("run")).unwrap();
        let load = || State::load("sonn", d.0.clone(), d.0.join("project"));
        let mut st = load();
        st.data["counters"]["worker"] = json!(2);
        let l = st.new_lane("worker", &json!({}), 1000).unwrap();
        let id = s(&l["id"]);
        let tid = s(&l["thread"]);
        assert_eq!(id, "sonn.worker.3");
        assert!(valid_uuid(s(&l["session_id"])));
        assert_eq!(st.data["thread_keys"][key_id("item", tid)], tid);
        st.data["lanes"][id]["status"] = json!("running");
        st.data["lanes"][id]["runs"] = json!(1);
        st.save(None, 2000).unwrap();
        let mut st = load();
        assert_eq!(st.data["lanes"][id]["status"], "idle");
        st.data["threads"][tid]["title_v"] = json!(4);
        st.data["thread_sent"][tid] = json!({"owner":id,"state":"open"});
        assert_eq!(st.archive_old(8 * 86400000, 7., &HashSet::new()), 1);
        let mut st = load();
        assert!(st.data["lanes"][id].is_null());
        assert_eq!(st.thread(tid).unwrap()["lane"], id);
        assert_eq!(st.summaries(false).len(), 1);
        assert_eq!(st.by_key("item", tid).unwrap()["id"], tid);
        let other = st.new_lane("reflex", &json!({}), 3000).unwrap();
        assert!(!st.stamp(s(&other["thread"]), "item", tid, None).unwrap());
    }
    struct NoChanges;
    impl ThreadSink for NoChanges {
        fn changes(&self, _: &Value, _: &Value, _: &str, _: &str) -> (Vec<Value>, Value) {
            panic!("unchanged thread")
        }
        fn record(&self, _: &[Value]) -> bool {
            panic!("spool called")
        }
    }
    #[test]
    fn packed_owners_are_not_materialized_on_save() {
        let d = Temp::new();
        mkdir(&d.0.join("run")).unwrap();
        let mut v = json!({});
        for i in 0..256 {
            let k = i.to_string();
            v["threads"][&k] =
                json!({"id":k,"key_kind":"item","key":k,"lane":"main","fresh":8,"fresh_base":2});
            v["thread_sent"][&k] = json!({"state":"open","owner":"main"});
        }
        fs::write(d.0.join("state.json"), v.to_string()).unwrap();
        let mut st = State::load("a", d.0.clone(), d.0.clone());
        st.sink = Some(Arc::new(NoChanges));
        st.save(None, 0).unwrap();
        for k in ["threads", "thread_sent"] {
            assert_eq!(st.packed.rows[k].len(), 256)
        }
        let mut t = st.thread("7").unwrap();
        assert_eq!(fresh(&t), 6);
        fresh_run(&mut t);
        assert_eq!(fresh(&t), 0);
        assert!(st.save(Some("replaced"), 0).is_err());
    }
}
