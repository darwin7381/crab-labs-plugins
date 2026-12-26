//! A16–A17. Never use unredacted regions as request or diagnostic text.
//! The raw sample is used only to compute hashes and to test contradictions.
use super::{
    judge::{contradiction, object, read_answers, round2, Questions, Verdict},
    screen::Regions,
    util::*,
};
use crate::onsen::iso;
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    fs,
    io::{Read as _, Seek, SeekFrom, Write},
    os::unix::fs::DirBuilderExt,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant, UNIX_EPOCH},
};

fn tokenish(s: &str) -> bool {
    if s.trim_matches('/').contains('/') && s.matches('/').count() >= 2 {
        return false;
    }
    let mut freq = [0usize; 128];
    for b in s.bytes() {
        freq[b as usize] += 1
    }
    let entropy: f64 = freq
        .iter()
        .filter(|n| **n != 0)
        .map(|&n| {
            let p = n as f64 / s.len() as f64;
            -p * p.log2()
        })
        .sum();
    if s.matches('-').count() >= 4 && entropy < 4.3 {
        return false;
    }
    if re!(r"^[0-9a-f]{40,}$").test(s) {
        return true;
    }
    let classes = [re!(r"[a-z]"), re!(r"[A-Z]"), re!(r"[0-9]")]
        .iter()
        .filter(|p| p.test(s))
        .count();
    classes >= 2 && entropy >= 4.3
}
pub fn redact(s: &str) -> String {
    let mut v = s.to_string();
    for pat in [
        re!(r"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{8,}"),
        re!(r"\bapikey_[A-Za-z0-9_-]{6,}"),
        re!(r"\bsk-[A-Za-z0-9_-]{10,}"),
        re!(r"\b(?:ghp|gho|ghs|ghu|github_pat|xox[abpr]|glpat|AKIA)[A-Za-z0-9_-]{10,}"),
        re!(r"\b\d{8,10}:[A-Za-z0-9_-]{30,}\b"),
    ] {
        v = pat.sub(&v, "(hidden)")
    }
    v = re!(r#"(?i)\b(token|secret|password|passwd|api[_-]?key)(\s*[=:]\s*)['"]?[^\s'"]{8,}"#)
        .replace(&v, |m| format!("{}{}(hidden)", m.get(1), m.get(2)));
    v = re!(r"[A-Za-z0-9_\-+/=]{32,}").replace(&v, |m| {
        if tokenish(m.get(0)) {
            "(hidden)".into()
        } else {
            m.get(0).into()
        }
    });
    re!(r"\b([A-Za-z0-9._%+-]{1,64})@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b")
        .replace(&v, |m| format!("{}***@{}", units(m.get(1), 2), m.get(2)))
}
pub fn redact_regions(st: &Regions) -> Regions {
    let mut r = st.clone();
    for s in [
        &mut r.above_input_box,
        &mut r.input_box,
        &mut r.below_input_box,
        &mut r.screen_bottom,
        &mut r.found_by_program.live_activity_line,
    ]
    .into_iter()
    .flatten()
    {
        *s = redact(s)
    }
    r
}
fn screen(r: &Regions) -> Value {
    if r.has_input_box {
        json!({"above_input_box":r.above_input_box,"input_box":r.input_box,"below_input_box":r.below_input_box})
    } else {
        json!({"screen_bottom":r.screen_bottom})
    }
}
fn last_lines(r: &Regions, n: usize) -> String {
    let t = if r.has_input_box {
        &r.above_input_box
    } else {
        &r.screen_bottom
    };
    let lines: Vec<_> = t.as_deref().unwrap_or("").split('\n').collect();
    lines[lines.len().saturating_sub(n)..].join("\n")
}
pub fn log_dir(lanes: &Path, root: &str, agent: &str, home: &Path) -> PathBuf {
    let default = lanes.join("run");
    let agent = agent.trim();
    let root = root.trim();
    if root.is_empty() || agent.trim_matches('.').is_empty() || agent.contains(['/', '\\']) {
        return default;
    }
    let root = if root == "~" {
        home.into()
    } else if let Some(t) = root.strip_prefix("~/") {
        home.join(t.trim_start_matches('/'))
    } else {
        PathBuf::from(root)
    };
    let dir = root.join(agent);
    let mkdir = |d: &Path| fs::DirBuilder::new().recursive(true).mode(0o700).create(d);
    if let Err(e) = mkdir(&dir) {
        tracing::warn!("telegram-http: lanes log dir {}: {e}", dir.display());
        return default;
    }
    let result = mkdir(&default).and_then(|_| {
        let p = default.join("log-dir");
        if fs::read_to_string(&p).unwrap_or_default().trim() != dir.to_string_lossy() {
            fs::write(&p, format!("{}\n", dir.display()))?
        }
        Ok(())
    });
    if let Err(e) = result {
        tracing::warn!("telegram-http: lanes log dir {}: {e}", dir.display());
    }
    dir
}
const BANK: &str = "screen-verdicts.jsonl";
const EXCEPTIONS: &str = "screen-exceptions.jsonl";
const CALLS: &str = "jev-calls.jsonl";
fn append(dir: &Path, file: &str, line: &str) -> std::io::Result<()> {
    fs::create_dir_all(dir)?;
    let p = dir.join(file);
    if file != CALLS && p.metadata().is_ok_and(|m| m.len() > 20 * 1024 * 1024) {
        let _ = fs::rename(&p, dir.join(format!("{file}.1")));
    }
    let mut f = fs::OpenOptions::new().append(true).create(true).open(&p)?;
    f.write_all(format!("{line}\n").as_bytes())
}
fn banked_on(path: &Path, day: &str) -> std::io::Result<HashSet<String>> {
    let mut f = fs::File::open(path)?;
    let size = f.metadata()?.len();
    let n = size.min(8 * 1024 * 1024);
    f.seek(SeekFrom::Start(size - n))?;
    let mut bytes = vec![0; n as usize];
    f.read_exact(&mut bytes)?;
    let prefix = format!("{{\"ts\":\"{day}");
    Ok(String::from_utf8_lossy(&bytes)
        .split('\n')
        .filter(|l| l.starts_with(&prefix))
        .filter_map(|l| {
            let v: Value = serde_json::from_str(l).ok()?;
            Some(format!(
                "{}|{}",
                v["hash"].as_str()?,
                text(&v["judge_version"])
            ))
        })
        .collect())
}
#[derive(Default)]
pub struct Logs {
    pub agent: String,
    pub lanes: PathBuf,
    pub dir: PathBuf,
    day: String,
    hashes: HashSet<String>,
    copied: HashSet<String>,
    pub banked: u64,
    pub exceptions: u64,
    exc_at: Vec<i64>,
    pub paused_until: i64,
}
impl Logs {
    pub fn new(agent: &str, lanes: &Path, root: &str, home: &Path) -> Self {
        Self {
            agent: agent.into(),
            lanes: lanes.into(),
            dir: log_dir(lanes, root, agent, home),
            ..Default::default()
        }
    }
    pub fn bank(&mut self, now: i64, hash: &str, ver: Option<&str>, st: &Regions, v: &Verdict) {
        let ts = iso(now);
        if self.day != ts[..10] {
            self.day = ts[..10].into();
            self.hashes = banked_on(&self.dir.join(BANK), &self.day).unwrap_or_default()
        }
        if !self.hashes.insert(format!("{hash}|{}", ver.unwrap_or(""))) {
            return;
        }
        let r = redact_regions(st);
        // Reading the tail on restart relies on ts being the first field.
        #[derive(Serialize)]
        struct Bank<'a> {
            ts: String,
            agent: &'a str,
            hash: &'a str,
            judge_version: Option<&'a str>,
            has_input_box: bool,
            screen: Value,
            counted_by_program: super::screen::Counted,
            found_by_program: super::screen::Found,
            verdict: &'a Verdict,
        }
        let line = Bank {
            ts,
            agent: &self.agent,
            hash,
            judge_version: ver,
            has_input_box: r.has_input_box,
            screen: screen(&r),
            counted_by_program: r.counted_by_program,
            found_by_program: r.found_by_program,
            verdict: v,
        };
        if let Ok(s) = serde_json::to_string(&line) {
            if append(&self.dir, BANK, &s).is_ok() {
                self.banked += 1
            }
        }
    }
    fn copy(&mut self, q: &Questions) {
        if !self.copied.insert(q.sha.clone()) {
            return;
        }
        let path = self.dir.join(format!("screen-questions-{}.json", q.sha));
        if !path.exists() && fs::create_dir_all(&self.dir).is_ok() {
            if let Ok(data) = fs::read(&q.path) {
                let _ = fs::write(path, data);
            }
        }
    }
    fn log_call(&self, mut row: Value, now: i64) {
        if self.lanes.as_os_str().is_empty() {
            return;
        }
        let _ = fs::create_dir_all(&self.dir);
        let probe = self.lanes.join("run/.clock-probe");
        let at = fs::write(&probe, "x")
            .and_then(|_| probe.metadata()?.modified())
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map_or(now, |d| d.as_millis() as i64);
        row["ts"] = json!(iso(at));
        row["sim"] = json!(iso(now));
        if row["usage"].is_null() {
            remove(&mut row, "usage")
        }
        if !truthy(&row["model"]) {
            remove(&mut row, "model")
        }
        let _ = append(&self.dir, CALLS, &row.to_string());
    }
    pub fn health(&self, q: Option<&Questions>, now: i64) -> Value {
        let mut h = json!({"exceptions":self.exceptions,"questions":q.map(|q|json!({"version":q.version,"sha":q.sha}))});
        if self.paused_until > now {
            h["paused_until"] = json!(iso(self.paused_until))
        }
        h
    }
}
#[derive(Serialize)]
struct State<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    setting: Option<&'a str>,
    #[serde(flatten)]
    st: &'a Regions,
    claude_process_alive: bool,
}
#[derive(Default)]
pub struct Response {
    pub answers: Value,
    pub error: Option<String>,
    pub ms: u64,
    pub usage: Value,
    pub model: Option<String>,
}
pub struct Request {
    pub q: Arc<Questions>,
    pub hash: String,
    pub masked: Regions,
}
impl Request {
    pub async fn ask(
        &self,
        client: &reqwest::Client,
        base: &str,
        key: Option<&str>,
        default_model: &str,
        timeout_ms: u64,
    ) -> Response {
        #[derive(Serialize)]
        struct Body<'a> {
            model: &'a str,
            state: State<'a>,
            questions: &'a Value,
        }
        let start = Instant::now();
        let result = async {
            let key = key.ok_or("Error: no key")?;
            let body = Body {
                model: self.q.model.as_deref().unwrap_or(default_model),
                state: State {
                    setting: self.q.setting.as_deref(),
                    st: &self.masked,
                    claude_process_alive: true,
                },
                questions: &self.q.questions,
            };
            let res = client
                .post(format!("{}/v1/systemone", base.trim_end_matches('/')))
                .bearer_auth(key)
                .header("User-Agent", "kbro-screen-status/1")
                .timeout(Duration::from_millis(timeout_ms))
                .json(&body)
                .send()
                .await
                .map_err(|e| format!("Error: {}", e.without_url()))?;
            let status = res.status();
            let j: Value = res
                .json()
                .await
                .map_err(|_| format!("Error: not JSON (HTTP {})", status.as_u16()))?;
            let answers = object(&j["answers"]);
            if !status.is_success() || answers.is_null() {
                return Err(format!("Error: HTTP {}, no answers", status.as_u16()));
            }
            Ok(Response {
                answers,
                usage: object(&j["usage"]),
                model: j["model"].as_str().map(String::from),
                ..Default::default()
            })
        }
        .await;
        let mut r = result.unwrap_or_else(|e| Response {
            error: Some(units(&e, 200)),
            ..Default::default()
        });
        r.ms = start.elapsed().as_millis() as u64;
        r
    }
}
pub struct Settlement {
    pub req: Request,
    pub kinds: Vec<String>,
    pub jev: Value,
    pub verdict: Option<Arc<Verdict>>,
}
impl Logs {
    pub fn evaluate(
        &mut self,
        req: Request,
        r: Response,
        prog: &Value,
        published: &Value,
        now: i64,
        jitter: f64,
    ) -> Result<Settlement, ()> {
        let q = &req.q;
        let st = &req.masked;
        self.copy(q);
        let j = (!r.answers.is_null()).then(|| read_answers(&r.answers).decide(q));
        let model = r.model.as_ref().or(q.model.as_ref());
        self.log_call(json!({"site":"screen-status","question":{"file":q.path,"version":q.version,"sha":q.sha,"copy":format!("run/screen-questions-{}.json",q.sha)},
            "inputs":{"agent":self.agent,"hash":req.hash,"has_input_box":st.has_input_box,"counted_by_program":st.counted_by_program,
            "found_by_program":st.found_by_program,"tail":cut(&last_lines(st,4),400)},
            "answer":r.answers,"p":j.as_ref().map(|x|num(round2(x.p))),"ms":r.ms,"err":r.error,"usage":r.usage,"model":model}),now);
        let Some(j) = j.filter(|_| r.error.as_deref().is_none_or(str::is_empty)) else {
            let err = r.error.as_deref().unwrap_or("no answers");
            if re!(r"HTTP (429|529)").test(err) {
                self.paused_until = now + (30000. * (1. + jitter)) as i64
            }
            let s = Settlement {
                req,
                kinds: vec!["call_failed".into()],
                jev: json!({"error":err,"ms":r.ms}),
                verdict: None,
            };
            self.settle(s, false, prog, published, now);
            return Err(());
        };
        let mut v = j.verdict(q.threshold);
        let mut kinds = j.exceptions(st, q.threshold);
        let mut jev = json!({"state":j.state,"state_p":num(round2(j.p)),"state_confidence":j.conf,"state_probabilities":j.probs,"fits_any":j.fits,
            "menu":j.menu,"menu_p":j.menu_p,"menu_probabilities":j.menu_probs,"ms":r.ms,"model":model});
        if let Some(b) = j.by_menu {
            jev["set_by_menu_rule"] = json!(true);
            jev["state_question"] = b
        }
        if let Some((verdict, needs)) = v
            .as_ref()
            .and_then(|v| Some((v, contradiction(v, st, prog)?)))
        {
            jev["contradicts"] = json!({"state":verdict.state,"menu":verdict.menu,"p":num(round2(verdict.p)),"needs":needs});
            kinds.push("contradicts_program".into());
            v = None
        }
        Ok(Settlement {
            req,
            kinds,
            jev,
            verdict: v.map(Arc::new),
        })
    }
    pub fn settle(
        &mut self,
        mut s: Settlement,
        differs: bool,
        prog: &Value,
        published: &Value,
        now: i64,
    ) {
        if differs {
            s.kinds.push("differs_from_program".into())
        }
        if s.kinds.is_empty() {
            return;
        }
        self.exc_at.retain(|t| now - *t < 3600000);
        if self.exc_at.len() >= 120 {
            return;
        }
        self.exc_at.push(now);
        self.exceptions += 1;
        let q = s.req.q;
        let st = s.req.masked;
        let published = if published.is_null() {
            Value::Null
        } else {
            json!({"state":published["state"],"judged_by":published["detail"]["judged_by"]})
        };
        let rec = json!({"ts":iso(now),"agent":self.agent,"kinds":s.kinds,"has_input_box":st.has_input_box,"screen":screen(&st),
            "counted_by_program":st.counted_by_program,"found_by_program":st.found_by_program,"jev":s.jev,"program":{"state":prog["state"],"detail":prog["detail"]},
            "published":published,"hash":s.req.hash,"questions":{"version":q.version,"sha":q.sha}});
        let _ = append(&self.dir, EXCEPTIONS, &rec.to_string());
    }
}
#[cfg(test)]
mod tests {
    use super::super::{
        judge::{fixture, parse_questions},
        screen::region_parts,
    };
    use super::*;
    fn read_rows(p: &Path) -> Vec<Value> {
        fs::read_to_string(p)
            .unwrap()
            .lines()
            .map(|s| serde_json::from_str(s).unwrap())
            .collect()
    }
    #[test]
    fn bank_day_restart_and_masks() {
        let d = temp();
        let lanes = d.join("x");
        let make = || Logs::new("a", &lanes, "~/root", &d);
        let r = region_parts("password=abcdefgh\n✳ Working… (example@example.com)").st;
        let mut l = make();
        assert_eq!(l.dir, d.join("root/a"));
        assert_eq!(
            fs::read_to_string(lanes.join("run/log-dir")).unwrap(),
            format!("{}\n", l.dir.display())
        );
        let v = Verdict::program("working", "none");
        l.bank(0, "k", None, &r, &v);
        l.bank(1, "k", None, &r, &v);
        let mut l = make();
        l.bank(2, "k", None, &r, &v);
        assert_eq!(l.banked, 0);
        l.bank(2, "k", Some("v"), &r, &v);
        l.bank(86400000, "k", Some("v"), &r, &v);
        let rows = read_rows(&l.dir.join(BANK));
        assert_eq!(rows.len(), 3);
        assert_eq!(
            rows[0]["screen"]["screen_bottom"],
            "password=(hidden)\n✳ Working… (ex***@example.com)"
        );
        assert_eq!(
            rows[0]["found_by_program"]["live_activity_line"],
            "✳ Working… (ex***@example.com)"
        );
        assert_eq!(log_dir(&lanes, "~/root", "..", &d), lanes.join("run"));
        fs::remove_dir_all(d).unwrap()
    }
    #[tokio::test]
    async fn local_service_and_delayed_exceptions() {
        use axum::{routing::post, Json, Router};
        let d = temp();
        let q = d.join("questions.json");
        let raw = fixture().to_string();
        fs::write(&q, &raw).unwrap();
        let q = Arc::new(parse_questions(&raw, &q).unwrap());
        let mut log = Logs::new("a", &d, "", &d);
        let req = || Request {
            q: q.clone(),
            hash: "k".into(),
            masked: redact_regions(&region_parts("secret=abcdefgh").st),
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/", listener.local_addr().unwrap());
        let app=Router::new().route("/v1/systemone",post(|Json(b):Json<Value>|async move{
            assert_eq!(b["model"],"custom");assert_eq!(b["state"]["screen_bottom"],"secret=(hidden)");assert_eq!(b["state"]["claude_process_alive"],true);
            Json(json!({"model":"actual","usage":{"calls":1},"answers":{"state":{"choice":"idle","probabilities":{"idle":0.91}},"fits_any":{"noul":1}}}))
        }));
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let r = req()
            .ask(&client, &base, Some("fixture"), "default", 3000)
            .await;
        server.abort();
        let prog = json!({"state":"busy"});
        let s = log.evaluate(req(), r, &prog, &prog, 0, 0.).unwrap();
        assert_eq!(s.verdict.as_ref().unwrap().state, "idle");
        assert_eq!(log.exceptions, 0);
        log.settle(s, true, &prog, &prog, 1500);
        let calls = read_rows(&log.dir.join(CALLS));
        assert_eq!(calls[0]["usage"]["calls"], 1);
        assert_eq!(calls[0]["model"], "actual");
        let failure = Response {
            error: Some("Error: HTTP 429, no answers".into()),
            ..Default::default()
        };
        assert!(log
            .evaluate(req(), failure, &prog, &prog, 2000, 0.)
            .is_err());
        assert!(log.health(Some(&q), 31000)["paused_until"].is_string());
        assert!(log.health(None, 32000)["paused_until"].is_null());
        let exc = read_rows(&log.dir.join(EXCEPTIONS));
        assert_eq!(exc[0]["kinds"], json!(["differs_from_program"]));
        assert_eq!(exc[1]["kinds"], json!(["call_failed"]));
        assert_eq!(exc[1]["screen"]["screen_bottom"], "secret=(hidden)");
        fs::remove_dir_all(d).unwrap()
    }
}
