//! Per-command callbacks. The claim, Action and clear handlers live with c1/c2.
use super::{picker::Button, scope::EffortSnapshot, *};
use tokio::sync::oneshot;

pub trait Wait: Send + Sync {
    /// Called by the Action handler after its sender check.
    fn press(&self) -> bool {
        false
    }
    fn requested(&self) -> bool;
    fn abort(&self);
}
struct NoWait;
impl Wait for NoWait {
    fn requested(&self) -> bool {
        false
    }
    fn abort(&self) {}
}
#[derive(Clone)]
pub struct Reply {
    pub text: String,
    pub keyboard: Vec<Vec<Button>>,
    pub wait: Option<Arc<dyn Wait>>,
}
impl Reply {
    fn new(text: String, wait: Option<Arc<dyn Wait>>) -> Self {
        let keyboard = if wait.is_some() {
            vec![vec![Button {
                text: "⚡ 立即執行".into(),
                callback_data: "control-now".into(),
            }]]
        } else {
            vec![]
        };
        Self { text, keyboard, wait }
    }
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    WaitButtonUnavailable,
    Delivery(String),
    Other(String),
}
impl Error {
    pub fn reason(&self) -> &str {
        match self {
            Self::WaitButtonUnavailable => "無法送出「⚡ 立即執行」按鈕",
            Self::Delivery(s) | Self::Other(s) => s,
        }
    }
}
impl From<String> for Error {
    fn from(s: String) -> Self {
        Self::Other(s)
    }
}
impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Self::Other(e.to_string())
    }
}

pub type Cancel = Box<dyn FnOnce() + Send>;
pub trait Hooks: Send + Sync {
    fn reply(&self, reply: Reply) -> BoxFuture<'_, Result<(), Error>>;
    fn wait(&self) -> Arc<dyn Wait> {
        Arc::new(NoWait)
    }
    fn switch_result(&self, _proof: oneshot::Receiver<bool>) {}
    fn member(&self) -> bool {
        false
    }
    fn current(&self, _pid: u32, _sid: &str) -> bool {
        false
    }
    fn applied(&self) {}
    fn before_clear(&self, _pid: u32, _sid: &str) -> Option<Cancel> {
        None
    }
    /// When this command has a source, mark its deliberate end with signalOnly=true.
    fn mark_clear(&self) {}
    fn after_clear<'a>(&'a self, _text: &'a str) -> BoxFuture<'a, Result<bool, String>> {
        Box::pin(async { Ok(false) })
    }
    /// A13. The adapter holds the agent's Ctl and this request's optional source.
    fn restart(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Err("未設定主對話 tmux session".into()) })
    }
}

pub(super) struct Job {
    pub hooks: Arc<dyn Hooks>,
    pub delivered: Option<oneshot::Sender<Result<(), Error>>>,
    pub proof: Option<oneshot::Sender<bool>>,
    pub cancel: Option<Cancel>,
    pub effort: Option<EffortSnapshot>,
}
impl Job {
    pub fn new(hooks: Arc<dyn Hooks>) -> Self {
        Self {
            hooks,
            delivered: None,
            proof: None,
            cancel: None,
            effort: None,
        }
    }
    pub fn bound(&mut self, cmd: &str) {
        if (cmd.starts_with("/model ") || cmd.starts_with("/effort ")) && self.proof.is_none() {
            let (tx, rx) = oneshot::channel();
            self.proof = Some(tx);
            self.hooks.switch_result(rx);
        }
    }
    pub async fn notice(&mut self, text: String, wait: Option<Arc<dyn Wait>>) -> Result<(), Error> {
        self.hooks.reply(Reply::new(text, wait)).await.map_err(|e| match e {
            Error::Other(s) => Error::Delivery(s),
            e => e,
        })?;
        if !self.hooks.member() {
            if let Some(tx) = self.delivered.take() {
                let _ = tx.send(Ok(()));
            }
        }
        Ok(())
    }
    pub async fn before(&mut self, cmd: &str, m: &Main, will_type: bool, ctl: &Controller) -> Result<(), Error> {
        let member = self.hooks.member();
        if member && !self.hooks.current(m.pid, &m.sid) {
            return Err(Error::Other("主線或回合已變動".into()));
        }
        if cmd == "/clear" {
            if will_type || !member {
                self.cancel = self.hooks.before_clear(m.pid, &m.sid);
            }
            self.hooks.mark_clear();
        }
        if cmd.starts_with("/effort ") && ctl.settings.session_scope && self.effort.is_none() {
            let path = ctl.settings.home_settings();
            self.effort = tokio::task::spawn_blocking(move || EffortSnapshot::read(&path))
                .await
                .ok()
                .flatten();
        }
        Ok(())
    }
}

// A49. A controller belongs to one agent and fixed tmux. The tail is only
// released after the last reply, even if the caller already accepted a notice.
pub(super) struct Tail {
    id: Arc<()>,
    done: oneshot::Receiver<()>,
}
struct Slot {
    owner: Arc<Controller>,
    id: Arc<()>,
    _done: oneshot::Sender<()>,
}
impl Drop for Slot {
    fn drop(&mut self) {
        let mut tail = self.owner.tail.lock().unwrap();
        if tail.as_ref().is_some_and(|t| Arc::ptr_eq(&self.id, &t.id)) {
            *tail = None;
        }
        // Dropping the sender also wakes a successor if the task unwound.
    }
}
impl Controller {
    /// Shared TUI commands from A4. The caller retains claim ownership (A5)
    /// and installs its verification receiver synchronously in switch_result.
    pub async fn run(self: &Arc<Self>, command: String, hooks: Arc<dyn Hooks>) -> Result<(), Error> {
        // A38 accepts alphabetic CLI extensions as well as the five picker choices.
        if command
            .strip_prefix("/effort ")
            .is_some_and(|v| v.is_empty() || !v.bytes().all(|b| b.is_ascii_alphabetic()))
        {
            return hooks.reply(Reply::new("沒送：effort 等級無效".into(), None)).await;
        }
        let (tx, done) = oneshot::channel();
        let id = Arc::new(());
        let ahead = self.tail.lock().unwrap().replace(Tail { id: id.clone(), done });
        let slot = Slot {
            owner: self.clone(),
            id,
            _done: tx,
        };
        let (reply, delivered) = oneshot::channel();
        let ctl = self.clone();
        tokio::spawn(async move {
            let mut job = Job::new(hooks);
            job.delivered = Some(reply);
            if let Some(ahead) = ahead {
                if !job.hooks.member() {
                    let notice = format!("前一個指令還在做，做完接著做 {command}");
                    let result = job.hooks.reply(Reply::new(notice, None)).await;
                    let failed = result.is_err();
                    let _ = job.delivered.take().unwrap().send(result);
                    if failed {
                        // A refused slot cannot let the following job overtake its predecessor.
                        let _ = ahead.done.await;
                        return;
                    }
                }
                let _ = ahead.done.await;
            }
            let result = job.finish(&ctl, &command).await;
            drop(slot);
            if let Some(tx) = job.delivered.take() {
                let _ = tx.send(result);
            } else if result.is_err() {
                tracing::warn!("control result: reply failed");
            }
        });
        delivered.await.map_err(|_| Error::Other("control task ended".into()))?
    }
}
impl Job {
    fn cancel_clear(&mut self) {
        if let Some(cancel) = self.cancel.take() {
            cancel();
        }
    }
    fn resolve(&mut self, verified: bool) {
        if let Some(tx) = self.proof.take() {
            let _ = tx.send(verified);
        }
    }
    pub(super) async fn finish(&mut self, ctl: &Controller, cmd: &str) -> Result<(), Error> {
        let mut text = match ctl.command(cmd, self).await {
            Ok(text) => text,
            Err(e) => {
                self.cancel_clear();
                self.resolve(false);
                return Err(e);
            }
        };
        let success = text.starts_with('✅');
        self.resolve(success);
        if !success {
            self.cancel_clear();
        } else if self.hooks.member() {
            self.hooks.applied();
        }
        if let Some(snap) = self.effort.take() {
            let services = ctl.services.clone();
            let path = ctl.settings.home_settings();
            let restore = tokio::task::spawn_blocking(move || snap.restore(&path, &*services))
                .await
                .unwrap_or_else(|_| Err("unknown".into()));
            text.push_str(&scope::effort_note(
                restore,
                success,
                cmd.strip_prefix("/effort ").unwrap_or(""),
            ));
        }
        if cmd == "/clear" && success && self.hooks.after_clear(&text).await.unwrap_or(false) {
            return Ok(());
        }
        self.hooks.reply(Reply::new(text, None)).await
    }
}
