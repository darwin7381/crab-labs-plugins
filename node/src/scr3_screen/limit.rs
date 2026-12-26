//! A64–65. Model control's registered pane and passive quota dialog.
use super::*;
use futures_util::FutureExt;
use std::{collections::HashMap, path::Path, sync::Mutex};

pub const SYNC: &str = "這一格開著同步輸入，沒送";
const UNIDENTIFIED: &str = "unidentified";
#[derive(Clone, Debug, Default)]
pub struct Main {
    pub sid: String,
    pub pid: i64,
    pub transcript: PathBuf,
    pub pane: Option<String>,
    pub busy: bool,
}
fn digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}
fn pane_id(s: &str) -> bool {
    s.strip_prefix('%').is_some_and(digits)
}
/// The s1 A8 lookup must use current live stream peers along with the supplied hook.
pub fn registered(
    dir: &Path,
    gen: Option<&Value>,
    expected: Option<&str>,
    transcript: Option<PathBuf>,
    lookup: impl FnOnce(Option<&str>, Option<Main>) -> Result<Option<Value>>,
) -> Result<Option<Main>> {
    let hook = gen.zip(expected).zip(transcript).and_then(|((g, s), p)| {
        (!s.is_empty() && p.file_name()?.to_str()? == format!("{s}.jsonl")).then(|| Main {
            sid: s.into(),
            pid: g["pid"].as_i64().unwrap_or(0),
            transcript: p,
            ..Default::default()
        })
    });
    let missing = gen.is_some() && hook.is_none();
    let entry = lookup(expected, hook)?;
    if missing {
        return Err(UNIDENTIFIED.into());
    }
    let Some(e) = entry else { return Ok(None) };
    let sid = string(&e["sessionId"]);
    if expected.is_none_or(str::is_empty)
        || sid.is_empty()
        || !sid
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
    {
        return Err(UNIDENTIFIED.into());
    }
    let pane = string(&e["tmux"])
        .rsplit_once('%')
        .filter(|(_, s)| digits(s))
        .map(|(_, s)| format!("%{s}"));
    Ok(Some(Main {
        sid: sid.into(),
        pid: e["pid"].as_i64().unwrap_or(0),
        pane,
        transcript: e["transcript"]
            .as_str()
            .map(PathBuf::from)
            .unwrap_or_else(|| dir.join(format!("{sid}.jsonl"))),
        busy: gen.is_some_and(|g| g["state"] == "in_turn") || e["status"] == "busy",
    }))
}
#[derive(Default, Clone, Debug)]
pub struct OptionRow {
    pub n: Option<usize>,
    pub cursor: bool,
    pub text: String,
}
/// A1 snap plus A2–A4 facts for the same capture. Option offsets are relative
/// to the final dialog. first_width is the display width of the first choice.
#[derive(Default, Clone, Debug)]
pub struct Snap {
    pub id: String,
    pub pid: i64,
    pub session: String,
    pub cmd: String,
    pub synchronized: bool,
    pub in_mode: bool,
    pub visible: String,
    pub text: String,
    pub above: Vec<String>,
    pub input: Vec<String>,
    pub below: Vec<String>,
    pub typed: Option<bool>,
    pub busy: bool,
    pub menu_open: bool,
    pub question: String,
    pub first_option: String,
    pub options: Vec<OptionRow>,
    pub first: usize,
    pub first_width: usize,
    pub width: usize,
}
fn claude(cmd: &str) -> bool {
    matches!(cmd, "claude" | "node") || (cmd.split('.').count() == 3 && cmd.split('.').all(digits))
}
#[derive(Default, Clone, Debug)]
pub struct Screen {
    pub kind: &'static str,
    pub description: String,
    pub setting: Option<&'static str>,
    pub target: Option<String>,
    pub choice: Option<usize>,
    pub options: Vec<OptionRow>,
    pub writable: bool,
    pub typable: bool,
    pub queued: Option<String>,
    pub model_toast: Option<String>,
    pub effort_toast: Option<String>,
    pub draft: Option<String>,
    pub id: String,
    pub text: String,
}
fn prompt(s: &str) -> bool {
    s.strip_prefix('❯')
        .is_some_and(|s| s.is_empty() || s.starts_with(char::is_whitespace))
}
fn option_number(s: &str) -> Option<usize> {
    let s = s.trim();
    let (n, text) = s
        .strip_prefix(['❯', '›', '▶', '>'])
        .unwrap_or(s)
        .trim_start()
        .split_once('.')?;
    (digits(n) && text.starts_with(char::is_whitespace) && !text.trim().is_empty())
        .then(|| n.parse().ok())
        .flatten()
}
fn stop(s: &str) -> bool {
    let lower = s.to_ascii_lowercase();
    matches!(
        lower.strip_suffix('.').unwrap_or(&lower),
        "stop and wait for the limit to reset" | "stop and wait for limit to reset"
    )
}
fn footer(s: &str) -> bool {
    s.split_once('·').is_some_and(|(a, b)| {
        a.trim().eq_ignore_ascii_case("Enter to confirm")
            && b.trim().eq_ignore_ascii_case("Esc to cancel")
    })
}
/// Compare the two displayed names using the selection id, including the context suffix.
fn selection(s: &str) -> Option<String> {
    let s = s.trim().to_ascii_lowercase();
    let name = s.strip_suffix(" (default)").unwrap_or(&s).trim_end();
    let window = ["(1m context)", "(1m context window)", "[1m]"]
        .iter()
        .find_map(|suffix| name.strip_suffix(suffix));
    let name = window.unwrap_or(name).trim_end();
    let display = name.strip_prefix("claude ").unwrap_or(name);
    let mut id = name.to_owned();
    if name == "opus in plan mode, else sonnet" {
        id = "opusplan".into()
    }
    if let Some((family, v)) = display.split_once(' ') {
        if matches!(family, "opus" | "sonnet" | "haiku" | "fable") && v.split('.').all(digits) {
            id = format!("claude-{family}-{}", v.replace('.', "-"))
        }
    }
    if !id.starts_with(|c: char| c.is_ascii_alphanumeric())
        || !id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._:-".contains(&c))
    {
        return None;
    }
    if window.is_some() {
        id += "[1m]"
    }
    Some(id)
}

pub fn model_screen(s: &Snap, busy: bool) -> Screen {
    let mut out = Screen {
        kind: "blocked",
        id: s.id.clone(),
        text: s.text.clone(),
        ..Default::default()
    };
    if s.synchronized {
        out.kind = "synchronized";
        out.description = SYNC.into();
        return out;
    }
    if s.in_mode || !claude(&s.cmd) {
        out.description = "主對話沒有停在 Claude Code 輸入畫面".into();
        return out;
    }
    let first = s.input.first().map(|l| l.trim_start()).unwrap_or("");
    let has_box = prompt(first)
        && !s
            .below
            .iter()
            .any(|l| l.trim_start().starts_with("▔▔▔▔▔▔▔▔"));
    let mut heading = None;
    if !has_box {
        let lines = s.visible.trim_end().split('\n').collect::<Vec<_>>();
        let border = lines.iter().rposition(|l| {
            l.trim_start()
                .chars()
                .take_while(|c| "─━▔".contains(*c))
                .count()
                >= 8
        });
        let dialog = lines[border.map_or(0, |i| i + 1)..]
            .iter()
            .copied()
            .filter(|l| !l.trim().is_empty())
            .collect::<Vec<_>>();
        if border.is_some() {
            heading = dialog.first().map(|s| s.trim())
        }
        let foot = dialog.last().is_some_and(|s| footer(s));
        let opts = &s.options;
        if heading.is_some_and(|h| h.eq_ignore_ascii_case("What do you want to do?"))
            && foot
            && dialog.len() >= 4
            && dialog[1..dialog.len() - 1]
                .iter()
                .enumerate()
                .all(|(i, l)| option_number(l) == Some(i + 1))
            && opts.len() == dialog.len() - 2
            && opts.iter().filter(|o| o.cursor).count() == 1
        {
            if let Some(i) = opts.iter().position(|o| stop(&o.text)) {
                out.kind = "limit";
                out.description = "用量上限選單".into();
                out.choice = Some(i);
                out.options = opts.clone();
                return out;
            }
        }
        let question = &dialog[..s.first.min(dialog.len())];
        let raw = question.join("\n");
        let q = flat(&raw);
        let lower = q.to_ascii_lowercase();
        let start = "this conversation is cached for the current model. switching to ";
        let end = " means the full history gets re-read";
        let cached = lower.find(start).and_then(|i| {
            let rest = &q[i + start.len()..];
            rest.to_ascii_lowercase()
                .find(end)
                .filter(|n| *n > 0)
                .map(|j| &rest[..j])
        });
        let begins = |x: &str| {
            lower
                .strip_prefix(x)
                .is_some_and(|v| v.is_empty() || v.starts_with(' '))
        };
        let effort = begins("change effort level?");
        let recognized = effort
            || begins("switch model?")
            || (lower.starts_with("this conversation is cached for the current model.")
                && cached.is_some());
        if recognized
            && opts.len() == 2
            && opts[0].n == Some(1)
            && opts[1].n == Some(2)
            && opts[1]
                .text
                .to_ascii_lowercase()
                .strip_prefix("no,")
                .is_some_and(|s| s.trim_start() == "go back")
        {
            let yes = &opts[0].text;
            let named = yes
                .get(..15)
                .filter(|p| p.eq_ignore_ascii_case("Yes, switch to "))
                .map(|_| &yes[15..])
                .filter(|n| !n.is_empty());
            let label = named.or_else(|| cached.filter(|_| yes.eq_ignore_ascii_case("Yes")));
            let joined = raw.to_ascii_lowercase();
            let wrapped = joined
                .split_once("switching to")
                .and_then(|(_, r)| r.split_once(end.trim_start()))
                .is_some_and(|(name, _)| name.trim().contains('\n'));
            let complete = dialog.len() == s.first + 2 + usize::from(foot)
                && dialog[s.first..s.first + 2]
                    .iter()
                    .all(|l| option_number(l).is_some())
                && !wrapped
                && (s.width == 0 || s.first_width < s.width)
                && cached
                    .zip(named)
                    .is_none_or(|(a, b)| selection(a) == selection(b));
            out.target = label
                .filter(|s| complete && !s.contains('…') && !s.contains(".."))
                .map(str::to_owned);
            out.setting = Some(if effort { "effort" } else { "model" });
            out.kind = "confirm";
            out.description = format!(
                "{}{}）",
                if effort {
                    "effort 確認框（"
                } else {
                    "換模型確認框（"
                },
                out.target.as_deref().unwrap_or("目標不明")
            );
            out.options = opts.clone();
            out.choice = Some(0);
            return out;
        }
    }
    if s.menu_open {
        out.description = [
            heading.unwrap_or(""),
            s.question.split('\n').next().unwrap_or(""),
            &s.first_option,
            "其他選單",
        ]
        .into_iter()
        .find(|s| !s.is_empty())
        .unwrap()
        .into();
        return out;
    }
    let row = s.above.last().map(|l| l.trim()).unwrap_or("");
    let toast = row
        .strip_prefix('⎿')
        .filter(|v| v.starts_with(char::is_whitespace))
        .map(str::trim_start)
        .unwrap_or(row);
    out.model_toast = toast.starts_with("Set model to ").then(|| toast.to_owned());
    if s.typed == Some(true) {
        out.description = "輸入框已有文字".into();
        out.draft = first.strip_prefix('❯').map(|s| s.trim().into());
        return out;
    }
    out.effort_toast = toast
        .starts_with("Set effort level to ")
        .then(|| toast.to_owned());
    let writable = has_box && s.typed == Some(false);
    let editing = s.input.iter().chain(&s.below).any(|l| {
        l.to_ascii_lowercase()
            .contains("press up to edit queued messages")
    });
    if busy || s.busy || editing {
        let labels = s
            .above
            .iter()
            .enumerate()
            .filter(|(_, l)| {
                flat(l)
                    .to_ascii_lowercase()
                    .replace(" ·", "·")
                    .replace("· ", "·")
                    == "⎿ queued·ctrl+x ctrl+s to send now"
            })
            .map(|(i, _)| i)
            .collect::<Vec<_>>();
        let mut queued = None;
        if let [i] = labels.as_slice() {
            if editing && *i > 0 && (*i < 2 || !prompt(&s.above[i - 2])) {
                queued = s.above[i - 1]
                    .strip_prefix('❯')
                    .filter(|v| v.starts_with(char::is_whitespace) && !v.trim().is_empty())
                    .map(|v| v.trim().to_owned());
            }
        }
        out.kind = "busy";
        out.writable = writable && !editing;
        out.typable = writable;
        out.description = if editing {
            queued
                .as_ref()
                .map(|q| format!("{q} 已排隊"))
                .unwrap_or_else(|| "輸入佇列有其他訊息".into())
        } else {
            out.model_toast
                .clone()
                .unwrap_or_else(|| "回合進行中".into())
        };
        if writable {
            out.queued = queued
        }
    } else if writable {
        out.kind = "idle";
        out.description = "空白輸入框".into()
    } else {
        out.description = "無法辨識的畫面".into();
        out.model_toast = None;
        out.effort_toast = None
    }
    out
}

pub trait BoundIo: Clock {
    fn main(&self) -> Option<Main> {
        None
    }
    fn parent(&self, _: i64) -> Option<i64> {
        None
    }
    fn capture<'a>(&'a self, _: &'a str) -> Work<'a, Option<Snap>> {
        Box::pin(async { None })
    }
    fn tmux<'a>(&'a self, argv: Vec<String>) -> Work<'a, Result<String>> {
        Box::pin(async move {
            let args = argv.iter().map(String::as_str).collect::<Vec<_>>();
            let (code, out, err) = crate::commands::exec(&args, Duration::from_secs(3)).await;
            if code == 0 {
                Ok(out)
            } else {
                Err(err)
            }
        })
    }
}
#[derive(Clone)]
struct Pin {
    main: i64,
    sid: String,
    id: String,
    pid: i64,
}
type Flight = futures_util::future::Shared<Work<'static, Result<&'static str>>>;
#[derive(Default)]
struct Binding {
    pin: Option<Pin>,
    stopped: Option<String>,
    closing: Option<(String, Flight)>,
}
pub struct Control {
    pub session: String,
    pub socket: Option<String>,
    pub io: Arc<dyn BoundIo>,
    binding: Mutex<Binding>,
}
impl Control {
    pub fn new(session: String, socket: Option<String>, io: Arc<dyn BoundIo>) -> Arc<Self> {
        Arc::new(Self {
            session,
            socket,
            io,
            binding: Mutex::default(),
        })
    }
    fn args(&self, args: &[&str]) -> Vec<String> {
        let mut out = vec!["tmux".into()];
        if let Some(socket) = &self.socket {
            out.extend(["-S".into(), socket.clone()])
        }
        out.extend(args.iter().map(|s| s.to_string()));
        out
    }
    pub async fn send(&self, id: &str, keys: &[&str]) -> Result<()> {
        let quoted = std::iter::once(id)
            .chain(keys.iter().copied())
            .map(|arg| format!("'{}'", arg.replace('\'', "'\\''")))
            .collect::<Vec<_>>()
            .join(" ");
        let reply = self
            .io
            .tmux(self.args(&[
                "if-shell",
                "-F",
                "-t",
                id,
                "#{==:#{synchronize-panes},0}",
                &format!("send-keys -t {quoted}"),
                "display-message -p synchronize-panes",
            ]))
            .await?;
        if reply.trim() == "synchronize-panes" {
            return Err(SYNC.into());
        }
        Ok(())
    }
    async fn pin(&self, m: &Main) -> Option<Pin> {
        if self.session.is_empty() {
            return None;
        }
        {
            let mut b = self.binding.lock().unwrap();
            if let Some(pin) = b.pin.as_ref().filter(|p| {
                p.sid == m.sid && p.main == m.pid && m.pane.as_ref().is_none_or(|id| id == &p.id)
            }) {
                return Some(pin.clone());
            }
            b.pin = None;
        }
        let listing = self
            .io
            .tmux(self.args(&[
                "-u",
                "list-panes",
                "-s",
                "-t",
                &format!("={}:", self.session),
                "-F",
                "#{session_name}\t#{pane_id}\t#{pane_pid}",
            ]))
            .await
            .ok()?;
        let mut panes = HashMap::new();
        for l in listing.trim_end().split('\n') {
            let mut fields = l.split('\t');
            if let (Some(name), Some(id), Some(pid)) = (fields.next(), fields.next(), fields.next())
            {
                if name == self.session
                    && pane_id(id)
                    && digits(pid)
                    && m.pane.as_ref().is_none_or(|v| v == id)
                {
                    if let Ok(pid) = pid.parse::<i64>() {
                        panes.insert(pid, id);
                    }
                }
            }
        }
        if panes.is_empty() {
            return None;
        }
        let mut pid = m.pid;
        for _ in 0..24 {
            if pid <= 1 {
                return None;
            }
            if let Some(id) = panes.get(&pid) {
                let pin = Pin {
                    main: m.pid,
                    sid: m.sid.clone(),
                    id: id.to_string(),
                    pid,
                };
                self.binding.lock().unwrap().pin = Some(pin.clone());
                return Some(pin);
            }
            pid = self.io.parent(pid)?;
        }
        None
    }
    pub async fn pane(&self, m: &Main) -> Option<Screen> {
        let pin = self.pin(m).await?;
        let snap = self.io.capture(&pin.id).await;
        let Some(s) =
            snap.filter(|s| s.id == pin.id && s.pid == pin.pid && s.session == self.session)
        else {
            self.binding.lock().unwrap().pin = None;
            return None;
        };
        let now = self.io.main()?;
        if now.pid != m.pid
            || now.sid != m.sid
            || now.transcript != m.transcript
            || s.id.is_empty()
            || !claude(&s.cmd)
        {
            return None;
        }
        let screen = model_screen(&s, now.busy);
        let mut b = self.binding.lock().unwrap();
        if screen.kind != "limit" && b.stopped.as_deref() == Some(&s.id) {
            b.stopped = None
        }
        Some(screen)
    }
    async fn choose(&self, m: &Main, id: &str) -> Result<bool> {
        let allowed = |s: &Screen| s.id == id && s.kind == "limit";
        let Some(mut p) = self.pane(m).await.filter(allowed) else {
            return Ok(false);
        };
        let cursor = |p: &Screen| p.options.iter().position(|o| o.cursor);
        let Some(from) = cursor(&p) else {
            return Ok(false);
        };
        let distance = p.choice.unwrap() as isize - from as isize;
        for n in 1..=distance.unsigned_abs() {
            self.send(id, &[if distance < 0 { "Up" } else { "Down" }])
                .await?;
            self.io.sleep(100).await;
            let Some(next) = self.pane(m).await.filter(allowed) else {
                return Ok(false);
            };
            p = next;
            if cursor(&p) != Some((from as isize + n as isize * distance.signum()) as usize) {
                return Ok(false);
            }
        }
        if !p.options[p.choice.unwrap()].cursor {
            return Ok(false);
        }
        self.send(id, &["Enter"]).await?;
        Ok(true)
    }
    async fn close(&self, m: &Main, id: &str) -> Result<&'static str> {
        if self.choose(m, id).await? {
            self.binding.lock().unwrap().stopped = Some(id.into())
        }
        for _ in 0..6 {
            self.io.sleep(400).await;
            if let Some(p) = self.pane(m).await {
                if p.kind == "synchronized" {
                    return Ok("synchronized");
                }
                if p.kind != "limit" {
                    return Ok("ok");
                }
            }
        }
        Ok("stuck")
    }
    pub async fn dismiss(self: &Arc<Self>) -> Result<&'static str> {
        let Some(m) = self.io.main() else {
            return Ok("unbound");
        };
        let Some(p) = self.pane(&m).await else {
            return Ok("unbound");
        };
        match p.kind {
            "synchronized" => return Ok("synchronized"),
            "idle" | "busy" => return Ok("gone"),
            "limit" => {}
            _ => return Ok("stuck"),
        }
        let flight = {
            let mut b = self.binding.lock().unwrap();
            if let Some((_, work)) = b.closing.as_ref().filter(|(id, _)| id == &p.id) {
                work.clone()
            } else if b.stopped.as_deref() == Some(&p.id) {
                return Ok("stuck");
            } else {
                let me = self.clone();
                let id = p.id.clone();
                let f: Work<'static, Result<&'static str>> = Box::pin(async move {
                    let out = me.close(&m, &id).await;
                    let mut b = me.binding.lock().unwrap();
                    if b.closing.as_ref().is_some_and(|(pane, _)| pane == &id) {
                        b.closing = None
                    }
                    out
                });
                let work = f.shared();
                b.closing = Some((p.id, work.clone()));
                tokio::spawn(work.clone());
                work
            }
        };
        match flight.await {
            Err(e) if e == SYNC => Ok("synchronized"),
            out => out,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
    struct Fake {
        mode: &'static str,
        sends: Mutex<Vec<String>>,
        polls: AtomicUsize,
    }
    impl Clock for Fake {
        fn sleep(&self, n: u64) -> Work<'_, ()> {
            if n == 400 {
                self.polls.fetch_add(1, Relaxed);
            }
            Box::pin(tokio::task::yield_now())
        }
    }
    impl BoundIo for Fake {
        fn main(&self) -> Option<Main> {
            Some(Main {
                pid: 412,
                sid: "s".into(),
                pane: Some("%7".into()),
                ..Default::default()
            })
        }
        fn parent(&self, p: i64) -> Option<i64> {
            (p == 412).then_some(400)
        }
        fn capture<'a>(&'a self, _: &'a str) -> Work<'a, Option<Snap>> {
            Box::pin(async {
                let keys = self.sends.lock().unwrap().len();
                let cursor = usize::from(keys > 0 && self.mode != "frozen");
                let mut s=Snap{session:"t".into(),id:"%7".into(),pid:if self.mode=="reused"{401}else{400},cmd:"claude".into(),
                    visible:"────────\nWhat do you want to do?\n❯ 1. Upgrade\n2. Stop and wait for the limit to reset.\nEnter to confirm · Esc to cancel".into(),
                    options:["Upgrade","Stop and wait for the limit to reset."].into_iter().enumerate().map(|(i,l)|OptionRow{n:Some(i+1),cursor:i==cursor,text:l.into()}).collect(),first:1,..Default::default()};
                if self.mode == "help" {
                    s.visible += "\n────────\nHelp"
                }
                if keys >= 2 {
                    s.input = vec!["❯ ".into()];
                    s.typed = Some(false);
                }
                Some(s)
            })
        }
        fn tmux<'a>(&'a self, args: Vec<String>) -> Work<'a, Result<String>> {
            Box::pin(async move {
                if args[1] == "-u" {
                    return Ok("tx\t%9\t412\nt\t%7\t400".into());
                }
                assert_eq!(args[5], "#{==:#{synchronize-panes},0}");
                if self.mode == "sync" {
                    return Ok("synchronize-panes\n".into());
                }
                self.sends.lock().unwrap().push(args[6].clone());
                Ok(String::new())
            })
        }
    }
    fn pair(mode: &'static str) -> (Arc<Control>, Arc<Fake>) {
        let f = Arc::new(Fake {
            mode,
            sends: Mutex::default(),
            polls: 0.into(),
        });
        (Control::new("t".into(), None, f.clone()), f)
    }
    #[tokio::test]
    async fn pin_guard_cursor_and_shared_close() {
        for (mode, result, n) in [
            ("reused", "unbound", 0),
            ("sync", "synchronized", 0),
            ("frozen", "stuck", 1),
            ("help", "stuck", 0),
        ] {
            let (c, f) = pair(mode);
            assert_eq!(c.dismiss().await.unwrap(), result);
            assert_eq!(f.sends.lock().unwrap().len(), n);
            if mode == "frozen" {
                assert_eq!(f.polls.load(Relaxed), 6)
            }
        }
        let (c, f) = pair("ok");
        let (a, b) = tokio::join!(c.dismiss(), c.dismiss());
        assert_eq!((a.unwrap(), b.unwrap()), ("ok", "ok"));
        assert_eq!(
            *f.sends.lock().unwrap(),
            ["send-keys -t '%7' 'Down'", "send-keys -t '%7' 'Enter'"]
        );
    }
    #[test]
    fn matching_transcript_and_confirm() {
        let g = json!({"pid":412,"state":"in_turn"});
        let entry = |_: Option<&str>, _: Option<Main>| {
            Ok(Some(json!({"sessionId":"s","pid":412,"tmux":"t:%7"})))
        };
        let f = |path: &str| {
            registered(
                Path::new("/d"),
                Some(&g),
                Some("s"),
                Some(path.into()),
                entry,
            )
        };
        assert!(f("/d/x.jsonl").is_err());
        let m = f("/d/s.jsonl").unwrap().unwrap();
        assert!(m.busy);
        assert_eq!(m.pane.as_deref(), Some("%7"));
        let mut s = Snap {
            cmd: "claude".into(),
            visible: "────────\nSwitch model?\n1. Yes, switch to Opus 4.6\n2. No, go back".into(),
            first: 1,
            options: vec![
                OptionRow {
                    n: Some(1),
                    cursor: true,
                    text: "Yes, switch to Opus 4.6".into(),
                },
                OptionRow {
                    n: Some(2),
                    cursor: false,
                    text: "No, go back".into(),
                },
            ],
            ..Default::default()
        };
        assert_eq!(model_screen(&s, false).target.as_deref(), Some("Opus 4.6"));
        s.width = 25;
        s.first_width = 25;
        assert!(model_screen(&s, false).target.is_none());
        s.synchronized = true;
        s.in_mode = true;
        assert_eq!(model_screen(&s, false).kind, "synchronized");
    }
}
