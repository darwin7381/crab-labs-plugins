//! A19. A countdown is an owed message. Interruptions do not cancel it.
use super::{
    attention::*,
    main_queue::Duty,
    pattern::{all, has, replace},
    replies::with_state,
    state::{switched, State},
    *,
};
use std::time::Duration;
const MAX: i64 = 15 * MINUTE;
const BAD:&str="countdown refused: use positive whole minutes or until=HH:MM (Taipei), capped at 15 minutes, and a public waiting_for (1..80 characters). Use minutes=0 to end early.";
fn tool() -> V {
    json!({"name":"countdown","description":"[lanes · main only] Set minutes or until (HH:MM Taipei) and a public waiting_for label, then end this turn. Longer waits are capped at 15 minutes. People, 【特急】, every Call, call/page alerts, halts and now handoffs reach you immediately. Other work arrives with one wake. minutes=0 ends the wait early.",
        "inputSchema":{"type":"object","properties":{
            "minutes":{"type":"integer","minimum":0,"description":"Capped at 15 minutes. Use 0 to end early."},
            "until":{"type":"string","pattern":"^([01][0-9]|2[0-3]):[0-5][0-9]$"},
            "waiting_for":{"type":"string","maxLength":80,"description":"Public reason shown in the status pin and watch"}
        },"additionalProperties":false}})
}
fn entropy(run: &str) -> f64 {
    let mut counts = [0; 128];
    for b in run.bytes() {
        counts[b as usize] += 1
    }
    counts
        .iter()
        .filter(|&&n| n > 0)
        .map(|n| {
            let p = *n as f64 / run.len() as f64;
            -p * p.log2()
        })
        .sum()
}
fn tokenish(run: &str) -> bool {
    if run.trim_matches('/').contains('/') && run.matches('/').count() >= 2 {
        return false;
    }
    if run.matches('-').count() >= 4 && entropy(run) < 4.3 {
        return false;
    }
    if run.len() >= 40
        && run
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    {
        return true;
    }
    let classes = [
        run.bytes().any(|b| b.is_ascii_lowercase()),
        run.bytes().any(|b| b.is_ascii_uppercase()),
        run.bytes().any(|b| b.is_ascii_digit()),
    ];
    classes.iter().filter(|&&b| b).count() >= 2 && entropy(run) >= 4.3
}
pub fn redact(text: &str) -> String {
    let mut out = text.to_owned();
    for re in [
        r"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{8,}",
        r"\bapikey_[A-Za-z0-9_-]{6,}",
        r"\bsk-[A-Za-z0-9_-]{10,}",
        r"\b(?:ghp|gho|ghs|ghu|github_pat|xox[abpr]|glpat|AKIA)[A-Za-z0-9_-]{10,}",
        r"\b\d{8,10}:[A-Za-z0-9_-]{30,}\b",
    ] {
        out = replace(re, &out, "(hidden)");
    }
    for (i, re) in [
        r#"(?i)\b(token|secret|password|passwd|api[_-]?key)(\s*[=:]\s*)['"]?[^\s'"]{8,}"#,
        r"[A-Za-z0-9_\-+/=]{32,}",
        r"\b([A-Za-z0-9._%+-]{1,64})@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b",
    ]
    .iter()
    .enumerate()
    {
        let mut next = String::new();
        let mut last = 0;
        for hit in all(re, &out) {
            next += &out[last..hit.start];
            match i {
                0 => next += &format!("{}{}(hidden)", hit.g(1), hit.g(2)),
                1 => {
                    next += if tokenish(hit.g(0)) {
                        "(hidden)"
                    } else {
                        hit.g(0)
                    }
                }
                _ => next += &format!("{}***@{}", clip(hit.g(1), 2), hit.g(2)),
            }
            last = hit.end
        }
        next += &out[last..];
        out = next;
    }
    out
}
pub fn parse(args: &V, start: i64) -> Option<V> {
    if args.get("minutes").is_some() == args.get("until").is_some() {
        return None;
    }
    if args["minutes"].as_f64() == Some(0.) {
        return Some(json!("end"));
    }
    let label = label(&args["waiting_for"]);
    if label.is_empty() || label.chars().count() > 80 {
        return None;
    }
    let until = s(&args["until"]);
    let day = 1440 * MINUTE;
    let at = if let Some(min) = args["minutes"]
        .as_f64()
        .filter(|m| m.fract() == 0. && *m > 0.)
    {
        start + min.min(15.) as i64 * MINUTE
    } else if has(r"^([01]\d|2[0-3]):[0-5]\d\z", until) {
        let midnight = start - (start + 8 * HOUR) % day;
        let at = midnight
            + (until[..2].parse::<i64>().ok()? * 60 + until[3..].parse::<i64>().ok()?) * MINUTE;
        if at <= start {
            at + day
        } else {
            at
        }
    } else {
        return None;
    };
    (at > start)
        .then(|| json!({"start":start,"until":at.min(start+MAX),"waiting_for":redact(&label)}))
}
pub fn line(c: &V) -> String {
    let time = (number(&c["until"]) + 8 * HOUR).rem_euclid(24 * HOUR);
    format!(
        "倒數中・到 {:02}:{:02}・在等：{}（最長 15 分鐘）",
        time / HOUR,
        time / MINUTE % 60,
        s(&c["waiting_for"])
    )
}
pub fn job(c: &V, member: &str) -> V {
    let started = iso(number(&c["start"]));
    json!({"kind":"job","id":format!("countdown-{}",number(&c["until"])),"for":member,"state":"running","started_at":started,"last_activity_at":started,"description":line(c)})
}
pub fn is_job(r: &V) -> bool {
    r["kind"] == "job"
        && has(r"^countdown-\d+\z", s(&r["id"]))
        && s(&r["description"]).starts_with("倒數中・")
}
pub fn limit(r: &V, event: &V) -> i64 {
    let mut deadline = r["attention"]["deadline"].as_i64().unwrap_or(i64::MAX);
    let by = coalesce(&[&event["mail_read_by"], &event["body_deadline"]["at"]]);
    for d in std::iter::once(by).chain(
        list(&r["onsen_items"])
            .iter()
            .filter(|a| a["kind"] == "mail")
            .map(|a| &a["deadline"]),
    ) {
        if let Some(at) = timing::date(s(d)) {
            deadline = deadline.min(at)
        }
    }
    wait_limit(&r["attention"])
        .min(deadline.saturating_sub(HOUR))
        .min(r["wake_at"].as_i64().unwrap_or(i64::MAX))
}
pub fn interrupts(r: &V, event: &V, private: &str, now: i64) -> bool {
    let meta = &r["notif"]["params"]["meta"];
    let refs = list(&r["onsen_items"]);
    let program = |v: &V| matches!(s(v), "agent" | "system");
    let program = program(&meta["from_kind"])
        || refs
            .iter()
            .any(|a| a["kind"] == "message" && program(&a["from_kind"]));
    let kinds: Vec<_> = [
        &r["kind"],
        &event["item_kind"],
        &meta["kind"],
        &event["class"],
        &event["call"]["kind"],
    ]
    .into_iter()
    .chain(refs.iter().map(|a| &a["kind"]))
    .map(s)
    .collect();
    let source = s(&r["source_kind"]);
    if person(s(&event["from_kind"]))
        || person(s(&meta["from_kind"]))
        || person(s(&r["queue_sender"]["from_kind"]))
        || refs
            .iter()
            .any(|a| mesh::person(a) || person(s(&a["from_kind"])))
        || kinds
            .iter()
            .copied()
            .chain([source])
            .any(|k| person_or_halt(k) && !(program && k.starts_with("joey")))
    {
        return true;
    }
    if yes(&event["express"])
        || [
            s(&r["notif"]["params"]["content"]),
            s(&event["text"]),
            private,
        ]
        .iter()
        .any(|t| t.contains("【特急】"))
    {
        return true;
    }
    if now >= limit(r, event) || kinds.contains(&"call") || event["call"]["kind"] == "peer_call" {
        return true;
    }
    if yes(&r["attention"]) {
        return r["attention"]["interruptCountdown"]
            .as_bool()
            .unwrap_or(r["attention"]["urgency"] == "now");
    }
    let line = s(coalesce(&[&event["line"], &meta["line"], &meta["tier"]]));
    if matches!(line, "mail" | "feed")
        || kinds
            .iter()
            .any(|&k| matches!(k, "mail" | "peer_mail" | "feed"))
    {
        return false;
    }
    if yes(&r["interruptCountdown"]) || kinds.iter().any(|k| alert(k)) || source == "alert" {
        return true;
    }
    if kinds.contains(&"board") || source == "board" {
        return false;
    }
    if matches!(line, "call" | "page") || kinds.iter().any(|k| call(k)) {
        return true;
    }
    !yes(&event["no_reply"])
        && meta["no_reply"] != "true"
        && !yes(&event["item_kind"])
        && refs.is_empty()
        && !program
        && call(source)
}

impl State {
    fn countdown_enabled(&self) -> bool {
        !self.agent.is_empty()
            && switched(
                self.conf.lanes_countdown.as_deref().unwrap_or("nestor"),
                &self.agent,
            )
    }
    pub fn countdown(&self, now: i64) -> Option<&V> {
        let row = self.journal.active("msg", self.delivery.alarm.as_ref()?)?;
        (row["state"] == "queued" && number(&row["countdown"]["until"]) > now)
            .then_some(&row["countdown"])
    }
    pub(super) fn event_of(&self, r: &V) -> &V {
        self.journal
            .active("event", s(&r["event"]))
            .unwrap_or(&V::Null)
    }
    pub fn held_for_countdown(&self, r: &V, now: i64) -> bool {
        if self.countdown(now).is_none() {
            return false;
        }
        if self.delivery.alarm.as_deref() == r["id"].as_str() {
            return true;
        }
        let text = self
            .delivery
            .hooks
            .as_ref()
            .and_then(|m| m.private_text(s(&r["event"])))
            .unwrap_or_default();
        !interrupts(r, self.event_of(r), &text, now)
    }
    fn disarm(&mut self) {
        if let Some(t) = self.delivery.timer.take() {
            t.abort()
        }
        self.delivery.arm += 1;
    }
    pub fn arm_countdown(&mut self, now: i64) -> Res<()> {
        if self.stopping {
            return Ok(());
        }
        self.disarm();
        let Some(id) = self.delivery.alarm.clone() else {
            return Ok(());
        };
        let Some(row) = self
            .journal
            .active("msg", &id)
            .filter(|r| r["state"] == "queued")
        else {
            return Ok(());
        };
        let mut c = row["countdown"].clone();
        let cap = number(&c["start"]) + MAX;
        if number(&c["until"]) > cap {
            c["until"] = json!(cap);
            self.journal
                .write(now, "msg", &id, "queued", json!({"countdown":c}), &[])?;
        }
        self.delivery.timer_at = number(&c["until"]);
        if self.delivery.timer_at <= now {
            return Ok(());
        }
        for r in self.journal.pending("msg") {
            if r["state"] == "queued" && r["id"] != id && self.owed(&r) {
                let t = limit(&r, self.event_of(&r));
                if t > now && t < self.delivery.timer_at {
                    self.delivery.timer_at = t
                }
            }
        }
        let (slot, owner, arm) = (
            self.delivery.slot.clone(),
            self.instance.clone(),
            self.delivery.arm,
        );
        if slot.strong_count() == 0 {
            return Ok(());
        }
        let delay = Duration::from_millis((self.delivery.timer_at - crate::now_ms()).max(0) as u64);
        self.delivery.timer = Some(
            tokio::runtime::Handle::try_current()?
                .spawn(async move {
                    tokio::time::sleep(delay).await;
                    let Some(slot) = slot.upgrade() else { return };
                    let _ = tokio::task::spawn_blocking(move || {
                        with_state(&slot, |st| {
                            if st.instance == owner && st.delivery.arm == arm {
                                st.delivery.timer.take();
                                st.arm_countdown(crate::now_ms())?;
                                st.main_hooks()?.pump(Some("own"));
                            }
                            Ok(())
                        })
                    })
                    .await;
                })
                .abort_handle(),
        );
        Ok(())
    }
    pub fn end_countdown(&mut self, now: i64) -> Res<bool> {
        let Some(mut c) = self.countdown(now).cloned() else {
            return Ok(false);
        };
        self.disarm();
        let id = self.delivery.alarm.as_ref().unwrap();
        let mut notif = self.journal.active("msg", id).unwrap()["notif"].clone();
        notif["params"]["content"] = json!(format!("倒數提前結束：在等 {}", s(&c["waiting_for"])));
        c["until"] = json!(now);
        self.journal.write(
            now,
            "msg",
            id,
            "queued",
            json!({"countdown":c,"notif":notif}),
            &[],
        )?;
        self.main_hooks()?.pump(Some("own"));
        Ok(true)
    }
    pub fn countdown_call(&mut self, args: &V, sid: &str, now: i64) -> Res<String> {
        let main = self.main_hooks()?;
        let pid = self
            .main
            .as_ref()
            .map(|g| number(&g["pid"]))
            .unwrap_or_default();
        if sid.is_empty() || pid == 0 || !main.is_main(sid, pid) {
            return Ok(format!("refused: countdown is only available to {}'s registered main session (you are not it).",self.agent));
        }
        if !self.countdown_enabled() {
            return Ok("countdown refused: disabled for this member".into());
        }
        let Some(c) = parse(args, now) else {
            return Ok(BAD.into());
        };
        if c == "end" {
            return Ok(if self.end_countdown(now)? {
                "倒數提前結束，等候中的訊息一起交給你。"
            } else {
                "目前沒有倒數。"
            }
            .into());
        }
        if self.countdown(now).is_some() {
            return Ok("countdown refused: already waiting. Use minutes=0 to end early.".into());
        }
        let id = format!("countdown-{}", crate::onsen::hex(3));
        let content = format!("倒數到了：在等 {}", s(&c["waiting_for"]));
        let notif = json!({"method":"notifications/claude/channel","params":{"content":content,"meta":{"chat_id":"lanes","user":"lanes","user_id":"lanes","via":"lanes","kind":"countdown","no_reply":"true"}}});
        main.open(&mut self.journal,&id,json!({"class":"followup","owner":"main","from":"lanes","text":line(&c),"obligations":[{"kind":"main","level":"handed","owner":"main","handoff":id}]}),now)?;
        let item = self.enqueue(
            "carry",
            &notif,
            &json!({"via":"tg","event":id,"fields":{"countdown":c}}),
            now,
        )?;
        main.set(
            &mut self.journal,
            &id,
            Duty::Main,
            json!({"item":item}),
            now,
        )?;
        Ok(format!("{}。現在結束這一輪，不要在前景等待。到時會叫醒你，期間請照常處理人的訊息、【特急】、所有 Call、call/page 級警報、停機與 now 交接，倒數會繼續。",line(&c)))
    }
}
pub fn offer(seat: &crate::http::Seat, tools: &mut Vec<V>) {
    if with_state(&seat.lr1, |st| {
        Ok(st.delivery.hooks.is_some() && st.countdown_enabled())
    })
    .unwrap_or(false)
    {
        tools.push(tool())
    }
}
pub async fn handle(slot: audit::Slot, sid: Option<String>, args: V, id: V) -> Option<V> {
    let text = tokio::task::spawn_blocking(move || {
        with_state(&slot, |st| {
            st.countdown_call(&args, &sid.unwrap_or_default(), crate::now_ms())
        })
    })
    .await
    .ok()?
    .ok()?;
    Some(json!({"jsonrpc":"2.0","id":id,"result":{"content":[{"type":"text","text":text}]}}))
}
