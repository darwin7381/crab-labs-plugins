//! A85–86. Model evidence collected for the status view. File access,
//! compare-and-write, process lookup and the regular poll belong to c3/x1.
//! Inputs are complete records in the byte ranges specified here.
#![allow(dead_code)]

use crate::{render::parse_iso, scr4_commands::truthy};
use serde_json::Value;
use std::{collections::HashMap, path::Path};

const MIB: u64 = 1024 * 1024;
pub(crate) const POLL_MS: i64 = 1000;
pub(crate) const POLL_BYTES: u64 = 4 * MIB;
pub(crate) const HISTORY_BYTES: u64 = 64 * MIB;

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Selection {
    pub id: String,
    pub default: bool,
}

pub(crate) fn valid_id(s: &str) -> bool {
    let s = s
        .strip_suffix("[1m]")
        .or_else(|| s.strip_suffix("[1M]"))
        .unwrap_or(s);
    s.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

fn family(s: &str) -> bool {
    matches!(s, "opus" | "sonnet" | "haiku" | "fable")
}

impl Selection {
    pub fn parse(label: &str) -> Option<Self> {
        let lower = label.to_lowercase();
        let default = |s: &str| {
            s.strip_suffix("(default)")
                .is_some_and(|v| v.ends_with(char::is_whitespace))
        };
        let mut name = lower.trim();
        if default(name) {
            name = name.strip_suffix("(default)")?.trim_end();
        }
        let mut window = false;
        for suffix in ["(1m context)", "(1m context window)", "[1m]"] {
            if let Some(base) = name.strip_suffix(suffix) {
                name = if suffix == "[1m]" {
                    base
                } else {
                    base.trim_end()
                };
                window = true;
                break;
            }
        }
        let display = name.strip_prefix("claude ").unwrap_or(name).split_once(' ');
        let mut id = match display {
            Some((f, n))
                if family(f)
                    && n.split('.').all(|part| {
                        !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit())
                    }) =>
            {
                format!("claude-{f}-{}", n.replace('.', "-"))
            }
            _ if name == "opus in plan mode, else sonnet" => "opusplan".to_owned(),
            _ => name.to_owned(),
        };
        if !valid_id(&id) {
            return None;
        }
        let default = default(&lower) || id == "default";
        if window {
            id.push_str("[1m]");
        }
        Some(Self { id, default })
    }

    pub fn matches(&self, want: &str) -> bool {
        let want = want.to_lowercase();
        if want == self.id {
            return true;
        }
        if want.ends_with("[1m]") != self.id.ends_with("[1m]") {
            return false;
        }
        let base = want.strip_suffix("[1m]").unwrap_or(&want);
        if base == "default" {
            return self.default;
        }
        family(base) && self.id.starts_with(&format!("claude-{base}-"))
    }

    pub fn receipt(line: &str) -> Option<Self> {
        let mut name = line.strip_prefix("Set model to ")?;
        if let Some((head, level)) = name
            .strip_suffix("` effort")
            .and_then(|s| s.rsplit_once(" with `"))
        {
            if !level.is_empty() && level.bytes().all(|b| b.is_ascii_lowercase()) {
                name = head;
            }
        }
        name = name
            .strip_suffix(" and saved as your default for new sessions")
            .or_else(|| name.strip_suffix(" for this session only"))
            .unwrap_or(name);
        if let Some(s) = name.strip_prefix('`') {
            name = s.strip_suffix('`')?;
        }
        Self::parse(name)
    }

    /// Pure manifest edit for a c3 compare-and-write. A match on the base
    /// removes the override. No write on an unchanged value.
    pub fn apply(&self, manifest: &mut Value, tmux: &str) -> Result<bool, &'static str> {
        if !manifest.is_object()
            || !tmux.is_empty()
                && truthy(&manifest["tmux_session"])
                && manifest["tmux_session"] != tmux
        {
            return Err("主對話的 .cc-agent.json 不符");
        }
        if self.matches(manifest["model"].as_str().unwrap_or("default")) {
            return Ok(manifest
                .as_object_mut()
                .unwrap()
                .remove("model_override")
                .is_some());
        }
        if manifest["model_override"] == self.id {
            return Ok(false);
        }
        manifest["model_override"] = Value::String(self.id.clone());
        Ok(true)
    }
}

pub(crate) fn desired(m: &Value) -> Option<&str> {
    let v = if m["model_override"].is_null() {
        &m["model"]
    } else {
        &m["model_override"]
    };
    v.as_str().filter(|v| valid_id(v))
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Source {
    Reply,
    Command,
    Launch,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Model {
    pub selection: Selection,
    pub at: i64,
    pub answered: Option<i64>,
    pub source: Source,
}
impl Model {
    pub fn command(selection: Selection, at: i64) -> Self {
        Self {
            selection,
            at,
            answered: None,
            source: Source::Command,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Mark {
    pub path: String,
    pub ino: Option<u64>,
    pub size: u64,
}
impl Mark {
    pub fn sid(&self) -> &str {
        let name = Path::new(&self.path)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("");
        name.strip_suffix(".jsonl").unwrap_or(name)
    }
}

#[derive(Clone, Debug)]
pub(crate) struct Record {
    pub start: u64,
    pub next: u64,
    // A parsing failure breaks local receipt pairing.
    pub data: Option<Value>,
}

pub(crate) fn at(r: &Value) -> Option<i64> {
    parse_iso(r["timestamp"].as_str()?)
}
pub(crate) fn main_source(r: &Value) -> bool {
    !truthy(&r["querySource"]) || r["querySource"] == "repl_main_thread"
}

fn user_text(r: &Value) -> Option<&str> {
    let body = &r["message"]["content"];
    if let Some(blocks) = body.as_array() {
        if blocks.len() == 1 && blocks[0]["type"] == "text" {
            return blocks[0]["text"].as_str();
        }
    }
    body.as_str()
}

fn newest_change(rows: &[Record], sid: &str, from: u64) -> (Option<(u64, Model)>, u64) {
    let mut next = 0;
    let mut output: Option<(u64, Model)> = None;
    let mut newest: Option<(u64, Model)> = None;
    for line in rows {
        if next == 0 {
            next = line.next;
        }
        if line.start < from && output.is_none() {
            break;
        }
        let Some(r) = &line.data else {
            output = None;
            continue;
        };
        if truthy(&r["isSidechain"])
            || truthy(&r["isApiErrorMessage"])
            || (truthy(&r["sessionId"]) && r["sessionId"] != sid)
            || !main_source(r)
        {
            continue;
        }
        if r["type"] == "assistant" {
            output = None;
        }
        if r["type"] != "user" {
            continue;
        }
        let body = user_text(r).unwrap_or("");
        if body
            .strip_prefix("<command-name>/model</command-name>")
            .is_some_and(|s| {
                s.is_empty() || s.starts_with('<') || s.starts_with(char::is_whitespace)
            })
        {
            if let Some((start, hit)) = output.take() {
                if newest.as_ref().is_none_or(|(_, v)| hit.at >= v.at) {
                    newest = Some((start, hit));
                }
            }
        }
        output = body
            .strip_prefix("<local-command-stdout>")
            .and_then(|s| s.strip_suffix("</local-command-stdout>"))
            .and_then(Selection::receipt)
            .and_then(|v| Some((line.start, Model::command(v, at(r)?))))
            .filter(|(start, _)| *start >= from);
    }
    (newest, next)
}

#[derive(Default)]
pub(crate) struct Receipts {
    mark: Option<Mark>,
    complete: u64,
    current: Option<Model>,
    pending: Option<Model>,
    requested: Option<(String, bool)>,
    accepted_at: i64,
    history_read: bool,
}

impl Receipts {
    pub fn new(started: i64, mark: Option<Mark>) -> Self {
        Self {
            accepted_at: started,
            complete: mark.as_ref().map_or(0, |m| m.size),
            mark,
            ..Default::default()
        }
    }
    pub fn requested(&mut self, value: &str, saved: bool, now: i64) {
        if saved {
            self.pending = None;
            self.accepted_at = self.accepted_at.max(now);
        }
        self.requested = Some((value.into(), saved));
    }
    pub fn finished(&mut self, now: i64) {
        self.accepted_at = self.accepted_at.max(now);
        self.requested = None;
    }
    pub fn cached(&self, path: &str) -> Option<&Model> {
        self.current
            .as_ref()
            .filter(|_| self.mark.as_ref().is_some_and(|m| m.path == path))
    }

    /// The supplied c3 scan reads complete lines newest first and checks
    /// the opened inode. A failed pending write is retried even without growth.
    pub fn read(
        &mut self,
        end: Mark,
        history: bool,
        scan: impl FnOnce(u64) -> Option<Vec<Record>>,
        apply: impl FnOnce(&Selection) -> bool,
    ) -> Option<&Model> {
        let same_path = self.mark.as_ref().is_some_and(|m| m.path == end.path);
        let same_file = same_path
            && self
                .mark
                .as_ref()
                .is_some_and(|m| m.ino == end.ino && m.size <= end.size);
        if !same_path {
            self.current = None;
            self.pending = None;
            self.history_read = false;
        }
        let need = history && !self.history_read && self.current.is_none();
        if self.mark.as_ref() != Some(&end) || need {
            let from = if same_file { self.complete } else { 0 };
            let search = if need { 0 } else { from };
            let low = end
                .size
                .saturating_sub(8 * MIB)
                .max(search.saturating_sub(256 * 1024));
            let (hit, through) = if end.ino.is_some() {
                newest_change(&scan(low)?, end.sid(), search)
            } else {
                (None, 0)
            };
            if let Some((start, v)) =
                hit.filter(|(_, v)| self.current.as_ref().is_none_or(|old| v.at > old.at))
            {
                if start >= from && v.at > self.accepted_at {
                    self.accepted_at = v.at;
                    self.pending = Some(v.clone());
                }
                self.current = Some(v);
            }
            self.history_read |= need || !same_file;
            self.mark = Some(end);
            self.complete = from.max(through);
        }
        if let Some(pending) = &self.pending {
            let allowed = self
                .requested
                .as_ref()
                .is_none_or(|(value, saved)| *saved && pending.selection.matches(value));
            if !allowed || apply(&pending.selection) {
                self.pending = None;
            }
        }
        self.current.as_ref()
    }
}

/// The display date is the reply time. Evidence is dated at request start
/// even when the metadata follows the assistant row in the transcript.
pub(crate) fn last_answer(rows: &[Record], main_sid: Option<&str>) -> Option<Model> {
    let mut requests = HashMap::<&str, i64>::new();
    let mut hit: Option<(Model, u64, &str)> = None;
    for line in rows {
        if hit
            .as_ref()
            .is_some_and(|(_, start, _)| start.saturating_sub(line.start) > MIB)
        {
            break;
        }
        let Some(r) = &line.data else { continue };
        let Some(time) = at(r) else { continue };
        if r["type"] == "api-request" {
            if let Some(id) = r["id"].as_str() {
                if let Some((v, _, key)) = &mut hit {
                    if id == *key {
                        v.at = v.at.min(time);
                        break;
                    }
                }
                requests.insert(id, time);
            }
            continue;
        }
        if hit.is_some() || r["type"] != "assistant" || truthy(&r["isApiErrorMessage"]) {
            continue;
        }
        let Some(id) = r["message"]["model"].as_str().filter(|v| valid_id(v)) else {
            continue;
        };
        if main_sid.is_some_and(|sid| {
            truthy(&r["isSidechain"])
                || truthy(&r["agentId"])
                || (truthy(&r["sessionId"]) && r["sessionId"] != sid)
                || !main_source(r)
        }) {
            continue;
        }
        let key = r["requestRef"].as_str().unwrap_or("");
        let mut v = Model {
            selection: Selection {
                id: id.into(),
                default: false,
            },
            at: time,
            answered: Some(time),
            source: Source::Reply,
        };
        if key.is_empty() {
            return Some(v);
        }
        if let Some(&asked) = requests.get(key) {
            v.at = time.min(asked);
            return Some(v);
        }
        hit = Some((v, line.start, key));
    }
    hit.map(|(v, _, _)| v)
}

#[derive(Clone)]
pub(crate) struct Seen {
    pub pid: i64,
    pub started: Option<i64>,
    pub model: Model,
}

/// The owner supplies process, transcript and persisted observation access.
/// No main or no consumer means the corresponding source is absent.
pub(crate) trait Observations {
    fn launch(&self, _pid: i64) -> (Option<String>, Option<i64>) {
        (None, None)
    }
    fn load(&self) -> Option<Seen> {
        None
    }
    fn save(&self, _seen: &Seen) {}
    fn answer(&self, _mark: &Mark, _budget: u64) -> Option<Model> {
        None
    }
    fn command(&self, _mark: &Mark, _history: bool) -> Option<Model> {
        None
    }
}
impl Observations for () {}

#[derive(Default)]
pub(crate) struct Observed {
    process: Option<(i64, Option<String>, i64)>,
    answer: Option<(Mark, u64, Option<Model>)>,
    loaded: bool,
    pub switched: Option<(i64, Model)>,
    last: Option<Seen>,
}

impl Observed {
    pub fn observed(
        &mut self,
        reader: &impl Observations,
        main: Option<(i64, &Mark)>,
        history: bool,
        budget: u64,
    ) -> Option<Model> {
        let (pid, mark) = main?;
        let (launch, started) =
            if let Some((_, name, at)) = self.process.as_ref().filter(|p| p.0 == pid) {
                (name.clone(), Some(*at))
            } else {
                let (name, at) = reader.launch(pid);
                if let Some(at) = at {
                    self.process = Some((pid, name.clone(), at));
                }
                (name, at)
            };
        if !self.loaded {
            self.loaded = true;
            self.last = reader
                .load()
                .filter(|v| v.pid == pid && v.started.is_some() && v.started == started);
        }
        if !self
            .answer
            .as_ref()
            .is_some_and(|(m, b, a)| m == mark && (a.is_some() || *b >= budget))
        {
            self.answer = Some((mark.clone(), budget, reader.answer(mark, budget)));
        }
        let last = self
            .last
            .as_ref()
            .filter(|v| v.pid == pid && v.started == started);
        let candidates = [
            self.answer.as_ref().and_then(|(_, _, a)| a.clone()),
            reader.command(mark, history),
            self.switched
                .as_ref()
                .filter(|(p, _)| *p == pid)
                .map(|(_, v)| v.clone()),
            launch.and_then(|s| {
                Some(Model {
                    selection: Selection::parse(&s)?,
                    at: started?,
                    answered: None,
                    source: Source::Launch,
                })
            }),
            last.map(|v| v.model.clone()),
        ];
        let best = candidates
            .into_iter()
            .flatten()
            .reduce(|a, b| if b.at > a.at { b } else { a })?;
        let changed = last.is_none_or(|v| v.model.selection.id != best.selection.id);
        let next = Seen {
            pid,
            started,
            model: best.clone(),
        };
        if changed && started.is_some() {
            reader.save(&next);
        }
        self.last = Some(next);
        Some(best)
    }
}

/// Reuse the open-child cursor if the directories agree. Errors at the
/// children boundary leave the main's observed and desired values intact.
pub(crate) fn child_models(
    dir: &Path,
    sid: &str,
    started: Option<i64>,
    open: Option<Vec<(String, Option<String>)>>,
    mut read: impl FnMut(&Path, bool, u64) -> Option<String>,
) -> Vec<String> {
    open.unwrap_or_default()
        .into_iter()
        .filter_map(|(id, written)| {
            if let Some(since) = started {
                let last = written.filter(|s| !s.is_empty())?;
                if parse_iso(&last).is_some_and(|v| v < since) {
                    return None;
                }
            }
            let file = dir
                .join(sid)
                .join("subagents")
                .join(format!("agent-{id}.jsonl"));
            read(&file, false, 8 * MIB).filter(|s| !s.is_empty())
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::onsen::iso;
    use serde_json::json;
    use std::cell::{Cell, RefCell};

    fn mark(ino: u64, size: u64) -> Mark {
        Mark {
            path: "s.jsonl".into(),
            ino: Some(ino),
            size,
        }
    }
    fn row(start: u64, data: Value) -> Record {
        Record {
            start,
            next: start + 20,
            data: Some(data),
        }
    }
    fn receipt(start: u64, at: i64, name: &str) -> Vec<Record> {
        vec![
            row(
                start,
                json!({"type":"user","timestamp":iso(at),"message":{"content":[{"type":"text","text":format!("<local-command-stdout>Set model to `{name}`</local-command-stdout>")}]}}),
            ),
            row(
                start - 20,
                json!({"type":"user","message":{"content":"<command-name>/model</command-name>"}}),
            ),
        ]
    }
    fn model(s: &str, at: i64) -> Model {
        Model::command(Selection::parse(s).unwrap(), at)
    }

    #[test]
    fn a85_history_crossing_boot_and_an_old_replaced_tail_never_change_the_override() {
        let mut r = Receipts::new(100, Some(mark(1, 50)));
        let historical = r
            .read(
                mark(1, 60),
                true,
                |_| Some(receipt(40, 110, "opus")),
                |_| panic!(),
            )
            .unwrap();
        assert_eq!(historical.at, 110);
        let mut saved = vec![];
        r.read(
            mark(1, 100),
            false,
            |_| Some(receipt(80, 120, "sonnet")),
            |s| {
                saved.push(s.id.clone());
                true
            },
        );
        let newest = r
            .read(
                mark(2, 60),
                false,
                |_| Some(receipt(40, 115, "opus")),
                |_| panic!(),
            )
            .unwrap();
        assert_eq!(newest.at, 120);
        assert_eq!(saved, ["sonnet"]);
    }

    #[test]
    fn a85_manifest_matches_family_window_and_retries_a_failed_write_without_rescanning() {
        let mut m = json!({"model":"opus","model_override":"sonnet","tmux_session":"a","x":5});
        let s = Selection::receipt(
            "Set model to `Claude Opus 5.6` for this session only with `high` effort",
        )
        .unwrap();
        assert!(s.matches("Opus") && !s.matches("opus[1m]"));
        assert!(s.apply(&mut m, "b").is_err());
        assert!(s.apply(&mut m, "a").unwrap());
        assert_eq!(m, json!({"model":"opus","tmux_session":"a","x":5}));
        let mut r = Receipts::new(100, None);
        r.read(
            mark(1, 60),
            false,
            |_| Some(receipt(40, 110, "sonnet")),
            |_| false,
        );
        r.read(
            mark(1, 60),
            false,
            |_| panic!(),
            |s| s.apply(&mut m, "a").unwrap(),
        );
        assert_eq!(desired(&m), Some("sonnet"));
        r.requested("opus", true, 115);
        r.read(
            mark(1, 100),
            false,
            |_| Some(receipt(80, 130, "sonnet")),
            |_| panic!(),
        );
        r.finished(140);
        assert!(r.pending.is_none());
    }

    #[derive(Default)]
    struct Reader {
        launches: Cell<u32>,
        scans: Cell<u32>,
        stored: RefCell<Option<Seen>>,
        start: Cell<i64>,
        answer: RefCell<Option<Model>>,
    }
    impl Observations for Reader {
        fn launch(&self, _: i64) -> (Option<String>, Option<i64>) {
            self.launches.set(self.launches.get() + 1);
            (None, Some(self.start.get()))
        }
        fn load(&self) -> Option<Seen> {
            self.stored.borrow().clone()
        }
        fn save(&self, v: &Seen) {
            self.stored.replace(Some(v.clone()));
        }
        fn answer(&self, _: &Mark, _: u64) -> Option<Model> {
            self.scans.set(self.scans.get() + 1);
            self.answer.borrow().clone()
        }
    }

    #[test]
    fn a86_an_answer_already_in_flight_does_not_undo_a_switch_and_equal_polls_reuse_both_reads() {
        let r = Reader::default();
        let mut obs = Observed::default();
        obs.switched = Some((33, model("sonnet", 1100)));
        let answer = row(
            30,
            json!({"type":"assistant","requestRef":"k","message":{"model":"opus"},"timestamp":iso(1200)}),
        );
        for start in [10, 50] {
            let mut rows = vec![
                row(
                    start,
                    json!({"type":"api-request","id":"k","timestamp":iso(1000)}),
                ),
                answer.clone(),
            ];
            rows.sort_by_key(|v| std::cmp::Reverse(v.start));
            let result = last_answer(&rows, Some("s")).unwrap();
            assert_eq!(result.at, 1000);
            assert_eq!(result.answered, Some(1200));
            r.answer.replace(Some(result));
            let current = obs
                .observed(&r, Some((33, &mark(1, 100))), false, POLL_BYTES)
                .unwrap();
            assert_eq!(current.selection.id, "sonnet");
        }
        assert_eq!((r.launches.get(), r.scans.get()), (1, 1));
        r.answer.replace(Some(model("opus", 1300)));
        assert_eq!(
            obs.observed(&r, Some((33, &mark(1, 101))), true, HISTORY_BYTES)
                .unwrap()
                .selection
                .id,
            "opus"
        );
    }

    #[test]
    fn a86_same_pid_alone_does_not_restore_and_children_preceding_launch_are_skipped() {
        let r = Reader::default();
        r.stored.replace(Some(Seen {
            pid: 33,
            started: Some(0),
            model: model("opus", 100),
        }));
        let read = || Observed::default().observed(&r, Some((33, &mark(1, 0))), false, POLL_BYTES);
        assert!(read().is_some());
        r.start.set(1);
        assert!(read().is_none());
        let open = vec![
            ("x".into(), None),
            ("y".into(), Some(iso(4))),
            ("z".into(), Some(iso(5))),
        ];
        assert_eq!(
            child_models(Path::new("p"), "s", Some(5), Some(open), |p, main, b| {
                assert_eq!(p, Path::new("p/s/subagents/agent-z.jsonl"));
                assert!(!main && b == 8 * MIB);
                Some("opus".into())
            }),
            ["opus"]
        );
    }
}
