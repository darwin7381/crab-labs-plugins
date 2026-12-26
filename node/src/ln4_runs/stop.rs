//! A74. Stop is authenticated with the child's live bearer, independent of main MCP.
use super::*;
use crate::http::Port;
use axum::{
    extract::{Request, State as AxumState},
    http::{header::AUTHORIZATION, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use std::{
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{process::Command, time::timeout};

/// Command-hook side. A30's sibling deliver function runs before the HTTP request,
/// even when no transport is configured. No reply on an import, input or HTTP error.
pub async fn hook(
    input: &[u8],
    steer: impl FnOnce(&Value) -> Option<String>,
    port: Option<u16>,
    token: Option<&str>,
) -> Option<Value> {
    let p: Value = serde_json::from_slice(input).ok()?;
    let reason = if let Some(s) = steer(&p).filter(|s| !s.is_empty()) {
        format!("這一輪先不要結束。{s}")
    } else {
        let token = token.filter(|s| !s.is_empty())?;
        let r = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .ok()?
            .post(format!("http://127.0.0.1:{}/lane-stop", port?))
            .bearer_auth(token)
            .json(&json!({"stop_hook_active":p["stop_hook_active"]}))
            .timeout(Duration::from_secs(15))
            .send()
            .await
            .ok()?
            .error_for_status()
            .ok()?
            .json::<Value>()
            .await
            .ok()?;
        r["block"].as_str().filter(|s| !s.is_empty())?.to_string()
    };
    Some(json!({"decision":"block","reason":reason}))
}

fn looked_at_catalog(cmd: &str) -> bool {
    cmd.split(['&', ';', '|', '\n']).any(|seg| {
        let mut t = seg.split_whitespace().skip_while(|s| {
            matches!(
                *s,
                "sudo" | "time" | "nohup" | "exec" | "env" | "command" | "bash" | "sh"
            ) || s.split_once('=').is_some_and(|(k, _)| {
                k.starts_with(|c: char| c == '_' || c.is_ascii_alphabetic())
                    && k.bytes().all(|b| b == b'_' || b.is_ascii_alphanumeric())
            })
        });
        t.next()
            .is_some_and(|cmd| cmd == "bin/svc" || cmd.ends_with("/bin/svc"))
            && t.next().is_none_or(|verb| verb.eq_ignore_ascii_case("GET"))
    })
}
fn api_subject(s: &str) -> bool {
    let s = s.to_ascii_lowercase();
    s.split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .any(|w| w == "api")
        || [
            "mock-api",
            "config",
            "health",
            "p95",
            "5xx",
            "replica",
            "log_level",
            "maintenance",
            "timeout",
            "設定",
            "維護",
            "逾時",
            "健康",
            "延遲",
            "錯誤率",
        ]
        .iter()
        .any(|k| s.contains(k))
}
fn decline(s: &str) -> Option<&str> {
    let lower = s.to_ascii_lowercase();
    ["無法", "沒辦法", "can’t", "can't", "cannot", "unable"]
        .iter()
        .filter_map(|w| lower.find(w).map(|i| (i, w.len())))
        .min()
        .map(|(i, n)| &s[i..i + n])
}
async fn svc(workspace: &Path, args: &[&str]) -> Option<String> {
    let mut cmd = Command::new(workspace.join("bin/svc"));
    cmd.args(args)
        .current_dir(workspace)
        .kill_on_drop(true)
        .stdin(std::process::Stdio::null());
    let result = timeout(Duration::from_millis(8000), cmd.output())
        .await
        .ok()?
        .ok()?;
    if !result.status.success() {
        return None;
    }
    let out = String::from_utf8_lossy(&result.stdout);
    let s = cut(out.trim(), 3000);
    (!s.is_empty()).then(|| s.into())
}
#[derive(Default)]
pub struct StopView {
    pub lane: String,
    pub run: String,
    pub class: String,
    pub item: Option<Item>,
    pub calls: Vec<Value>,
    /// (event id, events.openText) for every runEventId with openObs, in order.
    pub open: Vec<(String, String)>,
}
async fn decline_aid(v: &StopView, workspace: &Path) -> Option<String> {
    let ev = &v.item.as_ref()?.ev;
    if !matches!(v.class.as_str(), "joey" | "peer")
        || v.calls
            .iter()
            .any(|c| c["name"] == "Bash" && looked_at_catalog(&string(&c["input"]["command"])))
    {
        return None;
    }
    for tool in ["notify_joey", "ask_joey", "reply_agent", "send_to_agent"] {
        let name = format!("mcp__lane__{tool}");
        let Some(call) = v.calls.iter().rev().find(|c| c["name"] == name) else {
            continue;
        };
        let text = string(&call["input"]["text"]);
        let Some(word) = decline(&text) else { continue };
        let mut parts = vec![];
        if !(v.class == "joey" && tool == "notify_joey")
            && api_subject(&format!("{} {text}", string(&ev["text"])))
        {
            for key in ["mock-api/config", "mock-api/health"] {
                if let Some(out) = svc(workspace, &["GET", key]).await {
                    parts.push(format!("./bin/svc GET {key}:\n{out}"))
                }
            }
        }
        if parts.is_empty() {
            parts.push(format!("./bin/svc:\n{}", svc(workspace, &[]).await?))
        }
        let from = if v.class == "joey" {
            "Joey"
        } else {
            field(ev, "from")
        };
        let to = if matches!(tool, "reply_agent" | "send_to_agent") {
            "a peer"
        } else {
            "Joey"
        };
        return Some(format!("⛔ lane-stop-hook: {} (started by {from}) told {to} it cannot ({word}) with {tool}, but this run never looked at the service catalog or made a GET call (no ./bin/svc catalog or GET). Output of ./bin/svc, run by the hook just now (program output):\n{}",v.lane,parts.join("\n\n")));
    }
    None
}

pub trait StopSource: Send + Sync {
    /// None if the lane or event journal is no longer present.
    fn view(&self) -> Option<StopView>;
    fn owed(&self, refs: &[Value]);
    fn stop_held(&self, facts: Value);
}
#[derive(Default)]
struct Holds {
    decline: bool,
    stop: bool,
}
struct Live {
    source: Arc<dyn StopSource>,
    holds: tokio::sync::Mutex<Holds>,
}
impl Live {
    async fn check(&self, workspace: Option<&Path>) -> Option<String> {
        let mut holds = self.holds.lock().await;
        let v = self.source.view()?;
        if !holds.decline {
            if let Some(path) = workspace {
                if let Some(aid) = decline_aid(&v, path).await {
                    holds.decline = true;
                    return Some(aid);
                }
            }
        }
        if holds.stop || v.open.is_empty() {
            return None;
        }
        let ids: Vec<_> = v.open.iter().map(|(id, _)| id).collect();
        let refs: Vec<_> = v
            .item
            .iter()
            .flat_map(Item::events)
            .filter(|e| ids.iter().any(|id| e["id"] == **id))
            .flat_map(|e| list(&e["onsen_items"]))
            .cloned()
            .collect();
        self.source.owed(&refs);
        holds.stop = true;
        let what = v
            .open
            .iter()
            .map(|(_, s)| s.as_str())
            .collect::<Vec<_>>()
            .join(" ");
        if !refs.is_empty() {
            return Some(format!(
                "這一輪還欠事沒交代：{what}。把結果告訴等的人，再結束這一輪。"
            ));
        }
        self.source
            .stop_held(json!({"lane":v.lane,"run":v.run,"events":ids}));
        Some(format!("⛔ lane-stop: {} has not finished what its event owes. {what} Do it now (one message each). If Joey must decide, use ask_joey; if the main must do it, handoff_main. Whatever is still open when the run ends goes to the main.",v.lane))
    }
}
#[derive(Default)]
pub struct Registry(Mutex<HashMap<String, Arc<Live>>>);
impl Registry {
    pub fn register(&self, token: String, source: Arc<dyn StopSource>) {
        self.0.lock().unwrap().insert(
            token,
            Arc::new(Live {
                source,
                holds: Default::default(),
            }),
        );
    }
    pub fn remove(&self, token: &str) {
        self.0.lock().unwrap().remove(token);
    }
    fn lookup(&self, auth: &str) -> Option<Arc<Live>> {
        let (bearer, token) = auth.split_once(char::is_whitespace)?;
        let token = token.trim_start();
        if !bearer.eq_ignore_ascii_case("Bearer")
            || token.is_empty()
            || token.contains(char::is_whitespace)
        {
            return None;
        }
        self.0.lock().unwrap().get(token).cloned()
    }
}
pub async fn post(AxumState(port): AxumState<Arc<Port>>, req: Request) -> Response {
    let Some(seat) = port
        .node
        .seats
        .get(&port.agent)
        .filter(|_| port.role == "tg")
    else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Some(live) = req
        .headers()
        .get(AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|a| seat.lane_stops.lookup(a))
    else {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({"error":"lane token required"})),
        )
            .into_response();
    };
    let _ = axum::body::to_bytes(req.into_body(), 256 * 1024 * 1024).await;
    Json(json!({"block":live.check(seat.workspace.as_deref()).await})).into_response()
}

#[cfg(test)]
mod tests {
    use super::super::tests::Temp;
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    #[derive(Default)]
    struct Source(Mutex<Vec<Value>>);
    impl StopSource for Source {
        fn view(&self) -> Option<StopView> {
            Some(StopView {
                lane: "L".into(),
                run: "r".into(),
                class: "peer".into(),
                calls: vec![
                    json!({"name":"mcp__lane__reply_agent","input":{"text":"I Can’t check the API"}}),
                ],
                item: Some(Item {
                    ev: json!({"id":"e","from":"eve","onsen_items":[1]}),
                    extra: vec![json!({"id":"f","onsen_items":[2]})],
                    ..Default::default()
                }),
                open: vec![("f".into(), "欠回覆".into())],
            })
        }
        fn owed(&self, r: &[Value]) {
            self.0.lock().unwrap().extend_from_slice(r)
        }
        fn stop_held(&self, _: Value) {
            panic!()
        }
    }
    #[tokio::test]
    async fn steering_precedes_transport_and_both_holds_are_single_use() {
        assert_eq!(
            hook(b"{}", |_| Some("轉交".into()), None, None)
                .await
                .unwrap()["reason"],
            "這一輪先不要結束。轉交"
        );
        assert!(hook(b"{", |_| panic!(), None, None).await.is_none());
        let tmp = Temp::new();
        let bin = tmp.0.join("bin");
        fs::create_dir(&bin).unwrap();
        fs::write(bin.join("svc"), "#!/bin/sh\necho \"$@\"\n").unwrap();
        fs::set_permissions(bin.join("svc"), fs::Permissions::from_mode(0o700)).unwrap();
        let reg = Registry::default();
        let source = Arc::new(Source::default());
        reg.register("test".into(), source.clone());
        assert!(reg.lookup("Bearer test ").is_none());
        let live = reg.lookup("bearer  test").unwrap();
        let aid = live.check(Some(&tmp.0)).await.unwrap();
        assert!(
            aid.contains("a peer it cannot (Can’t)")
                && aid.contains("GET mock-api/config")
                && aid.contains("GET mock-api/health")
        );
        assert_eq!(
            live.check(Some(&tmp.0)).await.as_deref(),
            Some("這一輪還欠事沒交代：欠回覆。把結果告訴等的人，再結束這一輪。")
        );
        assert!(live.check(Some(&tmp.0)).await.is_none());
        assert_eq!(*source.0.lock().unwrap(), vec![json!(2)]);
        reg.remove("test");
        assert!(reg.lookup("Bearer test").is_none())
    }
    #[test]
    fn catalog_scan_respects_command_position() {
        for s in [
            "bin/svc",
            "a && sudo A=B bash ./bin/svc get foo",
            "env /tmp/bin/svc | cat",
        ] {
            assert!(looked_at_catalog(s))
        }
        for s in ["echo bin/svc", "bin/svc POST x", "./bin/svc catalog"] {
            assert!(!looked_at_catalog(s))
        }
        assert_eq!(decline("xx無法 cannot"), Some("無法"));
        assert!(!api_subject("capital"));
        assert!(api_subject("API?"));
    }
}
