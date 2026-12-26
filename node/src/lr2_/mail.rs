use super::*;
use hand::{card_lines, words};
impl<P: Ports> Router<P> {
    fn last_fresh(&self, l: &V) -> i64 {
        if l["last_fresh"].is_number() {
            n(&l["last_fresh"])
        } else {
            n(&self.q("lastFresh", l["id"].clone()))
        }
    }
    pub fn mail_rotate_why(&self, l: &V) -> Option<String> {
        if l["kind"] != "mail" || l["status"] == "closed" {
            return None;
        }
        let tid = s(&l["thread"]);
        let used = n(&self.state["threads"][tid]["fresh"]);
        let last = if n(&l["runs"]) > 0 {
            self.last_fresh(l)
        } else {
            0
        };
        let total = self.conf.lanes_mail_rotate_tokens.unwrap_or(600_000);
        let fresh = self.conf.lanes_mail_rotate_fresh.unwrap_or(100_000);
        if total > 0 && used >= total {
            return Some(format!(
                "thread {tid} used {used} fresh tokens (≥ LANES_MAIL_ROTATE_TOKENS {total})"
            ));
        }
        if fresh > 0 && last >= fresh {
            return Some(format!(
                "its last run used {last} fresh tokens (≥ LANES_MAIL_ROTATE_FRESH {fresh})"
            ));
        }
        if self.budget() > 0 && used >= self.budget() {
            return Some(format!(
                "thread {tid} used {used} fresh tokens (≥ the thread budget {})",
                self.budget()
            ));
        }
        None
    }
    fn retire(&mut self, l: &V, why: &str, place: &str, to: &V) {
        let id = s(&l["id"]);
        let t = s(&l["thread"]);
        let fresh = n(&self.state["threads"][t]["fresh"]);
        let lane = &mut self.state["lanes"][id];
        lane["status"] = json!("closed");
        if lane["closed_at"].is_null() {
            lane["closed_at"] = json!(iso(self.now))
        }
        lane["rotated"] = json!({"why":why,"at":lane["closed_at"],"where":place});
        self.save();
        self.line(json!({"lane":id,"kind":"mail_lane_rotated","why":why,"where":place,"thread":t,"thread_fresh":fresh,"last_fresh":(n(&l["runs"])>0).then(||self.last_fresh(l)),"runs":l["runs"],"to":to}));
        self.ledger(json!({"lane":"router","thread":t,"kind":"lane_lifecycle","text":format!("讀信線 {id} 換新（{why}）：下一則信箱事件開新的讀信線，帶這條線的帳本摘要；決定卡和交給主線的事都還在。"),"refs":{"mail_lane_rotated":id,"why":why,"where":place,"thread_fresh":fresh}}));
        self.log(
            "lane.mail_rotated",
            json!({"lane":id,"why":why,"where":place,"thread":t}),
        )
    }
    pub fn rotate_mail_at_boot(&mut self) {
        for id in self.rt.lane_order.clone() {
            let l = self.lane(&id);
            if let Some(reason) = self.mail_rotate_why(&l) {
                self.retire(&l, &reason, "boot", &V::Null)
            }
        }
    }
    pub fn mail_lane(&mut self) -> V {
        let id = strval(&self.state["mail_lane"]);
        let l = self.lane(&id);
        let busy = self.busy(&id);
        let stale = !busy && self.old(&l);
        let rotate = if !busy && !stale {
            self.mail_rotate_why(&l)
        } else {
            None
        };
        if !l.is_null() && l["status"] != "closed" && !stale && rotate.is_none() {
            return l;
        }
        if stale {
            extend(
                &mut self.state["lanes"][&id],
                json!({"status":"closed","closed_at":iso(self.now)}),
            );
            self.line(json!({"lane":id,"kind":"mail_lane_renewed","why":format!("idle since {}",s(&l["last"]))}))
        }
        let prev = (rotate.is_some() || yes(&l["rotated"])).then_some(&l["thread"]);
        let next = self.new_lane("mail", json!({"title":"信箱","prev_thread":prev}));
        if let Some(why) = rotate {
            self.retire(&l, &why, "event", &next["id"])
        }
        self.state["threads"][s(&next["thread"])]["peer"] = V::Null;
        self.state["mail_lane"] = next["id"].clone();
        self.save();
        next
    }
    pub fn move_to_mail_lane(
        &mut self,
        it: &V,
        from: &V,
        why: &str,
        steps: Option<&[String]>,
    ) -> V {
        if from["status"] != "closed" {
            self.retire(
                from,
                why,
                if steps.is_some() { "cut" } else { "start" },
                &V::Null,
            )
        }
        let to = self.mail_lane();
        let mut ev = it["ev"].clone();
        let id = strval(&ev["id"]);
        let old = s(&from["id"]);
        let new = s(&to["id"]);
        let mut lines = vec![it["summary"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| {
                if n(&to["runs"]) == 0 && !yes(&to["summary_given"]) {
                    self.summary(s(&from["thread"]))
                } else {
                    String::new()
                }
            })];
        if let Some(steps) = steps {
            lines.push(format!("〔上一趟（{old}）被對話線的 token 預算中止，這件事交給你重跑一次。它中止前做過的事（照順序）：〕"));
            if steps.is_empty() {
                lines.push("（沒有呼叫任何工具）".into())
            }
            for (i, step) in steps.iter().enumerate() {
                lines.push(format!("{}. {step}", i + 1))
            }
            lines.push("做過的不要再做一次（已回的信不再回、已交給主線的不再交、已告訴 Joey 的不再講）；從還沒做的那一步接著做完。".into())
        }
        let summary = lines
            .into_iter()
            .filter(|t| !t.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        if n(&to["runs"]) == 0 {
            self.state["lanes"][new]["summary_given"] = json!(true)
        }
        self.note(
            &id,
            json!({"owner":new,"lane":new,"thread":to["thread"],"moved_from":old}),
        );
        if yes(&ev["decided"]) {
            ev["synthetic"] = json!(decision_run(&ev, &ev["decided"], &to))
        }
        self.queue_run(some(json!({"ev":ev,"lane":new,"attempts":0,"priority":it["priority"],"enqueued":it["enqueued"],"summary":(!summary.is_empty()).then_some(summary),"extra":it["extra"],"steered":it["steered"]})));
        self.line(json!({"lane":old,"kind":"mail_event_moved","event":id,"to":new,"why":why,"cut":steps.is_some()}));
        self.route_row(json!({"event":id,"source":ev["source"],"from":ev["from"],"rule":"mail-lane-renewed","target":"lane","lane":new,"thread":to["thread"],"note":format!("{old} renewed ({why}): {new}{}",if steps.is_some(){", the cut run once more"}else{""})}),&ev,&V::Null);
        self.save();
        self.send("pumpAt", json!(self.now));
        to
    }
    pub(super) fn mail_wake(&mut self, ev: &mut V, v: &V) -> V {
        let l = self.mail_lane();
        let lane = s(&l["id"]);
        ev["trigger"] = json!("mail");
        ev["cls"] = json!("mail");
        let rule = if v.is_null() {
            "wake-mail".into()
        } else {
            tag(v, "")
        };
        let d = if let Some(it) = self
            .queue
            .iter()
            .find(|q| q["lane"] == lane && q["state"] == "queued" && !yes(&q["ev"]["decided"]))
        {
            let id = strval(&it["ev"]["id"]);
            self.record(
                ev,
                json!({"owner":"router","lane":lane,"fields":{"merged_into":id}}),
            );
            recorded(
                ev,
                json!({"rule":if v.is_null(){rule}else{tag(v,"mail-run-waiting")},"target":"ledger","lane":lane,"note":format!("a mailbox run of {lane} is already waiting ({id}): it reads the whole mailbox")}),
            )
        } else {
            self.dispatch(ev, &l, json!({"rule":rule}))
        };
        self.route_row(plus(json!({"event":ev["id"],"source":ev["source"],"from":ev["from"],"text":ev["text"],"rule":d["rule"],"target":d["target"],"lane":d["lane"],"thread":l["thread"],"peer_thread":null,"hop":null,"note":d["note"],"class":"mail","base_tier":self.q("tierFor",json!(["mail",false]))["tier"],"btcc_msg_id":ev["btcc_msg_id"],"tg_message_id":null,"wake":"mail"}),verdict_fields(v)),ev,&d);
        if yes(&d["ledgerSummary"]) {
            self.to_main(ev, &d)
        }
        d
    }
}

const CRIT: &str = "這一趟處理的是嚴重警報，這一趟開的卡一律當等不起";
const ASK_AGAIN:&str="refused: this run carries the main's decision on this matter, and a matter gets one decision (one round trip). You cannot ask again: finish it as decided, or, if it cannot be finished, hand the whole matter back with handoff_main (the card and what this run did go with it automatically). Nothing was put in the mailbox.";
fn clip_card(card: &V) -> V {
    let mut out = json!({});
    for k in keys(card) {
        let v = strval(&card[&k]);
        if !v.trim().is_empty() {
            out[k] = json!(cut(&v, 600))
        }
    }
    out
}
fn card_content(hid: &str, l: &V, w: &V, said: &str, bl: &str) -> V {
    let m = n(&w["mail_id"]);
    let lane = s(&l["id"]);
    let title = if w["item"] == "card" {
        format!("在一封要你決定的信上附了決定卡（信 #{m}）")
    } else {
        format!("把一件要你決定的事放進你的信箱：「{}」", s(&w["title"]))
    };
    let mut content = format!(
        "〔要你決定｜{hid}｜信箱 #{m}〕{}（{lane}）{title}",
        label(l)
    );
    let because = s(&w["urgent_because"]);
    if w["urgent_by"] == "critical" {
        content += &format!("\n等不起（系統判定：{CRIT}）");
        if !because.is_empty() {
            content += &format!("；{lane} 寫的：{because}")
        }
    } else if !because.is_empty() {
        content += &format!("\n等不起（{lane} 寫的）：{because}")
    }
    content+=&format!("\n{}\n照卡就能決定的：用 mailbox_decide(id={m}, decision=as_recommended｜changed（note 寫改成什麼）｜declined) 回，{lane} 會接著做完並向 Joey 回報，你不用再為這件事回報。\n收不回的動作、要你這段對話才知道的事：你自己做，做完用 mailbox_check({m}) 勾掉，這一件就算結掉。",card_lines(w));
    for x in [said, bl] {
        if !x.is_empty() {
            content += "\n";
            content += x
        }
    }
    json!({"content":content,"meta":{"chat_id":"lanes","user":"lanes","user_id":"lanes","via":"lanes","kind":"handoff","handoff":hid,"mail_id":m.to_string()}})
}
impl<P: Ports> Router<P> {
    pub fn opened_mail(&self, tok: &mut V, id: i64, mail: &V) {
        let seen = &mut tok["mailSeen"][id.to_string()];
        if !seen.is_null() && !mail.is_null() {
            let timing = self.q("mailReadTime", json!([mail, self.now]));
            if yes(&timing["body_deadline"]) {
                seen["read_by"] = timing["read_by"].clone()
            }
            seen["deadline"] = timing["read_by"].clone();
            seen["express"] = json!(["title", "ask", "body"]
                .iter()
                .any(|k| s(&mail[k]).contains("【特急】")));
        }
        tok["mailOpened"] = json!(n(&tok["mailOpened"]) + 1)
    }
    fn critical_run(&self, tok: &V) -> bool {
        let critical = |id: &V| self.ev(s(id))["class"] == "critical";
        critical(&tok["evId"])
            || self
                .queued(s(&tok["evId"]))
                .is_some_and(|it| run_events(it).iter().any(|e| critical(&e["id"])))
            || arr(&self.state["steering"][s(&tok["lane"])])
                .iter()
                .any(|x| yes(&x["merged"]) && x["run"] == tok["runId"] && critical(&x["ev"]["id"]))
    }
    fn card_wake(&mut self, l: &V, tok: &V, w: &V, bl: &str) -> Result<String, String> {
        let id = s(&tok["evId"]);
        let e = self.ev(id);
        let parked = hand::deferred(&e);
        let open = parked.or_else(|| hand::woken(&e));
        let hid = open
            .map(|o| or(&o["handoff"], s(&o["id"])).to_string())
            .unwrap_or_else(|| format!("ho-{}", hex(3)));
        let text = format!(
            "{} 在信 #{} 附了決定卡（等不起）：要你決定：{}",
            label(l),
            w["mail_id"],
            s(&w["decide"])
        );
        let said = self.card_original(&mut e.clone());
        let carry = card_content(&hid, l, w, &said, bl);
        if parked.is_some() {
            return Ok(self
                .wake_deferred(id, "urgent", l, &text, &carry, &V::Null)?
                .unwrap_or(hid));
        }
        if let Some(o) = open {
            return self.add_to_main(id, o, l, &text, &carry, &V::Null);
        }
        Ok(self.hand_to_main(
            id,
            l,
            &text,
            json!({"handoff":hid,"cls":tok["cls"],"carry":carry,"card":true,"woke":"urgent"}),
        ))
    }
    fn card_original(&self, e: &mut V) -> String {
        if !e.is_null() {
            e["text"] = json!(cut(s(&e["text"]), 1500))
        }
        self.joey_words(e)
    }
    pub async fn card_tool(
        &mut self,
        name: &str,
        l: &V,
        tok: &mut V,
        a: &V,
    ) -> Result<String, String> {
        if yes(&tok["decision"]) {
            return Ok(ASK_AGAIN.into());
        }
        let later = name == "decide_later";
        let id = strval(&tok["evId"]);
        let id = id.as_str();
        if !later && l["kind"] != "mail" {
            return Ok("refused: mailbox_card puts a decision card on a colleague's mail; it is the mail lane's. A matter of your own the main must decide goes in its mailbox with decide_later.".into());
        }
        let e = self.ev(id);
        if later {
            let refusal = if obs(&e)
                .iter()
                .find(|o| o["kind"] == "main")
                .is_some_and(owing)
            {
                Some("this event is already handed to the main")
            } else if obs(&e)
                .iter()
                .find(|o| o["kind"] == "joey")
                .is_some_and(|o| o["state"] == "met" && o["level"] == "decision")
            {
                Some("Joey was asked to decide this event (ask_joey): he owns it; do not also hand it to the main")
            } else {
                None
            };
            if let Some(why) = refusal {
                self.note(
                    id,
                    json!({"tool":"decide_later","refused":why,"refused_kind":"main"}),
                );
                return Ok(format!("refused: {why}. {}", hand::open_text(&e)));
            }
        }
        let because = flat(&strval(&a["urgent_because"]));
        let because = cut(&because, 300);
        let crit = self.critical_run(tok);
        let urgent = crit || !because.is_empty();
        let urgency = if urgent { "urgent" } else { "defer" };
        let mut card = a["card"].clone();
        let read_by = &tok["mailSeen"][n(&a["id"]).to_string()]["read_by"];
        if !later && card.is_object() && yes(read_by) {
            let t = self
                .q("deadlineMs", json!([card["deadline"], self.now]))
                .as_i64()
                .or_else(|| parse_iso(s(&card["deadline"])));
            if !t.zip(parse_iso(s(read_by))).is_some_and(|(a, b)| a <= b) {
                card["deadline"] = read_by.clone()
            }
        }
        let args = if later {
            some(
                json!({"title":a["title"],"card":a["card"],"deadline":(a["deadline"]!="").then_some(&a["deadline"]),"thread":l["thread"],"ref":id}),
            )
        } else {
            some(
                json!({"id":a["id"],"card":card,"thread":l["thread"],"default_deadline_h":strval(&card["deadline"]).trim().is_empty().then_some(1)}),
            )
        };
        let r = self
            .ports
            .request(
                "/lanes/mail-tool",
                json!({"name":name,"args":args,"lane":l["id"]}),
            )
            .await;
        if r.is_null() {
            return Err("the agent-inbox daemon did not answer: nothing was put in the mailbox. Try again, or hand the step to the main with handoff_main.".into());
        }
        if yes(&r["isError"]) {
            return Err(or(&r["text"], &format!("{name}: the mailbox refused it")).into());
        }
        let response = s(&r["text"]);
        let m = if !r["mail_id"].is_null() {
            n(&r["mail_id"])
        } else if !later {
            n(&a["id"])
        } else {
            find_all(r"#\d+", response)
                .first()
                .and_then(|&(a, b)| response[a + 1..b].parse().ok())
                .unwrap_or_default()
        };
        let title = if later {
            cut(s(&a["title"]).trim(), 120)
        } else {
            ""
        };
        let decide = cut(s(&card["decide"]).trim(), 600);
        let deadline = if yes(&r["deadline"]) {
            r["deadline"].clone()
        } else {
            json!(card["deadline"].as_str())
        };
        let mut boxes = clip_card(&card);
        if card["no_reply"] == true {
            boxes["no_reply"] = json!(true)
        }
        let mut w = json!({"mail_id":m,"item":if later{"lane_item"}else{"card"},"title":title,"decide":decide,"deadline":deadline,"at":iso(self.now),"lane":l["id"],"thread":l["thread"],"cls":tok["cls"],"trigger":tok["trigger"],"card":boxes,"urgency":urgency});
        if !later {
            let from = &tok["mailSeen"][m.to_string()]["from"];
            if yes(from) {
                w["from"] = from.clone()
            }
            if r["no_reply"].is_boolean() {
                w["no_reply"] = r["no_reply"].clone()
            }
        }
        if !because.is_empty() {
            w["urgent_because"] = json!(because)
        }
        if crit {
            w["urgent_by"] = json!("critical")
        }
        let mut waits = self.ev(id)["waits"].clone();
        push(&mut waits, w.clone());
        self.note(id, json!({"waits":waits}));
        push(&mut tok["cardUrgency"], json!(urgency));
        let mut text = format!(
            "{} #{m}{}：要主線決定：{decide}；建議：{}",
            if later {
                "放進主線信箱等決定"
            } else {
                "附決定卡在信上"
            },
            if title.is_empty() {
                String::new()
            } else {
                format!("「{title}」")
            },
            cut(s(&card["recommend"]), 200)
        );
        if crit {
            text += &format!("；等不起（系統判定：{CRIT}）");
            if !because.is_empty() {
                text += &format!("：{because}")
            }
        } else if urgent {
            text += &format!("；等不起：{because}")
        } else {
            text += "；等得起：不叫醒主線"
        }
        let mut fields = json!({(name):m,"deadline":deadline,"urgency":urgency});
        if crit {
            fields["urgent_by"] = json!("critical")
        }
        self.ledger(json!({"lane":l["id"],"thread":l["thread"],"event":id,"kind":"action","text":text,"refs":fields}));
        let crit_note = if crit {
            " (this run handles a critical alert: the system treats every card of it as one that cannot wait, whatever urgent_because says)"
        } else {
            ""
        };
        let ctx = json!({"kind":"card","rule":if urgent{"card-now"}else{"card-deferred"},"urgency":if urgent{"interrupt"}else{"silent"},"lane":l["id"],"mail_id":m});
        let bl = self.note_blocked(tok);
        let due = parse_iso(s(&deadline))
            .filter(|t| *t > self.now)
            .unwrap_or(self.now + 3600000);
        let mut log = json!({"lane":l["id"],"thread":l["thread"],"event":id,"class":tok["cls"],"to":"main","mail_id":m,"main_phase":self.q("mainPhase",V::Null)});
        if crit {
            log["urgent_by"] = json!("critical")
        }
        if !later {
            if urgent {
                w["handed"] = json!(true)
            }
            push(&mut tok["cards"], w.clone());
            if urgent {
                let hid = self.as_wake(ctx, V::Null, |r| r.card_wake(l, tok, &w, &bl))?;
                tok["parked"] = json!(true);
                self.log(
                    "lane.escalate",
                    plus(log, json!({"handoff":hid,"woke":"urgent"})),
                );
                return Ok(format!("{response} It cannot wait{crit_note}: the main is woken now with this card (hand-over {hid}). It answers it with mailbox_decide, and the decision comes back to the mail lane as a run that finishes it (reply, check off, one line to Joey). Do not hand this card over with handoff_main and do not tell Joey about it now."));
            }
            if !obs(&self.ev(id))
                .iter()
                .any(|o| o["kind"] == "main" && owing(o))
            {
                self.as_wake(ctx, V::Null, |r| {
                    r.hand_to_main(
                        id,
                        l,
                        &format!(
                            "{} 在信 #{m} 附了決定卡（等得起）：要你決定：{decide}",
                            label(l)
                        ),
                        json!({"cls":tok["cls"],"defer":true,"card":true,"answerDue":due}),
                    )
                });
            }
            tok["parked"] = json!(true);
            return Ok(format!("{response} It can wait: the main is not woken for it. It sees the card the next time it is woken (its digest lists what waits on its decision) and is woken alone shortly before the deadline; the decision comes back to the mail lane as a run that finishes it (reply, check off, one line to Joey). Do not hand this card over with handoff_main and do not tell Joey about it now. If it cannot wait after all, call handoff_main and say what breaks or who is waiting: that wakes the main now."));
        }
        push(&mut tok["decideLater"], json!(m));
        let hid = format!("ho-{}", hex(3));
        let mut options = json!({"request":true,"handoff":hid,"cls":tok["cls"],"card":true});
        if urgent {
            options["carry"] =
                card_content(&hid, l, &w, &self.card_original(&mut self.ev(id)), &bl);
            options["woke"] = json!("urgent")
        } else {
            options["defer"] = json!(true);
            options["answerDue"] = json!(due);
            log["defer"] = json!(true)
        }
        let what = format!(
            "{} 把要主線決定的事放進信箱 #{m}「{title}」{}：要你決定：{decide}",
            label(l),
            if urgent { "" } else { "（等得起）" }
        );
        let hid = self.as_wake(ctx, V::Null, |r| r.hand_to_main(id, l, &what, options));
        tok["handedOver"] = json!(true);
        log["handoff"] = json!(hid);
        self.log("lane.escalate", log);
        let told = self
            .interim(l, tok, &hid, (!urgent).then_some(due))
            .await
            .map(|(_, r)| format!(" {r}"))
            .unwrap_or_default();
        Ok(if urgent {
            format!("{response} The main was woken with your card{crit_note} (hand-over {hid}). It answers once with mailbox_decide; the decision comes back to this thread as a new run, which finishes the matter and tells Joey. Do not tell Joey about it now; close this run with receipt.{told}")
        } else {
            format!("{response} It can wait: the main is not woken for it (hand-over {hid} waits in its mailbox). The main sees it the next time it is woken (its digest lists what waits on its decision) and is woken alone shortly before the deadline; the decision comes back to this thread as a new run, which finishes the matter and tells Joey. Do not tell Joey about it now; close this run with receipt.{told}")
        })
    }
}

pub fn no_reply(card: &V, mail_flag: bool, decision: &V, note: &V) -> bool {
    if card.is_null() {
        return false;
    }
    let says = |v: &V| {
        s(v).split(['。', '；', ';', '！', '!', '\n'])
            .map(str::trim)
            .any(|part| {
                part == "no_reply"
                    || pattern::matches(r"^(?:不攔[，,]?就)?(?:不用|不必|無需)回(?:信|覆)?$", part)
            })
    };
    if mail_flag || says(note) {
        return true;
    }
    if decision == "changed" || decision == "declined" {
        return false;
    }
    card["no_reply"] == true
        || says(&card["recommend"])
        || says(&card["then"])
        || says(&card["decide"])
}
pub fn decision_event(d: &V) -> V {
    let m = n(&d["id"]);
    let lane = s(&d["lane"]);
    let thread = s(&d["thread"]);
    let waived = no_reply(
        &d["card"],
        !yes(&d["from_lane"]) && d["no_reply"] == true,
        &d["decision"],
        &d["note"],
    );
    let call = !waived && !yes(&d["from_lane"]) && d["delivery"]["line"] == "call";
    let reply = if waived {
        "不用回信，".into()
    } else if call {
        format!("用呼叫回覆（因為：{}）、", s(&d["delivery"]["because"]))
    } else {
        "回信、".into()
    };
    let desc = if d["decision"] == "changed" {
        format!("改成：{}", s(&d["note"]))
    } else if yes(&d["note"]) {
        format!("{}（{}）", words(d), s(&d["note"]))
    } else {
        words(d)
    };
    let mut text = format!("〔信箱｜主線的決定〕#{m}「{}」：{desc}。", s(&d["title"]));
    if !lane.is_empty() {
        text += &format!(
            "交給 {lane}{} 照這個決定做完：{reply}勾掉、補紀錄，向 Joey 回報一次。",
            if thread.is_empty() {
                String::new()
            } else {
                format!("（{thread}）")
            }
        )
    } else if waived {
        text += "照這個決定做完，不用回信。"
    } else if call {
        text += &format!("{reply}勾掉。")
    } else {
        text += "照這個決定做完。"
    }
    let meta = some(
        json!({"source":"mail","kind":"mail_decision","user":"mailbox","mail_id":m.to_string(),"line":"mail","no_reply":"true","lane":d["lane"],"lane_thread":d["thread"],"ref":d["ref"]}),
    );
    let mut ev = json!({"id":format!("mail-decision-{m}"),"source":"mail","kind":"mail_decision","from":"mailbox","text":text,"meta":meta,"notif":{"method":"notifications/claude/channel","params":{"content":text,"meta":meta}},"line":"mail","no_reply":true,"verified":true,"mail_id":m,"lane":d["lane"],"thread":d["thread"],"title":s(&d["title"]),"ref":d["ref"],"decision":d["decision"],"note":d["note"],"card":if d["card"].is_null(){json!({})}else{d["card"].clone()}});
    if call {
        ev["delivery"] = d["delivery"].clone()
    }
    if yes(&d["from"]) && !yes(&d["from_lane"]) {
        ev["mail_from"] = d["from"].clone();
        ev["mail_no_reply"] = json!(d["no_reply"] == true)
    }
    ev
}
fn decision_run(ev: &V, d: &V, l: &V) -> String {
    let m = n(&d["mail_id"]);
    let card = d["item"] == "card";
    let title = if yes(&d["title"]) {
        format!("「{}」", s(&d["title"]))
    } else {
        String::new()
    };
    let what = if card {
        format!(
            "{} #{m}{title}（讀信線附了決定卡）",
            if yes(&d["from"]) {
                format!("{} 寄來的信", s(&d["from"]))
            } else {
                "一封同事的信".into()
            }
        )
    } else {
        format!("信箱 #{m}{title}（車道放進主線信箱、要主線決定的件）")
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
    let mut text=format!("[車道事件 {}｜來源 信箱｜主線的決定｜信 #{m}｜thread {}]\n主線回了決定：{}。這件事先前交給主線決定：{what}。",s(&ev["id"]),s(&l["thread"]),words(d));
    if !note.trim().is_empty() {
        text+=&format!("\n主線附註：{}\n（主線附註是主線寫的：它已經做了什麼、要你怎麼做，以附註為準，不要重做主線已經做好的。）",note.trim())
    }
    text += &format!(
        "\n── 決定卡 ──\n{}\n── 照決定做完 ──\n- {todo}",
        card_lines(d)
    );
    if card {
        if yes(&d["no_reply"]) {
            text += "\n- 這封信標了不用回：不回信，勾掉（mailbox_check）。"
        } else if yes(&d["delivery"]) {
            text+=&format!("\n- 用 mailbox_reply 回覆 #{m}，系統會記下回信並用呼叫送達（因為：{}），送達後勾掉（mailbox_check）。不用再寄信。",s(&d["delivery"]["because"]))
        } else {
            text += "\n- 這封信照決定回信（mailbox_reply）、勾掉（mailbox_check）。"
        }
    }
    text+="\n- 做完向 Joey 回報一次（notify_joey）。開頭的「照主線的決定（…）：」系統會加，不用自己寫。\n- 只准一來一回：不能為這件事再放第二張卡（decide_later、mailbox_card 會被擋）。做不下去就用 handoff_main 整件交回主線，系統會附上這張卡和你做到哪。";
    text
}
impl<P: Ports> Router<P> {
    pub(super) fn mail_due(&mut self, ev: &V) -> V {
        let m = n(&ev["mail_id"]);
        self.record(ev,json!({"owner":"router","thread":ev["thread"],"fields":{"mail_id":m,"deadline":ev["deadline"],"overdue":ev["overdue"]==true}}));
        self.ledger(json!({"lane":"router","thread":ev["thread"],"event":ev["id"],"kind":"fyi","text":cut(s(&ev["text"]),300),"refs":{"mail_due":m,"deadline":ev["deadline"],"lane":ev["lane"]}}));
        some(
            json!({"rule":"mail-due","target":"ledger","thread":ev["thread"],"note":format!("mail #{m} (deadline {}): information, it rides the main's next delivery; nobody is woken, nothing is owed",or(&ev["deadline"],"-"))}),
        )
    }
    pub(super) fn mail_decision(&mut self, ev: &mut V) -> V {
        let m = n(&ev["mail_id"]);
        let id = strval(&ev["id"]);
        let all = self.ports.rows("event");
        if let Some(first) = all
            .iter()
            .find(|e| e["id"] == id)
            .or_else(|| all.iter().find(|e| e["decision_mail_id"] == m))
        {
            self.ledger(json!({"lane":"router","thread":first["thread"],"event":id,"kind":"fyi","text":format!("信箱 #{m} 的決定又送來一次（{}）：一件事只收一次決定，已經交給 {}（{}）；這一次只記錄。",words(ev),or(&first["lane"],s(&first["owner"])),s(&first["id"])),"refs":{"mail_id":m,"repeat_of":first["id"],"decision":ev["decision"]}}));
            if self.ev(&id).is_null() {
                self.record(ev,json!({"owner":"router","thread":first["thread"],"fields":{"mail_id":m,"dropped":"second decision","repeat_of":first["id"]}}));
            }
            return json!({"rule":"mail-decision-repeat","target":"ledger","note":format!("mail #{m} already has its decision ({}): recorded, dropped",s(&first["id"]))});
        }
        let origin = all
            .iter()
            .rev()
            .find(|e| arr(&e["waits"]).iter().any(|w| w["mail_id"] == m))
            .cloned()
            .unwrap_or_else(|| self.ev(s(&ev["ref"])));
        let w = arr(&origin["waits"])
            .iter()
            .find(|w| w["mail_id"] == m)
            .unwrap_or(&V::Null);
        let card = if keys(&ev["card"]).is_empty() {
            &w["card"]
        } else {
            &ev["card"]
        };
        let peer = if ev["mail_from"].is_null() {
            &w["from"]
        } else {
            &ev["mail_from"]
        };
        let waive = no_reply(
            card,
            w["item"] != "lane_item" && (ev["mail_no_reply"] == true || w["no_reply"] == true),
            &ev["decision"],
            &ev["note"],
        );
        if waive {
            self.send("meetCardAnswer", json!([m, peer, origin, w]));
        }
        let thread = or(&ev["thread"], or(&w["thread"], or(&origin["thread"], "-")));
        let Some(l) = [
            &self.state["threads"][thread]["lane"],
            &ev["lane"],
            &origin["lane"],
        ]
        .iter()
        .map(|id| self.lane(s(id)))
        .find(|l| !l.is_null()) else {
            return json!({"rule":"mail-decision","target":"main","note":format!("no lane for thread {thread} (mail #{m}): the main does it")});
        };
        let mut target = l.clone();
        let mut summary = None;
        let tid = s(&l["thread"]);
        let old = s(&l["id"]);
        let mut how = format!(
            "{} {}",
            if n(&l["runs"]) > 0 {
                "resume"
            } else {
                "new session"
            },
            s(&l["session_id"])
        );
        if l["kind"] == "mail" {
            target = self.mail_lane();
            if target["id"] != old {
                summary = Some(self.summary(tid));
                how = format!(
                    "{old} is no longer the mail lane: {} with the ledger summary of {tid}",
                    s(&target["id"])
                )
            }
        } else if l["status"] == "closed" || l["kind"] == "reflex" && self.old(&l) {
            target = self.new_lane("reflex", json!({"thread":tid}));
            self.state["threads"][tid]["lane"] = target["id"].clone();
            self.save();
            summary = Some(self.summary(tid));
            how = format!(
                "{old} {}: fresh lane {} on {tid} with the ledger summary",
                if l["status"] == "closed" {
                    "is closed"
                } else {
                    "is too old"
                },
                s(&target["id"])
            )
        }
        let lane = s(&target["id"]);
        let mut d = json!({"mail_id":m,"decision":s(&ev["decision"]),"note":ev["note"],"origin":origin["id"],"item":w["item"].as_str().or_else(||yes(&ev["mail_from"]).then_some("card")),"title":if yes(&ev["title"]){s(&ev["title"])}else{s(&w["title"])},"card":clip_card(card),"from":peer});
        if waive {
            d["no_reply"] = json!(true)
        } else if w["item"] != "lane_item" && yes(&ev["delivery"]) {
            d["delivery"] = ev["delivery"].clone()
        }
        ev["decided"] = d.clone();
        ev["klass"] = json!(or(&origin["class"], "peer"));
        ev["trigger"] = json!(or(
            &w["cls"],
            if target["kind"] == "mail" {
                "mail"
            } else {
                "peer"
            }
        ));
        ev["cls"] = ev["trigger"].clone();
        ev["synthetic"] = json!(decision_run(ev, &d, &target));
        let original = self.ev(s(&origin["id"]));
        let mut duties = vec![json!({"kind":"joey","level":"line"})];
        let mut moved = vec![];
        for o in obs(&original)
            .iter()
            .filter(|o| main_debt(&original, o) && (o["kind"] != "peer" || w["item"] != "card"))
        {
            moved.push(o["id"].clone());
            if o["kind"] == "peer" {
                duties.push(some(json!({"kind":"peer","level":"answer","to":o["to"],"req":o["req"],"mail_id":o["mail_id"]})))
            } else if o["kind"] == "receipt" {
                duties.push(json!({"kind":"receipt","level":"run","run_id":o["run_id"]}))
            }
        }
        let mut f = json!({"class":ev["klass"],"owner":lane,"lane":lane,"thread":target["thread"],"from":ev["from"],"text":cut(s(&ev["text"]),300),"outcome":"normal","decision":d["decision"],"decision_note":d["note"],"decision_mail_id":m,"decision_of":origin["id"]});
        if summary.as_ref().is_some_and(|s| !s.is_empty()) {
            f["resumed_from"] = json!(old)
        }
        self.store_obs(&id, duties, f);
        if !original.is_null() {
            let mut waits = arr(&original["waits"]).to_vec();
            for w in waits.iter_mut().filter(|w| w["mail_id"] == m) {
                w["decided"] = json!({"decision":d["decision"],"at":iso(self.now),"event":id})
            }
            let mut os = obs(&original).to_vec();
            for o in &mut os {
                if moved.contains(&o["id"]) {
                    extend(
                        o,
                        json!({"state":"merged","into":id,"by":format!("decision #{m}")}),
                    )
                }
                if !waits.iter().any(pending) && o["kind"] == "main" && o["state"] == "open" {
                    extend(
                        o,
                        json!({"state":"met","by":format!("main (mailbox_decide #{m}, handed to {id})")}),
                    )
                }
            }
            self.store_obs(s(&origin["id"]), os, json!({"waits":waits}));
            let suffix = if moved.is_empty() {
                String::new()
            } else {
                format!(
                    "；主線在這件事上欠的（{} 項）跟著交過去，主線不用再回報",
                    moved.len()
                )
            };
            self.ledger(json!({"lane":"router","thread":origin["thread"],"event":origin["id"],"kind":"action","text":format!("主線回了信箱 #{m} 的決定（{}）：交給 {id} 照決定做完{suffix}。",words(&d)),"refs":{"mail_id":m,"decision":d["decision"],"to_event":id,"moved":moved}}));
        }
        if w["item"] == "lane_item" {
            self.send("checkOffLaneItem",json!({"event":id,"thread":target["thread"],"body":{"name":"mailbox_check","args":{"id":m},"lane":lane}}));
        }
        if self.running.contains_key(lane) {
            how = format!("queued behind the running run; then {how}")
        }
        self.enqueue(ev, lane, 5, summary);
        json!({"rule":"mail-decision","target":"lane","lane":lane,"thread":target["thread"],"note":format!("mail #{m} decided ({}) → {lane}: {how}",s(&d["decision"]))})
    }
    pub fn check_off_result(&mut self, job: &V, result: &V) {
        let m = n(&job["body"]["args"]["id"]);
        let ok = !result.is_null() && !yes(&result["isError"]);
        let status = if ok {
            "好了".into()
        } else {
            format!(
                "沒有勾掉：{}",
                or(&result["text"], "the agent-inbox daemon did not answer")
            )
        };
        self.ledger(json!({"lane":"router","thread":job["thread"],"event":job["event"],"kind":"action","text":format!("勾掉信箱 #{m}（分身放的件，主線已決定）：{status}"),"refs":{"mail":m,"check_off":if ok{"ok"}else{"failed"}}}))
    }
    pub fn mail_checked(&mut self, m: i64, by: &str) -> usize {
        let main = by == "main";
        if main {
            self.send("mainMailHandled", json!([m, "mailbox_check"]));
        }
        if m <= 0 {
            return 0;
        }
        if main {
            self.send("meetMailAnswer", json!([m, null, "mailbox_check"]));
        }
        let mut count = 0;
        for e in self.ports.rows("event") {
            let mut waits = arr(&e["waits"]).to_vec();
            let mut changed = false;
            for w in waits.iter_mut().filter(|w| w["mail_id"] == m && pending(w)) {
                w["checked"] = json!({"by":by,"at":iso(self.now)});
                changed = true
            }
            if !changed {
                continue;
            }
            let still = waits.iter().any(pending);
            let mut os = obs(&e).to_vec();
            if main && !still {
                for o in os.iter_mut().filter(|o| {
                    o["kind"] == "main" && o["state"] == "open"
                        || o["kind"] != "receipt" && main_debt(&e, o)
                }) {
                    extend(
                        o,
                        json!({"state":"met","by":format!("main (mailbox_check #{m})")}),
                    )
                }
            }
            self.store_obs(s(&e["id"]), os, json!({"waits":waits}));
            let text = if main {
                format!(
                    "主線沒有回決定，自己處理了信箱 #{m}、勾掉了：這件事結掉{}。",
                    if still {
                        "（同一趟的其他卡還在等決定）"
                    } else {
                        ""
                    }
                )
            } else {
                format!("{by} 勾掉了信箱 #{m}：這張卡不再等主線決定。")
            };
            self.ledger(json!({"lane":by,"thread":e["thread"],"event":e["id"],"kind":"fyi","text":text,"refs":{"mail_id":m,"checked_by":by}}));
            count += 1
        }
        count
    }
    pub async fn note_main_mail_checked(&mut self, m: i64) {
        if m > 0 {
            self.ports
                .request("/lanes/mail-checked", json!({"mail_id":m}))
                .await;
        }
    }
    pub fn post_mail_checked(&mut self, body: &V) -> (u16, V) {
        (
            200,
            json!({"ok":true,"settled":self.mail_checked(n(&body["mail_id"]),"main")}),
        )
    }
    pub async fn post_decide(&mut self, gate: Result<(), (u16, V)>, body: Option<V>) -> (u16, V) {
        if let Err(refusal) = gate {
            return refusal;
        }
        let args = body.filter(|b| !b.is_null()).unwrap_or_else(|| json!({}));
        let result = self
            .ports
            .request("mailbox_decide", json!({"args":args,"laneMain":true}))
            .await;
        if let Some(err) = result["error"].as_str() {
            return (
                200,
                json!({"text":format!("tool error: {}",cut(err,200)),"isError":true}),
            );
        }
        (
            200,
            json!({"text":s(&result["content"][0]["text"]),"isError":yes(&result["isError"])}),
        )
    }
}

/// One per inbox. Exclusive access serializes emit and the shared flush.
/// Take owns due events. The 15s first tick and 60s ticks only retry backlog.
pub struct MailEvents {
    pub agent: String,
    pub store: crate::store::Store,
}
impl MailEvents {
    pub async fn flush<P: Ports>(&mut self, p: &mut P) -> crate::Res<usize> {
        let mut count = 0;
        loop {
            let agent = self.agent.clone();
            let row=self.store.call(move|db|{
                use rusqlite::OptionalExtension;
                db.query_row("SELECT ordinal,body FROM lr2_mail_events WHERE agent=?1 ORDER BY ordinal LIMIT 1",[agent],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?))).optional()
            }).await?;
            let Some((ordinal, body)) = row else { break };
            if !yes(&p.request("routeRemote", serde_json::from_str(&body)?).await) {
                break;
            }
            let agent = self.agent.clone();
            self.store
                .call(move |db| {
                    db.execute(
                        "DELETE FROM lr2_mail_events WHERE agent=?1 AND ordinal=?2",
                        rusqlite::params![agent, ordinal],
                    )
                })
                .await?;
            count += 1;
        }
        if count > 0 {
            tracing::info!("mail-events: {count} waiting event(s) handed to the router")
        }
        Ok(count)
    }
    pub async fn emit<P: Ports>(&mut self, p: &mut P, ev: V) -> crate::Res<&'static str> {
        self.flush(p).await?;
        let agent = self.agent.clone();
        let pending = self
            .store
            .call(move |db| {
                db.prepare("SELECT 1 FROM lr2_mail_events WHERE agent=?1 LIMIT 1")?
                    .exists([agent])
            })
            .await?;
        if !pending && yes(&p.request("routeRemote", ev.clone()).await) {
            return Ok("handed");
        }
        let agent = self.agent.clone();
        let id = strval(&ev["id"]);
        let key = id.clone();
        let count = self
            .store
            .call(move |db| {
                db.execute(
                    "INSERT OR IGNORE INTO lr2_mail_events(agent,id,body) VALUES(?1,?2,?3)",
                    rusqlite::params![agent, key, ev.to_string()],
                )?;
                db.query_row(
                    "SELECT count(*) FROM lr2_mail_events WHERE agent=?1",
                    [agent],
                    |r| r.get::<_, i64>(0),
                )
            })
            .await?;
        if count > 500 {
            tracing::warn!("mail-events: {count} events wait for the router")
        }
        tracing::warn!("mail-events: {id} waits (the router did not take it); {count} waiting");
        Ok("queued")
    }
    pub async fn tick<P: Ports>(&mut self, p: &mut P) -> crate::Res<V> {
        Ok(json!({"flushed":self.flush(p).await?,"due":0}))
    }
}
