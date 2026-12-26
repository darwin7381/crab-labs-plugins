use super::*;

pub fn blocked(tok: &V) -> V {
    let mut targets = vec![];
    let mut n = 0;
    for b in list(&tok["blocked"]).iter().filter(|b| !yes(&b["cleared"])) {
        n += 1;
        if !targets.contains(&b["target"]) {
            targets.push(b["target"].clone())
        }
    }
    if n == 0 {
        V::Null
    } else {
        json!({"n":n,"targets":targets})
    }
}
pub fn blocked_line(f: &V) -> String {
    if f.is_null() {
        return String::new();
    }
    let ts = list(&f["targets"]);
    let mut out = format!(
        "〔系統〕這一趟 {} 次寫入或指令被擋：{}",
        f["n"],
        ts.iter().take(3).map(text).collect::<Vec<_>>().join("、")
    );
    if ts.len() > 3 {
        out += &format!(" 等 {} 個", ts.len())
    }
    out
}
pub fn steps_line(steps: &[V]) -> String {
    let undone: Vec<_> = steps
        .iter()
        .enumerate()
        .filter(|(_, v)| !yes(&v["done"]))
        .collect();
    if undone.is_empty() {
        return String::new();
    }
    let names = undone
        .iter()
        .take(3)
        .map(|(i, v)| {
            let mut name = squash(s(&v["step"]));
            if name.chars().count() > 40 {
                name = name.chars().take(39).collect::<String>() + "…";
            }
            format!("第 {} 步「{}」", i + 1, name)
        })
        .collect::<Vec<_>>()
        .join("、");
    let more = if undone.len() > 3 {
        format!(" 等 {} 步", undone.len())
    } else {
        String::new()
    };
    format!(
        "〔系統〕這一趟 {} 步裡 {} 步沒做：{names}{more}",
        steps.len(),
        undone.len()
    )
}
impl Agent {
    pub fn message_written(&self, body: &V, id: &V, conversation: &V, session: &V) {
        if yes(&self.local("laneById", body["sender"].clone())) {
            self.local(
                "botmsgs.set",
                json!([format!("onsen:{}", text(id)), body["sender"]]),
            );
            self.save()
        }
        if yes(&body["turn_id"]) || yes(&body["reply_to_message_id"]) {
            self.local(
                "claims.reply",
                json!([
                    body["turn_id"],
                    conversation,
                    id,
                    session,
                    body["reply_to_message_id"]
                ]),
            );
        }
    }
}
impl Run<'_> {
    pub fn render_line(&self, e: &V, decision: bool, ob: &V, line: &str, outcome: &str) -> V {
        let cls = if e.is_null() || e["id"] == *self.id() {
            &self.tok["cls"]
        } else {
            or(&e["class"], &self.tok["cls"])
        };
        let profile = self.local("notify_profile", V::Null);
        let tiered = profile.as_str().unwrap_or_else(|| {
            self.conf
                .lanes_notify_profile
                .as_deref()
                .unwrap_or("default")
                .trim()
        }) != "default";
        let (mut tier, mut rule) = ("push".to_owned(), "profile.default".to_owned());
        if tiered {
            let n = self.local("router.notify", V::Null);
            let row = &n["classes"][s(cls)];
            let col = if decision { "escalated" } else { "plain" };
            tier = or(row, &n["default"])[col]
                .as_str()
                .unwrap_or("push")
                .to_owned();
            rule = if row.is_null() {
                format!("default.{col}")
            } else {
                format!("classes.{}.{col}", text(cls))
            };
            let lim = &n["limits"];
            let exempt = decision && lim["cap_exempt_escalated"] != false
                || list(&lim["cap_exempt_classes"]).contains(cls);
            let cap = &lim["push_per_thread"];
            if tier == "push" && yes(cap) && !exempt {
                let win = lim["window_minutes"].as_i64().unwrap_or(10);
                let now = self.now();
                if list(&self.local("pushes", self.lane["thread"].clone()))
                    .iter()
                    .filter(|t| now - num(t) < win * 60000)
                    .count() as i64
                    >= num(cap)
                {
                    tier = lim["over_limit_tier"]
                        .as_str()
                        .unwrap_or("silent")
                        .to_owned();
                    rule += &format!("+cap({cap}/{win}min)")
                }
            }
            if !decision && tier == "push" && (yes(&ob["rang"]) || yes(&self.tok["followup"])) {
                tier = "silent".into();
                rule += if yes(&ob["rang"]) {
                    "+rang-at-due"
                } else {
                    "+followup-quiet"
                };
            }
        }
        let routine = !decision
            && outcome == "normal"
            && matches!(s(&e["class"]), "scheduled" | "followup" | "alert" | "peer")
            && !yes(&self.tok["critical"]);
        let first = line
            .split('\n')
            .map(str::trim)
            .find(|x| !x.is_empty())
            .unwrap_or(line);
        if routine && first != line.trim() {
            rule += "+one-line";
        }
        json!({"tier":tier,"rule":rule,"body":if routine{cut(first,400)}else{line}})
    }
    fn reply_anchor(&self) -> V {
        let latest = self.local("syncSteer.replyEvent", self.tok.clone());
        let ev = or(&latest, self.primary());
        let id = text(&ev["meta"]["message_id"]);
        let chat = &ev["meta"]["chat_id"];
        if ev["source"] != "telegram"
            || !digits(&id)
            || !chat.is_null()
                && self
                    .conf
                    .owner_chat
                    .as_ref()
                    .is_some_and(|c| *c != text(chat))
        {
            return V::Null;
        }
        json!(id.parse::<u64>().ok())
    }
    pub async fn flush_held(&mut self) -> String {
        let h = self.tok["heldLine"].take();
        if h.is_null() {
            return String::new();
        }
        match self.send_line(&h).await {
            Ok(s) => format!("The line you sent before: {s}"),
            Err(e) => format!("The line you sent before did not go out: {e}"),
        }
    }
    pub async fn send_line(&mut self, h: &V) -> Answer {
        let (ev, r, decision, to) = (&h["evId"], &h["r"], yes(&h["decision"]), s(&h["toJoey"]));
        let b = blocked(self.tok);
        let sl = steps_line(list(&self.tok["stepList"]));
        let facts = [blocked_line(&b), sl.clone()]
            .into_iter()
            .filter(|s| !s.is_empty())
            .map(|s| format!("\n{s}"))
            .collect::<String>();
        let tier = s(&r["tier"]);
        let mut rec = json!({"lane":self.lane["id"],"thread":self.lane["thread"],"event":ev,"class":h["cls"]});
        if decision {
            self.logos("lane.escalate", mix(rec.clone(), json!({"to":"joey"})))
        }
        let mut refs = json!({"class":h["cls"],"trigger":self.tok["trigger"],"escalated":decision,"tier":tier,"tier_rule":r["rule"]});
        if decision {
            refs["ask"] = json!(true)
        }
        rec = mix(rec, refs.clone());
        if decision && yes(&h["raised"]) {
            refs["raised"] = json!("line→decision")
        } else if !decision {
            copy(&mut refs, h, &["outcome"])
        }
        if !b.is_null() {
            refs["blocked"] = b
        }
        if !sl.is_empty() {
            refs["steps_line"] = json!(sl)
        }
        let note = |agent: &Agent, refs: V| {
            agent.local("ledger",json!({"lane":rec["lane"],"thread":rec["thread"],"event":ev,"kind":"notify","text":format!("[{tier}] {}{facts}",cut(to,if decision{1000}else{400})),"refs":refs,"detail":self.lane["transcript"]}));
        };
        if tier == "ledger" {
            self.tok["reported"] = json!(true);
            if decision {
                self.tok["askedJoey"] = json!(true)
            }
            self.result(ev, &h["obId"], true, json!({"ref":"ledger"}));
            note(self, refs);
            self.logos("lane.notify", rec);
            return Ok(if decision {
                "recorded in the ledger (this kind of notice never reaches Joey)"
            } else {
                "recorded in the ledger"
            }
            .into());
        }
        let held = self
            .links
            .call(
                "pushJoey",
                json!([
                    self.lane,
                    format!("{}{facts}", s(&r["body"])),
                    tier == "silent",
                    self.reply_anchor(),
                    self.event(ev)["owner"]
                ]),
            )
            .await;
        let id = &held["id"];
        let (pending, status) = if yes(&held["spooled"]) {
            (
                json!(format!("spool:{}", text(&held["spooled"]))),
                json!({"spooled":held["spooled"]}),
            )
        } else if yes(&held["said"]) {
            (json!("onsen"), json!({"onsen_first":"telegram-pending"}))
        } else {
            (V::Null, json!({}))
        };
        let reference = or(id, &pending);
        self.result(
            ev,
            &h["obId"],
            !reference.is_null(),
            json!({"ref":reference,"why":"the Telegram send failed"}),
        );
        if !id.is_null() {
            refs["message_id"] = id.clone()
        }
        refs["delivered"] = json!(!reference.is_null() && !yes(&held["spooled"]));
        note(self, mix(refs, status.clone()));
        if reference.is_null() {
            return Err(format!(
                "send failed: Joey did not get it; the {} is still owed ({} again)",
                if decision { "question" } else { "line" },
                if decision { "ask" } else { "send it" }
            ));
        }
        self.tok["reported"] = json!(true);
        if decision {
            self.tok["askedJoey"] = json!(true)
        }
        let waiter = self.local(
            "chatWaiter",
            json!([self.conf.owner_chat, self.event(ev)["onsen_items"]]),
        );
        if yes(&waiter) {
            self.promise(&waiter, &h["text"], ev, reference, false)
        }
        if tier == "push" {
            let now = self.now();
            let mut window: Vec<_> = list(&self.local("pushes", self.lane["thread"].clone()))
                .iter()
                .filter(|v| now - num(v) < 3600000)
                .cloned()
                .collect();
            window.push(json!(now));
            self.local("pushes.set", json!([self.lane["thread"], window]));
        }
        self.save();
        if !id.is_null() {
            rec["message_id"] = id.clone()
        }
        self.logos("lane.notify", mix(rec, status));
        if yes(&held["said"]) {
            return Ok(text(&held["said"]));
        }
        let id = text(id);
        if decision {
            return Ok(format!("sent to Joey (message_id {id}). The main will read it in its next digest; do not hand it to the main as well."));
        }
        let topic = if yes(&self.lane["topic"]) {
            format!(", topic {}", text(&self.lane["topic"]))
        } else {
            String::new()
        };
        let routine = if r["body"] != to {
            "; a routine event with a normal outcome reaches him as its first line, the whole text is in the ledger"
        } else {
            ""
        };
        Ok(format!("sent to Joey (message_id {id}{topic}{routine})"))
    }
}
