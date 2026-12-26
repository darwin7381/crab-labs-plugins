//! A86–89. Query ownership afresh at each stage. An accepted report can
//! consume the claim that would otherwise authorize a handover.
use super::*;
use exit::{Attempt, ChildEvent, Ended, ExitIo, Process};
use std::path::Path;
use tasks::{curator_end, fanout_result, synthesis_handover, Return};

#[derive(Default, Clone)]
pub struct Claim {
    pub owned: bool,
    pub main_owns_call: bool,
    pub missing_receipt: bool,
    pub was_owed: bool,
}
pub trait SettleIo: ExitIo {
    fn claim(&self, _id: &str) -> Claim {
        Claim::default()
    }
    /// Receiver.report (S1/S11), including current version, result ordering,
    /// duplicate/awaiting-receipt checks and the synchronous spool barrier.
    fn report(&mut self, _refs: &[Value], _outcome: &str, _fields: Value) {}
    fn no_wake(&mut self, _context: Value, _event: &str, _note: &str) {}
    fn queue_run(&mut self, it: &mut Item);
    fn keeper(&self, _id: &str) -> Option<Value> {
        None
    }
    fn call_of_event(&self, _id: &str) -> Option<Value> {
        None
    }
    /// CallFacts.ended in take mode removes later[event] without a Call POST.
    fn calls_ended(
        &mut self,
        _event: &str,
        _call: &Value,
        _lane: &str,
        _how: &str,
        _result: Option<Value>,
    ) -> Result<(), String> {
        Ok(())
    }
}
#[derive(Copy, Clone)]
enum Task {
    Part,
    Synthesis,
    Curator,
}
fn task_owed(s: &State, it: &Item) -> Option<Task> {
    if let Some(fo) = it.ev["fanout"].as_str().and_then(|id| s.fanouts.get(id)) {
        if fo["synthesis"] == it.lane {
            return (!flag(&fo["done"])).then_some(Task::Synthesis);
        }
        if list(&fo["members"]).iter().any(|m| m == &it.lane) {
            return fo["results"][&it.lane].is_null().then_some(Task::Part);
        }
    }
    s.curator
        .as_ref()
        .is_some_and(|c| c["lane"] == it.lane)
        .then_some(Task::Curator)
}
fn release_schedule(io: &mut impl Journal, s: &mut State, it: &Item) {
    let Some(thread) = it.ev["tkey"]["thread"]
        .as_str()
        .or_else(|| s.lane(&it.lane).map(|l| l.thread.as_str()))
        .map(str::to_owned)
    else {
        return;
    };
    let Some(t) = s.threads.get_mut(&thread) else {
        return;
    };
    if t["key_kind"] != "schedule" || t["lane"] != it.lane {
        return;
    }
    t["lane"] = Value::Null;
    io.audit(json!({"lane":it.lane,"kind":"thread_released","thread":t["id"],"key":format!("schedule:{}",string(&t["key"])),"event":it.id()}));
    io.save(s)
}
fn end_words(reason: &str, it: &Item) -> String {
    match reason {
        "normal" => "這一趟結束了",
        "closed" => "車道被關閉",
        "gone" => "車道已經不在",
        "budget" => "對話線的 token 預算用完",
        "cap_turns" => "到了回合上限",
        "cap_usd" => "到了單趟金額上限",
        _ => return format!("連續 {} 次沒做完", it.attempts),
    }
    .into()
}
fn end_task(
    io: &mut impl SettleIo,
    s: &mut State,
    dir: &Path,
    it: &Item,
    why: &str,
    reached: &str,
) {
    let r = folded(reached);
    let r = r.trim();
    let id = field(&it.ev, "fanout");
    match task_owed(s, it) {
        Some(Task::Part) => {
            let text = if r.is_empty() {
                "沒有結果".into()
            } else {
                format!("結果到結束為止：{}", cut(r, 900))
            };
            fanout_result(
                io,
                s,
                id,
                &it.lane,
                &format!("（這一塊沒有用 report_result 交回就結束了：{why}；{text}）"),
            )
        }
        Some(Task::Synthesis) => {
            s.fanouts.get_mut(id).unwrap()["done"] = json!(iso(io.now()));
            io.save(s);
            let brief = cut(field(&s.fanouts[id], "brief"), 80);
            let result = if r.is_empty() {
                "（沒有文字結果）"
            } else {
                cut(r, 1500)
            };
            synthesis_handover(io,&it.lane,it.id(),&format!("扇出 {id} 的綜合線沒有交回結論就結束了（{why}）"),
                format!("〔扇出結果｜{id}〕主線交辦的「{brief}」，綜合線沒有用 deliver_synthesis 交回結論就結束了（{why}）。它做到的：{result}\n\n各塊交回的結果在帳本（ledger_query(text=\"扇出 {id}\")）。請你收尾，把結論回給要的人（通常是 Joey）。"),true)
        }
        Some(Task::Curator) => {
            let suffix = if r.is_empty() {
                String::new()
            } else {
                format!("；它最後寫的：{}", cut(r, 300))
            };
            curator_end(
                io,
                s,
                dir,
                &it.lane,
                Return::Ended,
                &format!("{why}{suffix}"),
            )
        }
        None => {}
    }
}
fn item_id(r: &Value) -> &str {
    field(r, "onsen_item_id")
}
fn exit_rule(io: &mut impl SettleIo, it: &Item, reason: &str, said: &str, gave_up: bool) {
    let no_tools = reason == "no_lane_tools";
    let mut pending = false;
    let mut owing = Vec::new();
    for ev in it.events() {
        let open = io.open_obs(field(ev, "id"));
        let refs = list(&ev["onsen_items"]);
        let missing = refs.iter().any(|r| io.claim(item_id(r)).missing_receipt);
        pending |= missing || !open.is_empty();
        if missing && reason == "normal" {
            continue;
        }
        if open.is_empty() && (!no_tools || refs.is_empty()) {
            continue;
        }
        if !refs.is_empty()
            && !refs.iter().any(|r| {
                io.claim(item_id(r)).owned
                    && !(r["kind"] == "schedule" && io.has_schedule_receipt(item_id(r)))
            })
        {
            continue;
        }
        owing.push((ev, open))
    }
    if owing.is_empty() {
        let note = if pending {
            "the run ended; no new hand-over to the main: recorded only"
        } else {
            "the run ended; the event owes nothing more: recorded only"
        };
        io.no_wake(
            json!({"kind":"lane_exit","rule":"exit-none","urgency":"silent","lane":it.lane}),
            it.id(),
            note,
        );
        return;
    }
    let ctx = json!({"kind":"lane_exit","rule":if no_tools||gave_up{"exit-failed"}else{"exit-owes"},"urgency":"ordered","lane":it.lane});
    for (ev, open) in owing {
        let id = field(ev, "id");
        let mut options = json!({});
        let mut cls = ev["cls"].as_str().or_else(|| ev["trigger"].as_str());
        let text = field(ev, "text");
        let why = if no_tools {
            format!("{said}\n原文：{text}")
        } else {
            let what = open
                .iter()
                .map(|o| match field(o, "kind") {
                    "joey" => "Joey 還沒收到這件事的回報".to_string(),
                    "peer" => format!("{} 還在等回答", field(o, "to")),
                    _ => format!("排程 run {} 還沒有回執", string(&o["run_id"])),
                })
                .collect::<Vec<_>>()
                .join("；");
            cls = cls
                .or_else(|| it.ev["cls"].as_str())
                .or_else(|| it.ev["trigger"].as_str());
            format!("{} 處理 {} 的事，結束時還欠：{what}。請主線接手並回報（由你回報 Joey 一次）。{said}\n原文：{text}",it.lane,field(ev,"from"))
        };
        if let Some(cls) = cls {
            options["cls"] = json!(cls)
        }
        io.hand_to_main(ctx.clone(), id, &why, options)
    }
}
fn calls_ended(io: &mut impl SettleIo, it: &Item, out: &str) {
    for ev in it.events() {
        let id = field(ev, "id");
        let Some(call) = io.call_of_event(id) else {
            continue;
        };
        let Some(rec) = io.event(id) else { continue };
        if list(&rec["obligations"])
            .iter()
            .any(|o| o["kind"] == "main" && matches!(field(o, "state"), "open" | "requested"))
        {
            continue;
        }
        let res = if out == "failed" {
            io.calls_ended(id, &call, &it.lane, "failed", None)
        } else {
            let mut result = json!({"text":rec["did"].as_str()});
            if call["kind"] == "scheduled" && !out.is_empty() {
                result["outcome"] = json!(if out == "nothing-to-do" {
                    "nothing_to_do"
                } else {
                    "ok"
                })
            }
            io.calls_ended(id, &call, &it.lane, "completed", Some(result))
        };
        if let Err(e) = res {
            tracing::error!("lanes: Call end observer failed: {e}")
        }
    }
}
pub struct Settlement<'a> {
    pub dir: &'a Path,
    pub backoff_ms: u64,
}
impl<'a> Settlement<'a> {
    pub fn new(dir: &'a Path, conf: &crate::config::AgentConf) -> Self {
        Self {
            dir,
            backoff_ms: conf.lanes_retry_backoff_ms.unwrap_or(5000),
        }
    }
    /// The complete A83 callback for the worker's child exit/error listeners.
    pub async fn finish(
        &self,
        io: &mut impl SettleIo,
        s: &mut State,
        closing: &mut close::Closing,
        a: &mut Attempt,
        event: ChildEvent,
        p: Process,
    ) {
        if let Some(e) = a.finish(io, s, closing, event, p).await {
            self.run_ended(io, s, &mut a.item, e);
            io.save(s);
            io.pump(0);
        }
    }
    /// Also called for never-started, disappeared and restored runs.
    pub fn run_ended(&self, io: &mut impl SettleIo, s: &mut State, it: &mut Item, e: Ended) {
        let reason = e.reason.as_str();
        let wall = reason.strip_prefix("wall:").is_some_and(|s| !s.is_empty());
        let retryable = wall || matches!(reason, "died" | "timeout" | "restore");
        if wall {
            it.attempts = (it.attempts - 1).max(0)
        }
        let refs: Vec<_> = it.refs().cloned().collect();
        if reason == "no_lane_tools" {
            if !it.reconnect && !e.half_done {
                it.reconnect = true;
                io.queue_run(it);
                return;
            }
            let why = if e.half_done {
                "車道工具未連線，可能已有操作生效，請先核對再接手"
            } else {
                "續接後車道工具仍未連線，請主線接手"
            };
            release_schedule(io, s, it);
            end_task(io, s, self.dir, it, why, &e.reached);
            exit_rule(
                io,
                it,
                reason,
                &format!("{} {why}。{}", it.lane, e.reached),
                false,
            );
            return;
        }
        let again = refs.is_empty()
            && retryable
            && it.attempts < 3
            && (task_owed(s, it).is_some()
                || io.event(it.id()).is_none()
                || it
                    .events()
                    .any(|ev| !io.open_obs(field(ev, "id")).is_empty()));
        if again {
            if matches!(reason, "died" | "timeout") {
                let wait = self.backoff_ms.saturating_mul(it.attempts.max(0) as u64);
                it.not_before = Some(io.now().saturating_add_unsigned(wait));
                io.pump(wait.saturating_add(20));
            }
            io.queue_run(it);
        }
        let item_exit = e.process_exit.as_deref().unwrap_or(reason);
        let api = matches!(
            item_exit,
            "wall:server_error" | "wall:api_error" | "wall:overload"
        );
        if let Some(l) = s.lane_mut(&it.lane) {
            if wall && !api {
                l.last_limit_refusal = Some(io.now());
                if let Some(clear) = io
                    .keeper(&l.id)
                    .and_then(|k| k["clearedMs"].as_i64())
                    .filter(|n| *n != 0)
                {
                    l.keeper_clear_used = Some(clear.max(l.keeper_clear_used.unwrap_or_default()))
                }
                io.save(s)
            } else if l.last_limit_refusal.is_some_and(|n| n != 0) && !wall && e.reached_model {
                l.last_limit_refusal = None;
                io.save(s)
            }
        }
        if again {
            return;
        }
        let lane_refs: Vec<_> = refs
            .iter()
            .filter(|r| !io.claim(item_id(r)).main_owns_call)
            .cloned()
            .collect();
        let explicitly_closed =
            reason == "closed" && s.lane(&it.lane).is_some_and(|l| l.close_requested);
        if explicitly_closed {
            io.report(&lane_refs, "reassigned", json!({"note":"分身被關掉"}))
        }
        let outcome = if it.stuck_restart {
            "cut"
        } else if item_exit == "normal" {
            "completed"
        } else if api {
            "error"
        } else if wall {
            if it.keeper_probe {
                "usage_limit_probe"
            } else {
                "usage_limit"
            }
        } else {
            "cut"
        };
        if !refs.is_empty() && !matches!(reason, "normal" | "closed" | "gone") {
            let mut fields = json!({});
            if matches!(outcome, "usage_limit" | "usage_limit_probe") {
                fields["retry_after"] = s
                    .lane(&it.lane)
                    .and_then(|l| io.keeper(&l.id))
                    .map_or(Value::Null, |k| k["resets_at"].clone())
            }
            if it.stuck_restart {
                fields["note"] = json!("卡住重開")
            }
            if e.half_done {
                fields["half_done"] = json!(true)
            }
            io.report(&lane_refs, outcome, fields)
        }
        if reason == "normal" {
            let owed: Vec<_> = lane_refs
                .iter()
                .filter(|r| io.claim(item_id(r)).was_owed)
                .cloned()
                .collect();
            io.report(&owed, "completed", json!({}))
        }
        release_schedule(io, s, it);
        let gave_up = retryable && it.attempts >= 3;
        end_task(io, s, self.dir, it, &end_words(reason, it), &e.reached);
        let said = if gave_up {
            exit::failed_handoff_text(it)
        } else {
            e.said
        };
        exit_rule(io, it, reason, &said, gave_up);
        if !explicitly_closed && matches!(reason, "normal" | "closed") {
            io.report(&lane_refs, outcome, json!({}))
        }
        calls_ended(io, it, e.receipt.as_deref().unwrap_or_default());
    }
}

pub trait MainCallbacks {
    fn offer_missed(&mut self, id: &str, outcome: &str);
    fn unbound_outcome(&self, id: &str) -> Option<String>;
    fn item_write_settled(&mut self, write: &Value, row: Option<&Value>);
    fn route_resume(&mut self, r: &Value, text: &str);
}
pub struct Main<'a>(pub Option<&'a mut dyn MainCallbacks>);
impl Main<'_> {
    pub fn offer_missed(&mut self, id: &str, outcome: Option<&str>) {
        if let Some(m) = &mut self.0 {
            m.offer_missed(id, outcome.unwrap_or("not_taken"))
        }
    }
    pub fn unbound_outcome(&self, id: &str) -> String {
        self.0
            .as_ref()
            .and_then(|m| m.unbound_outcome(id))
            .unwrap_or_else(|| "not_taken".into())
    }
    pub fn item_write_settled(&mut self, write: &Value, row: Option<&Value>) {
        if let Some(m) = &mut self.0 {
            m.item_write_settled(write, row)
        }
    }
    pub fn route_resume(&mut self, r: &Value, text: &str) {
        if let Some(m) = &mut self.0 {
            m.route_resume(r, text)
        }
    }
}
