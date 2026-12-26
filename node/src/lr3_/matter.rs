//! A65. Per-run decision cache for the four actions that can collide with
//! the main turn. No authority or history is inferred from the chat block.
use super::*;
use std::{
    collections::HashMap,
    fs::{self, OpenOptions},
    io::Write,
    path::Path,
    sync::{Arc, Mutex},
    time::Instant,
};
use tokio::sync::OnceCell;
const GATED: [&str; 4] = [
    "mailbox_check",
    "mailbox_reply",
    "reply_agent",
    "form_close",
];
const UA: &str = "genesis-main-same-matter/1";
fn question() -> V {
    json!({"same_matter":{"type":"noul","instructions":"Does `event` concern the matter named in `main_doing`, the work the main session is doing right now?",
        "criteria":{"true":"The subject of `event` (the report, mail, task, ticket, service or request it is about) is the subject `main_doing` names","false":"The subject of `event` is a different one"}}})
}
fn setting(newest: bool) -> &'static str {
    if newest {
        "An AI agent has one main session and helper lanes. The main session is in the middle of a long turn right now; `main_doing` is what it is doing at this moment (the tool it has open, its latest reply to Joey, its focus card). A lane is about to act on `event` by itself (answer it, check it off, reply to its sender)."
    } else {
        "An AI agent has one main session and helper lanes. The main session is in the middle of a turn right now; `main_doing` is what that turn was given. A lane is about to act on `event` by itself (answer it, check it off, reply to its sender)."
    }
}
fn refusal(text: &str) -> String {
    let d = fold(text);
    format!("沒有做：主線正在回合中處理同一件事（在處理：{}{}）。這件交給主線：用 handoff_main，寫你查到的、你本來要做什麼。",cut(&d,80),if units(&d)>80{"…"}else{""})
}
fn id(v: &V) -> Option<i64> {
    let num = v.as_f64().or_else(|| s(v).trim().parse().ok())?;
    (num.is_finite() && num.fract() == 0.).then_some(num as i64)
}
pub fn note_mail(tok: &mut V, tool: &str, args: &V, text: &str) {
    let seen = &mut tok["mailSeen"];
    if !seen.is_object() {
        *seen = json!({})
    }
    let seq = seen
        .as_object()
        .unwrap()
        .values()
        .map(|m| n(&m["n"]))
        .max()
        .unwrap_or(0)
        + 1;
    let sender = |t: &str| t.split('（').next().unwrap_or_default().trim().to_string();
    if tool == "mailbox_open" {
        if let Some(id) = id(&args["id"]).filter(|i| *i > 0) {
            let from = pattern::caps(r"^#(\d+) 來自 ([^｜\n]+)｜", text)
                .map(|m| sender(m[2]))
                .unwrap_or_default();
            seen[id.to_string()] = json!({"text":clip(text,800),"from":from,"opened":true,"n":seq});
        }
        return;
    }
    for l in text.split('\n') {
        if let Some(m) = pattern::caps(r"^#(\d+)｜([^｜\n]+)｜", l) {
            let key = m[1].parse::<u64>().unwrap_or_default().to_string();
            if !yes(&seen[&key]["opened"]) {
                seen[&key] = json!({"text":clip(l,400),"from":sender(m[2]),"opened":false,"n":seq})
            }
        }
    }
}
fn subject(tok: &V, lane: &V, tool: &str, args: &V, ev: &V) -> (String, V) {
    let seen = &tok["mailSeen"];
    let entries = || seen.as_object().into_iter().flat_map(|m| m.iter());
    let text = alt(&ev["synthetic"], s(&ev["text"]));
    if tool == "form_close" {
        let fid = id(&args["id"]).filter(|i| *i != 0);
        let url = s(&args["url"]).trim();
        let last = entries()
            .filter(|(_, v)| yes(&v["opened"]))
            .max_by_key(|(_, m)| n(&m["n"]));
        let read = last.map_or_else(|| clip(&text, 600), |(_, m)| st(&m["text"]));
        let mut event = json!({"kind":"a page form the agent sent Joey to decide; the lane is about to close it (take it off his list)","reason":clip(&st(&args["reason"]),300),"read":read});
        if let Some(i) = fid {
            event["id"] = json!(i)
        }
        if !url.is_empty() {
            event["url"] = json!(url)
        }
        return (
            if let Some(i) = fid {
                format!("form:{i}")
            } else if !url.is_empty() {
                format!("form:{url}")
            } else {
                "event".into()
            },
            event,
        );
    }
    let mut mail = if matches!(tool, "mailbox_check" | "mailbox_reply") {
        id(&args["id"])
    } else {
        None
    };
    if tool == "reply_agent" && lane["kind"] == "mail" {
        let to = st(&args["to"]).trim().to_lowercase();
        if !to.is_empty() {
            mail = entries()
                .filter(|(_, m)| s(&m["from"]).to_lowercase() == to)
                .max_by_key(|(i, m)| {
                    (
                        yes(&m["opened"]),
                        n(&m["n"]),
                        std::cmp::Reverse(i.parse::<u64>().unwrap_or_default()),
                    )
                })
                .and_then(|(i, _)| i.parse().ok())
        }
    }
    if let Some(i) = mail.filter(|i| *i > 0) {
        let m = &seen[i.to_string()];
        let text = if !m.is_null() {
            st(&m["text"])
        } else {
            format!("#{i} (this run has not listed or opened it)")
        };
        return (
            format!("mail:{i}"),
            json!({"kind":"a mail in the agent's mailbox","id":i,"text":text}),
        );
    }
    let kind = match s(&ev["source"]) {
        "mesh" => "a message from another agent or the system",
        "telegram" => "a message from Joey",
        "" => "event",
        v => v,
    };
    (
        "event".into(),
        json!({"kind":kind,"from":ev["from"],"text":clip(&text,800)}),
    )
}

pub struct Jev {
    pub url: String,
    pub model: String,
    pub timeout: u64,
    pub threshold: f64,
}
impl Jev {
    pub fn from(conf: &crate::config::AgentConf) -> Self {
        Self {
            url: format!(
                "{}/v1/systemone",
                conf.typesafe_base_url
                    .as_deref()
                    .unwrap_or("https://api.typesafe.ai")
                    .trim_end_matches('/')
            ),
            model: conf
                .typesafe_default_model
                .clone()
                .unwrap_or_else(|| "jev-1.14.0".into()),
            timeout: conf.lanes_triage_timeout_ms.unwrap_or(8000),
            threshold: conf
                .lanes_main_same_matter_p
                .filter(|p| p.is_finite())
                .unwrap_or(0.5),
        }
    }
    /// An authenticated Jev request builder comes from the per-agent client.
    /// This module never opens key files or borrows the Onsen bearer.
    async fn ask(&self, request: Option<reqwest::RequestBuilder>, state: V) -> Result<V, String> {
        let req = request.ok_or("Error: no key")?;
        let response = req
            .timeout(Duration::from_millis(self.timeout))
            .header("User-Agent", UA)
            .json(&json!({"model":self.model,"state":state,"questions":question()}))
            .send()
            .await
            .map_err(|e| format!("Error: {}", e.without_url()))?;
        let status = response.status().as_u16();
        let body = response
            .json::<V>()
            .await
            .map_err(|_| format!("Error: not JSON (HTTP {status})"))?;
        if !(200..300).contains(&status) || !body["answers"].is_object() {
            return Err(format!("Error: HTTP {status}, no answers"));
        }
        Ok(body)
    }
}
pub trait Audit {
    fn request(&self, _url: &str) -> Option<reqwest::RequestBuilder> {
        None
    }
    fn log(&self, _row: V) {}
    fn ledger(&self, _row: V) {}
    fn observe(&self, _tag: &str, _row: V) {}
    fn jev(&self, _row: V) {}
}
impl Audit for service::NotInstalled {}
pub fn jev_log(dir: &Path, moved: Option<&Path>, sim: i64, mut row: V) {
    if dir.as_os_str().is_empty() {
        return;
    }
    let run = dir.join("run");
    let log = moved.unwrap_or(&run);
    if fs::create_dir_all(log).is_err() {
        return;
    }
    let probe = run.join(".clock-probe");
    let real = fs::write(&probe, "x")
        .and_then(|_| fs::metadata(&probe)?.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or_else(crate::now_ms);
    row["ts"] = json!(crate::onsen::iso(real));
    row["sim"] = json!(crate::onsen::iso(sim));
    if let Ok(mut f) = OpenOptions::new()
        .create(true)
        .append(true)
        .open(log.join("jev-calls.jsonl"))
    {
        let _ = writeln!(f, "{row}");
    }
}
fn handed(tok: &V) -> bool {
    yes(&tok["handedOver"])
        || yes(&tok["parked"])
        || !arr(&tok["cards"]).is_empty()
        || !arr(&tok["decideLater"]).is_empty()
}
#[derive(Default)]
pub struct Gate {
    by_subject: Mutex<HashMap<String, Arc<OnceCell<Option<f64>>>>>,
}
impl Gate {
    pub async fn check(
        &self,
        io: &impl Audit,
        jev: &Jev,
        tok: &mut V,
        lane: &V,
        ev: &V,
        tool: &str,
        args: &V,
        turn: Option<&V>,
    ) -> Option<String> {
        if !GATED.contains(&tool)
            || !matches!(s(&lane["kind"]), "reflex" | "mail")
            || ["decision", "fanout", "synthesis"]
                .iter()
                .any(|&k| yes(&tok[k]))
        {
            return None;
        }
        let (key, event) = subject(tok, lane, tool, args, ev);
        let (lane_id, run, ev_id) = (st(&lane["id"]), st(&tok["runId"]), st(&tok["evId"]));
        let Some(now) = turn.filter(|t| yes(&t["doing"])) else {
            if handed(tok) {
                return None;
            }
            let h = tok.get_mut("holds")?.as_array_mut()?.iter_mut().find(|h| {
                h["check"] == "same_matter"
                    && h["key"] == key
                    && arr(&h["tools"]).iter().any(|t| t == tool)
            })?;
            h["n"] = json!(n(&h["n"]) + 1);
            let obs = json!({"lane":lane_id,"run":run,"event":ev_id,"tool":tool,"check":"same_matter","n":h["n"]});
            let mut row = obs.clone();
            row["kind"] = json!("refusal_held");
            row["key"] = json!(key);
            io.log(row);
            io.observe("lane.refusal_held", obs);
            return Some(st(&h["again"]));
        };
        let doing = s(&now["doing"]);
        let cached = self
            .by_subject
            .lock()
            .unwrap()
            .entry(key.clone())
            .or_default()
            .clone();
        let probability=*cached.get_or_init(||async{
            let start=Instant::now();
            let state=json!({"setting":setting(now["from"]=="newest"),"main_doing":doing,"event":event});
            let result=jev.ask(io.request(&jev.url),state).await;
            let ms=start.elapsed().as_millis() as u64;
            let error=result.as_ref().err().map(|e|cut(e,200).to_owned());
            let body=result.unwrap_or_default();
            let p=body["answers"]["same_matter"]["noul"].as_f64();
            let mut record=json!({"site":"main-same-matter-WO144","question":question(),"inputs":{"lane":lane_id,"run":run,"event":ev_id,"tool":tool,"subject":key,"doing":doing,"doing_from":now["from"],"prompt":now["prompt"]},"answer":body["answers"],"p":p,"ms":ms,"err":error});
            if body["usage"].is_object(){record["usage"]=body["usage"].clone()}
            if !s(&body["model"]).is_empty(){record["model"]=body["model"].clone()}
            io.jev(record);
            if p.is_none(){tracing::warn!("lanes: main-same-matter check for {run} ({key}) failed ({}); the action goes through",error.as_deref().unwrap_or("no answer"))}
            p
        }).await;
        let p = probability.filter(|&p| p >= jev.threshold)?;
        if !arr(&tok["sameRefused"]).iter().any(|s| s == &key) {
            push(&mut tok["sameRefused"], json!(key))
        }
        let answer = refusal(doing);
        if handed(tok)
            || !arr(&tok["holds"]).iter().any(|h| {
                h["check"] == "same_matter" && h["key"] == key && h["tools"] == json!(GATED)
            })
        {
            push(
                &mut tok["holds"],
                json!({"check":"same_matter","tools":GATED,"key":key,"need":"handoff","again":answer,"at":crate::onsen::iso(crate::now_ms()),"n":0}),
            )
        }
        let what = match key.split_once(':') {
            None => tool.into(),
            Some((_, rest)) if rest.bytes().all(|b| b.is_ascii_digit()) => {
                format!("{tool} #{rest}")
            }
            Some((_, rest)) => format!("{tool} {rest}"),
        };
        let mut fields = json!({"lane":lane_id,"run":run,"event":ev_id,"tool":tool,"subject":key,"p":p,"prompt":now["prompt"]});
        let mut row = fields.clone();
        row["kind"] = json!("main_same_matter_refused");
        row["doing"] = json!(clip(doing, 120));
        io.log(row);
        io.ledger(json!({"lane":lane_id,"thread":lane["thread"],"event":ev_id,"kind":"action","text":format!("{what} 擋下：主線正在回合中處理同一件事（在處理：{}；Jev {p:.2}），沒有做，要車道用 handoff_main 交給主線",clip(doing,80)),"refs":{"main_same_matter":"refused","tool":tool,"subject":key,"p":p,"prompt":now["prompt"]}}));
        fields["thread"] = lane["thread"].clone();
        io.observe("lane.main_same_matter", fields);
        Some(answer)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[derive(Default)]
    struct Fake {
        calls: Mutex<Vec<V>>,
        log: Mutex<Vec<V>>,
    }
    impl Audit for Fake {
        fn request(&self, url: &str) -> Option<reqwest::RequestBuilder> {
            Some(reqwest::Client::new().post(url))
        }
        fn jev(&self, row: V) {
            self.calls.lock().unwrap().push(row)
        }
        fn log(&self, row: V) {
            self.log.lock().unwrap().push(row)
        }
    }
    #[tokio::test]
    async fn one_request_per_subject_and_failure() {
        use axum::{routing::post, Json, Router};
        let app=Router::new().route("/v1/systemone",post(|headers:axum::http::HeaderMap,Json(body):Json<V>|async move{
            assert_eq!(headers["user-agent"],UA);assert_eq!(body["state"].as_object().unwrap().len(),3);
            let e=&body["state"]["event"];
            if e["id"]==72{return Json(json!({}))}
            let hit=e["id"]==71||e["id"]==301;
            Json(json!({"answers":{"same_matter":{"noul":if hit{0.5}else{0.2}}},"usage":{"input_tokens":32},"model":"fixture"}))
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cfg=Jev::from(&serde_json::from_value(json!({"name":"ada","typesafe_base_url":format!("http://{}",listener.local_addr().unwrap())})).unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let io = Fake::default();
        let gate = Gate::default();
        let mut tok = json!({"runId":"r","evId":"e"});
        let lane = json!({"kind":"mail","id":"l","thread":"t"});
        let turn = json!({"doing":"週報","prompt":"p","from":"turn"});
        note_mail(
            &mut tok,
            "mailbox_open",
            &json!({"id":71}),
            "#71 來自 Eve（joey）｜週報",
        );
        note_mail(
            &mut tok,
            "mailbox_list",
            &V::Null,
            "#71｜other｜changed\n#88｜Eve｜another",
        );
        for tool in ["mailbox_check", "mailbox_reply", "reply_agent"] {
            let args = if tool == "reply_agent" {
                json!({"to":"eve"})
            } else {
                json!({"id":71})
            };
            assert!(gate
                .check(
                    &io,
                    &cfg,
                    &mut tok,
                    &lane,
                    &V::Null,
                    tool,
                    &args,
                    Some(&turn)
                )
                .await
                .unwrap()
                .contains("handoff_main"));
        }
        assert_eq!(io.calls.lock().unwrap().len(), 1);
        assert_eq!(tok["sameRefused"], json!(["mail:71"]));
        assert!(gate
            .check(
                &io,
                &cfg,
                &mut tok,
                &lane,
                &V::Null,
                "handoff_main",
                &V::Null,
                Some(&turn)
            )
            .await
            .is_none());
        for i in [72, 72, 88] {
            assert!(gate
                .check(
                    &io,
                    &cfg,
                    &mut tok,
                    &lane,
                    &V::Null,
                    "mailbox_reply",
                    &json!({"id":i}),
                    Some(&turn)
                )
                .await
                .is_none());
        }
        assert_eq!(io.calls.lock().unwrap().len(), 3);
        assert_eq!(
            io.calls.lock().unwrap()[1]["err"],
            "Error: HTTP 200, no answers"
        );
        for active in [Some(&turn), None] {
            assert!(gate
                .check(
                    &io,
                    &cfg,
                    &mut tok,
                    &lane,
                    &V::Null,
                    "form_close",
                    &json!({"id":301}),
                    active
                )
                .await
                .is_some())
        }
        assert_eq!(io.calls.lock().unwrap().len(), 4);
        tok["handedOver"] = json!(true);
        assert!(gate
            .check(
                &io,
                &cfg,
                &mut tok,
                &lane,
                &V::Null,
                "form_close",
                &json!({"id":301}),
                None
            )
            .await
            .is_none());
        server.abort();
    }
}
