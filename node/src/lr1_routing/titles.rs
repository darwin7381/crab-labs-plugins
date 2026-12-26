//! A15. Thread titles, topic bookkeeping and coalesced member lookups.
use super::{
    pattern::{find, has, replace},
    state::{dm, State, TITLE_V},
    *,
};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
fn first(t: &str) -> &str {
    t.split('\n')
        .map(str::trim)
        .find(|t| !t.is_empty())
        .unwrap_or_default()
}
pub fn title_of(t: &str) -> String {
    first(t).chars().take(80).collect()
}
pub fn normalize(t: &str) -> String {
    t.split_whitespace().collect::<Vec<_>>().join(" ")
}
pub fn preview(t: &str) -> String {
    normalize(t).chars().take(80).collect()
}
pub fn title(kk: &str, key: &str, it: &V) -> String {
    let text = s(&it["text"]);
    let line = first(text);
    match kk {
        "schedule" => {
            let name = find(r"(?i)^\[scheduled\]\[([^\]\n]*)\]", text.trim_start())
                .map(|m| m.g(1).trim())
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("#{key}"));
            preview(&format!("排程 {name}"))
        }
        "ticket" => {
            let t = find(
                r"(?i)^\[board\]\[WO-(\d+)\](?:\[OP-[^\]]*\])?\s*(.*)$",
                line,
            )
            .filter(|m| m.g(1) == key)
            .and_then(|m| m.g(2).split_once('：'))
            .map(|(_, v)| v.trim())
            .unwrap_or_default();
            preview(&format!("WO-{key} {t}"))
        }
        "incident" => preview(&format!("事故 {}", replace(r"#\d+$", key, "").trim())),
        "tg" => {
            let m = find(r"^tg:([^:]*)(?::(.+))?$", key);
            if m.as_ref().is_some_and(|m| m.g(1).starts_with('-')) {
                return title_of(text);
            }
            let topic = m.map(|m| m.g(2)).unwrap_or_default();
            let person = s(&it["person"]).trim();
            let who = if person.is_empty() { "Joey" } else { person };
            let suffix = if topic.is_empty() {
                String::new()
            } else {
                let name = s(&it["topic_name"]).trim();
                if name.is_empty() {
                    format!("／#{topic}")
                } else {
                    format!("／{name}")
                }
            };
            preview(&format!("{who} 私訊{suffix}"))
        }
        _ if kk == "mail" || kk != "peer_call" && it["kind"] == "peer_mail" => {
            let t = s(&it["title"]).trim();
            let name = if t.is_empty() {
                replace(r"^【(?:回信|信)】\s*", line, "")
            } else {
                t.into()
            };
            if name.trim().is_empty() {
                title_of(text)
            } else {
                preview(&name)
            }
        }
        _ if kk == "peer_call" || it["kind"] == "peer_call" => {
            let from = s(&it["from"]).trim();
            if from.is_empty() {
                return preview(&title_of(text));
            }
            let t = replace(r"^\s*因為：\s*", text, "");
            let body = first(&t);
            let sentence = body
                [..find(r"[。！？!?]|\.(?=\s)", body).map_or(body.len(), |m| m.start)]
                .trim()
                .chars()
                .take(30)
                .collect::<String>();
            preview(&if sentence.is_empty() {
                from.into()
            } else {
                format!("{from}：{sentence}")
            })
        }
        _ => title_of(text),
    }
}
pub fn topic_id(v: &V) -> Option<i64> {
    let t = string(v);
    let t = t.trim();
    let t = t.strip_prefix('#').unwrap_or(t);
    if !t.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    t.parse()
        .ok()
        .filter(|n| (1..=9007199254740991).contains(n))
}
type Lookup = Arc<
    dyn Fn(String) -> std::pin::Pin<Box<dyn std::future::Future<Output = Option<V>> + Send>>
        + Send
        + Sync,
>;
#[derive(Default)]
struct Records {
    members: HashMap<String, (String, Option<String>, i64)>,
    pending: HashMap<String, tokio::sync::watch::Receiver<bool>>,
    warned: HashSet<String>,
}
#[derive(Clone)]
pub struct MemberNames {
    records: Arc<Mutex<Records>>,
    get: Lookup,
    changed: Arc<dyn Fn() + Send + Sync>,
}
impl MemberNames {
    pub fn new(get: Lookup, changed: Arc<dyn Fn() + Send + Sync>) -> Self {
        Self {
            records: Default::default(),
            get,
            changed,
        }
    }
    pub fn connect(
        member: Arc<crate::onsen::Member>,
        slot: &audit::Slot,
        instance: String,
    ) -> Self {
        let get: Lookup = Arc::new(move |name| {
            let m = member.clone();
            Box::pin(async move {
                let (status, v) = m
                    .get(
                        &format!("/v1/members/{}", crate::onsen::encode(&name)),
                        Duration::from_secs(5),
                    )
                    .await
                    .ok()?;
                (status == 200).then_some(v)
            })
        });
        let weak = Arc::downgrade(slot);
        Self::new(
            get,
            Arc::new(move || {
                if let Some(slot) = weak.upgrade() {
                    let owner = instance.clone();
                    tokio::task::spawn_blocking(move || {
                        let _ = replies::with_state(&slot, |st| {
                            if st.instance == owner {
                                st.refresh_dm(crate::now_ms())?;
                            }
                            Ok(())
                        });
                    });
                }
            }),
        )
    }
    fn lookup(&self, name: &str) -> tokio::sync::watch::Receiver<bool> {
        let mut records = self.records.lock().unwrap();
        if let Some(pending) = records.pending.get(name) {
            return pending.clone();
        }
        let (tx, rx) = tokio::sync::watch::channel(false);
        records.pending.insert(name.into(), rx.clone());
        let this = self.clone();
        let name = name.to_owned();
        tokio::spawn(async move {
            let data = (this.get)(name.clone()).await.unwrap_or_default();
            let row = if data["data"].is_null() {
                &data
            } else {
                &data["data"]
            };
            let display = clip(&normalize(s(&row["display_name"])), 40);
            let kind = row["kind"]
                .as_str()
                .filter(|k| matches!(*k, "agent" | "human" | "guest" | "system"))
                .map(str::to_string);
            {
                let mut r = this.records.lock().unwrap();
                r.members
                    .insert(name.clone(), (display, kind, crate::now_ms() + 30000));
                r.pending.remove(&name);
            }
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| (this.changed)()));
            let _ = tx.send(true);
        });
        rx
    }
    pub fn person(&self, chat: &str) -> Option<String> {
        let name = match chat {
            "1828173984" => "joey".to_owned(),
            "6736970916" => "joey-test".to_owned(),
            _ => format!("tg-{chat}"),
        };
        if let Some((display, _, _)) = self.records.lock().unwrap().members.get(&name) {
            return Some(if display.is_empty() {
                name
            } else {
                display.clone()
            });
        }
        self.lookup(&name);
        None
    }
    pub async fn kind(&self, name: &str) -> Option<String> {
        let need = self
            .records
            .lock()
            .unwrap()
            .members
            .get(name)
            .is_none_or(|(_, kind, retry)| kind.is_none() && *retry <= crate::now_ms());
        if need {
            let mut rx = self.lookup(name);
            let _ = rx.wait_for(|done| *done).await;
        }
        let mut r = self.records.lock().unwrap();
        let kind = r.members.get(name).and_then(|(_, k, _)| k.clone());
        if kind.is_none() && r.warned.insert(name.to_string()) {
            tracing::warn!("onsen: unknown member kind for {name}. Using the person message route")
        }
        kind
    }
}
impl State {
    pub fn note_topic(&mut self, chat: &V, id: &V, topic: &V, save: bool) -> Res<()> {
        if chat.is_null() || string(id).is_empty() {
            return Ok(());
        }
        let k = format!("{}:{}", string(chat), string(id));
        self.topic_order.retain(|v| v != &k);
        self.topic_order.push_back(k.clone());
        self.put("msg_topics", &k, json!(topic_id(topic)));
        while self.topic_order.len() > 3000 {
            if let Some(old) = self.topic_order.pop_front() {
                self.delete("msg_topics", &old)
            }
        }
        if save {
            self.save(false)?
        }
        Ok(())
    }
    pub fn topic_name(&self, k: &V) -> Option<&str> {
        self.data["topic_names"][topic_id(k)?.to_string()].as_str()
    }
    pub fn set_topic_name(&mut self, k: &V, name: &str) -> Res<()> {
        let Some(k) = topic_id(k) else { return Ok(()) };
        let name = normalize(name);
        if name.is_empty() || self.data["topic_names"][k.to_string()] == name {
            return Ok(());
        }
        self.put("topic_names", &k.to_string(), json!(name));
        self.save(false)
    }
    pub fn topic_line(&self, k: &V) -> Res<Option<V>> {
        let Some(k) = topic_id(k) else {
            return Ok(None);
        };
        let mut lanes = self.summaries(false, None)?;
        lanes.retain(|l| l["kind"] == "worker" && string(&l["topic"]) == k.to_string());
        lanes.sort_by_key(|l| number(&l["n"]));
        Ok(lanes
            .iter()
            .find(|l| l["status"] != "closed")
            .or(lanes.last())
            .map(|l| {
                let mut v = json!({"state":if l["status"]=="closed"{"closed"}else{"open"}});
                if yes(&l["anchor"]) {
                    v["anchor"] = l["anchor"].clone()
                }
                v
            }))
    }
    pub fn dm_person(&self, key: &str) -> Option<String> {
        let chat = key.split(':').nth(1)?;
        if chat.is_empty() || chat.starts_with('-') {
            return None;
        }
        self.names.as_ref()?.person(chat)
    }
    pub fn refresh_dm(&mut self, now: i64) -> Res<usize> {
        if !self.keys_on() {
            return Ok(0);
        }
        for id in self.ids("threads") {
            if self
                .view("threads", &id)
                .is_some_and(|t| dm(t) && !yes(&t["alias_of"]) && t["state"] != "closed")
            {
                remove(self.edit("threads", &id)?.unwrap(), "title_v")
            }
        }
        let n = self.retitle("person", now)?;
        self.save(false)?;
        Ok(n)
    }
    pub fn retitle(&mut self, why: &str, now: i64) -> Res<usize> {
        if !self.keys_on() {
            return Ok(0);
        }
        let mut changed = vec![];
        for id in self.ids("threads") {
            let Some(view) = self.view("threads", &id) else {
                continue;
            };
            if !yes(&view["key_kind"])
                || !yes(&view["key"])
                || yes(&view["alias_of"])
                || view["state"] == "closed"
                || view["title_v"] == TITLE_V
            {
                continue;
            }
            let mut t = self.peek("threads", &id)?.ok_or("missing thread")?;
            let kind = string(&t["key_kind"]);
            let key = string(&t["key"]);
            let was = t["title"].clone();
            let old = s(&was);
            let topic = key.split(':').nth(2).unwrap_or("");
            let name = self.topic_name(&json!(topic));
            let new = if dm(&t) {
                let person = self.dm_person(&key);
                if person.is_none() && self.names.is_some() {
                    continue;
                }
                let named = name.or_else(|| old.split_once('／').map(|(_, v)| v));
                title("tg", &key, &json!({"person":person,"topic_name":named}))
            } else if t["title_v"] == 3 {
                String::new()
            } else {
                let prefix = key.split('#').next().unwrap_or("").to_lowercase();
                let peer = if kind == "peer_call" {
                    t["peer"]
                        .as_str()
                        .unwrap_or(if prefix != self.agent.to_lowercase() {
                            &prefix
                        } else {
                            ""
                        })
                } else if kind == "item" && key.starts_with("mesh-") {
                    s(&t["peer"])
                } else {
                    ""
                };
                if t["title_v"] == 2 {
                    if !peer.is_empty() && old.starts_with(&format!("{peer}：因為：")) {
                        title(
                            "peer_call",
                            &key,
                            &json!({"from":peer,"text":old.split_once('：').unwrap().1}),
                        )
                    } else {
                        String::new()
                    }
                } else if kind == "item" && peer.is_empty() {
                    String::new()
                } else {
                    title(
                        &kind,
                        &key,
                        &json!({"kind":if kind=="item"{"peer_call"}else{""},"text":old,"from":peer,"topic_name":name}),
                    )
                }
            };
            t["title_v"] = json!(TITLE_V);
            if !new.is_empty() && new != old {
                if let Some(sent) = self.edit("thread_sent", &id)? {
                    if sent.get("title").is_none() {
                        sent["title"] = was.clone()
                    }
                }
                t["title"] = json!(new);
                changed
                    .push(json!({"thread":id,"key":format!("{kind}:{key}"),"was":was,"title":new}));
            }
            self.put("threads", &id, t);
        }
        let n = changed.len();
        if n > 0 {
            self.append(now,"lanes",&json!({"lane":"router","kind":"thread_retitled","why":why,"n":n,"threads":&changed[..n.min(50)]}),false)?;
            tracing::info!("lanes: {n} open thread(s) retitled from their key ({why})");
        }
        Ok(n)
    }
    pub fn sent_mail_thread(
        &mut self,
        id: &str,
        owner: &str,
        reply: bool,
        name: &str,
        now: i64,
    ) -> Res<()> {
        if !self.keys_on() || reply || !has(r"^\d+\z", id) || self.by_key("mail", id)?.is_some() {
            return Ok(());
        }
        let tid = self.new_thread_id();
        let mut t = self.ensure_thread(&tid, &json!(owner), &V::Null, 0, now)?;
        let title = title("mail", id, &json!({"kind":"peer_mail","title":name}));
        self.stamp(&mut t, "mail", id, &title)?;
        if !title.is_empty() {
            t["title_v"] = json!(TITLE_V)
        }
        self.put("threads", &tid, t);
        self.save(false)
    }
}
#[tokio::test]
async fn dm_migration_and_lookup_coalescing() -> Res<()> {
    assert_eq!(
        title(
            "ticket",
            "27",
            &json!({"text":"[board][WO-27][OP-x] why：ship"})
        ),
        "WO-27 ship"
    );
    assert_eq!(
        title(
            "peer_call",
            "",
            &json!({"from":"kot","text":"因為：請查。第二句"})
        ),
        "kot：請查"
    );
    let p = temp();
    let mut st = State::test(&p)?;
    st.set_topic_name(&json!("#5"), "  報告  ")?;
    let count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let n = count.clone();
    let names = MemberNames::new(
        Arc::new(move |_| {
            n.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Box::pin(async { Some(json!({"data":{"display_name":"小王","kind":"human"}})) })
        }),
        Arc::new(|| {}),
    );
    st.names = Some(names.clone());
    st.put(
        "threads",
        "t",
        json!({"id":"t","key_kind":"tg","key":"tg:17:5","title":"Joey 私訊／#5"}),
    );
    for (id, state) in [("a", "open"), ("b", "closed")] {
        st.put(
            "threads",
            id,
            json!({"id":id,"key_kind":"incident","key":"web#87","state":state,"title":"old"}),
        )
    }
    assert_eq!(st.retitle("start", 0)?, 1);
    assert_eq!(st.data["threads"]["a"]["title"], "事故 web");
    assert_eq!(st.data["threads"]["b"]["title"], "old");
    assert_eq!(names.kind("tg-17").await.as_deref(), Some("human"));
    assert_eq!(st.refresh_dm(2)?, 1);
    assert_eq!(count.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert_eq!(st.data["threads"]["t"]["title"], "小王 私訊／報告");
    drop(st);
    fs::remove_dir_all(p)?;
    Ok(())
}
