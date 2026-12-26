use super::*;

pub(super) fn message_arg(id: &str) -> String {
    let number = id.strip_prefix("mesh-").unwrap_or(id);
    if number.len() <= 18
        && !number.starts_with('0')
        && number.bytes().all(|c| c.is_ascii_digit())
        && number
            .parse::<u64>()
            .is_ok_and(|n| n <= 9_007_199_254_740_991)
    {
        number.into()
    } else {
        json!(id).to_string()
    }
}
pub(super) fn preview(text: &str, max: usize, id: &str, omitted: usize) -> String {
    let mut head = cut(text, max);
    if head.len() == text.len() && omitted == 0 {
        return text.into();
    }
    if head.len() < text.len() {
        let end = head
            .char_indices()
            .filter_map(|(i, c)| {
                let j = i + c.len_utf8();
                ("。！？；\n".contains(c)
                    || ".!?;".contains(c) && text[j..].starts_with(char::is_whitespace))
                .then_some(j)
            })
            .next_back()
            .unwrap_or_default();
        if units(&head[..end]) * 5 >= max * 4 {
            head = &head[..end]
        } else {
            for (a, b) in find_all(
                r"[+\-−]?\p{Sc}?[.．]?\p{N}+(?:[.,，．:/_]\p{N}+)*(?:[eE][+\-]?\p{N}+)?[%％]?|[\p{Latin}\p{M}_]+",
                text,
            ) {
                if a >= head.len() {
                    break;
                }
                if b > head.len() {
                    head = &head[..a];
                    break;
                }
            }
        }
    }
    format!(
        "{head}〔後面還有 {} 字〕…（全文：message({})）",
        omitted + text[head.len()..].chars().count(),
        message_arg(id)
    )
}
pub(super) fn what(o: &V, e: &V, max: usize) -> String {
    let id = or(&o["handoff"], s(&o["id"]));
    let t = or(&o["what"], s(&e["text"]));
    if let Some((head, tail)) = t.rsplit_once("〔後面還有 ") {
        for end in [
            format!(" 字〕…（全文：message({})）", json!(id)),
            format!(" 字，全文見 ledger_query(handoff={})〕", json!(id)),
        ] {
            if let Some(k) = tail.strip_suffix(&end).and_then(|k| k.parse().ok()) {
                return preview(head, max, id, k);
            }
        }
    }
    preview(t, max, id, 0)
}
pub fn tool_brief(t: &V) -> String {
    let name = s(&t["name"]).replacen("mcp__lane__", "lane:", 1);
    let input = &t["input"];
    let arg = ["command", "file_path", "query", "text"]
        .iter()
        .map(|k| &input[k])
        .find(|v| !v.is_null())
        .map(strval)
        .unwrap_or_else(|| {
            if input.as_object().is_some_and(|m| !m.is_empty()) {
                input.to_string()
            } else {
                String::new()
            }
        });
    if arg.is_empty() {
        return name;
    }
    format!("{name} `{}`", cut(&flat(&arg), 120))
}
pub fn step_line(t: &V) -> String {
    let result = if t["result"].is_null() {
        "（沒有結果：死在這一步）"
    } else if s(&t["result"]).is_empty() {
        "（空）"
    } else {
        cut(s(&t["result"]), 160)
    };
    format!(
        "{} → {}{}",
        tool_brief(t),
        if !t["result"].is_null() && yes(&t["error"]) {
            "（錯誤）"
        } else {
            ""
        },
        result
    )
}
pub fn failed_handoff_text(it: &V) -> String {
    let attempts = n(&it["attempts"]);
    let ev = &it["ev"];
    let deaths = arr(&it["deaths"]);
    let mut out=format!("車道連續 {attempts} 次沒處理完這則事件，已放棄，請主線接手。寄件者 {}，原文：{}\n下面是每一次做過的事與結果：已經查到的不用再查。\n每一次死在哪裡：",s(&ev["from"]),cut(s(&ev["text"]),400));
    if deaths.is_empty() {
        out.push_str("\n- （沒有紀錄：這幾次都沒有被 daemon 看到結束）");
        return out;
    }
    for (i, d) in deaths.iter().enumerate() {
        out += &format!(
            "\n- 第 {} 次（{}）：{}，跑了 {} 秒、{} 次模型呼叫",
            i + 1,
            s(&d["run"]),
            s(&d["how"]),
            d["after_s"],
            d["calls"]
        );
        if arr(&d["steps"]).is_empty() {
            out += "；沒有呼叫任何工具"
        } else {
            out += "；做過的事與結果：";
            for (j, step) in arr(&d["steps"]).iter().enumerate() {
                out += &format!("\n    {}. {}", j + 1, s(step))
            }
        }
        for (k, title) in [("last_text", "最後寫的字"), ("stderr", "錯誤輸出")] {
            if yes(&d[k]) {
                out += &format!("\n    {title}：{}", s(&d[k]))
            }
        }
    }
    if attempts > deaths.len() as i64 {
        out += &format!(
            "\n- 其餘 {} 次沒有被 daemon 看到結束（daemon 重啟或租約到期）",
            attempts - deaths.len() as i64
        )
    }
    out
}
fn peer_answer(o: &V) -> bool {
    o["kind"] == "peer" && o["level"] == "answer" && lane_owned(o)
}
pub(super) fn deferred(e: &V) -> Option<&V> {
    obs(e).iter().find(|o| {
        o["kind"] == "main" && o["state"] == "open" && yes(&o["defer"]) && !yes(&o["woke"])
    })
}
pub(super) fn woken(e: &V) -> Option<&V> {
    obs(e)
        .iter()
        .find(|o| o["kind"] == "main" && o["state"] == "open" && yes(&o["item"]))
}
pub(super) fn open_text(e: &V) -> String {
    let os = obs(e)
        .iter()
        .filter(|o| owing(o) && lane_owned(o) && o["kind"] != "main")
        .map(|o| match s(&o["kind"]) {
            "joey" => format!(
                "a {} for Joey (notify_joey; ask_joey if he must decide)",
                s(&o["level"])
            ),
            "peer" => format!("an answer to {} (reply_agent)", s(&o["to"])),
            _ => format!(
                "the receipt of scheduler run {} (receipt run_id={})",
                strval(&o["run_id"]),
                strval(&o["run_id"])
            ),
        })
        .collect::<Vec<_>>();
    if os.is_empty() {
        "nothing else is open for this event: close with receipt (no run_id) or just end.".into()
    } else {
        format!("still open: {}.", os.join("; "))
    }
}
impl<P: Ports> Router<P> {
    pub fn as_wake<T>(&mut self, mut ctx: V, mut verdict: V, op: impl FnOnce(&mut Self) -> T) -> T {
        if verdict.is_null() {
            verdict = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let (mut state, rules) = self.ports.hand_wake()?;
                state.owner = None;
                let item = crate::wake::Item {
                    kind: strval(&ctx["kind"]),
                    urgency: ctx["urgency"].as_str().map(str::to_owned),
                    sender: or(&ctx["lane"], "router").into(),
                    ..Default::default()
                };
                let v = crate::wake::decide(&item, &state, &crate::wake::Table::fleet(), &rules);
                Some(super::route::verdict(&v))
            }))
            .ok()
            .flatten()
            .unwrap_or_default();
        }
        if verdict.is_null() && !yes(&self.q("wakeTap", V::Null)) {
            return op(self);
        }
        let n0 = n(&self.q("lastMessage", V::Null));
        self.rt.hand.seq += 1;
        let seq = self.rt.hand.seq;
        ctx["n0"] = json!(n0);
        ctx["verdict"] = verdict.clone();
        let prev = std::mem::replace(&mut self.rt.hand.ctx, ctx);
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| op(self)));
        let current = std::mem::replace(&mut self.rt.hand.ctx, prev);
        if !verdict.is_null() && seq == self.rt.hand.seq {
            let gave = yes(&current["reassigned"]) || n(&self.q("lastMessage", V::Null)) > n0;
            if gave != (verdict["target"] != "ledger")
                && self.now - self.rt.hand.warn_at > 3_600_000
            {
                self.rt.hand.warn_at = self.now;
                tracing::warn!(
                    "lanes: hand-over {} {}; decideWake said {} ({})",
                    s(&current["rule"]),
                    if gave {
                        "gave the main an item"
                    } else {
                        "gave the main nothing"
                    },
                    s(&verdict["target"]),
                    s(&verdict["rule"])
                );
            }
        }
        result.unwrap_or_else(|e| std::panic::resume_unwind(e))
    }
    pub fn tap_wake(&mut self, line: V) {
        let key = strval(&line["id"]);
        let id = key.as_str();
        if id.is_empty() || !self.msg(id).is_null() {
            return;
        }
        let c = &self.rt.hand.ctx;
        let v = &c["verdict"];
        let g = self.q("currentGen", V::Null);
        let msgs = self.ports.rows("msg");
        let did = (!c.is_null())
            .then(|| {
                msgs.iter()
                    .filter(|m| m["event"] == id && n(&m["n"]) > n(&c["n0"]))
                    .max_by_key(|m| n(&m["n"]))
                    .map(|m| &m["id"])
            })
            .flatten();
        let e = self.ev(id);
        let tg = &e["tg"];
        let rec=(!e.is_null()).then(||json!({"from":e["from"],"text":e["text"],"thread":e["thread"],
            "tg":(!tg["chat_id"].is_null()&&!tg["message_id"].is_null()).then(||format!("{}:{}",strval(&tg["chat_id"]),strval(&tg["message_id"]))),
            "run_id":obs(&e).iter().find(|o|o["kind"]=="receipt"&&yes(&o["run_id"])).map(|o|strval(&o["run_id"])),
            "mail_id":e["mail_id"].is_number().then_some(&e["mail_id"])}));
        let mut ctx = json!({"kind":or(&c["kind"],"other"),"rule":or(&c["rule"],"wake-row"),"lane":c["lane"],"mail_id":c["mail_id"],"decided_by":if v.is_null(){"old"}else{"new"},
            "main":(!g.is_null()).then(||json!({"state":g["state"],"offered":msgs.iter().any(|m|m["state"]=="offered"&&m["gen"]==g["id"])})),"did":did,"rec":rec});
        if yes(&c["urgency"]) {
            ctx["urgency"] = c["urgency"].clone()
        }
        if !v.is_null() {
            extend(
                &mut ctx,
                json!({"wake_rule":v["rule"],"wake_target":v["target"]}),
            )
        }
        if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            self.send("observeWake", json!({"line":line,"ctx":ctx}))
        }))
        .is_err()
        {
            tracing::error!("lanes: wake observer failed")
        }
    }
    fn wake(&mut self, id: &str, reason: String, hold: bool) {
        let dn = if hold {
            V::Null
        } else {
            self.q("deliveryNow", V::Null)
        };
        let state = if !hold && dn == "offer" {
            "wake"
        } else {
            "no_wake"
        };
        let reason = if hold {
            reason
        } else if dn == "offer" {
            format!("{reason}M1 offers it")
        } else {
            format!("{reason}main {}, pulled or offered when it is idle", s(&dn))
        };
        self.ports
            .write("wake", id, state, json!({"reason":reason}));
        if yes(&self.q("wakeTap", V::Null)) {
            self.tap_wake(json!({"id":id,"state":state,"reason":reason}))
        }
    }
    pub fn main_woke(&mut self, it: &V, gen: &str, probe: bool) {
        let e = self.ev(s(&it["event"]));
        let ob = obs(&e)
            .iter()
            .find(|o| o["kind"] == "main" && o["item"] == it["id"])
            .unwrap_or(&V::Null);
        let cause = if yes(&it["attention"]) {
            if can_wait(&it["attention"], self.now) {
                "batch"
            } else {
                "urgent_handoff"
            }
        } else {
            match s(&ob["woke"]) {
                "batch" => "batch",
                "due" => "due",
                _ if matches!(s(&it["kind"]), "handoff" | "carry") => "urgent_handoff",
                _ => "other",
            }
        };
        let mut line = json!({"lane":"main","kind":"main_wake","cause":cause,"event":it["event"],"item":it["id"],"item_kind":it["kind"],"handoff":ob["handoff"],"by":ob["by"],"gen":gen});
        if probe {
            line["probe"] = json!(true)
        }
        self.line(line);
        self.log("lane.main_wake",json!({"cause":cause,"event":it["event"],"item_kind":it["kind"],"handoff":ob["handoff"],"gen":gen}));
        self.send("cardsTold", json!([it]));
    }
    pub fn main_took_items(&mut self, items: &[V]) {
        for it in items {
            let id = s(&it["event"]);
            self.send(
                "confirmMailRead",
                json!([id, it["notif"]["params"]["meta"]["reply_to_id"], "main"]),
            );
            let e = self.ev(id);
            if yes(&it["attention"])
                && !obs(&e)
                    .iter()
                    .any(|o| o["kind"] == "joey" && main_debt(&e, o))
            {
                self.add(
                    id,
                    json!({"kind":"joey","level":"line","state":"handed","owner":"main"}),
                )
            }
        }
        self.send(
            "cardsTold",
            V::Array(
                items
                    .iter()
                    .filter(|m| m["kind"] != "digest")
                    .cloned()
                    .collect(),
            ),
        );
    }
    pub fn owner_of(&self, id: &str) -> Option<String> {
        let e = self.ev(id);
        if obs(&e).iter().any(|o| o["kind"] == "main") {
            return Some("主線".into());
        }
        if obs(&e).iter().any(|o| {
            o["kind"] == "joey"
                && o["level"] == "decision"
                && matches!(s(&o["state"]), "met" | "requested")
        }) {
            return Some("Joey 決定".into());
        }
        let lane = self.lane(s(&e["owner"]));
        (!lane.is_null()).then(|| label(&lane))
    }
    pub fn joey_event_of(&self, primary: &str, ids: &[V]) -> String {
        ids.iter()
            .rev()
            .find(|id| {
                *id != primary
                    && obs(&self.ev(s(id)))
                        .iter()
                        .any(|o| o["kind"] == "joey" && owing(o) && lane_owned(o))
            })
            .map(strval)
            .unwrap_or_else(|| primary.into())
    }
    pub(super) fn joey_words(&self, e: &V) -> String {
        let tg = &e["tg"];
        if tg.is_null() || !yes(&e["text"]) {
            return String::new();
        }
        let mut topic = String::new();
        if !tg["topic"].is_null() {
            let name = self.q("topicName", tg["topic"].clone());
            topic = format!("話題 #{}", strval(&tg["topic"]));
            if yes(&name) {
                topic += &format!("「{}」", s(&name))
            }
            topic += "，";
        }
        format!(
            "〔Joey 原話｜分流器收到的原文，不是車道的轉述〕{topic}message_id {}：「{}」",
            if tg["message_id"].is_null() {
                "-".into()
            } else {
                strval(&tg["message_id"])
            },
            s(&e["text"])
        )
    }
    fn hand_content(&self, id: &str, hid: &str, body: &str, copy: bool) -> String {
        let duty = if copy {
            "這是本機更正的同步副本。若已回報這則更正，請勿重複回報。否則處理完由你回報 Joey 一次。"
        } else {
            "這件事交給你了：處理完由你回報 Joey 一次。"
        };
        let runs = obs(&self.ev(id))
            .iter()
            .filter(|o| o["kind"] == "receipt" && o["state"] == "handed" && yes(&o["run_id"]))
            .map(|o| strval(&o["run_id"]))
            .collect::<Vec<_>>();
        let mut content = format!("〔交給主線｜{hid}〕{body}\n（{duty}）");
        if !runs.is_empty() {
            content+=&format!("\n（排程 run {} 的回執也交給你了：做完用 ~/.claude/tools/btcc-receipt complete {} 回執；車道不會替這一輪回執。）",runs.join("、"),if runs.len()==1{&runs[0]}else{"<run>"})
        }
        content
    }
    fn enqueue_hand(&mut self, id: &str, hid: &str, content: &str, carry: &V, fields: V) -> V {
        let (kind, params) = if !carry.is_null() {
            (
                "carry",
                plus(
                    carry.clone(),
                    json!({"content":preview(s(&carry["content"]),3800,hid,0)}),
                ),
            )
        } else {
            (
                "handoff",
                json!({"content":content,"meta":{"chat_id":"lanes","user":"lanes","user_id":"lanes","via":"lanes","kind":"handoff","handoff":hid}}),
            )
        };
        self.send("enqueueMain",json!({"kind":kind,"notif":{"method":"notifications/claude/channel","params":params},"event":id,"fields":plus(json!({"handoff":hid}),fields)}))
    }
    fn escalation(&mut self, id: &str, l: &V, hid: &str, stored: &str, fields: V) {
        self.ledger(json!({"lane":or(&l["id"],"router"),"thread":l["thread"],"event":id,"kind":"escalation","text":format!("〔{hid}〕{stored}"),"refs":plus(json!({"handoff":hid}),some(fields)),"detail":l["transcript"]}))
    }
    fn hand_log(&mut self, id: &str, l: &V, hid: &str, fields: V) {
        self.log("lane.handoff",plus(json!({"lane":or(&l["id"],"router"),"thread":l["thread"],"event":id,"handoff":hid,"main_phase":self.q("mainPhase",V::Null)}),some(fields)))
    }
    pub fn hand_to_main(&mut self, id: &str, l: &V, text: &str, w: V) -> String {
        let hid = w["handoff"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| format!("ho-{}", hex(3)));
        let e = self.ev(id);
        let rs = refs(&e);
        if !self.handable(rs) {
            return hid;
        }
        if e.is_null() {
            tracing::error!("lanes: hand-over of {id}: the event has no record (the router records every event); nothing handed");
            return hid;
        }
        if let Some(o) = obs(&e).iter().find(|o| o["kind"] == "main" && owing(o)) {
            return or(&o["handoff"], s(&o["id"])).into();
        }
        let by = or(&l["id"], "router");
        let a = &w["attention"];
        let defer = yes(&w["defer"]);
        let request = yes(&w["request"]);
        let appendix = [s(&w["appendix"]), &self.joey_words(&e)]
            .into_iter()
            .filter(|x| !x.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        let full = join(text, &appendix);
        let body = if !appendix.is_empty() && units(&appendix) < 3600 {
            join(&preview(text, 3799 - units(&appendix), &hid, 0), &appendix)
        } else {
            preview(&full, 3800, &hid, 0)
        };
        let stored = join(&full, s(&w["carry"]["content"]));
        let mut duty = some(
            json!({"id":hid,"kind":"main","level":"handed","state":"open","owner":"main","by":by,"at":iso(self.now),"handoff":hid,"what":preview(&full,600,&hid,0),"attention":a,"cls":w["cls"],"card":w["card"],"defer":w["defer"]}),
        );
        if !defer {
            duty["due_at"] = json!(self.due(a))
        }
        let mut os = obs(&e).to_vec();
        if request {
            let mut more = vec![];
            for o in os
                .iter_mut()
                .filter(|o| peer_answer(o) && o["state"] == "met" && o["by"] == "reply_agent")
            {
                o["level"] = json!("message");
                more.push(some(json!({"kind":"peer","level":"answer","to":o["to"],"state":"open","req":o["req"],"mail_id":o["mail_id"]})))
            }
            os.extend(more);
        }
        for o in os
            .iter_mut()
            .filter(|o| owing(o) && lane_owned(o) && o["kind"] != "main")
        {
            o["state"] = json!("handed");
            remove(o, "prev");
            if peer_answer(o) && o["due_at"].is_null() {
                o["due_at"] = json!(w["answerDue"].as_i64().unwrap_or_else(|| self.promise()));
                if o["what"].is_null() {
                    o["what"] = json!(cut(s(&e["text"]), 160))
                }
            }
        }
        if !os
            .iter()
            .any(|o| o["kind"] == "joey" && (!request || o["state"] == "handed"))
            && (request || e["peer_reply"] != "none")
        {
            os.push(json!({"kind":"joey","level":"line","state":"handed","by":by}))
        }
        os.push(duty);
        self.store_obs(id, os, json!({"tool":by,"refused":null}));
        if w["row"] != false || units(&stored) > 600 {
            self.escalation(
                id,
                l,
                &hid,
                &stored,
                json!({"class":w["cls"],"defer":w["defer"],"woke":w["woke"]}),
            )
        }
        let content = self.hand_content(id, &hid, &body, false);
        if !rs.is_empty() {
            let note = if request {
                &content
            } else if yes(&l["close_requested"]) {
                CLOSED
            } else {
                &body
            };
            if self.report(rs, "reassigned", json!({"note":note})) > 0
                && !self.rt.hand.ctx.is_null()
                && !defer
            {
                self.rt.hand.ctx["reassigned"] = json!(true)
            }
        }
        if defer {
            self.wake(id,format!("owed to the main ({hid}), but it can wait: it waits in the main's mailbox, rides the main's next digest and wakes it alone when it is due"),true)
        } else {
            let item = if rs.is_empty() {
                self.enqueue_hand(id, &hid, &content, &w["carry"], V::Null)
            } else {
                V::Null
            };
            self.patch(id,|o|o["id"]==hid,some(json!({"item":item,"woke":w["woke"],"woke_at":yes(&w["woke"]).then(||iso(self.now))})));
            if can_wait(a, self.now) {
                self.wake(
                    id,
                    format!("handoff {hid} can wait for Stop or an idle batch"),
                    true,
                )
            } else {
                self.wake(id, format!("owed to the main ({hid}): "), false)
            }
        }
        self.hand_log(id, l, &hid, json!({"defer":w["defer"]}));
        hid
    }
}
fn join(a: &str, b: &str) -> String {
    [a, b]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

impl<P: Ports> Router<P> {
    pub fn wake_deferred(
        &mut self,
        id: &str,
        cause: &str,
        l: &V,
        text: &str,
        carry: &V,
        a: &V,
    ) -> Result<Option<String>, String> {
        let e = self.ev(id);
        let Some(o) = deferred(&e) else {
            return Ok(None);
        };
        let hid = or(&o["handoff"], s(&o["id"]));
        if !e["onsen_items"].is_null() {
            return if yes(a) && yes(l) {
                self.add_to_main(id, o, l, text, &V::Null, a).map(Some)
            } else {
                Ok(Some(hid.into()))
            };
        }
        if yes(a) {
            self.patch(id, |x| x["id"] == o["id"], json!({"attention":a}))
        }
        let full = if carry.is_null() {
            join(text, &self.joey_words(&e))
        } else {
            text.into()
        };
        self.escalation(
            id,
            l,
            hid,
            &join(&full, s(&carry["content"])),
            json!({"woke":cause}),
        );
        let content = self.hand_content(id, hid, &preview(&full, 3800, hid, 0), false);
        let item = self.enqueue_hand(id, hid, &content, carry, V::Null);
        self.patch(id,|x|x["id"]==o["id"],some(json!({"item":item,"woke":cause,"woke_at":iso(self.now),"due_at":self.due(a),"what":(cause=="urgent").then(||preview(&full,600,hid,0))})));
        self.wake(
            id,
            format!(
                "{}: the main is woken for {hid}: ",
                if cause == "due" {
                    "due soon"
                } else {
                    "cannot wait after all"
                }
            ),
            false,
        );
        self.hand_log(id, l, hid, json!({"woke":cause}));
        Ok(Some(hid.into()))
    }
    pub fn add_to_main(
        &mut self,
        id: &str,
        o: &V,
        l: &V,
        text: &str,
        carry: &V,
        a: &V,
    ) -> Result<String, String> {
        let hid = or(&o["handoff"], s(&o["id"]));
        let e = self.ev(id);
        let referenced = !refs(&e).is_empty();
        if referenced && !yes(a) {
            return Ok(hid.into());
        }
        let body = preview(text, 3800, hid, 0);
        let content = self.hand_content(id, hid, &body, false);
        if yes(a) && (referenced || !yes(&o["card"])) {
            if referenced && !self.item_writer() {
                return Err(
                    "handoff_main: no Onsen Item writer is available for the correction".into(),
                );
            }
            let key = format!("handoff-correction:{hid}:{}", uuid());
            self.store_obs(&key,vec![json!({"kind":"main","level":"handed","owner":"main","handoff":hid,"attention":a,"what":preview(text,600,hid,0),"due_at":self.due(a)}),
                json!({"kind":"joey","level":"line","state":"handed","owner":"main"})],json!({"class":"followup","owner":"main","from":l["id"],"text":cut(text,300),"correction_of":id,"outcome":"normal"}));
            let item = self.enqueue_hand(
                &key,
                hid,
                &content,
                &V::Null,
                if referenced {
                    json!({"pending_correction":true})
                } else {
                    V::Null
                },
            );
            self.patch(&key, |o| o["kind"] == "main", json!({"item":item}));
            if referenced {
                let mut updates = e["handoff_updates"].clone();
                push(&mut updates, json!({"key":key,"attention":a,"hid":hid}));
                self.note(id, json!({"handoff_updates":updates}));
                let own = own_item(
                    "main",
                    &self.hand_content(id, hid, &body, true),
                    None,
                    V::Array(item_links(&e)),
                );
                self.send("writeItem", json!({"key":key,"item":own}));
            }
        } else {
            if yes(a) {
                self.patch(id, |x| x["id"] == o["id"], json!({"attention":a}))
            }
            let item = self.enqueue_hand(id, hid, &content, carry, V::Null);
            if yes(&o["item"]) && self.msg(s(&o["item"]))["state"] == "queued" {
                self.add(id,some(json!({"kind":"main","level":"handed","owner":"main","handoff":hid,"item":o["item"],"card":o["card"]})))
            }
            self.patch(id, |x| x["id"] == o["id"], json!({"item":item}))
        }
        self.escalation(
            id,
            l,
            hid,
            &join(text, s(&carry["content"])),
            json!({"woke":"urgent","added":true}),
        );
        self.wake(id, format!("more for {hid} ({}): ", s(&l["id"])), false);
        self.hand_log(id, l, hid, json!({"woke":"urgent","added":true}));
        Ok(hid.into())
    }
    pub fn settle_correction(&mut self, key: &str, r: &V) -> bool {
        let e = self.ev(key);
        let Some(o) = obs(&e)
            .iter()
            .find(|o| o["kind"] == "main" && o["state"] == "open")
        else {
            return false;
        };
        let m = self.msg(s(&o["item"]));
        if m.is_null() || m["state"] == "done" {
            return false;
        }
        if yes(&m["pending_correction"])
            || n(&r["onsen_version"]) > n(&m["onsen_items"][0]["onsen_version"])
        {
            let mut fields = json!({});
            if !r.is_null() {
                fields["onsen_items"] = json!([r]);
                self.note(key, fields.clone())
            }
            fields["pending_correction"] = json!(false);
            self.ports.write("msg", s(&m["id"]), s(&m["state"]), fields);
            self.send("pumpMain", V::Null);
        }
        true
    }
    pub fn settle_reminder_write(&mut self, key: &str, id: Option<&str>) {
        if !self.state["followups"][key].is_null() {
            let f = &mut self.state["followups"][key];
            if let Some(id) = id {
                if f["onsen_item_id"] != id {
                    f["onsen_item_id"] = json!(id);
                    self.save()
                }
            } else if f["onsen"] == "submitted"
                && f["state"] == "pending"
                && !yes(&f["onsen_item_id"])
            {
                remove(f, "onsen");
                f["local_reminder"] = json!(true);
                self.save()
            }
        } else if key.starts_with("handoff-correction:") {
            self.settle_correction(key,&id.map(|id|json!({"kind":"self","from":self.conf.name,"onsen_item_id":id,"onsen_version":1})).unwrap_or_default());
        } else {
            if let Some((event, _)) = key
                .strip_prefix("promise:")
                .and_then(|x| x.rsplit_once(':'))
            {
                let e = self.ev(event);
                if let Some(o) = obs(&e)
                    .iter()
                    .find(|o| o["self"]["key"] == key && !yes(&o["self"]["id"]))
                {
                    self.patch(
                        event,
                        |x| x["id"] == o["id"],
                        if let Some(id) = id {
                            json!({"self":plus(o["self"].clone(),json!({"id":id}))})
                        } else {
                            json!({"self":null,"local_reminder":true})
                        },
                    );
                }
            }
            return;
        }
        if self.rt.waiting_id {
            self.rt.waiting_id = false;
            self.gate_open()
        }
    }
    pub(super) fn inbound_correction(&mut self, row: &V, ev: &V, item: &V) -> bool {
        if row["kind"] != "self" || row["session_id"] != "main" {
            return false;
        }
        let ids = arr(&row["refs"])
            .iter()
            .filter(|r| r["kind"] == "item")
            .map(|r| strval(&r["value"]))
            .collect::<HashSet<_>>();
        if ids.is_empty() {
            return false;
        }
        let mut events = self.ports.rows("event");
        events.sort_by_key(|e| n(&e["n"]));
        let mut keys = vec![];
        for e in events.iter().filter(|e| {
            refs(e)
                .iter()
                .any(|r| ids.contains(&strval(&r["onsen_item_id"])))
        }) {
            for u in arr(&e["handoff_updates"]) {
                keys.push(u["key"].clone());
                if self.q("writtenItemId", u["key"].clone()) != row["id"] {
                    continue;
                }
                if self.settle_correction(s(&u["key"]), item) {
                    return true;
                }
                let id = s(&ev["id"]);
                let hid = s(&u["hid"]);
                self.send("recordInbound",json!({"ev":ev,"owner":"main","obligations":[{"kind":"main","level":"handed","owner":"main","handoff":hid,"attention":u["attention"]},{"kind":"joey","level":"line","state":"handed","owner":"main"}]}));
                let msg = self.enqueue_hand(
                    id,
                    hid,
                    s(&ev["text"]),
                    &V::Null,
                    json!({"onsen_items":[item]}),
                );
                self.patch(id, |o| o["kind"] == "main", json!({"item":msg}));
                return true;
            }
        }
        if !keys.is_empty() && yes(&self.q("hasPendingItemCreate", V::Array(keys))) {
            self.rt.waiting_id = true;
            return true;
        }
        false
    }
    fn interim_text(&self, peer: &str, wall: bool, due: Option<i64>) -> String {
        let status = if wall {
            if yes(&self.q("quotaTextAllowed", json!(peer))) {
                "主線目前受用量或帳號限制，恢復後才能處理。".into()
            } else {
                "主線現在收不到東西，能收了才會處理。".into()
            }
        } else if let Some(ms) = due {
            format!("主線會在 {} 前直接回你。", sim_time(ms))
        } else {
            "由主線接手處理。".into()
        };
        let mut text = format!("這件事已經交給 {} 的主線。{status}", self.conf.name);
        let card = self.q("focusText", V::Null);
        if yes(&card) {
            text += &format!("主線目前的焦點卡：「{}」", cut(&flat(s(&card)), 300))
        }
        text
    }
    pub async fn interim(
        &mut self,
        l: &V,
        tok: &V,
        hid: &str,
        due: Option<i64>,
    ) -> Option<(String, String)> {
        let id = s(&tok["evId"]);
        let e = self.ev(id);
        let answer = obs(&e)
            .iter()
            .find(|o| peer_answer(o) && o["state"] == "handed")?;
        let ev = self.queue.iter().find(|i| i["ev"]["id"] == id)?["ev"].clone();
        let peer = s(&answer["to"]);
        let tid = s(&l["thread"]);
        let th = self.thread(tid);
        let hop = n(&th["hops"]) + 1;
        if self
            .outbound_gate(tid, hop, false, Some(&ev), s(&l["id"]))
            .is_err()
        {
            return None;
        }
        let due = due.unwrap_or_else(|| self.promise());
        let wall = yes(&self.q("wallActive", V::Null));
        let text = self.interim_text(peer, wall, Some(due));
        if !th.is_null() {
            let th = &mut self.state["threads"][tid];
            th["last"] = json!(iso(self.now));
            if !yes(&th["peer"]) {
                th["peer"] = json!(peer)
            }
        }
        let body = some(
            json!({"to":peer,"text":text,"reply_to":ev["btcc_msg_id"],"no_reply":true,"urgency":"silent","thread":tid,"hop":hop,"lane":l["id"],"owner":"主線","call":self.q("callAnswered",json!([peer,id]))["id"]}),
        );
        let r = self.ports.request("/lanes/send", body).await;
        if r.is_null() {
            tracing::warn!("lanes: interim reply failed");
            return None;
        }
        let delivered = r["delivered"] == true;
        if delivered && !th.is_null() && hop > n(&self.state["threads"][tid]["hops"]) {
            self.state["threads"][tid]["hops"] = json!(hop);
            self.save()
        }
        if !r["msgId"].is_null() {
            self.send("rememberOutbound",json!({"msgId":r["msgId"],"owner":l["id"],"thread":tid,"cls":tok["cls"],"peer":peer.to_lowercase(),"awaiting":false}));
        }
        self.patch(id,|o|o["id"]==answer["id"],some(json!({"state":"open","owner":"main","due_at":due,"handoff":hid,"what":cut(s(&ev["text"]),160),"req":yes(&ev["btcc_msg_id"]).then(||strval(&ev["btcc_msg_id"])),"sent":(!r["msgId"].is_null()).then(||strval(&r["msgId"]))})));
        if delivered {
            self.add(id,json!({"kind":"peer","level":"interim","to":peer,"owner":"router","state":"met","by":"router","ref":strval(&r["msgId"])}))
        }
        self.ledger(json!({"lane":"router","thread":tid,"event":id,"kind":"action","text":format!("交接通知 → {peer}（{}）：{text}",if delivered{"已送出"}else{"沒送出"}),"refs":{"from":"handoff-interim","handoff":hid,"obligation":answer["id"],"delivered":delivered,"btcc_msg_id":r["msgId"]}}));
        self.save();
        if !delivered {
            return None;
        }
        let receipt = if wall && !yes(&self.q("quotaTextAllowed", json!(self.conf.name))) {
            format!("The router told {peer} about the handoff.")
        } else {
            format!("The router told {peer}: \"{text}\"")
        };
        Some((
            peer.into(),
            join(&receipt, &self.hop_warning(hop, &r["msgId"])),
        ))
    }
    pub(super) fn hop_warning(&self, hop: i64, msg: &V) -> String {
        if hop != self.hops() - 1 {
            return String::new();
        }
        let id = strval(msg);
        let arg = if pattern::matches(r"^(?:mesh-)?[1-9]\d{0,17}$", &id) {
            message_arg(&id)
        } else {
            "id".into()
        };
        format!("〔對話線提醒｜下一則是這條線的最後一則。要繼續請另開新線（不帶 thread 或 reply_to），用 message({arg}) 引用前文。〕")
    }
    pub fn outbound_gate(
        &mut self,
        tid: &str,
        hop: i64,
        no_reply: bool,
        ev: Option<&V>,
        lane: &str,
    ) -> Result<bool, String> {
        let th = self.thread(tid);
        let stopped = yes(&th["stopped"]);
        if no_reply && (stopped || hop > self.hops()) {
            return Ok(false);
        }
        if stopped {
            return Err(format!("thread stopped ({})", s(&th["stopped"])));
        }
        if hop <= self.hops() {
            return Ok(true);
        }
        let note = format!("hop {hop} > limit {}", self.hops());
        if let Some(ev) = ev {
            self.stop_thread(ev, tid, "hop", &note, lane);
        } else if !th.is_null() {
            self.mark_stopped(tid, &note, None);
        }
        Err(note)
    }
}

pub(super) fn words(d: &V) -> String {
    match s(&d["decision"]) {
        "changed" => format!("改成：{}", s(&d["note"]).trim()),
        "declined" => "不做".into(),
        "as_recommended" => "照建議".into(),
        v => v.into(),
    }
}
pub(super) fn card_lines(w: &V) -> String {
    let c = &w["card"];
    let mut lines = vec![];
    for (k, title, default) in [
        ("decide", "要你決定", "（卡上沒寫）"),
        ("deadline", "期限", ""),
        ("facts", "關鍵事實", ""),
        ("recommend", "建議", "（沒有建議）"),
        ("basis", "根據", ""),
        ("then", "說好之後", ""),
    ] {
        let val = if k == "deadline" && yes(&w[k]) {
            strval(&w[k])
        } else {
            strval(&c[k])
        };
        let val = val.trim();
        let val = if val.is_empty() { default } else { val };
        if val.is_empty() {
            continue;
        }
        if k == "deadline" && parse_iso(val).is_some() {
            lines.push(format!("期限：{}（UTC+8）", stamp(val)))
        } else {
            lines.push(format!("{title}：{val}"))
        }
    }
    lines.join("\n")
}
pub(super) fn blocked(tok: &V) -> String {
    let mut targets = vec![];
    let mut count = 0;
    for b in arr(&tok["blocked"]).iter().filter(|x| !yes(&x["cleared"])) {
        count += 1;
        let t = s(&b["target"]);
        if !targets.contains(&t) {
            targets.push(t)
        }
    }
    if count == 0 {
        return String::new();
    }
    let extra = if targets.len() > 3 {
        format!(" 等 {} 個", targets.len())
    } else {
        String::new()
    };
    format!(
        "〔系統〕這一趟 {count} 次寫入或指令被擋：{}{extra}",
        targets[..targets.len().min(3)].join("、")
    )
}
const MAIL_HELD:&str="not handed over: this run still has not opened any mail (mailbox_open), and this hand-over was sent back once already. Open the mails first (mailbox_open on each), then hand over what the main must decide; if mailbox_open fails, call handoff_main again: the failed open counts. Rewording the hand-over does not count.";
const MAIL_FIRST:&str="not handed over: this run has not opened any mail (mailbox_open). Open each mail first: the sender then sees 車道讀過, not the main's read, and a category your focus card leaves to the main is still yours to read and prepare. Then hand over what the main must decide, written so that it does not have to open the mail: #id, sender, deadline, what is asked, the facts in the mail (numbers, file paths, the options given), your recommendation and its ground, what you did not check. Pure notices: check them off and put one line in the receipt. If a mail cannot be opened (mailbox_open fails), call handoff_main again: the failed open counts. Until a mailbox_open in this run, handoff_main is sent back again, whatever its wording.";
impl<P: Ports> Router<P> {
    pub(super) fn note_blocked(&mut self, tok: &mut V) -> String {
        let line = blocked(tok);
        if s(&tok["blockedNoted"]) != line {
            tok["blockedNoted"] = json!(line);
            self.note(
                s(&tok["evId"]),
                json!({"blocked":(!line.is_empty()).then_some(&line)}),
            )
        }
        line
    }
    fn cards_block(&self, e: &V, tok: &mut V, l: &V) -> String {
        let mut cards = vec![];
        if let Some(all) = tok["cards"].as_array_mut() {
            for c in all.iter_mut().filter(|c| {
                !yes(&c["handed"])
                    && c["urgency"] != "defer"
                    && arr(&e["waits"])
                        .iter()
                        .any(|w| pending(w) && w["mail_id"] == c["mail_id"])
            }) {
                c["handed"] = json!(true);
                cards.push(c.clone());
            }
        }
        let d = &tok["decision"];
        if !d.is_null() {
            let title = if yes(&d["title"]) {
                format!("「{}」", s(&d["title"]))
            } else {
                String::new()
            };
            let mut out=format!("\n〔系統附上｜一來一回〕主線先前回的決定：{}（信箱 #{}{title}）。分身照決定做不下去，整件交回你；這件事不會再問第二次。\n── 決定卡 ──\n{}\n── 這一趟做到哪（帳本）──",words(d),d["mail_id"],card_lines(&json!({"card":d["card"]})));
            let done = self.q("actions", json!([e["id"], l["id"]]));
            if done.is_null() {
                out += "\n- （帳本暫時無法讀取）"
            } else if arr(&done).is_empty() {
                out += "\n- （這一趟在帳本裡還沒有紀錄）"
            }
            for r in arr(&done) {
                out += &format!("\n- {}", cut(s(&r["text"]), 200))
            }
            let calls = arr(&tok["calls"])
                .iter()
                .filter(|c| c["name"] != "mcp__lane__handoff_main")
                .rev()
                .take(10)
                .collect::<Vec<_>>();
            if !calls.is_empty() {
                out += "\n── 這一趟用過的工具 ──";
                for c in calls.iter().rev() {
                    out += &format!("\n- {}", tool_brief(c))
                }
            }
            return out;
        }
        if cards.is_empty() {
            return String::new();
        }
        let mut out=format!("\n〔系統附上｜這一趟附了決定卡的信（{} 封）〕照卡就能決定的，用 mailbox_decide(id, decision) 回：讀信線會接著做完（回信、勾掉）並向 Joey 回報，你不用再為那幾封回報。",cards.len());
        for c in cards {
            out += &format!("\n── 信 #{} 的決定卡 ──", c["mail_id"]);
            if yes(&c["urgent_because"]) {
                out += &format!("\n等不起：{}", s(&c["urgent_because"]))
            }
            out += "\n";
            out += &card_lines(&c)
        }
        out
    }
    pub async fn handoff_main(&mut self, l: &V, tok: &mut V, args: &V) -> Result<String, String> {
        let text = strval(&args["text"]);
        let text = text.trim();
        if text.is_empty() {
            return Err("empty text".into());
        }
        let id = strval(&tok["evId"]);
        let id = id.as_str();
        let e = self.ev(id);
        let decision = yes(&tok["decision"]);
        let mail = l["kind"] == "mail" && !decision;
        if mail && n(&tok["mailOpened"]) <= 0 && arr(&tok["sameRefused"]).is_empty() {
            if !yes(&tok["mailOpenTried"]) {
                if let Some(h) = tok["holds"].as_array_mut().and_then(|os| {
                    os.iter_mut().find(|o| {
                        o["check"] == "mail_open"
                            && arr(&o["tools"]).contains(&json!("handoff_main"))
                    })
                }) {
                    h["n"] = json!(n(&h["n"]) + 1);
                    let count = h["n"].clone();
                    let again = strval(&h["again"]);
                    let line = json!({"lane":l["id"],"run":tok["runId"],"event":id,"check":"mail_open","tool":"handoff_main","n":count});
                    self.line(plus(line.clone(), json!({"kind":"refusal_held"})));
                    self.log("lane.refusal_held", line);
                    return Ok(again);
                }
            }
            if !yes(&tok["mailHandoffWarned"]) {
                tok["mailHandoffWarned"] = json!(true);
                push(
                    &mut tok["holds"],
                    json!({"check":"mail_open","tools":["handoff_main"],"need":"mail_open","again":MAIL_HELD,"at":iso(self.now),"n":0}),
                );
                return Ok(MAIL_FIRST.into());
            }
        }
        if l["kind"] == "fork" && !decision {
            return Ok("refused: a fork does not hand its work back to the main (it does not merge back). Tell Joey the result yourself with notify_joey (ask_joey if he must decide); the main reads it in its digest. Nothing was handed over.".into());
        }
        if refs(&e).iter().any(|r| self.schedule_done(r)) {
            return Ok("排程回執已記錄，這件工作不會再交給主線。".into());
        }
        let a = self.q("laneHandoffPlan", json!({"token":tok,"lane":l,"args":args}));
        let ids = self
            .queued(id)
            .map(|it| {
                V::Array(
                    run_events(it)
                        .into_iter()
                        .map(|ev| ev["id"].clone())
                        .collect(),
                )
            })
            .unwrap_or_default();
        let call = arr(&ids)
            .iter()
            .chain(std::iter::once(&tok["evId"]))
            .any(|id| {
                let e = self.ev(s(id));
                yes(&e["call"]) || yes(&e["call_id"])
            })
            || !arr(&self.q("callsInTurn", json!([tok["lane"], tok["runId"]]))).is_empty();
        let close = if call {
            ". 這一趟的 Call 已經交給主線，由主線交 complete；你用 `receipt` 收尾時不要帶 run_id，steps 照列。"
        } else {
            "; close with receipt."
        };
        let parked = deferred(&e).is_some();
        let card = woken(&e).filter(|o| mail && yes(&o["card"]));
        let correction = obs(&e).iter().find(|o| {
            !decision && o["kind"] == "main" && owing(o) && !yes(&o["defer"]) && !yes(&o["card"])
        });
        let mut fields = json!({});
        let mut more = String::new();
        let ctx =
            |rule: &str, u: &str| json!({"kind":"handoff","rule":rule,"urgency":u,"lane":l["id"]});
        let (hid, reply) = if parked {
            let appendix = self.cards_block(&e, tok, l);
            let bl = self.note_blocked(tok);
            let full = join(&join(text, &appendix), &bl);
            let hid = self
                .as_wake(ctx("handoff-woke-deferred", "interrupt"), V::Null, |r| {
                    r.wake_deferred(id, "urgent", l, &full, &V::Null, &a)
                })?
                .unwrap_or_default();
            fields = json!({"woke":"urgent"});
            (
                hid,
                format!(
                    "handed to the main: {} (this matter was waiting in its mailbox).",
                    if can_wait(&a, self.now) {
                        "it gets your text at turn end, the next tool boundary after 15 minutes, or in an idle batch"
                    } else {
                        "it is woken now with your text"
                    }
                ),
            )
        } else if let Some(o) = card {
            let full = join(text, &self.note_blocked(tok));
            let hid = self.as_wake(ctx("handoff-addToMain", "interrupt"), V::Null, |r| {
                r.add_to_main(id, o, l, &full, &V::Null, &a)
            })?;
            fields = json!({"woke":"urgent","added":true});
            (hid.clone(),format!("handed to the main: your text goes to it with the hand-over its card already woke it for ({hid})."))
        } else if let Some(o) = correction {
            let hid = self.as_wake(ctx("handoff-addToMain", "ordered"), V::Null, |r| {
                r.add_to_main(
                    id,
                    o,
                    l,
                    &format!("〔更正｜同一件事先前交給你的那則〕{text}"),
                    &V::Null,
                    &a,
                )
            })?;
            fields = json!({"added":true,"correction":true});
            (hid.clone(),format!("handed to the main as a correction of {hid}: it gets this text marked 更正 with the earlier hand-over."))
        } else {
            let why = if obs(&e)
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
            if let Some(why) = why {
                self.note(
                    id,
                    json!({"tool":"handoff_main","refused":why,"refused_kind":"main"}),
                );
                return Ok(format!("refused: {why}. {}", open_text(&e)));
            }
            let appendix = join(&self.cards_block(&e, tok, l), &self.note_blocked(tok));
            let hid = self.as_wake(ctx("handoff_main", "ordered"), V::Null, |r| {
                r.hand_to_main(
                    id,
                    l,
                    text,
                    json!({"cls":tok["cls"],"request":true,"attention":a,"appendix":appendix}),
                )
            });
            (hid, String::new())
        };
        tok["handedOver"] = json!(true);
        self.log("lane.escalate",plus(json!({"lane":l["id"],"thread":l["thread"],"event":id,"class":tok["cls"],"to":"main","handoff":hid,"main_phase":self.q("mainPhase",V::Null)}),fields));
        if reply.is_empty() {
            if let Some((to, receipt)) = self.interim(l, tok, &hid, None).await {
                more=format!(" {receipt} The answer is the main's now. You may still tell {to} your own part (what you are doing, by when) with reply_agent, once; do not answer for the main.")
            }
            return Ok(format!("handed to the main: it gets your text, takes over and reports to Joey. Do not notify Joey about this yourself{close}{more}"));
        }
        Ok(format!("{reply} It takes over and reports to Joey. Do not notify Joey about this yourself{close}"))
    }
}
