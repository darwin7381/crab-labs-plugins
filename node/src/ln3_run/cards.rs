//! A62–65. A wait is journalled before the choice between immediate and
//! deferred delivery. A card already in main keeps its original handover ID.
use super::*;
use handoff::{deferred, hid, id_of, join, meta, woken};
use notify::{blocked, blocked_line};
const AGAIN:&str="refused: this run carries the main's decision on this matter, and a matter gets one decision (one round trip). You cannot ask again: finish it as decided, or, if it cannot be finished, hand the whole matter back with handoff_main (the card and what this run did go with it automatically). Nothing was put in the mailbox.";
const CRIT: &str = "這一趟處理的是嚴重警報，這一趟開的卡一律當等不起";
const HELD:&str="not handed over: this run still has not opened any mail (mailbox_open), and this hand-over was sent back once already. Open the mails first (mailbox_open on each), then hand over what the main must decide; if mailbox_open fails, call handoff_main again: the failed open counts. Rewording the hand-over does not count.";
pub fn pending(w: &V) -> bool {
    !yes(&w["decided"]) && !yes(&w["checked"])
}
pub fn clip_card(c: &V) -> V {
    let mut out = json!({});
    if let Some(m) = c.as_object() {
        for (k, v) in m {
            if has(v) {
                out[k] = json!(cut(&text(v), 600))
            }
        }
    }
    out
}
pub fn decision_words(d: &V) -> String {
    if d["decision"] == "changed" {
        format!("改成：{}", s(&d["note"]).trim())
    } else {
        mailbox::words(&d["decision"])
    }
}
fn label(l: &V) -> String {
    let name = match s(&l["kind"]) {
        "reflex" => "反射線",
        "worker" => "工作線",
        "fork" => "分身線",
        "curator" => "整理線",
        "synthesis" => "綜合線",
        "mail" => "讀信線",
        _ => "undefined",
    };
    let n = if !l["n"].is_null() {
        text(&l["n"])
    } else {
        s(&l["id"]).rsplit('.').next().unwrap_or("").into()
    };
    format!("{name}#{n}")
}
impl Agent {
    pub fn card_lines(&self, c: &V, deadline: &V) -> String {
        let mut out = vec![];
        for (k, t) in [
            ("decide", "要你決定"),
            ("deadline", "期限"),
            ("facts", "關鍵事實"),
            ("recommend", "建議"),
            ("basis", "根據"),
            ("then", "說好之後"),
        ] {
            let mut x = text(if k == "deadline" && yes(deadline) {
                deadline
            } else {
                &c[k]
            })
            .trim()
            .to_owned();
            if x.is_empty() {
                x = match k {
                    "decide" => "（卡上沒寫）",
                    "recommend" => "（沒有建議）",
                    _ => continue,
                }
                .into()
            }
            if k == "deadline" {
                if let Some(ms) = date(&x).and_then(|ms| timing::wall(self.tz(), ms)) {
                    x = format!(
                        "{}（{}）",
                        iso(ms)[5..16].replace('T', " "),
                        self.conf
                            .lanes_tz_label
                            .as_deref()
                            .filter(|s| !s.is_empty())
                            .unwrap_or("UTC+8")
                    )
                }
            }
            out.push(format!("{t}：{x}"))
        }
        out.join("\n")
    }
}
impl Run<'_> {
    fn critical(&self) -> bool {
        self.event(self.id())["class"] == "critical"
            || self
                .bound
                .iter()
                .any(|v| self.event(&v["id"])["class"] == "critical")
            || list(&self.local("steering", self.lane["id"].clone()))
                .iter()
                .any(|v| {
                    yes(&v["merged"])
                        && v["run"] == self.tok["runId"]
                        && self.event(&v["ev"]["id"])["class"] == "critical"
                })
    }
    fn carry(&self, h: &str, w: &V, bl: &V) -> V {
        let m = w["mail_id"].clone();
        let lane = text(&self.lane["id"]);
        let mut out = format!("〔要你決定｜{h}｜信箱 #{m}〕{}（{lane}）", label(self.lane));
        out += &if w["item"] == "card" {
            format!("在一封要你決定的信上附了決定卡（信 #{m}）")
        } else {
            format!("把一件要你決定的事放進你的信箱：「{}」", text(&w["title"]))
        };
        let why = s(&w["urgent_because"]);
        if w["urgent_by"] == "critical" {
            out += &format!("\n等不起（系統判定：{CRIT}）");
            if !why.is_empty() {
                out += &format!("；{lane} 寫的：{why}")
            }
        } else if !why.is_empty() {
            out += &format!("\n等不起（{lane} 寫的）：{why}")
        }
        out+=&format!("\n{}\n照卡就能決定的：用 mailbox_decide(id={m}, decision=as_recommended｜changed（note 寫改成什麼）｜declined) 回，{lane} 會接著做完並向 Joey 回報，你不用再為這件事回報。\n收不回的動作、要你這段對話才知道的事：你自己做，做完用 mailbox_check({m}) 勾掉，這一件就算結掉。",self.card_lines(&w["card"],&w["deadline"]));
        out = join(&out, &self.joey_words(&self.event(self.id()), 1500));
        out = join(&out, &blocked_line(bl));
        json!({"content":out,"meta":mix(meta(h),json!({"mail_id":text(&m)}))})
    }
    fn blockers(&self) -> V {
        let b = blocked(self.tok);
        if yes(&b) {
            self.local("noteBlocked", self.tok.clone());
        }
        b
    }
    pub async fn card(&mut self, name: &str, a: &V) -> Answer {
        let later = name == "decide_later";
        if yes(&self.tok["decision"]) {
            return Ok(AGAIN.into());
        }
        if !later && self.lane["kind"] != "mail" {
            return Ok("refused: mailbox_card puts a decision card on a colleague's mail; it is the mail lane's. A matter of your own the main must decide goes in its mailbox with decide_later.".into());
        }
        if later {
            let v = self.local(
                "events.request",
                json!([self.id(),name,{"kind":"main","level":"handed"}]),
            );
            if v["ok"] != true {
                return Ok(text(&v["why"]));
            }
        }
        let why = cut(&squash(&text(&a["urgent_because"])), 300).to_owned();
        let crit = self.critical();
        let urgent = crit || !why.is_empty();
        let urgency = if urgent { "urgent" } else { "defer" };
        let mut c = a["card"].clone();
        let read = &self.tok["mailSeen"][num(&a["id"]).to_string()]["read_by"];
        if !later
            && c.is_object()
            && yes(read)
            && !timing::deadline_ms(&c["deadline"], self.now())
                .zip(date(s(read)))
                .is_some_and(|(a, b)| a <= b)
        {
            c["deadline"] = read.clone()
        }
        let mut args = json!({"thread":self.lane["thread"],"card":c});
        if later {
            args["title"] = a["title"].clone();
            args["ref"] = self.id().clone();
            if !a["deadline"].is_null() && a["deadline"] != "" {
                args["deadline"] = a["deadline"].clone()
            }
        } else {
            args["id"] = a["id"].clone();
            if !has(&c["deadline"]) {
                args["default_deadline_h"] = json!(1)
            }
        }
        let r = self
            .mailbox_call(name, &args, &self.lane["id"], &V::Null)
            .await;
        if r.is_null() {
            return Err("the agent-inbox daemon did not answer: nothing was put in the mailbox. Try again, or hand the step to the main with handoff_main.".into());
        }
        if yes(&r["isError"]) {
            return Err(r["text"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| format!("{name}: the mailbox refused it")));
        }
        let answer = s(&r["text"]);
        let m = if !r["mail_id"].is_null() {
            num(&r["mail_id"])
        } else if !later {
            num(&a["id"])
        } else {
            re(r"#(\d+)")
                .first(answer)
                .and_then(|m| m.get(1).parse().ok())
                .unwrap_or(0)
        };
        let title = if later {
            cut(s(&a["title"]).trim(), 120)
        } else {
            ""
        };
        let decide = cut(s(&c["decide"]).trim(), 600);
        let deadline = if yes(&r["deadline"]) {
            r["deadline"].as_str()
        } else {
            c["deadline"].as_str()
        };
        let mut w = json!({"mail_id":m,"item":if later{"lane_item"}else{"card"},"title":title,"decide":decide,"deadline":deadline,"at":self.stamp(),"lane":self.lane["id"],"thread":self.lane["thread"],"cls":self.tok["cls"],"trigger":self.tok["trigger"],"card":clip_card(&c),"urgency":urgency});
        if c["no_reply"] == true {
            w["card"]["no_reply"] = json!(true)
        }
        if !later {
            let from = &self.tok["mailSeen"][m.to_string()]["from"];
            if yes(from) {
                w["from"] = from.clone()
            }
            if r["no_reply"].is_boolean() {
                w["no_reply"] = r["no_reply"].clone()
            }
        }
        if !why.is_empty() {
            w["urgent_because"] = json!(why)
        }
        if crit {
            w["urgent_by"] = json!("critical")
        }
        let mut waits = list(&self.event(self.id())["waits"]).to_vec();
        waits.push(w.clone());
        self.note(self.id(), json!({"waits":waits}));
        push(&mut self.tok["cardUrgency"], json!(urgency));
        let extra = if crit {
            format!(
                "；等不起（系統判定：{CRIT}）{}",
                if why.is_empty() {
                    String::new()
                } else {
                    format!("：{why}")
                }
            )
        } else if urgent {
            format!("；等不起：{why}")
        } else {
            "；等得起：不叫醒主線".into()
        };
        let titled = if title.is_empty() {
            String::new()
        } else {
            format!("「{title}」")
        };
        let mut refs = json!({(name):m,"deadline":deadline,"urgency":urgency});
        if crit {
            refs["urgent_by"] = json!("critical")
        }
        self.ledger(
            "action",
            format!(
                "{} #{m}{titled}：要主線決定：{decide}；建議：{}{extra}",
                if later {
                    "放進主線信箱等決定"
                } else {
                    "附決定卡在信上"
                },
                cut(s(&c["recommend"]), 200)
            ),
            refs,
        );
        let crit_note = if crit {
            " (this run handles a critical alert: the system treats every card of it as one that cannot wait, whatever urgent_because says)"
        } else {
            ""
        };
        if later {
            push(&mut self.tok["decideLater"], json!(m))
        } else {
            if urgent {
                w["handed"] = json!(true)
            }
            push(&mut self.tok["cards"], w.clone())
        }
        let bl = self.blockers();
        let due = deadline
            .and_then(date)
            .filter(|d| *d > self.now())
            .unwrap_or_else(|| self.now() + 3600000);
        let ev = self.event(self.id());
        let ctx = json!({"kind":"card","rule":if urgent{"card-now"}else{"card-deferred"},"urgency":if urgent{"interrupt"}else{"silent"},"lane":self.lane["id"],"mail_id":m});
        let mut h = hid();
        if later
            || urgent
            || !list(&ev["obligations"])
                .iter()
                .any(|o| o["kind"] == "main" && matches!(s(&o["state"]), "open" | "requested"))
        {
            h = self.as_wake(ctx, |f| -> Answer {
                let parked = deferred(&ev);
                let open = woken(&ev);
                let h = if urgent && !later {
                    parked.or(open).map(id_of).unwrap_or_else(|| h.clone())
                } else {
                    h.clone()
                };
                let what = if later {
                    format!(
                        "{} 把要主線決定的事放進信箱 #{m}「{title}」{}：要你決定：{decide}",
                        label(self.lane),
                        if urgent { "" } else { "（等得起）" }
                    )
                } else {
                    format!(
                        "{} 在信 #{m} 附了決定卡（{}）：要你決定：{decide}",
                        label(self.lane),
                        if urgent { "等不起" } else { "等得起" }
                    )
                };
                let mut opts = json!({"cls":self.tok["cls"],"card":true});
                if later {
                    opts["request"] = json!(true)
                }
                if urgent {
                    let carry = self.carry(&h, &w, &bl);
                    if !later {
                        if parked.is_some() {
                            return Ok(self
                                .wake_deferred(f, "urgent", &what, &carry, &V::Null)?
                                .unwrap_or(h));
                        }
                        if let Some(o) = open {
                            return self.add_to_main(f, o, &what, &carry, &V::Null);
                        }
                    }
                    opts["carry"] = carry;
                    opts["woke"] = json!("urgent");
                } else {
                    opts["defer"] = json!(true);
                    opts["answerDue"] = json!(due)
                }
                Ok(self.hand_to_main(f, &what, &h, &opts))
            })?;
        }
        if later {
            self.tok["handedOver"] = json!(true)
        } else {
            self.tok["parked"] = json!(true)
        }
        if later || urgent {
            let mut more = json!({"mail_id":m});
            if !urgent {
                more["defer"] = json!(true)
            } else if !later {
                more["woke"] = json!("urgent")
            }
            if crit {
                more["urgent_by"] = json!("critical")
            }
            self.hand_logo("lane.escalate", &h, more);
        }
        if !later {
            return Ok(if urgent {
                format!("{answer} It cannot wait{crit_note}: the main is woken now with this card (hand-over {h}). It answers it with mailbox_decide, and the decision comes back to the mail lane as a run that finishes it (reply, check off, one line to Joey). Do not hand this card over with handoff_main and do not tell Joey about it now.")
            } else {
                format!("{answer} It can wait: the main is not woken for it. It sees the card the next time it is woken (its digest lists what waits on its decision) and is woken alone shortly before the deadline; the decision comes back to the mail lane as a run that finishes it (reply, check off, one line to Joey). Do not hand this card over with handoff_main and do not tell Joey about it now. If it cannot wait after all, call handoff_main and say what breaks or who is waiting: that wakes the main now.")
            });
        }
        let told = self
            .interim(&h, (!urgent).then_some(due))
            .await
            .map(|(_, t)| format!(" {t}"))
            .unwrap_or_default();
        Ok(if urgent {
            format!("{answer} The main was woken with your card{crit_note} (hand-over {h}). It answers once with mailbox_decide; the decision comes back to this thread as a new run, which finishes the matter and tells Joey. Do not tell Joey about it now; close this run with receipt.{told}")
        } else {
            format!("{answer} It can wait: the main is not woken for it (hand-over {h} waits in its mailbox). The main sees it the next time it is woken (its digest lists what waits on its decision) and is woken alone shortly before the deadline; the decision comes back to this thread as a new run, which finishes the matter and tells Joey. Do not tell Joey about it now; close this run with receipt.{told}")
        })
    }
    fn hand_back(&self) -> String {
        let d = &self.tok["decision"];
        let title = if yes(&d["title"]) {
            format!("「{}」", text(&d["title"]))
        } else {
            String::new()
        };
        let mut out=format!("\n〔系統附上｜一來一回〕主線先前回的決定：{}（信箱 #{}{title}）。分身照決定做不下去，整件交回你；這件事不會再問第二次。\n── 決定卡 ──\n{}\n── 這一趟做到哪（帳本）──",decision_words(d),text(&d["mail_id"]),self.card_lines(&d["card"],&V::Null));
        let done = self.local("ledger.actions", json!([self.id(), self.lane["id"]]));
        if done.is_null() {
            out += "\n- （帳本暫時無法讀取）"
        } else if list(&done).is_empty() {
            out += "\n- （這一趟在帳本裡還沒有紀錄）"
        } else {
            for r in list(&done) {
                out += &format!("\n- {}", cut(s(&r["text"]), 200))
            }
        }
        let mut used = list(&self.tok["calls"])
            .iter()
            .rev()
            .filter(|c| c["name"] != "mcp__lane__handoff_main")
            .take(10)
            .collect::<Vec<_>>();
        used.reverse();
        if !used.is_empty() {
            out += "\n── 這一趟用過的工具 ──"
        }
        for c in used {
            let name = s(&c["name"]);
            out += &format!(
                "\n- {}",
                name.strip_prefix("mcp__lane__")
                    .map(|x| format!("lane:{x}"))
                    .unwrap_or_else(|| name.into())
            );
            let i = &c["input"];
            let arg = ["command", "file_path", "query", "text"]
                .iter()
                .map(|k| &i[*k])
                .find(|v| !v.is_null())
                .map(text)
                .unwrap_or_else(|| {
                    if values(i).next().is_some() {
                        i.to_string()
                    } else {
                        String::new()
                    }
                });
            if !arg.is_empty() {
                out += &format!(" \x60{}\x60", cut(&re(r"\s+").replace(&arg, " "), 120))
            }
        }
        out
    }
    fn appendix(&mut self) -> String {
        let waits = self.event(self.id());
        let mut cards = vec![];
        if let Some(items) = self.tok["cards"].as_array_mut() {
            for c in items {
                if !yes(&c["handed"])
                    && c["urgency"] != "defer"
                    && list(&waits["waits"])
                        .iter()
                        .any(|w| pending(w) && w["mail_id"] == c["mail_id"])
                {
                    c["handed"] = json!(true);
                    cards.push(c.clone())
                }
            }
        }
        if yes(&self.tok["decision"]) {
            return self.hand_back();
        }
        if cards.is_empty() {
            return String::new();
        }
        let mut out=format!("\n〔系統附上｜這一趟附了決定卡的信（{} 封）〕照卡就能決定的，用 mailbox_decide(id, decision) 回：讀信線會接著做完（回信、勾掉）並向 Joey 回報，你不用再為那幾封回報。",cards.len());
        for c in cards {
            out += &format!("\n── 信 #{} 的決定卡 ──", text(&c["mail_id"]));
            if yes(&c["urgent_because"]) {
                out += &format!("\n等不起：{}", text(&c["urgent_because"]))
            }
            out += &format!("\n{}", self.card_lines(&c["card"], &c["deadline"]));
        }
        out
    }
    pub async fn handoff_main(&mut self, a: &V) -> Answer {
        let x = text(&a["text"]);
        let x = x.trim();
        if x.is_empty() {
            return Err("empty text".into());
        }
        let decision = yes(&self.tok["decision"]);
        let mail = self.lane["kind"] == "mail" && !decision;
        if mail {
            if let Some(h) = self
                .gate(
                    "heldRefusal",
                    "handoff_main",
                    json!({"targets":[],"check":"mail_open"}),
                )
                .await
            {
                return Ok(h);
            }
            if num(&self.tok["mailOpened"]) < 1 && list(&self.tok["sameRefused"]).is_empty() {
                if !yes(&self.tok["mailHandoffWarned"]) {
                    self.tok["mailHandoffWarned"] = json!(true);
                    self.local("addHold",json!([self.tok["runId"],{"check":"mail_open","tools":["handoff_main"],"need":"mail_open","again":HELD}]));
                    return Ok("not handed over: this run has not opened any mail (mailbox_open). Open each mail first: the sender then sees 車道讀過, not the main's read, and a category your focus card leaves to the main is still yours to read and prepare. Then hand over what the main must decide, written so that it does not have to open the mail: #id, sender, deadline, what is asked, the facts in the mail (numbers, file paths, the options given), your recommendation and its ground, what you did not check. Pure notices: check them off and put one line in the receipt. If a mail cannot be opened (mailbox_open fails), call handoff_main again: the failed open counts. Until a mailbox_open in this run, handoff_main is sent back again, whatever its wording.".into());
                }
                if !yes(&self.tok["mailOpenTried"]) {
                    return Ok(HELD.into());
                }
            }
        }
        if self.lane["kind"] == "fork" && !decision {
            return Ok("refused: a fork does not hand its work back to the main (it does not merge back). Tell Joey the result yourself with notify_joey (ask_joey if he must decide); the main reads it in its digest. Nothing was handed over.".into());
        }
        let e = self.event(self.id());
        if list(&e["onsen_items"]).iter().any(|r| self.receipted(r)) {
            return Ok("排程回執已記錄，這件工作不會再交給主線。".into());
        }
        let att = self.handoff_plan(a)?;
        let call = std::iter::once(e.clone())
            .chain(self.bound.iter().map(|b| self.event(&b["id"])))
            .any(|e| yes(&e["call"]["id"]) || yes(&e["call_id"]))
            || !list(&self.local(
                "claims.callsInTurn",
                json!([self.lane["id"], self.tok["runId"]]),
            ))
            .is_empty();
        let close = if call {
            ". 這一趟的 Call 已經交給主線，由主線交 complete；你用 \x60receipt\x60 收尾時不要帶 run_id，steps 照列。"
        } else {
            "; close with receipt."
        };
        let parked = deferred(&e);
        let wm = woken(&e).filter(|o| mail && yes(&o["card"]));
        let handed = list(&e["obligations"]).iter().find(|o| {
            !decision
                && o["kind"] == "main"
                && matches!(s(&o["state"]), "open" | "requested")
                && !yes(&o["defer"])
                && !yes(&o["card"])
        });
        let rule = if parked.is_some() {
            "handoff-woke-deferred"
        } else if wm.is_some() || handed.is_some() {
            "handoff-addToMain"
        } else {
            "handoff_main"
        };
        let ctx = json!({"kind":"handoff","rule":rule,"urgency":if parked.is_some()||wm.is_some(){"interrupt"}else{"ordered"},"lane":self.lane["id"]});
        if let Some(o) = parked.or(wm).or(handed) {
            let correction = parked.is_none() && wm.is_none();
            let full = if correction {
                format!("〔更正｜同一件事先前交給你的那則〕{x}")
            } else {
                let appendix = if parked.is_some() {
                    self.appendix()
                } else {
                    String::new()
                };
                join(&join(x, &appendix), &blocked_line(&self.blockers()))
            };
            let (h, write) = self.as_wake(ctx, |f| {
                let h = if parked.is_some() {
                    self.wake_deferred(f, "urgent", &full, &V::Null, &att)
                        .map(|x| x.unwrap_or_default())
                } else {
                    self.add_to_main(f, o, &full, &V::Null, &att)
                };
                (h, f.write.take())
            });
            let h = h?;
            if let Some(write) = write {
                self.record_item(write).await?;
            }
            self.tok["handedOver"] = json!(true);
            let (more, head) = if parked.is_some() {
                let when = if attention::can_wait(&att, self.now()) {
                    "it gets your text at turn end, the next tool boundary after 15 minutes, or in an idle batch"
                } else {
                    "it is woken now with your text"
                };
                (
                    json!({"woke":"urgent"}),
                    format!("handed to the main: {when} (this matter was waiting in its mailbox)"),
                )
            } else if wm.is_some() {
                (json!({"woke":"urgent","added":true}),format!("handed to the main: your text goes to it with the hand-over its card already woke it for ({h})"))
            } else {
                (json!({"added":true,"correction":true}),format!("handed to the main as a correction of {h}: it gets this text marked 更正 with the earlier hand-over"))
            };
            self.hand_logo("lane.escalate", &h, more);
            return Ok(format!("{head}. It takes over and reports to Joey. Do not notify Joey about this yourself{close}"));
        }
        let v = self.local(
            "events.request",
            json!([self.id(),"handoff_main",{"kind":"main","level":"handed"}]),
        );
        if v["ok"] != true {
            return Ok(text(&v["why"]));
        }
        let appendix = join(&self.appendix(), &blocked_line(&self.blockers()));
        let h = self.as_wake(ctx, |f| {
            self.hand_to_main(
                f,
                x,
                &hid(),
                &json!({"cls":self.tok["cls"],"request":true,"appendix":appendix,"attention":att}),
            )
        });
        self.tok["handedOver"] = json!(true);
        self.hand_logo("lane.escalate", &h, json!({}));
        let told=self.interim(&h,None).await.map(|(to,t)|format!(" {t} The answer is the main's now. You may still tell {to} your own part (what you are doing, by when) with reply_agent, once; do not answer for the main.")).unwrap_or_default();
        Ok(format!("handed to the main: it gets your text, takes over and reports to Joey. Do not notify Joey about this yourself{close}{told}"))
    }
}
