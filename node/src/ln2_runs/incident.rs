use super::*;

fn aid(ev: &V) -> String {
    find(
        r"(?i)\balert\s+(\d+)",
        s(&ev["text"]).lines().next().unwrap_or_default(),
    )
    .map_or_else(|| string(&ev["id"]), |m| m[1].into())
}
fn label(key: &str, alternate: &str) -> String {
    let k = if key.contains("|incident:") && !alternate.is_empty() {
        alternate
    } else {
        key
    };
    let k = k.split_once('|').map_or("", |(_, v)| v);
    if let Some(h) = k.strip_prefix("host:") {
        format!("同一台 {h}")
    } else if let Some(a) = k.strip_prefix("alert:") {
        format!("同一個警報來源 {a}")
    } else {
        "同一件事".into()
    }
}
impl Book {
    fn alert_key(&self, ev: &V) -> String {
        string(&self.io.local("incidentKey", ev.clone()))
    }
    fn incident_key(&self, ev: &V) -> Option<String> {
        if ev["source"] != "mesh"
            || yes(&ev["synthetic"])
            || !list(&self.state["alert_senders"]).contains(&ev["from"])
        {
            return None;
        }
        if yes(&ev["tkey"]) {
            return yes(&ev["refs"]["incident"]).then(|| {
                format!(
                    "{}|incident:{}",
                    self.conf.name,
                    string(&ev["refs"]["incident"]).to_lowercase()
                )
            });
        }
        let k = self.alert_key(ev);
        (!k.is_empty()).then_some(k)
    }
    pub fn incident_head(&self, ev: &V) -> String {
        let crit = if s(&ev["trigger"]).ends_with("-critical") || ev["klass"] == "critical" {
            "其中有嚴重警報（critical）：這件事故照嚴重警報處理，查證後一定要讓 Joey 知道。"
        } else {
            ""
        };
        format!("〔系統併入｜同一件事故在你這一趟還在跑的時候又來了 1 張警報（{}，{} 分鐘內），分流器沒有另開分身，交給你一起看。一起回報一次：還沒告訴 Joey 的，寫進同一則；已經告訴過的，只有結論變了才再回報，其餘寫進 receipt。{crit}〕",label(s(&ev["incident_key"]),&self.alert_key(ev)),(self.conf.lanes_incident_window_s.unwrap_or(600)as f64/60.).round())
    }
    pub fn note_incident(&mut self, ev: &V, id: &str, now: i64) {
        let Some(key) = self.incident_key(ev) else {
            return;
        };
        self.state["incidents"][key] = json!({"lane":id,"thread":self.state["lanes"][id]["thread"],"event":ev["id"],"alerts":[aid(ev)],"first":iso(now),"last":iso(now)});
        let m = self.state["incidents"].as_object_mut().unwrap();
        if m.len() > 200 {
            let mut keys = m.keys().cloned().collect::<Vec<_>>();
            keys.sort_by_key(|k| string(&m[k]["last"]));
            for k in keys.iter().take(keys.len() - 150) {
                m.remove(k);
            }
        }
        self.save()
    }
    pub fn deadline(&self, now: i64) -> i64 {
        now + if yes(&self.state["wall"]) {
            0
        } else {
            self.conf.lanes_critical_deadline_ms.unwrap_or(45000)
        }
    }
    pub fn owe_line(&mut self, event: &str, ring: bool, now: i64) {
        let mut line = json!({"kind":"joey","level":"line","state":"open"});
        if ring {
            merge(&mut line, json!({"ring":true,"due_at":self.deadline(now)}))
        }
        let e = &mut self.events[event];
        if e.is_null()
            || list(&e["obligations"])
                .iter()
                .any(|o| o["kind"] == "joey" && o["state"] == "open")
        {
            return;
        }
        push(&mut e["obligations"], line.clone());
        self.emit("eventAdd", json!({"event":event,"obligation":line}))
    }
    fn raise(&mut self, id: &str, primary: &str, ev: &V, now: i64) -> bool {
        let due = self.deadline(now);
        let e = &mut self.events[primary];
        if e.is_null() || e["class"] == "critical" {
            return true;
        }
        let mut raised = false;
        for o in e["obligations"]
            .as_array_mut()
            .into_iter()
            .flatten()
            .filter(|o| o["kind"] == "joey" && has("open requested", s(&o["state"])))
        {
            merge(o, json!({"ring":true,"due_at":due}));
            raised = true
        }
        if !raised {
            return false;
        }
        merge(
            e,
            json!({"class":"critical","must_know":true,"raised_by":ev["id"]}),
        );
        let thread = e["thread"].clone();
        let row = e.clone();
        self.emit("eventSet", json!({"event":primary,"row":row}));
        let cls = ev
            .get("cls")
            .filter(|v| !v.is_null())
            .unwrap_or(&ev["trigger"]);
        if let Some(l) = self.runs.get_mut(id) {
            l.tok["critical"] = true.into();
            l.tok["cls"] = cls.as_str().unwrap_or("alert-critical").into();
            if !ev["trigger"].is_null() {
                l.tok["trigger"] = ev["trigger"].clone()
            }
        }
        if let Some(i) = self.q(primary) {
            let q = &mut self.queue[i];
            q["ev"]["cls"] = cls.clone();
            q["ev"]["trigger"] = ev["trigger"].clone();
            q["priority"] = 0.into()
        }
        self.emit("ledger",json!({"lane":"router","thread":thread,"event":primary,"kind":"action","text":format!("同一件事故併進來一張嚴重警報（{}）：這一趟給 Joey 的那一則照嚴重警報的級別送。",clip(s(&ev["text"]),120)),"refs":{"incident_raise":ev["id"],"to":"critical"}}));
        true
    }
    fn merge_incident(&mut self, mut ev: V, critical: bool, now: i64) -> Option<V> {
        let key = self.incident_key(&ev)?;
        let mut rec = self.state["incidents"][&key].clone();
        if rec.is_null() {
            return None;
        }
        let mut id = s(&self.state["threads"][s(&rec["thread"])]["lane"]).to_string();
        if self.state["lanes"][&id].is_null() {
            id = string(&rec["lane"])
        }
        let lane = self.state["lanes"][&id].clone();
        if lane["kind"] != "reflex" || lane["status"] == "closed" {
            return None;
        }
        let run = self.runs.get(&id).map(|l| l.tok.clone());
        let waiting = self
            .queue
            .iter()
            .position(|q| q["lane"] == id && q["state"] == "queued");
        let busy = run.is_some()
            || waiting.is_some()
            || yes(&self.io.local("laneBusy", id.clone().into()));
        let elapsed = crate::render::parse_iso(s(&lane["last"]))
            .map(|x| now - x)
            .unwrap_or(i64::MAX);
        if !busy
            && (num(&lane["runs"]) <= 0
                || elapsed > self.conf.lanes_incident_window_s.unwrap_or(600) * 1000)
        {
            return None;
        }
        ev["incident_of"] = rec["event"].clone();
        ev["incident_key"] = key.clone().into();
        if list(&ev["onsen_items"]).is_empty() {
            self.emit("noteAlert", json!({"ev":ev,"thread":lane["thread"]}))
        }
        let alert = aid(&ev);
        let mut ids = list(&rec["alerts"])
            .iter()
            .filter(|v| **v != alert)
            .cloned()
            .collect::<Vec<_>>();
        ids.push(alert.clone().into());
        ids.drain(..ids.len().saturating_sub(50));
        let n = ids.len() - 1;
        merge(&mut rec, json!({"alerts":ids,"last":iso(now),"lane":id}));
        self.state["incidents"][&key] = rec.clone();
        let mut decision = json!({"target":"lane","lane":id,"thread":lane["thread"],"critical":critical,"rule":"incident-merge"});
        let mut extra = json!({});
        let mut how = String::new();
        let mut dispatch = true;
        if run.is_some() || waiting.is_some() {
            let primary = run
                .as_ref()
                .map(|t| string(&t["evId"]))
                .unwrap_or_else(|| string(&self.queue[waiting.unwrap()]["ev"]["id"]));
            let raised = !critical || self.raise(&id, &primary, &ev, now);
            let mut info = json!({"owner":id,"lane":id,"thread":lane["thread"],"class":if critical{"critical"}else{"alert"},"fields":{"incident_of":rec["event"],"incident":key}});
            if run.is_some() {
                info["obligations"] = if critical && !raised {
                    self.io
                        .local("eventObligations", json!({"ev":ev,"class":"critical"}))
                } else {
                    json!([])
                }
            }
            let e = self.io.local("recordInbound", json!({"ev":ev,"info":info}));
            self.events[s(&ev["id"])] = if e.is_null() { info } else { e };
            if let Some(tok) = &run {
                let rid = s(&tok["runId"]);
                if self.write_steer(&id, &ev, rid, true, now).is_ok() {
                    push(
                        &mut self.state["steering"][&id],
                        json!({"ev":ev,"sent":now,"run":rid,"merged":true}),
                    );
                    how = format!("送進它正在跑的 {rid}");
                    extra["run"] = rid.into();
                    if critical {
                        merge(&mut extra, json!({"critical":true,"raised":raised}))
                    }
                    decision["note"]=format!("incident {key}: merged into the running {rid} (next tool boundary), with {n} more of the incident").into();
                    dispatch = false
                } else {
                    tracing::warn!(
                        "lanes: incident merge of {} could not be written: it is {id}'s next run",
                        s(&ev["id"])
                    );
                    self.owe_line(s(&ev["id"]), false, now);
                    how = "排在下一趟".into();
                }
            } else if let Some(i) = waiting {
                let light = self.io.local("lightEv", ev.clone());
                push(&mut self.queue[i]["extra"], light);
                let mut fields = json!({"extra":list(&self.queue[i]["extra"]).iter().map(|v|self.io.local("lightEv",v.clone())).collect::<Vec<_>>()});
                if critical {
                    fields["priority"] = self.queue[i]["priority"].clone()
                }
                self.rec(i, "queued", fields);
                how = "隨它排著的下一趟一起看".into();
                decision["note"] = format!("incident {key}: rides in {id}'s queued run").into();
                dispatch = false
            }
        }
        if dispatch {
            let d = self.io.local(
                "dispatch",
                json!({"ev":ev,"lane":lane,"rule":"incident-merge","critical":critical}),
            );
            merge(&mut decision, d.clone());
            decision["rule"] = "incident-merge".into();
            if run.is_some() {
                decision["note"]=format!("incident {key}: merged into {id}'s next run (the steering file could not be written)").into()
            } else {
                how = if busy {
                    "排在它這一趟後面".into()
                } else {
                    format!(
                        "它 {} 秒前才跑完，在同一條線接著看",
                        (elapsed as f64 / 1000.).round()
                    )
                };
                decision["note"] = format!(
                    "incident {key}: {id}'s next run on {} ({})",
                    s(&lane["thread"]),
                    s(&d["note"])
                )
                .into()
            }
        }
        let mut refs = json!({"incident":key,"incident_of":rec["event"],"owner":id,"how":how,"alert":alert,"btcc_msg_id":ev["btcc_msg_id"]});
        merge(&mut refs, extra);
        self.save();
        self.emit("ledger",json!({"lane":"router","thread":lane["thread"],"event":ev["id"],"kind":"action","refs":refs,"text":format!("incident {}：{} 的警報併給 {id}（{how}），沒有另開分身：{}",label(&key,&self.alert_key(&ev)),s(&ev["from"]),clip(s(&ev["text"]),200))}));
        if run.is_none() && waiting.is_some() {
            self.emit("pump", V::Null)
        }
        Some(decision)
    }
}
impl Lanes {
    pub fn incident_merge(&self, ev: V, critical: bool, now: i64) -> Option<V> {
        let d = self.lock().merge_incident(ev, critical, now)?;
        self.arm_steering();
        Some(d)
    }
}
