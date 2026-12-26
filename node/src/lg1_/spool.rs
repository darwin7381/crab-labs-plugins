//! Self Items. Store unacknowledged writes in serial order. Network waits
//! never hold the ledger lock or a transaction.
use super::*;
use crate::onsen::{encode, Member};
use reqwest::Method;
pub(super) const SCHEMA:&str="
CREATE TABLE IF NOT EXISTS lg1_spool(serial INTEGER PRIMARY KEY,agent TEXT NOT NULL,member TEXT NOT NULL,key TEXT NOT NULL,creating INTEGER NOT NULL,line TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS lg1_spool_order ON lg1_spool(agent,member,serial);
CREATE INDEX IF NOT EXISTS lg1_spool_key ON lg1_spool(agent,member,key,creating);
CREATE TABLE IF NOT EXISTS lg1_item_ids(agent TEXT NOT NULL,member TEXT NOT NULL,key TEXT NOT NULL,id TEXT NOT NULL,signature TEXT NOT NULL,PRIMARY KEY(agent,member,key));
CREATE INDEX IF NOT EXISTS lg1_item_id ON lg1_item_ids(agent,member,id);
CREATE TABLE IF NOT EXISTS lg1_rejected(agent TEXT NOT NULL,member TEXT NOT NULL,at TEXT,line TEXT,why TEXT,status INTEGER,code TEXT);";
fn creation(w: &V) -> bool {
    !truth(&w["outcome"]) && !truth(&w["complete"])
}
impl Ledger {
    pub fn written_id(&self, key: &str) -> Res<Option<(String, String)>> {
        Ok(self
            .db
            .query_row(
                "SELECT id,signature FROM lg1_item_ids WHERE agent=? AND member=? AND key=?",
                [&self.agent, &self.member, key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?)
    }
    pub fn pending_create(&self, key: &str) -> Res<bool> {
        Ok(self
            .db
            .prepare_cached(
                "SELECT 1 FROM lg1_spool WHERE agent=? AND member=? AND key=? AND creating=1",
            )?
            .exists([&self.agent, &self.member, key])?)
    }
    pub fn record_item(&self, mut w: V) -> Res<()> {
        let key = strval(&w["key"]);
        let creating = creation(&w);
        if !creating && !truth(&w["id"]) {
            if let Some((id, _)) = self.written_id(&key)? {
                w["id"] = json!(id)
            } else if self.pending_create(&key)? {
                w["pending_create"] = json!(true)
            }
        }
        let resume = w["item"]["kind"] == "resume";
        if resume
            || truth(&w["id"]) && w["outcome"] == "withdrawn" && w["item"]["kind"] == "keepwarm"
        {
            let mut q = self
                .db
                .prepare("SELECT line FROM lg1_spool WHERE agent=? AND member=? ORDER BY serial")?;
            for x in q.query_map([&self.agent, &self.member], |r| r.get::<_, String>(0))? {
                let p = &serde_json::from_str::<V>(&x?)?["r"];
                if truth(&w["id"])
                    && ["id", "outcome", "expected_version"]
                        .iter()
                        .all(|k| w[k] == p[k])
                    || resume
                        && creating
                        && creation(p)
                        && p["key"] == key
                        && p["item"] == w["item"]
                {
                    return Ok(());
                }
            }
        }
        self.db
            .prepare_cached(
                "INSERT INTO lg1_spool(agent,member,key,creating,line) VALUES(?,?,?,?,?)",
            )?
            .execute(params![
                self.agent,
                self.member,
                key,
                creating,
                json!({"k":"item","r":w}).to_string()
            ])
            .map_err(|_| "could not record the Onsen Item")?;
        self.spool_ready.notify_one();
        Ok(())
    }
    fn first(&self) -> Res<Option<(i64, V)>> {
        let row:Option<(i64,String)>=self.db.query_row("SELECT serial,line FROM lg1_spool WHERE agent=? AND member=? ORDER BY serial LIMIT 1",[&self.agent,&self.member],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
        row.map(|(n, t)| Ok((n, serde_json::from_str(&t)?)))
            .transpose()
    }
    pub fn observe_item(&self, row: &V) -> Res<()> {
        if row["from"] == self.member && matches!(s(&row["state"]), "completed" | "cancelled") {
            self.db.execute(
                "DELETE FROM lg1_item_ids WHERE agent=? AND member=? AND id=?",
                [&self.agent, &self.member, s(&row["id"])],
            )?;
        }
        Ok(())
    }
    pub fn rejected_creates(&self) -> Res<Vec<String>> {
        let mut out = vec![];
        let mut q = self
            .db
            .prepare("SELECT line FROM lg1_rejected WHERE agent=? AND member=? ORDER BY rowid")?;
        for t in q.query_map([&self.agent, &self.member], |r| r.get::<_, String>(0))? {
            let v: V = serde_json::from_str(&t?)?;
            if matches!(s(&v["k"]), "item" | "self")
                && v["r"]["item"]["kind"] == "self"
                && creation(&v["r"])
            {
                out.push(js(&v["r"]["key"]))
            }
        }
        Ok(out)
    }
}
type Reply = (u16, V);
pub trait Client: Send + Sync {
    fn request(
        &self,
        method: Method,
        path: String,
        body: Option<V>,
        key: Option<String>,
        timeout: u64,
    ) -> impl std::future::Future<Output = Res<Reply>> + Send;
}
impl Client for Arc<Member> {
    async fn request(
        &self,
        method: Method,
        path: String,
        body: Option<V>,
        key: Option<String>,
        timeout: u64,
    ) -> Res<Reply> {
        self.as_ref()
            .request(
                method,
                &path,
                body.as_ref(),
                key.as_deref(),
                Duration::from_millis(timeout),
            )
            .await
            .map_err(|e| e.to_string().into())
    }
}
pub trait Observer: Send + Sync {
    fn ack(&self, _write: &V, _data: Option<&V>) {}
    fn settled(&self, _key: &str, _id: Option<&str>) {}
    fn may_withdraw(&self, _row: &V) -> bool {
        true
    }
}
impl Observer for () {}
pub struct Sender<C> {
    ledger: Handle,
    client: C,
    member: String,
    check_after: i64,
    last: String,
    pub posted: usize,
    pub observer: Arc<dyn Observer>,
}
fn signature(item: &V) -> String {
    // serde_json uses BTreeMap for objects in this crate. Arrays retain order.
    sha(&item.to_string())
}
fn second(v: &V) -> Option<i64> {
    date(s(v)).map(|ms| ms.div_euclid(1000))
}
impl<C: Client> Sender<C> {
    pub fn new(ledger: Handle, client: C, member: String) -> Self {
        Self {
            ledger,
            client,
            member,
            check_after: 0,
            last: String::new(),
            posted: 0,
            observer: Arc::new(()),
        }
    }
    async fn observe(&self, row: &V) -> Res<()> {
        let v = row.clone();
        self.ledger.call(move |l| l.observe_item(&v)).await
    }
    async fn receipt(&self, key: &str) -> Res<Option<(String, String)>> {
        let k = key.to_string();
        self.ledger.call(move |l| l.written_id(&k)).await
    }
    async fn remember(&self, key: &str, id: &str, sig: String) -> Res<()> {
        let (k, id) = (key.to_string(), id.to_string());
        self.ledger.call(move|l|{
            l.db.execute("INSERT OR REPLACE INTO lg1_item_ids(agent,member,key,id,signature) VALUES(?,?,?,?,?)",params![l.agent,l.member,k,id,sig])?;Ok(())
        }).await
    }
    pub async fn reconcile(&mut self, now: i64) -> Res<()> {
        if now < self.check_after {
            return Ok(());
        }
        self.check_after = now + 15000;
        let last = self.last.clone();
        let next:Option<String>=self.ledger.call(move|l|Ok(l.db.query_row("SELECT id FROM lg1_item_ids WHERE agent=? AND member=? ORDER BY id<=?,id LIMIT 1",params![l.agent,l.member,last],|r|r.get(0)).optional()?)).await?;
        if let Some(id) = next {
            self.last = id.clone();
            let (status, v) = self
                .client
                .request(
                    Method::GET,
                    format!("/v1/items/{}", encode(&id)),
                    None,
                    None,
                    3000,
                )
                .await?;
            if status == 200 {
                self.observe(&v["data"]).await?
            }
        }
        Ok(())
    }
    async fn get(&self, path: &str) -> Res<Reply> {
        self.client
            .request(Method::GET, path.into(), None, None, 10000)
            .await
    }
    async fn legacy(&self, path: &str, item: &V, any: bool) -> Res<Reply> {
        let mut query = format!(
            "{path}?state=all&kind={}&limit=100",
            encode(s(&item["kind"]))
        );
        if !any && truth(&item["session_id"]) {
            query.push_str(&format!("&session_id={}", encode(s(&item["session_id"]))))
        }
        let mut found: Option<V> = None;
        let mut cursor = String::new();
        loop {
            let (status, page) = self.get(&format!("{query}{cursor}")).await?;
            if status != 200 {
                return Ok((status, page));
            }
            for row in page["items"]
                .as_array()
                .ok_or("missing Items on legacy lookup")?
            {
                if row["from"] != self.member
                    || row["kind"] != item["kind"]
                    || !any && row["session_id"] != item["session_id"]
                {
                    continue;
                }
                if row["payload"]["text"] != s(&item["body"]["text"])
                    || row["waiter"] != item["waiter"].as_str().unwrap_or(&self.member)
                    || second(&row["not_before"]) != second(&item["not_before"])
                    || second(&row["deadline"]) != second(&item["deadline"])
                {
                    continue;
                }
                if found.as_ref().is_some_and(|f| f["id"] != row["id"]) {
                    return Ok((409, json!({"error":"ambiguous pre-receipt Item"})));
                }
                found = Some(row.clone());
            }
            if !truth(&page["next_cursor"]) {
                break;
            }
            cursor = format!("&cursor={}", encode(s(&page["next_cursor"])));
        }
        Ok(match found {
            Some(v) => (200, json!({"data":v})),
            None => (204, json!({})),
        })
    }
    pub async fn sync(&self, w: &V) -> Res<Reply> {
        let path = format!("/v1/members/{}/items", encode(&self.member));
        let original = &w["item"];
        let key = s(&w["key"]);
        let receipt = self.receipt(key).await?;
        if creation(w) {
            let mut item = original.clone();
            let first = &original["refs"][0];
            let legacy = item["kind"] == "self"
                && key.starts_with("fu-")
                && first["kind"] == "item"
                && first["value"] == key;
            if legacy {
                item["refs"] = json!(&list(&original["refs"])[1..]);
                remove(&mut item, "waiter")
            }
            let sig = signature(&item);
            if let Some((id, prev)) = receipt {
                if sig != prev {
                    if !legacy || prev != signature(original) {
                        return Ok((
                            409,
                            json!({"error":"Item creation key reused with a different body"}),
                        ));
                    }
                    self.remember(key, &id, sig).await?;
                }
                return Ok((200, json!({"data":{"id":id}})));
            }
            if legacy {
                let found = self.legacy(&path, original, true).await?;
                if found.0 == 200 {
                    self.remember(key, s(&found.1["data"]["id"]), sig).await?;
                    self.observe(&found.1["data"]).await?;
                    return Ok(found);
                }
                if found.0 != 204 {
                    return Ok(found);
                }
            }
            let created = self
                .client
                .request(Method::POST, path, Some(item), Some(key.into()), 10000)
                .await?;
            if (200..300).contains(&created.0) {
                let id = created.1["data"]["id"]
                    .as_str()
                    .filter(|v| !v.is_empty())
                    .ok_or("missing Item id on creation")?;
                self.remember(key, id, sig).await?;
                self.observe(&created.1["data"]).await?
            }
            return Ok(created);
        }
        let id = match w["id"]
            .as_str()
            .map(str::to_owned)
            .or(receipt.map(|p| p.0))
            .filter(|x| !x.is_empty())
        {
            Some(id) => id,
            None if truth(&w["pending_create"]) => return Ok((204, json!({}))),
            None => {
                let found = self.legacy(&path, original, false).await?;
                if found.0 != 200 {
                    return Ok(found);
                }
                let id = js(&found.1["data"]["id"]);
                self.remember(key, &id, signature(original)).await?;
                id
            }
        };
        let path = format!("/v1/items/{}", encode(&id));
        let current = self.get(&path).await?;
        let row = &current.1["data"];
        if current.0 != 200 {
            return Ok(current);
        }
        if row["state"] != "waiting" {
            self.observe(row).await?;
            return Ok(current);
        }
        if !w["expected_version"].is_null() && w["expected_version"] != row["version"] {
            return Ok(current);
        }
        let outcome = w["outcome"].as_str().unwrap_or("completed");
        if original["kind"] == "keepwarm"
            && outcome == "withdrawn"
            && !self.observer.may_withdraw(row)
        {
            return Ok(current);
        }
        let result = self
            .client
            .request(
                Method::DELETE,
                path.clone(),
                Some(json!({"expected_version":row["version"],"outcome":outcome})),
                None,
                10000,
            )
            .await?;
        if result.0 != 409 {
            if result.0 == 200 {
                self.observe(&result.1["data"]).await?
            }
            return Ok(result);
        }
        let latest = self.get(&path).await?;
        if latest.0 == 200 {
            self.observe(&latest.1["data"]).await?;
            if latest.1["data"]["state"] == "waiting" {
                return Ok(if latest.1["data"]["version"] == row["version"] {
                    result
                } else {
                    (503, result.1)
                });
            }
        }
        Ok(latest)
    }
    pub async fn step(&mut self) -> Res<bool> {
        let Some((serial, line)) = self
            .ledger
            .call(|l| {
                if l.stopping || l.failed {
                    Ok(None)
                } else {
                    l.first()
                }
            })
            .await?
        else {
            return Ok(false);
        };
        let w = &line["r"];
        let (status, v) = self.sync(w).await.unwrap_or((0, V::Null));
        let ok = (200..300).contains(&status);
        let code = cut(s(&v["error"]["code"]), 60).to_string();
        if ok {
            self.posted += 1
        } else if !(400..500).contains(&status)
            || matches!(status, 401 | 408 | 425 | 429)
            || status == 403 && code == "not_authenticated"
        {
            return Ok(false);
        } else {
            let e = if v["error"].is_null() {
                &v["detail"]
            } else {
                &v["error"]
            };
            let said = if e.is_object() {
                e["message"]
                    .as_str()
                    .or(e["code"].as_str())
                    .map(str::to_string)
                    .unwrap_or_else(|| e.to_string())
            } else {
                strval(e)
            };
            let said = flat(&said);
            let why = format!(
                "{} Item: HTTP {status} {}",
                s(&w["item"]["kind"]),
                if said.is_empty() {
                    "no reason given"
                } else {
                    cut(&said, 300)
                }
            );
            let raw = line.to_string();
            self.ledger
                .call(move |l| {
                    l.db.execute(
                        "INSERT INTO lg1_rejected VALUES(?,?,?,?,?,?,?)",
                        params![l.agent, l.member, iso(l.now()), raw, why, status, code],
                    )?;
                    Ok(())
                })
                .await?;
        }
        self.observer.ack(w, ok.then_some(&v["data"]));
        if creation(w) {
            let key = s(&w["key"]);
            let id = if ok {
                v["data"]["id"].as_str().map(String::from)
            } else {
                self.receipt(key).await?.map(|p| p.0)
            };
            self.observer.settled(key, id.as_deref())
        }
        self.ledger
            .call(move |l| {
                l.db.execute(
                    "DELETE FROM lg1_spool WHERE agent=? AND member=? AND serial=?",
                    params![l.agent, l.member, serial],
                )?;
                Ok(true)
            })
            .await
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[derive(Default)]
    struct Fake {
        calls: Mutex<Vec<(Method, String, Option<V>, Option<String>)>>,
        answers: Mutex<std::collections::VecDeque<Reply>>,
    }
    impl Client for Fake {
        async fn request(
            &self,
            m: Method,
            path: String,
            b: Option<V>,
            k: Option<String>,
            _: u64,
        ) -> Res<Reply> {
            self.calls.lock().unwrap().push((m, path, b, k));
            self.answers
                .lock()
                .unwrap()
                .pop_front()
                .ok_or_else(|| "offline".into())
        }
    }
    fn write() -> V {
        json!({"key":"cm","item":{"kind":"self","refs":[],"body":{"text":"ping"},"session_id":"main","waiter":"eve","not_before":"2026-12-11T00:00:00.000Z"}})
    }
    fn sender(lab: &Lab, answers: Vec<Reply>) -> Sender<Fake> {
        Sender::new(
            Handle(Arc::new(Mutex::new(lab.open()))),
            Fake {
                answers: Mutex::new(answers.into()),
                ..Default::default()
            },
            "test".into(),
        )
    }
    fn waiting() -> V {
        json!({"id":"i","state":"waiting","kind":"self","from":"test","session_id":"main","waiter":"eve","payload":{"text":"ping"},"not_before":"2026-12-11T00:00:00.321Z","version":3})
    }
    #[tokio::test]
    async fn disconnected_restart_and_idempotent_replay() {
        let lab = Lab::new();
        let w = write();
        let mut f = sender(&lab, vec![]);
        f.ledger.0.lock().unwrap().record_item(w.clone()).unwrap();
        assert!(!f.step().await.unwrap());
        f.ledger
            .0
            .lock()
            .unwrap()
            .record_item(merge(w.clone(), &json!({"complete":true})))
            .unwrap();
        drop(f);
        let mut f = sender(
            &lab,
            vec![
                (201, json!({"data":{"id":"i"}})),
                (200, json!({"data":waiting()})),
                (
                    200,
                    json!({"data":{"from":"test","id":"i","state":"completed"}}),
                ),
            ],
        );
        assert!(f.step().await.unwrap());
        assert_eq!(f.sync(&w).await.unwrap().0, 200);
        assert_eq!(
            f.sync(&merge(w, &json!({"item":{"kind":"self"}})))
                .await
                .unwrap()
                .0,
            409
        );
        assert!(f.step().await.unwrap());
        assert!(!f.step().await.unwrap());
        assert!(f.receipt("cm").await.unwrap().is_none());
        let calls = f.client.calls.lock().unwrap();
        assert_eq!(calls.len(), 3);
        assert_eq!(calls[0].3.as_deref(), Some("cm"));
        assert_eq!(calls[2].0, Method::DELETE);
        assert_eq!(calls[2].1, "/v1/items/i");
        assert_eq!(
            calls[2].2,
            Some(json!({"outcome":"completed","expected_version":3}))
        );
    }
    #[tokio::test]
    async fn legacy_close_and_racing_edit() {
        let lab = Lab::new();
        let f = sender(
            &lab,
            vec![
                (200, json!({"items":[waiting()]})),
                (200, json!({"data":waiting()})),
                (409, json!({})),
                (200, json!({"data":{"version":4,"state":"waiting"}})),
            ],
        );
        assert_eq!(
            f.sync(&merge(write(), &json!({"complete":true})))
                .await
                .unwrap()
                .0,
            503
        );
        let calls = f.client.calls.lock().unwrap();
        assert!(calls[0].1.ends_with("&session_id=main"));
        assert!(!calls.iter().any(|c| c.0 == Method::POST));
    }
    #[tokio::test]
    async fn legacy_followup() {
        let lab = Lab::new();
        let f = sender(
            &lab,
            vec![
                (200, json!({"items":[]})),
                (201, json!({"data":{"id":"i"}})),
            ],
        );
        let mut w = write();
        w["key"] = json!("fu-1");
        w["item"]["refs"] = json!([{"kind":"item","value":"fu-1"},{"kind":"item","value":"i"}]);
        assert_eq!(f.sync(&w).await.unwrap().0, 201);
        let calls = f.client.calls.lock().unwrap();
        assert!(!calls[0].1.contains("session_id"));
        let body = calls[1].2.as_ref().unwrap();
        assert_eq!(body["refs"], json!([{"kind":"item","value":"i"}]));
        assert!(body.get("waiter").is_none());
    }
}
