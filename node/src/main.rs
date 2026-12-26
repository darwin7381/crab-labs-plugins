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
mod agent_keys;
mod commands;
mod cmd2_resume;
mod cmd2_starts;
mod cmd2_clear;
mod cmd2_lines;
mod cmd2_history;
mod cmd2_self;
mod cmd2_time;
#[cfg(test)]
mod cmd2_test;
mod cmd4_commands;
mod config;
mod connector;
mod ctl_main;
mod http;
mod inbox;
mod jev;
mod lr1_routing;
mod lr2_;
mod lr3_;
mod ln1_runs;
mod ln3_run;
mod ln4_runs;
mod lg1_;
mod lg2_ledger;
mod lg3_ledger;
mod lg4_core;
mod limits;
mod mcp;
mod ln2_runs;
mod onsen;
mod pf7_proc;
mod render;
mod scr1_;
mod scr2_; // [s2]
mod scr3_screen;
mod scr4_attempt;
mod scr4_commands;
mod scr4_member;
mod scr4_models;
mod scr4_picker;
mod scr4_proof;
mod scr4_result;
mod scr4_resume;
mod scr4_scope;
#[cfg(test)] mod scr4_bridge;
#[cfg(test)] mod scr4_test;
mod store;
mod tools;
mod wake;
mod watch;

use std::{
    collections::HashMap,
    net::TcpListener as StdListener,
    os::fd::{FromRawFd, IntoRawFd},
    os::unix::process::CommandExt,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};

pub type Res<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

/// The listening sockets handed from one process to the next: `address=fd;address=fd`.
const INHERIT: &str = "ONSEN_NODE_FDS";

pub use now_ms as main_now_ms;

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

/// The listening sockets and the tasks serving them. A port taken late is added while the node runs, so a
/// hand-over passes that one on too.
struct Doors {
    kept: Mutex<Vec<(String, StdListener)>>,
    tasks: Mutex<Vec<tokio::task::JoinHandle<()>>>,
    waiting: Arc<Mutex<std::collections::BTreeSet<String>>>,
    stopped: tokio::sync::watch::Receiver<bool>,
}

fn serve(doors: &Arc<Doors>, address: String, listener: StdListener, router: axum::Router) -> Res<()> {
    listener.set_nonblocking(true)?;
    // A second handle on the same socket: it stays open while the accepting side is shut for a hand-over.
    doors.kept.lock().unwrap().push((address, listener.try_clone()?));
    let listener = tokio::net::TcpListener::from_std(listener)?;
    let mut stopped = doors.stopped.clone();
    doors.tasks.lock().unwrap().push(tokio::spawn(async move {
        let until = async move {
            let _ = stopped.wait_for(|s| *s).await;
        };
        // The peer's address goes with each request: an event stream is matched to the process that opened it.
        if let Err(e) = axum::serve(listener, router.into_make_service_with_connect_info::<pf7_proc::Socket>()).with_graceful_shutdown(until).await { // [p7] S1
            tracing::error!("a listener stopped: {e}");
        }
    }));
    Ok(())
}

fn wait_for(doors: &Arc<Doors>, address: String, router: axum::Router) {
    doors.waiting.lock().unwrap().insert(address.clone());
    let doors = doors.clone();
    tokio::spawn(async move {
        let mut stopped = doors.stopped.clone();
        loop {
            tokio::select! {
                _ = stopped.wait_for(|s| *s) => return,
                _ = tokio::time::sleep(Duration::from_millis(100)) => {}
            }
            if let Ok(listener) = StdListener::bind(&address) {
                doors.waiting.lock().unwrap().remove(&address);
                match serve(&doors, address.clone(), listener, router) {
                    Ok(()) => tracing::info!("{address} is free now: serving it"),
                    Err(e) => tracing::error!("{address}: {e}"),
                }
                return;
            }
        }
    });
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
    // `onsen-node --agent-keys`: the per-agent keys of node.toml this build reads. Nothing is started.
    if std::env::args().nth(1).as_deref() == Some("--agent-keys") {
        agent_keys::print();
        return Ok(());
    }
    commands::node::origin(); // [c1] A1, A6
    ctl_main::origin(); // [c3]
    // Read before any thread exists, and gone from the environment of everything this process starts.
    let left = inherited();
    unsafe { std::env::remove_var(INHERIT) };
    // The work is waiting on sockets, not computing: a few threads serve any number of agents.
    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).min(4);
    tokio::runtime::Builder::new_multi_thread().worker_threads(threads).max_blocking_threads(8).enable_all().build()?.block_on(run(left))
}

async fn run(mut left: HashMap<String, StdListener>) -> Res<()> {
    tracing_subscriber::fmt().with_ansi(false).with_target(false).init();
    if let Some(result) = ln1_runs::cli().await { return result; } // [n1] A2, A7
    // A self-test from the shell: `onsen-node --check-peer <workspace> <sender> <to>` reads a message from standard
    // input and prints what the check before a send to a colleague would answer.
    let args: Vec<String> = std::env::args().collect();
    if let Some(code) = scr3_screen::trust::internal(&args).await { std::process::exit(code); } // [s3]
    if args.get(1).is_some_and(|s| s == "--lane-steer-hook") { ln2_runs::hook::entry(&args[1]).await; return Ok(()); } // [n2] A30
    if args.get(1).map(String::as_str) == Some("--check-peer") && args.len() == 5 {
        let mut text = String::new();
        std::io::Read::read_to_string(&mut std::io::stdin(), &mut text)?;
        match jev::peer_check(Some(std::path::Path::new(&args[2])), &args[3], &args[4], &text, "send_to_agent").await {
            Some(refusal) => println!("REFUSED\n{refusal}"),
            None => println!("PASSED"),
        }
        return Ok(());
    }
    limits::raise_open_files();
    let exe = own_path()?;
    let path = std::env::args().nth(1).map(PathBuf::from).ok_or("usage: onsen-node <node.toml>")?;
    let conf = config::load(&path)?;
    std::fs::create_dir_all(&conf.state_dir)?;
    let store = store::Store::open(&conf.state_dir.join("node.db"))?;
    let (watches, ended) = watch::Watches::start(store.clone(), conf.state_dir.join("watch")).await?;
    let node = Arc::new(http::Node::start(conf.clone(), store, watches, ended).await?);

    // The node's own address must be had: without it this is a second node. An agent's port that another process
    // still holds (its per-agent daemon, during a switch) is waited for and taken the moment it is free.
    let took_over = !left.is_empty();
    let (stop, stopped) = tokio::sync::watch::channel(false);
    let doors = Arc::new(Doors { kept: Mutex::new(Vec::new()), tasks: Mutex::new(Vec::new()), waiting: node.ports_waiting.clone(), stopped });
    let mut waits = Vec::new();
    for (address, router) in node.routers() {
        let listener = match left.remove(&address) {
            Some(listener) => Ok(listener),
            None => StdListener::bind(&address),
        };
        match listener {
            Ok(listener) => serve(&doors, address, listener, router)?,
            Err(e) if address != conf.listen => {
                waits.push(address.clone());
                wait_for(&doors, address, router);
                let _ = e;
            }
            Err(e) => return Err(format!("cannot listen on {address}: {e}").into()),
        }
    }
    // An address no agent uses any more is closed here, by dropping what was inherited for it.
    drop(left);
    tracing::info!(
        "onsen-node {} with {} agent(s) on {} address(es), first {}{}",
        env!("CARGO_PKG_VERSION"), conf.agents.len(), doors.kept.lock().unwrap().len(), conf.listen, if took_over { " (took over from the previous process)" } else { "" }
    );
    if !waits.is_empty() {
        tracing::info!("waiting for {} (held by another process; taken when free)", waits.join(", "));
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
        if let Err(e) = config::load(&path) {
            tracing::error!("no hand-over: {} does not load ({e}); this process goes on serving", path.display());
            continue;
        }
        {
            tracing::info!("handing over to {}", exe.display());
            // No new request is accepted; the ones in flight finish; event streams are ended so their connections close.
            let _ = stop.send(true);
            node.end_streams().await;
            let tasks = std::mem::take(&mut *doors.tasks.lock().unwrap());
            let _ = tokio::time::timeout(Duration::from_secs(3), async { for task in tasks { let _ = task.await; } }).await;
            let kept = std::mem::take(&mut *doors.kept.lock().unwrap());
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
    // Stopping for good: no new request, the ones in flight finish, and what Onsen is still owed goes out, all within
    // a bound. What cannot be sent in that time stays in the store and goes out at the next start.
    tracing::info!("stopping");
    let _ = stop.send(true);
    node.end_streams().await;
    let tasks = std::mem::take(&mut *doors.tasks.lock().unwrap());
    let _ = tokio::time::timeout(Duration::from_secs(3), async { for task in tasks { let _ = task.await; } }).await;
    node.flush(Duration::from_secs(3)).await;
    Ok(())
}
