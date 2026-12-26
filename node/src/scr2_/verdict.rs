//! A29–30. Keep digests and durations only.
use super::work::Inputs;
use super::*;
use std::{
    fs::File,
    io::{self, Read, Seek, SeekFrom},
    os::unix::fs::MetadataExt,
};
pub fn rows(path: &Path, limit: u64, peek: bool) -> io::Result<(bool, Vec<Value>)> {
    let mut f = File::open(path)?;
    let size = f.metadata()?.len();
    let floor = if peek && size <= limit {
        0
    } else {
        (size + 1).saturating_sub(limit)
    };
    f.seek(SeekFrom::Start(floor.saturating_sub(1)))?;
    let mut b = Vec::new();
    f.take(limit).read_to_end(&mut b)?;
    let rows = b
        .split_inclusive(|x| *x == 10)
        .skip(usize::from(floor > 0))
        .filter_map(|l| {
            if l.last() != Some(&10) || l.len() > limit as usize {
                return None;
            }
            serde_json::from_slice(l).ok()
        })
        .collect();
    Ok((floor > 0, rows))
}
fn wait(command: &Value) -> Option<Option<f64>> {
    let raw = command.as_str()?.trim();
    let st = replace(
        r#"^(?:(?:export\s+)?[A-Za-z_]\w*=(?:[\w./:+-]+|'[^']*'|"[^"$\x60]*")[;\s]+)+"#,
        raw,
        |_| String::new(),
    );
    let parts = replace(r"\s*(?:;|\n|&&)\s*", &st, |_| "\n".into());
    let mut total = 0.;
    let mut any = false;
    for part in parts.split('\n').filter(|v| !v.is_empty()) {
        let Some(m) = cap(r"^sleep\s+(\d+(?:\.\d+)?)([smhd]?)$", part) else {
            return test(r"^(?:while|until)\s+[\s\S]+?(?:;|\n)\s*do\s+sleep\s+\d+(?:\.\d+)?[smhd]?\s*(?:;|\n)\s*done\s*;?$",&st).then_some(None);
        };
        any = true;
        total += m[1].parse::<f64>().ok()?
            * match m[2] {
                "m" => 60.,
                "h" => 3600.,
                "d" => 86400.,
                _ => 1.,
            };
    }
    any.then_some(total.is_finite().then_some(total))
}
fn tool_name(t: &str) -> String {
    if test(r"^[\w.-]{1,120}$", t) {
        t.into()
    } else {
        "tool".into()
    }
}
pub fn error_kind(row: &Value) -> String {
    if let Some(n) = safe(&row["apiErrorStatus"]).filter(|v| (100..=599).contains(v)) {
        return format!("HTTP {n}");
    }
    let e = s(&row["error"]);
    if test(r"^[a-z_]{1,40}$", e) {
        e.into()
    } else {
        "API error".into()
    }
}
fn hash(input: &Value) -> Option<String> {
    [
        "command",
        "file_path",
        "notebook_path",
        "path",
        "url",
        "pattern",
        "query",
        "target",
        "to",
        "id",
        "task_id",
        "skill",
    ]
    .into_iter()
    .find_map(|k| input[k].as_str().filter(|t| !t.is_empty()))
    .map(|v| digest(v, false))
}
#[derive(Clone)]
struct Call {
    name: String,
    hash: Option<String>,
    at: i64,
}
#[derive(Clone)]
struct Outcome {
    name: Option<String>,
    error: bool,
    at: i64,
}
#[derive(Clone)]
struct Assistant {
    wall: bool,
    error: bool,
    status: String,
    at: i64,
}
#[derive(Default, Clone)]
pub struct History {
    assistants: Vec<Assistant>,
    results: Vec<Outcome>,
    calls: Vec<Call>,
    bash: Option<Option<f64>>,
}
fn push<T>(v: &mut Vec<T>, item: T, n: usize) {
    v.push(item);
    if v.len() > n {
        v.remove(0);
    }
}
fn read_history(p: &Path) -> io::Result<History> {
    let mut h = History::default();
    let mut names = HashMap::new();
    let mut bash = Value::Null;
    for r in rows(p, 256 * 1024, false)?.1 {
        if truth(&r["isSidechain"]) || !matches!(s(&r["type"]), "assistant" | "user") {
            continue;
        }
        let Some(at) = at(&r["timestamp"]) else {
            continue;
        };
        let assistant = r["type"] == "assistant";
        if assistant {
            let error = r["isApiErrorMessage"] == true;
            let wall = error
                && (matches!(s(&r["error"]), "rate_limit" | "billing_error")
                    || r["apiErrorStatus"] == 429);
            push(
                &mut h.assistants,
                Assistant {
                    at,
                    wall,
                    error,
                    status: error_kind(&r),
                },
                3,
            )
        }
        for b in arr(&r["message"]["content"]) {
            if assistant && b["type"] == "tool_use" {
                let name = tool_name(s(&b["name"]));
                names.insert(b["id"].clone(), name.clone());
                bash = if name == "Bash" {
                    b["id"].clone()
                } else {
                    Value::Null
                };
                h.bash = if truth(&bash) {
                    wait(&b["input"]["command"])
                } else {
                    None
                };
                push(
                    &mut h.calls,
                    Call {
                        name,
                        at,
                        hash: hash(&b["input"]),
                    },
                    8,
                )
            } else if !assistant && b["type"] == "tool_result" {
                push(
                    &mut h.results,
                    Outcome {
                        name: names.get(&b["tool_use_id"]).cloned(),
                        error: b["is_error"] == true,
                        at,
                    },
                    3,
                );
                if b["tool_use_id"] == bash {
                    bash = Value::Null;
                    h.bash = None
                }
            }
        }
    }
    Ok(h)
}
#[derive(Default, Clone)]
pub struct Hooks {
    sid: String,
    history: History,
    clipped: Option<String>,
    edge: Option<i64>,
    task_list: Option<String>,
}
impl Hooks {
    pub fn task_list(&self, sid: &str) -> Option<&str> {
        self.task_list.as_deref().filter(|_| sid == self.sid)
    }
    pub fn hook(&mut self, sid: &str, event: &str, b: &crate::agent::HookEvent, at: i64) {
        if sid != self.sid {
            *self = Self {
                sid: sid.into(),
                ..Default::default()
            }
        }
        if b.task_list_id.is_some() {
            self.task_list = b.task_list_id.clone()
        }
        let name = tool_name(b.tool_name.as_deref().unwrap_or_default());
        let h = &mut self.history;
        if event == "PreToolUse" {
            let input = b
                .tool_input
                .as_ref()
                .filter(|v| !v.is_null())
                .or(b.tool_brief.as_ref())
                .unwrap_or(&Value::Null);
            let hash = b
                .watch_hash
                .clone()
                .filter(|v| test(r"^[a-f0-9]{64}$", v))
                .or_else(|| hash(input));
            let clipped = b.watch_command_clipped == Some(true);
            h.bash = if name == "Bash" && !clipped {
                wait(&input["command"])
            } else {
                None
            };
            self.clipped = if name == "Bash" && clipped {
                hash.clone()
            } else {
                None
            };
            push(&mut h.calls, Call { name, hash, at }, 8);
        } else {
            if matches!(event, "PostToolUse" | "PostToolUseFailure") {
                push(
                    &mut h.results,
                    Outcome {
                        name: Some(name),
                        error: b.tool_error.as_ref() == Some(&Value::Bool(true))
                            || event == "PostToolUseFailure",
                        at,
                    },
                    3,
                )
            } else if !(matches!(event, "StopFailure" | "SessionEnd")
                || event == "Stop" && b.phase.as_deref() == Some("final"))
            {
                return;
            }
            h.bash = None;
            self.clipped = None;
        }
        self.edge = Some(at);
    }
}
#[derive(Default)]
pub struct Reader {
    key: Option<(PathBuf, u64, u64, i64, i64)>,
    saved: History,
}
impl Reader {
    pub fn read(&mut self, path: Option<&Path>, sid: &str, hooks: &Hooks) -> History {
        let mut h = path
            .and_then(|p| {
                let m = p.metadata().ok()?;
                let key = Some((p.to_owned(), m.ino(), m.len(), m.mtime(), m.mtime_nsec()));
                if self.key != key {
                    self.saved = read_history(p).ok()?;
                    self.key = key
                }
                Some(self.saved.clone())
            })
            .unwrap_or_default();
        if sid == hooks.sid {
            let k = &hooks.history;
            if !(hooks.clipped.is_some()
                && hooks.clipped.as_ref() == h.calls.last().and_then(|c| c.hash.as_ref()))
                && hooks.edge >= Some(h.calls.last().map_or(0, |c| c.at))
            {
                h.bash = k.bash
            }
            if !k.calls.is_empty() {
                h.calls = k.calls.clone()
            }
            if k.results.len() >= 3
                && k.results.last().unwrap().at >= h.results.last().map_or(0, |r| r.at)
            {
                h.results = k.results.clone()
            }
        }
        h
    }
}

fn main_session(o: &Value) -> &Value {
    arr(&o["sessions"])
        .iter()
        .find(|r| r["kind"] == "main")
        .unwrap_or(&Value::Null)
}
fn menu<'a>(view: &'a Value, o: &'a Value) -> Option<&'a str> {
    let blocker = arr(&main_session(o)["blockers"])
        .iter()
        .find(|v| truth(&v["menu_kind"]))
        .and_then(|v| v["menu_kind"].as_str());
    let d = &view["detail"];
    if truth(&d["waitingFor"])
        && (matches!(s(&view["state"]), "waiting" | "walled") || truth(&d["walled"]))
    {
        let k = s(&d["waitingFor"]);
        return if matches!(
            k,
            "permission"
                | "model_picker"
                | "trust_folder"
                | "usage_limit_options"
                | "resume_picker"
                | "plan_or_question"
                | "login"
                | "refusal_fallback"
                | "switch_confirm"
                | "other"
        ) {
            Some(k)
        } else {
            blocker.or(Some("other"))
        };
    }
    blocker
}
fn waiting(view: &Value, o: &Value) -> bool {
    main_session(o)["doing"]["kind"] == "waiting_subagents"
        || num(&view["detail"]["subagents"]) > 0.
        || view["state"] == "idle" && num(&o["background"]["agents"]) > 0.
}
pub fn counts(view: &Value, o: &Value, c: &Value) -> Value {
    let mut v = view.clone();
    let b = &o["background"];
    let agents = if !b["agents"].is_null() {
        b["agents"].clone()
    } else if truth(c) && !truth(&c["truncated"]) {
        json!(arr(&c["children"])
            .iter()
            .filter(|r| r["kind"] == "subagent" && r["state"] == "running")
            .count())
    } else {
        Value::Null
    };
    let shells = if !b["shells"].is_null() {
        &b["shells"]
    } else if truth(&c["shells_scanning"]) || truth(&c["shells_history_limited"]) {
        &Value::Null
    } else {
        &c["running_shells"]
    };
    v["detail"]["counts"] = json!({"agents":agents,"shells":shells,"monitors":b["monitors"],"tasks":b["tasks"],"jobs":c["running_jobs"],"pending":o["queue"]["pending"],"unread_by_member":o["queue"]["unread_by_member"]});
    v
}
#[derive(Default)]
pub struct Clocks(HashMap<&'static str, (Value, i64)>);
impl Clocks {
    fn since(&mut self, k: &'static str, v: Value, now: i64) -> i64 {
        let entry = self.0.entry(k).or_insert((Value::Null, now));
        if entry.0 != v {
            *entry = (v, now)
        }
        entry.1
    }
    pub fn verdict(
        &mut self,
        view: &Value,
        o: &Value,
        i: &Inputs,
        h: &History,
        dues: &[i64],
        conf: &AgentConf,
        now: i64,
    ) -> Value {
        let sid = &i.sid;
        let c = &i.children;
        let d = &view["detail"];
        let main = main_session(o);
        let bg = &o["background"];
        let since = at(&main["activity_since"]).unwrap_or(now);
        let idle = view["state"] == "idle";
        let tool = &d["tool"];
        let name = s(&tool["name"]);
        let children = arr(&c["children"])
            .iter()
            .filter(|v| v["kind"] == "subagent")
            .collect::<Vec<_>>();
        let running = children
            .iter()
            .filter(|v| v["state"] == "running")
            .collect::<Vec<_>>();
        let complete = truth(c)
            && (!truth(&c["truncated"])
                || num(&c["running"])
                    <= arr(&c["children"])
                        .iter()
                        .filter(|v| v["state"] == "running")
                        .count() as f64);
        let waiting = waiting(view, o);
        let kind = menu(view, o);
        let wall = truth(&d["walled"]) || view["state"] == "walled";
        let menu_since = self.since("watch.menu", json!([sid, kind]), now);
        let wall_since = self.since("watch.wall", json!([sid, wall]), now);
        let no_running = self.since(
            "watch.children",
            json!([sid, waiting && truth(c) && running.is_empty()]),
            now,
        );
        let ms = |v: Option<f64>, default: f64| {
            v.filter(|n| n.is_finite() && *n >= 0.).unwrap_or(default) * 1000.
        };
        let minutes = |t: i64| (now - t).max(0) / 60000;
        let result = |k: &str, t: i64, e: String| json!({"kind":k,"since":iso(t),"evidence":flat(&e,160),"level":match k{"walled"=>1,"working"|"idle"=>0,_=>2}});
        if let Some(m) = kind.filter(|_| (now - menu_since) as f64 > ms(conf.watch_menu_s, 60.)) {
            return result("menu_wait", menu_since, m.into());
        }
        let fresh = h
            .assistants
            .last()
            .filter(|r| r.wall && Some(r.at) > i.cleared_wall);
        if wall || fresh.is_some() {
            let evidence = at(&d["walled"]["until"])
                .map(|t| format!("至 {}", &iso(t + 8 * 3600000)[11..16]))
                .unwrap_or("恢復時間未定".into());
            return result("walled", fresh.map_or(wall_since, |r| r.at), evidence);
        }
        if o["presence"] != "online" || o["lifecycle"] != "ready" {
            return Value::Null;
        }
        if h.assistants.len() == 3 && h.assistants.iter().all(|r| r.error && !r.wall) {
            return result(
                "error_loop",
                h.assistants[0].at,
                format!("{} ×3", h.assistants[2].status),
            );
        }
        if h.results.len() == 3
            && h.results[0].name.is_some()
            && h.results
                .iter()
                .all(|r| r.error && r.name == h.results[0].name)
        {
            return result(
                "error_loop",
                h.results[0].at,
                format!("{} ×3", h.results[0].name.as_ref().unwrap()),
            );
        }
        if let Some(start) = at(&tool["since"]) {
            let elapsed = (now - start) as f64;
            let timeout = num(&tool["timeout_s"]);
            if !name.is_empty()
                && elapsed > (if timeout > 0. { timeout + 30. } else { 900. }) * 1000.
            {
                return result(
                    "tool_hung",
                    start,
                    format!("{}，已 {} 分", tool_name(name), minutes(start)),
                );
            }
            if name == "Bash" && elapsed > ms(conf.watch_sleep_s, 60.) {
                if let Some(sec) = h.bash {
                    return result(
                        "sleep_wait",
                        start,
                        format!(
                            "Bash{}，已 {} 分",
                            sec.map(|t| format!(" sleep {t}")).unwrap_or_default(),
                            minutes(start)
                        ),
                    );
                }
            }
        }
        if let Some(last) = h.calls.last().filter(|v| v.hash.is_some()) {
            let n = h
                .calls
                .iter()
                .rev()
                .take_while(|r| r.name == last.name && r.hash == last.hash && now - r.at <= 600000)
                .count();
            if n >= 3 {
                let t = h.calls[h.calls.len() - n].at;
                return result(
                    "sleep_wait",
                    t,
                    format!("{} 同一個動作 ×{n}（{} 分）", last.name, minutes(t)),
                );
            }
        }
        let done = no_running.max(since);
        if complete && waiting && running.is_empty() && now - done > 60000 {
            let n = num(&bg["agents"]).max(num(&d["subagents"]));
            let n = if n == 0. { children.len() as f64 } else { n };
            return result("waiting_on_done", done, format!("等 {n} 支，都已結束"));
        }
        let times = running
            .iter()
            .filter_map(|r| at(or(&r["last_activity_at"], &r["started_at"])))
            .collect::<Vec<_>>();
        if complete
            && !times.is_empty()
            && times.len() == running.len()
            && times
                .iter()
                .all(|t| (now - t) as f64 > ms(conf.watch_quiet_red_s, 300.))
        {
            return result(
                "children_quiet",
                *times.iter().max().unwrap(),
                format!(
                    "{} 支，最久安靜 {} 分",
                    times.len(),
                    minutes(*times.iter().min().unwrap())
                ),
            );
        }
        let shells = if num(&bg["shells"]) != 0. {
            num(&bg["shells"])
        } else {
            u8::from(truth(&d["background_shell"])) as f64
        };
        let monitors = num(&bg["monitors"]);
        let pending = num(&o["queue"]["pending"]);
        let commitments = dues.iter().filter(|t| **t <= now + 30 * 60000).count();
        let tasks = if idle && !sid.is_empty() {
            i.tasks.as_ref().map_or(0, Vec::len)
        } else {
            0
        };
        if idle
            && (now - since) as f64 > ms(conf.watch_idle_work_s, 120.)
            && running.is_empty()
            && num(&bg["agents"]) == 0.
            && shells == 0.
            && monitors == 0.
            && (tasks > 0 || pending > 0. || commitments > 0)
            && (!truth(c) || complete)
        {
            return result(
                "idle_with_work",
                since,
                format!(
                    "閒 {} 分；Task {tasks} 件；佇列 {pending}{}",
                    minutes(since),
                    if commitments > 0 {
                        format!("；承諾 {commitments} 件")
                    } else {
                        String::new()
                    }
                ),
            );
        }
        if !idle && (truth(&main["turn"]) || matches!(s(&view["state"]), "busy" | "stuck")) {
            return result(
                "working",
                since,
                if name.is_empty() {
                    String::new()
                } else {
                    tool_name(name)
                },
            );
        }
        result(
            "idle",
            since,
            [
                (shells != 0.).then(|| format!("背景 shell {shells}")),
                (monitors != 0.).then(|| format!("監看 {monitors}")),
            ]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .join("、"),
        )
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn results_and_clipped_wait() {
        assert_eq!(
            wait(&json!("export A='hi'; sleep 1.5m && sleep 30")),
            Some(Some(120.))
        );
        assert_eq!(wait(&json!("while true; do sleep 2; done")), Some(None));
        assert_eq!(wait(&json!("sleep 2; echo x")), None);
        let dir = temp();
        let p = dir.join("a");
        let mut text = String::new();
        for n in 1..=4 {
            text += &format!(
                "{}\n",
                json!({"type":"assistant","timestamp":iso(n),"message":{"content":[{"type":"tool_use","id":n,"name":"Bash","input":{"command":"sleep 300"}}]}})
            );
            if n < 4 {
                text += &format!(
                    "{}\n",
                    json!({"type":"user","timestamp":iso(n),"message":{"content":[{"type":"tool_result","tool_use_id":n,"is_error":true}]}})
                )
            }
        }
        std::fs::write(&p, text).unwrap();
        let mut hooks = Hooks::default();
        let b = crate::agent::HookEvent {
            tool_name: Some("Bash".into()),
            watch_command_clipped: Some(true),
            watch_hash: Some(digest("sleep 300", false)),
            ..Default::default()
        };
        hooks.hook("m", "PostToolUse", &b, 5);
        hooks.hook("m", "PreToolUse", &b, 6);
        let h = Reader::default().read(Some(&p), "m", &hooks);
        assert_eq!(h.bash, Some(Some(300.)));
        assert_eq!(h.results.len(), 3);
        assert!(h
            .results
            .iter()
            .all(|r| r.error && r.name.as_deref() == Some("Bash")));
        std::fs::remove_dir_all(dir).unwrap()
    }
    #[test]
    fn priorities_and_strict_clocks() {
        let conf = toml::from_str("name='a'").unwrap();
        let mut clock = Clocks::default();
        let obs = json!({"presence":"online","lifecycle":"ready","sessions":[{"kind":"main","activity_since":iso(0)}]});
        let i = Inputs {
            children: json!({"children":[]}),
            ..Default::default()
        };
        let h = History {
            bash: Some(Some(300.)),
            ..Default::default()
        };
        let mut go = |v: &Value, t| clock.verdict(v, &obs, &i, &h, &[], &conf, t)["kind"].clone();
        let m = json!({"state":"walled","detail":{"waitingFor":"permission"}});
        go(&m, 0);
        assert_eq!(go(&m, 60000), "walled");
        assert_eq!(go(&m, 60001), "menu_wait");
        let tool =
            json!({"state":"busy","detail":{"tool":{"name":"Bash","since":iso(0),"timeout_s":60}}});
        assert_eq!(go(&tool, 90000), "sleep_wait");
        assert_eq!(go(&tool, 91000), "tool_hung");
        let v = json!({"state":"idle","detail":{"subagents":1}});
        go(&v, 100000);
        assert_eq!(go(&v, 161000), "waiting_on_done");
        assert_eq!(
            counts(&v, &obs, &i.children)["detail"]["counts"]["agents"],
            0
        );
    }
}
