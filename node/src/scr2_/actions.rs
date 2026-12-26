//! A36–37. Each handle has its own operation queue. A tail marker observes
//! every operation queued before it, even when creation is still in flight.
use super::*;
use crate::onsen::{encode, Fail};
use reqwest::Method;
use std::collections::VecDeque;
use tokio::sync::oneshot;

pub fn line(t: &str, n: usize) -> String {
    let t = t.split_whitespace().collect::<Vec<_>>().join(" ");
    if t.encode_utf16().count() > n {
        format!("{}…", slice(&t, n - 1))
    } else {
        t
    }
}
fn body(a: &Value) -> Option<Value> {
    let options = arr(&a["options"]);
    let summary = line(s(&a["summary"]), 200);
    if arr(&a["assignees"]).is_empty()
        || options.is_empty()
        || options.len() > 10
        || summary.is_empty()
    {
        return None;
    }
    let options=options.iter().map(|v|json!({"id":v["id"],"label":nonempty(line(s(&v["label"]),80)).unwrap_or_else(||js(&v["id"]))})).collect::<Vec<_>>();
    let mut b = json!({"source":a["source"],"assignees":a["assignees"],"summary":summary,"options":options});
    if let Some(k) = a.get("menu_kind") {
        b["menu_kind"] = k.clone()
    }
    if truth(&a["session_id"]) {
        b["session_id"] = json!(slice(&js(&a["session_id"]), 120))
    }
    if truth(&a["body"]) {
        let text = s(&a["body"]);
        b["body"] = json!({"format":"markdown","text":if text.encode_utf16().count()>4000{format!("{}…",slice(text,3999))}else{text.into()}})
    }
    if truth(&a["expires_at"]) {
        b["expires_at"] = a["expires_at"].clone();
        if !truth(&a["resolved"]) {
            if let Some(note) = nonempty(line(s(&a["expiry_note"]), 2000)) {
                b["expiry_note"] = json!(note)
            }
        }
    }
    let r = &a["resolved"];
    if truth(r) {
        merge(
            &mut b,
            &json!({"state":"resolved","selected_option_id":r["option_id"],"resolved_by":r["by"]}),
        );
        for (k, new) in [("at", "resolved_at"), ("opened_at", "opened_at")] {
            if truth(&r[k]) {
                b[new] = r[k].clone()
            }
        }
    }
    Some(b)
}
#[derive(Clone, Default)]
pub struct Data {
    pub id: Option<String>,
    pub version: i64,
    pub state: String,
    pub applied_at: Value,
    pub selected: Value,
    pub assignees: Vec<String>,
    pub source: Option<String>,
    pub menu: Option<String>,
}
impl Data {
    pub fn assignee(&self, who: &str) -> String {
        if !who.is_empty() && self.assignees.iter().any(|s| s == who) {
            return who.into();
        }
        self.assignees
            .first()
            .cloned()
            .unwrap_or_else(|| if who.is_empty() { "joey" } else { who }.into())
    }
}
enum Op {
    Create(Value),
    Join(Vec<String>),
    Resolve(String, String, Option<String>, bool),
    Cancel(String),
    Applied(Value),
    Tail(oneshot::Sender<()>),
}
pub struct Handle {
    pub key: String,
    pub made: i64,
    data: Mutex<Data>,
    tx: mpsc::UnboundedSender<Op>,
}
pub type H = Arc<Handle>;
impl Handle {
    pub fn read(&self) -> Data {
        self.data.lock().unwrap().clone()
    }
    pub async fn tail(&self) {
        let (tx, rx) = oneshot::channel();
        let _ = self.tx.send(Op::Tail(tx));
        let _ = rx.await;
    }
    pub fn cancel(&self, why: &str) {
        let _ = self.tx.send(Op::Cancel(why.into()));
    }
    pub fn join(&self, people: Vec<String>) {
        let _ = self.tx.send(Op::Join(people));
    }
    pub fn resolve(&self, option: &str, by: &str, at: Option<&str>, as_is: bool) {
        let _ = self.tx.send(Op::Resolve(
            option.into(),
            by.into(),
            at.map(String::from),
            as_is,
        ));
    }
    pub fn applied(&self, o: Value) {
        let _ = self.tx.send(Op::Applied(o));
    }
}
#[derive(Default)]
struct Index {
    keys: VecDeque<H>,
    ids: HashMap<String, H>,
}
pub struct Actions {
    pub member: Arc<Member>,
    owner: Option<String>,
    memo: Mutex<(i64, Option<String>)>,
    index: Mutex<Index>,
    stats: Mutex<Value>,
    warn: Mutex<i64>,
    pub retry: OnceLock<fn()>,
    pub access: OnceLock<PathBuf>,
    pub owner_reader: OnceLock<Arc<dyn Fn() -> Option<String> + Send + Sync>>,
}
impl Actions {
    pub fn new(m: Arc<Member>, owner: Option<String>) -> Arc<Self> {
        Arc::new(Self {
            member: m,
            owner,
            memo: Mutex::default(),
            index: Mutex::default(),
            stats: Mutex::new(
                json!({"on":true,"created":0,"resolved":0,"applied":0,"cancelled":0,"conflicts":0,"failed":0,"skipped":0,"last_error":null}),
            ),
            warn: Mutex::default(),
            retry: OnceLock::new(),
            access: OnceLock::new(),
            owner_reader: OnceLock::new(),
        })
    }
    pub fn askees(&self) -> Vec<String> {
        self.owner_reader
            .get()
            .map(|f| f())
            .unwrap_or_else(|| self.owner.clone())
            .and_then(|t| nonempty(t.trim().into()))
            .or_else(|| access_owner(self.access.get()?))
            .into_iter()
            .collect()
    }
    pub fn main_person(&self, now: i64) -> Option<String> {
        let mut m = self.memo.lock().unwrap();
        if now - m.0 > 5000 {
            if let Ok(v) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.askees()))
            {
                m.1 = v.first().cloned()
            }
            m.0 = now
        }
        m.1.clone()
    }
    fn inc(&self, k: &str) {
        let mut st = self.stats.lock().unwrap();
        st[k] = json!(st[k].as_u64().unwrap_or(0) + 1)
    }
    pub fn health(&self) -> Value {
        let mut st = self.stats.lock().unwrap().clone();
        st["followed"] = json!(self.index.lock().unwrap().keys.len());
        st
    }
    fn make(self: &Arc<Self>, key: String, data: Data) -> H {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let h = Arc::new(Handle {
            key,
            made: now_ms(),
            data: Mutex::new(data),
            tx,
        });
        let (weak, wh) = (Arc::downgrade(self), Arc::downgrade(&h));
        tokio::spawn(async move {
            while let Some(op) = rx.recv().await {
                let (Some(a), Some(h)) = (weak.upgrade(), wh.upgrade()) else {
                    break;
                };
                a.run(&h, op).await
            }
        });
        let mut index = self.index.lock().unwrap();
        if let Some(id) = h.read().id {
            index.ids.insert(id, h.clone());
        }
        if let Some(slot) = index.keys.iter_mut().find(|x| x.key == h.key) {
            *slot = h.clone()
        } else {
            index.keys.push_back(h.clone())
        }
        while index.keys.len() > 500 {
            let old = index.keys.pop_front().unwrap();
            if let Some(id) = old.read().id {
                if index.ids.get(&id).is_some_and(|v| Arc::ptr_eq(v, &old)) {
                    index.ids.remove(&id);
                }
            }
        }
        h
    }
    pub fn open(self: &Arc<Self>, a: Value, key: String) -> Option<H> {
        let Some(b) = body(&a) else {
            self.inc("skipped");
            tracing::info!("onsen action: not made (invalid fields)");
            return None;
        };
        let h = self.make(
            key,
            Data {
                source: a["source"].as_str().map(String::from),
                menu: a["menu_kind"].as_str().map(String::from),
                assignees: arr(&a["assignees"]).iter().map(js).collect(),
                state: "pending".into(),
                ..Default::default()
            },
        );
        let _ = h.tx.send(Op::Create(b));
        Some(h)
    }
    fn take(&self, h: &H, d: &Value) {
        let mut index = self.index.lock().unwrap();
        let mut data = h.data.lock().unwrap();
        if data.id.is_none() && !d["id"].is_null() {
            let id = js(&d["id"]);
            data.id = Some(id.clone());
            index.ids.insert(id, h.clone());
        }
        if let Some(v) = d["version"].as_i64() {
            data.version = v
        }
        if let Some(v) = d["state"].as_str() {
            data.state = v.into()
        }
        if let Some(v) = d.get("applied_at") {
            data.applied_at = v.clone()
        }
        if let Some(v) = d.get("selected_option_id") {
            data.selected = v.clone()
        }
        if let Some(list) = d["assignees"]
            .as_array()
            .filter(|v| v.iter().all(Value::is_string))
        {
            data.assignees = list.iter().map(js).collect()
        }
        if data.source.is_none() && matches!(s(&d["source"]), "permission" | "menu") {
            data.source = Some(js(&d["source"]))
        }
        if data.menu.is_none() {
            data.menu = d["menu_kind"].as_str().map(String::from)
        }
    }
    pub fn find(&self, key: Option<&str>, id: Option<&str>) -> Option<H> {
        let i = self.index.lock().unwrap();
        i.keys
            .iter()
            .find(|h| Some(h.key.as_str()) == key)
            .or_else(|| i.ids.get(id?))
            .cloned()
    }
    pub fn newest_permission(&self) -> Option<String> {
        self.index
            .lock()
            .unwrap()
            .keys
            .iter()
            .filter_map(|h| {
                let d = h.read();
                (d.state == "open" && d.source.as_deref() == Some("permission"))
                    .then_some((h.made, d.id?))
            })
            .max_by_key(|x| x.0)
            .map(|x| x.1)
    }
    pub async fn wait_creation(&self, id: &str) {
        use futures_util::StreamExt;
        if self.find(None, Some(id)).is_some() {
            return;
        }
        let mut pending = futures_util::stream::FuturesUnordered::new();
        for h in self.index.lock().unwrap().keys.iter() {
            let d = h.read();
            if d.id.is_none() && d.state == "pending" {
                let h = h.clone();
                pending.push(async move {
                    h.tail().await;
                    h.read().id
                });
            }
        }
        while let Some(v) = pending.next().await {
            if v.as_deref() == Some(id) {
                break;
            }
        }
    }
    pub fn adopt(self: &Arc<Self>, id: &str, version: i64, key: Option<&str>) -> H {
        if let Some(h) = self.find(None, Some(id)).or_else(|| self.find(key, None)) {
            let mut index = self.index.lock().unwrap();
            let mut d = h.data.lock().unwrap();
            if d.id.is_none() {
                d.id = Some(id.into());
                index.ids.insert(id.into(), h.clone());
            }
            d.version = d.version.max(version);
            drop(d);
            return h;
        }
        self.make(
            key.map(String::from)
                .unwrap_or_else(|| format!("adopted:{id}")),
            Data {
                id: Some(id.into()),
                state: "open".into(),
                version,
                ..Default::default()
            },
        )
    }
    pub fn adopt_data(self: &Arc<Self>, d: &Value, prefix: &str) -> H {
        let id = js(&d["id"]);
        let h = self.adopt(
            &id,
            d["version"].as_i64().filter(|v| *v != 0).unwrap_or(1),
            Some(&format!("{prefix}{id}")),
        );
        self.take(&h, d);
        h
    }
    pub async fn list(&self) -> Vec<Value> {
        let path = format!(
            "/v1/actions?requested_by={}&state=open",
            encode(&self.member.name)
        );
        if let Ok((200, v)) = self.member.get(&path, Duration::from_secs(3)).await {
            return arr(&v["items"])
                .iter()
                .filter(|x| x["state"] == "open" && test(r"^\d{1,18}$", &js(&x["id"])))
                .cloned()
                .collect();
        }
        Vec::new()
    }
    pub async fn find_open(
        self: &Arc<Self>,
        pred: impl Fn(&Value) -> bool,
        prefix: &str,
    ) -> Option<H> {
        self.list()
            .await
            .iter()
            .filter(|d| pred(d))
            .max_by_key(|d| js(&d["id"]).parse::<u64>().unwrap_or_default())
            .map(|d| self.adopt_data(d, prefix))
    }
    pub async fn resolver(&self, id: &str) -> Option<String> {
        let (200, v) = self
            .member
            .get(&format!("/v1/actions/{id}"), Duration::from_secs(3))
            .await
            .ok()?
        else {
            return None;
        };
        v["data"]["resolved_by"].as_str().map(String::from)
    }
    async fn call(&self, path: &str, b: Option<&Value>, key: Option<&str>) -> (u16, Value) {
        let mut last = (0, Value::Null);
        for ms in [0, 1000, 4000] {
            if ms != 0 {
                tokio::time::sleep(Duration::from_millis(ms)).await;
                if let Some(f) = self.retry.get() {
                    f()
                }
            }
            match self
                .member
                .request(
                    if b.is_some() {
                        Method::POST
                    } else {
                        Method::GET
                    },
                    path,
                    b,
                    key,
                    Duration::from_secs(5),
                )
                .await
            {
                Ok((status, v)) => {
                    last = (status, v);
                    if status < 500 && status != 429 {
                        break;
                    }
                }
                Err(Fail::NoCredential) => {
                    let mut t = self.warn.lock().unwrap();
                    if now_ms() - *t > 3600000 {
                        *t = now_ms();
                        tracing::warn!(
                            "onsen action: no mesh credential; Actions are not reported to Onsen"
                        )
                    }
                    return (0, Value::Null);
                }
                Err(e) => {
                    if last.0 == 0 {
                        last.1 = json!(slice(&e.to_string(), 160))
                    }
                }
            }
        }
        last
    }
    fn fail(&self, what: &str, (status, r): (u16, Value)) {
        self.inc("failed");
        let e = &r["error"];
        let detail = if status == 0 {
            r.as_str().unwrap_or("no answer").to_owned()
        } else {
            let msg = if e.is_object() {
                format!("{} {}", s(&e["code"]), line(s(&e["message"]), 140))
                    .trim()
                    .to_owned()
            } else {
                line(s(&r["detail"]), 140)
            };
            format!("HTTP {status} {msg}")
        };
        self.stats.lock().unwrap()["last_error"] = json!(slice(&format!("{what}: {detail}"), 200))
    }
    async fn run(&self, h: &H, op: Op) {
        let d = h.read();
        let (verb, answer) = match op {
            Op::Tail(tx) => {
                let _ = tx.send(());
                return;
            }
            Op::Applied(_evidence) => return, // A37. The taken control's claim carries applied_at.
            Op::Create(body) => {
                let r = self.call("/v1/actions", Some(&body), Some(&h.key)).await;
                if matches!(r.0, 200 | 201) && !r.1["data"]["id"].is_null() {
                    self.take(h, &r.1["data"]);
                    self.inc("created")
                } else {
                    h.data.lock().unwrap().state = "failed".into();
                    self.fail(&format!("create {}", h.key), r)
                }
                return;
            }
            _ if d.id.is_none() => return,
            Op::Join(people) => {
                if d.state != "open" || people.iter().all(|p| d.assignees.contains(p)) {
                    return;
                }
                (
                    "join",
                    self.call(
                        "/v1/actions",
                        Some(&json!({"action_id":d.id,"assignees":people})),
                        None,
                    )
                    .await,
                )
            }
            Op::Resolve(option, by, time, as_is) => {
                let who = if as_is { by } else { d.assignee(&by) };
                let mut b =
                    json!({"option_id":option,"resolved_by":who,"expected_version":d.version});
                if let Some(t) = time.filter(|v| !v.is_empty()) {
                    b["at"] = json!(t)
                }
                (
                    "resolve",
                    self.call(
                        &format!("/v1/actions/{}/resolve", d.id.as_ref().unwrap()),
                        Some(&b),
                        None,
                    )
                    .await,
                )
            }
            Op::Cancel(reason) => {
                if matches!(d.state.as_str(), "cancelled" | "expired") || truth(&d.applied_at) {
                    return;
                }
                let path = format!("/v1/actions/{}", d.id.as_ref().unwrap());
                let cancel = format!("{path}/cancel");
                let why = line(&reason, 300);
                let mut b = json!({"expected_version":d.version,"reason":why,"note":why});
                let mut r = self.call(&cancel, Some(&b), None).await;
                if r.0 == 409 {
                    if let (200, g) = self.call(&path, None, None).await {
                        let fresh = &g["data"];
                        if truth(fresh) {
                            self.take(h, fresh);
                            if (fresh["state"] == "open"
                                || fresh["state"] == "resolved" && !truth(&fresh["applied_at"]))
                                && num(&fresh["version"]) != d.version as f64
                            {
                                b["expected_version"] = json!(h.read().version);
                                r = self.call(&cancel, Some(&b), None).await
                            }
                        }
                    }
                }
                ("cancel", r)
            }
        };
        match answer.0 {
            200 => {
                self.take(h, &answer.1["data"]);
                if verb != "join" {
                    self.inc(if verb == "cancel" {
                        "cancelled"
                    } else {
                        "resolved"
                    })
                }
            }
            409 => self.inc("conflicts"),
            _ => self.fail(&format!("{verb} {}", d.id.unwrap()), answer),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn new() -> Value {
        json!({"source":"menu","assignees":["a"],"summary":"  Test\n ask ","menu_kind":null,"options":[{"id":"1","label":"A\nB"},{"id":"2","label":"  "}],"body":"test","expires_at":iso(2),"expiry_note":" hi "})
    }
    #[test]
    fn exact_shape() {
        let mut a = new();
        let b = body(&a).unwrap();
        assert_eq!(b["summary"], "Test ask");
        assert_eq!(b["options"][0]["label"], "A B");
        assert_eq!(b["options"][1]["label"], "2");
        assert_eq!(b["expiry_note"], "hi");
        a["resolved"] = json!({"by":"duty-officer","option_id":"1","at":iso(3),"opened_at":iso(1)});
        let b = body(&a).unwrap();
        assert_eq!(b["resolved_at"], iso(3));
        assert_eq!(b["opened_at"], iso(1));
        assert!(b.get("expiry_note").is_none())
    }
    #[tokio::test]
    async fn creation_join_resolve_conflict_cancel() {
        let mut f = fake::Server::start().await;
        let a = Actions::new(f.member.clone(), Some("a".into()));
        let h = a.open(new(), "k".into()).unwrap();
        h.join(vec!["a".into(), "b".into()]);
        for (status, v) in [
            (201, json!({"id":17,"version":1,"state":"open"})),
            (
                200,
                json!({"id":17,"state":"open","version":2,"assignees":["a","b"]}),
            ),
        ] {
            let (path, b, reply) = f.hit().await;
            assert_eq!(path, "/v1/actions");
            if status == 200 {
                assert_eq!(b["action_id"], "17")
            }
            reply.send((status, json!({"data":v}))).unwrap();
        }
        h.tail().await;
        assert_eq!(h.read().version, 2);
        h.resolve("1", "b", None, false);
        h.cancel("gone");
        for (suffix, status, v) in [
            ("/resolve", 200, json!({"state":"resolved"})),
            ("/cancel", 409, Value::Null),
            ("", 200, json!({"state":"resolved","version":3})),
            ("/cancel", 200, json!({"state":"cancelled"})),
        ] {
            let (path, b, reply) = f.hit().await;
            assert_eq!(path, format!("/v1/actions/17{suffix}"));
            if suffix == "/cancel" && status == 200 {
                assert_eq!(b["expected_version"], 3)
            }
            reply.send((status, json!({"data":v}))).unwrap();
        }
        h.tail().await;
        assert_eq!(h.read().state, "cancelled");
        assert_eq!(a.health()["applied"], 0);
    }
    #[tokio::test]
    async fn retry_and_permanent() {
        let mut f = fake::Server::start().await;
        let a = Actions::new(f.member.clone(), None);
        let h = a.open(new(), "k".into()).unwrap();
        for code in [503, 429, 201] {
            let (_, _, tx) = tokio::time::timeout(Duration::from_secs(8), f.hit())
                .await
                .unwrap();
            tx.send((code, json!({"data":{"id":1,"state":"open"}})))
                .unwrap()
        }
        h.tail().await;
        assert_eq!(h.read().id.as_deref(), Some("1"));
        let h = a.open(new(), "no".into()).unwrap();
        let (_, _, reply) = f.hit().await;
        reply.send((400, json!({}))).unwrap();
        h.tail().await;
        assert_eq!(h.read().state, "failed")
    }
}

pub fn access_owner(path: &Path) -> Option<String> {
    let data: Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    let allow = arr(&data["allowFrom"]);
    data["alertTo"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(allow)
        .iter()
        .filter(|id| allow.contains(id))
        .find_map(|id| match js(id).as_str() {
            "1828173984" => Some("joey".into()),
            "6736970916" => Some("joey-test".into()),
            _ => None,
        })
}
