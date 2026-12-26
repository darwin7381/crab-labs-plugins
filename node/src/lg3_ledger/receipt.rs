//! A52 and A55. The return value distinguishes a returned refusal from an MCP error.
use super::{lane::*, pattern::*, *};
fn report_step(t: &str) -> bool {
    has("(?i)joey|回報|通知|告訴|報給|報告|notify|report", t)
}
fn not_done(steps: &[Value]) -> String {
    steps
        .iter()
        .enumerate()
        .filter(|(_, x)| !yes(&x["done"]))
        .map(|(i, x)| {
            let note = if yes(&x["note"]) {
                format!("（{}）", s(&x["note"]))
            } else {
                String::new()
            };
            format!("第 {} 步「{}」{note}", i + 1, s(&x["step"]))
        })
        .collect::<Vec<_>>()
        .join("、")
}
fn missing(run: &str) -> String {
    let label = if run.is_empty() {
        String::new()
    } else {
        format!("（run {run}）")
    };
    format!("沒有記錄：這一趟是排程交給你的{label}，回執要帶 steps：把指示裡的每一步照順序列一項（step＝那一步是什麼，done＝true｜false，note＝發生了什麼或為什麼沒做）。條件沒成立所以不用做的步驟算做了（done=true，note 寫條件沒成立）；指示只有一件事就列一項。補上 steps，再送一次這份回執。")
}
fn refusals(outcome: &str, steps: &[Value]) -> (String, Value) {
    let left = steps
        .iter()
        .filter(|x| !yes(&x["done"]))
        .map(|x| {
            format!("{} {}", s(&x["step"]), s(&x["note"]))
                .trim()
                .to_owned()
        })
        .collect::<Vec<_>>();
    let only = if left.iter().all(|t| report_step(t)) {
        "沒做的是回報 Joey：用 notify_joey 送出，那一步就算做了。"
    } else {
        ""
    };
    let undone = not_done(steps);
    let again=format!("沒有記錄：這一趟稍早的回執寫了沒做的步驟（{undone}），到現在還沒有交給主線。結果要填 done、ok 或 normal：先 handoff_main 把那幾步交給主線（寫清楚哪幾步沒做、為什麼），再送這份回執，那幾步照樣寫 done=false；不交：outcome 填 failed（部分完成），did 寫哪幾步做了、哪幾步沒做。{only}把那幾步改寫成 done 不算。");
    (format!("沒有記錄：steps 裡有沒做的步驟（{undone}），結果不能填 {outcome}。把沒做的那幾步交給主線，或把結果改成部分完成：交給主線＝先 handoff_main（寫清楚哪幾步沒做、為什麼），再送這份回執，沒做的步驟照樣寫 done=false；部分完成＝outcome 填 failed（排程端記成 failed），did 寫哪幾步做了、哪幾步沒做。{only}這一趟在交給主線之前，結果填 done、ok、normal 的回執都不會記錄，把沒做的步驟改寫成 done 也一樣。"),
    json!({"check":"receipt_steps","tools":["receipt"],"need":"steps","steps":left,"again":again,"n":0}))
}
impl Lane {
    async fn queue_receipt(
        &self,
        m: &Member,
        h: &Held,
        o: &Value,
        text: &str,
        steps: &[Value],
    ) -> Result<String, String> {
        let result = m
            .lg3
            .port()
            .result(o, text, steps)
            .ok_or_else(|| calls::failed(&h.call))?;
        if m.record_turn_result(&h.item, s(&self.tok["lane"]), s(&self.tok["runId"]), result)
            .await
            .unwrap_or(false)
        {
            Ok(calls::queued(h))
        } else {
            Err(calls::failed(&h.call))
        }
    }
    pub async fn receipt(&mut self, m: &Member, a: &Value) -> Result<String, String> {
        let codec = m.lg3.port();
        let target = m
            .lane_target(s(&self.tok["lane"]), s(&self.tok["runId"]), a, true)
            .await?;
        if let Some(t) = target.as_ref().and_then(|h| h.existing.clone()) {
            return Ok(t);
        }
        let run = target.as_ref().map(|h| h.run.clone()).unwrap_or_else(|| {
            js(&a["run_id"])
                .chars()
                .filter(char::is_ascii_digit)
                .collect()
        });
        let outcome = if a["outcome"].is_null() {
            "done".into()
        } else {
            js(&a["outcome"])
        };
        let success = matches!(
            outcome.trim().to_lowercase().as_str(),
            "done" | "normal" | "ok"
        );
        let mut steps = match codec.steps(&a["steps"]) {
            Ok(v) => v,
            Err(e) => return Ok(format!("沒有記錄：{e}")),
        };
        let text = calls::summary(a);
        if let Some(h) = target.as_ref().filter(|h| h.previous) {
            if steps.is_empty() && h.scheduled {
                return Ok(missing(&run));
            }
            if success && steps.iter().any(|x| !yes(&x["done"])) {
                return Ok(refusals(&outcome, &steps).0);
            }
            return self
                .queue_receipt(m, h, &json!(outcome), &text, &steps)
                .await;
        }
        if yes(&self.tok["notifyDeduped"]) {
            for step in &mut steps {
                if !yes(&step["done"])
                    && report_step(&format!("{} {}", s(&step["step"]), s(&step["note"])))
                {
                    step["done"] = json!(true);
                    let prefix = if yes(&step["note"]) {
                        format!("{}；", s(&step["note"]))
                    } else {
                        String::new()
                    };
                    step["note"] = json!(format!(
                        "{prefix}Joey 已經收過同一則（通知被去重擋下），算做了"
                    ))
                }
            }
        }
        if steps.is_empty() && self.scheduled() {
            self.count("missing_steps");
            return Ok(missing(&if run.is_empty() {
                self.run_number()
            } else {
                run
            }));
        }
        let undone = not_done(&steps);
        if success && !yes(&self.tok["handedOver"]) && !yes(&self.tok["parked"]) {
            if let Some(i) = entries(&self.tok["holds"]).iter().position(|h| {
                h["check"] == "receipt_steps"
                    && !(yes(&self.tok["reported"])
                        && !entries(&h["steps"]).is_empty()
                        && entries(&h["steps"]).iter().all(|x| report_step(s(x))))
            }) {
                let h = &mut self.tok["holds"][i];
                inc(h, "n");
                let h = h.clone();
                self.log(
                    "refusal_held",
                    json!({"check":"receipt_steps","tool":"receipt","n":h["n"]}),
                );
                self.count("not_done_success");
                return Ok(js(&h["again"]));
            }
            if !undone.is_empty() {
                self.count("not_done_success");
                let (why, mut h) = refusals(&outcome, &steps);
                h["at"] = json!(iso(self.now()));
                push(&mut self.tok, "holds", h);
                return Ok(why);
            }
        }
        let bl = self.blocked();
        if let Some((_, line)) = &bl {
            if !run.is_empty()
                && success
                && !self.events.iter().flat_map(obs).any(|o| {
                    o["kind"] == "receipt"
                        && js(&o["run_id"]) == run
                        && matches!(s(&o["state"]), "met" | "requested")
                })
            {
                return Ok(format!("沒有記錄，排程 run {run} 也沒有完成：{line}。這一趟有寫入或指令被擋，排程回執的結果不能填 {outcome}（done、ok、normal 都不行）。照實際發生的寫：outcome 填 failed，note（或 did）寫被擋的是什麼、哪幾步因此沒做；被擋的那幾步要做，用 handoff_main 交給主線，回執一樣填 failed。"));
            }
        }
        if !steps.is_empty() {
            self.tok["steps"] = json!({"marked":steps.len(),"notDone":steps.iter().filter(|x|!yes(&x["done"])).count()});
            self.tok["stepList"] = json!(steps)
        }
        let report = codec.report(a);
        if let Some(h) = &target {
            self.queue_receipt(m, h, &json!(outcome), &text, &steps)
                .await?;
        }
        self.tok["receipt"] = json!({"outcome":outcome,"text":text});
        if outcome != "failed" {
            for id in self.run_ids() {
                let mut e = self.event(&id).clone();
                let mut changed = false;
                for o in e
                    .get_mut("obligations")
                    .and_then(Value::as_array_mut)
                    .into_iter()
                    .flatten()
                {
                    if o["kind"] == "peer"
                        && o["level"] == "answer"
                        && o["state"] == "open"
                        && !yes(&o["failed"])
                        && own(o)
                    {
                        o["state"] = json!("waived");
                        o["by"] = json!("receipt");
                        changed = true
                    }
                }
                if changed {
                    e["tool"] = json!("receipt");
                    self.save(e)
                }
            }
        }
        let chain = self.io.lookup(
            "receipt_followup",
            &json!({"tok":self.tok,"args":a,"outcome":outcome}),
        );
        let suffix = s(&chain["chainNote"]);
        if yes(&chain["unchanged"]) {
            self.tok["unchanged"] = json!(true)
        }
        let mut e = self.current().clone();
        let note = if yes(&a["summary"]) {
            cut(&codec.clean(&js(&a["summary"])), 200)
        } else {
            report
                .as_ref()
                .map(|r| cut(s(&r["happened"]), 200))
                .unwrap_or_default()
        };
        let left = if undone.is_empty() {
            String::new()
        } else {
            format!("沒做：{undone}")
        };
        let mut refs = Value::Null;
        if let Some(r) = &report {
            let did = [s(&r["happened"]), &left, s(&r["did"])]
                .into_iter()
                .filter(|t| !t.is_empty() && *t != "無" && !t.eq_ignore_ascii_case("none"))
                .collect::<Vec<_>>()
                .join("；");
            if !e.is_null() {
                e["did"] = json!(cut(&did, 300));
                self.save(e)
            }
            refs = json!({"report":r,"class":self.tok["cls"]})
        } else if !e.is_null() && !note.is_empty() && !yes(&e["did"]) {
            e["did"] = json!(if left.is_empty() {
                note.clone()
            } else {
                format!("{note}；{left}")
            });
            self.save(e)
        }
        let mut line = format!("run {}: {outcome}", if run.is_empty() { "-" } else { &run });
        if !note.is_empty() {
            line += &format!(" — {note}")
        }
        if !steps.is_empty() {
            refs["steps"] = json!(steps);
            line += &format!(
                "\n步驟 {} 步，{}",
                steps.len(),
                if left.is_empty() { "都做了" } else { &left }
            )
        }
        if let Some((b, why)) = &bl {
            refs["blocked"] = b.clone();
            line += &format!("\n{why}")
        }
        self.io.write("ledger",&json!({"lane":self.lane["id"],"thread":self.lane["thread"],"event":self.id(),"kind":"receipt","text":line,"refs":refs}));
        if bl.is_some() {
            self.io.write("note_blocked", &self.tok)
        }
        if let Some(r) = report.filter(|_| !yes(&self.tok["commitments"])) {
            let mut cm = self.io.lookup(
                "commitment_from_report",
                &json!({"words":r["promised"],"event":self.id(),"thread":self.lane["thread"]}),
            );
            if yes(&cm) {
                self.tok["commitments"] = json!(1);
                let text = js(&cm["text"]);
                remove(&mut cm, "text");
                self.io.write("record_promise",&json!({"event":self.id(),"by":self.lane["id"],"to":cm["who"],"text":text,"words":r["promised"],"thread":self.lane["thread"]}));
                cm["from"] = json!("receipt.promised");
                self.audit("commitment", &text, cm)
            }
        }
        let held = if yes(&self.tok["heldLine"]) {
            format!(" {}", self.flush_held().await)
        } else {
            String::new()
        };
        if !run.is_empty() {
            Ok(format!(
                "Call result queued for scheduler run {run}.{suffix}{held}"
            ))
        } else {
            Ok(format!(
                "receipt recorded{suffix}. {}{held}",
                open_text(self.current())
            ))
        }
    }
    /// Invoke on the A2 indexed rows once before A46 retires pending duties.
    pub fn restore_receipts(&mut self) -> usize {
        let mut runs = vec![];
        for o in self
            .events
            .iter()
            .flat_map(obs)
            .filter(|o| o["kind"] == "receipt" && o["state"] == "met" && refused(o))
        {
            let id = js(&o["run_id"]);
            if !runs.contains(&id) {
                runs.push(id)
            }
        }
        let mut repaired = 0;
        for run in runs {
            let mut met = vec![];
            let mut stop = false;
            for e in &self.events {
                for o in obs(e)
                    .iter()
                    .filter(|o| o["kind"] == "receipt" && js(&o["run_id"]) == run)
                {
                    if o["state"] == "requested" {
                        stop = true
                    }
                    if o["state"] == "met" {
                        if !refused(o) && !has("^(?:already )?completed by ", s(&o["by"])) {
                            stop = true
                        }
                        met.push((js(&e["id"]), o.clone()))
                    }
                }
            }
            if stop {
                continue;
            }
            let Some(i) = met.iter().position(|(_, o)| refused(o)) else {
                continue;
            };
            let (id, o) = met.remove(i);
            let mut why = cut(&js(&o["ref"]), 200);
            if why.is_empty() {
                why = "no completion evidence".into()
            }
            for (eid, other) in &met {
                let mut e = self.event(eid).clone();
                if let Some(x) = e["obligations"]
                    .as_array_mut()
                    .and_then(|a| a.iter_mut().find(|x| x["id"] == other["id"]))
                {
                    extend(
                        x,
                        json!({"state":"merged","into":id,"by":"router (restored with the run's receipt)"}),
                    );
                    self.save(e)
                }
            }
            let mut e = self.event(&id).clone();
            if let Some(x) = e["obligations"]
                .as_array_mut()
                .and_then(|a| a.iter_mut().find(|x| x["id"] == o["id"]))
            {
                extend(
                    x,
                    json!({"state":"handed","by":"router (unconfirmed receipt)","failed":why,"restored":iso(self.now())}),
                );
                remove(x, "ref");
                remove(x, "met_at");
                self.save(e)
            }
            self.io.write("ledger",&json!({"lane":"router","thread":self.event(&id)["thread"],"event":id,"kind":"fyi","text":format!("排程 run {run} 的回執先前記成已送，但排程器沒收下（「{why}」），交給主線重試（主線用 btcc-receipt complete {run} 回執）。"),"refs":{"run_id":run,"restored":true,"answer":why}}));
            self.io.write("lanes",&json!({"lane":"router","kind":"receipt_restored","event":id,"run_id":run,"answer":why,"met_at":o["met_at"],"merged":met.iter().map(|x|&x.0).collect::<Vec<_>>()}));
            self.io.write(
                "lane.receipt_restored",
                &json!({"event":id,"run_id":run,"answer":why}),
            );
            repaired += 1;
        }
        repaired
    }
    pub fn cut_receipt(&self, codec: &dyn Codec, item: &str, call: &str) -> Option<Value> {
        for e in self.events.iter().rev().filter(|e| {
            e["call_id"] == call
                && entries(&e["onsen_items"])
                    .iter()
                    .any(|v| v["onsen_item_id"] == item)
        }) {
            let r = self.io.lookup("indexed_receipt", &e["id"]);
            if r.is_null() {
                continue;
            }
            let m = scan(r"^run -: ([\w-]+)(?: — ([^\n]*))?(?:\n|$)", s(&r["text"]))
                .into_iter()
                .next()?;
            let outcome = codec.outcome(&json!(m.g(1))).replace('-', "_");
            if !matches!(outcome.as_str(), "ok" | "nothing_to_do" | "failed") {
                return None;
            }
            let summary = codec
                .report(&r["refs"]["report"])
                .map(|rep| {
                    ["happened", "did", "promised", "needs_main"]
                        .iter()
                        .map(|k| s(&rep[k]))
                        .collect::<Vec<_>>()
                        .join(" ")
                })
                .unwrap_or_else(|| m.g(2).into());
            return codec.encode(
                Some(&outcome),
                &codec.clean(&summary),
                entries(&r["refs"]["steps"]),
            );
        }
        None
    }
}
fn refused(o: &Value) -> bool {
    if !matches!(s(&o["by"]), "receipt" | "btcc-receipt") || o["ref"].is_null() {
        return false;
    }
    let t = js(&o["ref"]);
    if let Some(hit) = scan(r"^(?:complete|ack) run \S+: HTTP (\d{3})", &t).first() {
        return !hit.g(1).starts_with('2')
            && !(hit.g(1) == "409"
                && has(
                    r#"(?i)\bis completed\b|"state"\s*:\s*"completed""#,
                    &t[hit.end..],
                ));
    }
    has(r"^(?:complete|ack) run \S+ failed: ", &t)
        || matches!(t.as_str(), "BTCC_API_BASE not set" | "no scheduler")
}
