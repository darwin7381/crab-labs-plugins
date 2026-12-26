use super::*;
use steer::{alert_key, alert_parts};

fn fingerprint(ev: &V) -> String {
    let mut t = String::new();
    let mut digit = false;
    for c in s(&ev["text"]).chars() {
        if c.is_ascii_digit() || ('０'..='９').contains(&c) {
            if !digit {
                t.push('#')
            }
            digit = true
        } else {
            digit = false;
            t.push(c)
        }
    }
    format!("{}|{}", s(&ev["from"]), cut(&flat(&t), 300))
}
fn severity(ev: &V) -> String {
    let t = s(&ev["text"]);
    format!(
        "{}|{}",
        s(&ev["trigger"]),
        find_all(r"(?i)\[P[0-4]\]", t)
            .first()
            .map(|&(a, b)| t[a..b].to_uppercase())
            .unwrap_or_default()
    )
}
fn alert(ev: &V, cfg: &V) -> bool {
    ev["source"] == "mesh"
        && !yes(&ev["synthetic"])
        && arr(&cfg["alert_senders"]).contains(&ev["from"])
}
fn suffix(text: &str, max: usize) -> &str {
    let mut count = 0;
    for (i, c) in text.char_indices().rev() {
        count += c.len_utf16();
        if count > max {
            return &text[i + c.len_utf8()..];
        }
    }
    text
}
pub(super) fn values(text: &str) -> V {
    let t = text
        .chars()
        .map(|c| {
            if ('０'..='９').contains(&c) {
                char::from_u32(c as u32 - 0xfee0).unwrap()
            } else {
                c
            }
        })
        .collect::<String>();
    let mut out = vec![];
    for (a, b) in find_all(r"[0-9]+(?:\.[0-9]+)?", &t) {
        let before = &t[..a];
        let after = &t[b..];
        let raw = &t[a..b];
        let skip = pattern::matches(r"[A-Za-z_#]$|[0-9][:\-/]$", suffix(before, 2))
            || pattern::matches(r"^[:\-/][0-9]", cut(after, 2))
            || suffix(before, 3).trim_end().ends_with('第')
            || suffix(before, 4).eq_ignore_ascii_case("run:");
        if skip {
            out.push(V::Null);
            continue;
        }
        let low=pattern::matches("(?i)(free|avail|remain|left|success|uptime|healthy|replica|capacity|剩|可用|成功|健康|副本|容量|空間)",suffix(before,16));
        out.push(json!({"raw":raw,"low":low,"v":raw.parse::<f64>().ok()}))
    }
    V::Array(out)
}
pub(super) fn worse(seen: &V, now: &V, frac: f64) -> String {
    if !seen.is_array() || arr(seen).len() != arr(now).len() {
        return String::new();
    }
    arr(seen)
        .iter()
        .zip(arr(now))
        .filter_map(|(a, b)| {
            let x = num(&a["v"])?;
            let y = num(&b["v"])?;
            let up = y > x && (x == 0. || (y - x) / x.abs() > frac);
            let down = y < x && x != 0. && (x - y) / x.abs() > frac;
            (if yes(&b["low"]) { down } else { up })
                .then(|| format!("{} → {}", s(&a["raw"]), s(&b["raw"])))
        })
        .collect::<Vec<_>>()
        .join("、")
}
fn prune(map: &mut V, max: usize, keep: usize) {
    let mut ids = keys(map);
    if ids.len() <= max {
        return;
    }
    ids.sort_by(|a, b| s(&map[a]["last"]).cmp(s(&map[b]["last"])));
    for k in &ids[..ids.len() - keep] {
        remove(map, k)
    }
}
fn incident(agent: &str, ev: &V) -> Option<String> {
    if !yes(&ev["tkey"]) {
        return alert_key(agent, ev);
    }
    yes(&ev["refs"]["incident"]).then(|| {
        format!(
            "{agent}|incident:{}",
            strval(&ev["refs"]["incident"]).to_lowercase()
        )
    })
}
fn alert_id(ev: &V) -> V {
    let p = alert_parts(s(&ev["text"]));
    if p["id"].is_null() {
        ev["id"].clone()
    } else {
        p["id"].clone()
    }
}
impl<P: Ports> Router<P> {
    fn note_alert(&mut self, ev: &V, thread: &str, cfg: &V) {
        if !refs(ev).is_empty() || !alert(ev, cfg) {
            return;
        }
        let now = iso(self.now);
        self.state["alert_fp"][fingerprint(ev)] = json!({"thread":thread,"event":ev["id"],"sev":severity(ev),"repeats":0,"first":now,"last":now,"seen":values(s(&ev["text"]))});
        prune(&mut self.state["alert_fp"], 500, 400);
        self.save()
    }
    pub(super) fn repeat(&mut self, ev: &mut V, critical: bool, cfg: &V) -> Option<V> {
        if critical || !refs(ev).is_empty() || !alert(ev, cfg) {
            return None;
        }
        let fp = fingerprint(ev);
        let rec = self.state["alert_fp"][&fp].clone();
        if rec["sev"] != severity(ev) {
            return None;
        }
        let tid = s(&rec["thread"]);
        let th = self.thread(tid);
        let id = s(&th["lane"]);
        let l = self.lane(id);
        if l.is_null() || l["status"] == "closed" {
            return None;
        }
        let busy = self.busy(id);
        let follow = keys(&self.state["followups"]).iter().any(|k| {
            let f = &self.state["followups"][k];
            f["thread"] == tid && f["state"] == "pending"
        });
        let since = parse_iso(s(&l["last"]))
            .map(|ms| self.now - ms)
            .unwrap_or(i64::MAX);
        if !busy
            && !follow
            && !(n(&l["runs"]) > 0
                && since < self.conf.lanes_alert_repeat_minutes.unwrap_or(10) * 60000)
        {
            return None;
        }
        let count = n(&rec["repeats"]) + 1;
        let origin = &rec["event"];
        let vals = values(s(&ev["text"]));
        let worse = worse(
            &rec["seen"],
            &vals,
            self.conf.lanes_alert_worse_frac.unwrap_or(0.1),
        );
        let current = &mut self.state["alert_fp"][&fp];
        extend(current, json!({"repeats":count,"last":iso(self.now)}));
        let mut fields = json!({"fingerprint":fp,"repeat":count,"of":tid,"owner":id,"btcc_msg_id":ev["btcc_msg_id"]});
        let mut record = json!({"repeat_of":origin,"repeat":count});
        if !worse.is_empty() {
            fields["worse"] = json!(worse);
            record["worse"] = json!(worse)
        }
        if !busy
            && !follow
            && !worse.is_empty()
            && since >= self.conf.lanes_alert_rerun_gap_s.unwrap_or(300) * 1000
        {
            extend(current, json!({"rerun_at":iso(self.now),"seen":vals}));
            self.save();
            ev["rerun_of"] = json!(tid);
            ev["rerun_worse"] = json!(worse);
            fields["rerun"] = json!(true);
            self.ledger(json!({"lane":"router","thread":tid,"event":ev["id"],"kind":"action","text":format!("repeat {count} of {tid}：同一個警報在 {id} 處理完之後又來了，數字比它上一趟看到的更糟（{worse}），交給 {id} 在同一條線再看一次。原文：{}",cut(s(&ev["text"]),300)),"refs":fields}));
            let mut d = self.dispatch(ev, &l, json!({"rule":"alert-repeat"}));
            self.note(s(&ev["id"]), record);
            d["note"]=json!(format!("repeat {count} of {tid}: the owner had finished; {id} runs again on its thread ({})",s(&d["note"])));
            return Some(d);
        }
        let light_ev = some(
            json!({"id":ev["id"],"source":ev["source"],"from":ev["from"],"text":ev["text"],"meta":{},"notif":{"method":"","params":{}},"verified":ev["verified"],"btcc_msg_id":ev["btcc_msg_id"],"repeat_of":tid,"onsen_items":ev["onsen_items"]}),
        );
        if let Some(it) = self
            .queue
            .iter_mut()
            .find(|it| it["lane"] == id && it["state"] == "queued")
        {
            push(&mut it["extra"], light_ev);
            current["seen"] = vals;
            let item = it.clone();
            self.run_record(
                &item,
                "queued",
                json!({"extra":arr(&item["extra"]).iter().map(light).collect::<Vec<_>>()}),
            );
        } else {
            let repeats = &mut self.state["threads"][tid]["repeats"];
            push(repeats, light_ev);
            if let Some(a) = repeats.as_array_mut() {
                a.drain(..a.len().saturating_sub(20));
            }
        }
        self.save();
        self.record(
            ev,
            json!({"owner":id,"lane":id,"thread":tid,"class":"alert","fields":record}),
        );
        if !worse.is_empty() && !busy && !follow && yes(origin) {
            self.note(s(origin), json!({"repeats":count,"worse":worse}))
        }
        let reason = if busy {
            "這條線還在處理".into()
        } else if follow {
            "這條線有後續檢查排著".into()
        } else if !worse.is_empty() {
            format!(
                "數字比 {id} 上一趟看到的更糟（{worse}），但它 {} 秒前才跑完",
                (since + 500) / 1000
            )
        } else {
            format!("數字沒有比 {id} 上一趟看到的更糟")
        };
        self.ledger(json!({"lane":"router","thread":tid,"event":ev["id"],"kind":"action","text":format!("repeat {count} of {tid}：同一個警報又來了，沒有另開車道（{reason}），原文隨這條線的下一趟一起看。原文：{}",cut(s(&ev["text"]),300)),"refs":fields}));
        Some(
            json!({"rule":"alert-repeat","target":"ledger","lane":id,"note":format!("repeat {count} of {tid}: no lane opened; handed to {id}'s next run")}),
        )
    }
    fn note_incident(&mut self, ev: &V, l: &V, cfg: &V) {
        if !alert(ev, cfg) {
            return;
        }
        let Some(key) = incident(&self.conf.name, ev) else {
            return;
        };
        let now = iso(self.now);
        self.state["incidents"][key] = json!({"lane":l["id"],"thread":l["thread"],"event":ev["id"],"alerts":[alert_id(ev)],"first":now,"last":now});
        prune(&mut self.state["incidents"], 200, 150);
        self.save()
    }
    fn raise(&mut self, id: &str, run: Option<&str>, ev: &V) -> bool {
        let e = self.ev(id);
        if e.is_null() || e["class"] == "critical" {
            return true;
        }
        let mut os = obs(&e).to_vec();
        let mut raised = false;
        for o in os.iter_mut().filter(|o| o["kind"] == "joey" && owing(o)) {
            raised = true;
            o["ring"] = json!(true);
            o["due_at"] = json!(self.now + self.conf.lanes_critical_deadline_ms.unwrap_or(45000))
        }
        if !raised {
            return false;
        }
        self.store_obs(
            id,
            os,
            json!({"class":"critical","must_know":true,"raised_by":ev["id"]}),
        );
        if let Some(tok) = run
            .and_then(|k| self.running.get_mut(k))
            .map(|r| &mut r["tok"])
        {
            tok["critical"] = json!(true);
            tok["cls"] = json!(or(&ev["cls"], or(&ev["trigger"], "alert-critical")));
            if yes(&ev["trigger"]) {
                tok["trigger"] = ev["trigger"].clone()
            }
        }
        if let Some(it) = self.queue.iter_mut().find(|q| q["ev"]["id"] == id) {
            it["ev"]["cls"] = json!(or(&ev["cls"], s(&ev["trigger"])));
            it["ev"]["trigger"] = ev["trigger"].clone();
            it["priority"] = json!(0);
        }
        self.ledger(json!({"lane":"router","thread":e["thread"],"event":id,"kind":"action","text":format!("同一件事故併進來一張嚴重警報（{}）：這一趟給 Joey 的那一則照嚴重警報的級別送。",clip(s(&ev["text"]),120)),"refs":{"incident_raise":ev["id"],"to":"critical"}}));
        true
    }
    fn merge_incident(&mut self, ev: &mut V, critical: bool, cfg: &V) -> Option<V> {
        if !alert(ev, cfg) {
            return None;
        }
        let key = incident(&self.conf.name, ev)?;
        let rec = self.state["incidents"][&key].clone();
        if rec.is_null() {
            return None;
        }
        let mut l = self.lane(s(&self.state["threads"][s(&rec["thread"])]["lane"]));
        if l.is_null() {
            l = self.lane(s(&rec["lane"]))
        }
        if l["kind"] != "reflex" || l["status"] == "closed" {
            return None;
        }
        let lane = s(&l["id"]);
        let tid = s(&l["thread"]);
        let busy = self.busy(lane);
        let since = parse_iso(s(&l["last"]))
            .map(|t| self.now - t)
            .unwrap_or(i64::MAX);
        if !busy
            && !(n(&l["runs"]) > 0
                && since <= self.conf.lanes_incident_window_s.unwrap_or(600) * 1000)
        {
            return None;
        }
        ev["incident_of"] = rec["event"].clone();
        ev["incident_key"] = json!(key);
        self.note_alert(ev, tid, cfg);
        let aid = alert_id(ev);
        let mut ids = arr(&rec["alerts"])
            .iter()
            .filter(|id| **id != aid)
            .cloned()
            .collect::<Vec<_>>();
        ids.push(aid.clone());
        ids.drain(..ids.len().saturating_sub(50));
        let more = ids.len() - 1;
        extend(
            &mut self.state["incidents"][&key],
            json!({"alerts":ids,"last":iso(self.now),"lane":lane}),
        );
        let base = json!({"rule":"incident-merge","critical":critical});
        let label = self.incident_label(ev);
        let line = |how: &str, extra: V| json!({"lane":"router","thread":tid,"event":ev["id"],"kind":"action","text":format!("incident {label}：{} 的警報併給 {lane}（{how}），沒有另開分身：{}",s(&ev["from"]),clip(s(&ev["text"]),200)),"refs":plus(json!({"incident":key,"incident_of":rec["event"],"owner":lane,"how":how,"alert":aid,"btcc_msg_id":ev["btcc_msg_id"]}),extra)});
        let rec_fields = json!({"owner":lane,"lane":lane,"thread":tid,"class":if critical{"critical"}else{"alert"},"fields":{"incident_of":rec["event"],"incident":key}});
        if let Some(run) = self.running.get(lane).cloned() {
            let raised = !critical || self.raise(s(&run["evId"]), Some(lane), ev);
            let rid = s(&run["runId"]);
            let duties = if critical && !raised {
                self.q("eventObligations", json!([ev, "critical", false]))
            } else {
                json!([])
            };
            self.record(ev, plus(rec_fields, json!({"obligations":duties})));
            if self.write_steer(lane, ev, rid, true).is_err() {
                let id = s(&ev["id"]);
                if !obs(&self.ev(id))
                    .iter()
                    .any(|o| o["kind"] == "joey" && lane_owned(o) && owing(o))
                {
                    self.add(id, json!({"kind":"joey","level":"line"}))
                }
                let d = self.dispatch(ev, &l, base);
                self.ledger(line("排在下一趟", V::Null));
                self.save();
                return Some(plus(
                    d,
                    json!({"rule":"incident-merge","note":format!("incident {key}: merged into {lane}'s next run (the steering file could not be written)")}),
                ));
            }
            self.save();
            self.ledger(line(&format!("送進它正在跑的 {rid}"),some(json!({"run":rid,"critical":critical.then_some(true),"raised":critical.then_some(raised)}))));
            self.arm_steer();
            return Some(plus(
                base,
                json!({"target":"lane","lane":lane,"thread":tid,"note":format!("incident {key}: merged into the running {rid} (next tool boundary), with {more} more of the incident")}),
            ));
        }
        if let Some(i) = self
            .queue
            .iter()
            .position(|q| q["lane"] == lane && q["state"] == "queued")
        {
            if critical {
                self.raise(&strval(&self.queue[i]["ev"]["id"]), None, ev);
            }
            self.record(ev, rec_fields);
            push(&mut self.queue[i]["extra"], light(ev));
            let it = self.queue[i].clone();
            self.run_record(&it,"queued",some(json!({"extra":arr(&it["extra"]).iter().map(light).collect::<Vec<_>>(),"priority":critical.then_some(&it["priority"])})));
            self.save();
            self.ledger(line("隨它排著的下一趟一起看", V::Null));
            self.pump();
            return Some(plus(
                base,
                json!({"target":"lane","lane":lane,"thread":tid,"note":format!("incident {key}: rides in {lane}'s queued run")}),
            ));
        }
        let mut d = self.dispatch(ev, &l, base);
        self.save();
        let how = if busy {
            "排在它這一趟後面".into()
        } else {
            format!("它 {} 秒前才跑完，在同一條線接著看", (since + 500) / 1000)
        };
        self.ledger(line(&how, V::Null));
        d["rule"] = json!("incident-merge");
        d["note"] = json!(format!(
            "incident {key}: {lane}'s next run on {tid} ({})",
            s(&d["note"])
        ));
        Some(d)
    }
    pub(super) async fn reflex(&mut self, ev: &mut V, rule: &V, mut base: V, cfg: &V) -> V {
        let critical = yes(&rule["critical_regex"])
            && pattern::matches(
                &format!("(?i){}", s(&rule["critical_regex"])),
                s(&ev["text"]),
            );
        base["critical"] = json!(critical);
        if let Some(id) = ev["onsen_items"][0]["refused_lane"].as_str() {
            let l = self.lane(id);
            if !l.is_null() && l["status"] != "closed" {
                return self.dispatch(ev, &l, base);
            }
        }
        if let Some(d) = self.repeat(ev, critical, cfg) {
            return d;
        }
        if let Some(d) = self.merge_incident(ev, critical, cfg) {
            return d;
        }
        let mut thread = None;
        let tid = s(&ev["thread"]);
        let hop = n(&ev["hop"]).max(1);
        if !tid.is_empty() && self.thread(tid).is_null() {
            if hop > self.hops() {
                return self
                    .stop_incoming(
                        ev,
                        "",
                        "hop",
                        &format!("hop {hop} > limit {}", self.hops()),
                        "",
                    )
                    .await;
            }
            self.ensure_thread(tid, &V::Null, &ev["from"], hop);
            thread = Some(tid)
        } else if let Some(key) = ev["tkey"]["thread"]
            .as_str()
            .filter(|k| ev["tkey"]["key_kind"] != "peer_call" && !self.thread(k).is_null())
        {
            self.fresh_run(key);
            thread = Some(key)
        }
        let l = self.new_lane("reflex", json!({"thread":thread,"critical":critical}));
        let tid = s(&l["thread"]);
        self.note_alert(ev, tid, cfg);
        self.note_incident(ev, &l, cfg);
        if thread.is_none() {
            let peer = ev["source"] == "mesh"
                && arr(&self.q("registryNames", V::Null)).contains(&ev["from"]);
            extend(
                &mut self.state["threads"][tid],
                json!({"peer":peer.then_some(&ev["from"]),"hops":if ev["source"]=="mesh"{hop}else{0}}),
            )
        }
        self.save();
        self.dispatch(ev, &l, base)
    }
}
