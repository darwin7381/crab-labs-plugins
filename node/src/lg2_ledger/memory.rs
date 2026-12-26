//! A27, A29–31. The event holds the decision. Ledger entries are audit copies.
use super::{repository::Memory, *};
use std::fs;

pub fn stop_facts(out: &mut V, facts: &V) {
    if facts.is_object() {
        out["proposals"] = facts["proposals"].clone();
        out["curator"] = facts["curator"].clone();
    }
}
pub fn synthetic(id: &str, text: &str, prompt: &str) -> V {
    json!({"id":id,"source":"mesh","from":"main","text":text,"meta":{},"notif":{"method":"","params":{}},"synthetic":prompt})
}
impl Lanes<'_> {
    pub fn words(&self, e: &V, one: bool) -> String {
        let tg = &e["tg"];
        if !truth(tg) || !truth(&e["text"]) {
            return String::new();
        }
        let text = cut(&txt(&e["text"]), 1500);
        let t = txt(&tg["topic"]);
        let n = s(&self.state["topic_names"][&t]);
        let topic = if tg["topic"].is_null() {
            String::new()
        } else if n.is_empty() {
            format!("話題 #{t}，")
        } else {
            format!("話題 #{t}「{n}」，")
        };
        format!(
            "〔Joey 原話｜分流器收到的原文，不是車道的轉述〕{topic}message_id {}：「{}」",
            if tg["message_id"].is_null() {
                "-".into()
            } else {
                txt(&tg["message_id"])
            },
            if one { line(&text) } else { text }
        )
    }
    pub fn ledger_write(&mut self, lane: &V, tok: &mut V, a: &V) -> Result<String, String> {
        let kind = txt(&a["kind"]);
        let kind = kind.as_str();
        if !matches!(
            kind,
            "action" | "commitment" | "memory_proposal" | "receipt"
        ) {
            return Err(
                "bad kind: use handoff_main to hand work to the main, ask_joey to ask Joey".into(),
            );
        }
        let text = cut(&txt(&a["text"]), 1000);
        let mut body = text.clone();
        let mut refs = json!({});
        merge(&mut refs, a["refs"].clone());
        let ev = txt(&tok["evId"]);
        let mut prop = V::Null;
        let mut suffix = String::new();
        if kind == "memory_proposal" {
            let id = format!("mp-{}", hex(3));
            let q = self.queue(&ev);
            let src = q["ev"]["source"].clone();
            let from = q["ev"]["from"].clone();
            let by = tok["trigger"] == "joey" || tok["cls"] == "joey" || src == "telegram";
            if !by {
                self.io.post("syncSteer", lane["id"].clone());
            }
            let run = run_events(self.queue(&ev));
            let joey = by || run.iter().any(|e| e["source"] == "telegram");
            merge(
                &mut refs,
                json!({"proposal_id":id,"source":src,"from":from,"joey":joey}),
            );
            prop = json!({"id":id,"text":text,"joey":joey,"at":iso(self.now),"lane":lane["id"]});
            if let Some(e) = run
                .iter()
                .rev()
                .find(|e| e["source"] == "telegram" && !truth(&e["synthetic"]))
            {
                let words = self.words(&self.event(s(&e["id"])), false);
                prop["joey_event"] = e["id"].clone();
                if !words.is_empty() {
                    body.push('\n');
                    body.push_str(&words)
                }
            }
            suffix = format!(" (id {id})")
        }
        self.io.ledger(json!({"lane":lane["id"],"thread":lane["thread"],"event":ev,"kind":kind,"text":body,"refs":refs,"detail":lane["transcript"]}));
        if !prop.is_null() {
            push(
                &mut tok["proposals"],
                json!({"id":prop["id"],"text":cut(&text,200)}),
            );
            self.append(&ev, "proposals", prop)
        } else if kind == "action" || kind == "commitment" {
            tok["records"] = json!(tok["records"].as_i64().unwrap_or_default() + 1);
            if kind == "commitment" {
                self.io.post("recordPromise",json!({"event":ev,"by":lane["id"],"thread":lane["thread"],"text":cut(&text,300)}))
            }
        }
        Ok(format!("ledger: {kind} recorded{suffix}"))
    }
    fn proposals(&self, id: Option<&str>) -> Vec<(V, V)> {
        let index = id
            .map(|id| format!("proposal:{id}"))
            .unwrap_or_else(|| "openProposals".into());
        let mut rows = vec![];
        for e in self.io.scan("event", &index) {
            for p in list(&e["proposals"]) {
                if id.map_or(!truth(&p["decision"]), |id| p["id"] == id) {
                    rows.push((e.clone(), p.clone()))
                }
            }
        }
        rows
    }
    pub fn facts(&self) -> V {
        let props=self.proposals(None).into_iter().filter(|(_,p)|truth(&p["joey"])).map(|(e,p)|{
            let shown=self.io.scan("msg",&format!("shown-proposal:{}",s(&p["id"]))).last().is_some_and(|r|matches!(s(&r["state"]),"bound"|"done"));
            let src=p["joey_event"].as_str().map(|id|self.event(id)).unwrap_or(e);
            json!({"id":p["id"],"ts":p["at"],"lane":p["lane"],"text":p["text"],"shown":shown,"joey_words":self.words(&src,false)})
        }).collect::<Vec<_>>();
        json!({"proposals":props,"curator":truth(&self.state["curator"])})
    }
    fn decide(&mut self, ev: &str, id: &str, decision: &str, who: &str, main: bool) {
        let mut props = self.event(ev)["proposals"].take();
        for p in props
            .as_array_mut()
            .into_iter()
            .flatten()
            .filter(|p| p["id"] == id)
        {
            merge(
                p,
                json!({"decision":decision,"writer":who,"decided_at":iso(self.now)}),
            )
        }
        self.io.note(ev, json!({"proposals":props}), main)
    }
    pub fn memory_decide(&mut self, m: &Memory, a: &V) -> String {
        let id = txt(&a["proposal_id"]);
        let id = id.trim();
        let d = txt(&a["decision"]).trim().to_lowercase();
        let d = d.as_str();
        let why = cut(&line(&txt(&a["reason"])), 400);
        let text = txt(&a["text"]);
        let text = text.trim();
        let verb = match d {
            "accept" => "採納",
            "veto" => "否決",
            "rewrite" => "改寫後採納",
            _ => return "memory_decide refused: decision must be accept, rewrite or veto.".into(),
        };
        if id.is_empty() {
            return "memory_decide refused: proposal_id is required (the digest and ledger_query(kind=memory_proposal) show it).".into();
        }
        if why.is_empty() {
            return "memory_decide refused: reason is required (one line: why).".into();
        }
        let Some((e, p)) = self.proposals(Some(id)).into_iter().next() else {
            return format!("memory_decide refused: no memory proposal {id}. The digest and ledger_query(kind=memory_proposal) list them.");
        };
        if truth(&p["decision"]) {
            return format!(
                "memory_decide refused: {id} was already decided ({}) at {}.",
                s(&p["decision"]),
                stamp(s(or(&p["decided_at"], &e["ts"])))
            );
        }
        if d == "rewrite" && text.is_empty() {
            return "memory_decide refused: rewrite needs `text`, the text to write.".into();
        }
        let original = s(&p["text"])
            .split("\n〔Jev")
            .next()
            .unwrap_or_default()
            .trim();
        let file = if d == "veto" {
            None
        } else {
            if let Some(l) = self.state["curator"]["lane"].as_str() {
                return format!("memory_decide refused: the curator lane {l} holds the memory write right now; it is the writer until it hands the right back (curator_done) or you take it back (curate_stop). A veto can be recorded at any time.");
            }
            match m.write(id,if text.is_empty(){original}else{text},&why,s(&p["lane"]),e["thread"].as_str().unwrap_or("-")){
                Ok(f)=>Some(f),Err(err)=>return format!("memory_decide failed: the memory write did not happen ({err}); no decision was recorded.")
            }
        };
        let who = m.main();
        self.decide(s(&e["id"]), id, d, &who, true);
        let mut refs = json!({"proposal_id":id,"decision":d,"reason":why,"writer":who,"file":file,"joey":p["joey"]==true});
        if d == "rewrite" {
            refs["rewritten_from"] = json!(cut(original, 300))
        }
        self.io.ledger(json!({"lane":"main","thread":e["thread"],"event":e["id"],"kind":"memory_decision","text":format!("記憶提案 {id}：{verb}（{why}）{}",file.as_ref().map(|f|format!("；已寫入 {f}")).unwrap_or_default()),"refs":refs}));
        if let Some(f) = file {
            format!(
                "{}accepted: {id} written to memory ({f}, committed as {who}); decision recorded.",
                if d == "rewrite" { "rewritten and " } else { "" }
            )
        } else {
            format!("vetoed: {id}; nothing written; decision recorded.")
        }
    }
    pub fn curate(&mut self, m: &Memory, a: &V) -> String {
        if let Some(id) = self.state["curator"]["lane"].as_str() {
            return format!("a curator lane ({id}) already holds the write right");
        }
        let props = self.proposals(None);
        let n = props.len();
        if n == 0 {
            return "no memory proposals waiting since the last curation".into();
        }
        let Some(lane) = self.io.new_lane(self.state, "curator", json!({})) else {
            return String::new();
        };
        let ev = format!("ev-cur-{}", hex(3));
        self.state["curator"] = json!({"lane":lane,"since":iso(self.now),"event":ev,"given":props.iter().map(|(_,p)|&p["id"]).collect::<Vec<_>>()});
        self.save();
        let _ = fs::create_dir_all(self.dir.join("run"))
            .and_then(|_| fs::write(self.dir.join("run/memory-writer"), &lane));
        self.io.post(
            "lanes.jsonl",
            json!({"lane":lane,"kind":"write_right","to":lane,"how":"granted"}),
        );
        let rows = props
            .iter()
            .enumerate()
            .map(|(i, (_, p))| {
                format!(
                    "{}. {} {}：{}",
                    i + 1,
                    stamp(s(&p["at"])),
                    s(&p["lane"]),
                    cut(s(&p["text"]), 300)
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        let note = txt(&a["note"]);
        let note = if note.trim().is_empty() {
            "整理累積的記憶提案。"
        } else {
            note.trim()
        };
        let ev=synthetic(&ev,"curate memory proposals",&format!("[車道事件｜主線交辦｜整理記憶提案]\n{note}\n\n待處理的記憶提案 {n} 筆：\n{rows}\n\n記憶目錄：{}。先讀相關的記憶檔，再決定每一筆：寫進去、或衝突時寫一筆「建議刪除」提案留給主線。做完用 curator_done 交回寫入權。",m.dir.display()));
        self.enqueue(&ev, &lane, 3);
        self.route(
            "curate_memory",
            &ev,
            &lane,
            "main",
            &format!("{n} proposals"),
        );
        self.io.ledger(json!({"lane":"main","kind":"action","text":format!("主線把記憶寫入權交給整理線 {lane}（{n} 筆提案）"),"refs":{"write_right":lane}}));
        format!("curator {lane} holds the memory write right and works through {n} proposal(s). curate_stop takes it back.")
    }
    pub fn curator_done(&mut self, lane: &V, a: &V) -> String {
        if lane["kind"] != "curator" {
            return "refused: curator_done is for the curator lane only.".into();
        }
        self.curator_end(s(&lane["id"]), "done", txt(&a["summary"]).trim());
        "write right returned to the main.".into()
    }
    pub fn curate_stop(&mut self) -> String {
        let id = txt(&self.state["curator"]["lane"]);
        if id.is_empty() {
            return "no curator lane holds the write right; you have it".into();
        }
        self.curator_end(&id, "revoked", "");
        format!("write right taken back from {id}; its unprocessed proposals stay open for the next curation.")
    }
    pub fn curator_end(&mut self, id: &str, how: &str, summary: &str) {
        if self.state["curator"]["lane"] != id {
            return;
        }
        let c = self.state["curator"].take();
        remove(self.state, "curator");
        self.save();
        let ev = s(&c["event"]);
        let short = cut(summary, 300);
        let (patch,text)=match how{
            "done"=>(json!({"result":if summary.is_empty(){"(整理線沒有寫摘要)".into()}else{cut(summary,600)}}),format!("整理線交回記憶寫入權：{}",cut(summary,400))),
            "revoked"=>(json!({"did":"主線收回記憶寫入權；還沒處理的記憶提案留著，下次整理再給"}),format!("主線收回記憶寫入權（{id}）；還沒處理的記憶提案留在帳本，沒有丟。")),
            _=>(json!({"did":format!("整理線沒有用 curator_done 交回寫入權就結束了（{}）；寫入權已回到主線，還沒處理的記憶提案留著",cut(summary,200))}),format!("整理線 {id} 沒有交回記憶寫入權就結束了（{short}）；寫入權回到主線，還沒處理的記憶提案留在帳本，沒有丟。"))
        };
        if !ev.is_empty() {
            self.io.note(ev, patch, false)
        }
        let _ = fs::remove_file(self.dir.join("run/memory-writer"));
        self.io.post(
            "lanes.jsonl",
            json!({"lane":id,"kind":"write_right","to":"main","how":how}),
        );
        self.io.ledger(json!({"lane":if how=="revoked"{"main"}else{id},"kind":"action","text":text,"refs":{"write_right":"main","from":id,"how":how}}));
        if how == "ended" && !ev.is_empty() {
            self.io.post("handToMain",json!({"kind":"lane_exit","rule":"exit-curator","urgency":"ordered","lane":id,"event":ev,"text":format!("整理線 {id} 沒有用 curator_done 交回寫入權就結束了（{short}）。寫入權已經回到你手上，記憶目錄又只有你寫；它沒處理的記憶提案還開著（memory_decide 決定，或之後再 curate_memory）。")}))
        }
        if how == "done" {
            for (e, p) in self
                .proposals(None)
                .into_iter()
                .filter(|(_, p)| list(&c["given"]).contains(&p["id"]))
            {
                let pid = s(&p["id"]);
                self.decide(s(&e["id"]), pid, "curated", id, false);
                if p["joey"] == true {
                    self.io.ledger(json!({"lane":id,"thread":e["thread"],"event":e["id"],"kind":"memory_decision","text":format!("記憶提案 {pid}：由整理線 {id} 處理過（見它交回的摘要）"),"refs":{"proposal_id":pid,"decision":"curated","reason":short,"writer":id,"joey":true}}))
                }
            }
        } else if how == "revoked" && self.live.running.contains_key(id) {
            self.io.post(
                "SIGTERM",
                json!({"lane":id,"run":self.live.running[id]["run"]}),
            )
        }
    }
}
impl Lanes<'_> {
    pub fn publish_facts(&self, handle: &crate::agent::Handle) {
        handle.memory_facts.send_replace(self.facts());
    }
}
