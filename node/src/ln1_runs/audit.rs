//! A10. The ledger is an audit trail. Only the event projection feeds summaries.
use super::*;
use state::State;
use std::sync::Arc;

pub fn clip(text: &str, n: usize) -> String {
    let t = clean(text);
    if units(&t) > n {
        cut(&t, n.saturating_sub(1)) + "…"
    } else {
        t
    }
}
pub fn message_arg(id: &str) -> String {
    let n = id.strip_prefix("mesh-").unwrap_or(id);
    if !n.starts_with('0')
        && n.len() <= 18
        && n.bytes().all(|b| b.is_ascii_digit())
        && n.parse::<u64>().is_ok_and(|n| n <= 9007199254740991)
    {
        n.to_string()
    } else {
        json!(id).to_string()
    }
}
fn full(id: &str) -> String {
    format!("…（全文：message({})）", message_arg(id))
}
pub fn peer_preview(text: &str, main: bool, id: &Value, line: &str) -> String {
    let n = if main { 300 } else { 200 };
    let mut head = cut(text, n);
    if units(text) > n {
        if let Some((id, _)) = catalog::peer_reference(id) {
            match line {
                "call" => head += &full(&id),
                "mail" => head += &full(&format!("mail-{id}")),
                _ => {}
            }
        }
    }
    head
}
pub fn clause(text: &str, n: usize, event: Option<&str>) -> String {
    let t = clean(text);
    if units(&t) <= n {
        return t;
    }
    let head = cut(&t, n);
    let end = ["。", "；", ";", "！", "？", ". "]
        .iter()
        .filter_map(|&p| head.rfind(p))
        .max();
    let mut out = if let Some(i) = end.filter(|&i| units(&head[..i]) * 3 >= n) {
        head[..i + head[i..].chars().next().unwrap().len_utf8()].to_string()
    } else {
        cut(&head, n.saturating_sub(1))
    };
    if let Some(e) = event.filter(|id| {
        id.strip_prefix("mesh-")
            .or_else(|| id.strip_prefix("mail-"))
            .is_some_and(|t| {
                !t.starts_with('0')
                    && (1..=18).contains(&t.len())
                    && t.bytes().all(|b| b.is_ascii_digit())
            })
    }) {
        out += &full(e)
    } else {
        out += "…（其餘見 ledger_query()）"
    }
    out
}
fn sentence_cut(text: &str, n: usize) -> &str {
    let mut end = 0;
    let mut used = 0;
    let mut bytes = 0;
    for (i, c) in text.char_indices() {
        if used + c.len_utf16() > n {
            break;
        }
        used += c.len_utf16();
        bytes = i + c.len_utf8();
        if "。！？；\n".contains(c)
            || (".!?;".contains(c) && text[bytes..].starts_with(char::is_whitespace))
        {
            end = bytes;
        }
    }
    if units(&text[..end]) * 5 >= n * 4 {
        return &text[..end];
    }
    let latin = |c: char| {
        c.is_ascii_alphabetic()
            || c == '_'
            || matches!(c,'\u{c0}'..='\u{24f}'|'\u{300}'..='\u{36f}'|'\u{1e00}'..='\u{1eff}')
    };
    let mut it = text.char_indices().peekable();
    while let Some(&(start, c)) = it.peek() {
        if start >= bytes {
            break;
        }
        let mut token = it.clone();
        token.next_if(|(_, c)| "+-−".contains(*c));
        token.next_if(|(_, c)| "$€¥£₹₩₽¢".contains(*c));
        token.next_if(|(_, c)| ".．".contains(*c));
        if token.peek().is_some_and(|(_, c)| c.is_numeric()) {
            loop {
                while token.next_if(|(_, c)| c.is_numeric()).is_some() {}
                let mut more = token.clone();
                if more.next_if(|(_, c)| ".,，．:/_".contains(*c)).is_none()
                    || !more.peek().is_some_and(|(_, c)| c.is_numeric())
                {
                    break;
                }
                token = more;
            }
            let mut more = token.clone();
            if more.next_if(|(_, c)| "eE".contains(*c)).is_some() {
                more.next_if(|(_, c)| "+-".contains(*c));
                if more.peek().is_some_and(|(_, c)| c.is_numeric()) {
                    while more.next_if(|(_, c)| c.is_numeric()).is_some() {}
                    token = more;
                }
            }
            token.next_if(|(_, c)| "%％".contains(*c));
            it = token;
        } else if latin(c) {
            while it.next_if(|(_, c)| latin(*c)).is_some() {}
        } else {
            it.next();
        }
        if it.peek().map_or(text.len(), |&(i, _)| i) > bytes {
            return &text[..start];
        }
    }
    &text[..bytes]
}
pub fn handoff(what: &str, n: usize, id: &str) -> String {
    let mut omitted = 0;
    let mut text = what;
    if let Some((body, tail)) = what.rsplit_once("〔後面還有 ") {
        if let Some((count, suffix)) = tail.split_once(" 字") {
            if suffix == format!("〕…（全文：message({})）", json!(id))
                || suffix == format!("，全文見 ledger_query(handoff={})〕", json!(id))
            {
                if let Ok(k) = count.parse::<usize>() {
                    omitted = k;
                    text = body;
                }
            }
        }
    }
    if units(text) <= n && omitted == 0 {
        return text.to_string();
    }
    let head = if units(text) <= n {
        text
    } else {
        sentence_cut(text, n)
    };
    format!(
        "{head}〔後面還有 {} 字〕{}",
        omitted + text[head.len()..].chars().count(),
        full(id)
    )
}

/// Zoneinfo offsets are per agent. Changing libc TZ would affect every actor.
fn zone_offset(zone: &str, seconds: i64) -> Option<i64> {
    if !zone.split('/').all(|w| {
        !w.is_empty()
            && w != ".."
            && w.chars()
                .all(|c| c.is_ascii_alphanumeric() || "_+-".contains(c))
    }) {
        return None;
    }
    let b = fs::read(Path::new("/usr/share/zoneinfo").join(zone)).ok()?;
    if b.get(..4)? != b"TZif" {
        return None;
    }
    let read =
        |i: usize| -> Option<i32> { Some(i32::from_be_bytes(b.get(i..i + 4)?.try_into().ok()?)) };
    let n = read(32)? as usize;
    let mut ty = 0;
    for j in 0..n {
        if i64::from(read(44 + j * 4)?) > seconds {
            break;
        }
        ty = usize::from(*b.get(44 + 4 * n + j)?);
    }
    Some(i64::from(read(44 + 5 * n + ty * 6)?))
}
pub fn local(t: &str, zone: &str) -> String {
    let Some(ms) = crate::render::parse_iso(t) else {
        return t.to_string();
    };
    let offset = if zone == "Asia/Taipei" && ms >= 315532800000 {
        28800
    } else {
        zone_offset(zone, ms.div_euclid(1000)).unwrap_or(28800)
    };
    iso(ms + offset * 1000).replace('T', " ")
}
pub fn stamp(t: &str, zone: &str) -> String {
    if crate::render::parse_iso(t).is_none() {
        return t.to_string();
    }
    local(t, zone)[5..16].to_string()
}
fn unrun(o: &Value) -> Option<String> {
    match s(&o["state"]) {
        "dropped" => Some("沒有處理（對話線已關閉）".into()),
        "merged" => Some(format!("併入 {} 一起處理", fallback(&o["into"], "另一件"))),
        _ => None,
    }
}
fn failed(o: &Value) -> String {
    if truth(&o["failed"]) {
        format!("（上次沒送到：{}）", js(&o["failed"]))
    } else {
        String::new()
    }
}
pub fn label(st: &State, id: &str) -> String {
    st.summary(id).map(state::label).unwrap_or_else(|| {
        if id == "router" {
            "分流器".to_owned()
        } else {
            id.to_owned()
        }
    })
}
pub fn joey_words(st: &State, e: &Value, one_line: bool, max: usize) -> String {
    let tg = &e["tg"];
    if !truth(tg) || !truth(&e["text"]) {
        return String::new();
    }
    let t = cut(s(&e["text"]), max);
    let topic = if tg["topic"].is_null() {
        String::new()
    } else {
        let id = js(&tg["topic"]);
        let name = s(&st.data["topic_names"][&id]);
        format!(
            "話題 #{id}{}，",
            if name.is_empty() {
                String::new()
            } else {
                format!("「{name}」")
            }
        )
    };
    format!(
        "〔Joey 原話｜分流器收到的原文，不是車道的轉述〕{topic}message_id {}：「{}」",
        if tg["message_id"].is_null() {
            "-".into()
        } else {
            js(&tg["message_id"])
        },
        if one_line { clean(&t) } else { t }
    )
}
pub fn digest(st: &State, e: &Value, zone: &str) -> String {
    let who = label(st, s(or(&e["lane"], &e["owner"])));
    let at = stamp(s(&e["created"]), zone);
    let from = fallback(&e["from"], "-");
    if truth(&e["stopped_delivery"]) {
        return format!(
            "• {at}｜{who}｜{}｜來自 {from}｜對話線已停止，不用回。全文：message({})",
            clip(s(&e["text"]), 120),
            message_arg(s(&e["stopped_delivery"]))
        );
    }
    let obs = list(&e["obligations"]);
    let mut status = Vec::<String>::new();
    if let Some(o) = obs.iter().find(|o| o["kind"] == "joey") {
        status.push(unrun(o).unwrap_or_else(|| match s(&o["state"]) {
            "handed" => "交給主線回報 Joey".into(),
            "requested" => "正在通知 Joey".into(),
            "open" if truth(&o["rang"]) => "分流器已響鈴，車道還在查".into(),
            "open" => format!("還沒告訴 Joey{}", failed(o)),
            _ if o["level"] == "decision" => "已請 Joey 決定，不要重複通知他".into(),
            _ if o["by"] == "main" => "你已回報 Joey".into(),
            _ => format!(
                "已通知 Joey（{}），不要重複通知他",
                if e["joey_tier"] == "push" {
                    "已響鈴"
                } else {
                    "靜默"
                }
            ),
        }));
    }
    for o in obs.iter().filter(|o| o["kind"] == "peer") {
        let to = s(&o["to"]);
        let by = s(&o["by"]);
        status.push(unrun(o).unwrap_or_else(|| match s(&o["state"]) {
            _ if by == "decision card no_reply" => format!("決定卡寫明不用回 {to}"),
            state if o["owner"] == "main" => format!(
                "主線接手回覆 {to}{}",
                if state == "met" { "：已回" } else { "" }
            ),
            _ if o["level"] == "interim" => format!("分流器已告訴 {to} 由主線決定"),
            "handed" => format!("交給主線回 {to}"),
            "met" => format!(
                "已{}{} {to}{}",
                if by == "main" || by.starts_with("send_to_agent") {
                    "由你"
                } else {
                    ""
                },
                if o["level"] == "message" {
                    "告訴"
                } else {
                    "回"
                },
                if truth(&e["answered"]) && by == "reply_agent" {
                    format!("：「{}」", clip(&js(&e["answered"]), 80))
                } else {
                    String::new()
                }
            ),
            "requested" => format!("正在送給 {to}"),
            "waived" => format!("沒回 {to}（車道結帳時判這件不用回）"),
            _ => format!("還沒回 {to}{}", failed(o)),
        }));
    }
    for o in obs
        .iter()
        .filter(|o| o["kind"] == "receipt" && o["state"] != "waived")
    {
        let id = js(&o["run_id"]);
        status.push(unrun(o).unwrap_or_else(|| match s(&o["state"]) {
            "met" => format!("run {id} 回執已送"),
            "handed" => format!(
                "run {id} 的回執交給主線{}",
                if truth(&o["failed"]) {
                    format!("（排程器沒收下：{}）", clip(&js(&o["failed"]), 100))
                } else {
                    String::new()
                }
            ),
            _ => format!("run {id} 還沒回執{}", failed(o)),
        }));
    }
    if truth(&e["blocked"]) {
        status.push(js(&e["blocked"]))
    }
    for f in list(&e["forms_closed"]) {
        status.push(format!(
            "{}關了你發給 Joey 的表單 {}{}",
            label(st, s(&f["lane"])),
            if f["id"].is_null() {
                js(&f["url"])
            } else {
                format!("#{}", js(&f["id"]))
            },
            if truth(&f["reason"]) {
                format!("（{}）", clause(s(&f["reason"]), 80, None))
            } else {
                String::new()
            }
        ));
    }
    if let Some(o) = obs
        .iter()
        .find(|o| o["kind"] == "main" && o["state"] == "open")
    {
        let id = js(or(&o["handoff"], &o["id"]));
        let what = clean(&handoff(s(&o["what"]), 200, &id));
        status.push(if truth(&o["defer"]) && !truth(&o["woke"]) {
            format!("在你的信箱等決定（〔{id}〕等得起，不會單獨叫醒你）：{what}")
        } else {
            format!("需主線：〔{id}〕{what}")
        });
    }
    if truth(&e["answers"]) {
        status.push(format!(
            "回覆 {} 的提問（對方標了不用回）",
            if e["answers"] == "main" {
                "你".to_owned()
            } else {
                label(st, s(&e["answers"]))
            }
        ))
    }
    if truth(&e["hop_warning"]) {
        status.push(js(&e["hop_warning"]))
    }
    let stop = &e["stop"];
    if truth(stop) {
        let t = fallback(&stop["thread"], "-");
        status.push(if stop["why"] == "already-stopped" {
            format!("對話線 {t} 已關閉，沒有投遞")
        } else {
            format!(
                "對話線 {t} 停止（{}：{}）",
                if stop["why"] == "hop" {
                    "轉手次數到上限"
                } else {
                    "token 預算用完"
                },
                js(&stop["note"])
            )
        });
    }
    if truth(&e["worse"]) {
        status.push(format!(
            "同一個警報又來了{}，數字更糟：{}",
            if truth(&e["repeats"]) {
                format!(" {} 次", e["repeats"])
            } else {
                String::new()
            },
            js(&e["worse"])
        ))
    }
    let f = &e["flood"];
    if truth(f) {
        status.push(format!(
            "流量管制：{} {} 則超過限制只記錄{}",
            js(&f["peer"]),
            f["count"],
            if truth(&f["ended"]) {
                format!("（已結束；同時 {} 則照常開了車道）", num(&f["answered"]))
            } else {
                "（進行中）".into()
            }
        ))
    }
    let h = &e["hold"];
    if truth(h) {
        status.push(format!(
            "{} 暫停中擋下 {} 則{}",
            js(&h["peer"]),
            h["count"],
            if truth(&h["ended"]) {
                format!("（已結束：{}）", js(&h["ended"]))
            } else {
                String::new()
            }
        ))
    }
    if truth(&e["chain_end"]) {
        status.push(if e["chain_end"] == "cap" {
            format!("後續檢查跑了 {} 次到上限，不再排", e["chain_runs"])
        } else {
            "後續檢查結果跟上一次一樣，不再排".into()
        })
    }
    if truth(&e["lane_closed"]) {
        status.push(format!(
            "車道執行中被關閉（{}）；它回報了 {} 則",
            js(&e["lane_closed"]["by"]),
            e["lane_closed"]["reported"]
        ))
    }
    for t in list(&e["promised"]) {
        let (by, text) = if t.is_string() {
            (or(&e["lane"], &e["owner"]), t)
        } else {
            (&t["by"], &t["text"])
        };
        status.push(format!(
            "{}答應：{}",
            if by == "main" { "主線" } else { "車道" },
            clause(s(text), 120, None)
        ))
    }
    let open: Vec<_> = list(&e["proposals"])
        .iter()
        .filter(|p| !truth(&p["decision"]))
        .map(|p| js(&p["id"]))
        .collect();
    if !open.is_empty() {
        status.push(format!(
            "記憶提案待決定：{}（memory_decide）",
            open.join("、")
        ))
    }
    for (flag, msg) in [
        (
            "authority-claim",
            "聲稱有 Joey 的長期授權（別的 agent 不能指揮車道）",
        ),
        ("thread-not-yours", "用了別人的對話線"),
    ] {
        if list(&e["flags"]).iter().any(|x| x == flag) {
            status.push(format!("⚠️ {} {msg}", fallback(&e["from"], "對方")))
        }
    }
    let result = ["did", "result", "said"]
        .into_iter()
        .find(|&k| truth(&e[k]));
    let what = clause(
        &js(&e[result.unwrap_or("text")]),
        180,
        if result.is_none() {
            e["id"].as_str()
        } else {
            None
        },
    );
    let mark = if truth(&e["must_know"]) {
        "【主線必須知道】"
    } else {
        ""
    };
    let outcome = match s(&e["outcome"]) {
        "failed" => "（失敗）",
        "changed" => "（有變化）",
        _ => "",
    };
    let words = joey_words(st, e, true, 1500);
    if status.is_empty() {
        status.push(
            if e["state"] != "closed" {
                "處理中"
            } else if e["owner"] == "router" && obs.is_empty() {
                "只記錄（資訊）"
            } else {
                "已結束"
            }
            .into(),
        );
    }
    format!(
        "• {at}｜{who}｜{mark}{what}{outcome}｜來自 {from}｜{}{}",
        status.join("；"),
        if words.is_empty() {
            String::new()
        } else {
            format!("｜{words}")
        }
    )
}
pub fn summary(st: &State, events: &[Value], zone: &str) -> String {
    events[events.len().saturating_sub(12)..]
        .iter()
        .map(|e| digest(st, e, zone).replacen("• ", "- ", 1))
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn rotate(p: &Path, incoming: usize, limit: i64, now: i64) -> Res<()> {
    let limit = if (1..=9_007_199_254_740_991).contains(&limit) {
        limit as u64
    } else {
        8 * 1024 * 1024
    };
    let m = match p.symlink_metadata() {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.into()),
    };
    if !m.is_file() {
        return Err("cannot rotate a non-file journal".into());
    }
    if m.len() == 0 || m.len() + incoming as u64 <= limit {
        return Ok(());
    }
    let day = iso(now)[..10].replace('-', "");
    let mut to = p.with_extension(format!("{day}.jsonl"));
    let mut part = 0;
    while to.exists() {
        part += 1;
        to = p.with_extension(format!("{part}.{day}.jsonl"));
    }
    fs::rename(p, to)?;
    OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(p)?;
    Ok(())
}
pub fn journal_files(p: &Path) -> Res<Vec<PathBuf>> {
    let dir = p.parent().unwrap_or(Path::new("."));
    let mut found = vec![];
    let prefix = format!("{}.", p.file_stem().unwrap_or_default().to_string_lossy());
    if !dir.exists() {
        return Ok(vec![]);
    }
    for e in fs::read_dir(dir)? {
        let e = e?;
        let filename = e.file_name();
        let name = filename.to_string_lossy();
        let Some(m) = name
            .strip_prefix(&prefix)
            .and_then(|x| x.strip_suffix(".jsonl"))
        else {
            continue;
        };
        let (part, day) = m.split_once('.').unwrap_or(("0", m));
        if day.len() != 8
            || !day.bytes().all(|b| b.is_ascii_digit())
            || !part.bytes().all(|b| b.is_ascii_digit())
        {
            continue;
        }
        if let Ok(n) = part.parse::<u64>() {
            found.push((day.to_string(), n, e.path()))
        }
    }
    found.sort();
    let mut files: Vec<_> = found.into_iter().map(|(_, _, p)| p).collect();
    if p.exists() {
        files.push(p.to_owned())
    }
    Ok(files)
}

pub trait History: Send + Sync {
    fn sync(&self, _name: &str) -> Res<()> {
        Ok(())
    }
    fn last_fresh(&self, _lane: &str) -> Res<i64> {
        Ok(0)
    }
    fn summary_rows(&self, _reference: &str, _tail: usize) -> Res<Vec<Value>> {
        Ok(vec![])
    }
    fn main(&self) -> Option<Value> {
        None
    }
    fn wall(&self, _gen: &Value) -> bool {
        false
    }
    fn offered(&self, _id: &str) -> bool {
        false
    }
    fn messages(&self, _event: &str) -> Vec<Value> {
        vec![]
    }
    fn roster(&self) -> Vec<String> {
        vec![]
    }
    fn alert_senders(&self) -> Vec<String> {
        vec!["alert-dispatcher".into()]
    }
    // The live take-mode observer immediately returns.
    fn observe(&self, _row: &Value, _ctx: Tap<'_>) -> Res<()> {
        Ok(())
    }
}
pub struct NoHistory;
impl History for NoHistory {}
pub struct Tap<'a> {
    pub event: &'a Value,
    pub main: Value,
    pub lane_kind: Value,
    pub alert_senders: Vec<String>,
    pub roster: Box<dyn Fn() -> Vec<String> + 'a>,
    pub did: Box<dyn Fn() -> Option<String> + 'a>,
}

pub struct Audit {
    pub conf: AgentConf,
    pub history: Arc<dyn History>,
}
impl Audit {
    pub fn zone(&self) -> &str {
        self.conf
            .lanes_tz
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or("Asia/Taipei")
    }
    pub fn summary(&self, st: &State, thread: &str) -> Res<String> {
        let rows = self
            .history
            .summary_rows(&format!("summary:{thread}"), 12)?;
        Ok(summary(st, &rows, self.zone()))
    }
    pub fn append(
        &self,
        st: &State,
        name: &str,
        rec: &Value,
        admitted: Option<&str>,
        now: i64,
    ) -> Res<()> {
        if !st.may_persist(admitted)? {
            return Ok(());
        }
        let path = st.dir.join(format!("{name}.jsonl"));
        let result = (|| -> Res<()> {
            let mut row = json!({"ts":iso(now)});
            overlay(&mut row, rec);
            let text = format!("{row}\n");
            rotate(
                &path,
                text.len(),
                self.conf.lanes_journal_max_bytes.unwrap_or_default(),
                now,
            )?;
            OpenOptions::new()
                .append(true)
                .create(true)
                .mode(0o600)
                .custom_flags(libc::O_NOFOLLOW)
                .open(path)?
                .write_all(text.as_bytes())?;
            Ok(())
        })();
        if let Err(e) = result {
            tracing::error!("lanes: append {name}.jsonl failed: {e}");
            return Ok(());
        }
        if !st.stopping {
            if let Err(e) = self.history.sync(name) {
                tracing::warn!("lanes: index sync for {name}.jsonl failed: {e}")
            }
        }
        Ok(())
    }
    pub fn logos(&self, kind: &str, rec: &Value) {
        let url = self
            .conf
            .genesis_logos_url
            .as_deref()
            .unwrap_or("")
            .trim_end_matches('/');
        if url.is_empty() {
            return;
        }
        let path = format!("{url}/logos/record");
        let mut body = json!({"kind":kind,"agent":self.conf.name});
        overlay(&mut body, rec);
        tokio::spawn(async move {
            let _ = reqwest::Client::new()
                .post(path)
                .timeout(Duration::from_secs(3))
                .json(&body)
                .send()
                .await;
        });
    }
    pub fn ledger(&self, st: &State, e: &Value, admitted: Option<&str>, now: i64) -> Res<()> {
        let mut row = json!({});
        for k in ["lane", "thread", "event", "kind", "text", "refs", "detail"] {
            row[k] = e[k].clone()
        }
        self.append(st, "ledger", &row, admitted, now)?;
        remove(&mut row, "detail");
        remove(&mut row, "kind");
        row["ledger_kind"] = e["kind"].clone();
        row["text"] = json!(cut(s(&e["text"]), 300));
        self.logos("lane.ledger", &row);
        Ok(())
    }
    pub fn route(
        &self,
        st: &State,
        mut row: Value,
        event: &Value,
        batch: bool,
        now: i64,
    ) -> Res<()> {
        if batch {
            row["batch"] = json!(true);
            row["wake_target"] = json!("main_after_step:batch")
        }
        if row["decided_by"] != "new" {
            row["decided_by"] = json!("old")
        }
        if let Some(t) = row["text"].as_str() {
            row["text"] = json!(cut(t, 120))
        }
        self.append(st, "routing", &row, None, now)?;
        self.logos("lane.route", &row);
        if self
            .conf
            .onsen_wake_log
            .as_deref()
            .unwrap_or("")
            .split(',')
            .map(str::trim)
            .any(|t| t == "*" || t == self.conf.name)
        {
            if let Err(e) = self.tap(st, &row, event) {
                tracing::error!("lanes: route observer failed: {e}")
            }
        }
        Ok(())
    }
    fn tap(&self, st: &State, row: &Value, event: &Value) -> Res<()> {
        let mut main = Value::Null;
        if let Some(g) = self.history.main() {
            let wall = self.history.wall(&g);
            let offered = self.history.offered(s(&g["id"]));
            main = json!({"state":if wall{"walled"}else{s(&g["state"])},"offered":offered});
            if wall && event["source"] == "telegram" && !truth(&event["synthetic"]) {
                main["personTarget"] = json!(if g["state"] == "starting" {
                    "held:starting"
                } else if list(&event["onsen_items"])
                    .iter()
                    .any(|r| s(&r["reason"]).starts_with("usage_limit"))
                {
                    "held:wall"
                } else if g["state"] == "in_turn" || offered {
                    "main_after_step"
                } else {
                    "main_now"
                });
            }
        }
        let last = || {
            if row["target"] != "main" || !truth(&row["event"]) {
                return None;
            }
            self.history
                .messages(s(&row["event"]))
                .into_iter()
                .max_by_key(|r| num(&r["n"]))
        };
        let before = last();
        let did = move || {
            last()
                .filter(|v| before.as_ref().is_none_or(|b| b["n"] != v["n"]))
                .map(|r| js(&r["id"]))
        };
        self.history.observe(
            row,
            Tap {
                event,
                main,
                lane_kind: st
                    .summary(s(&row["lane"]))
                    .map(|l| l["kind"].clone())
                    .unwrap_or_default(),
                alert_senders: self.history.alert_senders(),
                roster: Box::new(|| self.history.roster()),
                did: Box::new(did),
            },
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn twelve_event_digest_and_rotation() {
        let d = Temp::new();
        let st = State::load("a", d.0.clone(), d.0.clone());
        let mut c = conf("a");
        c.lanes_journal_max_bytes = Some(1);
        let audit = Audit {
            conf: c,
            history: Arc::new(NoHistory),
        };
        let events:Vec<_>=(0..13).map(|i|json!({"id":i,"did":if i==12{"restored"}else{"earlier"},"text":"raw","created":iso(0),"owner":"router","state":"closed"})).collect();
        for _ in 0..3 {
            audit
                .ledger(
                    &st,
                    &json!({"lane":"a","kind":"fyi","text":"ledger"}),
                    None,
                    0,
                )
                .unwrap();
        }
        let files = journal_files(&d.0.join("ledger.jsonl")).unwrap();
        assert_eq!(files.len(), 3);
        assert!(files[1].ends_with("ledger.1.19700101.jsonl"));
        let text = summary(&st, &events, audit.zone());
        assert_eq!(text.lines().count(), 12);
        assert_eq!(
            text.lines().last().unwrap(),
            "- 01-01 08:00｜分流器｜restored｜來自 -｜只記錄（資訊）"
        );
        assert!(!text.contains("ledger"));
        assert_eq!(message_arg("mesh-12"), "12");
        assert_eq!(
            handoff("abc 12,345.00 end", 8, "x"),
            "abc 〔後面還有 13 字〕…（全文：message(\"x\")）"
        );
        let e = json!({"created":"today","obligations":[{"kind":"peer","to":"eve","state":"merged","into":"x"},{"kind":"joey","state":"requested"}],"tg":{"message_id":4},"text":"look"});
        let line = digest(&st, &e, audit.zone());
        assert!(line.contains("正在通知 Joey；併入 x 一起處理｜〔Joey 原話"));
    }
}
