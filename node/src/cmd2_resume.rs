//! The fixed-session resume picker and walk-back commands. Called by the command
//! dispatcher after authorization and take, on its own task.
#![allow(dead_code)] // A4/A18 dispatch is supplied by c1.

use crate::{config::AgentConf, onsen::iso, store::Store};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::{
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    os::unix::fs::MetadataExt,
    path::Path,
};

#[derive(Default, Debug)]
pub(crate) struct Session {
    id: String,
    mtime_ms: f64,
    entrypoint: String,
    first: Option<String>,
    last: Vec<String>,
}

// JS slice counts UTF-16 units even where a question contains emoji.
pub(crate) fn clip(s: &str, limit: usize) -> String {
    String::from_utf16_lossy(&s.encode_utf16().take(limit).collect::<Vec<_>>())
}

pub(crate) fn space(c: char) -> bool {
    c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace())
}

pub(crate) fn collapse(text: &str) -> String {
    let mut result = String::new();
    for c in text.chars() {
        if !space(c) {
            result.push(c)
        } else if !result.ends_with(' ') {
            result.push(' ')
        }
    }
    result
}

fn unwrap_channel(text: &str) -> &str {
    if let Some(rest) = text.strip_prefix("<channel") {
        if !rest.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_') {
            if let Some(body) = rest
                .split_once('>')
                .and_then(|(_, s)| s.strip_suffix("</channel>"))
            {
                return body.trim_matches(space);
            }
        }
    }
    text
}

fn field<'a>(rec: &'a Value, key: &str) -> &'a Value {
    if rec[key].is_null() {
        &rec["message"][key]
    } else {
        &rec[key]
    }
}

fn text_parts(content: &Value) -> impl Iterator<Item = &str> {
    content
        .as_str()
        .into_iter()
        .chain(content.as_array().into_iter().flatten().filter_map(|c| {
            if c["type"] == "text" {
                c["text"].as_str()
            } else {
                c.as_str()
            }
        }))
}

fn records(s: &str) -> impl DoubleEndedIterator<Item = Value> + '_ {
    s.split('\n')
        .filter(|line| line.starts_with('{'))
        .filter_map(|line| serde_json::from_str(line).ok())
}

fn head(session: &mut Session, path: &Path) -> std::io::Result<()> {
    // Three bytes per UTF-16 unit is enough even for an entirely CJK head.
    let mut bytes = Vec::new();
    File::open(path)?
        .take(3 * 32 * 1024)
        .read_to_end(&mut bytes)?;
    let chunk = clip(&String::from_utf8_lossy(&bytes), 32 * 1024);
    for rec in records(&chunk) {
        if session.entrypoint.is_empty() {
            if let Some(entry) = rec["entrypoint"].as_str() {
                session.entrypoint = entry.to_string();
            }
        }
        if session.first.as_deref().is_none_or(str::is_empty) && field(&rec, "role") == "user" {
            let text = text_parts(field(&rec, "content"))
                .next()
                .unwrap_or("")
                .trim_matches(space);
            if !text.is_empty() && !text.starts_with("<system") {
                session.first = Some(collapse(&clip(unwrap_channel(text), 100)));
            }
        }
        if !session.entrypoint.is_empty() && session.first.as_deref().is_some_and(|t| !t.is_empty())
        {
            break;
        }
    }
    Ok(())
}

fn tail(path: &Path, max_lines: usize, bytes_window: Option<u64>) -> std::io::Result<Vec<Value>> {
    let size = fs::metadata(path)?.len();
    if size == 0 {
        return Ok(vec![]);
    }
    let window = size.min(bytes_window.unwrap_or(64 * 1024));
    let mut f = File::open(path)?;
    f.seek(SeekFrom::Start(size - window))?;
    let mut buf = vec![0; window as usize];
    f.read_exact(&mut buf)?;
    let text = String::from_utf8_lossy(&buf);
    let full = if size > window {
        text.split_once('\n').map_or(&*text, |(_, rest)| rest)
    } else {
        &text
    };
    let mut parsed: Vec<_> = records(full).rev().take(max_lines).collect();
    parsed.reverse();
    Ok(parsed)
}

fn excerpt(rec: &Value) -> Option<(&'static str, String)> {
    let role = match field(rec, "role").as_str()? {
        "assistant" => "asst",
        "user" => "user",
        _ => return None,
    };
    let parts = text_parts(field(rec, "content"))
        .collect::<Vec<_>>()
        .join(" ");
    let text = parts.trim_matches(space);
    if text.is_empty() {
        return None;
    }
    let text = unwrap_channel(text);
    if [
        "<system",
        "<command-",
        "<local-command-",
        "Caveat: The messages below",
        "Continue from where you left off",
    ]
    .iter()
    .any(|p| text.starts_with(p))
        || text.contains("<user-prompt-submit-hook")
    {
        return None;
    }
    Some((role, clip(&collapse(text), 120)))
}

fn scan(dir: &Path, limit: usize) -> Vec<Session> {
    let Ok(entries) = fs::read_dir(dir) else {
        return vec![];
    };
    let mut files: Vec<_> = entries.flatten().map(|e| e.path()).collect();
    files.sort();
    let mut sessions = vec![];
    for path in files {
        let Some(id) = path
            .file_name()
            .and_then(|n| n.to_str())
            .and_then(|n| n.strip_suffix(".jsonl"))
        else {
            continue;
        };
        let Ok(stat) = fs::metadata(&path) else {
            continue;
        };
        if !stat.is_file() {
            continue;
        }
        let mut s = Session {
            id: id.to_owned(),
            mtime_ms: stat.mtime() as f64 * 1e3 + stat.mtime_nsec() as f64 / 1e6,
            ..Session::default()
        };
        let _ = head(&mut s, &path);
        let rows = tail(&path, 200, Some(1024 * 1024)).unwrap_or_default();
        s.last = rows
            .iter()
            .rev()
            .filter_map(excerpt)
            .filter_map(|(role, text)| (role == "user").then_some(text))
            .take(2)
            .collect();
        s.last.reverse();
        if s.entrypoint == "cli" {
            sessions.push(s)
        }
    }
    sessions.sort_by(|a, b| b.mtime_ms.total_cmp(&a.mtime_ms));
    sessions.truncate(limit);
    sessions
}

pub(crate) async fn list_sessions(
    conf: &AgentConf,
    limit: Option<usize>,
    dir: Option<&Path>,
) -> Vec<Session> {
    let Some(dir) = dir
        .or(conf.channel_bot_projects_dir.as_deref())
        .filter(|p| !p.as_os_str().is_empty())
    else {
        return vec![];
    };
    let path = dir.to_owned();
    tokio::task::spawn_blocking(move || scan(&path, limit.unwrap_or(30)))
        .await
        .unwrap_or_default()
}

async fn current_id(conf: &AgentConf, dir: Option<&Path>) -> Option<String> {
    list_sessions(conf, Some(1), dir)
        .await
        .into_iter()
        .next()
        .map(|s| s.id)
}

#[derive(Debug, PartialEq)]
struct Chain {
    ids: Vec<String>,
    ts: Value,
}

impl Chain {
    fn parse(text: &str) -> Self {
        let raw = serde_json::from_str::<Value>(text).unwrap_or_default();
        let Some(ids) = raw["ids"].as_array() else {
            return Self {
                ids: vec![],
                ts: json!(0),
            };
        };
        let ids = ids
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        let ts = if raw["ts"].is_null() {
            json!(0)
        } else {
            raw["ts"].clone()
        };
        Self { ids, ts }
    }

    fn json(&self) -> String {
        json!({"ids":self.ids,"ts":self.ts}).to_string()
    }
}

fn project(conf: &AgentConf) -> String {
    conf.channel_bot_projects_dir
        .as_deref()
        .unwrap_or(Path::new(""))
        .to_string_lossy()
        .into_owned()
}

// The legacy file is an import source. All subsequent changes go to the agent's SQLite row.
async fn load_chain(store: &Store, conf: &AgentConf, file_override: Option<&Path>) -> Chain {
    let (agent, dir) = (conf.name.clone(), project(conf));
    let file = file_override
        .or(conf.channel_bot_resume_chain_file.as_deref())
        .unwrap_or(Path::new("/tmp/channel-bot-resume-chain.json"))
        .to_path_buf();
    store
        .call(move |db| {
            let prior = db
                .query_row(
                    "SELECT chain FROM cmd2_chain WHERE agent=?1 AND project=?2",
                    params![agent, dir],
                    |r| r.get::<_, String>(0),
                )
                .optional()?;
            if let Some(text) = prior {
                return Ok(Chain::parse(&text));
            }
            let chain = Chain::parse(&fs::read_to_string(file).unwrap_or_default());
            db.execute(
                "INSERT INTO cmd2_chain(agent,project,chain) VALUES (?1,?2,?3)",
                params![agent, dir, chain.json()],
            )?;
            Ok(chain)
        })
        .await
        .unwrap_or_else(|_| Chain::parse(""))
}

async fn save_chain(store: &Store, conf: &AgentConf, chain: &Chain) {
    let (agent, dir, raw) = (conf.name.clone(), project(conf), chain.json());
    let _ = store
        .call(move |db| {
            db.execute(
                "INSERT OR REPLACE INTO cmd2_chain(agent,project,chain) VALUES (?1,?2,?3)",
                params![agent, dir, raw],
            )
        })
        .await;
}

impl Session {
    fn title(&self, size: usize) -> String {
        clip(self.first.as_deref().unwrap_or("(no preview)"), size)
    }

    fn reply(&self, header: &str, footer: &str) -> String {
        let mut lines = vec![
            format!("{header} → `{}…`", clip(&self.id, 8)),
            format!("started: {}", self.title(100)),
        ];
        if !self.last.is_empty() {
            lines.push("\nlast user questions:".into());
            lines.extend(self.last.iter().map(|m| format!("  • {m}")));
        }
        lines.push(format!("\n{footer}"));
        lines.join("\n")
    }
}

/// Pass the complete keyboard to A16. That dispatcher alone caps Action options.
#[derive(Debug)]
pub(crate) struct Reply {
    pub text: String,
    pub keyboard: Vec<Vec<Value>>,
}
impl Reply {
    fn plain(text: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            keyboard: vec![],
        }
    }
}

fn picker(sessions: &[Session], cur: Option<&str>, chain: &Chain) -> Reply {
    let current = |s: &Session| Some(s.id.as_str()) == cur;
    let s = sessions.iter().find(|s| current(s)).unwrap_or(&sessions[0]);
    let mut lines = vec![
        format!("📍 *current session*  `{}`", s.id),
        format!("   started: {}", s.title(90)),
    ];
    if !s.last.is_empty() {
        lines.push("   last user questions:".into());
        lines.extend(s.last.iter().map(|m| format!("     • {m}")));
    }
    let depth = chain.ids.len();
    if depth > 1 && chain.ids.last().map(String::as_str) == cur {
        lines.push(format!(
            "   walk-back chain depth: {depth} (next /resume_previous → step {})",
            depth + 1
        ));
    }
    lines.push(format!(
        "\nclaude TUI sessions ({}, newest first — matches /resume picker):\n",
        sessions.len()
    ));
    let mut keyboard = vec![];
    for (i, s) in sessions.iter().enumerate() {
        let (tag, mark) = if current(s) {
            ("  ← current", "📍")
        } else {
            ("", "↩️")
        };
        let n = i + 1;
        let date = iso(s.mtime_ms as i64);
        lines.push(format!("{n}. {}  {}{tag}", &date[..16], s.title(60)));
        lines.push(format!("   `{}`", s.id));
        lines.extend(s.last.iter().map(|m| format!("   ↳ {m}")));
        let text = format!(
            "{mark} #{n} {} {}",
            date[5..16].replace('T', " "),
            s.title(40)
        );
        keyboard.push(vec![
            json!({"text":text,"callback_data":format!("resume:{}",clip(&s.id,8))}),
        ]);
    }
    lines.push(
        "\n👇 Tap a button to resume that session (UUID passed directly, no off-by-one risk)."
            .into(),
    );
    lines.push("Or use `/resume <number>`, `/resume <session-id>`, `/resume_previous`.".into());
    Reply {
        text: lines.join("\n"),
        keyboard,
    }
}

async fn list_reply(conf: &AgentConf, store: &Store) -> Reply {
    if project(conf).is_empty() {
        return Reply::plain(
            "CHANNEL_BOT_PROJECTS_DIR env var not set — cannot list claude sessions.",
        );
    }
    let sessions = list_sessions(conf, Some(15), None).await;
    if sessions.is_empty() {
        return Reply::plain("no claude TUI sessions in project dir (entrypoint=cli).");
    }
    let cur = current_id(conf, None).await;
    let chain = load_chain(store, conf, None).await;
    picker(&sessions, cur.as_deref(), &chain)
}

use crate::{
    agent::{Handle, Msg},
    commands, now_ms,
};
use std::sync::{
    atomic::{AtomicI64, Ordering},
    Arc,
};

#[derive(Clone, Default)]
pub(crate) struct Offers(Arc<AtomicI64>);

impl Offers {
    pub fn hold_until(&self, until: i64) {
        self.0.store(until, Ordering::Release);
    }
    pub fn held(&self) -> bool {
        now_ms() < self.0.load(Ordering::Acquire)
    }
    pub fn release(&self) {
        self.0.store(0, Ordering::Release)
    }
}

trait SwitchIo {
    async fn main_id(&self) -> Option<String>;
    fn hold(&self, ms: i64);
    async fn send(&self, keys: &[&str]) -> Result<(), String>;
    async fn sleep(&self, ms: u64);
}

struct Inline<'a> {
    main: &'a Handle,
    conf: &'a AgentConf,
    tmux: String,
}

impl SwitchIo for Inline<'_> {
    async fn main_id(&self) -> Option<String> {
        let reg = self.main.snapshot().await;
        if let Some(s) = reg["session"].as_str().filter(|s| !s.is_empty()) {
            return Some(s.into());
        }
        let path = self
            .conf
            .lanes_dir
            .clone()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| {
                self.conf
                    .workspace
                    .as_deref()
                    .unwrap_or(Path::new("."))
                    .join(".lanes")
            })
            .join("main-expected");
        let file = tokio::fs::read_to_string(path).await.ok()?;
        let id = file.trim_matches(space);
        (id.len() == 36 && id_chars(id)).then(|| id.to_string())
    }
    fn hold(&self, ms: i64) {
        if ms > 0 {
            self.main.cmd2_offers.hold_until(now_ms() + ms);
        } else {
            self.main.cmd2_offers.release();
            let tx = self.main.tx.clone();
            tokio::spawn(async move {
                let _ = tx.send(Msg::Wake).await;
            });
        }
    }
    async fn send(&self, keys: &[&str]) -> Result<(), String> {
        match self.main.commands.as_deref() { // [cmd] c1's guarded sender when the member has one
            Some(ctl) => commands::send_keys(ctl, keys).await,
            None => {
                let mut argv = vec!["tmux", "send-keys", "-t", self.tmux.as_str()];
                argv.extend_from_slice(keys);
                let (code, _, err) = commands::exec(&argv, std::time::Duration::from_millis(8000)).await;
                if code == 0 { Ok(()) } else { Err(format!("tmux send-keys failed ({code}): {}", err.trim())) }
            }
        }
    }
    async fn sleep(&self, ms: u64) {
        tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
    }
}

struct ResumeGuard<'a, T: SwitchIo>(&'a T);
impl<T: SwitchIo> Drop for ResumeGuard<'_, T> {
    fn drop(&mut self) {
        self.0.hold(0);
    }
}

#[derive(Debug, PartialEq)]
enum Switched {
    Unverified,
    Yes,
    No(Option<String>),
}

async fn switch(io: &impl SwitchIo, target: &str) -> Result<Switched, String> {
    let own = io.main_id().await.is_some_and(|id| !id.is_empty());
    let _guard = own.then(|| {
        io.hold(30_000);
        ResumeGuard(io)
    });
    let _ = io.send(&["Escape"]).await;
    io.sleep(200).await;
    let _ = io.send(&["C-c"]).await;
    io.sleep(600).await;
    io.send(&[&format!("/resume {target}"), "Enter"]).await?;
    if !own {
        return Ok(Switched::Unverified);
    }
    for _ in 0..30 {
        io.sleep(500).await;
        if io.main_id().await.as_deref() == Some(target) {
            return Ok(Switched::Yes);
        }
    }
    Ok(Switched::No(io.main_id().await))
}

fn not_taken(target: &str, now: Option<&str>) -> String {
    let current = now
        .filter(|id| !id.is_empty())
        .map(|id| format!("`{}`", clip(id, 8)))
        .unwrap_or_else(|| "（還沒登記）".into());
    format!(
        "⚠️ 沒切成 `{}`：主線現在是 {current}。其他都沒動；用 /resume_list 再選一次。",
        clip(target, 8)
    )
}

fn id_chars(s: &str) -> bool {
    s.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}

fn select(sessions: &[Session], args: &str) -> Result<usize, String> {
    let index = if args.is_empty() {
        return Err(
            "usage: `/resume <number|session-id>` (see `/resume_list`) or `/resume_previous`."
                .into(),
        );
    } else if args.len() <= 2 && args.bytes().all(|b| b.is_ascii_digit()) {
        let n = args.parse::<usize>().unwrap();
        if n == 0 || n > sessions.len() {
            return Err(format!(
                "number out of range (1-{}); use `/resume_list` to see ids.",
                sessions.len()
            ));
        }
        n - 1
    } else if args.len() >= 8 && id_chars(args) {
        let prefix = args.to_ascii_lowercase();
        let hits: Vec<_> = sessions
            .iter()
            .enumerate()
            .filter(|(_, s)| s.id.starts_with(&prefix))
            .map(|(i, _)| i)
            .collect();
        match hits.as_slice() {
            [] => {
                return Err(format!(
                    "no session matched prefix `{args}` — see `/resume_list`"
                ))
            }
            [i] => *i,
            _ => {
                return Err(format!(
                    "prefix `{args}` ambiguous (matched {}); use more chars or numeric index.",
                    hits.len()
                ))
            }
        }
    } else {
        return Err(format!("unrecognized session ref `{args}` — use number from /resume_list or a session-id prefix."));
    };
    if index == 0 {
        return Err("that is already the current session — nothing to do.".into());
    }
    Ok(index)
}

async fn resume(conf: &AgentConf, store: &Store, io: &impl SwitchIo, args: Option<&str>) -> String {
    if project(conf).is_empty() {
        return "CHANNEL_BOT_PROJECTS_DIR env var not set — cannot resume.".into();
    }
    let sessions = list_sessions(conf, Some(50), None).await;
    if sessions.is_empty() {
        return "no claude TUI sessions found.".into();
    }
    if sessions.len() == 1 {
        return if args.is_some() {
            "only one session exists — nothing to switch to."
        } else {
            "only one session exists — nothing to walk back to."
        }
        .into();
    }
    let (index, walk, label) = if let Some(args) = args {
        let index = match select(&sessions, args) {
            Ok(i) => i,
            Err(e) => return e,
        };
        (index, None, "resume by session id (tmux inline-switch)")
    } else {
        let mut chain = load_chain(store, conf, None).await;
        if chain.ids.last() != Some(&sessions[0].id) {
            chain.ids = vec![sessions[0].id.clone()];
        }
        let Some(index) = sessions.iter().position(|s| !chain.ids.contains(&s.id)) else {
            return format!("walked back through all {} session(s) — no older history. use `/resume_list` to jump anywhere.",chain.ids.len());
        };
        chain.ids.push(sessions[index].id.clone());
        chain.ts = json!(now_ms());
        (index, Some(chain), "resume_previous (chain walk-back)")
    };
    let target = &sessions[index];
    match switch(io, &target.id).await {
        Err(e) => return format!("❌ {label} failed: {e}"),
        Ok(Switched::No(now)) => return not_taken(&target.id, now.as_deref()),
        Ok(Switched::Yes | Switched::Unverified) => {}
    }
    if let Some(chain) = walk {
        save_chain(store, conf, &chain).await;
        let depth = chain.ids.len();
        target.reply(
            &format!("↩️ walk-back step {}", depth - 1),
            &format!("_(chain depth {depth}; `/resume_previous` again to go further back)_"),
        )
    } else {
        save_chain(
            store,
            conf,
            &Chain {
                ids: vec![target.id.clone()],
                ts: json!(now_ms()),
            },
        )
        .await;
        target.reply(
            &format!("↩️ inline-switched to session #{}", index + 1),
            "_(same TUI process — chain reset)_",
        )
    }
}

/// A4 passes the authorized, normalized text. A18 re-enters with `/resume <prefix>`.
/// Bare `/resume` falls through to the shared TUI handler.
pub(crate) async fn handle(
    conf: &AgentConf,
    store: &Store,
    main: &Handle,
    text: &str,
) -> Option<Reply> {
    let mut words = text.split(space).filter(|w| !w.is_empty());
    let cmd = words.next()?.to_ascii_lowercase();
    let args = words.collect::<Vec<_>>().join(" ");
    let reference = match cmd.as_str() {
        "/resume_list" | "/sessions" | "/list" => return Some(list_reply(conf, store).await),
        "/resume_previous" => None,
        "/resume" if !args.is_empty() => Some(args.as_str()),
        _ => return None,
    };
    let tmux = conf
        .tmux
        .clone()
        .unwrap_or_else(|| format!("claude-{}", conf.name));
    Some(Reply::plain(
        resume(conf, store, &Inline { main, conf, tmux }, reference).await,
    ))
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        path::PathBuf,
        time::{Duration, UNIX_EPOCH},
    };

    struct Project(PathBuf);
    impl Project {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("onwtest-c2-{}", crate::onsen::uuid()));
            fs::create_dir(&dir).unwrap();
            Self(dir)
        }
        fn conf(&self) -> AgentConf {
            let mut a: AgentConf = toml::from_str("name='adam'").unwrap();
            a.channel_bot_projects_dir = Some(self.0.clone());
            a.channel_bot_resume_chain_file = Some(self.0.join("prior"));
            a
        }
        fn write(&self, id: &str, sec: u64, text: &str) {
            let path = self.0.join(format!("{id}.jsonl"));
            fs::write(&path, text).unwrap();
            File::open(path)
                .unwrap()
                .set_modified(UNIX_EPOCH + Duration::from_secs(sec))
                .unwrap()
        }
        fn cli(&self, id: &str, sec: u64) {
            self.write(
                id,
                sec,
                r#"{"entrypoint":"cli","role":"user","content":"在嗎"}"#,
            )
        }
    }
    impl Drop for Project {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[tokio::test]
    async fn cli_head_and_tail_are_independent() {
        let dir = Project::new();
        dir.cli("a", 1);
        dir.write("b",2,r#"{bad
{"entrypoint":"","role":"user","content":"<system>hidden"}
{"entrypoint":"cli","message":{"role":"user","content":[{"type":"tool_result"},"  開始  了","later"]}}
{"role":"user","content":"<channel name=\"t\"> one  </channel>"}
{"role":"assistant","content":"reply"}
{"role":"user","content":"<local-command-stdout>output"}
{"role":"user","content":["two",{"type":"text","text":"three"}]}"#);
        dir.write("c", 3, r#"{"entrypoint":"sdk"}"#);
        fs::create_dir(dir.0.join("ignore.jsonl")).unwrap();
        let conf = dir.conf();
        let list = list_sessions(&conf, None, None).await;
        assert_eq!(list.len(), 2);
        assert_eq!(current_id(&conf, None).await.as_deref(), Some("b"));
        assert_eq!(list[0].first.as_deref(), Some("開始 了"));
        assert_eq!(list[0].last, ["one", "two three"]);
        assert_eq!(list[1].id, "a");
        dir.cli("d", 4);
        assert_eq!(current_id(&conf, None).await.as_deref(), Some("d"));
        assert!(list_sessions(&conf, None, Some(Path::new("")))
            .await
            .is_empty());
    }

    #[test]
    fn windows_and_message_filters() {
        let dir = Project::new();
        let last = r#"{"role":"user","content":"final"}"#;
        dir.write(
            "a",
            2,
            &format!("{}\n{last}\nBAD\n{last}", "界".repeat(32768)),
        );
        let rows = tail(
            &dir.0.join("a.jsonl"),
            200,
            Some((last.len() * 2 + 5) as u64),
        )
        .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(excerpt(&rows[0]).unwrap().1, "final");
        assert_eq!(clip("😀😀", 2), "😀");
        assert_eq!(
            unwrap_channel("<channelled>x</channel>"),
            "<channelled>x</channel>"
        );
        for text in [
            "<system",
            "<command-",
            "<local-command-",
            "Caveat: The messages below",
            "Continue from where you left off",
            "x <user-prompt-submit-hook",
        ] {
            assert!(excerpt(&json!({"role":"user","content":text})).is_none())
        }
        assert_eq!(
            excerpt(&json!({"role":"assistant","content":"abc\t c"})),
            Some(("asst", "abc c".into()))
        );
        dir.write(
            "b",
            1,
            &format!("{}\n{{\"entrypoint\":\"cli\"}}", "x".repeat(32768)),
        );
        assert!(scan(&dir.0, 30).is_empty());
    }

    #[tokio::test]
    async fn chain_import_and_per_project_persistence() {
        let dir = Project::new();
        let mut conf = dir.conf();
        let db = dir.0.join("node.db");
        let store = Store::open(&db).unwrap();
        fs::write(dir.0.join("prior"), r#"{"ids":["a",7,"a"],"ts":1}"#).unwrap();
        let mut chain = load_chain(&store, &conf, None).await;
        assert_eq!(chain.ids, ["a", "a"]);
        assert_eq!(chain.ts, 1);
        chain.ids.push("b".into());
        save_chain(&store, &conf, &chain).await;
        fs::write(dir.0.join("prior"), "{").unwrap();
        assert_eq!(
            load_chain(&Store::open(&db).unwrap(), &conf, None).await,
            chain
        );
        conf.name = "eve".into();
        assert!(load_chain(&store, &conf, None).await.ids.is_empty());
        assert_eq!(Chain::parse(r#"{"ids":"bad","ts":3}"#).ts, 0);
        let s = Session {
            id: "abc".into(),
            ..Default::default()
        };
        assert_eq!(
            s.reply("here", "end"),
            "here → `abc…`\nstarted: (no preview)\n\nend"
        );
    }

    #[tokio::test]
    async fn list_has_fifteen_rows_and_prefix_callbacks() {
        let dir = Project::new();
        let db = Store::open(Path::new(":memory:")).unwrap();
        let conf = dir.conf();
        assert_eq!(
            list_reply(&conf, &db).await.text,
            "no claude TUI sessions in project dir (entrypoint=cli)."
        );
        for i in 0..15 {
            dir.cli(&format!("12345678-{i}"), i)
        }
        dir.cli("abcdef12-new", 60);
        save_chain(
            &db,
            &conf,
            &Chain::parse(r#"{"ids":["old","abcdef12-new"]}"#),
        )
        .await;
        let r = list_reply(&conf, &db).await;
        assert!(r.text.starts_with("📍 *current session*  `abcdef12-new`\n   started: 在嗎\n   last user questions:\n     • 在嗎\n   walk-back chain depth: 2 (next /resume_previous → step 3)\n\nclaude TUI sessions (15, newest first — matches /resume picker):\n\n1. 1970-01-01T00:01  在嗎  ← current\n   `abcdef12-new`\n   ↳ 在嗎\n"));
        assert!(r.text.contains("\n15. ") && !r.text.contains("`12345678-0`"));
        assert_eq!(r.keyboard.len(), 15);
        assert_eq!(
            r.keyboard[0][0],
            json!({"text":"📍 #1 01-01 00:01 在嗎","callback_data":"resume:abcdef12"})
        );
    }

    use std::cell::{Cell, RefCell};
    #[derive(Default)]
    struct FakeSwitch {
        reads: Cell<usize>,
        change: usize,
        sent: RefCell<Vec<String>>,
        fail: bool,
    }
    impl SwitchIo for FakeSwitch {
        async fn main_id(&self) -> Option<String> {
            let n = self.reads.get();
            self.reads.set(n + 1);
            if self.change == 0 {
                return None;
            }
            Some(
                if self.change == 99 || n >= self.change {
                    "b"
                } else {
                    "a"
                }
                .into(),
            )
        }
        fn hold(&self, ms: i64) {
            self.sent.borrow_mut().push(format!("hold {ms}"))
        }
        async fn send(&self, keys: &[&str]) -> Result<(), String> {
            self.sent.borrow_mut().push(keys.join("|"));
            if keys.len() == 1 || self.fail {
                Err("send error".into())
            } else {
                Ok(())
            }
        }
        async fn sleep(&self, ms: u64) {
            self.sent.borrow_mut().push(format!("wait {ms}"))
        }
    }
    #[tokio::test]
    async fn verified_on_third_poll_no_poll_without_main_and_always_release() {
        let io = FakeSwitch {
            change: 3,
            ..Default::default()
        };
        assert_eq!(switch(&io, "b").await.unwrap(), Switched::Yes);
        assert_eq!(io.reads.get(), 4);
        assert_eq!(
            *io.sent.borrow(),
            [
                "hold 30000",
                "Escape",
                "wait 200",
                "C-c",
                "wait 600",
                "/resume b|Enter",
                "wait 500",
                "wait 500",
                "wait 500",
                "hold 0"
            ]
        );
        let io = FakeSwitch::default();
        assert_eq!(switch(&io, "b").await.unwrap(), Switched::Unverified);
        assert_eq!(io.reads.get(), 1);
        assert_eq!(
            *io.sent.borrow(),
            ["Escape", "wait 200", "C-c", "wait 600", "/resume b|Enter"]
        );
        let io = FakeSwitch {
            fail: true,
            change: 1,
            ..Default::default()
        };
        assert_eq!(switch(&io, "b").await.unwrap_err(), "send error");
        assert_eq!(io.sent.borrow().last().unwrap(), "hold 0");
    }

    #[tokio::test]
    async fn explicit_pick_reset_and_failed_walk_keeps_chain() {
        let dir = Project::new();
        let db = Store::open(Path::new(":memory:")).unwrap();
        let conf = dir.conf();
        dir.cli("a", 2);
        dir.cli("b", 1);
        let io = FakeSwitch {
            change: 1,
            ..Default::default()
        };
        let r = resume(&conf, &db, &io, Some("02")).await;
        assert_eq!(r,"↩️ inline-switched to session #2 → `b…`\nstarted: 在嗎\n\nlast user questions:\n  • 在嗎\n\n_(same TUI process — chain reset)_");
        assert_eq!(load_chain(&db, &conf, None).await.ids, ["b"]);
        let io = FakeSwitch {
            change: 99,
            ..Default::default()
        };
        assert!(resume(&conf, &db, &io, Some("1"))
            .await
            .starts_with("that is already"));
        assert!(io.sent.borrow().is_empty());
        let old = Chain::parse(r#"{"ids":["a","b"],"ts":10}"#);
        save_chain(&db, &conf, &old).await;
        dir.cli("d", 3);
        let r = resume(&conf, &db, &io, None).await;
        // Look up the main again on failure. Here it is b, independent of the mtime leader d.
        assert_eq!(
            r,
            "⚠️ 沒切成 `a`：主線現在是 `b`。其他都沒動；用 /resume_list 再選一次。"
        );
        assert_eq!(io.reads.get(), 32);
        assert_eq!(load_chain(&db, &conf, None).await, old);
    }

    #[tokio::test]
    async fn walk_uses_latest_order_and_only_skips_visited_ids() {
        let dir = Project::new();
        let db = Store::open(Path::new(":memory:")).unwrap();
        let conf = dir.conf();
        dir.cli("b", 3);
        dir.cli("a", 2);
        dir.cli("c", 1);
        save_chain(&db, &conf, &Chain::parse(r#"{"ids":["a","b"]}"#)).await;
        let io = FakeSwitch::default();
        let r = resume(&conf, &db, &io, None).await;
        assert!(r.starts_with("↩️ walk-back step 2 → `c…`"));
        assert!(r.ends_with("_(chain depth 3; `/resume_previous` again to go further back)_"));
        assert_eq!(load_chain(&db, &conf, None).await.ids, ["a", "b", "c"]);
        dir.cli("c", 4);
        assert!(resume(&conf, &db, &io, None)
            .await
            .starts_with("walked back through all 3 session(s)"));
        assert_eq!(io.sent.borrow().last().unwrap(), "/resume c|Enter");
    }

    #[tokio::test]
    async fn numeric_prefixes_never_become_picker_numbers() {
        let dir = Project::new();
        dir.cli("abcdef01-1", 3);
        dir.cli("12345678-a", 2);
        dir.cli("12345678-b", 1);
        let conf = dir.conf();
        let db = Store::open(Path::new(":memory:")).unwrap();
        let io = FakeSwitch::default();
        assert_eq!(
            resume(&conf, &db, &io, Some("12345678")).await,
            "prefix `12345678` ambiguous (matched 2); use more chars or numeric index."
        );
        for (arg, msg) in [
            ("123", "unrecognized"),
            ("00", "number out"),
            ("4", "number out"),
            ("cccccccc", "no session"),
        ] {
            assert!(resume(&conf, &db, &io, Some(arg)).await.starts_with(msg))
        }
        assert!(io.sent.borrow().is_empty());
        dir.cli("12345678-b", 4);
        assert!(resume(&conf, &db, &io, Some("ABCDEF01"))
            .await
            .contains("#2"));
        assert_eq!(io.sent.borrow().last().unwrap(), "/resume abcdef01-1|Enter");
    }

    #[tokio::test]
    async fn main_expected_fallback_and_picker_aliases() {
        use crate::agent::{spawn, Deps, HookEvent};
        let dir = Project::new();
        dir.cli("abcdef01-0", 10);
        let db = Store::open(Path::new(":memory:")).unwrap();
        let mut conf = dir.conf();
        conf.lanes_dir = Some(dir.0.clone());
        let main = spawn("adam".into(), db.clone(), Deps { lab: true, ..Default::default() }) // [cmd] p7 S3: outside the lab a main registers only as the session its launcher named
            .await
            .unwrap();
        let io = Inline {
            main: &main,
            conf: &conf,
            tmux: "unused".into(),
        };
        let path = dir.0.join("main-expected");
        fs::write(&path, "not-a-session").unwrap();
        assert_eq!(io.main_id().await, None);
        let uuid = crate::onsen::uuid();
        fs::write(&path, format!(" {uuid}\n")).unwrap();
        assert_eq!(io.main_id().await, Some(uuid));
        main.hook(HookEvent {
            event: "SessionStart".into(),
            pid: Some(77),
            session_id: Some("registered".into()),
            ..Default::default()
        })
        .await;
        assert_eq!(io.main_id().await.as_deref(), Some("registered"));
        for cmd in ["/LIST", "/sessions", "/resume_list"] {
            let r = handle(&conf, &db, &main, cmd).await.unwrap();
            assert_eq!(r.keyboard[0][0]["callback_data"], "resume:abcdef01");
        }
        assert!(handle(&conf, &db, &main, "/resume  ").await.is_none());
        assert!(handle(&conf, &db, &main, "/resume@wrong 2").await.is_none());
    }
}
