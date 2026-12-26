//! A58–A62. Synthetic routing entrances. The router owns S, lane allocation,
//! events, handoffs and queue insertion. No tool is authorized here.
use super::*;
use crate::onsen::{iso, uuid};
use std::{fs, path::Path};
fn short() -> String {
    crate::onsen::hex(3)
}
fn base36(mut v: u64) -> String {
    let mut digits = vec![];
    loop {
        digits.push(char::from_digit((v % 36) as u32, 36).unwrap());
        v /= 36;
        if v == 0 {
            break;
        }
    }
    digits.into_iter().rev().collect()
}
fn event(id: &str, text: &str, synthetic: String) -> V {
    json!({"id":id,"source":"mesh","from":"main","text":text,"meta":{},"notif":{"method":"","params":{}},"synthetic":synthetic})
}
fn meta(kind: &str) -> V {
    json!({"chat_id":"lanes","user":"lanes","user_id":"lanes","via":"lanes","kind":kind})
}

pub trait Router {
    fn save(&mut self, _state: &V) {}
    fn log(&mut self, _record: V) {}
    fn observe(&mut self, _tag: &str, _fields: V) {}
    fn ledger(&mut self, _row: V) {}
    fn note(&mut self, _event: &str, _fields: V) {}
    fn alive(&self, _pid: i64) -> bool {
        false
    }
    fn owe_main(&mut self, _id: &str, _kind: &str, _notif: V, _fields: V) {}
    fn mark_end(&mut self, _reason: &str) {}
    fn signals(&mut self, _pid: i64) {}
    fn clear_refusal(&mut self, _pid: i64) {}
    fn tools_changed(&mut self) {}
    async fn worker(&mut self, _title: &str, _brief: &str, _words: &[String]) -> Result<V, String> {
        Err(String::new())
    }
    async fn link(&mut self, _topic: &V) -> Option<String> {
        None
    }
    fn lane(&mut self, _kind: &str, _fields: V) -> Result<V, String> {
        Err("lane allocator unavailable".into())
    }
    fn enqueue(&mut self, _ev: &V, _lane: &str, _priority: u8) {}
    fn own_tag(&self, rule: &str, _lane: &str) -> V {
        json!({"rule":rule,"decided_by":"old"})
    }
    fn route(&mut self, _row: V, _ev: &V) {}
    fn handoff(
        &mut self,
        _wake: V,
        _event: &str,
        _text: &str,
        _id: Option<String>,
        _carry: Option<V>,
    ) {
    }
    fn terminate_run(&mut self, _lane: &str) {}
}
impl Router for service::NotInstalled {}
/// Schedule only from the verified living-main path. The keeper, not the
/// router, starts the replacement process.
pub fn schedule_signals(pid: i64) {
    let Ok(pid) = i32::try_from(pid) else { return };
    if pid <= 1 {
        return;
    }
    for (ms, signal) in [(500, libc::SIGTERM), (15000, libc::SIGKILL)] {
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(ms)).await;
            unsafe {
                if signal == libc::SIGTERM || libc::kill(pid, 0) == 0 {
                    libc::kill(pid, signal);
                }
            }
        });
    }
}
pub fn expected(dir: &Path, state: &V) -> Vec<String> {
    [
        fs::read_to_string(dir.join("main-expected"))
            .unwrap_or_default()
            .trim()
            .to_owned(),
        st(&state["renew"]["new_sid"]),
    ]
    .into_iter()
    .filter(|s| !s.is_empty())
    .collect()
}
pub fn registered(dir: &Path, sid: &str) {
    let _ = fs::write(dir.join("main-expected"), sid);
}
pub fn changed(dir: &Path, state: &mut V, pid: Option<i64>, io: &mut impl Router) {
    if let Some(pid) = pid.filter(|p| *p != 0) {
        io.clear_refusal(pid);
        if yes(&state["renew"]) {
            state.as_object_mut().unwrap().remove("renew");
            io.save(state);
            let _ = fs::remove_file(dir.join("run/renew"));
        }
    }
    io.tools_changed();
    io.observe("lane.main_gen", json!({"pid":pid,"role":"tg"}))
}
pub struct Tasks<'a, R> {
    pub dir: &'a Path,
    pub state: &'a mut V,
    pub io: &'a mut R,
    pub now: i64,
}
impl<R: Router> Tasks<'_, R> {
    /// Called by c4 after c1 claims the command item.
    pub fn renew(
        &mut self,
        command: &str,
        who: &str,
        tg: bool,
        main: Option<&V>,
        brief: impl FnOnce(i64) -> String,
    ) -> String {
        if command.split_whitespace().nth(1) != Some("renew") {
            return "用法：/main renew（把主線換成新的 session，交接焦點卡與帳本）".into();
        }
        if !tg || self.state.is_null() {
            return "這個 daemon 不管主線。".into();
        }
        let Some(m) = main.filter(|g| self.io.alive(n(&g["pid"]))) else {
            return "目前沒有登記中、活著的主線可以交接。".into();
        };
        if yes(&self.state["renew"]) {
            return "主線交接已經在進行中。".into();
        }
        let new = uuid();
        let generation = self.state["main_gen"].as_i64().unwrap_or(1) + 1;
        let old = s(&m["session_id"]);
        self.state["main_gen"] = json!(generation);
        self.state["renew"] = json!({"new_sid":new,"old_sid":old,"old_pid":m["pid"],"at":iso(self.now),"by":who,"old_tokens":0});
        self.io.save(self.state);
        let dir = self.dir.join("run");
        if let Err(e) =
            fs::create_dir_all(&dir).and_then(|_| fs::write(dir.join("renew"), format!("{new}\n")))
        {
            self.state.as_object_mut().unwrap().remove("renew");
            self.io.save(self.state);
            return format!("交接失敗：寫不了交接標記（{e}）。");
        }
        self.io
            .log(json!({"lane":"main","kind":"main_handover_start","from":old,"to":new,"by":who}));
        self.io
            .observe("lane.main_renew", json!({"from":old,"to":new,"by":who}));
        let mut md = meta("handover");
        md["no_reply"] = json!("true");
        self.io.owe_main(&format!("renew-{}",base36(self.now as u64)),"carry",json!({"method":"notifications/claude/channel","params":{"content":brief(generation),"meta":md}}),json!({"cls":"joey","from":who,"text":format!("/main renew → {new}"),"target":new}));
        let from = cut(old, 8);
        self.io.ledger(json!({"lane":"router","kind":"action","text":format!("main handover：主線交接給新 session {}（第 {generation} 代，上一代 {from}），交接內容排給新的主線",cut(&new,8)),"refs":{"from":old,"to":new,"gen":generation}}));
        self.io.mark_end("replaced");
        self.io.signals(n(&m["pid"]));
        format!("主線換新中：舊 session {from} 會結束，新的主線接手時會先收到交接內容（焦點卡、答應過的事、待處理的交辦、開著的車道、最近 24 小時的活動清單）。")
    }
    fn queue(&mut self, lane: &V, ev: V, priority: u8, rule: &str, note: String) {
        let id = s(&lane["id"]);
        self.io.enqueue(&ev, id, priority);
        let mut row = self.io.own_tag(rule, id);
        row.as_object_mut().unwrap().extend(json!({"event":ev["id"],"source":"main","from":"main","target":"lane","lane":id,"thread":lane["thread"],"note":note}).as_object().unwrap().clone());
        self.io.route(row, &ev);
    }
    pub async fn open_worker(&mut self, args: &V, turn: digest::View<'_>) -> String {
        let (title, brief) = (st(&args["title"]), st(&args["brief"]));
        let (title, brief) = (title.trim(), brief.trim());
        if title.is_empty() || brief.is_empty() {
            return "open_worker needs title and brief".into();
        }
        let words = if turn
            .current
            .is_some_and(|g| g["state"] == "in_turn" && yes(&g["prompt_id"]))
        {
            turn.events
                .iter()
                .map(|e| turn.words(e, true))
                .filter(|w| !w.is_empty())
                .collect()
        } else {
            vec![]
        };
        let lane = match self.io.worker(title, brief, &words).await {
            Ok(l) => l,
            Err(why) => {
                let why = if why.is_empty() {
                    "its topic mode is off, or Telegram refused"
                } else {
                    &why
                };
                return format!("refused: this bot cannot open a topic in Joey's private chat now ({why}). Nothing was opened: do the work yourself, or fork(task) for a side task.");
            }
        };
        let ev=event(&format!("ev-{}-{}",self.now,short()),brief,format!("[車道事件｜主線交辦｜工作線開啟]\n任務標題：{title}\n主線的簡報：\n{brief}\n\n先在話題裡用 notify_joey 跟 Joey 打個招呼並說明你接下來要做什麼，然後開始做。"));
        let topic = st(&lane["topic"]);
        self.queue(&lane, ev, 3, "open_worker", format!("topic {topic}"));
        let link = self
            .io
            .link(&lane["topic"])
            .await
            .unwrap_or_else(|| "link: the bot username is not known yet".into());
        let name = alt(&lane["topic_name"], title);
        let mut response=format!("worker {} opened in topic #{topic} 「{name}」 ({link}); thread {}. Joey can talk to it inside that topic. When the work is done, close it with lane_close: the topic gets a ✅ icon and stays (never deleted); what he types there afterwards comes to you, and your reply lands in that topic.",st(&lane["id"]),st(&lane["thread"]));
        if yes(&lane["anchor"]) {
            let file = st(&lane["anchor"]);
            response+=&format!(" Its anchor file is {file} (the worker writes it; nothing else under knowledge/): list it in knowledge/REANCHOR.md now, one line「{name}：定錨檔：{file}」(you are REANCHOR.md's only writer), and take it off when the line is closed and done.")
        } else {
            response+=" Its anchor file could not be written (see the daemon log): keep this line in your own anchor file."
        }
        response
    }
    pub fn fork(&mut self, args: &V, session: Option<&V>) -> Result<String, String> {
        let task = st(&args["task"]);
        let task = task.trim();
        let Some(main) = session.filter(|_| !task.is_empty()) else {
            return Ok("fork needs a task and a registered main".into());
        };
        let sid = st(&main["session_id"]);
        let lane = self.io.lane("fork", json!({"fork_from":sid}))?;
        let ev=event(&format!("ev-{}-{}",self.now,short()),task,format!("[車道事件｜主線開分身線]\n你現在是分身線（不是主線）。任務：\n{task}\n\n完成後用 ledger_write(kind=action) 寫結論，並用 notify_joey 收尾。"));
        self.queue(&lane, ev, 3, "fork", format!("fork of {sid}"));
        Ok(format!(
            "fork {} started from your session {sid}; its result arrives in your digest.",
            st(&lane["id"])
        ))
    }
    pub fn fan_out(&mut self, args: &V) -> Result<String, String> {
        let tasks: Vec<_> = arr(&args["tasks"])
            .iter()
            .map(|v| {
                if v.is_null() {
                    "null".into()
                } else {
                    st(v).trim().to_owned()
                }
            })
            .filter(|t| !t.is_empty())
            .take(8)
            .collect();
        let brief = st(&args["conclusion"]);
        let brief = brief.trim();
        let count = tasks.len();
        if count < 2 || brief.is_empty() {
            return Ok("fan_out needs at least two tasks and the conclusion you want".into());
        }
        let id = format!("fo-{}", short());
        self.state["fanouts"][&id] = json!({"id":id,"brief":brief,"tasks":tasks,"members":[],"results":{},"created":iso(self.now)});
        for (i, t) in tasks.iter().enumerate() {
            let lane = self.io.lane("reflex", json!({}))?;
            let part = i + 1;
            push(
                &mut self.state["fanouts"][&id]["members"],
                lane["id"].clone(),
            );
            let mut ev=event(&format!("ev-fo-{}",short()),t,format!("[車道事件｜主線扇出 {id}｜第 {part}/{count} 塊]\n{t}\n\n只做這一塊，查完用 report_result 把結果交回（不要通知 Joey）。"));
            ev["fanout"] = json!(id);
            self.queue(
                &lane,
                ev,
                2,
                "fan_out",
                format!("fanout {id} part {part}/{count}"),
            )
        }
        self.io.save(self.state);
        let preview = tasks
            .iter()
            .map(|t| cut(t, 30))
            .collect::<Vec<_>>()
            .join("；");
        self.io.ledger(json!({"lane":"main","kind":"action","text":format!("主線扇出 {id}：{count} 塊（{preview}），結論要求：{}",cut(brief,200)),"refs":{"fanout":id}}));
        let members = arr(&self.state["fanouts"][&id]["members"])
            .iter()
            .map(s)
            .collect::<Vec<_>>()
            .join(", ");
        Ok(format!("fan-out {id}: {count} lanes started ({members}). One synthesis lane will deliver one conclusion to you when all are back. Tell Joey it is under way if he is waiting."))
    }
    fn result(&mut self, id: &str, lane_id: &str, text: &str) -> Result<(), String> {
        let Some(fo) = self.state["fanouts"].get_mut(id) else {
            return Ok(());
        };
        if !fo["results"][lane_id].is_null() {
            return Ok(());
        }
        fo["results"][lane_id] = json!(cut(text, 6000));
        self.io.save(self.state);
        self.io.ledger(json!({"lane":lane_id,"kind":"action","text":format!("扇出 {id} 的一塊交回：{}",cut(text,200)),"refs":{"fanout":id}}));
        let fo = &self.state["fanouts"][id];
        if yes(&fo["synthesis"])
            || arr(&fo["members"])
                .iter()
                .any(|m| fo["results"][s(m)].is_null())
        {
            return Ok(());
        }
        let lane = self.io.lane("synthesis", json!({}))?;
        self.state["fanouts"][id]["synthesis"] = lane["id"].clone();
        self.io.save(self.state);
        let fo = &self.state["fanouts"][id];
        let brief = s(&fo["brief"]);
        let members = arr(&fo["members"]);
        let parts = members
            .iter()
            .enumerate()
            .map(|(i, m)| {
                format!(
                    "## 第 {} 塊：{}\n{}",
                    i + 1,
                    st(&fo["tasks"][i]),
                    st(&fo["results"][s(m)])
                )
            })
            .collect::<Vec<_>>()
            .join("\n\n");
        let mut ev=event(&format!("ev-syn-{}",short()),brief,format!("[車道事件｜主線扇出｜綜合線]\n主線把一件事拆成 {} 塊交給查詢線，結果都在下面。你是綜合線：讀完全部，整理成一份結論（每一塊的狀態，加一個整體判斷），用 deliver_synthesis 交給主線，一次。不要通知 Joey，不要再開線。\n\n主線的要求：{brief}\n\n{parts}",members.len()));
        ev["fanout"] = json!(id);
        self.queue(&lane, ev, 2, "fan_out-synthesis", format!("fanout {id}"));
        Ok(())
    }
    pub fn report(&mut self, tok: &V, lane: &V, args: &V) -> Result<String, String> {
        if !yes(&tok["fanout"]) {
            return Ok("refused: report_result is for fan-out tasks only; close with notify_joey, reply_agent or receipt.".into());
        }
        let text = st(&args["text"]);
        let t = text.trim();
        if t.is_empty() {
            return Err("empty text".into());
        }
        self.result(s(&tok["fanout"]), s(&lane["id"]), t)?;
        Ok("result handed to the synthesis. You are done; nothing goes to Joey from you.".into())
    }
    fn synthesis(
        &mut self,
        id: &str,
        lane: &str,
        event: &str,
        result: Result<(&str, &V), (&str, &str)>,
    ) {
        if let Some(fo) = self.state["fanouts"].get_mut(id) {
            fo["done"] = json!(iso(self.now));
            self.io.save(self.state)
        }
        let fo = &self.state["fanouts"][id];
        let brief = cut(s(&fo["brief"]), 80);
        let (kind,rule,what,content)=match result{
            Ok((t,thread))=>{
                self.io.ledger(json!({"lane":lane,"thread":thread,"event":event,"kind":"action","text":format!("綜合結論交給主線：{}",cut(t,300)),"refs":{"fanout":id}}));
                let count=fo["members"].as_array().map(|a|a.len().to_string()).unwrap_or_else(||"?".into());
                ("handoff","handoff-synthesis",format!("扇出 {id} 的綜合結論"),format!("〔扇出結果｜{id}〕主線交辦的「{brief}」，{count} 條查詢線的結果已由綜合線整理成一份：\n\n{t}\n\n請你把結論回給要的人（通常是 Joey）。"))
            }
            Err((why,r))=>("lane_exit","exit-synthesis",format!("扇出 {id} 的綜合線沒有交回結論就結束了（{why}）"),format!("〔扇出結果｜{id}〕主線交辦的「{brief}」，綜合線沒有用 deliver_synthesis 交回結論就結束了（{why}）。它做到的：{}\n\n各塊交回的結果在帳本（ledger_query(text=\"扇出 {id}\")）。請你收尾，把結論回給要的人（通常是 Joey）。",if r.is_empty(){"（沒有文字結果）"}else{cut(r,1500)}))
        };
        self.io.handoff(
            json!({"kind":kind,"rule":rule,"urgency":"ordered","lane":lane}),
            event,
            &what,
            Some(format!("syn-{}", short())),
            Some(json!({"content":content,"meta":meta("synthesis")})),
        )
    }
    pub fn deliver(&mut self, tok: &V, lane: &V, args: &V) -> Result<String, String> {
        if !yes(&tok["synthesis"]) {
            return Ok("refused: deliver_synthesis is for the synthesis lane only.".into());
        }
        let text = st(&args["text"]);
        let t = text.trim();
        if t.is_empty() {
            return Err("empty text".into());
        }
        let id = s(&tok["synthesis"]);
        self.synthesis(
            id,
            s(&lane["id"]),
            s(&tok["evId"]),
            Ok((t, &lane["thread"])),
        );
        self.io.observe(
            "lane.synthesis",
            json!({"fanout":id,"lane":lane["id"],"queued":true,"chars":units(t)}),
        );
        Ok(
            "queued for the main: it gets your conclusion when it is free (at once if it is idle)."
                .into(),
        )
    }

    pub fn end(&mut self, lane: &str, ev: &V, why: &str, reached: &str) -> Result<(), String> {
        let id = s(&ev["fanout"]);
        let fo = &self.state["fanouts"][id];
        let r = fold(reached);
        if !fo.is_null() && fo["synthesis"] == lane {
            if !yes(&fo["done"]) {
                self.synthesis(id, lane, s(&ev["id"]), Err((why, &r)))
            }
        } else if arr(&fo["members"]).iter().any(|m| m == lane) {
            if fo["results"][lane].is_null() {
                let result = if r.is_empty() {
                    "沒有結果".into()
                } else {
                    format!("結果到結束為止：{}", cut(&r, 900))
                };
                self.result(
                    id,
                    lane,
                    &format!("（這一塊沒有用 report_result 交回就結束了：{why}；{result}）"),
                )?
            }
        } else if self.state["curator"]["lane"] == lane {
            let summary = if r.is_empty() {
                why.to_owned()
            } else {
                format!("{why}；它最後寫的：{}", cut(&r, 300))
            };
            self.curator_end(lane, "ended", &summary, &[])
        }
        Ok(())
    }
    pub fn curate(&mut self, args: &V, events: &[V], memory_dir: &Path) -> Result<String, String> {
        if yes(&self.state["curator"]) {
            return Ok(format!(
                "a curator lane ({}) already holds the write right",
                st(&self.state["curator"]["lane"])
            ));
        }
        let props = events
            .iter()
            .flat_map(|e| arr(&e["proposals"]))
            .filter(|p| !yes(&p["decision"]))
            .collect::<Vec<_>>();
        let count = props.len();
        if count == 0 {
            return Ok("no memory proposals waiting since the last curation".into());
        }
        let lane = self.io.lane("curator", json!({}))?;
        let id = s(&lane["id"]);
        let eid = format!("ev-cur-{}", short());
        self.state["curator"] = json!({"lane":id,"since":iso(self.now),"event":eid,"given":props.iter().map(|p|&p["id"]).collect::<Vec<_>>()});
        self.io.save(self.state);
        let run = self.dir.join("run");
        let _ = fs::create_dir_all(&run).and_then(|_| fs::write(run.join("memory-writer"), id));
        self.io
            .log(json!({"lane":id,"kind":"write_right","to":id,"how":"granted"}));
        let list = props
            .iter()
            .enumerate()
            .map(|(i, p)| {
                format!(
                    "{}. {} {}：{}",
                    i + 1,
                    stamp(s(&p["at"])),
                    st(&p["lane"]),
                    cut(s(&p["text"]), 300)
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        let note = st(&args["note"]);
        let note = if note.trim().is_empty() {
            "整理累積的記憶提案。"
        } else {
            note.trim()
        };
        let ev=event(&eid,"curate memory proposals",format!("[車道事件｜主線交辦｜整理記憶提案]\n{note}\n\n待處理的記憶提案 {count} 筆：\n{list}\n\n記憶目錄：{}。先讀相關的記憶檔，再決定每一筆：寫進去、或衝突時寫一筆「建議刪除」提案留給主線。做完用 curator_done 交回寫入權。",memory_dir.display()));
        self.queue(&lane, ev, 3, "curate_memory", format!("{count} proposals"));
        self.io.ledger(json!({"lane":"main","kind":"action","text":format!("主線把記憶寫入權交給整理線 {id}（{count} 筆提案）"),"refs":{"write_right":id}}));
        Ok(format!("curator {id} holds the memory write right and works through {count} proposal(s). curate_stop takes it back."))
    }
    fn curator_end(&mut self, lane: &str, how: &str, summary: &str, events: &[V]) {
        if self.state["curator"]["lane"] != lane {
            return;
        }
        let c = self
            .state
            .as_object_mut()
            .unwrap()
            .remove("curator")
            .unwrap();
        self.io.save(self.state);
        let eid = s(&c["event"]);
        let short_summary = cut(summary, 300);
        if !eid.is_empty() {
            let patch = match how {
                "done" => {
                    json!({"result":if summary.is_empty(){"(整理線沒有寫摘要)"}else{cut(summary,600)}})
                }
                "revoked" => {
                    json!({"did":"主線收回記憶寫入權；還沒處理的記憶提案留著，下次整理再給"})
                }
                _ => {
                    json!({"did":format!("整理線沒有用 curator_done 交回寫入權就結束了（{}）；寫入權已回到主線，還沒處理的記憶提案留著",cut(summary,200))})
                }
            };
            self.io.note(eid, patch)
        }
        let _ = fs::remove_file(self.dir.join("run/memory-writer"));
        self.io
            .log(json!({"lane":lane,"kind":"write_right","to":"main","how":how}));
        let text=match how{
            "done"=>format!("整理線交回記憶寫入權：{}",cut(summary,400)),
            "revoked"=>format!("主線收回記憶寫入權（{lane}）；還沒處理的記憶提案留在帳本，沒有丟。"),
            _=>format!("整理線 {lane} 沒有交回記憶寫入權就結束了（{short_summary}）；寫入權回到主線，還沒處理的記憶提案留在帳本，沒有丟。")
        };
        self.io.ledger(json!({"lane":if how=="revoked"{"main"}else{lane},"kind":"action","text":text,"refs":{"write_right":"main","from":lane,"how":how}}));
        if how == "ended" && !eid.is_empty() {
            self.io.handoff(json!({"kind":"lane_exit","rule":"exit-curator","urgency":"ordered","lane":lane}),eid,&format!("整理線 {lane} 沒有用 curator_done 交回寫入權就結束了（{short_summary}）。寫入權已經回到你手上，記憶目錄又只有你寫；它沒處理的記憶提案還開著（memory_decide 決定，或之後再 curate_memory）。"),None,None)
        }
        if how == "done" {
            for e in events {
                let mut props = arr(&e["proposals"]).to_vec();
                for i in 0..props.len() {
                    let p = &mut props[i];
                    if yes(&p["decision"]) || !arr(&c["given"]).contains(&p["id"]) {
                        continue;
                    }
                    p["decision"] = json!("curated");
                    p["writer"] = json!(lane);
                    p["decided_at"] = json!(iso(self.now));
                    let id = st(&p["id"]);
                    let joey = yes(&p["joey"]);
                    self.io.note(s(&e["id"]), json!({"proposals":props}));
                    if joey {
                        self.io.ledger(json!({"lane":lane,"thread":e["thread"],"event":e["id"],"kind":"memory_decision","text":format!("記憶提案 {id}：由整理線 {lane} 處理過（見它交回的摘要）"),"refs":{"proposal_id":id,"decision":"curated","reason":short_summary,"writer":lane,"joey":true}}))
                    }
                }
            }
        }
        if how == "revoked" {
            self.io.terminate_run(lane)
        }
    }
    pub fn curator_done(&mut self, lane: &V, args: &V, events: &[V]) -> String {
        if lane["kind"] != "curator" {
            return "refused: curator_done is for the curator lane only.".into();
        }
        self.curator_end(s(&lane["id"]), "done", st(&args["summary"]).trim(), events);
        "write right returned to the main.".into()
    }
    pub fn curate_stop(&mut self) -> String {
        if !yes(&self.state["curator"]) {
            return "no curator lane holds the write right; you have it".into();
        }
        let id = st(&self.state["curator"]["lane"]);
        self.curator_end(&id, "revoked", "", &[]);
        format!("write right taken back from {id}; its unprocessed proposals stay open for the next curation.")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[derive(Default)]
    struct Fake {
        queued: Vec<(V, String, u8)>,
        lanes: Vec<V>,
        hands: Vec<V>,
        notes: Vec<V>,
        words: Vec<String>,
        broken: bool,
    }
    impl Router for Fake {
        fn lane(&mut self, kind: &str, mut fields: V) -> Result<V, String> {
            fields["id"] = json!(format!("l{}", self.lanes.len() + 1));
            fields["kind"] = json!(kind);
            fields["thread"] = json!("thread");
            self.lanes.push(fields.clone());
            Ok(fields)
        }
        async fn worker(&mut self, title: &str, _: &str, words: &[String]) -> Result<V, String> {
            if self.broken {
                return Err("broken".into());
            }
            self.words = words.to_vec();
            self.lane(
                "worker",
                json!({"topic":16,"anchor":"knowledge/16.md","title":title}),
            )
        }
        fn enqueue(&mut self, ev: &V, l: &str, p: u8) {
            self.queued.push((ev.clone(), l.into(), p))
        }
        fn alive(&self, _: i64) -> bool {
            true
        }
        fn owe_main(&mut self, _: &str, _: &str, notif: V, fields: V) {
            self.hands.push(json!([notif, fields]))
        }
        fn handoff(&mut self, w: V, _: &str, _: &str, _: Option<String>, carry: Option<V>) {
            self.hands.push(json!([w, carry]))
        }
        fn note(&mut self, _: &str, f: V) {
            self.notes.push(f)
        }
    }
    #[test]
    fn new_session_only() {
        let dir = std::env::temp_dir().join(uuid());
        let mut state = json!({"main_gen":4});
        let mut io = Fake::default();
        let mut t = Tasks {
            dir: &dir,
            state: &mut state,
            io: &mut io,
            now: 100,
        };
        let main = json!({"session_id":"s1","pid":50});
        let answer = t.renew("/main renew", "Joey", true, Some(&main), |generation| {
            ledger::brief(Default::default(), "ada", generation, None, &[])
        });
        let sid = st(&state["renew"]["new_sid"]);
        assert_eq!(sid.len(), 36);
        assert_eq!(
            fs::read_to_string(dir.join("run/renew")).unwrap(),
            format!("{sid}\n")
        );
        assert!(answer.contains("舊 session s1"));
        assert_eq!(io.hands[0][1]["target"], sid);
        assert!(s(&io.hands[0][0]["params"]["content"]).contains("第 5 代"));
        changed(&dir, &mut state, Some(55), &mut io);
        assert!(!dir.join("run/renew").exists());
        fs::remove_dir_all(dir).unwrap()
    }
    #[tokio::test]
    async fn worker_and_fork() {
        let mut t = Tasks {
            dir: Path::new("."),
            state: &mut json!({}),
            io: &mut Fake::default(),
            now: 1,
        };
        let view = digest::View {
            current: Some(&json!({"state":"in_turn","prompt_id":"p"})),
            events: &[json!({"tg":{"message_id":"4"},"text":"原話"})],
            ..Default::default()
        };
        let args = json!({"title":"盤點","brief":"核對三筆"});
        assert!(t.open_worker(&args, view).await.contains("knowledge/16.md"));
        assert!(t.io.words[0].contains("原話"));
        t.io.broken = true;
        assert!(t.open_worker(&args, view).await.contains("broken"));
        assert_eq!(t.io.queued.len(), 1);
        let task = json!({"task":"查三個數字"});
        assert!(t.fork(&task, None).unwrap().starts_with("fork needs"));
        t.fork(&task, Some(&json!({"session_id":"s7"}))).unwrap();
        assert_eq!(t.io.lanes[1]["fork_from"], "s7");
        assert_eq!(t.io.queued[1].2, 3);
        assert!(view
            .line(&json!({"result":"3","lane":"l2"}), false)
            .line
            .contains("｜3｜"))
    }
    #[test]
    fn ordered_and_unfinished() {
        for finish in [true, false] {
            let mut t = Tasks {
                dir: Path::new("."),
                state: &mut json!({}),
                io: &mut Fake::default(),
                now: 1,
            };
            t.fan_out(&json!({"tasks":["a","b","","c"],"conclusion":"why"}))
                .unwrap();
            let ev = t.io.queued[0].0.clone();
            let tok = json!({"fanout":ev["fanout"]});
            for i in [3, 1, 2, 1] {
                if !finish && i == 2 {
                    t.end("l2", &ev, "closed", "").unwrap();
                    continue;
                }
                t.report(
                    &tok,
                    &json!({"id":format!("l{i}")}),
                    &json!({"text":format!("r{i}")}),
                )
                .unwrap();
            }
            assert_eq!(t.io.queued.len(), 4);
            let syn = t.io.queued.last().unwrap().0.clone();
            let text = s(&syn["synthetic"]);
            assert!(text.find("r1").unwrap() < text.find("r3").unwrap());
            if finish {
                t.deliver(
                    &json!({"synthesis":ev["fanout"],"evId":syn["id"]}),
                    &json!({"id":"l4"}),
                    &json!({"text":"結論"}),
                )
                .unwrap();
            } else {
                assert!(text.contains("沒有結果"))
            }
            t.end("l4", &syn, "closed", "進度").unwrap();
            assert_eq!(t.io.hands.len(), 1);
            assert!(s(&t.io.hands[0][1]["content"]).contains(if finish {
                "結論"
            } else {
                "ledger_query"
            }));
        }
    }
    #[test]
    fn curator_grant_revocation_and_exit() {
        let dir = std::env::temp_dir().join(uuid());
        let mut t = Tasks {
            dir: &dir,
            state: &mut json!({}),
            io: &mut Fake::default(),
            now: 1,
        };
        let mut events = [json!({"id":"e","proposals":[{"id":"one","joey":true},{"id":"two"}]})];
        t.curate(&V::Null, &events, &dir).unwrap();
        assert_eq!(
            fs::read_to_string(dir.join("run/memory-writer")).unwrap(),
            "l1"
        );
        push(&mut events[0]["proposals"], json!({"id":"three"}));
        events[0]["proposals"][1]["decision"] = json!("veto");
        t.curator_done(&json!({"id":"l1","kind":"curator"}), &V::Null, &events);
        let props = &t.io.notes.last().unwrap()["proposals"];
        assert_eq!(props[0]["decision"], "curated");
        assert_eq!(props[1]["decision"], "veto");
        assert!(props[2]["decision"].is_null());
        t.curate(&V::Null, &events, &dir).unwrap();
        t.curate_stop();
        assert!(!dir.join("run/memory-writer").exists());
        t.curate(&V::Null, &events, &dir).unwrap();
        for _ in 0..2 {
            t.end("l3", &V::Null, "closed", "").unwrap()
        }
        assert_eq!(t.io.hands.len(), 1);
        fs::remove_dir_all(dir).unwrap()
    }
}
