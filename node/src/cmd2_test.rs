//! Isolated member with a loopback HTTP peer and a fresh SQLite store.
//! Install the member after Node::start so tests drive deliveries themselves.
use crate::{
    config::{AgentConf, Config},
    http::{Node, Seat},
    onsen::{Member, Net},
    store::Store,
    watch::Watches,
};
use axum::Router;
use std::{fs, path::PathBuf, sync::Arc};
pub(crate) struct Rig {
    pub node: Arc<Node>,
    pub dir: PathBuf,
    pub member: Arc<Member>,
    task: tokio::task::JoinHandle<()>,
}
impl Rig {
    pub async fn new(router: Router) -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let dir = std::env::temp_dir().join(format!("onwtest-c2-{}", crate::onsen::uuid()));
        fs::create_dir(&dir).unwrap();
        let store = Store::open(&dir.join("node.db")).unwrap();
        let (watches, ended) = Watches::start(store.clone(), dir.join("watch"))
            .await
            .unwrap();
        let mut conf:Config=toml::from_str("listen='127.0.0.1:0'\nstate_dir='.'\ntest_inject=true\n[[agent]]\nname='adam'\nowner='joey'\nowner_chat='18'").unwrap();
        conf.state_dir = dir.clone();
        let mut node = Node::start(conf, store.clone(), watches, ended)
            .await
            .unwrap();
        let path = dir.join("fixture");
        fs::write(&path, crate::http::random_hex(20)).unwrap();
        let member = Member::new(
            "adam",
            "test".into(),
            Net::new(&base).unwrap(),
            path,
            store,
            dir.join("rejected.jsonl"),
        );
        let seat = node.seats.get_mut("adam").unwrap();
        seat.member = Some(member.clone());
        seat.conversations
            .lock()
            .unwrap()
            .insert("18".into(), serde_json::json!("54"));
        Self {
            dir,
            node: Arc::new(node),
            member,
            task,
        }
    }
    pub fn seat(&self) -> &Seat {
        &self.node.seats["adam"]
    }
    pub fn conf(&self) -> &AgentConf {
        &self.node.conf.agents[0]
    }
}
impl Drop for Rig {
    fn drop(&mut self) {
        self.task.abort();
        let _ = fs::remove_dir_all(&self.dir);
    }
}
