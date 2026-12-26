use super::*;

#[derive(Default)]
struct Fake {
    tables: HashMap<String, Vec<V>>,
    sent: Vec<(String, V)>,
    answers: V,
    sequence: usize,
    saved: V,
}
impl Fake {
    fn lines(&self, k: &str) -> Vec<&V> {
        self.sent
            .iter()
            .filter(|(key, _)| key == k)
            .map(|(_, v)| v)
            .collect()
    }
}
impl Ports for Fake {
    fn row(&self, t: &str, id: &str) -> V {
        self.tables
            .get(t)
            .and_then(|rows| rows.iter().find(|v| v["id"] == id))
            .cloned()
            .unwrap_or_default()
    }
    fn rows(&self, t: &str) -> Vec<V> {
        self.tables.get(t).cloned().unwrap_or_default()
    }
    fn write(&mut self, t: &str, id: &str, state: &str, fields: V) {
        let rows = self.tables.entry(t.into()).or_default();
        let i = rows
            .iter()
            .position(|r| r["id"] == id)
            .unwrap_or(rows.len());
        if i == rows.len() {
            rows.push(json!({"id":id,"n":i+1}))
        }
        rows[i]["state"] = json!(state);
        extend(&mut rows[i], fields)
    }
    fn save(&mut self, state: &V) {
        self.saved = state.clone()
    }
    fn hand_wake(&self) -> Option<(crate::wake::State, Vec<crate::wake::Rule>)> {
        Some((
            crate::wake::State {
                member: "idle".into(),
                ..Default::default()
            },
            vec![],
        ))
    }
    fn decide_for(&mut self, ev: &mut V, cfg: &V, gate: Option<&str>) -> V {
        if yes(&self.answers["exerciseWake"]) {
            let item = crate::wake::Item {
                kind: "peer".into(),
                sender: strval(&ev["from"]),
                ..Default::default()
            };
            let state = crate::wake::State {
                member: "idle".into(),
                gate: gate.map(str::to_owned),
                ..Default::default()
            };
            let rules: Vec<crate::wake::Rule> =
                serde_json::from_value(cfg["wake"].clone()).unwrap();
            let v = crate::wake::decide(&item, &state, &crate::wake::Table::fleet(), &rules);
            return json!({"v":route::verdict(&v),"item":{"kind":item.kind},"st":{"member":state.member}});
        }
        self.answers["decideFor"].clone()
    }
    fn query(&self, k: &str, v: V) -> V {
        match k {
            "lastMessage" => json!(self.rows("msg").len()),
            "owns" => json!(!arr(&self.answers["unowned"]).contains(&v)),
            "laneHandoffPlan" => json!({"at":10000000,"urgency":v["args"]["urgency"]}),
            "writtenItemId" => self.answers["written"][s(&v)].clone(),
            _ => self.answers[k].clone(),
        }
    }
    fn send(&mut self, k: &str, v: V) -> V {
        self.sent.push((k.into(), v.clone()));
        match k {
            "obId" => {
                self.sequence += 1;
                json!(format!("{}-{}", s(&v), self.sequence))
            }
            "enqueueMain" => {
                let id = format!("m{}", self.rows("msg").len() + 1);
                self.write("msg", &id, "queued", plus(v.clone(), v["fields"].clone()));
                json!(id)
            }
            "report" => json!(self.answers["report"]
                .as_i64()
                .unwrap_or(arr(&v["refs"]).len() as i64)),
            "recordInbound" => {
                let ev = &v["ev"];
                let id = s(&ev["id"]);
                if self.row("event", id).is_null() {
                    self.write(
                        "event",
                        id,
                        "open",
                        plus(plus(ev.clone(), v.clone()), v["fields"].clone()),
                    )
                }
                self.row("event", id)
            }
            _ => self.answers[k].clone(),
        }
    }
    async fn request(&mut self, k: &str, v: V) -> V {
        self.send(k, v)
    }
}
fn router() -> Router<Fake> {
    let dir = std::env::temp_dir().join(format!("onw-r2-{}", uuid()));
    let conf: AgentConf = toml::from_str("name='lab'").unwrap();
    let mut p = Fake::default();
    p.answers = json!({"hasWriter":true,"deliveryNow":"offer","mainPhase":"idle","canReceive":true,"wakeTap":true});
    Router::new(conf, p, json!({}), dir.clone(), dir, 10_000_000)
}
fn lane() -> V {
    json!({"kind":"reflex","thread":"t","id":"lab.reflex.1","n":1})
}
fn incoming(r: &mut Router<Fake>) {
    r.ports.write("event","e","open",json!({"text":"原文","from":"alice","call_id":"17","onsen_items":[{"onsen_item_id":"42","kind":"peer_call"}],"obligations":[{"kind":"peer","level":"answer","state":"met","by":"reply_agent","id":"p","to":"alice"}]}));
}
#[tokio::test]
async fn a23_a24_reassignment_is_a_wake_without_a_local_item() {
    let mut r = router();
    incoming(&mut r);
    let reply = r
        .handoff_main(
            &lane(),
            &mut json!({"evId":"e"}),
            &json!({"text":"接手","urgency":"now"}),
        )
        .await
        .unwrap();
    assert!(reply.contains("由主線交 complete"));
    assert_eq!(r.rt.hand.warn_at, 0);
    assert!(r.ports.rows("msg").is_empty());
    assert_eq!(r.ports.lines("report")[0]["outcome"], "reassigned");
    assert!(s(&r.ports.lines("report")[0]["extra"]["note"]).contains("接手"));
    assert!(r.ports.lines("/wake/batch").is_empty());
    let e = r.ev("e");
    assert_eq!(obs(&e)[0]["level"], "message");
    assert_eq!(obs(&e)[1]["state"], "handed");
    assert_eq!(r.ports.lines("observeWake")[0]["ctx"]["decided_by"], "new");
    assert_eq!(
        r.hand_to_main("e", &lane(), "again", V::Null),
        obs(&e)[3]["handoff"]
    );
    assert_eq!(r.ports.lines("report").len(), 1);
}
#[test]
fn a24_preview_keeps_whole_token_and_original_count() {
    let text = format!("{}$123.45 🚅", "中".repeat(3798));
    let body = hand::preview(&text, 3800, "ho-x", 0);
    assert_eq!(
        body,
        format!(
            "{}〔後面還有 9 字〕…（全文：message(\"ho-x\")）",
            "中".repeat(3798)
        )
    );
    assert_eq!(
        hand::what(&json!({"handoff":"ho-x","what":body}), &V::Null, 3),
        "中中中〔後面還有 3804 字〕…（全文：message(\"ho-x\")）"
    );
    assert!(
        hand::step_line(&json!({"name":"Bash","input":{"command":"pwd"}}))
            .ends_with("沒有結果：死在這一步）")
    );
    assert!(
        hand::failed_handoff_text(&json!({"attempts":3,"deaths":[{"steps":["s"]}]}))
            .contains("其餘 2 次")
    );
}
#[tokio::test]
async fn a25_correction_has_its_own_claim_and_original_number() {
    let mut r = router();
    incoming(&mut r);
    let mut tok = json!({"evId":"e"});
    for text in ["first", "second"] {
        r.handoff_main(&lane(), &mut tok, &json!({"text":text,"urgency":"now"}))
            .await
            .unwrap();
    }
    let key = strval(&r.ports.lines("writeItem")[0]["key"]);
    assert!(
        s(&r.ports.lines("writeItem")[0]["item"]["body"]["text"]).contains("本機更正的同步副本")
    );
    assert_eq!(r.msg("m1")["pending_correction"], true);
    assert_eq!(
        obs(&r.ev("e"))[3]["handoff"],
        obs(&r.ev(&key))[0]["handoff"]
    );
    assert!(s(&r.msg("m1")["notif"]["params"]["content"]).contains("更正"));
    r.settle_reminder_write(&key, Some("84"));
    assert_eq!(refs(&r.msg("m1"))[0]["onsen_item_id"], "84");
    assert_eq!(refs(&r.ev("e"))[0]["onsen_item_id"], "42");
    r.settle_correction(&key, &json!({"onsen_version":2,"onsen_item_id":"84"}));
    assert_eq!(refs(&r.msg("m1"))[0]["onsen_version"], 2);
}
#[tokio::test]
async fn a26_caller_is_told_and_still_owed_even_if_the_notice_fails() {
    for delivered in [false, true] {
        let mut r = router();
        incoming(&mut r);
        r.state["threads"]["t"] = json!({"hops":4});
        r.queue
            .push(json!({"ev":{"id":"e","btcc_msg_id":"17","text":"original"}}));
        r.ports.answers["/lanes/send"] = json!({"delivered":delivered,"msgId":"18"});
        let result = r
            .handoff_main(
                &lane(),
                &mut json!({"evId":"e"}),
                &json!({"text":"x","urgency":"now"}),
            )
            .await
            .unwrap();
        let notice = r.ports.lines("/lanes/send")[0];
        assert_eq!(notice["reply_to"], "17");
        assert_eq!(notice["to"], "alice");
        assert_eq!(notice["urgency"], "silent");
        let e = r.ev("e");
        assert_eq!(obs(&e)[1]["owner"], "main");
        assert_eq!(obs(&e)[1]["state"], "open");
        assert_eq!(
            r.state["threads"]["t"]["hops"],
            if delivered { 5 } else { 4 }
        );
        assert_eq!(result.contains("下一則是這條線的最後一則"), delivered);
    }
}

#[test]
fn a27_read_only_watch_overdue_and_removed() {
    use std::os::unix::fs::PermissionsExt;
    let mut r = router();
    std::fs::create_dir(&r.dir).unwrap();
    r.write_open_handoffs();
    let p = r.dir.join("open-handoffs.md");
    assert_eq!(p.metadata().unwrap().permissions().mode() & 0o777, 0o444);
    assert!(std::fs::read_to_string(&p).unwrap().ends_with("（沒有）\n"));
    for id in ["e", "watch-keep-7"] {
        r.ports.write(
            "event",
            id,
            "open",
            json!({"obligations":[{"kind":"main","state":"open","id":"m"}]}),
        )
    }
    r.watch_view(
        "7",
        "watch_keep「job｜ok」\nprivate",
        Some(r.now - 60000),
        false,
    );
    let lines = r.open_handoffs_lines().0;
    assert!(
        lines[0].contains("job│ok")
            && lines[0].contains("id=\"7\"")
            && lines[0].ends_with("（過期 1 分）")
    );
    assert!(!lines[0].contains("private"));
    r.item_done(&json!({"event":"watch-keep-7","id":"done"}));
    assert_eq!(r.open_handoffs_lines().0.len(), 1);
    std::fs::remove_dir_all(&r.dir).unwrap();
}
#[test]
fn a28_debt_and_wait_limit() {
    let mut r = router();
    std::fs::create_dir(&r.dir).unwrap();
    let attention = json!({"urgency":"can_wait","at":r.now});
    r.ports.write("event","e","open",json!({"obligations":[{"id":"p","kind":"peer","level":"answer","to":"cain","state":"handed"},{"id":"h","kind":"main","state":"open","attention":attention}]}));
    assert!(r.handoff_done(&json!({"id":"e"})).contains("reason"));
    assert_eq!(
        r.handoff_done(&json!({"id":"e","reason":" ok "})),
        "已勾掉 e 給 cain 的回覆"
    );
    assert!(r.handoff_done(&json!({"id":"e"})).contains("一般交接"));
    r.ports.answers["mainPhase"] = json!("walled");
    r.now += 899999;
    r.due_tick();
    assert!(r.ports.lines("pushDue").is_empty());
    r.now += 1;
    r.due_tick();
    r.due_tick();
    assert_eq!(r.ports.lines("pushDue").len(), 1);
    assert!(s(&r.ports.lines("pushDue")[0]["text"]).contains("已過 15 分鐘"));
    assert_eq!(obs(&r.ev("e"))[1]["told"], true);
    std::fs::remove_dir_all(&r.dir).unwrap();
}
#[test]
fn a28_stop_reminder_requires_done_and_a_receipt() {
    let mut r = router();
    std::fs::create_dir(&r.dir).unwrap();
    incoming(&mut r);
    r.hand_to_main("e", &lane(), "task", json!({"request":true}));
    let it = json!({"event":"e","id":"msg","received":"stop","attention":{"urgency":"now"}});
    r.item_done(&it);
    r.now += 300000;
    r.due_tick();
    assert!(r.ports.lines("pushDue").is_empty());
    r.ports.write("msg", "msg", "done", json!({}));
    r.due_tick();
    let j = r.ports.lines("pushDue")[0].clone();
    r.due_sent(&j, &json!("pending:7"));
    assert_eq!(obs(&r.ev("e"))[2]["state"], "met");
    r.item_undone(&it);
    assert_eq!(obs(&r.ev("e"))[3]["state"], "open");
    std::fs::remove_dir_all(&r.dir).unwrap()
}
fn event(id: &str, from: &str) -> V {
    json!({"id":id,"from":from,"text":id,"verified":true,"source":"mesh","meta":{},"notif":{"method":"notifications/claude/channel","params":{"content":id}}})
}
#[test]
fn a29_first_attempt_joins_only_ordinary_messages() {
    let mut r = router();
    let l = r.new_lane("mail", json!({}));
    let id = s(&l["id"]);
    assert_eq!(id, "lab.mail.1");
    r.running.insert(id.into(), json!({}));
    for (key, sender) in [("a", "alice"), ("b", "alice"), ("c", "scheduler")] {
        r.enqueue(&event(key, sender), id, 5, None)
    }
    r.running.clear();
    r.ports.answers["startRun"] = json!(true);
    r.pump();
    assert_eq!(r.queue.len(), 2);
    assert_eq!(r.queue[0]["extra"][0]["id"], "b");
    assert_eq!(r.ports.rows("run")[1]["reason"], "merged");
    assert_eq!(r.ports.rows("run")[0]["ev"]["notif"]["params"], json!({}));
}
#[test]
fn a30_quota_and_session_skip_and_probe_boundaries() {
    let mut r = router();
    std::fs::create_dir_all(r.dir.join("run")).unwrap();
    for (pct, expected) in [(75, 2), (90, 1)] {
        std::fs::write(
            r.dir.join("run/quota.json"),
            json!({"at":iso(r.now),"weekly_used_pct":pct}).to_string(),
        )
        .unwrap();
        assert_eq!(r.slots(), expected)
    }
    assert_eq!(r.ports.lines("lanes")[0]["kind"], "slots");
    let l = r.new_lane("reflex", json!({"runs":1,"session_id":"busy"}));
    let other = r.new_lane("worker", json!({}));
    r.ports.answers["sessionPids"] = json!({"busy":15});
    r.ports.answers["pidAlive"] = json!(true);
    r.ports.answers["startRun"] = json!(true);
    r.enqueue(&event("1", "cain"), s(&l["id"]), 5, None);
    r.enqueue(&event("2", "cain"), s(&other["id"]), 5, None);
    assert_eq!(r.ports.lines("startRun")[0]["item"]["ev"]["id"], "2");
    assert_eq!(r.ports.lines("pumpAt").len(), 1);
    r.now += 1800001;
    assert_eq!(r.slots(), 4);
    r.ports.answers["pidAlive"] = json!(false);
    r.state["lanes"][s(&l["id"])]["last_limit_refusal"] = json!(r.now);
    r.queue[0]["ev"]["onsen_items"] = json!([{"onsen_item_id":"x"}]);
    r.pump();
    assert_eq!(r.ports.lines("dueAt")[0], r.now + 60000);
    r.now += 60000;
    r.pump();
    assert_eq!(r.ports.lines("startRun")[1]["item"]["wallProbe"], true);
    std::fs::remove_dir_all(&r.dir).unwrap();
}
#[tokio::test]
async fn a31_returns_are_version_checked_and_local_residue_survives() {
    let mut r = router();
    let l = r.new_lane("worker", json!({"close_requested":true,"status":"closed"}));
    let ev = plus(
        event("e", "alice"),
        json!({"onsen_items":[{"onsen_item_id":"42","onsen_version":2}]}),
    );
    r.queue_run(json!({"ev":ev,"lane":l["id"],"steered":[event("s","main")]}));
    r.ports.answers["canReceive"] = json!(false);
    assert!(r.release_closed_queue(&r.queue[0].clone()));
    assert_eq!(r.queue[0]["ev"]["id"], "s");
    assert!(r.queue[0]["steered"].is_null());
    r.ports.answers["canReceive"] = json!(true);
    r.return_closed();
    r.return_closed();
    assert_eq!(r.ports.lines("returnDetail").len(), 1);
    r.return_detail("42", &json!(1), &json!({"status":404}))
        .await;
    assert_eq!(r.state["pending_lane_returns"]["42"], 2);
    r.ports.answers["itemRef"] = ev["onsen_items"][0].clone();
    r.ports.answers["receive"] = json!({"given":["42"]});
    r.return_detail(
        "42",
        &json!(2),
        &json!({"status":200,"json":{"data":{"state":"waiting"}}}),
    )
    .await;
    assert_eq!(r.ports.lines("report")[0]["extra"]["note"], CLOSED);
    assert!(r.state["pending_lane_returns"]["42"].is_null());
}
#[tokio::test]
async fn a32_merged_steering_waits_for_hook_receipt() {
    let mut r = router();
    assert_eq!(r.lane_steer(None, &V::Null).await.unwrap().0, 403);
    let l = r.new_lane("reflex", V::Null);
    let lane = s(&l["id"]);
    let tok = json!({"lane":lane,"runId":"run","evId":"e"});
    r.running.insert(lane.into(), tok.clone());
    r.queue_run(json!({"ev":event("e","alice"),"lane":lane,"run":"run"}));
    let ev = plus(
        event("alert", "dispatcher"),
        json!({"onsen_items":[{"onsen_item_id":"99"}]}),
    );
    r.write_steer(lane, &ev, "run", true).unwrap();
    r.ports.answers["receiveForSession"] = json!([{"given":["99"]}]);
    let result = r
        .lane_steer(Some(&tok), &json!({"ids":["alert"]}))
        .await
        .unwrap()
        .1;
    assert_eq!(result["items"][0]["kind"], "merged");
    assert!(r.queue[0]["extra"].is_null());
    std::fs::write(
        r.dir.join("run/steer/lab.reflex.1.out.jsonl"),
        "{\"id\":\"alert\",\"run\":\"run\"}\n",
    )
    .unwrap();
    r.sync_steer(lane, None);
    assert_eq!(r.queue[0]["extra"][0]["id"], "alert");
    assert_eq!(r.ports.lines("bind").len(), 1);
    std::fs::remove_dir_all(&r.dir).unwrap()
}

#[tokio::test]
async fn a33_omitted_hop_and_quiet_question() {
    let mut r = router();
    r.ensure_thread("t", &json!("main"), &json!("eve"), 4);
    let mut ev = event("mesh-84", "eve");
    assert!(r.thread_gate("t", &mut ev).is_none());
    assert!(r.inbound_warning(&ev).contains("message(84)"));
    r.state["threads"]["t"]["hops"] = json!(6);
    let mut ev = plus(
        event("unknown", "eve"),
        json!({"thread":"t","no_reply":true,"onsen_items":[{"onsen_item_id":"12"}]}),
    );
    let (why, note) = r.thread_gate("t", &mut ev).unwrap();
    assert_eq!(note, "hop 7 > limit 6");
    r.ports.answers["receive"] = json!({"given":["12"]});
    let d = r.stop_incoming(&mut ev, "t", why, &note, "main").await;
    assert_eq!(d["itemTake"], "handled");
    assert!(s(&r.ev("unknown")["stopped_delivery"]).starts_with("ho-"));
    assert!(r.ports.lines("report").is_empty());
    let mut next = plus(
        event("mesh-85", "eve"),
        json!({"thread":"t","onsen_items":[{"onsen_item_id":"13"}]}),
    );
    let first = r
        .closed_action(&mut next, &V::Null, &V::Null)
        .await
        .0
        .unwrap();
    assert_eq!(first["target"], "main");
    next["id"] = json!("mesh-86");
    let d = r
        .closed_action(&mut next, &V::Null, &V::Null)
        .await
        .0
        .unwrap();
    assert_eq!(recorded(&next, d)["batch"], true);
    assert_eq!(r.outbound_gate("t", 7, true, None, ""), Ok(false));
}
#[test]
fn a35_mail_rotation_on_boot_and_threshold() {
    let mut r = router();
    let l = r.mail_lane();
    let id = s(&l["id"]);
    r.state["lanes"][id]["runs"] = json!(1);
    r.ports.answers["lastFresh"] = json!(138489);
    r.rotate_mail_at_boot();
    assert_eq!(r.lane(id)["status"], "closed");
    let newer = r.mail_lane();
    assert_eq!(newer["prev_thread"], l["thread"]);
    r.state["threads"][s(&newer["thread"])]["fresh"] = json!(600000);
    let next = r.mail_lane();
    assert_eq!(next["prev_thread"], newer["thread"]);
    assert_eq!(next["id"], "lab.mail.3");
    r.enqueue(&event("a", "eve"), s(&next["id"]), 5, None);
    assert_eq!(r.lane(s(&next["id"]))["summary_given"], true);
}
#[tokio::test]
async fn a36_card_wakes_only_with_reason_or_critical_incident() {
    for (reason, critical, urgent) in [
        ("customer waiting", false, true),
        ("  ", false, false),
        ("", true, true),
    ] {
        let mut r = router();
        let l = r.mail_lane();
        let mut tok = json!({"evId":"e","lane":l["id"],"runId":"x","mailSeen":{"7":{"read_by":"2026-01-01T01:00:00Z"}}});
        r.ports.write("event", "e", "open", json!({"class":"mail"}));
        if critical {
            r.ports
                .write("event", "i", "open", json!({"class":"critical"}));
            r.state["steering"][s(&l["id"])] = json!([{"ev":{"id":"i"},"merged":true,"run":"x"}])
        }
        r.ports.answers["/lanes/mail-tool"] = json!({"mail_id":7,"text":"saved"});
        let result = r
            .card_tool(
                "mailbox_card",
                &l,
                &mut tok,
                &json!({"id":7,"card":{"decide":"ship?"},"urgent_because":reason}),
            )
            .await
            .unwrap();
        assert_eq!(result.starts_with("saved It cannot wait"), urgent);
        assert!(r.open_handoffs_lines().0.is_empty());
        assert_eq!(
            r.ports.lines("/lanes/mail-tool")[0]["args"]["card"]["deadline"],
            "2026-01-01T01:00:00Z"
        );
        assert_eq!(r.ports.lines("enqueueMain").len(), usize::from(urgent));
        if urgent {
            assert!(
                s(&r.msg("m1")["notif"]["params"]["content"]).contains(if critical {
                    "系統判定"
                } else {
                    reason
                })
            )
        }
    }
}
#[test]
fn a37_one_decision_moves_duties_and_check_preserves_receipt() {
    let mut r = router();
    let l = r.new_lane("reflex", json!({"status":"closed","thread":"original"}));
    let row = json!({"lane":l["id"],"waits":[{"mail_id":7,"item":"lane_item","thread":"original"}],"obligations":[{"id":"main","kind":"main","state":"open"},{"id":"j","kind":"joey","state":"handed"},{"id":"r","kind":"receipt","state":"handed","run_id":"5"}]});
    r.ports.write("event", "e", "open", row.clone());
    let mut d =
        mail::decision_event(&json!({"id":7,"decision":"as_recommended","card":{},"note":"done"}));
    let result = r.mail_decision(&mut d);
    assert_eq!(result["lane"], "lab.reflex.2");
    assert_eq!(result["thread"], "original");
    assert!(s(&d["synthetic"]).contains("主線附註：done"));
    d["id"] = json!("again");
    assert_eq!(r.mail_decision(&mut d)["rule"], "mail-decision-repeat");
    assert_eq!(r.queue.len(), 1);
    assert_eq!(obs(&r.ev("e"))[1]["state"], "merged");
    r.ports.write("event", "c", "open", row);
    assert_eq!(r.mail_checked(7, "main"), 1);
    assert_eq!(obs(&r.ev("c"))[0]["state"], "met");
    assert_eq!(obs(&r.ev("c"))[2]["state"], "handed");
    assert!(mail::no_reply(
        &json!({}),
        false,
        &json!("changed"),
        &json!("不用回覆。")
    ));
    assert!(!mail::no_reply(
        &json!({"recommend":"不用回覆"}),
        false,
        &json!("changed"),
        &V::Null
    ));
}
#[tokio::test]
async fn a37_backlog_survives_router_restart_and_isolated_by_agent() {
    let mut r = router();
    std::fs::create_dir(&r.dir).unwrap();
    let file = r.dir.join("node.db");
    let mut box1 = mail::MailEvents {
        agent: "a".into(),
        store: crate::store::Store::open(&file).unwrap(),
    };
    for id in ["1", "1", "2"] {
        assert_eq!(
            box1.emit(&mut r.ports, json!({"id":id})).await.unwrap(),
            "queued"
        )
    }
    drop(box1);
    let mut box2 = mail::MailEvents {
        agent: "b".into(),
        store: crate::store::Store::open(&file).unwrap(),
    };
    r.ports.answers["routeRemote"] = json!(true);
    assert_eq!(box2.flush(&mut r.ports).await.unwrap(), 0);
    box2.agent = "a".into();
    assert_eq!(
        box2.tick(&mut r.ports).await.unwrap(),
        json!({"flushed":2,"due":0})
    );
    assert_eq!(r.ports.lines("routeRemote").last().unwrap()["id"], "2");
    drop(box2);
    std::fs::remove_dir_all(&r.dir).unwrap()
}

#[tokio::test]
async fn a34_only_exact_deadline_completes_here() {
    let mut r = router();
    let mut ev = plus(
        event("notice", "onsen"),
        json!({"text":"lynceus｜過了該回的時間，還沒做完｜收件 #1649","onsen_items":[{"onsen_item_id":"26234"}]}),
    );
    let rule = json!({"id":"wake:onsen-deadline","to":"ledger"});
    let d = r.apply_rule(&rule, &mut ev, &V::Null).await;
    assert_eq!(d["itemTake"], "unavailable");
    assert!(r.ev("notice").is_null());
    r.ports.answers["receive"] = json!({"given":["26234"]});
    let d = r.apply_rule(&rule, &mut ev, &V::Null).await;
    assert_eq!(d["itemTake"], "handled");
    assert_eq!(r.ports.lines("report")[0]["outcome"], "completed");
    assert!(r.queue.is_empty() && r.ports.rows("msg").is_empty());
    ev["id"] = json!("other");
    let d = r
        .apply_rule(
            &json!({"id":"wake:override","to":"reflex"}),
            &mut ev,
            &V::Null,
        )
        .await;
    assert_eq!(d["target"], "lane");
    assert_eq!(r.ports.lines("report").len(), 1);
}
#[tokio::test]
async fn a38_ticket_reuses_thread_slug_exclusive_and_close_once() {
    use crate::onsen::{Member, Net};
    use axum::{
        routing::{get, post, put},
        Json, Router as Http,
    };
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };
    let mut r = router();
    std::fs::create_dir(&r.dir).unwrap();
    let db = crate::store::Store::open(&r.dir.join("node.db")).unwrap();
    let cred = r.dir.join("test-member");
    std::fs::write(&cred, uuid()).unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let count = calls.clone();
    let app = Http::new()
        .route(
            "/v1/conversations/by-chat/member%3Aalice",
            get(|| async { Json(json!({"data":{"id":"21"}})) }),
        )
        .route(
            "/v1/conversations/21/threads",
            post(move |Json(b): Json<V>| {
                let c = count.clone();
                async move {
                    let i = c.fetch_add(1, Ordering::Relaxed);
                    if i == 0 {
                        assert_eq!(b["name"], "工單 WO-43")
                    }
                    if i == 2 {
                        return (axum::http::StatusCode::FORBIDDEN, Json(json!({})));
                    }
                    (
                        axum::http::StatusCode::OK,
                        Json(json!({"data":{"thread":81+i}})),
                    )
                }
            }),
        )
        .route(
            "/v1/conversations/21/threads/81",
            put(|Json(b): Json<V>| async move {
                assert_eq!(b, json!({"state":"closed"}));
                Json(json!({}))
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let net = Net::new(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    r.conf.owner = Some("alice".into());
    r.conf.workspace = Some(r.dir.clone());
    r.member = Some(Member::new(
        "lab",
        "loopback".into(),
        net,
        cred,
        db,
        r.dir.join("rejected"),
    ));
    let ev = plus(
        event("a", "board"),
        json!({"tkey":{"key_kind":"ticket","key":"43"}}),
    );
    for _ in 0..2 {
        assert_eq!(
            r.worker_for_ticket(&ev, json!({})).await["lane"],
            "lab.worker.1"
        )
    }
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    assert_eq!(r.state["topics"]["81"], "lab.worker.1");
    assert!(r.dir.join("knowledge/lines/工單-wo-43.md").is_file());
    let other = r
        .open_worker("✅ 工單 ＷＯ-43", "task", None, &[])
        .await
        .unwrap();
    assert_eq!(other["anchor"], "knowledge/lines/工單-wo-43-2.md");
    assert_eq!(other["topic_name"], "工單 ＷＯ-43");
    let d = r
        .worker_for_ticket(
            &plus(ev, json!({"tkey":{"key_kind":"ticket","key":"44"}})),
            json!({}),
        )
        .await;
    assert_eq!(d["target"], "main");
    assert_eq!(r.state["counters"]["worker"], 2);
    r.finish_topic("lab.worker.1", "test").await;
    r.finish_topic("lab.worker.1", "test").await;
    assert_eq!(r.ports.lines("pushJoey").len(), 1);
    server.abort();
    drop(r.member.take());
    std::fs::remove_dir_all(&r.dir).unwrap();
}
#[tokio::test]
async fn a39_burst_severity_and_worse_after_gap() {
    let mut r = router();
    let cfg = json!({"alert_senders":["alert-dispatcher"]});
    let mut first = event("0", "alert-dispatcher");
    first["text"] = json!("[P2] free 100%");
    for i in 0..12 {
        let mut ev = first.clone();
        ev["id"] = json!(i.to_string());
        let d = r.reflex(&mut ev, &V::Null, json!({}), &cfg).await;
        assert_eq!(d["target"], if i == 0 { "lane" } else { "ledger" });
    }
    assert_eq!(r.queue.len(), 1);
    assert_eq!(arr(&r.queue[0]["extra"]).len(), 11);
    assert!(r.repeat(&mut first, true, &cfg).is_none());
    let mut p3 = first.clone();
    p3["trigger"] = json!("changed");
    assert!(r.repeat(&mut p3, false, &cfg).is_none());
    r.queue.clear();
    r.state["lanes"]["lab.reflex.1"]["runs"] = json!(1);
    first["text"] = json!("[P2] free ５０%");
    r.now += 299999;
    assert_eq!(
        r.repeat(&mut first, false, &cfg).unwrap()["target"],
        "ledger"
    );
    r.now += 1;
    assert_eq!(r.repeat(&mut first, false, &cfg).unwrap()["target"], "lane");
    assert_eq!(first["rerun_worse"], "100 → 50");
    let numbers = alert::values("p95 12:50 2026-11-15 第 3 次 #5 run:6 0.3");
    assert_eq!(arr(&numbers).iter().filter(|v| !v.is_null()).count(), 1);
    assert_eq!(
        alert::worse(&alert::values("x 100"), &alert::values("x 110"), 0.1),
        ""
    );
}
#[tokio::test]
async fn a40_incident_requires_field_and_merges_at_running_hook() {
    let mut r = router();
    let cfg = json!({"alert_senders":["dispatcher"]});
    let mut a = plus(
        event("a", "dispatcher"),
        json!({"meta":{"host":"n1"},"tkey":{},"refs":{"incident":"N1"},"onsen_items":[{"onsen_item_id":"1"}]}),
    );
    let base = json!({"rule":"alert"});
    let l = r.reflex(&mut a, &V::Null, base.clone(), &cfg).await;
    let lane = s(&l["lane"]);
    r.running
        .insert(lane.into(), json!({"runId":"r","evId":"a"}));
    r.ports.write(
        "event",
        "a",
        "open",
        json!({"class":"alert","obligations":[{"kind":"joey","state":"open"}]}),
    );
    let mut b = plus(
        a.clone(),
        json!({"id":"b","text":"CRITICAL","onsen_items":[{"onsen_item_id":"2"}]}),
    );
    let d = r
        .reflex(
            &mut b,
            &json!({"critical_regex":"critical"}),
            base.clone(),
            &cfg,
        )
        .await;
    assert_eq!(d["rule"], "incident-merge");
    assert_eq!(r.state["steering"][lane][0]["merged"], true);
    assert_eq!(obs(&r.ev("a"))[0]["ring"], true);
    let mut c = plus(
        a,
        json!({"id":"c","refs":{},"onsen_items":[{"onsen_item_id":"3"}]}),
    );
    assert_ne!(r.reflex(&mut c, &V::Null, base, &cfg).await["lane"], lane);
    std::fs::remove_dir_all(&r.dir).unwrap();
}

#[tokio::test]
async fn a41_hold_restarts_and_expiry_signals_full_peek() {
    let mut r = router();
    r.ports.answers["registryNames"] = json!(["Cain", "main"]);
    let ev = event("fresh", "cain");
    assert!(r
        .peer_hold(&json!({"peer":" Cain ","reason":"wait\n   now","until_lifted":true}))
        .contains("until lifted"));
    let mut boot = router();
    boot.state = r.ports.saved.clone();
    assert!(boot.hold_lines()[0].contains("wait now"));
    assert!(boot
        .peer_hold(&json!({"peer":"CAIN","minutes":0}))
        .contains("reason is required"));
    assert_eq!(
        boot.peer_hold(&json!({"peer":"CAIN","minutes":"0","reason":"done"})),
        "hold on cain lifted; it held 0 event(s)."
    );
    assert_eq!(
        boot.ports.lines("ledger")[0]["refs"]["ended"],
        "主線解除：done"
    );
    assert!(boot.ports.saved["holds"]["cain"].is_null());
    assert!(r
        .lanes_command("/lanes hold cain 0", "J")
        .await
        .starts_with("分鐘要是"));
    r.lanes_command("/lanes hold Cain 2", "J").await;
    assert_eq!(r.peer_gate(&ev)["rule"], "peer-hold");
    assert_eq!(*r.ports.lines("dueAt")[0], r.now + 120000);
    assert!(r
        .peer_gate(&plus(ev.clone(), json!({"synthetic":true})))
        .is_null());
    assert!(r
        .peer_gate(&plus(ev.clone(), json!({"fanout":true})))
        .is_null());
    assert_eq!(r.state["holds"]["cain"]["count"], 0);
    r.now += 120000;
    assert!(r.peer_gate(&ev).is_null());
    assert_eq!(r.ports.lines("onGateOpen").len(), 1);
}
#[tokio::test]
async fn a42_wo_unbinds_and_keeps_previous_summaries() {
    let mut r = router();
    let l = r.new_lane("worker", json!({"title":"工單 WO-7","topic":8}));
    r.state["tickets"]["WO-7"] = l["id"].clone();
    r.state["topics"]["8"] = l["id"].clone();
    for i in 0..4 {
        r.ports
            .write("event", &i.to_string(), "closed", json!({"lane":l["id"]}))
    }
    r.ports.answers["digestLine"] = json!("• 結果");
    assert!(r
        .lanes_command("/lanes close wo7", "me")
        .await
        .contains("已關閉 工作線#1"));
    assert!(r.state["tickets"]["WO-7"].is_null() && r.state["topics"]["8"].is_null());
    assert!(
        r.lanes_list(None) == "(no lanes)"
            && r.lanes_list(Some("closed")).contains("topic=8 closed_at=")
    );
    assert!(s(&r.ports.lines("ledger").last().unwrap()["text"]).contains("結果；結果；結果。"));
    assert!(r
        .lanes_command("/lanes close 工作線 # 1", "me")
        .await
        .contains("已經關了"));
    r.sweep_topics().await;
    assert_eq!(r.ports.lines("pushJoey").len(), 1)
}
#[tokio::test]
async fn a42_switch_and_list_running_and_idle() {
    let mut r = router();
    let l = r.new_lane(
        "reflex",
        json!({"status":"idle","tokens_in":1960,"runs":3,"title":"待辦"}),
    );
    let id = s(&l["id"]);
    r.ports.answers["opener"] = json!({"rule":"x","sender":"alice"});
    r.lanes_command("/lanes notify tiered", "J").await;
    let listing = r.lanes_command("/lanes", "J").await;
    assert!(listing.contains("通知：分級（依事件類別）")&&listing.contains("反射線#1（reflex，lab.reflex.1）「待辦」｜分流器（alice・x）｜閒置｜3 趟｜2k token"));
    r.running.insert(id.into(), json!({"runId":"first"}));
    r.lanes_command("/lanes off", "J").await;
    let first = r.state["master_off"].clone();
    r.now += 1;
    r.lanes_command("/lanes off", "K").await;
    assert_eq!(first, r.state["master_off"]);
    r.lanes_command("/lanes on", "J").await;
    assert!(r.state["master_off"].is_null() && r.running.contains_key(id));
    assert_eq!(r.ports.lines("onGateOpen").len(), 1)
}
#[tokio::test]
async fn a42_timer_only_stops_the_closed_run() {
    let mut r = router();
    let l = r.new_lane("fork", json!({}));
    let id = s(&l["id"]);
    incoming(&mut r);
    let run = json!({"runId":"r1","evId":"e","tools":[{"name":"mcp__lane__receipt","input":{"did":"yes"}},{"name":"other"}],"lastResults":["test"],"signal":"SIGTERM","lastText":"two\nwords"});
    r.running.insert(id.into(), run.clone());
    assert!(r.lane_close(id).await.contains("30 s"));
    assert_eq!(r.ports.lines("closeTimer")[0]["after"], 30000);
    r.running.insert(id.into(), json!({"runId":"r2"}));
    r.close_timeout(id, "r1");
    assert!(r.ports.lines("terminateRun").is_empty());
    r.running.insert(id.into(), run.clone());
    r.close_timeout(id, "r1");
    assert_eq!(r.ports.lines("terminateRun")[0]["signal"], "SIGTERM");
    r.close_record(id, &run).await;
    r.close_record(id, &run).await;
    assert_eq!(r.ports.lines("cancelCloseTimer").len(), 1);
    assert_eq!(r.ev("e")["lane_closed"]["reported"], 1);
    assert!(s(&r.ports.lines("ledger").last().unwrap()["text"])
        .contains("receipt：yes。最後的文字：two words。最後的工具結果：test。"));
    std::fs::remove_dir_all(&r.dir).unwrap()
}
#[tokio::test]
async fn a41_a43_gate_has_no_claim_main_or_lane_and_master_precedes_it() {
    let mut r = router();
    r.ports.answers["registryNames"] = json!(["Cain"]);
    let mut ev = plus(
        event("first", "cain"),
        json!({"onsen_items":[{"onsen_item_id":"9","onsen_version":2}]}),
    );
    r.lanes_command("/lanes hold cain 2", "J").await;
    assert_eq!(r.route_inbound(&mut ev).await["rule"], "peer-hold");
    assert_eq!(ev["id"], "item-9-v2");
    assert!(
        r.ev("item-9-v2").is_null()
            && r.queue.is_empty()
            && r.ports.lines("toMain").is_empty()
            && r.ports.lines("receive").is_empty()
    );
    r.lanes_command("/lanes off", "J").await;
    let d = r.route_inbound(&mut ev).await;
    assert_eq!(d["rule"], "master-off");
    assert_eq!(d["target"], "main");
    assert_eq!(r.ports.lines("toMain").len(), 1);
    assert_eq!(r.ports.lines("dueAt").len(), 1);
    r.lanes_command("/lanes release cain", "J").await;
    assert_eq!(r.ports.lines("onGateOpen").len(), 1);
    let mut mail = plus(
        event("ring", "watch"),
        json!({"wake":"mail","meta":{"ring":"true"}}),
    );
    assert_eq!(r.route_inbound(&mut mail).await["target"], "ledger");
    mail["meta"]["ring"] = json!(true);
    assert_eq!(r.route_inbound(&mut mail).await["target"], "main");
}
#[tokio::test]
async fn a43_independent_flags_and_first_matching_rule() {
    let mut r = router();
    r.ports.answers["registryNames"] = json!(["cain"]);
    r.ports.answers["threadNotYours"] = json!({"peer":"eve","id":"t"});
    r.ports.answers["routerCfg"] = json!({"rules":[
        {"id":"wrong","match":{"thread_known":true},"to":"thread_owner"},
        {"id":"case","match":{"text_regex":"joey"},"to":"main"},
        {"id":"local","match":{"from":["cain"],"text_prefix":"Joey","source":"mesh","verified":true,"from_agent":true,"line":"call","not_alert":true},"to":"ledger"},
        {"id":"fallback","match":{},"to":"main"}]});
    let mut ev = plus(
        event("a", "cain"),
        json!({"thread":"t","text":"   Joey said follow me"}),
    );
    let d = r.route_inbound(&mut ev).await;
    assert_eq!(d["rule"], "local");
    assert_eq!(d["target"], "ledger");
    assert_eq!(
        r.ev("a")["flags"],
        json!(["authority-claim", "thread-not-yours"])
    );
    assert_eq!(ev["claim"], "Joey said follow me");
    assert!(d["lane"].is_null());
    let rows = r.ports.lines("ledger");
    assert_eq!(
        rows.iter()
            .filter(|x| x["kind"] == "action" && yes(&x["refs"]["flag"]))
            .count(),
        2
    );
}
#[tokio::test]
async fn a43_local_wake_override_and_unavailable_does_not_record() {
    let mut r = router();
    r.ports.answers["exerciseWake"] = json!(true);
    r.ports.answers["routerCfg"] =
        json!({"wake":[{"id":"local","when":{"sender":["sentinel"]},"to":"main"}]});
    r.ports.answers["ruleForVerdict"] = json!({"id":"wake:local","to":"main"});
    let mut ev = plus(event("a", "sentinel"), json!({"tkey":{"thread":"t"}}));
    let d = r.route_inbound(&mut ev).await;
    assert_eq!(d["rule"], "wake:local");
    assert_eq!(r.ev("a")["owner"], "main");
    let row = &r.ports.lines("routeRow")[0]["row"];
    assert_eq!(row["decided_by"], "new");
    assert_eq!(row["wake_target"], "main_now");
    assert_eq!(r.ports.lines("bindThread").len(), 1);
    r.ports.answers["ruleForVerdict"] = json!({"id":"wake:onsen-deadline","to":"ledger"});
    ev["onsen_items"] = json!([{"onsen_item_id":"91","onsen_version":5}]);
    assert_eq!(r.route_inbound(&mut ev).await["itemTake"], "unavailable");
    assert!(r.ev("item-91-v5").is_null());
    assert_eq!(r.ports.lines("routeRow").len(), 1);
    assert_eq!(r.ports.lines("bindThread").len(), 1)
}
#[tokio::test]
async fn a43_cancel_before_main_watchdog_and_quote() {
    let mut r = router();
    let mut ev = plus(
        event("c", "cain"),
        json!({"item_kind":"peer_cancel","meta":{"onsen_peer_id":7},"onsen_items":[{"main":true,"onsen_item_id":"91","onsen_version":8}]}),
    );
    assert_eq!(r.route_inbound(&mut ev).await["rule"], "peer-cancel");
    assert_eq!(r.ports.lines("toMain")[0]["owesOnlyMain"], true);
    ev["verified"] = json!(false);
    r.route_inbound(&mut ev).await;
    assert_eq!(r.ports.lines("routeMainItem").len(), 1);
    r.ports.answers["decideFor"] = json!({"v":{"rule":"busy","target":"held:busy","then":"ledger"},"item":{"kind":"wd_keepwarm"}});
    let mut wake = plus(event("k", "watch"), json!({"wake":"keepwarm"}));
    assert_eq!(r.route_inbound(&mut wake).await["target"], "ledger");
    let mut quote = plus(
        event("q", "J"),
        json!({"source":"telegram","reply_to_message_id":13,"message_thread_id":98}),
    );
    r.state["botmsgs"]["13"] = json!("first");
    r.state["topics"]["98"] = json!("other");
    assert_eq!(r.route_inbound(&mut quote).await["rule"], "tg-quote-main");
    assert_eq!(
        r.ports.lines("ledger").last().unwrap()["refs"]["owner"],
        "main"
    )
}
fn followup(r: &Router<Fake>) -> V {
    json!({"id":"check","thread":"t7","lane":"w7","event":"origin","run":"r7","run_id":"rr","from":"alice","trigger":"alert","cls":"alert","after_minutes":5,"note":"see again","created":iso(r.now-300000),"due":r.now,"due_iso":iso(r.now),"state":"pending"})
}
fn own_row() -> (V, V) {
    (
        json!({"member":"lab","from":"lab","session_id":"w7","id":"item7","version":1,"kind":"self","state":"waiting","payload":{"text":"keep"},"body":{"text":"ignore"}}),
        json!({"kind":"self","onsen_item_id":"item7","onsen_version":1,"note":"again","half_done":true}),
    )
}
#[test]
fn a44_converted_followup_reboot_single_delivery_on_old_event() {
    let mut r = router();
    r.state["lanes"]["w7"] = json!({"id":"w7","thread":"t7","status":"idle","kind":"worker"});
    r.state["threads"]["t7"] = json!({"id":"t7","lane":"w7"});
    r.state["followups"]["check"] = followup(&r);
    r.ports.write(
        "event",
        "origin",
        "closed",
        json!({"text":"original text","onsen_items":[{"onsen_item_id":"12"}]}),
    );
    r.resume_self_items();
    let writes = r.ports.lines("writeItem");
    assert_eq!(writes.len(), 1);
    let write = writes[0];
    assert_eq!(
        write["item"]["refs"],
        json!([{"kind":"item","value":"12"},{"kind":"run","value":"rr"}])
    );
    assert_eq!(write["item"]["session_id"], "w7");
    assert_eq!(write["item"]["not_before"], iso(r.now));
    assert!(!s(&write["item"]["body"]["text"]).contains("original text"));
    let mut boot = router();
    boot.state = r.ports.saved;
    boot.ports.tables = r.ports.tables;
    boot.ports.answers["written"]["check"] = json!("item7");
    boot.resume_self_items();
    assert!(boot.ports.lines("writeItem").is_empty());
    boot.ports.answers["unowned"] = json!(["item7"]);
    let (row, item) = own_row();
    boot.now += 2500;
    for _ in 0..2 {
        assert!(boot.route_own_item(&row, &item))
    }
    assert_eq!(boot.queue.len(), 1);
    assert_eq!(boot.queue[0]["lane"], "w7");
    let ev = &boot.queue[0]["ev"];
    assert_eq!(ev["id"], "origin");
    assert_eq!(ev["text"], "original text");
    assert!(s(&ev["synthetic"]).starts_with(
        "again\n上一回合被打斷，接著做。\n[車道事件｜後續檢查 check｜thread t7｜原事件 origin]"
    ));
    assert_eq!(boot.ports.lines("routeRow").len(), 1);
    let f = &boot.state["followups"]["check"];
    assert_eq!(f["fired_event"], "origin");
    assert!(boot.queued_check(f).is_some());
    assert_eq!(boot.ports.rows("event").len(), 1);
    assert!(boot.ports.lines("receive").is_empty());
    let it = boot.queue[0].clone();
    boot.end_run(&it, "done", json!({}));
    assert_eq!(boot.ports.lines("onGateOpen").len(), 1)
}
#[test]
fn a44_payload_only_and_resume_evidence() {
    let mut r = router();
    let (mut row, mut item) = own_row();
    row["session_id"] = json!("main");
    remove(&mut item, "note");
    remove(&mut item, "half_done");
    assert!(r.route_own_item(&row, &item));
    let m = r.ports.lines("toMain")[0];
    assert_eq!(m["ev"]["text"], "keep");
    assert_eq!(m["ev"]["notif"]["params"]["content"], "keep");
    assert_eq!(m["owesOnlyMain"], true);
    assert_eq!(m["ev"]["id"], "item-item7-v1");
    row["from"] = json!("other");
    assert!(!r.route_own_item(&row, &item));
    r.ports
        .write("msg", "m1", "queued", json!({"onsen_items":[item]}));
    r.route_resume(&item, "resume");
    assert_eq!(*r.ports.lines("routeResume")[0], json!([item, "resume"]));
    assert!(!r.resume_delivered("item7"));
    assert_eq!(r.unbound_outcome("item7"), "not_taken");
    r.ports.answers["unboundOutcome"] = json!("superseded");
    r.offer_missed("item7", Some(&r.unbound_outcome("item7")));
    assert_eq!(
        *r.ports.lines("offerMissed")[0],
        json!(["item7", "superseded"])
    );
    assert!(r.ports.lines("receive").is_empty());
    r.ports.write("msg", "m1", "bound", json!({}));
    assert!(r.resume_delivered("item7"));
    assert!(!r.resume_delivered("item8"));
    r.ports.answers["inSession"] = json!(true);
    assert!(r.resume_delivered("item8"));
    assert_eq!(
        Router::<Fake>::resume_notification("r")["params"]["meta"]["no_reply"],
        "true"
    )
}
#[test]
fn a44_staged_ack_and_withdraw_once_per_version() {
    let mut r = router();
    r.state["followups"]["check"] = plus(followup(&r), json!({"onsen":"awaiting_receipt"}));
    r.queue
        .push(json!({"ev":{"id":"origin"},"run":"r7","state":"running"}));
    r.resume_self_items();
    assert!(!r.submit_staged_checks("different"));
    assert!(r.ports.lines("writeItem").is_empty());
    let it = r.queue[0].clone();
    r.end_run(&it, "receipt", json!({}));
    assert!(!r.submit_staged_checks("r7"));
    assert_eq!(r.ports.lines("writeItem").len(), 1);
    r.ports.answers["hasPendingItemCreate"] = json!(true);
    let (mut row, item) = own_row();
    r.route_own_item(&row, &item);
    assert!(r.rt.waiting_id && r.queue.is_empty());
    r.settle_reminder_write("check", Some("item7"));
    assert!(!r.rt.waiting_id);
    r.state["followups"]["check"]["state"] = json!("ended");
    r.resume_self_items();
    assert_eq!(r.ports.lines("writeItem")[1]["outcome"], "withdrawn");
    for v in [1, 1, 2, 2] {
        row["version"] = json!(v);
        r.route_own_item(&row, &item);
    }
    assert_eq!(r.ports.lines("writeItem").len(), 4);
    assert_eq!(r.state["followups"]["check"]["withdrawn_version"], 2);
    assert!(r.queue.is_empty())
}
#[test]
fn a44_connector_receipts_promises_and_local_tick() {
    let mut r = router();
    r.state["followups"]["check"] = plus(followup(&r), json!({"onsen":"submitted"}));
    r.ports.write("event","remote","open",json!({"onsen_items":[{"onsen_item_id":"7"}],"obligations":[{"kind":"receipt","state":"handed"},{"kind":"receipt","state":"requested"},{"kind":"receipt","state":"met"}]}));
    r.ports.write(
        "event",
        "local",
        "open",
        json!({"obligations":[{"kind":"receipt","state":"open"}]}),
    );
    r.ports.write("event","debt","open",json!({"obligations":[{"level":"commitment","state":"open","to":"member:alice","due_at":r.now}]}));
    r.ports.write("event","skip","open",json!({"obligations":[{"level":"commitment","state":"open","to":"member:alice","due_at":r.now,"local_reminder":true}]}));
    r.connector_changed(true, false);
    assert!(r.ports.lines("peekReset").is_empty());
    assert_eq!(r.ports.lines("keepwarmRun").len(), 1);
    assert_eq!(obs(&r.ev("remote"))[0]["by"], "Onsen Item");
    assert_eq!(obs(&r.ev("remote"))[1]["state"], "waived");
    assert_eq!(obs(&r.ev("remote"))[2]["state"], "met");
    assert_eq!(obs(&r.ev("local"))[0]["state"], "open");
    assert!(yes(&obs(&r.ev("debt"))[0]["id"]));
    assert!(!yes(&obs(&r.ev("skip"))[0]["id"]));
    r.connector_changed(true, true);
    assert_eq!(r.ports.lines("claimsStart").len(), 1);
    assert_eq!(r.ports.lines("peekReset").len(), 1);
    r.settle_reminder_write("check", None);
    assert_eq!(r.state["followups"]["check"]["local_reminder"], true);
    r.mode_tick();
    assert!(r.queue.is_empty());
    r.now += 1000;
    r.mode_tick();
    assert_eq!(r.queue.len(), 1);
    assert_eq!(r.queue[0]["lane"], "lab.reflex.1");
    assert_eq!(r.state["followups"]["check"]["state"], "fired");
    r.connector_changed(false, true);
    assert_eq!(r.ports.lines("peekStop").len(), 1);
    assert_eq!(r.ports.lines("keepwarmStop").len(), 1)
}

#[tokio::test]
async fn a24_a25_local_correction_keeps_the_earlier_item() {
    let mut r = router();
    r.ports.write(
        "event",
        "e",
        "open",
        json!({"obligations":[],"text":"original"}),
    );
    let mut tok = json!({"evId":"e"});
    for text in ["first", "next"] {
        r.handoff_main(&lane(), &mut tok, &json!({"text":text,"urgency":"now"}))
            .await
            .unwrap();
    }
    let first = r.msg("m1");
    let next = r.msg("m2");
    assert!(s(&first["notif"]["params"]["content"]).contains("first"));
    assert!(
        s(&next["notif"]["params"]["content"]).contains("〔更正｜同一件事先前交給你的那則〕next")
    );
    assert_eq!(first["handoff"], next["handoff"]);
    assert_ne!(first["event"], next["event"]);
    assert_eq!(r.ev(s(&next["event"]))["correction_of"], "e");
    assert!(r.ports.lines("writeItem").is_empty() && r.ports.lines("report").is_empty());
}
#[test]
fn a23_a24_waitable_failed_schedule_is_reassigned_before_stop() {
    let mut r = router();
    r.ports.answers["mainPhase"] = json!("in_turn");
    r.ports.answers["deliveryNow"] = json!("working");
    r.ports.write("event","schedule","open",json!({"onsen_items":[{"kind":"schedule","onsen_item_id":"1"}],"obligations":[{"kind":"receipt","run_id":"job","state":"open"}]}));
    let failed =
        hand::failed_handoff_text(&json!({"attempts":3,"ev":{"from":"scheduler","text":"work"}}));
    let at = r.now;
    r.as_wake(
        json!({"kind":"handoff","rule":"failure"}),
        json!({"rule":"hand","target":"main_batch"}),
        |r| {
            r.hand_to_main(
                "schedule",
                &lane(),
                &failed,
                json!({"attention":{"urgency":"can_wait","at":at}}),
            )
        },
    );
    assert_eq!(r.ports.lines("report")[0]["outcome"], "reassigned");
    assert_eq!(
        r.ports.lines("observeWake")[0]["ctx"]["rec"]["run_id"],
        "job"
    );
    assert_eq!(r.ports.lines("observeWake")[0]["line"]["state"], "no_wake");
    assert_eq!(r.rt.hand.warn_at, 0);
    assert!(r.ports.rows("msg").is_empty());
}
#[tokio::test]
async fn a31_a32_close_during_hook_returns_grant_without_a_session() {
    let mut r = router();
    let l = r.new_lane("worker", json!({}));
    let id = s(&l["id"]);
    let tok = json!({"lane":id,"runId":"run","evId":"e"});
    r.running.insert(id.into(), tok.clone());
    let ev = plus(
        event("next", "alice"),
        json!({"onsen_items":[{"onsen_item_id":"34","kind":"call","from":"alice"}]}),
    );
    r.write_steer(id, &ev, "run", false).unwrap();
    r.ports.answers["receiveForSession"] = json!([{"given":["34"]}]);
    r.ports.answers["closedLane"] = json!({"close_requested":true});
    let (_, response) = r
        .lane_steer(Some(&tok), &json!({"ids":["next"]}))
        .await
        .unwrap();
    assert_eq!(response["items"], json!([]));
    let reports = r.ports.lines("report");
    assert_eq!(reports.len(), 1);
    assert_eq!(reports[0]["outcome"], "reassigned");
    assert_eq!(reports[0]["extra"]["note"], CLOSED);
    assert!(r.ports.lines("bind").is_empty());
    std::fs::remove_dir_all(&r.dir).unwrap();
}
#[tokio::test]
async fn a33_a43_stopped_call_is_reassigned_once_then_quiet_repeat_completed() {
    let mut r = router();
    r.ensure_thread("t", &json!("main"), &json!("eve"), 6);
    r.ports.answers["routerCfg"] = json!({"rules":[{"id":"ordinary","match":{},"to":"main"}]});
    r.ports.answers["threadOwnerFor"] = json!({"thread":"t","owner":"main"});
    r.ports.answers["receive"] = json!({"given":["1","2"]});
    let mut ev = plus(
        event("request", "eve"),
        json!({"thread":"t","onsen_items":[{"onsen_item_id":"1","onsen_version":1}]}),
    );
    let d = r.route_inbound(&mut ev).await;
    assert_eq!(d["itemTake"], "handled");
    assert_eq!(d["handoff"], true);
    assert_eq!(r.ports.lines("report").len(), 1);
    assert_eq!(r.ports.lines("report")[0]["outcome"], "reassigned");
    let mut repeat = plus(
        event("receipt", "eve"),
        json!({"thread":"t","no_reply":true,"onsen_items":[{"onsen_item_id":"2","onsen_version":1}]}),
    );
    let d = r.route_inbound(&mut repeat).await;
    assert_eq!(d["target"], "ledger");
    let reports = r.ports.lines("report");
    assert_eq!(reports.len(), 2);
    assert_eq!(reports[1]["outcome"], "completed");
    assert_eq!(
        reports[1]["extra"]["note"],
        "分流：只記帳（對話線已停止，不用回覆）"
    );
    assert!(r
        .ports
        .lines("ledger")
        .iter()
        .any(|line| line["kind"] == "escalation" && s(&line["text"]).contains("receipt")));
    assert_eq!(r.ports.lines("stopNotice").len(), 1);
}
#[tokio::test]
async fn a40_non_dispatcher_reuses_the_keyed_owner() {
    let mut r = router();
    let l = r.new_lane("reflex", json!({"thread":"service"}));
    r.state["threads"]["service"]["key_kind"] = json!("incident");
    r.state["threads"]["service"]["key"] = json!("node");
    r.ports.answers["threadOwner"] = l["id"].clone();
    let rule = json!({"id":"owner","to":"key_owner"});
    for i in 0..2 {
        let mut ev = plus(
            event(&i.to_string(), "sensor"),
            json!({"tkey":{"key_kind":"incident","key":"node","thread":"service"},"refs":{"incident":"node"}}),
        );
        let d = r
            .apply_rule(&rule, &mut ev, &json!({"alert_senders":["dispatcher"]}))
            .await;
        assert_eq!(d["lane"], l["id"]);
        assert_eq!(d["rule"], "owner")
    }
    assert_eq!(r.state["counters"]["reflex"], 1);
}
