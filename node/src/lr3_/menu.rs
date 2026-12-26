//! A57. Publish the menu owner, detect the picker and dismiss only the
//! connector's exact passive wait choice under repeated identity checks.
use super::*;
use std::{
    collections::HashMap,
    fs,
    io::Write,
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use tokio::sync::OnceCell;

pub fn path(home: &Path, tmux: &str) -> PathBuf {
    let name = tmux
        .encode_utf16()
        .map(|c| {
            if c < 128 && ((c as u8).is_ascii_alphanumeric() || b"._-".contains(&(c as u8))) {
                c as u8 as char
            } else {
                '_'
            }
        })
        .collect::<String>();
    home.join(".claude/lanes/menu-owner")
        .join(format!("{name}.json"))
}
fn read(file: &Path) -> Option<V> {
    serde_json::from_slice(&fs::read(file).ok()?).ok()
}
pub fn owner(home: &Path, tmux: &str, now: i64, alive: impl FnOnce(i64) -> bool) -> Option<String> {
    let file = path(home, tmux);
    let obj = read(&file)?;
    let pid = n(&obj["pid"]);
    let modified = fs::metadata(file)
        .ok()?
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis() as i64;
    if pid <= 0 || now - modified > 120_000 || !alive(pid) {
        return None;
    }
    Some(alt(&obj["owner"], "lanes-wall"))
}
pub struct Owner {
    file: PathBuf,
    agent: String,
    tmux: String,
}
impl Owner {
    pub fn new(home: &Path, agent: &str, tmux: &str) -> Self {
        Self {
            file: path(home, tmux),
            tmux: tmux.into(),
            agent: agent.into(),
        }
    }
    pub fn write(&self, now: i64) -> std::io::Result<()> {
        let pid = std::process::id();
        let at = crate::onsen::iso(now);
        fs::create_dir_all(self.file.parent().unwrap())?;
        let tmp = self.file.with_extension(format!("json.{pid}.tmp"));
        let mut f = fs::OpenOptions::new()
            .write(true)
            .truncate(true)
            .create(true)
            .mode(0o644)
            .open(&tmp)?;
        write!(f,"{{\n  \"owner\": \"lanes-wall\",\n  \"menus\": [\n    \"usage-limit\"\n  ],\n  \"agent\": {},\n  \"tmux\": {},\n  \"pid\": {pid},\n  \"at\": \"{at}\"\n}}",json!(self.agent),json!(self.tmux))?;
        fs::rename(tmp, &self.file)
    }
    pub async fn publish(self, mut stop: tokio::sync::watch::Receiver<bool>) {
        while !*stop.borrow() {
            if self.write(crate::now_ms()).is_err() {
                tracing::warn!(
                    "lanes: menu owner file {}: write failed",
                    self.file.display()
                )
            }
            tokio::select! {_=stop.changed()=>break,_=tokio::time::sleep(Duration::from_secs(30))=>{}}
        }
    }
}
impl Drop for Owner {
    fn drop(&mut self) {
        if read(&self.file).is_some_and(|r| r["pid"] == std::process::id()) {
            let _ = fs::remove_file(&self.file);
        }
    }
}
pub fn owned(tg_picker: bool, g: &V, options: &[String]) -> bool {
    tg_picker
        && !g.is_null()
        && g["state"] != "gone"
        && (yes(&g["wall_since"]) || g["state"] == "in_turn" && options.iter().any(|x| limit(x)))
}
pub fn daemon_wall(wall: &V, lookup: impl FnOnce(i64) -> Option<V>) -> Option<V> {
    if !yes(wall) {
        return None;
    }
    let u = lookup(parse(s(&wall["since"])).unwrap_or(0))?;
    Some(json!({"walled":u["walled"]==true,"clearedMs":u["clearedMs"],"by":u["by"]}))
}
pub fn next_probe(wall: &V, daemon: Option<&V>) -> Option<i64> {
    if wall["kind"] != "rate_limit" || daemon.is_some_and(|v| v["walled"] == true) {
        return None;
    }
    wall["probe_at"].as_i64()
}
pub fn usage_changed(
    tg: bool,
    wall: &V,
    queue_pump: impl FnOnce(),
    open: impl FnOnce(),
    changed: impl FnOnce(Option<i64>),
) {
    if !tg {
        return;
    }
    queue_pump();
    open();
    changed(if wall["walled"] == false {
        wall["clearedMs"].as_i64()
    } else {
        None
    });
}
const CURSOR: &str = r"^\s*[❯›▶>]\s*(\d+)\.\s+(\S.*?)\s*$";
const RULE: &str = r"^\s*[╭╰│]?[─━═]{10,}";
fn limit(t: &str) -> bool {
    pattern::test("(?i)limit|usage|reset", t)
}
pub fn pick(options: &[String]) -> Option<usize> {
    options.iter().position(|t|pattern::test(r"(?i)stop and wait|wait here|wait for|^wait\b",t)&&
        !pattern::test(r"(?i)continue automatically|resume automatically|keep going|\bcontinue\b",t)&&
        !pattern::test(r"(?i)upgrade|extra usage|switch|request more|add funds|purchase|\bbuy\b|billing|payment|\bpay\b|credit|[$€£¥]|\bplan\b|opus|sonnet|haiku|fable|\bmodel\b|don[’']?t continue|do not continue|never|exit|quit|trust|delete|remove",t))
}
#[derive(Debug)]
pub struct Picker {
    pub key: String,
    pub title: String,
    pub options: Vec<String>,
}
fn options(lines: &[&str]) -> Vec<String> {
    let mut opts = lines
        .iter()
        .filter_map(|l| {
            let m = pattern::caps(r"^\s*[❯>●*]?\s*(\d+)\.\s+(.+?)\s*$", l)?;
            Some((m[1].parse::<usize>().ok()?, m[2].trim().to_string()))
        })
        .collect::<Vec<_>>();
    opts.sort_by_key(|(n, _)| *n);
    let mut out = vec![];
    for (n, label) in opts {
        if n == out.len() + 1 {
            out.push(label)
        } else if n > out.len() + 1 {
            break;
        }
    }
    out
}
pub fn detect(pane: &str) -> Option<Picker> {
    let lines = pane.split('\n').collect::<Vec<_>>();
    if pattern::test(
        r"(?i)This session is .+ old and .+ tokens\.[\s\S]*Resume from summary",
        pane,
    ) {
        let opts = options(&lines);
        if opts.len() < 2 {
            return None;
        }
        let mut title = "🔀 claude 開機停在 session resume 選單".to_string();
        if let Some(m) = pattern::caps(r"(?i)This session is .+ old and .+ tokens\.", pane) {
            title += &format!("\n{}", m[0])
        }
        return Some(Picker {
            key: "resume-large-session".into(),
            title,
            options: opts,
        });
    }
    let tail = lines
        .iter()
        .copied()
        .filter(|l| !l.trim().is_empty())
        .collect::<Vec<_>>();
    let tail = &tail[tail.len().saturating_sub(15)..];
    let cur = tail.iter().rposition(|l| pattern::test(CURSOR, l))?;
    if tail[cur + 1..]
        .iter()
        .any(|l| pattern::test(RULE, l) || pattern::test(r"^\s*[│|]?\s*[>❯]\s*[│|]?\s*$", l))
        || cur > 0 && pattern::test(RULE, tail[cur - 1])
    {
        return None;
    }
    let opts = options(tail);
    let num = pattern::caps(CURSOR, tail[cur])?[1].parse::<usize>().ok()?;
    if opts.len() < 2 || num == 0 || num > opts.len() {
        return None;
    }
    let mut title = "🔀 claude 停在一個選單，請選擇：".to_string();
    if let Some(first) = lines
        .iter()
        .position(|l| pattern::test(r"^\s*[❯>●*]?\s*1\.\s+\S", l))
    {
        for l in lines[..first].iter().rev().take(4) {
            let line = pattern::replace("[│╭╮╰╯─�< >]+", l, |_| " ".into());
            let t = line.trim();
            if units(t) > 3 && !pattern::test(r"^\s*[❯>●*]?\s*\d+\.", l) {
                title += &format!("\n{}", cut(t, 200));
                break;
            }
        }
    }
    let h = opts.join("|").chars().fold(5381u32, |h, c| {
        h.wrapping_mul(33) ^ u32::from(c.encode_utf16(&mut [0; 2])[0])
    });
    Some(Picker {
        key: format!("generic-{}", &format!("{h:08x}")[..6]),
        title,
        options: opts,
    })
}
fn dialog(visible: &str) -> Option<(usize, usize)> {
    let lines = visible.trim_end().split('\n').collect::<Vec<_>>();
    let border = lines
        .iter()
        .rposition(|l| pattern::test(r"^\s*[─━▔]{8,}", l))?;
    let d = lines[border + 1..]
        .iter()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>();
    if d.len() < 4
        || !d[0].eq_ignore_ascii_case("What do you want to do?")
        || !pattern::test(r"(?i)^Enter to confirm\s*·\s*Esc to cancel$", d.last()?)
    {
        return None;
    }
    let (mut cursor, mut choice) = (None, None);
    for (i, l) in d[1..d.len() - 1].iter().enumerate() {
        let m = pattern::caps(r"^([❯›▶>]?)\s*(\d+)\.\s+(\S.*)$", l)?;
        if m[2].parse::<usize>().ok()? != i + 1 {
            return None;
        }
        if !m[1].is_empty() && cursor.replace(i).is_some() {
            return None;
        }
        let text = m[3]
            .trim_end_matches(['│', '╮', '╯', '╰', '╭'])
            .trim_start_matches('│')
            .trim();
        if choice.is_none()
            && pattern::test(r"(?i)^Stop and wait for (?:the )?limit to reset\.?$", text)
        {
            choice = Some(i)
        }
    }
    Some((cursor?, choice?))
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Identity {
    pub pid: i64,
    pub sid: String,
    pub transcript: String,
}
#[derive(Clone, Default)]
pub struct Pane {
    pub id: String,
    pub visible: String,
    pub claude: bool,
    pub synchronized: bool,
    pub in_mode: bool,
    pub prompt: bool,
    pub idle_or_busy: bool,
}
impl Pane {
    fn limit(&self) -> Option<(usize, usize)> {
        if self.synchronized || self.in_mode || self.prompt {
            return None;
        }
        dialog(&self.visible)
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ResultCode {
    Ok,
    Gone,
    Stuck,
    Unbound,
    Synchronized,
    Error,
}
pub trait PickerIo {
    async fn capture(&self, _fresh_ms: u64) -> Option<String> {
        None
    }
    fn main(&self) -> Option<Identity> {
        None
    }
    async fn look(&self, _main: &Identity) -> Option<Pane> {
        None
    }
    async fn key(&self, _pane: &str, _key: &str) -> Result<(), ResultCode> {
        Err(ResultCode::Stuck)
    }
    async fn pause(&self, ms: u64) {
        tokio::time::sleep(Duration::from_millis(ms)).await
    }
    fn rearm(&self) {}
    fn ledger(&self, _row: V) {}
    fn observed(&self, _row: V) {}
    fn connected(&self) -> bool {
        false
    }
}
impl PickerIo for service::NotInstalled {}
#[derive(Default)]
pub struct Driver {
    closing: Mutex<HashMap<String, Arc<OnceCell<ResultCode>>>>,
    stopped: Mutex<HashSetId>,
}
type HashSetId = std::collections::HashSet<String>;
impl Driver {
    async fn pane(&self, io: &impl PickerIo, m: &Identity) -> Option<Pane> {
        let p = io.look(m).await?;
        if io.main().as_ref() != Some(m) || p.id.is_empty() || !p.claude {
            return None;
        }
        if p.limit().is_none() {
            self.stopped.lock().unwrap().remove(&p.id);
        }
        Some(p)
    }
    async fn choose(&self, io: &impl PickerIo, m: &Identity, id: &str) -> Result<bool, ResultCode> {
        let step = || async {
            self.pane(io, m)
                .await
                .filter(|p| p.id == id)
                .and_then(|p| p.limit())
        };
        let Some((start, choice)) = step().await else {
            return Ok(false);
        };
        let mut live = (start, choice);
        for n in 1..=choice.abs_diff(start) {
            io.key(id, if choice < start { "Up" } else { "Down" })
                .await?;
            io.pause(100).await;
            let Some(pos) = step().await else {
                return Ok(false);
            };
            live = pos;
            if pos.0 != if choice < start { start - n } else { start + n } {
                return Ok(false);
            }
        }
        if live.0 != live.1 {
            return Ok(false);
        }
        io.key(id, "Enter").await?;
        Ok(true)
    }
    async fn dismiss(&self, io: &impl PickerIo) -> ResultCode {
        use ResultCode::*;
        if !io.connected() {
            return Stuck;
        }
        let Some(m) = io.main() else { return Unbound };
        let Some(p) = self.pane(io, &m).await else {
            return Unbound;
        };
        if p.synchronized {
            return Synchronized;
        }
        if p.limit().is_none() {
            return if p.idle_or_busy && !p.in_mode {
                Gone
            } else {
                Stuck
            };
        }
        let shared = self
            .closing
            .lock()
            .unwrap()
            .entry(p.id.clone())
            .or_default()
            .clone();
        let result = *shared
            .get_or_init(|| async {
                if self.stopped.lock().unwrap().contains(&p.id) {
                    return Stuck;
                }
                match self.choose(io, &m, &p.id).await {
                    Err(e) => return e,
                    std::result::Result::Ok(true) => {
                        self.stopped.lock().unwrap().insert(p.id.clone());
                    }
                    _ => {}
                }
                for _ in 0..6 {
                    io.pause(400).await;
                    if let Some(live) = self.pane(io, &m).await.filter(|l| l.id == p.id) {
                        if live.synchronized {
                            return Synchronized;
                        }
                        if live.limit().is_none() {
                            return Ok;
                        }
                    }
                }
                Stuck
            })
            .await;
        let mut closing = self.closing.lock().unwrap();
        if closing.get(&p.id).is_some_and(|x| Arc::ptr_eq(x, &shared)) {
            closing.remove(&p.id);
        }
        result
    }
    pub async fn inspect(&self, io: &impl PickerIo, drive: bool) -> Option<(String, bool)> {
        let why = if drive { "main-probe" } else { "main-stuck" };
        let Some(pane) = io.capture(250).await else {
            tracing::warn!("lanes: main pane not readable ({why})");
            return None;
        };
        let picker = detect(&pane)?;
        let numbered = picker
            .options
            .iter()
            .enumerate()
            .map(|(i, t)| format!("{}. {t}", i + 1))
            .collect::<Vec<_>>();
        let key = &picker.key;
        tracing::warn!(
            "lanes: the main is parked on a menu '{key}' ({why}): {}",
            context::tool_what(&json!({"text":numbered.join(" | ")}))
        );
        let choice = if drive && limit(&pane) {
            pick(&picker.options)
        } else {
            None
        };
        let result = if choice.is_some() {
            Some(self.dismiss(io).await)
        } else {
            None
        };
        let asks = !matches!(result, Some(ResultCode::Ok | ResultCode::Gone));
        if asks {
            io.rearm()
        }
        io.observed(json!({"why":why,"key":key,"options":picker.options,"chose":choice.map(|i|json!({"idx":i,"label":picker.options[i]})),"result":result.map(|r|format!("{r:?}").to_ascii_lowercase()),"resurfaced":asks}));
        let labels = numbered.join("｜");
        if !drive {
            return Some((format!("它停在一個選單：{labels}；選項已再傳給你。"), true));
        }
        let sentence=match (choice.map(|i|&picker.options[i]),result){
            (Some(l),Some(ResultCode::Ok))=>format!("主線停在一個選單（{labels}），已選「{l}」，選單已收起。"),
            (_,Some(ResultCode::Synchronized))=>"這一格開著同步輸入，沒送。選項已再傳給你。".into(),
            (_,Some(ResultCode::Unbound))=>"認不出主對話那一格，沒按。選項已再傳給你。".into(),
            (Some(l),Some(ResultCode::Gone))=>format!("主線停在一個選單（{labels}），要選「{l}」時選單已經不在了（可能別處已經選掉），沒有動作。"),
            (Some(l),_)=>format!("主線停在一個選單（{labels}），選了「{l}」但選單還在，選項已再傳給你，請點一個。"),
            _=>format!("主線停在一個選單（{labels}），我挑不出一個安全的選項（不碰要付費或換方案的），選項已再傳給你，請點一個。")
        };
        if !asks {
            io.ledger(json!({"lane":"router","kind":"notify","text":format!("[ledger] {sentence}"),"refs":{"tier":"ledger","tier_rule":"main-menu+handled"}}))
        }
        Some((sentence, asks))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fresh_owner_and_safe_options() {
        let home = std::env::temp_dir().join(crate::onsen::uuid());
        let o = Owner::new(&home, "ada", "agent/a");
        o.write(crate::now_ms()).unwrap();
        let t = crate::now_ms();
        assert!(o.file.ends_with("agent_a.json"));
        assert_eq!(
            owner(&home, "agent/a", t, |_| true).as_deref(),
            Some("lanes-wall")
        );
        assert!(owner(&home, "agent/a", t + 121000, |_| true).is_none());
        drop(o);
        assert!(!path(&home, "agent/a").exists());
        fs::remove_dir_all(home).unwrap();
        assert_eq!(
            pick(&["Wait for upgrade".into(), "Wait here and continue".into()]),
            None
        );
        assert!(detect("❯ 1. yes\n2. no\n❯").is_none())
    }
    struct Fake {
        sync: bool,
        keys: Mutex<Vec<String>>,
    }
    const LIMIT:&str="──────────\nWhat do you want to do?\n❯ 1. Upgrade\n2. Stop and wait for limit to reset\nEnter to confirm · Esc to cancel";
    impl PickerIo for Fake {
        async fn capture(&self, _: u64) -> Option<String> {
            Some(LIMIT.into())
        }
        fn main(&self) -> Option<Identity> {
            Some(Identity {
                pid: 3,
                sid: "s".into(),
                transcript: "t".into(),
            })
        }
        fn connected(&self) -> bool {
            true
        }
        async fn look(&self, _: &Identity) -> Option<Pane> {
            let visible = match self.keys.lock().unwrap().len() {
                0 => LIMIT.into(),
                1 => LIMIT.replace("❯ 1.", "1.").replace("\n2.", "\n❯ 2."),
                _ => String::new(),
            };
            Some(Pane {
                id: "p".into(),
                visible,
                claude: true,
                synchronized: self.sync,
                ..Default::default()
            })
        }
        async fn key(&self, _: &str, k: &str) -> Result<(), ResultCode> {
            self.keys.lock().unwrap().push(k.into());
            Ok(())
        }
        async fn pause(&self, _: u64) {}
    }
    #[tokio::test]
    async fn verify_before_each_key() {
        for sync in [true, false] {
            let io = Fake {
                sync,
                keys: Default::default(),
            };
            let (_, asks) = Driver::default().inspect(&io, true).await.unwrap();
            assert_eq!(asks, sync);
            if sync {
                assert!(io.keys.lock().unwrap().is_empty())
            } else {
                assert_eq!(*io.keys.lock().unwrap(), ["Down", "Enter"])
            }
        }
    }
}
