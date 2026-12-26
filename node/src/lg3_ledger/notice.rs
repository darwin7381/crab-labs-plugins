//! A51. Receives a line after the A89 checks.
use super::{lane::*, *};
fn steps_line(steps: &[Value]) -> String {
    let left = steps
        .iter()
        .enumerate()
        .filter(|(_, x)| !yes(&x["done"]))
        .collect::<Vec<_>>();
    if left.is_empty() {
        return String::new();
    }
    let lines = left
        .iter()
        .take(3)
        .map(|(i, x)| {
            let mut name = flat(s(&x["step"]));
            if name.chars().count() > 40 {
                name = name.chars().take(39).collect::<String>() + "…"
            }
            format!("第 {} 步「{name}」", i + 1)
        })
        .collect::<Vec<_>>()
        .join("、");
    let more = if left.len() > 3 {
        format!(" 等 {} 步", left.len())
    } else {
        String::new()
    };
    format!(
        "〔系統〕這一趟 {} 步裡 {} 步沒做：{lines}{more}",
        steps.len(),
        left.len()
    )
}
pub fn decision_words(d: &Value) -> String {
    match s(&d["decision"]) {
        "changed" => format!("改成：{}", s(&d["note"]).trim()),
        "declined" => "不做".into(),
        "as_recommended" => "照建議".into(),
        x => x.into(),
    }
}
fn severity(o: &str) -> u8 {
    match o {
        "changed" => 1,
        "failed" => 2,
        _ => 0,
    }
}
impl Lane {
    pub fn joey_event(&self) -> String {
        self.run_ids()
            .into_iter()
            .rev()
            .find(|id| id != self.id() && open(self.event(id)).any(|o| o["kind"] == "joey"))
            .unwrap_or_else(|| self.id().into())
    }
    pub fn scheduled(&self) -> bool {
        self.tok["cls"] == "scheduled" && !yes(&self.tok["followup"])
    }
    fn render_line(&self, e: &Value, decision: bool, rang: bool, text: &str, shown: &str) -> Value {
        let cls = if !e.is_null() && e["id"] != self.tok["evId"] && !e["class"].is_null() {
            s(&e["class"])
        } else {
            s(&self.tok["cls"])
        };
        let (mut tier, mut rule) = ("push", "profile.default".to_string());
        if self.cfg["profile"] == "tiered" {
            let n = &self.cfg["notify"];
            let row = &n["classes"][cls];
            let col = if decision { "escalated" } else { "plain" };
            let r = if row.is_null() { &n["default"] } else { row };
            tier = r[col].as_str().unwrap_or("push");
            rule = if row.is_null() {
                format!("default.{col}")
            } else {
                format!("classes.{cls}.{col}")
            };
            let lim = &n["limits"];
            let exempt = decision && lim["cap_exempt_escalated"] != false
                || entries(&lim["cap_exempt_classes"]).iter().any(|v| v == cls);
            if tier == "push" && yes(&lim["push_per_thread"]) && !exempt {
                let w = lim["window_minutes"].as_i64().unwrap_or(10);
                let count = entries(&self.state["pushes"][s(&self.lane["thread"])])
                    .iter()
                    .filter(|t| self.now() - t.as_i64().unwrap_or(0) < w * 60000)
                    .count();
                if count >= lim["push_per_thread"].as_u64().unwrap_or(0) as usize {
                    tier = lim["over_limit_tier"].as_str().unwrap_or("silent");
                    rule += &format!("+cap({}/{w}min)", lim["push_per_thread"])
                }
            }
            if !decision && tier == "push" && (rang || yes(&self.tok["followup"])) {
                tier = "silent";
                rule += if rang {
                    "+rang-at-due"
                } else {
                    "+followup-quiet"
                }
            }
        }
        let routine = !decision
            && shown == "normal"
            && matches!(s(&e["class"]), "scheduled" | "followup" | "alert" | "peer")
            && !yes(&self.tok["critical"]);
        let first = text
            .lines()
            .map(str::trim)
            .find(|x| !x.is_empty())
            .unwrap_or(text);
        if routine && first != text.trim() {
            rule += "+one-line"
        }
        json!({"tier":tier,"rule":rule,"body":if routine{cut(first,400)}else{text.to_string()},"cls":cls})
    }
    fn request_line(
        &mut self,
        id: &str,
        tool: &str,
        a: &Value,
        text: &str,
        decision: bool,
        shown: &str,
    ) -> Result<Value, String> {
        let mut e = self.event(id).clone();
        if e.is_null() {
            return Ok(json!({}));
        }
        let mut os = obs(&e).to_vec();
        let pos = os.iter().position(|o| o["kind"] == "joey");
        let mut o = pos.map(|i| os[i].clone()).unwrap_or(Value::Null);
        let out = a["outcome"].as_str().unwrap_or("normal");
        let level = if decision { "decision" } else { "line" };
        let service = flat(&js(&a["service"])).to_lowercase();
        let subject = format!("{service}/{}", flat(&js(&a["check"])).to_lowercase());
        let last = if !service.is_empty() && !decision && e["class"] != "joey" {
            self.events
                .iter()
                .filter(|ev| ev["class"] != "joey")
                .flat_map(|ev| obs(ev).iter().map(move |x| (ev, x)))
                .filter(|(_, x)| {
                    x["kind"] == "joey" && x["state"] == "met" && x["subject"] == subject
                })
                .max_by_key(|(_, x)| s(&x["met_at"]))
        } else {
            None
        };
        let mut refused = String::new();
        let mut raised = false;
        if let Some((prev, _)) = last.filter(|(_, x)| {
            x["outcome"].as_str().unwrap_or("normal") == out
                && !matches!(s(&o["state"]), "requested" | "handed")
        }) {
            let lane = if yes(&prev["lane"]) {
                format!(", {}", js(&prev["lane"]))
            } else {
                String::new()
            };
            let said = if yes(&prev["said"]) {
                format!(": 「{}」", cut(&js(&prev["said"]), 160))
            } else {
                String::new()
            };
            let into = js(&prev["id"]);
            refused=format!("Joey already has a line about {subject} with outcome {out} (event {into}{lane}{said}); one line per matter: another only when the outcome changed");
            if pos.is_none() {
                o = json!({"id":self.ob("joey"),"kind":"joey","level":"line","state":"open","subject":subject})
            }
            if o["state"] == "open" {
                extend(&mut o, json!({"state":"merged","into":into,"by":"matter"}))
            }
        } else if pos.is_none() && !decision && out == "normal" && e["class"] != "joey" {
            refused="this event owes Joey no line, and your line reports nothing new since the last run (a routine check tells him only when something changed, a part reports to the main): it goes in your receipt, not to Joey".into()
        } else if pos.is_none() {
            raised = true;
            o = json!({"id":self.ob("joey"),"kind":"joey","level":level,"state":"open"})
        } else if o["state"] == "handed"
            || os.iter().find(|x| x["kind"] == "main").is_some_and(owing)
        {
            refused=if os.iter().any(|x|x["kind"]=="main"&&yes(&x["defer"])&&!yes(&x["woke"])&&owing(x)){"this matter waits on the main's decision in its mailbox (a card that can wait; the main is not woken for it): the run that finishes it after the decision tells Joey, once. Put what you did in your receipt"}else{"this event is handed to the main: the main reports to Joey"}.into()
        } else if o["state"] == "requested" {
            refused = "a line about this event is being sent to Joey right now".into()
        } else if o["state"] == "met"
            && self.lane["kind"] == "worker"
            && !self.lane["topic"].is_null()
            && !decision
            && o["level"] == "line"
        {
        } else if o["state"] == "met"
            && (o["level"] == "decision"
                || !decision
                    && o["level"] == "line"
                    && out == o["outcome"].as_str().unwrap_or("normal"))
        {
            refused = if o["level"] == "decision" {
                "Joey was already asked to decide this event (ask_joey); one ask per event".into()
            } else {
                format!("Joey already has his line for this event (outcome {}); one message per event: another line only when the outcome changed (put anything more in your receipt)",o["outcome"].as_str().unwrap_or("normal"))
            }
        } else if matches!(s(&o["state"]), "dropped" | "merged") {
            refused = format!("this event's line was {}", s(&o["state"]));
            if yes(&o["into"]) {
                refused += &format!(" into {}", s(&o["into"]))
            }
        } else {
            raised = o["state"] == "met"
        }
        if refused.is_empty() {
            let mut prev = json!({});
            for k in ["state", "level", "outcome", "by"] {
                if let Some(v) = o.get(k) {
                    prev[k] = v.clone()
                }
            }
            extend(
                &mut o,
                json!({"prev":prev,"state":"requested","level":level,"by":tool}),
            );
            remove(&mut o, "failed");
            if pos.is_some() {
                o["outcome"] = json!(out)
            }
            if !service.is_empty() {
                o["subject"] = json!(subject)
            }
            let r = self.render_line(&e, decision, false, text, shown);
            let outcome = if severity(out) > severity(s(&e["outcome"])) {
                out
            } else {
                e["outcome"].as_str().unwrap_or("normal")
            }
            .to_string();
            extend(
                &mut e,
                json!({"tool":tool,"refused":null,"refused_kind":null,"outcome":outcome,"said":cut(text,200),"joey_tier":r["tier"]}),
            );
        } else {
            extend(
                &mut e,
                json!({"tool":tool,"refused":refused,"refused_kind":"joey"}),
            )
        }
        if let Some(i) = pos {
            os[i] = o.clone()
        } else if !o.is_null() {
            os.push(o.clone())
        }
        e["obligations"] = json!(os);
        self.save(e);
        if !refused.is_empty() {
            return Err(format!("refused: {refused}. {}", open_text(self.event(id))));
        }
        Ok(json!({"ob":o,"raised":raised}))
    }
    pub async fn notify(
        &mut self,
        a: &Value,
        text: &str,
        decision: bool,
        shown: &str,
    ) -> Result<String, String> {
        let id = self.joey_event();
        let full = if yes(&self.tok["decision"]) {
            format!(
                "照主線的決定（{}）：{text}",
                decision_words(&self.tok["decision"])
            )
        } else {
            text.into()
        };
        let tool = if decision { "ask_joey" } else { "notify_joey" };
        let v = match self.request_line(&id, tool, a, &full, decision, shown) {
            Ok(v) => v,
            Err(mut reason) => {
                if reason.starts_with("refused: Joey already has a line about") {
                    self.tok["notifyDeduped"] = json!(true);
                    self.tok["reported"] = json!(true);
                    reason+="（Joey 已經收過同一則，這一步算做了：receipt 的 steps 裡回報 Joey 的那一步填 done=true。）";
                }
                return Ok(reason);
            }
        };
        let r = self.render_line(
            self.event(&id),
            decision,
            yes(&v["ob"]["rang"]),
            &full,
            shown,
        );
        let h = json!({"evId":id,"obId":v["ob"]["id"],"r":r,"toJoey":full,"text":text,"decision":decision,"raised":v["raised"],"outcome":a["outcome"],"cls":r["cls"]});
        if self.scheduled()
            && !decision
            && r["tier"] != "ledger"
            && !yes(&self.tok["receipt"])
            && id == self.id()
        {
            self.tok["heldLine"] = h;
            self.tok["reported"] = json!(true);
            self.io.write(
                "lane.notify_held",
                &json!({"lane":self.lane["id"],"run":self.tok["runId"],"event":id}),
            );
            return Ok("held for your receipt: this line goes to Joey when you file the receipt of this run (receipt(run_id, outcome, steps)), with the system's line on the steps not done, if any. Do not send it again; file the receipt now.".into());
        }
        self.send_line(h).await
    }
    pub async fn flush_held(&mut self) -> String {
        if !yes(&self.tok["heldLine"]) {
            return String::new();
        }
        let h = self
            .tok
            .as_object_mut()
            .unwrap()
            .remove("heldLine")
            .unwrap();
        match self.send_line(h).await {
            Ok(t) => format!("The line you sent before: {t}"),
            Err(e) => format!("The line you sent before did not go out: {e}"),
        }
    }
    async fn send_line(&mut self, h: Value) -> Result<String, String> {
        let (r, ev, d, full) = (&h["r"], s(&h["evId"]), yes(&h["decision"]), s(&h["toJoey"]));
        let tier = s(&r["tier"]);
        let ledger = tier == "ledger";
        let mut facts = String::new();
        let mut refs = json!({"class":h["cls"],"trigger":self.tok["trigger"],"escalated":d,"tier":tier,"tier_rule":r["rule"]});
        if d {
            refs["ask"] = json!(true);
            if yes(&h["raised"]) {
                refs["raised"] = json!("line→decision")
            }
            self.io.write("lane.escalate",&json!({"lane":self.lane["id"],"thread":self.lane["thread"],"event":ev,"class":h["cls"],"to":"joey"}))
        } else if !h["outcome"].is_null() {
            refs["outcome"] = h["outcome"].clone()
        }
        if let Some((b, line)) = self.blocked() {
            refs["blocked"] = b;
            facts += &format!("\n{line}")
        }
        let sl = steps_line(entries(&self.tok["stepList"]));
        if !sl.is_empty() {
            refs["steps_line"] = json!(sl);
            facts += &format!("\n{sl}")
        }
        let mut e = self.event(ev).clone();
        let mut sent = Value::Null;
        let reference = if ledger {
            Some("ledger".to_string())
        } else {
            self.io.write("sync_steer", &self.tok["lane"]);
            let q = &self.queue[self.id()];
            let last = entries(&q["steered"]).last().unwrap_or(&q["ev"]);
            let meta = &last["meta"];
            let mid = js(&meta["message_id"]);
            let reply = if last["source"] == "telegram"
                && mid.bytes().all(|b| b.is_ascii_digit())
                && (meta["chat_id"].is_null()
                    || !yes(&self.cfg["joey_chat"])
                    || js(&meta["chat_id"]) == js(&self.cfg["joey_chat"]))
            {
                mid.parse::<u64>().ok()
            } else {
                None
            };
            let owner = if obs(&e).iter().any(|o| o["kind"] == "main") {
                json!("主線")
            } else if obs(&e).iter().any(|o| {
                o["kind"] == "joey"
                    && o["level"] == "decision"
                    && matches!(s(&o["state"]), "met" | "requested")
            }) {
                json!("Joey 決定")
            } else {
                self.io.lookup("lane_label", &e["owner"])
            };
            sent=self.io.send("push_joey",json!({"lane":self.lane,"body":format!("{}{facts}",s(&r["body"])),"silent":tier=="silent","reply_to":reply,"owner":owner})).await?;
            let pending = if yes(&sent["spooled"]) {
                refs["spooled"] = sent["spooled"].clone();
                Some(format!("spool:{}", js(&sent["spooled"])))
            } else if yes(&sent["said"]) {
                refs["onsen_first"] = json!("telegram-pending");
                Some("onsen".into())
            } else {
                None
            };
            let id = sent.get("id").filter(|x| !x.is_null()).map(js).or(pending);
            refs["message_id"] = sent["id"].clone();
            refs["delivered"] = json!(id.is_some() && !yes(&sent["spooled"]));
            id
        };
        if let Some(o) = e
            .get_mut("obligations")
            .and_then(Value::as_array_mut)
            .and_then(|os| {
                os.iter_mut()
                    .find(|o| o["id"] == h["obId"] && o["state"] == "requested")
            })
        {
            if let Some(id) = &reference {
                extend(o, json!({"state":"met","ref":id,"met_at":iso(self.now())}));
                remove(o, "failed")
            } else {
                let prev = o["prev"].clone();
                for k in ["state", "level", "outcome", "by"] {
                    remove(o, k)
                }
                extend(o, prev);
                o["failed"] = json!("the Telegram send failed")
            }
            remove(o, "prev");
            e["tool"] = json!(if reference.is_some() {
                "delivered"
            } else {
                "not-delivered"
            });
            self.save(e)
        }
        self.io.write("ledger",&json!({"lane":self.lane["id"],"thread":self.lane["thread"],"event":ev,"kind":"notify","text":format!("[{tier}] {}{facts}",cut(full,if d{1000}else{400})),"refs":refs,"detail":self.lane["transcript"]}));
        let Some(reference) = reference else {
            return Err(format!(
                "send failed: Joey did not get it; the {} is still owed ({} again)",
                if d { "question" } else { "line" },
                if d { "ask" } else { "send it" }
            ));
        };
        self.tok["reported"] = json!(true);
        if d {
            self.tok["askedJoey"] = json!(true)
        }
        if !ledger {
            self.io.write("promise_check",&json!({"who":self.lane["id"],"ev":ev,"text":h["text"],"thread":self.lane["thread"],"ref":reference,"detail":self.lane["transcript"]}));
            if tier == "push" {
                let now = self.now();
                let thread = s(&self.lane["thread"]);
                push(&mut self.state["pushes"], thread, json!(now));
                self.state["pushes"][thread]
                    .as_array_mut()
                    .unwrap()
                    .retain(|v| now - v.as_i64().unwrap_or(0) < 3600000);
            }
            self.io.write("state", &self.state)
        }
        let mut rec = json!({"lane":self.lane["id"],"thread":self.lane["thread"],"event":ev});
        extend(&mut rec, refs);
        self.io.write("lane.notify", &rec);
        if ledger {
            return Ok(if d {
                "recorded in the ledger (this kind of notice never reaches Joey)"
            } else {
                "recorded in the ledger"
            }
            .into());
        }
        if yes(&sent["said"]) {
            return Ok(js(&sent["said"]));
        }
        let id = js(&sent["id"]);
        if d {
            return Ok(format!("sent to Joey (message_id {id}). The main will read it in its next digest; do not hand it to the main as well."));
        }
        let topic = if yes(&self.lane["topic"]) {
            format!(", topic {}", js(&self.lane["topic"]))
        } else {
            String::new()
        };
        let suffix = if r["body"] != full {
            "; a routine event with a normal outcome reaches him as its first line, the whole text is in the ledger"
        } else {
            ""
        };
        Ok(format!("sent to Joey (message_id {id}{topic}{suffix})"))
    }
}
