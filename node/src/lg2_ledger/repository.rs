//! A28, A32–33. Run these synchronous operations on the lane writer's
//! blocking worker. Git always has an explicit directory and writer.
use super::*;
use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    process::Command,
};
pub struct Memory {
    pub dir: PathBuf,
    pub agent: String,
    pub email: String,
}
struct Output {
    ok: bool,
    out: String,
    err: String,
}
impl Memory {
    pub fn new(dir: PathBuf, agent: &str, email: Option<&str>) -> Self {
        let email = email
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| {
                format!(
                    "{}@fleet.local",
                    agent.to_lowercase().replace(
                        |c: char| !c.is_ascii_alphanumeric() && !".-_".contains(c),
                        "-"
                    )
                )
            });
        Self {
            dir,
            agent: agent.into(),
            email,
        }
    }
    pub fn main(&self) -> String {
        format!("{}.main", self.agent)
    }
    pub fn ensure_index(&self) {
        if fs::create_dir_all(&self.dir).is_ok() {
            let _ = fs::File::create_new(self.dir.join("MEMORY.md"));
        }
    }
    fn git(&self, args: &[&str], who: Option<&str>) -> Output {
        let mut cmd = Command::new("git");
        cmd.arg("-C").arg(&self.dir).args(args);
        if let Some(name) = who {
            for k in ["GIT_AUTHOR", "GIT_COMMITTER"] {
                cmd.env(format!("{k}_NAME"), name)
                    .env(format!("{k}_EMAIL"), &self.email);
            }
        }
        match cmd.output() {
            Ok(o) => Output {
                ok: o.status.success(),
                out: String::from_utf8_lossy(&o.stdout).into(),
                err: cut(String::from_utf8_lossy(&o.stderr).trim(), 200),
            },
            Err(_) => Output {
                ok: false,
                out: String::new(),
                err: String::new(),
            },
        }
    }
    fn head(&self) -> String {
        self.git(&["rev-parse", "--short", "HEAD"], None)
            .out
            .trim()
            .to_owned()
    }
    pub fn commit(
        &self,
        target: Option<&Path>,
        lane: Option<&str>,
        thread: Option<&str>,
        session: &str,
    ) -> Option<(String, String, String)> {
        if !self.dir.is_dir() {
            return None;
        }
        let rel = if let Some(file) = target {
            let real = fs::canonicalize(file).ok()?;
            let sub = real.strip_prefix(fs::canonicalize(&self.dir).ok()?).ok()?;
            if sub.as_os_str().is_empty() {
                return None;
            }
            Some(sub.to_string_lossy().into_owned())
        } else {
            None
        };
        if !self.dir.join(".git").is_dir() {
            self.git(&["init", "-q"], None);
        }
        let status = self.git(&["status", "--porcelain"], None);
        let changed: Vec<_> = status
            .out
            .lines()
            .filter_map(|l| l.get(3..))
            .filter(|l| !l.is_empty())
            .collect();
        if changed.is_empty() {
            return None;
        }
        let rel = rel.unwrap_or_else(|| changed.join(", ").chars().take(200).collect());
        let name = lane
            .filter(|l| !l.is_empty())
            .map(String::from)
            .unwrap_or_else(|| self.main());
        let msg = format!(
            "memory: {rel}\n\nlane={name} thread={} session={session}",
            thread.filter(|t| !t.is_empty()).unwrap_or("-")
        );
        self.git(&["add", "-A"], Some(&name));
        if !self.git(&["commit", "-q", "-m", &msg], Some(&name)).ok {
            return None;
        }
        let sha = self.head();
        (!sha.is_empty()).then_some((sha, rel, name))
    }
    pub fn hook(
        payload: &[u8],
        dir: Option<&Path>,
        agent: &str,
        email: Option<&str>,
        lane: Option<&str>,
        thread: Option<&str>,
        final_stop: bool,
    ) -> Option<V> {
        let p: V = serde_json::from_slice(payload).ok()?;
        if !final_stop && !matches!(s(&p["tool_name"]), "Write" | "Edit" | "MultiEdit") {
            return None;
        }
        let dir = dir.map(PathBuf::from).or_else(|| {
            Some(
                Path::new(p["transcript_path"].as_str()?)
                    .parent()?
                    .join("memory"),
            )
        })?;
        let name = if agent.is_empty() {
            Path::new(s(&p["cwd"])).file_name()?.to_str()?
        } else {
            agent
        };
        let file = (!final_stop).then(|| Path::new(s(&p["tool_input"]["file_path"])));
        let (sha, rel, who) =
            Self::new(dir, name, email).commit(file, lane, thread, s(&p["session_id"]))?;
        if final_stop || lane.is_some_and(|l| !l.is_empty()) {
            return None;
        }
        Some(
            json!({"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":format!("〔記憶版控〕這次寫入已提交 {sha}（{rel}，lane={who}）。記憶目錄是 git：memory_history 看誰在什麼時候改了什麼；要退回這一次就用 memory_revert(sha=\"{sha}\", reason=…)，會產生一筆退回的提交，不要手動改回去。")}}),
        )
    }
    pub(super) fn write(
        &self,
        id: &str,
        body: &str,
        why: &str,
        lane: &str,
        thread: &str,
    ) -> io::Result<String> {
        fs::create_dir_all(&self.dir)?;
        let file = format!("decision_{id}.md");
        let desc = cut(&line(body), 80);
        fs::write(self.dir.join(&file),format!("---\nname: {id}\ndescription: {desc}\nmetadata:\n  type: feedback\n---\n\n{body}\n\n**Why:** {why}\n\n**Source:** 記憶提案 {id}（{lane}，thread {thread}），主線決定。\n"))?;
        let idx = self.dir.join("MEMORY.md");
        let cur = fs::read_to_string(&idx).unwrap_or_default();
        let prefix = if !cur.is_empty() && !cur.ends_with('\n') {
            "\n"
        } else {
            ""
        };
        writeln!(
            OpenOptions::new().create(true).append(true).open(idx)?,
            "{prefix}- [{id}]({file}) — {desc}"
        )?;
        let who = self.main();
        if !self.dir.join(".git").exists() {
            self.git(&["init", "-q"], Some(&who));
        }
        self.git(&["add", "-A"], Some(&who));
        self.git(
            &[
                "commit",
                "-q",
                "-m",
                &format!("memory: {file}\n\nlane={who} thread={thread} proposal={id}"),
            ],
            Some(&who),
        );
        Ok(file)
    }
    pub fn history(&self, a: &V) -> String {
        if !self.dir.join(".git").exists() {
            return "the memory directory has no history yet (nothing has been written since it was put under version control).".into();
        }
        let n = number(&a["limit"]);
        let n = if n == 0. || n.is_nan() {
            15.
        } else {
            n.clamp(1., 50.)
        };
        let limit = format!("-n{n}");
        let file = txt(&a["file"]);
        let file = file.trim();
        let mut args = vec![
            "log",
            &limit,
            "--date=iso-strict",
            "--name-only",
            "--format=%x1e%h%x1f%ad%x1f%an%x1f%s%x1f%b",
        ];
        if !file.is_empty() {
            args.extend(["--", file]);
        }
        let r = self.git(&args, None);
        if !r.ok {
            return format!(
                "memory_history failed: {}",
                if r.err.is_empty() {
                    "git log failed"
                } else {
                    &r.err
                }
            );
        }
        let mut rows = vec![];
        for rec in r.out.split('\x1e').map(str::trim).filter(|s| !s.is_empty()) {
            let mut lines = rec.split('\n');
            let parts: Vec<_> = lines.next().unwrap_or("").split('\x1f').collect();
            let [sha, at, author, subject, body, ..] = parts.as_slice() else {
                continue;
            };
            let thread = body
                .split_once("thread=")
                .and_then(|(_, tail)| tail.split(char::is_whitespace).next())
                .filter(|t| !t.is_empty())
                .unwrap_or("-");
            let files = lines
                .filter(|t| !t.is_empty())
                .collect::<Vec<_>>()
                .join(", ");
            rows.push(format!(
                "{sha} {} {author}（thread {thread}）{subject}{}",
                stamp(at),
                if files.is_empty() {
                    String::new()
                } else {
                    format!("：{files}")
                }
            ))
        }
        if rows.is_empty() {
            "no memory changes recorded.".into()
        } else {
            format!(
                "memory history, newest first (undo one with memory_revert(sha, reason)):\n{}",
                rows.join("\n")
            )
        }
    }
}
impl Lanes<'_> {
    pub fn revert(&mut self, m: &Memory, a: &V) -> String {
        let sha = txt(&a["sha"]);
        let sha = sha.trim();
        let reason = cut(&line(&txt(&a["reason"])), 300);
        if !(4..=40).contains(&sha.len()) || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
            return "memory_revert refused: sha must be a commit id from memory_history (hex)."
                .into();
        }
        if reason.is_empty() {
            return "memory_revert refused: reason is required (one line: why).".into();
        }
        if let Some(l) = self.state["curator"]["lane"].as_str() {
            return format!("memory_revert refused: the curator lane {l} holds the memory write right now; take it back first (curate_stop).");
        }
        if !m.dir.join(".git").exists()
            || !m
                .git(&["cat-file", "-e", &format!("{sha}^{{commit}}")], None)
                .ok
        {
            return format!("memory_revert refused: no commit {sha} in the memory history (memory_history lists them).");
        }
        let who = m.main();
        let subj = m
            .git(&["log", "-1", "--format=%s", sha], None)
            .out
            .trim()
            .to_owned();
        let r = m.git(&["revert", "--no-commit", sha], Some(&who));
        if !r.ok {
            m.git(&["revert", "--abort"], None);
            return format!("memory_revert failed: {sha} does not undo cleanly (a later change touched the same lines): {}. Nothing was changed; edit it by hand if you must.",r.err);
        }
        let c=m.git(&["commit","-q","-m",&format!("memory: revert {sha} ({subj})\n\nlane={who} thread=- reverts={sha} reason={reason}")],Some(&who));
        if !c.ok {
            m.git(&["revert", "--abort"], None);
            return format!("memory_revert failed: the revert could not be committed ({}). Nothing was changed.",if c.err.is_empty(){"nothing to revert"}else{&c.err});
        }
        let n = m.head();
        self.io.ledger(json!({"lane":"main","kind":"action","text":format!("主線退回記憶改動 {sha}（{subj}）：{reason}；退回的提交 {n}"),"refs":{"memory_revert":sha,"commit":n,"reason":reason}}));
        self.io
            .log("lane.memory_revert", json!({"sha":sha,"commit":n}));
        format!("reverted {sha} ({subj}) with commit {n} in your name; the memory files are back to what they were before it.")
    }
}

#[cfg(test)]
mod tests {
    use super::{super::fixtures::Lab, *};
    #[test]
    fn memory_git_writes_history_and_revert() {
        let mut lab = Lab::new();
        let m = Memory::new(lab.root.join("memory"), "Eve", None);
        assert!(m.history(&V::Null).contains("no history yet"));
        m.ensure_index();
        let idx = m.dir.join("MEMORY.md");
        fs::write(&idx, "keep").unwrap();
        m.ensure_index();
        assert_eq!(fs::read_to_string(&idx).unwrap(), "keep");
        let f = m.dir.join("facts.md");
        fs::write(&f, "one").unwrap();
        let hook = |path: &Path, lane: Option<&str>| {
            Memory::hook(json!({"tool_name":"Write","session_id":"S","transcript_path":lab.root.join("t.jsonl"),"tool_input":{"file_path":path}}).to_string().as_bytes(),None,"Eve",None,lane,Some("T"),false)
        };
        let context = hook(&f, None).unwrap();
        let sha = m.head();
        assert!(
            !sha.is_empty()
                && s(&context["hookSpecificOutput"]["additionalContext"]).contains(&sha)
        );
        fs::write(&idx, "two").unwrap();
        assert!(hook(&idx, Some("L1")).is_none());
        assert_eq!(
            m.git(&["log", "-1", "--format=%an %ae %cn %ce"], None)
                .out
                .trim(),
            "L1 eve@fleet.local L1 eve@fleet.local"
        );
        let h = m.history(&json!({"limit":1,"file":" facts.md "}));
        assert!(
            h.contains(&sha) && h.contains("Eve.main（thread T）memory: facts.md"),
            "{h}"
        );
        fs::write(&idx, "three").unwrap();
        assert!(m.commit(None, None, None, "S").is_some());
        let head = m.head();
        assert!(lab
            .get()
            .revert(&m, &json!({"sha":"aaaa0000","reason":"wrong"}))
            .contains("no commit"));
        assert!(lab
            .get()
            .revert(&m, &json!({"sha":sha}))
            .contains("reason is required"));
        lab.state["curator"] = json!({"lane":"L1"});
        assert!(lab
            .get()
            .revert(&m, &json!({"sha":sha,"reason":"bad"}))
            .contains("curator"));
        assert_eq!(m.head(), head);
    }
    #[test]
    fn origin_and_decisions_survive_revert() {
        let mut lab = Lab::new();
        let m = Memory::new(lab.root.join("memory"), "Eve", None);
        let lane = lab.lane("worker");
        let mut tok = json!({"evId":"e"});
        lab.io.rows = json!({"event":{"e":{"id":"e","thread":"T"},"j":{"id":"j","tg":{"message_id":5},"text":"Joey said it"}}});
        lab.live.queue.insert(
            "e".into(),
            json!({"ev":{"id":"e","source":"mesh","from":"peer"}}),
        );
        let proposal = json!({"kind":"memory_proposal","text":"remember eve\n〔Jev note","refs":{"joey":true,"source":"telegram"}});
        let r = lab.get().ledger_write(&lane, &mut tok, &proposal).unwrap();
        let id = txt(&tok["proposals"][0]["id"]);
        assert!(r.contains(&id) && id.len() == 9);
        assert_eq!(lab.io.ledger[0]["refs"]["joey"], false);
        assert_eq!(lab.io.rows["event"]["e"]["proposals"][0]["id"], id);
        lab.live.queue.get_mut("e").unwrap()["extra"] = json!([{"source":"telegram","id":"j"},{"source":"telegram","id":"s","synthetic":"ignored"}]);
        lab.get().ledger_write(&lane, &mut tok, &proposal).unwrap();
        assert!(s(&lab.io.ledger[1]["text"]).contains("Joey said it"));
        lab.io.rows["msg"] = json!({"q":{"state":"queued"}});
        assert_eq!(lab.get().facts()["proposals"][0]["shown"], false);
        lab.io.rows["msg"]["q"]["state"] = json!("bound");
        assert_eq!(lab.get().facts()["proposals"][0]["shown"], true);
        let arg = json!({"proposal_id":id,"decision":" Accept ","reason":"requested"});
        assert!(lab.get().memory_decide(&m, &arg).starts_with("accepted"));
        assert!(lab
            .get()
            .memory_decide(&m, &arg)
            .contains("already decided"));
        let path = m.dir.join(format!("decision_{id}.md"));
        assert!(!fs::read_to_string(&path).unwrap().contains("Jev"));
        assert!(fs::read_to_string(m.dir.join("MEMORY.md"))
            .unwrap()
            .contains(&id));
        let sha = m.head();
        assert!(lab
            .get()
            .revert(&m, &json!({"sha":sha,"reason":"wrong day"}))
            .starts_with("reverted"));
        assert_ne!(m.head(), sha);
        assert!(!path.exists());
        assert_eq!(
            lab.io.rows["event"]["e"]["proposals"][0]["decision"],
            "accept"
        );
        let id = &tok["proposals"][1]["id"];
        assert!(lab
            .get()
            .memory_decide(
                &m,
                &json!({"proposal_id":id,"decision":"rewrite","reason":"yes","text":"only Fridays"})
            )
            .starts_with("rewritten"));
        assert_eq!(
            lab.io.ledger.last().unwrap()["refs"]["rewritten_from"],
            "remember eve"
        );
        assert!(
            fs::read_to_string(m.dir.join(format!("decision_{}.md", s(id))))
                .unwrap()
                .contains("only Fridays")
        )
    }
    #[test]
    fn fixed_grant_guard_and_end_once() {
        use super::super::settings::{memory_guard, Guard};
        let mut lab = Lab::new();
        let m = Memory::new(lab.root.join("memory"), "Eve", None);
        m.ensure_index();
        lab.io.rows = json!({"event":{"e":{"id":"e","proposals":[{"id":"p1","joey":true},{"id":"p2","joey":true}]}}});
        assert!(lab.get().curate(&m, &V::Null).contains("2 proposal"));
        assert!(lab.get().curate(&m, &V::Null).contains("already holds"));
        let lane = lab.state["lanes"]["L1"].clone();
        let check = |tool: &str, to: &str| {
            memory_guard(
                &lab.root,
                &m.dir,
                &lab.root,
                &m.dir,
                &lane,
                tool,
                &json!({"file_path":"MEMORY.md","old_string":"old","new_string":to}),
            )
        };
        assert!(matches!(check("Edit", "old 建議刪除"), Guard::Allow));
        for t in ["Edit", "Write", "NotebookEdit"] {
            assert!(matches!(check(t, "new"), Guard::Deny(_)))
        }
        let mut a = json!({"proposal_id":"p1","decision":"accept","reason":"skip"});
        assert!(lab.get().memory_decide(&m, &a).contains("curator"));
        a["decision"] = json!("veto");
        assert!(lab.get().memory_decide(&m, &a).starts_with("vetoed"));
        lab.get().append("e", "proposals", json!({"id":"p3"}));
        lab.get().curator_done(&lane, &V::Null);
        let p = &lab.io.rows["event"]["e"]["proposals"];
        assert_eq!(p[0]["decision"], "veto");
        assert_eq!(p[1]["decision"], "curated");
        assert!(p[2]["decision"].is_null());
        let marker = lab.root.join("run/memory-writer");
        assert!(!marker.exists());
        lab.get().curate(&m, &V::Null);
        lab.live.running.insert("L2".into(), json!({"run":"r"}));
        lab.get().curate_stop();
        assert_eq!(lab.posts("SIGTERM").len(), 1);
        assert!(!marker.exists());
        lab.get().curate(&m, &V::Null);
        for _ in 0..2 {
            lab.get().curator_end("L3", "ended", "why")
        }
        assert_eq!(lab.posts("handToMain").len(), 1);
    }
}
