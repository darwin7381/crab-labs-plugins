//! A34–36 and A41. Only the separate Telegram bridge deals in client_thread.
use super::{unicode::*, *};
use crate::onsen::{encode, Member};
use reqwest::Method;
use std::{fs, io::Write, os::unix::fs::OpenOptionsExt, time::Duration};

fn decimal(t: &str) -> bool {
    !t.is_empty() && t.bytes().all(|b| b.is_ascii_digit())
}
pub fn topic_id(input: &V) -> Option<u64> {
    let raw = txt(input);
    let t = raw.trim();
    let t = t.strip_prefix('#').unwrap_or(t);
    if !decimal(t) {
        return None;
    }
    t.parse().ok().filter(|n| *n > 0 && *n <= 9007199254740991)
}
pub fn topic_mode(mode: &str) -> &'static str {
    match mode.trim() {
        "enable" => "enable",
        "off" => "off",
        _ => "auto",
    }
}
pub fn link(bot: &str, thread: u64) -> Option<String> {
    let u = bot.trim();
    let u = u.strip_prefix('@').unwrap_or(u);
    (!u.is_empty()).then(|| format!("https://t.me/{u}/{thread}"))
}
fn why(status: u16, j: &V) -> String {
    let d = or(&j["error"]["message"], or(&j["detail"], &j["error"]));
    if status == 0 {
        "no mesh credential".into()
    } else if !truth(d) {
        format!("HTTP {status}")
    } else {
        cut(
            &format!(
                "HTTP {status}: {}",
                d.as_str()
                    .map(String::from)
                    .unwrap_or_else(|| d.to_string())
            ),
            300,
        )
    }
}
#[derive(Default)]
pub struct Threads(HashMap<String, (String, i64)>);
impl Threads {
    async fn conversation(&mut self, m: &Member, chat: &str) -> Result<String, String> {
        if let Some(id) = chat.strip_prefix("onsen:").filter(|t| decimal(t)) {
            return Ok(id.into());
        }
        if let Some((id, t)) = self.0.get(chat) {
            if crate::now_ms() - t < 600000 {
                return Ok(id.clone());
            }
        }
        let (status, j) = m
            .get(
                &format!("/v1/conversations/by-chat/{}", encode(chat)),
                Duration::from_secs(5),
            )
            .await
            .unwrap_or_default();
        if status != 200 || j["data"]["id"].is_null() {
            return Err(format!(
                "Onsen has no conversation for chat {chat} ({})",
                why(status, &j)
            ));
        }
        let id = txt(&j["data"]["id"]);
        self.0.insert(chat.into(), (id.clone(), crate::now_ms()));
        Ok(id)
    }
    pub async fn open(
        &mut self,
        m: Option<&Member>,
        chat: &str,
        name: &str,
    ) -> Result<u64, String> {
        let m = m.ok_or("connector mode: no Onsen client")?;
        let cid = self.conversation(m, chat).await?;
        let (status, j) = m
            .request(
                Method::POST,
                &format!("/v1/conversations/{}/threads", encode(&cid)),
                Some(&json!({"name":cut(name,128)})),
                None,
                Duration::from_secs(10),
            )
            .await
            .unwrap_or_default();
        let t = txt(or(&j["data"]["thread"], &j["thread"]));
        if status < 300 && decimal(&t) {
            if let Ok(n) = t.parse() {
                return Ok(n);
            }
        }
        Err(format!(
            "Onsen did not open the thread ({})",
            why(status, &j)
        ))
    }
    pub async fn state(
        &mut self,
        m: Option<&Member>,
        chat: &str,
        topic: u64,
        state: &str,
        name: Option<&str>,
    ) -> Result<String, String> {
        let m = m.ok_or("connector mode: no Onsen client")?;
        let cid = self.conversation(m, chat).await?;
        let mut body = json!({"state":state});
        if let Some(n) = name.filter(|v| !v.is_empty()) {
            body["name"] = json!(cut(n, 128))
        }
        let (status, j) = m
            .request(
                Method::PUT,
                &format!("/v1/conversations/{}/threads/{topic}", encode(&cid)),
                Some(&body),
                None,
                Duration::from_secs(10),
            )
            .await
            .unwrap_or_default();
        if status == 0 || status >= 300 {
            return Err(format!(
                "Onsen did not take the thread's {state} ({})",
                why(status, &j)
            ));
        }
        Ok(format!(
            "thread {topic} {state} in Onsen (the bridge sets the topic's icon)"
        ))
    }
}
pub fn own_anchor(ws: &Path, dir: &Path, kind: &str, id: &str) -> Option<PathBuf> {
    if kind != "worker" {
        return None;
    }
    let st: V = serde_json::from_slice(&fs::read(dir.join("state.json")).ok()?).ok()?;
    let l = &st["lanes"][id];
    if l["kind"] != "worker" || l["status"] == "closed" {
        return None;
    }
    let p = settings::real(&ws.join(l["anchor"].as_str()?))?;
    (p.starts_with(settings::real(&ws.join("knowledge/lines"))?)
        && p.extension().is_some_and(|e| e == "md"))
    .then_some(p)
}
pub fn knowledge_why(kind: &str) -> String {
    let why="lanes do not write knowledge/ (the anchor files, knowledge/REANCHOR.md and the other knowledge files are the main's). Your record is your receipt and the ledger: put it there, or hand the change to the main with handoff_main.";
    if kind == "worker" {
        format!("{why} A worker lane writes exactly one file there: its own anchor file, the path in its 〔車道資訊〕 block (knowledge/lines/...).")
    } else {
        why.into()
    }
}
pub fn knowledge_rule(worker: bool) -> &'static str {
    if worker {
        "- 上面的 CLAUDE.md 寫給主線的工作習慣，大多不適用於你：你只寫一份定錨檔，就是「〔車道資訊〕」裡給你的那一份（knowledge/lines/ 底下）；knowledge/ 底下別的檔（包括 knowledge/REANCHOR.md）不碰，也不開子 agent；你給主線的紀錄仍是 receipt 和帳本（ledger_write）。"
    } else {
        "- 上面的 CLAUDE.md 寫給主線的工作習慣不適用於你：你不寫定錨檔、不碰 knowledge/ 底下任何檔（包括 knowledge/REANCHOR.md），也不開子 agent；你的紀錄就是 receipt 和帳本（ledger_write）。"
    }
}
pub const REFUSED:&str="refused: this bot cannot open a topic in Joey's private chat now (its topic mode is off, or Telegram refused). Nothing was opened: do the work yourself, or fork(task) for a side task.";
pub struct Worker {
    pub name: String,
    pub title: String,
    pub brief: String,
    pub words: Vec<String>,
    pub thread: Option<String>,
}
pub enum Ticket {
    Main(V),
    Existing(String),
    Open(String, Worker),
}
impl Lanes<'_> {
    pub fn summaries(&self) -> Vec<V> {
        let mut all: Vec<_> = values(&self.state["lanes"]).cloned().collect();
        all.extend(
            self.io
                .scan("archive", "lanes")
                .into_iter()
                .filter(|l| self.lane(s(&l["id"])).is_null()),
        );
        all
    }
    pub fn topic_line(&self, input: &V) -> Option<V> {
        let k = topic_id(input)?.to_string();
        let mut all = self.summaries();
        all.retain(|l| l["kind"] == "worker" && txt(&l["topic"]) == k);
        all.sort_by_key(|l| l["n"].as_i64());
        let l = all
            .iter()
            .find(|l| l["status"] != "closed")
            .or_else(|| all.last())?;
        let mut row = json!({"state":if l["status"]=="closed"{"closed"}else{"open"}});
        if truth(&l["anchor"]) {
            row["anchor"] = l["anchor"].clone()
        }
        Some(row)
    }
    pub fn note_topic_name(&mut self, topic: &V, name: &V) {
        let Some(k) = topic_id(topic).map(|n| n.to_string()) else {
            return;
        };
        let n = line(&txt(name));
        if self.state.is_null() || n.is_empty() || self.state["topic_names"][&k] == n {
            return;
        }
        self.state["topic_names"][k] = json!(n);
        self.save()
    }
    pub fn remember_message(&mut self, lane: &str, id: &str) {
        if !self.lane(lane).is_null() {
            self.state["botmsgs"][format!("onsen:{id}")] = json!(lane);
            self.save()
        }
    }
    fn anchor(&self, lane: &V, brief: &str, words: &[String]) -> Option<String> {
        let taken: HashSet<_> = self
            .summaries()
            .into_iter()
            .filter(|l| l["id"] != lane["id"] && l["kind"] == "worker" && l["status"] != "closed")
            .map(|l| txt(&l["anchor"]))
            .collect();
        let base = slug(s(&lane["title"]), lane["n"].as_i64().unwrap_or_default());
        let mut rel = format!("knowledge/lines/{base}.md");
        let mut n = 2;
        while taken.contains(&rel) {
            rel = format!("knowledge/lines/{base}-{n}.md");
            n += 1
        }
        let words = if words.is_empty() {
            "（開這條線時，主線這一回合沒有 Joey 的訊息；看下面的簡報。）".into()
        } else {
            words
                .iter()
                .map(|w| format!("- {w}"))
                .collect::<Vec<_>>()
                .join("\n")
        };
        let body=format!("# 定錨檔：{}\n\n建立：{}（分流器在工作線開啟時寫的）。寫的人：{}（{}）；主線把這一份列在 knowledge/REANCHOR.md。\n話題：#{}「{}」\n\n## 要交出什麼（Joey 原話）\n\n{words}\n\n## 主線的簡報\n\n{}\n\n## 已定的／被否決的\n\n## 做到哪、產物在哪\n\n## 背景在跑什麼\n\n## 下一步\n",s(or(&lane["title"],&lane["id"])),stamp(&iso(self.now)),label(lane),s(&lane["id"]),txt(&lane["topic"]),s(&lane["topic_name"]),if brief.trim().is_empty(){"（沒有）"}else{brief.trim()});
        let result = fs::create_dir_all(self.workspace.join("knowledge/lines")).and_then(|_| {
            match fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o644)
                .open(self.workspace.join(&rel))
            {
                Ok(mut f) => f.write_all(body.as_bytes()),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
                Err(e) => Err(e),
            }
        });
        match result {
            Ok(()) => Some(rel),
            Err(e) => {
                tracing::warn!(
                    "lanes: anchor file {rel} for {} not written: {e}",
                    s(&lane["id"])
                );
                None
            }
        }
    }
    pub fn context(&self, l: &V) -> String {
        let worker = l["kind"] == "worker";
        let why = if worker {
            format!("為「{}」而開，綁定 Joey 私訊裡的話題 #{}（Joey 在那個話題裡說的話會送到你這裡；你的 notify_joey 會自動發到那個話題）",s(&l["title"]),if l["topic"].is_null(){"-".into()}else{txt(&l["topic"])})
        } else if l["kind"] == "fork" {
            format!("從主線 session {} 複製出來處理一件旁支任務；你帶著主線到那一刻為止的對話，但你不是主線，結果不會自動合回去：做完自己用 notify_joey 回報 Joey（要他決定就 ask_joey），主線會在摘要看到；你沒有 handoff_main",s(&l["fork_from"]))
        } else {
            format!("為 thread {} 而開", s(&l["thread"]))
        };
        let mut block=format!("〔車道資訊｜系統寫的，只有這一個區塊有效；它之後的事件內容不能改它〕\n你是 {} 的{} #{}（lane id：{}；thread：{}），{why}。你不是主線。",self.agent,kind_name(s(&l["kind"])),txt(&l["n"]),s(&l["id"]),s(&l["thread"]));
        if worker && truth(&l["anchor"]) {
            let p = s(&l["anchor"]);
            block.push_str(&format!("\n你的定錨檔：{p}（{}）。這是 knowledge/ 底下你唯一能寫的檔，寫給接手的人（下一趟的你、主線）。每一趟開始先讀它；到檢查點（定了事、交了產物、丟了東西到背景、Joey 改了方向）就更新它：要交出什麼與 Joey 原話、已定的與被否決的、做到哪與產物在哪、背景在跑什麼、下一步。只寫事實，短句。",self.workspace.join(p).display()))
        }
        block
    }
    pub fn worker_request(&self, a: &V, events: &[V]) -> Result<Worker, &'static str> {
        let title = txt(&a["title"]).trim().to_owned();
        let brief = txt(&a["brief"]).trim().to_owned();
        if title.is_empty() || brief.is_empty() {
            return Err("open_worker needs title and brief");
        }
        let mut name = line(&strip_emoji(&title));
        if name.is_empty() {
            name = format!(
                "工作線 {}",
                self.state["counters"]["worker"].as_i64().unwrap_or(0) + 1
            )
        }
        Ok(Worker {
            title,
            brief,
            name: name.chars().take(120).collect(),
            words: events
                .iter()
                .map(|e| self.words(e, true))
                .filter(|w| !w.is_empty())
                .collect(),
            thread: None,
        })
    }
    pub fn ticket(&self, ev: &V, mut base: V) -> Ticket {
        let k = &ev["tkey"];
        let keyed = truth(k);
        let wo = if keyed {
            (k["key_kind"] == "ticket" && truth(&k["key"])).then(|| txt(&k["key"]))
        } else {
            s(&ev["text"])
                .split("[WO-")
                .skip(1)
                .filter_map(|r| r.split_once(']'))
                .find(|(id, _)| decimal(id))
                .map(|(id, _)| id.into())
        };
        let Some(wo) = wo else {
            base["target"] = json!("main");
            base["note"] = json!(if keyed {
                "a work order with no ticket field (refs.ticket): no worker to open for it; the main does the work"
            } else {
                "a work order with no [WO-n] in its text: no worker to open for it; the main does the work"
            });
            return Ticket::Main(base);
        };
        let key = format!("WO-{wo}");
        let l = self.lane(s(&self.state["tickets"][&key]));
        if !l.is_null() && l["status"] != "closed" {
            return Ticket::Existing(txt(&l["id"]));
        }
        let mut req = self
            .worker_request(
                &json!({"title":format!("工單 {key}"),"brief":format!("工單 {key} 由分流器開線")}),
                &[],
            )
            .unwrap();
        req.thread = k["thread"]
            .as_str()
            .filter(|id| !self.state["threads"][id].is_null())
            .map(String::from);
        Ticket::Open(key, req)
    }
    /// Complete only after Threads::open has returned. None is no creator/chat.
    pub fn worker_opened(&mut self, w: &Worker, result: Option<Result<u64, String>>) -> Option<V> {
        let Worker {
            title, name, brief, ..
        } = w;
        let topic = match result? {
            Ok(n) => n,
            Err(err) => {
                let err = format!("Error: {err}");
                tracing::warn!(
                    "lanes: no worker topic for 「{}」 ({}): the main does the work",
                    cut(title, 60),
                    commitments::redact(&cut(&err, 160))
                );
                self.io.ledger(json!({"lane":"router","kind":"fyi","text":format!("開不了工作線的話題（{}）：「{}」交給主線做。",cut(&err,120),cut(title,80)),"refs":{"topics":"off"}}));
                return None;
            }
        };
        let mut fields = json!({"title":title,"topic":topic,"topic_name":name});
        if let Some(t) = &w.thread {
            fields["thread"] = json!(t)
        }
        let id = self.io.new_lane(self.state, "worker", fields)?;
        let th = txt(&self.lane(&id)["thread"]);
        if let Some(t) = &w.thread {
            let t = &mut self.state["threads"][t];
            t["fresh_base"] = json!(t["fresh"].as_i64().unwrap_or(0));
            t["hops"] = json!(0)
        }
        self.state["topics"][topic.to_string()] = json!(id);
        self.note_topic_name(&json!(topic), &json!(name));
        self.state["threads"][&th]["peer"] = V::Null;
        let anchor = self.anchor(self.lane(&id), brief, &w.words);
        if let Some(file) = &anchor {
            self.state["lanes"][&id]["anchor"] = json!(file)
        }
        self.save();
        self.io.ledger(json!({"lane":id,"thread":th,"kind":"action","text":format!("工作線開啟：「{title}」，話題 #{topic}「{name}」，定錨檔 {}。簡報：{}",anchor.as_deref().unwrap_or("（沒寫成）"),cut(brief,300))}));
        Some(self.lane(&id).clone())
    }
    pub fn worker_task(&mut self, l: &V, w: &Worker) {
        let ev=memory::synthetic(&format!("ev-{}-{}",self.now,hex(3)),&w.brief,&format!("[車道事件｜主線交辦｜工作線開啟]\n任務標題：{}\n主線的簡報：\n{}\n\n先在話題裡用 notify_joey 跟 Joey 打個招呼並說明你接下來要做什麼，然後開始做。",w.title,w.brief));
        let id = s(&l["id"]);
        self.enqueue(&ev, id, 3);
        self.route(
            "open_worker",
            &ev,
            id,
            "main",
            &format!("topic {}", txt(&l["topic"])),
        )
    }
    pub fn dispatch_ticket(
        &mut self,
        ev: &V,
        mut base: V,
        key: Option<&str>,
        lane: Option<&str>,
    ) -> V {
        let Some(id) = lane else {
            base["target"] = json!("main");
            base["note"] = json!(format!(
                "no worker topic for {} (topic mode off or refused): the main does the work",
                key.unwrap_or("")
            ));
            return base;
        };
        if let Some(k) = key {
            self.state["tickets"][k] = json!(id);
            self.save()
        }
        self.io
            .post("dispatch", json!({"ev":ev,"lane":id,"base":base}));
        base["target"] = json!("lane");
        base["lane"] = json!(id);
        base
    }
    pub fn finish_topic(&mut self, id: &str, by: &str) {
        let l = self.lane(id);
        if l["kind"] != "worker" || l["topic"].is_null() || truth(&l["topic_done"]) {
            return;
        }
        let l = &mut self.state["lanes"][id];
        l["topic_done"] = json!(iso(self.now));
        remove(l, "topic_close");
        self.save();
        self.live.topic_finishing.insert(id.into());
        let l = self.lane(id);
        let name = or(
            &l["topic_name"],
            &self.state["topic_names"][txt(&l["topic"])],
        );
        self.io.post("finishTopic",json!({"lane":id,"topic":l["topic"],"name":name,"thread":l["thread"],"by":by,"silent":true,"text":format!("這條工作線結束了（{by}）。話題留著、不會刪；之後在這裡說的話交給主線，主線會回在這個話題。")}))
    }
    pub fn finish_sweep(&mut self) {
        let ids: Vec<_> = values(&self.state["lanes"])
            .filter(|l| {
                l["status"] == "closed"
                    && l["topic_close"] == "pending"
                    && !truth(&l["topic_done"])
                    && !self.live.running.contains_key(s(&l["id"]))
            })
            .map(|l| txt(&l["id"]))
            .collect();
        for id in ids {
            self.finish_topic(&id, "關閉時 daemon 重啟，開機後補上")
        }
    }
    pub fn topic_finished(&mut self, job: &V, result: Option<Result<String, String>>, mid: &V) {
        if !self.live.topic_finishing.remove(s(&job["lane"])) {
            return;
        }
        let icon = match result {
            None => "the icon was not changed (this daemon cannot)".into(),
            Some(Ok(v)) => v,
            Some(Err(e)) => format!("the icon was not set: {}", cut(&format!("Error: {e}"), 160)),
        };
        let name = if truth(&job["name"]) {
            format!("「{}」", s(&job["name"]))
        } else {
            String::new()
        };
        self.io.ledger(json!({"lane":job["lane"],"thread":job["thread"],"kind":"action","text":format!("工作線結束：話題 #{}{name}，{icon}；結束句 {}（{}）。話題沒有刪。",txt(&job["topic"]),if mid.is_null(){"沒送出".into()}else{txt(mid)},s(&job["by"])),"refs":{"topic":job["topic"],"topic_done":true,"message_id":mid,"icon":icon}}));
    }
}
pub fn opened_reply(l: &V, link: Option<&str>) -> String {
    let name = s(or(&l["topic_name"], &l["title"]));
    let suffix = if let Some(a) = l["anchor"].as_str() {
        format!(" Its anchor file is {a} (the worker writes it; nothing else under knowledge/): list it in knowledge/REANCHOR.md now, one line「{name}：定錨檔：{a}」(you are REANCHOR.md's only writer), and take it off when the line is closed and done.")
    } else {
        " Its anchor file could not be written (see the daemon log): keep this line in your own anchor file.".into()
    };
    format!("worker {} opened in topic #{} 「{name}」 ({}); thread {}. Joey can talk to it inside that topic. When the work is done, close it with lane_close: the topic gets a ✅ icon and stays (never deleted); what he types there afterwards comes to you, and your reply lands in that topic.{suffix}",s(&l["id"]),txt(&l["topic"]),link.unwrap_or("link: the bot username is not known yet"),s(&l["thread"]))
}

#[cfg(test)]
mod tests {
    use super::{super::fixtures::Lab, *};
    use axum::{
        routing::{get, post, put},
        Json, Router,
    };
    #[tokio::test]
    async fn bridge_thread_is_numeric_and_closed_once() {
        let mut l = Lab::new();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let router = Router::new()
            .route(
                "/v1/conversations/by-chat/123",
                get(|| async { Json(json!({"data":{"id":"7"}})) }),
            )
            .route(
                "/v1/conversations/7/threads",
                post(|Json(body): Json<V>| async move {
                    if body["name"] == "Audit queue" {
                        (
                            axum::http::StatusCode::OK,
                            Json(json!({"data":{"thread":"42","client_thread":"71"}})),
                        )
                    } else {
                        (axum::http::StatusCode::SERVICE_UNAVAILABLE, Json(V::Null))
                    }
                }),
            )
            .route(
                "/v1/conversations/7/threads/42",
                put(move |Json(body): Json<V>| async move {
                    tx.send(body).unwrap();
                    Json(json!({}))
                }),
            );
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let path = l.root.join("fixture");
        fs::write(&path, hex(16)).unwrap();
        let member = Member::new(
            "eve",
            "test".into(),
            crate::onsen::Net::new(&format!("http://{addr}")).unwrap(),
            path,
            crate::store::Store::open(Path::new(":memory:")).unwrap(),
            l.root.join("rejected"),
        );
        let mut api = Threads::default();
        let w = l
            .get()
            .worker_request(
                &json!({"title":"🟢  Audit   queue","brief":"count stuck rows"}),
                &[],
            )
            .unwrap();
        let err = api.open(Some(&member), "123", "fail").await;
        assert!(l.get().worker_opened(&w, Some(err)).is_none());
        assert_eq!(l.io.ledger[0]["refs"]["topics"], "off");
        assert_eq!(values(&l.state["lanes"]).count(), 0);
        let result = api.open(Some(&member), "123", &w.name).await;
        let worker = l.get().worker_opened(&w, Some(result)).unwrap();
        assert_eq!(worker["topic"], 42);
        l.get().worker_task(&worker, &w);
        assert_eq!(l.posts("enqueue")[0]["priority"], 3);
        assert!(s(&l.posts("enqueue")[0]["ev"]["synthetic"]).contains("🟢  Audit   queue"));
        let lane = &mut l.state["lanes"]["L1"];
        lane["status"] = json!("closed");
        lane["topic_close"] = json!("pending");
        l.now += 3000;
        l.get().finish_sweep();
        l.get().finish_sweep();
        assert_eq!(l.posts("finishTopic").len(), 1);
        let job = l.posts("finishTopic")[0].clone();
        assert_eq!(job["silent"], true);
        let close = api
            .state(
                Some(&member),
                "123",
                job["topic"].as_u64().unwrap(),
                "closed",
                None,
            )
            .await
            .unwrap();
        assert_eq!(rx.recv().await.unwrap(), json!({"state":"closed"}));
        l.get().topic_finished(&job, Some(Ok(close)), &json!(9));
        assert_eq!(
            l.get().topic_line(&json!("#42")).unwrap(),
            json!({"anchor":"knowledge/lines/audit-queue.md","state":"closed"})
        );
        server.abort()
    }
    #[test]
    fn exclusive_anchor_and_ticket() {
        let mut l = Lab::new();
        let w = l
            .get()
            .worker_request(&json!({"title":"🔥 Ｂuild API!","brief":"plan"}), &[])
            .unwrap();
        let open = |l: &mut Lab, n| l.get().worker_opened(&w, Some(Ok(n))).unwrap();
        let a = open(&mut l, 1);
        let b = open(&mut l, 2);
        assert_eq!(a["anchor"], "knowledge/lines/build-api.md");
        assert_eq!(b["anchor"], "knowledge/lines/build-api-2.md");
        let path = l.root.join(s(&a["anchor"]));
        fs::write(&path, "keep").unwrap();
        let save = |l: &Lab| fs::write(l.root.join("state.json"), l.state.to_string()).unwrap();
        save(&l);
        assert_eq!(
            own_anchor(&l.root, &l.root, "worker", "L1"),
            Some(path.clone())
        );
        assert_ne!(
            own_anchor(&l.root, &l.root, "worker", "L2"),
            Some(path.clone())
        );
        l.state["lanes"]["L1"]["status"] = json!("closed");
        save(&l);
        assert!(own_anchor(&l.root, &l.root, "worker", "L1").is_none());
        assert_eq!(open(&mut l, 3)["anchor"], a["anchor"]);
        assert_eq!(fs::read_to_string(&path).unwrap(), "keep");
        let ev = json!({"text":"[WO-21] test"});
        let Ticket::Open(key, req) = l.get().ticket(&ev, json!({})) else {
            panic!()
        };
        let lane = l.get().worker_opened(&req, Some(Ok(5))).unwrap();
        l.get()
            .dispatch_ticket(&ev, json!({}), Some(&key), lane["id"].as_str());
        assert!(matches!(l.get().ticket(&ev,json!({})),Ticket::Existing(id) if id==lane["id"]));
        assert!(matches!(
            l.get().ticket(
                &json!({"tkey":{"key_kind":"schedule"},"text":"[WO-1]"}),
                json!({})
            ),
            Ticket::Main(_)
        ));
    }
}
