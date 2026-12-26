//! A3. The mutable lane tables and a per-boot cache of unchanged rows.
use super::{archive::Archive, journal::Journal, *};
use crate::config::AgentConf;
use std::{collections::VecDeque, io::BufWriter};

const TABLES: [&str; 5] = ["lanes", "threads", "outbound", "inbound", "thread_sent"];
const LANE:&str="id kind n thread status created last runs tokens_in topic title anchor closed_at topic_done topic_close session_id transcript topic_name rotated";
const THREAD: &str = "id lane peer last state stopped stopped_at key_kind key alias_of title_v";
pub const TITLE_V: i64 = 4;
pub fn key_id(kind: &str, key: &str) -> String {
    format!("{kind}\u{1}{key}")
}
pub fn dm(t: &V) -> bool {
    t["key_kind"] == "tg" && yes(&t["key"]) && !s(&t["key"]).starts_with("tg:-")
}
pub fn matches_sent(t: &V, was: &V) -> bool {
    was["state"] == t["state"].as_str().unwrap_or("open")
        && (!yes(&t["last_item"]) || t["last_item"]["id"] == was["item"])
        && (was.get("title").is_none()
            || !yes(&t["title"])
            || was["title"] == t["title"]
            || t["state"] == "closed")
}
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
pub fn switched(setting: &str, agent: &str) -> bool {
    setting
        .split(',')
        .map(str::trim)
        .any(|x| !x.is_empty() && (x == "*" || x == agent))
}
#[derive(Clone, Copy)]
struct Range {
    start: u64,
    len: usize,
}
struct Cache {
    file: File,
    offsets: HashMap<String, HashMap<String, Range>>,
}
impl Cache {
    fn pack(folder: &Path, root: &V) -> Res<Self> {
        let path = folder.join("run").join(format!("state-rows-{}", uuid()));
        let file = OpenOptions::new()
            .create_new(true)
            .mode(0o600)
            .read(true)
            .write(true)
            .open(&path)?;
        fs::remove_file(path)?;
        let mut cache = Self {
            file,
            offsets: HashMap::new(),
        };
        let mut pos = 0;
        let mut out = BufWriter::with_capacity(32768, &cache.file);
        for table in TABLES {
            let Some(map) = root[table].as_object().filter(|m| m.len() >= 256) else {
                continue;
            };
            let offsets = cache.offsets.entry(table.into()).or_default();
            for (id, r) in map {
                let bytes = serde_json::to_vec(r)?;
                offsets.insert(
                    id.clone(),
                    Range {
                        start: pos,
                        len: bytes.len(),
                    },
                );
                out.write_all(&bytes)?;
                pos += bytes.len() as u64;
            }
        }
        out.flush()?;
        drop(out);
        Ok(cache)
    }
    fn range(&self, t: &str, id: &str) -> Option<Range> {
        self.offsets.get(t)?.get(id).copied()
    }
    fn read(&self, r: Range) -> Res<V> {
        let mut bytes = vec![0; r.len];
        self.file.read_exact_at(&mut bytes, r.start)?;
        Ok(serde_json::from_slice(&bytes)?)
    }
    fn copy(&self, out: &mut impl Write, r: Range) -> Res<()> {
        let mut buf = [0; 65536];
        let mut copied = 0;
        while copied < r.len {
            let n = buf.len().min(r.len - copied);
            self.file
                .read_exact_at(&mut buf[..n], r.start + copied as u64)?;
            out.write_all(&buf[..n])?;
            copied += n
        }
        Ok(())
    }
}
pub type Sync = Box<dyn FnMut(&mut State) -> Res<()> + Send>;
pub struct State {
    pub instance: String,
    pub names: Option<super::titles::MemberNames>,
    thread_order: Vec<String>,
    pub(super) topic_order: VecDeque<String>,
    pub(super) event_threads: VecDeque<(String, String)>,
    pub(super) refused: HashMap<String, u32>,
    pub(super) refusal_pending: bool,
    pub calls: super::replies::Calls,
    pub no_status_warn_at: i64,
    pub router_cache: super::rules::Cache,
    pub timing: super::timing::Timing,
    pub conf: AgentConf,
    pub agent: String,
    pub dir: PathBuf,
    pub journal: Journal,
    // Packed rows have only a read-only projection here. Use edit before mutation.
    pub(super) data: V,
    cache: Option<Cache>,
    pub(super) archive: Option<Archive>,
    pub(super) owners: VecDeque<(String, V)>,
    pub(super) synced: HashMap<String, V>,
    pub stopping: bool,
    pub running: HashSet<String>,
    pub queue: Vec<V>,
    pub main: Option<V>,
    pub sync: Option<Sync>,
    pub taps: super::audit::Taps,
    pub wall_active: bool,
    pub person_target: Option<String>,
    pub delivery: super::main_queue::MainQueue,
}
impl State {
    pub fn load(conf: AgentConf, journal: Journal) -> Res<Self> {
        let agent = conf
            .lanes_agent
            .clone()
            .unwrap_or_else(|| conf.name.clone());
        let folder = conf
            .lanes_dir
            .clone()
            .or_else(|| conf.workspace.as_ref().map(|w| w.join(".lanes")))
            .ok_or("missing lane workspace")?;
        dir(&folder)?;
        dir(&folder.join("run"))?;
        let archive = if folder.join("lanes-archive.jsonl").exists() {
            Archive::open(&folder, &journal.db)
                .map_err(|e| tracing::warn!("lanes: archive index unavailable: {e}"))
                .ok()
        } else {
            None
        };
        let raw = fs::read_to_string(folder.join("state.json")).unwrap_or_default();
        let mut data: V = serde_json::from_str::<V>(&raw)
            .ok()
            .filter(V::is_object)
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
            if data[k].is_null() {
                data[k] = json!({})
            }
        }
        let interrupted: Vec<_> = entries(&data["lanes"])
            .filter(|(_, l)| l["status"] == "running")
            .map(|(_, l)| l.clone())
            .collect();
        let mut keys = json!({});
        let thread_order = if entries(&data["threads"]).next().is_some() {
            journal
                .db
                .prepare("SELECT key FROM json_each(?, '$.threads')")?
                .query_map([&raw], |r| r.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?
        } else {
            vec![]
        };
        for id in &thread_order {
            let t = &data["threads"][id];
            if yes(&t["key_kind"])
                && yes(&t["key"])
                && t["state"] != "closed"
                && !yes(&t["alias_of"])
            {
                keys[key_id(s(&t["key_kind"]), s(&t["key"]))] = t["id"].clone()
            }
        }
        data["thread_keys"] = keys;
        let mut synced = HashMap::new();
        let mut cache = None;
        if TABLES[..4]
            .iter()
            .any(|t| data[*t].as_object().is_some_and(|m| m.len() >= 256))
        {
            match Cache::pack(&folder, &data) {
                Ok(c) => {
                    if switched(conf.lanes_wake_decide.as_deref().unwrap_or(""), &agent)
                        && c.offsets.contains_key("threads")
                        && c.offsets.contains_key("thread_sent")
                    {
                        for (id, t) in entries(&data["threads"]) {
                            let was = &data["thread_sent"][id];
                            if yes(was) && matches_sent(t, was) {
                                synced.insert(id.clone(), was["owner"].clone());
                            }
                        }
                    }
                    for (table, map) in &c.offsets {
                        let fields = match table.as_str() {
                            "lanes" => LANE,
                            "threads" => THREAD,
                            _ => "",
                        };
                        for id in map.keys() {
                            let r = &mut data[table][id];
                            let mut view = json!({});
                            for k in fields.split_ascii_whitespace() {
                                if let Some(v) = r.get(k) {
                                    view[k] = v.clone()
                                }
                            }
                            *r = view;
                        }
                    }
                    cache = Some(c)
                }
                Err(e) => tracing::warn!(
                    "lanes: keeping decoded state after cache initialization failed: {e}"
                ),
            }
        }
        let topic_order = if data["msg_topics"].is_object() {
            journal
                .db
                .prepare("SELECT key FROM json_each(?, '$.msg_topics')")?
                .query_map([raw], |r| r.get::<_, String>(0))?
                .collect::<Result<VecDeque<_>, _>>()?
        } else {
            VecDeque::new()
        };
        let main = journal.last_main.clone();
        let mut state = Self {
            instance: uuid(),
            names: None,
            thread_order,
            topic_order,
            event_threads: Default::default(),
            refused: Default::default(),
            refusal_pending: false,
            calls: Default::default(),
            no_status_warn_at: 0,
            router_cache: Default::default(),
            timing: Default::default(),
            conf,
            agent,
            dir: folder,
            journal,
            data,
            cache,
            archive,
            owners: VecDeque::new(),
            synced,
            stopping: false,
            running: HashSet::new(),
            queue: vec![],
            main,
            sync: None,
            taps: Default::default(),
            wall_active: false,
            person_target: None,
            delivery: Default::default(),
        };
        for mut l in interrupted {
            l["status"] = json!("idle");
            let id = string(&l["id"]);
            state.put("lanes", &id, l);
        }
        Ok(state)
    }
    pub fn view(&self, t: &str, id: &str) -> Option<&V> {
        self.data[t].get(id)
    }
    pub fn ids(&self, t: &str) -> Vec<String> {
        if t == "threads" {
            return self.thread_order.clone();
        }
        entries(&self.data[t]).map(|(id, _)| id.clone()).collect()
    }
    pub fn packed(&self, t: &str, id: &str) -> bool {
        self.cache.as_ref().and_then(|c| c.range(t, id)).is_some()
    }
    fn forget(&mut self, t: &str, id: &str) {
        if let Some(m) = self.cache.as_mut().and_then(|c| c.offsets.get_mut(t)) {
            m.remove(id);
        }
    }
    pub fn put(&mut self, t: &str, id: &str, v: V) {
        self.forget(t, id);
        if t == "threads" && self.view(t, id).is_none() {
            self.thread_order.push(id.into())
        }
        self.data[t][id] = v;
    }
    pub fn delete(&mut self, t: &str, id: &str) {
        self.forget(t, id);
        if t == "threads" {
            self.thread_order.retain(|x| x != id)
        }
        remove(&mut self.data[t], id);
    }
    fn recover(&mut self) -> Res<()> {
        let Some(cache) = &self.cache else {
            return Ok(());
        };
        let disk: V = serde_json::from_reader(File::open(self.dir.join("state.json"))?)?;
        for (table, ids) in &cache.offsets {
            for id in ids.keys() {
                if !disk[table][id].is_object() {
                    return Err(format!("missing cached row in {table} snapshot").into());
                }
                self.data[table][id] = disk[table][id].clone()
            }
        }
        self.cache = None;
        Ok(())
    }
    pub fn peek(&mut self, t: &str, id: &str) -> Res<Option<V>> {
        if let Some(c) = &self.cache {
            if let Some(range) = c.range(t, id) {
                match c.read(range) {
                    Ok(row) => return Ok(Some(row)),
                    Err(e) => {
                        tracing::warn!("lanes: state cache read failed, restoring unchanged rows from state.json: {e}");
                        self.recover()?
                    }
                }
            }
        }
        Ok(self.view(t, id).cloned())
    }
    pub fn edit(&mut self, t: &str, id: &str) -> Res<Option<&mut V>> {
        if self.packed(t, id) {
            let r = self.peek(t, id)?.ok_or("missing cached row")?;
            self.put(t, id, r);
        }
        Ok(self.data[t].get_mut(id))
    }
    fn serialize(&self, path: &Path) -> Res<()> {
        let mut out = BufWriter::with_capacity(
            32768,
            OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .mode(0o600)
                .open(path)?,
        );
        out.write_all(b"{")?;
        for (i, (t, v)) in entries(&self.data).enumerate() {
            if i != 0 {
                out.write_all(b",")?
            }
            serde_json::to_writer(&mut out, t)?;
            out.write_all(b":")?;
            if t == "msg_topics" && v.is_object() {
                out.write_all(b"{")?;
                for (i, k) in self.topic_order.iter().enumerate() {
                    if i > 0 {
                        out.write_all(b",")?
                    }
                    serde_json::to_writer(&mut out, k)?;
                    out.write_all(b":")?;
                    serde_json::to_writer(&mut out, &v[k])?
                }
                out.write_all(b"}")?;
            } else if t == "threads"
                || self
                    .cache
                    .as_ref()
                    .is_some_and(|c| c.offsets.contains_key(t))
            {
                out.write_all(b"{")?;
                for (n, id) in self.ids(t).iter().enumerate() {
                    let row = &v[id];
                    if n != 0 {
                        out.write_all(b",")?
                    }
                    serde_json::to_writer(&mut out, id)?;
                    out.write_all(b":")?;
                    if let Some((cache, r)) = self
                        .cache
                        .as_ref()
                        .and_then(|c| c.range(t, id).map(|r| (c, r)))
                    {
                        cache.copy(&mut out, r)?
                    } else {
                        serde_json::to_writer(&mut out, row)?
                    }
                }
                out.write_all(b"}")?;
            } else {
                serde_json::to_writer(&mut out, v)?
            }
        }
        out.write_all(b"}\n")?;
        out.flush()?;
        Ok(())
    }
    pub fn save(&mut self, required: bool) -> Res<()> {
        if !required && self.stopping {
            return Ok(());
        }
        self.journal.writer()?;
        if let Some(mut sync) = self.sync.take() {
            if let Err(e) = sync(self) {
                tracing::warn!("lanes: thread sync: {e}")
            }
            self.sync = Some(sync)
        }
        self.write_snapshot(required)
    }
    pub(super) fn write_snapshot(&mut self, required: bool) -> Res<()> {
        self.journal.writer()?;
        let tmp = self
            .dir
            .join(format!("state.json.{}.tmp", std::process::id()));
        let result = (|| -> Res<()> {
            if let Err(e) = self.serialize(&tmp) {
                if self.cache.is_none() {
                    return Err(e);
                }
                tracing::warn!("lanes: state cache copy failed, writing full state: {e}");
                self.recover()?;
                self.serialize(&tmp)?;
            }
            fs::rename(&tmp, self.dir.join("state.json"))?;
            Ok(())
        })();
        if let Err(e) = result {
            let _ = fs::remove_file(&tmp);
            tracing::error!("lanes: state save failed: {e}");
            if required {
                return Err(e);
            }
        }
        Ok(())
    }
    #[cfg(test)]
    pub fn test(folder: &Path) -> Res<Self> {
        let mut conf: AgentConf = toml::from_str("name='nestor'\nlanes_wake_decide='*'")?;
        conf.lanes_dir = Some(folder.into());
        Self::load(conf, Journal::test(&folder.join("state.db"))?)
    }
}
#[test]
fn packed_snapshot_recovery() -> Res<()> {
    let dir = temp();
    let mut data = json!({"lanes":{}});
    for i in 0..257 {
        let id = i.to_string();
        data["lanes"][&id] = json!({"id":id,"status":if i==0{"running"}else{"idle"},"deep":{"v":i}})
    }
    fs::write(dir.join("state.json"), data.to_string())?;
    let mut state = State::test(&dir)?;
    assert!(state.packed("lanes", "3"));
    state.delete("lanes", "2");
    state.edit("lanes", "4")?.unwrap()["deep"]["v"] = json!(99);
    state.cache.as_ref().unwrap().file.set_len(0)?;
    state.save(true)?;
    let disk: V = serde_json::from_reader(File::open(dir.join("state.json"))?)?;
    assert_eq!(disk["lanes"]["0"]["status"], "idle");
    assert!(disk["lanes"].get("2").is_none());
    assert_eq!(disk["lanes"]["4"]["deep"]["v"], 99);
    assert_eq!(disk["lanes"]["3"]["deep"]["v"], 3);
    drop(state);
    fs::remove_dir_all(dir)?;
    Ok(())
}
