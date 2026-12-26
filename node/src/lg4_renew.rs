//! A77. The command owner supplies authorization, the live main and the journal.
use super::*;
use std::{fs, path::Path};
pub trait Main {
    fn session(&self) -> Option<(i32, String)>;
    fn save(&mut self, snapshot: &Value);
    fn write(&mut self, e: Effect);
    fn brief(&self, generation: i64) -> String;
    fn enqueue_carry(&mut self, event: &str, target: &str, notification: Value) -> String;
    fn end(&mut self, reason: &str);
    fn tools_changed(&mut self);
    fn alive(&self, pid: i32) -> bool {
        pid > 0
            && (unsafe { libc::kill(pid, 0) } == 0
                || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM))
    }
    fn retire(&self, pid: i32) {
        if pid <= 0 {
            return;
        }
        let start = tokio::time::Instant::now();
        tokio::spawn(async move {
            tokio::time::sleep_until(start + Duration::from_millis(500)).await;
            unsafe {
                libc::kill(pid, libc::SIGTERM);
            }
            tokio::time::sleep_until(start + Duration::from_secs(15)).await;
            unsafe {
                if libc::kill(pid, 0) == 0 {
                    libc::kill(pid, libc::SIGKILL);
                }
            }
        });
    }
}
fn base36(mut x: i64) -> String {
    let mut digits = VecDeque::new();
    loop {
        digits.push_front(char::from_digit((x % 36) as u32, 36).unwrap());
        x /= 36;
        if x == 0 {
            break;
        }
    }
    digits.into_iter().collect()
}
pub fn command(
    text: &str,
    who: &str,
    tg: bool,
    state: &mut Value,
    dir: &Path,
    main: &mut impl Main,
    now: i64,
) -> String {
    if text.split_whitespace().nth(1) != Some("renew") {
        return "用法：/main renew（把主線換成新的 session，交接焦點卡與帳本）".into();
    }
    if !tg || !yes(state) {
        return "這個 daemon 不管主線。".into();
    }
    let Some((pid, old)) = main.session().filter(|(pid, _)| main.alive(*pid)) else {
        return "目前沒有登記中、活著的主線可以交接。".into();
    };
    if yes(&state["renew"]) {
        return "主線交接已經在進行中。".into();
    }
    let sid = uuid();
    let generation = state["main_gen"].as_i64().unwrap_or(1) + 1;
    state["main_gen"] = json!(generation);
    state["renew"] =
        json!({"new_sid":sid,"old_sid":old,"old_pid":pid,"at":iso(now),"by":who,"old_tokens":0});
    main.save(state);
    let run = dir.join("run");
    if let Err(e) =
        fs::create_dir_all(&run).and_then(|_| fs::write(run.join("renew"), format!("{sid}\n")))
    {
        state.as_object_mut().unwrap().remove("renew");
        main.save(state);
        return format!("交接失敗：寫不了交接標記（{e}）。");
    }
    let data = json!({"from":old,"to":sid,"by":who});
    main.write(Run(merge(
        data.clone(),
        json!({"lane":"main","kind":"main_handover_start"}),
    )));
    main.write(Logos("lane.main_renew", data));
    let id = format!("renew-{}", base36(now));
    let notif = json!({"method":"notifications/claude/channel","params":{"content":main.brief(generation),"meta":{"chat_id":"lanes","user":"lanes","user_id":"lanes","via":"lanes","kind":"handover","no_reply":"true"}}});
    main.write(Open(id.clone(),json!({"class":"joey","owner":"main","from":who,"text":format!("/main renew → {sid}"),"obligations":[{"kind":"main","level":"handed","owner":"main","handoff":id}]})));
    let item = main.enqueue_carry(&id, &sid, notif);
    main.write(Set(id, json!({"kind":"main"}), json!({"item":item})));
    let from = take(&old, 8);
    main.write(Ledger(json!({"lane":"router","kind":"action","text":format!("main handover：主線交接給新 session {}（第 {generation} 代，上一代 {from}），交接內容排給新的主線",take(&sid,8)),"refs":{"from":old,"to":sid,"gen":generation}})));
    main.end("replaced");
    main.retire(pid);
    format!("主線換新中：舊 session {from} 會結束，新的主線接手時會先收到交接內容（焦點卡、答應過的事、待處理的交辦、開著的車道、最近 24 小時的活動清單）。")
}
pub fn changed(
    pid: Option<i32>,
    role: &str,
    refused: &mut HashSet<i32>,
    state: &mut Value,
    dir: &Path,
    main: &mut impl Main,
) {
    if let Some(p) = pid.filter(|p| *p != 0) {
        refused.remove(&p);
        if yes(&state["renew"]) {
            state.as_object_mut().unwrap().remove("renew");
            main.save(state);
            let _ = fs::remove_file(dir.join("run/renew"));
        }
    }
    main.tools_changed();
    main.write(Logos("lane.main_gen", json!({"pid":pid,"role":role})))
}
pub fn brief(
    agent: &str,
    generation: i64,
    dir: &Path,
    events: &[Value],
    lanes: &[Value],
    busy: &HashSet<String>,
    activity: &str,
    preview: impl Fn(&str, usize, &str) -> String,
) -> String {
    let mut promises = vec![];
    let mut pend = vec![];
    let mut replies = vec![];
    for e in events {
        for p in arr(&e["promised"]) {
            promises.push(format!(
                "- {}",
                take(p.as_str().unwrap_or(s(&p["text"])), 240)
            ))
        }
        if e["state"] != "open" {
            continue;
        }
        for o in arr(&e["obligations"])
            .iter()
            .filter(|o| o["owner"] == "main" && o["state"] == "open")
        {
            if o["kind"] == "main" && !yes(&o["into"]) {
                let hid = o["handoff"].as_str().unwrap_or(s(&o["id"]));
                pend.push(format!(
                    "- {}〔{hid}〕{}",
                    if yes(&o["told"]) {
                        "（已直接告訴 Joey）"
                    } else {
                        ""
                    },
                    preview(o["what"].as_str().unwrap_or(s(&e["text"])), 240, hid)
                ))
            }
            let commitment = o["level"] == "commitment";
            if o["kind"] == "peer" || commitment {
                let mut x = format!(
                    "- {} {}：「{}」",
                    if commitment { "答應" } else { "待回覆" },
                    s(&o["to"]),
                    take(&string(&o["what"]), 120)
                );
                if yes(&o["due_at"]) {
                    x += &format!(
                        "（{} {}）",
                        if commitment { "期限" } else { "提醒時間" },
                        iso(num(&o["due_at"]) + 28800000)[..16].replace('T', " ")
                    )
                }
                replies.push(x)
            }
        }
    }
    let open = lanes
        .iter()
        .filter(|l| l["status"] != "closed")
        .map(|l| {
            format!(
                "- {}（{}）{} {}",
                prompt::label(l),
                s(&l["id"]),
                cards::title(l),
                if busy.contains(s(&l["id"])) {
                    "執行中"
                } else {
                    "閒置"
                }
            )
        })
        .collect::<Vec<_>>();
    let section = |rows: &[String], n, empty: &str| {
        if rows.is_empty() {
            empty.into()
        } else {
            rows[rows.len().saturating_sub(n)..].join("\n")
        }
    };
    let mut lines=vec![format!("〔系統通知｜主線交接〕你是 {agent} 的主線（第 {generation} 代）。Joey 要求把主線換成新的 session，你就是新的主線；上一代 session 已經結束，它的對話不在你的 context 裡。"),
        "下面是交接內容，全部來自磁碟上的焦點卡與帳本。要細節用 ledger_query。先把焦點卡讀過，接著做手上的事；不用回覆這則通知。".into(),
        String::new(),"## 焦點卡（上一代主線寫的）".into(),prompt::focus(dir),String::new(),"## 答應過別人的事".into(),section(&promises,12,"（帳本裡沒有）")];
    if !replies.is_empty() {
        lines.extend([
            String::new(),
            "## 主線待回覆與承諾".into(),
            replies.join("\n"),
        ])
    }
    lines.extend([
        String::new(),
        "## 交給主線、還要你處理的事".into(),
        section(&pend, 8, "（沒有）"),
        String::new(),
        "## 開著的車道".into(),
        section(&open, open.len(), "（沒有）"),
        String::new(),
        "## 最近 24 小時的活動清單".into(),
        activity.into(),
    ]);
    lines.join("\n")
}
#[cfg(test)]
mod tests {
    use super::*;
    #[derive(Default)]
    struct Mock {
        writes: Effects,
        target: String,
    }
    impl Main for Mock {
        fn alive(&self, _: i32) -> bool {
            true
        }
        fn retire(&self, _: i32) {}
        fn session(&self) -> Option<(i32, String)> {
            Some((99, "deadbeef-1".into()))
        }
        fn save(&mut self, _: &Value) {
            self.write(Save)
        }
        fn write(&mut self, e: Effect) {
            self.writes.push(e)
        }
        fn brief(&self, _: i64) -> String {
            "brief".into()
        }
        fn enqueue_carry(&mut self, _: &str, target: &str, _: Value) -> String {
            self.target = target.into();
            "item".into()
        }
        fn end(&mut self, reason: &str) {
            assert_eq!(reason, "replaced")
        }
        fn tools_changed(&mut self) {}
    }
    #[test]
    fn carry_for_new_session() {
        let mut mock = Mock::default();
        let mut state = json!({});
        let dir = std::env::temp_dir().join(uuid());
        command(
            "/main renew",
            "joey",
            true,
            &mut state,
            &dir,
            &mut mock,
            3600,
        );
        assert_eq!(state["main_gen"], 2);
        assert_eq!(mock.target, state["renew"]["new_sid"]);
        assert_ne!(mock.target, "deadbeef-1");
        assert_eq!(
            fs::read_to_string(dir.join("run/renew")).unwrap(),
            format!("{}\n", mock.target)
        );
        assert!(matches!(mock.writes.last(),Some(Ledger(v)) if v["refs"]["to"]==mock.target));
        changed(
            Some(101),
            "tg",
            &mut HashSet::new(),
            &mut state,
            &dir,
            &mut mock,
        );
        assert!(!dir.join("run/renew").exists());
        fs::remove_dir_all(&dir).unwrap();
        fs::write(&dir, "").unwrap();
        assert!(
            command("/main renew", "x", true, &mut state, &dir, &mut mock, 3601)
                .starts_with("交接失敗")
        );
        assert_eq!(state["main_gen"], 3);
        assert!(state.get("renew").is_none());
        fs::remove_file(dir).unwrap()
    }
    #[test]
    fn pending_unabsorbed() {
        let obs=[("peer","a",false),("peer","b",false),("main","one",false),("main","two",true)].map(|(kind,to,into)|json!({"kind":kind,"handoff":to,"to":to,"owner":"main","state":"open","told":true,"into":into}));
        let b = brief(
            "x",
            2,
            &std::env::temp_dir().join(uuid()),
            &[json!({"state":"open","obligations":obs})],
            &[],
            &HashSet::new(),
            "",
            |t, n, _| take(t, n),
        );
        assert!(
            b.contains("待回覆 a")
                && b.contains("待回覆 b")
                && b.contains("（已直接告訴 Joey）〔one〕")
                && !b.contains("two")
        )
    }
}
