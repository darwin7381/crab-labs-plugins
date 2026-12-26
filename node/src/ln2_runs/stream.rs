use super::*;
use std::io::{Read, Seek, SeekFrom};

#[derive(Default, Clone, Copy, serde::Serialize)]
pub struct Usage {
    #[serde(rename = "in")]
    pub input: u64,
    pub out: u64,
    pub fresh: u64,
}
impl Usage {
    fn update(&mut self, u: &V) {
        let n = |k: &str| u[k].as_u64().unwrap_or(0);
        let new = n("input_tokens").saturating_add(n("cache_creation_input_tokens"));
        self.input = self
            .input
            .max(new.saturating_add(n("cache_read_input_tokens")));
        self.out = self.out.max(n("output_tokens"));
        self.fresh = self.fresh.max(new.saturating_add(n("output_tokens")));
    }
}
pub struct Open {
    pub id: String,
    pub name: String,
    pub since: i64,
    pub silence: f64,
}
fn silence(conf: &AgentConf, c: &V) -> f64 {
    let name = s(&c["name"]);
    let mcp = name.starts_with("mcp__");
    let i = &c["input"];
    let declared = |v: &V| {
        if v.is_null() {
            None
        } else {
            Some(v.as_f64().or_else(|| s(v).parse().ok()).unwrap_or(0.))
        }
    };
    let t = declared(&c["tool_timeout_ms"])
        .or_else(|| declared(&i["timeout_ms"]))
        .or_else(|| {
            if name == "Bash" && !yes(&i["run_in_background"]) {
                declared(&i["timeout"])
                    .or(conf.bash_default_timeout_ms)
                    .or(Some(120000.))
            } else if mcp {
                conf.mcp_tool_timeout
            } else {
                None
            }
        });
    match t {
        Some(n) if n.is_finite() && n > 0. => (n * 1.25).round(),
        _ if mcp || name == "WebFetch" => f64::INFINITY,
        _ => 0.,
    }
}
#[derive(Default)]
pub struct Stream {
    pub seen: String,
    pub discovery_failed: bool,
    pub progress: i64,
    pub back: Option<i64>,
    pub open: Vec<Open>,
    pub usage: HashMap<String, Usage>,
    pub steps: Vec<V>,
    pub pending: Vec<(String, V)>,
    pub prod_changes: Vec<V>,
    pub last_text: String,
    pub last_model_text: String,
    pub result: String,
    pub result_json: V,
    pub result_usage: V,
    pub err_tail: String,
    pub budget_stop: Option<(u64, i64)>,
    pub timed_out: bool,
    transcript: PathBuf,
    transcripts: PathBuf,
    turns: i64,
    warned_budget: bool,
    warned_turns: bool,
}
impl Stream {
    pub fn new(lane: &V, plan: &V, now: i64) -> Self {
        let transcript = PathBuf::from(s(&lane["transcript"]));
        let transcripts = plan["transcriptDir"]
            .as_str()
            .map(PathBuf::from)
            .or_else(|| transcript.parent().map(Path::to_owned))
            .unwrap_or_default();
        Self {
            progress: now,
            transcript,
            transcripts,
            turns: num(&plan["turns"]),
            ..Self::default()
        }
    }
    pub fn settle(&mut self) {
        if self.usage.is_empty() {
            return;
        }
        let path = if self.seen.is_empty() {
            self.transcript.clone()
        } else {
            self.transcripts.join(format!("{}.jsonl", safe(&self.seen)))
        };
        let Ok(mut file) = fs::File::open(path) else {
            return;
        };
        let Ok(size) = file.metadata().map(|m| m.len()) else {
            return;
        };
        if file
            .seek(SeekFrom::Start(size.saturating_sub(4000000)))
            .is_err()
        {
            return;
        }
        let mut buf = vec![];
        if file.take(4000000).read_to_end(&mut buf).is_err() {
            return;
        }
        for row in buf.split(|x| *x == b'\n') {
            let Ok(r) = serde_json::from_slice::<V>(row) else {
                continue;
            };
            let m = &r["message"];
            if r["type"] == "assistant" && yes(&m["usage"]) && yes(&m["id"]) {
                if let Some(u) = self.usage.get_mut(s(&m["id"])) {
                    u.update(&m["usage"])
                }
            }
        }
    }
    pub fn silent(&self, now: i64, limit: i64) -> bool {
        now > self.progress.saturating_add(limit)
            && self.open.iter().all(|t| (now - t.since) as f64 > t.silence)
    }
}
impl Book {
    pub fn steer_file(&self, id: &str, side: &str) -> PathBuf {
        self.dir
            .join("run/steer")
            .join(format!("{}.{side}.jsonl", safe(id)))
    }
    fn warning(&self, id: &str, run: &str, key: &str, text: String, now: i64) {
        if append(&self.steer_file(id,"in"),&json!({"id":format!("sys-{run}-{key}"),"kind":"system","ts":iso(now),"text":text,"run":run})).is_err(){tracing::warn!("lanes: limit warning for {run} not written");return}
        self.emit(
            "lanes.jsonl",
            json!({"lane":id,"kind":"limit_warning","run":run,"which":key}),
        );
        self.emit(
            "lane.limit_warning",
            json!({"lane":id,"run":run,"which":key}),
        );
    }
    pub fn stderr(&mut self, id: &str, run: &str, bytes: &[u8]) {
        use std::io::Write;
        if self.run_of_lane(id) != Some(run) {
            return;
        }
        let d = &mut self.runs.get_mut(id).unwrap().data;
        d.err_tail.push_str(&String::from_utf8_lossy(bytes));
        let u: Vec<_> = d.err_tail.encode_utf16().collect();
        d.err_tail = String::from_utf16_lossy(&u[u.len().saturating_sub(600)..]);
        if let Ok(mut f) = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.dir.join("run").join(format!("{}.err.log", safe(id))))
        {
            let _ = f.write_all(bytes);
        }
    }
    fn pending(&self, tok: &V, d: &Stream) {
        if let Some(i) = self.q(s(&tok["evId"])) {
            self.rec(
                i,
                "running",
                json!({"restarts":d.pending.iter().map(|(_,r)|r).collect::<Vec<_>>()}),
            )
        }
    }
    pub fn consume(&mut self, id: &str, run: &str, j: V, now: i64) {
        if self.run_of_lane(id) != Some(run) {
            return;
        }
        let mut live = self.runs.remove(id).unwrap();
        let tok = &mut live.tok;
        let d = &mut live.data;
        let ty = s(&j["type"]);
        let msg = &j["message"];
        if has("assistant user tool_progress result", ty) {
            d.progress = now
        }
        match ty {
            "system" if j["subtype"] == "init" => {
                if yes(&j["session_id"]) {
                    d.seen = string(&j["session_id"])
                }
                d.discovery_failed = list(&j["mcp_servers"])
                    .iter()
                    .any(|m| m["name"] == "lane" && m["status"] == "failed")
            }
            "assistant" if yes(msg) => {
                let mid = if msg["id"].is_null() {
                    format!("m{}", d.usage.len())
                } else {
                    string(&msg["id"])
                };
                if !d.usage.contains_key(&mid) {
                    d.settle()
                }
                d.usage.entry(mid).or_default().update(&msg["usage"]);
                for c in list(&msg["content"]) {
                    if c["type"] == "tool_use" {
                        let name = s(&c["name"]);
                        let tid = string(&c["id"]);
                        let call = json!({"name":c["name"],"input":c["input"]});
                        let mut step = call.clone();
                        if yes(&c["id"]) {
                            step["id"] = tid.clone().into();
                            let open = Open {
                                id: tid.clone(),
                                name: c["name"].as_str().unwrap_or("tool").into(),
                                since: now,
                                silence: silence(&self.conf, c),
                            };
                            if let Some(slot) = d.open.iter_mut().find(|o| o.id == tid) {
                                *slot = open
                            } else {
                                d.open.push(open)
                            }
                        }
                        d.steps.push(step);
                        if !name.starts_with("mcp__lane__") {
                            push(&mut tok["calls"], call)
                        }
                        if name == "Bash" {
                            let cmd = s(&c["input"]["command"]);
                            let svc = audit::restart(cmd);
                            d.prod_changes.extend(audit::remote(cmd));
                            if let Some(svc) = svc.filter(|_| yes(&c["id"])) {
                                let r = json!({"svc":svc,"record":format!("rst-{}",crate::http::random_hex(3)),"cmd":cut(&fold(cmd),200)});
                                d.pending.retain(|(k, _)| k != &tid);
                                d.pending.push((tid, r.clone()));
                                self.restart_ledger(id, &tok["evId"], run, &r, "sent", "");
                                self.pending(tok, d)
                            }
                        }
                    } else if c["type"] == "text" && !s(&c["text"]).trim().is_empty() {
                        d.last_text = string(&c["text"]);
                        if !yes(&j["error"])
                            && !yes(&j["isApiErrorMessage"])
                            && msg["model"] != "<synthetic>"
                        {
                            d.last_model_text = d.last_text.clone()
                        }
                    }
                }
                let cap = self.conf.lanes_thread_budget.unwrap_or(1000000).max(0) as u64;
                if cap > 0 && d.budget_stop.is_none() {
                    let used = self
                        .io
                        .local("threadFresh", self.state["lanes"][id]["thread"].clone())
                        .as_u64()
                        .unwrap_or(0);
                    let total = d
                        .usage
                        .values()
                        .fold(used, |n, u| n.saturating_add(u.fresh));
                    let frac = self
                        .conf
                        .lanes_budget_warn_frac
                        .filter(|n| *n > 0. && *n < 1.)
                        .unwrap_or(0.8);
                    if total >= cap {
                        d.budget_stop = Some((total, now));
                        live.killed = true;
                        let _ = live.kill.send(libc::SIGTERM);
                    } else if !d.warned_budget && total as f64 >= cap as f64 * frac {
                        d.warned_budget = true;
                        self.warning(id,run,"budget",format!("這條對話線的 token 預算快用完了：已用 {total}，預算 {cap}（剩 {}）。到預算這一趟會被中止。現在就收尾：還沒做完就用 handoff_main 交給主線（你查到什麼、你的做法、還剩什麼要做），做完了就 notify_joey 一句；最後 receipt。",cap-total),now)
                    }
                }
                let left = d.turns - d.usage.len() as i64;
                if !d.warned_turns && d.turns > 2 && left <= 2 && d.budget_stop.is_none() {
                    d.warned_turns = true;
                    self.warning(id,run,"turns",format!("這一趟只剩 {left} 次模型呼叫（回合上限 {}）。現在就收尾，不要再查：做完了就 notify_joey 一句；還沒做完就 handoff_main 交給主線（你查到什麼、你的做法、還剩什麼）；最後 receipt。",d.turns),now)
                }
            }
            "user" => {
                for c in list(&msg["content"])
                    .iter()
                    .filter(|x| x["type"] == "tool_result")
                {
                    let tid = string(&c["tool_use_id"]);
                    d.open.retain(|t| t.id != tid);
                    if d.open.is_empty() {
                        d.back = Some(now)
                    }
                    let body = c["content"].as_str().map(str::to_owned).unwrap_or_else(|| {
                        list(&c["content"])
                            .iter()
                            .map(|x| string(&x["text"]))
                            .collect::<Vec<_>>()
                            .join(" ")
                    });
                    let error = yes(&c["is_error"]);
                    if let Some(i) = d.pending.iter().position(|(k, _)| k == &tid) {
                        let r = d.pending.remove(i).1;
                        let ok = !error
                            && !matches(
                                r#"(?i)"error"|blocked|not found|denied|refused|失敗|錯誤|failed|curl: \(\d+\)"#,
                                &body,
                            );
                        self.restart_ledger(
                            id,
                            &tok["evId"],
                            run,
                            &r,
                            if ok { "ok" } else { "failed" },
                            &cut(&fold(&body), 160),
                        );
                        self.pending(tok, d)
                    }
                    if let Some(step) = d.steps.iter_mut().find(|x| yes(&x["id"]) && x["id"] == tid)
                    {
                        step["result"] = cut(&fold(&body), 300).into();
                        step["error"] = error.into();
                        if !error && !list(&tok["blocked"]).is_empty() {
                            self.clear_blocked(tok, s(&step["name"]), &step["input"])
                        }
                    }
                }
            }
            "result" => {
                d.result = string(&j["result"]);
                d.result_usage = j["usage"].clone();
                d.result_json = j;
            }
            _ => (),
        }
        self.runs.insert(id.into(), live);
    }
    pub fn finish_stream(&mut self, id: &str, code: Option<i32>, signal: Option<&str>) {
        let Some(l) = self.runs.get_mut(id) else {
            return;
        };
        l.exited = true;
        let d = &mut l.data;
        d.settle();
        let reason = if d.timed_out {
            format!(
                "這一趟超過 {} 秒被 daemon 停下（{}）",
                (self.conf.lanes_max_run_ms.unwrap_or(900000) as f64 / 1000.).round(),
                signal.unwrap_or("SIGKILL")
            )
        } else if d.budget_stop.is_some() {
            format!(
                "這一趟到了 token 預算被中止（{}）",
                signal.unwrap_or("SIGTERM")
            )
        } else if let Some(sig) = signal {
            format!("這一趟的行程被訊號 {sig} 結束")
        } else {
            format!(
                "這一趟的行程以 exit {} 結束",
                code.map_or("null".into(), |x| x.to_string())
            )
        };
        let pending = std::mem::take(&mut d.pending);
        for (_, r) in pending {
            let t = &self.runs[id].tok;
            self.restart_ledger(id, &t["evId"], s(&t["runId"]), &r, "unknown", &reason)
        }
    }
}
