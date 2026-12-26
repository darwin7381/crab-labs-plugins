//! A33. Peek replies contain starter labels and tool summaries only.
use super::*;
use std::sync::Mutex;
pub fn channel_tags(t: &str) -> Vec<Value> {
    find(r"<channel\s([^>]*)>", t)
        .map(|(_, _, m)| {
            let mut a = json!({});
            for (_, _, v) in find(r#"([\w-]+)="([^"]*)""#, m[1]) {
                a[v[1]] = json!(v[2])
            }
            a
        })
        .collect()
}
fn starter(t: &str, meta: bool, target: &str) -> String {
    if let Some(tag) = channel_tags(t).first() {
        let source = s(&tag["source"]);
        if source.contains("agent-inbox") {
            let peer = s(or(&tag["from"], &tag["user"]));
            if test(r"(?i)^[a-z0-9][\w-]{0,63}$", peer) {
                return peer.into();
            }
        } else if source.contains("telegram")
            && !truth(&tag["kind"])
            && (truth(&tag["message_id"]) || tag["user"] == "joey")
        {
            return "joey".into();
        }
        return "system".into();
    }
    if meta
        || target != "main"
        || test(
            r"^\s*<(?:system-reminder|task-notification|local-command|command-name)\b",
            t,
        )
    {
        "system".into()
    } else {
        "joey".into()
    }
}
fn what(name: &str, i: &Value) -> Option<String> {
    let mut n = 120;
    let t = match name {
        "Read" | "Edit" | "Write" => &i["file_path"],
        "NotebookEdit" => or(&i["notebook_path"], &i["file_path"]),
        "Bash" | "Agent" | "Task" => {
            let raw = s(&i[if name == "Bash" { "command" } else { "prompt" }]).trim();
            if !raw.is_empty() && s(&i["description"]).contains(raw) {
                return None;
            }
            &i["description"]
        }
        "Grep" | "Glob" => {
            n = 80;
            &i["pattern"]
        }
        "WebSearch" => {
            n = 80;
            &i["query"]
        }
        "Skill" => &i["skill"],
        "WebFetch" => {
            let u = reqwest::Url::parse(s(&i["url"])).ok()?;
            let mut host = u.host_str()?.to_string();
            if let Some(port) = u.port() {
                host.push_str(&format!(":{port}"))
            }
            return nonempty(flat(&redact(&host), 120));
        }
        _ => return None,
    };
    nonempty(flat(&redact(t.as_str()?), n))
}
pub fn recent(p: &Path, minutes: f64, now: i64, target: &str) -> crate::Res<Value> {
    if !minutes.is_finite() || minutes <= 0. {
        return Err("minutes 必須是正數".into());
    }
    let from = now as f64 - minutes.min(30.) * 60000.;
    let (floor, rows) = verdict::rows(p, 2 * 1024 * 1024, true)?;
    let mut earliest = i64::MAX;
    let mut steps: Vec<(i64, Value)> = Vec::new();
    let mut open: HashMap<String, usize> = HashMap::new();
    let mut turn = false;
    let mut prompt = Value::Null;
    for r in rows {
        let Some(ms) = at(&r["timestamp"]).filter(|t| *t <= now) else {
            continue;
        };
        earliest = earliest.min(ms);
        let inside = ms as f64 >= from;
        let time = iso(ms);
        let content = &r["message"]["content"];
        let blocks = arr(content);
        match s(&r["type"]) {
            "system" => {
                if r["subtype"] == "turn_duration" {
                    turn = false;
                    prompt = Value::Null
                }
            }
            "user" => {
                if [
                    "isCompactSummary",
                    "isVisibleInTranscriptOnly",
                    "interruptedMessageId",
                ]
                .iter()
                .any(|k| truth(&r[*k]))
                {
                    continue;
                }
                let mut results = false;
                for b in blocks.iter().filter(|b| b["type"] == "tool_result") {
                    results = true;
                    if let Some(ix) = b["tool_use_id"].as_str().and_then(|id| open.remove(id)) {
                        let (t, tool) = &mut steps[ix];
                        tool["ms"] = json!((ms - *t).max(0));
                        tool["ok"] = json!(b["is_error"] != true)
                    }
                }
                if results {
                    continue;
                }
                let Some(text) = content
                    .as_str()
                    .or_else(|| blocks.iter().find(|b| b["type"] == "text")?["text"].as_str())
                    .filter(|t| !t.trim().is_empty())
                else {
                    continue;
                };
                if inside && (!turn || truth(&r["promptId"]) && r["promptId"] != prompt) {
                    steps.push((ms,json!({"at":time,"kind":"prompt","text":starter(text,truth(&r["isMeta"]),target)})))
                }
                turn = true;
                if !r["promptId"].is_null() {
                    prompt = r["promptId"].clone()
                }
            }
            "assistant" => {
                turn = true;
                if truth(&r["isApiErrorMessage"]) {
                    if inside {
                        steps.push((
                            ms,
                            json!({"at":time,"kind":"error","text":verdict::error_kind(&r)}),
                        ))
                    }
                    continue;
                }
                if !genuine(&r) {
                    continue;
                }
                for b in blocks {
                    let item = match s(&b["type"]) {
                        "tool_use" if b["name"].is_string() => {
                            let name = s(&b["name"]);
                            if let Some(id) = b["id"].as_str() {
                                open.remove(id);
                                if inside {
                                    open.insert(id.into(), steps.len());
                                }
                            }
                            json!({"at":time,"kind":"tool","tool":nonempty(flat(name,120)).unwrap_or("tool".into()),"what":what(name,&b["input"]),"ms":null,"ok":null})
                        }
                        "text" => {
                            let Some(text) = nonempty(flat(&redact(s(&b["text"])), 200)) else {
                                continue;
                            };
                            json!({"at":time,"kind":"text","text":text})
                        }
                        "thinking" | "redacted_thinking" => json!({"at":time,"kind":"thinking"}),
                        _ => continue,
                    };
                    if inside {
                        steps.push((ms, item))
                    }
                }
                if r["message"]["stop_reason"] == "end_turn" {
                    turn = false;
                    prompt = Value::Null
                }
            }
            _ => (),
        }
    }
    steps.sort_by_key(|x| x.0);
    let skip = steps.len().saturating_sub(60);
    Ok(
        json!({"target":target,"from":iso(from as i64),"to":iso(now),"truncated":minutes>30.||floor&&earliest as f64>from||skip>0,"steps":steps.into_iter().skip(skip).map(|v|v.1).collect::<Vec<_>>()}),
    )
}
#[derive(Default)]
pub struct Peek(Mutex<HashMap<String, Option<i64>>>);
impl Peek {
    pub async fn answer(&self, m: &Member, i: &work::Inputs, requests: &Value, now: i64) {
        let valid = |s: &str| test(r"^[\w-][\w.:-]{0,127}$", s);
        self.0
            .lock()
            .unwrap()
            .retain(|_, t| t.is_none_or(|t| t > now));
        for r in arr(requests) {
            let id = match safe(&r["id"]) {
                Some(n) => n.to_string(),
                None if valid(s(&r["id"])) => js(&r["id"]),
                _ => continue,
            };
            let target = s(&r["target"]);
            if !valid(target) {
                continue;
            }
            let Some(minutes) = r["minutes"].as_f64().filter(|n| *n > 0.) else {
                continue;
            };
            let Some(path) = i.target(target) else {
                continue;
            };
            {
                let mut active = self.0.lock().unwrap();
                if active.contains_key(&id) {
                    continue;
                }
                active.insert(id.clone(), None);
            }
            let target = target.to_owned();
            let ok = if let Ok(Ok(steps)) =
                tokio::task::spawn_blocking(move || recent(&path, minutes.min(30.), now, &target))
                    .await
            {
                matches!(
                    m.request(
                        reqwest::Method::PUT,
                        &format!("/v1/peek/{}", crate::onsen::encode(&id)),
                        Some(&json!({"steps":steps})),
                        None,
                        Duration::from_secs(5)
                    )
                    .await,
                    Ok((200..=299, _))
                )
            } else {
                false
            };
            let mut active = self.0.lock().unwrap();
            if ok {
                active.insert(id, Some(now + 120000));
            } else {
                active.remove(&id);
            }
        }
    }
}
#[tokio::test]
async fn owned_once_with_paired_tools() {
    let dir = temp();
    let mut server = fake::Server::start().await;
    let rows = [
        json!({"type":"user","timestamp":iso(1),"message":{"content":"<channel source=\"agent-inbox\" from=\"abc\">hidden"}}),
        json!({"type":"assistant","timestamp":iso(5),"message":{"content":[{"type":"tool_use","name":"Bash","id":"t","input":{"command":"id","description":"run id"}}]}}),
        json!({"type":"user","timestamp":iso(8),"message":{"content":[{"type":"tool_result","tool_use_id":"t"}]}}),
    ];
    std::fs::write(
        dir.join("m.jsonl"),
        rows.iter().map(|r| format!("{r}\n")).collect::<String>(),
    )
    .unwrap();
    let i = work::Inputs {
        sid: "m".into(),
        transcripts: dir.clone(),
        ..Default::default()
    };
    let m = server.member.clone();
    let task = tokio::spawn(async move {
        let request = json!({"id":7,"target":"main","minutes":45});
        let p = Peek::default();
        p.answer(
            &m,
            &i,
            &json!([request,request,{"id":8,"target":"lane","minutes":1}]),
            1800000,
        )
        .await;
        assert_eq!(p.0.lock().unwrap().len(), 1)
    });
    let (path, b, reply) = server.hit().await;
    assert_eq!(path, "/v1/peek/7");
    let steps = &b["steps"];
    assert_eq!(steps["from"], iso(0));
    assert_eq!(steps["steps"][0]["text"], "abc");
    assert_eq!(steps["steps"][1]["ms"], 3);
    assert!(steps["steps"][1]["what"].is_null());
    reply.send((200, json!({}))).unwrap();
    task.await.unwrap();
    std::fs::remove_dir_all(dir).unwrap();
}
