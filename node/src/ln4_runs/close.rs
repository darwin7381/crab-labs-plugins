//! A82. Closed is immediate. Only the child present at that instant gets grace.
use super::*;
use std::{path::Path, time::Duration};
use tasks::{curator_end, Return, TaskIo};
use tokio::{sync::mpsc, task::AbortHandle};

pub trait CloseIo: TaskIo {
    fn running(&self, _lane: &str) -> Option<String> {
        None
    }
    fn recent_digest_lines(&self, _lane: &str, _tail: usize) -> Vec<String> {
        vec![]
    }
    fn release_steering(&mut self, _s: &mut State, _lane: &Lane) {}
    fn release_queue(&mut self, _lane: &str) {}
    fn return_closed(&mut self) {}
    fn steer_close(&mut self, _lane: &str, _run: &str, _text: String) {}
    fn open_event(&mut self, _id: &str, _row: Value) {}
    fn finish_topic(&mut self, _job: topics::Finish) {}
}
pub fn find_lane<'a>(s: &'a State, arg: &str) -> Option<&'a Lane> {
    let a = arg.trim().to_lowercase();
    let digits = |v: &str| !v.is_empty() && v.bytes().all(|c| c.is_ascii_digit());
    for (prefix, kind) in [
        ("reflex", "reflex"),
        ("worker", "worker"),
        ("fork", "fork"),
        ("反射線", "reflex"),
        ("工作線", "worker"),
        ("分身線", "fork"),
    ] {
        if let Some(rest) = a.strip_prefix(prefix) {
            let rest = rest.trim_start();
            let rest = rest.strip_prefix('#').unwrap_or(rest).trim_start();
            if digits(rest) {
                let n = rest.parse::<u64>().ok()?;
                return s.lanes.iter().find(|l| l.kind == kind && l.n == n);
            }
        }
    }
    if let Some(n) = a
        .strip_prefix("wo")
        .map(|v| v.strip_prefix('-').unwrap_or(v))
        .filter(|s| digits(s))
    {
        let key = format!("WO-{n}");
        if let Some(owner) = s.tickets.get(&key).and_then(|id| s.lane(id)) {
            return Some(owner);
        }
        let key = key.to_lowercase();
        return s
            .lanes
            .iter()
            .filter(|l| {
                l.title
                    .as_ref()
                    .is_some_and(|t| t.to_lowercase().contains(&key))
            })
            .max_by_key(|l| &l.created);
    }
    s.lanes.iter().find(|l| l.id.to_lowercase() == a)
}
#[derive(PartialEq, Copy, Clone)]
enum Via {
    Joey,
    Main,
}
impl Via {
    fn who(self) -> &'static str {
        if self == Self::Joey {
            "Joey 用 /lanes close"
        } else {
            "主線用 lane_close"
        }
    }
    fn writer(self) -> &'static str {
        if self == Self::Joey {
            "router"
        } else {
            "main"
        }
    }
    fn as_str(self) -> &'static str {
        if self == Self::Joey {
            "joey"
        } else {
            "main"
        }
    }
}
fn desc(l: &Lane) -> String {
    let title = l
        .title
        .as_ref()
        .filter(|v| !v.is_empty())
        .map(|v| format!("，「{v}」"))
        .unwrap_or_default();
    format!("{}（{}{title}）", l.label(), l.id)
}
fn joined(parts: &[String], fallback: &str) -> String {
    let s = parts.join("；");
    if s.is_empty() {
        fallback.into()
    } else {
        s
    }
}
struct Request {
    by: String,
    via: Via,
    at: i64,
    last: Vec<String>,
    run: String,
    timer: AbortHandle,
}
impl Drop for Request {
    fn drop(&mut self) {
        self.timer.abort()
    }
}
pub struct Closing {
    pub grace_ms: u64,
    active: HashMap<String, Request>,
    tx: mpsc::UnboundedSender<(String, String)>,
}
impl Closing {
    pub fn new(
        conf: &crate::config::AgentConf,
        tx: mpsc::UnboundedSender<(String, String)>,
    ) -> Self {
        Self {
            grace_ms: conf.lanes_close_grace_ms.map(|n| n.max(0) as u64).unwrap_or(30_000),
            active: HashMap::new(),
            tx,
        }
    }
    fn seconds(&self) -> u64 {
        self.grace_ms.saturating_add(500) / 1000
    }
    pub fn timeout(&self, io: &mut impl CloseIo, lane: &str, run: &str) {
        if self.active.get(lane).is_some_and(|r| r.run == run)
            && io.running(lane).as_deref() == Some(run)
        {
            io.terminate(lane, Some(run))
        }
    }
    pub fn lane_close(
        &mut self,
        io: &mut impl CloseIo,
        s: &mut State,
        dir: &Path,
        id: &str,
    ) -> String {
        let Some(l) = s.lane(id) else {
            return "no such lane".into();
        };
        if l.status == "closed" {
            return format!("{id} is already closed");
        }
        if self.close(io, s, dir, id, "main", Via::Main) {
            format!("closing {id}: its running run has {} s to report where it is, then it is stopped; what it reached goes to the ledger when it ends.",self.seconds())
        } else {
            format!("closed {id}")
        }
    }
    /// Called by the authorized tg /lanes close branch.
    pub fn command(
        &mut self,
        io: &mut impl CloseIo,
        s: &mut State,
        dir: &Path,
        text: &str,
        who: &str,
    ) -> String {
        let arg = text
            .split_whitespace()
            .skip(2)
            .collect::<Vec<_>>()
            .join(" ");
        let Some(l) = find_lane(s, &arg) else {
            return format!(
                "找不到這條車道：{}。用 /lanes 看清單。",
                if arg.is_empty() { "(沒寫)" } else { &arg }
            );
        };
        let id = l.id.clone();
        let label = l.label();
        if l.status == "closed" {
            return format!("{label} 已經關了。");
        }
        let running = self.close(io, s, dir, &id, who, Via::Joey);
        io.logos(
            "lane.command",
            json!({"cmd":"close","by":who,"lane":id,"was_running":running}),
        );
        if running {
            format!("正在關閉 {label}（{id}）：它正在跑的那一趟有 {} 秒收尾，已請它先告訴你它做到哪，時間到還沒結束就停掉。它結束後，做到哪（它最後回報的、最後的工具結果）會寫進帳本，主線下一次摘要會看到。",self.seconds())
        } else {
            format!("已關閉 {label}（{id}）。它沒有在執行；它在帳本裡最後的紀錄已附在給主線的那一筆裡。")
        }
    }
    fn close(
        &mut self,
        io: &mut impl CloseIo,
        s: &mut State,
        dir: &Path,
        id: &str,
        who: &str,
        via: Via,
    ) -> bool {
        let lines = io.recent_digest_lines(id, 3);
        let last = lines[lines.len().saturating_sub(3)..]
            .iter()
            .map(|s| s.strip_prefix("• ").unwrap_or(s).to_string())
            .collect::<Vec<_>>();
        let run = io.running(id);
        let l = s.lane_mut(id).unwrap();
        l.status = "closed".into();
        l.closed_at.get_or_insert_with(|| iso(io.now()));
        l.close_requested = true;
        io.save(s);
        if s.steering.iter().any(|(lane, items)| {
            lane == id
                && items
                    .iter()
                    .any(|v| !list(&v["ev"]["onsen_items"]).is_empty())
        }) {
            let lane = s.lane(id).unwrap().clone();
            io.release_steering(s, &lane)
        }
        s.topics.retain(|_, v| v != id);
        s.tickets.retain(|_, v| v != id);
        let l = s.lane_mut(id).unwrap();
        if l.kind == "worker" && l.topic.is_some() && l.topic_done.is_none() {
            l.topic_close = Some("pending".into())
        }
        let l = l.clone();
        io.save(s);
        io.release_queue(id);
        io.return_closed();
        io.audit(json!({"lane":id,"kind":"closed","by":who,"was_running":run.is_some(),"title":l.title,"grace_ms":if run.is_some(){self.grace_ms}else{0}}));
        let who2 = via.who();
        let Some(run) = run else {
            if let Some(job) = topics::reserve(io, s, id, who2, true) {
                io.finish_topic(job)
            }
            curator_end(io, s, dir, id, Return::Ended, &format!("{who2} 關閉了它"));
            let records = joined(&last, "（沒有）");
            if via == Via::Joey {
                io.open_event(&format!("lanes-close-{id}-{}",io.now()),json!({"class":"joey","owner":"router","lane":id,"thread":l.thread,"from":who,"text":format!("/lanes close {id}"),"obligations":[],
                    "fields":{"did":format!("Joey 關閉 {}，當時沒有在執行；它最後的紀錄：{records}",desc(&l))}}));
            }
            io.ledger(json!({"lane":via.writer(),"thread":l.thread,"kind":"action",
                "text":format!("{who2} 關閉 {}，當時沒有在執行。它在帳本裡最後的紀錄：{records}。這件事如果還沒做完，由主線決定要不要接手。",desc(&l)),
                "refs":{"closed":id,"by":who,"was_running":false}}));
            return false;
        };
        io.steer_close(id,&run,format!("{}關閉了這條車道。現在停手，不要開始新的步驟：用 notify_joey 一句話說你做到哪（做完了什麼、還剩什麼、結果在哪裡），再 receipt，然後結束。{} 秒後這一趟會被停掉。",if via==Via::Joey{"Joey"}else{"主線"},self.seconds()));
        let key = (id.to_string(), run.clone());
        let tx = self.tx.clone();
        let wait = Duration::from_millis(self.grace_ms);
        let timer = tokio::spawn(async move {
            tokio::time::sleep(wait).await;
            let _ = tx.send(key);
        })
        .abort_handle();
        self.active.insert(
            id.into(),
            Request {
                by: who.into(),
                via,
                at: io.now(),
                last,
                run,
                timer,
            },
        );
        true
    }
    pub fn record(
        &mut self,
        io: &mut impl CloseIo,
        s: &mut State,
        lane: &Lane,
        end: CloseRecord<'_>,
    ) {
        let Some(c) = self.active.remove(&lane.id) else {
            return;
        };
        c.timer.abort();
        let CloseRecord {
            run,
            event,
            tools,
            last_text,
            results,
            signal,
        } = end;
        let reported = tools
            .iter()
            .filter_map(|t| {
                let name = field(t, "name").strip_prefix("mcp__lane__")?;
                if !matches!(
                    name,
                    "notify_joey" | "ask_joey" | "handoff_main" | "receipt"
                ) {
                    return None;
                }
                let arg = ["text", "did", "summary"]
                    .iter()
                    .map(|&k| &t["input"][k])
                    .find(|v| !v.is_null())
                    .map(string)
                    .unwrap_or_default();
                Some(format!("{name}：{}", cut(&folded(&arg), 240)))
            })
            .collect::<Vec<_>>();
        let stopped = signal.filter(|s| !s.is_empty()).map_or_else(
            || "它自己收尾結束了".into(),
            |signal| format!("寬限 {} 秒到了還沒結束，已停掉（{signal}）", self.seconds()),
        );
        let last = folded(last_text);
        let last = cut(&last, 240);
        let who2 = c.via.who();
        let n = reported.len();
        io.note(event,json!({"lane_closed":{"by":c.by,"via":c.via.as_str(),"run":run,"reported":n,"stopped":signal,"last":(!last.is_empty()).then_some(last)}}));
        let result = if results.is_empty() {
            String::new()
        } else {
            format!("最後的工具結果：{}。", cut(&results.join(" ｜ "), 400))
        };
        io.ledger(json!({"lane":c.via.writer(),"thread":lane.thread,"event":event,"kind":"action",
            "text":format!("{who2} 關閉 {}，當時正在執行 {run}；{stopped}。它在這一趟最後回報的：{}。最後的文字：{}。{result}之前的帳本紀錄：{}。這件事如果還沒做完，由主線決定要不要接手。",
                desc(lane),joined(&reported,"（沒有回報）"),if last.is_empty(){"（沒有）"}else{last},joined(&c.last,"（沒有）")),
            "refs":{"closed":lane.id,"by":c.by,"was_running":true,"run":run,"reported":n,"stopped":signal}}));
        io.logos(
            "lane.closed",
            json!({"lane":lane.id,"run":run,"reported":n,"signal":signal,"by":c.by}),
        );
        if let Some(job) = topics::reserve(io, s, &lane.id, who2, true) {
            io.finish_topic(job)
        }
    }
}
pub struct CloseRecord<'a> {
    pub run: &'a str,
    pub event: &'a str,
    pub tools: &'a [Value],
    pub last_text: &'a str,
    pub results: &'a [String],
    pub signal: Option<&'a str>,
}
