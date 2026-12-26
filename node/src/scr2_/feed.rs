//! A34–35. One composition feeds both publishers. HTTP completions are
//! messages so slow PUTs never prevent newer facts from replacing a snapshot.
use super::*;
use crate::agent::{Handle, Status};
use crate::onsen::{code_of, encode, hex, Fail};
use verdict::{Clocks, Hooks, Reader};
use work::{Accepts, Inputs, Observation, Work};

/// Hooks for s1, claims, calls, tasks, live settings and registry owners.
/// Implementations return one sample and enqueue notifications in order.
pub trait Sources: Send + Sync {
    fn sample(&self, _i: &mut Inputs, _task_list: Option<&str>, _now: i64) {}
    fn record(&self, _s: &Status, _i: &Inputs, _now: i64, _a: &Accepts) -> Option<(Value, Value)> {
        None
    }
    fn setting(&self, _key: &str) -> Option<String> {
        None
    }
    fn renewable(&self, _stream: bool) -> Option<Vec<String>> {
        None
    }
    fn extras(&self) -> Value {
        Value::Null
    }
    fn program_changed(&self, _v: &Value) {}
    fn facts(&self, _member: &str) {}
    fn controls(&self) {}
    fn claims(&self, _sid: &str, _member: &str, _settle_ms: i64, _active: bool) {}
    fn calls(&self, _member: &str) {}
    fn main_changed(&self) {}
    fn stop(&self) {}
    fn compact(&self) {}
    fn launched_at(&self, _pid: i64) -> Option<i64> {
        None
    }
    fn clear_children(&self, _pid: i64, _launch: i64, _old: &str, _sid: &str, _now: i64) {}
}
struct Absent;
impl Sources for Absent {}
pub fn recording(a: &AgentConf, name: &str) -> bool {
    !matches!(
        a.onsen_record
            .as_deref()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase()
            .as_str(),
        "0" | "off" | "false" | "no"
    ) && listed(a.onsen_agents.as_deref().or(Some("*")), name)
}
pub fn take_refusal(
    inbox: bool,
    roamer: bool,
    target: bool,
    lanes: bool,
    record: bool,
    observation: bool,
) -> Option<&'static str> {
    if inbox {
        Some("INBOX_ONLY")
    } else if roamer {
        Some("ROAMER_MODE")
    } else if !lanes && !target {
        Some("LANES_ON is off")
    } else if !record {
        Some("recording is off")
    } else if !observation {
        Some("ONSEN_OBSERVATION is off")
    } else {
        None
    }
}
fn member_state(v: &Value) -> &str {
    let state = s(&v["state"]);
    if state != "offline" && truth(&v["detail"]["walled"]) {
        "walled"
    } else if state != "offline" && truth(&v["detail"]["compacting"]) {
        "compacting"
    } else {
        state
    }
}
#[derive(Default)]
struct Compute {
    work: Work,
    history: Reader,
    since: Clocks,
    edge: Value,
}
struct Record {
    local: Value,
    view: Value,
    wire: Value,
    program: Value,
    inputs: Inputs,
}
impl Compute {
    fn feed(
        &mut self,
        scr: &Screen,
        m: &Member,
        st: &Status,
        on: bool,
        accept: &Accepts,
        now: i64,
    ) -> Record {
        let a = scr.conf.get().unwrap();
        let source: &dyn Sources = scr
            .sources
            .get()
            .map_or(&Absent as &dyn Sources, Arc::as_ref);
        let home = PathBuf::from(std::env::var("HOME").unwrap_or_default());
        let mut i = Inputs {
            generation: scr.generation.lock().unwrap().clone(),
            ..Inputs::default()
        };
        i.sid = s(&i.generation["session_id"]).to_owned();
        if let Some(ws) = &a.workspace {
            i.transcripts = home.join(".claude/projects").join(
                ws.to_string_lossy()
                    .chars()
                    .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
                    .collect::<String>(),
            );
            i.lanes = ws.join(".lanes")
        }
        if let Some(p) = &a.lanes_dir {
            i.lanes = p.clone()
        }
        i.quota = home.join(".claude/quota-live");
        let hooks = scr.hooks.lock().unwrap().clone();
        let list = hooks
            .task_list(&i.sid)
            .or_else(|| i.generation["task_list_id"].as_str())
            .map(str::to_owned);
        source.sample(&mut i, list.as_deref(), now);
        i.registration = scr.starts.lock().unwrap().registration(&i.sid).clone();
        let mut fallback = crate::connector::body(st);
        let state = if fallback["presence"] == "offline" {
            "offline"
        } else {
            match st.phase {
                "turn" => "busy",
                "unknown" => "starting",
                p => p,
            }
        };
        let mut program = json!({"state":state,"last_activity_at":fallback["last_activity_at"]});
        if let Some(name) = &st.tool {
            program["detail"]["tool"] = json!({"name":name,"since":iso(st.tool_since)})
        }
        if state == "walled" {
            program["detail"]["walled"] = json!({"until":null})
        }
        let (mut v, body) = source
            .record(st, &i, now, accept)
            .unwrap_or_else(|| (program.clone(), fallback.take()));
        let mut obs = Observation::new(body);
        obs.body["reported_at"] = json!(iso(now));
        let work = self.work.read(&i, now).clone();
        let setting = source.setting("ONSEN_WORK");
        if accept.allows(
            "work",
            setting.as_deref().or(a.onsen_work.as_deref()),
            &m.name,
        ) {
            obs.body["work"] = work.clone()
        } else {
            remove(&mut obs.body, &["work"])
        }
        if accept.has("capabilities") {
            obs.body["capabilities"] = json!(["peek"])
        }
        if truth(&i.wakes) {
            if let Some(main) = obs.body["sessions"]
                .as_array_mut()
                .and_then(|rows| rows.iter_mut().find(|r| r["kind"] == "main"))
            {
                main["handoff_wakes"] = i.wakes.clone()
            }
        }
        let history = self
            .history
            .read(i.transcript(&i.sid).as_deref(), &i.sid, &hooks);
        let verdict = self
            .since
            .verdict(&v, &obs.body, &i, &history, &self.work.dues, a, now);
        self.work.sessions(&i, &mut obs, &m.name, now);
        let setting = source.setting("ONSEN_VERDICT");
        if accept.allows(
            "verdict",
            setting.as_deref().or(a.onsen_verdict.as_deref()),
            &m.name,
        ) {
            v["verdict"] = verdict.clone();
            obs.body["verdict"] = verdict.clone()
        }
        let view = verdict::counts(&v, &obs.body, &i.children);
        if on {
            obs.body["connector"] = json!(m.connector);
            obs.body["held_item_ids"] = json!(source
                .renewable(st.stream)
                .unwrap_or_else(|| st.held.clone()))
        }
        let wire = accept.wire(&obs, !i.generation.is_null());
        let mut extra = json!({"mode":"lanes","registry":null,"turn_end_settling":0});
        merge(&mut extra, &source.extras());
        if listed(a.onsen_wake_log.as_deref(), &m.name) && extra.get("wake_log").is_none() {
            extra["wake_log"] = json!({"on":true,"recorded":0})
        }
        let local = json!({"view":v,"observation":obs.body,"work":work,"verdict":verdict,"children":i.children,"extra":extra});
        Record {
            local,
            view,
            wire,
            program,
            inputs: i,
        }
    }
    fn notify(&mut self, r: &Record, source: &dyn Sources) {
        source.program_changed(&r.program);
        let member = member_state(&r.view);
        let edge = json!([
            member,
            r.view["state"],
            r.view["detail"]["interrupted"] == true
        ]);
        source.facts(member);
        source.controls();
        source.claims(&r.inputs.sid, member, 3000, true);
        source.calls(member);
        if edge != self.edge {
            self.edge = edge;
            source.main_changed()
        }
    }
}
#[derive(Default)]
struct Put {
    latest: Option<(Value, Value, i64)>,
    sent_key: Option<Value>,
    sent_at: i64,
    busy: bool,
    beat: Option<i64>,
    due: bool,
    told: HashSet<String>,
    sent: u64,
    rejected: u64,
    last_ok: Option<String>,
    last_status: Option<u16>,
    error: Option<String>,
}
impl Put {
    fn off(&mut self) {
        self.latest = None;
        self.sent_key = None;
        self.beat = None;
        self.due = false
    }
    fn update(&mut self, v: &Value, now: i64, on: bool) {
        if !on {
            self.off();
            return;
        }
        let mut key = v.clone();
        remove(&mut key, &["reported_at"]);
        self.latest = Some((v.clone(), key, now));
    }
    fn flush(&mut self, now: i64) -> Option<Value> {
        if self.busy {
            return None;
        }
        let (v, key, t) = self.latest.as_ref()?;
        if self.sent_key.as_ref() == Some(key)
            && (!(self.due || now - self.sent_at >= 15000) || now - t > 15000)
        {
            return None;
        }
        self.busy = true;
        self.sent += 1;
        self.sent_key = Some(key.clone());
        self.sent_at = now;
        self.beat = Some(now + 15000);
        self.due = false;
        Some(v.clone())
    }
    fn health(&self, on: bool) -> Value {
        json!({"on":on,"sent":self.sent,"rejected":self.rejected,"last_ok_at":self.last_ok,"last_status":self.last_status,"last_error":self.error})
    }
    fn note(
        &mut self,
        body: Value,
        answer: Result<(u16, Value), String>,
        now: i64,
        on: bool,
        accept: &mut Accepts,
        name: &str,
    ) -> (bool, Value, Option<Value>) {
        self.busy = false;
        let (code, a) = match answer {
            Err(e) => {
                self.last_status = None;
                self.error = Some(e);
                return (false, Value::Null, None);
            }
            Ok(v) => v,
        };
        self.last_status = Some(code);
        if (200..300).contains(&code) {
            self.last_ok = Some(iso(now));
            self.error = None;
            if on {
                let changed = code == 200 && accept.replace(&a["accepts"]);
                let peek = or(&a["peek"], &a["data"]["peek"]);
                if let Some(sec) = or(&a["peek_again_s"], &a["data"]["peek_again_s"])
                    .as_f64()
                    .filter(|n| *n > 0. && *n < 15.)
                {
                    self.beat = Some(self.sent_at + (sec * 1000.).max(100.) as i64)
                }
                if changed {
                    self.latest = None
                }
                return (changed, peek.clone(), None);
            }
        } else {
            let err = &a["error"];
            let key = err["code"].as_str();
            let message = err["message"]
                .as_str()
                .map(String::from)
                .unwrap_or_else(|| format!("HTTP {code}"));
            self.error = Some(match key {
                Some(k) if !k.is_empty() => format!("{k}: {message}"),
                _ => message.clone(),
            });
            if code == 400 {
                self.rejected += 1;
                if self.told.len() < 100
                    && self.told.insert(format!("{}|{message}", key.unwrap_or("")))
                {
                    return (
                        false,
                        Value::Null,
                        Some(
                            json!({"ts":iso(now),"agent":name,"kind":"observation_rejected","kinds":["observation_rejected"],"status":400,"code":key,"message":message,"observation":body}),
                        ),
                    );
                }
            }
        }
        (false, Value::Null, None)
    }
}
enum Done {
    Remote(Value),
    Response(Value, Result<(u16, Value), String>),
}
async fn sleep(until: Option<i64>) {
    match until {
        None => std::future::pending::<()>().await,
        Some(t) => tokio::time::sleep(Duration::from_millis((t - now_ms()).max(0) as u64)).await,
    }
}
fn send(m: Arc<Member>, taking: Arc<AtomicBool>, out: mpsc::UnboundedSender<Done>, body: Value) {
    tokio::spawn(async move {
        let path = format!("/v1/members/{}/observation", encode(&m.name));
        let key = hex(16);
        let response = tokio::time::timeout(
            Duration::from_secs(6),
            m.request(
                reqwest::Method::PUT,
                &path,
                Some(&body),
                Some(&key),
                Duration::from_secs(5),
            ),
        )
        .await;
        let result = match response {
            Ok(Ok((409, v))) if code_of(&v) == "not_current_connector" => {
                taking.store(false, Ordering::Relaxed);
                m.scr2_batch.on.store(false, Ordering::Relaxed);
                Ok((409, v))
            }
            Ok(Ok(v)) => Ok(v),
            Ok(Err(Fail::NoCredential)) => Err("no mesh credential".into()),
            Ok(Err(e)) => Err(if e.to_string().contains("timed out") {
                "timeout".into()
            } else {
                e.to_string()
            }),
            Err(_) => Err("timeout".into()),
        };
        let _ = out.send(Done::Response(body, result));
    });
}
pub async fn run(m: Arc<Member>, agent: Handle, taking: Arc<AtomicBool>) {
    let scr = &agent.screen;
    let conf = scr.conf.get().unwrap();
    if !recording(conf, &m.name) {
        return;
    }
    // A configured member in this take-only node already selected take and
    // observation. Explicit switches retain the legacy startup check.
    let enabled = listed(conf.onsen_observation.as_deref().or(Some("*")), &m.name);
    let ready = || enabled && taking.load(Ordering::Relaxed);
    let mut facts = status::Facts::new(conf, &m.name, scr.db.load("since").await);
    let mut put = Put::default();
    let mut compute = Compute::default();
    let mut accept = Accepts::default();
    let mut record: Option<Record> = None;
    let peek = Arc::new(peek::Peek::default());
    let (out, mut rx) = mpsc::unbounded_channel();
    let mut watched = agent.status.clone();
    let mut interval = tokio::time::interval_at(
        tokio::time::Instant::now() + Duration::from_secs(2),
        Duration::from_secs(2),
    );
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut first = Some(now_ms() + 1000);
    let mut kick = None;
    let mut fresh = now_ms();
    while !scr.stopped.load(Ordering::Relaxed) {
        let mut feed = false;
        let mut fact = None;
        tokio::select! {
        _=scr.kick.notified()=>{kick.get_or_insert(now_ms()+25);},
        change=watched.changed()=>{if change.is_err(){break}kick.get_or_insert(now_ms()+25);},
        _=sleep(first)=>{first=None;kick.get_or_insert(now_ms()+25);},
        _=sleep(kick)=>{kick=None;feed=true},
        _=interval.tick()=>{feed=true},
        _=sleep(facts.next())=>{fact=facts.tick(now_ms())},
        _=sleep(put.beat)=>{put.beat=None;put.due=true;feed=true},
        Some(done)=rx.recv()=>match done{
        Done::Remote(v)=>facts.remote(&v),
        Done::Response(v,result)=>{
        let (changed,requests,log)=put.note(v,result,now_ms(),ready(),&mut accept,&m.name);
        feed=changed;
        if let Some(r)=&record{
        if !arr(&requests).is_empty(){let(p,m,i)=(peek.clone(),m.clone(),r.inputs.clone());tokio::spawn(async move{p.answer(&m,&i,&requests,now_ms()).await});}
        if let Some(line)=log.filter(|_|!r.inputs.lanes.as_os_str().is_empty()){
        let dir=r.inputs.lanes.join("run");
        tokio::spawn(async move{let logs=tokio::fs::read_to_string(dir.join("log-dir")).await.ok().and_then(|t|nonempty(t.trim().into())).map(PathBuf::from).unwrap_or(dir);append_log(&logs.join("screen-exceptions.jsonl"),&format!("{line}\n")).await;});
        }
        }
        }
        }
        }
        if scr.stopped.load(Ordering::Relaxed) {
            break;
        }
        if !ready() {
            put.off()
        }
        if feed && agent.alive(Duration::from_secs(1)).await {
            fresh = now_ms();
            let st = watched.borrow_and_update().clone();
            let on = ready();
            let (s, member, a) = (scr.clone(), m.clone(), accept);
            let result = tokio::task::spawn_blocking(move || {
                let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    compute.feed(&s, &member, &st, on, &a, fresh)
                }));
                (compute, a, r)
            })
            .await;
            let Ok((next, features, r)) = result else {
                break;
            };
            compute = next;
            accept = features;
            if let Ok(r) = r {
                fact = facts.update(&r.view, now_ms());
                put.update(&r.wire, now_ms(), ready() && on);
                if let Some(src) = scr.sources.get() {
                    compute.notify(&r, src.as_ref())
                }
                record = Some(r)
            } else {
                tracing::warn!("{}: status sample failed", m.name)
            }
        }
        if let Some(v) = fact {
            status::append(&m, v, conf.onsen_status_fast.as_deref() != Some("0")).await
        }
        if facts.ask {
            facts.ask = false;
            let m = m.clone();
            let tx = out.clone();
            tokio::spawn(async move {
                let _ = tx.send(Done::Remote(status::remote(&m).await));
            });
        }
        if let Some(v) = facts.save.take() {
            scr.db.save("since", &v).await
        }
        if ready() && now_ms() - fresh <= 16000 {
            if let Some(body) = put.flush(now_ms()) {
                send(m.clone(), taking.clone(), out.clone(), body)
            }
        }
        if let Some(r) = &record {
            let mut health = facts.sent.clone();
            merge(&mut health, &r.local["extra"]);
            health["observation"] = r.wire.clone();
            health["put"] = put.health(ready());
            let mut latest = r.local.clone();
            latest["status"] = health;
            *scr.latest.lock().unwrap() = latest;
        }
    }
    if let Some(source) = scr.sources.get() {
        source.stop()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn revocation_discards_queued_and_400_once() {
        let mut put = Put::default();
        let mut a = Accepts::default();
        a.replace(&json!(["work.context"]));
        let mut v = json!({"reported_at":iso(1),"sessions":[{"work":{"model":"m"}}]});
        put.update(&v, 1, true);
        let sent = put.flush(1).unwrap();
        put.update(&json!({"new":"queued"}), 2, true);
        assert!(put.flush(2).is_none());
        assert!(
            put.note(
                sent,
                Ok((200, json!({"accepts":[],"peek_again_s":0.01}))),
                3,
                true,
                &mut a,
                "x"
            )
            .0
        );
        assert_eq!(put.beat, Some(101));
        assert!(put.flush(3).is_none());
        v = a.wire(&Observation::new(v), true);
        put.update(&v, 4, true);
        let body = put.flush(4).unwrap();
        assert!(body["sessions"][0].get("work").is_none());
        let e = json!({"error":{"code":"invalid_request","message":"bad"}});
        assert!(put
            .note(body, Ok((400, e.clone())), 5, true, &mut a, "x")
            .2
            .is_some());
        v["reported_at"] = json!(iso(100));
        put.update(&v, 100, true);
        assert!(put.flush(100).is_none());
        v["new"] = json!(true);
        put.update(&v, 101, true);
        let body = put.flush(101).unwrap();
        assert!(put
            .note(body, Ok((400, e)), 102, true, &mut a, "x")
            .2
            .is_none());
        assert_eq!(put.rejected, 2);
        put.update(&v, 20000, false);
        assert!(put.flush(20000).is_none())
    }
    #[tokio::test]
    async fn conflicting_connector_unconfirms() {
        let mut f = fake::Server::start().await;
        let (tx, mut rx) = mpsc::unbounded_channel();
        let taking = Arc::new(AtomicBool::new(true));
        send(
            f.member.clone(),
            taking.clone(),
            tx,
            json!({"connector":"mock"}),
        );
        let (path, _, reply) = f.hit().await;
        assert_eq!(path, "/v1/members/alice/observation");
        reply
            .send((409, json!({"error":{"code":"not_current_connector"}})))
            .unwrap();
        rx.recv().await.unwrap();
        assert!(!taking.load(Ordering::Relaxed))
    }
    struct Compact;
    impl Sources for Compact {
        fn record(&self, _: &Status, _: &Inputs, _: i64, _: &Accepts) -> Option<(Value, Value)> {
            Some((
                json!({"state":"busy","detail":{"compacting":true}}),
                json!({"presence":"online","lifecycle":"ready","queue":{"pending":0,"unread_by_member":null},"sessions":[{"id":"main","kind":"main","activity":"running","doing":{"kind":"compacting"},"blockers":[]}]}),
            ))
        }
    }
    #[tokio::test]
    async fn same_feed_keeps_rich_local_compact_and_legacy_wire() {
        let f = fake::Server::start().await;
        let scr = Screen::new("alice", f.member.store.clone());
        scr.configure(&toml::from_str("name='alice'").unwrap(), None)
            .await;
        let _ = scr.sources.set(Arc::new(Compact));
        let mut compute = Compute::default();
        let r = compute.feed(
            &scr,
            &f.member,
            &Status::default(),
            true,
            &Accepts::default(),
            100,
        );
        assert_eq!(member_state(&r.view), "compacting");
        assert_eq!(r.wire["sessions"][0]["doing"]["kind"], "compacting");
        assert!(r.wire["sessions"][0].get("work").is_none());
        assert!(r.local["observation"]["sessions"][0]["work"].is_object());
        let mut put = Put::default();
        for t in [1, 2000, 4000] {
            let mut v = r.wire.clone();
            v["reported_at"] = json!(iso(t));
            put.update(&v, t, true);
            assert_eq!(put.flush(t).is_some(), t == 1);
            put.busy = false
        }
    }
}
