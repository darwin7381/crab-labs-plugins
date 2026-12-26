//! A3. A reader can remember the last verified Telegram directory across
//! temporary outages. A verified change of identity revokes that fallback.
use super::*;
use rusqlite::{Connection, OpenFlags};
use std::sync::{Arc, Mutex};
#[derive(Default, Clone)]
pub struct Pairing {
    peer: Option<(String, Option<PathBuf>)>,
}
pub fn state_path(dir: &Path) -> PathBuf {
    dir.join("lanes/state.db")
}
fn warn_missing(p: &Path) {
    if !p.exists() {
        tracing::error!("lanes: missing paired tg database {}", p.display());
    }
}
impl Pairing {
    pub fn path(
        &self,
        dir: &Path,
        ws: &Path,
        inbox: bool,
        explicit: Option<&Path>,
    ) -> Res<PathBuf> {
        if !inbox {
            return Ok(state_path(dir));
        }
        let default = ws.join(".telegram-state");
        let tg = explicit
            .or_else(|| match &self.peer {
                None => Some(default.as_path()),
                Some((_, p)) => p.as_deref(),
            })
            .filter(|d| !d.as_os_str().is_empty())
            .ok_or("paired tg state unavailable")?;
        let p = state_path(tg);
        warn_missing(&p);
        Ok(p)
    }
    pub fn optional_path(
        &self,
        dir: &Path,
        ws: &Path,
        inbox: bool,
        explicit: Option<&Path>,
    ) -> Option<PathBuf> {
        self.path(dir, ws, inbox, explicit).ok()
    }
    pub async fn discover(&mut self, port: u16, agent: &str, explicit: Option<&Path>) {
        if self.peer.as_ref().is_some_and(|(name, _)| name != agent) {
            self.peer = None
        }
        let result = async {
            if let Some(dir) = explicit.filter(|d| !d.as_os_str().is_empty()) {
                return Ok::<_, Box<dyn std::error::Error + Send + Sync>>(dir.to_owned());
            }
            let client = reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_millis(1500))
                .build()?;
            let resp = client
                .get(format!("http://127.0.0.1:{port}/healthz"))
                .send()
                .await?;
            let success = resp.status().is_success();
            let h: Value = resp.json().await?;
            let plugin = success && h["plugin"] == "telegram-http";
            if plugin && h["agent"].as_str().is_some_and(|a| a != agent) {
                self.peer = None
            }
            let dir = PathBuf::from(s(&h["state_dir"]));
            if !plugin || !truth(&h["ok"]) || h["agent"] != agent || !dir.is_absolute() {
                return Err("Error: unexpected tg identity or missing state_dir".into());
            }
            Ok(dir)
        }
        .await;
        match result {
            Ok(dir) => {
                warn_missing(&state_path(&dir));
                self.peer = Some((agent.to_string(), Some(dir)))
            }
            Err(e) => {
                self.peer.get_or_insert((agent.to_string(), None));
                tracing::error!("lanes: paired tg state unavailable on port {port}: {e}");
            }
        }
    }
    pub async fn start(conf: &AgentConf) -> Arc<Mutex<Self>> {
        let port = conf.lanes_tg_port.unwrap_or_default();
        let explicit = conf.lanes_tg_state_dir.clone();
        let name = conf.name.clone();
        let mut pair = Self::default();
        let enabled = conf.inbox_port.is_some()
            && (port > 0 || explicit.as_ref().is_some_and(|p| !p.as_os_str().is_empty()));
        if enabled {
            pair.discover(port, &name, explicit.as_deref()).await
        }
        let handle = Arc::new(Mutex::new(pair.clone()));
        if enabled {
            let dest = Arc::downgrade(&handle);
            tokio::spawn(async move {
                let mut tick = tokio::time::interval(Duration::from_secs(30));
                tick.tick().await;
                while dest.strong_count() > 0 {
                    tick.tick().await;
                    let Some(dest) = dest.upgrade() else { break };
                    pair.discover(port, &name, explicit.as_deref()).await;
                    *dest.lock().unwrap() = pair.clone();
                }
            });
        }
        handle
    }
}
pub fn reader(p: &Path) -> Res<Connection> {
    Ok(Connection::open_with_flags(
        p,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn outage_wrong_peer_and_read_only() {
        let root = Temp::new();
        let l = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let port = l.local_addr().unwrap().port();
        let p = root.0.clone();
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let router=axum::Router::new().route("/healthz",axum::routing::get(move ||{
            let i=calls.fetch_add(1,std::sync::atomic::Ordering::Relaxed);
            let dir=p.clone();
            async move{
                if i==1{tokio::time::sleep(Duration::from_secs(2)).await;}
                axum::Json(json!({"ok":true,"agent":if i==2{"other"}else{"sonn"},"plugin":"telegram-http","state_dir":dir}))
            }
        }));
        let task = tokio::spawn(async move { axum::serve(l, router).await.unwrap() });
        let mut pair = Pairing::default();
        for _ in 0..2 {
            pair.discover(port, "sonn", None).await;
            let p = pair.path(&root.0, &root.0, true, None).unwrap();
            assert_eq!(p, state_path(&root.0));
            mkdir(p.parent().unwrap()).unwrap();
            if !p.exists() {
                assert!(reader(&p).is_err());
                assert!(!p.exists());
                Connection::open(&p)
                    .unwrap()
                    .execute_batch("CREATE TABLE a(x)")
                    .unwrap();
            }
            assert!(reader(&p)
                .unwrap()
                .execute("INSERT INTO a VALUES(1)", [])
                .is_err());
        }
        pair.discover(port, "sonn", None).await;
        assert!(pair.optional_path(&root.0, &root.0, true, None).is_none());
        pair.discover(0, "eve", Some(&root.0)).await;
        assert!(pair
            .path(&root.0, &root.0, true, Some(Path::new("")))
            .is_err());
        task.abort();
    }
}
