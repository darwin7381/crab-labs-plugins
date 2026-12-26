//! A53–54. Tokenization only. These hooks never execute the command.
use super::{pattern::*, *};
use crate::agent::{Answer, HookEvent};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};

#[derive(Default)]
struct Command {
    words: Vec<String>,
    redirect: bool,
}
fn strip_docs(src: &str, lane: bool) -> String {
    if !lane {
        return replace(
            r#"<<-?\s*(['"]?)([A-Za-z_][\w-]*)\1([^\n]*)\n([\s\S]*?)\n[ \t]*\2[ \t]*(?=\n|$)"#,
            src,
            |h| {
                let line = src[..h.start].rsplit('\n').next().unwrap_or("");
                if has(r"(?:^|[\s;&|(])(?:\S*/)?ssh\s", line) {
                    format!("{} '{}'", h.g(3), h.g(4).replace('\'', "\'\\\'\'"))
                } else {
                    h.g(3).into()
                }
            },
        );
    }
    let mut lines = src.split('\n');
    let mut out = vec![];
    while let Some(line) = lines.next() {
        out.push(line);
        if let Some(h) = scan(r#"<<-?\s*['"]?(\w+)['"]?"#, line).first() {
            for l in lines.by_ref() {
                if l.trim() == h.g(1) {
                    break;
                }
            }
        }
    }
    out.join("\n")
}
fn commands(src: &str, lane: bool) -> Vec<Command> {
    let src = strip_docs(src, lane);
    let mut tokens = vec![];
    let mut w = String::new();
    let mut active = false;
    let mut quote = None;
    let mut cs = src.chars().peekable();
    let flush = |tokens: &mut Vec<(String, bool)>, w: &mut String, active: &mut bool| {
        if *active {
            tokens.push((std::mem::take(w), false));
            *active = false
        }
    };
    while let Some(c) = cs.next() {
        if quote == Some(c) {
            quote = None;
            continue;
        }
        if c == '\\' && quote != Some('\'') && cs.peek().is_some() {
            let next = cs.next().unwrap();
            if quote.is_some() || lane || next != '\n' {
                if lane && quote == Some('"') && !matches!(next, '"' | '\\') {
                    w.push(c)
                }
                w.push(next);
                active = true
            }
            continue;
        }
        if quote.is_some() {
            w.push(c);
            continue;
        }
        if matches!(c, '\'' | '"') {
            quote = Some(c);
            active = true;
            continue;
        }
        if c == '#' && (lane || !active) {
            while cs.peek().is_some_and(|x| *x != '\n') {
                cs.next();
            }
            if lane {
                break;
            }
            continue;
        }
        if ";&|\n()".contains(c) || lane && "<>".contains(c) {
            flush(&mut tokens, &mut w, &mut active);
            let mut op = c.to_string();
            if lane && c != '\n' {
                while cs.peek().is_some_and(|x| ";&|()<>".contains(*x)) {
                    op.push(cs.next().unwrap())
                }
            }
            tokens.push((op, true));
            continue;
        }
        if c.is_whitespace() {
            flush(&mut tokens, &mut w, &mut active)
        } else {
            active = true;
            w.push(c)
        }
    }
    flush(&mut tokens, &mut w, &mut active);
    if lane && quote.is_some() {
        tokens = src
            .replace('\n', " ; ")
            .split_whitespace()
            .map(|t| (t.into(), false))
            .collect()
    }
    let mut out = vec![];
    let mut cmd = Command::default();
    let mut it = tokens.into_iter();
    while let Some((word, op)) = it.next() {
        if (op || lane)
            && matches!(
                word.as_str(),
                ";" | "&&" | "||" | "|" | "&" | ";;" | "|&" | "(" | ")" | "\n"
            )
        {
            if !cmd.words.is_empty() || cmd.redirect {
                out.push(std::mem::take(&mut cmd))
            }
        } else if lane && word.contains('>') && word.chars().all(|x| "<>|&".contains(x)) {
            if let Some((t, _)) = it.next() {
                if !t.is_empty()
                    && !(word.contains('&') && (t == "-" || t.chars().all(|x| x.is_ascii_digit())))
                {
                    cmd.redirect = true
                }
            }
            if cmd
                .words
                .last()
                .is_some_and(|x| !x.is_empty() && x.chars().all(|c| c.is_ascii_digit()))
            {
                cmd.words.pop();
            }
        } else if lane && word.starts_with('<') && word.chars().all(|x| "<&".contains(x)) {
            it.next();
        } else {
            cmd.words.push(word)
        }
    }
    if !cmd.words.is_empty() || cmd.redirect {
        out.push(cmd)
    }
    out
}
fn prog(w: &str) -> &str {
    w.rsplit('/').next().unwrap_or("")
}
fn wrapper(t: &str) -> bool {
    matches!(
        prog(t),
        "sudo"
            | "time"
            | "timeout"
            | "nohup"
            | "exec"
            | "env"
            | "command"
            | "nice"
            | "stdbuf"
            | "setsid"
            | "xargs"
            | "watch"
            | "builtin"
    )
}
fn option<'a>(args: &'a [String], flag: &str) -> Option<&'a str> {
    for (i, x) in args.iter().enumerate() {
        if x == flag {
            return args.get(i + 1).map(String::as_str);
        }
        if flag.starts_with("--") {
            if let Some(v) = x.strip_prefix(flag).and_then(|v| v.strip_prefix('=')) {
                return Some(v);
            }
        }
    }
    None
}
fn parse(src: &str, lane: bool, depth: usize) -> (Vec<Value>, bool) {
    let cmds = commands(src, lane);
    let mut only = if lane {
        !cmds.is_empty()
    } else {
        cmds.len() == 1
    };
    let mut out = vec![];
    for cmd in cmds {
        if cmd.redirect {
            only = false
        }
        let words = cmd.words;
        let mut k = 0;
        while let Some(t) = words.get(k) {
            if matches!(
                t.as_str(),
                "do" | "then" | "else" | "elif" | "if" | "while" | "until" | "!" | "{" | "}"
            ) || wrapper(t)
                || has(r"^[A-Za-z_]\w*=", t)
            {
                k += if prog(t) == "timeout" { 2 } else { 1 };
                continue;
            }
            if t.starts_with('-') && k > 0 && wrapper(&words[k - 1]) {
                k += 1;
                continue;
            }
            break;
        }
        let Some(word) = words.get(k) else {
            only = false;
            continue;
        };
        let mut p = prog(word);
        let mut args = &words[k + 1..];
        if !lane && has(r"^python[\d.]*$", p) {
            if let Some(i) = args
                .iter()
                .position(|t| !t.starts_with('-'))
                .filter(|i| prog(&args[*i]) == "btcc-receipt")
            {
                p = "btcc-receipt";
                args = &args[i + 1..]
            }
        }
        if matches!(p, "bash" | "sh" | "zsh" | "dash" | "ksh") && depth < 3 {
            if let Some(inner) = option(args, "-c").filter(|x| !x.is_empty()) {
                let (calls, alone) = parse(inner, lane, depth + 1);
                only &= alone;
                out.extend(calls)
            } else {
                only = false
            }
            continue;
        }
        if lane && matches!(p, "cd" | "pushd") {
            continue;
        }
        if p != "btcc-receipt" || !args.first().is_some_and(|v| v == "complete") {
            only = false;
            continue;
        }
        let mut i = 1;
        let mut run = "";
        while i < args.len() {
            let w = &args[i];
            if matches!(w.as_str(), "--outcome" | "--note" | "--call-id") {
                i += 2;
                continue;
            }
            if lane && w == "--" {
                run = args.get(i + 1).map(String::as_str).unwrap_or("");
                break;
            }
            if !w.starts_with('-') || lane && w == "-" {
                run = w;
                break;
            }
            i += 1
        }
        let mut a = json!({"run_id":run});
        if args
            .iter()
            .any(|x| x == "--call-id" || x.starts_with("--call-id="))
        {
            a["call_id"] = json!(option(args, "--call-id")
                .filter(|t| !t.is_empty())
                .unwrap_or("?"))
        }
        for (flag, name, default) in [
            ("--outcome", "outcome", "done"),
            ("--note", if lane { "note" } else { "summary" }, ""),
        ] {
            if let Some(v) = option(args, flag).filter(|x| !lane || !x.is_empty()) {
                a[name] = json!(v)
            } else if lane {
                a[name] = json!(default)
            }
        }
        out.push(a)
    }
    (out, only)
}
pub fn main_gate(m: Option<&Member>, ev: &HookEvent) -> Option<Answer> {
    if ev.tool_name.as_deref() != Some("Bash") || !m?.lg3.port().events() {
        return None;
    }
    let (mut v, alone) = parse(&js(&ev.tool_input.as_ref()?["command"]), false, 0);
    if v.is_empty() {
        return None;
    }
    if v.len() != 1 || !alone {
        return Some(Answer::Check(
            json!({"deny":"請單獨執行 btcc-receipt complete，或使用 receipt 工具提交回執。"}),
        ));
    }
    Some(Answer::Check(json!({"lg3_bash":v.remove(0)})))
}
pub fn submit(
    m: Option<Arc<Member>>,
    turn: Option<String>,
    v: Value,
    reply: tokio::sync::oneshot::Sender<Answer>,
) {
    tokio::spawn(async move {
        let Some(m) = m else {
            let _ = reply.send(Answer::Nothing);
            return;
        };
        let text = m
            .main_receipt(turn.as_deref(), &v["lg3_bash"])
            .await
            .unwrap_or_else(|s| s);
        let _ = reply.send(Answer::Check(json!({"deny":text})));
    });
}
pub fn deny(why: &Value) -> Value {
    json!({"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":why}})
}
fn pointer(run: &str, api: bool) -> String {
    let detail = if api {
        "A direct call of the scheduler's completion API is not how a lane completes a run."
    } else {
        "The btcc-receipt complete in your persona or in the scheduler's message means the receipt tool for you."
    };
    format!("This command was not run: in a lane, a scheduled run is completed only by the receipt tool: receipt(run_id={}, outcome, steps), every step of the instruction in its order (step, done true|false, note). {detail} btcc-receipt ack is unchanged. Nothing was sent to the scheduler; run any other part of the command on its own.",if run.is_empty(){"<run>"}else{run})
}
pub async fn lane_response(m: &Member, l: &mut lane::Lane, b: &Value) -> Value {
    let h = match m
        .lane_target(s(&l.tok["lane"]), s(&l.tok["runId"]), b, false)
        .await
    {
        Ok(Some(h)) => h,
        Err(text) => return json!({"ok":false,"refile":true,"text":text}),
        Ok(None) => unreachable!(),
    };
    l.count("cli_blocked");
    let api = b["via"] == "api";
    let log = json!({"lane":l.tok["lane"],"run":l.tok["runId"],"run_id":if h.run.is_empty(){Value::Null}else{json!(h.run)},"via":if api{"api"}else{"cli"}});
    l.io.write("lanes", &{
        let mut v = log.clone();
        v["kind"] = json!("receipt_cli_refused");
        v["event"] = json!(l.id());
        v
    });
    l.io.write("lane.receipt_cli_refused", &log);
    let run = if h.run.is_empty() {
        l.run_number()
    } else {
        h.run
    };
    json!({"ok":false,"cli_blocked":true,"text":pointer(&run,api)})
}
pub async fn endpoint(
    State(p): State<Arc<crate::http::Port>>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    if p.role != "tg" {
        return StatusCode::NOT_FOUND.into_response();
    }
    let auth = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "));
    let m = p
        .node
        .seats
        .get(&p.agent)
        .and_then(|seat| seat.member.as_deref());
    let Some((m, tok)) = m
        .zip(auth)
        .and_then(|(m, t)| m.lg3.port().lane(t).map(|l| (m, l)))
    else {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({"error":"lane token required"})),
        )
            .into_response();
    };
    let b = serde_json::from_slice(&body).unwrap_or_default();
    let mut lane = tok.lock().await;
    Json(lane_response(m, &mut lane, &b).await).into_response()
}
/// Called by the lane guard with the ordinary write-policy check. The bearer
/// comes from the running lane, never the agent's configuration files.
pub struct Guard<'a> {
    pub port: Option<u16>,
    pub bearer: Option<&'a str>,
}
impl Guard<'_> {
    async fn post(&self, path: &str, body: &Value, seconds: u64) -> Result<Value, &'static str> {
        let (Some(port), Some(token)) = (self.port, self.bearer) else {
            return Err("missing");
        };
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .build()
            .map_err(|_| "URLError")?;
        let r = client
            .post(format!("http://127.0.0.1:{port}/{path}"))
            .bearer_auth(token)
            .json(body)
            .timeout(Duration::from_secs(seconds))
            .send()
            .await
            .map_err(|e| {
                if e.is_timeout() {
                    "TimeoutError"
                } else {
                    "URLError"
                }
            })?
            .error_for_status()
            .map_err(|_| "HTTPError")?;
        let bytes = r.bytes().await.map_err(|_| "URLError")?;
        if bytes.is_empty() {
            Ok(json!({}))
        } else {
            serde_json::from_slice(&bytes).map_err(|_| "JSONDecodeError")
        }
    }
    pub async fn bash(
        &self,
        cmd: &str,
        check: impl FnOnce() -> Result<(String, String), String>,
    ) -> Result<Option<Value>, String> {
        if let Some(m) = scan(r"/api/scheduler/runs/(\d+)/complete\b", cmd).first() {
            let run = m.g(1);
            let a = self
                .post("lane-receipt", &json!({"run_id":run,"via":"api"}), 8)
                .await
                .unwrap_or_default();
            let text = if yes(&a["text"]) {
                js(&a["text"])
            } else {
                format!("This command was not run: in a lane, a scheduled run is completed only by the receipt tool: receipt(run_id={run}, outcome, steps). Nothing was sent to the scheduler.")
            };
            return Ok(Some(deny(&json!(text))));
        }
        let (calls, only) = parse(cmd, true, 0);
        let (why, target) = match check() {
            Ok(v) => v,
            Err(e) if calls.is_empty() => return Err(e),
            Err(_) => Default::default(),
        };
        if calls.is_empty() {
            return Ok(None);
        }
        if !only {
            let runs = calls
                .iter()
                .map(|x| {
                    x["run_id"]
                        .as_str()
                        .filter(|t| !t.is_empty())
                        .unwrap_or("?")
                })
                .collect::<Vec<_>>()
                .join(", ");
            let head = if why.is_empty() {
                format!("This command was not run and NOTHING in it ran, the btcc-receipt complete included: scheduler run {runs} is NOT completed. The receipt has to be a command of its own. Run the work first as separate commands, check that it worked, and then file the receipt ")
            } else {
                let category = if target.is_empty() { "command" } else { "file" };
                let t = if target.is_empty() {
                    flat(cmd).chars().take(80).collect()
                } else {
                    target
                };
                let _ = self
                    .post(
                        "lane-blocked",
                        &json!({"tool":"Bash","category":category,"target":t}),
                        3,
                    )
                    .await;
                format!("This command was refused and NOTHING in it ran, the btcc-receipt complete included: scheduler run {runs} is NOT completed. Why it was refused: {why} Run the allowed steps as separate commands, check that they worked, and file the receipt ")
            };
            return Ok(Some(deny(&json!(head+"(the receipt tool: receipt(run_id, outcome, steps)) only after the work is really done."))));
        }
        let mut said = vec![];
        let mut refile = false;
        for c in calls {
            let run = s(&c["run_id"]);
            let t=match self.post("lane-receipt",&c,8).await{
                Ok(a) if yes(&a["cli_blocked"])=>return Ok(Some(deny(&a["text"]))),
                Ok(a)=>{refile|=yes(&a["refile"]);format!("{}{}",if yes(&a["ok"]){"completed: "}else if yes(&a["left_for_main"]){"left for the main: "}else{"not completed: "},s(&a["text"]))}
                Err("missing")=>format!("not completed: call receipt(run_id={run}, outcome=..., steps=[...])"),
                Err(e)=>format!("not completed: the router could not be reached ({e}); call receipt(run_id={run}, outcome=...)")
            };
            said.push(format!(
                "run {} {t}",
                if run.is_empty() { "?" } else { run }
            ));
        }
        let end = if refile {
            " File the receipt again as that says (btcc-receipt complete <run> --outcome failed --note '...' on its own, or the receipt tool); run any other part of the command on its own."
        } else {
            " Do not run btcc-receipt complete again; run any other part of the command on its own."
        };
        Ok(Some(deny(&json!(format!("This command was not run: a lane completes a scheduler run through the router, the same request as the receipt tool, once per run. {}{end}",said.join(" | "))))))
    }
}
