use super::*;
use crate::onsen::encode;
use std::{io::Write, os::unix::fs::OpenOptionsExt, time::Duration};

// libunistring returns an allocated UTF-8 buffer for the compatibility
// composition used by the old router's String.normalize("NFKC").
#[cfg_attr(
    target_os = "linux",
    link(name = "libunistring.so.5", kind = "dylib", modifiers = "+verbatim")
)]
#[cfg_attr(not(target_os = "linux"), link(name = "unistring"))]
unsafe extern "C" {
    static uninorm_nfkc: u8;
    fn u8_normalize(
        form: *const u8,
        src: *const u8,
        len: usize,
        out: *mut u8,
        length: *mut usize,
    ) -> *mut u8;
}
fn nfkc(text: &str) -> String {
    if text.is_ascii() {
        return text.into();
    }
    let mut len = 0;
    // SAFETY: the normalization form is an opaque library constant. Null
    // output asks the library to allocate, reporting the exact byte count.
    unsafe {
        let p = u8_normalize(
            &raw const uninorm_nfkc,
            text.as_ptr(),
            text.len(),
            std::ptr::null_mut(),
            &mut len,
        );
        if p.is_null() {
            return text.into();
        }
        let out = String::from_utf8_lossy(std::slice::from_raw_parts(p, len)).into_owned();
        libc::free(p.cast());
        out
    }
}
fn strip_emoji(title: &str) -> String {
    let mut out = String::new();
    let mut start = 0;
    for (a, b) in find_all(
        r"\p{Extended_Pictographic}|[\x{1F1E6}-\x{1F1FF}\x{1F3FB}-\x{1F3FF}\x{FE0E}\x{FE0F}\x{200D}\x{20E3}\x{E0020}-\x{E007F}]",
        title,
    ) {
        out += &title[start..a];
        start = b
    }
    out += &title[start..];
    out
}
pub(super) fn slug(title: &str, fallback: &str) -> String {
    let t = nfkc(&strip_emoji(title)).to_lowercase();
    let name = find_all(r"[\p{L}\p{N}]+", &t)
        .iter()
        .map(|&(a, b)| &t[a..b])
        .collect::<Vec<_>>()
        .join("-");
    let shortened = name.chars().take(48).collect::<String>();
    let v = shortened.trim_end_matches('-');
    if v.is_empty() {
        fallback.into()
    } else {
        v.into()
    }
}
fn why(r: &V) -> String {
    if r.is_null() {
        return "no mesh credential".into();
    }
    let j = &r["json"];
    let info = [&j["error"]["message"], &j["detail"], &j["error"]]
        .into_iter()
        .find(|v| !v.is_null())
        .map(strval)
        .unwrap_or_default();
    let mut msg = format!("HTTP {}", r["status"]);
    if !info.is_empty() {
        msg += ": ";
        msg += &info
    }
    cut(&msg, 300).into()
}
impl<P: Ports> Router<P> {
    fn chat_id(&self) -> String {
        if let Some(dir) = self.conf.daemon_state("tg") {
            let access = crate::render::Access::load(&dir.join("access.json"));
            if let Some(chat) = access.allow.first().filter(|s| !s.is_empty()) {
                return chat.clone();
            }
        }
        self.conf
            .owner
            .as_ref()
            .filter(|s| !s.is_empty())
            .map(|name| format!("member:{name}"))
            .unwrap_or_default()
    }
    async fn core(&self, method: reqwest::Method, path: &str, body: Option<V>, secs: u64) -> V {
        let Some(member) = &self.member else {
            return V::Null;
        };
        match member
            .request(method, path, body.as_ref(), None, Duration::from_secs(secs))
            .await
        {
            Ok((status, j)) => json!({"status":status,"json":j}),
            Err(_) => V::Null,
        }
    }
    async fn conversation(&mut self, chat: &str) -> Result<String, String> {
        if let Some(id) = chat
            .strip_prefix("onsen:")
            .filter(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()))
        {
            return Ok(id.into());
        }
        if let Some((id, at)) = self.rt.conversations.get(chat) {
            if self.now - *at < 600000 {
                return Ok(id.clone());
            }
        }
        let r = self
            .core(
                reqwest::Method::GET,
                &format!("/v1/conversations/by-chat/{}", encode(chat)),
                None,
                5,
            )
            .await;
        if r["status"] != 200 || r["json"]["data"]["id"].is_null() {
            return Err(format!(
                "Error: Onsen has no conversation for chat {chat} ({})",
                why(&r)
            ));
        }
        let id = strval(&r["json"]["data"]["id"]);
        self.rt
            .conversations
            .insert(chat.into(), (id.clone(), self.now));
        Ok(id)
    }
    async fn open_thread(&mut self, chat: &str, name: &str) -> Result<i64, String> {
        let cid = self.conversation(chat).await?;
        let r = self
            .core(
                reqwest::Method::POST,
                &format!("/v1/conversations/{}/threads", encode(&cid)),
                Some(json!({"name":cut(name,128)})),
                10,
            )
            .await;
        let j = &r["json"];
        let thread = if j["data"]["thread"].is_null() {
            &j["thread"]
        } else {
            &j["data"]["thread"]
        };
        if !r.is_null() && n(&r["status"]) < 300 && pattern::matches(r"^\d+$", &strval(thread)) {
            return Ok(n(thread));
        }
        Err(format!(
            "Error: Onsen did not open the thread ({})",
            why(&r)
        ))
    }
    async fn close_thread(&mut self, chat: &str, topic: &str) -> Result<String, String> {
        let cid = self.conversation(chat).await?;
        let r = self
            .core(
                reqwest::Method::PUT,
                &format!("/v1/conversations/{}/threads/{topic}", encode(&cid)),
                Some(json!({"state":"closed"})),
                10,
            )
            .await;
        if r.is_null() || n(&r["status"]) >= 300 {
            return Err(format!(
                "Error: Onsen did not take the thread's closed ({})",
                why(&r)
            ));
        }
        Ok(format!(
            "thread {topic} closed in Onsen (the bridge sets the topic's icon)"
        ))
    }
    fn write_anchor(&self, l: &V, brief: &str, words: &[String]) -> Option<String> {
        let workspace = self.conf.workspace.as_ref()?;
        let used = self
            .rt
            .lane_order
            .iter()
            .map(|id| &self.state["lanes"][id])
            .filter(|v| v["id"] != l["id"] && v["kind"] == "worker" && v["status"] != "closed")
            .map(|v| s(&v["anchor"]))
            .collect::<HashSet<_>>();
        let base = slug(s(&l["title"]), &format!("worker-{}", l["n"]));
        let mut rel = format!("knowledge/lines/{base}.md");
        let mut suffix = 2;
        while used.contains(rel.as_str()) {
            rel = format!("knowledge/lines/{base}-{suffix}.md");
            suffix += 1
        }
        let user = self.q("botUsername", V::Null);
        let user = s(&user).trim().trim_start_matches('@');
        let topic = strval(&l["topic"]);
        let link = if user.is_empty() {
            String::new()
        } else {
            format!(" https://t.me/{user}/{topic}")
        };
        let words = if words.is_empty() {
            "（開這條線時，主線這一回合沒有 Joey 的訊息；看下面的簡報。）".into()
        } else {
            words
                .iter()
                .map(|w| format!("- {w}"))
                .collect::<Vec<_>>()
                .join("\n")
        };
        let text=format!("# 定錨檔：{}\n\n建立：{}（分流器在工作線開啟時寫的）。寫的人：{}（{}）；主線把這一份列在 knowledge/REANCHOR.md。\n話題：#{topic}「{}」{link}\n\n## 要交出什麼（Joey 原話）\n\n{words}\n\n## 主線的簡報\n\n{}\n\n## 已定的／被否決的\n\n## 做到哪、產物在哪\n\n## 背景在跑什麼\n\n## 下一步\n",or(&l["title"],s(&l["id"])),stamp(&iso(self.now)),label(l),s(&l["id"]),s(&l["topic_name"]),if brief.trim().is_empty(){"（沒有）"}else{brief.trim()});
        let write = || -> std::io::Result<()> {
            std::fs::create_dir_all(workspace.join("knowledge/lines"))?;
            match std::fs::OpenOptions::new()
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
                tracing::warn!(
                    "lanes: anchor file {rel} for {} not written: {e}",
                    s(&l["id"])
                );
                None
            }
        }
    }
    pub async fn open_worker(
        &mut self,
        title: &str,
        brief: &str,
        thread: Option<&str>,
        words: &[String],
    ) -> Option<V> {
        self.rt.topic_refusal.clear();
        let chat = self.chat_id();
        if self.conf.lanes_worker_topics.as_deref().map(str::trim) == Some("off")
            || self.member.is_none()
            || chat.is_empty()
        {
            return None;
        }
        let v = self.q("topicsUsable", V::Null);
        if v["usable"] == false {
            let why = s(&v["why"]);
            self.rt.topic_refusal = why.into();
            self.ledger(json!({"lane":"router","kind":"fyi","text":format!("沒開工作線的話題（{}）：「{}」交給主線做。",cut(why,160),cut(title,80)),"refs":{"topics":"not-used"}}));
            return None;
        }
        let name = flat(&strip_emoji(title));
        let name = if name.is_empty() {
            format!("工作線 {}", n(&self.state["counters"]["worker"]) + 1)
        } else {
            name.chars().take(120).collect()
        };
        let topic = match self.open_thread(&chat, &name).await {
            Ok(t) => t,
            Err(e) => {
                self.ledger(json!({"lane":"router","kind":"fyi","text":format!("開不了工作線的話題（{}）：「{}」交給主線做。",cut(&e,120),cut(title,80)),"refs":{"topics":"off"}}));
                return None;
            }
        };
        let mut l = self.new_lane(
            "worker",
            json!({"title":title,"topic":topic,"topic_name":name,"thread":thread}),
        );
        if let Some(t) = thread {
            self.fresh_run(t)
        }
        let id = strval(&l["id"]);
        self.state["topics"][topic.to_string()] = json!(id);
        self.state["topic_names"][topic.to_string()] = json!(name);
        self.state["threads"][s(&l["thread"])]["peer"] = V::Null;
        if let Some(rel) = self.write_anchor(&l, brief, words) {
            l["anchor"] = json!(rel)
        }
        self.state["lanes"][&id] = l.clone();
        self.save();
        self.ledger(json!({"lane":id,"thread":l["thread"],"kind":"action","text":format!("工作線開啟：「{title}」，話題 #{topic}「{name}」，定錨檔 {}。簡報：{}",or(&l["anchor"],"（沒寫成）"),cut(brief,300))}));
        Some(l)
    }
    pub(super) async fn worker_for_ticket(&mut self, ev: &V, base: V) -> V {
        let keyed = yes(&ev["tkey"]);
        let text = s(&ev["text"]);
        let wo = if keyed {
            if ev["tkey"]["key_kind"] == "ticket" {
                strval(&ev["tkey"]["key"])
            } else {
                String::new()
            }
        } else {
            find_all(r"\[WO-\d+\]", text)
                .first()
                .map(|&(a, b)| text[a + 4..b - 1].to_string())
                .unwrap_or_default()
        };
        if wo.is_empty() {
            return plus(
                base,
                json!({"target":"main","note":if keyed{"a work order with no ticket field (refs.ticket): no worker to open for it; the main does the work"}else{"a work order with no [WO-n] in its text: no worker to open for it; the main does the work"}}),
            );
        }
        let key = format!("WO-{wo}");
        let mut l = self.lane(s(&self.state["tickets"][&key]));
        if l.is_null() || l["status"] == "closed" {
            let tid = ev["tkey"]["thread"]
                .as_str()
                .filter(|tid| !self.thread(tid).is_null());
            let Some(opened) = self
                .open_worker(
                    &format!("工單 {key}"),
                    &format!("工單 {key} 由分流器開線"),
                    tid,
                    &[],
                )
                .await
            else {
                return plus(
                    base,
                    json!({"target":"main","note":format!("no worker topic for {key} ({}): the main does the work",if self.rt.topic_refusal.is_empty(){"topic mode off or refused"}else{"topic mode not usable"})}),
                );
            };
            l = opened;
            self.state["tickets"][key] = l["id"].clone();
            self.save()
        }
        self.dispatch(ev, &l, base)
    }
    pub async fn finish_topic(&mut self, lane: &str, by: &str) {
        let l = self.lane(lane);
        if l["kind"] != "worker" || l["topic"].is_null() || yes(&l["topic_done"]) {
            return;
        }
        let live = &mut self.state["lanes"][lane];
        live["topic_done"] = json!(iso(self.now));
        remove(live, "topic_close");
        self.save();
        let chat = self.chat_id();
        let topic = strval(&l["topic"]);
        let name = or(&l["topic_name"], s(&self.state["topic_names"][&topic])).to_owned();
        let icon = if self.member.is_some() && !chat.is_empty() {
            self.close_thread(&chat, &topic)
                .await
                .unwrap_or_else(|e| format!("the icon was not set: {}", cut(&e, 160)))
        } else {
            "the icon was not changed (this daemon cannot)".into()
        };
        let id=self.ports.request("pushJoey",json!({"lane":l,"text":format!("這條工作線結束了（{by}）。話題留著、不會刪；之後在這裡說的話交給主線，主線會回在這個話題。"),"silent":true})).await;
        self.ledger(json!({"lane":lane,"thread":l["thread"],"kind":"action","text":format!("工作線結束：話題 #{topic}{}，{icon}；結束句 {}（{by}）。話題沒有刪。",if name.is_empty(){String::new()}else{format!("「{name}」")},if id.is_null(){"沒送出".into()}else{strval(&id)}),"refs":{"topic":l["topic"],"topic_done":true,"message_id":id,"icon":icon}}))
    }
}
