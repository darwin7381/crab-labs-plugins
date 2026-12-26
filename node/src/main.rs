//! onsen-node: one process per machine. Every agent on the machine is a row in
//! the database and one task here, never a process of its own.
//!
//! Nothing in this program polls. Claude Code posts its hook events to us, the
//! kernel tells us when a watched command ends, and a timer is armed only while
//! something is actually pending.

mod agent;
mod config;
mod connector;
mod http;
mod inbox;
mod mcp;
mod onsen;
mod render;
mod store;
mod tools;
mod watch;

use std::{path::PathBuf, sync::Arc};

pub type Res<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

pub fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn main() -> Res<()> {
    // The work is waiting on sockets, not computing: a few threads serve any number of agents.
    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).min(4);
    tokio::runtime::Builder::new_multi_thread().worker_threads(threads).max_blocking_threads(8).enable_all().build()?.block_on(run())
}

async fn run() -> Res<()> {
    tracing_subscriber::fmt().with_ansi(false).with_target(false).init();
    let path = std::env::args().nth(1).map(PathBuf::from).ok_or("usage: onsen-node <node.toml>")?;
    let conf = config::load(&path)?;
    std::fs::create_dir_all(&conf.state_dir)?;
    let store = store::Store::open(&conf.state_dir.join("node.db"))?;
    let (watches, ended) = watch::Watches::start(store.clone(), conf.state_dir.join("watch")).await?;
    let node = Arc::new(http::Node::start(conf.clone(), store, watches, ended).await?);
    // Every address is bound before any is served: a port that cannot be had is an error, not half a start.
    let mut serving = Vec::new();
    for (address, router) in node.routers() {
        let listener = tokio::net::TcpListener::bind(&address).await.map_err(|e| format!("cannot listen on {address}: {e}"))?;
        serving.push((listener, router));
    }
    tracing::info!("onsen-node {} with {} agent(s) on {} address(es), first {}", env!("CARGO_PKG_VERSION"), conf.agents.len(), serving.len(), conf.listen);
    for (listener, router) in serving {
        tokio::spawn(async move {
            if let Err(e) = axum::serve(listener, router).await {
                tracing::error!("a listener stopped: {e}");
            }
        });
    }
    // Event streams never end by themselves, so a signal ends the process; all state is already in the database.
    stop_signal().await;
    tracing::info!("stopping");
    Ok(())
}

async fn stop_signal() {
    use tokio::signal::unix::{signal, SignalKind};
    let mut term = signal(SignalKind::terminate()).expect("SIGTERM handler");
    tokio::select! { _ = term.recv() => {}, _ = tokio::signal::ctrl_c() => {} }
}
