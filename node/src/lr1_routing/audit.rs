//! A5. The audit trail, read-only taps, and TG loopback views.
use super::{
    journal::{Journal, Select},
    state::State,
    *,
};
use crate::http::Port;
use axum::{
    body::Body,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
pub type Slot = Arc<Mutex<Option<State>>>;
pub type HistorySync = Box<dyn FnMut(&str) -> Res<()> + Send>;
pub type RouteObserver = Box<dyn FnMut(&V, RouteContext) -> Res<()> + Send>;
#[derive(Default)]
pub struct Taps {
    pub sync: Option<HistorySync>,
    pub route: Option<RouteObserver>,
    pub main_event: Option<Box<dyn FnMut(&V) -> Res<()> + Send>>,
    pub calls: Option<Box<dyn FnMut(&V) -> Res<()> + Send>>,
    pub roster: Option<Arc<dyn Fn() -> Vec<String> + Send + Sync>>,
    pub alert_senders: Option<V>,
}
pub struct RouteContext {
    pub ev: V,
    pub main: V,
    pub lane_kind: V,
    pub alert_senders: V,
    event: String,
    before: Option<i64>,
    roster: Option<Arc<dyn Fn() -> Vec<String> + Send + Sync>>,
}
impl RouteContext {
    pub fn roster(&self) -> Vec<String> {
        self.roster.as_ref().map(|f| f()).unwrap_or_default()
    }
    pub fn did(&self, j: &Journal) -> Res<Option<String>> {
        if self.event.is_empty() {
            return Ok(None);
        }
        Ok(j.scan("msg", Select::Event(&self.event))?
            .last()
            .filter(|r| r["n"].as_i64() != self.before)
            .map(|r| string(&r["id"])))
    }
}
pub fn read_body(bytes: &[u8]) -> V {
    serde_json::from_slice(bytes).unwrap_or_else(|_| json!({}))
}
pub fn files(dir: &Path, name: &str) -> Res<Vec<PathBuf>> {
    let mut entries = vec![];
    if !dir.exists() {
        return Ok(vec![]);
    }
    for f in fs::read_dir(dir)? {
        let f = f?;
        let file = f.file_name();
        let file = file.to_string_lossy();
        let Some(stem) = file
            .strip_prefix(&format!("{name}."))
            .and_then(|v| v.strip_suffix(".jsonl"))
        else {
            continue;
        };
        let (part, day) = stem.split_once('.').unwrap_or(("0", stem));
        if day.len() == 8
            && day.bytes().all(|b| b.is_ascii_digit())
            && part.bytes().all(|b| b.is_ascii_digit())
        {
            if let Ok(n) = part.parse::<u64>() {
                entries.push((day.to_owned(), n, f.path()))
            }
        }
    }
    entries.sort();
    let mut result: Vec<_> = entries.into_iter().map(|(_, _, p)| p).collect();
    let current = dir.join(format!("{name}.jsonl"));
    if current.exists() {
        result.push(current)
    }
    Ok(result)
}
fn rotate(path: &Path, incoming: u64, limit: u64, now: i64) -> Res<()> {
    let m = match path.symlink_metadata() {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.into()),
    };
    if !m.is_file() {
        return Err("cannot rotate a non-file journal".into());
    }
    if m.len() == 0 || m.len() + incoming <= limit {
        return Ok(());
    }
    let day = iso(now)[..10].replace('-', "");
    let mut target = path.with_extension(format!("{day}.jsonl"));
    let mut part = 0;
    while target.exists() {
        part += 1;
        target = path.with_extension(format!("{part}.{day}.jsonl"))
    }
    fs::rename(path, target)?;
    OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(path)?;
    Ok(())
}
impl State {
    fn limit(&self) -> u64 {
        self.conf
            .lanes_journal_max_bytes
            .filter(|n| (1..=9007199254740991).contains(n))
            .unwrap_or(8388608) as u64
    }
    pub fn rotate_on_boot(&self, now: i64) {
        for name in ["lanes", "ledger", "routing"] {
            if let Err(e) = rotate(
                &self.dir.join(format!("{name}.jsonl")),
                0,
                self.limit(),
                now,
            ) {
                tracing::warn!("lanes: rotation of {name} failed: {e}")
            }
        }
    }
    pub fn append(&mut self, now: i64, name: &str, row: &V, admitted: bool) -> Res<()> {
        if !admitted && self.stopping {
            return Ok(());
        }
        if !matches!(name, "lanes" | "ledger" | "routing") {
            return Err("unknown lane journal".into());
        }
        self.journal
            .writer()
            .map_err(|_| "outbound writer unavailable")?;
        let path = self.dir.join(format!("{name}.jsonl"));
        let result = (|| -> Res<()> {
            let mut v = json!({"ts":iso(now)});
            extend(&mut v, row);
            let bytes = format!("{v}\n");
            rotate(&path, bytes.len() as u64, self.limit(), now)?;
            OpenOptions::new()
                .append(true)
                .create(true)
                .mode(0o600)
                .open(&path)?
                .write_all(bytes.as_bytes())?;
            Ok(())
        })();
        if let Err(e) = result {
            tracing::error!("lanes: append {name}.jsonl failed: {e}");
            return Ok(());
        }
        if !self.stopping {
            if let Some(f) = &mut self.taps.sync {
                if f(name).is_err() {
                    tracing::warn!("lanes: index sync for {name}.jsonl failed")
                }
            }
        }
        Ok(())
    }
    pub(super) fn logos(&self, kind: &str, row: &V) {
        let Some(url) = self
            .conf
            .genesis_logos_url
            .as_deref()
            .map(|s| s.trim_end_matches('/'))
            .filter(|s| !s.is_empty())
        else {
            return;
        };
        let mut body = json!({"kind":kind,"agent":self.agent});
        extend(&mut body, row);
        let url = format!("{url}/logos/record");
        if let Ok(h) = tokio::runtime::Handle::try_current() {
            h.spawn(async move {
                let _ = reqwest::Client::new()
                    .post(url)
                    .json(&body)
                    .timeout(Duration::from_millis(3000))
                    .send()
                    .await;
            });
        }
    }
    pub fn ledger(&mut self, now: i64, e: &V, admitted: bool) -> Res<()> {
        let row = json!({"lane":e["lane"],"thread":e["thread"],"event":e["event"],"kind":e["kind"],"text":e["text"],"refs":e["refs"],"detail":e["detail"]});
        self.append(now, "ledger", &row, admitted)?;
        self.logos("lane.ledger",&json!({"lane":e["lane"],"thread":e["thread"],"event":e["event"],"ledger_kind":e["kind"],"text":clip(s(&e["text"]),300),"refs":e["refs"]}));
        Ok(())
    }
    pub fn route_row(&mut self, now: i64, mut row: V, ev: &V, summary: bool) -> Res<V> {
        if summary {
            row["batch"] = json!(true);
            row["wake_target"] = json!("main_after_step:batch")
        }
        if row["decided_by"] != "new" {
            row["decided_by"] = json!("old")
        }
        if let Some(t) = row["text"].as_str() {
            row["text"] = json!(clip(t, 120))
        }
        self.append(now, "routing", &row, false)?;
        self.logos("lane.route", &row);
        if self.taps.route.is_some() && self.tap(&row, ev).is_err() {
            tracing::error!("lanes: route observer failed")
        }
        Ok(row)
    }
    fn tap(&mut self, row: &V, ev: &V) -> Res<()> {
        let mut main = V::Null;
        if let Some(g) = &self.main {
            let offered = self
                .journal
                .pending("msg")
                .iter()
                .any(|r| r["state"] == "offered" && r["gen"] == g["id"]);
            main = json!({"state":g["state"],"offered":offered});
            if self.wall_active {
                main["state"] = json!("walled");
                if let Some(t) = &self.person_target {
                    main["personTarget"] = json!(t)
                }
            }
        }
        let event = if row["target"] == "main" {
            string(&row["event"])
        } else {
            String::new()
        };
        let before = if event.is_empty() {
            None
        } else {
            self.journal
                .scan("msg", Select::Event(&event))?
                .last()
                .and_then(|r| r["n"].as_i64())
        };
        let lane_kind = self
            .summary(false, s(&row["lane"]))?
            .map(|r| r["kind"].clone())
            .unwrap_or_default();
        let ctx = RouteContext {
            ev: ev.clone(),
            main,
            lane_kind,
            alert_senders: self
                .taps
                .alert_senders
                .clone()
                .unwrap_or_else(|| json!(["alert-dispatcher"])),
            event,
            before,
            roster: self.taps.roster.clone(),
        };
        if let Some(f) = &mut self.taps.route {
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| f(row, ctx)))
                .map_err(|_| "lanes: route observer failed")??
        }
        Ok(())
    }
    pub fn snapshot(&self) -> Res<V> {
        self.journal.snapshot(
            json!({"current_gen":self.main.as_ref().map(|g|&g["id"]),"wall":self.data["wall"]}),
        )
    }
    pub fn status_chunks(&mut self, mut send: impl FnMut(String) -> Res<()>) -> Res<()> {
        let queued:Vec<_>=self.queue.iter().map(|q|json!({"ev":q["ev"]["id"],"lane":q["lane"],"state":q["state"],"attempts":q["attempts"]})).collect();
        let mut header =
            json!({"main":self.main,"running":self.running,"queued":queued}).to_string();
        header.pop();
        send(header)?;
        for (t, k) in [(false, "lanes"), (true, "threads")] {
            send(format!(",\"{k}\":{{"))?;
            let mut sep = "";
            for r in self.summaries(t, None)? {
                if let Some(item) = self.passive(t, s(&r["id"]))? {
                    send(format!("{}{}:{}", sep, r["id"], item))?;
                    sep = ","
                }
            }
            send("}".into())?;
        }
        send("}".into())
    }
}
fn unavailable() -> Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        Json(json!({"error":"lanes unavailable","retry":true})),
    )
        .into_response()
}
async fn view(p: Arc<Port>, headers: HeaderMap, status: bool) -> Response {
    if p.role != "tg" {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Ok(seat) = p.node.seat(&p.agent, &headers) else {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({"error":"loopback token required"})),
        )
            .into_response();
    };
    let slot = seat.lr1.clone();
    let (tx, rx) = tokio::sync::oneshot::channel();
    tokio::task::spawn_blocking(move || {
        let Ok(mut owner) = slot.lock() else { return };
        let Some(st) = owner.as_mut().filter(|st| !st.stopping) else {
            return;
        };
        if !status {
            if let Ok(v) = st.snapshot() {
                let _ = tx.send(Json(v).into_response());
            }
            return;
        }
        let (send, stream) = tokio::sync::mpsc::channel::<Result<String, std::io::Error>>(16);
        let response = (
            [(axum::http::header::CONTENT_TYPE, "application/json")],
            Body::from_stream(tokio_stream::wrappers::ReceiverStream::new(stream)),
        )
            .into_response();
        if tx.send(response).is_ok() {
            let _ = st.status_chunks(|chunk| Ok(send.blocking_send(Ok(chunk))?));
        }
    });
    rx.await.unwrap_or_else(|_| unavailable())
}
pub async fn state(
    axum::extract::State(p): axum::extract::State<Arc<Port>>,
    h: HeaderMap,
) -> Response {
    view(p, h, false).await
}
pub async fn status(
    axum::extract::State(p): axum::extract::State<Arc<Port>>,
    h: HeaderMap,
) -> Response {
    view(p, h, true).await
}

#[test]
fn rotate_bytes_and_audit_text() -> Res<()> {
    let folder = temp();
    let file = folder.join("lanes.jsonl");
    fs::write(&file, [0; 40])?;
    rotate(&file, 60, 100, 0)?;
    assert_eq!(file.metadata()?.len(), 40);
    for _ in 0..2 {
        fs::write(&file, [0; 100])?;
        rotate(&file, 1, 100, 0)?
    }
    let sorted = files(&folder, "lanes")?;
    assert!(sorted[0].ends_with("lanes.19700101.jsonl"));
    assert!(sorted[1].ends_with("lanes.1.19700101.jsonl"));
    let mut state = State::test(&folder)?;
    let e = json!({"lane":"w","kind":"fyi","text":"喵".repeat(400)});
    state.ledger(0, &e, false)?;
    let row = state.route_row(0, e, &V::Null, true)?;
    assert_eq!(row["text"], "喵".repeat(120));
    assert_eq!(row["wake_target"], "main_after_step:batch");
    assert_eq!(
        read_body(&fs::read(folder.join("ledger.jsonl"))?)["text"],
        "喵".repeat(400)
    );
    let mut status = String::new();
    state.status_chunks(|chunk| {
        status += &chunk;
        Ok(())
    })?;
    assert_eq!(read_body(status.as_bytes())["lanes"], json!({}));
    drop(state);
    fs::remove_dir_all(folder)?;
    Ok(())
}
