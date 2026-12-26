//! A26. Snap once by pane id and guard every send inside the target tmux server.
use super::*;
use std::{collections::HashMap, sync::Mutex};
use tokio::sync::{watch, Mutex as AsyncMutex};

pub const SYNC_INPUT: &str = "這一格開著同步輸入，沒送";

#[derive(Clone, Default, Debug)]
pub struct Snap {
    pub cmd: String,
    pub in_mode: bool,
    pub path: String,
    pub pane_id: Option<String>,
    pub pane_pid: Option<u32>,
    pub session: Option<String>,
    pub width: Option<usize>,
    pub synchronized: bool,
    pub visible: String,
    pub visible_ansi: Option<String>,
    pub text: String,
}

// Length including the initial ESC. An incomplete escape is left in the text.
fn escape(b: &[u8], class: u8) -> Option<usize> {
    let (&kind, tail) = b.get(1..)?.split_first()?;
    match kind {
        b']' if class == 0 || class == 1 => {
            let i = tail.iter().position(|&c| matches!(c, 7 | 27))?;
            if tail[i] == 7 {
                Some(i + 3)
            } else {
                (tail.get(i + 1) == Some(&b'\\')).then_some(i + 4)
            }
        }
        b'[' if class == 0 || class == 2 => {
            let mut end = tail
                .iter()
                .take_while(|b| b.is_ascii_digit() || b";:?<=>".contains(b))
                .count();
            end += tail[end..].iter().take_while(|b| (b' '..=b'/').contains(*b)).count();
            (b'@'..=b'~').contains(tail.get(end)?).then_some(end + 3)
        }
        b'(' | b')' | b'*' | b'+' if class == 3 && tail.first()?.is_ascii_alphanumeric() => Some(3),
        b'=' | b'>' | b'7' | b'8' if class == 3 => Some(2),
        _ => None,
    }
}

pub fn strip_ansi(s: &str) -> String {
    let mut text = s.to_owned();
    for class in 1..=3 {
        if !text.contains('\x1b') {
            break;
        }
        let mut out = String::with_capacity(text.len());
        let mut rest = text.as_str();
        while let Some(i) = rest.find('\x1b') {
            out.push_str(&rest[..i]);
            rest = &rest[i..];
            if let Some(n) = escape(rest.as_bytes(), class) {
                rest = &rest[n..];
            } else {
                out.push('\x1b');
                rest = &rest[1..];
            }
        }
        out.push_str(rest);
        text = out;
    }
    text
}

/// screen-status tokenization skips OSC and CSI, passing SGR parameters and ink separately.
pub(super) fn segments(mut s: &str, mut emit: impl FnMut(bool, &str)) {
    while let Some(i) = s.find('\x1b') {
        if i > 0 {
            emit(false, &s[..i]);
        }
        s = &s[i..];
        if let Some(n) = escape(s.as_bytes(), 0) {
            if let Some(p) = s[..n]
                .strip_prefix("\x1b[")
                .and_then(|s| s.strip_suffix('m'))
                .filter(|s| s.bytes().all(|c| c.is_ascii_digit() || matches!(c, b';' | b':')))
            {
                emit(true, if p.is_empty() { "0" } else { p });
            }
            s = &s[n..];
        } else {
            s = &s[1..];
        }
    }
    if !s.is_empty() {
        emit(false, s);
    }
}

fn parse(out: &str) -> Option<Snap> {
    let (head, body) = out.split_once('\n')?;
    let f: Vec<_> = head.split('\t').collect();
    let h = f
        .get(3)?
        .trim_start()
        .trim_start_matches('+')
        .split(|c: char| !c.is_ascii_digit())
        .next()?
        .parse::<usize>()
        .unwrap_or(0);
    let rows: Vec<_> = body.strip_suffix('\n').unwrap_or(body).split('\n').collect();
    let at = if h > 0 { rows.len().saturating_sub(h) } else { 0 };
    let visible = rows[at..].join("\n");
    let scroll = rows[..at].join("\n");
    let text = if scroll.is_empty() {
        strip_ansi(&visible)
    } else {
        strip_ansi(&format!("{scroll}\n{visible}"))
    };
    let id = f.get(4).filter(|x| !x.is_empty());
    Some(Snap {
        cmd: f[0].trim().into(),
        in_mode: f[1] == "1",
        path: f[2].into(),
        pane_id: id.map(|s| s.to_string()),
        pane_pid: id.and_then(|_| f.get(5)?.parse().ok()),
        session: id.and_then(|_| f.get(6).map(|s| s.to_string())),
        width: id.and_then(|_| f.get(7)?.parse().ok()),
        synchronized: id.is_some() && f.get(8) == Some(&"1"),
        visible: strip_ansi(&visible),
        visible_ansi: Some(visible),
        text,
    })
}

#[derive(Clone, Default)]
pub struct Tmux {
    pub socket: Option<String>,
}

impl Tmux {
    async fn run(&self, args: &[&str], timeout: u64) -> Result<String, String> {
        let mut argv = vec!["tmux"];
        if let Some(s) = self.socket.as_deref().filter(|s| !s.is_empty()) {
            argv.extend(["-S", s]);
        }
        argv.extend_from_slice(args);
        let (code, out, err) = crate::commands::exec(&argv, Duration::from_millis(timeout)).await;
        if code == 0 {
            Ok(out)
        } else {
            Err(format!("tmux {} failed ({code}): {}", args[0], err.trim()))
        }
    }

    pub async fn snap(&self, target: &str, scrollback: usize, timeout: u64) -> Option<Snap> {
        let scroll = format!("-{scrollback}");
        let mut args = vec!["-u","display-message","-p","-t",target,"#{pane_current_command}\t#{pane_in_mode}\t#{pane_current_path}\t#{pane_height}\t#{pane_id}\t#{pane_pid}\t#{session_name}\t#{pane_width}\t#{synchronize-panes}",";","capture-pane","-p","-e"];
        if scrollback > 0 {
            args.extend(["-S", &scroll]);
        }
        args.extend(["-t", target]);
        parse(&self.run(&args, timeout).await.ok()?)
    }

    pub async fn send(&self, pane: &str, keys: &[&str]) -> Result<(), String> {
        let quoted = std::iter::once(pane)
            .chain(keys.iter().copied())
            .map(|s| format!("'{}'", s.replace('\'', "'\\''")))
            .collect::<Vec<_>>()
            .join(" ");
        let out = self
            .run(
                &[
                    "if-shell",
                    "-F",
                    "-t",
                    pane,
                    "#{==:#{synchronize-panes},0}",
                    &format!("send-keys -t {quoted}"),
                    "display-message -p synchronize-panes",
                ],
                3000,
            )
            .await?;
        if out.trim() == "synchronize-panes" {
            Err(SYNC_INPUT.into())
        } else {
            Ok(())
        }
    }
}

#[derive(Debug)]
struct Pin {
    main: u32,
    sid: String,
    id: String,
    pid: u32,
}

pub struct Binding {
    pub tmux: Tmux,
    session: String,
    pin: AsyncMutex<Option<Pin>>,
}

async fn parent(pid: u32) -> Option<u32> {
    #[cfg(target_os = "linux")]
    {
        let stat = tokio::fs::read_to_string(format!("/proc/{pid}/stat")).await.ok()?;
        stat.rsplit_once(')')?.1.split_whitespace().nth(1)?.parse().ok()
    }
    #[cfg(target_os = "macos")]
    {
        let (status, out, _) =
            crate::commands::exec(&["ps", "-p", &pid.to_string(), "-o", "ppid="], Duration::from_secs(2)).await;
        (status == 0).then(|| out.trim().parse().ok()).flatten()
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = pid;
        None
    }
}

impl Binding {
    pub fn new(session: String, tmux: Tmux) -> Self {
        Self {
            tmux,
            session,
            pin: AsyncMutex::new(None),
        }
    }
    async fn locate(&self, main: &Main) -> Option<Pin> {
        let listing = self
            .tmux
            .run(
                &[
                    "-u",
                    "list-panes",
                    "-s",
                    "-t",
                    &format!("={}:", self.session),
                    "-F",
                    "#{session_name}\t#{pane_id}\t#{pane_pid}",
                ],
                3000,
            )
            .await
            .ok()?;
        let mut panes = HashMap::new();
        for row in listing.trim_end().split('\n') {
            let mut f = row.split('\t');
            let (Some(session), Some(id), Some(pid)) = (f.next(), f.next(), f.next()) else {
                continue;
            };
            if session == self.session
                && id.strip_prefix('%').is_some_and(digits)
                && digits(pid)
                && main.pane.as_deref().is_none_or(|p| p.is_empty() || p == id)
            {
                if let Ok(n) = pid.parse::<u32>() {
                    panes.insert(n, id);
                }
            }
        }
        if panes.is_empty() {
            return None;
        }
        let mut pid = main.pid;
        for _ in 0..24 {
            if pid <= 1 {
                break;
            }
            if let Some(id) = panes.get(&pid) {
                return Some(Pin {
                    main: main.pid,
                    sid: main.sid.clone(),
                    id: id.to_string(),
                    pid,
                });
            }
            pid = parent(pid).await?;
        }
        None
    }

    pub async fn look(&self, main: &Main) -> Option<Snap> {
        if self.session.is_empty() {
            return None;
        }
        let mut pin = self.pin.lock().await;
        if pin.as_ref().is_none_or(|p| {
            p.main != main.pid || p.sid != main.sid || main.pane.as_deref().is_some_and(|s| !s.is_empty() && s != p.id)
        }) {
            *pin = None;
            *pin = self.locate(main).await;
        }
        let p = pin.as_ref()?;
        let snap = self.tmux.snap(&p.id, 60, 3000).await.filter(|s| {
            s.pane_id.as_ref() == Some(&p.id) && s.pane_pid == Some(p.pid) && s.session.as_ref() == Some(&self.session)
        });
        if snap.is_none() {
            *pin = None;
        }
        snap
    }
}

pub struct Look {
    pub at: i64,
    pub seq: u64,
    pub snap: Snap,
}
type Reading = Option<Arc<Look>>;
type Flight = watch::Receiver<Option<Reading>>;
type Listener = Arc<dyn Fn(Reading) + Send + Sync>;
#[derive(Default)]
struct Reads {
    last: Reading,
    inflight: Option<(i64, Flight)>,
    listeners: Vec<Listener>,
}

/// Shared own-pane reader. Bound command captures never use this cache.
pub struct Reader {
    pub tmux: String,
    snap: Box<dyn Fn() -> BoxFuture<'static, Option<Snap>> + Send + Sync>,
    now: fn() -> i64,
    reads: Mutex<Reads>,
}

impl Reader {
    pub fn new(
        tmux: String,
        snap: impl Fn() -> BoxFuture<'static, Option<Snap>> + Send + Sync + 'static,
        now: fn() -> i64,
    ) -> Arc<Self> {
        Arc::new(Self {
            tmux,
            snap: Box::new(snap),
            now,
            reads: Mutex::default(),
        })
    }
    pub fn on_look(&self, f: Listener) {
        self.reads.lock().unwrap().listeners.push(f);
    }
    pub fn last(&self) -> Reading {
        self.reads.lock().unwrap().last.clone()
    }
    async fn wait(mut rx: Flight) -> Reading {
        rx.wait_for(Option::is_some).await.ok()?.clone().flatten()
    }
    pub async fn look(self: &Arc<Self>) -> Reading {
        let rx = {
            let mut r = self.reads.lock().unwrap();
            if let Some((_, rx)) = &r.inflight {
                rx.clone()
            } else {
                let at = (self.now)();
                let (tx, rx) = watch::channel(None);
                r.inflight = Some((at, rx.clone()));
                let reader = self.clone();
                tokio::spawn(async move {
                    use futures_util::FutureExt;
                    let snap = std::panic::AssertUnwindSafe(async { (reader.snap)().await })
                        .catch_unwind()
                        .await
                        .ok()
                        .flatten();
                    let (value, listeners) = {
                        let mut r = reader.reads.lock().unwrap();
                        let v = snap.map(|snap| {
                            Arc::new(Look {
                                at,
                                seq: r.last.as_ref().map_or(1, |l| l.seq + 1),
                                snap,
                            })
                        });
                        if v.is_some() {
                            r.last = v.clone();
                        }
                        (v, r.listeners.clone())
                    };
                    for f in listeners {
                        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| f(value.clone())));
                    }
                    reader.reads.lock().unwrap().inflight = None;
                    tx.send_replace(Some(value));
                });
                rx
            }
        };
        Self::wait(rx).await
    }
    pub async fn fresh(self: &Arc<Self>, max_age: i64) -> Reading {
        let now = (self.now)();
        let flight = {
            let r = self.reads.lock().unwrap();
            if let Some(v) = r.last.as_ref().filter(|l| now - l.at <= max_age) {
                return Some(v.clone());
            }
            r.inflight.clone()
        };
        if let Some((at, rx)) = flight {
            let result = Self::wait(rx).await;
            if now - at <= max_age.max(0) {
                return result;
            }
        }
        self.look().await
    }
    pub async fn main_menu(self: &Arc<Self>) -> Result<String, &'static str> {
        self.fresh(250)
            .await
            .map(|v| v.snap.visible.clone())
            .ok_or("the main's pane could not be read")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn header_and_escapes() {
        let s =
            parse(" node \t1\t/a\t2\t%1\t123\tt\t40\t1\nold\n\x1b(0\x1b[32mhi\x1b[0m\n\x1b]8;;url\x07link\x1b]8;;\x1b\\\n")
                .unwrap();
        assert_eq!(s.text, "old\nhi\nlink");
        assert_eq!(s.visible, "hi\nlink");
        assert_eq!(s.cmd, "node");
        assert!(s.in_mode && s.synchronized);
        assert!(parse("bad\n").is_none());
    }

    #[tokio::test]
    async fn reader_shares_failures_but_keeps_success() {
        let count = Arc::new(AtomicUsize::new(0));
        let c = count.clone();
        let reader = Reader::new(
            "test".into(),
            move || {
                let n = c.fetch_add(1, Ordering::SeqCst);
                Box::pin(async move { (n != 1).then(Snap::default) })
            },
            || 100,
        );
        let seen = Arc::new(Mutex::new(vec![]));
        let log = seen.clone();
        reader.on_look(Arc::new(move |v| log.lock().unwrap().push(v.map(|l| l.seq))));
        let (x, y) = tokio::join!(reader.look(), reader.look());
        assert!(Arc::ptr_eq(&x.unwrap(), &y.unwrap()));
        assert!(reader.look().await.is_none());
        assert_eq!(reader.fresh(0).await.unwrap().seq, 1);
        assert_eq!(reader.fresh(-1).await.unwrap().seq, 2);
        assert_eq!(*seen.lock().unwrap(), vec![Some(1), None, Some(2)]);
    }

    #[tokio::test]
    async fn private_socket_pin_survives_focus_and_guards_each_send() {
        use std::process::Command;
        if Command::new("tmux").arg("-V").output().is_err() {
            return;
        }
        let dir = std::env::temp_dir().join(format!("onwtest-c3-{}", crate::onsen::uuid()));
        std::fs::create_dir(&dir).unwrap();
        let socket = dir.join("sock").to_string_lossy().to_string();
        const SESSION: &str = "onwtest-c3-1";
        struct Cleanup(PathBuf, String);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = Command::new("tmux")
                    .args(["-S", &self.1, "kill-session", "-t", &format!("={SESSION}")])
                    .output();
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let _guard = Cleanup(dir, socket.clone());
        let t = Tmux { socket: Some(socket) };
        let target = t
            .run(
                &[
                    "-f",
                    "/dev/null",
                    "new-session",
                    "-d",
                    "-P",
                    "-F",
                    "#{pane_id}",
                    "-s",
                    SESSION,
                    "sh -c 'sleep 20 & echo $!; wait'",
                ],
                3000,
            )
            .await
            .unwrap();
        let target = target.trim();
        let mut pid = None;
        for _ in 0..20 {
            pid = t.snap(target, 0, 3000).await.unwrap().visible.trim().parse::<u32>().ok();
            if pid.is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let main = Main {
            pid: pid.unwrap(),
            sid: "s".into(),
            ..Default::default()
        };
        let b = Binding::new(SESSION.into(), t.clone());
        let snap = b.look(&main).await.unwrap();
        assert_ne!(snap.pane_pid, Some(main.pid));
        t.run(&["split-window", "-t", target, "sleep 20"], 3000).await.unwrap();
        t.run(&["new-window", "-t", SESSION, "sleep 20"], 3000).await.unwrap();
        assert_eq!(b.look(&main).await.unwrap().pane_id.as_deref(), Some(target));
        t.send(target, &["test'line"]).await.unwrap();
        t.run(&["set-window-option", "-t", target, "synchronize-panes", "on"], 3000)
            .await
            .unwrap();
        for key in ["Enter", "Up", "Down", "Escape", "/model opus"] {
            assert_eq!(t.send(target, &[key]).await.unwrap_err(), SYNC_INPUT);
        }
        assert!(b.look(&main).await.unwrap().visible.contains("test'line"));
        b.pin.lock().await.as_mut().unwrap().pid = 202;
        assert!(b.look(&main).await.is_none());
        assert!(b.pin.lock().await.is_none());
    }
}
