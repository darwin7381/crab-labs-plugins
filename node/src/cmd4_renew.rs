//! A65. A carry belongs to exactly one main session, across keeper restart.
use super::{
    events::{handoff, promise, Scan},
    label,
    text::*,
    Absent, Live,
};
use crate::onsen::{iso, uuid};
use serde_json::{json, Value};
use std::fs;

const NO_FOCUS: &str = "（主線還沒有寫焦點卡。）";
const MAIN_USAGE: &str = "用法：/main renew（把主線換成新的 session，交接焦點卡與帳本）";

pub trait Main {
    fn main_session(&self) -> Option<(String, i32)> {
        None
    }
    fn enqueue(&self, kind: &str, notification: Value, options: Value) -> String;
    fn set_main_item(&self, _event: &str, _item: &str) {}
    fn mark_end(&self, _reason: &str) {}
    fn remove_refusal(&self, _pid: i32) {}
    fn mapped_sessions(&self) -> Vec<String> {
        vec![]
    }
    fn tools_changed(&self, _session: &str) {}
    fn signal(&self, pid: i32, signal: i32) -> std::io::Result<()> {
        send_signal(pid, signal)
    }
}
impl Main for Absent {
    fn enqueue(&self, _: &str, _: Value, _: Value) -> String {
        String::new()
    }
}

pub(super) fn send_signal(pid: i32, signal: i32) -> std::io::Result<()> {
    if pid <= 0 {
        return Err(std::io::ErrorKind::InvalidInput.into());
    }
    // SAFETY: positive process ID and a POSIX signal, with no memory involved.
    if unsafe { libc::kill(pid, signal) } == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

pub(super) struct Signal {
    pub at: i64,
    pid: i32,
    sig: i32,
}

fn base36(mut ms: i64) -> String {
    let mut rev = vec![];
    loop {
        rev.push(char::from_digit(ms.rem_euclid(36) as u32, 36).unwrap());
        ms /= 36;
        if ms == 0 {
            break;
        }
    }
    rev.into_iter().rev().collect()
}
fn tail(lines: Vec<String>, n: usize, empty: &str) -> String {
    if lines.is_empty() {
        return empty.into();
    }
    lines[lines.len().saturating_sub(n)..].join("\n")
}
pub fn for_generation(item: &Value, session_id: &str) -> bool {
    !truth(&item["target"]) || item["target"] == session_id
}

impl Live<'_> {
    pub fn handover_brief(&self, gen: u64) -> String {
        let commitments = self
            .host
            .events(Scan::Promises)
            .iter()
            .flat_map(|e| {
                rows(&e["promised"])
                    .iter()
                    .map(|v| format!("- {}", head(promise(v, e).0, 240)))
            })
            .collect();
        let mut pending = vec![];
        let mut replies = vec![];
        let sim = Zone::new("Asia/Taipei");
        for e in self.host.events(Scan::Pending).iter().filter(|e| e["state"] == "open") {
            for o in rows(&e["obligations"])
                .iter()
                .filter(|o| o["owner"] == "main" && o["state"] == "open")
            {
                if o["kind"] == "main" && !truth(&o["into"]) {
                    let told = if truth(&o["told"]) { "（已直接告訴 Joey）" } else { "" };
                    pending.push(format!(
                        "- {told}〔{}〕{}",
                        or(&o["handoff"], &string(&o["id"])),
                        handoff(o, &e["text"], 240)
                    ));
                }
                let commitment = o["level"] == "commitment";
                if o["kind"] == "peer" || commitment {
                    let (what, when) = if commitment {
                        ("答應", "期限")
                    } else {
                        ("待回覆", "提醒時間")
                    };
                    let due = if truth(&o["due_at"]) {
                        format!("（{when} {}）", sim.local(num(&o["due_at"]) as i64))
                    } else {
                        String::new()
                    };
                    replies.push(format!(
                        "- {what} {}：「{}」{due}",
                        or(&o["to"], "undefined"),
                        head(&or(&o["what"], ""), 120)
                    ));
                }
            }
        }
        let lanes = self
            .open_lanes()
            .iter()
            .map(|l| {
                let id = string(&l["id"]);
                let title = if truth(&l["title"]) {
                    format!("「{}」", string(&l["title"]))
                } else {
                    String::new()
                };
                let busy = if self.host.running(&id).is_some() {
                    "執行中"
                } else {
                    "閒置"
                };
                format!("- {}（{id}）{title} {busy}", label(l))
            })
            .collect();
        let focus = fs::read_to_string(self.commands.root.join("focus.md")).unwrap_or_default();
        let focus = trim(&focus);
        let focus = if focus.is_empty() { NO_FOCUS } else { focus };
        let mut lines=vec![
            format!("〔系統通知｜主線交接〕你是 {} 的主線（第 {gen} 代）。Joey 要求把主線換成新的 session，你就是新的主線；上一代 session 已經結束，它的對話不在你的 context 裡。",self.commands.agent),
            "下面是交接內容，全部來自磁碟上的焦點卡與帳本。要細節用 ledger_query。先把焦點卡讀過，接著做手上的事；不用回覆這則通知。".into(),
            "".into(),"## 焦點卡（上一代主線寫的）".into(),focus.into(),
            "".into(),"## 答應過別人的事".into(),tail(commitments,12,"（帳本裡沒有）")
        ];
        if !replies.is_empty() {
            lines.extend(["".into(), "## 主線待回覆與承諾".into(), replies.join("\n")]);
        }
        lines.extend([
            "".into(),
            "## 交給主線、還要你處理的事".into(),
            tail(pending, 8, "（沒有）"),
            "".into(),
            "## 開著的車道".into(),
            tail(lanes, usize::MAX, "（沒有）"),
            "".into(),
            "## 最近 24 小時的活動清單".into(),
            self.activity_list(),
        ]);
        lines.join("\n")
    }

    pub fn main_command(&mut self, text: &str, who: &str) -> String {
        if super::words(text).nth(1) != Some("renew") {
            return MAIN_USAGE.into();
        }
        if !self.state.is_object() {
            return "這個 daemon 不管主線。".into();
        }
        let main = self.host.main();
        let alive = |pid: i32| {
            pid > 0
                && main
                    .signal(pid, 0)
                    .err()
                    .is_none_or(|err| err.raw_os_error() == Some(libc::EPERM))
        };
        let Some((old, pid)) = main.main_session().filter(|(_, pid)| alive(*pid)) else {
            return "目前沒有登記中、活著的主線可以交接。".into();
        };
        if truth(&self.state["renew"]) {
            return "主線交接已經在進行中。".into();
        }
        let new = uuid();
        let gen = self.state["main_gen"].as_u64().unwrap_or(1) + 1;
        self.state["main_gen"] = json!(gen);
        self.state["renew"] =
            json!({"new_sid":new,"old_sid":old,"old_pid":pid,"at":iso(self.host.now()),"by":who,"old_tokens":0});
        self.save();
        let dir = self.commands.root.join("run");
        if let Err(e) = fs::create_dir_all(&dir).and_then(|_| fs::write(dir.join("renew"), format!("{new}\n"))) {
            self.state.as_object_mut().unwrap().remove("renew");
            self.save();
            return format!("交接失敗：寫不了交接標記（{e}）。");
        }
        self.host.append(
            "lanes.jsonl",
            json!({"lane":"main","kind":"main_handover_start","from":old,"to":new,"by":who}),
        );
        self.telemetry("lane.main_renew", json!({"from":old,"to":new,"by":who}));
        let event = format!("renew-{}", base36(self.host.now()));
        let notif = json!({"method":"notifications/claude/channel","params":{"content":self.handover_brief(gen),
            "meta":{"chat_id":"lanes","user":"lanes","user_id":"lanes","via":"lanes","kind":"handover","no_reply":"true"}}});
        self.host.open_event(
            &event,
            json!({"class":"joey","owner":"main","from":who,"text":format!("/main renew → {new}"),
            "obligations":[{"kind":"main","level":"handed","owner":"main","handoff":event}]}),
        );
        let item = main.enqueue("carry", notif, json!({"via":"tg","event":event,"target":new}));
        main.set_main_item(&event, &item);
        self.ledger(json!({"lane":"router","kind":"action",
            "text":format!("main handover：主線交接給新 session {}（第 {gen} 代，上一代 {}），交接內容排給新的主線",head(&new,8),head(&old,8)),
            "refs":{"from":old,"to":new,"gen":gen}}));
        main.mark_end("replaced");
        let now = self.host.now();
        for (delay, sig) in [(500, libc::SIGTERM), (15000, libc::SIGKILL)] {
            self.commands.signals.push(Signal {
                at: now + delay,
                pid,
                sig,
            });
        }
        format!("主線換新中：舊 session {} 會結束，新的主線接手時會先收到交接內容（焦點卡、答應過的事、待處理的交辦、開著的車道、最近 24 小時的活動清單）。",head(&old,8))
    }

    pub(super) fn signal_due(&mut self) {
        let main = self.host.main();
        let now = self.host.now();
        self.commands.signals.retain(|s| {
            if now < s.at {
                return true;
            }
            if s.sig != libc::SIGKILL || main.signal(s.pid, 0).is_ok() {
                let _ = main.signal(s.pid, s.sig);
            }
            false
        })
    }

    pub fn expected_sessions(&self) -> Vec<String> {
        let expected = fs::read_to_string(self.commands.root.join("main-expected")).unwrap_or_default();
        [trim(&expected).to_owned(), or(&self.state["renew"]["new_sid"], "")]
            .into_iter()
            .filter(|s| !s.is_empty())
            .collect()
    }
    pub fn expect(&self, id: &str) {
        let _ = fs::write(self.commands.root.join("main-expected"), id);
    }
    pub fn generation_changed(&mut self, pid: Option<i32>) {
        let main = self.host.main();
        if let Some(pid) = pid.filter(|p| *p != 0) {
            main.remove_refusal(pid);
            if truth(&self.state["renew"]) {
                self.state.as_object_mut().unwrap().remove("renew");
                self.save();
                let _ = fs::remove_file(self.commands.root.join("run/renew"));
            }
        }
        for sid in main.mapped_sessions() {
            main.tools_changed(&sid);
        }
        self.telemetry("lane.main_gen", json!({"pid":pid,"role":"tg"}));
    }
}
