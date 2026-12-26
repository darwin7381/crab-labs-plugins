//! One authority per agent and listener. Only a live transport may be deleted.
use super::*;
use axum::http::header::USER_AGENT;
use std::collections::HashSet;

#[derive(Default)]
struct Misses {
    count: u64,
    last: i64,
    logged: Option<i64>,
    ua: String,
}

#[derive(Default)]
pub(super) struct Gate {
    misses: Mutex<HashMap<String, Misses>>,
    active: Mutex<HashSet<(String, String)>>,
}

fn matches(header: &str, token: &str) -> bool {
    let Some((kind, rest)) = header.split_once(char::is_whitespace) else {
        return false;
    };
    let shown = rest.trim_start();
    !token.is_empty()
        && kind.eq_ignore_ascii_case("Bearer")
        && !shown.contains(char::is_whitespace)
        && same(shown.as_bytes(), token.as_bytes())
}

impl Node {
    pub(crate) fn endpoint(
        &self,
        agent: &str,
        role: &str,
        headers: &HeaderMap,
        method: &str,
    ) -> Result<&Seat, Response> {
        let seat = self
            .seats
            .get(agent)
            .ok_or_else(|| StatusCode::NOT_FOUND.into_response())?;
        let cfg = self.conf.agents.iter().find(|a| a.name == agent).unwrap();
        let index = match role {
            "tg" => cfg.tg_port.map(|_| usize::from(cfg.token_file.is_some())),
            "inbox" => cfg.inbox_port.map(|_| {
                usize::from(cfg.token_file.is_some()) + usize::from(cfg.tg_port.is_some())
            }),
            _ => cfg.token_file.as_ref().map(|_| 0),
        };
        let header = headers
            .get(AUTHORIZATION)
            .and_then(|h| h.to_str().ok())
            .unwrap_or("");
        if index
            .and_then(|i| seat.tokens.get(i))
            .is_some_and(|token| matches(header, token))
        {
            return Ok(seat);
        }
        if method == "lanes" {
            return Err((
                StatusCode::FORBIDDEN,
                Json(json!({"error":"loopback token required"})),
            )
                .into_response());
        }
        let required = cfg.mcp_require_token.unwrap_or(!seat.tokens.is_empty());
        if method == "hook" && seat.tokens.is_empty() && !required {
            return Ok(seat);
        }
        let mut stats = seat.gate.misses.lock().unwrap();
        let row = stats.entry(role.to_owned()).or_default();
        row.count += 1;
        row.last = crate::now_ms();
        row.ua = headers
            .get(USER_AGENT)
            .and_then(|s| s.to_str().ok())
            .unwrap_or("")
            .chars()
            .take(80)
            .collect();
        if row.logged.is_none_or(|at| row.last - at > 60_000) {
            row.logged = Some(row.last);
            tracing::warn!(
                "{agent} {role} /mcp {method} without the loopback token — {}; {} so far",
                if required {
                    "REFUSED"
                } else {
                    "allowed: report-first, set MCP_REQUIRE_TOKEN=1 once every client presents it"
                },
                row.count
            );
        }
        if !required && method != "hook" {
            return Ok(seat);
        }
        if header.trim().is_empty() {
            Err((StatusCode::SERVICE_UNAVAILABLE,Json(json!({"jsonrpc":"2.0","id":null,"error":{"code":-32001,"message":"loopback MCP token required (no Authorization header; headersHelper not run yet?)"}}))).into_response())
        } else {
            Err((
                StatusCode::FORBIDDEN,
                Json(json!({"error":"loopback MCP token required"})),
            )
                .into_response())
        }
    }

    pub(crate) fn transport(&self, seat: &Seat, role: &str, id: &str, delete: bool) -> bool {
        let key = (role.to_owned(), id.to_owned());
        let mut live = seat.gate.active.lock().unwrap();
        if delete {
            return live.remove(&key);
        }
        if live.contains(&key) {
            return true;
        }
        if !self.session_known(&seat.name, role, id) {
            return false;
        }
        live.insert(key);
        true
    }
    pub(super) fn session_files(&self, agent: &str, role: &str) -> Vec<PathBuf> {
        let mut files = vec![self
            .conf
            .state_dir
            .join("sessions")
            .join(session_file(agent, role))];
        if let Some(dir) = self
            .conf
            .agents
            .iter()
            .find(|a| a.name == agent)
            .and_then(|a| a.daemon_state(role))
        {
            files.push(dir.join("mcp-sessions.json"));
        }
        files
    }
}
pub(super) fn session_file(agent: &str, role: &str) -> String {
    if role == "all" {
        format!("{agent}.json")
    } else {
        format!("{agent}.{role}.json")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_bearer() {
        assert!(matches("bEARER    example", "example"));
        for h in [
            "Bearer ",
            "Bearer example ",
            "Bearer example x",
            "Basic example",
            " Bearer example",
        ] {
            assert!(!matches(h, "example"))
        }
        assert!(!matches("Bearer x", ""))
    }
}

#[cfg(test)]
mod endpoints {
    use super::*;
    #[tokio::test]
    async fn mcp_ids_are_issued_scoped_and_deleted() {
        let dir = std::env::temp_dir().join(crate::onsen::uuid());
        let cfg:Config=toml::from_str(&format!("listen='127.0.0.1:0'\nstate_dir='{}'\ntest_inject=true\nmachine='test'\n[[agent]]\nname='test'\n",dir.display())).unwrap();
        let db = Store::open(std::path::Path::new(":memory:")).unwrap();
        let (watches, ended) = Watches::start(db.clone(), dir.join("watches"))
            .await
            .unwrap();
        let node = Arc::new(Node::start(cfg, db, watches, ended).await.unwrap());
        let mut servers = vec![];
        let mut paths = vec![];
        for role in ["tg", "inbox"] {
            let router = port_router(Arc::new(Port {
                node: node.clone(),
                agent: "test".into(),
                role,
            }));
            let sock = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            paths.push(format!("http://{}/mcp", sock.local_addr().unwrap()));
            servers.push(tokio::spawn(async move {
                axum::serve(
                    sock,
                    router.into_make_service_with_connect_info::<crate::pf7_proc::Socket>(),
                )
                .await
                .unwrap();
            }));
        }
        let c = reqwest::Client::builder().no_proxy().build().unwrap();
        let init = json!({"jsonrpc":"2.0","id":1,"method":"initialize"});
        let tools = json!({"jsonrpc":"2.0","id":2,"method":"tools/list"});
        let sid = "mcp-session-id";
        assert_eq!(
            c.post(&paths[0])
                .json(&tools)
                .send()
                .await
                .unwrap()
                .status(),
            400
        );
        assert_eq!(
            c.post(&paths[0])
                .header(sid, "X")
                .json(&init)
                .send()
                .await
                .unwrap()
                .status(),
            404
        );
        assert_eq!(
            c.delete(&paths[0])
                .header(sid, "X")
                .send()
                .await
                .unwrap()
                .status(),
            404
        );
        let response = c.post(&paths[0]).json(&init).send().await.unwrap();
        let id = response.headers().get(sid).unwrap().to_str().unwrap();
        assert_eq!(
            c.post(&paths[1])
                .header(sid, id)
                .json(&tools)
                .send()
                .await
                .unwrap()
                .status(),
            404
        );
        assert_eq!(
            c.post(&paths[0])
                .header(sid, id)
                .json(&tools)
                .send()
                .await
                .unwrap()
                .status(),
            200
        );
        assert_eq!(
            c.delete(&paths[0])
                .header(sid, id)
                .send()
                .await
                .unwrap()
                .status(),
            200
        );
        assert_eq!(
            c.get(&paths[0])
                .header(sid, id)
                .send()
                .await
                .unwrap()
                .status(),
            404
        );
        for task in servers {
            task.abort()
        }
        let _ = std::fs::remove_dir_all(dir);
    }
}
