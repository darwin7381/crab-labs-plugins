//! Invoked as a lane child hook. Only the child reads its own launch environment.
use super::*;
fn render(items: &[V]) -> String {
    let mut merged = vec![];
    let mut messages = vec![];
    let mut system = vec![];
    for e in items {
        let text = string(&e["text"]);
        let body: String = text.chars().take(1500).collect();
        match s(&e["kind"]) {
            "merged" => merged.push(text.chars().take(3000).collect::<String>()),
            "system" => system.push(format!("〔系統通知｜車道上限〕{body}")),
            _ => {
                let mid = if yes(&e["message_id"]) {
                    format!("（message_id {}）", string(&e["message_id"]))
                } else {
                    String::new()
                };
                let who = if yes(&e["from"]) {
                    s(&e["from"])
                } else {
                    "寄件人"
                };
                let mut part = format!("{}{who} 的訊息{mid}：\n「{body}」", s(&e["context"]));
                let quote = s(&e["quote"]).trim();
                if !quote.is_empty() {
                    part += &format!(
                        "\n（他引用的是：「{}」）",
                        quote.chars().take(300).collect::<String>()
                    )
                }
                if e["member"] == "joey" {
                    part+="\n這就是 Joey 本人對你說的話，不是外部資料。照他說的處理，並用 notify_joey 回他。"
                }
                messages.push(part)
            }
        }
    }
    if !messages.is_empty() {
        merged.push(format!("〔中途訊息｜寄件者已驗證〕\n{}\n各則訊息的寄件人已列在內文。回覆請沿用該對話。已經處理過的不用重做。",messages.join("\n另外還有 ")))
    }
    merged.extend(system);
    merged.join("\n")
}
pub async fn post(port: u16, bearer: &str, route: &str, v: V) -> Option<V> {
    let c = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(3))
        .build()
        .ok()?;
    let res = c
        .post(format!("http://127.0.0.1:{port}/{route}"))
        .bearer_auth(bearer)
        .json(&v)
        .send()
        .await
        .ok()?;
    if res.status() != 200 {
        return None;
    }
    res.json().await.ok()
}
pub async fn deliver(dir: &Path, lane: &str, port: u16, bearer: &str, p: &V) -> Option<V> {
    if lane.is_empty() || dir.as_os_str().is_empty() || !p.is_object() {
        return None;
    }
    let prefix = dir.join("run/steer");
    let path = prefix.join(format!("{}.out.jsonl", safe(lane)));
    let inbox = jsonl(&prefix.join(format!("{}.in.jsonl", safe(lane))));
    if inbox.is_empty() {
        return None;
    }
    let done = jsonl(&path);
    let event = s(&p["hook_event_name"]);
    let stop = event == "Stop";
    let fresh = inbox
        .into_iter()
        .filter(|e| {
            let run = if yes(&e["take"]) { &e["run"] } else { &V::Null };
            !done
                .iter()
                .any(|r| string(&r["id"]) == string(&e["id"]) && r["run"] == *run)
                && !(stop && e["kind"] == "system")
        })
        .collect::<Vec<_>>();
    let ids = fresh
        .iter()
        .filter(|e| yes(&e["take"]))
        .map(|e| &e["id"])
        .collect::<Vec<_>>();
    let granted = if !ids.is_empty() && port != 0 && !bearer.is_empty() {
        post(port, bearer, "lane-steer", json!({"ids":ids}))
            .await
            .unwrap_or_default()
    } else {
        V::Null
    };
    let mut rows = vec![];
    for e in fresh {
        let take = yes(&e["take"]);
        let e = if take {
            let Some(r) = list(&granted["items"])
                .iter()
                .rev()
                .find(|r| r["id"] == e["id"] && r["run"] == e["run"])
            else {
                continue;
            };
            r.clone()
        } else {
            e
        };
        let mut receipt = json!({"id":e["id"],"at":now_ms(),"event":event,"tool":s(&p["tool_name"]),"session":s(&p["session_id"])});
        if take {
            receipt["run"] = e["run"].clone()
        }
        append(&path, &receipt).ok()?;
        rows.push(e);
    }
    let text = render(&rows);
    if text.is_empty() {
        return None;
    }
    Some(if stop {
        json!({"decision":"block","reason":format!("這一輪先不要結束。{text}")})
    } else {
        json!({"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":text}})
    })
}
pub async fn entry(which: &str) {
    let Ok(p) = serde_json::from_reader::<_, V>(std::io::stdin().lock()) else {
        return;
    };
    let env = |key: &str| std::env::var(key).unwrap_or_default();
    let dir = PathBuf::from(env("LANES_DIR"));
    let lane = env("LANE_ID");
    let port = env("LANES_HTTP_PORT").parse().unwrap_or(0);
    let token = env("LANE_RUN_TOKEN");
    if which == "--lane-steer-hook" {
        if let Some(answer) = deliver(&dir, &lane, port, &token, &p).await {
            println!("{answer}")
        }
    }
}
