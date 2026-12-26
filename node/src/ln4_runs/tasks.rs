//! A77–80 and task completion used by A82, A86 and recovery.
use super::*;
use std::fs;
use std::path::Path;

pub trait TaskIo: Journal {
    /// A8 inserts the lane and thread into s and returns its id.
    fn allocate(&mut self, s: &mut State, kind: &str, opts: Value) -> Option<String>;
    fn enqueue(&mut self, ev: &Value, lane: &str, priority: u8);
    fn own_tag(&self, rule: &str, _lane: &str) -> Value {
        json!({"rule":rule,"decided_by":"old"})
    }
    fn route(&mut self, row: Value, event: Option<&Value>);
    fn hand_to_main(&mut self, wake: Value, event: &str, why: &str, options: Value);
    fn proposals(&self) -> Vec<Value> {
        vec![]
    }
    fn terminate(&mut self, _lane: &str, _run: Option<&str>) {}
}
pub(super) fn mesh(id: &str, text: &str, instruction: String) -> Value {
    json!({"id":id,"source":"mesh","from":"main","text":text,"meta":{},"notif":{"method":"","params":{}},"synthetic":instruction})
}
pub(super) fn dispatch(io: &mut impl TaskIo, l: &Lane, ev: Value, p: u8, rule: &str, note: String) {
    io.enqueue(&ev, &l.id, p);
    let mut row = json!({"event":ev["id"],"source":"main","from":"main","target":"lane","lane":l.id,"thread":l.thread,"note":note});
    if let Value::Object(tag) = io.own_tag(rule, &l.id) {
        row.as_object_mut().unwrap().extend(tag)
    }
    io.route(row, Some(&ev))
}
pub fn fork(
    io: &mut impl TaskIo,
    s: &mut State,
    task: &str,
    session: Option<&str>,
) -> Option<String> {
    let task = task.trim();
    let Some(session) = session.filter(|_| !task.is_empty()) else {
        return Some("fork needs a task and a registered main".into());
    };
    let id = io.allocate(s, "fork", json!({"fork_from":session}))?;
    let ev=mesh(&format!("ev-{}-{}",io.now(),short_id()),task,format!("[車道事件｜主線開分身線]\n你現在是分身線（不是主線）。任務：\n{task}\n\n完成後用 ledger_write(kind=action) 寫結論，並用 notify_joey 收尾。"));
    dispatch(
        io,
        s.lane(&id)?,
        ev,
        3,
        "fork",
        format!("fork of {session}"),
    );
    Some(format!(
        "fork {id} started from your session {session}; its result arrives in your digest."
    ))
}
pub fn fan_out(io: &mut impl TaskIo, s: &mut State, a: &Value) -> Option<String> {
    let tasks: Vec<_> = list(&a["tasks"])
        .iter()
        .map(|v| js(v).trim().to_string())
        .filter(|s| !s.is_empty())
        .take(8)
        .collect();
    let brief = string(&a["conclusion"]);
    let brief = brief.trim();
    let n = tasks.len();
    if n < 2 || brief.is_empty() {
        return Some("fan_out needs at least two tasks and the conclusion you want".into());
    }
    let id = format!("fo-{}", short_id());
    s.fanouts.insert(id.clone(),json!({"id":id,"brief":brief,"tasks":tasks,"members":[],"results":{},"created":iso(io.now())}));
    for (index, t) in tasks.iter().enumerate() {
        let lane = io.allocate(s, "reflex", json!({}))?;
        s.fanouts.get_mut(&id)?["members"]
            .as_array_mut()?
            .push(json!(lane));
        let i = index + 1;
        let mut ev=mesh(&format!("ev-fo-{}",short_id()),t,format!("[車道事件｜主線扇出 {id}｜第 {i}/{n} 塊]\n{t}\n\n只做這一塊，查完用 report_result 把結果交回（不要通知 Joey）。"));
        ev["fanout"] = json!(id);
        dispatch(
            io,
            s.lane(&lane)?,
            ev,
            2,
            "fan_out",
            format!("fanout {id} part {i}/{n}"),
        );
    }
    io.save(s);
    let excerpts = tasks
        .iter()
        .map(|t| cut(t, 30))
        .collect::<Vec<_>>()
        .join("；");
    io.ledger(json!({"lane":"main","kind":"action","text":format!("主線扇出 {id}：{n} 塊（{excerpts}），結論要求：{}",cut(brief,200)),"refs":{"fanout":id}}));
    let members = list(&s.fanouts[&id]["members"])
        .iter()
        .map(string)
        .collect::<Vec<_>>()
        .join(", ");
    Some(format!("fan-out {id}: {n} lanes started ({members}). One synthesis lane will deliver one conclusion to you when all are back. Tell Joey it is under way if he is waiting."))
}
pub fn report_result(
    io: &mut impl TaskIo,
    s: &mut State,
    fanout: Option<&str>,
    lane: &str,
    text: &str,
) -> Result<String, &'static str> {
    let Some(id) = fanout.filter(|x| !x.is_empty()) else {
        return Ok("refused: report_result is for fan-out tasks only; close with notify_joey, reply_agent or receipt.".into());
    };
    let text = text.trim();
    if text.is_empty() {
        return Err("empty text");
    }
    fanout_result(io, s, id, lane, text);
    Ok("result handed to the synthesis. You are done; nothing goes to Joey from you.".into())
}
pub(super) fn fanout_result(io: &mut impl TaskIo, s: &mut State, id: &str, lane: &str, text: &str) {
    let Some(fo) = s.fanouts.get_mut(id) else {
        return;
    };
    if !fo["results"][lane].is_null() {
        return;
    }
    fo["results"][lane] = json!(cut(text, 6000));
    io.save(s);
    io.ledger(json!({"lane":lane,"kind":"action","text":format!("扇出 {id} 的一塊交回：{}",cut(text,200)),"refs":{"fanout":id}}));
    let fo = &s.fanouts[id];
    if flag(&fo["synthesis"])
        || list(&fo["members"])
            .iter()
            .any(|m| fo["results"][string(m)].is_null())
    {
        return;
    }
    let Some(syn) = io.allocate(s, "synthesis", json!({})) else {
        return;
    };
    s.fanouts.get_mut(id).unwrap()["synthesis"] = json!(syn);
    io.save(s);
    let fo = &s.fanouts[id];
    let members = list(&fo["members"]);
    let parts = members
        .iter()
        .enumerate()
        .map(|(i, m)| {
            format!(
                "## 第 {} 塊：{}\n{}",
                i + 1,
                string(&fo["tasks"][i]),
                string(&fo["results"][string(m)])
            )
        })
        .collect::<Vec<_>>()
        .join("\n\n");
    let brief = field(fo, "brief");
    let mut ev=mesh(&format!("ev-syn-{}",short_id()),brief,format!("[車道事件｜主線扇出｜綜合線]\n主線把一件事拆成 {} 塊交給查詢線，結果都在下面。你是綜合線：讀完全部，整理成一份結論（每一塊的狀態，加一個整體判斷），用 deliver_synthesis 交給主線，一次。不要通知 Joey，不要再開線。\n\n主線的要求：{brief}\n\n{parts}",members.len()));
    ev["fanout"] = json!(id);
    if let Some(l) = s.lane(&syn) {
        dispatch(io, l, ev, 2, "fan_out-synthesis", format!("fanout {id}"))
    }
}
pub(super) fn synthesis_handover(
    io: &mut impl TaskIo,
    lane: &str,
    event: &str,
    why: &str,
    content: String,
    exit: bool,
) {
    let (kind, rule) = if exit {
        ("lane_exit", "exit-synthesis")
    } else {
        ("handoff", "handoff-synthesis")
    };
    io.hand_to_main(json!({"kind":kind,"rule":rule,"urgency":"ordered","lane":lane}),event,why,
        json!({"id":format!("syn-{}",short_id()),"content":content,"meta":{"chat_id":"lanes","user":"lanes","user_id":"lanes","via":"lanes","kind":"synthesis"}}))
}
pub fn deliver_synthesis(
    io: &mut impl TaskIo,
    s: &mut State,
    lane: &Lane,
    event: &str,
    synthesis: Option<&str>,
    text: &str,
) -> Result<String, &'static str> {
    let Some(id) = synthesis.filter(|x| !x.is_empty()) else {
        return Ok("refused: deliver_synthesis is for the synthesis lane only.".into());
    };
    let text = text.trim();
    if text.is_empty() {
        return Err("empty text");
    }
    if let Some(fo) = s.fanouts.get_mut(id) {
        fo["done"] = json!(iso(io.now()));
        io.save(s)
    }
    io.ledger(json!({"lane":lane.id,"thread":lane.thread,"event":event,"kind":"action","text":format!("綜合結論交給主線：{}",cut(text,300)),"refs":{"fanout":id}}));
    let fo = s.fanouts.get(id);
    let brief = fo.map_or("", |f| cut(field(f, "brief"), 80));
    let n = fo.map_or("?".into(), |f| list(&f["members"]).len().to_string());
    synthesis_handover(io,&lane.id,event,&format!("扇出 {id} 的綜合結論"),format!("〔扇出結果｜{id}〕主線交辦的「{brief}」，{n} 條查詢線的結果已由綜合線整理成一份：\n\n{text}\n\n請你把結論回給要的人（通常是 Joey）。"),false);
    io.logos(
        "lane.synthesis",
        json!({"fanout":id,"lane":lane.id,"queued":true,"chars":text.encode_utf16().count()}),
    );
    Ok(
        "queued for the main: it gets your conclusion when it is free (at once if it is idle)."
            .into(),
    )
}

fn open_proposals(io: &impl TaskIo) -> Vec<(Value, Value)> {
    let mut out = Vec::new();
    for e in io.proposals() {
        for p in list(&e["proposals"])
            .iter()
            .filter(|p| !flag(&p["decision"]))
        {
            out.push((e.clone(), p.clone()))
        }
    }
    out
}
pub fn curate_memory(
    io: &mut impl TaskIo,
    s: &mut State,
    dir: &Path,
    memory: &Path,
    note: &str,
) -> Option<String> {
    if let Some(c) = &s.curator {
        return Some(format!(
            "a curator lane ({}) already holds the write right",
            field(c, "lane")
        ));
    }
    let props = open_proposals(io);
    if props.is_empty() {
        return Some("no memory proposals waiting since the last curation".into());
    }
    let lane = io.allocate(s, "curator", json!({}))?;
    let event = format!("ev-cur-{}", short_id());
    let given = props.iter().map(|(_, p)| &p["id"]).collect::<Vec<_>>();
    s.curator = Some(json!({"lane":lane,"since":iso(io.now()),"event":event,"given":given}));
    io.save(s);
    let run = dir.join("run");
    let _ = fs::create_dir_all(&run).and_then(|_| fs::write(run.join("memory-writer"), &lane));
    io.audit(json!({"lane":lane,"kind":"write_right","to":lane,"how":"granted"}));
    let lines = props
        .iter()
        .enumerate()
        .map(|(i, (_, p))| {
            format!(
                "{}. {} {}：{}",
                i + 1,
                io.stamp(field(p, "at")),
                field(p, "lane"),
                cut(&js(&p["text"]), 300)
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    let n = props.len();
    let note = if note.trim().is_empty() {
        "整理累積的記憶提案。"
    } else {
        note.trim()
    };
    let ev=mesh(&event,"curate memory proposals",format!("[車道事件｜主線交辦｜整理記憶提案]\n{note}\n\n待處理的記憶提案 {n} 筆：\n{lines}\n\n記憶目錄：{}。先讀相關的記憶檔，再決定每一筆：寫進去、或衝突時寫一筆「建議刪除」提案留給主線。做完用 curator_done 交回寫入權。",memory.display()));
    dispatch(
        io,
        s.lane(&lane)?,
        ev,
        3,
        "curate_memory",
        format!("{n} proposals"),
    );
    io.ledger(json!({"lane":"main","kind":"action","text":format!("主線把記憶寫入權交給整理線 {lane}（{n} 筆提案）"),"refs":{"write_right":lane}}));
    Some(format!("curator {lane} holds the memory write right and works through {n} proposal(s). curate_stop takes it back."))
}
pub fn curate_stop(io: &mut impl TaskIo, s: &mut State, dir: &Path) -> String {
    let Some(c) = &s.curator else {
        return "no curator lane holds the write right; you have it".into();
    };
    let id = string(&c["lane"]);
    curator_end(io, s, dir, &id, Return::Revoked, "");
    format!("write right taken back from {id}; its unprocessed proposals stay open for the next curation.")
}
pub fn curator_done(
    io: &mut impl TaskIo,
    s: &mut State,
    dir: &Path,
    lane: &Lane,
    summary: &str,
) -> String {
    if lane.kind != "curator" {
        return "refused: curator_done is for the curator lane only.".into();
    }
    curator_end(io, s, dir, &lane.id, Return::Done, summary.trim());
    "write right returned to the main.".into()
}
#[derive(Clone, Copy, PartialEq)]
pub enum Return {
    Done,
    Revoked,
    Ended,
}
pub fn curator_end(
    io: &mut impl TaskIo,
    s: &mut State,
    dir: &Path,
    lane: &str,
    how: Return,
    summary: &str,
) {
    if !s.curator.as_ref().is_some_and(|c| c["lane"] == lane) {
        return;
    }
    let c = s.curator.take().unwrap();
    io.save(s);
    let event = field(&c, "event");
    let (reason,patch,text)=match how{
        Return::Done=>("done",json!({"result":if summary.is_empty(){"(整理線沒有寫摘要)"}else{cut(summary,600)}}),
            format!("整理線交回記憶寫入權：{}",cut(summary,400))),
        Return::Revoked=>("revoked",json!({"did":"主線收回記憶寫入權；還沒處理的記憶提案留著，下次整理再給"}),
            format!("主線收回記憶寫入權（{lane}）；還沒處理的記憶提案留在帳本，沒有丟。")),
        Return::Ended=>("ended",json!({"did":format!("整理線沒有用 curator_done 交回寫入權就結束了（{}）；寫入權已回到主線，還沒處理的記憶提案留著",cut(summary,200))}),
            format!("整理線 {lane} 沒有交回記憶寫入權就結束了（{}）；寫入權回到主線，還沒處理的記憶提案留在帳本，沒有丟。",cut(summary,300)))
    };
    if !event.is_empty() {
        io.note(event, patch)
    }
    let _ = fs::remove_file(dir.join("run/memory-writer"));
    io.audit(json!({"lane":lane,"kind":"write_right","to":"main","how":reason}));
    io.ledger(json!({"lane":if how==Return::Revoked{"main"}else{lane},"kind":"action","text":text,"refs":{"write_right":"main","from":lane,"how":reason}}));
    if how == Return::Ended && !event.is_empty() {
        io.hand_to_main(json!({"kind":"lane_exit","rule":"exit-curator","urgency":"ordered","lane":lane}),event,
            &format!("整理線 {lane} 沒有用 curator_done 交回寫入權就結束了（{}）。寫入權已經回到你手上，記憶目錄又只有你寫；它沒處理的記憶提案還開著（memory_decide 決定，或之後再 curate_memory）。",cut(summary,300)),json!({}));
    }
    if how == Return::Done {
        for (e, p) in open_proposals(io) {
            if !list(&c["given"]).contains(&p["id"]) {
                continue;
            }
            let ev = field(&e, "id");
            let id = field(&p, "id");
            // Read back prior edits if this event held more than one proposal.
            let current = io.event(ev).unwrap_or(e.clone());
            let mut props = list(&current["proposals"]).to_vec();
            for x in props
                .iter_mut()
                .filter(|x| x["id"] == id && !flag(&x["decision"]))
            {
                x["decision"] = json!("curated");
                x["writer"] = json!(lane);
                x["decided_at"] = json!(iso(io.now()));
            }
            io.note(ev, json!({"proposals":props}));
            if flag(&p["joey"]) {
                io.ledger(json!({"lane":lane,"thread":e["thread"],"event":ev,"kind":"memory_decision","text":format!("記憶提案 {id}：由整理線 {lane} 處理過（見它交回的摘要）"),
                    "refs":{"proposal_id":id,"decision":"curated","reason":cut(summary,300),"writer":lane,"joey":true}}));
            }
        }
    }
    if how == Return::Revoked {
        io.terminate(lane, None)
    }
}
