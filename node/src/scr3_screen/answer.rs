//! A56–57. A successful key press is a ruling even if the screen never changes.
use super::{
    asks::*,
    officer::*,
    press::{press_keys, Press},
    *,
};
use crate::onsen::Member;
use std::{fs::OpenOptions, io::Write};

fn collapse(s: &str) -> String {
    let mut space = false;
    s.chars()
        .filter_map(|c| {
            let old = space;
            space = c.is_whitespace();
            if !space {
                Some(c)
            } else {
                (!old).then_some(' ')
            }
        })
        .collect()
}
fn ruling(a: &Value, choice: &str, result: &str, after: &str) -> (String, String) {
    let (label, host, reason) = (
        string(&a["label"]),
        string(&a["host"]),
        string(&a["reason"]),
    );
    let d = &a["decision"];
    let what = collapse(d["what"].as_str().unwrap_or(reason));
    let title = slice(&format!("裁決：{label}｜{what}"), 50);
    let opts = array(&a["options"])
        .iter()
        .map(|o| {
            let mut s = format!("- {}", string(&o["button"]));
            if truthy(&o["means"]) {
                s += &format!("：{}", string(&o["means"]))
            }
            if !truthy(&o["keys"]) {
                s += "（要打字，沒給按鈕）"
            }
            s
        })
        .collect::<Vec<_>>()
        .join("\n");
    let body=[
        format!("Joey 在 {label}（{host}）的畫面上選了「{choice}」，{result}。由你決定要不要寫進 rulings.md。"),
        format!("\n畫面（判斷時）：\n{}",string(&a["screen_tail"])),
        format!("\n選項：\n{opts}"),
        if truthy(d){format!("\n值班員的判斷：{}\n為什麼現在跳：{}\n沒人答會怎樣：{}\n適用的規矩：{}\n建議：{}（{}）",string(&d["what"]),string(&d["why_now"]),string(&d["if_nobody_answers"]),d["covered_by"].as_str().unwrap_or("（沒有）"),string(&d["choose"]),string(&d["reason"]))}
        else{format!("\n值班員沒判斷（{reason}），Joey 看原畫面選的。")},
        if after.is_empty(){String::new()}else{format!("\n按完的畫面：\n{after}")},
        format!("\n紀錄：{host}:~/.claude/duty-officer/ask/{}.json",string(&a["id"])),
    ].join("\n");
    (title, slice(&body, 3400))
}
pub struct Mail {
    pub member: Option<Arc<Member>>,
    pub fallback: Option<Arc<Member>>,
    pub base: String,
    pub to: String,
}
impl Mail {
    pub async fn send(&self, title: &str, body: &str, to: Option<&str>) -> String {
        // In fleet mode /api/onsen/mail is on FLEET_CORE_BASE, one of credentialFor's
        // bench targets. A configured reader failing to read is not a fallback.
        let member = if self.base.is_empty() {
            self.fallback.as_ref()
        } else {
            self.member.as_ref().or(self.fallback.as_ref())
        };
        let Some(credential) = member.and_then(|m| m.credential()) else {
            return "no duty-officer credential on this machine".into();
        };
        if self.base.is_empty() {
            return "BTCC_API_BASE is not configured on this machine".into();
        }
        let url = format!("{}/api/onsen/mail/send", self.base.trim_end_matches('/'));
        let to = to.filter(|s| !s.is_empty()).unwrap_or(self.to.trim());
        let response = reqwest::Client::new()
            .post(url)
            .timeout(Duration::from_secs(10))
            .bearer_auth(credential)
            .header("User-Agent", "duty-officer")
            .json(&json!({"to":to,"title":title,"body":body,"no_reply":true}))
            .send()
            .await;
        match response {
            Err(e) => format!("failed: {}", slice(&e.without_url().to_string(), 120)),
            Ok(r) => {
                let status = r.status().as_u16();
                let j = r.json::<Value>().await.unwrap_or(Value::Null);
                if (200..300).contains(&status) && truthy(&j["id"]) {
                    format!(
                        "#{}",
                        j["id"]
                            .as_str()
                            .map(str::to_owned)
                            .unwrap_or_else(|| j["id"].to_string())
                    )
                } else {
                    format!("HTTP {status} {}", slice(string(&j["detail"]), 120))
                }
            }
        }
    }
}
#[derive(Debug)]
pub struct Answer {
    pub result: String,
    pub applied: bool,
}
impl Answer {
    fn new(result: impl Into<String>, applied: bool) -> Self {
        Self {
            result: result.into(),
            applied,
        }
    }
}
impl Officer {
    pub async fn mail_ruling(&self, a: &Value, choice: &str, result: &str, after: &str) {
        let (title, body) = ruling(
            a,
            choice,
            result,
            &if after.is_empty() {
                String::new()
            } else {
                self.io.redact(after)
            },
        );
        let cfg = self.io.config();
        let (sent, to) = if a["test"] == true {
            (
                slice(&format!("（測試）{title}"), 50),
                cfg["test_rulings_to"].as_str(),
            )
        } else {
            (title.clone(), None)
        };
        let r = self.io.mail(&sent, &body, to).await;
        self.event(
            &target(a),
            "ruling_mailed",
            json!({"ask":a["id"],"result":r}),
        );
        if !r
            .strip_prefix('#')
            .is_some_and(|s| s.starts_with(|c: char| c.is_ascii_digit()))
        {
            if let Ok(mut file) = OpenOptions::new()
                .append(true)
                .create(true)
                .open(self.dir.join("rulings-unsent.jsonl"))
            {
                let line = json!({"time":iso(self.now()),"title":title,"body":body});
                let _ = file.write_all(format!("{line}\n").as_bytes());
            }
        }
    }
    fn applied(&self, a: &Value, v: Value) {
        if let (Some(acts), Some(r)) = (self.io.actions(), reference(a)) {
            acts.applied(r, v)
        }
    }
    fn settled(&self, a: &Value) -> Option<Answer> {
        let c = &a["closed"];
        if !truthy(c) {
            return None;
        }
        let oid = string(&c["option_id"]);
        if c["how"] == "answered" && !oid.is_empty() {
            let mut fields = json!({"option_id":oid});
            if truthy(&c["member"]) {
                fields["resolved_by"] = c["member"].clone()
            }
            self.applied(a, fields);
            return Some(Answer::new(
                format!(
                    "answered in {} before ({oid})",
                    c["via"].as_str().unwrap_or("telegram")
                ),
                true,
            ));
        }
        self.cancel(
            a,
            if c["how"] == "answered" {
                "已經在 Telegram 處理過了"
            } else {
                "畫面已經離開這個選單，沒有按"
            },
        );
        Some(Answer::new("gone", false))
    }
    pub async fn on_onsen(
        self: &Arc<Self>,
        action: &str,
        option: &str,
        version: i64,
        by: Work<'_, Option<String>>,
    ) -> Result<Option<Answer>> {
        let Some(a) = self.ask_of_action(action) else {
            return Ok(None);
        };
        let id = string(&a["id"]);
        let a = self
            .update(id, |v| {
                if version > v["action_version"].as_i64().unwrap_or(0) {
                    v["action_version"] = json!(version)
                }
            })
            .unwrap();
        if truthy(&a["action_closed"]) && !truthy(&a["closed"]) {
            self.cancel(&a, "常駐程式重開過，這個選單已經重新判斷，沒有按");
            return Ok(Some(Answer::new("gone", false)));
        }
        if let Some(done) = self.settled(&a) {
            return Ok(Some(done));
        }
        let opts = array(&a["options"]);
        let shared = truthy(&a["action_shared"]);
        let idx = if shared {
            opts.iter()
                .position(|o| truthy(&o["keys"]) && permission(o) == Some(option))
        } else {
            option_index(option)
        };
        let Some((idx, opt)) = idx
            .and_then(|i| opts.get(i).map(|o| (i, o)))
            .filter(|(_, o)| truthy(&o["keys"]))
        else {
            self.cancel(&a, &format!("選項 {option} 沒有對應的按鍵，沒有按"));
            return Ok(Some(Answer::new("no such option", false)));
        };
        let t = target(&a);
        let mut busy = self.lock(&t.tmux);
        for _ in 0..80 {
            if busy.is_some() {
                break;
            }
            self.io.sleep(250).await;
            busy = self.lock(&t.tmux)
        }
        let current = self.load(id).unwrap();
        if let Some(done) = self.settled(&current) {
            return Ok(Some(done));
        }
        let Some(_guard) = busy else {
            self.cancel(&current, "值班員正在處理這個畫面，沒有按");
            return Ok(Some(Answer::new("busy", false)));
        };
        let keys: Vec<String> = array(&opt["keys"])
            .iter()
            .map(|s| string(s).into())
            .collect();
        let (hash, screen) = (string(&a["hash"]), a["screen_hash"].as_str());
        let press = press_keys(self.io.as_ref(), &t.tmux, hash, &keys, false, true, screen).await?;
        let who = by
            .await
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Onsen".into());
        let member = (who != "Onsen").then_some(&who);
        let choice = string(&opt["button"]);
        let oid = if shared {
            permission(opt).map(str::to_owned)
        } else {
            Some((idx + 1).to_string())
        };
        let mut closed =
            json!({"at":iso(self.now()),"by":who,"choice":choice,"member":member,"via":"onsen"});
        if let Some(ref oid) = oid {
            closed["option_id"] = json!(oid)
        }
        let mut detail = json!({"ask":id,"by":who,"choice":choice,"via":"onsen"});
        match press {
            Press::Off => {
                self.event(&t, "joey_tap_off", detail);
                self.cancel(&current, "值班員已經關掉，沒有按");
                Ok(Some(Answer::new("值班員已經關掉，沒有按。", false)))
            }
            Press::Changed(now) => {
                let result = "畫面已經變了，沒有按";
                detail["now_tail"] = json!(now.map(|l| l.lines));
                self.event(&t, "joey_tap_stale", detail);
                closed["how"] = json!("gone");
                closed["result"] = json!(result);
                self.update(id, |a| a["closed"] = closed);
                self.cancel(&current, result);
                Ok(Some(Answer::new(result, false)))
            }
            Press::Attended => unreachable!("human answer skips attendance"),
            Press::Sent {
                after,
                at,
                retried,
                waited_ms,
                ..
            } => {
                let resolved = after.as_ref().is_some_and(|x| x.moved(hash, screen));
                let result = match (&after, resolved, retried) {
                    (None, ..) => "按了，之後看不到畫面（可能重開了）".into(),
                    (_, true, true) => "按了（第一下畫面沒變，又按了一次），畫面已經往下走".into(),
                    (_, true, false) => "按了，畫面已經往下走".into(),
                    (_, false, true) => format!(
                        "按了兩次，前後等了 {} 秒畫面都沒變",
                        (waited_ms + 500) / 1000
                    ),
                    _ => "按了，但畫面沒變".into(),
                };
                detail["keys"] = json!(keys);
                detail["resolved"] = json!(resolved);
                detail["after_tail"] = json!(after.as_ref().map(|x| &x.lines));
                detail["after_state"] = json!(after.as_ref().map(|x| &x.state));
                self.event(&t, "joey_answered", detail);
                closed["how"] = json!("answered");
                closed["result"] = json!(result);
                let a = self.update(id, |a| a["closed"] = closed).unwrap();
                let mut tail = String::new();
                if let Some(x) = after {
                    tail = x.lines[x.lines.len().saturating_sub(8)..].join("\n");
                    let now = self.now();
                    self.mem.lock().unwrap().states.insert(
                        t.tmux,
                        State::new(&x, now, (!resolved).then(|| Record::new("joey", now))),
                    );
                }
                if a["no_ruling"] != true {
                    let (me, ask, choice, res) =
                        (self.clone(), a.clone(), choice.to_owned(), result.clone());
                    tokio::spawn(async move { me.mail_ruling(&ask, &choice, &res, &tail).await });
                }
                if let Some(ref oid) = oid {
                    let mut data = json!({"at":iso(at)});
                    if shared {
                        data["option_id"] = json!(oid)
                    }
                    self.applied(&a, data)
                } else {
                    self.cancel(&a, &format!("在畫面上按了「{choice}」"))
                }
                Ok(Some(Answer::new(result, oid.is_some())))
            }
        }
    }
}
