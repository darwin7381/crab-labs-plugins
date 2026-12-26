//! A51. Watch journal transitions. Notes are applied with events.note,
//! preserving the old seen bit independently for each event.
use super::*;
use std::collections::{HashMap, HashSet, VecDeque};

#[derive(Default)]
pub struct Tracker {
    told: HashSet<String>,
    order: VecDeque<String>,
    changed: HashMap<String, V>,
}
#[derive(Default)]
pub struct Changes {
    pub notes: Vec<(String, V, bool)>,
    pub logs: Vec<V>,
    pub settlements: Vec<(String, String, V, V)>,
}
fn pending(w: &V) -> bool {
    !yes(&w["decided"]) && !yes(&w["checked"]) && !yes(&w["told_at"])
}
fn number(v: &V) -> Option<i64> {
    v.as_i64().or_else(|| s(v).parse().ok())
}
fn cause(it: &V, events: &[V], now: i64) -> &'static str {
    if yes(&it["attention"]) {
        return if digest::can_wait(&it["attention"], now) {
            "batch"
        } else {
            "urgent_handoff"
        };
    }
    let ob = events
        .iter()
        .find(|e| e["id"] == it["event"])
        .and_then(|e| {
            arr(&e["obligations"])
                .iter()
                .find(|o| o["kind"] == "main" && o["item"] == it["id"])
        });
    match ob.map(|o| s(&o["woke"])) {
        Some("batch") => "batch",
        Some("due") => "due",
        _ if matches!(s(&it["kind"]), "handoff" | "carry") => "urgent_handoff",
        _ => "other",
    }
}
impl Tracker {
    pub fn rebuild(&mut self, events: &[V], messages: &[V]) {
        *self = Self::default();
        let waiting = events
            .iter()
            .flat_map(|e| arr(&e["waits"]))
            .filter(|w| pending(w))
            .map(|w| n(&w["mail_id"]))
            .collect::<HashSet<_>>();
        for m in messages
            .iter()
            .filter(|m| arr(&m["cards"]).iter().any(|c| waiting.contains(&n(c))))
        {
            self.observe(m)
        }
    }
    pub fn observe(&mut self, r: &V) {
        if r["rec"] != "msg" {
            return;
        }
        let id = st(&r["id"]);
        if digest::visible(r) && !arr(&r["cards"]).is_empty() && !self.told.contains(&id) {
            self.changed.insert(
                id,
                json!({"id":r["id"],"cards":r["cards"],"ts":r["ts"],"n":r["n"]}),
            );
        } else {
            self.changed.remove(&id);
        }
    }
    pub fn drain(&mut self, events: &mut [V], messages: &[V], work: &[V], now: i64) -> Changes {
        let mut changes = Changes::default();
        if self.changed.is_empty() {
            return changes;
        }
        let mut ds: Vec<_> = self.changed.drain().collect();
        ds.sort_by_key(|(_, r)| n(&r["n"]));
        let causes: Vec<_> = work.iter().map(|i| cause(i, events, now)).collect();
        let via = ["batch", "due", "urgent_handoff", "other"]
            .into_iter()
            .find(|v| causes.contains(v))
            .unwrap_or("other");
        let mut first = HashMap::new();
        for (id, r) in ds {
            self.told.insert(id.clone());
            self.order.push_back(id.clone());
            if self.order.len() > 5000 {
                self.told.remove(&self.order.pop_front().unwrap());
            }
            let ts = parse(s(&r["ts"])).filter(|t| *t != 0).unwrap_or(now);
            for card in arr(&r["cards"]).iter().filter_map(number) {
                let entry = first.entry(card).or_insert((ts, id.clone()));
                if ts < entry.0 {
                    *entry = (ts, id.clone())
                }
            }
        }
        let shown = digest::shown(messages);
        for e in events.iter_mut() {
            let id = st(&e["id"]);
            let seen =
                n(&e["main_seen"]).max(*shown.get(id.as_str()).unwrap_or(&0)) >= n(&e["version"]);
            let mut modified = false;
            if let Some(waits) = e.get_mut("waits").and_then(V::as_array_mut) {
                for w in waits.iter_mut().filter(|w| pending(w)) {
                    let Some((t, by)) = first.get(&n(&w["mail_id"])) else {
                        continue;
                    };
                    modified = true;
                    w["told_at"] = json!(crate::onsen::iso(*t));
                    w["told_by"] = json!(by);
                    w["told_via"] = json!(via);
                    if let Some(at) = parse(s(&w["at"])) {
                        w["told_s"] = json!((t - at + 500).max(0) / 1000)
                    }
                    changes.logs.push(json!({"lane":"main","kind":"card_told","mail_id":w["mail_id"],"event":id,"lane_of":w["lane"],"urgency":w["urgency"],"placed":w["at"],"told_s":w["told_s"],"via":via}));
                }
            }
            if modified {
                changes.notes.push((id, json!({"waits":e["waits"]}), seen))
            }
        }
        let pending_ids: HashSet<_> = events
            .iter()
            .flat_map(|e| arr(&e["waits"]))
            .filter(|w| pending(w))
            .map(|w| n(&w["mail_id"]))
            .collect();
        for e in events
            .iter()
            .filter(|e| e["state"] == "open" && yes(&e["batch"]))
        {
            let Some(o) = arr(&e["obligations"]).iter().find(|o| digest::open_main(o)) else {
                continue;
            };
            if !yes(&o["item"])
                || !messages
                    .iter()
                    .any(|r| r["id"] == o["item"] && r["state"] == "queued")
            {
                continue;
            }
            let mut cards = vec![];
            for m in arr(&e["batch"]["cards"]).iter().map(n) {
                if !cards.contains(&m) {
                    cards.push(m)
                }
            }
            if cards.iter().any(|m| pending_ids.contains(m)) {
                continue;
            }
            let list = cards
                .iter()
                .map(|m| format!("#{m}"))
                .collect::<Vec<_>>()
                .join("、");
            changes.settlements.push((st(&e["id"]),st(&o["id"]),json!({"state":"met","by":"router (its cards were told or decided before the batch wake reached the main)"}),
                json!({"lane":"router","event":e["id"],"kind":"fyi","text":format!("信箱的一批（{list}）在叫醒主線之前就讓主線看到了（或已決定）：這一次不再叫醒。"),"refs":{"batch":e["id"],"settled":true}})));
        }
        changes
    }
    pub fn wall_cut(&mut self, events: &mut [V], messages: &[V], cut: &[V]) -> Changes {
        let mut changes = Changes::default();
        let ds = cut
            .iter()
            .filter(|m| m["kind"] == "digest" && m["cards"].is_array())
            .map(|r| s(&r["id"]))
            .collect::<HashSet<_>>();
        if ds.is_empty() {
            return changes;
        }
        self.order.retain(|id| !ds.contains(id.as_str()));
        for id in &ds {
            self.told.remove(*id);
            if let Some(r) = messages.iter().find(|r| r["id"] == *id) {
                self.observe(r)
            }
        }
        let mut sorted: Vec<_> = events
            .iter_mut()
            .filter(|e| {
                arr(&e["waits"])
                    .iter()
                    .any(|w| ds.contains(s(&w["told_by"])))
            })
            .collect();
        sorted.sort_by_key(|e| n(&e["n"]));
        let mut handled = HashSet::new();
        for e in sorted {
            let id = st(&e["id"]);
            if !handled.insert(id.clone()) {
                continue;
            }
            for w in e["waits"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .filter(|w| yes(&w["told_at"]) && ds.contains(s(&w["told_by"])))
            {
                for k in ["told_at", "told_s", "told_via", "told_by"] {
                    w.as_object_mut().unwrap().remove(k);
                }
                changes.logs.push(json!({"lane":"main","kind":"card_untold","mail_id":w["mail_id"],"event":id,"why":"wall_cut"}));
            }
            changes.notes.push((id, json!({"waits":e["waits"]}), false))
        }
        changes
    }
}
#[test]
fn restart_and_selective_wall_cut() {
    let mut t = Tracker::default();
    let mut events = [
        json!({"id":"e","version":3,"main_seen":3,"waits":[{"mail_id":71,"at":crate::onsen::iso(1)},{"mail_id":72}]}),
        json!({"id":"batch","state":"open","batch":{"cards":[71,72]},"obligations":[{"kind":"main","state":"open","item":"m","id":"ob"}]}),
    ];
    let mut ms = vec![json!({"id":"m","state":"queued"})];
    for i in [71, 72] {
        ms.push(json!({"rec":"msg","kind":"digest","id":i.to_string(),"ts":crate::onsen::iso(60001),"state":"offered","n":i,"cards":[i]}))
    }
    t.rebuild(&events, &ms);
    let changes = t.drain(&mut events, &ms, &[], 20);
    assert_eq!(changes.logs.len(), 2);
    assert!(changes.notes[0].2);
    assert_eq!(changes.settlements.len(), 1);
    assert_eq!(events[0]["waits"][0]["told_s"], 60);
    assert_eq!(events[0]["waits"][0]["told_via"], "other");
    t.rebuild(&events, &ms);
    assert!(t.drain(&mut events, &ms, &[], 40).logs.is_empty());
    ms[1]["state"] = json!("queued");
    assert_eq!(t.wall_cut(&mut events, &ms, &ms[1..2]).logs.len(), 1);
    assert!(pending(&events[0]["waits"][0]));
    assert_eq!(events[0]["waits"][1]["told_by"], "72");
}
