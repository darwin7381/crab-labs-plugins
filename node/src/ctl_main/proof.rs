//! A40–A41. Proof is relative to one submission's byte cursor and two full
//! captures. Seeing the same toast move to the bottom is insufficient.
use super::{
    lines::{self, Cursor, Mark, MIB},
    transcript::{main_source, stdout},
    *,
};
use std::{fs::File, io};
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ownership {
    Pending,
    Ours,
    Changed,
}

pub struct Queue {
    before: Mark,
    sid: String,
    command: String,
    cursor: Cursor,
    state: Ownership,
}
impl Queue {
    pub fn new(main: &Main, command: &str) -> io::Result<Self> {
        let before = Mark::read(&main.transcript)?;
        let cursor = Cursor {
            start: before.size,
            scanned: before.size,
        };
        Ok(Self {
            before,
            cursor,
            sid: main.sid.clone(),
            command: command.into(),
            state: Ownership::Pending,
        })
    }
    pub fn check(&mut self) -> io::Result<Ownership> {
        use Ownership::*;
        let end = Mark::read(&self.before.path)?;
        if self.before.ino.is_some() && end.ino != self.before.ino || end.size < self.cursor.scanned || self.state == Changed
        {
            return Ok(Changed);
        }
        if end.ino.is_none() {
            return Ok(Pending);
        }
        let Some(f) = end.open()? else { return Ok(Changed) };
        self.cursor.appended(&f, end.size, 16 * MIB, |line| {
            let Ok(r) = serde_json::from_str::<Value>(line.text) else {
                return true;
            };
            if r["type"] != "queue-operation" || r["sessionId"] != self.sid || truthy(&r["isSidechain"]) {
                return true;
            }
            self.state = if self.state == Ours || r["operation"] != "enqueue" || r["content"] != self.command {
                Changed
            } else {
                Ours
            };
            self.state != Changed
        })?;
        Ok(if self.cursor.scanned == end.size || self.state == Changed {
            self.state
        } else {
            Pending
        })
    }
}
pub fn request_since(path: &Path, sid: &str, since: i64) -> bool {
    let Ok(end) = Mark::read(path) else { return false };
    if end.ino.is_none() {
        return false;
    }
    let Ok(f) = File::open(path) else { return false };
    let mut found = false;
    let _ = lines::back(&f, end.size, end.size.saturating_sub(8 * MIB), |line| {
        let Ok(r) = serde_json::from_str::<Value>(line.text) else {
            return true;
        };
        let Some(at) = timestamp(&r) else { return true };
        if at < since - 5000 {
            return false;
        }
        if r["sessionId"] != sid || truthy(&r["isSidechain"]) {
            return true;
        }
        found = at > since && (r["type"] == "assistant" || r["type"] == "api-request" && main_source(&r));
        !found
    });
    found
}
pub fn fresh(before: &str, after: &str, toast: &str, cmd: &str) -> bool {
    let echo = format!("❯ {cmd}");
    let count = |s: &str| {
        let (mut lines, mut pairs, mut last) = (0, 0, "");
        for r in s.split('\n').map(screen::toast).filter(|r| !r.is_empty()) {
            if r == toast {
                lines += 1;
                pairs += usize::from(last == echo);
            }
            last = r;
        }
        (lines, pairs)
    };
    let (a, b) = count(before);
    let (c, d) = count(after);
    c > a || d > b
}
fn envelope(body: &str) -> Option<(&str, &str)> {
    let (name, rest) = body.strip_prefix("<command-name>")?.split_once("</command-name>")?;
    let (msg, rest) = rest
        .trim_start()
        .strip_prefix("<command-message>")?
        .split_once("</command-message>")?;
    let args = rest
        .trim_start()
        .strip_prefix("<command-args>")?
        .strip_suffix("</command-args>")?;
    (!name.is_empty() && ![name, msg, args].iter().any(|s| s.contains('<'))).then_some((name, args))
}
fn prefix(s: &str, p: &str) -> bool {
    s.strip_prefix(p)
        .is_some_and(|s| s.as_bytes().first().is_none_or(|b| !word(*b)))
}
fn acceptable(name: &str, args: &str, text: &str) -> bool {
    let s = text.to_ascii_lowercase();
    if name == "/effort" {
        let arg = args.split(' ').next().unwrap_or("");
        let level = s
            .strip_prefix("set effort level to ")
            .map(|v| v.strip_prefix('`').unwrap_or(v))
            .map(|v| &v[..v.bytes().take_while(|b| word(*b)).count()]);
        if !(level.is_some_and(|l| !l.is_empty() && l.eq_ignore_ascii_case(arg))
            || arg.eq_ignore_ascii_case("auto") && prefix(&s, "effort level set to auto"))
        {
            return false;
        }
    }
    !["error", "failed", "canceled", "cancelled", "could not", "unknown command"]
        .iter()
        .any(|p| prefix(&s, p))
}
pub fn output(path: &Path, sid: &str, cmd: &str, since: i64, until: i64) -> Option<String> {
    if path.file_name()?.to_str()? != format!("{sid}.jsonl") {
        return None;
    }
    let (name, args) = cmd.split_once(' ').unwrap_or((cmd, ""));
    let f = File::open(path).ok()?;
    let size = f.metadata().ok()?.len();
    let mut output: Option<(String, bool, Value)> = None;
    let mut proof = None;
    lines::back(&f, size, size.saturating_sub(MIB), |line| {
        let Ok(r) = serde_json::from_str::<Value>(line.text) else {
            output = None;
            return true;
        };
        if r["sessionId"] != sid || truthy(&r["isSidechain"]) || truthy(&r["isApiErrorMessage"]) || !main_source(&r) {
            return true;
        }
        let local = r["type"] == "system" && r["subtype"] == "local_command" && r["level"] == "info";
        if !local && r["type"] != "user" && r["type"] != "assistant" {
            return true;
        }
        let at = timestamp(&r);
        if at.is_some_and(|t| t < since) {
            return false;
        }
        if at.is_none_or(|t| t > until) {
            output = None;
            return true;
        }
        let body = if local { &r["content"] } else { &r["message"]["content"] }.as_str();
        if r["type"] == "user" && body.and_then(envelope) == Some((name, args)) {
            if let Some((text, is_local, parent)) =
                output.take().filter(|(_, _, parent)| !truthy(parent) || parent == &r["uuid"])
            {
                if name == "/clear" {
                    if is_local && truthy(&parent) && text.is_empty() {
                        proof = Some(text);
                    }
                } else if acceptable(name, args, &text) {
                    proof = Some(text);
                }
                return false;
            }
        }
        output = body
            .filter(|_| local || r["type"] == "user")
            .and_then(stdout)
            .map(|s| (s.trim().to_owned(), local, r["parentUuid"].clone()));
        true
    })
    .ok()?;
    proof
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ctl_main::tests::Temp;
    use serde_json::json;
    use std::{fs, io::Write};
    #[test]
    fn matching_enqueue_changes_on_second_event_and_new_requests_are_main_only() {
        let t = Temp::new();
        let path = t.0.join("a.jsonl");
        let main = Main {
            sid: "a".into(),
            transcript: path.clone(),
            ..Default::default()
        };
        fs::write(&path, " ".repeat(100)).unwrap();
        let mut q = Queue::new(&main, "/mcp").unwrap();
        let add = |v: Value| writeln!(fs::OpenOptions::new().append(true).open(&path).unwrap(), "{v}").unwrap();
        let event = json!({"type":"queue-operation","operation":"enqueue","sessionId":"a","content":"/mcp"});
        add(event.clone());
        assert_eq!(q.check().unwrap(), Ownership::Ours);
        add(event);
        assert_eq!(q.check().unwrap(), Ownership::Changed);
        assert_eq!(q.check().unwrap(), Ownership::Changed);
        let ts = crate::onsen::iso(11000);
        add(json!({"type":"assistant","timestamp":ts,"isSidechain":true,"sessionId":"a"}));
        add(json!({"type":"api-request","timestamp":ts,"querySource":"child","sessionId":"a"}));
        assert!(!request_since(&path, "a", 10000));
        add(json!({"type":"api-request","timestamp":ts,"sessionId":"a"}));
        assert!(request_since(&path, "a", 10000));
        assert!(!request_since(&path, "a", 11000));
        let mut q = Queue::new(&main, "/clear").unwrap();
        fs::write(&path, "").unwrap();
        assert_eq!(q.check().unwrap(), Ownership::Changed);
    }
    #[test]
    fn counts_lines_and_new_pairs() {
        let toast = "Set model to opus";
        let cmd = "/model opus";
        assert!(!fresh("Set model to opus\nother", "other\n⎿ Set model to opus", toast, cmd));
        assert!(fresh(toast, "Set model to opus\nSet model to opus", toast, cmd));
        assert!(fresh(toast, "❯ /model opus\n\n ⎿ Set model to opus", toast, cmd));
    }
    #[test]
    fn exact_output_needs_argument_parent_level_and_timestamp() {
        let t = Temp::new();
        let path = t.0.join("a.jsonl");
        let ts = crate::onsen::iso(2000);
        let cmd = json!({"type":"user","uuid":"u","sessionId":"a","timestamp":ts,"message":{"content":"<command-name>/effort</command-name>\n<command-message>effort</command-message> <command-args>high</command-args>"}});
        let check = |level: &str, parent: &str| {
            let row = json!({"type":"system","subtype":"local_command","level":"info","parentUuid":parent,"sessionId":"a","timestamp":ts,"content":format!("<local-command-stdout>Set effort level to {level}</local-command-stdout>")});
            fs::write(&path, format!("{cmd}\n{row}\n")).unwrap();
            output(&path, "a", "/effort high", 2000, 2000)
        };
        assert!(check("medium", "u").is_none());
        assert!(check("high", "v").is_none());
        assert_eq!(check("`HIGH`", "u").as_deref(), Some("Set effort level to `HIGH`"));
        assert!(output(&path, "a", "/effort high", 2001, 3000).is_none());
        assert!(output(&path, "a", "/effort low", 0, 3000).is_none());
        for msg in [
            "error",
            "Failed.",
            "canceled",
            "Cancelled: x",
            "could not do",
            "unknown command!",
        ] {
            assert!(!acceptable("/mcp", "", msg));
        }
        assert!(acceptable("/effort", "auto", "Effort level set to auto"));
        assert!(acceptable("/mcp", "", ""));
    }
}
