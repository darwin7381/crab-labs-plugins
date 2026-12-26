//! A51. Only the eight fixed keys can leave the model boundary.
use super::*;
use std::{ffi::OsStr, path::Path, process::Stdio, time::Instant};
use tokio::{io::AsyncWriteExt, process::Command};

pub const MODEL: &str = "claude-opus-5-6";
pub const FALLBACK: &str = "claude-sonnet-5-6";
pub const TIMEOUT: u64 = 60_000;
const SCRUB: &[&str] = &[
    "CLAUDECODE",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_EXECPATH",
    "CLAUDE_PID",
    "CLAUDE_PLUGIN_DATA",
    "CLAUDE_CODE_SAFE_MODE",
];

// Kept in schema declaration order, as passed to the CLI.
pub const SCHEMA: &str = concat!(
    r#"{"type":"object","properties":{"what":{"type":"string"},"why_now":{"type":"string"},"options":{"type":"array","items":{"type":"object","properties":{"on_screen":{"type":"string"},"means":{"type":"string"},"button":{"type":"string"},"keys":{"type":"array","items":{"anyOf":["#,
    r#"{"type":"string","enum":["Up","Down","Left","Right","Enter","Esc","Tab","Space"]},{"type":"object","properties":{"type":{"type":"string"}},"required":["type"],"additionalProperties":false}]}}},"required":["on_screen","means","button","keys"],"additionalProperties":false}},"#,
    r#""if_nobody_answers":{"type":"string"},"covered_by":{"type":["string","null"]},"action":{"type":"string","enum":["do","ask_joey","none"]},"choose":{"type":"string"},"reason":{"type":"string"},"to_joey":{"type":"string"},"unsure":{"type":"array","items":{"type":"string"}}},"#,
    r#""required":["what","why_now","options","if_nobody_answers","covered_by","action","choose","reason","to_joey","unsure"],"additionalProperties":false}"#
);

pub fn key(k: &str) -> Option<&str> {
    match k {
        "Esc" => Some("Escape"),
        "Up" | "Down" | "Left" | "Right" | "Enter" | "Tab" | "Space" => Some(k),
        _ => None,
    }
}
pub fn fixed_keys(keys: &Value) -> Option<Vec<String>> {
    let ks = keys.as_array()?;
    if !(1..=12).contains(&ks.len()) {
        return None;
    }
    ks.iter()
        .map(|k| k.as_str().filter(|s| key(s).is_some()).map(str::to_owned))
        .collect()
}
pub fn check_do(d: &Value) -> std::result::Result<Vec<String>, &'static str> {
    let opt = array(&d["options"])
        .iter()
        .find(|o| o.is_object() && o.get("button") == d.get("choose"))
        .ok_or("choose matches no option's button")?;
    if !(1..=12).contains(&array(&opt["keys"]).len()) {
        return Err("keys missing or too long");
    }
    fixed_keys(&opt["keys"])
        .ok_or("keys contain something other than the fixed tokens (typing goes to Joey)")
}

#[derive(Clone, Debug)]
pub struct ModelResult {
    pub decision: Option<Value>,
    pub meta: Value,
    pub fail: Option<String>,
}
impl ModelResult {
    pub fn failed(fail: impl Into<String>, meta: Value) -> Self {
        Self {
            decision: None,
            meta,
            fail: Some(fail.into()),
        }
    }
}

fn extract(text: &str) -> (Value, Option<&'static str>) {
    let t = text.trim();
    if let Ok(v) = serde_json::from_str(t) {
        return (v, Some("raw"));
    }
    let fence = "\x60\x60\x60";
    for (i, _) in t.match_indices(fence) {
        let rest = &t[i + 3..];
        let start = rest.strip_prefix("json").unwrap_or(rest).trim_start();
        if !start.starts_with('{') {
            continue;
        }
        if let Some(s) = start
            .rmatch_indices(fence)
            .map(|(j, _)| start[..j].trim_end())
            .find(|s| s.ends_with('}'))
        {
            if let Ok(v) = serde_json::from_str(s) {
                return (v, Some("fenced"));
            }
            break;
        }
    }
    if let (Some(i), Some(j)) = (t.find('{'), t.rfind('}')) {
        if i < j {
            if let Ok(v) = serde_json::from_str(&t[i..=j]) {
                return (v, Some("embedded"));
            }
        }
    }
    (Value::Null, None)
}
fn valid(d: &Value) -> bool {
    matches!(string(&d["action"]), "do" | "ask_joey" | "none")
}

pub fn parse(
    out: &str,
    err: &str,
    code: Option<i32>,
    model: &str,
    redact: impl Fn(&str) -> String,
) -> ModelResult {
    let mut meta = json!({"returncode":code,"model":model});
    let Ok(env) = serde_json::from_str::<Value>(out) else {
        meta["stderr_head"] = json!(redact(&slice(err, 300)));
        return ModelResult::failed("no JSON envelope from claude", meta);
    };
    for (k, src) in [
        ("cost", "total_cost_usd"),
        ("api_ms", "duration_api_ms"),
        ("is_error", "is_error"),
        ("subtype", "subtype"),
    ] {
        if let Some(v) = env.get(src) {
            meta[k] = v.clone()
        }
    }
    if let Some(n) = env["usage"].get("output_tokens") {
        meta["output_tokens"] = n.clone()
    }
    let result = string(&env["result"]);
    let (d, how) = if valid(&env["structured_output"]) {
        (env["structured_output"].clone(), Some("structured_output"))
    } else {
        extract(result)
    };
    meta["json_how"] = json!(how);
    if valid(&d) {
        return ModelResult {
            decision: Some(d),
            meta,
            fail: None,
        };
    }
    let head = match env.get("result") {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::Object(_)) => "[object Object]",
        _ => result,
    };
    meta["result_head"] = json!(redact(&slice(head, 300)));
    if truthy(&env["is_error"])
        && ["safeguards", "usage polic", "legal/aup"]
            .iter()
            .any(|s| result.to_ascii_lowercase().contains(s))
    {
        meta["refused"] = json!(true);
        return ModelResult::failed(format!("refused by {model}'s safeguards"), meta);
    }
    ModelResult::failed("invalid JSON from the duty officer", meta)
}

struct Scratch(PathBuf);
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
fn scratch() -> std::io::Result<Scratch> {
    use std::os::unix::fs::DirBuilderExt;
    let path = std::env::temp_dir().join(format!("duty-officer-{}", crate::onsen::hex(12)));
    std::fs::DirBuilder::new().mode(0o700).create(&path)?;
    Ok(Scratch(path))
}
pub fn binary(override_path: Option<&Path>, home: &Path) -> PathBuf {
    if let Some(path) = override_path.filter(|p| !p.as_os_str().is_empty()) {
        return path.into();
    }
    let p = home.join(".local/bin/claude");
    if p.exists() {
        p
    } else {
        "claude".into()
    }
}

/// The pin, when available, is the result of A6's main helperSettings for this workspace.
pub async fn ask_cli(
    bin: &OsStr,
    pin: Option<&Path>,
    bundle: &Value,
    prompt: &str,
    model: &str,
    timeout: u64,
    pane: &dyn Pane,
) -> ModelResult {
    let setup_error = |e: std::io::Error| {
        ModelResult::failed(
            format!("could not run claude: {}", slice(&e.to_string(), 120)),
            json!({}),
        )
    };
    let mut sent = bundle.clone();
    if let Some(obj) = sent.as_object_mut() {
        obj.retain(|k, _| !k.starts_with('_'))
    }
    let scratch = match scratch() {
        Ok(p) => p,
        Err(e) => return setup_error(e),
    };
    let start = Instant::now();
    let mut cmd = Command::new(bin);
    cmd.args([
        "-p",
        "--model",
        model,
        "--tools",
        "",
        "--system-prompt",
        prompt,
        "--output-format",
        "json",
        "--safe-mode",
        "--strict-mcp-config",
        "--disable-slash-commands",
        "--no-session-persistence",
        "--max-budget-usd",
        "5",
        "--effort",
        "low",
        "--json-schema",
        SCHEMA,
    ]);
    if let Some(path) = pin.filter(|p| !p.as_os_str().is_empty()) {
        cmd.arg("--settings").arg(path);
    }
    for var in SCRUB {
        cmd.env_remove(var);
    }
    cmd.env("CLAUDE_EFFORT", "low")
        .current_dir(&scratch.0)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    // SAFETY: setsid is async-signal-safe, before exec, in the new child only.
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() < 0 {
                Err(std::io::Error::last_os_error())
            } else {
                Ok(())
            }
        });
    }
    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(e) => return setup_error(e),
    };
    let pid = child.id().unwrap() as i32;
    let mut stdin = child.stdin.take().unwrap();
    let bytes = indent_one(&sent);
    let collect = async move {
        let write = async move {
            let _ = stdin.write_all(&bytes).await;
            drop(stdin)
        };
        tokio::join!(write, child.wait_with_output()).1
    };
    tokio::pin!(collect);
    let mut result = match tokio::time::timeout(Duration::from_millis(timeout), &mut collect).await
    {
        Ok(Ok(out)) => parse(
            &String::from_utf8_lossy(&out.stdout),
            &String::from_utf8_lossy(&out.stderr),
            out.status.code(),
            model,
            |s| pane.redact(s),
        ),
        Ok(Err(e)) => setup_error(e),
        Err(_) => {
            // The detached child owns this process group. kill_on_drop also reaps the child.
            unsafe {
                if libc::kill(-pid, libc::SIGKILL) != 0 {
                    libc::kill(pid, libc::SIGKILL);
                }
            }
            ModelResult::failed(format!("timeout {}s", (timeout + 500) / 1000), json!({}))
        }
    };
    drop(scratch);
    result.meta["seconds"] = json!(((start.elapsed().as_millis() + 50) / 100) as f64 / 10.0);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Fake;
    impl Clock for Fake {}
    impl Pane for Fake {}
    #[test]
    fn schema_envelope_and_keys() {
        let schema: Value = serde_json::from_str(SCHEMA).unwrap();
        assert_eq!(schema["required"].as_array().unwrap().len(), 10);
        let env = json!({"structured_output":{"action":"do","choose":"A","options":[{"button":"A","keys":[{"type":"unsafe"}]},{"button":"A","keys":["Enter"]}]},"usage":{"output_tokens":4}});
        let r = parse(&env.to_string(), "", Some(1), MODEL, str::to_owned);
        assert!(check_do(&r.decision.unwrap())
            .unwrap_err()
            .contains("typing"));
        assert_eq!(r.meta["output_tokens"], 4);
        assert!(fixed_keys(&json!(vec!["Esc"; 13])).is_none());
        assert!(fixed_keys(&json!(["Escape"])).is_none());
        assert_eq!(key("Esc"), Some("Escape"));
        for (s, how) in [
            (r#"{"action":"none"}"#, "raw"),
            (
                "prefix \x60\x60\x60json\n{\"action\":\"do\"}\n\x60\x60\x60",
                "fenced",
            ),
            ("note {\"action\":\"ask_joey\"}.", "embedded"),
        ] {
            let r = parse(
                &json!({"result":s}).to_string(),
                "",
                None,
                MODEL,
                str::to_owned,
            );
            assert_eq!(r.meta["json_how"], how);
            assert!(r.decision.is_some());
        }
        for b in [true, false] {
            let r = parse(
                &json!({"is_error":b,"result":"Safeguards"}).to_string(),
                "",
                None,
                MODEL,
                str::to_owned,
            );
            assert_eq!(r.meta["refused"] == true, b);
        }
        assert_eq!(
            parse("bad", "error", None, MODEL, |_| "redacted".into()).meta["stderr_head"],
            "redacted"
        );
    }

    #[tokio::test]
    async fn cli_isolated_and_killed_on_timeout() {
        use std::os::unix::fs::PermissionsExt;
        let d = scratch().unwrap();
        let bin = d.0.join("fake");
        let record = d.0.join("path");
        for hang in [false, true] {
            let body = if hang {
                "sleep 60"
            } else {
                r#"test "$CLAUDE_EFFORT" = low && test "$1" = -p && test "$3" = claude-opus-5-6 && test "$5" = "" && shift 19 && test "$1" = --settings && test "$2" = /pin && grep -q '^ "visible": 1$' && echo '{"structured_output":{"action":"none"}}'; exit 3"#
            };
            std::fs::write(
                &bin,
                format!("#!/bin/sh\npwd > '{}'\n{}", record.display(), body),
            )
            .unwrap();
            std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o700)).unwrap();
            let r = ask_cli(
                bin.as_os_str(),
                Some(Path::new("/pin")),
                &json!({"_local":"x","visible":1}),
                "prompt",
                MODEL,
                if hang { 500 } else { 5000 },
                &Fake,
            )
            .await;
            if hang {
                assert_eq!(r.fail.as_deref(), Some("timeout 1s"))
            } else {
                assert!(r.decision.is_some(), "{r:?}");
                assert_eq!(r.meta["returncode"], 3)
            }
            let cwd = std::fs::read_to_string(&record).unwrap();
            assert!(!Path::new(cwd.trim()).exists());
        }
        assert_eq!(TIMEOUT, 60_000);
    }
}
