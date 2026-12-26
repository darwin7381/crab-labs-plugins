use super::*;
use std::{
    io::{Read, Write},
    os::unix::{
        fs::{DirBuilderExt, OpenOptionsExt},
        process::ExitStatusExt,
    },
    process::Stdio,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, BufReader},
    process::{Child, Command},
};

fn token() -> std::io::Result<String> {
    let mut bytes = [0; 24];
    fs::File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    let mut out = String::new();
    for b in bytes.chunks_exact(3) {
        let x = u32::from_be_bytes([0, b[0], b[1], b[2]]);
        for n in [18, 12, 6, 0] {
            out.push(
                b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
                    [((x >> n) & 63) as usize] as char,
            )
        }
    }
    Ok(out)
}
fn mcp_config(path: &Path, bearer: &str, port: u16) -> Res<()> {
    let tmp = path.with_extension(format!("{}.tmp", crate::onsen::uuid()));
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path.parent().unwrap())?;
    let mut f = fs::OpenOptions::new()
        .mode(0o600)
        .create_new(true)
        .write(true)
        .open(&tmp)?;
    let body = json!({"mcpServers":{"lane":{"type":"http","url":format!("http://127.0.0.1:{port}/lane-mcp"),"headers":{"Authorization":format!("Bearer {bearer}")}}}});
    let result = f
        .write_all(body.to_string().as_bytes())
        .and_then(|_| fs::rename(&tmp, path));
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    Ok(result?)
}
fn run_token(lane: &V, e: &V, run: &str) -> V {
    let kind = s(&lane["kind"]);
    let trigger = e["trigger"]
        .as_str()
        .unwrap_or(if kind == "reflex" { "other" } else { kind });
    let mut tok = json!({"runId":run,"lane":lane["id"],"evId":e["id"],"closers":[],"critical":yes(&lane["critical"]),"trigger":trigger,"cls":e["cls"].as_str().unwrap_or(trigger),"followup":yes(&e["followup"])});
    if !e["followup"].is_null() {
        tok["followupId"] = e["followup"].clone()
    }
    if !e["fanout"].is_null() {
        tok[if kind == "synthesis" {
            "synthesis"
        } else {
            "fanout"
        }] = e["fanout"].clone()
    }
    if yes(&e["decided"]) {
        tok["decision"] = e["decided"].clone()
    }
    tok
}
fn argv(plan: &V, settings: &str, mcp: &Path, reconnect: bool) -> Vec<String> {
    let prefix = if reconnect {
        "上一趟車道工具未連線。請接續未完成的工作，已做過的操作不要重複。\n"
    } else {
        ""
    };
    let mut a = vec![
        "-p".into(),
        format!("{prefix}{}", s(&plan["prompt"])),
        "--model".into(),
        string(&plan["model"]),
    ];
    a.extend(list(&plan["session"]).iter().map(string));
    a.extend(
        [
            "--strict-mcp-config",
            "--mcp-config",
            &mcp.to_string_lossy(),
            "--append-system-prompt-file",
            s(&plan["system"]),
            "--settings",
            settings,
            "--setting-sources",
            "project,local",
            "--output-format",
            "stream-json",
            "--verbose",
            "--dangerously-skip-permissions",
            "--disable-slash-commands",
            "--tools",
            s(&plan["tools"]),
        ]
        .map(String::from),
    );
    for (k, flag) in [("turns", "--max-turns"), ("usd", "--max-budget-usd")] {
        if yes(&plan[k]) {
            a.extend([flag.into(), string(&plan[k])])
        }
    }
    a.extend(list(&plan["agents"]).iter().map(string));
    a.extend(["--disallowedTools", "AskUserQuestion", "ExitPlanMode"].map(String::from));
    a.extend(list(&plan["deny"]).iter().map(string));
    a
}
impl Lanes {
    /// Called by the queue owner after A23, off the main actor.
    pub fn start_run(&self, event: &str, acquired: bool) -> Res<Option<String>> {
        let mut b = self.lock();
        let i = b.q(event).ok_or("no queue item")?;
        let it = b.queue[i].clone();
        let id = s(&it["lane"]);
        let mut lane = b.state["lanes"][id].clone();
        if b.stopping
            || b.runs.contains_key(id)
            || it["state"] != "queued"
            || lane.is_null()
            || lane["status"] == "closed"
        {
            return Ok(None);
        }
        let port = b.conf.tg_port.ok_or("no lane port")?;
        let workspace = b.conf.workspace.clone().ok_or("no workspace")?;
        let settings = b.io.local(
            "launchSettings",
            json!({"role":"lane","file":b.dir.join("lane-settings.json")}),
        );
        let Some(settings) = settings.as_str().filter(|p| !p.is_empty()) else {
            if acquired {
                b.report(&refs(&it), "not_taken", json!({}))
            }
            tracing::error!("lanes: cannot prepare settings for {id}");
            let delay = b.conf.lanes_retry_backoff_ms.unwrap_or(5000);
            b.queue[i]["not_before"] = json!(now_ms().saturating_add_unsigned(delay));
            let owner = self.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(delay.saturating_add(20))).await;
                let b = owner.lock();
                if !b.stopping {
                    b.emit("pump", V::Null)
                }
            });
            return Ok(None);
        };
        if yes(&it["keeperProbe"]) {
            lane["keeper_clear_used"] = it["keeperProbe"].clone()
        }
        let run = format!("{id}.r{}", num(&lane["runs"]) + 1);
        let bearer = token()?;
        let tok = run_token(&lane, &it["ev"], &run);
        let mcp = b.dir.join("run").join(format!("{}.mcp.json", safe(&run)));
        mcp_config(&mcp, &bearer, port)?;
        b.emit("ensureMemoryIndex", V::Null);
        // A14–21 supply the session, changed card, model, boundary, chat, prompt and selected environment.
        let plan = b.io.local("prepareRun", json!({"lane":lane,"item":it}));
        if plan["model"].is_null() || !plan["env"].is_object() {
            let _ = fs::remove_file(mcp);
            return Err("lane launch inputs unavailable".into());
        }
        merge(&mut lane, plan["lane"].clone());
        if yes(&plan["boundary"]) {
            for k in ["hash", "lines", "source"] {
                b.state["boundary"][k] = plan["boundary"][k].clone()
            }
        }
        let args = argv(&plan, settings, &mcp, yes(&it["reconnect"]));
        let attempt = num(&it["attempts"]) + 1;
        merge(
            &mut b.queue[i],
            json!({"state":"leased","attempts":attempt,"run":run}),
        );
        remove(&mut b.queue[i], "not_before");
        b.rec(i, "leased", json!({"run":run}));
        let child = Command::new(
            b.conf
                .lanes_claude_bin
                .as_deref()
                .unwrap_or(Path::new("claude")),
        )
        .args(args)
        .current_dir(workspace)
        .env_clear()
        .envs(
            plan["env"]
                .as_object()
                .unwrap()
                .iter()
                .map(|(k, v)| (k, string(v))),
        )
        .env("LANE_RUN_TOKEN", &bearer)
        .env("LANES_HTTP_PORT", port.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn();
        let pid = child.as_ref().ok().and_then(Child::id);
        let session = list(&plan["session"]);
        let sid = if session.iter().any(|v| v == "--fork-session") {
            ""
        } else if let Some(j) = session.iter().position(|v| v == "--resume") {
            session.get(j + 1).map(s).unwrap_or("")
        } else {
            s(&lane["session_id"])
        };
        let lock = b.dir.join("run/sid").join(format!("{}.pid", safe(sid)));
        if let Some(p) = pid.filter(|_| !sid.is_empty()) {
            let _ = fs::create_dir_all(lock.parent().unwrap());
            let _ = fs::write(&lock, p.to_string());
        }
        b.queue[i]["pid"] = json!(pid);
        let started = now_ms();
        let (kill, rx) = mpsc::unbounded_channel();
        let data = stream::Stream::new(&lane, &plan, started);
        b.order.push(id.to_owned());
        b.runs.insert(
            id.into(),
            Live {
                bearer,
                tok,
                started,
                data,
                kill,
                killed: false,
                exited: false,
            },
        );
        let used =
            b.io.local("threadFresh", lane["thread"].clone())
                .as_u64()
                .unwrap_or(0);
        b.rec(i,"running",json!({"run":run,"pid":pid,"budget":{"thread":lane["thread"],"used":used,"limit":b.conf.lanes_thread_budget.unwrap_or(1000000)}}));
        for e in events(&it) {
            b.bind(e, id, &run, true)
        }
        if pid.is_some() {
            for e in std::iter::once(&it["ev"]).chain(list(&it["extra"])) {
                b.delivered(id, e, V::Null)
            }
        }
        lane["status"] = "running".into();
        lane["last"] = iso(started).into();
        b.state["lanes"][id] = lane.clone();
        b.save();
        let mut row = json!({"lane":id,"run":run,"event":event,"session_id":lane["session_id"],"transcript":lane["transcript"],"resume":plan["resume"],"attempt":attempt,"model":plan["model"]});
        if let Some(p) = pid {
            row["pid"] = p.into()
        }
        let logos = row.clone();
        merge(
            &mut row,
            json!({"kind":"spawn","fork_from":if lane["kind"]=="fork"&&num(&lane["runs"])==0{lane["fork_from"].clone()}else{V::Null},"model_from":plan["source"]}),
        );
        if yes(&plan["cardUpdate"]) {
            row["card_update"] = lane["card_hash"].clone()
        }
        if yes(&plan["chat"]) {
            let chat = &plan["chat"];
            row["main_chat"] = chat["from"].clone();
            row["main_chat_n"] = chat["n"].clone();
            if yes(&chat["known"]) {
                row["main_chat_known"] = chat["known"].clone()
            }
        }
        b.emit("lanes.jsonl", row);
        b.emit("lane.spawn", logos);
        tracing::info!(
            "lanes: spawn {run} pid={} {} session={} event={event} model={} ({})",
            pid.map_or("undefined".into(), |p| p.to_string()),
            if yes(&plan["resume"]) {
                "resume"
            } else {
                "new"
            },
            s(&lane["session_id"]),
            s(&plan["model"]),
            s(&plan["source"])
        );
        let ms = b.conf.lanes_max_run_ms.unwrap_or(900000);
        tokio::spawn(supervise(
            self.clone(),
            id.to_owned(),
            run.clone(),
            child.ok(),
            rx,
            ms,
        ));
        Ok(Some(run))
    }
}
async fn supervise(
    owner: Lanes,
    id: String,
    run: String,
    child: Option<Child>,
    mut rx: mpsc::UnboundedReceiver<i32>,
    ms: u64,
) {
    let mut status = None;
    if let Some(mut c) = child {
        let mut out = BufReader::new(c.stdout.take().unwrap());
        let mut err = c.stderr.take().unwrap();
        let mut buf = Vec::new();
        let mut bytes = [0; 8192];
        let (mut stdout, mut stderr, mut timer) = (true, true, true);
        let timeout = tokio::time::sleep(Duration::from_millis(ms));
        tokio::pin!(timeout);
        while stdout || stderr || status.is_none() {
            tokio::select! {
                r=out.read_until(b'\n',&mut buf),if stdout=>{
                    if !matches!(r,Ok(n) if n>0){stdout=false}
                    else if buf.ends_with(b"\n"){if let Ok(j)=serde_json::from_slice(&buf){owner.lock().consume(&id,&run,j,now_ms());}}
                    buf.clear();
                }
                r=err.read(&mut bytes),if stderr=>{
                    if let Ok(n @ 1..)=r{owner.lock().stderr(&id,&run,&bytes[..n]);}else{stderr=false}
                }
                _=&mut timeout,if timer&&status.is_none()=>{
                    timer=false;
                    if let Some(l)=owner.lock().runs.get_mut(&id).filter(|l|l.tok["runId"]==run){l.data.timed_out=true;l.killed=true;}
                    let _=c.start_kill();
                }
                sig=rx.recv(),if status.is_none()=>{
                    if let (Some(sig),Some(pid))=(sig,c.id()){unsafe{libc::kill(pid as i32,sig);}}else{let _=c.start_kill();}
                }
                r=c.wait(),if status.is_none()=>{
                    status=Some(r.ok());
                    if let Some(l)=owner.lock().runs.get_mut(&id).filter(|l|l.tok["runId"]==run){l.exited=true;}
                }
            }
        }
    }
    let status = status.flatten();
    let signal = status.and_then(|v| v.signal()).map(|n| match n {
        9 => "SIGKILL".into(),
        15 => "SIGTERM".into(),
        2 => "SIGINT".into(),
        _ => format!("SIG{n}"),
    });
    let mut b = owner.lock();
    if b.run_of_lane(&id) != Some(run.as_str()) {
        return;
    }
    let code = status.and_then(|v| v.code());
    b.finish_stream(&id, code, signal.as_deref());
    b.emit(
        "childExit",
        json!({"lane":id,"run":run,"code":code,"signal":signal,"spawnError":status.is_none()}),
    );
}
