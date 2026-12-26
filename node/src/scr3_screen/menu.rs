//! A66. Startup picker describes the menu. Only bound model control chooses it.
use super::*;
use std::{fs, io::Write, os::unix::fs::OpenOptionsExt, path::Path};
fn owner_file(home: &Path, session: &str) -> PathBuf {
    let name = session.replace(
        |c: char| !c.is_ascii_alphanumeric() && !"._-".contains(c),
        "_",
    );
    home.join(".claude/lanes/menu-owner")
        .join(format!("{name}.json"))
}
fn read(p: &Path) -> Option<Value> {
    serde_json::from_slice(&fs::read(p).ok()?).ok()
}
pub fn owner(home: &Path, session: &str) -> Option<String> {
    let path = owner_file(home, session);
    let data = read(&path)?;
    let pid = i32::try_from(data["pid"].as_i64()?).ok()?;
    let age = fs::metadata(&path)
        .ok()?
        .modified()
        .ok()?
        .elapsed()
        .unwrap_or_default();
    if pid <= 0 || age > Duration::from_secs(120) || unsafe { libc::kill(pid, 0) } != 0 {
        return None;
    }
    Some(data["owner"].as_str().unwrap_or("lanes-wall").into())
}
pub struct Publisher {
    path: PathBuf,
    agent: String,
    tmux: String,
}
impl Publisher {
    pub fn start(home: &Path, agent: &str, tmux: &str, has_picker: bool) -> Option<Arc<Self>> {
        if !has_picker || tmux.is_empty() {
            return None;
        }
        let me = Arc::new(Self {
            path: owner_file(home, tmux),
            agent: agent.into(),
            tmux: tmux.into(),
        });
        me.publish();
        let weak = Arc::downgrade(&me);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(30)).await;
                let Some(p) = weak.upgrade() else { break };
                p.publish()
            }
        });
        Some(me)
    }
    fn publish(&self) {
        if let Err(e) = self.write() {
            tracing::warn!("lanes: menu owner file {}: {e}", self.path.display())
        }
    }
    fn write(&self) -> std::io::Result<()> {
        let pid = std::process::id();
        fs::create_dir_all(self.path.parent().unwrap())?;
        let tmp = self.path.with_extension(format!("json.{pid}.tmp"));
        let mut file = fs::OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .mode(0o644)
            .open(&tmp)?;
        let record = json!({"owner":"lanes-wall","menus":["usage-limit"],"agent":self.agent,"tmux":self.tmux,"pid":pid,"at":iso(now_ms())});
        file.write_all(&serde_json::to_vec_pretty(&record)?)?;
        fs::rename(tmp, &self.path)
    }
}
impl Drop for Publisher {
    fn drop(&mut self) {
        if read(&self.path).is_some_and(|r| r["pid"] == std::process::id()) {
            let _ = fs::remove_file(&self.path);
        }
    }
}
fn any(s: &str, parts: &[&str]) -> bool {
    parts.iter().any(|x| s.contains(x))
}
pub fn pick(options: &[String]) -> Option<usize> {
    options.iter().position(|s| {
        let s = s.to_ascii_lowercase();
        let words = s.split(|c: char| !c.is_ascii_alphanumeric() && c != '_');
        let wait = any(&s, &["stop and wait", "wait here", "wait for"])
            || words.clone().next() == Some("wait");
        wait && !words
            .into_iter()
            .any(|w| matches!(w, "buy" | "pay" | "plan" | "model" | "continue"))
            && !any(
                &s,
                &[
                    "upgrade",
                    "extra usage",
                    "switch",
                    "request more",
                    "add funds",
                    "purchase",
                    "billing",
                    "payment",
                    "credit",
                    "$",
                    "€",
                    "£",
                    "¥",
                    "opus",
                    "sonnet",
                    "haiku",
                    "fable",
                    "don’t continue",
                    "don't continue",
                    "dont continue",
                    "do not continue",
                    "never",
                    "exit",
                    "quit",
                    "trust",
                    "delete",
                    "remove",
                    "continue automatically",
                    "resume automatically",
                    "keep going",
                ],
            )
    })
}

pub trait Picker: Send + Sync {
    fn capture(&self, age: i64) -> Work<'_, Result<String>>;
    fn detect(&self, pane: &str) -> Option<(String, Vec<String>)>;
    fn control(&self) -> Option<&Arc<limit::Control>> {
        None
    }
    fn drive(&self) -> Work<'_, Result<&'static str>> {
        Box::pin(async {
            match self.control() {
                Some(c) => c.dismiss().await,
                None => Ok("stuck"),
            }
        })
    }
    fn rearm(&self);
    fn event(&self, name: &str, data: Value);
    fn ledger(&self, data: Value);
    fn warn(&self, _message: String) {}
}
fn sentence(labels: &str, label: Option<&str>, result: Option<&str>) -> String {
    match (label,result){
        (Some(l),Some("ok"))=>format!("主線停在一個選單（{labels}），已選「{l}」，選單已收起。"),
        (_,Some("synchronized"))=>"這一格開著同步輸入，沒送。選項已再傳給你。".into(),
        (_,Some("unbound"))=>"認不出主對話那一格，沒按。選項已再傳給你。".into(),
        (Some(l),Some("gone"))=>format!("主線停在一個選單（{labels}），要選「{l}」時選單已經不在了（可能別處已經選掉），沒有動作。"),
        (Some(l),_)=>format!("主線停在一個選單（{labels}），選了「{l}」但選單還在，選項已再傳給你，請點一個。"),
        _=>format!("主線停在一個選單（{labels}），我挑不出一個安全的選項（不碰要付費或換方案的），選項已再傳給你，請點一個。"),
    }
}
pub async fn inspect(picker: Option<&dyn Picker>, drive: bool) -> Option<(String, bool)> {
    let p = picker?;
    let why = if drive { "main-probe" } else { "main-stuck" };
    let pane = match p.capture(250).await {
        Ok(pane) => pane,
        Err(e) => {
            p.warn(format!("lanes: main pane not readable ({why}): {e}"));
            return None;
        }
    };
    let (key, options) = p.detect(&pane)?;
    let labels = options
        .iter()
        .enumerate()
        .map(|(i, l)| format!("{}. {l}", i + 1))
        .collect::<Vec<_>>();
    p.warn(format!(
        "lanes: the main is parked on a menu '{key}' ({why}): {}",
        labels.join(" | ")
    ));
    let idx = if drive && any(&pane.to_ascii_lowercase(), &["limit", "usage", "reset"]) {
        pick(&options)
    } else {
        None
    };
    let chose = idx.map(|i| json!({"idx":i,"label":options[i]}));
    let result = if idx.is_some() {
        Some(p.drive().await.unwrap_or_else(|e| {
            p.warn(format!("lanes: driving the main's menu failed: {e}"));
            "error"
        }))
    } else {
        None
    };
    let handled = idx.is_some() && matches!(result, Some("ok" | "gone"));
    if !handled {
        p.rearm()
    }
    p.event("lane.main_menu",json!({"why":why,"key":key,"options":options,"chose":chose,"result":result,"resurfaced":!handled}));
    let labels = labels.join("｜");
    if !drive {
        return Some((format!("它停在一個選單：{labels}；選項已再傳給你。"), true));
    }
    let text = sentence(&labels, idx.map(|i| options[i].as_str()), result);
    if handled {
        p.ledger(json!({"lane":"router","kind":"notify","text":format!("[ledger] {text}"),"refs":{"tier":"ledger","tier_rule":"main-menu+handled"}}))
    }
    Some((text, !handled))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
    struct Fake(&'static str, AtomicBool);
    impl Picker for Fake {
        fn capture(&self, age: i64) -> Work<'_, Result<String>> {
            assert_eq!(age, 250);
            Box::pin(async { Ok("LIMIT".into()) })
        }
        fn detect(&self, _: &str) -> Option<(String, Vec<String>)> {
            Some(("test".into(), vec!["Wait here".into()]))
        }
        fn drive(&self) -> Work<'_, Result<&'static str>> {
            Box::pin(async { Ok(self.0) })
        }
        fn rearm(&self) {
            self.1.store(true, Relaxed)
        }
        fn event(&self, _: &str, v: Value) {
            assert_eq!(v["resurfaced"], self.1.load(Relaxed))
        }
        fn ledger(&self, v: Value) {
            assert_eq!(v["refs"]["tier_rule"], "main-menu+handled")
        }
    }
    #[tokio::test]
    async fn passive_only_and_resurface() {
        let mut labels = [
            "Wait and continue automatically",
            "Wait for upgrade",
            "Wait for credits",
            "Wait, switch model",
            "Stop and wait for the limit to reset",
        ]
        .map(String::from);
        assert_eq!(pick(&labels), Some(4));
        labels[4] = "Wait and pay".into();
        assert_eq!(pick(&labels), None);
        for mode in ["ok", "gone", "stuck", "unbound", "synchronized", "error"] {
            let p = Fake(mode, false.into());
            let (_, ask) = inspect(Some(&p), true).await.unwrap();
            assert_eq!(ask, !matches!(mode, "ok" | "gone"));
            assert_eq!(p.1.load(Relaxed), ask);
        }
    }
    #[tokio::test]
    async fn live_owner_and_drop() {
        let h = super::super::tests::Home::new();
        let p = Publisher::start(&h.0, "a", "main.1", true).unwrap();
        assert_eq!(owner(&h.0, "main.1").as_deref(), Some("lanes-wall"));
        assert_eq!(read(&p.path).unwrap()["menus"], json!(["usage-limit"]));
        drop(p);
        assert_eq!(owner(&h.0, "main.1"), None);
        let p = Publisher::start(&h.0, "a", "t:2", true).unwrap();
        let path = p.path.clone();
        fs::write(&path, "{\"pid\":-1}").unwrap();
        drop(p);
        assert!(path.exists())
    }
}
