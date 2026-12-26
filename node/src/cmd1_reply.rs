//! A6–A7. Reply in the originating chat, topic and (when identified) daemon
//! turn. Take mode keeps local delivery deduplication but has no facts sink.
use super::{clip, entry::string, node, truthy, Asked, Ctl};
use crate::{
    now_ms,
    onsen::{encode, Fail},
};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{atomic::Ordering, Arc, Mutex, Weak},
    time::Duration,
};
use tokio::sync::Mutex as AsyncMutex;

#[derive(Default)]
pub(super) struct Replies {
    allow: Mutex<(Option<i64>, Vec<String>)>,
    facts: Mutex<Facts>,
    aliases: Mutex<Aliases>,
    chats: Mutex<HashMap<String, Weak<AsyncMutex<()>>>>,
}
#[derive(Default)]
struct Facts {
    groups: HashMap<String, Vec<String>>,
    sent: HashSet<String>,
    order: VecDeque<String>,
}
#[derive(Default)]
struct Aliases {
    conversations: HashMap<String, (String, i64)>,
    threads: HashMap<(String, String), (String, i64)>,
}

fn digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

pub(super) fn turn(
    ctl: &Ctl,
    chat: &str,
    id: &str,
    uid: &str,
    web: bool,
    now: i64,
) -> Option<String> {
    if chat.is_empty()
        || uid.is_empty()
        || !(digits(id) || web && id.strip_prefix("form-").is_some_and(digits))
    {
        return None;
    }
    let mut allow = ctl.state.replies.allow.lock().unwrap();
    if allow.0.is_none_or(|at| now - at > 5000) {
        if let Some(file) = ctl.state_dir.as_ref().map(|p| p.join("access.json")) {
            if let Some(data) = std::fs::read(file)
                .ok()
                .and_then(|raw| serde_json::from_slice::<Value>(&raw).ok())
            {
                if let Some(users) = data["allowFrom"].as_array() {
                    allow.1 = users.iter().map(string).collect();
                }
            }
        }
        allow.0 = Some(now)
    }
    allow
        .1
        .iter()
        .any(|s| s == uid)
        .then(|| clip(&format!("daemon:{chat}:{id}"), 120))
}

pub(super) fn fact(ctl: &Ctl, a: &Asked, state: &str, _outcome: Option<&str>) {
    if a.turn.is_none() {
        return;
    }
    let mut f = ctl.state.replies.facts.lock().unwrap();
    let ids = f
        .groups
        .get(&format!("{}\0{}", a.chat, a.reference))
        .cloned()
        .unwrap_or_else(|| vec![a.reference.clone()]);
    for id in ids {
        let key = format!("tg:{}:{}:dlv:{id}:{state}", ctl.agent, a.chat);
        if f.sent.insert(key.clone()) {
            f.order.push_back(key);
            if f.sent.len() > 20_000 {
                for _ in 0..5_000 {
                    let k = f.order.pop_front().unwrap();
                    f.sent.remove(&k);
                }
            }
        }
    }
}

// Reject malformed dates before calling the node's ISO timestamp decoder.
fn sent_ms(iso: &str) -> Option<i64> {
    let iso = iso.trim_matches(node::space);
    let mut s = iso.to_owned();
    if s.len() == 10 {
        s.push_str("T00:00:00Z")
    }
    if !s.is_ascii() || s.len() < 19 || &s[13..14] != ":" || &s[16..17] != ":" {
        return None;
    }
    let n = |a, b| s[a..b].parse::<u32>().ok();
    if !(1..=12).contains(&n(5, 7)?)
        || !(1..=31).contains(&n(8, 10)?)
        || n(11, 13)? > 23
        || n(14, 16)? > 59
        || n(17, 19)? > 59
    {
        return None;
    }
    let mut tail = &s[19..];
    if let Some(f) = tail.strip_prefix('.') {
        let count = f.bytes().take_while(u8::is_ascii_digit).count();
        if count == 0 {
            return None;
        }
        tail = &f[count..];
    }
    if tail != "" && tail != "Z" {
        if !tail.starts_with(['+', '-'])
            || tail.len() != 6
            || &tail[3..4] != ":"
            || tail[1..3].parse::<u8>().ok()? > 23
            || tail[4..].parse::<u8>().ok()? > 59
        {
            return None;
        }
    }
    crate::render::parse_iso(&s)
}

pub(super) fn stale(start: i64, at: Option<&str>) -> Option<String> {
    let sent = at.and_then(sent_ms);
    if sent.is_some_and(|ms| ms >= start - 600_000) {
        return None;
    }
    let ago = sent
        .map(|ms| format!(" {} 分鐘", (start - ms + 30_000) / 60_000))
        .unwrap_or_default();
    Some(format!(
        "沒做：這則 /model 是換版或重開之前{ago}送的，太舊了"
    ))
}
impl Asked {
    pub fn idem(&self, ctl: &Ctl) -> Option<String> {
        // Callback re-entry (without a source command) has no /model scope.
        if self.command.name != "/model" || self.command_id.is_none() {
            return None;
        }
        let id = self
            .command_id
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or(&self.reference);
        let suffix = if self.stale.is_some() {
            "stale".to_owned()
        } else {
            (self.notice.fetch_add(1, Ordering::Relaxed) + 1).to_string()
        };
        Some(format!("c:{}:{}:model:{id}:{suffix}", ctl.agent, self.chat))
    }
}

pub(super) fn queue(ctl: &Ctl, chat: &str) -> Arc<AsyncMutex<()>> {
    let mut chats = ctl.state.replies.chats.lock().unwrap();
    if let Some(q) = chats.get(chat).and_then(Weak::upgrade) {
        return q;
    }
    chats.retain(|_, v| v.strong_count() != 0);
    let q = Arc::new(AsyncMutex::new(()));
    chats.insert(chat.to_owned(), Arc::downgrade(&q));
    q
}

fn numbers(data: &Value, member: &str, chat: &str) -> Vec<String> {
    if chat.is_empty() {
        return Vec::new();
    }
    let mut ids = data["aliases"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|a| a["client"] == "telegram" && a["scope"] == member)
        .filter_map(|a| {
            let (c, n) = a["client_ref"].as_str()?.split_once(':')?;
            (c == chat && digits(n) && !n.starts_with('0')).then(|| n.to_owned())
        })
        .collect::<Vec<_>>();
    ids.sort_by(|a, b| a.len().cmp(&b.len()).then_with(|| a.cmp(b)));
    ids.dedup();
    ids
}

pub(super) async fn group_ref(ctl: &Ctl, chat: &str, id: &str) -> String {
    if let Ok((200, v)) = ctl
        .state
        .member
        .get(&format!("/messages/{}", encode(id)), Duration::from_secs(5))
        .await
    {
        if let Some(n) = numbers(&v, &ctl.agent, chat).into_iter().next() {
            return n;
        }
    }
    format!("onsen:{id}")
}

fn fresh(value: Option<&(String, i64)>) -> Option<String> {
    value
        .filter(|(_, at)| now_ms() - at < 600_000)
        .map(|(s, _)| s.clone())
}

pub(super) async fn conversation(ctl: &Ctl, chat: &str) -> Result<String, Fail> {
    if let Some(id) = chat.strip_prefix("onsen:").filter(|s| digits(s)) {
        return Ok(id.to_owned());
    }
    let aliases = &ctl.state.replies.aliases;
    if let Some(id) = fresh(aliases.lock().unwrap().conversations.get(chat)) {
        return Ok(id);
    }
    match ctl
        .state
        .member
        .get(
            &format!("/v1/conversations/by-chat/{}", encode(chat)),
            Duration::from_secs(5),
        )
        .await?
    {
        (200, v) if !v["data"]["id"].is_null() => {
            let id = string(&v["data"]["id"]);
            aliases
                .lock()
                .unwrap()
                .conversations
                .insert(chat.to_owned(), (id.clone(), now_ms()));
            Ok(id)
        }
        (status, body) => Err(Fail::Refused(status, node::why(status, &body))),
    }
}

fn numeric(s: &str) -> Option<String> {
    if !digits(s) {
        return None;
    }
    let s = s.trim_start_matches('0');
    Some(if s.is_empty() { "0" } else { s }.to_owned())
}

pub(super) async fn thread(ctl: &Ctl, p: &Value, client: &Value, chat: &str) -> Option<String> {
    let aliases = &ctl.state.replies.aliases;
    let cid = string(&p["conversation_id"]);
    if !p["conversation_id"].is_null() {
        aliases
            .lock()
            .unwrap()
            .conversations
            .insert(chat.to_owned(), (cid.clone(), now_ms()));
    }
    let ct = string(&client["thread"]);
    if let Some(own) = numeric(&string(&p["thread"])) {
        if !ct.is_empty() && !p["conversation_id"].is_null() {
            aliases
                .lock()
                .unwrap()
                .threads
                .insert((cid, ct), (own.clone(), now_ms()));
        }
        return Some(own);
    }
    if ct.is_empty() {
        return None;
    }
    let Ok(cid) = conversation(ctl, chat).await else {
        tracing::warn!(
            "{}: connector: the thread of topic {ct} in chat {chat} is not known",
            ctl.agent
        );
        return None;
    };
    let key = (cid.clone(), ct.clone());
    if let Some(id) = fresh(aliases.lock().unwrap().threads.get(&key)) {
        return numeric(&id);
    }
    let path = format!(
        "/v1/conversations/{}/threads?client_thread={}",
        encode(&cid),
        encode(&ct)
    );
    match ctl.state.member.get(&path, Duration::from_secs(5)).await {
        Ok((200, v)) => {
            let items = if v["items"].is_null() {
                &v["data"]["items"]
            } else {
                &v["items"]
            };
            let id = &items[0]["thread"];
            if !truthy(id) {
                return None;
            }
            let id = string(id);
            aliases
                .lock()
                .unwrap()
                .threads
                .insert(key, (id.clone(), now_ms()));
            numeric(&id)
        }
        Err(_) => {
            tracing::warn!(
                "{}: connector: the thread of topic {ct} in chat {chat} is not known",
                ctl.agent
            );
            None
        }
        _ => None,
    }
}

pub(super) fn timeout(s: &str) -> bool {
    let e = s.to_lowercase();
    e.contains("timeout") || e.contains("timed out")
}

pub(super) fn target_topic(a: &Asked) -> Option<&str> {
    a.thread.as_deref().filter(|s| {
        s.parse::<u64>()
            .is_ok_and(|n| (1..=9_007_199_254_740_991).contains(&n))
    })
}

pub(super) async fn written(ctl: &Ctl, a: &Asked, data: &Value) {
    let d = if data["data"].is_null() {
        data
    } else {
        &data["data"]
    };
    let id = if d["message_id"].is_null() {
        &d["id"]
    } else {
        &d["message_id"]
    };
    if id.is_null() {
        return;
    }
    let id = string(id);
    let mut ids = vec![];
    if d["delivery"] != "sent" {
        let end = now_ms() + 3000;
        loop {
            let wait = (end - now_ms()).clamp(500, 5000) as u64;
            if let Ok((200, v)) = ctl
                .state
                .member
                .get(
                    &format!("/messages/{}", encode(&id)),
                    Duration::from_millis(wait),
                )
                .await
            {
                match v["delivery"]["state"].as_str() {
                    Some("sent") => {
                        let chat = if a.chat.starts_with("onsen:") {
                            string(&v["chat"])
                        } else {
                            a.chat.clone()
                        };
                        ids = numbers(&v, &ctl.agent, &chat);
                        break;
                    }
                    Some("failed") => break,
                    _ => {}
                }
            }
            if now_ms() + 150 > end {
                break;
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
    }
    if a.turn.is_some() {
        if let Some(claim) = &a.switch {
            claim.reply(id)
        }
    }
    note_sent(
        ctl,
        &a.chat,
        ids.iter().filter_map(|n| n.parse().ok()).collect(),
        target_topic(a),
    );
}

// Lane topic book supplied by the lanes writer.
fn note_sent(_ctl: &Ctl, _chat: &str, _ids: Vec<u64>, _topic: Option<&str>) {}
