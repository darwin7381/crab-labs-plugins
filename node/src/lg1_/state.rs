use super::*;
const TABLES: [&str; 5] = ["lanes", "threads", "outbound", "inbound", "thread_sent"];
const LANE:&str="id kind n thread status created last runs tokens_in topic title anchor closed_at topic_done topic_close session_id transcript topic_name rotated";
const THREAD: &str = "id lane peer last state stopped stopped_at key_kind key alias_of title_v";
pub(super) fn projection(v: &V, fields: &str) -> V {
    let mut p = json!({});
    for k in fields.split_whitespace() {
        if let Some(val) = v.get(k) {
            p[k] = val.clone()
        }
    }
    p
}
pub fn key_id(kk: &str, key: &str) -> String {
    format!("{kk}\u{1}{key}")
}
pub fn thread_matches(t: &V, prev: &V) -> bool {
    prev["state"] == t["state"].as_str().unwrap_or("open")
        && (!truth(&t["last_item"]) || prev["item"] == t["last_item"]["id"])
        && (prev.get("title").is_none()
            || !truth(&t["title"])
            || prev["title"] == t["title"]
            || t["state"] == "closed")
}
struct Slot {
    start: u64,
    value: u64,
    end: u64,
    view: Option<V>,
}
pub struct State {
    pub data: V,
    path: PathBuf,
    cache: Option<File>,
    slots: Vec<Slot>,
    pub synced: HashMap<String, V>,
}
impl State {
    pub fn load(dir: &Path) -> Self {
        let path = dir.join("state.json");
        let mut data: V = fs::read(&path)
            .ok()
            .and_then(|b| serde_json::from_slice::<V>(&b).ok())
            .filter(V::is_object)
            .unwrap_or_else(|| json!({}));
        for key in [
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
            if data[key].is_null() {
                data[key] = json!({})
            }
        }
        let interrupted: Vec<_> = map(&data["lanes"])
            .filter(|(_, l)| l["status"] == "running")
            .map(|(k, l)| (k.clone(), l.clone()))
            .collect();
        let mut keys = json!({});
        for (_, t) in map(&data["threads"]) {
            if truth(&t["key_kind"])
                && truth(&t["key"])
                && t["state"] != "closed"
                && !truth(&t["alias_of"])
            {
                keys[key_id(s(&t["key_kind"]), s(&t["key"]))] = t["id"].clone()
            }
        }
        data["thread_keys"] = keys;
        let mut st = Self {
            data,
            path,
            cache: None,
            slots: vec![],
            synced: HashMap::new(),
        };
        if TABLES[..4].iter().any(|k| map(&st.data[k]).count() >= 256) {
            if let Err(e) = st.pack(dir) {
                tracing::warn!(
                    "lanes: keeping decoded state after cache initialization failed: {e}"
                )
            }
        }
        for (id, mut lane) in interrupted {
            lane["status"] = json!("idle");
            st.data["lanes"][id] = lane
        }
        st
    }
    fn pack(&mut self, dir: &Path) -> Res<()> {
        let name = dir.join("run").join(format!("state-rows-{}", uuid()));
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&name)?;
        fs::remove_file(name)?;
        let mut w = io::BufWriter::with_capacity(32768, &file);
        let mut slots = vec![];
        let mut pos = 0;
        let mut packed = vec![];
        for table in TABLES {
            if map(&self.data[table]).count() < 256 {
                continue;
            }
            let mut values = json!({});
            for (id, v) in map(&self.data[table]) {
                let field = format!(",{}:", json!(id));
                let raw = v.to_string();
                w.write_all(field.as_bytes())?;
                w.write_all(raw.as_bytes())?;
                let value = pos + field.len() as u64;
                let end = value + raw.len() as u64;
                let view = match table {
                    "lanes" => Some(projection(v, LANE)),
                    "threads" => Some(projection(v, THREAD)),
                    _ => None,
                };
                values[id] = json!(slots.len());
                slots.push(Slot {
                    start: pos,
                    value,
                    end,
                    view,
                });
                pos = end;
            }
            packed.push((table, values));
        }
        w.flush()?;
        drop(w);
        if packed.iter().any(|x| x.0 == "threads") && packed.iter().any(|x| x.0 == "thread_sent") {
            for (id, t) in map(&self.data["threads"]) {
                let was = &self.data["thread_sent"][id];
                if !was.is_null() && thread_matches(t, was) {
                    self.synced.insert(id.clone(), was["owner"].clone());
                }
            }
        }
        for (k, v) in packed {
            self.data[k] = v
        }
        self.cache = Some(file);
        self.slots = slots;
        Ok(())
    }
    fn slot(&self, table: &str, id: &str) -> Option<&Slot> {
        if !TABLES.contains(&table) {
            return None;
        }
        self.slots.get(self.data[table][id].as_u64()? as usize)
    }
    pub fn packed(&self, table: &str, id: &str) -> bool {
        self.slot(table, id).is_some()
    }
    fn recover(&mut self) -> Res<()> {
        let disk: V = serde_json::from_slice(&fs::read(&self.path)?)?;
        for t in TABLES {
            if let Some(m) = self.data[t].as_object_mut() {
                for (id, v) in m {
                    if v.is_number() {
                        let x = &disk[t][id];
                        if !x.is_object() {
                            return Err(format!("missing cached row in {t} snapshot").into());
                        }
                        *v = x.clone()
                    }
                }
            }
        }
        self.slots.clear();
        self.cache = None;
        self.synced.clear();
        Ok(())
    }
    pub fn peek(&mut self, t: &str, id: &str) -> Res<Option<V>> {
        let Some(slot) = self.slot(t, id) else {
            return Ok(self.data[t].get(id).cloned());
        };
        let read = || -> Res<V> {
            let mut bytes = vec![0; (slot.end - slot.value) as usize];
            self.cache
                .as_ref()
                .ok_or("short lane state cache read")?
                .read_exact_at(&mut bytes, slot.value)?;
            Ok(serde_json::from_slice(&bytes)?)
        };
        match read() {
            Ok(v) => Ok(Some(v)),
            Err(e) => {
                tracing::warn!(
                    "lanes: state cache read failed, restoring unchanged rows from state.json: {e}"
                );
                self.recover()?;
                Ok(self.data[t].get(id).cloned())
            }
        }
    }
    pub fn get(&mut self, t: &str, id: &str) -> Res<Option<&mut V>> {
        if self.packed(t, id) {
            let v = self.peek(t, id)?.unwrap();
            self.data[t][id] = v
        }
        Ok(self.data[t].get_mut(id))
    }
    pub fn view(&self, t: &str, id: &str) -> Option<V> {
        if let Some(slot) = self.slot(t, id) {
            return slot.view.clone();
        }
        Some(projection(
            self.data[t].get(id)?,
            if t == "lanes" { LANE } else { THREAD },
        ))
    }
    pub fn views(&self, t: &str) -> Vec<V> {
        map(&self.data[t])
            .filter_map(|(id, _)| self.view(t, id))
            .collect()
    }
    fn stream(&self, f: &mut File, copy_failed: &mut bool) -> Res<()> {
        let mut w = io::BufWriter::with_capacity(32768, f);
        let copy = |w: &mut io::BufWriter<&mut File>, range: &mut Option<(u64, u64)>| -> Res<()> {
            if let Some((mut at, end)) = range.take() {
                let mut buf = [0; 65536];
                while at < end {
                    let n = (end - at).min(65536) as usize;
                    self.cache
                        .as_ref()
                        .ok_or("short lane state cache read")?
                        .read_exact_at(&mut buf[..n], at)?;
                    w.write_all(&buf[..n])?;
                    at += n as u64
                }
            }
            Ok(())
        };
        write!(w, "{{")?;
        for (i, (t, table)) in map(&self.data).enumerate() {
            write!(w, "{}{}:", if i == 0 { "" } else { "," }, json!(t))?;
            if !TABLES.contains(&t.as_str()) || !table.is_object() {
                serde_json::to_writer(&mut w, table)?;
                continue;
            }
            write!(w, "{{")?;
            let mut range: Option<(u64, u64)> = None;
            for (j, (id, row)) in map(table).enumerate() {
                let slot = self.slot(t, id);
                if let (Some(x), Some((_, to))) = (slot, &mut range) {
                    if *to == x.start {
                        *to = x.end;
                        continue;
                    }
                }
                copy(&mut w, &mut range).inspect_err(|_| *copy_failed = true)?;
                if let Some(x) = slot {
                    range = Some((x.start + u64::from(j == 0), x.end))
                } else {
                    write!(w, "{}{}:", if j == 0 { "" } else { "," }, json!(id))?;
                    serde_json::to_writer(&mut w, row)?;
                }
            }
            copy(&mut w, &mut range).inspect_err(|_| *copy_failed = true)?;
            write!(w, "}}")?;
        }
        writeln!(w, "}}")?;
        w.flush()?;
        Ok(())
    }
    pub fn save(&mut self) -> Res<()> {
        let tmp = temp(&self.path);
        let _ = fs::remove_file(&tmp);
        let mut copy_failed = false;
        let res = (|| -> Res<()> {
            let mut f = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp)?;
            self.stream(&mut f, &mut copy_failed)?;
            drop(f);
            fs::rename(&tmp, &self.path)?;
            Ok(())
        })();
        if res.is_err() {
            let _ = fs::remove_file(&tmp);
        }
        if !copy_failed {
            return res;
        }
        tracing::warn!(
            "lanes: state cache copy failed, writing full state: {}",
            res.unwrap_err()
        );
        self.recover()?;
        let mut raw = serde_json::to_vec(&self.data)?;
        raw.push(b'\n');
        let ret = atomic(&self.path, &raw, 0o600);
        if ret.is_err() {
            let _ = fs::remove_file(tmp);
        }
        Ok(ret?)
    }
}
impl Ledger {
    pub fn save_state(&mut self, admitted: Option<&str>) -> Res<()> {
        if !self.may_persist(admitted)? {
            return Ok(());
        }
        if let Err(e) = self.sync_threads() {
            tracing::warn!("lanes: thread sync: {e}")
        }
        if let Err(e) = self.state.save() {
            tracing::error!("lanes: state save failed: {e}");
            if admitted.is_some() {
                return Err(e);
            }
        }
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn lost_cache_preserves_startup_edits_deletes_and_replacements() {
        let lab = Lab::new();
        mkdir(&lab.0.join("run")).unwrap();
        let mut v = json!({});
        for i in 0..300 {
            v["lanes"][format!("w{i}")] =
                json!({"id":format!("w{i}"),"status":if i==0{"running"}else{"new"}});
            v["outbound"][format!("id{i}")] = json!({"child":{"i":i}})
        }
        fs::write(lab.0.join("state.json"), v.to_string()).unwrap();
        let mut st = State::load(&lab.0);
        assert!(st.packed("lanes", "w299"));
        assert_eq!(st.peek("lanes", "w299").unwrap().unwrap()["status"], "new");
        assert!(st.packed("lanes", "w299"));
        st.data["topic_names"]["123"] = json!("first change");
        st.get("outbound", "id0").unwrap().unwrap()["child"]["i"] = json!(8);
        remove(&mut st.data["outbound"], "id1");
        st.data["outbound"]["id2"] = json!({"n":42});
        st.cache.as_ref().unwrap().set_len(0).unwrap();
        st.save().unwrap();
        let mut st = State::load(&lab.0);
        st.save().unwrap();
        let d: V = serde_json::from_slice(&fs::read(&st.path).unwrap()).unwrap();
        assert_eq!(d["lanes"]["w0"]["status"], "idle");
        assert_eq!(d["lanes"]["w299"]["status"], "new");
        assert_eq!(d["topic_names"]["123"], "first change");
        assert_eq!(d["outbound"]["id0"]["child"]["i"], 8);
        assert!(d["outbound"].get("id1").is_none());
        assert_eq!(d["outbound"]["id2"]["n"], 42);
        assert_eq!(d["outbound"]["id299"]["child"]["i"], 299);
    }
}
impl Ledger {
    pub fn sync_threads(&mut self) -> Res<()> {
        Ok(())
    }
}
