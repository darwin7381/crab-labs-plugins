use super::*;

fn quiet(ev: &V) -> bool {
    mesh_call(ev) && (yes(&ev["no_reply"]) || ev["urgency"] == "silent")
}
fn incoming(t: &V, ev: &V) -> i64 {
    n(&ev["hop"]).max(n(&t["hops"]) + 1)
}
fn closed_for_peer(t: &V) -> bool {
    t["state"] == "closed" && !yes(&t["closed_for_schedule"])
}
fn unavailable(note: &str) -> V {
    json!({"rule":"thread-gate","target":"ledger","itemTake":"unavailable","note":note})
}
impl<P: Ports> Router<P> {
    fn count_hop(&mut self, tid: &str, ev: &V) {
        if !self.state["threads"][tid].is_null() {
            let t = &mut self.state["threads"][tid];
            t["hops"] = json!(incoming(t, ev));
            t["last"] = json!(iso(self.now))
        }
    }
    pub(super) fn thread_gate(&mut self, tid: &str, ev: &mut V) -> Option<(&'static str, String)> {
        if ev["source"] != "mesh" {
            return None;
        }
        let t = self.thread(tid);
        let hop = incoming(&t, ev);
        ev["routed_hop"] = json!(hop);
        if hop > self.hops() {
            return Some(("hop", format!("hop {hop} > limit {}", self.hops())));
        }
        let fresh = (n(&t["fresh"]) - n(&t["fresh_base"])).max(0);
        if !t.is_null() && fresh >= self.budget() {
            return Some((
                "budget",
                format!(
                    "thread token budget {fresh} ≥ {} (fresh tokens, cache reads not counted)",
                    self.budget()
                ),
            ));
        }
        self.count_hop(tid, ev);
        None
    }
    pub fn drain_stopped_thread(&mut self, tid: &str, why: &str) -> usize {
        let mut count = 0;
        for it in self.queue.clone() {
            let ev = &it["ev"];
            let l = self.lane(s(&it["lane"]));
            if it["state"] != "queued"
                || ev["source"] != "mesh"
                || yes(&ev["synthetic"])
                || yes(&ev["fanout"])
                || ev["from"] == "main"
                || l["thread"] != tid
                || !run_refs(&it).is_empty()
            {
                continue;
            }
            self.end_run(
                &it,
                "dropped",
                json!({"why":format!("thread stopped ({why})")}),
            );
            self.send(
                "settleUnrun",
                json!([
                    ev["id"],
                    "dropped",
                    format!("router: thread stopped ({why})")
                ]),
            );
            let size = arr(&it["extra"]).len();
            let more = if size == 0 {
                String::new()
            } else {
                format!("（連同同時排進來的另外 {size} 則）")
            };
            self.ledger(json!({"lane":it["lane"],"thread":tid,"event":ev["id"],"kind":"fyi","text":format!("對話線 {tid} 已經關閉（{why}），排隊中的 {} 的訊息沒有處理，也沒有開車道{more}。內容：{}",s(&ev["from"]),cut(s(&ev["text"]),160)),"refs":{"drained":true,"stopped":why,"btcc_msg_id":ev["btcc_msg_id"]}}));
            self.route_row(json!({"event":ev["id"],"source":ev["source"],"from":ev["from"],"rule":"thread-stopped-drain","target":"ledger","lane":it["lane"],"thread":tid,"note":format!("thread stopped ({why}): queued event not run")}),ev,&V::Null);
            count += 1
        }
        if count > 0 {
            self.save()
        }
        count
    }
    pub(super) fn mark_stopped(&mut self, tid: &str, note: &str, owed: Option<bool>) {
        if !self.state["threads"][tid].is_null() {
            let t = &mut self.state["threads"][tid];
            t["stopped"] = json!(note);
            if t["stopped_at"].is_null() {
                t["stopped_at"] = json!(iso(self.now))
            }
            if t["stop_call_handed"].is_null() && owed.is_some() {
                t["stop_call_handed"] = json!(owed)
            }
            self.drain_stopped_thread(tid, note);
        }
        self.save()
    }
    pub(super) fn stopped_delivery(&mut self, ev: &V) -> V {
        let id = s(&ev["id"]);
        let reference = if ev["btcc_msg_id"].is_null() {
            &ev["id"]
        } else {
            &ev["btcc_msg_id"]
        };
        if pattern::matches(r"^(?:mesh-)?[1-9]\d{0,17}$", &strval(reference)) {
            return reference.clone();
        }
        let e = self.ev(id);
        if yes(&e["stopped_delivery"]) {
            return e["stopped_delivery"].clone();
        }
        let hid = format!("ho-{}", hex(3));
        self.ledger(json!({"lane":"router","thread":ev["thread"],"event":id,"kind":"escalation","text":format!("〔{hid}〕{}",s(&ev["text"])),"refs":{"handoff":hid}}));
        json!(hid)
    }
    fn first_stopped(&mut self, t: &V) -> bool {
        if yes(&t["stop_call_handed"]) {
            return false;
        }
        let handed = t["stop_call_handed"].as_bool().unwrap_or_else(|| {
            self.ports.rows("event").iter().any(|e| {
                e["thread"] == t["id"]
                    && (yes(&e["stop"])
                        || yes(&t["stopped_at"]) && s(&e["created"]) >= s(&t["stopped_at"]))
                    && obs(e).iter().any(|o| o["kind"] == "main")
                    && obs(e)
                        .iter()
                        .any(|o| o["kind"] == "peer" && o["level"] == "answer")
            })
        });
        self.state["threads"][s(&t["id"])]["stop_call_handed"] = json!(true);
        self.save();
        !handed
    }
    fn stopped_item(&mut self, ev: &V, t: &V, lane: &V) -> V {
        let tid = s(&t["id"]);
        self.count_hop(tid, ev);
        self.save();
        let follow = mesh_call(ev) && !quiet(ev);
        if follow
            && self.q("inboundPeerReply", ev.clone())["reply"] != "none"
            && self.first_stopped(t)
        {
            return json!({"rule":"closed-thread","target":"main","thread":tid,"note":"already stopped: routed to main"});
        }
        let why = s(&t["stopped"]);
        let text = format!(
            "已關閉的對話線又收到 {} 的訊息：{}（當初關閉的原因：{why}）。內容：{}",
            s(&ev["from"]),
            if follow {
                "併批交給主線"
            } else {
                "沒有投遞，沒有回覆"
            },
            cut(s(&ev["text"]), 160)
        );
        self.ledger(json!({"lane":or(lane,"router"),"thread":tid,"event":ev["id"],"kind":"fyi","text":text}));
        let obligations = if follow {
            arr(&self.q("handedObligations", ev.clone()))
                .iter()
                .filter(|o| o["kind"] == "peer")
                .cloned()
                .collect()
        } else {
            Vec::new()
        };
        let mut fields =
            json!({"stop":{"why":"already-stopped","thread":tid,"note":why},"did":text});
        if quiet(ev) {
            fields["stopped_delivery"] = self.stopped_delivery(ev)
        }
        self.record(ev,json!({"owner":"router","lane":(lane!="main").then_some(lane),"thread":tid,"obligations":obligations,"fields":fields}));
        some(
            json!({"rule":if closed_for_peer(t){"closed-thread"}else{"thread-gate"},"target":"ledger","lane":lane,"note":format!("already stopped ({why}): recorded, nobody woken"),"thread":tid}),
        )
    }
    pub(super) async fn take_router_items(&mut self, rs: &[V]) -> Vec<V> {
        let unbound = rs
            .iter()
            .filter(|r| !yes(&self.q("inSession", r["onsen_item_id"].clone())))
            .collect::<Vec<_>>();
        let result = self
            .ports
            .request("receive", json!({"refs":unbound,"args":[false,true]}))
            .await;
        let given = arr(&result["given"]);
        let gone = arr(&result["gone"]);
        if unbound.iter().any(|r| {
            !matches!(s(&r["reason"]), "parked" | "cut_person")
                && !given.contains(&r["onsen_item_id"])
                && !gone.contains(&r["onsen_item_id"])
                && !self.owned(r)
        }) {
            self.send("dueAt", json!(self.now + 2000));
        }
        rs.iter()
            .filter(|r| given.contains(&r["onsen_item_id"]))
            .cloned()
            .collect()
    }
    pub(super) async fn stop_incoming(
        &mut self,
        ev: &mut V,
        tid: &str,
        why: &str,
        note: &str,
        lane: &str,
    ) -> V {
        let take = !refs(ev).is_empty();
        if take {
            let got = self.take_router_items(refs(ev)).await;
            if got.is_empty() {
                return unavailable("thread-stop Item not granted");
            }
            ev["onsen_items"] = V::Array(got);
            if yes(&self.state["threads"][tid]["stopped"])
                || yes(&self.q("stoppedDuringTake", json!(tid)))
            {
                self.report(refs(ev), "not_taken", json!({}));
                return unavailable("thread closed during take");
            }
        }
        self.count_hop(tid, ev);
        let mut d = self.stop_thread(ev, tid, why, note, lane);
        if take {
            d["itemTake"] = json!("handled")
        }
        d
    }
    pub(super) fn stop_thread(
        &mut self,
        ev: &V,
        tid: &str,
        why: &str,
        note: &str,
        lane: &str,
    ) -> V {
        let call = mesh_call(ev);
        let quiet = quiet(ev);
        let from = s(&ev["from"]);
        let id = s(&ev["id"]);
        let tid = if self.thread(tid).is_null() {
            s(&ev["thread"])
        } else {
            tid
        };
        let owner = if lane.is_empty() { "main" } else { lane };
        if call && !tid.is_empty() {
            self.ensure_thread(tid, &json!(owner), &ev["from"], n(&ev["hop"]))
        }
        let peer = ev["source"] == "mesh"
            && !yes(&ev["no_reply"])
            && !quiet
            && !yes(&ev["synthetic"])
            && !from.is_empty()
            && from != "main";
        let thread = (!tid.is_empty()).then_some(tid);
        let mut fields = json!({"stop":{"why":why,"thread":thread,"note":note}});
        if quiet {
            fields["stopped_delivery"] = self.stopped_delivery(ev)
        }
        let record=self.record(ev,json!({"owner":if quiet{"router"}else{owner},"lane":(owner!="main").then_some(owner),"thread":thread,"obligations":if peer{json!([some(json!({"kind":"peer","level":"answer","to":from.to_lowercase(),"req":ev["btcc_msg_id"]}))])}else{json!([])},"fields":fields}));
        let owed = peer && record["peer_reply"] != "none";
        let handback = !refs(ev).is_empty() && !quiet;
        if !handback {
            self.mark_stopped(tid, note, Some(call && owed))
        }
        let mut d = some(
            json!({"rule":"thread-gate","target":"ledger","lane":(!lane.is_empty()).then_some(lane),"note":note,"thread":thread}),
        );
        let mut text = format!(
            "停止投遞：{note}（thread {}，寄件者 {from}）。內容：{}",
            thread.unwrap_or("-"),
            s(&ev["text"])
        );
        if !quiet {
            text+=&format!("\n這條對話線已經關閉：對方之後在這條線上再傳的交件，需要回覆的會併批交給主線。要回 {from} 這一則請帶 reply_to，分流器會標成「不用回」。之後還需要跟對方談，就用 send_to_agent 另開一則新的（不要帶 reply_to）。")
        }
        self.ledger(json!({"lane":if lane.is_empty(){"router"}else{lane},"thread":thread,"event":id,"kind":"stop","text":text}));
        if quiet {
            return d;
        }
        if owed {
            let notice=format!("這條對話已經到自動往來的上限（{}），系統先停在這裡：之後在這條線上的訊息不會有自動回覆。你最後這一則已經交給 {} 的主線，由主線決定怎麼回你。這是系統自動通知，不用回。",if why=="hop"{"轉手次數"}else{"token 預算"},self.conf.name);
            self.send("stopNotice",json!({"event":id,"body":some(json!({"to":from,"no_reply":true,"urgency":"silent","reply_to":ev["btcc_msg_id"],"thread":thread,"lane":"router","call":self.q("callAnswered",json!([from,id]))["id"],"text":notice}))}));
        }
        self.as_wake(json!({"kind":"other","rule":"handoff-thread-stop","urgency":"ordered","lane":d["lane"]}),V::Null,|r|r.hand_to_main(id,&r.lane(lane),&text,json!({"row":false})));
        if handback {
            self.mark_stopped(tid, note, Some(call && owed))
        }
        d["handoff"] = json!(true);
        d
    }
    pub fn stop_notice_sent(&mut self, id: &str, peer: &str, result: &V) {
        if !self.rt.stopping && result["delivered"] == true {
            self.add(id,json!({"kind":"peer","level":"stop-notice","to":peer.to_lowercase(),"owner":"router","state":"met","by":"router","ref":strval(&result["msgId"])}))
        }
    }
    // Returns an immediate decision, or the result to retain through ledger handling.
    pub(super) async fn closed_action(
        &mut self,
        ev: &mut V,
        rule: &V,
        owner: &V,
    ) -> (Option<V>, V, bool) {
        let tid = or(
            &ev["tkey"]["thread"],
            or(&owner["thread"], s(&ev["thread"])),
        );
        let t = self.thread(tid);
        let stopped = yes(&t["stopped"]);
        let lane_closed =
            closed_for_peer(&t) || self.state["lanes"][s(&t["lane"])]["status"] == "closed";
        if t.is_null() || yes(&t["peer"]) && t["peer"] != ev["from"] {
            return (None, V::Null, false);
        }
        if !refs(ev).is_empty()
            && ev["source"] == "mesh"
            && stopped
            && (mesh_call(ev) || !lane_closed)
        {
            if quiet(ev) {
                let got = self.take_router_items(refs(ev)).await;
                if got.is_empty() {
                    return (Some(unavailable("quiet Item not granted")), V::Null, false);
                }
                ev["onsen_items"] = V::Array(got);
                return (
                    Some(plus(
                        self.stopped_item(ev, &t, &owner["owner"]),
                        json!({"itemTake":"handled"}),
                    )),
                    V::Null,
                    false,
                );
            }
            return (
                Some(self.stopped_item(ev, &t, &owner["owner"])),
                V::Null,
                false,
            );
        }
        if mesh_call(ev) && (stopped || lane_closed) {
            let gated = stopped && !lane_closed;
            let target = if ev["urgency"] == "silent" || gated && yes(&ev["no_reply"]) {
                "ledger"
            } else {
                "main"
            };
            let mut closed = json!({"rule":"closed-thread","target":target,"thread":tid,"note":format!("{}: routed to {target}",if gated{"already stopped"}else{"lane closed"})});
            if gated && target == "main" {
                if !self.first_stopped(&t) {
                    extend(&mut closed, json!({"batch":true,"note":"已交主線，併批"}))
                }
                return (Some(closed), V::Null, false);
            }
            if target == "main" && !yes(&ev["no_reply"]) && rule["to"] != "ledger" {
                return (Some(closed), V::Null, false);
            }
            return (None, closed, gated);
        }
        (None, V::Null, false)
    }
}
