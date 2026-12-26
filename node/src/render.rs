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
    /// Pictures to take from Onsen before delivery.
    pub takes: Vec<Take>,
    /// The bridge's own attributes (`client.meta`), laid over the finished tag last.
    pub client_meta: Vec<(String, String)>,
    /// Where Onsen keeps each file of the message, by the Telegram file id the tag carries: for download_attachment.
    pub file_refs: Vec<(String, String)>,
    /// Not to be delivered (its chat is not on the allowlist, or it has no chat): taken and reported done, as the daemon does.
    pub drop: Option<&'static str>,
}

/// A picture of a message, to take before its delivery (server.ts finishInbound, onsen-attachments.ts attachmentMeta).
pub struct Take {
    /// The attribute suffix: "" for the first, "_2" for the second.
    pub n: String,
    /// Onsen's address of the file.
    pub url: String,
    /// The id the tag carries when it could not be taken: the Telegram file id, else `onsen:<id>`.
    pub fid: String,
    pub size: Option<String>,
    pub name: Option<String>,
    pub mime: Option<String>,
    /// A Telegram photo (not taken: "download failed"), not a file only Onsen has (not taken: the reason).
    pub telegram: bool,
}

/// Who may write to this agent: the channel's `access.json` (`allowFrom`, the keys of `groups`), read at each message.
pub struct Access {
    pub allow: Vec<String>,
    pub groups: Vec<String>,
}

impl Access {
    pub fn load(file: &std::path::Path) -> Access {
        let j = std::fs::read_to_string(file).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).unwrap_or(Value::Null);
        Access {
            allow: j["allowFrom"].as_array().into_iter().flatten().filter_map(text_of).collect(),
            groups: j["groups"].as_object().map(|g| g.keys().cloned().collect()).unwrap_or_default(),
        }
    }

    /// server.ts personArrived: on the allowlist, a group of the list, or an Onsen conversation (`onsen:<number>`).
    pub fn allows(&self, chat: &str) -> bool {
        self.allow.iter().any(|a| a == chat) || self.groups.iter().any(|g| g == chat) || onsen_chat(chat)
    }
}

fn onsen_chat(chat: &str) -> bool {
    chat.strip_prefix("onsen:").is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

fn text_of(v: &Value) -> Option<String> {
    match v {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

/// JavaScript's `String(v)` for the values a payload carries.
fn js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => "null".into(),
        other => other.to_string(),
    }
}

fn put(meta: &mut Map<String, Value>, key: &str, v: &Value) {
    if let Some(text) = text_of(v) {
        meta.insert(key.to_string(), json!(text));
    }
}

/// A sender-controlled name inside the tag: the characters that could break out of it become full-width lookalikes
/// (server.ts `safeName`).
pub fn safe_name(s: &str) -> String {
    s.chars()
        .map(|c| match c {
            '<' => '＜',
            '>' => '＞',
            '[' => '［',
            ']' => '］',
            ';' => '；',
            '\r' | '\n' => ' ',
            other => other,
        })
        .collect()
}

/// A one-line excerpt for an attribute: whitespace collapsed, made safe, cut at `cap` UTF-16 units with a trailing `…`
/// (server.ts `metaExcerpt`).
pub fn meta_excerpt(s: &str, cap: usize) -> String {
    let t = safe_name(s.split_whitespace().collect::<Vec<_>>().join(" ").trim());
    if t.encode_utf16().count() <= cap {
        return t;
    }
    let mut units = 0;
    let mut out = String::new();
    for c in t.chars() {
        units += c.len_utf16();
        if units > cap - 1 {
            break;
        }
        out.push(c);
    }
    out.push('…');
    out
}

/// The name a forwarded message's origin is shown by (onsen-client.ts `forwardName`).
pub fn forward_name(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::Object(o) => {
            for k in ["username", "name", "title", "display_name"] {
                if let Some(t) = o.get(k).and_then(Value::as_str).map(str::trim).filter(|t| !t.is_empty()) {
                    return t.to_string();
                }
            }
            match o.get("origin") {
                Some(origin) if !origin.is_null() => forward_name(origin),
                _ => v.to_string(),
            }
        }
        other => {
            let t = js_string(other).trim().to_string();
            if let Some(rest) = t.strip_prefix("tg:") {
                // tg:<id> @user Name
                let (id, tail) = rest.split_once(' ').unwrap_or((rest, ""));
                if !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()) {
                    let (user, name) = match tail.strip_prefix('@') {
                        Some(at) => at.split_once(' ').map(|(u, n)| (Some(u), n)).unwrap_or((Some(at), "")),
                        None => (None, tail),
                    };
                    if tail.is_empty() || user.is_some_and(|u| !u.is_empty()) || !name.is_empty() {
                        return user.filter(|u| !u.is_empty()).map(str::to_string).or_else(|| Some(name.trim()).filter(|n| !n.is_empty()).map(str::to_string)).unwrap_or_else(|| id.to_string());
                    }
                }
            }
            if let Some(name) = t.strip_prefix("hidden:") {
                return Some(name.trim()).filter(|n| !n.is_empty()).unwrap_or("hidden").to_string();
            }
            if let Some(rest) = t.strip_prefix("chat:") {
                let (id, tail) = rest.split_once(' ').unwrap_or((rest, ""));
                if id.trim_start_matches('-').bytes().all(|b| b.is_ascii_digit()) && !id.trim_start_matches('-').is_empty() {
                    // an optional trailing " (…)" is not part of the name
                    let name = match tail.rfind(" (") {
                        Some(at) if tail.ends_with(')') => &tail[..at],
                        _ if tail.starts_with('(') && tail.ends_with(')') => "",
                        _ => tail,
                    };
                    return Some(name.trim()).filter(|n| !n.is_empty()).unwrap_or(id).to_string();
                }
            }
            t
        }
    }
}

/// The attributes `client.meta` never replaces: where the message is and whose it is (onsen-inbound.ts CLIENT_META_FIXED),
/// and a local picture path, which only this program writes.
fn client_meta_fixed(k: &str) -> bool {
    const FIXED: [&str; 7] = ["chat_id", "message_id", "ts", "source", "topic", "user_id", "from_kind"];
    FIXED.contains(&k) || k == "image_path" || k.strip_prefix("image_path_").is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

/// `client.meta` as attributes: every key shaped as an attribute name, its value as is (a string; another JSON value as
/// its JSON text). `via=local-inject` is reserved (onsen-inbound.ts `clientMetaOf`).
pub fn client_meta_of(client: &Value) -> Vec<(String, String)> {
    let Some(m) = client["meta"].as_object() else { return Vec::new() };
    m.iter()
        .filter(|(k, v)| {
            let mut bytes = k.bytes();
            let head = bytes.next().is_some_and(|b| b.is_ascii_alphabetic() || b == b'_');
            head && k.len() <= 64 && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_') && !v.is_null() && !(k.as_str() == "via" && v.as_str() == Some("local-inject"))
        })
        .map(|(k, v)| (k.clone(), v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string())))
        .collect()
}

/// `client.meta` onto a finished tag, last: each key over the tag's own value, except the fixed ones, and `user` when
/// the author is an agent or a program (onsen-inbound.ts `applyClientMeta`).
pub fn apply_client_meta(meta: &mut Map<String, Value>, cm: &[(String, String)]) {
    for (k, v) in cm {
        if !client_meta_fixed(k) && !(k == "user" && meta.contains_key("from_kind")) {
            meta.insert(k.clone(), json!(v));
        }
    }
}

/// The id Onsen keeps a file under, from its address (onsen-attachments.ts `fileIdOf`).
pub fn file_id_of(url: &str) -> Option<String> {
    let path = url.split(['?', '#']).next().unwrap_or("");
    let id = path.rsplit_once("/files/")?.1;
    (!id.is_empty() && id.bytes().all(|b| b.is_ascii_digit())).then(|| id.to_string())
}

fn is_picture(a: &Value) -> bool {
    a["kind"] == "photo" || a["mime"].as_str().is_some_and(|m| m.to_ascii_lowercase().starts_with("image/"))
}

fn finite_size(a: &Value) -> Option<String> {
    match &a["bytes"] {
        Value::Number(n) => n.as_f64().filter(|f| f.is_finite()).map(|f| if f.fract() == 0.0 { format!("{}", f as i64) } else { f.to_string() }),
        Value::String(s) => s.trim().parse::<f64>().ok().filter(|f| f.is_finite()).map(|f| if f.fract() == 0.0 { format!("{}", f as i64) } else { f.to_string() }),
        _ => None,
    }
}

/// Telegram's own name for a file the person gave no name (`file_7.oga`): not a name to show.
fn telegram_own_name(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("file_") else { return false };
    let (digits, ext) = rest.split_once('.').map(|(d, e)| (d, Some(e))).unwrap_or((rest, None));
    !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) && ext.is_none_or(|e| !e.is_empty() && e.bytes().all(|b| b.is_ascii_alphanumeric()))
}

/// The author attributes of a message written by an agent or a program (onsen-inbound.ts `authorMeta`).
fn author_meta(meta: &mut Map<String, Value>, name: &str, kind: &str) {
    if !name.is_empty() && (kind == "agent" || kind == "system") {
        meta.insert("user".into(), json!(name));
        meta.insert("user_id".into(), json!(name));
        meta.insert("from_kind".into(), json!(kind));
    }
}

pub fn render(row: &Row, owner: Option<&str>, access: Option<&Access>, agent: &str) -> Rendered {
    let raw = &row.raw;
    let p = &raw["payload"];
    let from = raw["from"].as_str().or(p["from"].as_str()).unwrap_or("");
    let from_kind = if row.kind == "message" { raw["from_kind"].as_str().or(p["from_kind"].as_str()) } else { p["from_kind"].as_str().or(raw["from_kind"].as_str()) }.unwrap_or("");
    let person = row.kind == "message" || !raw["message_id"].is_null();
    let mut meta = Map::new();
    let mut body = String::new();
    let mut takes = Vec::new();
    let mut client_meta = Vec::new();
    let mut file_refs = Vec::new();
    let mut drop = None;
    // server.ts takeItem: the note Onsen gives with the row and the word that its last turn was cut come before its text.
    let mut prefix = String::new();
    if let Some(note) = raw["note"].as_str().filter(|s| !s.is_empty()) {
        prefix.push_str(note);
        prefix.push('\n');
    }
    if raw["half_done"] == true {
        prefix.push_str("上一回合被打斷，接著做。\n");
    }
    if person {
        // server.ts personArrived. A person with no app account says it in Onsen only: the chat is the Onsen
        // conversation, the number form-<id>, and it is delivered as a page message.
        let own = &p["client"];
        let made;
        let c = if own.is_object() {
            own
        } else if !p["conversation_id"].is_null() && !p["message_id"].is_null() {
            made = json!({ "chat": format!("onsen:{}", js_string(&p["conversation_id"])), "msg_id": format!("form-{}", js_string(&p["message_id"])), "user": p["from"], "user_id": null });
            &made
        } else {
            &Value::Null
        };
        let chat = text_of(&c["chat"]).unwrap_or_default();
        let text = format!("{prefix}{}", p["text"].as_str().unwrap_or(""));
        for a in p["attachments"].as_array().into_iter().flatten() {
            if let (Some(tg), Some(url)) = (text_of(&a["client_ref"]), a["url"].as_str().filter(|u| !u.is_empty())) {
                file_refs.push((tg, url.to_string()));
            }
        }
        if chat.is_empty() || c["msg_id"].is_null() {
            drop = Some("no Telegram chat");
        } else if access.is_some_and(|a| !a.allows(&chat)) {
            drop = Some("chat not allowlisted");
        }
        let reference = js_string(&c["msg_id"]);
        let sent = p["sent_at"].as_str().and_then(parse_iso);
        if p["via"] == "web" || onsen_chat(&chat) {
            // A message written on Onsen's page (server.ts deliverFormAnswer, `say`): the message as typed, via="onsen".
            let uid = if chat.starts_with('-') { Some(from.to_string()).filter(|f| !f.is_empty() && row.kind == "message").or_else(|| access.and_then(|a| a.allow.first().cloned())).unwrap_or_default() } else { chat.clone() };
            meta.insert("chat_id".into(), json!(chat));
            meta.insert("message_id".into(), json!(format!("form-{}", reference.strip_prefix("form-").unwrap_or(&reference))));
            meta.insert("user".into(), json!(uid));
            meta.insert("user_id".into(), json!(uid));
            meta.insert("ts".into(), json!(crate::onsen::iso(sent.unwrap_or_else(crate::main_now_ms))));
            meta.insert("via".into(), json!("onsen"));
            author_meta(&mut meta, from, from_kind);
            // Its files (onsen-attachments.ts attachmentMeta): a picture is taken now; any other file is named for download_attachment.
            let files: Vec<&Value> = p["attachments"].as_array().into_iter().flatten().filter(|a| a.is_object()).collect();
            for (i, a) in files.iter().enumerate() {
                let n = if i == 0 { String::new() } else { format!("_{}", i + 1) };
                let id = a["url"].as_str().and_then(file_id_of).unwrap_or_else(|| (i + 1).to_string());
                let fid = format!("onsen:{id}");
                let size = finite_size(a);
                if is_picture(a) {
                    takes.push(Take { n, url: a["url"].as_str().unwrap_or("").to_string(), fid, size, name: text_of(&a["name"]), mime: text_of(&a["mime"]), telegram: false });
                } else {
                    meta.insert(format!("attachment_kind{n}"), json!(text_of(&a["kind"]).unwrap_or_else(|| "document".into())));
                    meta.insert(format!("attachment_file_id{n}"), json!(fid));
                    if let Some(size) = size {
                        meta.insert(format!("attachment_size{n}"), json!(size));
                    }
                    put(&mut meta, &format!("attachment_mime{n}"), &a["mime"]);
                    put(&mut meta, &format!("attachment_name{n}"), &a["name"]);
                }
            }
            if files.len() > 1 {
                meta.insert("media_group_count".into(), json!(files.len().to_string()));
            }
            // What it replies to, as a Telegram reply carries it (server.ts pageReplyMeta), last.
            let rt = &p["reply_to"];
            if rt.is_object() {
                let tg = text_of(&rt["client_msg_id"]).map(|t| t.trim().to_string()).filter(|t| !t.is_empty());
                let oid = text_of(&rt["message_id"]).map(|t| t.trim().to_string()).filter(|t| !t.is_empty());
                if let Some(id) = tg.or(oid.map(|o| format!("onsen:{o}"))) {
                    meta.insert("reply_to_message_id".into(), json!(safe_name(&id)));
                }
                if let Some(who) = text_of(&rt["from"]).map(|t| t.trim().to_string()).filter(|t| !t.is_empty()) {
                    meta.insert("reply_to_user".into(), json!(meta_excerpt(&who, 128)));
                }
                if let Some(quoted) = text_of(&rt["text"]).filter(|t| !t.trim().is_empty()) {
                    meta.insert("reply_to_text".into(), json!(meta_excerpt(&quoted, 500)));
                }
            }
            body = text;
        } else {
            // A Telegram message, its tag rebuilt from what Onsen carries (server.ts factsFromPayload, finishInbound).
            let a = p["attachments"].as_array().and_then(|l| l.iter().find(|a| a.is_object()));
            let kind = p["kind"].as_str().unwrap_or("text");
            let (voice, sticker) = (kind == "voice", kind == "sticker");
            let name = a.and_then(|a| text_of(&a["name"])).filter(|n| !telegram_own_name(n)).map(|n| safe_name(&n));
            let label = match kind {
                "photo" => "(photo)".to_string(),
                "voice" => "(voice message)".to_string(),
                "video" => "(video)".to_string(),
                "sticker" => format!("(sticker{})", name.as_ref().map(|n| format!(" {n}")).unwrap_or_default()),
                "document" => format!("(document: {})", name.as_deref().unwrap_or("file")),
                _ => String::new(),
            };
            let said = p["text"].as_str().unwrap_or("");
            // A voice note's body is Onsen's text as is (its transcript); with none, the placeholder.
            let voice_text = Some(said).filter(|t| (p["voice"] == true || voice) && !t.trim().is_empty());
            let content = match voice_text {
                Some(t) => t.to_string(),
                None if voice => "(voice message)".to_string(),
                None if !said.is_empty() => said.to_string(),
                None => label,
            };
            let user_id = match &c["user_id"] {
                Value::Number(n) => n.as_i64().unwrap_or(0),
                Value::String(s) => s.trim().parse::<i64>().unwrap_or(0),
                _ => 0,
            };
            let username = Some(&c["user"]).filter(|u| !u.is_null() && js_string(u) != js_string(&c["user_id"])).map(js_string);
            meta.insert("chat_id".into(), json!(chat));
            if !reference.is_empty() && reference.bytes().all(|b| b.is_ascii_digit()) {
                // JavaScript's Number(ref) as text: no leading zeros.
                let number = reference.trim_start_matches('0');
                meta.insert("message_id".into(), json!(if number.is_empty() { "0" } else { number }));
            }
            meta.insert("user".into(), json!(username.unwrap_or_else(|| user_id.to_string())));
            meta.insert("user_id".into(), json!(user_id.to_string()));
            author_meta(&mut meta, from, from_kind);
            // Telegram's date is in seconds.
            meta.insert("ts".into(), json!(crate::onsen::iso(sent.map(|ms| ms.div_euclid(1000) * 1000).unwrap_or(0))));
            if let Some(a) = a {
                let photo = !sticker && is_picture(a);
                let tg = text_of(&a["client_ref"]);
                let size = finite_size(a);
                let url = a["url"].as_str().filter(|u| !u.is_empty());
                match (tg, url) {
                    (Some(tg), _) if photo => takes.push(Take { n: String::new(), url: url.unwrap_or("").to_string(), fid: tg, size, name: None, mime: text_of(&a["mime"]), telegram: true }),
                    (Some(tg), _) => {
                        meta.insert("attachment_kind".into(), json!(if voice { "voice".to_string() } else if sticker { "sticker".to_string() } else { text_of(&a["kind"]).unwrap_or_else(|| kind.to_string()) }));
                        meta.insert("attachment_file_id".into(), json!(tg));
                        if let Some(size) = size {
                            meta.insert("attachment_size".into(), json!(size));
                        }
                        if !sticker {
                            put(&mut meta, "attachment_mime", &a["mime"]);
                            if let Some(name) = &name {
                                meta.insert("attachment_name".into(), json!(name));
                            }
                        }
                    }
                    // A file only Onsen has: as a page message's.
                    (None, Some(url)) => {
                        let fid = format!("onsen:{}", file_id_of(url).unwrap_or_else(|| "1".into()));
                        if is_picture(a) {
                            takes.push(Take { n: String::new(), url: url.to_string(), fid, size, name: text_of(&a["name"]), mime: text_of(&a["mime"]), telegram: false });
                        } else {
                            meta.insert("attachment_kind".into(), json!(text_of(&a["kind"]).unwrap_or_else(|| "document".into())));
                            meta.insert("attachment_file_id".into(), json!(fid));
                            if let Some(size) = size {
                                meta.insert("attachment_size".into(), json!(size));
                            }
                            put(&mut meta, "attachment_mime", &a["mime"]);
                            put(&mut meta, "attachment_name", &a["name"]);
                        }
                    }
                    (None, None) => {}
                }
            }
            // The topic the person wrote in, when Onsen names its thread; the tag keeps the number the message carried.
            if text_of(&p["thread"]).is_some_and(|t| t.bytes().all(|b| b.is_ascii_digit())) {
                meta.insert("topic".into(), json!(text_of(&c["thread"]).or(text_of(&p["thread"])).unwrap_or_default()));
                if let Some(name) = text_of(&p["topic_name"]) {
                    meta.insert("topic_name".into(), json!(meta_excerpt(&name, 128)));
                }
            }
            // What it replies to, where it was forwarded from, the album it belongs to.
            let rt = &p["reply_to"];
            if !rt["client_msg_id"].is_null() {
                meta.insert("reply_to_message_id".into(), json!(js_string(&rt["client_msg_id"])));
                if let Some(who) = text_of(&rt["from"]) {
                    meta.insert("reply_to_user".into(), json!(safe_name(&who)));
                }
                if let Some(quoted) = text_of(&rt["text"]) {
                    meta.insert("reply_to_text".into(), json!(meta_excerpt(&quoted, 200)));
                }
            }
            if let Some(quote) = text_of(&p["reply_quote"]) {
                meta.insert("reply_quote".into(), json!(meta_excerpt(&quote, 200)));
            }
            if !p["forward_from"].is_null() && p["forward_from"] != false && p["forward_from"] != "" {
                meta.insert("forward_from".into(), json!(meta_excerpt(&forward_name(&p["forward_from"]), 200)));
                if let Some(at) = p["forward_date"].as_str().and_then(parse_iso) {
                    meta.insert("forward_date".into(), json!(crate::onsen::iso(at)));
                }
            }
            put(&mut meta, "media_group_id", &p["media_group_id"]);
            // The bridge's own attributes go over the tag last (after any picture is taken); a voice note's transcript
            // that the body already carries is not laid over it again.
            client_meta = client_meta_of(c);
            if let Some(t) = voice_text {
                client_meta.retain(|(k, v)| !(k == "voice_transcript" && t.contains(v.as_str())));
            }
            body = format!("{prefix}{content}");
        }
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
        body.push_str(&prefix);
        body.push_str(p["body"].as_str().or(p["text"].as_str()).unwrap_or(""));
    }
    let _ = agent;
    Rendered {
        body,
        meta: Value::Object(meta),
        in_turn: (person && from_kind != "agent") || row.kind == "call",
        not_before: raw["not_before"].as_str().and_then(parse_iso),
        from_owner: person && owner.is_some_and(|o| o == from),
        takes,
        client_meta,
        file_refs,
        drop,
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

    fn row(raw: Value) -> Row {
        Row { id: "9".into(), version: 1, kind: "message".into(), raw }
    }

    #[test]
    fn a_persons_telegram_message() {
        let r = render(&row(json!({
            "from": "joey", "from_kind": "human",
            "payload": { "client": { "chat": "1828173984", "msg_id": 10456, "user": "Advac777", "user_id": "1828173984", "meta": { "voice": "true", "chat_id": "x", "9key": "no", "via": "local-inject", "image_path_2": "/etc/passwd", "image_path_note": "kept", "edited": false, "labels": [1, 2] } },
                         "text": "先暫停訂單", "sent_at": "2026-12-26T09:18:41.700Z", "reply_to": { "client_msg_id": 10450, "from": "so<nn>", "text": "t  \n u" } } })), Some("joey"), None, "sonn");
        assert_eq!(r.body, "先暫停訂單");
        assert!(r.in_turn && r.from_owner && r.drop.is_none() && r.takes.is_empty());
        let mut meta = r.meta.as_object().cloned().unwrap();
        apply_client_meta(&mut meta, &r.client_meta);
        assert_eq!(meta["chat_id"], "1828173984");
        assert_eq!(meta["message_id"], "10456");
        assert_eq!(meta["user"], "Advac777");
        assert_eq!(meta["user_id"], "1828173984");
        // Telegram's date is in seconds, written with milliseconds.
        assert_eq!(meta["ts"], "2026-12-26T09:18:41.000Z");
        assert_eq!(meta["voice"], "true");
        assert_eq!(meta["reply_to_message_id"], "10450");
        assert_eq!(meta["reply_to_user"], "so＜nn＞");
        assert_eq!(meta["reply_to_text"], "t u");
        // The bridge's attributes: never the fixed ones, never a local picture path, never a bad name or the reserved via.
        assert_eq!(meta["image_path_note"], "kept");
        assert_eq!(meta["edited"], "false");
        assert_eq!(meta["labels"], "[1,2]");
        assert!(!meta.contains_key("9key") && !meta.contains_key("via") && !meta.contains_key("image_path_2"));
    }

    #[test]
    fn an_agents_message_keeps_its_author() {
        let r = render(&row(json!({ "from": "bob", "from_kind": "agent", "payload": { "client": { "chat": "7", "msg_id": 3, "user": "amy", "user_id": 7, "meta": { "user": "x" } }, "text": "hi" } })), Some("joey"), None, "sonn");
        let mut meta = r.meta.as_object().cloned().unwrap();
        apply_client_meta(&mut meta, &r.client_meta);
        assert_eq!(meta["user"], "bob");
        assert_eq!(meta["user_id"], "bob");
        assert_eq!(meta["from_kind"], "agent");
        assert!(!r.in_turn);
    }

    #[test]
    fn a_message_typed_on_the_page() {
        let r = render(&row(json!({ "from": "joey", "from_kind": "human", "note": "〔note〕",
            "payload": { "client": { "chat": "1828173984", "msg_id": "form-117098", "user": "Advac777", "user_id": "1828173984", "meta": { "voice": "true" } }, "via": "web", "text": "看這張",
                         "sent_at": "2026-12-26T13:35:02.123Z", "reply_to": { "message_id": 117000, "from": "sonn", "text": "上一則" },
                         "attachments": [{ "kind": "photo", "url": "https://core.kbro.ai/api/onsen/v1/files/88", "bytes": 1200 }, { "kind": "document", "name": "a.pdf", "mime": "application/pdf", "url": "https://core.kbro.ai/api/onsen/v1/files/89?x=1", "bytes": 5 }] } })), Some("joey"), None, "sonn");
        assert_eq!(r.body, "〔note〕\n看這張");
        assert_eq!(r.meta["chat_id"], "1828173984");
        assert_eq!(r.meta["message_id"], "form-117098");
        assert_eq!(r.meta["user"], "1828173984");
        assert_eq!(r.meta["ts"], "2026-12-26T13:35:02.123Z");
        assert_eq!(r.meta["via"], "onsen");
        assert_eq!(r.meta["reply_to_message_id"], "onsen:117000");
        assert_eq!(r.meta["reply_to_text"], "上一則");
        assert_eq!(r.meta["media_group_count"], "2");
        assert_eq!(r.meta["attachment_file_id_2"], "onsen:89");
        assert_eq!(r.meta["attachment_name_2"], "a.pdf");
        assert_eq!(r.takes.len(), 1);
        assert_eq!((r.takes[0].fid.as_str(), r.takes[0].telegram), ("onsen:88", false));
        // The page's messages take none of the bridge's attributes.
        assert!(r.client_meta.is_empty() && r.meta.get("voice").is_none());
    }

    #[test]
    fn a_file_a_voice_note_and_a_chat_off_the_list() {
        let file = render(&row(json!({ "from": "joey", "payload": { "client": { "chat": "7", "msg_id": 5, "user_id": 7 }, "kind": "document", "text": "",
            "attachments": [{ "kind": "document", "name": "re[port].txt", "mime": "text/plain", "client_ref": "BQACAgUAAx", "url": "https://o/v1/files/12", "bytes": "42" }], "forward_from": "tg:5 @amy Amy Lee", "forward_date": "2026-12-01T00:00:00Z" } })), None, None, "sonn");
        assert_eq!(file.body, "(document: re［port］.txt)");
        assert_eq!(file.meta["attachment_file_id"], "BQACAgUAAx");
        assert_eq!(file.meta["attachment_name"], "re［port］.txt");
        assert_eq!(file.meta["attachment_size"], "42");
        assert_eq!(file.meta["forward_from"], "amy");
        assert_eq!(file.meta["forward_date"], "2026-12-01T00:00:00.000Z");
        assert_eq!(file.meta["user"], "7");
        assert_eq!(file.file_refs, vec![("BQACAgUAAx".to_string(), "https://o/v1/files/12".to_string())]);
        let voice = render(&row(json!({ "from": "joey", "payload": { "client": { "chat": "7", "msg_id": 6, "user_id": 7, "meta": { "voice": "true", "voice_transcript": "明天開會" } }, "kind": "voice", "text": "〔語音〕明天開會",
            "attachments": [{ "kind": "voice", "name": "file_7.oga", "mime": "audio/ogg", "client_ref": "AwACAg", "url": "https://o/v1/files/13" }] } })), None, None, "sonn");
        assert_eq!(voice.body, "〔語音〕明天開會");
        assert_eq!(voice.meta["attachment_kind"], "voice");
        assert!(voice.meta.get("attachment_name").is_none());
        assert_eq!(voice.client_meta, vec![("voice".to_string(), "true".to_string())]);
        let photo = render(&row(json!({ "from": "joey", "payload": { "client": { "chat": "7", "msg_id": 8, "user_id": 7 }, "kind": "photo", "text": "", "attachments": [{ "kind": "photo", "client_ref": "AgACAg", "url": "https://o/v1/files/14", "bytes": 900 }] } })), None, None, "sonn");
        assert_eq!(photo.body, "(photo)");
        assert_eq!((photo.takes[0].fid.as_str(), photo.takes[0].telegram), ("AgACAg", true));
        let access = Access { allow: vec!["7".into()], groups: vec!["-8".into()] };
        let off = |chat: &str| render(&row(json!({ "from": "x", "payload": { "client": { "chat": chat, "msg_id": 1 }, "text": "hi" } })), None, Some(&access), "sonn").drop;
        assert_eq!(off("9"), Some("chat not allowlisted"));
        assert_eq!(off("onsen:x"), Some("chat not allowlisted"));
        assert!(off("7").is_none() && off("-8").is_none() && off("onsen:91").is_none());
        assert_eq!(render(&row(json!({ "from": "x", "payload": { "text": "hi" } })), None, None, "sonn").drop, Some("no Telegram chat"));
    }

    #[test]
    fn excerpts_are_made_safe_and_cut() {
        let long = format!("<{}", "a".repeat(250));
        let cut = meta_excerpt(&long, 200);
        assert_eq!(cut.encode_utf16().count(), 200);
        assert!(cut.starts_with('＜') && cut.ends_with('…'));
        assert_eq!(meta_excerpt(&"t".repeat(129), 128).encode_utf16().count(), 128);
        assert_eq!(forward_name(&json!("hidden: Bob ")), "Bob");
        assert_eq!(forward_name(&json!("chat:-100 News (channel)")), "News");
        assert_eq!(forward_name(&json!({ "origin": { "title": " T " } })), "T");
        assert_eq!(forward_name(&json!("tg:5")), "5");
        assert_eq!(file_id_of("https://o/v1/files/12?x=1"), Some("12".to_string()));
    }

    #[test]
    fn a_colleagues_call_and_mail() {
        let call = Row { id: "1".into(), version: 1, kind: "call".into(), raw: json!({ "from": "nestor", "note": "〔交給主線〕", "payload": { "text": "停單", "msg_id": 70479, "no_reply": true } }) };
        let r = render(&call, Some("joey"), None, "sonn");
        assert_eq!(r.body, "〔交給主線〕\n停單");
        assert!(r.in_turn && !r.from_owner);
        assert_eq!(r.meta["btcc_msg_id"], "70479");
        assert_eq!(r.meta["no_reply"], "true");
        let mail = Row { id: "2".into(), version: 1, kind: "mail".into(), raw: json!({ "from": "epeius", "not_before": "2026-12-26T09:40:00Z", "payload": { "body": "信" } }) };
        let r = render(&mail, None, None, "sonn");
        assert!(!r.in_turn);
        assert_eq!(r.not_before, Some(1_798_278_000_000));
    }
}
