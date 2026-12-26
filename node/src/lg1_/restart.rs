use super::*;
pub fn restart_command(cmd: &str) -> Option<String> {
    for (i, pattern) in [
        r#"(?i)(?:^|[\s/;&|(])svc\s+POST\s+['"]?/?([A-Za-z0-9._-]+)/restart\b"#,
        r"\bsystemctl\s+(?:--\S+\s+)*restart\s+([A-Za-z0-9@._-]+)",
        r"\bdocker\s+(?:compose\s+)?restart\s+([A-Za-z0-9._-]+)",
        r"\bkubectl\s+(?:\S+\s+)*?rollout\s+restart\s+(?:[a-z]+/)?([A-Za-z0-9._-]+)",
    ]
    .iter()
    .enumerate()
    {
        if let Some(m) = Re::new(pattern)?.captures(cmd, 0) {
            return Some(
                if i == 0 {
                    m[1]
                } else {
                    m[1].strip_suffix(".service").unwrap_or(m[1])
                }
                .into(),
            );
        }
    }
    None
}
pub struct Restarts {
    lane: V,
    event: String,
    run: String,
    rid: String,
    pending: Vec<(String, V, bool)>,
    exited: bool,
}
impl Restarts {
    pub fn new(lane: V, event: &str, run: &str, rid: &str) -> Self {
        Self {
            lane,
            event: event.into(),
            run: run.into(),
            rid: rid.into(),
            pending: vec![],
            exited: false,
        }
    }
    fn write(&self, l: &mut Ledger, r: &V, state: &str, note: &str) -> Res<()> {
        let id = s(&self.lane["id"]);
        let svc = s(&r["svc"]);
        let cmd = s(&r["cmd"]);
        let text=match state{
            "sent"=>format!("restart {svc}（已送出，結果還沒回來）：{id} 執行 {cmd}"),
            "ok"=>format!("restart {svc}：{id} 執行 {cmd}"),
            "failed"=>format!("restart {svc}（沒有成功）：{id} 執行 {cmd}；結果：{note}"),
            _=>format!("restart {svc}（結果不明：送出後{note}，結果沒有回來；服務可能已經重啟了）：{id} 執行 {cmd}")
        };
        let ok = match state {
            "ok" => Some(true),
            "failed" => Some(false),
            _ => None,
        };
        let key = if state == "sent" { "record" } else { "settles" };
        l.ledger(json!({"lane":id,"thread":self.lane["thread"],"event":self.event,"kind":"action","text":text,
            "refs":{"restart":svc,"ok":ok,"state":state,"cmd":cmd,"run":self.run,(key):r["record"]}}),None)?;
        if state != "sent" {
            l.mirror("lane.restart",&json!({"lane":id,"run":self.run,"event":self.event,"svc":svc,"ok":ok,"state":state}))
        }
        Ok(())
    }
    fn save(&self, l: &mut Ledger) -> Res<()> {
        if !self.exited {
            let rows = self.pending.iter().map(|p| &p.1).collect::<Vec<_>>();
            l.put(
                "run",
                &self.rid,
                "running",
                json!({"lane":self.lane["id"],"event":self.event,"run":self.run,"restarts":rows}),
                &[],
            )?;
        }
        Ok(())
    }
    pub fn observe(&mut self, l: &mut Ledger, c: &V) -> Res<()> {
        if c["type"] == "tool_result" {
            if let Some(i) = self
                .pending
                .iter()
                .position(|p| p.0 == strval(&c["tool_use_id"]))
            {
                let (_, r, _) = self.pending.remove(i);
                let b = &c["content"];
                let body = b.as_str().map(String::from).unwrap_or_else(|| {
                    list(b)
                        .iter()
                        .map(|x| strval(&x["text"]))
                        .collect::<Vec<_>>()
                        .join(" ")
                });
                let failed = truth(&c["is_error"])
                    || matches_re(
                        r#"(?i)"error"|blocked|not found|denied|refused|失敗|錯誤|failed|curl: \(\d+\)"#,
                        &body,
                    );
                self.write(
                    l,
                    &r,
                    if failed { "failed" } else { "ok" },
                    cut(&flat(&body), 160),
                )?;
                self.save(l)?
            }
        } else if c["name"] == "Bash" && truth(&c["id"]) {
            let cmd = strval(&c["input"]["command"]);
            if let Some(svc) = restart_command(&cmd) {
                let r =
                    json!({"record":format!("rst-{}",hex(3)),"svc":svc,"cmd":cut(&flat(&cmd),200)});
                let id = js(&c["id"]);
                self.pending.retain(|p| p.0 != id);
                self.pending.push((id, r.clone(), false));
                self.write(l, &r, "sent", "")?;
                self.save(l)?
            }
        }
        Ok(())
    }
    pub fn finish(
        &mut self,
        l: &mut Ledger,
        timeout: bool,
        budget: bool,
        signal: Option<&str>,
        code: &str,
        max_ms: i64,
    ) -> Res<()> {
        self.exited = true;
        let note = if timeout {
            format!(
                "這一趟超過 {} 秒被 daemon 停下（{}）",
                (max_ms + 500) / 1000,
                signal.unwrap_or("SIGKILL")
            )
        } else if budget {
            format!(
                "這一趟到了 token 預算被中止（{}）",
                signal.unwrap_or("SIGTERM")
            )
        } else if let Some(sig) = signal {
            format!("這一趟的行程被訊號 {sig} 結束")
        } else {
            format!("這一趟的行程以 exit {code} 結束")
        };
        for i in 0..self.pending.len() {
            if !self.pending[i].2 {
                self.pending[i].2 = true;
                self.write(l, &self.pending[i].1, "unknown", &note)?
            }
        }
        Ok(())
    }
}
impl Ledger {
    pub fn recover_restarts(&mut self, r: &V) -> Res<()> {
        let lane = s(&r["lane"]);
        let owner = self.lane(lane)?.unwrap_or_else(|| json!({"id":lane}));
        let run = Restarts::new(
            owner,
            s(&r["event"]),
            r["run"].as_str().unwrap_or("?"),
            s(&r["id"]),
        );
        for p in list(&r["restarts"]) {
            run.write(self, p, "unknown", "daemon 重啟時這一趟還在跑，被切斷")?
        }
        Ok(())
    }
    pub fn queue_summary(&mut self, ev: &V, d: &V, record: V) -> Res<String> {
        let id = s(&ev["id"]);
        if let Some(msg) = self.rows("msg", None, None)?.iter().find(|m| {
            m["event"] == id
                && m["kind"] == "ledger_summary"
                && matches!(s(&m["state"]), "queued" | "offered" | "bound")
        }) {
            return Ok(js(&msg["id"]));
        }
        let thread = d["thread"].as_str().or(ev["thread"].as_str());
        let row = self.open_event(id, merge(record, &json!({"owner":"main","thread":thread})))?;
        if !list(&row["obligations"])
            .iter()
            .any(|o| o["kind"] == "main")
        {
            self.add_ob(
                id,
                json!({"kind":"main","level":"handed","owner":"main"}),
                json!({}),
            )?;
        }
        self.ledger(json!({"lane":"router","thread":thread,"event":id,"kind":"fyi","text":ev["ledger_text"].as_str().unwrap_or(s(&ev["text"])),"refs":{"record":id,"summary_item":id}}),None)?;
        let mut line = format!(
            "• {}｜分流器｜{}｜來自 {}｜全文：ledger_query(text={})",
            self.zone.stamp(s(&row["created"])),
            flat(s(&d["rule"])),
            flat(s(&ev["from"])),
            json!(id)
        );
        let mut meta = json!({"chat_id":"lanes","user":"lanes","user_id":"lanes","via":"lanes","kind":"ledger_summary"});
        if let Some(o) = list(&row["obligations"]).iter().find(|o| {
            o["kind"] == "peer"
                && o["level"] == "answer"
                && matches!(s(&o["state"]), "open" | "handed")
        }) {
            line += &format!(
                "｜需回覆 {}，reply_to={}",
                s(&o["to"]),
                o.get("req").unwrap_or(&ev["id"])
            )
        } else {
            meta["no_reply"] = json!("true")
        }
        let key = uuid();
        self.put("msg",&key,"queued",json!({"kind":"ledger_summary","notif":{"method":"notifications/claude/channel","params":{"content":line,"meta":meta}},"via":"tg","event":id,"onsen_items":ev["onsen_items"],"batched":true}),&[])?;
        Ok(key)
    }
    pub fn edit_summary(&mut self, key: &str, mut p: V, content: &str, at: &str) -> Res<V> {
        if !key.is_empty() {
            self.ledger(json!({"lane":"router","event":key,"kind":"fyi","text":content,"refs":{"settles":key,"summary_item":key}}),None)?
        } else {
            p["content"] = json!(content)
        }
        p["meta"]["edited_at"] = json!(at);
        Ok(p)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn restart_outcomes_and_recovery() {
        assert_eq!(
            restart_command("systemctl --user restart a.service").as_deref(),
            Some("a")
        );
        assert_eq!(
            restart_command("kubectl -n foo rollout restart deployment/abc").as_deref(),
            Some("abc")
        );
        let lab = Lab::new();
        let mut l = lab.open();
        let mut run = Restarts::new(json!({"id":"L"}), "e", "L.r1", "r1");
        let cmd =
            json!({"name":"Bash","id":"tu1","input":{"command":"./bin/svc POST mock-api/restart"}});
        run.observe(&mut l, &cmd).unwrap();
        run.finish(&mut l, false, false, Some("SIGKILL"), "", 900000)
            .unwrap();
        let q = json!({"text":"restart mock-api"});
        assert_eq!(l.query(&q).unwrap().matches("結果不明").count(), 1);
        assert_eq!(l.actions("e", "L").unwrap().len(), 2);
        run.observe(&mut l,&json!({"type":"tool_result","tool_use_id":"tu1","content":[{"text":"{\"error\":503}"}]})).unwrap();
        let t = l.query(&q).unwrap();
        assert!(t.contains("沒有成功") && !t.contains("結果不明"));
        let mut r = Restarts::new(json!({"id":"L"}), "e", "L.r2", "r2");
        r.observe(&mut l, &cmd).unwrap();
        drop(l);
        let mut l = lab.open();
        let row = l.row("run", "r2").unwrap().unwrap();
        l.recover_restarts(&row).unwrap();
        assert!(l
            .query(&q)
            .unwrap()
            .contains("daemon 重啟時這一趟還在跑，被切斷"));
    }
}
