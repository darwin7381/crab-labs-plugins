//! An Onsen row as the text and the tag attributes the model reads.

use serde_json::{json, Map, Value};

use crate::onsen::Row;

pub struct Rendered {
    pub body: String,
    pub meta: Value,
    /// May ride into a running turn at its next tool boundary (a person's message, a call); other kinds wait for an idle session.
    pub in_turn: bool,
    /// Milliseconds since 1970 before which the row must not be delivered.
    pub not_before: Option<i64>,
    /// Written by the person this agent answers to.
    pub from_owner: bool,
    /// Pictures to fetch before delivery: the attribute suffix ("" or "_2"…) and the file to ask Onsen for.
    pub photos: Vec<(String, String)>,
}

/// Attribute names the node sets itself: a bridge's own keys never replace them.
const RESERVED: [&str; 7] = ["chat_id", "message_id", "ts", "source", "topic", "user_id", "from_kind"];

fn text_of(v: &Value) -> Option<String> {
    match v {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

fn put(meta: &mut Map<String, Value>, key: &str, v: &Value) {
    if let Some(text) = text_of(v) {
        meta.insert(key.to_string(), json!(text));
    }
}

pub fn render(row: &Row, owner: Option<&str>) -> Rendered {
    let raw = &row.raw;
    let p = &raw["payload"];
    let from = raw["from"].as_str().or(p["from"].as_str()).unwrap_or("");
    let from_kind = p["from_kind"].as_str().or(raw["from_kind"].as_str()).unwrap_or("");
    let person = row.kind == "message" || !raw["message_id"].is_null();
    let mut meta = Map::new();
    let mut body = String::new();
    let mut photos = Vec::new();
    if let Some(note) = raw["note"].as_str().filter(|s| !s.is_empty()) {
        body.push_str(note);
        body.push('\n');
    }
    if raw["half_done"] == true {
        body.push_str("上一回合被打斷，接著做。\n");
    }
    if person {
        let client = &p["client"];
        // A bridge's own attributes first, so that ours win on a clash of the reserved names only.
        if let Some(extra) = client["meta"].as_object() {
            for (k, v) in extra {
                if !RESERVED.contains(&k.as_str()) && !k.starts_with("image_path") {
                    put(&mut meta, k, v);
                }
            }
        }
        match text_of(&client["chat"]) {
            Some(chat) => {
                meta.insert("chat_id".into(), json!(chat));
                put(&mut meta, "message_id", &client["msg_id"]);
            }
            None => {
                meta.insert("chat_id".into(), json!(format!("onsen:{}", text_of(&p["conversation_id"]).unwrap_or_default())));
                meta.insert("message_id".into(), json!(format!("form-{}", text_of(&p["message_id"]).unwrap_or_default())));
            }
        }
        meta.insert("user".into(), json!(text_of(&client["user"]).unwrap_or_else(|| from.to_string())));
        put(&mut meta, "user_id", &client["user_id"]);
        put(&mut meta, "ts", &p["sent_at"]);
        put(&mut meta, "topic", &client["thread"]);
        put(&mut meta, "topic_name", &p["topic_name"]);
        if p["via"] == "web" {
            meta.insert("via".into(), json!("onsen"));
        }
        if p["voice"] == true || p["kind"] == "voice" {
            meta.insert("voice".into(), json!("true"));
        }
        if from_kind == "agent" || from_kind == "system" {
            meta.insert("from_kind".into(), json!(from_kind));
        }
        let reply = &p["reply_to"];
        put(&mut meta, "reply_to_message_id", &reply["client_msg_id"]);
        put(&mut meta, "reply_to_user", &reply["from"]);
        if let Some(text) = reply["text"].as_str() {
            meta.insert("reply_to_text".into(), json!(text.chars().take(300).collect::<String>()));
        }
        put(&mut meta, "reply_quote", &p["reply_quote"]);
        put(&mut meta, "forward_from", &p["forward_from"]);
        put(&mut meta, "forward_date", &p["forward_date"]);
        put(&mut meta, "media_group_id", &p["media_group_id"]);
        if p["edited_at"].is_string() {
            meta.insert("edited".into(), json!("true"));
            put(&mut meta, "edited_at", &p["edited_at"]);
        }
        for (i, file) in p["attachments"].as_array().into_iter().flatten().enumerate() {
            let n = if i == 0 { String::new() } else { format!("_{}", i + 1) };
            let id = file["url"].as_str().and_then(|u| u.rsplit('/').next()).map(|id| format!("onsen:{id}")).or(text_of(&file["client_ref"]));
            if let Some(id) = id {
                if file["kind"].as_str().is_some_and(|k| k.eq_ignore_ascii_case("photo")) || file["mime"].as_str().is_some_and(|m| m.to_ascii_lowercase().starts_with("image/")) {
                    photos.push((n.clone(), id.clone()));
                }
                meta.insert(format!("attachment_file_id{n}"), json!(id));
            }
            put(&mut meta, &format!("attachment_kind{n}"), &file["kind"]);
            put(&mut meta, &format!("attachment_name{n}"), &file["name"]);
            put(&mut meta, &format!("attachment_mime{n}"), &file["mime"]);
            put(&mut meta, &format!("attachment_size{n}"), &file["bytes"]);
        }
        // Earlier messages of the same conversation that the session has not seen.
        for earlier in p["context"].as_array().into_iter().flatten() {
            if let Some(text) = earlier["text"].as_str() {
                body.push_str(&format!("（較早的一則，{}）{text}\n", earlier["from"].as_str().unwrap_or("")));
            }
        }
        if let Some(n) = p["context_omitted"].as_i64().filter(|n| *n > 0) {
            body.push_str(&format!("還有 {n} 則較早的，用 chat_history 查\n"));
        }
        body.push_str(p["text"].as_str().unwrap_or(""));
    } else {
        // A colleague or a program. Whether the sender's name was verified is Onsen's word on the row, never assumed
        // (server.ts deliverPulled): an unverified name carries no authority, and one that names an agent of the fleet is forged.
        let sender: String = raw["sender"].as_str().unwrap_or(from).chars().take(64).collect();
        let unverified = raw["unverified"] == true;
        meta.insert("chat_id".into(), json!(owner.unwrap_or("onsen")));
        meta.insert("user".into(), json!(sender));
        meta.insert("user_id".into(), json!("local-inject"));
        meta.insert("via".into(), json!("local-inject"));
        meta.insert("verified".into(), json!(if unverified { "false" } else { "true" }));
        meta.insert("relay".into(), json!(match raw["relay"].as_str() {
            None | Some("") => "direct",
            Some("oncall-receiver") => "oncall-receiver",
            Some(_) => "btcc",
        }));
        // Forged: an unverified name that claims an identity which signs its messages (mesh-identity.ts `resolveInbound`).
        if unverified && signing(&sender) {
            meta.insert("forged".into(), json!("true"));
        }
        meta.insert("line".into(), json!(match row.kind.as_str() {
            "call" => "call",
            "mail" => "mail",
            other => other,
        }));
        put(&mut meta, "ts", if p["sent_at"].is_string() { &p["sent_at"] } else { &raw["created_at"] });
        put(&mut meta, "btcc_msg_id", &p["msg_id"]);
        put(&mut meta, "reply_to_id", &p["reply_to_id"]);
        put(&mut meta, "reply_to_from", &p["reply_to_from"]);
        put(&mut meta, "op", &p["op"]);
        put(&mut meta, "run_id", &p["run_id"]);
        if p["no_reply"] == true || p["no_reply"] == "true" {
            meta.insert("no_reply".into(), json!("true"));
        }
        body.push_str(p["body"].as_str().or(p["text"].as_str()).unwrap_or(""));
    }
    Rendered {
        body,
        meta: Value::Object(meta),
        in_turn: (person && from_kind != "agent") || row.kind == "call",
        not_before: raw["not_before"].as_str().and_then(parse_iso),
        from_owner: person && owner.is_some_and(|o| o == from),
        photos,
    }
}

/// The identity a claim names, whatever its case. A relay's label `⚠️unverified:<name>@<source>` still names `<name>`.
pub fn claimed_identity(claim: &str) -> String {
    let named = claim.strip_prefix("⚠️unverified:").and_then(|rest| rest.rsplit_once('@').map(|(name, source)| (name, source))).filter(|(name, _)| !name.is_empty()).map(|(name, _)| name).unwrap_or(claim);
    named.trim().to_lowercase()
}

/// Does this identity sign its messages? From the fleet's synced table (`MESH_CREDENTIALS_TABLE`, else
/// `~/.claude/agent-inbox/mesh-credentials.json`), read again when the file changes; a bad rewrite keeps the last good one.
pub fn signing(name: &str) -> bool {
    use std::sync::{Mutex, OnceLock};
    static TABLE: OnceLock<Mutex<(Option<std::time::SystemTime>, std::collections::HashSet<String>)>> = OnceLock::new();
    let path = std::env::var("MESH_CREDENTIALS_TABLE").map(std::path::PathBuf::from).unwrap_or_else(|_| std::path::PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".claude/agent-inbox/mesh-credentials.json"));
    let mut table = TABLE.get_or_init(Default::default).lock().unwrap();
    if let Ok(modified) = std::fs::metadata(&path).and_then(|m| m.modified()) {
        if table.0 != Some(modified) {
            let parsed = std::fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok());
            if let Some(ids) = parsed.as_ref().filter(|j| j["hashes"].is_object()).and_then(|j| j["identities"].as_object()) {
                table.1 = ids.iter().filter(|(_, v)| v["signing"] == true).map(|(k, _)| k.clone()).collect();
            }
            table.0 = Some(modified);
        }
    }
    table.1.contains(&claimed_identity(name))
}

/// Is this name an agent of the fleet's registry (`~/.claude/agent-inbox/registry.json`)?
pub fn known_agent(name: &str) -> bool {
    let path = std::path::PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".claude/agent-inbox/registry.json");
    let Some(names) = std::fs::read_to_string(path).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) else { return false };
    names.as_object().is_some_and(|o| o.keys().any(|k| k.eq_ignore_ascii_case(name)))
}

/// An ISO time such as 2026-12-26T09:40:00.123Z or with an offset, as milliseconds since 1970.
pub fn parse_iso(text: &str) -> Option<i64> {
    let b = text.as_bytes();
    if b.len() < 19 || b[4] != b'-' || b[7] != b'-' || (b[10] != b'T' && b[10] != b' ') {
        return None;
    }
    let num = |a: usize, z: usize| text.get(a..z)?.parse::<i64>().ok();
    let (y, m, d, hh, mm, ss) = (num(0, 4)?, num(5, 7)?, num(8, 10)?, num(11, 13)?, num(14, 16)?, num(17, 19)?);
    let mut rest = &text[19..];
    let mut millis = 0;
    if let Some(frac) = rest.strip_prefix('.') {
        let digits: String = frac.chars().take_while(char::is_ascii_digit).collect();
        millis = format!("{digits:0<3}")[..3].parse().ok()?;
        rest = &frac[digits.len()..];
    }
    let offset = match rest.as_bytes().first() {
        None | Some(b'Z') => 0,
        Some(sign @ (b'+' | b'-')) => {
            let hm: Vec<i64> = rest[1..].split(':').filter_map(|x| x.parse().ok()).collect();
            let mins = hm.first()? * 60 + hm.get(1).copied().unwrap_or(0);
            if *sign == b'+' { mins } else { -mins }
        }
        _ => return None,
    };
    // Days from a civil date (Howard Hinnant's algorithm).
    let y2 = if m <= 2 { y - 1 } else { y };
    let era = y2.div_euclid(400);
    let yoe = y2.rem_euclid(400);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let days = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468;
    Some(((days * 86400 + hh * 3600 + mm * 60 + ss) - offset * 60) * 1000 + millis)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_claim_names_its_identity() {
        assert_eq!(claimed_identity("Amy"), "amy");
        assert_eq!(claimed_identity("⚠️unverified:Amy@desk"), "amy");
        assert_eq!(claimed_identity("  nestor "), "nestor");
        assert_eq!(claimed_identity("⚠️released#12"), "⚠️released#12");
    }

    #[test]
    fn iso_round_trip() {
        assert_eq!(parse_iso("2026-12-26T09:40:00.123Z"), Some(1_798_278_000_123));
        assert_eq!(parse_iso("2026-12-26T17:40:00+08:00"), Some(1_798_278_000_000));
        assert_eq!(parse_iso(&crate::onsen::iso(951_782_400_000)), Some(951_782_400_000));
        assert_eq!(parse_iso("yesterday"), None);
    }

    #[test]
    fn a_persons_message() {
        let row = Row { id: "9".into(), version: 1, kind: "message".into(), raw: json!({
            "from": "joey", "from_kind": "human",
            "payload": { "client": { "chat": "1828173984", "msg_id": 10456, "user": "Advac777", "user_id": "1828173984", "meta": { "voice": "true", "chat_id": "x" } },
                         "text": "先暫停訂單", "sent_at": "2026-12-26T09:18:41Z", "reply_to": { "client_msg_id": 10450, "from": "sonn", "text": "t" } } }) };
        let r = render(&row, Some("joey"));
        assert_eq!(r.body, "先暫停訂單");
        assert!(r.in_turn && r.from_owner);
        assert_eq!(r.meta["chat_id"], "1828173984");
        assert_eq!(r.meta["message_id"], "10456");
        assert_eq!(r.meta["voice"], "true");
        assert_eq!(r.meta["reply_to_message_id"], "10450");
    }

    #[test]
    fn a_colleagues_call_and_mail() {
        let call = Row { id: "1".into(), version: 1, kind: "call".into(), raw: json!({ "from": "nestor", "note": "〔交給主線〕", "payload": { "text": "停單", "msg_id": 70479, "no_reply": true } }) };
        let r = render(&call, Some("joey"));
        assert_eq!(r.body, "〔交給主線〕\n停單");
        assert!(r.in_turn && !r.from_owner);
        assert_eq!(r.meta["btcc_msg_id"], "70479");
        assert_eq!(r.meta["no_reply"], "true");
        let mail = Row { id: "2".into(), version: 1, kind: "mail".into(), raw: json!({ "from": "epeius", "not_before": "2026-12-26T09:40:00Z", "payload": { "body": "信" } }) };
        let r = render(&mail, None);
        assert!(!r.in_turn);
        assert_eq!(r.not_before, Some(1_798_278_000_000));
    }
}
