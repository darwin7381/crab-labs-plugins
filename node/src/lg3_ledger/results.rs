//! A47–48. The cursor for ordinary reports never owns an unacknowledged
//! result. The store transaction that releases it also appends its report.
use super::*;
use crate::onsen::{uuid, Fail};
use rusqlite::{params, Connection};
use std::{
    collections::{HashMap, HashSet},
    io::{BufRead, Write},
    os::unix::fs::OpenOptionsExt,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Mutex, OnceLock, Weak,
    },
};
use tokio::sync::{Mutex as AsyncMutex, Notify};

#[derive(Default)]
pub(crate) struct Results {
    pub bridge: OnceLock<Arc<dyn Bridge>>,
    started: AtomicBool,
    wake: Notify,
    flights: Mutex<HashMap<String, Weak<AsyncMutex<()>>>>,
    retries: Mutex<HashMap<String, i64>>,
    archive: AsyncMutex<()>,
    pub spooled: AtomicU64,
    pub put: AtomicU64,
    pub unchanged: AtomicU64,
    pub rejected: AtomicU64,
}
impl Results {
    pub fn port(&self) -> Arc<dyn Bridge> {
        self.bridge
            .get()
            .cloned()
            .unwrap_or_else(|| Arc::new(Absent))
    }
    fn lock(&self, k: String) -> Arc<AsyncMutex<()>> {
        let mut m = self.flights.lock().unwrap();
        m.retain(|_, v| v.strong_count() > 0);
        if let Some(lock) = m.get(&k).and_then(Weak::upgrade) {
            return lock;
        }
        let lock = Arc::new(AsyncMutex::new(()));
        m.insert(k, Arc::downgrade(&lock));
        lock
    }
    pub fn kick(&self) {
        self.wake.notify_one()
    }
    pub fn start(&self, m: &Arc<Member>) {
        if self.started.swap(true, Ordering::AcqRel) {
            self.kick();
            return;
        }
        let m = m.clone();
        tokio::spawn(async move {
            if let Err(e) = m.import_results().await {
                tracing::error!("{}: receipt recovery failed: {e}", m.name)
            }
            loop {
                let delay = match m.sync_results(false).await {
                    Ok(false) => {
                        m.lg3.wake.notified().await;
                        continue;
                    }
                    Ok(true) => m
                        .lg3
                        .retries
                        .lock()
                        .unwrap()
                        .values()
                        .min()
                        .map(|at| (*at - now_ms()).max(1) as u64)
                        .unwrap_or(5000),
                    Err(e) => {
                        tracing::error!("{}: result sync failed: {e}", m.name);
                        5000
                    }
                };
                tokio::select! {_ = m.lg3.wake.notified()=>(),_ = tokio::time::sleep(Duration::from_millis(delay))=>()}
            }
        });
    }
}
fn key(id: &str, claim: &str) -> String {
    json!([id, claim]).to_string()
}
fn ids(r: &Value) -> Value {
    let mut out = json!({});
    for k in ["call_id", "run_id"] {
        if !r[k].is_null() {
            out[k] = r[k].clone()
        }
    }
    out
}
fn matches(r: &Value, l: &Value) -> bool {
    if yes(&l["resultFor"]["call_id"]) && yes(&r["call_id"]) {
        l["resultFor"]["call_id"] == r["call_id"]
    } else {
        yes(&l["item_id"]) && r["claim"]["item_id"] == l["item_id"]
    }
}
fn pending(e: &Value) -> bool {
    yes(&e["receipt"]) && e["putStatus"] != 200 && !yes(&e["archived"])
}
fn legacy(e: &Value) -> bool {
    let r = &e["receipt"];
    yes(r)
        && !yes(&r["claim"])
        && !(yes(&r["call_id"])
            && r["idem"] == format!("call:{}:result", js(&r["call_id"]))
            && !yes(&r["body"]["state"]))
        && e["putStatus"] != 200
        && !(yes(&e["putStatus"]) && yes(&e["archived"]))
}
fn placeholder(r: &Value, completion: &Value) -> bool {
    if let Some(b) = r.get("missingReceipt") {
        return yes(b);
    }
    let c = &r["claim"];
    if !yes(c)
        || r["event"] != c["item_id"]
        || (!yes(&completion["waitForResult"]) && !yes(&r["missingForMain"]))
    {
        return false;
    }
    let run = js(&r["run_id"]);
    let (id, text) = if run.is_empty() {
        (
            format!(
                "call:item:{}:{}:result",
                js(&c["item_id"]),
                js(&c["claim_id"])
            ),
            "排程正常結束，沒有回執；來件未提供 run 編號。".to_string(),
        )
    } else {
        (
            format!("call:run:{run}:result"),
            format!("排程 run {run} 正常結束，沒有回執。"),
        )
    };
    (r["idem"] == id || r["idem"] == format!("{id}:missing"))
        && r["body"]["result"] == json!({"body":{"format":"markdown","text":text}})
}
fn restore(k: &str, mut e: Value) -> Option<Value> {
    let r = &e["receipt"];
    if yes(&r["claim"]) && placeholder(r, &e["completion"]) {
        let main = r.get("run_id").and_then(|_| r.get("missingForMain"));
        if !yes(&e["completion"]) && main.is_none_or(|v| !yes(v)) {
            return None;
        }
        let mut out = json!({"noReceipt":{"item_id":r["claim"]["item_id"],"resultFor":ids(r)}});
        if let Some(v) = main {
            out["noReceipt"]["mainSession"] = v.clone()
        }
        if yes(&e["completion"]) {
            out["completion"] = e["completion"].clone();
            if !yes(&out["completion"]["resultFor"]) {
                out["completion"]["resultFor"] = ids(r)
            }
        }
        return Some(out);
    }
    if yes(&e["correctionRefused"]) && !yes(&e["putStatus"]) && !yes(&e["rejection"]) {
        if !yes(&e["completion"]) && (k.starts_with("fifo:") || yes(&e["released"])) {
            return None;
        }
        remove(&mut e, "correctionRefused");
        e["putStatus"] = json!(200);
    }
    Some(e)
}

pub(super) struct Book<'a> {
    pub db: &'a Connection,
    pub bridge: &'a dyn Bridge,
    pub binds: Bindings,
    pub rows: Vec<(String, Value)>,
    agent: &'a str,
    sent: bool,
    count: u64,
}
impl Book<'_> {
    fn entry(&mut self, k: &str) -> &mut Value {
        let i = self
            .rows
            .iter()
            .position(|(x, _)| x == k)
            .unwrap_or_else(|| {
                self.rows.push((k.to_owned(), json!({})));
                self.rows.len() - 1
            });
        &mut self.rows[i].1
    }
    fn find(&self, k: &str) -> Option<&Value> {
        self.rows.iter().find(|(x, _)| x == k).map(|(_, e)| e)
    }
    fn receipts(&self, only_pending: bool) -> impl Iterator<Item = &Value> {
        self.rows
            .iter()
            .filter(move |(_, e)| {
                !yes(&e["deferred"]) && yes(&e["receipt"]) && (!only_pending || pending(e))
            })
            .map(|(_, e)| &e["receipt"])
            .chain(
                self.binds
                    .fifo
                    .iter()
                    .filter(|p| {
                        p["k"] == "c" && (yes(&p["takeResult"]) || p["r"].get("run_id").is_some())
                    })
                    .map(|p| &p["r"]),
            )
    }
    pub fn recorded(&self, item: &str, call: &str) -> bool {
        let line = json!({"item_id":item,"resultFor":{"call_id":call}});
        self.receipts(false)
            .any(|r| matches(r, &line) && yes(&r["body"]["result"]))
    }
    pub fn filed(&self, run: &str, call: &str) -> Option<(String, Value)> {
        self.rows
            .iter()
            .filter(|(_, e)| !yes(&e["deferred"]))
            .map(|(_, e)| &e["receipt"])
            .find(|r| {
                r["run_id"] == run
                    && yes(&r["call_id"])
                    && (call.is_empty() || r["call_id"] == call)
            })
            .map(|r| (js(&r["call_id"]), r["body"]["result"].clone()))
    }
    fn match_receipt(&mut self, r: &Value) {
        self.rows.retain_mut(|(_, e)| {
            if !matches(r, &e["noReceipt"]) {
                return true;
            }
            if yes(&e["completion"]) && !yes(&e["completion"]["resultFor"]) {
                e["completion"]["resultFor"] = ids(r)
            }
            remove(e, "noReceipt");
            yes(&e["completion"]) || yes(&e["receipt"])
        });
    }
    pub fn save_main(&mut self, h: &Held) -> rusqlite::Result<()> {
        self.bridge.save_main(self.db, h)?;
        if let Some(c) = self.binds.main.iter_mut().find(|c| c.call == h.call) {
            *c = h.clone()
        } else {
            self.binds.main.push(h.clone())
        }
        Ok(())
    }
    pub fn record(
        &mut self,
        h: &Held,
        row: Option<&Claim>,
        result: Value,
    ) -> rusqlite::Result<bool> {
        if !self.bridge.recording() || h.call.is_empty() {
            return Ok(false);
        }
        let claim = row.map(|r| &r.held.claim).unwrap_or(&h.claim);
        let idem = if !h.run.is_empty() {
            format!("call:{}:result", h.call)
        } else if !claim.is_empty() {
            format!("call:item:{}:{claim}:result", h.item)
        } else {
            return Ok(false);
        };
        let mut line =
            json!({"event":h.item,"call_id":h.call,"idem":idem,"body":{"result":result}});
        if !h.run.is_empty() {
            line["run_id"] = json!(h.run)
        }
        if !claim.is_empty() {
            line["claim"] = json!({"item_id":h.item,"claim_id":claim})
        }
        let k = if row.is_some() {
            key(&h.item, claim)
        } else {
            format!("fifo:{idem}")
        };
        self.match_receipt(&line);
        let e = self.entry(&k);
        if !yes(&e["receipt"]) {
            e["receipt"] = line;
            e["generation"] = json!(uuid())
        }
        if yes(&e["completion"]["waitForResult"]) {
            remove(&mut e["completion"], "waitForResult")
        }
        self.count += 1;
        if let Some(r) = row.filter(|r| r.awaiting) {
            self.complete(r, true)?
        }
        Ok(true)
    }
    pub fn complete(&mut self, row: &Claim, replies: bool) -> rusqlite::Result<()> {
        let h = &row.held;
        let mut line = json!({"item_id":h.item,"body":{"claim_id":h.claim,"outcome":"completed","session_id":row.session,"at":iso(now_ms())},"resultFor":{"call_id":h.call}});
        if !h.run.is_empty() {
            line["resultFor"]["run_id"] = json!(h.run)
        }
        if replies || !row.replies.is_empty() {
            line["body"]["response_message_ids"] = json!(row.replies)
        }
        self.report(line.clone())?;
        self.bridge.replay(self.db, &line)
    }
    fn append(&mut self, line: &Value) -> rusqlite::Result<()> {
        let body = &line["body"];
        let item = js(&line["item_id"]);
        let idem = format!(
            "ir:{item}:{}:{}",
            js(&body["claim_id"]),
            js(&body["outcome"])
        );
        self.db.execute("INSERT INTO outbox(agent,report,method,path,body,idem,created) VALUES (?1,1,'PUT',?2,?3,?4,?5)",
            params![self.agent,format!("/v1/items/{}/report",component(&item)),body.to_string(),idem,now_ms()])?;
        self.sent = true;
        Ok(())
    }
    fn hold(&mut self, mut line: Value) -> bool {
        if line["body"]["outcome"] != "completed" {
            return false;
        }
        let k = key(s(&line["item_id"]), s(&line["body"]["claim_id"]));
        let found = self.receipts(true).find(|r| matches(r, &line)).map(ids);
        if let Some(info) = found {
            if !yes(&line["resultFor"]) {
                line["resultFor"] = info
            }
        } else if !yes(&line["waitForResult"]) && self.find(&k).is_none() {
            return false;
        }
        let e = self.entry(&k);
        if yes(&e["receipt"]) {
            remove(&mut line, "waitForResult")
        }
        e["completion"] = line;
        true
    }
    fn report(&mut self, line: Value) -> rusqlite::Result<()> {
        if !self.hold(line.clone()) {
            self.append(&line)?
        }
        Ok(())
    }
    fn restored_report(&self, e: &Value) -> Value {
        let l = &e["completion"];
        let b = &l["body"];
        let missing = &e["noReceipt"];
        let info = missing.get("resultFor").unwrap_or(&l["resultFor"]);
        if b["outcome"] != "completed"
            || yes(&e["receipt"]["body"]["result"])
            || (!yes(missing) && !yes(&l["waitForResult"]))
            || self.recorded(s(&l["item_id"]), s(&info["call_id"]))
        {
            return l.clone();
        }
        let mut out = json!({"item_id":l["item_id"],"body":{"outcome":"owed"},"resultFor":info});
        if info.is_null() {
            out["resultFor"] = json!({})
        }
        for k in ["claim_id", "session_id", "at"] {
            if let Some(v) = b.get(k) {
                out["body"][k] = v.clone()
            }
        }
        out
    }
    fn release(&mut self) -> rusqlite::Result<Vec<String>> {
        let mut released = vec![];
        for (k, e) in self.rows.clone() {
            let line = &e["completion"];
            if !yes(line)
                || yes(&e["deferred"])
                || (!yes(&e["receipt"])
                    && !yes(&line["resultFor"])
                    && !yes(&e["noReceipt"])
                    && !yes(&line["waitForResult"]))
                || pending(&e)
                || self.receipts(true).any(|r| matches(r, line))
            {
                continue;
            }
            let mut report = self.restored_report(&e);
            remove(&mut report, "waitForResult");
            self.append(&report)?;
            if yes(&e["noReceipt"]) {
                remove(self.entry(&k), "completion")
            } else {
                self.rows.retain(|(x, _)| x != &k)
            }
            released.push(k);
        }
        Ok(released)
    }
    fn recover(&mut self) -> rusqlite::Result<()> {
        let receipts = self.receipts(false).cloned().collect::<Vec<_>>();
        for r in receipts {
            self.match_receipt(&r)
        }
        for (_, e) in self.rows.clone() {
            if yes(&e["deferred"]) {
                continue;
            }
            let missing = &e["noReceipt"];
            let info = &missing["resultFor"];
            if yes(&missing["mainSession"])
                && yes(&info["call_id"])
                && yes(&info["run_id"])
                && !self.binds.main.iter().any(|h| info["call_id"] == h.call)
            {
                self.save_main(&Held {
                    item: js(&missing["item_id"]),
                    call: js(&info["call_id"]),
                    run: js(&info["run_id"]),
                    scheduled: true,
                    ..Default::default()
                })?;
            }
            if yes(&e["completion"]) {
                self.bridge.replay(self.db, &self.restored_report(&e))?
            } else if yes(&e["receipt"]["claim"]) && !yes(&e["released"]) {
                let c = &e["receipt"]["claim"];
                if let Some(row) = self
                    .binds
                    .row(s(&c["item_id"]))
                    .filter(|r| r.awaiting && c["claim_id"] == r.held.claim)
                    .cloned()
                {
                    self.complete(&row, true)?
                } else if yes(&e["archived"]) || yes(&e["rejection"]) {
                    self.bridge
                        .missing(self.db, s(&c["item_id"]), s(&c["claim_id"]))?
                }
            }
        }
        Ok(())
    }
}
impl Member {
    pub(super) async fn book<T: Send + 'static>(
        &self,
        op: impl FnOnce(&mut Book<'_>) -> rusqlite::Result<T> + Send + 'static,
    ) -> Res<T> {
        let (agent, port) = (self.name.clone(), self.lg3.port());
        let (out,sent,count,changed)=self.store.call(move|db|{
            let tx=db.transaction()?;
            let old={
                let mut q=tx.prepare("SELECT key,entry FROM lg3_results WHERE agent=?1 ORDER BY id")?;
                let rows=q.query_map([&agent],|r|{
                    let data=r.get::<_,String>(1)?;
                    let e=serde_json::from_str::<Value>(&data).map_err(|x|rusqlite::Error::FromSqlConversionFailure(1,rusqlite::types::Type::Text,Box::new(x)))?;
                    Ok((r.get::<_,String>(0)?,e))
                })?.collect::<rusqlite::Result<Vec<_>>>()?; rows
            };
            let mut b=Book{db:&tx,bridge:port.as_ref(),binds:port.bindings(&tx)?,rows:old.clone(),agent:&agent,sent:false,count:0};
            let out=op(&mut b)?;
            let changed=old!=b.rows;
            if changed{
                for (k,_) in &old {if b.find(k).is_none(){tx.execute("DELETE FROM lg3_results WHERE agent=?1 AND key=?2",params![agent,k])?;}}
                for (k,e) in &b.rows{
                    if !old.iter().any(|(x,y)|x==k&&y==e){
                        tx.execute("INSERT INTO lg3_results(agent,key,entry) VALUES (?1,?2,?3) ON CONFLICT(agent,key) DO UPDATE SET entry=excluded.entry",params![agent,k,e.to_string()])?;
                    }
                }
            }
            let (sent,count)=(b.sent,b.count); drop(b);
            tx.commit()?; Ok((out,sent,count,changed))
        }).await?;
        if sent {
            self.kick.notify_one()
        }
        if count > 0 {
            self.lg3.spooled.fetch_add(count, Ordering::Relaxed);
        }
        if changed {
            self.lg3.kick()
        }
        Ok(out)
    }
    pub async fn record_item_report(&self, line: Value) -> Res<bool> {
        self.book(move |b| {
            if !b.bridge.recording() {
                return Ok(false);
            }
            b.report(line)?;
            Ok(true)
        })
        .await
    }
    pub async fn hold_completion(&self, id: &str, body: &Value) -> bool {
        let line = json!({"item_id":id,"body":body});
        self.book(move |b| Ok(b.hold(line)))
            .await
            .unwrap_or_else(|e| {
                tracing::error!("{}: could not pair Item completion: {e}", self.name);
                true
            })
    }
    pub async fn has_call_result(&self, item: String, call: String) -> Res<bool> {
        self.book(move |b| Ok(b.recorded(&item, &call))).await
    }
    pub async fn release_claim_result(&self, item: &str, claim: &str) -> Res<()> {
        let k = key(item, claim);
        self.book(move |b| {
            if b.find(&k).is_some_and(pending) {
                let e = b.entry(&k);
                e["released"] = json!(true);
                remove(e, "completion");
            } else {
                b.rows.retain(|(x, _)| *x != k)
            }
            Ok(())
        })
        .await
    }
    pub async fn import_results(&self) -> Res<()> {
        let path = self.rejected.with_file_name("scheduled-results.json");
        let imported = self.book(|b| Ok(b.find("imported").is_some())).await?;
        let old = if imported {
            Value::Null
        } else {
            match tokio::fs::read(path).await {
                Ok(v) => serde_json::from_slice(&v)?,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Value::Null,
                Err(e) => return Err(e.into()),
            }
        };
        self.book(move |b| {
            if !b.bridge.recording() {
                return Ok(());
            }
            if let Some(o) = old.as_object() {
                for (k, e) in o {
                    if b.find(k).is_some()
                        || !["receipt", "completion", "resultNotice", "noReceipt"]
                            .iter()
                            .any(|f| yes(&e[f]))
                    {
                        continue;
                    }
                    let mut e = if legacy(e) && !b.bridge.can_sync() {
                        json!({"deferred":e})
                    } else if let Some(e) = restore(k, e.clone()) {
                        e
                    } else {
                        continue;
                    };
                    e["generation"] = json!(uuid());
                    b.rows.push((k.clone(), e))
                }
                *b.entry("imported") = json!({"imported":true});
            }
            b.recover()
        })
        .await
    }
}

fn target(r: &Value) -> String {
    if let Some(run) = r.get("run_id") {
        format!("scheduler run {}", js(run))
    } else {
        format!("Call {}", js(&r["call_id"]))
    }
}
fn reason(j: &Value) -> String {
    let e = if j["error"].is_null() {
        &j["detail"]
    } else {
        &j["error"]
    };
    let t = if e.is_object() || e.is_array() {
        if !e["message"].is_null() {
            js(&e["message"])
        } else if !e["code"].is_null() {
            js(&e["code"])
        } else {
            e.to_string()
        }
    } else {
        js(e)
    };
    let mut last = false;
    let text = t
        .chars()
        .filter_map(|c| {
            let sp = c.is_whitespace();
            let take = !sp || !last;
            last = sp;
            take.then_some(if sp { ' ' } else { c })
        })
        .collect::<String>();
    if text.is_empty() {
        "no reason given".into()
    } else {
        cut(&text, 300)
    }
}
fn proven(item: &Value, r: &Value) -> Option<String> {
    let c = &r["claim"];
    if item["id"] != c["item_id"] || item["kind"] != "schedule" || !yes(&item["call_id"]) {
        return None;
    }
    if item["claim"]["id"] != c["claim_id"]
        && !entries(&item["events"])
            .iter()
            .any(|x| x["kind"] == "claimed" && x["claim_id"] == c["claim_id"])
    {
        return None;
    }
    let reference = |k: &str| {
        entries(&item["refs"])
            .iter()
            .rev()
            .find(|x| x["kind"] == k)
            .map(|x| &x["value"])
            .unwrap_or(&Value::Null)
    };
    let run = [
        reference("run"),
        reference("run_id"),
        &item["payload"]["run_id"],
    ]
    .into_iter()
    .map(|x| js(x).trim().to_string())
    .find(|x| !x.is_empty() && x.bytes().all(|b| b.is_ascii_digit()))?;
    (r["run_id"] == run).then(|| js(&item["call_id"]))
}
fn archive(path: &std::path::Path, k: &str, e: &Value, recovering: bool) -> std::io::Result<bool> {
    let (r, bad) = (&e["receipt"], &e["rejection"]);
    let prefix = format!(
        "abandoned {} result HTTP {}:",
        target(r),
        e["putStatus"].as_u64().unwrap_or(404)
    );
    let mut separator = "";
    if recovering {
        match std::fs::File::open(path) {
            Ok(f) => {
                let mut f = std::io::BufReader::new(f);
                let mut line = vec![];
                while f.read_until(b'\n', &mut line)? > 0 {
                    separator = if line.ends_with(b"\n") { "" } else { "\n" };
                    if let Ok(v) = serde_json::from_slice::<Value>(&line) {
                        let x = &v["line"]["r"];
                        if x["idem"] == r["idem"]
                            && (v["result_key"] == k
                                || (!yes(&v["result_key"])
                                    && x["call_id"] == bad["putId"]
                                    && s(&v["why"]).starts_with(&prefix)))
                        {
                            return Ok(false);
                        }
                    }
                    line.clear();
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(e) => return Err(e),
        }
    }
    let data = json!({"at":iso(now_ms()),"why":format!("{prefix} {}",s(&bad["said"])),"line":{"k":"c","r":r},"result_key":k});
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?
    }
    let mut f = std::fs::OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .open(path)?;
    f.write_all(format!("{separator}{data}\n").as_bytes())?;
    f.sync_all()?;
    Ok(true)
}
impl Member {
    async fn edit_result<T: Send + 'static>(
        &self,
        k: &str,
        e: &Value,
        f: impl FnOnce(&mut Value) -> T + Send + 'static,
    ) -> Res<Option<T>> {
        let (k, g) = (k.to_owned(), e["generation"].clone());
        self.book(move |b| {
            Ok(b.rows
                .iter_mut()
                .find(|(x, r)| x == &k && r["generation"] == g)
                .map(|(_, r)| f(r)))
        })
        .await
    }
    fn retry_result(&self, k: &str) {
        self.lg3
            .retries
            .lock()
            .unwrap()
            .insert(k.into(), now_ms() + 5000);
    }
    async fn sync_one(&self, k: String, mut e: Value, force: bool) -> Res<()> {
        let lock = self.lg3.lock(format!("result:{k}"));
        let Ok(_guard) = lock.try_lock() else {
            return Ok(());
        };
        if let Some(text) = e["resultNotice"].as_str() {
            if self.notify(k.clone(), text.to_string()) {
                self.book(move |b| {
                    b.rows.retain(|(x, r)| x != &k || r != &e);
                    Ok(())
                })
                .await?;
            }
            return Ok(());
        }
        if !pending(&e)
            || !force
                && self
                    .lg3
                    .retries
                    .lock()
                    .unwrap()
                    .get(&k)
                    .is_some_and(|t| *t > now_ms())
        {
            return Ok(());
        }
        let port = self.lg3.port();
        let recovering = yes(&e["rejection"]) || yes(&e["abandoned"]);
        if !yes(&e["rejection"]) {
            let r = &e["receipt"];
            let mut call = js(&r["call_id"]);
            if call.is_empty() && yes(&r["claim"]) && r.get("run_id").is_some() {
                let path = format!("/v1/items/{}", component(s(&r["claim"]["item_id"])));
                let item = match self.get(&path, Duration::from_secs(4)).await {
                    Ok((200, v)) => proven(&v["data"], r),
                    Err(Fail::NoCredential) => return Ok(()),
                    _ => None,
                };
                let Some(bound) = item else {
                    self.retry_result(&k);
                    return Ok(());
                };
                call = bound;
                let saved = call.clone();
                if self
                    .edit_result(&k, &e, move |x| x["receipt"]["call_id"] = json!(saved))
                    .await?
                    .is_none()
                {
                    return Ok(());
                }
                e["receipt"]["call_id"] = json!(call);
            }
            if call.is_empty() {
                self.retry_result(&k);
                return Ok(());
            }
            let r = &e["receipt"];
            let result = &r["body"]["result"];
            let body = if r.get("run_id").is_some() && yes(&result["steps"]) {
                let Some(encoded) = port.encode(
                    result["outcome"].as_str(),
                    s(&result["body"]["text"]),
                    entries(&result["steps"]),
                ) else {
                    self.retry_result(&k);
                    return Ok(());
                };
                json!({"result":encoded})
            } else {
                r["body"].clone()
            };
            let lock = self.lg3.lock(format!("call:{call}"));
            let _put = lock.lock().await;
            if self
                .edit_result(&k, &e, |x| pending(x) && !yes(&x["rejection"]))
                .await?
                != Some(true)
            {
                return Ok(());
            }
            let response = self
                .request(
                    reqwest::Method::PUT,
                    &format!("/v1/calls/{}/state", component(&call)),
                    Some(&body),
                    r["idem"].as_str(),
                    Duration::from_secs(15),
                )
                .await;
            let (status, j) = match response {
                Ok(v) => v,
                Err(Fail::NoCredential) => return Ok(()),
                Err(_) => {
                    self.retry_result(&k);
                    return Ok(());
                }
            };
            if status == 200 {
                if self
                    .edit_result(&k, &e, |x| x["putStatus"] = json!(200))
                    .await?
                    .is_none()
                {
                    return Ok(());
                }
                let state = &j["data"]["state"];
                let counter =
                    if yes(&r["body"]["state"]) && yes(state) && *state != r["body"]["state"] {
                        &self.lg3.unchanged
                    } else {
                        &self.lg3.put
                    };
                counter.fetch_add(1, Ordering::Relaxed);
                port.settled(s(&r["idem"]), json!({"fate":"took","state":state}));
            } else {
                let code = cut(s(&j["error"]["code"]), 60);
                let permanent = (400..500).contains(&status)
                    && !matches!(status, 401 | 408 | 425 | 429)
                    && !(status == 403 && code == "not_authenticated");
                let said = reason(&j);
                let label = target(r);
                let Some(next) = self
                    .edit_result(&k, &e, move |x| {
                        if permanent {
                            x["refusals"] = json!(x["refusals"].as_u64().unwrap_or(0) + 1)
                        }
                        if status == 404 || permanent && x["refusals"].as_u64().unwrap_or(0) >= 5 {
                            x["putStatus"] = json!(status);
                            x["rejection"] = json!({"putId":call,"said":said,"code":code});
                        } else if (400..500).contains(&status) && x.get("refused").is_none() {
                            x["refused"] = json!(status);
                            tracing::error!(
                                "onsen: {label} result HTTP {status}: {said}; kept for retry"
                            );
                        }
                        x.clone()
                    })
                    .await?
                else {
                    return Ok(());
                };
                e = next;
                if !yes(&e["rejection"]) {
                    self.retry_result(&k);
                    return Ok(());
                }
            }
        }
        if yes(&e["rejection"]) {
            let r = &e["receipt"];
            let bad = &e["rejection"];
            let status = e["putStatus"].as_u64().unwrap_or(404);
            let (idem, id) = (s(&r["idem"]), s(&bad["putId"]));
            if !yes(&e["rejectionLogged"]) {
                tracing::error!(
                    "onsen: rejected {idem} (abandoned {} result HTTP {status}: {})",
                    target(r),
                    s(&bad["said"])
                );
                self.edit_result(&k, &e, |x| x["rejectionLogged"] = json!(true))
                    .await?;
            }
            let (ck, path, entry) = (k.clone(), self.rejected.clone(), e.clone());
            self.book(move |b| {
                if let Some(x) = b.find(&ck).filter(|x| {
                    !yes(&x["released"]) && !yes(&x["completion"]) && yes(&x["receipt"]["claim"])
                }) {
                    let c = &x["receipt"]["claim"];
                    b.bridge
                        .missing(b.db, s(&c["item_id"]), s(&c["claim_id"]))?;
                }
                Ok(())
            })
            .await?;
            let _writing = self.lg3.archive.lock().await;
            let name = k.clone();
            match tokio::task::spawn_blocking(move || archive(&path, &name, &entry, recovering))
                .await?
            {
                Ok(true) => {
                    self.lg3.rejected.fetch_add(1, Ordering::Relaxed);
                    port.skipped(idem,json!({"kind":"c","status":status,"code":bad["code"],"path":format!("/v1/calls/{}/state",component(id))}));
                }
                Ok(false) => (),
                Err(err) => {
                    if !self.lg3.retries.lock().unwrap().contains_key(&k) {
                        tracing::warn!("onsen: could not archive result {idem}: {err}")
                    }
                    self.retry_result(&k);
                    return Ok(());
                }
            }
            let run = r
                .get("run_id")
                .map(|v| format!("（排程 run {}）", js(v)))
                .unwrap_or_default();
            let notice=format!("Call {id}{run} 的回執上傳遭拒 5 次（HTTP {status}），已存入 rejected.jsonl，停止重送。請勿重跑工作。");
            let (ck, nk, g) = (
                k.clone(),
                format!("result-refused:{id}"),
                e["generation"].clone(),
            );
            self.book(move |b| {
                if !b.find(&ck).is_some_and(|x| x["generation"] == g) {
                    return Ok(());
                }
                let x = b.entry(&ck);
                x["archived"] = json!(true);
                remove(x, "rejection");
                if status != 404 {
                    *b.entry(&nk) = json!({"resultNotice":notice})
                }
                Ok(())
            })
            .await?;
            port.settled(
                idem,
                json!({"fate":"refused","status":status,"said":bad["said"]}),
            );
        }
        self.lg3.retries.lock().unwrap().remove(&k);
        self.book(move |b| {
            b.rows.retain_mut(|(x, r)| {
                if x != &k || r["generation"] != e["generation"] {
                    return true;
                }
                remove(r, "abandoned");
                !k.starts_with("fifo:") && !yes(&r["released"])
            });
            Ok(())
        })
        .await
    }
    pub async fn sync_results(&self, force: bool) -> Res<bool> {
        let enabled = self.lg3.port().can_sync() && self.lg3.port().recording();
        let mut ran = HashSet::new();
        for _ in 0..2 {
            let todo = self
                .book(move |b| {
                    if enabled {
                        let mut restore_deferred = false;
                        for (_, e) in &mut b.rows {
                            if let Some(old) = e.get("deferred").cloned() {
                                *e = old;
                                e["generation"] = json!(uuid());
                                restore_deferred = true;
                            }
                        }
                        if restore_deferred {
                            b.recover()?
                        }
                        // A prior daemon could append the only copy to the FIFO.
                        for line in b.binds.fifo.clone() {
                            if line["k"] == "c"
                                && (yes(&line["takeResult"]) || line["r"].get("run_id").is_some())
                            {
                                let r = &line["r"];
                                let k = format!("fifo:{}", s(&r["idem"]));
                                if b.find(&k).is_none() {
                                    b.match_receipt(r);
                                    *b.entry(&k) = json!({"receipt":r,"generation":uuid()})
                                }
                            }
                        }
                    }
                    Ok(b.rows
                        .iter()
                        .filter(|(_, e)| yes(&e["resultNotice"]) || enabled && pending(e))
                        .cloned()
                        .collect::<Vec<_>>())
                })
                .await?;
            let futures = todo
                .into_iter()
                .filter(|(k, _)| ran.insert(k.clone()))
                .map(|(k, e)| self.sync_one(k, e, force));
            for result in futures_util::future::join_all(futures).await {
                result?
            }
            if enabled {
                let released = self.book(|b| b.release()).await?;
                let mut retries = self.lg3.retries.lock().unwrap();
                for k in released {
                    retries.remove(&k);
                }
            }
        }
        self.book(move |b| {
            Ok(b.rows
                .iter()
                .any(|(_, e)| yes(&e["resultNotice"]) || enabled && pending(e)))
        })
        .await
    }
}
