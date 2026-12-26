//! A72. Per-seat digest observer. Input event and message slices are in journal order.
use super::*;
#[derive(Default)]
pub struct Digests {
    changed: HashMap<String, Value>,
    told: HashSet<String>,
    order: VecDeque<String>,
}
fn main_ob<'a>(it: &Value, events: &'a [Value]) -> &'a Value {
    events
        .iter()
        .find(|e| e["id"] == it["event"])
        .and_then(|e| {
            arr(&e["obligations"])
                .iter()
                .find(|o| o["kind"] == "main" && o["item"] == it["id"])
        })
        .unwrap_or(&Value::Null)
}
fn cause(it: &Value, events: &[Value], now: i64) -> &'static str {
    if yes(&it["attention"]) {
        return if can_wait(&it["attention"], now) {
            "batch"
        } else {
            "urgent_handoff"
        };
    }
    match s(&main_ob(it, events)["woke"]) {
        "batch" => "batch",
        "due" => "due",
        _ if matches!(s(&it["kind"]), "handoff" | "carry") => "urgent_handoff",
        _ => "other",
    }
}
fn untold(w: &Value) -> bool {
    pending(w) && !yes(&w["told_at"])
}
impl Digests {
    pub fn boot(&mut self, events: &[Value], messages: &[Value]) {
        *self = Self::default();
        let ids: HashSet<_> = events
            .iter()
            .flat_map(|e| arr(&e["waits"]))
            .filter(|w| untold(w))
            .map(|w| num(&w["mail_id"]))
            .collect();
        for r in messages {
            if arr(&r["cards"]).iter().any(|c| ids.contains(&num(c))) {
                self.observe(r)
            }
        }
    }
    pub fn observe(&mut self, r: &Value) {
        if r["rec"] != "msg" {
            return;
        }
        let id = s(&r["id"]);
        if r["kind"] == "digest"
            && !arr(&r["cards"]).is_empty()
            && matches!(s(&r["state"]), "offered" | "bound" | "done")
            && !self.told.contains(id)
        {
            self.changed.insert(
                id.into(),
                json!({"id":id,"n":r["n"],"ts":r["ts"],"cards":r["cards"]}),
            );
        } else {
            self.changed.remove(id);
        }
    }
    pub fn offered(&mut self, it: &Value, generation: &str, probe: bool, cx: &mut Journal) {
        let ob = main_ob(it, cx.events);
        let common = json!({"cause":cause(it,cx.events,cx.now),"event":it["event"],"item_kind":it["kind"],"handoff":ob["handoff"],"gen":generation});
        let mut row = merge(
            common.clone(),
            json!({"lane":"main","kind":"main_wake","item":it["id"],"by":ob["by"]}),
        );
        if probe {
            row["probe"] = json!(true)
        }
        cx.out.push(Run(row));
        cx.out.push(Logos("lane.main_wake", common));
        self.tell(std::slice::from_ref(it), cx)
    }
    pub fn bound(
        &mut self,
        items: &[Value],
        outbound: &Value,
        mut confirm: impl FnMut(&str),
        cx: &mut Journal,
    ) {
        for it in items {
            let call = s(&it["notif"]["params"]["meta"]["reply_to_id"]);
            if !call.is_empty() && yes(&outbound[call]) {
                if let Some(m) = s(&it["event"]).strip_prefix("mail-").filter(|x| {
                    !x.is_empty() && !x.starts_with('0') && x.bytes().all(|b| b.is_ascii_digit())
                }) {
                    confirm(m)
                }
            }
            if yes(&it["attention"]) {
                if let Some(e) = cx.events.iter_mut().find(|e| e["id"] == it["event"]) {
                    if !arr(&e["obligations"])
                        .iter()
                        .any(|o| o["kind"] == "joey" && main_owed(e, o))
                    {
                        let ob =
                            json!({"kind":"joey","level":"line","state":"handed","owner":"main"});
                        push(&mut e["obligations"], ob.clone());
                        cx.out.push(Effect::Add(s(&e["id"]).into(), ob));
                    }
                }
            }
        }
        self.tell(
            &items
                .iter()
                .filter(|i| i["kind"] != "digest")
                .cloned()
                .collect::<Rows>(),
            cx,
        )
    }
    pub fn tell(&mut self, items: &[Value], cx: &mut Journal) {
        if !cx.batch || self.changed.is_empty() {
            return;
        }
        let mut ds = self.changed.drain().map(|(_, v)| v).collect::<Rows>();
        ds.sort_by_key(|v| num(&v["n"]));
        let via = ["batch", "due", "urgent_handoff", "other"]
            .into_iter()
            .find(|k| items.iter().any(|it| cause(it, cx.events, cx.now) == *k))
            .unwrap_or("other");
        let mut at = HashMap::new();
        for d in ds {
            let id = string(&d["id"]);
            self.told.insert(id.clone());
            self.order.push_back(id.clone());
            if self.order.len() > 5000 {
                self.told.remove(&self.order.pop_front().unwrap());
            }
            let t = parse_iso(s(&d["ts"])).filter(|x| *x != 0).unwrap_or(cx.now);
            for c in arr(&d["cards"]) {
                let Some(m) = c
                    .as_f64()
                    .or_else(|| s(c).trim().parse().ok())
                    .filter(|m| m.is_finite() && m.fract() == 0.)
                else {
                    continue;
                };
                let entry = at.entry(m as i64).or_insert((t, id.clone()));
                if t < entry.0 {
                    *entry = (t, id.clone())
                }
            }
        }
        for e in cx.events.iter_mut() {
            let id = string(&e["id"]);
            let seen =
                num(&e["main_seen"]).max(*cx.shown.get(&id).unwrap_or(&0)) >= num(&e["version"]);
            let Some(ws) = e["waits"].as_array_mut() else {
                continue;
            };
            let mut audit = vec![];
            for w in ws.iter_mut().filter(|w| untold(w)) {
                let Some((t, by)) = at.get(&num(&w["mail_id"])) else {
                    continue;
                };
                w["told_at"] = json!(iso(*t));
                w["told_by"] = json!(by);
                w["told_via"] = json!(via);
                if let Some(p) = parse_iso(s(&w["at"])) {
                    w["told_s"] = json!(((*t - p + 500) / 1000).max(0))
                }
                let data = json!({"mail_id":w["mail_id"],"event":id,"urgency":w["urgency"],"told_s":w["told_s"],"via":via});
                audit.push(Run(merge(
                    data.clone(),
                    json!({"lane":"main","kind":"card_told","lane_of":w["lane"],"placed":w["at"]}),
                )));
                audit.push(Logos("lane.card_told", data));
            }
            if !audit.is_empty() {
                cx.out.push(Note(id, json!({"waits":ws}), Some(seen)));
                cx.out.extend(audit)
            }
        }
        cx.settle()
    }
    pub fn cut(&mut self, items: &[Value], cx: &mut Journal) {
        let ids: HashSet<_> = items
            .iter()
            .filter(|i| i["kind"] == "digest" && i["cards"].is_array())
            .map(|i| s(&i["id"]))
            .collect();
        if ids.is_empty() {
            return;
        }
        self.order.retain(|x| !ids.contains(x.as_str()));
        for id in &ids {
            self.told.remove(*id);
            if let Some(r) = cx.messages.iter().find(|r| r["id"] == *id) {
                self.observe(r)
            }
        }
        for e in cx.events.iter_mut() {
            let id = string(&e["id"]);
            let Some(ws) = e["waits"].as_array_mut() else {
                continue;
            };
            let mut back = vec![];
            for w in ws.iter_mut().filter(|w| {
                yes(&w["told_at"]) && yes(&w["told_by"]) && ids.contains(s(&w["told_by"]))
            }) {
                back.push(w["mail_id"].clone());
                *w = without(w.take(), &["told_at", "told_s", "told_via", "told_by"]);
            }
            if back.is_empty() {
                continue;
            }
            cx.out
                .push(Note(id.clone(), json!({"waits":ws}), Some(false)));
            for mail in back {
                let data = json!({"mail_id":mail,"event":id,"why":"wall_cut"});
                cx.out.push(Run(merge(
                    data.clone(),
                    json!({"lane":"main","kind":"card_untold"}),
                )));
                cx.out.push(Logos("lane.card_untold", data))
            }
        }
    }
}
pub struct Journal<'a> {
    pub events: &'a mut [Value],
    pub messages: &'a [Value],
    pub shown: &'a HashMap<String, i64>,
    pub now: i64,
    pub batch: bool,
    pub out: &'a mut Effects,
}
impl Journal<'_> {
    fn settle(&mut self) {
        let open: HashSet<_> = self
            .events
            .iter()
            .flat_map(|e| arr(&e["waits"]))
            .filter(|w| untold(w))
            .map(|w| num(&w["mail_id"]))
            .collect();
        for e in self
            .events
            .iter_mut()
            .filter(|e| yes(&e["batch"]) && e["state"] == "open")
        {
            let mut cards = vec![];
            for n in arr(&e["batch"]["cards"]).iter().map(num) {
                if !cards.contains(&n) {
                    cards.push(n)
                }
            }
            let id = string(&e["id"]);
            let Some(o) = e["obligations"].as_array_mut().and_then(|os| {
                os.iter_mut()
                    .find(|o| o["kind"] == "main" && o["state"] == "open")
            }) else {
                continue;
            };
            if !yes(&o["item"])
                || !self
                    .messages
                    .iter()
                    .any(|r| r["id"] == o["item"] && r["state"] == "queued")
                || cards.iter().any(|m| open.contains(m))
            {
                continue;
            }
            let changes = json!({"state":"met","by":"router (its cards were told or decided before the batch wake reached the main)"});
            self.out
                .push(Set(id.clone(), o["id"].clone(), changes.clone()));
            *o = merge(o.take(), changes);
            let names = cards
                .iter()
                .map(|m| format!("#{m}"))
                .collect::<Vec<_>>()
                .join("、");
            self.out.push(Ledger(json!({"lane":"router","event":id,"kind":"fyi","text":format!("信箱的一批（{names}）在叫醒主線之前就讓主線看到了（或已決定）：這一次不再叫醒。"),"refs":{"batch":id,"settled":true}})));
            self.out.push(Logos(
                "lane.batch_wake_settled",
                json!({"batch":id,"cards":cards}),
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn offered_once_settles_batch_and_cuts_only_its_source() {
        let mut events = vec![
            json!({"id":"e","version":3,"main_seen":3,"waits":[{"mail_id":1,"at":iso(1000)},{"mail_id":2}]}),
            json!({"id":"old","batch":{"cards":[1,2]},"state":"open","obligations":[{"id":"o","item":"m","kind":"main","state":"open"}]}),
        ];
        let mut messages=(1..=2).map(|i|json!({"id":format!("d{i}"),"rec":"msg","kind":"digest","ts":iso(2600),"state":"offered","n":i,"cards":[i]})).collect::<Rows>();
        messages.push(json!({"id":"m","state":"queued"}));
        let mut ds = Digests::default();
        ds.boot(&events, &messages);
        let mut cx = Journal {
            events: &mut events,
            messages: &messages,
            shown: &HashMap::new(),
            now: 4000,
            batch: true,
            out: &mut vec![],
        };
        ds.offered(&json!({"id":"x","kind":"telegram"}), "1", false, &mut cx);
        ds.observe(&messages[0]);
        ds.bound(&messages, &Value::Null, |_| {}, &mut cx);
        assert_eq!(
            cx.out
                .iter()
                .filter(|v| matches!(v,Run(r) if r["kind"]=="card_told"))
                .count(),
            2
        );
        assert_eq!(cx.events[0]["waits"][0]["told_via"], "other");
        assert_eq!(cx.events[0]["waits"][0]["told_s"], 2);
        assert_eq!(cx.events[1]["obligations"][0]["state"], "met");
        assert!(cx
            .out
            .iter()
            .any(|v| matches!(v,Ledger(r) if r["refs"]["settled"]==true)));
        ds.cut(&messages[..1], &mut cx);
        assert!(cx.events[0]["waits"][0].get("told_by").is_none());
        assert_eq!(cx.events[0]["waits"][1]["told_by"], "d2");
    }
}
