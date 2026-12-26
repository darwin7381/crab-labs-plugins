//! A63–A64. Current work and history in the lane launch prompt.
use super::*;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    future::Future,
};
pub struct Current<'a> {
    pub g: &'a V,
    pub status: &'a V,
    pub tool: &'a V,
    pub reply: &'a V,
    pub focus: Option<&'a str>,
    pub started: &'a str,
    pub work: &'a [V],
    pub now: i64,
    pub newest_ms: i64,
    pub quota: bool,
}
/// A fleet setting reader supplies only the allowlist on each call.
pub fn quota_allowed(
    conf: &crate::config::AgentConf,
    fleet: impl FnOnce() -> Option<String>,
) -> bool {
    !conf.name.is_empty()
        && conf
            .quota_text_agents
            .clone()
            .or_else(fleet)
            .is_some_and(|list| on(&list, &conf.name))
}
pub fn quota_setting(text: &str) -> Option<String> {
    let mut list = None;
    for line in text.lines().map(str::trim) {
        let Some((k, v)) = line.split_once('=') else {
            continue;
        };
        if k.trim() != "QUOTA_TEXT_AGENTS" {
            continue;
        }
        let v = v.trim();
        list = Some(
            if v.len() >= 2
                && v.starts_with(['\'', '"'])
                && v.as_bytes()[0] == v.as_bytes()[v.len() - 1]
            {
                v[1..v.len() - 1].into()
            } else {
                v.into()
            },
        )
    }
    list
}
impl Current<'_> {
    pub fn doing(&self, max: usize) -> (String, &'static str) {
        if self.g.is_null() {
            return (String::new(), "turn");
        }
        if self.started.is_empty()
            || parse(self.started).is_some_and(|t| self.now - t > self.newest_ms.max(0))
        {
            let text =
                context::newest(self.g, self.tool, self.reply, self.focus, self.started, max);
            if !text.is_empty() {
                return (text, "newest");
            }
        }
        if !yes(&self.g["prompt_id"]) {
            return (String::new(), "turn");
        }
        let mut items = self
            .work
            .iter()
            .filter(|r| r["kind"] != "digest")
            .map(|r| clip(&st(&r["notif"]["params"]["content"]), max))
            .filter(|t| !t.is_empty());
        let mut first = items.next().unwrap_or_default();
        let more = items.count();
        if more > 0 {
            first += &format!("（另有 {more} 件）")
        }
        (first, "turn")
    }
    pub fn turn_now(&self) -> Option<V> {
        let active = if self.status.is_null() {
            self.g["state"] == "in_turn"
        } else {
            matches!(s(&self.status["state"]), "busy" | "waiting" | "stuck")
        };
        if !active {
            return None;
        }
        let (doing, from) = self.doing(300);
        Some(
            json!({"doing":doing,"from":from,"prompt":yes(&self.g["prompt_id"]).then(||st(&self.g["prompt_id"]))}),
        )
    }
    pub fn line(&self) -> String {
        const PRIVATE: &str = "主線：現在收不到東西。";
        let v = self.status;
        let d = &v["detail"];
        let state = match s(&v["state"]) {
            "" => {
                return match s(&self.g["state"]) {
                    "idle" => "主線：閒著".into(),
                    "in_turn" => {
                        let mut parts = vec![];
                        if !self.started.is_empty() {
                            parts.push(format!("自 {} 起", hhmm(self.started)))
                        }
                        let text = self.doing(80).0;
                        if !text.is_empty() {
                            parts.push(format!("在處理：{text}"))
                        }
                        if parts.is_empty() {
                            "主線：回合中".into()
                        } else {
                            format!("主線：回合中（{}）", parts.join("，"))
                        }
                    }
                    "walled" if !self.quota => PRIVATE.into(),
                    "walled" => format!(
                        "主線：暫時不能用模型{}",
                        if yes(&self.g["wall_since"]) {
                            format!("（自 {} 起）", hhmm(s(&self.g["wall_since"])))
                        } else {
                            String::new()
                        }
                    ),
                    "starting" => "主線：正在啟動".into(),
                    _ => "主線：目前沒有在跑".into(),
                }
            }
            "offline" => "offline",
            _ if yes(&d["walled"]) => "walled",
            _ if yes(&d["compacting"]) => "compacting",
            x => x,
        };
        match state {
            "idle" if yes(&d["dialog_open"]) => {
                "主線：停在一個選單上等 Joey 按（dialog open）。交給它的事要等 Joey 按了才會看到。"
                    .into()
            }
            "idle" => "主線：閒置。交給它的事馬上會看到。".into(),
            "walled" if !self.quota => PRIVATE.into(),
            "walled" => {
                let until = s(&d["walled"]["until"]);
                if parse(until).is_some() {
                    format!("主線：撞上限，{} 前收不到東西。", hhmm(until))
                } else {
                    "主線：撞上限，解除前收不到東西。".into()
                }
            }
            "compacting" => "主線：正在壓縮對話，壓完才收得到東西。".into(),
            "waiting" => {
                let what = s(&d["waitingFor"]);
                if !self.quota && matches!(what, "login" | "usage_limit_options") {
                    return PRIVATE.into();
                }
                format!(
                    "主線：停在一個選單上等 Joey 按{}。交給它的事要等 Joey 按了才會看到。",
                    if what.is_empty() {
                        String::new()
                    } else {
                        format!("（{what}）")
                    }
                )
            }
            "stuck" => {
                let secs = n(&d["threshold_s"]);
                let ms = parse(s(&v["last_activity_at"]))
                    .map(|t| self.now - t)
                    .unwrap_or(if secs == 0 { 600000 } else { secs * 1000 });
                format!("主線：回合開著，但 {} 分鐘 沒有任何動靜，可能卡住了。交給它的事不一定會被看到。",((ms+30000)/60000).max(1))
            }
            "offline" => "主線：不在線。交給它的事會留著，等它回來。".into(),
            _ => {
                let text = self.doing(80).0;
                format!(
                    "主線：回合中{}。交給它的事排在它這一步後面。",
                    if text.is_empty() {
                        String::new()
                    } else {
                        format!("（{text}）")
                    }
                )
            }
        }
    }
    pub fn context(&self, lane: &str, running: &[(String, V)], queue: &V) -> String {
        let others = running
            .iter()
            .filter(|(id, _)| id != lane)
            .map(|(id, r)| {
                let eid = s(&r["evId"]);
                let ev = &queue[eid]["ev"];
                let what = if ev.is_null() {
                    eid.into()
                } else {
                    format!(
                        "{}：{}",
                        st(&ev["from"]),
                        clip(s(&ev["text"]).split('\n').next().unwrap_or_default(), 60)
                    )
                };
                format!("{id}（{what}，自 {} 起）", hhmm(s(&r["at"])))
            })
            .collect::<Vec<_>>();
        let others = if others.is_empty() {
            "這一隻此刻沒有別的分身在跑".into()
        } else {
            format!("這一隻此刻還在跑的分身：{}", others.join("；"))
        };
        format!(
            "\n# 此刻（系統寫的，時間為 {ZONE}）\n{}\n{others}",
            self.line()
        )
    }
}
pub const TITLE: &str =
    "# Joey 最近對主線說的，和主線怎麼回（系統從 Onsen 附的；更早的、全文：用 chat_history 查）";
pub const SAME:&str="# Joey 最近對主線說的，和主線怎麼回：上一趟附過之後沒有新的（更早的、全文：用 chat_history 查）";
const NONE: &str = "（這一趟取不到）";
const EMPTY: &str = "（沒有訊息）";
const MORE: &str = "…（全文用 id 取）";
struct Message<'a> {
    line: &'a str,
    who: &'a str,
    key: String,
    first: String,
}
fn message(line: &str) -> Option<Message<'_>> {
    if !pattern::test(r"^(\d\d|\?\?)-(\d\d|\?\?) (\d\d|\?\?):(\d\d|\?\?)Z｜", line) {
        return None;
    }
    let mut fields = line.splitn(4, '｜');
    let time = fields.next()?;
    let who = fields.next().unwrap_or_default();
    let id = fields.next().unwrap_or_default();
    let body = fields.next().unwrap_or_default();
    let key = pattern::caps(r"tg:(\d+)", id)
        .map(|m| m[0])
        .or_else(|| pattern::caps(r"#(\d+)", id).map(|m| m[0]))
        .unwrap_or(line)
        .to_owned();
    let first = if let Some((head, _)) = body.split_once(" ⏎ ") {
        format!("{time}｜{who}｜{id}｜{head}{MORE}")
    } else {
        line.into()
    };
    Some(Message {
        line,
        who,
        key,
        first,
    })
}
pub fn block(answer: Option<&str>, inbound: &HashSet<String>) -> V {
    let none = || json!({"lines":[TITLE,NONE],"from":"none","n":0});
    let Some(text) = answer else { return none() };
    let rows = text.split('\n').collect::<Vec<_>>();
    if !rows
        .iter()
        .any(|l| pattern::test(r"^共 \d+ 則，顯示 \d+ 則$", l))
    {
        return none();
    }
    let local = pattern::test("^（.*本機暫存的紀錄", rows[0]);
    let heads = rows
        .iter()
        .copied()
        .filter(|l| l.starts_with("Joey 在 ") && l.contains("叫你重新開始"))
        .collect::<Vec<_>>();
    let msgs = rows.iter().filter_map(|l| message(l)).collect::<Vec<_>>();
    if local && msgs.is_empty() {
        return none();
    }
    let human = |m: &Message| {
        if inbound.is_empty() {
            m.who == "Joey"
        } else {
            inbound.contains(&m.key)
        }
    };
    let mut pairs = msgs
        .iter()
        .enumerate()
        .rev()
        .filter(|(_, m)| human(m))
        .take(5)
        .map(|(i, _)| {
            let next = (i + 1..msgs.len())
                .take_while(|&j| !human(&msgs[j]))
                .find(|&j| msgs[j].who == "main");
            (i, next)
        })
        .collect::<Vec<_>>();
    let mut latest = msgs
        .iter()
        .enumerate()
        .rev()
        .filter(|(_, m)| m.who == "main")
        .take(2)
        .map(|(i, _)| i)
        .collect::<Vec<_>>();
    loop {
        let mut pick = BTreeMap::new();
        for &(i, j) in &pairs {
            pick.insert(i, msgs[i].line);
            if let Some(j) = j {
                pick.insert(j, msgs[j].first.as_str());
            }
        }
        for &i in &latest {
            pick.insert(i, msgs[i].line);
        }
        let mut lines = vec![TITLE];
        if local {
            lines.push(rows[0])
        }
        lines.extend(&heads);
        if pick.is_empty() {
            lines.push(EMPTY)
        } else {
            lines.extend(pick.values())
        }
        if units(&lines.join("\n")) > 1500 && (pairs.pop().is_some() || latest.pop().is_some()) {
            continue;
        }
        let sel = pick
            .iter()
            .map(|(&i, line)| json!({"key":msgs[i].key,"line":line}))
            .collect::<Vec<_>>();
        let mut out = json!({"lines":lines,"from":if local{"spool"}else{"onsen"},"n":sel.len(),"sel":sel,"heads":heads});
        if local {
            out["local"] = json!(rows[0])
        }
        return out;
    }
}
pub fn for_run(lane: &mut V, chat: V, sid: &str, fork: bool, resume: bool) -> V {
    let sel = arr(&chat["sel"]);
    if fork || sel.is_empty() {
        return chat;
    }
    let previous = &lane["chat_seen"];
    let reuse = resume && previous["sid"] == sid;
    let saved = |k: &str| {
        if reuse {
            let mut out = vec![];
            for x in arr(&previous[k]) {
                if !out.contains(x) {
                    out.push(x.clone())
                }
            }
            out
        } else {
            vec![]
        }
    };
    let mut keys = saved("keys");
    let mut heads = saved("heads");
    let fresh = sel
        .iter()
        .filter(|v| !keys.contains(&v["key"]))
        .collect::<Vec<_>>();
    let new_heads = arr(&chat["heads"])
        .iter()
        .filter(|v| !heads.contains(v))
        .cloned()
        .collect::<Vec<_>>();
    keys.extend(fresh.iter().map(|v| v["key"].clone()));
    heads.extend_from_slice(&new_heads);
    lane["chat_seen"] = json!({"sid":sid,"keys":&keys[keys.len().saturating_sub(200)..],"heads":&heads[heads.len().saturating_sub(10)..]});
    if !reuse {
        return chat;
    }
    let known = sel.len() - fresh.len();
    if fresh.is_empty() && new_heads.is_empty() {
        return json!({"lines":[SAME],"from":chat["from"],"n":0,"known":known});
    }
    let mut lines = vec![json!(TITLE)];
    if yes(&chat["local"]) {
        lines.push(chat["local"].clone())
    }
    lines.extend(new_heads);
    lines.extend(fresh.iter().map(|r| r["line"].clone()));
    let mut out = json!({"lines":lines,"from":chat["from"],"n":fresh.len()});
    if known > 0 {
        out["known"] = json!(known)
    }
    out
}
pub trait History {
    fn query(
        &self,
        _role: &str,
        _limit: usize,
        _cut: usize,
        _timeout_ms: u64,
    ) -> impl Future<Output = Option<(String, HashSet<String>)>> + Send {
        async { None }
    }
}
impl History for service::NotInstalled {}
pub async fn fetch(history: &impl History, timeout_ms: u64) -> V {
    let t = timeout_ms.max(100);
    let read = history.query("hook", 60, 100, ((t as f64 * 0.7).round() as u64).max(50));
    match tokio::time::timeout(Duration::from_millis(t), read).await {
        Ok(Some((answer, keys))) => block(Some(&answer), &keys),
        _ => block(None, &Default::default()),
    }
}
pub fn take(cache: &mut HashMap<String, V>, event: &str) -> V {
    let Some(mut chat) = cache.remove(event) else {
        return block(None, &Default::default());
    };
    if let Some(m) = chat.as_object_mut() {
        m.remove("at");
    }
    chat
}
/// The n-series prompt adds its own lane identity and summary around this block.
pub fn launch(
    now: &Current,
    lane: &mut V,
    running: &[(String, V)],
    queue: &V,
    chat: V,
    session: (&str, bool, bool),
    agent: &str,
    dir: &std::path::Path,
    state: &mut V,
    card: Option<V>,
) -> String {
    let mut out = now.context(s(&lane["id"]), running, queue);
    let chat = for_run(lane, chat, session.0, session.1, session.2);
    if !chat.is_null() {
        out += "\n\n";
        out += &arr(&chat["lines"])
            .iter()
            .map(s)
            .collect::<Vec<_>>()
            .join("\n")
    }
    out.push('\n');
    out += &context::launch_cards(agent, dir, state, card);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn newest_strict_and_dialog() {
        let mut current = Current {
            g: &json!({"state":"in_turn","prompt_id":"p"}),
            status: &V::Null,
            tool: &json!({"name":"mcp__t__Run","input":{"command":"build"}}),
            reply: &json!({"at":crate::onsen::iso(3000),"text":"hello\nnew"}),
            focus: Some("X\nY\nZ\nother"),
            started: "1970-01-01T00:00:00.000Z",
            work: &[
                json!({"kind":"digest"}),
                json!({"notif":{"params":{"content":"first"}}}),
            ],
            now: 600000,
            newest_ms: 600000,
            quota: false,
        };
        assert_eq!(current.doing(300), ("first".into(), "turn"));
        current.now = 660000;
        let turn = current.turn_now().unwrap();
        assert_eq!(turn["from"], "newest");
        assert_eq!(
            turn["doing"],
            "正在用 Run：build；最近回 Joey（08:00）：hello ⏎ new；焦點卡：X / Y / Z"
        );
        let status = json!({"state":"idle","detail":{"dialog_open":true}});
        current.status = &status;
        assert!(current.line().contains("dialog open") && current.turn_now().is_none());
        let status = json!({"state":"waiting","detail":{"waitingFor":"login"}});
        current.status = &status;
        assert_eq!(current.line(), "主線：現在收不到東西。");
        assert_eq!(quota_setting("QUOTA_TEXT_AGENTS = 'a,b'").unwrap(), "a,b");
    }
    #[test]
    fn pairing_limits_and_session_seen() {
        let mut rows = vec![
            "共 16 則，顯示 16 則".to_string(),
            "Joey 在 8 點叫你重新開始".into(),
            "12-01 00:00Z｜system:x｜#2｜omit".into(),
        ];
        for i in 1..=3 {
            rows.push(format!("12-01 00:00Z｜Joey｜#8 tg:{i}｜問{i}"));
            rows.push(format!("12-01 00:00Z｜main｜#10{i}｜（改過）答{i} ⏎ body"))
        }
        for i in 0..12 {
            rows.push(format!("12-01 00:00Z｜main｜#20{i}｜進度{i}"))
        }
        let chat = block(Some(&rows.join("\n")), &Default::default());
        let lines = arr(&chat["lines"])
            .iter()
            .map(s)
            .collect::<Vec<_>>()
            .join("\n");
        assert!(units(&lines) <= 1500 && !lines.contains("omit") && !lines.contains("body"));
        assert_eq!(lines.matches("進度").count(), 2);
        assert_eq!(lines.matches("（改過）答").count(), 3);
        assert_eq!(chat["sel"][0]["key"], "tg:1");
        let mut lane = json!({});
        for_run(&mut lane, chat.clone(), "s", false, false);
        let mut lane = serde_json::from_str(&lane.to_string()).unwrap();
        assert_eq!(
            for_run(&mut lane, chat.clone(), "s", false, true)["lines"],
            json!([SAME])
        );
        assert_eq!(for_run(&mut lane, chat.clone(), "s", true, true), chat);
        assert_eq!(
            block(Some("共 0 則，顯示 0 則"), &Default::default())["lines"][1],
            EMPTY
        )
    }
    #[tokio::test]
    async fn history_timeout_and_consume_once() {
        struct Slow;
        impl History for Slow {
            async fn query(
                &self,
                role: &str,
                limit: usize,
                cut: usize,
                timeout: u64,
            ) -> Option<(String, HashSet<String>)> {
                assert_eq!((role, limit, cut, timeout), ("hook", 60, 100, 70));
                std::future::pending().await
            }
        }
        assert_eq!(fetch(&Slow, 100).await["lines"][1], NONE);
        let mut ready = HashMap::from([("a".into(), json!({"at":1,"n":3}))]);
        assert_eq!(take(&mut ready, "a"), json!({"n":3}));
        assert_eq!(take(&mut ready, "a")["from"], "none")
    }
}
