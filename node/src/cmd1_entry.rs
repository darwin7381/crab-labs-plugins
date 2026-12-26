//! A4–A6. Only a command candidate leaves the actor for authorization. All
//! other messages continue through the normal direct path in the same pass.
use super::{
    authorized,
    claim::{self, Switch},
    handlers, keyboard, node, parse, reply, truthy, Asked, Command, Ctl, CONTROL, SERVER,
    SHARED_TUI,
};
use crate::{
    agent::Msg,
    now_ms,
    onsen::{encode, Row},
};
use futures_util::FutureExt;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    panic::AssertUnwindSafe,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::{mpsc, Mutex as AsyncMutex};

#[derive(Default)]
pub(super) struct Intake {
    busy: Mutex<HashSet<String>>,
    kinds: Mutex<HashMap<String, Arc<AsyncMutex<Option<(String, i64)>>>>>,
}

pub(super) fn string(s: &Value) -> String {
    match s {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        v => v.to_string(),
    }
}

fn person(row: &Row) -> bool {
    row.kind == "message" || truthy(&row.raw["message_id"])
}
fn recognized(ctl: &Ctl, name: &str) -> bool {
    SERVER.contains(&name)
        || name == "/model"
        || ctl.enabled() && (SHARED_TUI.contains(&name) || CONTROL.contains(&name))
}

fn candidate(row: &Row) -> Option<Command> {
    if !person(row)
        || matches!(row.kind.as_str(), "person_edit" | "edit")
        || row.raw["from"] == row.raw["member"]
            && matches!(row.kind.as_str(), "self" | "keepwarm" | "resume")
    {
        return None;
    }
    let p = &row.raw["payload"];
    let text = p["text"].as_str()?;
    if !text.trim_start_matches(node::space).starts_with('/') && p["kind"] != "command" {
        return None;
    }
    let note = &row.raw["note"];
    if truthy(note) || truthy(&row.raw["half_done"]) {
        let mut parts = vec![];
        if truthy(note) {
            parts.push(string(note))
        }
        if truthy(&row.raw["half_done"]) {
            parts.push("上一回合被打斷，接著做。".into())
        }
        parts.push(text.to_owned());
        return parse(&parts.join("\n"));
    }
    parse(text)
}

// A group's message number belongs to the receiving bot. Until resolved,
// use the connector's Onsen reference so render can check the allowlist.
pub fn group_client(mut row: Row) -> Row {
    let p = &row.raw["payload"];
    if !p["message_id"].is_null()
        && p["client"]["msg_id"].is_null()
        && string(&p["client"]["chat"]).starts_with('-')
        && candidate(&row).is_some()
    {
        let id = string(&p["message_id"]);
        row.raw["payload"]["client"]["msg_id"] = json!(format!("onsen:{id}"));
    }
    row
}

pub fn intercept(
    ctl: Option<&Arc<Ctl>>,
    row: &Row,
    dropped: Option<&str>,
    tx: &mpsc::Sender<Msg>,
) -> bool {
    let Some(ctl) = ctl else { return false };
    if claim::owned(ctl, &row.id)
        || ctl
            .state
            .intake
            .busy
            .lock()
            .unwrap()
            .contains(&format!("item:{}", row.id))
    {
        return true;
    }
    let bare = row.kind == "control" && !person(row);
    let command = if bare {
        None
    } else {
        if dropped.is_some() {
            return false;
        }
        let Some(cmd) = candidate(row) else {
            return false;
        };
        if !recognized(ctl, &cmd.name) {
            return false;
        }
        Some(cmd)
    };
    let own = format!("item:{}", row.id);
    if !ctl.state.intake.busy.lock().unwrap().insert(own.clone()) {
        return true;
    }
    let (ctl, mut row, tx) = (ctl.clone(), row.clone(), tx.clone());
    tokio::spawn(async move {
        let work = async {
            if let Some(cmd) = command {
                command_row(&ctl, &tx, &mut row, cmd).await
            } else {
                if let Some(switch) = Switch::take(&ctl, &tx, &row).await {
                    let applied = AssertUnwindSafe(keyboard::route(&ctl, &row, &switch))
                        .catch_unwind()
                        .await
                        .unwrap_or(false);
                    switch.settled(applied).await;
                }
                true
            }
        };
        let handled = AssertUnwindSafe(work)
            .catch_unwind()
            .await
            .unwrap_or_else(|_| {
                tracing::error!("{}: command task failed", ctl.agent);
                true
            });
        ctl.state.intake.busy.lock().unwrap().remove(&own);
        let rows = if handled { Vec::new() } else { vec![row] };
        let _ = tx.send(Msg::CommandDone(rows)).await;
    });
    true
}

async fn lookup_kind(ctl: &Ctl, sender: &str) -> String {
    let lookup = ctl
        .state
        .intake
        .kinds
        .lock()
        .unwrap()
        .entry(sender.to_owned())
        .or_default()
        .clone();
    let mut cached = lookup.lock().await;
    if let Some((kind, retry_at)) = &*cached {
        if !kind.is_empty() || now_ms() < *retry_at {
            return kind.clone();
        }
    }
    let path = format!("/v1/members/{}", encode(sender));
    let kind = match ctl.state.member.get(&path, Duration::from_secs(5)).await {
        Ok((200, body)) => {
            let data = if body["data"].is_null() {
                &body
            } else {
                &body["data"]
            };
            data["kind"]
                .as_str()
                .filter(|k| matches!(*k, "human" | "guest" | "agent" | "system"))
                .unwrap_or_default()
                .to_owned()
        }
        _ => String::new(),
    };
    *cached = Some((kind.clone(), now_ms() + 30_000));
    kind
}

struct Busy<'a>(&'a Mutex<HashSet<String>>, String);
impl Drop for Busy<'_> {
    fn drop(&mut self) {
        self.0.lock().unwrap().remove(&self.1);
    }
}

struct Resume<'a>(&'a Ctl, bool);
impl Drop for Resume<'_> {
    fn drop(&mut self) {
        if self.1 {
            handlers::resume_after_clear(self.0)
        }
    }
}

async fn command_row(
    ctl: &Arc<Ctl>,
    tx: &mpsc::Sender<Msg>,
    row: &mut Row,
    command: Command,
) -> bool {
    let raw = &row.raw;
    let p = &raw["payload"];
    let sender = raw["from"]
        .as_str()
        .or_else(|| p["from"].as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let supplied = p["from_kind"].as_str().or_else(|| {
        (row.kind == "message")
            .then(|| raw["from_kind"].as_str())
            .flatten()
    });
    let kind = match (supplied, &sender) {
        (Some(kind), _) => kind.to_string(),
        (None, Some(s)) => lookup_kind(ctl, s).await,
        _ => String::new(),
    };
    if matches!(kind.as_str(), "agent" | "system") && (row.kind == "message" || sender.is_some()) {
        row.raw["from_kind"] = json!(kind);
        return false;
    }
    let id = p
        .get("message_id")
        .map(|m| {
            if m.is_null() {
                "null".into()
            } else {
                string(m)
            }
        })
        .unwrap_or_else(|| "undefined".into());
    let web;
    let client = if p["client"].is_object() {
        &p["client"]
    } else {
        web = json!({"chat":format!("onsen:{}",string(&p["conversation_id"])),"msg_id":format!("form-{id}"),"user":p["from"]});
        &web
    };
    let chat = string(&client["chat"]);
    let reference = if chat.starts_with('-') && !p["message_id"].is_null() {
        reply::group_ref(ctl, &chat, &id).await
    } else {
        string(&client["msg_id"])
    };
    let key = format!("{chat}:{reference}");
    let busy = &ctl.state.intake.busy;
    if !busy.lock().unwrap().insert(key.clone()) {
        return true;
    }
    let user_id = string(&client["user_id"]);
    let released = row.kind == "message"
        && command.name != "/clear"
        && handlers::release_quiet(ctl, &key, sender.as_deref(), &user_id, &id);
    let _resume = Resume(ctl, released);
    let _guard = Busy(busy, key.clone());
    let thread = reply::thread(ctl, p, client, &chat).await;
    let Some(place) = authorized(&ctl.state.member, ctl, &chat, sender.as_deref(), &command).await
    else {
        if chat.starts_with('-') {
            row.raw["payload"]["client"]["msg_id"] = json!(reference);
        }
        return false;
    };
    let Some(switch) = Switch::take(ctl, tx, row).await else {
        tracing::warn!("{}: command item not available", ctl.agent);
        return true;
    };
    let turn = reply::turn(
        ctl,
        &chat,
        &reference,
        &user_id,
        p["via"] == "web",
        now_ms(),
    );
    let sent_at = p["sent_at"].as_str().map(str::to_owned);
    let stale = if command.name == "/model" {
        reply::stale(node::origin().0, sent_at.as_deref())
    } else {
        None
    };
    let a = Asked {
        command,
        place,
        original: p["text"]
            .as_str()
            .unwrap_or("")
            .trim_matches(node::space)
            .to_owned(),
        chat,
        reference,
        user: string(&client["user"]),
        user_id,
        thread,
        streams: 0,
        turn,
        sender,
        command_id: Some(id),
        sent_at,
        switch: Some(switch.clone()),
        notice: Default::default(),
        stale,
        member_hook: None,
    };
    reply::fact(ctl, &a, "delivered", None);
    let result = AssertUnwindSafe(super::run(&ctl.state.member, ctl, &a))
        .catch_unwind()
        .await;
    if !matches!(result, Ok(false)) {
        reply::fact(
            ctl,
            &a,
            "turn_end",
            Some(if result.is_ok() { "done" } else { "failed" }),
        );
    }
    switch.settled(matches!(result, Ok(true))).await;
    if matches!(result, Ok(true)) {
        handlers::finish_inbound(ctl, [&key, &format!("item:{}", row.id)]).await;
    }
    if matches!(result, Ok(false)) {
        if a.chat.starts_with('-') {
            row.raw["payload"]["client"]["msg_id"] = json!(a.reference);
        }
        return false;
    }
    true
}

// Re-served local items have no main session binding and take one at a time.
// Keep the existing batching of completed non-command items unchanged.
pub fn replay(ctl: Option<&Arc<Ctl>>, rows: Vec<Row>, tx: &mpsc::Sender<Msg>) -> Vec<Row> {
    let Some(ctl) = ctl else { return rows };
    let mut others = Vec::new();
    for row in rows {
        if !(row.kind == "control" && !person(&row))
            && !candidate(&row).is_some_and(|c| recognized(ctl, &c.name))
        {
            others.push(row);
            continue;
        }
        let key = format!("item:{}", row.id);
        if claim::owned(ctl, &row.id) || !ctl.state.intake.busy.lock().unwrap().insert(key.clone())
        {
            continue;
        }
        let (ctl, tx) = (ctl.clone(), tx.clone());
        tokio::spawn(async move {
            if let Some(claim) = Switch::take(&ctl, &tx, &row).await {
                claim.settled(true).await;
            }
            ctl.state.intake.busy.lock().unwrap().remove(&key);
        });
    }
    others
}
