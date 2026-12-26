use super::*;
pub const KINDS: [&str; 10] = [
    "action",
    "commitment",
    "escalation",
    "memory_proposal",
    "memory_decision",
    "receipt",
    "notify",
    "fyi",
    "stop",
    "lane_lifecycle",
];
pub fn message_arg(id: &str) -> String {
    let n = id.strip_prefix("mesh-").unwrap_or(id);
    if matches_re(r"^[1-9]\d{0,17}$", n) && n.parse::<u64>().is_ok_and(|v| v <= 9007199254740991) {
        n.to_owned()
    } else {
        json!(id).to_string()
    }
}
fn full(id: &str) -> String {
    format!("…（全文：message({})）", message_arg(id))
}
pub fn peer_preview(text: &str, main: bool, id: &V, line: &str) -> String {
    let max = if main { 300 } else { 200 };
    let mut t = cut(text, max).to_string();
    if units(text) > max && matches!(line, "mail" | "call") {
        if let Some(n) = peer_number(id) {
            t.push_str(&full(&if line == "mail" {
                format!("mail-{n}")
            } else {
                n
            }))
        }
    }
    t
}
fn sentence_cut(text: &str, max: usize) -> &str {
    let head = cut(text, max);
    if let Some((i, c)) = head.char_indices().rev().find(|(i, c)| {
        matches!(c, '。' | '！' | '？' | '；' | '\n')
            || matches!(c, '.' | '!' | '?' | ';') && text[*i + 1..].starts_with(char::is_whitespace)
    }) {
        if units(&head[..i]) + 1 >= (max * 4).div_ceil(5) {
            return &head[..i + c.len_utf8()];
        }
    }
    let re=Re::new(r"[+\-−]?\p{Sc}?[.．]?\p{N}+(?:[.,，．:/_]\p{N}+)*(?:[eE][+\-]?\p{N}+)?[%％]?|[\p{Latin}\p{M}_]+").unwrap();
    let mut pos = 0;
    while let Some(m) = re.captures(text, pos) {
        let i = m[0].as_ptr() as usize - text.as_ptr() as usize;
        if i >= head.len() {
            break;
        }
        pos = i + m[0].len();
        if pos > head.len() {
            return &text[..i];
        }
    }
    head
}
pub fn preview(text: &str, max: usize, id: &str, omitted: usize) -> String {
    let head = if units(text) > max {
        sentence_cut(text, max)
    } else if omitted == 0 {
        return text.into();
    } else {
        text
    };
    format!(
        "{head}〔後面還有 {} 字〕{}",
        omitted.saturating_add(text[head.len()..].chars().count()),
        full(id)
    )
}
pub fn saved_preview(text: &str, max: usize, id: &str) -> String {
    if let Some((body, tail)) = text.rsplit_once("〔後面還有 ") {
        if let Some((n, marker)) = tail.split_once(" 字") {
            if marker == format!("〕…（全文：message({})）", json!(id))
                || marker == format!("，全文見 ledger_query(handoff={})〕", json!(id))
            {
                if let Ok(n) = n.parse() {
                    return preview(body, max, id, n);
                }
            }
        }
    }
    preview(text, max, id, 0)
}
pub(super) fn fit(text: &str, n: usize, event: &str, whole: bool) -> String {
    let t = flat(text);
    if whole || units(&t) <= n {
        return t;
    }
    let head = cut(&t, n);
    let at = ["。", "；", ";", "！", "？", ". "]
        .iter()
        .filter_map(|b| head.rfind(b))
        .max();
    let body = match at {
        Some(i) if units(&head[..i]) * 3 >= n => {
            &head[..i + head[i..].chars().next().unwrap().len_utf8()]
        }
        _ => cut(head, n - 1),
    };
    let tail = if matches_re(r"^(?:mesh|mail)-[1-9]\d{0,17}$", event) {
        full(event)
    } else {
        "…（其餘見 ledger_query()）".into()
    };
    format!("{body}{tail}")
}
struct Hits {
    total: i64,
    rows: Vec<V>,
}
impl Hits {
    fn show(&self) -> String {
        if self.total > self.rows.len() as i64 {
            format!("，只顯示最新 {} 筆", self.rows.len())
        } else {
            String::new()
        }
    }
}
fn dash(t: &str) -> &str {
    if t.is_empty() {
        "-"
    } else {
        t
    }
}
impl Ledger {
    fn search(
        &self,
        kind: &str,
        since: Option<i64>,
        limit: usize,
        needle: &str,
        summary: &str,
        told: bool,
    ) -> Res<Hits> {
        let sql =
            " FROM lg1_folded WHERE agent=?1 AND (?2='' OR kind=?2) AND (?3 IS NULL OR ms>=?3)";
        let mut query = format!(
            "SELECT src,start,bytes,settledSrc,settledStart,settledBytes{sql} ORDER BY id DESC"
        );
        let mut out = Hits {
            total: 0,
            rows: vec![],
        };
        let filter = told || !needle.is_empty() || !summary.is_empty();
        if !filter {
            out.total = self.db.query_row(
                &format!("SELECT count(*){sql}"),
                params![self.agent, kind, since],
                |r| r.get(0),
            )?;
            query.push_str(&format!(" LIMIT {limit}"))
        }
        let re = if !needle.is_empty() && units(needle) <= 200 {
            Re::new(&format!("(?i){needle}"))
        } else {
            None
        };
        let lower = needle.to_lowercase();
        let mut exact = false;
        self.reader()
            .rows(&query, params![self.agent, kind, since], |v| {
                if told && !matches_re(r"^(reply_agent|send_to_agent)\s*→", s(&v["text"])) {
                    return true;
                }
                if !needle.is_empty() {
                    let hay = format!(
                        "{} {} {} {}",
                        s(&v["text"]),
                        s(&v["lane"]),
                        strval(&v["thread"]),
                        if truth(&v["refs"]) {
                            v["refs"].to_string()
                        } else {
                            String::new()
                        }
                    );
                    if !hay.to_lowercase().contains(&lower)
                        && !re.as_ref().is_some_and(|r| r.has(&hay))
                    {
                        return true;
                    }
                }
                if !summary.is_empty() && v["refs"]["summary_item"] == summary {
                    if !exact {
                        out.rows.clear();
                        out.total = 0;
                        exact = true
                    }
                } else if exact {
                    return true;
                }
                if filter {
                    out.total += 1
                }
                if out.rows.len() < limit {
                    out.rows.push(v)
                }
                true
            })?;
        out.rows.reverse();
        Ok(out)
    }
    fn format_row(&self, r: &V, q: &str) -> String {
        let kind = s(&r["kind"]);
        let refs = &r["refs"];
        let id = if kind == "commitment" {
            &refs["id"]
        } else {
            &refs["proposal_id"]
        };
        let raw = s(&r["text"]);
        let text = if !q.is_empty() && refs["summary_item"] == q {
            raw.into()
        } else if kind == "escalation" && truth(&refs["handoff"]) {
            preview(raw, 600, &js(&refs["handoff"]), 0)
        } else {
            clip(raw, 600)
        };
        let mut line = format!(
            "{}｜{kind}｜{}",
            self.zone.stamp(s(&r["ts"])),
            if r["lane"] == "router" {
                "分流器"
            } else {
                s(&r["lane"])
            }
        );
        if truth(&r["thread"]) {
            line += &format!("｜{}", js(&r["thread"]))
        }
        line.push('｜');
        if truth(id) {
            line += &format!("{}｜", js(id))
        }
        line + &text
    }
    pub fn query(&mut self, q: &V) -> Res<String> {
        if !truth(&q["handoff"])
            && strval(&q["kind"]).trim().is_empty()
            && strval(&q["text"]).trim().is_empty()
        {
            return self.activity(&q["since"]);
        }
        self.sync("ledger")?;
        if truth(&q["handoff"]) {
            let mut rows = vec![];
            let id = js(&q["handoff"]);
            self.reader().rows("SELECT src,start,bytes FROM lg1_ledger WHERE agent=? AND handoff=? AND kind='escalation' ORDER BY id",[&self.agent,&id],|v|{rows.push(js(&v["text"]));true})?;
            return Ok(if rows.is_empty() {
                format!("帳本沒有交接 {id} 的紀錄。")
            } else {
                rows.join("\n\n")
            });
        }
        let kind = s(&q["kind"]).trim().to_lowercase();
        let text = s(&q["text"]).trim();
        let since = match self.since(&q["since"]) {
            Ok(v) => v,
            Err(e) => return Ok(e),
        };
        let mut base = self.filtered(&kind, text, since, s(&q["since"]).trim())?;
        if kind == "commitment" {
            let told = self.search("action", since, 30, text, "", true)?;
            let fresh = told
                .rows
                .iter()
                .map(|v| self.format_row(v, ""))
                .filter(|line| !base.contains(line))
                .collect::<Vec<_>>();
            base+=&format!("\n〔窗口內對 peer 說過的話：{} 筆{}（reply_agent / send_to_agent 的 action 紀錄；沒有記成承諾的轉述或答應也在這裡，要自己看一眼；舊→新，時間為 {}）〕\n",told.total,told.show(),self.label);
            base += &if !fresh.is_empty() {
                fresh.join("\n")
            } else if told.rows.is_empty() {
                "（這個範圍內沒有）".into()
            } else {
                "（都已列在上面）".into()
            };
        }
        Ok(base)
    }
    fn filtered(&self, kind: &str, text: &str, since: Option<i64>, raw: &str) -> Res<String> {
        let echo = format!(
            "since={} kind={} text={}",
            dash(raw),
            dash(kind),
            dash(&clip(text, 80))
        );
        let by = self
            .db
            .prepare("SELECT kind,count(*) FROM lg1_folded WHERE agent=? GROUP BY kind")?
            .query_map([&self.agent], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
            })?
            .collect::<rusqlite::Result<HashMap<_, _>>>()?;
        let total: i64 = by.values().sum();
        if total == 0 {
            return Ok(format!(
                "帳本還沒有任何紀錄（ledger.jsonl 不存在或是空的）。{echo}"
            ));
        }
        let counts = KINDS
            .iter()
            .map(|k| format!("{k} {}", by.get(*k).unwrap_or(&0)))
            .collect::<Vec<_>>()
            .join("、");
        let kinds = KINDS.join(" | ");
        let known = kind.is_empty() || KINDS.contains(&kind);
        let mut out = vec![];
        let find = |k: &str, q: &str| self.search(k, since, 30, q, text, false);
        let mut hit = if known {
            find(kind, text)?
        } else {
            let q = if text.is_empty() { kind } else { text };
            out.push(format!("kind「{kind}」不是帳本的種類。可用的種類：{kinds}（帳本現有筆數：{counts}）。已改成在全部種類裡做全文比對「{q}」。"));
            find("", q)?
        };
        if known && hit.total == 0 && !kind.is_empty() {
            let spec = if text.is_empty() {
                "（不限內容）".into()
            } else {
                format!("「{text}」")
            };
            out.push(format!("帳本裡沒有符合的 kind={kind} 紀錄。可用的種類：{kinds}（帳本現有筆數：{counts}）。已改成在全部種類裡比對{spec}。"));
            hit = find("", text)?
        }
        if hit.total == 0 && !kind.is_empty() {
            out.push(format!("在指定的範圍內沒有符合的紀錄（帳本共 {total} 筆；各種類：{counts}）。改列帳本最新的 {} 筆。",total.min(10)));
            hit = self.search("", None, 10, "", "", false)?;
            hit.total = hit.rows.len() as i64
        }
        if hit.total == 0 {
            return Ok(format!(
                "帳本查詢：沒有符合的紀錄（帳本共 {total} 筆；各種類現有筆數：{counts}）。{echo}"
            ));
        }
        out.push(format!(
            "帳本查詢：符合 {} 筆{}（舊→新，時間為 {}）。{echo}",
            hit.total,
            hit.show(),
            self.label
        ));
        out.extend(hit.rows.iter().map(|r| self.format_row(r, text)));
        out.push(format!("（以上只是符合條件的紀錄。帳本各種類現有筆數：{counts}。整天每件事一行的完整清單：ledger_query() 不帶參數。）"));
        Ok(out.join("\n"))
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn folded_exact_and_page() {
        let lab = Lab::new();
        let mut l = lab.open();
        l.limit = 200;
        let key = "item-82-v1";
        let full = "完整內容".repeat(400) + "末尾";
        for (text, refs) in [
            ("old", json!({"record":key,"summary_item":key})),
            (full.as_str(), json!({"settles":key,"summary_item":key})),
        ] {
            l.ledger(json!({"kind":"fyi","text":text,"refs":refs}), None)
                .unwrap();
        }
        for i in 0..45 {
            l.ledger(json!({"kind":"action","text":if i==44{"x".repeat(2000)}else{format!("entry {i} {key}")}}),None).unwrap()
        }
        let q = l.query(&json!({"text":key})).unwrap();
        assert!(q.contains(&full) && q.contains("符合 1 筆") && !q.contains("entry"));
        let q = l.query(&json!({"kind":"ACTION"})).unwrap();
        assert!(
            q.contains("符合 45 筆，只顯示最新 30 筆")
                && q.contains("entry 15")
                && !q.contains("entry 14")
                && q.contains(&("x".repeat(599) + "…"))
        );
        assert!(l
            .query(&json!({"text":r"ENTRY (1|2)\b"}))
            .unwrap()
            .contains("符合 2 筆"));
        assert!(preview("原文 123,456.789 後文", 7, "ho", 0).starts_with("原文 〔"));
    }
    #[test]
    fn extra_peer_section() {
        let lab = Lab::new();
        let mut l = lab.open();
        let now = l.now();
        for (h, t) in [
            (30, "reply_agent → OLD"),
            (5, "promise"),
            (4, "reply_agent → eve"),
            (3, "send_to_agent→dan"),
            (1, "reply_agent (call) → eve"),
        ] {
            l.clock = Some(now - h * 3600000);
            l.ledger(
                json!({"kind":if h==5{"commitment"}else{"action"},"text":t}),
                None,
            )
            .unwrap()
        }
        l.clock = Some(now);
        let mut q = json!({"kind":"commitment","since":"-24h"});
        let all = l.query(&q).unwrap();
        assert!(all.contains("窗口內對 peer 說過的話：2 筆") && !all.contains("OLD"));
        q["text"] = json!("eve");
        assert!(l
            .query(&q)
            .unwrap()
            .contains("窗口內對 peer 說過的話：1 筆"));
    }
}
