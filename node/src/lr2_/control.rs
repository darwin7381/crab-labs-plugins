use super::*;

fn until_line(h: &V) -> String {
    if yes(&h["until"]) {
        format!("到 {}", stamp(&iso(n(&h["until"]))))
    } else {
        "直到解除".into()
    }
}
fn author(joey: bool) -> &'static str {
    if joey {
        "Joey 用 /lanes close"
    } else {
        "主線用 lane_close"
    }
}
fn titled(l: &V) -> String {
    let title = if yes(&l["title"]) {
        format!("，「{}」", s(&l["title"]))
    } else {
        String::new()
    };
    format!("{}（{}{title}）", label(l), s(&l["id"]))
}
fn nonempty<'a>(v: &'a str, other: &'a str) -> &'a str {
    if v.is_empty() {
        other
    } else {
        v
    }
}
fn joined(lines: &V, sep: &str) -> String {
    arr(lines).iter().map(s).collect::<Vec<_>>().join(sep)
}

impl<P: Ports> Router<P> {
    fn registered(&self, peer: &str) -> bool {
        arr(&self.q("registryNames", V::Null))
            .iter()
            .any(|x| s(x).to_lowercase() == peer)
    }
    fn end_hold(&mut self, peer: &str, how: &str) -> V {
        let h = self.state["holds"][peer].clone();
        if h.is_null() {
            return h;
        }
        remove(&mut self.state["holds"], peer);
        self.save();
        self.gate_open();
        let mut part = String::new();
        if yes(&h["first"]) {
            self.note(s(&h["first"]),json!({"hold":{"peer":peer,"count":h["count"],"reason":h["reason"],"ended":how,"last":h["last"]}}));
            part = format!(
                "（第一則 {}、最後一則 {}）",
                s(&h["first"]),
                or(&h["last"], "undefined")
            );
        }
        let samples = joined(&h["samples"], " ｜ ");
        self.ledger(json!({"lane":"router","kind":"fyi","text":format!("peer_hold {peer} 結束（{how}）：暫停期間擋下 {} 則{part}；樣本：{}。原因：{}",h["count"],nonempty(&samples,"（沒有）"),s(&h["reason"])),
            "refs":{"peer_hold":peer,"ended":how,"count":h["count"],"first":h["first"],"last":h["last"],"samples":h["samples"],"by":h["by"]}}));
        self.log(
            "lane.peer_hold_end",
            json!({"peer":peer,"how":how,"count":h["count"]}),
        );
        h
    }
    fn start_hold(&mut self, peer: &str, mins: Option<f64>, reason: &str, by: &str) {
        let until = mins.map(|x| self.now.saturating_add((60000. * x) as i64));
        let h = json!({"peer":peer,"since":iso(self.now),"until":until,"reason":reason,"by":by,"count":0,"samples":[]});
        self.state["holds"][peer] = h.clone();
        self.save();
        self.ledger(json!({"lane":if by=="main"{"main"}else{"router"},"kind":"action","text":format!("{}暫停 {peer} 的所有事件（只進帳本，不開車道、不回覆）：{reason}（{}）",if by=="main"{"主線"}else{"Joey"},until_line(&h)),
          "refs":{"peer_hold":peer,"by":by,"until":until.map(iso),"reason":reason}}));
        self.log(
            "lane.peer_hold",
            json!({"peer":peer,"by":by,"until":until.map(iso),"reason":reason}),
        )
    }
    pub fn hold_lines(&self) -> Vec<String> {
        keys(&self.state["holds"])
            .into_iter()
            .map(|peer| {
                let h = &self.state["holds"][&peer];
                format!(
                    "• {peer}：{}（{} 起，{}；{}；已擋下 {} 則）",
                    s(&h["reason"]),
                    stamp(s(&h["since"])),
                    if h["by"] == "main" { "主線" } else { "Joey" },
                    until_line(h),
                    h["count"]
                )
            })
            .collect()
    }
    pub(super) fn is_peer(&self, ev: &V) -> bool {
        let from = s(&ev["from"]);
        if ev["source"] != "mesh"
            || yes(&ev["synthetic"])
            || yes(&ev["fanout"])
            || from.is_empty()
            || matches!(from, "scheduler" | "alert-dispatcher" | "main")
        {
            return false;
        }
        self.registered(&from.to_lowercase())
    }
    pub(super) fn peer_gate(&mut self, ev: &V) -> V {
        if !self.is_peer(ev) {
            return V::Null;
        }
        let peer = s(&ev["from"]).to_lowercase();
        let h = self.state["holds"][&peer].clone();
        if h.is_null() {
            return V::Null;
        }
        if !h["until"].is_null() {
            if n(&h["until"]) <= self.now {
                self.end_hold(&peer, "時間到");
                return V::Null;
            }
            self.send("dueAt", h["until"].clone());
        }
        json!({"rule":"peer-hold","note":format!("{peer} is on hold: leaving its Item waiting"),"episode":h["since"]})
    }
    pub fn peer_hold(&mut self, a: &V) -> String {
        let peer = strval(&a["peer"]).trim().to_lowercase();
        let reason = flat(&strval(&a["reason"]));
        let reason = cut(&reason, 300);
        if peer.is_empty() {
            return "peer_hold refused: peer is required (the name of the agent).".into();
        }
        if reason.is_empty() {
            return "peer_hold refused: reason is required (one line: why).".into();
        }
        let value = &a["minutes"];
        if value.as_f64() == Some(0.) || value == "0" {
            let h = self.end_hold(&peer, &format!("主線解除：{reason}"));
            return if h.is_null() {
                format!("{peer} was not on hold.")
            } else {
                format!("hold on {peer} lifted; it held {} event(s).", h["count"])
            };
        }
        let forever = a["until_lifted"] == true || value == "until_lifted";
        let mins = num(value).filter(|x| *x > 0.);
        if !forever && mins.is_none() {
            return "peer_hold refused: minutes must be a number above 0, or until_lifted (true) to hold until it is lifted (minutes 0 lifts).".into();
        }
        if !self.registered(&peer) {
            return format!("peer_hold refused: {peer} is not a known agent.");
        }
        self.start_hold(&peer, if forever { None } else { mins }, reason, "main");
        let duration = if forever {
            format!("until lifted (peer_hold with minutes 0, or Joey: /lanes release {peer})")
        } else {
            format!("for {} minute(s)", mins.unwrap())
        };
        format!("{peer} is on hold {duration}: all its events go to the ledger only; no lane, no reply. It shows in the digest.")
    }
    fn hold_command(&mut self, release: bool, args: &[&str], who: &str) -> String {
        let peer = args.get(1).unwrap_or(&"").to_lowercase();
        if peer.is_empty() {
            return "用法：/lanes hold <同事> [分鐘]（暫停它的所有事件：只進帳本，不開車道、不回覆）、/lanes release <同事>。".into();
        }
        if release {
            let h = self.end_hold(&peer, &format!("Joey 解除（{who}）"));
            self.log(
                "lane.command",
                json!({"cmd":"release","by":who,"peer":peer,"held":h["count"]}),
            );
            return if h.is_null() {
                format!("{peer} 沒有被暫停。")
            } else {
                format!(
                    "已解除 {peer} 的暫停；暫停期間擋下 {} 則，摘要在帳本。",
                    h["count"]
                )
            };
        }
        if !self.registered(&peer) {
            return format!("不認得這個同事：{peer}。");
        }
        let mins = args.get(2).and_then(|m| num(&json!(m))).filter(|x| *x > 0.);
        if args.len() > 2 && mins.is_none() {
            return "分鐘要是大於 0 的數字；不寫就是直到 /lanes release。".into();
        }
        self.start_hold(
            &peer,
            mins,
            &format!("Joey 用 /lanes hold 暫停（{who}）"),
            "joey",
        );
        self.log(
            "lane.command",
            json!({"cmd":"hold","by":who,"peer":peer,"minutes":mins}),
        );
        let time = mins
            .map(|m| format!("，{m} 分鐘後自動解除"))
            .unwrap_or_else(|| format!("，直到你用 /lanes release {peer}"));
        format!(
            "已暫停 {peer}：它的所有事件只進帳本，不開車道、不回覆{time}。主線下一次摘要會看到。"
        )
    }
    pub fn notify_profile(&self) -> &'static str {
        if or(
            &self.state["notify_profile"],
            self.conf
                .lanes_notify_profile
                .as_deref()
                .unwrap_or("default")
                .trim(),
        ) == "default"
        {
            "default"
        } else {
            "tiered"
        }
    }
    pub fn lanes_list(&self, filter: Option<&str>) -> String {
        let filter = filter.unwrap_or("live");
        if !matches!(filter, "live" | "closed" | "all") {
            return "lanes_list: state must be live, closed, or all.".into();
        }
        let mut rows = vec![];
        let mut listed = HashSet::new();
        for id in &self.rt.lane_order {
            let l = &self.state["lanes"][id];
            let tid = s(&l["thread"]);
            let t = &self.state["threads"][tid];
            listed.insert(tid);
            let closed = l["status"] == "closed"
                || yes(&l["topic_done"])
                || yes(&t["stopped"])
                || t["state"] == "closed";
            if filter != "all" && closed != (filter == "closed") {
                continue;
            }
            let status = if closed { "closed" } else { s(&l["status"]) };
            let mut line = format!(
                "{id} {} {status} thread={tid} runs={} in={}",
                s(&l["kind"]),
                l["runs"],
                l["tokens_in"]
            );
            if yes(&l["topic"]) {
                line += &format!(" topic={}", strval(&l["topic"]))
            }
            if closed {
                let at = l["closed_at"]
                    .as_str()
                    .or_else(|| l["rotated"]["at"].as_str())
                    .map(str::to_owned)
                    .or_else(|| self.q("closedAt", json!(id)).as_str().map(str::to_owned))
                    .unwrap_or_else(|| or(&t["stopped_at"], "unknown").into());
                line += &format!(" closed_at={at}")
            }
            rows.push(format!("{line} anchor={}", or(&l["anchor"], "-")))
        }
        if filter != "live" {
            for id in keys(&self.state["threads"]) {
                let t = &self.state["threads"][&id];
                if !listed.contains(id.as_str()) && (yes(&t["stopped"]) || t["state"] == "closed") {
                    rows.push(format!(
                        "{} closed thread={id} closed_at={} anchor=-",
                        or(&t["lane"], "-"),
                        or(&t["stopped_at"], "unknown")
                    ))
                }
            }
        }
        if rows.is_empty() {
            "(no lanes)".into()
        } else {
            rows.join("\n")
        }
    }
    fn find_lane(&self, arg: &str) -> V {
        let a = arg.trim().to_lowercase();
        let all = || self.rt.lane_order.iter().map(|id| &self.state["lanes"][id]);
        for kind in ["reflex", "worker", "fork"] {
            for name in [kind, kind_name(kind)] {
                let Some(tail) = a.strip_prefix(name) else {
                    continue;
                };
                let nstr = tail.trim_start();
                let digits = nstr.strip_prefix('#').unwrap_or(nstr).trim_start();
                if pattern::matches(r"^[0-9]+$", digits) {
                    return all()
                        .find(|l| {
                            l["kind"] == kind && digits.parse::<i64>().ok() == Some(n(&l["n"]))
                        })
                        .cloned()
                        .unwrap_or_default();
                }
            }
        }
        if pattern::matches(r"^wo-?[0-9]+$", &a) {
            let key = format!("WO-{}", a[2..].trim_start_matches('-'));
            let owner = self.lane(s(&self.state["tickets"][&key]));
            if !owner.is_null() {
                return owner;
            }
            return all()
                .filter(|l| s(&l["title"]).to_lowercase().contains(&key.to_lowercase()))
                .max_by_key(|l| s(&l["created"]))
                .cloned()
                .unwrap_or_default();
        }
        all()
            .find(|l| s(&l["id"]).to_lowercase() == a)
            .cloned()
            .unwrap_or_default()
    }
    fn lane_row(&self, l: &V) -> String {
        let id = s(&l["id"]);
        let o = self.q("opener", json!(id));
        let who = if o.is_null() {
            "?".into()
        } else {
            match s(&o["rule"]) {
                "open_worker" => "主線開的".into(),
                "fork" => "主線分身".into(),
                rule => format!("分流器（{}・{rule}）", s(&o["sender"])),
            }
        };
        let what = if yes(&l["title"]) {
            format!("「{}」", cut(s(&l["title"]), 40))
        } else {
            format!("thread {}", s(&l["thread"]))
        };
        let busy = if self.running.contains_key(id) {
            "執行中"
        } else if l["status"] == "idle" {
            "閒置"
        } else {
            s(&l["status"])
        };
        format!(
            "{}（{}，{id}）{what}｜{who}｜{busy}｜{} 趟｜{}k token｜最後 {}",
            label(l),
            s(&l["kind"]),
            l["runs"],
            (n(&l["tokens_in"]) as f64 / 1000.).round(),
            stamp(s(&l["last"]))
        )
    }
    fn switch(&mut self, sub: &str, who: &str) -> String {
        let off = sub == "off";
        if off {
            if !yes(&self.state["master_off"]) {
                self.state["master_off"] = json!({"since":iso(self.now),"by":who})
            }
        } else {
            remove(&mut self.state, "master_off");
            self.gate_open()
        }
        self.save();
        let count = self.running.len();
        let active = if count == 0 {
            String::new()
        } else {
            format!("；正在執行的 {count} 條會做完手上那一件並回報")
        };
        let did = if off {
            let extra = if count == 0 {
                String::new()
            } else {
                format!("（正在執行的 {count} 條做完手上那一件）")
            };
            format!("Joey 關掉車道總開關：之後所有訊息都直接進主線{extra}")
        } else {
            "Joey 打開車道總開關：分流規則恢復".into()
        };
        self.store_obs(&format!("lanes-{sub}-{}",self.now),vec![],json!({"class":"joey","outcome":"normal","owner":"router","from":who,"text":format!("/lanes {sub}"),"did":did}));
        self.ledger(json!({"lane":"router","kind":"action","text":if off{format!("Joey 關掉車道總開關：之後所有訊息都直接進主線，不再開車道{active}。")}else{"Joey 打開車道總開關：分流規則恢復。".into()}}));
        self.route_row(json!({"event":format!("master-{sub}-{}",self.now),"source":"joey","rule":format!("master-{sub}"),"target":"none","note":format!("by {who}")}),&V::Null,&V::Null);
        self.log("lane.command", json!({"cmd":sub,"by":who,"running":count}));
        if off {
            format!("車道總開關已關閉。之後所有訊息都直接進主線，跟沒有車道時一樣{active}。用 /lanes on 打開。")
        } else {
            "車道總開關已打開，分流規則恢復。".into()
        }
    }
    pub async fn lanes_command(&mut self, text: &str, who: &str) -> String {
        if self.state.is_null() || self.q("role", V::Null).as_str().is_some_and(|r| r != "tg") {
            return "這個 daemon 不管車道。".into();
        }
        let args = text.split_whitespace().skip(1).collect::<Vec<_>>();
        let sub = args.first().unwrap_or(&"").to_lowercase();
        match sub.as_str(){
            ""|"list"=>{
                let open=self.rt.lane_order.iter().map(|id|&self.state["lanes"][id]).filter(|l|l["status"]!="closed").map(|l|self.lane_row(l)).collect::<Vec<_>>();
                let head=if yes(&self.state["master_off"]){format!("總開關：關（{} 起，所有訊息進主線）",stamp(s(&self.state["master_off"]["since"])))}else{"總開關：開".into()};
                let slots=self.slots();let quota=self.quota_used().map(|q|format!("（額度已用 {}%）",(q*100.).round())).unwrap_or_default();
                let mut lines=vec![format!("{head}｜名額 {slots}/{}{quota}",self.conf.lanes_max.unwrap_or(4)),format!("通知：{}",if self.notify_profile()=="default"{"全部照常推播"}else{"分級（依事件類別）"}),
                    if open.is_empty(){"目前沒有開著的車道。".into()}else{format!("車道 {} 條：",open.len())}];
                self.log("lane.command",json!({"cmd":"list","by":who,"lanes":open.len()}));lines.extend(open);lines.join("\n")
            }
            "close"=>{
                let arg=args[1..].join(" ");let l=self.find_lane(&arg);
                if l.is_null(){return format!("找不到這條車道：{}。用 /lanes 看清單。",nonempty(&arg,"(沒寫)"))}
                if l["status"]=="closed"{return format!("{} 已經關了。",label(&l))}
                let id=s(&l["id"]);let running=self.close_lane(&l,who,true).await;
                self.log("lane.command",json!({"cmd":"close","by":who,"lane":id,"was_running":running}));
                if running{format!("正在關閉 {}（{id}）：它正在跑的那一趟有 {} 秒收尾，已請它先告訴你它做到哪，時間到還沒結束就停掉。它結束後，做到哪（它最後回報的、最後的工具結果）會寫進帳本，主線下一次摘要會看到。",label(&l),self.seconds())}
                else{format!("已關閉 {}（{id}）。它沒有在執行；它在帳本裡最後的紀錄已附在給主線的那一筆裡。",label(&l))}
            }
            "off"|"on"=>self.switch(&sub,who),
            "notify"=>{
                let profile=args.get(1).unwrap_or(&"").to_lowercase();
                if !matches!(profile.as_str(),"default"|"tiered"){return "用法：/lanes notify default（全部照常推播）或 /lanes notify tiered（依事件類別分級）。".into()}
                self.state["notify_profile"]=json!(profile);self.save();self.log("lane.command",json!({"cmd":"notify","by":who,"profile":profile}));
                if profile=="default"{"通知改成全部照常推播。".into()}else{"通知改成分級：例行與同事的結果靜音，嚴重警報與要你決定的事照常推播。".into()}
            }
            "hold"|"release"=>self.hold_command(sub=="release",&args,who),
            _=>"用法：/lanes（清單）、/lanes close <車道>、/lanes off、/lanes on、/lanes notify default|tiered、/lanes hold <同事> [分鐘]、/lanes release <同事>".into()
        }
    }
    fn grace(&self) -> i64 {
        self.conf.lanes_close_grace_ms.unwrap_or(30_000)
    }
    fn seconds(&self) -> i64 {
        (self.grace() as f64 / 1000. + 0.5).floor() as i64
    }
    pub async fn lane_close(&mut self, id: &str) -> String {
        let l = self.lane(id);
        if l.is_null() {
            return "no such lane".into();
        }
        if l["status"] == "closed" {
            return format!("{id} is already closed");
        }
        if self.close_lane(&l, "main", false).await {
            format!("closing {id}: its running run has {} s to report where it is, then it is stopped; what it reached goes to the ledger when it ends.",self.seconds())
        } else {
            format!("closed {id}")
        }
    }
    async fn close_lane(&mut self, l: &V, who: &str, joey: bool) -> bool {
        let id = s(&l["id"]);
        let last = self
            .ports
            .rows("event")
            .into_iter()
            .rev()
            .filter(|e| e["lane"] == id)
            .take(3)
            .map(|e| {
                let d = self.q("digestLine", e);
                let line = or(&d["line"], s(&d));
                line.strip_prefix("• ").unwrap_or(line).to_string()
            })
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect::<Vec<_>>();
        let run = self.running.get(id).cloned();
        let live = &mut self.state["lanes"][id];
        live["status"] = json!("closed");
        if live["closed_at"].is_null() {
            live["closed_at"] = json!(iso(self.now))
        }
        live["close_requested"] = json!(true);
        self.save();
        if arr(&self.state["steering"][id])
            .iter()
            .any(|x| !refs(&x["ev"]).is_empty())
        {
            self.sync_steer(id, None);
            let left = self.release_closed_steering(id, &arr(&self.state["steering"][id]).to_vec());
            self.set_pending(id, left)
        }
        for k in ["topics", "tickets"] {
            if let Some(map) = self.state[k].as_object_mut() {
                map.retain(|_, v| *v != id)
            }
        }
        if l["kind"] == "worker" && !l["topic"].is_null() && !yes(&l["topic_done"]) {
            self.state["lanes"][id]["topic_close"] = json!("pending")
        }
        self.save();
        for it in self
            .queue
            .clone()
            .into_iter()
            .filter(|it| it["lane"] == id && it["state"] == "queued")
        {
            self.release_closed_queue(&it);
        }
        self.return_closed();
        let grace = self.grace();
        self.line(json!({"lane":id,"kind":"closed","by":who,"was_running":run.is_some(),"title":l["title"],"grace_ms":if run.is_some(){grace}else{0}}));
        let by = author(joey);
        let Some(run) = run else {
            self.finish_topic(id, by).await;
            if self.state["curator"]["lane"] == id {
                self.send("curatorEnd", json!([id, "ended", format!("{by} 關閉了它")]));
            }
            let lines = last.join("；");
            let lines = nonempty(&lines, "（沒有）");
            if joey {
                self.store_obs(&format!("lanes-close-{id}-{}",self.now),vec![],json!({"class":"joey","outcome":"normal","owner":"router","lane":id,"thread":l["thread"],"from":who,"text":format!("/lanes close {id}"),"did":format!("Joey 關閉 {}，當時沒有在執行；它最後的紀錄：{lines}",titled(l))}))
            }
            self.ledger(json!({"lane":if joey{"router"}else{"main"},"thread":l["thread"],"kind":"action","text":format!("{by} 關閉 {}，當時沒有在執行。它在帳本裡最後的紀錄：{lines}。這件事如果還沒做完，由主線決定要不要接手。",titled(l)),"refs":{"closed":id,"by":who,"was_running":false}}));
            return false;
        };
        let rid = s(&run["runId"]);
        let text=format!("{}關閉了這條車道。現在停手，不要開始新的步驟：用 notify_joey 一句話說你做到哪（做完了什麼、還剩什麼、結果在哪裡），再 receipt，然後結束。{} 秒後這一趟會被停掉。",if joey{"Joey"}else{"主線"},self.seconds());
        if let Err(e)=self.append_steer(id,&json!({"id":format!("sys-{rid}-close"),"kind":"system","ts":iso(self.now),"text":text,"run":rid})){
            tracing::warn!("lanes: limit warning for {rid} not written: {e}")
        }else{
            self.line(json!({"lane":id,"kind":"limit_warning","run":rid,"which":"close"}));self.log("lane.limit_warning",json!({"lane":id,"run":rid,"which":"close"}))
        }
        self.rt.closing.insert(
            id.into(),
            json!({"by":who,"via":if joey{"joey"}else{"main"},"at":self.now,"last":last,"run":rid}),
        );
        self.send("closeTimer", json!({"lane":id,"run":rid,"after":grace}));
        true
    }
    pub fn close_timeout(&mut self, id: &str, run: &str) {
        if self.rt.closing.get(id).is_some_and(|c| c["run"] == run)
            && self.running.get(id).is_some_and(|r| r["runId"] == run)
        {
            self.send(
                "terminateRun",
                json!({"lane":id,"run":run,"signal":"SIGTERM"}),
            );
        }
    }
    pub async fn close_record(&mut self, id: &str, run: &V) {
        if !self
            .rt
            .closing
            .get(id)
            .is_some_and(|c| c["run"] == run["runId"])
        {
            return;
        }
        let c = self.rt.closing.remove(id).unwrap();
        let l = self.lane(id);
        let rid = s(&run["runId"]);
        self.send("cancelCloseTimer", json!({"lane":id,"run":rid}));
        let reports = arr(&run["tools"])
            .iter()
            .filter_map(|t| {
                let name = s(&t["name"]).strip_prefix("mcp__lane__")?;
                if !matches!(
                    name,
                    "notify_joey" | "ask_joey" | "handoff_main" | "receipt"
                ) {
                    return None;
                }
                let a = &t["input"];
                let text = [&a["text"], &a["did"], &a["summary"]]
                    .into_iter()
                    .find(|v| !v.is_null())
                    .map(strval)
                    .unwrap_or_default();
                Some(format!("{name}：{}", cut(&squash(&text), 240)))
            })
            .collect::<Vec<_>>();
        let stopped = if yes(&run["signal"]) {
            format!(
                "寬限 {} 秒到了還沒結束，已停掉（{}）",
                self.seconds(),
                s(&run["signal"])
            )
        } else {
            "它自己收尾結束了".into()
        };
        let joey = c["via"] == "joey";
        let who = author(joey);
        let text = squash(s(&run["lastText"]));
        let text = cut(&text, 240);
        self.note(s(&run["evId"]),json!({"lane_closed":{"by":c["by"],"via":c["via"],"run":rid,"reported":reports.len(),"stopped":run["signal"],"last":(!text.is_empty()).then_some(text)}}));
        let results = if arr(&run["lastResults"]).is_empty() {
            String::new()
        } else {
            format!(
                "最後的工具結果：{}。",
                cut(&joined(&run["lastResults"], " ｜ "), 400)
            )
        };
        let line=format!("{who} 關閉 {}，當時正在執行 {rid}；{stopped}。它在這一趟最後回報的：{}。最後的文字：{}。{results}之前的帳本紀錄：{}。這件事如果還沒做完，由主線決定要不要接手。",titled(&l),nonempty(&reports.join("；"),"（沒有回報）"),nonempty(text,"（沒有）"),nonempty(&joined(&c["last"],"；"),"（沒有）"));
        self.ledger(json!({"lane":if joey{"router"}else{"main"},"thread":l["thread"],"event":run["evId"],"kind":"action","text":line,"refs":{"closed":id,"by":c["by"],"was_running":true,"run":rid,"reported":reports.len(),"stopped":run["signal"]}}));
        self.log("lane.closed",json!({"lane":id,"run":rid,"reported":reports.len(),"signal":run["signal"],"by":c["by"]}));
        self.finish_topic(id, who).await
    }
    pub fn schedule_topic_sweep(&mut self) {
        self.send(
            "topicSweepAfter",
            json!(self.conf.lanes_topic_sweep_ms.unwrap_or(3000)),
        );
    }
    pub async fn sweep_topics(&mut self) {
        for id in self.rt.lane_order.clone() {
            let l = self.lane(&id);
            if l["status"] == "closed"
                && l["topic_close"] == "pending"
                && !yes(&l["topic_done"])
                && !self.running.contains_key(&id)
            {
                self.finish_topic(&id, "關閉時 daemon 重啟，開機後補上")
                    .await
            }
        }
    }
}
fn squash(t: &str) -> String {
    let mut last = false;
    t.chars()
        .filter_map(|c| {
            let ws = c.is_whitespace();
            let skip = last && ws;
            last = ws;
            (!skip).then_some(if ws { ' ' } else { c })
        })
        .collect()
}
