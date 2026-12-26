//! A52. Delivery-only prefetch and post-commit acknowledgments.
use super::*;
use crate::{
    config::AgentConf,
    http::Seat,
    now_ms,
    onsen::{iso, Fail, Member},
};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
};

const PATH: &str = "/v1/notifications?reason=mention&read=unread&limit=20";
fn decimal(id: &str) -> bool {
    (1..=18).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit())
}
pub fn item_text(it: &V) -> String {
    let post = [
        &it["post_id"],
        &it["refs"]["post_id"],
        &it["payload"]["post_id"],
    ]
    .into_iter()
    .map(st)
    .find(|p| decimal(p))
    .map(|p| format!("（貼文 {p}）"))
    .unwrap_or_default();
    format!("〔點名你的動態〕有人在動態上點名你{post}；那幾行在這一次附上的「點名你的動態」區塊，要看全文用 feed_open")
}
#[derive(Debug, Clone)]
pub struct Block {
    pub text: String,
    pub posts: Vec<String>,
    pub count: usize,
}
pub fn block(body: &V) -> Option<Block> {
    let items = body["items"].as_array()?;
    let map: HashMap<_, _> = arr(&body["cards"])
        .iter()
        .filter(|c| !c["post_id"].is_null() && !s(&c["line"]).is_empty())
        .map(|c| (st(&c["post_id"]), s(&c["line"])))
        .collect();
    let mut posts = vec![];
    let mut lines = vec![];
    for it in items
        .iter()
        .filter(|i| i["reason"] == "mention" && !yes(&i["read_at"]))
    {
        let p = st(&it["post_id"]);
        if let Some(line) = map.get(&p).filter(|_| !p.is_empty() && !posts.contains(&p)) {
            posts.push(p);
            lines.push(*line)
        }
    }
    if posts.is_empty() {
        return None;
    }
    let count = posts
        .len()
        .max(n(&body["counts"]["mention"]).max(0) as usize);
    let mut text=format!("〔點名你的動態｜{count} 則。別人在你的單或你名下的串上說了什麼；只讓你知道，要看全文用 feed_open〕\n{}",lines.join("\n"));
    if count > posts.len() {
        text += &format!("\n還有 {} 則沒列出，下一次附上", count - posts.len())
    }
    Some(Block { text, posts, count })
}
pub struct Mentions {
    enabled: bool,
    timeout: u64,
    stats: Mutex<V>,
}
impl Mentions {
    pub fn new(c: &AgentConf) -> Arc<Self> {
        Arc::new(Self {
            enabled: on(
                c.lanes_mention_cards.as_deref().unwrap_or(""),
                c.member.as_deref().unwrap_or(&c.name),
            ),
            timeout: c
                .lanes_mention_timeout_ms
                .filter(|n| *n > 0)
                .unwrap_or(2000),
            stats: Mutex::new(
                json!({"fetched":0,"blocks":0,"lines":0,"read":0,"read_failed":0,"failed":0,"last_error":null,"last_at":null}),
            ),
        })
    }
    pub fn health(&self) -> V {
        let mut h = self.stats.lock().unwrap().clone();
        h["on"] = json!(self.enabled);
        h
    }
    async fn request(&self, m: &Member, path: &str, read: bool) -> Result<V, String> {
        let dur = Duration::from_millis(self.timeout);
        let data = json!({"read":true});
        let req = m.request(
            if read {
                reqwest::Method::PUT
            } else {
                reqwest::Method::GET
            },
            path,
            read.then_some(&data),
            None,
            dur,
        );
        match tokio::time::timeout(dur + Duration::from_millis(250), req).await {
            Err(_) => Err(format!("no answer within {} ms", self.timeout)),
            Ok(Err(Fail::NoCredential)) => Err("no credential".into()),
            Ok(Err(e)) => Err(cut(&e.to_string(), if read { 120 } else { 200 }).into()),
            Ok(Ok((200..=299, v))) => Ok(v),
            Ok(Ok((status, v))) => Err(format!(
                "HTTP {status}{}",
                if !read && yes(&v["error"]["code"]) {
                    format!(" {}", st(&v["error"]["code"]))
                } else {
                    String::new()
                }
            )),
        }
    }
    pub async fn fetch(&self, m: &Member) -> Option<Block> {
        if !self.enabled {
            return None;
        }
        {
            let mut h = self.stats.lock().unwrap();
            h["fetched"] = json!(n(&h["fetched"]) + 1);
            h["last_at"] = json!(iso(now_ms()));
        }
        let res = self.request(m, PATH, false).await;
        let mut h = self.stats.lock().unwrap();
        match res {
            Err(err) => {
                h["failed"] = json!(n(&h["failed"]) + 1);
                h["last_error"] = json!(err);
                tracing::warn!("lanes: mention cards: GET {PATH} failed ({err}); this delivery goes without them");
                None
            }
            Ok(body) => {
                let b = block(&body)?;
                h["blocks"] = json!(n(&h["blocks"]) + 1);
                h["lines"] = json!(n(&h["lines"]) + b.posts.len() as i64);
                Some(b)
            }
        }
    }
    pub fn read(self: &Arc<Self>, member: Arc<Member>, posts: &[String]) {
        let mut seen = HashSet::new();
        for p in posts.iter().filter(|p| decimal(p) && seen.insert(*p)) {
            let (this, m, p) = (self.clone(), member.clone(), p.clone());
            tokio::spawn(async move {
                let key = match this.request(&m, &format!("/v1/posts/{p}/read"), true).await {
                    Ok(_) => "read",
                    Err(e) => {
                        tracing::warn!("lanes: mention cards: marking post {p} read failed ({e})");
                        "read_failed"
                    }
                };
                let mut h = this.stats.lock().unwrap();
                h[key] = json!(n(&h[key]) + 1);
            });
        }
    }
}
#[derive(Default)]
pub struct Info {
    pub mentions: Option<Block>,
    pub mailbox: Option<context::Mailbox>,
}
pub fn first(g: &V) -> bool {
    yes(&g["clear_first"]) && g["clear_first"] == g["session_id"]
}
pub async fn fetch(seat: &Seat, g: &V, countdown: bool, work: bool, paired: bool) -> Info {
    if !work || countdown || first(g) {
        return Info::default();
    }
    let (mentions, mailbox) = tokio::join!(
        async { seat.lanes.mentions.fetch(seat.member.as_deref()?).await },
        async {
            if paired {
                Some(context::seat_mailbox(seat).await)
            } else {
                None
            }
        }
    );
    Info { mentions, mailbox }
}
/// The caller supplies A20's next delivery ID lazily and commits the returned
/// delta with the work. A failed offer leaves the message queued.
pub fn attach(
    view: digest::View,
    state: &mut V,
    info: &Info,
    wakes: (usize, usize),
    countdown: bool,
    next: impl FnOnce() -> String,
    mut observe: impl FnMut(V, V),
) -> Option<V> {
    if countdown || view.current.is_some_and(first) {
        return None;
    }
    let mut texts = vec![];
    let mut fields = json!({});
    if let Some(d) = view.digest(state, info.mailbox.as_ref(), wakes) {
        texts.push(d.text);
        fields = d.fields;
        observe(d.route, d.log)
    }
    if let Some(b) = &info.mentions {
        texts.push(b.text.clone())
    }
    if texts.is_empty() {
        return None;
    }
    let id = view
        .messages
        .iter()
        .rev()
        .find(|r| r["kind"] == "digest" && r["state"] == "queued")
        .map(|r| st(&r["id"]))
        .unwrap_or_else(next);
    fields["mentions"] = json!(info.mentions.as_ref().map(|b| &b.posts));
    fields["id"] = json!(id);
    fields["kind"] = json!("digest");
    fields["rec"] = json!("msg");
    fields["state"] = json!("queued");
    fields["notif"] = json!({"method":"notifications/claude/channel","params":{"content":texts.join("\n"),"meta":{"chat_id":"lanes","user":"lanes","user_id":"lanes","via":"lanes","kind":"digest","no_reply":"true","did":id}}});
    Some(fields)
}
pub fn finish_first(g: &mut V, sid: &str) {
    if first(g) && g["session_id"] == sid {
        g.as_object_mut().unwrap().remove("clear_first");
    }
}
pub fn delivered(seat: &Seat, d: &V) {
    if let Some(m) = &seat.member {
        seat.lanes.mentions.read(
            m.clone(),
            &arr(&d["mentions"]).iter().map(st).collect::<Vec<_>>(),
        )
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ordered_dedup_counts_and_edges() {
        let items: Vec<_> = (1..=25)
            .map(|p| json!({"post_id":p,"reason":"mention"}))
            .collect();
        let cards: Vec<_> = (1..=20)
            .rev()
            .map(|p| json!({"post_id":p,"line":p.to_string()}))
            .collect();
        let b = block(&json!({"items":items,"cards":cards,"counts":{"mention":25}})).unwrap();
        assert_eq!(b.posts.len(), 20);
        assert_eq!(b.posts[0], "1");
        assert!(b.text.ends_with("還有 5 則沒列出，下一次附上"));
        let info = Info {
            mentions: Some(b),
            mailbox: None,
        };
        let ms = [json!({"id":"d","state":"queued","kind":"digest"})];
        let attach_once = |hold| {
            attach(
                digest::View {
                    messages: &ms,
                    ..Default::default()
                },
                &mut json!({}),
                &info,
                (0, 0),
                hold,
                || panic!(),
                |_, _| panic!(),
            )
        };
        assert!(attach_once(true).is_none());
        let d = attach_once(false).unwrap();
        assert_eq!(d["id"], "d");
        assert_eq!(d["mentions"][0], "1");
        assert!(item_text(&json!({"post_id":"bad","refs":{"post_id":"123"}})).contains("貼文 123"));
    }
    #[tokio::test]
    async fn loopback_mark_only_on_success() {
        use axum::{
            routing::{get, put},
            Json, Router,
        };
        use std::sync::atomic::{AtomicUsize, Ordering};
        let reads = Arc::new(AtomicUsize::new(0));
        let read = reads.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let router=Router::new().route("/v1/notifications",get(||async{Json(json!({"items":[{"reason":"mention","post_id":200301}],"cards":[{"line":"one","post_id":200301}]}))}))
            .route("/v1/posts/200301/read",put(move|Json(body):Json<V>|async move{assert_eq!(body,json!({"read":true}));read.fetch_add(1,Ordering::Relaxed);Json(json!({}))}))
            .route("/fail/v1/notifications",get(||async{axum::http::StatusCode::INTERNAL_SERVER_ERROR}));
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let dir = std::env::temp_dir().join(crate::onsen::uuid());
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(dir.join("fixture"), crate::onsen::uuid()).unwrap();
        let member = |base: &str| {
            Member::new(
                "ada",
                "lab".into(),
                crate::onsen::Net::new(base).unwrap(),
                dir.join("fixture"),
                crate::store::Store::open(std::path::Path::new(":memory:")).unwrap(),
                dir.join("unused"),
            )
        };
        let cards = Mentions::new(
            &serde_json::from_value(json!({"name":"ada","lanes_mention_cards":"*"})).unwrap(),
        );
        let m = member(&url);
        assert_eq!(cards.health()["fetched"], 0);
        let mut b = cards.fetch(&m).await.unwrap();
        assert_eq!(reads.load(Ordering::Relaxed), 0);
        b.posts.extend(["200301".into(), "no".into()]);
        cards.read(m, &b.posts);
        tokio::time::timeout(Duration::from_secs(2), async {
            while cards.health()["read"] != 1 {
                tokio::time::sleep(Duration::from_millis(2)).await
            }
        })
        .await
        .unwrap();
        assert_eq!(reads.load(Ordering::Relaxed), 1);
        assert!(cards.fetch(&member(&format!("{url}/fail"))).await.is_none());
        assert_eq!(cards.health()["failed"], 1);
        server.abort();
        std::fs::remove_dir_all(dir).unwrap()
    }
}
