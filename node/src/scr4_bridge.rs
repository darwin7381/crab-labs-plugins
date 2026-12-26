//! A76–A77. The bridge is an external consumer (A72). This fixture runs its
//! pin transitions with a controlled clock and a loopback Telegram endpoint.
//! No pin worker, Telegram credential or pin file belongs to a node.
use crate::{
    onsen::iso,
    scr4_test::{Server, Temp},
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    fs::{self, DirBuilder, OpenOptions},
    io::{self, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::{Path, PathBuf},
    time::Duration,
};

const HOUR: i64 = 3_600_000;
const EDIT: i64 = 5_000;
const CHECK: i64 = 60_000;
const RETRY: i64 = 600_000;

#[derive(Clone, Default, Serialize, Deserialize)]
struct SavedPin {
    message_id: Option<i64>,
    #[serde(default)]
    pinned: bool,
    text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    repinned_at: Option<i64>,
    #[serde(default)]
    pin_given_up: bool,
}

#[derive(Serialize, Deserialize)]
struct Since {
    state: String,
    since: i64,
    at: i64,
}

#[derive(Default, Serialize, Deserialize)]
struct Saved {
    chats: BTreeMap<String, SavedPin>,
    #[serde(skip_serializing_if = "Option::is_none")]
    since: Option<Since>,
}

#[derive(Default)]
struct Slot {
    generation: u64,
    pin: SavedPin,
    want: Option<String>,
    immediate: Option<String>,
    last_edit: i64,
    last_check: i64,
    observed: Option<i64>,
    busy: bool,
    editing: bool,
    timer: Option<i64>,
    retry_at: i64,
}

#[derive(Default, Debug, PartialEq)]
struct Stats {
    sent: u64,
    edits: u64,
    pin_checks: u64,
    stopped: u64,
    errors: u64,
}

struct StatusPin {
    dir: PathBuf,
    now: i64,
    saved: Saved,
    slots: HashMap<String, Slot>,
    generation: u64,
    warned: HashMap<String, i64>,
    log: Vec<String>,
    tracking: bool,
    last_write: i64,
    stats: Stats,
    calls: VecDeque<Call>,
}

fn write_file(file: &Path, bytes: &[u8]) -> io::Result<()> {
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(file.parent().unwrap())?;
    let tmp = file.with_extension(format!("json.{}.tmp", std::process::id()));
    let mut out = OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .mode(0o600)
        .open(&tmp)?;
    out.write_all(bytes)?;
    drop(out);
    fs::rename(tmp, file)
}

fn num(v: &Value) -> Option<i64> {
    v.as_i64().or_else(|| v.as_str()?.parse().ok())
}

fn string(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        _ => v.to_string(),
    }
}

impl StatusPin {
    fn new(dir: &Path, now: i64) -> Self {
        let saved = fs::read(dir.join("status-pin.json"))
            .ok()
            .and_then(|data| serde_json::from_slice(&data).ok())
            .unwrap_or_default();
        let mut pin = Self {
            dir: dir.into(),
            now,
            saved,
            slots: Default::default(),
            generation: 0,
            warned: Default::default(),
            log: vec![],
            tracking: false,
            last_write: 0,
            stats: Default::default(),
            calls: VecDeque::new(),
        };
        pin.restore_unpinned();
        pin
    }

    fn off_file(&self, chat: &str) -> PathBuf {
        let key: String = chat
            .encode_utf16()
            .map(|u| match u {
                45 | 48..=57 => u as u8 as char,
                _ => '_',
            })
            .collect();
        self.dir.join(format!("status-pin-off-{key}.json"))
    }

    fn marker(&mut self, chat: &str) -> Value {
        let path = self.off_file(chat);
        if !path.exists() {
            return Value::Null;
        }
        match fs::read(&path).and_then(|b| serde_json::from_slice(&b).map_err(Into::into)) {
            Ok(marker) => marker,
            Err(e) => {
                self.warn(
                    format!("marker:{chat}"),
                    format!("onsen: could not read {} ({e})", path.display()),
                );
                Value::Null
            }
        }
    }

    fn restore_unpinned(&mut self) {
        if !self.dir.exists() {
            return;
        }
        let entries = match fs::read_dir(&self.dir) {
            Ok(entries) => entries,
            Err(e) => {
                self.log.push(format!(
                    "onsen: could not list status markers in {} ({e})",
                    self.dir.display()
                ));
                return;
            }
        };
        for file in entries.flatten() {
            let name = file.file_name();
            let Some(chat) = name
                .to_str()
                .and_then(|n| n.strip_prefix("status-pin-off-")?.strip_suffix(".json"))
            else {
                continue;
            };
            if chat.is_empty()
                || !chat
                    .bytes()
                    .all(|b| b.is_ascii_digit() || b == b'_' || b == b'-')
                || self.marker(chat)["why"] != "unpinned"
            {
                continue;
            }
            self.forget(chat);
            match fs::remove_file(self.off_file(chat)) {
                Ok(()) => self.log.push(format!("onsen: removed the old unpinned marker in chat {chat}; its status resumes on the next update")),
                Err(e) => self.warn(format!("marker:{chat}"), format!("onsen: could not remove {} ({e})", name.to_string_lossy())),
            }
        }
    }

    fn warn(&mut self, key: String, msg: String) {
        if self.now - self.warned.get(&key).copied().unwrap_or(0) < HOUR {
            return;
        }
        self.warned.insert(key, self.now);
        self.log.push(msg);
    }

    fn persist(&mut self) {
        let file = self.dir.join("status-pin.json");
        if let Err(e) = write_file(&file, &serde_json::to_vec(&self.saved).unwrap()) {
            self.warn(
                "persist".into(),
                format!("onsen: could not write {} ({e})", file.display()),
            );
        }
    }

    fn track(&mut self, state: &str) -> i64 {
        let old = self.saved.since.as_ref();
        let since = old
            .filter(|s| {
                s.state == state
                    && (self.tracking || (self.now - s.at <= 120_000 && s.since <= self.now))
            })
            .map(|s| s.since)
            .unwrap_or(self.now);
        let changed = old.is_none_or(|s| s.state != state || s.since != since);
        self.tracking = true;
        self.saved.since = Some(Since {
            state: state.into(),
            since,
            at: self.now,
        });
        if changed || self.now - self.last_write > 30_000 {
            self.last_write = self.now;
            self.persist();
        }
        since
    }

    fn slot(&mut self, chat: &str) -> &mut Slot {
        self.slots.entry(chat.into()).or_insert_with(|| {
            let pin = self.saved.chats.get(chat).cloned().unwrap_or_default();
            self.generation += 1;
            Slot {
                generation: self.generation,
                observed: pin.message_id.filter(|_| pin.pinned),
                pin,
                ..Default::default()
            }
        })
    }

    fn save(&mut self, chat: &str) {
        let pin = &self.slots[chat].pin;
        if pin.message_id.is_some() {
            self.saved.chats.insert(chat.into(), pin.clone());
        } else {
            self.saved.chats.remove(chat);
        }
        self.persist();
    }

    fn forget(&mut self, chat: &str) {
        self.slots.remove(chat);
        if self.saved.chats.remove(chat).is_some() {
            self.persist();
        }
    }

    fn stop(&mut self, chat: &str, id: Option<i64>, why: &str, text: Option<&str>) {
        #[derive(Serialize)]
        struct Marker<'a> {
            chat: &'a str,
            why: &'a str,
            message_id: Option<i64>,
            at: String,
            #[serde(skip_serializing_if = "Option::is_none")]
            text: Option<&'a str>,
            note: &'a str,
        }
        let note = if why == "dismissed" {
            "The status is off in this chat. Delete this file to start again."
        } else {
            "The next status change sends a new message."
        };
        let file = self.off_file(chat);
        let marker = Marker {
            chat,
            why,
            message_id: id,
            at: iso(self.now),
            text,
            note,
        };
        if let Err(e) = write_file(&file, &serde_json::to_vec_pretty(&marker).unwrap()) {
            self.log
                .push(format!("onsen: could not write {} ({e})", file.display()));
        }
        self.log.push(format!(
            "onsen: status message {} in chat {chat} was {why}. {note}",
            json!(id)
        ));
        self.stats.stopped += 1;
        self.forget(chat);
    }

    fn retry_now(&mut self, chat: &str) {
        if let Some(s) = self.slots.get_mut(chat) {
            s.retry_at = 0;
        }
    }

    fn stop_timers(&mut self) {
        for s in self.slots.values_mut() {
            s.timer = None;
        }
    }

    fn advance(&mut self, ms: i64) {
        self.now += ms;
        let due: Vec<_> = self
            .slots
            .iter()
            .filter(|(_, s)| s.timer.is_some_and(|at| at <= self.now))
            .map(|(chat, _)| chat.clone())
            .collect();
        for chat in due {
            self.slot(&chat).timer = None;
            self.pump(&chat);
        }
    }

    fn update(&mut self, chat: &str, text: &str, immediate: bool) {
        let marker = self.marker(chat);
        match marker["why"].as_str() {
            Some("dismissed") => return self.forget(chat),
            Some("deleted") => {
                self.forget(chat);
                if marker["text"] == text {
                    return;
                }
                let file = self.off_file(chat);
                if let Err(e) = fs::remove_file(&file) {
                    if e.kind() != io::ErrorKind::NotFound {
                        self.warn(
                            format!("marker:{chat}"),
                            format!("onsen: could not remove {} ({e})", file.display()),
                        );
                        return;
                    }
                }
            }
            _ => {}
        }
        let s = self.slot(chat);
        s.want = Some(text.to_string());
        if immediate && s.want != s.pin.text {
            s.immediate = s.want.clone();
        } else if s.want != s.immediate {
            s.immediate = None;
        }
        self.pump(chat);
    }
}

// Each request retains the generation of the slot that issued it. A response
// can arrive after a dismissal or a new pin for the very same chat.
#[derive(Debug)]
struct Call {
    chat: String,
    generation: u64,
    op: Op,
}

#[derive(Debug)]
enum Op {
    Send(String),
    Pin(i64, bool),
    Check(i64),
    Edit(i64, String),
    Delete(i64, Option<Dismiss>),
    Answer(Value, &'static str),
}

#[derive(Debug)]
struct Dismiss {
    member: String,
    uid: String,
    shown_chat: String,
    query: Value,
}

impl StatusPin {
    fn callback(&mut self, member: &str, cq: &Value, access: &Value) {
        let uid = string(&cq["from"]["id"]);
        let message_chat = &cq["message"]["chat"];
        let private = message_chat.is_null() || message_chat["type"] == "private";
        let chat = if message_chat["id"].is_null() {
            uid.clone()
        } else {
            string(&message_chat["id"])
        };
        let allowed = if private {
            access["allowFrom"]
                .as_array()
                .is_some_and(|a| a.iter().any(|v| v == &uid))
        } else {
            let group = &access["groups"][&chat];
            group.is_object()
                && group["allowFrom"]
                    .as_array()
                    .is_none_or(|a| a.is_empty() || a.iter().any(|v| string(v) == uid))
        };
        if !allowed {
            self.issue(&chat, Op::Answer(cq["id"].clone(), "Not authorized."));
        } else if cq["data"] == "opin:off" {
            let id = self.slot(&chat).pin.message_id;
            self.stop(&chat, id, "dismissed", None);
            let done = Dismiss {
                member: member.into(),
                uid,
                shown_chat: if message_chat.get("id").is_none() {
                    "undefined".into()
                } else {
                    message_chat["id"].to_string()
                },
                query: cq["id"].clone(),
            };
            if let Some(id) = id {
                self.issue(&chat, Op::Delete(id, Some(done)));
            } else {
                self.dismissed(&chat, None, done);
            }
        }
    }

    fn dismissed(&mut self, chat: &str, id: Option<i64>, done: Dismiss) {
        self.log.push(format!(
            "{}: status message dismissed by tg:{} in chat {} (message {})",
            done.member,
            done.uid,
            done.shown_chat,
            json!(id)
        ));
        self.issue(chat, Op::Answer(done.query, "不再顯示這則"));
    }

    fn issue(&mut self, chat: &str, op: Op) {
        let generation = self.slots.get(chat).map_or(0, |s| s.generation);
        self.calls.push_back(Call {
            chat: chat.into(),
            generation,
            op,
        });
    }

    fn pump(&mut self, chat: &str) {
        let now = self.now;
        let Some(s) = self.slots.get_mut(chat) else {
            return;
        };
        let Some(text) = &s.want else { return };
        if s.busy {
            return;
        }
        let Some(id) = s.pin.message_id else {
            if now < s.retry_at {
                return;
            }
            s.busy = true;
            let text = text.clone();
            return self.issue(chat, Op::Send(text));
        };
        if s.want == s.pin.text {
            return;
        }
        if now < s.last_edit + EDIT && s.immediate != s.want {
            s.timer.get_or_insert(s.last_edit + EDIT);
            return;
        }
        s.busy = true;
        s.editing = true;
        if now - s.last_check >= CHECK {
            s.last_check = now;
            self.stats.pin_checks += 1;
            self.issue(chat, Op::Check(id));
        } else {
            self.edit(chat, id);
        }
    }

    fn edit(&mut self, chat: &str, id: i64) {
        let s = self.slot(chat);
        s.immediate = None;
        let text = s.want.clone().unwrap();
        self.issue(chat, Op::Edit(id, text));
    }

    fn checked(&mut self, chat: &str, id: i64, top: Option<i64>) {
        let now = self.now;
        let s = self.slot(chat);
        let previous = std::mem::replace(&mut s.observed, top);
        if let Some(top) = top {
            if top == id {
                s.pin.pinned = true;
                s.pin.pin_given_up = false;
            }
            if previous != Some(top) {
                self.log.push(format!("onsen: message {top} is pinned in chat {chat}; continuing to edit status message {id}"));
            }
        } else if s.pin.repinned_at.is_some_and(|at| now - at < 24 * HOUR) {
            if !s.pin.pin_given_up {
                s.pin.pinned = false;
                s.pin.pin_given_up = true;
                self.save(chat);
                self.log.push(format!("onsen: status message {id} in chat {chat} is unpinned again; editing continues, with no re-pin for the rest of the 24 h window"));
            }
        } else {
            let repair = s.pin.pinned || s.pin.pin_given_up;
            if repair {
                s.pin.repinned_at = Some(now);
                self.save(chat);
            }
            return self.issue(chat, Op::Pin(id, repair));
        }
        self.edit(chat, id);
    }

    fn finish(&mut self, call: Call, response: Result<Value, String>) {
        let chat = call.chat.as_str();
        let current = self
            .slots
            .get(chat)
            .is_some_and(|s| s.generation == call.generation);
        let now = self.now;
        match call.op {
            Op::Answer(..) => return,
            Op::Delete(id, callback) => {
                if let Err(e) = response {
                    self.log.push(format!(
                        "onsen: deleting the status message {id} in chat {chat} failed ({e})"
                    ));
                }
                if let Some(done) = callback {
                    self.dismissed(chat, Some(id), done);
                }
                return;
            }
            Op::Send(text) => match response {
                Ok(sent) => {
                    self.stats.sent += 1;
                    let id = num(&sent["message_id"]).unwrap();
                    if !current {
                        return self.issue(chat, Op::Delete(id, None));
                    }
                    let s = self.slot(chat);
                    s.pin.message_id = Some(id);
                    s.pin.text = Some(text);
                    s.last_edit = now;
                    s.last_check = now;
                    self.save(chat);
                    return self.issue(chat, Op::Pin(id, false));
                }
                Err(e) => {
                    self.stats.errors += 1;
                    self.warn(format!("send:{chat}"), format!("onsen: the status message could not be sent in chat {chat} ({e}); tried again in 10 min"));
                    if !current {
                        return;
                    }
                    self.slot(chat).retry_at = now + RETRY;
                }
            },
            Op::Check(id) => {
                if let Err(e) = &response {
                    self.warn(
                        format!("check:{chat}"),
                        format!(
                            "onsen: getChat {chat} failed ({e}); the pin is checked again later"
                        ),
                    );
                }
                if !current {
                    return;
                }
                return match response {
                    Ok(v) => self.checked(chat, id, num(&v["pinned_message"]["message_id"])),
                    Err(_) => self.edit(chat, id),
                };
            }
            Op::Pin(id, repair) => {
                if !current {
                    return;
                }
                let s = self.slot(chat);
                s.pin.pinned = response.is_ok();
                s.pin.pin_given_up = response.is_err() && repair;
                match response {
                    Ok(_) => {
                        s.observed = Some(id);
                        let verb = if repair {"re-pinned"} else {"pinned"};
                        self.log.push(format!("onsen: {verb} status message {id} in chat {chat}"));
                    }
                    Err(e) => self.warn(format!("pin:{chat}"), format!("onsen: pinning the status message {id} in chat {chat} failed ({e}); editing continues")),
                }
                self.save(chat);
                // The initial send has already set text. A pin from checkPin
                // is in the middle of an edit, even if the text changed again.
                if self.slots[chat].editing {
                    return self.edit(chat, id);
                }
            }
            Op::Edit(id, text) => {
                if response.is_ok() {
                    self.stats.edits += 1;
                }
                if !current {
                    return;
                }
                match response {
                    Ok(_) => self.slot(chat).pin.text = Some(text),
                    Err(e) => {
                        let lower = e.to_ascii_lowercase();
                        if [
                            "message to edit not found",
                            "message_id_invalid",
                            "message not found",
                        ]
                        .iter()
                        .any(|p| lower.contains(p))
                        {
                            if self.marker(chat)["why"] == "dismissed" {
                                return self.forget(chat);
                            }
                            let latest = self.slots[chat].want.clone();
                            self.stop(chat, Some(id), "deleted", Some(&text));
                            if let Some(new) = latest.filter(|v| v != &text) {
                                self.update(chat, &new, false);
                            }
                            return;
                        }
                        if lower.contains("message is not modified") {
                            self.slot(chat).pin.text = Some(text);
                        } else {
                            self.stats.errors += 1;
                            self.warn(format!("edit:{chat}"), format!("onsen: editing the status message {id} in chat {chat} failed ({e}); tried again with the next change"));
                        }
                    }
                }
                self.slot(chat).last_edit = now;
                self.save(chat);
            }
        }
        let s = self.slot(chat);
        s.busy = false;
        s.editing = false;
        if s.want != s.pin.text {
            self.pump(chat);
        }
    }
}

impl Call {
    fn wire(&self) -> (&'static str, Value) {
        let chat = &self.chat;
        let kb = json!({"inline_keyboard":[[{"text":"不要顯示這則","callback_data":"opin:off"}]]});
        match &self.op {
            Op::Send(text) => (
                "sendMessage",
                json!({"chat_id":chat,"text":text,"disable_notification":true,"reply_markup":kb}),
            ),
            Op::Pin(id, _) => (
                "pinChatMessage",
                json!({"chat_id":chat,"message_id":id,"disable_notification":true}),
            ),
            Op::Check(_) => ("getChat", json!({"chat_id":chat})),
            Op::Edit(id, text) => (
                "editMessageText",
                json!({"chat_id":chat,"message_id":id,"text":text,"reply_markup":kb}),
            ),
            Op::Delete(id, _) => ("deleteMessage", json!({"chat_id":chat,"message_id":id})),
            Op::Answer(id, text) => (
                "answerCallbackQuery",
                json!({"callback_query_id":id,"text":String::from_utf16_lossy(&text.encode_utf16().take(190).collect::<Vec<_>>())}),
            ),
        }
    }

    // The test uses a fixed, inert path segment. Never read or log a bot token.
    async fn post(&self, server: &Server) -> Result<Value, (String, Option<i64>)> {
        let (method, body) = self.wire();
        let secs = if method == "getChat" { 30 } else { 45 };
        let res = reqwest::Client::builder().no_proxy().build().unwrap()
            .post(format!("{}/botfixture/{method}", server.base))
            .timeout(Duration::from_secs(secs)).json(&body).send().await.map_err(|e| {
                let why = if e.is_timeout() {
                    format!("{method}: no answer from Telegram within {secs} s; it may or may not have been delivered")
                } else { format!("{method}: {}", e.without_url()) };
                (why,None)
            })?;
        let http = res.status().as_u16();
        let data: Value = res.json().await.unwrap_or_default();
        if data["ok"] == true {
            return Ok(data["result"].clone());
        }
        let code = num(&data["error_code"]).unwrap_or(i64::from(http));
        let why = data["description"]
            .as_str()
            .map(String::from)
            .unwrap_or_else(|| format!("HTTP {http}"));
        if method == "editMessageText"
            && data["error_code"] == 400
            && why.to_ascii_lowercase().contains("message is not modified")
        {
            return Ok(json!(true));
        }
        Err((
            format!("{method}: {code} {why}"),
            num(&data["parameters"]["retry_after"]),
        ))
    }
}

const START: i64 = 1_700_000_000_000;
const CHAT: &str = "12";

impl StatusPin {
    fn answer(&mut self, method: &str, value: Result<Value, &str>) -> Value {
        let call = self.calls.pop_front().expect("pending request");
        let (name, body) = call.wire();
        assert_eq!(method, name);
        self.finish(call, value.map_err(str::to_string));
        body
    }

    fn ok(&mut self, method: &str) -> Value {
        self.answer(method, Ok(json!(true)))
    }

    fn send_first(&mut self) {
        self.update(CHAT, "A", false);
        self.answer("sendMessage", Ok(json!({"message_id":45})));
        assert!(!self.saved.chats[CHAT].pinned);
        self.ok("pinChatMessage");
    }

    fn dismiss(&mut self) {
        self.callback(
            "ada",
            &json!({"id":"x","data":"opin:off","from":{"id":12}}),
            &json!({"allowFrom":["12"]}),
        );
    }
}

#[test]
fn a76_dismiss_persists_before_delete_and_survives_both_failure_and_restart() {
    use std::os::unix::fs::PermissionsExt;
    let root = Temp::new();
    let path = root.as_ref().join("pins/ada");
    let mut p = StatusPin::new(&path, START);
    p.send_first();
    p.dismiss();
    let marker = p.marker(CHAT);
    assert_eq!(
        marker,
        json!({"chat":"12","why":"dismissed","message_id":45,"at":iso(START),"note":"The status is off in this chat. Delete this file to start again."})
    );
    assert_eq!(
        fs::metadata(p.off_file(CHAT)).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert_eq!(
        fs::metadata(&path).unwrap().permissions().mode() & 0o777,
        0o700
    );
    assert!(p.slots.is_empty() && p.saved.chats.is_empty());
    assert_eq!(
        p.answer("deleteMessage", Err("forbidden"))["message_id"],
        45
    );
    assert_eq!(
        p.ok("answerCallbackQuery"),
        json!({"callback_query_id":"x","text":"不再顯示這則"})
    );
    p.update(CHAT, "B", true);
    assert!(p.calls.is_empty());
    let mut p = StatusPin::new(&path, START + 1);
    p.update(CHAT, "C", false);
    assert!(p.calls.is_empty());
}

#[test]
fn a76_access_precedes_dismissal_and_marker_errors_never_keep_a_slot() {
    let root = Temp::new();
    let mut p = StatusPin::new(root.as_ref(), START);
    let cq = json!({"id":"c","data":"opin:off","from":{"id":8},"message":{"chat":{"id":-9,"type":"group"}}});
    for access in [
        Value::Null,
        json!({"allowFrom":["8"]}),
        json!({"groups":{"-9":{"allowFrom":[9]}}}),
    ] {
        p.callback("ada", &cq, &access);
        assert_eq!(p.ok("answerCallbackQuery")["text"], "Not authorized.");
        assert!(!p.off_file("-9").exists());
    }
    for users in [json!([]), json!([8])] {
        p.callback("ada", &cq, &json!({"groups":{"-9":{"allowFrom":users}}}));
        assert_eq!(p.ok("answerCallbackQuery")["text"], "不再顯示這則");
    }
    p.send_first();
    fs::create_dir(p.off_file(CHAT)).unwrap();
    p.dismiss();
    assert!(p.slots.is_empty() && p.saved.chats.is_empty());
    assert_eq!(p.ok("deleteMessage")["message_id"], 45);
    assert_eq!(
        p.off_file("-99🌏"),
        root.as_ref().join("status-pin-off--99__.json")
    );
}

#[test]
fn a76_restore_only_unpinned_and_coalesce_malformed_marker_warnings() {
    let root = Temp::new();
    let mut p = StatusPin::new(root.as_ref(), START);
    p.send_first();
    for (id, why) in [(CHAT, "unpinned"), ("2", "deleted"), ("3", "dismissed")] {
        fs::write(p.off_file(id), json!({"why":why,"text":"A"}).to_string()).unwrap();
    }
    fs::write(p.off_file("4"), "{").unwrap();
    let mut p = StatusPin::new(root.as_ref(), START);
    assert!(!p.off_file(CHAT).exists());
    assert!(p.saved.chats.is_empty());
    p.update("2", "A", false);
    p.update("3", "B", true);
    assert!(p.calls.is_empty());
    assert!(p.off_file("2").exists() && p.off_file("3").exists());
    p.update("2", "B", false);
    assert_eq!(
        p.answer("sendMessage", Ok(json!({"message_id":50})))["text"],
        "B"
    );
    assert!(!p.off_file("2").exists());
    p.marker("4");
    p.advance(HOUR - 1);
    p.marker("4");
    assert_eq!(
        p.log
            .iter()
            .filter(|l| l.contains("could not read"))
            .count(),
        1
    );
    p.advance(1);
    p.marker("4");
    assert_eq!(
        p.log
            .iter()
            .filter(|l| l.contains("could not read"))
            .count(),
        2
    );
}

#[test]
fn a76_since_writes_after_thirty_seconds_and_carries_at_two_minutes_inclusive() {
    for age in [120_000, 120_001] {
        let root = Temp::new();
        let mut p = StatusPin::new(root.as_ref(), START);
        assert_eq!(p.track("idle"), START);
        p.advance(30_000);
        assert_eq!(p.track("idle"), START);
        assert_eq!(p.last_write, START);
        assert_eq!(p.saved.since.as_ref().unwrap().at, START + 30_000);
        p.advance(1);
        p.track("idle");
        assert_eq!(p.last_write, START + 30_001);
        let now = p.now + age;
        let mut p = StatusPin::new(root.as_ref(), now);
        assert_eq!(p.track("idle"), if age == 120_000 { START } else { now });
        assert_eq!(p.track("running"), now);
    }
}

#[tokio::test]
async fn a77_silent_send_pin_and_one_edit_for_the_latest_text() {
    let root = Temp::new();
    let mut p = StatusPin::new(root.as_ref(), START);
    let server = Server::new([
        (200,json!({"ok":true,"result":{"message_id":45}})),
        (200,json!({"ok":true,"result":true})),
        (400,json!({"ok":false,"error_code":400,"description":"message is not modified"})),
        (429,json!({"ok":false,"error_code":429,"description":"wait","parameters":{"retry_after":12}})),
    ]).await;
    p.update(CHAT, "A", false);
    for _ in 0..2 {
        let call = p.calls.pop_front().unwrap();
        let reply = call.post(&server).await.unwrap();
        p.finish(call, Ok(reply));
    }
    p.update(CHAT, "B", false);
    p.advance(4_999);
    p.update(CHAT, "C", false);
    assert!(p.calls.is_empty());
    p.advance(1);
    let call = p.calls.pop_front().unwrap();
    let reply = call.post(&server).await.unwrap();
    p.finish(call, Ok(reply));
    p.update(CHAT, "C", true);
    assert!(p.calls.is_empty());
    assert_eq!(
        p.stats,
        Stats {
            sent: 1,
            edits: 1,
            ..Default::default()
        }
    );
    let calls = server.calls();
    assert_eq!(calls.len(), 3);
    assert!(calls.iter().all(|(m, ..)| m == axum::http::Method::POST));
    assert_eq!(calls[0].1, "/botfixture/sendMessage");
    assert_eq!(calls[0].2["disable_notification"], true);
    assert_eq!(calls[1].1, "/botfixture/pinChatMessage");
    assert_eq!(
        calls[1].2,
        json!({"chat_id":"12","message_id":45,"disable_notification":true})
    );
    assert_eq!(calls[2].1, "/botfixture/editMessageText");
    assert_eq!(calls[2].2["text"], "C");
    assert_eq!(calls[2].2["reply_markup"], calls[0].2["reply_markup"]);
    assert_eq!(
        calls[2].2["reply_markup"]["inline_keyboard"][0][0]["callback_data"],
        "opin:off"
    );
    p.update(CHAT, "D", true);
    let call = p.calls.pop_front().unwrap();
    let (err, after) = call.post(&server).await.unwrap_err();
    assert_eq!(after, Some(12));
    p.finish(call, Err(err));
    p.advance(5_000);
    assert_eq!(p.ok("editMessageText")["text"], "D");
}

#[test]
fn a77_failed_repair_spends_the_day_and_never_replaces_another_pin() {
    let root = Temp::new();
    let mut p = StatusPin::new(root.as_ref(), START);
    p.send_first();
    p.advance(CHECK);
    p.update(CHAT, "B", false);
    p.answer("getChat", Ok(json!({})));
    let repair_at = p.now;
    assert_eq!(p.saved.chats[CHAT].repinned_at, Some(repair_at));
    p.update(CHAT, "C", true);
    p.answer("pinChatMessage", Err("refused"));
    assert!(p.saved.chats[CHAT].pin_given_up);
    assert_eq!(p.ok("editMessageText")["text"], "C");
    let mut p = StatusPin::new(root.as_ref(), repair_at + 24 * HOUR - 1);
    p.update(CHAT, "D", false);
    p.answer("getChat", Ok(json!({})));
    assert_eq!(p.ok("editMessageText")["message_id"], 45);
    for text in ["E", "F"] {
        p.advance(CHECK);
        p.update(CHAT, text, false);
        p.answer("getChat", Ok(json!({"pinned_message":{"message_id":66}})));
        assert_eq!(p.ok("editMessageText")["message_id"], 45);
    }
    assert_eq!(
        p.log
            .iter()
            .filter(|l| l.contains("message 66 is pinned"))
            .count(),
        1
    );
    p.advance(CHECK);
    p.update(CHAT, "G", false);
    p.answer("getChat", Ok(json!({})));
    assert_eq!(p.ok("pinChatMessage")["message_id"], 45);
    p.ok("editMessageText");
    assert!(p.saved.chats[CHAT].pinned && !p.saved.chats[CHAT].pin_given_up);
}

#[test]
fn a77_deleted_waits_for_new_text_including_a_change_during_the_edit() {
    for during in [false, true] {
        let root = Temp::new();
        let mut p = StatusPin::new(root.as_ref(), START);
        p.send_first();
        p.update(CHAT, "B", true);
        if during {
            p.update(CHAT, "C", false);
        }
        p.answer("editMessageText", Err("MESSAGE_ID_INVALID"));
        if !during {
            assert_eq!(p.marker(CHAT)["text"], "B");
            p.update(CHAT, "B", true);
            assert!(p.calls.is_empty());
            p.update(CHAT, "C", false);
        }
        assert_eq!(
            p.answer("sendMessage", Ok(json!({"message_id":46})))["text"],
            "C"
        );
        assert_eq!(p.ok("pinChatMessage")["message_id"], 46);
        assert_eq!(p.stats.stopped, 1);
    }
}

#[test]
fn a77_dismissal_during_send_discards_late_id_and_cancels_old_timer() {
    let root = Temp::new();
    let mut p = StatusPin::new(root.as_ref(), START);
    p.update(CHAT, "A", false);
    let send = p.calls.pop_front().unwrap();
    p.dismiss();
    p.ok("answerCallbackQuery");
    p.finish(send, Ok(json!({"message_id":45})));
    assert_eq!(p.ok("deleteMessage")["message_id"], 45);
    assert!(p.calls.is_empty());
    fs::remove_file(p.off_file(CHAT)).unwrap();
    p.send_first();
    p.update(CHAT, "B", false);
    p.stop_timers();
    p.advance(EDIT);
    assert!(p.calls.is_empty());
    p.update(CHAT, "C", false);
    p.dismiss();
    p.answer("editMessageText", Err("message not found"));
    p.ok("deleteMessage");
    assert_eq!(p.marker(CHAT)["why"], "dismissed");
}

#[test]
fn a77_no_independent_retry_and_failed_check_does_not_block_an_edit() {
    let root = Temp::new();
    let mut p = StatusPin::new(root.as_ref(), START);
    p.update(CHAT, "A", false);
    p.answer("sendMessage", Err("failed"));
    p.advance(RETRY - 1);
    p.update(CHAT, "B", false);
    p.advance(1);
    assert!(p.calls.is_empty());
    p.update(CHAT, "C", false);
    p.answer("sendMessage", Err("failed"));
    p.retry_now(CHAT);
    assert!(p.calls.is_empty());
    p.send_first();
    p.advance(CHECK);
    p.update(CHAT, "D", false);
    p.answer("getChat", Err("gone"));
    p.answer("editMessageText", Err("Message is not modified"));
    assert_eq!(p.stats.errors, 2);
    assert_eq!(p.slots[CHAT].pin.text.as_deref(), Some("D"));
}
