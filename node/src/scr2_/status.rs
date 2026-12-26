//! A31–32. The fast slot is a latency optimization. Only the ordered sender
//! deletes a batch from the node's durable outbox.
use super::*;
use crate::onsen::{code_of, encode, Fail};
use reqwest::Method;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex,
};
const PATH: &str = "/status/batch";
pub struct Facts {
    agent: String,
    beat: i64,
    throttle: i64,
    last_ms: i64,
    key: Value,
    latest: Option<(Value, i64)>,
    pending: Option<i64>,
    heartbeat: Option<i64>,
    pub sent: Value,
    previous: Value,
    first: Value,
    pub save: Option<Value>,
    pub ask: bool,
}
impl Facts {
    pub fn new(conf: &AgentConf, name: &str, previous: Value) -> Self {
        let beat = (conf
            .onsen_status_heartbeat_s
            .filter(|v| v.is_finite() && *v >= 0.)
            .unwrap_or(15.)
            * 1000.) as i64;
        Self {
            agent: name.into(),
            beat,
            throttle: conf.onsen_status_throttle_ms.unwrap_or(1000),
            last_ms: 0,
            key: Value::Null,
            latest: None,
            pending: None,
            heartbeat: None,
            sent: Value::Null,
            previous,
            first: Value::Null,
            save: None,
            ask: false,
        }
    }
    pub fn next(&self) -> Option<i64> {
        self.pending.into_iter().chain(self.heartbeat).min()
    }
    pub fn tick(&mut self, now: i64) -> Option<Value> {
        let (v, t) = self.latest.clone()?;
        if self.pending.is_some_and(|d| d <= now) {
            self.pending = None;
            return self.update(&v, now);
        }
        if self.heartbeat.is_some_and(|d| d <= now) {
            self.heartbeat = None;
            if now - t <= self.beat.max(5000) {
                return self.send(&v, now);
            }
        }
        None
    }
    fn key(v: &Value) -> Value {
        json!([
            v["state"],
            v["detail"],
            v.get("verdict").unwrap_or(&Value::Bool(false))
        ])
    }
    pub fn update(&mut self, v: &Value, now: i64) -> Option<Value> {
        let same = self
            .latest
            .as_ref()
            .is_some_and(|(last, _)| last["last_activity_at"] == v["last_activity_at"]);
        self.latest = Some((v.clone(), now));
        if self.key != Self::key(v) || self.beat > 0 && now - self.last_ms >= self.beat {
            return self.send(v, now);
        }
        // Compare to the most recent send, not the last pending update.
        if self.act() == &v["last_activity_at"] {
            self.pending = None;
            return None;
        }
        let due = self.last_ms.saturating_add(self.throttle);
        if due <= now {
            return self.send(v, now);
        }
        if !same || self.pending.is_none() {
            self.pending = Some(due)
        }
        None
    }
    fn act(&self) -> &Value {
        &self.previous["act"]
    }
    fn send(&mut self, v: &Value, now: i64) -> Option<Value> {
        self.pending = None;
        let ms = now.max(self.last_ms + 1);
        self.last_ms = ms;
        self.key = Self::key(v);
        let mut fact = json!({"idem_key":format!("tg:{}:st:{ms}:{}",self.agent,s(&v["state"])),"agent":self.agent,"state":v["state"],"at":iso(ms),"last_activity_at":v["last_activity_at"]});
        if truth(&v["detail"]) {
            fact["detail"] = v["detail"].clone()
        }
        if self.beat > 0 {
            fact["detail"]["heartbeat_s"] = if self.beat % 1000 == 0 {
                json!(self.beat / 1000)
            } else {
                json!(self.beat as f64 / 1000.)
            }
        }
        if let Some(v) = v.get("verdict") {
            fact["verdict"] = v.clone()
        }
        let first = self.sent.is_null();
        let prev = if first { &self.previous } else { &self.sent };
        let keep = prev["state"] == v["state"] && at(&prev["since"]).is_some();
        let since = if keep {
            prev["since"].clone()
        } else {
            json!(iso(ms))
        };
        self.sent = json!({"state":v["state"],"at":iso(ms),"since":since,"detail":fact.get("detail").cloned().unwrap_or(json!({})),"last_activity_at":or(&v["last_activity_at"],&self.sent["last_activity_at"])});
        if let Some(v) = v.get("verdict") {
            self.sent["verdict"] = v.clone()
        }
        if !keep {
            self.save = Some(json!({"state":v["state"],"since":since}))
        }
        if first {
            self.first = since;
            self.ask = true
        }
        self.previous = json!({"act":v["last_activity_at"]});
        self.heartbeat = (self.beat > 0).then(|| now.saturating_add(self.beat));
        Some(fact)
    }
    pub fn remote(&mut self, r: &Value) {
        let Some(since) = at(&r["since"]).map(iso) else {
            return;
        };
        if r["state"].is_string()
            && r["state"] == self.sent["state"]
            && self.sent["since"] == self.first
            && self.first != since
        {
            self.first = json!(since);
            self.sent["since"] = self.first.clone();
            self.save = Some(json!({"state":r["state"],"since":since}))
        }
    }
}
pub async fn remote(m: &Member) -> Value {
    if let Ok((200, a)) = m
        .get(
            &format!("/status?agent={}", encode(&m.name)),
            Duration::from_secs(10),
        )
        .await
    {
        if let Some(r) = arr(&a["agents"])
            .iter()
            .find(|x| s(&x["agent"]).eq_ignore_ascii_case(&m.name))
        {
            return r.clone();
        }
    }
    Value::Null
}
#[derive(Default)]
pub struct Batch {
    pub on: AtomicBool,
    fast: Mutex<Fast>,
    stats: Mutex<Counters>,
}
#[derive(Default)]
struct Fast {
    busy: bool,
    slot: Option<Value>,
}
#[derive(Default)]
struct Counters {
    recorded: u64,
    sent: u64,
    failed: u64,
    posted: u64,
    duplicates: u64,
    rejected: u64,
}
impl Batch {
    pub fn health(&self) -> Value {
        let c = self.stats.lock().unwrap();
        json!({"status_recorded":c.recorded,"posted":c.posted,"duplicates":c.duplicates,"rejected":c.rejected,"fast_status":{"sent":c.sent,"failed":c.failed}})
    }
}
pub async fn append(m: &Arc<Member>, fact: Value, fast: bool) {
    let name = m.name.clone();
    let body = json!({"k":"s","r":fact}).to_string();
    if m.store
        .call(move |c| {
            c.execute(
                "INSERT INTO outbox(agent,method,path,body,created) VALUES(?1,'POST',?2,?3,?4)",
                rusqlite::params![name, PATH, body, now_ms()],
            )
        })
        .await
        .is_err()
    {
        return;
    }
    m.kick.notify_one();
    let batch = &m.scr2_batch;
    batch.stats.lock().unwrap().recorded += 1;
    if !fast || !batch.on.load(Ordering::Relaxed) {
        return;
    }
    let mut f = batch.fast.lock().unwrap();
    f.slot = Some(fact);
    if f.busy {
        return;
    }
    f.busy = true;
    let m = m.clone();
    tokio::spawn(async move {
        let b = &m.scr2_batch;
        loop {
            let fact = {
                let mut f = b.fast.lock().unwrap();
                let Some(fact) = f.slot.take() else {
                    f.busy = false;
                    return;
                };
                fact
            };
            let res = m
                .request(
                    Method::POST,
                    PATH,
                    Some(&json!({"items":[fact]})),
                    None,
                    Duration::from_secs(5),
                )
                .await;
            if matches!(res, Ok((200..=299, _))) {
                b.stats.lock().unwrap().sent += 1
            } else {
                let mut f = b.fast.lock().unwrap();
                f.busy = false;
                if matches!(res, Err(Fail::NoCredential)) {
                    f.slot = None
                } else {
                    b.stats.lock().unwrap().failed += 1
                }
                return;
            }
        }
    });
}
fn classify(status: u16, a: &Value, n: usize) -> Option<Vec<Result<bool, String>>> {
    if (200..300).contains(&status) && a["results"].as_array().is_some_and(|v| v.len() == n) {
        return Some(
            arr(&a["results"])
                .iter()
                .map(|r| {
                    if r["error"].is_null() && !r["id"].is_null() {
                        Ok(truth(&r["duplicate"]))
                    } else {
                        let reason = if r["error"].is_null() {
                            "no id in the answer".into()
                        } else {
                            js(&r["error"])
                        };
                        let detail = if r["status"].is_null() {
                            String::new()
                        } else {
                            format!(" ({})", js(&r["status"]))
                        };
                        Err(format!("item refused: {}{detail}", slice(&reason, 200)))
                    }
                })
                .collect(),
        );
    }
    if (400..500).contains(&status)
        && !matches!(status, 401 | 408 | 425 | 429)
        && !(status == 403 && code_of(a) == "not_authenticated")
    {
        let e = or(&a["error"], &a["detail"]);
        let reason = if !code_of(a).is_empty() {
            slice(
                &js(or(&e["message"], &e["code"]))
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" "),
                300,
            )
        } else if !a["error"].is_null() {
            slice(&js(&a["error"]), 200)
        } else {
            slice(
                &a.get("detail").cloned().unwrap_or(json!("")).to_string(),
                200,
            )
        };
        return Some(vec![
            Err(format!("{PATH} answered HTTP {status} {reason}"));
            n
        ]);
    }
    None
}
pub async fn drain(m: &Member, id: i64, path: &str, wait: &mut Duration) -> bool {
    if path != PATH {
        return false;
    }
    if !m.scr2_batch.on.load(Ordering::Relaxed) {
        tokio::select! {_=m.kick.notified()=>{},_=tokio::time::sleep(Duration::from_secs(1))=>{}}
        return true;
    }
    if try_run(m, id).await {
        *wait = Duration::from_secs(1)
    } else {
        tokio::time::sleep(*wait).await;
        *wait = (*wait * 2).min(Duration::from_secs(60))
    }
    true
}
async fn try_run(m: &Member, id: i64) -> bool {
    let name = m.name.clone();
    let Ok(run) = m
        .store
        .call(move |c| {
            let mut stmt = c.prepare(
                "SELECT id,path,body FROM outbox WHERE agent=?1 AND id>=?2 ORDER BY id LIMIT 500",
            )?;
            let mut rows = stmt.query(rusqlite::params![name, id])?;
            let mut items = Vec::new();
            while let Some(r) = rows.next()? {
                if r.get::<_, String>(1)? != PATH {
                    break;
                }
                items.push((
                    r.get::<_, i64>(0)?,
                    serde_json::from_str::<Value>(&r.get::<_, String>(2)?).unwrap_or_default(),
                ))
            }
            Ok(items)
        })
        .await
    else {
        return false;
    };
    let Some((end, _)) = run.last() else {
        return true;
    };
    let end = *end;
    let items = run.iter().map(|r| &r.1["r"]).collect::<Vec<_>>();
    let Ok((status, a)) = m
        .request(
            Method::POST,
            PATH,
            Some(&json!({"items":items})),
            None,
            Duration::from_secs(15),
        )
        .await
    else {
        return false;
    };
    let Some(results) = classify(status, &a, run.len()) else {
        return false;
    };
    let mut rejected = String::new();
    {
        let mut c = m.scr2_batch.stats.lock().unwrap();
        for ((_, line), res) in run.into_iter().zip(results) {
            match res {
                Ok(true) => c.duplicates += 1,
                Ok(false) => c.posted += 1,
                Err(reason) => {
                    c.rejected += 1;
                    rejected.push_str(&format!(
                        "{}\n",
                        json!({"at":iso(now_ms()),"why":reason,"line":line})
                    ))
                }
            }
        }
    }
    if !rejected.is_empty() {
        tracing::warn!(
            "{}: Onsen refused {} status facts",
            m.name,
            rejected.lines().count()
        );
        super::append_log(&m.rejected, &rejected).await
    }
    let name = m.name.clone();
    m.store
        .call(move |c| {
            c.execute(
                "DELETE FROM outbox WHERE agent=?1 AND path=?2 AND id BETWEEN ?3 AND ?4",
                rusqlite::params![name, PATH, id, end],
            )
        })
        .await
        .is_ok()
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn change_throttle_since_and_heartbeat() {
        let mut f = Facts::new(&toml::from_str("name='x'").unwrap(), "x", Value::Null);
        let mut v = json!({"state":"busy"});
        let a = f.update(&v, 100).unwrap();
        assert_eq!(a["detail"]["heartbeat_s"], 15);
        v["detail"] = json!({"tool":"Bash"});
        assert!(f.update(&v, 100).is_some());
        v["detail"] = Value::Null;
        assert!(f.update(&v, 150).is_some());
        v["last_activity_at"] = json!(iso(155));
        assert!(f.update(&v, 155).is_none());
        assert!(f.tick(1149).is_none());
        assert!(f.tick(1150).is_some());
        f.remote(&json!({"state":"busy","since":iso(5)}));
        assert_eq!(f.sent["since"], iso(5));
        f.update(&json!({"state":"idle"}), 2000);
        f.remote(&json!({"state":"busy","since":iso(10)}));
        assert_eq!(f.sent["since"], iso(2000));
        assert!(f.tick(17000).is_some());
        assert!(f.tick(32000).is_none());
        let mut f = Facts::new(
            &toml::from_str("name='x'\nonsen_status_heartbeat_s=0").unwrap(),
            "x",
            Value::Null,
        );
        assert!(f.update(&v, 1).unwrap()["detail"]
            .get("heartbeat_s")
            .is_none());
        assert!(f.update(&v, 60000).is_none());
    }
    #[test]
    fn batch_refusals() {
        let a = classify(
            200,
            &json!({"results":[{"id":0},{"error":"bad"},{"id":4,"duplicate":true}]}),
            3,
        )
        .unwrap();
        assert_eq!(a[0], Ok(false));
        assert!(a[1].is_err());
        assert_eq!(a[2], Ok(true));
        assert_eq!(
            classify(404, &Value::Null, 3)
                .unwrap()
                .iter()
                .filter(|x| x.is_err())
                .count(),
            3
        );
        for code in [200, 401, 403, 408, 425, 429, 500] {
            assert!(classify(code, &json!({"error":{"code":"not_authenticated"}}), 1).is_none())
        }
    }
}

#[tokio::test]
async fn fast_replaces_pending_fifo_keeps_all() {
    let mut server = fake::Server::start().await;
    let m = server.member.clone();
    m.scr2_batch.on.store(true, Ordering::Relaxed);
    append(&m, json!("A"), true).await;
    let (_, a, reply) = server.hit().await;
    assert_eq!(a["items"], json!(["A"]));
    for v in ["B", "C"] {
        append(&m, json!(v), true).await
    }
    reply.send((200, json!({}))).unwrap();
    let (_, c, reply) = server.hit().await;
    assert_eq!(c["items"], json!(["C"]));
    reply.send((200, json!({}))).unwrap();
    let task = tokio::spawn(async move { try_run(&m, 1).await });
    let (path, run, reply) = server.hit().await;
    assert_eq!(path, PATH);
    assert_eq!(run["items"], json!(["A", "B", "C"]));
    reply
        .send((200, json!({"results":[{"id":1},{"error":"bad"},{"id":3}]})))
        .unwrap();
    assert!(task.await.unwrap());
    assert_eq!(server.member.scr2_batch.health()["rejected"], 1);
    assert_eq!(
        server
            .member
            .store
            .call(|db| db.query_row("select count(*) from outbox", [], |r| r.get::<_, i64>(0)))
            .await
            .unwrap(),
        0
    )
}
