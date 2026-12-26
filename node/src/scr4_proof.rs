//! A90. Independent evidence for one command. c3's bounded line readers
//! supply offsets and complete records (A27 selected fields for oversized
//! post-press rows). No transcript is followed beyond the bound main.
#![allow(dead_code)]
use crate::{
    scr4_commands::truthy,
    scr4_models::{at, main_source, valid_id, Mark, Model, Record, Selection},
};
use std::collections::HashMap;

pub(crate) struct Appended<'a> {
    pub end: &'a Mark,
    pub opened_ino: Option<u64>,
    pub scanned: u64,
    pub rows: &'a [Record],
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Queue {
    Pending,
    Ours,
    Changed,
}

pub(crate) struct Submission {
    initial_inode: Option<u64>,
    scanned: u64,
    state: Queue,
}
impl Submission {
    pub fn new(before: &Mark) -> Self {
        Self {
            initial_inode: before.ino,
            scanned: before.size,
            state: Queue::Pending,
        }
    }
    pub fn inspect(&mut self, batch: Appended<'_>, sid: &str, command: &str) -> Queue {
        let end = batch.end;
        if self.initial_inode.is_some() && self.initial_inode != end.ino
            || end.size < self.scanned
            || self.state == Queue::Changed
        {
            return Queue::Changed;
        }
        if end.ino.is_none() {
            return Queue::Pending;
        }
        if batch.opened_ino != end.ino {
            return Queue::Changed;
        }
        for row in batch.rows {
            let Some(r) = &row.data else { continue };
            if r["type"] != "queue-operation" || r["sessionId"] != sid || truthy(&r["isSidechain"])
            {
                continue;
            }
            if self.state == Queue::Ours || r["operation"] != "enqueue" || r["content"] != command {
                self.state = Queue::Changed;
                return Queue::Changed;
            }
            self.state = Queue::Ours;
        }
        self.scanned = batch.scanned;
        if self.scanned == end.size {
            self.state
        } else {
            Queue::Pending
        }
    }
}

/// Newest first, within the final eight MiB.
pub(crate) fn request_since(rows: &[Record], sid: &str, since: i64) -> bool {
    for row in rows {
        let Some(r) = &row.data else { continue };
        let Some(t) = at(r) else { continue };
        if t < since - 5_000 {
            break;
        }
        if r["sessionId"] != sid || truthy(&r["isSidechain"]) {
            continue;
        }
        if t > since && (r["type"] == "assistant" || r["type"] == "api-request" && main_source(r)) {
            return true;
        }
    }
    false
}

struct Request {
    key: Option<String>,
    model: Option<String>,
    at: i64,
    start: u64,
}
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Exchange {
    pub model: Model,
    pub start: u64,
    pub request_ref: String,
}

/// Can only contribute evidence if there was a recorded press. Normal
/// run-now model commands in the fixed connector never invent one.
pub(crate) struct Press {
    pressed: i64,
    sid: String,
    inode: Option<u64>,
    scanned: u64,
    request: Option<Request>,
    assistants: HashMap<String, Exchange>,
    reply: Option<Exchange>,
    invalid: bool,
}
impl Press {
    pub fn new(mark: &Mark, sid: &str, pressed: i64) -> Self {
        Self {
            pressed,
            sid: sid.into(),
            inode: mark.ino,
            scanned: mark.size,
            request: None,
            assistants: HashMap::new(),
            reply: None,
            invalid: mark.sid() != sid || !mark.path.ends_with(".jsonl"),
        }
    }

    pub fn next(&mut self, batch: Appended<'_>, until: i64) -> Option<&Exchange> {
        let end = batch.end;
        if self.invalid || self.inode.is_some() && self.inode != end.ino || end.size < self.scanned
        {
            self.invalid = true;
            return None;
        }
        if end.size == self.scanned || end.ino.is_none() {
            return self.reply.as_ref();
        }
        self.inode = end.ino;
        if batch.opened_ino != self.inode {
            self.invalid = true;
            return None;
        }
        for line in batch.rows {
            let Some(r) = &line.data else { continue };
            if r["sessionId"] != self.sid
                || truthy(&r["isSidechain"])
                || truthy(&r["agentId"])
                || truthy(&r["isApiErrorMessage"])
            {
                continue;
            }
            let Some(time) = at(r).filter(|t| *t >= self.pressed && *t <= until) else {
                continue;
            };
            if r["type"] == "api-request" && r["querySource"] == "repl_main_thread" {
                if self
                    .request
                    .as_ref()
                    .is_none_or(|v| (time, line.start) < (v.at, v.start))
                {
                    self.request = Some(Request {
                        key: r["id"].as_str().map(String::from),
                        model: r["params"]["model"].as_str().map(String::from),
                        at: time,
                        start: line.start,
                    });
                }
            } else if r["type"] == "assistant" && main_source(r) {
                let Some(key) = r["requestRef"].as_str().filter(|s| !s.is_empty()) else {
                    continue;
                };
                let Some(id) = r["message"]["model"].as_str().filter(|s| valid_id(s)) else {
                    continue;
                };
                if self
                    .assistants
                    .get(key)
                    .is_none_or(|v| line.start < v.start)
                {
                    self.assistants.insert(
                        key.into(),
                        Exchange {
                            model: Model::command(
                                Selection {
                                    id: id.into(),
                                    default: false,
                                },
                                time,
                            ),
                            start: line.start,
                            request_ref: key.into(),
                        },
                    );
                }
            }
        }
        self.scanned = batch.scanned;
        if self.scanned < end.size {
            return None;
        }
        self.reply = self.request.as_ref().and_then(|v| {
            let linked = self.assistants.get(v.key.as_ref()?)?;
            (v.at > self.pressed
                && linked.model.at >= v.at
                && linked.model.selection.id == *v.model.as_ref()?)
            .then(|| linked.clone())
        });
        self.reply.as_ref()
    }
}

pub(crate) fn fresh_toast(before: &str, after: &str, toast: &str, command: &str) -> bool {
    let prompt = format!("❯ {command}");
    let counts = |text: &str| {
        let (mut lines, mut pairs) = (0, 0);
        let mut prompt_last = false;
        for row in text.split('\n') {
            let line = row.trim();
            let line = line
                .strip_prefix('⎿')
                .filter(|s| s.starts_with(char::is_whitespace))
                .map(str::trim_start)
                .unwrap_or(line);
            if line.is_empty() {
                continue;
            }
            if line == toast {
                lines += 1;
                if prompt_last {
                    pairs += 1;
                }
            }
            prompt_last = line == prompt;
        }
        (lines, pairs)
    };
    let (old, pairs) = counts(before);
    let (live, new_pairs) = counts(after);
    live > old || new_pairs > pairs
}

fn command_pair(body: &str, name: &str, args: &str) -> bool {
    let Some((head, rest)) = body
        .strip_prefix("<command-name>")
        .and_then(|s| s.split_once("</command-name>"))
    else {
        return false;
    };
    if head != name || head.is_empty() || head.contains('<') {
        return false;
    }
    let Some((message, rest)) = rest
        .trim_start()
        .strip_prefix("<command-message>")
        .and_then(|s| s.split_once("</command-message>"))
    else {
        return false;
    };
    !message.contains('<')
        && !args.contains('<')
        && rest
            .trim_start()
            .strip_prefix("<command-args>")
            .and_then(|s| s.strip_suffix("</command-args>"))
            == Some(args)
}

fn word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}
fn starts_word(text: &str, prefix: &str) -> bool {
    text.strip_prefix(prefix)
        .is_some_and(|tail| !tail.starts_with(word))
}

/// C3 supplies the final one MiB, complete records newest first. A matching
/// command with an invalid output is decisive and cannot reuse an older hit.
pub(crate) fn control_output(
    mark: &Mark,
    rows: &[Record],
    sid: &str,
    command: &str,
    since: i64,
    until: i64,
) -> Option<String> {
    if mark.sid() != sid || !mark.path.ends_with(".jsonl") {
        return None;
    }
    let (name, args) = command.split_once(' ').unwrap_or((command, ""));
    let mut output: Option<(&str, bool, Option<&str>)> = None;
    for row in rows {
        let Some(r) = &row.data else {
            output = None;
            continue;
        };
        if r["sessionId"] != sid
            || truthy(&r["isSidechain"])
            || truthy(&r["isApiErrorMessage"])
            || !main_source(r)
        {
            continue;
        }
        let local =
            r["type"] == "system" && r["subtype"] == "local_command" && r["level"] == "info";
        if !local && r["type"] != "user" && r["type"] != "assistant" {
            continue;
        }
        let Some(t) = at(r).filter(|t| *t <= until) else {
            output = None;
            continue;
        };
        if t < since {
            break;
        }
        let body = if local {
            &r["content"]
        } else {
            &r["message"]["content"]
        };
        let Some(body) = body.as_str() else {
            output = None;
            continue;
        };
        if let Some((text, was_local, parent)) = output {
            if r["type"] == "user"
                && parent.is_none_or(|p| p == r["uuid"])
                && command_pair(body, name, args)
            {
                if name == "/clear" {
                    return (was_local && parent.is_some() && text.is_empty()).then(String::new);
                }
                let lower = text.to_ascii_lowercase();
                if name == "/effort" {
                    let effort = args.split(' ').next()?.to_ascii_lowercase();
                    let seen = lower
                        .strip_prefix("set effort level to ")
                        .map(|s| s.strip_prefix('`').unwrap_or(s))
                        .map(|s| &s[..s.find(|c| !word(c)).unwrap_or(s.len())])
                        .filter(|s| !s.is_empty());
                    if seen != Some(effort.as_str())
                        && !(effort == "auto" && starts_word(&lower, "effort level set to auto"))
                    {
                        return None;
                    }
                }
                return (![
                    "error",
                    "failed",
                    "canceled",
                    "cancelled",
                    "could not",
                    "unknown command",
                ]
                .iter()
                .any(|s| starts_word(&lower, s)))
                .then(|| text.to_owned());
            }
        }
        output = if local || r["type"] == "user" {
            body.strip_prefix("<local-command-stdout>")
                .and_then(|s| s.strip_suffix("</local-command-stdout>"))
                .filter(|s| !s.contains(['<', '>']))
                .map(|text| {
                    (
                        text.trim(),
                        local,
                        r["parentUuid"].as_str().filter(|s| !s.is_empty()),
                    )
                })
        } else {
            None
        };
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::onsen::iso;
    use serde_json::{json, Value};
    fn mark(size: u64) -> Mark {
        Mark {
            path: "dir/a.jsonl".into(),
            ino: Some(8),
            size,
        }
    }
    fn row(start: u64, time: i64, mut v: Value) -> Record {
        v["timestamp"] = json!(iso(time));
        v["sessionId"] = json!("a");
        Record {
            start,
            next: start + 100,
            data: Some(v),
        }
    }
    fn batch<'a>(m: &'a Mark, rows: &'a [Record]) -> Appended<'a> {
        Appended {
            end: m,
            opened_ino: m.ino,
            scanned: m.size,
            rows,
        }
    }

    #[test]
    fn a90_assistant_before_request_waits_for_metadata_and_rejects_inflight_or_changed_files() {
        let assistant = row(
            100,
            125,
            json!({"type":"assistant","requestRef":"q","message":{"model":"opus"}}),
        );
        for (ts, expected) in [(99, false), (100, false), (101, true), (126, false)] {
            let mut p = Press::new(&mark(100), "a", 100);
            assert!(p
                .next(batch(&mark(200), std::slice::from_ref(&assistant)), 130)
                .is_none());
            let req = row(
                200,
                ts,
                json!({"type":"api-request","id":"q","params":{"model":"opus"},"querySource":"repl_main_thread"}),
            );
            assert_eq!(p.next(batch(&mark(300), &[req]), 130).is_some(), expected);
            assert_eq!(p.next(batch(&mark(300), &[]), 130).is_some(), expected);
            let mut changed = mark(400);
            changed.ino = Some(9);
            assert!(p.next(batch(&changed, &[]), 130).is_none());
            assert!(p.next(batch(&mark(300), &[]), 130).is_none());
        }
    }

    #[test]
    fn a90_queue_must_be_the_only_operation_and_must_catch_up() {
        let mut q = Submission::new(&mark(0));
        let m = mark(200);
        let first = row(
            0,
            1,
            json!({"type":"queue-operation","operation":"enqueue","content":"/clear"}),
        );
        let rows = [first.clone()];
        let mut b = batch(&m, &rows);
        b.scanned = 100;
        assert_eq!(q.inspect(b, "a", "/clear"), Queue::Pending);
        assert_eq!(q.inspect(batch(&m, &[]), "a", "/clear"), Queue::Ours);
        assert_eq!(
            q.inspect(batch(&mark(300), &[first]), "a", "/clear"),
            Queue::Changed
        );
        assert_eq!(
            q.inspect(batch(&mark(400), &[]), "a", "/clear"),
            Queue::Changed
        );
        let side = row(1, 12, json!({"type":"assistant","isSidechain":true}));
        let live = row(
            2,
            11,
            json!({"type":"api-request","querySource":"repl_main_thread"}),
        );
        assert!(!request_since(&[side], "a", 10));
        assert!(!request_since(std::slice::from_ref(&live), "a", 11));
        assert!(request_since(&[live], "a", 10));
    }

    #[test]
    fn a90_pair_count_proves_a_new_toast_even_if_the_previous_one_scrolled_off() {
        let toast = "Set model to opus";
        let after = "❯ /model opus\n  \n  ⎿  Set model to opus";
        assert!(fresh_toast(toast, after, toast, "/model opus"));
        assert!(!fresh_toast(after, after, toast, "/model opus"));
        assert!(!fresh_toast(toast, after, toast, "/model other"));
    }

    #[test]
    fn a90_local_output_is_bound_to_the_exact_args_parent_and_time() {
        for (command, text, parent, ok) in [
            ("/clear", "", "a", true),
            ("/clear", "done", "a", false),
            ("/clear", "", "other", false),
            ("/effort high", "Set effort level to `high`", "a", true),
            ("/effort high", "Set effort level to low", "a", false),
            ("/effort auto", "Effort level set to auto", "a", true),
            ("/mcp", "Could not display", "a", false),
            ("/mcp", "ready", "a", true),
        ] {
            let (name, args) = command.split_once(' ').unwrap_or((command, ""));
            let body=format!("<command-name>{name}</command-name>\n<command-message></command-message><command-args>{args}</command-args>");
            let rows = vec![
                row(
                    100,
                    20,
                    json!({"type":"system","level":"info","subtype":"local_command","parentUuid":parent,"content":format!("<local-command-stdout>{text}</local-command-stdout>")}),
                ),
                row(
                    0,
                    10,
                    json!({"type":"user","uuid":"a","message":{"content":body}}),
                ),
            ];
            assert_eq!(
                control_output(&mark(200), &rows, "a", command, 10, 20).is_some(),
                ok
            );
            assert!(control_output(&mark(200), &rows, "a", command, 10, 19).is_none());
            assert!(control_output(&mark(200), &rows, "b", command, 10, 20).is_none());
        }
    }
}
