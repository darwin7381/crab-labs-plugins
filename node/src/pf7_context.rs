//! Rendering the main's hook context. Trust comes from all item authors, or
//! the two fixed Telegram aliases on legacy deliveries.
use super::*;
pub(super) fn utf16(text: &str, n: usize) -> &str {
    let mut len = 0;
    for (at, c) in text.char_indices() {
        len += c.len_utf16();
        if len > n {
            return &text[..at];
        }
    }
    text
}
fn joey(item: &Item) -> bool {
    if item.kind != "joey"
        || item.meta["via"] == "local-inject"
        || matches!(item.meta["from_kind"].as_str(), Some("agent" | "system"))
    {
        return false;
    }
    if item.refs().next().is_some() {
        return item.refs().all(|r| {
            r["kind"] == "message"
                && r["from"] == "joey"
                && !matches!(r["from_kind"].as_str(), Some("agent" | "system"))
        });
    }
    let chat = item.meta["chat_id"].as_str().unwrap_or_default();
    !chat.is_empty()
        && chat.bytes().all(|b| b.is_ascii_digit())
        && item.meta["user_id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(chat)
            == "1828173984"
}
fn wrapper(row: &Item, body: &str) -> String {
    let mut attrs = Vec::new();
    let source = match row.meta["via"].as_str() {
        Some("local-inject" | "inbox") => "agent-inbox",
        Some("tg" | "onsen") | None => "telegram",
        Some(other) => other,
    };
    for (k, v) in row.meta.as_object().into_iter().flatten() {
        if v.is_null()
            || v == ""
            || matches!(
                k.as_str(),
                "did"
                    | "onsen_items"
                    | "attention"
                    | "target"
                    | "review_ids"
                    | "carried_resume"
                    | "watch_result"
                    | "obligations"
                    | "claim_prefix"
                    | "cut_prefix"
                    | "task_checks"
            )
        {
            continue;
        }
        let s = v
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| v.to_string());
        attrs.push(format!("{k}=\"{}\"", s.replace('"', "&quot;")));
    }
    attrs.push(format!("did=\"{}\"", row.key.replace('"', "&quot;")));
    let cut = row.meta["cut_prefix"].as_str().unwrap_or("");
    let owner = if joey(row) {
        format!("\n{OWNER_LINE}")
    } else {
        String::new()
    };
    format!(
        "{cut}<channel source=\"{source}\" {}>\n{body}\n</channel>{owner}",
        attrs.join(" ")
    )
}
fn group_key(row: &Item, now: i64) -> Option<(String, String, String, bool)> {
    let h = &row.meta["attention"];
    let peer = h["peer"].as_str().filter(|s| !s.is_empty())?;
    let key = h["key"].as_str().filter(|s| !s.is_empty())?;
    Some((
        peer.into(),
        key.into(),
        h["urgency"].as_str().unwrap_or_default().into(),
        super::pf7_pull::can_wait(h, now),
    ))
}
impl Agent {
    fn context_body(&self, row: &Item, merged: bool) -> String {
        if let Some(body) = self.supplied(row) {
            return body.to_owned();
        }
        let prefix = row.meta["claim_prefix"].as_str().unwrap_or("");
        let body = if !merged && row.meta["review_ids"].is_array() {
            &row.body
        } else {
            utf16(&row.body, BODY_MAX)
        };
        // A body cut for a hook says so, with the way to the whole text (01e997a).
        let rest = row.body.chars().count() - body.chars().count();
        let more = if rest == 0 {
            String::new()
        } else {
            let whole = match (row.meta["message_id"].as_str().filter(|m| !m.is_empty()), row.meta["btcc_msg_id"].as_str().filter(|m| !m.is_empty())) {
                (_, Some(mesh)) => format!("（全文：message({mesh})）"),
                (Some(id), _) if id.starts_with("form-") => format!("（全文：chat_history(id=\"{id}\")）"),
                (Some(id), _) => format!("（全文：chat_history(id=\"tg:{id}\")）"),
                _ => String::new(),
            };
            format!(" 〔後面還有 {rest} 字〕…{whole}")
        };
        format!("{prefix}{body}{more}")
    }
    pub(super) fn render_pull(&self, rows: &[&Item]) -> Vec<String> {
        let mut groups: Vec<Vec<&Item>> = vec![];
        let mut last = HashMap::new();
        let mut info = vec![];
        let mut out = vec![];
        let now = now_ms();
        for &row in rows {
            if let Some(line) = row.meta["carried_resume"]["text"].as_str() {
                out.push(line.to_owned())
            }
            if row.kind == "digest" {
                info.push(format!(
                    "〔車道摘要（只讓你知道，不是新的指示）〕\n{}",
                    row.body
                ));
                continue;
            }
            if row.kind == "ledger_summary" || row.meta["kind"] == "mention" {
                info.push(row.body.clone());
                continue;
            }
            if let Some(key) = group_key(row, now) {
                let at = |i: &Item| i.meta["attention"]["at"].as_i64().unwrap_or(0);
                if let Some(&index) = last.get(&key) {
                    let group: &mut Vec<&Item> = &mut groups[index];
                    if at(group[0]).abs_diff(at(row)) <= 300_000 {
                        group.push(row);
                        continue;
                    }
                }
                last.insert(key, groups.len());
            }
            groups.push(vec![row]);
        }
        for group in groups {
            let first = group[0];
            let body = if group.len() == 1 {
                self.context_body(first, false)
            } else {
                let sources = group
                    .iter()
                    .map(|r| r.meta["attention"]["source"].as_str().unwrap_or(""))
                    .collect::<Vec<_>>()
                    .join("、");
                let mut lines = vec![format!("〔同一件事，合併處理並回報一次｜來源：{sources}〕")];
                for row in group {
                    let source = row.meta["attention"]["source"].as_str().unwrap_or_default();
                    let cut = row.meta["cut_prefix"].as_str().unwrap_or_default();
                    lines.push(format!(
                        "〔{source}｜{}〕{cut}{}",
                        row.key,
                        self.context_body(row, true)
                    ));
                }
                lines.join("\n")
            };
            out.push(wrapper(first, &body));
        }
        out.extend(info);
        out
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn positive_author_only() {
        let mut row = Item {
            id: 1,
            key: "k".into(),
            kind: "joey".into(),
            meta: json!({"user":"a\"b","chat_id":"1828173984"}),
            body: String::new(),
            tries: 0,
            claim: None,
            from_owner: false,
        };
        assert!(wrapper(&row, "hello").contains(OWNER_LINE));
        assert!(wrapper(&row, "hello").contains("user=\"a&quot;b\""));
        row.meta["user_id"] = json!("6736970916");
        row.from_owner = true;
        assert!(!joey(&row));
        row.meta["onsen_items"] = json!([{"from":"joey","kind":"message"},{"from":"joey","kind":"message","from_kind":"system"}]);
        assert!(!joey(&row));
        assert_eq!(utf16("a🔴", 2), "a");
    }
}
