//! Inbox-side projection, A52 and A54–57. All requests use this seat's Member.
use super::*;
const CUT: &str = "標題超過 50 字，已截短，完整標題在內容第一行。";
const CARD_CUT: &str = "卡上有格子超過 600 字，已截短；長的寫成檔、放位置。";
pub fn hm(v: &V) -> String {
    if !yes(v) {
        return "—".into();
    }
    date(s(v))
        .map(|t| iso(t)[5..16].replace('T', " ") + "Z")
        .unwrap_or_else(|| text(v))
}
fn id_of(v: &V) -> Option<i64> {
    if v.is_number() {
        return v.as_i64().filter(|n| *n > 0);
    }
    re(r"^\s*\+?(\d+)")
        .first(&text(v))?
        .get(1)
        .parse()
        .ok()
        .filter(|n| *n > 0)
}
fn hours(x: &V) -> V {
    if x.is_number() || x.is_null() || x == "" {
        return x.clone();
    }
    let x = text(x);
    let x = x.trim();
    if re(r"^-?\d+(?:\.\d+)?$").test(x) {
        x.parse::<i64>()
            .map(|n| json!(n))
            .unwrap_or_else(|_| json!(x.parse::<f64>().ok()))
    } else {
        json!(x)
    }
}
fn open_path(id: i64, lane: &str) -> String {
    let mut p = format!("/mail/{id}?by=lane");
    if !lane.is_empty() {
        p += &format!("&lane={}", encode(lane))
    }
    p
}
fn error(status: u16, j: &V) -> String {
    j["detail"]
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| format!("BTCC {status}"))
}
fn answer(msg: impl Into<String>, err: bool) -> V {
    json!({"text":msg.into(),"isError":err})
}
pub fn flight(j: &V) -> String {
    let mut seen = std::collections::HashSet::new();
    let mut left = 10;
    let mut out = String::new();
    let key = |m: &V| json!([m["id"], m["at"], m["preview"]]).to_string();
    for (k, title) in [
        ("newer_from", "對方有更新的訊息，請先確認："),
        ("in_flight", "對方近 120 秒寄來、這條對話還沒看到的訊息："),
    ] {
        let rows = list(&j[k]);
        let fresh = rows
            .iter()
            .filter(|m| !seen.contains(&key(m)))
            .collect::<Vec<_>>();
        let page = &fresh[fresh.len().saturating_sub(left)..];
        left -= page.len();
        let more = j[format!("{k}_total")]
            .as_i64()
            .unwrap_or(rows.len() as i64)
            - rows.len() as i64
            + (fresh.len() - page.len()) as i64;
        if page.is_empty() && more == 0 {
            continue;
        }
        out += &format!("\n{title}\n");
        let mut lines = vec![];
        for m in page {
            seen.insert(key(m));
            lines.push(format!(
                "#{}｜{}｜{}",
                text(&m["id"]),
                text(&m["at"]),
                m["preview"]
            ))
        }
        if more > 0 {
            lines.push(format!("還有 {more} 則未列出。"))
        }
        out += &lines.join("\n");
    }
    out
}
fn rejected(status: u16, j: &V) -> bool {
    status==405||status==404&&j["detail"]=="Not Found"||status==400&&re(r"(?i)^unknown fields? [^;]*\b(if_no_newer_from|seen_ids|sender_session|idempotency_key)\b").test(s(&j["detail"]))
}
pub async fn mail_route(
    State(port): State<Arc<Port>>,
    headers: HeaderMap,
    Json(b): Json<V>,
) -> Response {
    if port.role != "inbox" {
        return StatusCode::NOT_FOUND.into_response();
    }
    let seat = match port.node.seat(&port.agent, &headers) {
        Ok(s) => s,
        Err(r) => return r,
    };
    Json(seat.ln3.mail_tool(&b).await).into_response()
}
impl Agent {
    pub(super) async fn mail(
        &self,
        path: &str,
        mut body: Option<V>,
        peer: &str,
        before: &V,
    ) -> (u16, V) {
        let method = if body.is_some() { "POST" } else { "GET" };
        let mut path = path.to_owned();
        let guard = body
            .as_ref()
            .is_some_and(|b| !b["if_no_newer_from"].is_null());
        if let Some(b) = body.as_mut().filter(|_| guard) {
            let peer = if yes(&b["to"]) { s(&b["to"]) } else { peer };
            if peer.is_empty() {
                return (400, json!({"detail":"查不到原信的寄件人。"}));
            }
            let opts = self.local(
                "peerDeliveries.options",
                json!([
                    b["sender_session"],
                    peer,
                    b["if_no_newer_from"],
                    num(before)
                ]),
            );
            if yes(&opts["error"]) {
                return (400, json!({"detail":opts["error"]}));
            }
            if opts.is_null() && b["if_no_newer_from"] == "seen" {
                return (
                    400,
                    json!({"detail":format!("I cannot tell what you have seen from {peer}. Pass the message id you are answering (e.g. cm<id>).")}),
                );
            }
            *b = mix(b.take(), opts);
            path += "/guarded";
        }
        let (status, mut j) = self
            .wire(method, &path, body.as_ref(), None)
            .await
            .unwrap_or_else(|e| (599, json!({"detail":e})));
        if guard && rejected(status, &j) {
            return (
                status,
                json!({"detail":"The Onsen server does not support guards yet."}),
            );
        }
        let sent=self.local("messageTool.mail",json!([method,format!("/api/mesh{}",path.trim_end_matches("/guarded")),body,{"status":status,"json":j}]));
        if yes(&sent) && !yes(&j["sent_at"]) && !yes(&j["created_at"]) {
            j["sent_at"] = sent
        }
        (status, j)
    }
    pub(super) async fn read_mail(&self, path: &str) -> (u16, V) {
        self.mail(path, None, "", &V::Null).await
    }
    fn recipient(&self, to: &str, r: &V) -> String {
        if r["reporting"] == "lost" {
            let ago = if let Some(n) = r["reported_s_ago"].as_f64() {
                n.round().to_string()
            } else {
                "?".into()
            };
            return format!("{to} 已經 {ago} 秒沒有回報狀態，可能沒在跑。訊息排著。");
        }
        let until = or(&r["walled_until"], &r["walled"]["until"]);
        if !until.is_null()
            || r["walled"] == true
            || r["walled"].is_object()
            || r["state"] == "walled"
        {
            if !yes(&self.local("quotaTextAllowed", json!(self.conf.name))) {
                return format!("{to} 現在沒有在收訊息。你的訊息排著，它能收了才會看到。");
            }
            let h = until
                .as_i64()
                .or_else(|| date(s(until)))
                .filter(|n| *n > 0)
                .and_then(|ms| timing::wall(self.tz(), ms))
                .map(|t| format!("，約 {} 恢復", &iso(t)[11..16]))
                .unwrap_or_default();
            return format!("{to} 現在撞到用量上限{h}。你的訊息排著，它恢復後才會看到。");
        }
        match s(&r["state"]){
    "offline"=>format!("{to} 的主線現在不在線上。例行的事它的分身照常處理；要主線決定的，等它回來才會看到。"),
    "waiting"=>format!("{to} 的主線停在一個選單上等 Joey 按，按完之前看不到你的訊息；例行的事它的分身照常處理。"),
    _=>String::new()
   }
    }
    fn sent_text(&self, status: u16, j: &V, b: &V, reply: bool) -> V {
        if status == 409 && j["detail"]["code"] == "newer_from" {
            return answer("沒有寄出。".to_owned() + &flight(&j["detail"]), true);
        }
        if status != 200 {
            return answer(format!("沒有寄出：{}", error(status, j)), true);
        }
        let id = text(&j["id"]);
        let to = s(&b["to"]);
        let cut = if yes(&j["title_truncated"]) { CUT } else { "" };
        let route =
            format!("由收件端決定分流，回報後可用 message(\"mail-{id}\")、mail_sent 或 watch 查。");
        if !yes(&j["stored"]) && !yes(&j["delivered"]) {
            let detail = text(or(&j["detail"], &json!("?"))) + &flight(j);
            return answer(
                if reply {
                    format!("回信 #{id} 記下了，但送不到對方：{detail}")
                } else {
                    format!("#{id} 記下了，但送不到 {to}：{detail}")
                },
                true,
            );
        }
        if reply {
            return answer(
                format!("回信已寄出（#{id}，不用回）。{route}{cut}{}", flight(j)),
                false,
            );
        }
        let parsed=&self.timing(&json!({"body":b["body"],"sent_at":or(&j["sent_at"],&j["created_at"]),"sender_tz":self.tz()}),self.now())["body_deadline"];
        let mut notes = String::new();
        if let Some(t) = date(s(&parsed["at"])).and_then(|ms| timing::wall(self.tz(), ms)) {
            notes += &format!(
                "讀到期限 {}（來自「{}」）。",
                &iso(t)[11..16],
                text(&parsed["phrase"])
            )
        }
        if yes(&j["warning"]) {
            notes += &format!("（{}）", text(&j["warning"]))
        }
        notes += cut;
        notes += &self.recipient(to, &j["recipient"]);
        notes += &flight(j);
        let head = if yes(&j["stored"]) {
            format!("已放進 {to} 的信箱")
        } else {
            format!("已送到 {to} 的收件匣")
        };
        answer(format!("{head}（#{id}）。{route}{notes}"), false)
    }
    pub async fn send_mail_feed(&self, p: &V) -> V {
        let f = &p["send"];
        let extra = &p["extra"];
        let feed = f["line"] == "feed";
        let mut args = f.clone();
        copy(&mut args, p, &["to", "text"]);
        let checked = match peer::fields(&args) {
            Ok(v) => v,
            Err(e) => return json!({"text":e,"isError":true,"delivered":false}),
        };
        let mut b = json!({"body":checked["text"],"title":checked["title"]});
        let (status, j, mut out) = if feed {
            b["touches"] = json!(list(&f["touches"])
                .iter()
                .filter(|x| yes(x))
                .collect::<Vec<_>>());
            b["links"] = json!([]);
            copy(&mut b, f, &["ref"]);
            let (status, j) = self
                .wire("POST", "/feed/posts", Some(&b), None)
                .await
                .unwrap_or_else(|e| {
                    (
                        599,
                        json!({"detail":format!("艦隊核心連不上（{}）",cut(&e,80))}),
                    )
                });
            let msg = if status == 200 {
                format!(
                    "已貼出 #{}。不會通知任何人；之後處理相關事情的人問牆時找得到。{}",
                    text(&j["id"]),
                    if yes(&j["title_truncated"]) { CUT } else { "" }
                )
            } else {
                let d = j["detail"]
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("艦隊核心 {status}"));
                if d.starts_with("沒貼出") {
                    d
                } else {
                    format!("沒有貼出：{d}")
                }
            };
            (status, j, answer(msg, status != 200))
        } else {
            b["to"] = json!(s(&p["to"]).trim());
            b["ask"] = checked["ask"].clone();
            b["no_reply"] = p["no_reply"].clone();
            send_options(&mut b, f, s(&extra["lane"]));
            if yes(&f["deadline"]) {
                b["deadline"] = hours(&f["deadline"])
            }
            if !p["replyTo"].is_null() {
                b["reply_to_id"] = p["replyTo"].clone();
                b["refs"] = json!({"conversation":format!("mesh-{}",p["replyTo"])})
            } else if yes(&extra["call"]) {
                b["refs"] = json!({"conversation":format!("call:{}",text(&extra["call"]))})
            }
            let (status, j) = self
                .mail("/mail/send", Some(b.clone()), "", &extra["before"])
                .await;
            let out = self.sent_text(status, &j, &b, false);
            (status, j, out)
        };
        if status == 200 && j["id"].is_number() {
            out["msgId"] = j["id"].clone()
        }
        out["delivered"] = json!(
            status == 200
                && if feed {
                    j["id"].is_number()
                } else {
                    yes(&j["stored"]) || yes(&j["delivered"])
                }
        );
        if !feed {
            self.warning(&mut out)
        }
        out
    }
    fn warning(&self, out: &mut V) {
        out["text"] = json!(text(&out["text"]) + s(&self.local("peerDeliveries.warning", V::Null)))
    }
    pub async fn mail_tool(&self, b: &V) -> V {
        let name = s(&b["name"]);
        let a = &b["args"];
        let lane = b["lane"].as_str().unwrap_or("lane");
        if !matches!(
            name,
            "mailbox_list"
                | "mailbox_check"
                | "mailbox_open"
                | "mailbox_reply"
                | "decide_later"
                | "mailbox_card"
        ) || self.member.is_none()
        {
            return answer(format!("no mailbox tool {name}"), true);
        }
        if name == "mailbox_card" && !re(r"\.mail\.\d+$").test(lane) {
            return answer("mailbox_card is the mail lane's", true);
        }
        if matches!(name, "decide_later" | "mailbox_card") {
            return self.post_card(name, a, lane).await;
        }
        let mut extra = json!({});
        if name == "mailbox_reply" && num(&a["id"]) > 0 {
            let peek = self
                .wire("GET", &format!("/v1/mail/{}", num(&a["id"])), None, None)
                .await
                .ok();
            let m = peek
                .as_ref()
                .filter(|(status, _)| *status == 200)
                .map(|(_, j)| &j["data"])
                .unwrap_or(&V::Null);
            if yes(&m["from"]) {
                extra["to"] = json!(text(&m["from"]));
                if yes(&m["conversation_id"]) {
                    extra["conversation_id"] = json!(text(&m["conversation_id"]))
                }
                let refusal = self
                    .links
                    .call(
                        "checkPeerSend",
                        json!([lane, extra["to"], text(&a["body"]), true]),
                    )
                    .await;
                if yes(&refusal) {
                    return json!({"text":refusal,"isError":true,"to":extra["to"]});
                }
            } else if !a["if_no_newer_from"].is_null() {
                return answer("查不到原信的寄件人，沒有寄出。", true);
            }
        }
        let mut out = self
            .ordinary(name, a, lane, s(&extra["to"]), &b["before"])
            .await;
        if name == "mailbox_reply" && out["isError"] != true {
            let _ = self.read_mail(&open_path(num(&a["id"]), lane)).await;
        }
        if matches!(name, "mailbox_open" | "mailbox_reply") {
            self.warning(&mut out)
        }
        mix(out, extra)
    }
    async fn ordinary(&self, name: &str, a: &V, lane: &str, to: &str, before: &V) -> V {
        if let Err(e) = peer::key_check(a, name == "mailbox_reply") {
            return answer(e, true);
        }
        if name == "mailbox_list" {
            let (status, j) = self.read_mail("/mail/list").await;
            return if status == 200 {
                answer(mailbox::render_list(list(&j["mail"])), false)
            } else {
                answer(format!("讀不到信箱：{}", error(status, &j)), true)
            };
        }
        let Some(id) = id_of(&a["id"]) else {
            return answer(
                if name == "mailbox_reply" {
                    "mailbox_reply: id 和 body 都要填".into()
                } else {
                    format!("{name}: id 要填信的編號")
                },
                true,
            );
        };
        match name {
            "mailbox_open" => {
                let (status, m) = self.read_mail(&open_path(id, lane)).await;
                if status != 200 {
                    return answer(error(status, &m), true);
                }
                json!({"text":mailbox::render_open(&m,&self.mail_read_time(&m)),"mail":m,"isError":false})
            }
            "mailbox_check" => {
                let (status, j) = self
                    .mail(&format!("/mail/{id}/check"), Some(json!({})), "", before)
                    .await;
                if status != 200 {
                    return answer(error(status, &j), true);
                }
                answer(
                    format!(
                        "#{id} 勾掉了，不在清單上了。{}",
                        if j["was"] == "unread" {
                            "（它還沒打開過，寄的人看到的是未讀。）"
                        } else {
                            ""
                        }
                    ),
                    false,
                )
            }
            _ => {
                if !has(&a["body"]) {
                    return answer("mailbox_reply: id 和 body 都要填", true);
                }
                let mut b = json!({"body":text(&a["body"]).trim()});
                if has(&a["title"]) {
                    b["title"] = json!(text(&a["title"]).trim())
                }
                send_options(&mut b, a, lane);
                let (status, j) = self
                    .mail(&format!("/mail/{id}/reply"), Some(b), to, before)
                    .await;
                self.sent_text(status, &j, &V::Null, true)
            }
        }
    }
    async fn post_card(&self, name: &str, a: &V, lane: &str) -> V {
        if lane.is_empty() {
            return answer(
                format!("{name} 是車道的工具；主線直接決定，或寄信給自己。"),
                true,
            );
        }
        if !a["card"].is_object() {
            return answer(format!("{name}: card 要填（decide、recommend 必填；facts、basis、then、deadline 選填）"),true);
        }
        let mut card = a["card"].clone();
        if card.as_object_mut().unwrap().remove("no_reply") == Some(json!(true)) {
            let tail = if yes(&card["then"]) {
                format!("\n{}", text(&card["then"]))
            } else {
                String::new()
            };
            card["then"] = json!(format!("不用回信。{tail}"));
        }
        let later = name == "decide_later";
        let thread = text(&a["thread"]);
        let thread = thread.trim();
        let mut b = json!({"lane":lane});
        if !thread.is_empty() {
            b["thread"] = json!(thread)
        }
        let mut id = 0;
        let path = if later {
            b["title"] = json!(text(&a["title"]).trim());
            if !a["deadline"].is_null() && a["deadline"] != "" {
                b["deadline"] = hours(&a["deadline"])
            }
            if yes(&a["ref"]) {
                b["ref"] = json!(text(&a["ref"]))
            }
            "/mail/lane-item?by=lane".into()
        } else {
            let Some(n) = id_of(&a["id"]) else {
                return answer("mailbox_card: id 要填信的編號", true);
            };
            id = n;
            let h = number(&a["default_deadline_h"]);
            if h > 0. && !has(&card["deadline"]) {
                let (status, m) = self.read_mail(&open_path(id, lane)).await;
                let t = self.timing(&m, self.now());
                if status == 200 && t["deadline"] != m["deadline"] {
                    card["deadline"] = t["deadline"].clone()
                } else if status != 200 || !yes(&m["deadline"]) {
                    card["deadline"] = json!(iso(self.now().saturating_add((h * 3600000.) as i64)))
                }
            }
            format!("/mail/{id}/card?by=lane")
        };
        b["card"] = card;
        let (status, j) = self.mail(&path, Some(b), "", &V::Null).await;
        if status != 200 {
            return answer(
                format!(
                    "{}：{}",
                    if later {
                        "沒有放進信箱"
                    } else {
                        "沒有附上"
                    },
                    error(status, &j)
                ),
                true,
            );
        }
        let cut = if yes(&j["card_truncated"]) {
            CARD_CUT
        } else {
            ""
        };
        let msg = if later {
            format!(
                "放進主線的信箱了（#{}，期限 {}）。主線回決定後，這件會交回 {} 接著做。{}{cut}",
                text(&j["id"]),
                hm(&j["deadline"]),
                if yes(&a["thread"]) { thread } else { lane },
                if yes(&j["title_truncated"]) { CUT } else { "" }
            )
        } else {
            format!("#{id} 附上決定卡了（決定期限 {}）。主線的清單會列出它；主線回決定後交回這條線做完。{cut}",hm(&j["deadline"]))
        };
        let mut out = answer(msg, false);
        if j["id"].is_number() {
            out["mail_id"] = j["id"].clone();
            if yes(&j["deadline"]) {
                out["deadline"] = json!(text(&j["deadline"]))
            }
            if j["no_reply"].is_boolean() {
                out["no_reply"] = j["no_reply"].clone()
            } else if !later {
                let (status, m) = self.read_mail(&open_path(num(&j["id"]), lane)).await;
                if status == 200 && m["no_reply"].is_boolean() {
                    out["no_reply"] = m["no_reply"].clone()
                }
            }
        }
        out
    }
    pub(super) async fn mailbox_call(&self, name: &str, args: &V, lane: &V, before: &V) -> V {
        if self.conf.inbox_port.is_none() {
            return V::Null;
        }
        self.mail_tool(&json!({"name":name,"args":args,"lane":lane,"before":before}))
            .await
    }
}
fn send_options(b: &mut V, a: &V, lane: &str) {
    copy(b, a, &["idempotency_key", "if_no_newer_from"]);
    if !a["if_no_newer_from"].is_null() && !lane.is_empty() {
        b["sender_session"] = json!(lane)
    }
}
