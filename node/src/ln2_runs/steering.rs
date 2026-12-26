use super::*;

impl Book {
    fn envelope(&self, e: &V, run: &str, merged: bool, now: i64) -> V {
        if merged {
            let rendered = self.io.local("renderEvent", e.clone());
            return json!({"id":e["id"],"kind":"merged","ts":iso(now),"from":e["from"],"text":format!("{}\n{}",self.incident_head(e),rendered.as_str().unwrap_or(s(&e["text"]))),"run":run});
        }
        let items = list(&e["onsen_items"]);
        let meta = &e["meta"];
        let from = items
            .first()
            .and_then(|r| r["from"].as_str())
            .unwrap_or(s(&e["from"]));
        let member = if !items.is_empty() {
            if items.iter().all(|r| {
                r["kind"] == "message"
                    && !has("agent system", s(&r["from_kind"]))
                    && r["from"] == from
            }) {
                json!(from)
            } else {
                V::Null
            }
        } else if matches(r"^\d+$", s(&meta["chat_id"])) {
            self.io.local(
                "memberOfTg",
                if yes(&meta["user_id"]) {
                    meta["user_id"].clone()
                } else {
                    meta["chat_id"].clone()
                },
            )
        } else {
            V::Null
        };
        json!({"id":e["id"],"ts":iso(now),"from":from,"member":member,"text":e["text"],"context":self.io.local("eventContext",e.clone()),"message_id":meta["message_id"],"quote":e["reply_to_text"],"run":run})
    }
    pub fn write_steer(
        &self,
        id: &str,
        e: &V,
        run: &str,
        merged: bool,
        now: i64,
    ) -> std::io::Result<()> {
        let row = if !list(&e["onsen_items"]).is_empty() {
            json!({"id":e["id"],"run":run,"take":true})
        } else {
            self.envelope(e, run, merged, now)
        };
        append(&self.steer_file(id, "in"), &row)
    }
    fn set_pending(&mut self, id: &str, left: Vec<V>) {
        if left.is_empty() {
            remove(&mut self.state["steering"], id)
        } else {
            self.state["steering"][id] = left.into()
        }
        self.save()
    }
    fn gone(&mut self, id: &str, run: &str, gone: &HashSet<String>) {
        if gone.is_empty() {
            return;
        }
        let mut album = false;
        let mut keep = vec![];
        let pending = list(&self.state["steering"][id]);
        for item in pending {
            let ev = &item["ev"];
            let group = list(&ev["onsen_items"]);
            if item["run"] == run && group.iter().any(|r| gone.contains(s(&r["onsen_item_id"]))) {
                self.emit("settleUnrun",json!({"event":ev["id"],"state":"dropped","reason":"Onsen item no longer waiting"}));
                album |= group.len() > 1;
            } else {
                keep.push(item.clone())
            }
        }
        if keep.len() != pending.len() {
            self.set_pending(id, keep);
            if album {
                self.emit("onGateOpen", V::Null)
            }
        }
    }
    /// restored is the index of the interrupted queue item during A92.
    pub fn sync_steer(&mut self, id: &str, restored: Option<usize>, now: i64) {
        let pending = list(&self.state["steering"][id]).to_vec();
        if pending.is_empty() {
            return;
        }
        let got: HashMap<_, _> = jsonl(&self.steer_file(id, "out"))
            .into_iter()
            .map(|r| (string(&r["id"]), r))
            .collect();
        let current =
            restored.or_else(|| self.runs.get(id).and_then(|r| self.q(s(&r.tok["evId"]))));
        let mut left = vec![];
        let count = pending.len();
        for item in pending {
            let ev = &item["ev"];
            let run = s(&item["run"]);
            let refs = list(&ev["onsen_items"]);
            let q = current.filter(|i| self.queue.get(*i).is_some_and(|v| v["run"] == run));
            let Some(m) = got.get(s(&ev["id"])).filter(|m| {
                if refs.is_empty() {
                    restored.is_none()
                } else {
                    q.is_some()
                        && m["run"] == run
                        && refs.iter().all(|r| {
                            yes(&self
                                .io
                                .local("owns", json!({"onsen_item_id":r["onsen_item_id"]})))
                        })
                }
            }) else {
                left.push(item);
                continue;
            };
            let merged = yes(&item["merged"]);
            let wait = now - num(&item["sent"]);
            let tool = s(&m["tool"]);
            let via = if m["event"] == "Stop" {
                "它要結束時攔下來".into()
            } else {
                format!("工具 {} 之後", if tool.is_empty() { "-" } else { tool })
            };
            let (kind, noun, field) = if merged {
                ("incident merge", "警報", "extra")
            } else {
                ("steering", "訊息", "steered")
            };
            let mut audit = json!({"id":ev["id"],"run":run,"wait_ms":wait,"via":m["event"],"tool":if tool.is_empty(){None}else{Some(tool)}});
            audit[if merged { "incident" } else { "steer" }] = "delivered".into();
            if !merged {
                audit["message_id"] = ev["meta"]["message_id"].clone()
            }
            self.ledger(
                id,
                &ev["id"],
                "action",
                format!(
                    "{kind} delivered：{} 的{noun}在 {} 秒後交給 {run} 正在跑的那一趟（{via}）：{}",
                    s(&ev["from"]),
                    (wait as f64 / 100.).round() / 10.,
                    clip(s(&ev["text"]), 160)
                ),
                audit,
            );
            if !merged {
                self.emit("lane.steer",json!({"lane":id,"thread":self.state["lanes"][id]["thread"],"event":ev["id"],"run":run,"phase":"delivered","wait_ms":wait,"via":m["event"]}))
            }
            if let Some(i) = q.filter(|i| {
                !list(&self.queue[*i][field])
                    .iter()
                    .any(|e| e["id"] == ev["id"])
            }) {
                let member = if merged {
                    self.io.local("lightEv", ev.clone())
                } else {
                    ev.clone()
                };
                push(&mut self.queue[i][field], member);
                let copies = list(&self.queue[i][field])
                    .iter()
                    .map(|e| self.io.local("lightEv", e.clone()))
                    .collect::<Vec<_>>();
                self.rec(i, "running", json!({(field):copies}))
            }
            self.bind(ev, id, run, merged);
            self.delivered(id, ev, m["at"].clone())
        }
        if left.len() != count {
            self.set_pending(id, left)
        }
    }
    pub fn settle_steering(&mut self, id: &str) -> Vec<V> {
        self.sync_steer(id, None, now_ms());
        let pending = list(&self.state["steering"][id]).to_vec();
        if !self.state["steering"][id].is_null() {
            self.set_pending(id, vec![])
        }
        for side in ["in", "out"] {
            let _ = fs::remove_file(self.steer_file(id, side));
        }
        pending
    }
    pub fn queue_steering(&mut self, id: &str, mut left: Vec<V>, why: &str, now: i64) {
        let lane = self.state["lanes"][id].clone();
        let closed = lane["status"] == "closed";
        let n = left.len();
        left.retain(|item| {
            let e = &item["ev"];
            let refs = list(&e["onsen_items"]);
            if refs.is_empty() {
                return true;
            }
            if closed {
                self.emit("releaseLaneItem", json!({"ev":e,"lane":id}))
            } else {
                self.report(refs, "not_taken", json!({}))
            }
            false
        });
        if n != left.len() {
            self.emit("onGateOpen", V::Null)
        }
        let Some((first, rest)) = left.split_first() else {
            return;
        };
        for item in left.iter().filter(|r| yes(&r["merged"])) {
            let ev = s(&item["ev"]["id"]);
            self.owe_line(ev, self.events[ev]["class"] == "critical", now)
        }
        if closed {
            for item in &left {
                let e = &item["ev"];
                self.ledger(
                    id,
                    &e["id"],
                    "fyi",
                    format!(
                        "{id} 在 Joey 的訊息送到之前被關掉了（{why}），訊息交給主線：{}",
                        clip(s(&e["text"]), 200)
                    ),
                    json!({"steer":"lane-closed","id":e["id"],"run":item["run"]}),
                );
                if list(&self.events[s(&e["id"])]["obligations"])
                    .iter()
                    .any(|o| o["state"] == "open")
                {
                    self.emit("handToMain",json!({"kind":"lane_exit","rule":"exit-closed","urgency":"ordered","lane":id,"event":e["id"],"text":format!("{id} 在 Joey 的訊息送到之前被關掉了，這則沒有處理：{}",s(&e["text"])),"class":e["cls"].as_str().unwrap_or(s(&e["trigger"]))}))
                }
            }
            return;
        }
        let mut q = json!({"ev":first["ev"],"lane":id,"state":"queued","attempts":0,"priority":0,"enqueued":iso(now)});
        if !rest.is_empty() {
            q["extra"] = rest
                .iter()
                .map(|s| s["ev"].clone())
                .collect::<Vec<_>>()
                .into()
        }
        let saved = self.io.local("queueRun", q.clone());
        if saved.is_object() {
            merge(&mut q, saved)
        }
        self.queue.push(q);
        for item in &left {
            let e = &item["ev"];
            self.ledger(id,&e["id"],"action",format!("steering not delivered：{} {why}，{} 的訊息沒有走到工具邊界；它成為 {id} 的下一趟，排在最前面：{}",s(&item["run"]),s(&e["from"]),clip(s(&e["text"]),160)),json!({"steer":"requeued","id":e["id"],"run":item["run"],"why":why,"as":first["ev"]["id"]}))
        }
        self.emit("lane.steer",json!({"lane":id,"thread":lane["thread"],"event":first["ev"]["id"],"phase":"requeued","why":why,"n":left.len()}))
    }
    pub fn reply_event(&mut self, id: &str) -> Option<&V> {
        self.sync_steer(id, None, now_ms());
        let q = &self.queue[self.q(s(&self.runs.get(id)?.tok["evId"]))?];
        Some(list(&q["steered"]).last().unwrap_or(&q["ev"]))
    }
}
impl Lanes {
    pub fn arm_steering(&self) {
        let mut b = self.lock();
        if b.stopping || b.steering_armed || values(&b.state["steering"]).next().is_none() {
            return;
        }
        b.steering_armed = true;
        let owner = Arc::downgrade(&self.0);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(500)).await;
                let Some(owner) = owner.upgrade() else { return };
                let mut b = owner.lock().unwrap();
                if b.stopping {
                    return;
                }
                let ids = b.state["steering"]
                    .as_object()
                    .into_iter()
                    .flat_map(|m| m.keys().cloned())
                    .collect::<Vec<_>>();
                for id in ids {
                    if b.state["lanes"][&id].is_null() {
                        remove(&mut b.state["steering"], &id)
                    } else if b.runs.contains_key(&id) {
                        b.sync_steer(&id, None, now_ms())
                    } else {
                        let left = b.settle_steering(&id);
                        b.queue_steering(&id, left, "ended", now_ms());
                        b.emit("pump", V::Null)
                    }
                }
                if values(&b.state["steering"]).next().is_none() {
                    b.steering_armed = false;
                    return;
                }
            }
        });
    }
    /// Keep the take task alive if HTTP goes away. Failed delivery to the
    /// oneshot means all grants must be returned to the receiver.
    pub async fn take_steering(&self, id: String, bearer: String, ids: Vec<V>) -> Vec<V> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let owner = self.clone();
        tokio::spawn(async move {
            let (io, run, pending) = {
                let mut b = owner.lock();
                let Some(l) = b.runs.get(&id).filter(|r| r.bearer == bearer) else {
                    return;
                };
                let run = string(&l.tok["runId"]);
                let q = b.q(s(&l.tok["evId"]));
                if b.state["lanes"][&id].is_null()
                    || b.state["lanes"][&id]["status"] == "closed"
                    || q.is_some_and(|i| yes(&b.queue[i]["wallProbe"]))
                    || !yes(&b.io.local("canReceive", V::Null))
                {
                    return;
                }
                b.sync_steer(&id, None, now_ms());
                let peers = q
                    .into_iter()
                    .flat_map(|i| refs(&b.queue[i]))
                    .filter(|r| r["kind"] == "call")
                    .map(|r| string(&r["from"]))
                    .collect::<HashSet<_>>();
                let items = list(&b.state["steering"][&id])
                    .iter()
                    .filter(|r| {
                        let group = list(&r["ev"]["onsen_items"]);
                        r["run"] == run
                            && !group.is_empty()
                            && ids.contains(&r["ev"]["id"])
                            && !group
                                .iter()
                                .any(|rf| rf["kind"] == "call" && peers.contains(s(&rf["from"])))
                    })
                    .cloned()
                    .collect::<Vec<_>>();
                (b.io.clone(), run, items)
            };
            let refs = pending
                .iter()
                .flat_map(|r| list(&r["ev"]["onsen_items"]))
                .cloned()
                .collect::<Vec<_>>();
            let mut batches = futures_util::stream::FuturesUnordered::new();
            for group in refs.chunks(100) {
                batches.push(io.invoke(
                    "receiveForSession",
                    json!({"lane":id,"refs":group,"hook":true,"lateOutcome":"closedLaneOutcome"}),
                ))
            }
            let mut given = HashSet::new();
            use futures_util::StreamExt;
            while let Some(result) = batches.next().await {
                if let Ok(r) = result {
                    owner
                        .lock()
                        .gone(&id, &run, &list(&r["gone"]).iter().map(string).collect());
                    given.extend(list(&r["given"]).iter().map(string))
                }
            }
            let b = owner.lock();
            let closed = b.state["lanes"][&id]["status"] == "closed";
            let alive = !closed && b.runs.get(&id).is_some_and(|r| r.bearer == bearer);
            let mut out = vec![];
            let mut partial = vec![];
            let mut taken = vec![];
            for item in pending {
                let e = &item["ev"];
                let group = list(&e["onsen_items"]);
                let got = group
                    .iter()
                    .filter(|r| given.contains(s(&r["onsen_item_id"])))
                    .cloned()
                    .collect::<Vec<_>>();
                if got.len() == group.len() {
                    out.push(b.envelope(e, &run, yes(&item["merged"]), now_ms()))
                } else {
                    partial.extend(got.clone())
                }
                taken.extend(got)
            }
            if !alive || tx.send(out).is_err() {
                if closed {
                    let note = if yes(&b.state["lanes"][&id]["close_requested"]) {
                        "分身被關掉".into()
                    } else {
                        format!("{id} 在收下這件事之前已關閉。")
                    };
                    b.report(&taken, "reassigned", json!({"note":note}))
                } else {
                    b.report(&taken, "not_taken", json!({}))
                }
            } else {
                b.report(&partial, "not_taken", json!({}))
            }
        });
        rx.await.unwrap_or_default()
    }
}
