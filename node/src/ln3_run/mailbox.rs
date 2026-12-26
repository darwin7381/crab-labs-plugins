use super::*;
use inbox::hm;

pub fn words(d: &V) -> String {
    match s(d) {
        "as_recommended" => "照建議",
        "changed" => "改成",
        "declined" => "不做",
        x => x,
    }
    .into()
}
pub fn render_list(mail: &[V]) -> String {
    if mail.is_empty() {
        return "信箱是空的。".into();
    }
    let count = |st: &str| mail.iter().filter(|m| m["status"] == st).count();
    let (new, lane) = (count("unread"), count("lane_read"));
    let mut out = if lane > 0 {
        format!(
            "{new} 封未讀、{lane} 封車道讀過（等主線）、{} 封已讀還沒勾掉：",
            mail.len() - new - lane
        )
    } else {
        format!("{new} 封未讀、{} 封已讀還沒勾掉：", mail.len() - new)
    };
    let waiting = mail
        .iter()
        .filter(|m| yes(&m["card"]) && !yes(&m["decision"]) && m["status"] != "checked")
        .count();
    if waiting > 0 {
        out += &format!("\n其中 {waiting} 件等你決定（mailbox_decide 回）。")
    }
    for m in mail {
        let st = match s(&m["status"]) {
            "unread" => "未讀".into(),
            "lane_read" => format!("車道讀過 {}（主線還沒打開）", hm(&m["lane_read_at"])),
            _ => "已讀".into(),
        };
        let c = &m["card"];
        let from_lane = yes(&m["from_lane"]);
        out += &format!("\n#{}｜{}", text(&m["id"]), text(&m["from"]));
        if yes(c) && from_lane {
            out += &format!("（分身 {}）", text(&m["from_lane"]))
        }
        out += &format!("｜{}", text(&m["title"]));
        if yes(c) {
            out += &format!(
                "｜要你決定：{}｜決定期限 {}｜建議：{}",
                text(&c["decide"]),
                hm(&c["deadline"]),
                text(&c["recommend"])
            );
            if yes(&m["decision"]) {
                out += &format!("｜已決定：{}", words(&m["decision"]))
            }
            out += &format!("｜等了 {}", text(&m["waited"]));
            if !from_lane {
                out += &format!("｜{st}")
            }
        } else {
            if yes(&m["ask"]) {
                out += &format!("｜要你：{}", text(&m["ask"]))
            }
            out += &format!(
                "｜期限 {}｜等了 {}｜{st}",
                hm(&m["deadline"]),
                text(&m["waited"])
            );
            if yes(&m["no_reply"]) {
                out += "｜不用回"
            }
        }
    }
    out
}
pub fn render_open(m: &V, t: &V) -> String {
    let mut out = format!(
        "#{} 來自 {}｜{}\n",
        text(&m["id"]),
        text(&m["from"]),
        text(&m["title"])
    );
    let lane = yes(&m["from_lane"]);
    if yes(&m["ask"]) && !lane {
        out += &format!("要你：{}\n", text(&m["ask"]))
    }
    out += &format!(
        "期限 {}｜等了 {}",
        hm(or(&t["read_by"], &m["deadline"])),
        text(&m["waited"])
    );
    if yes(&m["no_reply"]) {
        out += "｜不用回"
    }
    if yes(&m["reply_to_id"]) {
        out += &format!("｜回覆 #{}", text(&m["reply_to_id"]))
    }
    out += "｜車道讀過（寄件人看到的是車道讀過，不是主線已讀）\n\n";
    let c = &m["card"];
    if !yes(c) {
        return out + &text(&m["body"]);
    }
    let who = if lane {
        format!("分身 {} 放的件", text(&m["from_lane"]))
    } else {
        format!("{} 附的卡", m["card_lane"].as_str().unwrap_or("車道"))
    };
    out += &format!(
        "── 決定卡（{who}，{}）──\n要你決定：{}\n期限：{}",
        hm(&m["card_at"]),
        text(&c["decide"]),
        hm(&c["deadline"])
    );
    for (k, title) in [
        ("facts", "關鍵事實"),
        ("recommend", "建議"),
        ("basis", "根據"),
        ("then", "說好之後"),
    ] {
        if k == "recommend" || yes(&c[k]) {
            out += &format!("\n{title}：{}", text(&c[k]))
        }
    }
    if yes(&m["decision"]) {
        out += &format!(
            "\n已決定（{}）：{}",
            hm(&m["decided_at"]),
            words(&m["decision"])
        );
        if m["decision"] == "changed" {
            out += &format!("：{}", text(&m["note"]))
        } else if yes(&m["note"]) {
            out += &format!("（{}）", text(&m["note"]))
        }
    } else {
        out+="\n用 mailbox_decide 回：照建議（as_recommended）、改成…（changed＋note）、不做（declined）。"
    }
    if !lane {
        out += &format!("\n\n── 原信 ──\n{}", text(&m["body"]))
    }
    out
}
fn own(x: &str) -> String {
    re(r#"(?m)^[\t ]*>[^\n]*|「[^」]*」|『[^』]*』|“[^”]*”|"[^"\n]*"|\x60{3}[\s\S]*?\x60{3}|\x60[^\x60\n]*\x60|https?://[^\s，。！？]+"#).replace(x," ")
}
pub fn no_reply(x: &str) -> bool {
    let waiver = re(
        r"(?i)(?:^|[，,（(])\s*(?:(?:這一?則|這封信?)\s*)?(?:(?:不用|不必|無需|毋須)(?:再)?回(?:覆|復|信|答)?(?:我|這一?則|這封信?)?|no reply (?:is )?(?:needed|required)|no_reply)\s*[）)]?$",
    );
    own(x)
        .split(['。', '！', '!', '.', '；', ';', '\n'])
        .any(|p| !re(r"(?i)如果|除非|若是?|\bif\b").test(p) && waiver.test(p.trim()))
}
pub fn asks(x: &str) -> bool {
    if no_reply(x) {
        return false;
    }
    let w = re(r"請查收(?=[。，,！!\s]|$)").replace(&own(x), "");
    let q = re(r"[（(]\s*[?？]\s*[)）]|(?:欄位?|\bfield)\s*(?:是|is|=|：|:)\s+[?？](?=[。\s]|$)")
        .replace(&w, " ");
    re(r"(?i)[?？]|(?:嗎|呢)(?:[。！!\s]|$)|是否|能否|可否|能不能|可不可以|要不要|需不需要|行不行|你怎麼看|哪一個|何時能|(?:^|[。！!,，.\n])\s*(?:can|could|would|will|should|do|did|have|are) (?:i|we|you|they)\b").test(&q)||
 re(r"(?i)(?:請|麻煩|等|需要|要|由|交給)(?:你|您|主線)?(?:來|幫忙)?(?:定(?!時)|決定|決策|拍板|裁決|選擇|核准|批准|審批|簽核|同意)|(?:待|等你|請你)(?:核准|批准|審批|簽核|拍板|決定)|(?:你|主線)(?:來定|來決定|拍板)|\b(?:please (?:approve|decide)|your (?:approval|decision)|you (?:to )?(?:approve|decide)|approval (?:needed|required)|decide (?:on|whether))\b").test(&w)||
 re(r"(?i)(?:(?<!申|你|您)請(?!求)|麻煩|勞煩|拜託|幫我|替我|給我|回我|回覆我|交給我|務必|(?:你|主線)(?:要|得|必須|需要)|需要你|等你|等主線|\b(?:please|you (?:must|need to)|(?:can|could|would) you|let me know|send me)\b)").test(&w)||
 re(r"(?i)(?:期限|時限|截止|到期|之前|以前|點前|時前|明早前|明天前|今晚前|[\d:]+\s*[Zz]?\s*前|\b(?:by|before|deadline)\b)").test(&w)&&(re(r"(?i)^(?:期限|時限|截止|deadline)\s*[：:]").test(w.trim())||re(r"前\s*(?:回覆|答覆|回報|交付|交件|確認|決定|拍板)").test(&w)&&!re("我們?|我方|我這邊").test(&w))
}
impl Agent {
    pub async fn peek_mail(&self, id: i64) -> Result<V, String> {
        let (status, b) = self
            .wire("GET", &format!("/v1/mail/{id}"), None, None)
            .await
            .unwrap_or((599, V::Null));
        if matches!(status, 404 | 405) {
            return Ok(V::Null);
        }
        let m = &b["data"];
        let member = self.conf.member.as_deref().unwrap_or(&self.conf.name);
        if status != 200
            || text(&m["id"]) != id.to_string()
            || !(list(&m["to"]).iter().any(|v| v == member) || s(&m["to"]).contains(member))
        {
            return Err(format!("讀取信 #{id} 的關聯失敗，保留在信箱。"));
        }
        let mut out = json!({"id":id,"body":m["body"]["text"],"no_reply":m["reply_policy"]!="required","sent_at":or(&m["sent_at"],&m["created_at"])});
        copy(
            &mut out,
            m,
            &["from", "title", "ask", "peer_message_id", "deadline"],
        );
        if let Some(z) = ["sender_tz", "sender_timezone", "timezone", "tz"]
            .iter()
            .map(|k| &m[*k])
            .find(|v| !v.is_null())
        {
            out["sender_tz"] = z.clone()
        }
        if let Some(r) = list(&m["refs"]).iter().find(|r| r["kind"] == "mail") {
            out["conversation_id"] = r["value"].clone()
        }
        Ok(out)
    }
    async fn route_mail(&self, m: &V, peeked: bool) -> Result<V, String> {
        let id = text(&m["id"]);
        let mut x = format!("【信 #{id}】{}", text(&m["title"]));
        if yes(&m["ask"]) {
            x += &format!("\n要你：{}", text(&m["ask"]))
        }
        if yes(&m["body"]) {
            x += &format!("\n{}", text(&m["body"]))
        }
        let mut meta = json!({"chat_id":self.conf.owner_chat.as_deref().unwrap_or("local-inject"),"user":m["from"],"verified":"true","btcc_msg_id":id,"line":"mail"});
        if yes(&m["no_reply"]) {
            meta["no_reply"] = json!("true")
        }
        if yes(&m["peer_message_id"]) {
            meta["onsen_peer_id"] = m["peer_message_id"].clone()
        }
        let mut ev = json!({"id":format!("mail-{id}"),"source":"mesh","from":m["from"],"verified":true,"line":"mail","item_kind":"peer_mail","btcc_msg_id":id,"no_reply":yes(&m["no_reply"]),"refs":{"conversation":m["conversation_id"]},"ask":m["ask"],"mail_timing":self.mail_read_time(m),"text":x,"meta":meta,"notif":{"method":"notifications/claude/channel","params":{"content":x,"meta":meta}}});
        if !m["reply_to_id"].is_null() {
            ev["reply_to_id"] = json!(text(&m["reply_to_id"]))
        }
        let key = self.local("mailReplyKey", ev.clone());
        if !yes(&key) {
            return Ok(V::Null);
        }
        let sent = self.local("outbound", key.clone());
        if sent["answer"] == ev["id"] || peeked {
            return Ok(sent["owner"].clone());
        }
        let dest = self.links.call("routeEvent", ev.clone()).await;
        if dest["target"] == "ledger" {
            return Err(format!("信 #{id} 尚未交給提問的線，保留在信箱。"));
        }
        if self.local("outbound", key)["answer"] != ev["id"] {
            return Ok(V::Null);
        }
        Ok(or(&dest["lane"], &json!("main")).clone())
    }
}
impl Run<'_> {
    fn seen(&mut self, id: i64, open: bool, body: &str) {
        let seen = &mut self.tok["mailSeen"];
        let n = values(seen).map(|m| num(&m["n"])).max().unwrap_or(0) + 1;
        let pat = if open {
            re(r"^#(\d+) 來自 ([^｜\n]+)｜")
        } else {
            re(r"^#(\d+)｜([^｜\n]+)｜")
        };
        for line in if open {
            vec![body]
        } else {
            body.lines().collect()
        } {
            let m = pat.first(line);
            let id = if open {
                id
            } else {
                m.as_ref().and_then(|m| m.get(1).parse().ok()).unwrap_or(0)
            };
            if id <= 0 || !open && yes(&seen[id.to_string()]["opened"]) {
                continue;
            }
            let from = m
                .as_ref()
                .map_or("", |h| h.get(2))
                .split('（')
                .next()
                .unwrap_or("")
                .trim();
            seen[id.to_string()] =
                json!({"text":cut(line,if open{800}else{400}),"from":from,"opened":open,"n":n});
        }
    }
    pub async fn mailbox(&mut self, name: &str, a: &V) -> Answer {
        if self.lane["kind"] != "mail" {
            return Ok(format!("refused: {name} belongs to the mail lane (the one that reads {}'s mailbox); hand mail questions to the main with handoff_main.",self.conf.name));
        }
        let id = num(&a["id"]);
        let k = id.to_string();
        let open = name == "mailbox_open";
        let reply = name == "mailbox_reply";
        let check = name == "mailbox_check";
        let target = format!("mail:{id}");
        let cutoff = self.cutoff(a);
        if reply {
            if let Some(h) = self.gate("heldRefusal", name, json!([target])).await {
                return Ok(h);
            }
        }
        if let Some(g) = self.gate("mainSameMatterGate", name, a.clone()).await {
            return Ok(g);
        }
        if reply {
            if let Some(w) = self
                .gate("ownerClaimWarning", name, json!([text(&a["body"]), target]))
                .await
            {
                return Ok(w);
            }
        }
        let d = self.tok["decision"].clone();
        let extra = reply && d["mail_id"] == id && yes(&d["delivery"]);
        let handed = |owner: &V| {
            format!(
                "信 #{id} 是呼叫的答案，交由{}處理。保留在信箱，跳過這封。",
                if owner == "main" { "主線" } else { s(owner) }
            )
        };
        if open {
            self.tok["mailOpenTried"] = json!(true)
        }
        if open || check {
            let owner = &self.tok["mailRouted"][&k];
            if yes(owner) {
                return Ok(handed(owner));
            }
            let seen = &self.tok["mailSeen"][&k];
            if (1..=9007199254740991).contains(&id)
                && number(&a["id"]) == id as f64
                && !yes(&seen["opened"])
                && yes(&self.local("awaitingMail", json!([id, seen["from"]])))
            {
                let mut m = self.peek_mail(id).await?;
                let peeked = !m.is_null();
                if !peeked && check {
                    let r = self
                        .mailbox_call("mailbox_open", a, &self.lane["id"], &cutoff)
                        .await;
                    if r.is_null() || yes(&r["isError"]) {
                        return Err(if yes(&r["text"]) {
                            text(&r["text"])
                        } else {
                            format!("信 #{id} 讀取失敗，還沒勾掉。")
                        });
                    }
                    m = r["mail"].clone();
                }
                if !m.is_null() {
                    let dest = self.route_mail(&m, peeked).await?;
                    if yes(&dest) {
                        self.tok["mailRouted"][&k] = dest.clone();
                        return Ok(handed(&dest));
                    }
                }
            }
        }
        let to = s(&d["from"]);
        let body = text(&a["body"]);
        let x = body.trim();
        if extra {
            if to.is_empty() {
                return Ok("refused: the original sender is unknown. Nothing sent. Hand this decision back with handoff_main.".into());
            }
            if let Some(h) = self
                .gate("heldRefusal", "reply_agent", json!([format!("to:{to}")]))
                .await
            {
                return Ok(h);
            }
            if let Some(e) = self
                .disclosure(
                    to,
                    &format!("因為：{}\n{x}", text(&d["delivery"]["because"])),
                    false,
                )
                .await
            {
                return Err(e);
            }
        }
        let r = self.mailbox_call(name, a, &self.lane["id"], &cutoff).await;
        if name == "mailbox_list" && (r.is_null() || yes(&r["isError"])) {
            self.tok["mailOpenTried"] = json!(true)
        }
        if r.is_null() {
            return Err("the agent-inbox daemon did not answer: the mailbox cannot be read now. Leave the mail as it is (the next 讀信箱 reminder dispatches the mail lane again) and close with receipt.".into());
        }
        if yes(&r["isError"]) {
            return Err(r["text"].as_str().unwrap_or("mailbox error").into());
        }
        let m = &r["mail"];
        let result = text(&r["text"]);
        let dest = if open && !m.is_null() {
            self.route_mail(m, false).await?
        } else {
            V::Null
        };
        if open || name == "mailbox_list" {
            self.seen(id, open, &result)
        }
        if open {
            let timing = self.mail_read_time(m);
            let seen = &mut self.tok["mailSeen"][&k];
            if !seen.is_null() && !m.is_null() {
                if yes(&timing["body_deadline"]) {
                    seen["read_by"] = timing["read_by"].clone()
                }
                seen["deadline"] = timing["read_by"].clone();
                seen["express"] = json!(["title", "ask", "body"]
                    .iter()
                    .any(|k| s(&m[*k]).contains("【特急】")));
            }
            self.tok["mailOpened"] = json!(num(&self.tok["mailOpened"]) + 1);
            let e = self.event(self.id());
            if !e.is_null() && !list(&e["obligations"]).iter().any(|o| o["kind"] == "joey") {
                self.add(self.id(), json!({"kind":"joey","level":"line"}))
            }
            if yes(&dest) {
                self.tok["mailRouted"][&k] = dest.clone();
                return Ok(handed(&dest));
            }
            if yes(&m["peer_message_id"]) {
                self.local("peerDelivery",json!([self.lane["id"],{"user":m["from"],"onsen_peer_id":m["peer_message_id"]}]));
            }
        }
        if reply || check {
            let mut refs = json!({"mail":a["id"]});
            copy(&mut refs, &r, &["to"]);
            let arrow = if yes(&r["to"]) {
                format!(" → {}", text(&r["to"]))
            } else {
                String::new()
            };
            self.ledger(
                "action",
                if reply {
                    format!("回信 #{}{arrow}：{}", text(&a["id"]), cut(&body, 200))
                } else {
                    format!("勾掉信 #{}", text(&a["id"]))
                },
                refs,
            )
        }
        if check {
            self.local("mailChecked", json!([id, self.lane["id"]]));
        }
        if reply && yes(&r["to"]) {
            self.local(
                "meetMailAnswer",
                json!([id, r["to"], "mailbox_reply", text(&a["id"]), false]),
            );
            self.promise(
                &r["to"],
                &json!(body),
                self.id(),
                &json!(format!("mail-{id}")),
                true,
            )
        }
        if !extra {
            return Ok(result);
        }
        if yes(&r["to"]) && r["to"] != to {
            return Ok(result + " 原信寄件人不符，沒有另送呼叫。");
        }
        let conv = if yes(&r["conversation_id"]) {
            text(&r["conversation_id"])
        } else {
            k
        };
        let no = !asks(x);
        let mut b = mix(
            d["delivery"].clone(),
            json!({"to":to,"text":x,"reply_to":id,"refs":{"conversation":conv},"no_reply":no,"lane":self.lane["id"],"owner":self.event(self.id())["owner"],"turn_id":self.tok["runId"]}),
        );
        if !a["if_no_newer_from"].is_null() {
            b["if_no_newer_from"] = a["if_no_newer_from"].clone();
            b["before"] = cutoff
        }
        let sent = self.mesh(b).await;
        let ok = sent["delivered"] == true;
        let t = self.local("threadByKey", json!(["mail", conv]));
        let th = or(&t["id"], &self.lane["thread"]);
        if ok {
            self.local("rememberOutbound",json!([sent["msgId"],sent["callId"],{"owner":self.lane["id"],"thread":th,"peer":to,"awaiting":false,"no_reply":no}]));
            self.save()
        }
        self.local("ledger",json!({"lane":self.lane["id"],"thread":th,"event":self.id(),"kind":"action","text":format!("mailbox_reply → {to}：{}",peer::preview(x,&sent["msgId"],"call")),"refs":{"mail":id,"conversation":conv,"line":"call","btcc_msg_id":sent["msgId"],"delivered":ok,"no_reply":no}}));
        Ok(result
            + "\n"
            + if ok {
                s(&sent["text"])
            } else {
                "呼叫未確認送達，回信已寄出，不要重寄。"
            })
    }
}
