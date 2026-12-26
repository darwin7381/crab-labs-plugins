//! A1. One capture shared across all consumers of this agent's own pane.
use futures_util::{
    future::{BoxFuture, Shared},
    FutureExt,
};
use std::{
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{process::Command, sync::oneshot};

pub const PICKER_OWN_LOOK_MS: i64 = 1000;
pub const MAIN_PICKER_LOOK_MS: i64 = 250;

#[derive(Clone, Debug, Default)]
pub struct PaneLook {
    pub at: i64,
    pub seq: u64,
    pub cmd: String,
    pub in_mode: bool,
    pub path: String,
    pub pane_id: Option<String>,
    pub pane_pid: Option<i64>,
    pub session_name: Option<String>,
    pub width: Option<u32>,
    pub synchronized: Option<bool>,
    pub visible: String,
    pub visible_ansi: String,
    pub text: String,
}

pub fn strip_ansi(s: &str) -> String {
    let s = re!(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)").sub(s, "");
    let s = re!(r"\x1b\[[0-9;:?<=>]*[ -/]*[@-~]").sub(&s, "");
    re!(r"\x1b[()*+][0-9A-Za-z]|\x1b[=>78]").sub(&s, "")
}
pub fn split_visible(out: &str, height: usize) -> (String, String) {
    let rows: Vec<_> = out.strip_suffix('\n').unwrap_or(out).split('\n').collect();
    let i = if height == 0 {
        0
    } else {
        rows.len().saturating_sub(height)
    };
    (rows[..i].join("\n"), rows[i..].join("\n"))
}
pub fn parse(out: &str) -> Option<PaneLook> {
    let (head, body) = out.split_once('\n')?;
    let h: Vec<_> = head.split('\t').collect();
    if h.len() < 4 {
        return None;
    }
    let height = re!(r"^\s*\+?(\d+)")
        .find(h[3])
        .and_then(|x| x.get(1).parse().ok())
        .unwrap_or(0);
    let (old, visible_ansi) = split_visible(body, height);
    let visible = strip_ansi(&visible_ansi);
    let text = if old.is_empty() {
        visible.clone()
    } else {
        strip_ansi(&format!("{old}\n{visible_ansi}"))
    };
    let mut look = PaneLook {
        cmd: h[0].trim().into(),
        in_mode: h[1] == "1",
        path: h[2].into(),
        visible,
        visible_ansi,
        text,
        ..Default::default()
    };
    if let Some(id) = h.get(4).filter(|id| !id.is_empty()) {
        look.pane_id = Some(id.to_string());
        look.pane_pid = h.get(5).and_then(|s| s.trim().parse().ok());
        look.session_name = h.get(6).map(|s| s.to_string());
        look.width = h.get(7).and_then(|s| s.trim().parse().ok());
        look.synchronized = Some(h.get(8) == Some(&"1"));
    }
    Some(look)
}

pub async fn snap(
    tmux: &str,
    scrollback: u32,
    limit: Duration,
    socket: Option<&str>,
) -> Option<PaneLook> {
    let mut cmd = Command::new("tmux");
    if let Some(s) = socket.filter(|s| !s.is_empty()) {
        cmd.args(["-S", s]);
    }
    cmd.args(["-u","display-message","-p","-t",tmux,"#{pane_current_command}\t#{pane_in_mode}\t#{pane_current_path}\t#{pane_height}\t#{pane_id}\t#{pane_pid}\t#{session_name}\t#{pane_width}\t#{synchronize-panes}",";","capture-pane","-p","-e"]);
    if scrollback > 0 {
        cmd.args(["-S", &format!("-{scrollback}")]);
    }
    cmd.args(["-t", tmux])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let child = cmd.spawn().ok()?;
    let out = tokio::time::timeout(limit, child.wait_with_output())
        .await
        .ok()?
        .ok()?;
    if !out.status.success() {
        return None;
    }
    parse(&String::from_utf8_lossy(&out.stdout))
}

pub type Look = Option<Arc<PaneLook>>;
type Flight = Shared<BoxFuture<'static, Look>>;
type Callback = Arc<dyn Fn(Look) + Send + Sync>;
#[derive(Default)]
struct State {
    seq: u64,
    last: Look,
    flight: Option<(i64, Flight)>,
    listeners: Vec<Callback>,
}
pub struct PaneReader {
    pub tmux: String,
    state: Mutex<State>,
    now: Box<dyn Fn() -> i64 + Send + Sync>,
    snap: Box<dyn Fn() -> BoxFuture<'static, Option<PaneLook>> + Send + Sync>,
}
impl PaneReader {
    pub fn own(target: &str) -> Option<Arc<Self>> {
        let tmux = target.trim().to_owned();
        if tmux.is_empty() {
            return None;
        }
        Some(Self::with(tmux.clone(), crate::now_ms, move || {
            let name = tmux.clone();
            async move { snap(&name, 60, Duration::from_millis(3000), None).await }.boxed()
        }))
    }
    pub fn with(
        tmux: String,
        now: impl Fn() -> i64 + Send + Sync + 'static,
        snap: impl Fn() -> BoxFuture<'static, Option<PaneLook>> + Send + Sync + 'static,
    ) -> Arc<Self> {
        Arc::new(Self {
            tmux,
            state: Mutex::default(),
            now: Box::new(now),
            snap: Box::new(snap),
        })
    }
    pub fn on_look(&self, f: impl Fn(Look) + Send + Sync + 'static) {
        self.state.lock().unwrap().listeners.push(Arc::new(f))
    }
    pub fn last(&self) -> Look {
        self.state.lock().unwrap().last.clone()
    }
    fn launch(self: &Arc<Self>) -> Flight {
        let mut st = self.state.lock().unwrap();
        if let Some((_, p)) = &st.flight {
            return p.clone();
        }
        let at = (self.now)();
        let (tx, rx) = oneshot::channel();
        let p = async move { rx.await.unwrap_or(None) }.boxed().shared();
        st.flight = Some((at, p.clone()));
        let reader = self.clone();
        // A subscriber timing out cannot cancel the capture for the others.
        tokio::spawn(async move {
            let snap = std::panic::AssertUnwindSafe(async { (reader.snap)().await })
                .catch_unwind()
                .await
                .ok()
                .flatten();
            let (result, listeners) = {
                let mut st = reader.state.lock().unwrap();
                let l = snap.map(|mut s| {
                    st.seq += 1;
                    s.at = at;
                    s.seq = st.seq;
                    let s = Arc::new(s);
                    st.last = Some(s.clone());
                    s
                });
                (l, st.listeners.clone())
            };
            for f in listeners {
                let _ =
                    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| f(result.clone())));
            }
            let mut st = reader.state.lock().unwrap();
            st.flight = None;
            let _ = tx.send(result);
        });
        p
    }
    pub async fn look(self: &Arc<Self>) -> Look {
        self.launch().await
    }
    pub async fn fresh(self: &Arc<Self>, age: i64) -> Look {
        let now = (self.now)();
        let flight = {
            let st = self.state.lock().unwrap();
            if st.last.as_ref().is_some_and(|l| now - l.at <= age) {
                return st.last.clone();
            }
            st.flight.clone()
        };
        if let Some((at, p)) = flight {
            let look = p.await;
            if now - at <= age.max(0) {
                return look;
            }
        }
        self.look().await
    }
    pub async fn own_look_for(self: &Arc<Self>, tmux: &str) -> Option<Result<String, String>> {
        if tmux != self.tmux {
            return None;
        }
        Some(
            self.fresh(0)
                .await
                .map(|l| l.visible.clone())
                .ok_or_else(|| format!("pane {tmux} could not be read")),
        )
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicI64, Ordering::SeqCst};
    #[test]
    fn visible_rows_and_escapes() {
        assert_eq!(
            split_visible("old\nvisible\n\n", 2),
            ("old".into(), "visible\n".into())
        );
        assert!(parse("no header").is_none() && parse("1\t2\t3\n").is_none());
        let p=parse(" claude \t1\t/tmp\t2\t%1\t42\tdev\t120\t1\nold\n\x1b]8;;here\x07❯ \x1b]8;;\x1b\\\x1b[1;34m中文\x1b[0m\x1b(B\n\n").unwrap();
        assert_eq!(p.text, "old\n❯ 中文\n");
        assert_eq!(p.visible, "❯ 中文\n");
        assert_eq!(p.synchronized, Some(true));
    }
    #[tokio::test]
    async fn joined_captures_retain_last_success_on_error() {
        let t = Arc::new(AtomicI64::new(5));
        let ts = t.clone();
        let calls = Arc::new(AtomicI64::new(0));
        let n = calls.clone();
        let seen = Arc::new(AtomicI64::new(0));
        let s = seen.clone();
        let r = PaneReader::with(
            "onwtest-s1-1".into(),
            move || ts.load(SeqCst),
            move || {
                let ok = n.fetch_add(1, SeqCst) != 1;
                async move { ok.then(PaneLook::default) }.boxed()
            },
        );
        r.on_look(move |_| {
            s.fetch_add(1, SeqCst);
        });
        let (a, b) = tokio::join!(r.look(), r.look());
        assert!(Arc::ptr_eq(&a.unwrap(), &b.unwrap()));
        t.store(15, SeqCst);
        assert_eq!(r.fresh(250).await.unwrap().seq, 1);
        assert_eq!(calls.load(SeqCst), 1);
        assert_eq!(seen.load(SeqCst), 1);
        assert!(r.own_look_for(&r.tmux).await.unwrap().is_err());
        assert_eq!(r.last().unwrap().at, 5);
        assert_eq!(r.look().await.unwrap().seq, 2);
        assert_eq!(seen.load(SeqCst), 3);
    }
}
