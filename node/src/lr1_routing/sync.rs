//! A17. The local snapshot remains authoritative after the startup fetch.
use super::{
    audit::Slot,
    replies::with_state,
    state::{key_id, matches_sent, State},
    *,
};
use crate::onsen::{encode, hex, Member};
use std::{sync::Arc, time::Duration};
use tokio::time::{sleep, Instant};

fn item(l: &V) -> V {
    json!({"id":l["id"],"kind":l["kind"],"at":l["at"],"text":l["preview"]})
}
fn optional(v: &V) -> V {
    if v.is_null() {
        V::Null
    } else {
        json!(string(v))
    }
}
pub fn sent_of(row: &V, n: i64) -> V {
    let state = match s(&row["state"]) {
        "closed" | "snoozed" | "waiting_peer" => s(&row["state"]),
        _ => "open",
    };
    json!({"owner":optional(&row["owner"]),"state":state,"item":optional(&row["last_item"]["id"]),"n":n,
        "title":if row["title"]=="" {V::Null}else{optional(&row["title"])}})
}
pub fn thread_events(v: &V, sent: &V, at: &str, epoch: &str, by: &str, note: &str) -> (Vec<V>, V) {
    let mut out = Vec::<V>::new();
    let mut n = number(&sent["n"]);
    let mut push = |out: &mut Vec<V>, name: &str, mut extra: V| {
        n += 1;
        extend(
            &mut extra,
            &json!({"thread":v["thread"],"event":name,"at":at,"dedupe":clip(&format!("{epoch}:{}:{n}",s(&v["thread"])),200)}),
        );
        if !by.is_empty() {
            extra["by"] = json!(by)
        }
        out.push(extra)
    };
    let (was, state, last) = (s(&sent["state"]), s(&v["state"]), &v["last_item"]);
    let first = sent.is_null();
    if first {
        let mut extra = json!({"key_kind":v["key_kind"],"key":v["key"],"owner":v["owner"]});
        if yes(&v["title"]) {
            extra["title"] = v["title"].clone()
        }
        if yes(last) {
            extra["item"] = item(last)
        }
        push(
            &mut out,
            if state == "closed" { "close" } else { "open" },
            extra,
        )
    } else {
        if was == "closed" && state != "closed" {
            push(&mut out, "reopen", json!({}))
        } else if matches!(was, "waiting_peer" | "snoozed") && state == "open" {
            push(&mut out, "open", json!({}))
        }
        if sent["owner"] != v["owner"] {
            let mut extra = json!({"owner":v["owner"]});
            if !note.is_empty() {
                extra["note"] = json!(note)
            }
            push(
                &mut out,
                if yes(&v["owner"]) && yes(&sent["owner"]) {
                    "transfer"
                } else {
                    "assign"
                },
                extra,
            )
        }
        if yes(last) && last["id"] != sent["item"] {
            push(&mut out, "item", json!({"item":item(last)}))
        }
    }
    if first || state != was {
        match state {
            "closed" if !first => push(&mut out, "close", json!({})),
            "waiting_peer" => push(&mut out, "wait", json!({})),
            "snoozed" if yes(&v["snooze_until"]) => push(
                &mut out,
                "snooze",
                json!({"snooze_until":v["snooze_until"]}),
            ),
            _ => (),
        }
    }
    let mut title = if first {
        Some(if yes(&v["title"]) {
            v["title"].clone()
        } else {
            V::Null
        })
    } else {
        sent.get("title").cloned()
    };
    if !first
        && yes(&v["title"])
        && title.is_some()
        && sent["title"] != v["title"]
        && state != "closed"
    {
        if let Some(e) = out.first_mut() {
            e["title"] = v["title"].clone()
        } else {
            match state {
                "open" => push(&mut out, "open", json!({"title":v["title"]})),
                "waiting_peer" => push(&mut out, "wait", json!({"title":v["title"]})),
                "snoozed" if yes(&v["snooze_until"]) => push(
                    &mut out,
                    "snooze",
                    json!({"title":v["title"],"snooze_until":v["snooze_until"]}),
                ),
                _ => (),
            }
        }
        if !out.is_empty() {
            title = Some(v["title"].clone())
        }
    }
    let mut next = json!({"owner":v["owner"],"state":state,"n":n,"item":last.get("id").filter(|i|!i.is_null()).unwrap_or(&sent["item"])});
    if let Some(t) = title {
        next["title"] = t
    }
    (out, next)
}
impl State {
    fn sync_threads(&mut self, now: i64, spool: &dyn Spool) -> Res<()> {
        if self.data["thread_sent"].is_null() {
            self.data["thread_sent"] = json!({})
        }
        if self.data["thread_epoch"].is_null() {
            self.data["thread_epoch"] = json!(hex(4))
        }
        let (at, epoch) = (iso(now), string(&self.data["thread_epoch"]));
        let mut out = vec![];
        for id in self.ids("threads") {
            let view = &self.data["threads"][&id];
            if !yes(&view["key_kind"]) || !yes(&view["key"]) || yes(&view["alias_of"]) {
                continue;
            }
            let owner = self.thread_owner(&json!({"lane":view["lane"]}))?;
            if self.synced.get(&id) == Some(&owner)
                && self.packed("threads", &id)
                && self.packed("thread_sent", &id)
            {
                continue;
            }
            let t = self.edit("threads", &id)?.unwrap().clone();
            let was = self.edit("thread_sent", &id)?.cloned().unwrap_or_default();
            if yes(&was) && was["owner"] == owner && matches_sent(&t, &was) {
                continue;
            }
            let v = json!({"thread":id,"key_kind":t["key_kind"],"key":t["key"],"owner":owner,"state":t["state"].as_str().unwrap_or("open"),"last_item":t["last_item"],"title":t["title"]});
            let (events, sent) = thread_events(&v, &was, &at, &epoch, "", "");
            if !events.is_empty() {
                out.extend(events);
                self.put("thread_sent", &id, sent)
            }
        }
        let mut ok = true;
        for e in &out {
            ok &= spool.append(&json!({"k":"t","r":e}))
        }
        if !ok {
            for e in out {
                self.delete("thread_sent", s(&e["thread"]))
            }
        } else if !out.is_empty() {
            spool.count("thread_events", out.len())
        }
        Ok(())
    }
    pub fn reconcile(&mut self, rows: &[V], started: &str, now: i64) -> Res<()> {
        if self.data["thread_sent"].is_null() {
            self.data["thread_sent"] = json!({})
        }
        let (mut took, mut differ) = (0, 0);
        for row in rows {
            let id = string(&row["thread"]);
            let (kind, key) = (s(&row["key_kind"]), string(&row["key"]));
            if id.is_empty() || kind.is_empty() || row["key"].is_null() {
                continue;
            }
            let mut t = self.peek("threads", &id)?;
            if t.is_none() {
                if let Some(a) = self
                    .archive
                    .as_ref()
                    .and_then(|a| a.record(&self.journal.db, true, &id))
                {
                    let old = &a["sent"];
                    let remote = sent_of(row, number(&old["n"]));
                    if yes(old)
                        && ["owner", "state", "item", "title"]
                            .iter()
                            .all(|&k| old.get(k) == remote.get(k))
                    {
                        continue;
                    }
                }
                t = self.thread(&id)?;
            }
            let local = if let Some(t) = t {
                t
            } else {
                let owner = string(&row["owner"]);
                let lane = if owner == "main"
                    || (!owner.is_empty()
                        && self
                            .summary(false, &owner)?
                            .is_some_and(|l| l["status"] != "closed"))
                {
                    json!(owner)
                } else {
                    V::Null
                };
                let date = |v: &V| if v.is_null() { iso(now) } else { string(v) };
                let mut t = json!({"id":id,"lane":lane,"peer":null,"hops":0,"tokens":0,"created":date(&row["created_at"]),"last":date(&row["updated_at"]),
                    "key_kind":kind,"key":key,"state":row["state"].as_str().unwrap_or("open")});
                if yes(&row["title"]) {
                    t["title"] = json!(string(&row["title"]))
                }
                if !row["last_item"]["id"].is_null() {
                    for f in ["id", "kind", "at", "preview"] {
                        t["last_item"][f] = json!(string(&row["last_item"][f]))
                    }
                }
                self.put("threads", &id, t.clone());
                if t["state"] != "closed" && self.by_key(kind, &key)?.is_none() {
                    self.data["thread_keys"][key_id(kind, &key)] = json!(id)
                }
                took += 1;
                t
            };
            let prev = self.peek("thread_sent", &id)?.unwrap_or_default();
            let remote = sent_of(row, number(&prev["n"]));
            if self.thread_owner(&local)? != remote["owner"]
                || local["state"].as_str().unwrap_or("open") != remote["state"]
                || yes(&local["last_item"]["id"]) && local["last_item"]["id"] != remote["item"]
                || yes(&local["title"])
                    && local["state"] != "closed"
                    && local["title"] != remote["title"]
            {
                differ += 1
            }
            if ["owner", "state", "item", "title"]
                .iter()
                .any(|&k| prev.get(k) != remote.get(k))
            {
                self.put("thread_sent", &id, remote)
            }
        }
        if took > 0 {
            self.retitle("handshake", now)?;
        }
        let after = if yes(&self.data["thread_sync_at"]) {
            format!("changed since {}", s(&self.data["thread_sync_at"]))
        } else {
            "(all)".into()
        };
        self.data["thread_sync_at"] = json!(started);
        let keyed = self
            .summaries(true, None)?
            .iter()
            .filter(|t| yes(&t["key_kind"]) && !yes(&t["alias_of"]))
            .count();
        self.append(now,"lanes",&json!({"lane":"router","kind":"thread_handshake","onsen_rows":rows.len(),"taken_in":took,"differ":differ,"local_keyed":keyed}),false)?;
        tracing::info!("lanes: thread handshake: Onsen {} row(s) {after}, {took} taken in, {differ} to correct",rows.len());
        self.save(false)
    }
    fn conflict(&mut self, ev: &V, res: &V, now: i64) -> Res<()> {
        let (local_id, id) = (s(&ev["thread"]), s(&res["thread"]));
        if id.is_empty() || local_id == id {
            return Ok(());
        }
        let Some(l) = self.thread(local_id)?.filter(|t| !yes(&t["alias_of"])) else {
            return Ok(());
        };
        let mut t = if let Some(mut t) = self.thread(id)? {
            if yes(&l["lane"]) {
                t["lane"] = l["lane"].clone()
            }
            t
        } else {
            let mut t = json!({"id":id,"lane":l["lane"],"peer":l["peer"],"hops":0,"tokens":0,"created":l["created"],"last":l["last"],"key_kind":l["key_kind"],"key":l["key"]});
            for k in ["title", "title_v"] {
                if yes(&l[k]) {
                    t[k] = l[k].clone()
                }
            }
            t
        };
        t["state"] = json!("open");
        if yes(&l["last_item"]) {
            t["last_item"] = l["last_item"].clone()
        }
        self.data["threads"][local_id]["alias_of"] = json!(id);
        let (kind, key) = (s(&t["key_kind"]), s(&t["key"]));
        if !kind.is_empty() && !key.is_empty() {
            self.data["thread_keys"][key_id(kind, key)] = json!(id)
        }
        let name = format!("{kind}:{key}");
        self.put("threads", id, t);
        let n = number(&self.peek("thread_sent", id)?.unwrap_or_default()["n"]);
        self.put("thread_sent", id, sent_of(res, n));
        self.append(now,"lanes",&json!({"lane":"router","kind":"thread_conflict","thread":local_id,"onsen_thread":id,"key":name}),false)?;
        tracing::warn!(
            "lanes: thread {local_id} ({name}): Onsen holds {id} open on that key; joined it"
        );
        self.save(false)
    }
    fn refused(&mut self, id: &str) -> Res<()> {
        let count = self.refused.entry(id.into()).or_default();
        *count += 1;
        if *count <= 2 && yes(&self.data["thread_sent"]) {
            self.thread(id)?;
            if self.view("thread_sent", id).is_some() {
                self.delete("thread_sent", id);
                self.refusal_pending = true
            }
        }
        Ok(())
    }
}

// p1 supplies the shared, ordered spool and its cursor. The caller passes only
// a TG instance with recording enabled and advances by the acknowledged count.
pub trait Spool: Send + Sync {
    fn append(&self, _row: &V) -> bool {
        false
    }
    fn count(&self, _key: &str, _n: usize) {}
    fn pending(&self) -> u64 {
        0
    }
    fn reject(&self, _run: &[V], _reason: &str, _meta: &V) {}
}
impl Spool for () {}
pub async fn install(slot: Slot, member: Arc<Member>, spool: Arc<dyn Spool>) -> Res<()> {
    let instance = with_state(&slot, |st| {
        if !st.keys_on() {
            return Ok(None);
        }
        let record = spool.clone();
        st.sync = Some(Box::new(move |st| {
            st.sync_threads(crate::now_ms(), &*record)
        }));
        Ok(Some(st.instance.clone()))
    })?;
    let Some(instance) = instance else {
        return Ok(());
    };
    let current = || with_state(&slot, |st| Ok(st.instance == instance)).unwrap_or(false);
    let until = Instant::now() + Duration::from_secs(60);
    while current() && spool.pending() > 0 && Instant::now() < until {
        sleep(Duration::from_secs(1)).await
    }
    if !current() {
        return Ok(());
    }
    let started = iso(crate::now_ms());
    let after = with_state(&slot, |st| Ok(string(&st.data["thread_sync_at"])))?;
    let mut path = format!("/threads?agent={}&state=all", encode(&member.name));
    if !after.is_empty() {
        path += &format!("&updated_after={}", encode(&after))
    }
    let response = member.get(&path, Duration::from_secs(15)).await;
    if !current() {
        return Ok(());
    }
    let rows = match response {
        Ok((200, mut j)) if j["threads"].is_array() => j["threads"].take(),
        _ => {
            tracing::warn!("lanes: thread handshake: Onsen did not answer; the threads go to Onsen as they change");
            return Ok(());
        }
    };
    tokio::task::spawn_blocking(move || {
        with_state(&slot, |st| {
            if st.instance != instance {
                return Ok(());
            }
            st.reconcile(list(&rows), &started, crate::now_ms())
        })
    })
    .await?
}
const PATH: &str = "/threads/events";
pub async fn post_run(
    slot: Slot,
    member: &Member,
    spool: Arc<dyn Spool>,
    todo: &[V],
    timeout: Duration,
) -> Res<usize> {
    let run: Vec<_> = todo
        .iter()
        .take(500)
        .take_while(|l| l["k"] == "t")
        .cloned()
        .collect();
    if run.is_empty() {
        return Ok(0);
    }
    let body = json!({"items":run.iter().map(|l|&l["r"]).collect::<Vec<_>>()});
    let (status, j) = member
        .request(reqwest::Method::POST, PATH, Some(&body), None, timeout)
        .await
        .map_err(|_| "thread batch unavailable")?;
    tokio::task::spawn_blocking(move || answers(&slot, &*spool, &run, status, &j)).await?
}
fn answers(slot: &Slot, spool: &dyn Spool, run: &[V], status: u16, j: &V) -> Res<usize> {
    let results = list(&j["results"]);
    if (200..300).contains(&status) && j["results"].is_array() && results.len() == run.len() {
        let mut updates = vec![];
        for (l, res) in run.iter().zip(results) {
            if res["error"].is_null() && !res["id"].is_null() {
                spool.count(
                    if yes(&res["duplicate"]) {
                        "duplicates"
                    } else {
                        "posted"
                    },
                    1,
                )
            } else {
                let reason = if res["error"].is_null() {
                    "no id in the answer".into()
                } else {
                    clip(&string(&res["error"]), 200)
                };
                let suffix = if res["status"].is_null() {
                    String::new()
                } else {
                    format!(" ({})", string(&res["status"]))
                };
                spool.reject(
                    std::slice::from_ref(l),
                    &format!("item refused: {reason}{suffix}"),
                    &json!({"kind":"t","path":PATH,"status":number(&res["status"])}),
                )
            }
            if res["conflict"] == true || !res["error"].is_null() {
                updates.push((&l["r"], res))
            }
        }
        if !updates.is_empty() {
            let _ = with_state(slot, |st| {
                for (ev, res) in updates {
                    let answer = if res["conflict"] == true {
                        spool.count("thread_conflicts", 1);
                        st.conflict(ev, res, crate::now_ms())
                    } else {
                        st.refused(s(&ev["thread"]))
                    };
                    if let Err(e) = answer {
                        tracing::warn!("onsen: thread answer hook: {e}")
                    }
                }
                // One snapshot after processing this response, with the same
                // instance locked throughout. save() would re-enqueue refusals.
                if std::mem::take(&mut st.refusal_pending) {
                    st.write_snapshot(false)?
                }
                Ok(())
            });
        }
        return Ok(run.len());
    }
    let code = clip(s(&j["error"]["code"]), 60);
    if (400..500).contains(&status)
        && !matches!(status, 401 | 408 | 425 | 429)
        && !(status == 403 && code == "not_authenticated")
    {
        let reason = if code.is_empty() {
            if j["error"].is_null() {
                clip(
                    &j.get("detail")
                        .filter(|d| !d.is_null())
                        .cloned()
                        .unwrap_or(json!(""))
                        .to_string(),
                    200,
                )
            } else {
                clip(&string(&j["error"]), 200)
            }
        } else {
            let raw = if j["error"]["message"].is_null() {
                string(&j["error"]["code"])
            } else {
                string(&j["error"]["message"])
            };
            if raw.is_empty() {
                "no reason given".into()
            } else {
                clip(&pattern::replace(r"\s+", &raw, " "), 300)
            }
        };
        spool.reject(
            run,
            &format!("{PATH} answered HTTP {status} {reason}"),
            &json!({"kind":"t","path":PATH,"status":status,"code":code}),
        );
        return Ok(run.len());
    }
    Err(format!("{PATH} answered HTTP {status}").into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    #[derive(Default)]
    struct Mock(Mutex<Vec<V>>);
    impl Spool for Mock {
        fn append(&self, l: &V) -> bool {
            self.0.lock().unwrap().push(l.clone());
            true
        }
    }
    #[test]
    fn deltas_and_dedupe() {
        let mut v = json!({"thread":"a","key_kind":"mail","key":"123","state":"open","owner":"main","title":"old"});
        let (first, sent) = thread_events(&v, &V::Null, "a", "ep", "", "");
        assert_eq!(first[0]["key"], "123");
        assert_eq!(first[0]["dedupe"], "ep:a:1");
        extend(
            &mut v,
            &json!({"owner":"r2","title":"new","state":"waiting_peer","last_item":{"id":"3","preview":"text"}}),
        );
        let (d, sent) = thread_events(&v, &sent, "b", "ep", "agent", "take");
        assert_eq!(
            d.iter().map(|e| s(&e["event"])).collect::<Vec<_>>(),
            ["transfer", "item", "wait"]
        );
        assert_eq!(d[0]["title"], "new");
        assert_eq!(d[1]["item"]["text"], "text");
        for (i, e) in d.iter().enumerate() {
            assert!(e.get("key").is_none());
            assert_eq!(e["dedupe"], format!("ep:a:{}", i + 2))
        }
        assert!(thread_events(&v, &sent, "c", "ep", "", "").0.is_empty());
        v["state"] = json!("snoozed");
        assert!(thread_events(&v, &sent, "c", "ep", "", "").0.is_empty());
    }
    #[tokio::test]
    async fn fetch_correct_join_and_refuse() -> Res<()> {
        use axum::{
            routing::{get, post},
            Json, Router,
        };
        let folder = temp();
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let net = crate::onsen::Net::new(&format!("http://{}", l.local_addr()?))?;
        let app=Router::new().route("/threads",get(|uri:axum::http::Uri|async move{
            assert_eq!(uri.query(),Some("agent=nestor&state=all&updated_after=start%3A0"));
            Json(json!({"threads":[{"thread":"a","owner":"other","key_kind":"schedule","key":"123"},
                {"thread":"b","owner":"main","key_kind":"ticket","key":"8","state":"closed","last_item":{"id":42}}]}))
        })).route(PATH,post(|Json(body):Json<V>|async move{
            assert_eq!(body["items"][0]["event"],"transfer");
            Json(json!({"results":[{"error":"taken","conflict":true,"thread":"winner","owner":"main"}]}))
        }));
        let server = tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
        let file = folder.join("fake");
        fs::write(&file, hex(16))?;
        let m = Member::new(
            "nestor",
            String::new(),
            net,
            file,
            crate::store::Store::open(&folder.join("node.db"))?,
            folder.join("rejected"),
        );
        let mut st = State::test(&folder)?;
        st.data["thread_sync_at"] = json!("start:0");
        st.put("threads","a",json!({"id":"a","key_kind":"schedule","key":"123","state":"open","lane":"main","title_v":4}));
        let slot = Arc::new(Mutex::new(Some(st)));
        let spool = Arc::new(Mock::default());
        install(slot.clone(), m.clone(), spool.clone()).await?;
        let run = spool.0.lock().unwrap().clone();
        assert_eq!(run.len(), 1);
        assert_eq!(
            post_run(
                slot.clone(),
                &m,
                spool.clone(),
                &run,
                Duration::from_secs(5)
            )
            .await?,
            1
        );
        with_state(&slot, |st| {
            assert_eq!(st.data["threads"]["b"]["last_item"]["id"], "42");
            assert_eq!(st.by_key("schedule", "123")?.unwrap()["id"], "winner");
            assert_eq!(st.data["threads"]["a"]["alias_of"], "winner");
            assert_eq!(st.refused.get("a"), None);
            Ok(())
        })?;
        let r = [json!({"k":"t","r":{"thread":"winner"}})];
        assert!(answers(
            &slot,
            &*spool,
            &r,
            403,
            &json!({"error":{"code":"not_authenticated"}})
        )
        .is_err());
        assert!(answers(&slot, &*spool, &r, 200, &json!({"results":[]})).is_err());
        assert_eq!(answers(&slot, &*spool, &r, 422, &json!({}))?, 1);
        for i in 1..=3 {
            let before = spool.0.lock().unwrap().len();
            answers(
                &slot,
                &*spool,
                &r,
                200,
                &json!({"results":[{"error":"invalid"}]}),
            )?;
            assert_eq!(spool.0.lock().unwrap().len(), before);
            with_state(&slot, |st| {
                assert_eq!(st.view("thread_sent", "winner").is_some(), i == 3);
                st.save(true)
            })?;
        }
        with_state(&slot, |st| {
            st.delete("thread_sent", "winner");
            st.sync_threads(1, &())?;
            assert!(!yes(&st.data["thread_sent"]["winner"]));
            Ok(())
        })?;
        server.abort();
        drop(slot);
        fs::remove_dir_all(folder)?;
        Ok(())
    }
}
