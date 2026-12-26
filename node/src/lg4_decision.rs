//! A73–A75. Only a card can waive an answer. A notification's own no_reply never does.
use super::*;
use cards::{card_lines, title, words};

fn says_no(v: &Value) -> bool {
    s(v).split(['。', '；', ';', '！', '!', '\n']).any(|part| {
        let x = part.trim();
        let clause = x
            .strip_prefix("不攔")
            .and_then(|v| v.strip_prefix(['，', ',']).unwrap_or(v).strip_prefix("就"))
            .unwrap_or(x);
        x == "no_reply"
            || ["不用", "不必", "無需"]
                .iter()
                .any(|p| matches!(clause.strip_prefix(p), Some("回" | "回信" | "回覆")))
    })
}
pub fn waived(card: &Value, mail_no: bool, d: &Value) -> bool {
    if !yes(card) {
        return false;
    }
    if mail_no || says_no(&d["note"]) {
        return true;
    }
    if matches!(s(&d["decision"]), "changed" | "declined") {
        return false;
    }
    card["no_reply"] == true
        || ["recommend", "then", "decide"]
            .iter()
            .any(|k| says_no(&card[k]))
}
pub fn verdict(d: &Value) -> String {
    let note = s(&d["note"]);
    if d["decision"] == "changed" {
        return format!("改成：{note}");
    }
    let mut w = words(d);
    if !note.is_empty() {
        w += &format!("（{note}）")
    }
    w
}
pub fn who(d: &Value) -> String {
    if !yes(&d["lane"]) {
        return "分身".into();
    }
    let mut t = string(&d["lane"]);
    if yes(&d["thread"]) {
        t += &format!("（{}）", string(&d["thread"]))
    }
    t
}
pub fn event(d: &Value) -> Value {
    let id = string(&d["id"]);
    let peer = !yes(&d["from_lane"]);
    let no = waived(&d["card"], peer && d["no_reply"] == true, d);
    let call = !no && peer && d["delivery"]["line"] == "call";
    let reply = if no {
        "不用回信，".into()
    } else if call {
        format!("用呼叫回覆（因為：{}）、", s(&d["delivery"]["because"]))
    } else {
        "回信、".into()
    };
    let mut text = format!(
        "〔信箱｜主線的決定〕#{id}「{}」：{}。",
        string(&d["title"]),
        verdict(d)
    );
    text += &if yes(&d["lane"]) {
        format!(
            "交給 {} 照這個決定做完：{reply}勾掉、補紀錄，向 Joey 回報一次。",
            who(d)
        )
    } else if no {
        "照這個決定做完，不用回信。".into()
    } else if call {
        format!("{reply}勾掉。")
    } else {
        "照這個決定做完。".into()
    };
    let mut meta = json!({"source":"mail","kind":"mail_decision","user":"mailbox","mail_id":num(&d["id"]).to_string(),"line":"mail","no_reply":"true"});
    for (k, dest) in [("lane", "lane"), ("thread", "lane_thread"), ("ref", "ref")] {
        if yes(&d[k]) {
            meta[dest] = d[k].clone()
        }
    }
    let mut row = json!({"id":format!("mail-decision-{id}"),"source":"mail","kind":"mail_decision","from":"mailbox","text":text,"meta":meta,
        "notif":{"method":"notifications/claude/channel","params":{"content":text,"meta":meta}},"line":"mail","no_reply":true,"verified":true,
        "mail_id":num(&d["id"]),"lane":d["lane"],"thread":d["thread"],"title":string(&d["title"]),"ref":d["ref"],
        "decision":string(&d["decision"]),"note":d["note"],"card":if d["card"].is_null(){json!({})}else{d["card"].clone()}});
    if call {
        row["delivery"] = d["delivery"].clone()
    }
    if peer && yes(&d["from"]) {
        row["mail_from"] = json!(string(&d["from"]));
        row["mail_no_reply"] = json!(d["no_reply"] == true)
    }
    row
}
pub fn rules(mut configured: Rows) -> Rows {
    if !configured.iter().any(|r| r["to"] == "mail_event") {
        configured.insert(
            0,
            json!({"id":"mail-event","match":{"source":"mail"},"to":"mail_event"}),
        )
    }
    configured
}
fn prompt(ev: &Value, d: &Value, lane: &Value, c: &Clock) -> String {
    let id = num(&d["mail_id"]);
    let what = if d["item"] == "card" {
        format!(
            "{} #{id}{}（讀信線附了決定卡）",
            if yes(&d["from"]) {
                format!("{} 寄來的信", s(&d["from"]))
            } else {
                "一封同事的信".into()
            },
            title(d)
        )
    } else {
        format!("信箱 #{id}{}（車道放進主線信箱、要主線決定的件）", title(d))
    };
    let note = s(&d["note"]);
    let todo = match s(&d["decision"]) {
        "as_recommended" => "照建議：把卡上「說好之後」那幾步做完。".into(),
        "changed" => format!("改成：{note}。照主線改過的做（卡上「說好之後」的步驟照這個改）。"),
        "declined" => format!(
            "不做：卡上「說好之後」那幾步不做{}；該告訴的人照樣告訴，然後收尾。",
            if note.is_empty() {
                String::new()
            } else {
                format!("（{note}）")
            }
        ),
        _ => format!("{}。", words(d)),
    };
    let mut lines = vec![
        format!(
            "[車道事件 {}｜來源 信箱｜主線的決定｜信 #{id}｜thread {}]",
            s(&ev["id"]),
            s(&lane["thread"])
        ),
        format!(
            "主線回了決定：{}。這件事先前交給主線決定：{what}。",
            words(d)
        ),
    ];
    if !note.trim().is_empty() {
        lines.push(format!("主線附註：{}", note.trim()));
        lines.push("（主線附註是主線寫的：它已經做了什麼、要你怎麼做，以附註為準，不要重做主線已經做好的。）".into())
    }
    lines.push("── 決定卡 ──".into());
    lines.extend(card_lines(&d["card"], c));
    lines.push("── 照決定做完 ──".into());
    lines.push(format!("- {todo}"));
    if d["item"] == "card" {
        lines.push(if yes(&d["no_reply"]){"- 這封信標了不用回：不回信，勾掉（mailbox_check）。".into()}
        else if yes(&d["delivery"]){format!("- 用 mailbox_reply 回覆 #{id}，系統會記下回信並用呼叫送達（因為：{}），送達後勾掉（mailbox_check）。不用再寄信。",s(&d["delivery"]["because"]))}
        else{"- 這封信照決定回信（mailbox_reply）、勾掉（mailbox_check）。".into()})
    }
    lines.push("- 做完向 Joey 回報一次（notify_joey）。開頭的「照主線的決定（…）：」系統會加，不用自己寫。".into());
    lines.push("- 只准一來一回：不能為這件事再放第二張卡（decide_later、mailbox_card 會被擋）。做不下去就用 handoff_main 整件交回主線，系統會附上這張卡和你做到哪。".into());
    lines.join("\n")
}
pub trait Owners {
    fn thread_lane(&self, thread: &str) -> Option<Value>;
    fn lane(&self, id: &str) -> Option<Value>;
    fn mail_lane(&mut self) -> Value;
    fn new_reflex(&mut self, thread: &str) -> Value;
    fn summary(&self, thread: &str) -> Option<String>;
    fn busy(&self, lane: &str) -> bool;
}
pub fn master_off(ev: &Value, out: &mut Effects) {
    if ev["source"] == "mail"
        && ev["kind"] == "mail_decision"
        && yes(&ev["mail_from"])
        && waived(&ev["card"], ev["mail_no_reply"] == true, ev)
    {
        out.push(MeetAnswer(
            json!({"mail_id":ev["mail_id"],"from":ev["mail_from"],"by":"mailbox_decide"}),
        ));
    }
}
fn due(ev: &Value, out: &mut Effects) -> Value {
    let m = num(&ev["mail_id"]);
    out.push(Inbound(ev.clone(),json!({"owner":"router","thread":ev["thread"],"fields":{"mail_id":m,"deadline":ev["deadline"],"overdue":ev["overdue"]==true}})));
    out.push(Ledger(json!({"lane":"router","thread":ev["thread"],"event":ev["id"],"kind":"fyi","text":take(s(&ev["text"]),300),"refs":{"mail_due":m,"deadline":ev["deadline"],"lane":ev["lane"]}})));
    let mut result = json!({"rule":"mail-due","target":"ledger","note":format!("mail #{m} (deadline {}): information, it rides the main's next delivery; nobody is woken, nothing is owed",ev["deadline"].as_str().unwrap_or("-"))});
    if yes(&ev["thread"]) {
        result["thread"] = ev["thread"].clone()
    }
    result
}
pub fn route(
    mut ev: Value,
    events: &mut Rows,
    owners: &mut impl Owners,
    clock: &Clock,
    now: i64,
    resume_max: i64,
    out: &mut Effects,
) -> Value {
    match s(&ev["kind"]) {
        "mail_due" => return due(&ev, out),
        "mail_decision" => (),
        _ => {
            return json!({"rule":"mail-event","target":"main","note":format!("a mailbox event of kind {}: the main",ev["kind"].as_str().unwrap_or("?"))})
        }
    }
    let m = num(&ev["mail_id"]);
    let id = string(&ev["id"]);
    let own = events.iter().find(|r| r["id"] == id);
    if let Some(f) = own.or_else(|| events.iter().find(|e| e["decision_mail_id"] == m)) {
        let first = s(&f["id"]);
        out.push(Ledger(json!({"lane":"router","thread":f["thread"],"event":id,"kind":"fyi",
          "text":format!("信箱 #{m} 的決定又送來一次（{}）：一件事只收一次決定，已經交給 {}（{first}）；這一次只記錄。",words(&ev),f["lane"].as_str().unwrap_or(s(&f["owner"]))),
          "refs":{"mail_id":m,"repeat_of":first,"decision":ev["decision"]}})));
        if own.is_none() {
            out.push(Inbound(ev,json!({"owner":"router","thread":f["thread"],"fields":{"mail_id":m,"dropped":"second decision","repeat_of":first}})))
        }
        return json!({"rule":"mail-decision-repeat","target":"ledger","note":format!("mail #{m} already has its decision ({first}): recorded, dropped")});
    }
    let origin = events
        .iter()
        .rposition(|e| arr(&e["waits"]).iter().any(|w| w["mail_id"] == m))
        .or_else(|| {
            events
                .iter()
                .position(|e| yes(&ev["ref"]) && ev["ref"] == e["id"])
        });
    let e = origin.map(|i| &events[i]).unwrap_or(&Value::Null);
    let wait = arr(&e["waits"])
        .iter()
        .find(|w| w["mail_id"] == m)
        .unwrap_or(&Value::Null);
    let card = if ev["card"].as_object().is_some_and(|c| !c.is_empty()) {
        &ev["card"]
    } else {
        &wait["card"]
    };
    let peer = ev["mail_from"].as_str().or(wait["from"].as_str());
    let no = waived(
        card,
        wait["item"] != "lane_item" && (ev["mail_no_reply"] == true || wait["no_reply"] == true),
        &ev,
    );
    if no {
        out.push(MeetAnswer(
            json!({"mail_id":m,"from":peer,"origin":e["id"],"wait":wait}),
        ))
    }
    let thread = ev["thread"]
        .as_str()
        .or(wait["thread"].as_str())
        .or(e["thread"].as_str());
    let Some(lane) = thread
        .filter(|x| !x.is_empty())
        .and_then(|x| owners.thread_lane(x))
        .or_else(|| ev["lane"].as_str().and_then(|x| owners.lane(x)))
        .or_else(|| e["lane"].as_str().and_then(|x| owners.lane(x)))
    else {
        return json!({"rule":"mail-decision","target":"main","note":format!("no lane for thread {} (mail #{m}): the main",thread.unwrap_or("-"))});
    };
    let prior = s(&lane["id"]);
    let old_thread = s(&lane["thread"]);
    let mut target = lane.clone();
    let mut how = format!(
        "{} {}",
        if num(&lane["runs"]) > 0 {
            "resume"
        } else {
            "new session"
        },
        s(&lane["session_id"])
    );
    let mut summary = None;
    if lane["kind"] == "mail" {
        target = owners.mail_lane();
        if target["id"] != prior {
            summary = owners.summary(old_thread);
            how = format!(
                "{prior} is no longer the mail lane: {} with the ledger summary of {old_thread}",
                s(&target["id"])
            )
        }
    } else if lane["status"] == "closed"
        || (lane["kind"] == "reflex"
            && num(&lane["runs"]) > 0
            && parse_iso(s(&lane["last"])).is_some_and(|t| now - t > resume_max))
    {
        target = owners.new_reflex(old_thread);
        out.push(Save);
        summary = owners.summary(old_thread);
        how = format!(
            "{prior} {}: fresh lane {} on {old_thread} with the ledger summary",
            if lane["status"] == "closed" {
                "is closed"
            } else {
                "is too old"
            },
            s(&target["id"])
        );
    }
    let mut boxes = json!({});
    for (k, v) in card.as_object().into_iter().flatten() {
        let v = string(v);
        if !v.trim().is_empty() {
            boxes[k] = json!(take(&v, 600))
        }
    }
    let mut d = json!({"mail_id":m,"decision":string(&ev["decision"]),"note":ev["note"],"origin":e["id"],"item":wait["item"].as_str().or(yes(&ev["mail_from"]).then_some("card")),
        "title":if yes(&ev["title"]){string(&ev["title"])}else{string(&wait["title"])},"card":boxes,"from":peer});
    if no {
        d["no_reply"] = json!(true)
    } else if wait["item"] != "lane_item" && yes(&ev["delivery"]) {
        d["delivery"] = ev["delivery"].clone()
    }
    ev["decided"] = d.clone();
    ev["klass"] = json!(e["class"].as_str().unwrap_or("peer"));
    ev["cls"] = json!(wait["cls"].as_str().unwrap_or(if target["kind"] == "mail" {
        "mail"
    } else {
        "peer"
    }));
    ev["trigger"] = ev["cls"].clone();
    ev["synthetic"] = json!(prompt(&ev, &d, &target, clock));
    let mut obs = vec![json!({"kind":"joey","level":"line"})];
    let mut moved = vec![];
    for o in arr(&e["obligations"])
        .iter()
        .filter(|o| main_owed(e, o) && !(o["kind"] == "peer" && wait["item"] == "card"))
    {
        moved.push(o["id"].clone());
        if o["kind"] == "peer" {
            let mut a = json!({"kind":"peer","level":"answer","to":o["to"]});
            for k in ["req", "mail_id"] {
                if yes(&o[k]) {
                    a[k] = o[k].clone()
                }
            }
            obs.push(a)
        } else if o["kind"] == "receipt" {
            obs.push(json!({"kind":"receipt","level":"run","run_id":o["run_id"]}))
        }
    }
    let lane_id = s(&target["id"]);
    let mut fields = json!({"decision":d["decision"],"decision_note":d["note"],"decision_mail_id":m,"decision_of":e["id"]});
    if summary.as_deref().is_some_and(|x| !x.is_empty()) {
        fields["resumed_from"] = json!(prior)
    }
    let entry = json!({"class":ev["klass"],"owner":lane_id,"lane":lane_id,"thread":target["thread"],"from":ev["from"],"text":ev["text"],"obligations":obs});
    out.push(Open(
        id.clone(),
        merge(entry.clone(), json!({"fields":fields})),
    ));
    let check = wait["item"] == "lane_item";
    if let Some(i) = origin {
        settle(&mut events[i], m, &id, &d, &moved, now, out)
    }
    events.push(merge(merge(entry, fields), json!({"id":id})));
    if check {
        out.push(CheckMail(json!({"name":"mailbox_check","args":{"id":m},"lane":lane_id,"thread":target["thread"],"event":id})))
    }
    let mut queued = json!({"ev":ev,"lane":lane_id,"priority":5});
    if let Some(x) = summary {
        queued["summary"] = json!(x)
    }
    out.push(Enqueue(queued));
    json!({"rule":"mail-decision","target":"lane","lane":lane_id,"thread":target["thread"],"note":format!("mail #{m} decided ({}) → {lane_id}: {}{how}",s(&d["decision"]),if owners.busy(lane_id){"queued behind the running run; then "}else{""})})
}
fn settle(
    e: &mut Value,
    m: i64,
    id: &str,
    d: &Value,
    moved: &[Value],
    now: i64,
    out: &mut Effects,
) {
    let old = string(&e["id"]);
    let mut waits = arr(&e["waits"]).to_vec();
    for w in waits.iter_mut().filter(|w| w["mail_id"] == m) {
        w["decided"] = json!({"decision":d["decision"],"at":iso(now),"event":id})
    }
    let still = waits.iter().any(pending);
    if let Some(obs) = e["obligations"].as_array_mut() {
        for o in obs {
            let delta = if moved.contains(&o["id"]) {
                json!({"state":"merged","into":id,"by":format!("decision #{m}")})
            } else if !still && o["kind"] == "main" && o["state"] == "open" {
                json!({"state":"met","by":format!("main (mailbox_decide #{m}, handed to {id})")})
            } else {
                continue;
            };
            out.push(Set(old.clone(), o["id"].clone(), delta.clone()));
            *o = merge(o.take(), delta)
        }
    }
    out.push(Note(old.clone(), json!({"waits":waits}), None));
    e["waits"] = json!(waits);
    let note = if moved.is_empty() {
        String::new()
    } else {
        format!(
            "；主線在這件事上欠的（{} 項）跟著交過去，主線不用再回報",
            moved.len()
        )
    };
    out.push(Ledger(json!({"lane":"router","thread":e["thread"],"event":old,"kind":"action","text":format!("主線回了信箱 #{m} 的決定（{}）：交給 {id} 照決定做完{note}。",words(d)),"refs":{"mail_id":m,"decision":d["decision"],"to_event":id,"moved":moved}})));
}
pub fn checked(req: &Value, result: &Value) -> Effect {
    let ok = yes(result) && !yes(&result["isError"]);
    let m = num(&req["args"]["id"]);
    let msg = if ok {
        "好了".into()
    } else {
        format!(
            "沒有勾掉：{}",
            result["text"]
                .as_str()
                .unwrap_or("the agent-inbox daemon did not answer")
        )
    };
    Ledger(
        json!({"lane":"router","thread":req["thread"],"event":req["event"],"kind":"action","text":format!("勾掉信箱 #{m}（分身放的件，主線已決定）：{msg}"),"refs":{"mail":m,"check_off":if ok{"ok"}else{"failed"}}}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Lanes(bool);
    impl Owners for Lanes {
        fn lane(&self, _: &str) -> Option<Value> {
            Some(
                json!({"id":"old","kind":"reflex","runs":2,"thread":"t","session_id":"sid","status":if self.0{"closed"}else{"running"}}),
            )
        }
        fn thread_lane(&self, t: &str) -> Option<Value> {
            self.lane(t)
        }
        fn new_reflex(&mut self, t: &str) -> Value {
            json!({"thread":t,"id":"fresh"})
        }
        fn mail_lane(&mut self) -> Value {
            unreachable!()
        }
        fn summary(&self, _: &str) -> Option<String> {
            Some("prior".into())
        }
        fn busy(&self, _: &str) -> bool {
            true
        }
    }
    fn ev(n: i64) -> Value {
        event(
            &json!({"id":n,"from":"eva","decision":"changed","note":"先只重啟一個 replica","lane":"old","thread":"t","card":{"decide":"選哪個"}}),
        )
    }
    #[test]
    fn three_decisions_busy_separate_run_and_duplicate() {
        let mut es = vec![
            json!({"id":"common","waits":(8811..=8813).map(|m|json!({"mail_id":m,"item":"card"})).collect::<Rows>(),"obligations":[{"kind":"main","state":"open","id":"o"}]}),
        ];
        let mut out = vec![];
        for m in 8811..=8813 {
            let r = route(
                ev(m),
                &mut es,
                &mut Lanes(false),
                &Clock::default(),
                0,
                100,
                &mut out,
            );
            assert_eq!(r["target"], "lane");
            assert_eq!(
                es[0]["obligations"][0]["state"],
                if m < 8813 { "open" } else { "met" }
            );
            assert_eq!(
                es.last().unwrap()["obligations"].as_array().unwrap().len(),
                1
            );
        }
        let r = route(
            ev(8812),
            &mut es,
            &mut Lanes(false),
            &Clock::default(),
            0,
            100,
            &mut out,
        );
        assert_eq!(r["rule"], "mail-decision-repeat");
        let mut ids = vec![];
        for effect in out {
            if let Enqueue(q) = effect {
                assert!(s(&q["ev"]["synthetic"]).contains("主線附註：先只重啟一個 replica"));
                ids.push(num(&q["ev"]["mail_id"]))
            }
        }
        assert_eq!(ids, [8811, 8812, 8813])
    }
    #[test]
    fn closed_reflex_and_waiver() {
        let mut out = vec![];
        let mut e = ev(8);
        assert_eq!(e["id"], "mail-decision-8");
        assert_eq!(e["meta"]["mail_id"], "8");
        assert_eq!(e["source"], "mail");
        assert_eq!(e["notif"]["params"]["content"], e["text"]);
        e["note"] = json!("不攔，就不用回信。");
        let r = route(
            e,
            &mut vec![],
            &mut Lanes(true),
            &Clock::default(),
            0,
            100,
            &mut out,
        );
        assert_eq!(r["lane"], "fresh");
        assert!(matches!(&out[0],MeetAnswer(x) if x["mail_id"]==8&&x["from"]=="eva"));
        assert!(matches!(out.last(),Some(Enqueue(q)) if q["summary"]=="prior"));
        assert!(!waived(&json!({"recommend":"不用回"}), false, &ev(9)));
        assert!(!waived(&json!({"facts":"不用回"}), false, &Value::Null));
    }
    #[test]
    fn due_is_only_information() {
        let mut out = vec![];
        assert_eq!(
            due(&json!({"mail_id":17,"overdue":true,"text":"one"}), &mut out)["target"],
            "ledger"
        );
        assert!(
            matches!(&out[..],[Inbound(_,r),Ledger(l)] if r["owner"]=="router"&&l["kind"]=="fyi")
        );
        assert_eq!(
            cards::waiting(&json!([{"id":17,"card":{"deadline":iso(1)}}]), 100)[0]["overdue"],
            true
        )
    }
}
