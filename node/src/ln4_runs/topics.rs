//! A75–76 and A81. Thread creation is the admission check. Finishing is
//! reserved durably before network I/O, even when the bridge is unavailable.
use super::tasks::{dispatch, mesh, TaskIo};
use super::*;
use crate::onsen::{encode, Member};
use std::{
    fs,
    io::Write,
    os::unix::fs::OpenOptionsExt,
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::time::Instant;

fn plain_name(title: &str, next: u64) -> String {
    let plain = folded(&unicode::strip_emoji(title));
    if plain.trim().is_empty() {
        format!("工作線 {next}")
    } else {
        plain.trim().chars().take(120).collect()
    }
}
fn slug(title: &str, n: u64) -> String {
    let plain = unicode::nfkc(&unicode::strip_emoji(title)).to_lowercase();
    let slug = plain
        .split(|c| !unicode::letter_or_number(c))
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    let head: String = slug.chars().take(48).collect();
    let base = head.trim_end_matches('-');
    if base.is_empty() {
        format!("worker-{n}")
    } else {
        base.into()
    }
}
fn link(bot: &str, thread: &str) -> Option<String> {
    let name = bot.trim();
    let name = name.strip_prefix('@').unwrap_or(name);
    (!name.is_empty()).then(|| format!("https://t.me/{name}/{thread}"))
}
fn anchor(
    workspace: &Path,
    s: &State,
    lane: &Lane,
    brief: &str,
    words: &[String],
    bot: &str,
    stamp: &str,
) -> Option<String> {
    let taken: HashSet<&str> = s
        .lanes
        .iter()
        .filter(|l| l.id != lane.id && l.kind == "worker" && l.status != "closed")
        .filter_map(|l| l.anchor.as_deref())
        .collect();
    let title = lane.title.as_deref().unwrap_or(&lane.id);
    let base = slug(lane.title.as_deref().unwrap_or(""), lane.n);
    let mut rel = format!("knowledge/lines/{base}.md");
    for i in 2.. {
        if !taken.contains(rel.as_str()) {
            break;
        }
        rel = format!("knowledge/lines/{base}-{i}.md")
    }
    let topic = lane.topic.map_or("-".into(), |t| t.to_string());
    let url = lane
        .topic
        .and_then(|_| link(bot, &topic))
        .map(|l| format!(" {l}"))
        .unwrap_or_default();
    let name = lane.topic_name.as_deref().unwrap_or("");
    let words = if words.is_empty() {
        "（開這條線時，主線這一回合沒有 Joey 的訊息；看下面的簡報。）".to_string()
    } else {
        words
            .iter()
            .map(|w| format!("- {w}"))
            .collect::<Vec<_>>()
            .join("\n")
    };
    let brief = if brief.trim().is_empty() {
        "（沒有）"
    } else {
        brief.trim()
    };
    let text=format!("# 定錨檔：{title}\n\n建立：{stamp}（分流器在工作線開啟時寫的）。寫的人：{}（{}）；主線把這一份列在 knowledge/REANCHOR.md。\n話題：#{topic}「{name}」{url}\n\n## 要交出什麼（Joey 原話）\n\n{words}\n\n## 主線的簡報\n\n{brief}\n\n## 已定的／被否決的\n\n## 做到哪、產物在哪\n\n## 背景在跑什麼\n\n## 下一步\n",lane.label(),lane.id);
    let write = || -> std::io::Result<()> {
        fs::create_dir_all(workspace.join("knowledge/lines"))?;
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o644)
            .open(workspace.join(&rel))
        {
            Ok(mut f) => f.write_all(text.as_bytes()),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
            Err(e) => Err(e),
        }
    };
    match write() {
        Ok(()) => Some(rel),
        Err(e) => {
            tracing::warn!("lanes: anchor file {rel} for {} not written: {e}", lane.id);
            None
        }
    }
}
fn digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}
fn why(r: Option<&(u16, Value)>) -> String {
    let Some((code, b)) = r else {
        return "no mesh credential".into();
    };
    let d = [&b["error"]["message"], &b["detail"], &b["error"]]
        .into_iter()
        .find(|x| !x.is_null());
    let suffix = d
        .filter(|v| flag(v))
        .map(|v| {
            format!(
                ": {}",
                v.as_str().map_or_else(|| v.to_string(), str::to_string)
            )
        })
        .unwrap_or_default();
    cut(&format!("HTTP {code}{suffix}"), 300).into()
}
/// One bridge per agent. No Telegram API requests are made by the node.
pub struct Bridge {
    pub member: Arc<Member>,
    pub base: String,
    pub bot: String,
    conversations: Mutex<HashMap<String, (Instant, String)>>,
}
impl Bridge {
    pub fn new(member: Arc<Member>, base: String, bot: String) -> Self {
        Self {
            member,
            base,
            bot,
            conversations: Default::default(),
        }
    }
    async fn conversation(&self, chat: &str) -> Result<String, String> {
        if let Some(id) = chat.strip_prefix("onsen:").filter(|s| digits(s)) {
            return Ok(id.into());
        }
        if let Some((_, id)) = self
            .conversations
            .lock()
            .unwrap()
            .get(chat)
            .filter(|(at, _)| at.elapsed() < Duration::from_secs(600))
        {
            return Ok(id.clone());
        }
        let r = self
            .member
            .get(
                &format!("/v1/conversations/by-chat/{}", encode(chat)),
                Duration::from_secs(5),
            )
            .await
            .ok();
        let Some((_, body)) = r
            .as_ref()
            .filter(|(status, b)| *status == 200 && !b["data"]["id"].is_null())
        else {
            return Err(format!(
                "Error: Onsen has no conversation for chat {chat} ({})",
                why(r.as_ref())
            ));
        };
        let id = string(&body["data"]["id"]);
        self.conversations
            .lock()
            .unwrap()
            .insert(chat.into(), (Instant::now(), id.clone()));
        Ok(id)
    }
    async fn create(&self, chat: &str, name: &str) -> Result<u64, String> {
        let cid = self.conversation(chat).await?;
        let r = self
            .member
            .request(
                reqwest::Method::POST,
                &format!("/v1/conversations/{}/threads", encode(&cid)),
                Some(&json!({"name":cut(name,128)})),
                None,
                Duration::from_secs(10),
            )
            .await
            .ok();
        let thread = r
            .as_ref()
            .filter(|(status, _)| *status < 300)
            .map(|(_, b)| {
                if b["data"]["thread"].is_null() {
                    string(&b["thread"])
                } else {
                    string(&b["data"]["thread"])
                }
            })
            .unwrap_or_default();
        if digits(&thread) {
            if let Ok(n) = thread.parse() {
                tracing::info!("connector: thread {thread} 「{name}」 opened in conversation {cid} (the bridge draws it)");
                return Ok(n);
            }
        }
        Err(format!(
            "Error: Onsen did not open the thread ({})",
            why(r.as_ref())
        ))
    }
    async fn close(&self, chat: &str, topic: u64) -> Result<String, String> {
        let cid = self.conversation(chat).await?;
        let r = self
            .member
            .request(
                reqwest::Method::PUT,
                &format!("/v1/conversations/{}/threads/{topic}", encode(&cid)),
                Some(&json!({"state":"closed"})),
                None,
                Duration::from_secs(10),
            )
            .await
            .ok();
        if !r.as_ref().is_some_and(|(status, _)| *status < 300) {
            return Err(format!(
                "Error: Onsen did not take the thread's closed ({})",
                why(r.as_ref())
            ));
        }
        Ok(format!(
            "thread {topic} closed in Onsen (the bridge sets the topic's icon)"
        ))
    }
    async fn topic_link(&self, chat: &str, topic: u64) -> Option<String> {
        let cid = self.conversation(chat).await.ok()?;
        let end = Instant::now() + Duration::from_secs(3);
        let bot = if self.bot.is_empty() {
            crate::commands::bot_name(&self.member).await
        } else {
            self.bot.clone()
        };
        if !bot.is_empty() {
            loop {
                if let Ok((_, b)) = self
                    .member
                    .get(
                        &format!("/v1/conversations/{}/threads?limit=100", encode(&cid)),
                        Duration::from_secs(3),
                    )
                    .await
                {
                    let rows = if b["items"].is_null() {
                        &b["data"]["items"]
                    } else {
                        &b["items"]
                    };
                    if let Some(it) = list(rows)
                        .iter()
                        .find(|v| string(&v["thread"]) == topic.to_string())
                        .filter(|v| flag(&v["client_thread"]))
                    {
                        return link(
                            &bot,
                            &number(&it["client_thread"]).unwrap_or(f64::NAN).to_string(),
                        );
                    }
                }
                let wait = Duration::from_millis(500);
                if Instant::now() + wait > end {
                    break;
                }
                tokio::time::sleep(wait).await
            }
        }
        let base = self.base.trim_end_matches('/');
        Some(format!(
            "{}/onsen/next/#/conversation/{}",
            base.strip_suffix("/api/onsen").unwrap_or(base),
            encode(&cid)
        ))
    }
}

pub struct Workers<'a> {
    pub workspace: &'a Path,
    pub chat: &'a str,
    pub bridge: Option<&'a Bridge>,
    pub next_worker: u64,
    pub refusal: String,
    /// The Onsen adapter always says usable. None includes a failed probe.
    pub verdict: Option<(bool, String)>,
}
impl Workers<'_> {
    /// Ticket callers keep their original event. Only main creates the greeting.
    pub async fn open_lane(
        &mut self,
        io: &mut impl TaskIo,
        s: &mut State,
        title: &str,
        brief: &str,
        thread: Option<&str>,
        words: &[String],
    ) -> Option<Lane> {
        self.refusal.clear();
        let bridge = self.bridge.filter(|_| !self.chat.is_empty())?;
        if let Some((false, why)) = &self.verdict {
            self.refusal = why.clone();
            tracing::warn!("lanes: no worker topic for 「{}」: {why}", cut(title, 60));
            io.ledger(json!({"lane":"router","kind":"fyi","text":format!("沒開工作線的話題（{}）：「{}」交給主線做。",cut(why,160),cut(title,80)),"refs":{"topics":"not-used"}}));
            return None;
        }
        let name = plain_name(title, self.next_worker);
        let topic = match bridge.create(self.chat, &name).await {
            Ok(t) => t,
            Err(e) => {
                tracing::warn!(
                    "lanes: no worker topic for 「{}」 ({}): the main does the work",
                    cut(title, 60),
                    cut(&e, 160)
                );
                io.ledger(json!({"lane":"router","kind":"fyi","text":format!("開不了工作線的話題（{}）：「{}」交給主線做。",cut(&e,120),cut(title,80)),"refs":{"topics":"off"}}));
                return None;
            }
        };
        let mut opts = json!({"title":title,"topic":topic,"topic_name":name});
        let thread = thread.filter(|id| !id.is_empty());
        if let Some(id) = thread {
            opts["thread"] = json!(id)
        }
        let id = io.allocate(s, "worker", opts)?;
        self.next_worker += 1;
        let mut l = s.lane(&id)?.clone();
        if let Some(t) = thread.and_then(|id| s.threads.get_mut(id)) {
            t["fresh_base"] = json!(t["fresh"].as_u64().unwrap_or_default());
            t["hops"] = json!(0)
        }
        s.topics.insert(topic.to_string(), id.clone());
        s.topic_names.insert(topic.to_string(), name.clone());
        s.threads.get_mut(&l.thread)?["peer"] = Value::Null;
        l.anchor = anchor(
            self.workspace,
            s,
            &l,
            brief,
            words,
            &bridge.bot,
            &io.stamp(&iso(io.now())),
        );
        s.lane_mut(&id)?.anchor = l.anchor.clone();
        io.save(s);
        io.ledger(json!({"lane":id,"thread":l.thread,"kind":"action","text":format!("工作線開啟：「{title}」，話題 #{topic}「{name}」，定錨檔 {}。簡報：{}",l.anchor.as_deref().unwrap_or("（沒寫成）"),cut(brief,300))}));
        Some(l)
    }
    pub async fn open_worker(
        &mut self,
        io: &mut impl TaskIo,
        s: &mut State,
        title: &str,
        brief: &str,
        words: &[String],
    ) -> String {
        let (title, brief) = (title.trim(), brief.trim());
        if title.is_empty() || brief.is_empty() {
            return "open_worker needs title and brief".into();
        }
        let words = words
            .iter()
            .filter(|w| !w.is_empty())
            .cloned()
            .collect::<Vec<_>>();
        let Some(l) = self.open_lane(io, s, title, brief, None, &words).await else {
            let why = if self.refusal.is_empty() {
                "its topic mode is off, or Telegram refused"
            } else {
                &self.refusal
            };
            return format!("refused: this bot cannot open a topic in Joey's private chat now ({why}). Nothing was opened: do the work yourself, or fork(task) for a side task.");
        };
        let topic = l.topic.unwrap();
        let name = l.topic_name.as_deref().unwrap_or(title);
        let ev=mesh(&format!("ev-{}-{}",io.now(),short_id()),brief,format!("[車道事件｜主線交辦｜工作線開啟]\n任務標題：{title}\n主線的簡報：\n{brief}\n\n先在話題裡用 notify_joey 跟 Joey 打個招呼並說明你接下來要做什麼，然後開始做。"));
        dispatch(io, &l, ev, 3, "open_worker", format!("topic {topic}"));
        let url = self
            .bridge
            .unwrap()
            .topic_link(self.chat, topic)
            .await
            .unwrap_or_else(|| "link: the bot username is not known yet".into());
        let suffix=match &l.anchor{
            Some(a)=>format!(" Its anchor file is {a} (the worker writes it; nothing else under knowledge/): list it in knowledge/REANCHOR.md now, one line「{name}：定錨檔：{a}」(you are REANCHOR.md's only writer), and take it off when the line is closed and done."),
            None=>" Its anchor file could not be written (see the daemon log): keep this line in your own anchor file.".into()
        };
        format!("worker {} opened in topic #{topic} 「{name}」 ({url}); thread {}. Joey can talk to it inside that topic. When the work is done, close it with lane_close: the topic gets a ✅ icon and stays (never deleted); what he types there afterwards comes to you, and your reply lands in that topic.{suffix}",l.id,l.thread)
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::Temp;
    use super::*;
    #[test]
    fn anchors_are_reserved_only_by_open_workers() {
        let temp = Temp::new();
        let mut s = State::default();
        assert_eq!(slug(" Ｄａｔａ ① 👨‍🔧✅", 1), "data-1");
        assert_eq!(slug("🇹🇼✅", 3), "worker-3");
        assert_eq!(plain_name("✅  查帳", 1), "查帳");
        assert_eq!(plain_name("🤖", 1), "工作線 1");
        for (i, base) in [(1, "data-1"), (2, "data-1-2"), (3, "data-1")] {
            let mut l = Lane {
                id: i.to_string(),
                kind: "worker".into(),
                n: i,
                title: Some("Data 1".into()),
                topic: Some(17),
                ..Default::default()
            };
            if i == 3 {
                s.lanes[0].status = "closed".into()
            }
            let rel = anchor(&temp.0, &s, &l, "hello", &[], "@bot", "01-01 08:00").unwrap();
            assert_eq!(rel, format!("knowledge/lines/{base}.md"));
            let path = temp.0.join(&rel);
            let text = fs::read_to_string(&path).unwrap();
            if i == 3 {
                assert_eq!(text, "edited")
            } else {
                assert!(
                    text.contains("主線這一回合沒有 Joey 的訊息")
                        && text.contains("https://t.me/bot/17")
                        && text.ends_with("## 下一步\n")
                );
                fs::write(path, "edited").unwrap()
            }
            l.anchor = Some(rel);
            s.lanes.push(l)
        }
    }
}

/// A81. Pass only the captured row to background work, never the agent actor.
pub struct Finish {
    pub lane: Lane,
    pub by: String,
    pub name: Option<String>,
    pub topic: u64,
}
pub fn reserve(
    io: &mut impl Journal,
    s: &mut State,
    id: &str,
    by: &str,
    tg: bool,
) -> Option<Finish> {
    let lane = s.lane_mut(id)?;
    if !tg || lane.kind != "worker" || lane.topic_done.is_some() {
        return None;
    }
    let topic = lane.topic?;
    lane.topic_done = Some(iso(io.now()));
    lane.topic_close = None;
    let lane = lane.clone();
    io.save(s);
    let name = lane
        .topic_name
        .clone()
        .or_else(|| s.topic_names.get(&topic.to_string()).cloned());
    Some(Finish {
        lane,
        by: by.to_string(),
        name,
        topic,
    })
}
pub trait FinishIo: Send + Sync + 'static {
    fn push_joey(
        &self,
        lane: &Lane,
        text: String,
        silent: bool,
    ) -> impl std::future::Future<Output = Option<Value>> + Send;
    fn ledger(&self, row: Value);
}
impl Finish {
    pub async fn send(self, bridge: Option<&Bridge>, chat: &str, io: &impl FinishIo) {
        let Self {
            lane,
            by,
            name,
            topic,
        } = self;
        let icon = match bridge.filter(|_| !chat.is_empty()) {
            Some(b) => b
                .close(chat, topic)
                .await
                .unwrap_or_else(|e| format!("the icon was not set: {}", cut(&e, 160))),
            None => "the icon was not changed (this daemon cannot)".into(),
        };
        let id=io.push_joey(&lane,format!("這條工作線結束了（{by}）。話題留著、不會刪；之後在這裡說的話交給主線，主線會回在這個話題。"),true).await;
        let label = name
            .filter(|n| !n.is_empty())
            .map(|n| format!("「{n}」"))
            .unwrap_or_default();
        let sent = id
            .as_ref()
            .filter(|v| !v.is_null())
            .map(string)
            .unwrap_or_else(|| "沒送出".into());
        io.ledger(json!({"lane":lane.id,"thread":lane.thread,"kind":"action","text":format!("工作線結束：話題 #{topic}{label}，{icon}；結束句 {sent}（{by}）。話題沒有刪。"),
            "refs":{"topic":topic,"topic_done":true,"message_id":id,"icon":icon}}))
    }
}
#[derive(Default)]
pub struct Finishing {
    active: Arc<Mutex<HashMap<String, tokio::sync::oneshot::Receiver<()>>>>,
}
impl Finishing {
    pub fn spawn(
        &self,
        finish: Finish,
        bridge: Option<Arc<Bridge>>,
        chat: String,
        io: Arc<impl FinishIo>,
    ) {
        let id = finish.lane.id.clone();
        let active = self.active.clone();
        let (tx, rx) = tokio::sync::oneshot::channel();
        active.lock().unwrap().insert(id.clone(), rx);
        tokio::spawn(async move {
            finish.send(bridge.as_deref(), &chat, &*io).await;
            active.lock().unwrap().remove(&id);
            let _ = tx.send(());
        });
    }
    pub async fn drain(&self) {
        let pending = std::mem::take(&mut *self.active.lock().unwrap());
        futures_util::future::join_all(pending.into_values()).await;
    }
}
