//! A34. Date a reply by the beginning of its request, even if the API
//! request row follows the reply. Keep a separate timestamp for display.
use super::{
    lines::{self, Mark, MIB},
    model::{selection, valid_model, Selection},
    transcript::{main_row, sid},
    *,
};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, fs::File};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Reply,
    Command,
    Launch,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Observed {
    pub id: String,
    #[serde(default)]
    pub default: bool,
    pub at: i64,
    pub source: Source,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub answered: Option<i64>,
}
impl Observed {
    pub fn new(s: Selection, at: i64, source: Source) -> Self {
        Self {
            id: s.id,
            default: s.default,
            at,
            source,
            answered: None,
        }
    }
    pub fn selection(&self) -> Selection {
        Selection {
            id: self.id.clone(),
            default: self.default,
        }
    }
}
#[derive(Clone, Serialize, Deserialize)]
struct Seen {
    pid: u32,
    started: Option<i64>,
    model: Observed,
}
pub fn answer(path: &Path, main: bool, max: u64) -> Option<Observed> {
    let f = File::open(path).ok()?;
    let size = f.metadata().ok()?.len();
    let mut requests = HashMap::<String, i64>::new();
    let mut hit: Option<(Observed, Option<String>, u64)> = None;
    lines::back(&f, size, size.saturating_sub(max), |row| {
        if hit.as_ref().is_some_and(|(_, _, start)| start - row.start > MIB) {
            return false;
        }
        if !row.text.contains("\"api-request\"") && (hit.is_some() || !row.text.contains("\"assistant\"")) {
            return true;
        }
        let Ok(r) = serde_json::from_str::<Value>(row.text) else {
            return true;
        };
        let Some(at) = timestamp(&r) else { return true };
        if r["type"] == "api-request" {
            if let Some(id) = r["id"].as_str() {
                if let Some((a, _, _)) = hit.as_mut().filter(|(_, name, _)| name.as_deref() == Some(id)) {
                    a.at = a.at.min(at);
                    return false;
                }
                requests.insert(id.into(), at);
            }
            return true;
        }
        if hit.is_some()
            || r["type"] != "assistant"
            || truthy(&r["isApiErrorMessage"])
            || main && (!main_row(&r, sid(path)) || truthy(&r["agentId"]))
        {
            return true;
        }
        let Some(id) = r["message"]["model"].as_str().filter(|s| valid_model(s)) else {
            return true;
        };
        let name = r["requestRef"].as_str().filter(|s| !s.is_empty());
        let asked = name.and_then(|k| requests.get(k)).copied();
        hit = Some((
            Observed {
                id: id.into(),
                default: false,
                at: asked.unwrap_or(at).min(at),
                source: Source::Reply,
                answered: Some(at),
            },
            name.map(str::to_string),
            row.start,
        ));
        name.is_some() && asked.is_none()
    })
    .ok()?;
    hit.map(|(m, _, _)| m)
}

fn launch_arg(s: &str) -> Option<String> {
    s.match_indices("--model").find_map(|(i, k)| {
        if !s[..i].ends_with(char::is_whitespace) {
            return None;
        }
        let arg = s[i + k.len()..].strip_prefix([' ', '='])?.split(char::is_whitespace).next()?;
        (!arg.is_empty()).then(|| arg.into())
    })
}
pub async fn launched(pid: u32) -> Option<String> {
    let (_, s, _) = crate::commands::exec(&["ps", "-o", "command=", "-p", &pid.to_string()], Duration::from_secs(2)).await;
    launch_arg(&s)
}
#[cfg(target_os = "linux")]
fn proc_start(pid: u32) -> Option<i64> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let ticks = stat.rsplit_once(')')?.1.split_whitespace().nth(19)?.parse::<i64>().ok()?;
    let boot = std::fs::read_to_string("/proc/stat")
        .ok()?
        .lines()
        .find_map(|s| s.strip_prefix("btime ")?.parse::<i64>().ok())?;
    if ticks < 0 || boot <= 0 {
        return None;
    }
    boot.checked_mul(1000)?.checked_add(ticks.checked_mul(10)?)
}
fn ps_start(s: &str) -> Option<i64> {
    let fields: Vec<_> = s.split_whitespace().collect();
    let [_, month, day, time, year] = fields.as_slice() else {
        return None;
    };
    let m = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ]
    .iter()
    .position(|v| v == month)?
        + 1;
    let d = day.parse::<u8>().ok()?;
    crate::render::parse_iso(&format!("{year}-{m:02}-{d:02}T{time}Z"))
}
pub async fn started(pid: u32) -> Option<i64> {
    #[cfg(target_os = "linux")]
    if let Some(at) = tokio::task::spawn_blocking(move || proc_start(pid)).await.ok().flatten() {
        return Some(at);
    }
    let mut ps = tokio::process::Command::new("ps");
    ps.args(["-o", "lstart=", "-p", &pid.to_string()])
        .env("TZ", "UTC")
        .env("LC_ALL", "C")
        .kill_on_drop(true);
    let out = tokio::time::timeout(Duration::from_secs(3), ps.output()).await.ok()?.ok()?;
    if !out.status.success() {
        return None;
    }
    ps_start(std::str::from_utf8(&out.stdout).ok()?)
}

#[derive(Default)]
pub(super) struct Evidence {
    process: Option<(u32, Option<String>, i64)>,
    loaded: bool,
    last: Option<Seen>,
    pub switched: Option<(u32, Observed)>,
    answer: Option<(Mark, u64, Option<Observed>)>,
}
impl Controller {
    async fn load_seen(&self) -> Option<Seen> {
        if self.settings.state_dir.is_none() {
            return None;
        }
        let agent = self.settings.agent.clone();
        let text = self
            .store
            .call(move |db| db.query_row("SELECT seen FROM ctl_model WHERE agent=?", [agent], |r| r.get::<_, String>(0)))
            .await
            .ok()?;
        let mut row: Value = serde_json::from_str(&text).ok()?;
        let model = row.get_mut("model")?.as_object_mut()?;
        let default = model.get("default").and_then(Value::as_bool).unwrap_or(false);
        model.insert("default".into(), Value::Bool(default));
        if !model.get("answered").is_some_and(Value::is_number) {
            model.remove("answered");
        }
        serde_json::from_value(row).ok()
    }
    async fn save_seen(&self, seen: &Seen) {
        if self.settings.state_dir.is_none() || seen.started.is_none() {
            return;
        }
        let agent = self.settings.agent.clone();
        let Ok(body) = serde_json::to_string(seen) else { return };
        let _ = self
            .store
            .call(move |db| db.execute("INSERT OR REPLACE INTO ctl_model(agent,seen) VALUES(?,?)", [agent, body]))
            .await;
    }
    pub async fn observed(&self, history: bool, max: u64) -> Option<Observed> {
        let Lookup::Found(main) = self.io().main() else { return None };
        let pid = main.pid;
        let mut e = self.evidence.lock().await;
        let (name, start) = if let Some((_, name, start)) = e.process.as_ref().filter(|p| p.0 == pid) {
            (name.clone(), Some(*start))
        } else {
            let name = self.io().launched(pid).await;
            let start = self.io().started(pid).await;
            if let Some(at) = start {
                e.process = Some((pid, name.clone(), at));
            }
            (name, start)
        };
        if !e.loaded {
            e.loaded = true;
            if let Some(seen) = self
                .load_seen()
                .await
                .filter(|s| s.pid == pid && s.started.is_some() && s.started == start)
            {
                e.last = Some(seen);
            }
        }
        let path = main.transcript.clone();
        let cached = e.answer.clone();
        let scanned = tokio::task::spawn_blocking(move || {
            let mark = Mark::read(&path).ok()?;
            if cached
                .as_ref()
                .is_some_and(|(prev, n, m)| prev == &mark && (m.is_some() || *n >= max))
            {
                return cached;
            }
            Some((mark, max, answer(&path, true, max)))
        })
        .await
        .ok()
        .flatten();
        let answer = scanned.as_ref().and_then(|(_, _, m)| m.clone());
        if scanned.is_some() {
            e.answer = scanned;
        }
        let change = self
            .read(&main.transcript, history)
            .await
            .map(|c| Observed::new(c.model, c.at, Source::Command));
        let switched = e.switched.as_ref().filter(|(p, _)| *p == pid).map(|(_, s)| s.clone());
        let launch = name
            .as_deref()
            .and_then(selection)
            .zip(start)
            .map(|(s, at)| Observed::new(s, at, Source::Launch));
        let last = e
            .last
            .as_ref()
            .filter(|s| s.pid == pid && s.started == start)
            .map(|s| s.model.clone());
        let newest = [answer, change, switched, launch, last.clone()]
            .into_iter()
            .flatten()
            .reduce(|a, b| if b.at > a.at { b } else { a })?;
        if last.as_ref() != Some(&newest) {
            let changed = last.is_none_or(|s| s.id != newest.id);
            let seen = Seen {
                pid,
                started: start,
                model: newest.clone(),
            };
            e.last = Some(seen.clone());
            if changed && start.is_some() {
                self.save_seen(&seen).await;
            }
        }
        Some(newest)
    }
    pub async fn poll(&self) {
        let Ok(_reading) = self.polling.try_lock() else { return };
        self.current(false).await;
        self.observed(false, 4 * MIB).await;
    }
    pub(super) fn start_poll(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        tokio::spawn(async move {
            let mut ticks = tokio::time::interval(Duration::from_secs(1));
            ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                ticks.tick().await;
                let Some(ctl) = weak.upgrade() else { return };
                tokio::spawn(async move {
                    use futures_util::FutureExt;
                    if std::panic::AssertUnwindSafe(ctl.poll()).catch_unwind().await.is_err() {
                        tracing::warn!("model control: poll failed");
                    }
                });
            }
        });
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn process_identity_and_argument() {
        assert_eq!(launch_arg("cmd --model=Opus[1m] --flag").as_deref(), Some("Opus[1m]"));
        assert_eq!(launch_arg("cmd --model  opus"), None);
        assert_eq!(launch_arg("cmd --model sonnet").as_deref(), Some("sonnet"));
        assert_eq!(ps_start(" Thu Jan  1 00:00:09 1970"), Some(9000));
        #[cfg(target_os = "linux")]
        assert!(proc_start(std::process::id()).is_some());
    }
    #[test]
    fn both_orders_date_by_request_and_filter_sidechains() {
        use crate::ctl_main::tests::Temp;
        let t = Temp::new();
        let path = t.0.join("a.jsonl");
        let req = r#"{"type":"api-request","id":"q","timestamp":"2026-12-01T10:00:00Z"}"#;
        let reply = r#"{"type":"assistant","requestRef":"q","message":{"model":"opus"},"timestamp":"2026-12-01T10:02:00Z"}"#;
        let child = r#"{"type":"assistant","agentId":"x","message":{"model":"haiku"},"timestamp":"2026-12-01T10:03:00Z"}"#;
        for rows in [[req, reply, child], [reply, req, child]] {
            std::fs::write(&path, rows.join("\n") + "\n").unwrap();
            let a = answer(&path, true, MIB).unwrap();
            assert_eq!(a.id, "opus");
            assert_eq!(a.answered.unwrap() - a.at, 120000);
            assert_eq!(answer(&path, false, MIB).unwrap().id, "haiku");
        }
    }
}
