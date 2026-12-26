//! Local fixtures for the screen/status boundary. No access to a user's state.
use axum::{
    extract::State,
    http::{Method, StatusCode, Uri},
    routing::any,
    Json, Router,
};
use serde_json::Value;
use std::{
    collections::VecDeque,
    fs,
    os::unix::fs::DirBuilderExt,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

pub(super) struct Temp(PathBuf);

impl Temp {
    pub fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("onwtest-s4-{}", crate::onsen::uuid()));
        fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
        Self(dir)
    }
}

impl AsRef<Path> for Temp {
    fn as_ref(&self) -> &Path {
        &self.0
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[derive(Default)]
struct Script {
    calls: Vec<(Method, String, Value)>,
    replies: VecDeque<(u16, Value)>,
}

pub(super) struct Server {
    pub base: String,
    script: Arc<Mutex<Script>>,
    task: tokio::task::JoinHandle<()>,
}

impl Server {
    pub async fn new(replies: impl IntoIterator<Item = (u16, Value)>) -> Self {
        async fn take(
            State(script): State<Arc<Mutex<Script>>>,
            method: Method,
            uri: Uri,
            body: Option<Json<Value>>,
        ) -> (StatusCode, Json<Value>) {
            let mut s = script.lock().unwrap();
            s.calls.push((
                method,
                uri.to_string(),
                body.map(|j| j.0).unwrap_or_default(),
            ));
            let (status, reply) = s.replies.pop_front().unwrap_or((500, Value::Null));
            (StatusCode::from_u16(status).unwrap(), Json(reply))
        }

        let script = Arc::new(Mutex::new(Script {
            replies: replies.into_iter().collect(),
            ..Default::default()
        }));
        let app = Router::new().fallback(any(take)).with_state(script.clone());
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", socket.local_addr().unwrap());
        let task = tokio::spawn(async move { axum::serve(socket, app).await.unwrap() });
        Self { base, script, task }
    }

    pub fn calls(&self) -> Vec<(Method, String, Value)> {
        self.script.lock().unwrap().calls.clone()
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Server {
    pub fn member(&self, temp: &Temp, name: &str) -> Arc<crate::onsen::Member> {
        let dir = temp.as_ref();
        let fixture = dir.join("fixture");
        fs::write(&fixture, crate::onsen::uuid()).unwrap();
        crate::onsen::Member::new(
            name,
            "test".into(),
            crate::onsen::Net::new(&self.base).unwrap(),
            fixture,
            crate::store::Store::open(&dir.join("node.db")).unwrap(),
            dir.join("rejected"),
        )
    }
}
