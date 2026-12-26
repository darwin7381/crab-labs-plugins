//! A57. Rotation at a quiet boundary and the one permitted budget retry.
use super::{lane::*, *};
pub struct Limits {
    tokens: i64,
    fresh: i64,
    budget: i64,
    age: i64,
}
impl Default for Limits {
    fn default() -> Self {
        Self {
            tokens: 600000,
            fresh: 100000,
            budget: 1000000,
            age: 86400000,
        }
    }
}
impl Limits {
    pub fn from(a: &crate::config::AgentConf) -> Self {
        let d = Self::default();
        Self {
            tokens: a.lanes_mail_rotate_tokens.unwrap_or(d.tokens),
            fresh: a.lanes_mail_rotate_fresh.unwrap_or(d.fresh),
            budget: a.lanes_thread_budget.unwrap_or(d.budget),
            age: a.lanes_resume_max_age_ms.unwrap_or(d.age),
        }
    }
}
fn number(v: &Value) -> i64 {
    v.as_i64().unwrap_or(0)
}
fn step_line(t: &Value) -> String {
    let mut name = s(&t["name"]).replacen("mcp__lane__", "lane:", 1);
    let input = &t["input"];
    let arg = ["command", "file_path", "query", "text"]
        .iter()
        .map(|k| &input[k])
        .find(|v| !v.is_null())
        .map(js)
        .unwrap_or_else(|| {
            if input.as_object().is_some_and(|o| !o.is_empty()) {
                input.to_string()
            } else {
                String::new()
            }
        });
    if !arg.is_empty() {
        name += &format!(" \u{60}{}\u{60}", cut(&flat(&arg), 120))
    }
    if t["result"].is_null() {
        return name + " → （沒有結果：死在這一步）";
    }
    let result = cut(s(&t["result"]), 160);
    format!(
        "{name} → {}{}",
        if yes(&t["error"]) { "（錯誤）" } else { "" },
        if result.is_empty() {
            "（空）"
        } else {
            &result
        }
    )
}
impl Lane {
    fn last_fresh(&self, l: &Value) -> i64 {
        if number(&l["runs"]) == 0 {
            return 0;
        }
        l["last_fresh"].as_i64().unwrap_or_else(|| {
            let x = self.io.lookup("last_fresh", &l["id"]);
            if yes(&x["error"]) {
                tracing::warn!("lanes: last exit unavailable: {}", s(&x["error"]))
            }
            number(&x)
        })
    }
    fn used(&self, l: &Value) -> i64 {
        number(&self.state["threads"][s(&l["thread"])]["fresh"])
    }
    fn rotation(&self, l: &Value, d: &Limits) -> Option<String> {
        if l["kind"] != "mail" || l["status"] == "closed" {
            return None;
        }
        let (used, last, t) = (self.used(l), self.last_fresh(l), s(&l["thread"]));
        if d.tokens > 0 && used >= d.tokens {
            Some(format!(
                "thread {t} used {used} fresh tokens (≥ LANES_MAIL_ROTATE_TOKENS {})",
                d.tokens
            ))
        } else if d.fresh > 0 && last >= d.fresh {
            Some(format!(
                "its last run used {last} fresh tokens (≥ LANES_MAIL_ROTATE_FRESH {})",
                d.fresh
            ))
        } else if d.budget > 0 && used >= d.budget {
            Some(format!(
                "thread {t} used {used} fresh tokens (≥ the thread budget {})",
                d.budget
            ))
        } else {
            None
        }
    }
    fn retire(&mut self, id: &str, why: &str, at: &str, to: Option<&str>) {
        let now = iso(self.now());
        let l = &mut self.state["lanes"][id];
        l["status"] = json!("closed");
        if l["closed_at"].is_null() {
            l["closed_at"] = json!(now)
        }
        l["rotated"] = json!({"why":why,"at":l["closed_at"],"where":at});
        let l = l.clone();
        let used = self.used(&l);
        self.io.write("state", &self.state);
        self.io.write("lanes",&json!({"lane":id,"kind":"mail_lane_rotated","why":why,"where":at,"thread":l["thread"],"thread_fresh":used,"last_fresh":(number(&l["runs"])>0).then(||self.last_fresh(&l)),"runs":l["runs"],"to":to}));
        self.io.write("ledger",&json!({"lane":"router","thread":l["thread"],"kind":"lane_lifecycle","text":format!("讀信線 {id} 換新（{why}）：下一則信箱事件開新的讀信線，帶這條線的帳本摘要；決定卡和交給主線的事都還在。"),"refs":{"mail_lane_rotated":id,"why":why,"where":at,"thread_fresh":used}}));
        self.io.write(
            "lane.mail_rotated",
            &json!({"lane":id,"why":why,"where":at,"thread":l["thread"]}),
        );
    }
    pub fn rotate_boot(&mut self, d: &Limits) {
        for (id, l) in self.state["lanes"].as_object().cloned().unwrap_or_default() {
            if let Some(why) = self.rotation(&l, d) {
                self.retire(&id, &why, "boot", None)
            }
        }
    }
    pub fn mail_lane(&mut self, d: &Limits) -> Option<Value> {
        let id = js(&self.state["mail_lane"]);
        let prev = self.state["lanes"][&id].clone();
        let busy = yes(&self.io.lookup("running", &json!(id)))
            || self
                .queue
                .as_object()
                .is_some_and(|m| m.values().any(|v| v["lane"] == id && v["state"] != "done"));
        let stale = !busy
            && number(&prev["runs"]) > 0
            && deadline::parse(s(&prev["last"])).is_some_and(|t| self.now() - t > d.age);
        let rotate = if stale || busy {
            None
        } else {
            self.rotation(&prev, d)
        };
        if !prev.is_null() && prev["status"] != "closed" && !stale && rotate.is_none() {
            return Some(prev);
        }
        if stale {
            let now = self.now();
            let l = &mut self.state["lanes"][&id];
            l["status"] = json!("closed");
            l["closed_at"] = json!(iso(now));
            self.io.write("lanes",&json!({"lane":id,"kind":"mail_lane_renewed","why":format!("idle since {}",s(&prev["last"]))}));
        }
        let mut request = json!({"kind":"mail","title":"信箱"});
        if rotate.is_some() || yes(&prev["rotated"]) {
            request["prev_thread"] = prev["thread"].clone()
        }
        let to = self.io.lookup("new_lane", &request);
        let name = to["id"].as_str()?;
        self.state["lanes"][name] = to.clone();
        if let Some(why) = rotate {
            self.retire(&id, &why, "event", Some(name))
        }
        self.state["threads"][s(&to["thread"])]["peer"] = Value::Null;
        self.state["mail_lane"] = json!(name);
        self.io.write("state", &self.state);
        Some(to)
    }
    pub fn route_mail(
        &mut self,
        d: &Limits,
        mut ev: Value,
        verdict: Option<Value>,
    ) -> Option<Value> {
        let l = self.mail_lane(d)?;
        ev["trigger"] = json!("mail");
        ev["cls"] = json!("mail");
        let waiting = self.queue.as_object().and_then(|q| {
            q.values()
                .filter(|x| {
                    x["lane"] == l["id"] && x["state"] == "queued" && !yes(&x["ev"]["decided"])
                })
                .min_by_key(|x| number(&x["enqueued"]))
        });
        let rule = if let Some(v) = &verdict {
            self.io.lookup(
                "wake_rule_tag",
                &json!({"verdict":v,"suffix":waiting.map(|_|"mail-run-waiting")}),
            )
        } else {
            json!("wake-mail")
        };
        let decision = if let Some(w) = waiting {
            let note = format!(
                "a mailbox run of {} is already waiting ({}): it reads the whole mailbox",
                s(&l["id"]),
                s(&w["ev"]["id"])
            );
            self.io.write("record_inbound",&json!({"ev":ev,"owner":"router","lane":l["id"],"fields":{"merged_into":w["ev"]["id"]}}));
            let initial = json!({"rule":rule,"target":"ledger","lane":l["id"],"note":note});
            let recorded = self
                .io
                .lookup("recorded_decision", &json!({"ev":ev,"decision":initial}));
            if recorded.is_null() {
                initial
            } else {
                recorded
            }
        } else {
            self.io
                .lookup("dispatch", &json!({"ev":ev,"lane":l,"rule":rule}))
        };
        let mut row = json!({"event":ev["id"],"source":ev["source"],"from":ev["from"],"text":ev["text"],"rule":decision["rule"],"target":decision["target"],"lane":decision["lane"],"thread":l["thread"],"peer_thread":null,"hop":null,"note":decision["note"],"class":"mail","base_tier":self.io.lookup("tier",&json!("mail")),"btcc_msg_id":ev["btcc_msg_id"],"tg_message_id":null,"wake":"mail","decided_by":if verdict.is_some(){"new"}else{"old"}});
        if let Some(v) = verdict {
            extend(&mut row, self.io.lookup("verdict_row", &v))
        }
        self.io.write("route", &row);
        if yes(&decision["ledgerSummary"]) {
            self.io
                .write("to_main", &json!({"ev":ev,"decision":decision}))
        }
        tracing::info!(
            "lanes: route {} ({} from {}) rule={} → {} {}{}",
            s(&ev["id"]),
            s(&ev["source"]),
            s(&ev["from"]),
            s(&row["rule"]),
            s(&row["target"]),
            s(&row["lane"]),
            if yes(&row["note"]) {
                format!(" — {}", s(&row["note"]))
            } else {
                String::new()
            }
        );
        Some(decision)
    }
    fn move_mail(
        &mut self,
        d: &Limits,
        mut it: Value,
        why: &str,
        steps: Option<&[Value]>,
    ) -> Option<Value> {
        let old = js(&it["lane"]);
        let from = self.state["lanes"][&old].clone();
        if from["status"] != "closed" {
            self.retire(
                &old,
                why,
                if steps.is_some() { "cut" } else { "start" },
                None,
            )
        }
        let to = self.mail_lane(d)?;
        let name = s(&to["id"]);
        let mut summary = vec![];
        if !it["summary"].is_null() {
            summary.push(js(&it["summary"]))
        } else if to["runs"] == 0 && !yes(&to["summary_given"]) {
            summary.push(js(&self.io.lookup("thread_summary", &from["thread"])))
        }
        if let Some(steps) = steps {
            summary.push(format!("〔上一趟（{old}）被對話線的 token 預算中止，這件事交給你重跑一次。它中止前做過的事（照順序）：〕"));
            if steps.is_empty() {
                summary.push("（沒有呼叫任何工具）".into())
            }
            for (i, t) in steps.iter().enumerate() {
                summary.push(format!("{}. {}", i + 1, step_line(t)))
            }
            summary.push("做過的不要再做一次（已回的信不再回、已交給主線的不再交、已告訴 Joey 的不再講）；從還沒做的那一步接著做完。".into());
        }
        if to["runs"] == 0 {
            self.state["lanes"][name]["summary_given"] = json!(true)
        }
        let id = js(&it["ev"]["id"]);
        let mut e = self.event(&id).clone();
        if !e.is_null() {
            extend(
                &mut e,
                json!({"owner":name,"lane":name,"thread":to["thread"],"moved_from":old}),
            );
            self.save(e)
        }
        if yes(&it["ev"]["decided"]) {
            it["ev"]["synthetic"] = self
                .io
                .lookup("decision_run_text", &json!({"ev":it["ev"],"to":to}))
        }
        let mut next = json!({"ev":it["ev"],"lane":name,"state":"queued","attempts":0,"priority":it["priority"],"enqueued":it["enqueued"]});
        let summary = summary
            .into_iter()
            .filter(|t| !t.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        if !summary.is_empty() {
            next["summary"] = json!(summary)
        }
        for k in ["extra", "steered"] {
            if !entries(&it[k]).is_empty() {
                next[k] = it[k].clone()
            }
        }
        self.queue[&id] = next;
        self.io.write("queue_run", &self.queue[&id]);
        self.io.write("lanes",&json!({"lane":old,"kind":"mail_event_moved","event":id,"to":name,"why":why,"cut":steps.is_some()}));
        self.io.write("route",&json!({"event":id,"source":it["ev"]["source"],"from":it["ev"]["from"],"rule":"mail-lane-renewed","target":"lane","lane":name,"thread":to["thread"],"note":format!("{old} renewed ({why}): {name}{}",if steps.is_some(){", the cut run once more"}else{""})}));
        self.io.write("state", &self.state);
        self.io.write("later_pump", &json!(0));
        Some(to)
    }
    pub fn mail_start(&mut self, d: &Limits, it: Value) -> Option<Value> {
        let l = &self.state["lanes"][s(&it["lane"])];
        if yes(&it["reconnect"]) || l["kind"] != "mail" {
            return None;
        }
        let why = l["rotated"]["why"]
            .as_str()
            .map(str::to_owned)
            .or_else(|| self.rotation(l, d))?;
        self.io.write(
            "end_run",
            &json!({"it":it,"reason":"moved","why":format!("mail lane renewed: {why}")}),
        );
        self.move_mail(d, it, &why, None)
    }
    /// The exit owner provides process metrics and already-redacted last text.
    pub fn mail_exit(&mut self, d: &Limits, mut it: Value, mut x: Value, steps: &[Value]) -> bool {
        let reason = js(&x["reason"]);
        let cut_run = matches!(reason.as_str(), "budget" | "cap_turns" | "cap_usd");
        let work = yes(&self.tok["receipt"])
            || yes(&self.tok["handedOver"])
            || entries(&x["closers"])
                .iter()
                .chain(entries(&self.tok["closers"]))
                .any(|t| {
                    matches!(
                        s(t),
                        "receipt" | "notify_joey" | "ask_joey" | "handoff_main"
                    )
                });
        let retry = reason == "budget"
            && self.lane["kind"] == "mail"
            && !work
            && !yes(&it["ev"]["budget_requeued"])
            && !std::iter::once(&it["ev"])
                .chain(entries(&it["extra"]))
                .chain(entries(&it["steered"]))
                .any(|e| !entries(&e["onsen_items"]).is_empty());
        let b = self.blocked().map(|x| x.0).unwrap_or_default();
        let run = js(&self.tok["runId"]);
        extend(
            &mut x,
            json!({"lane":self.lane["id"],"kind":"exit","event":it["ev"]["id"],"run":run,"session_id":self.lane["session_id"],"transcript":self.lane["transcript"],"blocked_n":number(&b["n"]),"blocked_targets":entries(&b["targets"]).iter().take(3).collect::<Vec<_>>(),"steps_marked":number(&self.tok["steps"]["marked"]),"steps_not_done":number(&self.tok["steps"]["notDone"]),"receipt_refused":self.tok.get("receiptRefused").cloned().unwrap_or(json!({"missing_steps":0,"not_done_success":0,"cli_blocked":0}))}),
        );
        let dec = &self.tok["decision"];
        if yes(dec) {
            x["decision"] = dec["decision"].clone();
            x["decision_mail_id"] = dec["mail_id"].clone();
            x["decision_outcome"] = if yes(&self.tok["handedOver"]) {
                json!("handed_back")
            } else if reason == "normal" || cut_run && work {
                json!("done")
            } else if retry {
                json!("requeued")
            } else {
                Value::Null
            };
            if cut_run && work && !yes(&self.tok["handedOver"]) {
                x["decision_outcome_from"] = json!("tools")
            }
        }
        if retry {
            x["requeued"] = json!("fresh mail lane")
        }
        for (k, dest) in [
            ("decideLater", "decide_later_mail_id"),
            ("cardUrgency", "card_urgency"),
        ] {
            let a = entries(&self.tok[k]);
            if !a.is_empty() {
                x[dest] = if a.len() == 1 { a[0].clone() } else { json!(a) }
            }
        }
        self.io.write("lanes", &x);
        self.io.write("lane.exit", &x);
        self.io.write("end_run", &x);
        let t = s(&self.lane["thread"]);
        let total = x["total"].as_i64().unwrap_or(self.used(&self.lane));
        if cut_run {
            let calls = number(&x["calls"]);
            let mut partial = flat(s(&x["last"]));
            if partial.is_empty() {
                let mut names = vec![];
                for tool in entries(&x["tools"]) {
                    if !names.contains(&s(tool)) {
                        names.push(s(tool))
                    }
                }
                if names.is_empty() {
                    names.push("沒有工具")
                }
                partial = format!("（還沒有文字結果；用過 {}）", names.join("、"))
            }
            if !entries(&x["lastResults"]).is_empty() {
                partial += &format!(
                    " 最後的工具結果：{}",
                    entries(&x["lastResults"])
                        .iter()
                        .map(s)
                        .collect::<Vec<_>>()
                        .join(" ｜ ")
                )
            }
            let partial = cut(&partial, 900);
            let (cap,why)=match reason.as_str(){
                "budget"=>("budget",format!("預算：thread {t} 在這一趟的途中用到 {total} token（新的輸入、快取寫入與輸出；快取重讀不算），達到預算 {}，這一趟已經中止（{calls} 次呼叫之後）。",d.budget)),
                "cap_usd"=>("usd",format!("預算：這一趟花到單趟的金額上限（--max-budget-usd {}），已經中止（{calls} 次呼叫）。",js(&x["max_usd"]))),
                _=>("turns",format!("這一趟到了回合上限（--max-turns {}），已經中止（{calls} 次呼叫）。",js(&x["max_turns"])))
            };
            let mut refs = json!({"capped":cap,"run":run,"calls":calls,"tokens_in_run":x["tokens_in"],"fresh_in_run":x["tokens_fresh"],"thread_tokens":self.state["threads"][t]["fresh"],"budget":d.budget,"in_run":cap=="budget","partial":partial});
            if retry {
                refs["requeued"] = json!(true)
            }
            self.audit(
                "stop",
                &format!(
                    "{why}事件 {}（{}）：{}。中止前的結果：{partial}{}",
                    self.id(),
                    js(&it["ev"]["from"]),
                    cut(s(&it["ev"]["text"]), 160),
                    if retry {
                        "。讀信線換新，這件事交給新的讀信線重跑一次（帶這一趟做過的步驟）。"
                    } else {
                        ""
                    }
                ),
                refs.clone(),
            );
            self.io.write("lane.budget_stop", &refs);
        }
        if retry {
            it["ev"]["budget_requeued"] = json!(true);
            let why = format!("the budget cut run {run} (thread {t} at {total})");
            if self.move_mail(d, it, &why, Some(steps)).is_none() {
                return false;
            }
            if yes(&self.state["wall"]) {
                self.io.write("wall_down", &json!(run))
            }
            self.io.write("state", &self.state);
            self.io.write("pump", &Value::Null)
        }
        retry
    }
}
