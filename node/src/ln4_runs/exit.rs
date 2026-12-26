//! A83–85. Only the first terminal child event can enter accounting.
use super::*;
use close::{CloseIo, CloseRecord, Closing};
use std::fs;

#[derive(Default, Copy, Clone, PartialEq, Debug)]
pub struct Usage {
    pub input: u64,
    pub output: u64,
    pub fresh: u64,
}
fn total(calls: &[Usage], result: Option<Usage>) -> Usage {
    let mut t = Usage::default();
    for u in calls {
        t.input += u.input;
        t.output += u.output;
        t.fresh += u.fresh
    }
    if let Some(r) = result {
        t.fresh += r.output.saturating_sub(t.output);
        t.output = t.output.max(r.output);
        t.input = t.input.max(r.input)
    }
    t
}
#[derive(Default)]
pub struct Process {
    pub code: Option<i32>,
    pub signal: Option<String>,
    pub timed_out: bool,
    pub budget_stop: Option<u64>,
    pub result: Value,
}
impl Process {
    fn code_text(&self) -> String {
        self.code.map_or("null".into(), |n| n.to_string())
    }
    fn status(&self) -> f64 {
        number(&self.result["api_error_status"]).unwrap_or(0.)
    }
    pub fn reason(&self) -> &'static str {
        let j = &self.result;
        if self.budget_stop.is_some() {
            return "budget";
        }
        if self.timed_out {
            return "timeout";
        }
        if j["terminal_reason"] == "max_turns" || j["subtype"] == "error_max_turns" {
            return "cap_turns";
        }
        if j["terminal_reason"] == "max_budget_usd" || j["subtype"] == "error_max_budget_usd" {
            return "cap_usd";
        }
        if flag(&j["is_error"])
            && (j["terminal_reason"] == "api_error" || flag(&j["api_error_status"]))
        {
            return match self.status() {
                429. => "wall:rate_limit",
                401. | 403. => "wall:authentication_failed",
                n if n >= 500. => "wall:server_error",
                _ => "wall:api_error",
            };
        }
        if self.code == Some(0) && self.signal.as_deref().unwrap_or_default().is_empty() {
            "normal"
        } else {
            "died"
        }
    }
    fn restart_reason(&self, seconds: u64) -> String {
        let signal = self.signal.as_deref();
        if self.timed_out {
            format!(
                "這一趟超過 {seconds} 秒被 daemon 停下（{}）",
                signal.unwrap_or("SIGKILL")
            )
        } else if self.budget_stop.is_some() {
            format!(
                "這一趟到了 token 預算被中止（{}）",
                signal.unwrap_or("SIGTERM")
            )
        } else if let Some(sig) = signal {
            format!("這一趟的行程被訊號 {sig} 結束")
        } else {
            format!("這一趟的行程以 exit {} 結束", self.code_text())
        }
    }
}
/// Values are the caps actually used by A14/A26 for this child.
pub struct Limits {
    pub max_run_ms: u64,
    pub turns: u64,
    pub usd: f64,
    pub budget: u64,
    pub http_port: u16,
}
impl Default for Limits {
    fn default() -> Self {
        Self {
            max_run_ms: 900000,
            turns: 12,
            usd: 5.,
            budget: 1_000_000,
            http_port: 0,
        }
    }
}
#[derive(Default)]
pub struct Attempt {
    pub run: String,
    pub item: Item,
    pub tok: Value,
    pub pid: Option<u32>,
    pub started: i64,
    pub lock_file: Option<PathBuf>,
    pub mcp_cfg: Option<PathBuf>,
    pub exited: bool,
    pub limit: Option<tokio::task::AbortHandle>,
    pub limits: Limits,
    pub transcript_dir: PathBuf,
    pub session_seen: String,
    pub restarts: Vec<Value>,
    pub calls: Vec<Usage>,
    pub result_usage: Option<Usage>,
    pub tools: Vec<Value>,
    pub result: String,
    pub last_text: String,
    pub last_model_text: String,
    pub stderr: String,
    pub discovery_failed: bool,
    pub boundary: Value,
    pub prod_changes: Vec<Value>,
}
/// All identity checks are against this attempt's owner and live child.
/// Releasing the run's bearer also closes its transports and its Stop registry entry.
pub trait ExitIo: CloseIo {
    fn live_owner(&self) -> bool;
    fn current_journal(&self) -> bool;
    fn remove_running_if_same(&mut self, lane: &str, run: &str) -> bool;
    fn discard_queue_if_same(&mut self, _it: &Item) {}
    fn forget_token(&mut self, run: &str);
    fn drained(&mut self, run: &str);
    async fn flush_line(&mut self, _lane: &Lane, _tok: &mut Value) {}
    fn restart_unknown(&mut self, _it: &Item, _run: &str, _restart: &Value, _why: &str) {}
    fn sync_steer(&mut self, _s: &mut State, _it: &mut Item) {}
    fn settle_steering(&mut self, _s: &mut State, _lane: &Lane) -> Vec<Value> {
        vec![]
    }
    fn settle_usage(&mut self, _a: &mut Attempt) {}
    fn queue_steering(&mut self, _lane: &Lane, _left: Vec<Value>, _detail: &str) {}
    fn release_claims(&mut self, _lane: &str, _why: &str) {}
    fn blocked_facts(&self, _tok: &Value) -> Option<Value> {
        None
    }
    fn note_blocked(&mut self, _tok: &mut Value) {}
    fn hold_met(&self, _tok: &Value, _hold: &Value) -> bool {
        false
    }
    fn merged_events(&self, _it: &Item) -> Value {
        json!({"n":0,"alert_ids":[],"events":[]})
    }
    fn has_schedule_receipt(&self, _id: &str) -> bool {
        false
    }
    fn end_run(&mut self, it: &Item, reason: &str, facts: Value);
    fn quota_text_allowed(&self) -> bool {
        false
    }
    fn move_mail(&mut self, _it: &mut Item, _lane: &Lane, _why: &str, _steps: Vec<String>) {}
    fn cancel_probe(&mut self) {}
    fn waiting(&self) -> usize {
        0
    }
    fn pump(&mut self, delay_ms: u64);
}
pub enum ChildEvent {
    Exit,
    Error(String),
}
impl Attempt {
    fn cleanup(&self, io: &mut impl ExitIo, s: &mut State) {
        if let (Some(lock), Some(pid)) = (&self.lock_file, self.pid) {
            if fs::read_to_string(lock).is_ok_and(|content| content.trim() == pid.to_string()) {
                let _ = fs::remove_file(lock);
            }
        }
        if io.remove_running_if_same(&self.item.lane, &self.run) {
            if !io.live_owner() {
                io.discard_queue_if_same(&self.item);
                if let Some(l) = s
                    .lane_mut(&self.item.lane)
                    .filter(|l| l.status == "running")
                {
                    l.status = "idle".into()
                }
            }
            if io.current_journal() {
                if let Some(file) = &self.mcp_cfg {
                    let _ = fs::remove_file(file);
                }
            }
        }
        io.forget_token(&self.run);
        io.drained(&self.run);
    }
    fn seconds(&self) -> u64 {
        self.limits.max_run_ms.saturating_add(500) / 1000
    }
    fn duration(&self, now: i64) -> f64 {
        ((now - self.started) as f64 / 100. + 0.5).floor() / 10.
    }
    fn last_results(&self) -> Vec<String> {
        let mut r = self
            .tools
            .iter()
            .rev()
            .filter(|t| flag(&t["result"]))
            .take(2)
            .map(|t| string(&t["result"]))
            .collect::<Vec<_>>();
        r.reverse();
        r
    }
    /// Called from the lane worker. The owner can be invalidated during a held send.
    pub async fn finish(
        &mut self,
        io: &mut impl ExitIo,
        s: &mut State,
        closing: &mut Closing,
        event: ChildEvent,
        mut p: Process,
    ) -> Option<Ended> {
        if let ChildEvent::Error(err) = event {
            if self.pid.is_some() {
                if io.live_owner() {
                    tracing::warn!("lanes: {}: {err}", self.run)
                }
                return None;
            }
            p.code = None;
            p.signal = None;
        }
        if self.exited {
            return None;
        }
        self.exited = true;
        if let Some(timer) = self.limit.take() {
            timer.abort()
        }
        if io.live_owner() && flag(&self.tok["heldLine"]) {
            if let Some(l) = s.lane(&self.item.lane) {
                io.flush_line(l, &mut self.tok).await
            }
        }
        let live = io.live_owner();
        let settled = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            if live {
                let why = p.restart_reason(self.seconds());
                for r in &mut self.restarts {
                    if !flag(&r["settled"]) {
                        r["settled"] = json!(true);
                        io.restart_unknown(&self.item, &self.run, r, &why)
                    }
                }
                io.sync_steer(s, &mut self.item);
            }
        }));
        self.cleanup(io, s);
        if let Err(e) = settled {
            if io.live_owner() {
                std::panic::resume_unwind(e)
            }
            return None;
        }
        if !live || !io.live_owner() {
            return None;
        }
        let lane = s.lane(&self.item.lane)?.clone();
        let left = io.settle_steering(s, &lane);
        io.settle_usage(self);
        let usage = total(&self.calls, self.result_usage);
        let l = s.lane_mut(&self.item.lane)?;
        if l.kind == "fork" && l.runs == 0 && !self.session_seen.is_empty() {
            l.session_id = self.session_seen.clone();
            l.transcript = self
                .transcript_dir
                .join(format!("{}.jsonl", self.session_seen));
        }
        if p.code == Some(0) || l.transcript.exists() {
            l.runs += 1
        }
        l.tokens_in += usage.input;
        l.tokens_out += usage.output;
        l.last = iso(io.now());
        l.last_fresh = usage.fresh;
        if l.status != "closed" {
            l.status = "idle".into()
        }
        let lane = l.clone();
        let detail = p.signal.as_ref().map_or_else(
            || format!("ended (exit {})", p.code_text()),
            |sig| format!("was stopped ({sig})"),
        );
        io.queue_steering(&lane, left, &detail);
        let results = self.last_results();
        closing.record(
            io,
            s,
            &lane,
            CloseRecord {
                run: &self.run,
                event: self.item.id(),
                tools: &self.tools,
                last_text: &self.last_text,
                results: &results,
                signal: p.signal.as_deref(),
            },
        );
        if let Some(t) = s.threads.get_mut(&lane.thread) {
            t["tokens"] = json!(t["tokens"].as_u64().unwrap_or(0) + usage.input);
            t["fresh"] = json!(t["fresh"].as_u64().unwrap_or(0) + usage.fresh)
        }
        io.release_claims(&lane.id, "run ended");
        let facts = self.classify(io, s, &lane, &p, usage);
        self.partial(io, s, &lane, &p, usage, facts, results)
    }
}

#[derive(Default, Debug)]
pub struct Ended {
    pub reason: String,
    pub process_exit: Option<String>,
    pub said: String,
    pub reached: String,
    pub reached_model: bool,
    pub half_done: bool,
    pub wall_text: String,
    pub run_id: String,
    pub receipt: Option<String>,
}
struct Facts {
    reason: &'static str,
    process: &'static str,
    blocked: Option<Value>,
    names: Vec<String>,
    requeue: bool,
}
fn tool_name(name: &str) -> String {
    match name.strip_prefix("mcp__lane__") {
        Some(t) => format!("lane:{t}"),
        None => name.into(),
    }
}
fn closing_name(t: &str) -> bool {
    matches!(t, "receipt" | "notify_joey" | "ask_joey" | "handoff_main")
}
fn cut_reason(reason: &str) -> bool {
    matches!(reason, "budget" | "cap_turns" | "cap_usd")
}
impl Attempt {
    fn classify(
        &mut self,
        io: &mut impl ExitIo,
        s: &State,
        l: &Lane,
        p: &Process,
        u: Usage,
    ) -> Facts {
        let it = &self.item;
        let names: Vec<_> = self
            .tools
            .iter()
            .map(|t| tool_name(field(t, "name")))
            .collect();
        let closers: Vec<_> = self
            .tools
            .iter()
            .filter_map(|t| field(t, "name").strip_prefix("mcp__lane__"))
            .filter(|t| {
                closing_name(t)
                    || matches!(
                        *t,
                        "reply_agent"
                            | "send_to_agent"
                            | "report_result"
                            | "deliver_synthesis"
                            | "curator_done"
                    )
            })
            .collect();
        let process = p.reason();
        let initialized = flag(&self.tok["mcpInitialized"]);
        let listed = flag(&self.tok["toolsListed"]);
        let missing = process == "normal"
            && self.limits.http_port > 0
            && (self.discovery_failed || !listed)
            && !flag(&self.tok["toolCalled"])
            && !flag(&self.tok["receipt"])
            && !flag(&self.tok["handedOver"])
            && !it.stuck_restart
            && !it.events().any(|e| {
                list(&e["onsen_items"]).iter().any(|r| {
                    r["kind"] == "schedule" && io.has_schedule_receipt(field(r, "onsen_item_id"))
                }) || io.event(field(e, "id")).is_some_and(|rec| {
                    list(&rec["obligations"]).iter().any(|o| {
                        o["kind"] == "receipt" && matches!(field(o, "state"), "met" | "requested")
                    })
                })
            });
        let reason = if l.status == "closed" {
            "closed"
        } else if missing {
            "no_lane_tools"
        } else {
            process
        };
        let run = &self.run;
        if reason == "no_lane_tools" {
            tracing::warn!("lanes: {run} ran without its lane tools")
        }
        let blocked = io.blocked_facts(&self.tok);
        io.note_blocked(&mut self.tok);
        let tok = &self.tok;
        let handed = flag(&tok["handedOver"]);
        let work = flag(&tok["receipt"])
            || handed
            || closers.iter().any(|c| closing_name(c))
            || list(&tok["closers"])
                .iter()
                .any(|v| closing_name(v.as_str().unwrap_or("")));
        let requeue = reason == "budget"
            && l.kind == "mail"
            && !work
            && !flag(&it.ev["budget_requeued"])
            && it.refs().next().is_none();
        let calls = self.calls.len();
        let base = json!({"lane":l.id,"run":run,"event":it.id(),"session_id":l.session_id,"transcript":l.transcript,
            "exit_code":p.code,"signal":p.signal,"reason":reason,"calls":calls,"tokens_in":u.input,"tokens_out":u.output,"closers":closers});
        let mut row = base.clone();
        row["kind"] = json!("exit");
        row["mcp_initialized"] = json!(initialized);
        row["tools_listed"] = json!(listed);
        row["duration_s"] = json!(self.duration(io.now()));
        row["tokens_fresh"] = json!(u.fresh);
        row["tools"] = json!(names);
        let bf = blocked.as_ref().unwrap_or(&Value::Null);
        row["blocked_n"] = json!(bf["n"].as_u64().unwrap_or_default());
        row["blocked_targets"] = json!(list(&bf["targets"]).iter().take(3).collect::<Vec<_>>());
        row["steps_marked"] = json!(tok["steps"]["marked"].as_u64().unwrap_or_default());
        row["steps_not_done"] = json!(tok["steps"]["notDone"].as_u64().unwrap_or_default());
        row["receipt_refused"] = if tok["receiptRefused"].is_null() {
            json!({"missing_steps":0,"not_done_success":0,"cli_blocked":0})
        } else {
            tok["receiptRefused"].clone()
        };
        let holds = list(&tok["holds"]);
        if !holds.is_empty() {
            row["refusal_holds"] = Value::Array(
                holds
                    .iter()
                    .map(|h| {
                        let mut v =
                            json!({"check":h["check"],"held":h["n"],"met":io.hold_met(tok,h)});
                        if flag(&h["key"]) {
                            v["key"] = h["key"].clone()
                        }
                        v
                    })
                    .collect(),
            )
        }
        if flag(&self.boundary) {
            row["boundary_lines"] = self.boundary["lines"].clone();
            row["boundary_source"] = self.boundary["source"].clone()
        }
        if flag(&tok["decision"]) {
            row["decision"] = tok["decision"]["decision"].clone();
            row["decision_mail_id"] = tok["decision"]["mail_id"].clone();
            let done = cut_reason(reason) && work;
            row["decision_outcome"] = if handed {
                json!("handed_back")
            } else if reason == "normal" || done {
                json!("done")
            } else if requeue {
                json!("requeued")
            } else {
                Value::Null
            };
            if done && !handed {
                row["decision_outcome_from"] = json!("tools")
            }
        }
        if requeue {
            row["requeued"] = json!("fresh mail lane")
        }
        for (key, target) in [
            ("decideLater", "decide_later_mail_id"),
            ("cardUrgency", "card_urgency"),
        ] {
            match list(&tok[key]) {
                [] => {}
                [v] => row[target] = v.clone(),
                _ => row[target] = tok[key].clone(),
            }
        }
        row["merged_events"] = io.merged_events(it);
        row["prod_change"] = json!(self.prod_changes);
        io.audit(row);
        io.logos("lane.exit", base);
        let signal = p
            .signal
            .as_deref()
            .map(|s| format!(" signal={s}"))
            .unwrap_or_default();
        tracing::info!(
            "lanes: exit {run} {reason} code={}{signal} calls={calls} in={} out={} closers={}",
            p.code_text(),
            u.input,
            u.output,
            if closers.is_empty() {
                "(none)".to_string()
            } else {
                closers.join(",")
            }
        );
        let used = s.threads.get(&l.thread).map_or(0, |t| {
            t["fresh"]
                .as_u64()
                .unwrap_or(0)
                .saturating_sub(t["fresh_base"].as_u64().unwrap_or(0))
        });
        io.end_run(it,reason,json!({"mcp_initialized":initialized,"tools_listed":listed,"exit_code":p.code,"signal":p.signal,"run":run,
            "tokens":{"in":u.input,"out":u.output,"fresh":u.fresh,"calls":calls},"budget":{"thread":l.thread,"used":used,"limit":self.limits.budget}}));
        Facts {
            reason,
            process,
            blocked,
            names,
            requeue,
        }
    }
}

fn step_line(t: &Value) -> String {
    let mut line = tool_name(field(t, "name"));
    let input = &t["input"];
    let arg = ["command", "file_path", "query", "text"]
        .iter()
        .map(|&k| &input[k])
        .find(|v| !v.is_null())
        .map(string)
        .unwrap_or_else(|| {
            if input.as_object().is_some_and(|o| !o.is_empty()) {
                input.to_string()
            } else {
                String::new()
            }
        });
    if !arg.is_empty() {
        line.push_str(&format!(" `{}`", cut(&folded(&arg), 120)))
    }
    line.push_str(" → ");
    if t["result"].is_null() {
        line.push_str("（沒有結果：死在這一步）")
    } else {
        if flag(&t["error"]) {
            line.push_str("（錯誤）")
        }
        let r = field(t, "result");
        line.push_str(if r.is_empty() {
            "（空）"
        } else {
            cut(r, 160)
        })
    }
    line
}
pub fn death_line(d: &Value, n: usize) -> String {
    let mut line = format!(
        "第 {n} 次（{}）：{}，跑了 {} 秒、{} 次模型呼叫",
        string(&d["run"]),
        field(d, "how"),
        string(&d["after_s"]),
        string(&d["calls"])
    );
    let steps = list(&d["steps"]);
    if steps.is_empty() {
        line.push_str("；沒有呼叫任何工具")
    } else {
        line.push_str("；做過的事與結果：");
        for (i, step) in steps.iter().enumerate() {
            line.push_str(&format!("\n    {}. {}", i + 1, string(step)))
        }
    }
    for (key, label) in [("last_text", "最後寫的字"), ("stderr", "錯誤輸出")] {
        if flag(&d[key]) {
            line.push_str(&format!("\n    {label}：{}", field(d, key)))
        }
    }
    line
}
pub fn failed_handoff_text(it: &Item) -> String {
    let mut text=format!("車道連續 {} 次沒處理完這則事件，已放棄，請主線接手。寄件者 {}，原文：{}\n下面是每一次做過的事與結果：已經查到的不用再查。\n每一次死在哪裡：",
        it.attempts,field(&it.ev,"from"),cut(field(&it.ev,"text"),400));
    if it.deaths.is_empty() {
        text.push_str("\n- （沒有紀錄：這幾次都沒有被 daemon 看到結束）")
    } else {
        for (i, d) in it.deaths.iter().enumerate() {
            text.push_str(&format!("\n- {}", death_line(d, i + 1)))
        }
        let left = it.attempts - it.deaths.len() as i64;
        if left > 0 {
            text.push_str(&format!(
                "\n- 其餘 {left} 次沒有被 daemon 看到結束（daemon 重啟或租約到期）"
            ))
        }
    }
    text
}
fn wall_down(io: &mut impl ExitIo, s: &mut State, by: &str) {
    let Some(w) = s.wall.take() else { return };
    io.save(s);
    io.cancel_probe();
    io.pump(20);
    io.logos("lane.wall_down",json!({"since":w["since"],"probes":w["probes"].as_i64().unwrap_or(0)+1,"by":by,"waiting":io.waiting()}));
    // In take mode Onsen sends the recovery notice.
}
impl Attempt {
    fn partial(
        &mut self,
        io: &mut impl ExitIo,
        s: &mut State,
        l: &Lane,
        p: &Process,
        u: Usage,
        f: Facts,
        results: Vec<String>,
    ) -> Option<Ended> {
        let bad = flag(&p.result["is_error"])
            && matches!(p.status(), 401. | 402. | 403. | 429.)
            && !io.quota_text_allowed();
        let final_text = if bad {
            &self.last_model_text
        } else {
            &self.result
        };
        let last_or_result = if self.last_text.is_empty() {
            &self.result
        } else {
            &self.last_text
        };
        let last = folded(if bad {
            &self.last_model_text
        } else {
            last_or_result
        });
        let last = last.trim();
        let reason = f.reason;
        let mut said = if reason == "closed" {
            let mut s = format!("{} 在執行中被關閉（{}）", l.id, l.label());
            if !last.is_empty() {
                s.push_str(&format!("，最後寫的是：{}", cut(last, 300)))
            }
            s
        } else {
            let mut s = format!("{} 這一趟結束了", l.id);
            if !final_text.is_empty() {
                s.push_str(&format!("，最後寫的是：{}", cut(&folded(final_text), 300)))
            }
            s
        };
        let mut reached = cut(last, 900).to_string();
        let run = &self.run;
        let calls = self.calls.len();
        let it = &self.item;
        let fresh = s.threads.get(&l.thread).and_then(|t| t["fresh"].as_u64());
        if cut_reason(reason) {
            let mut partial = last.to_string();
            if partial.is_empty() {
                let mut seen = HashSet::new();
                let tools = f
                    .names
                    .iter()
                    .filter(|name| seen.insert(*name))
                    .map(String::as_str)
                    .collect::<Vec<_>>()
                    .join("、");
                partial = format!(
                    "（還沒有文字結果；用過 {}）",
                    if tools.is_empty() {
                        "沒有工具"
                    } else {
                        &tools
                    }
                )
            }
            if !results.is_empty() {
                partial.push_str(&format!(" 最後的工具結果：{}", results.join(" ｜ ")))
            }
            let partial = cut(&partial, 900);
            let budget = self.limits.budget;
            let (capped,why)=match reason{
                "budget"=>("budget",format!("預算：thread {} 在這一趟的途中用到 {} token（新的輸入、快取寫入與輸出；快取重讀不算），達到預算 {budget}，這一趟已經中止（{calls} 次呼叫之後）。",l.thread,p.budget_stop.unwrap())),
                "cap_usd"=>("usd",format!("預算：這一趟花到單趟的金額上限（--max-budget-usd {}），已經中止（{calls} 次呼叫）。",self.limits.usd)),
                _=>("turns",format!("這一趟到了回合上限（--max-turns {}），已經中止（{calls} 次呼叫）。",self.limits.turns))
            };
            let mut facts = json!({"capped":capped,"run":run,"calls":calls,"tokens_in_run":u.input,"fresh_in_run":u.fresh,"thread_tokens":fresh,"budget":budget});
            let mut refs = facts.clone();
            refs["in_run"] = json!(capped == "budget");
            refs["partial"] = json!(partial);
            if f.requeue {
                refs["requeued"] = json!(true)
            }
            let suffix = if f.requeue {
                "。讀信線換新，這件事交給新的讀信線重跑一次（帶這一趟做過的步驟）。"
            } else {
                ""
            };
            io.ledger(json!({"lane":l.id,"thread":l.thread,"event":it.id(),"kind":"stop","refs":refs,
                "text":format!("{why}事件 {}（{}）：{}。中止前的結果：{partial}{suffix}",it.id(),field(&it.ev,"from"),cut(field(&it.ev,"text"),160))}));
            facts["event"] = json!(it.id());
            facts["lane"] = json!(l.id);
            io.logos("lane.budget_stop", facts);
            tracing::warn!("lanes: {run} stopped ({capped}): {why}");
            said = format!("{why}中止前的結果：{partial}");
            reached = partial.into();
        }
        if let Some(b) = f.blocked {
            said.push_str(&format!("\n{}", receipt::blocked_line(&b)))
        }
        if f.requeue {
            self.item.ev["budget_requeued"] = json!(true);
            let spent = p.budget_stop.or(fresh).unwrap_or_default();
            io.move_mail(
                &mut self.item,
                l,
                &format!("the budget cut run {run} (thread {} at {spent})", l.thread),
                self.tools.iter().map(step_line).collect(),
            );
            wall_down(io, s, run);
            io.save(s);
            io.pump(0);
            return None;
        }
        if matches!(reason, "died" | "timeout" | "no_lane_tools") {
            let how = if reason == "no_lane_tools" {
                "車道工具未連線，行程以 exit 0 結束".into()
            } else if p.timed_out {
                format!(
                    "超過 {} 秒還沒結束，被 daemon 停下（{}）",
                    self.seconds(),
                    p.signal.as_deref().unwrap_or("SIGKILL")
                )
            } else if let Some(signal) = &p.signal {
                format!("行程被訊號 {signal} 結束")
            } else {
                let mut t = format!("行程以 exit {} 結束", p.code_text());
                if flag(&p.result["subtype"]) {
                    t.push_str(&format!("（{}）", string(&p.result["subtype"])))
                }
                t
            };
            let steps = self.tools[self.tools.len().saturating_sub(10)..]
                .iter()
                .map(step_line)
                .collect::<Vec<_>>();
            let mut death = json!({"run":run,"how":how,"after_s":self.duration(io.now()),"calls":calls,"steps":steps});
            let mut tail = self
                .stderr
                .split('\n')
                .rev()
                .filter(|s| !s.trim().is_empty())
                .take(2)
                .collect::<Vec<_>>();
            tail.reverse();
            for (key, text, n) in [
                ("last_text", folded(last_or_result), 120),
                ("stderr", folded(&tail.join(" ")), 160),
            ] {
                if !text.trim().is_empty() {
                    death[key] = json!(cut(text.trim(), n))
                }
            }
            self.item.deaths.push(death)
        }
        if reason == "normal" && l.kind == "fork" {
            let result = if self.result.is_empty() {
                "(無文字結果)"
            } else {
                &self.result
            };
            io.note(self.item.id(), json!({"result":cut(result,600)}));
            io.ledger(json!({"lane":l.id,"thread":l.thread,"event":self.item.id(),"kind":"action","text":format!("分身線結果：{}",cut(result,400)),"detail":l.transcript}))
        }
        let half_done = if reason == "no_lane_tools" {
            self.tools.iter().any(|t| {
                matches!(
                    field(t, "name"),
                    "Bash"
                        | "Write"
                        | "Edit"
                        | "MultiEdit"
                        | "NotebookEdit"
                        | "append_file"
                        | "Agent"
                        | "Task"
                ) && !flag(&t["error"])
            }) || !self.prod_changes.is_empty()
        } else {
            !self.last_text.is_empty() || !self.tools.is_empty()
        };
        Some(Ended {
            reason: reason.into(),
            process_exit: Some(f.process.into()),
            said,
            reached,
            reached_model: flag(&p.result) || calls > 0,
            half_done,
            wall_text: cut(&self.result, 200).into(),
            run_id: run.clone(),
            receipt: self.tok["receipt"]["outcome"].as_str().map(str::to_owned),
        })
    }
}
