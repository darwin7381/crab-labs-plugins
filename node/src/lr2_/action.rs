use super::*;
pub(super) fn recorded(ev: &V, d: V) -> V {
    if d["target"] == "ledger" && !yes(&d["itemTake"]) && !refs(ev).is_empty() {
        return some(
            json!({"rule":d["rule"],"thread":d["thread"],"target":"main","batch":true,"ledgerSummary":true,"note":"ledger summary with the next main batch"}),
        );
    }
    d
}
pub(super) fn tag(v: &V, did: &str) -> String {
    let name = s(&v["rule"]);
    let mut id = format!("wake:{name}");
    if !did.is_empty() && did != id && did != name {
        id.push('/');
        id += did
    }
    id
}
pub(super) fn verdict_fields(v: &V) -> V {
    if v.is_null() {
        json!({"decided_by":"old"})
    } else {
        json!({"decided_by":"new","wake_target":v["target"],"wake_urgency":v["urgency"]})
    }
}
impl<P: Ports> Router<P> {
    pub(super) fn to_main(&mut self, ev: &V, d: &V) {
        self.send("toMain", json!({"ev":ev,"decision":d}));
    }
    pub(super) fn thread_owner_for(&self, ev: &V) -> V {
        self.q("threadOwnerFor", ev.clone())
    }
    pub(super) fn record_only(&mut self, ev: &V, v: &V) -> V {
        let d = recorded(
            ev,
            json!({"rule":tag(v,""),"target":"ledger","note":format!("recorded only ({}; status {})",s(&v["rule"]),or(&self.q("memberNow",V::Null),"-"))}),
        );
        let mut line = plus(
            json!({"event":ev["id"],"source":ev["source"],"from":ev["from"],"text":ev["text"],"rule":d["rule"],"target":d["target"],"lane":null,"thread":null,"peer_thread":null,"hop":null,"note":d["note"],"class":null,"base_tier":null,"btcc_msg_id":ev["btcc_msg_id"],"tg_message_id":null}),
            verdict_fields(v),
        );
        if yes(&ev["wake"]) {
            line["wake"] = ev["wake"].clone()
        }
        self.route_row(line, ev, &d);
        self.to_main(ev, &d);
        d
    }
    async fn to_owner(&mut self, ev: &mut V, o: &V, base: V, cfg: &V) -> V {
        let tid = s(&o["thread"]);
        let owner = s(&o["owner"]);
        if !yes(&ev["mail_call"]) {
            if let Some((why, note)) = self.thread_gate(tid, ev) {
                return self.stop_incoming(ev, tid, why, &note, owner).await;
            }
        }
        if owner == "main" {
            let thread = or(&o["thread"], or(&base["thread"], "-")).to_owned();
            self.save();
            return plus(
                base,
                some(
                    json!({"target":"main","thread":(thread!="-").then_some(&thread),"note":format!("thread {thread} belongs to main")}),
                ),
            );
        }
        if cfg["notify"]["classes"][s(&ev["trigger"])]["inherit"] == "asking_run" && yes(&o["cls"])
        {
            ev["cls"] = o["cls"].clone()
        }
        let d = self.dispatch(ev, &self.lane(owner), base);
        if !self.thread(tid).is_null()
            && ev["source"] == "mesh"
            && !yes(&ev["mail_call"])
            && !yes(&ev["btcc_msg_id"])
        {
            self.save()
        }
        d
    }
    async fn ledger_action(
        &mut self,
        ev: &mut V,
        base: V,
        closed: &V,
        gated: bool,
        owner: &V,
        cfg: &V,
    ) -> V {
        let deadline = base["rule"] == "wake:onsen-deadline" && !refs(ev).is_empty();
        let notices = if deadline {
            self.take_router_items(refs(ev)).await
        } else {
            vec![]
        };
        if deadline && notices.is_empty() {
            return plus(base, json!({"target":"ledger","itemTake":"unavailable"}));
        }
        let thread = [&closed["thread"], &owner["thread"], &ev["thread"]]
            .into_iter()
            .find(|t| !t.is_null())
            .cloned()
            .unwrap_or_default();
        let name = s(&owner["owner"]);
        let fields = if gated && closed["target"] == "ledger" {
            json!({"stopped_delivery":self.stopped_delivery(ev)})
        } else if !owner.is_null() {
            json!({"answers":name})
        } else {
            json!({})
        };
        let record=self.record(ev,json!({"owner":if closed["target"]=="main"{"main"}else{"router"},"lane":(name!="main"&&!owner.is_null()).then_some(name),"thread":thread,"fields":fields}));
        let mut info = json!({"btcc_msg_id":ev["btcc_msg_id"]});
        let reply = if owner.is_null() {
            String::new()
        } else {
            info["answers"] = json!(name);
            format!("（回覆 {name} 的提問）")
        };
        self.ledger(json!({"lane":"router","thread":thread,"event":ev["id"],"kind":"fyi","text":format!("{}{reply}：{}",s(&ev["from"]),cut(s(&ev["text"]),300)),"refs":info}));
        if deadline {
            self.report(&notices, "completed", json!({}));
            return plus(base, json!({"target":"ledger","itemTake":"handled"}));
        }
        if (!owner.is_null() || !closed.is_null()) && ev["urgency"] != "silent" {
            let d = if closed.is_null() {
                self.to_owner(ev, owner, plus(base, some(json!({"thread":thread}))), cfg)
                    .await
            } else {
                closed.clone()
            };
            if d["target"] == "main"
                && !record.is_null()
                && !obs(&record).iter().any(|o| o["kind"] == "main")
            {
                self.add(
                    s(&ev["id"]),
                    json!({"kind":"main","level":"handed","owner":"main"}),
                )
            }
            return d;
        }
        if !closed.is_null() {
            return closed.clone();
        }
        plus(
            base,
            some(
                json!({"target":"ledger","note":if owner.is_null(){"no session opened".into()}else{format!("no session opened; answer to {name} → digest")},"thread":owner["thread"]}),
            ),
        )
    }
    pub async fn apply_rule(&mut self, rule: &V, ev: &mut V, cfg: &V) -> V {
        let trigger = self.q("triggerClass", json!([rule, ev]));
        ev["trigger"] = if trigger.is_null() {
            rule["trigger"].clone()
        } else {
            trigger
        };
        ev["cls"] = ev["trigger"].clone();
        let base = json!({"rule":rule["id"]});
        let batch = yes(&rule["batch"]);
        let o = self.thread_owner_for(ev);
        let (direct, closed, gated) = self.closed_action(ev, rule, &o).await;
        if let Some(d) = direct {
            return d;
        }
        let target = if closed.is_null() {
            s(&rule["to"])
        } else {
            "ledger"
        };
        match target {
            "main" => {
                let mut d = plus(base, json!({"target":"main"}));
                if batch {
                    d["batch"] = json!(true)
                }
                if (yes(&ev["thread"]) || yes(&ev["reply_to_id"]))
                    && o["owner"] == "main"
                    && yes(&o["thread"])
                {
                    let tid = s(&o["thread"]);
                    if let Some((why, note)) = self.thread_gate(tid, ev) {
                        return self.stop_incoming(ev, tid, why, &note, "main").await;
                    }
                    self.save();
                    d["thread"] = o["thread"].clone()
                } else if batch && yes(&ev["tkey"]["thread"]) {
                    d["thread"] = ev["tkey"]["thread"].clone()
                }
                d
            }
            "key_owner" => {
                let t = self.thread(s(&ev["tkey"]["thread"]));
                let run = strval(&ev["tkey"]["lane"]);
                let has_run = !run.is_empty() && self.lane(&run)["status"] != "closed";
                let owner = if has_run {
                    run.clone()
                } else if !t.is_null() {
                    strval(&self.q("threadOwner", t.clone()))
                } else {
                    String::new()
                };
                if owner.is_empty() {
                    return plus(
                        base,
                        json!({"target":"main","note":format!("thread {} has no owner now: the main",or(&ev["tkey"]["thread"],"-"))}),
                    );
                }
                let what = if has_run {
                    format!(
                        "run {} is still {run}'s",
                        strval(&self.q("runOf", json!([ev["refs"], ev["meta"]["run_id"]])))
                    )
                } else {
                    format!(
                        "thread {} ({}:{}) belongs to {owner}",
                        s(&t["id"]),
                        s(&t["key_kind"]),
                        s(&t["key"])
                    )
                };
                let mut d = if owner == "main" {
                    plus(base, json!({"target":"main"}))
                } else {
                    let mut l = self.lane(&owner);
                    if l["kind"] == "mail" {
                        ev["trigger"] = json!("mail");
                        ev["cls"] = json!("mail");
                        l = self.mail_lane()
                    }
                    self.dispatch(ev, &l, base)
                };
                if !t.is_null() {
                    d["thread"] = t["id"].clone()
                }
                d["note"] = json!(if yes(&d["note"]) {
                    format!("{what}: {}", s(&d["note"]))
                } else {
                    what
                });
                d
            }
            "ledger" => self.ledger_action(ev, base, &closed, gated, &o, cfg).await,
            "quoted_lane" => self.dispatch(
                ev,
                &self.lane(s(&self.state["botmsgs"][strval(&ev["reply_to_message_id"])])),
                base,
            ),
            "topic_worker" => self.dispatch(
                ev,
                &self.lane(s(&self.state["topics"][strval(&ev["message_thread_id"])])),
                base,
            ),
            "thread_owner" => self.to_owner(ev, &o, base, cfg).await,
            "mail_lane" => {
                ev["trigger"] = json!(or(&rule["trigger"], "mail"));
                ev["cls"] = ev["trigger"].clone();
                let l = self.mail_lane();
                self.dispatch(ev, &l, base)
            }
            "mail_event" => match s(&ev["kind"]) {
                "mail_decision" => self.mail_decision(ev),
                "mail_due" => self.mail_due(ev),
                _ => plus(
                    base,
                    json!({"target":"main","note":format!("a mailbox event of kind {}: the main",or(&ev["kind"],"?"))}),
                ),
            },
            "worker_for_ticket" => self.worker_for_ticket(ev, base).await,
            "reflex" => self.reflex(ev, rule, base, cfg).await,
            _ => plus(
                base,
                json!({"target":"main","note":format!("unknown target {target} → main")}),
            ),
        }
    }
}
