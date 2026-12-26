//! Read-only lane tools. The watch and history engines are shared with main.
use super::*;
pub async fn watch(io: &dyn Bridge, session: &str, a: &V) -> String {
    if a.get("until").is_some() || a.get("timeout").is_some() {
        if !a["until"].is_string() || a.get("timeout").is_some_and(|v| !v.is_string()) {
            return "等候請填 until 和選用的 timeout。".into();
        }
        if a.as_object()
            .is_some_and(|m| m.keys().any(|k| !has("who member mine until timeout", k)))
        {
            return "等候請指定成員或 mine。".into();
        }
    }
    match io.invoke("watch", json!({"args":a,"caller":session})).await {
        Ok(v) if v["watchError"].is_string() => string(&v["watchError"]),
        Ok(v) if v.is_string() => string(&v),
        Ok(v) if !v["json"].is_null() && a["format"] == "json" => v["json"].to_string(),
        Ok(v) => string(&v["text"]),
        Err(e) if e == "unavailable" => "常駐程式暫時無法讀取現況。".into(),
        Err(_) => "暫時讀不到這次 watch 的紀錄。".into(),
    }
}
fn close(a: &str, b: &str) -> bool {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    if a.is_empty() || a.len().abs_diff(b.len()) > 1 {
        return false;
    }
    if a.len() == 1 && b.len() == 1 {
        return a == b;
    }
    let n = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let (a, b) = (&a[n..], &b[n..]);
    if a.len() < b.len() {
        a == &b[1..]
    } else if a.len() > b.len() {
        &a[1..] == b
    } else {
        a.is_empty()
            || a[1..] == b[1..]
            || a.len() >= 2 && a[0] == b[1] && a[1] == b[0] && a[2..] == b[2..]
    }
}
pub fn history_validate(a: &V) -> Result<(), String> {
    let keys =
        "limit since until q id chat agent scope from direction ids id_range full export before";
    let mut issues = vec![];
    for key in a
        .as_object()
        .into_iter()
        .flat_map(|m| m.keys())
        .filter(|k| !has(keys, k))
    {
        let name = key.to_lowercase();
        let hint = match name.as_str() {
            "query" | "text" => "搜內容用 q".into(),
            "chat_id" => "指定聊天用 chat".into(),
            _ => match keys
                .split(' ')
                .filter(|p| close(&name, p))
                .collect::<Vec<_>>()
                .as_slice()
            {
                [p] => format!("你可能要用 {p}"),
                _ => "沒有明確相近的參數".into(),
            },
        };
        issues.push(format!("{} 不是參數，{hint}", json!(key)))
    }
    if !issues.is_empty() {
        return Err(format!(
            "{}（本次未查詢，chat_history 可用參數為 {}）。",
            issues.join("，"),
            keys.replace(' ', "、")
        ));
    }
    if !a["q"].is_null() && !string(&a["q"]).split('|').any(|w| !w.trim().is_empty()) {
        return Err("q 請提供搜尋文字，不能留空。".into());
    }
    if !a["scope"].is_null() && !a["agent"].is_null() {
        return Err("scope 和 agent 請擇一。".into());
    }
    if ["id", "ids", "id_range"]
        .iter()
        .filter(|k| !a[**k].is_null())
        .count()
        > 1
    {
        return Err("id、ids、id_range 請擇一。".into());
    }
    for (k, opts) in [
        ("direction", "in out"),
        ("scope", "subordinates"),
        ("export", "md"),
    ] {
        if !a[k].is_null() && !has(opts, &string(&a[k])) {
            return Err(format!("{k} 只接受 {}。", opts.replace(' ', " 或 ")));
        }
    }
    if !a["full"].is_null() && !a["full"].is_boolean() {
        return Err("full 請填 true 或 false。".into());
    }
    for k in ["id", "ids", "id_range", "from", "agent"] {
        if !a[k].is_null() && string(&a[k]).trim().is_empty() {
            return Err(format!("{k} 不能留空。"));
        }
    }
    for (k, max, msg) in [
        (
            "limit",
            200,
            "幾則（預設 20，指定 ids 或 id_range 時預設 200，最多 200）",
        ),
        (
            "before",
            9007199254740991_i64,
            "往前翻，填上一頁最舊一則的 Onsen 數字編號",
        ),
    ] {
        if !a[k].is_null() && !(1..=max).contains(&num(&a[k])) {
            return Err(format!("{k} {msg}。"));
        }
    }
    Ok(())
}
pub async fn history(io: &dyn Bridge, connected: bool, a: &V) -> Tool {
    const OFF: &str = "chat_history：這個常駐程式沒有接上 Onsen。";
    if !connected {
        return Ok(OFF.into());
    }
    history_validate(a)?;
    match io
        .invoke("readHistory", json!({"args":a,"via":"tool","options":{}}))
        .await
    {
        Ok(v) => Ok(string(&v)),
        Err(e) if e == "unavailable" => Ok(OFF.into()),
        Err(e) => Err(e),
    }
}
fn reference(v: &V) -> Option<(String, &'static str)> {
    if !v.is_string() && !v.as_u64().is_some_and(|n| n <= 9007199254740991) {
        return None;
    }
    let text = string(v);
    let t = text.trim();
    if matches(r"^ho-[\w-]{1,100}$", t) {
        return Some((t.into(), "handoff"));
    }
    let m = find(
        r"(?i)^(?:(mesh[ -]|mail-|#|btcc_msg_id[\s:=]+))?([1-9]\d{0,17})$",
        t,
    )?;
    Some((
        m[2].into(),
        match m[1].to_lowercase().as_str() {
            "" => "",
            "mail-" | "#" => "mail",
            _ => "call",
        },
    ))
}
fn field<'a>(v: &'a V, keys: &str) -> &'a V {
    keys.split(' ')
        .map(|k| &v[k])
        .find(|x| !x.is_null())
        .unwrap_or(&V::Null)
}
fn full(io: &dyn Bridge, row: &V, n: &str, line: &str) -> Option<V> {
    let rail = match s(field(row, "line kind")) {
        "peer_call" | "mesh" => "call",
        "peer_mail" => "mail",
        x => x,
    };
    if !has("call mail handoff", rail) || !line.is_empty() && line != rail {
        return None;
    }
    let (id, kind) = reference(field(row, "number btcc_msg_id mail_id id"))?;
    if id != n || !kind.is_empty() && kind != rail {
        return None;
    }
    let text = row["text"]
        .as_str()
        .or(row["body"]["text"].as_str())
        .or(row["body"].as_str())?;
    let from = field(row, "from sender from_agent").as_str()?;
    let to = field(row, "to recipient to_agent").as_str()?;
    let at = string(field(row, "at sent_at created_at time ts"));
    let mut m = json!({"number":n,"line":rail,"text":text,"from":from,"to":to,"at":at});
    if rail == "mail" {
        m["body_deadline"] = row.get("body_deadline").cloned().unwrap_or_else(|| {
            io.local("mailTiming", json!({"row":row,"body":text,"sent_at":at}))["body_deadline"]
                .clone()
        })
    }
    Some(m)
}
fn local(io: &dyn Bridge, agent: &str, n: &str, line: &str) -> HashMap<String, V> {
    let data = io.local("messageEvidence", json!({"number":n,"line":line}));
    let mut hits = HashMap::new();
    if line == "handoff" {
        let rows = list(&data["ledger"])
            .iter()
            .rev()
            .filter(|r| {
                r["kind"] == "escalation" && r["refs"]["handoff"] == n && r["text"].is_string()
            })
            .collect::<Vec<_>>();
        if let Some(first) = rows.first() {
            let prefix = format!("〔{n}〕");
            let text = rows
                .iter()
                .map(|r| s(&r["text"]).strip_prefix(&prefix).unwrap_or(s(&r["text"])))
                .collect::<Vec<_>>()
                .join("\n\n");
            hits.insert(line.into(),json!({"line":line,"number":n,"from":first["lane"],"to":agent,"at":first["ts"],"text":text}));
        }
        return hits;
    }
    let add = |hits: &mut HashMap<String, V>, row: &V, preview: bool| {
        if let Some(m) = full(io, row, n, line).filter(|m| m["from"] == agent || m["to"] == agent) {
            let k = string(&m["line"]);
            if hits.get(&k).is_none_or(V::is_null) {
                hits.insert(k, if preview { V::Null } else { m });
            }
        }
    };
    for row in list(&data["saved"]) {
        add(&mut hits, row, false)
    }
    if hits.len() == 2 || !line.is_empty() && !hits.is_empty() {
        return hits;
    }
    for it in list(&data["pending"])
        .iter()
        .filter(|i| !yes(&i["unverified"]) && has("peer_call peer_mail", s(&i["kind"])))
    {
        let p = &it["payload"];
        let mail = it["kind"] == "peer_mail";
        let id = [
            &p["mail_id"],
            &it["refs"]["mail_id"],
            &p["msg_id"],
            &it["refs"]["btcc_msg_id"],
        ]
        .into_iter()
        .skip(if mail { 0 } else { 2 })
        .find(|x| !x.is_null());
        add(
            &mut hits,
            &json!({"number":id,"line":it["kind"],"from":it["sender"],"to":agent,"at":p["sent_at"].as_str().unwrap_or(s(&it["at"])),"sender_tz":p["sender_tz"],"text":if mail&&p["body"].is_string(){&p["body"]}else{&p["text"]}}),
            false,
        )
    }
    if hits.len() == 2 || !line.is_empty() && !hits.is_empty() {
        return hits;
    }
    for r in list(&data["history"]) {
        if r["rec"] == "run" {
            for e in events(r).filter(|e| {
                e["source"] == "mesh"
                    && !yes(&e["synthetic"])
                    && !yes(&e["local_msg_id"])
                    && e["text"].is_string()
            }) {
                add(
                    &mut hits,
                    &json!({"number":field(e,"btcc_msg_id id"),"line":e["line"].as_str().unwrap_or("call"),"from":e["from"],"to":agent,"at":e["meta"]["ts"].as_str().unwrap_or(s(&r["ts"])),"text":e["text"]}),
                    s(&e["text"]).encode_utf16().count() == 4000,
                )
            }
        } else if r["rec"] == "msg" && r["kind"] == "peer" {
            let p = &r["notif"]["params"];
            let meta = &p["meta"];
            if meta["via"] == "local-inject" && p["content"].is_string() {
                add(
                    &mut hits,
                    &json!({"number":meta["btcc_msg_id"],"line":meta["line"].as_str().unwrap_or("call"),"from":meta["user"],"to":agent,"at":meta["ts"].as_str().unwrap_or(s(&r["ts"])),"text":p["content"]}),
                    s(&p["content"]).encode_utf16().count() >= 4000,
                )
            }
        }
        if hits.len() == 2 || hits.get(line).is_some_and(yes) {
            return hits;
        }
    }
    for r in list(&data["ledger"]) {
        if r["kind"] != "action" || r["refs"]["delivered"] == false {
            continue;
        }
        if let Some(m) = find(
            r"^(send_to_agent\((?:mail|call)\)|mailbox_reply|reply_agent\((?:mail|call)\)) → ([^：（\s]+)(?:（hop \d+）)?：([\s\S]*)$",
            s(&r["text"]),
        ) {
            let cap = if m[1].starts_with("reply_agent")
                || m[1] == "mailbox_reply" && r["lane"] != "main"
            {
                200
            } else {
                300
            };
            add(
                &mut hits,
                &json!({"number":r["refs"]["btcc_msg_id"],"line":r["refs"]["line"],"from":agent,"to":m[2],"at":r["ts"],"text":m[3]}),
                m[3].encode_utf16().count() >= cap,
            )
        }
        if hits.len() == 2 || hits.get(line).is_some_and(yes) {
            break;
        }
    }
    hits
}
async fn display(io: &dyn Bridge, agent: &str, m: &V, part: usize, arg: &V) -> String {
    let mut text = String::new();
    if m["from"] == agent && m["line"] != "handoff" && part == 1 {
        if let Ok(note) = io
            .invoke(
                "sentRoute",
                json!({"line":m["line"],"number":m["number"],"to":m["to"]}),
            )
            .await
        {
            if yes(&note) {
                text += s(&note);
                text.push('\n')
            }
        }
    }
    let body = s(&m["text"]);
    let n = body.chars().count();
    let pages = n.div_ceil(60000).max(1);
    if part > pages {
        return text + &format!("這則訊息共 {pages} 部分，沒有第 {part} 部分。");
    }
    let label = format!(
        "{}{}",
        match s(&m["line"]) {
            "call" => "mesh ",
            "mail" => "#",
            _ => "",
        },
        s(&m["number"])
    );
    let header = [
        format!("{} → {}", s(&m["from"]), s(&m["to"])),
        string(&m["line"]),
        if yes(&m["at"]) {
            string(&m["at"])
        } else {
            "時間不詳".into()
        },
        label,
    ]
    .map(|v| patterns::replace(r"[\r\n]+", &v, |_, _| " ".into()))
    .join("｜");
    text += &header;
    let due = &m["body_deadline"];
    if yes(due) {
        text += &format!("｜內文期限「{}」→ {}", s(&due["phrase"]), s(&due["at"]))
    }
    text.push('\n');
    text.extend(body.chars().skip((part - 1) * 60000).take(60000));
    if n > part * 60000 {
        text += &format!(
            "\n…（還有 {} 字，續讀：message({arg}, part={})）",
            n - part * 60000,
            part + 1
        )
    }
    text
}
pub async fn message(io: &dyn Bridge, member: Option<&Member>, agent: &str, a: &V) -> String {
    let Some((n, line)) = reference(&a["id"]) else {
        return "請提供完整的訊息編號，例如 mesh 37042、#206874 或交接編號。".into();
    };
    let part = a.get("part").map_or(1, |p| p.as_u64().unwrap_or(0));
    if !(1..=9007199254740991).contains(&part) {
        return "part 要填從 1 開始的整數。".into();
    }
    let hits = local(io, agent, &n, line);
    if hits.len() > 1 {
        return format!("通話和信件都有編號 {n}，請指定 mesh {n} 或 mail-{n}。");
    }
    let mut rail = line;
    if let Some((known, m)) = hits.iter().next() {
        if !m.is_null() {
            return display(io, agent, m, part as usize, &a["id"]).await;
        }
        rail = known
    }
    let missing = format!("查無訊息 {}。", string(&a["id"]));
    if rail == "handoff" {
        return missing;
    }
    let res = if let Some(m) = member {
        m.get(&format!("/v1/messages/{n}/full"), Duration::from_secs(10))
            .await
            .ok()
    } else {
        None
    };
    let Some((status, r)) = res else {
        return "本機查無這則訊息，目前無法向 Onsen 取得全文。".into();
    };
    match status {
        403 => "你不是這一則的寄件人、收件人或他們的主管，讀不到全文。".into(),
        404 => {
            let e = &r["error"];
            if e["code"] == "message_not_found"
                || e["code"] == "not_found"
                    && !matches("(?i)沒有這個端點|endpoint|route", s(&e["message"]))
            {
                missing
            } else {
                "本機查無這則訊息，這個版本的 Onsen 還不能提供訊息全文。".into()
            }
        }
        200 => {
            let data = r.get("data").filter(|v| !v.is_null()).unwrap_or(&r);
            let row = data.get("message").filter(|v| !v.is_null()).unwrap_or(data);
            if let Some(m) = full(io, row, &n, rail) {
                display(io, agent, &m, part as usize, &a["id"]).await
            } else {
                missing
            }
        }
        _ => format!("Onsen 暫時無法提供訊息全文（HTTP {status}）。"),
    }
}
