use super::*;

pub fn line(v: &V) -> Option<&'static str> {
    match text(v).trim().to_lowercase().as_str() {
        "feed" => Some("feed"),
        "mail" => Some("mail"),
        "call" | "page" => Some("call"),
        _ => None,
    }
}
pub fn quote(v: &V) -> bool {
    re(r"^(?:[1-9]\d{0,17}|(?:mesh|m)-[\w-]{1,80}|item-[\w-]+-v\d+(?:-\w+)?)$").test(text(v).trim())
}
pub fn key_check(a: &V, mail: bool) -> Result<(), String> {
    if let Some(k) = a.get("idempotency_key") {
        if !mail || a["if_no_newer_from"].is_null() || s(k).trim().is_empty() || units(s(k)) > 200 {
            return Err("idempotency_key 限有 if_no_newer_from 的信，請填 1 到 200 字。".into());
        }
    }
    Ok(())
}
fn touches(a: &V, out: &mut V) {
    if a["touches"].is_array() {
        out["touches"] = json!(list(&a["touches"])
            .iter()
            .take(5)
            .map(|x| if x.is_null() { "null".into() } else { text(x) })
            .collect::<Vec<_>>())
    }
}
/// A50. The argument boundary of the paired inbox. Missing fields stay absent.
pub fn project(b: &V) -> V {
    let quote = quote(&b["reply_to"]) && b["no_reply"] == true;
    let mut out =
        json!({"to":text(&b["to"]),"text":text(&b["text"]),"no_reply":b["no_reply"]==true});
    let raw = text(&b["reply_to"]);
    let mut extra = json!({});
    copy(&mut extra, b, &["before", "thread", "lane"]);
    if num(&b["hop"]) != 0 {
        extra["hop"] = json!(num(&b["hop"]))
    }
    if yes(&b["owner"]) {
        extra["owner"] = json!(cut(&text(&b["owner"]), 48))
    }
    if b["urgency"] == "silent" {
        extra["urgency"] = json!("silent")
    }
    let conversation = &b["refs"]["conversation"];
    let mut decision = false;
    if digits(&raw) {
        let n = number(&b["reply_to"]);
        out["replyTo"] = if n <= 9007199254740991. {
            json!(n as i64)
        } else {
            json!(n)
        };
        if n > 0. && conversation.is_string() {
            extra["mail_conversation"] = conversation.clone();
            decision =
                n <= 9007199254740991. && has(conversation) && !s(&b["because"]).trim().is_empty()
        }
    }
    if !s(&b["turn_id"]).is_empty() {
        extra["turn_id"] = json!(cut(s(&b["turn_id"]), 120))
    }
    let call = text(&b["call"]);
    if digits(&call) && call.len() <= 18 {
        extra["call"] = json!(call)
    } else if quote && !decision {
        extra["quote"] = json!(raw.trim())
    }
    out["extra"] = extra;
    if let Some(l) = line(&b["line"]) {
        let mut f = json!({"line":l});
        copy(&mut f, b, &["if_no_newer_from"]);
        for k in [
            "title",
            "ask",
            "because",
            "deadline",
            "ref",
            "idempotency_key",
        ] {
            if !s(&b[k]).is_empty() {
                f[k] = b[k].clone()
            }
        }
        touches(b, &mut f);
        out["send"] = f
    }
    out
}
pub fn fields(a: &V) -> Result<V, String> {
    let l = if !has(&a["line"]) {
        "mail"
    } else {
        line(&a["line"]).ok_or("先填 line：這件事要不要某一隻動手、回答或決定？等一小時會不會壞？不需要誰動＝feed；要某一隻動、等得起＝mail；現在就要動＝call")?
    };
    key_check(a, l == "mail")?;
    if l == "feed" && !a["if_no_newer_from"].is_null() {
        return Err("if_no_newer_from 只適用於 call 和 mail。".into());
    }
    let to = text(&a["to"]).trim().to_lowercase();
    let body = text(&a["text"]);
    let body = body.trim();
    let mut f = json!({"line":l,"text":body,"to":to});
    copy(&mut f, a, &["if_no_newer_from"]);
    let keys: &[&str] = match l {
        "feed" => {
            if !has(&a["title"]) || body.is_empty() {
                return Err("line=feed 要填 title 和 text。".into());
            }
            f["to"] = json!("");
            touches(a, &mut f);
            &["title", "ref"]
        }
        "mail" => {
            if !has(&a["ask"]) {
                return Err("信要填 ask：要它做什麼、回答什麼、或決定什麼。填不出來，這一則是動態（line=feed）".into());
            }
            if to.is_empty() || !has(&a["title"]) || body.is_empty() {
                return Err("line=mail 要填 to、title、ask、text。".into());
            }
            &["idempotency_key", "title", "ask", "deadline"]
        }
        _ => {
            if !has(&a["because"]) && !has(&a["reply_to"]) {
                return Err("呼叫要填 because：晚一小時什麼會壞，或誰正在等。填不出來，這一則是信（line=mail）".into());
            }
            if to.is_empty() || body.is_empty() {
                return Err("line=call 要填 to、because、text。".into());
            }
            &["because"]
        }
    };
    for k in keys {
        if has(&a[*k]) {
            f[*k] = json!(text(&a[*k]).trim())
        }
    }
    Ok(f)
}
pub fn call_ref(e: &V) -> V {
    let id = text(&e["call_id"]);
    if e["source"] != "mesh"
        || ["synthetic", "wake", "reply_to_id", "answers_call"]
            .iter()
            .any(|k| yes(&e[*k]))
        || e["urgency"] == "silent"
        || !matches!(
            s(&e["item_kind"]),
            "peer_call" | "scheduled" | "alert" | "board"
        )
        || !digits(&id)
        || id.len() > 18
    {
        return V::Null;
    }
    json!({"kind":e["item_kind"],"id":id})
}
pub fn description(calls: &[V]) -> String {
    if calls.is_empty() {
        return "沒有 Call".into();
    }
    calls
        .iter()
        .map(|c| {
            let mut words = vec![];
            if yes(&c["run"]) {
                words.push(format!("run {}", text(&c["run"])))
            }
            if yes(&c["call"]) {
                words.push(format!("Call {}", text(&c["call"])))
            }
            if words.is_empty() {
                format!("排程 Item {}", text(&c["item"]))
            } else {
                words.join(" / ")
            }
        })
        .collect::<Vec<_>>()
        .join("、")
}
pub fn message_arg(id: &str) -> String {
    let n = id.strip_prefix("mesh-").unwrap_or(id);
    if !n.starts_with('0') && digits(n) && n.parse::<u64>().is_ok_and(|n| n <= 9007199254740991) {
        n.into()
    } else {
        json!(id).to_string()
    }
}
pub fn preview(x: &str, id: &V, line: &str) -> String {
    let mut out = cut(x, 200).to_owned();
    if units(x) > 200 && matches!(line, "call" | "mail") {
        if let Some(m) = re(r"(?i)^(?:(?:mesh[ -]|mail-|#|btcc_msg_id[\s:=]+))?([1-9]\d{0,17})$")
            .first(text(id).trim())
        {
            let id = if line == "mail" {
                format!("mail-{}", m.get(1))
            } else {
                m.get(1).into()
            };
            out += &format!("…（全文：message({})）", message_arg(&id))
        }
    }
    out
}
impl Agent {
    pub fn call_answered(&self, to: &str, reply: &V) -> V {
        let peer = to.trim().to_lowercase();
        if peer.is_empty() {
            return V::Null;
        }
        for part in text(reply)
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .take(8)
        {
            let n = digits(part) && part.len() <= 18;
            let id = if n {
                json!(format!("mesh-{part}"))
            } else if re("^m-[0-9a-z]+-[0-9a-z]+$").test(part) {
                self.local("msg", json!(part))["event"].clone()
            } else {
                json!(part)
            };
            let mut e = self.event(&id);
            if n && e.is_null() {
                e = self.local("event.lastBtccCall", json!([part, peer]))
            }
            if yes(&e["call"]["id"]) && s(&e["from"]).trim().to_lowercase() == peer {
                return json!({"kind":e["call"]["kind"],"id":text(&e["call"]["id"])});
            }
        }
        V::Null
    }
    pub fn hop_warning(&self, hop: i64, id: &V) -> String {
        if hop != self.conf.lanes_hop_limit.unwrap_or(6) - 1 {
            return String::new();
        }
        let reference = if re(r"^(?:mesh-)?[1-9]\d{0,17}$").test(&text(id)) {
            message_arg(&text(id))
        } else {
            "id".into()
        };
        format!("〔對話線提醒｜下一則是這條線的最後一則。要繼續請另開新線（不帶 thread 或 reply_to），用 message({reference}) 引用前文。〕")
    }
    pub(super) async fn mesh(&self, b: V) -> V {
        if self.conf.inbox_port.is_none() {
            return V::Null;
        }
        self.inbox_send(&b).await
    }
}
impl Run<'_> {
    pub fn held_reply(&self, a: &V, calls: &[V]) -> Result<V, String> {
        let peer = text(&a["to"]).trim().to_lowercase();
        let q = text(&a["reply_to"]);
        let q = q.trim();
        let msg = self.local("msg", json!(q));
        let mut found = vec![];
        for c in calls {
            if yes(&c["scheduled"]) || !yes(&c["call"]) {
                continue;
            }
            let Some(e) = self.bound.iter().find(|e| {
                (!q.is_empty() || !yes(&e["no_reply"]))
                    && s(&e["from"]).to_lowercase() == peer
                    && list(&e["onsen_items"])
                        .iter()
                        .any(|r| r["kind"] == "call" && r["onsen_item_id"] == c["item"])
            }) else {
                continue;
            };
            if !q.is_empty()
                && c["call"] != q
                && e["id"] != q
                && e["btcc_msg_id"] != q.strip_prefix("mesh-").unwrap_or(q)
                && msg["event"] != e["id"]
            {
                continue;
            }
            found.push(json!({"call":c["call"],"reply_to":if yes(&e["btcc_msg_id"]){&e["btcc_msg_id"]}else{&e["id"]}}));
        }
        if found.iter().any(|m| m["call"] == q) {
            found.retain(|m| m["call"] == q)
        }
        match found.len() {
            1 => return Ok(found.pop().unwrap()),
            2.. => {
                return Err(format!(
                    "請寫明你要回覆的同行 Call；你手上的是 {}",
                    description(calls)
                ))
            }
            _ => {}
        }
        if q.is_empty() {
            return Ok(V::Null);
        }
        let e = self.event(or(&msg["event"], &json!(q)));
        if s(&e["from"]).to_lowercase() == peer && yes(&e["btcc_msg_id"]) {
            return Ok(json!({"reply_to":e["btcc_msg_id"]}));
        }
        if quote(&json!(q)) {
            return Ok(json!({"reply_to":q}));
        }
        Err("reply_to 要填原訊息的編號、事件 ID 或投遞 ID。".into())
    }
    fn answer_mail(&self, a: &mut V) {
        let e = self.primary();
        let to = text(&a["to"]).trim().to_lowercase();
        if !to.is_empty()
            && e["source"] == "mesh"
            && (e["line"].is_null() || e["line"] == "call")
            && !["no_reply", "wake", "synthetic"]
                .iter()
                .any(|k| yes(&e[*k]))
            && (!yes(&e["item_kind"]) || e["item_kind"] == "peer_call")
            && s(&e["from"]).trim().to_lowercase() == to
        {
            let call = yes(&self.event(&e["id"])["call"]["id"]);
            if has(&e["btcc_msg_id"]) && !(yes(&e["local_msg_id"]) && call) {
                a["reply_to"] = json!(text(&e["btcc_msg_id"]));
                return;
            }
            if call {
                a["reply_to"] = e["id"].clone();
                return;
            }
        }
        if let Some(m) = a.as_object_mut() {
            m.remove("reply_to");
        }
    }
    pub(super) fn hop(&self, th: &V, no_reply: bool) -> Result<(i64, bool), String> {
        let n = num(&th["hops"]);
        let limit = self.conf.lanes_hop_limit.unwrap_or(6);
        let tid = text(&self.lane["thread"]);
        if no_reply && (yes(&th["stopped"]) || n + 1 > limit) {
            return Ok((n, false));
        }
        if yes(&th["stopped"]) {
            return Err(format!(
                "blocked: thread {tid} was stopped ({}). Escalate instead.",
                text(&th["stopped"])
            ));
        }
        if n + 1 <= limit {
            return Ok((n + 1, true));
        }
        self.local("stopThread",json!([self.primary(),th,{"why":"hop","note":format!("hop {} > limit {limit}",n+1)},self.lane["id"]]));
        Err(format!("blocked: hop limit {limit} reached in thread {tid}: the router stopped the conversation (it told {{to}} so, no_reply) and handed this event to the main. Do not retry."))
    }
    pub(super) fn advance(&self, th: &mut V, n: i64, r: &V) {
        if th.is_object() && r["delivered"] == true && n > num(&th["hops"]) {
            th["hops"] = json!(n);
            self.local("thread.advance", json!([th["id"], n]));
            self.save()
        }
    }
    pub(super) async fn disclosure(&self, to: &str, body: &str, feed: bool) -> Option<String> {
        self.gate("peerDisclosureCheck","reply_agent",json!({"to":to,"text":body,"thread":self.lane["thread"],"event":self.id(),"once":format!("{}:reply_agent:{}",text(&self.tok["runId"]),if feed{"feed"}else{to}),"answersRequest":true,"lane":true})).await
    }
    pub async fn reply_agent(&mut self, input: &V) -> Answer {
        let mut a = input.clone();
        let matched = if !yes(&a["line"]) || a["line"] == "call" {
            self.held_reply(
                &a,
                list(&self.local(
                    "claims.callsInTurn",
                    json!([self.lane["id"], self.tok["runId"]]),
                )),
            )?
        } else {
            V::Null
        };
        if !matched.is_null() {
            a["line"] = json!("call");
            a["reply_to"] = matched["reply_to"].clone()
        } else if a["line"] == "mail" {
            self.answer_mail(&mut a)
        }
        let blocked = |why: String| {
            self.ledger("action",format!("reply_agent → {}（被擋，沒送出）：{}",text(or(&a["to"],&json!("?"))),cut(&why,200)),json!({"delivered":false,"blocked":true,"line":if text(&a["line"]).is_empty(){V::Null}else{json!(text(&a["line"]))}}));
            why
        };
        let f = match fields(&a) {
            Ok(f) => f,
            Err(e) => {
                return Ok(blocked(format!(
                    "reply_agent refused - nothing was sent: {e}"
                )))
            }
        };
        let (to, x, l) = (s(&f["to"]), s(&f["text"]), s(&f["line"]));
        let target = format!("to:{to}");
        for (op, args) in [
            ("heldRefusal", json!([target])),
            ("mainSameMatterGate", a.clone()),
            ("ownerClaimWarning", json!([x, target])),
        ] {
            if let Some(back) = self.gate(op, "reply_agent", args).await {
                return Ok(blocked(back));
            }
        }
        let owner = self.event(self.id())["owner"].clone();
        let mut b = mix(f.clone(), json!({"lane":self.lane["id"],"owner":owner}));
        if l == "feed" {
            let title = s(&f["title"]);
            if let Some(e) = self
                .disclosure("the feed wall", &format!("{title}\n{x}"), true)
                .await
            {
                return Err(blocked(e));
            }
            let r = self.mesh(b).await;
            self.ledger(
                "action",
                format!("reply_agent(feed)「{title}」：{}", cut(x, 200)),
                json!({"line":"feed","delivered":r["delivered"]==true}),
            );
            return Ok(r["text"]
                .as_str()
                .unwrap_or("feed post failed: the agent-inbox daemon did not answer")
                .into());
        }
        let call = l == "call";
        let no = if call {
            !text(&a["reply_to"]).is_empty()
        } else {
            a["no_reply"] == true
        };
        let mut th = self.local("thread", self.lane["thread"].clone());
        let (hop, count) = if call {
            match self.hop(&th, no) {
                Ok(h) => h,
                Err(e) => return Ok(blocked(e.replace("{to}", to))),
            }
        } else {
            (0, false)
        };
        let reserve = matched.is_null() || yes(&matched["call"]);
        let v = if reserve {
            self.local("events.request",json!([self.id(),"reply_agent",{"kind":"peer","level":"answer","to":to},null,{"answered":cut(x,200)}]))
        } else {
            V::Null
        };
        if reserve && v["ok"] != true {
            return Ok(blocked(
                v["why"]
                    .as_str()
                    .unwrap_or("send failed: inbox daemon unreachable")
                    .into(),
            ));
        }
        if let Some(e) = self.disclosure(to, x, false).await {
            self.result(
                self.id(),
                &v["ob"]["id"],
                false,
                json!({"why":"refused by the disclosure check"}),
            );
            return Err(blocked(e));
        }
        if th.is_object() && call {
            th["last"] = json!(self.stamp());
            if count {
                th["ask_cls"] = self.tok["cls"].clone()
            }
            if !yes(&th["peer"]) {
                th["peer"] = json!(to)
            }
            self.local("thread.patch", th.clone());
        }
        self.save();
        b["no_reply"] = json!(no);
        b["turn_id"] = self.tok["runId"].clone();
        copy(&mut b, &a, &["reply_to"]);
        if !a["if_no_newer_from"].is_null() {
            b["before"] = self.cutoff(&a)
        }
        if call {
            b["thread"] = self.lane["thread"].clone();
            b["hop"] = json!(hop)
        }
        let answered = if !call && yes(&a["reply_to"]) {
            self.event(self.id())["call"]["id"].clone()
        } else {
            matched["call"].clone()
        };
        if yes(&answered) {
            b["call"] = answered
        } else if !matched.is_null() {
            b["quote"] = matched["reply_to"].clone()
        }
        let r = self.mesh(b).await;
        if call {
            self.advance(&mut th, hop, &r)
        }
        let ok = r["delivered"] == true;
        let id = &r["msgId"];
        if call && (!id.is_null() || yes(&r["callId"]) && !no) {
            self.local("rememberOutbound",json!([id,if no{&V::Null}else{&r["callId"]},{"owner":self.lane["id"],"thread":self.lane["thread"],"cls":self.tok["cls"],"peer":to,"awaiting":ok&&!no}]));
            self.save();
        } else if !call && !id.is_null() {
            let mid = text(id);
            let mid = mid.strip_prefix("mail-").unwrap_or(&mid);
            let mut t = self.local("threadByKey", json!(["mail", mid]));
            if a["reply_to"].is_null() && digits(mid) && t.is_null() {
                t=self.local("thread.create",json!({"owner":self.lane["id"],"key":["mail",mid],"state":"open","title":f["title"],"kind":"peer_mail"}));
                self.save()
            }
            self.local("rememberOutbound",json!([format!("mail-{mid}"),null,{"owner":self.lane["id"],"thread":t["id"],"peer":to,"awaiting":ok&&!no&&a["reply_to"].is_null()}]));
            self.save();
        }
        if reserve {
            self.result(self.id(),&v["ob"]["id"],ok,json!({"ref":id,"why":if r.is_null(){"the inbox daemon did not answer"}else{"not delivered to the peer's inbox"}}))
        }
        let suffix = if call {
            format!("（hop {hop}{}）", if ok { "" } else { "，沒送出" })
        } else if ok {
            String::new()
        } else {
            "（沒送出）".into()
        };
        self.ledger(
            "action",
            format!("reply_agent({l}) → {to}{suffix}：{}", preview(x, id, l)),
            json!({"btcc_msg_id":id,"delivered":ok,"line":l}),
        );
        let d = &self.tok["decision"];
        let reply = or(&a["reply_to"], &input["reply_to"]);
        if ok
            && d["item"] == "card"
            && s(&d["from"]).to_lowercase() == to
            && (!yes(reply) || text(reply) == text(&d["mail_id"]))
        {
            self.local(
                "meetMailAnswer",
                json!([
                    d["mail_id"],
                    to,
                    "reply_agent",
                    text(or(id, &d["mail_id"])),
                    false
                ]),
            );
        }
        if ok {
            self.promise(&f["to"], &f["text"], self.id(), id, true)
        }
        let mut out = r["text"]
            .as_str()
            .unwrap_or("send failed: inbox daemon unreachable")
            .to_owned();
        if ok && count {
            let w = self.hop_warning(hop, id);
            if !w.is_empty() {
                out += &format!("\n{w}")
            }
        }
        if !ok && f["if_no_newer_from"].is_null() {
            out += &format!(
                ". The answer to {to} is still owed: send it again when it can go through."
            )
        }
        Ok(out)
    }
}
