//! onsen-node: one process per machine. Every agent on the machine is a row in
//! the database and one task here, never a process of its own.
//!
//! Nothing in this program polls. Claude Code posts its hook events to us, the
//! kernel tells us when a watched command ends, and a timer is armed only while
//! something is actually pending.
//!
//! A new version or a changed configuration takes over without closing a door:
//! on SIGHUP the process stops accepting, lets the requests in flight finish,
//! and replaces itself with the binary on disk, which inherits every listening
//! socket. Connections made meanwhile wait in the kernel's queue. All state is
//! in the database, so the next process simply goes on.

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

use std::{
    collections::HashMap,
    net::TcpListener as StdListener,
    os::fd::{FromRawFd, IntoRawFd},
    os::unix::process::CommandExt,
    path::PathBuf,
    sync::Arc,
    time::Duration,
};

pub type Res<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

/// The listening sockets handed from one process to the next: `address=fd;address=fd`.
const INHERIT: &str = "ONSEN_NODE_FDS";

pub fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn close_on_exec(fd: i32, on: bool) {
    unsafe { libc::fcntl(fd, libc::F_SETFD, if on { libc::FD_CLOEXEC } else { 0 }) };
}

/// The sockets a previous process left for this one. They are closed for the commands this process starts.
fn inherited() -> HashMap<String, StdListener> {
    let mut out = HashMap::new();
    for pair in std::env::var(INHERIT).unwrap_or_default().split(';') {
        if let Some((address, fd)) = pair.split_once('=').and_then(|(a, fd)| Some((a, fd.parse::<i32>().ok()?))) {
            close_on_exec(fd, true);
            out.insert(address.to_string(), unsafe { StdListener::from_raw_fd(fd) });
        }
    }
    out
}

/// The path this process was started by. Not `current_exe`: that names the file that was running, and a new
/// build replaces and removes exactly that file, which is the one moment a hand-over is wanted.
fn own_path() -> Res<PathBuf> {
    let arg0 = PathBuf::from(std::env::args_os().next().ok_or("no program name")?);
    if arg0.is_absolute() {
        Ok(arg0)
    } else if arg0.components().count() > 1 {
        Ok(std::env::current_dir()?.join(arg0))
    } else {
        Ok(std::env::current_exe()?)
    }
}

fn main() -> Res<()> {
    // Read before any thread exists, and gone from the environment of everything this process starts.
    let left = inherited();
    unsafe { std::env::remove_var(INHERIT) };
    // The work is waiting on sockets, not computing: a few threads serve any number of agents.
    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).min(4);
    tokio::runtime::Builder::new_multi_thread().worker_threads(threads).max_blocking_threads(8).enable_all().build()?.block_on(run(left))
}

async fn run(mut left: HashMap<String, StdListener>) -> Res<()> {
    tracing_subscriber::fmt().with_ansi(false).with_target(false).init();
    let exe = own_path()?;
    let path = std::env::args().nth(1).map(PathBuf::from).ok_or("usage: onsen-node <node.toml>")?;
    let conf = config::load(&path)?;
    std::fs::create_dir_all(&conf.state_dir)?;
    let store = store::Store::open(&conf.state_dir.join("node.db"))?;
    let (watches, ended) = watch::Watches::start(store.clone(), conf.state_dir.join("watch")).await?;
    let node = Arc::new(http::Node::start(conf.clone(), store, watches, ended).await?);

    // Every address is had before any is served: a port that cannot be had is an error, not half a start.
    let took_over = !left.is_empty();
    let mut kept = Vec::new();
    let mut serving = Vec::new();
    for (address, router) in node.routers() {
        let listener = match left.remove(&address) {
            Some(listener) => listener,
            None => StdListener::bind(&address).map_err(|e| format!("cannot listen on {address}: {e}"))?,
        };
        listener.set_nonblocking(true)?;
        // A second handle on the same socket: it stays open while the accepting side is shut for a hand-over.
        kept.push((address, listener.try_clone()?));
        serving.push((tokio::net::TcpListener::from_std(listener)?, router));
    }
    // An address no agent uses any more is closed here, by dropping what was inherited for it.
    drop(left);
    tracing::info!(
        "onsen-node {} with {} agent(s) on {} address(es), first {}{}",
        env!("CARGO_PKG_VERSION"), conf.agents.len(), serving.len(), conf.listen, if took_over { " (took over from the previous process)" } else { "" }
    );
    let (stop, stopped) = tokio::sync::watch::channel(false);
    let mut tasks = Vec::new();
    for (listener, router) in serving {
        let mut stopped = stopped.clone();
        tasks.push(tokio::spawn(async move {
            let until = async move {
                let _ = stopped.wait_for(|s| *s).await;
            };
            if let Err(e) = axum::serve(listener, router).with_graceful_shutdown(until).await {
                tracing::error!("a listener stopped: {e}");
            }
        }));
    }

    use tokio::signal::unix::{signal, SignalKind};
    let (mut term, mut hup) = (signal(SignalKind::terminate())?, signal(SignalKind::hangup())?);
    loop {
        tokio::select! {
            _ = term.recv() => break,
            _ = tokio::signal::ctrl_c() => break,
            _ = hup.recv() => {}
        }
        // Checked before anything is stopped: a hand-over that cannot happen must cost nothing.
        if !std::fs::metadata(&exe).is_ok_and(|m| m.is_file()) {
            tracing::error!("no hand-over: {} is not there; this process goes on serving", exe.display());
            continue;
        }
        {
            tracing::info!("handing over to {}", exe.display());
            // No new request is accepted; the ones in flight finish; event streams are ended so their connections close.
            let _ = stop.send(true);
            node.end_streams().await;
            let _ = tokio::time::timeout(Duration::from_secs(3), async { for task in tasks { let _ = task.await; } }).await;
            let fds: Vec<String> = kept.into_iter().map(|(address, listener)| {
                let fd = listener.into_raw_fd();
                close_on_exec(fd, false);
                format!("{address}={fd}")
            }).collect();
            let failed = std::process::Command::new(&exe).args(std::env::args_os().skip(1)).env(INHERIT, fds.join(";")).exec();
            // Only reached when the new binary could not be started. Exiting lets launchd or systemd start a fresh one.
            return Err(format!("could not start {}: {failed}", exe.display()).into());
        }
    }
    tracing::info!("stopping");
    drop(kept);
    Ok(())
}
