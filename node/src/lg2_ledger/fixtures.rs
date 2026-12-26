use super::*;
#[derive(Default)]
pub struct Fake {
    pub rows: V,
    pub writes: Vec<(&'static str, V)>,
    pub ledger: Vec<V>,
    pub notes: Vec<String>,
    pub saved: V,
    pub written: HashMap<String, String>,
    pub pending: HashSet<String>,
    pub owned: HashSet<String>,
}
impl Services for Fake {
    fn get(&self, t: &str, id: &str) -> V {
        self.rows[t][id].clone()
    }
    fn scan(&self, t: &str, index: &str) -> Vec<V> {
        if let Some(arr) = self.rows["indexes"][index].as_array() {
            return arr.clone();
        }
        values(&self.rows[t]).cloned().collect()
    }
    fn note(&mut self, ev: &str, patch: V, main: bool) {
        self.notes.push(ev.into());
        merge(&mut self.rows["event"][ev], patch);
        if main {
            self.rows["event"][ev]["main_seen"] = json!(true)
        }
    }
    fn set_ob(&mut self, e: &str, id: &str, p: V, _: Option<&str>) {
        if let Some(o) = self.rows["event"][e]["obligations"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|o| o["id"] == id)
        {
            merge(o, p)
        }
    }
    fn post(&mut self, k: &'static str, b: V) {
        self.writes.push((k, b))
    }
    fn ledger(&mut self, row: V) {
        self.ledger.push(row)
    }
    fn save(&mut self, state: &V, _: bool) {
        self.saved = state.clone()
    }
    fn written(&self, k: &str) -> Option<String> {
        self.written.get(k).cloned()
    }
    fn pending(&self, k: &str) -> bool {
        self.pending.contains(k)
    }
    fn owns(&self, k: &str) -> bool {
        self.owned.contains(k)
    }
    fn new_lane(&mut self, state: &mut V, kind: &str, args: V) -> Option<String> {
        let n = values(&state["lanes"]).count() + 1;
        let id = format!("L{n}");
        let t = args["thread"]
            .as_str()
            .map(String::from)
            .unwrap_or(format!("T{n}"));
        let mut l =
            json!({"id":id,"kind":kind,"n":n,"thread":t,"status":"idle","runs":0,"tokens":0});
        merge(&mut l, args);
        state["lanes"][&id] = l;
        merge(&mut state["threads"][&t], json!({"lane":id,"id":t}));
        Some(id)
    }
}
pub struct Lab {
    pub root: PathBuf,
    pub state: V,
    pub io: Fake,
    pub live: Runtime,
    pub now: i64,
}
impl Lab {
    pub fn new() -> Self {
        let root = std::env::temp_dir().join(format!("onwtest-g2-{}", hex(10)));
        std::fs::create_dir(&root).unwrap();
        Self {
            root,
            state: json!({"followups":{},"threads":{},"lanes":{}}),
            io: Fake::default(),
            live: Runtime {
                taking: true,
                receiving: true,
                writer: true,
                ..Default::default()
            },
            now: 1000000,
        }
    }
    pub fn get(&mut self) -> Lanes<'_> {
        Lanes {
            agent: "Eve",
            workspace: &self.root,
            dir: &self.root,
            state: &mut self.state,
            live: &mut self.live,
            io: &mut self.io,
            now: self.now,
        }
    }
    pub fn posts(&self, name: &str) -> Vec<&V> {
        self.io
            .writes
            .iter()
            .filter(|w| w.0 == name)
            .map(|w| &w.1)
            .collect()
    }
    pub fn lane(&mut self, k: &str) -> V {
        let id = self.io.new_lane(&mut self.state, k, json!({})).unwrap();
        self.state["lanes"][id].clone()
    }
}
impl Drop for Lab {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

#[test]
fn resume_only_completion_and_unseen_future() {
    let mut l = Lab::new();
    for (i, patch) in [
        json!({"state":"met","self":{"key":"promise:old:e:ob"}}),
        json!({"told":true}),
        json!({"rang":true}),
        json!({"due_at":0}),
        json!({}),
        json!({"level":"answer"}),
    ]
    .into_iter()
    .enumerate()
    {
        let mut ob =
            json!({"id":"ob","level":"commitment","state":"open","to":"joey","due_at":l.now+1});
        merge(&mut ob, patch);
        let id = if i == 0 {
            "old:e".into()
        } else {
            i.to_string()
        };
        l.io.rows["event"][&id] = json!({"id":id,"obligations":[ob]});
    }
    l.live.taking = false;
    l.get().resume_self_items();
    assert!(l.io.notes.is_empty());
    l.live.taking = true;
    l.get().resume_self_items();
    assert_eq!(l.io.notes, ["4", "old:e"]);
    l.get().settled(0, "promise:old:e:ob", Some("1"));
    l.get().settled(0, "promise:old:e:ob", None);
    assert_eq!(
        l.io.rows["event"]["old:e"]["obligations"][0]["self"]["id"],
        "1"
    );
}
#[test]
fn no_concurrent_send_cooldown_and_stale_spool() {
    let mut l = Lab::new();
    l.io.rows = json!({"event":{"e":{"id":"e","state":"open","obligations":[{"id":"c","level":"commitment","to":"peer","state":"open","due_at":l.now,"local_reminder":true},{"id":"a","kind":"peer","level":"answer","state":"handed","due_at":1}]}}});
    let mut p = l.get().due_tick();
    assert_eq!(p.len(), 1);
    assert!(l.get().due_tick().is_empty());
    l.get().pushed(p.pop().unwrap(), V::Null, &V::Null);
    l.now += 29999;
    assert!(l.get().due_tick().is_empty());
    l.now += 1;
    let p = l.get().due_tick().pop().unwrap();
    l.io.rows["event"]["e"]["obligations"][0]["reminder_revision"] = json!(2);
    l.get().pushed(p, V::Null, &json!({"spooled":"s"}));
    assert_eq!(l.io.ledger.len(), 1);
    let p = l.get().due_tick().pop().unwrap();
    l.get().pushed(p, V::Null, &json!({"said":"saved"}));
    assert!(l.get().due_tick().is_empty());
    assert_eq!(l.io.rows["event"]["e"]["obligations"][0]["state"], "open")
}
#[test]
fn due_self_preserves_lane_and_cancels_no_change() {
    let mut l = Lab::new();
    let lane = l.lane("worker");
    let mut tok = json!({"evId":"e","runId":"r","trigger":"x","cls":"peer"});
    l.live
        .queue
        .insert("e".into(), json!({"ev":{"from":"peer"}}));
    let arg = json!({"after_minutes":1.5,"note":"check  now"});
    l.get()
        .check_receipt(&lane, &mut tok, "ok", &json!({"did":"ok at 11:01"}));
    l.get().schedule(&lane, &mut tok, &arg);
    let w = l.posts("recordItemWrite")[0].clone();
    assert_eq!(w["item"]["not_before"], iso(l.now + 90000));
    assert_eq!(w["item"]["session_id"], "L1");
    l.now += 90000;
    l.live.queue.clear();
    l.get().followup_tick();
    assert!(l.posts("dispatch").is_empty());
    let id = s(&w["key"]);
    l.io.pending.insert(id.into());
    let row = json!({"kind":"self","id":"m","session_id":"L1","state":"waiting","version":1});
    let item = json!({"onsen_item_id":"m","onsen_version":1});
    l.get().route_own_item(&row, &item, "");
    assert!(l.live.waiting_id);
    l.get().settled(0, id, Some("m"));
    l.get().route_own_item(&row, &item, "");
    assert_eq!(l.posts("dispatch")[0]["ev"]["from"], "peer");
    let mut tok = json!({"evId":"e","runId":"r2","followup":true,"followupId":id});
    l.get().schedule(&lane, &mut tok, &arg);
    assert_eq!(l.posts("recordItemWrite").len(), 1);
    assert!(l
        .get()
        .check_receipt(&lane, &mut tok, "OK", &json!({"did":"ok at 11:03"}))
        .contains("cancelled"));
    assert!(values(&l.state["followups"]).any(|f| f["ended"] == "no-change"));
    l.state["followups"][id]["chain"] = json!(4);
    tok["unchanged"] = json!(false);
    tok["chainEnded"] = json!(false);
    for _ in 0..2 {
        assert!(l.get().schedule(&lane, &mut tok, &arg).contains("cap 4"))
    }
    assert_eq!(
        l.io.ledger
            .iter()
            .filter(|r| r["refs"]["followup_chain_ended"] == "cap")
            .count(),
        1
    )
}
