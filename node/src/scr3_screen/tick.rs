//! A61–62. The refusal picker has a separate clock, independent of the tail hash.
use super::{officer::*, *};
use futures_util::FutureExt;
use std::{collections::HashSet, sync::atomic::Ordering};

const NOTICE:&str="[modal-guard] Your last turn was stopped by a safety classifier (refusal-fallback picker, cancelled with Esc; you stay on your pinned model). Do not redo or reword the flagged step. Drop that approach and reach the goal another legitimate way, or report that this step needs a different path.";

impl Officer {
    fn guard(&self) -> bool {
        match string(&self.io.config()["refusal_fallback"]) {
            "officer" => false,
            "modal-guard" => true,
            _ => self
                .home
                .join(".claude/scripts/ratelimit-modal-guard.sh")
                .exists(),
        }
    }
    fn rollback(&self, t: &Target) {
        if let Some(r) = self.mem.lock().unwrap().refusal.get_mut(&t.tmux) {
            r.hits.pop();
            r.last_esc = 0
        }
    }
    pub async fn refusal(
        self: &Arc<Self>,
        t: &Target,
        l: &Look,
        s: &State,
        now: i64,
    ) -> Result<()> {
        if self.guard() {
            if s.rec
                .as_ref()
                .is_none_or(|r| r.action != "left_to_modal_guard")
            {
                self.mark(t, l, "left_to_modal_guard");
                self.event(
                    t,
                    "left_to_modal_guard",
                    json!({"menu":"refusal_fallback","screen_hash":l.hash,"tail":l.lines}),
                );
            }
            return Ok(());
        }
        {
            let mut m = self.mem.lock().unwrap();
            let r = m.refusal.entry(t.tmux.clone()).or_default();
            if r.escalated {
                return Ok(());
            }
            let Some(seen) = r.seen else {
                r.seen = Some(now);
                drop(m);
                self.event(t, "refusal_seen", json!({"screen_hash":l.hash}));
                return Ok(());
            };
            if now - seen < 120_000 || (r.last_esc != 0 && now - r.last_esc < 300_000) {
                return Ok(());
            }
        }
        if self.io.attended(&t.tmux).await.is_some() {
            return Ok(());
        }
        let n = {
            let mut m = self.mem.lock().unwrap();
            let r = m.refusal.entry(t.tmux.clone()).or_default();
            r.hits.retain(|at| now - at < 1_800_000);
            r.hits.push(now);
            r.last_esc = now;
            r.escalated = r.hits.len() >= 3;
            r.hits.len()
        };
        if n >= 3 {
            let tmux = &t.tmux;
            let name = tmux.strip_prefix("claude-").unwrap_or(tmux);
            let info=format!("tmux session {tmux} hit the refusal-fallback picker {n} times within 30 min: the session itself is flagged and retrying is useless. The duty officer stopped pressing Esc and typing notices; the picker is left up so queued inbound messages wait. Fix: open a fresh session (remove --continue from that agent's .cc-agent.json once, kill tmux session {tmux} so the supervisor starts a new one, then put --continue back). The officer's count resets by itself once the picker is gone.");
            let res=self.io.alert(json!({"node":format!("agent:{name}"),"chart":"session.flagged","severity":"critical","value":format!("{n} refusal pickers in 30 min"),"info":info})).await;
            self.event(
                t,
                "refusal_escalated",
                json!({"hits":n,"alert":res,"screen_hash":l.hash}),
            );
            return Ok(());
        }
        let Some(_busy) = self.lock(&t.tmux) else {
            self.rollback(t);
            return Ok(());
        };
        let summary = format!(
            "{}：安全機制擋下這一回合，值班員按了 Esc（不換模型、不改寫重送），並提醒它換一條路",
            t.label
        );
        if self
            .program_press(t, l, s.since, &["Esc".into()], "refusal_fallback", &summary)
            .await?
            .is_none()
        {
            self.rollback(t);
            return Ok(());
        }
        if self.io.config()["dry_keys"] == true {
            return Ok(());
        }
        self.io.sleep(2000).await;
        let x = self.io.look(&t.tmux, 0).await;
        let why = match &x {
            None => "pane unreadable".into(),
            Some(x) if x.state != "IDLE" => format!("screen is {}", x.state),
            Some(x) if x.typed == Some(true) => "text typed in the input box".into(),
            _ => {
                if let Some(send) = self.io.send_text(&t.tmux, NOTICE) {
                    send.await?;
                    self.io.send_key(&t.tmux, "Enter").await?;
                    self.event(t, "refusal_notice", json!({"hits":n}));
                    return Ok(());
                } else {
                    "no way to type".into()
                }
            }
        };
        self.event(
            t,
            "refusal_notice_skipped",
            json!({"why":why,"tail":x.map(|x|x.lines)}),
        );
        Ok(())
    }
    pub fn refusal_gone(&self, t: &Target) {
        let mut m = self.mem.lock().unwrap();
        if let Some(r) = m.refusal.get_mut(&t.tmux) {
            if r.escalated {
                m.refusal.remove(&t.tmux);
                drop(m);
                self.event(t, "refusal_reset", json!({}))
            } else {
                r.seen = None
            }
        }
    }
    pub fn start(self: &Arc<Self>) {
        if self.started.swap(true, Ordering::AcqRel) {
            return;
        }
        tracing::info!(
            "duty-officer ON (poll=3s, stall=8s, switch={})",
            self.dir.join("config.json").display()
        );
        self.cancel_orphans();
        let weak = Arc::downgrade(self);
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_millis(3000));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            tick.tick().await;
            loop {
                tick.tick().await;
                let Some(me) = weak.upgrade() else { break };
                tokio::spawn(async move {
                    me.tick().await;
                });
            }
        });
    }
    pub async fn tick(self: &Arc<Self>) {
        if self.ticking.swap(true, Ordering::AcqRel) {
            return;
        }
        let result = std::panic::AssertUnwindSafe(self.poll())
            .catch_unwind()
            .await;
        self.ticking.store(false, Ordering::Release);
        if result.is_err() {
            self.io.event(
                "error",
                json!({"where":"tick","error":"duty officer error"}),
            )
        }
    }
    async fn poll(self: &Arc<Self>) {
        let cfg = self.io.config();
        let now = self.now();
        let mut on = HashSet::new();
        for t in self.io.targets(&cfg).await {
            self.mem
                .lock()
                .unwrap()
                .labels
                .insert(t.tmux.clone(), t.label.clone());
            if !self.io.enabled(&t, &cfg) && !t.test {
                if self.mem.lock().unwrap().enabled.remove(&t.tmux) {
                    self.io.release(&t.tmux)
                }
                continue;
            }
            if !self.io.claim(&t.tmux) {
                continue;
            }
            on.insert(t.tmux.clone());
            if self.mem.lock().unwrap().busy.contains(&t.tmux) {
                continue;
            }
            if let Some(l) = self.io.look(&t.tmux, 1500).await {
                self.step(t, l, now).await
            } else if !t.test {
                let mut m = self.mem.lock().unwrap();
                if now - m.failed.get(&t.tmux).copied().unwrap_or(0) >= RENOTIFY {
                    m.failed.insert(t.tmux.clone(), now);
                    drop(m);
                    self.event(&t, "look_failed", json!({}));
                }
            }
        }
        let old = std::mem::take(&mut self.mem.lock().unwrap().enabled);
        for lost in old.difference(&on) {
            self.io.release(lost)
        }
        self.mem.lock().unwrap().enabled = on;
    }
    async fn step(self: &Arc<Self>, t: Target, l: Look, now: i64) {
        let old = self.mem.lock().unwrap().states.get(&t.tmux).cloned();
        let mut s = match old {
            Some(s) if s.hash == l.hash && s.state == l.state => s,
            old => {
                if l.state != "OTHER" {
                    if let Some(id) = old.and_then(|s| s.rec?.ask) {
                        self.close_gone(&id, &l.state)
                    }
                }
                let s = State::new(&l, now, None);
                self.mem
                    .lock()
                    .unwrap()
                    .states
                    .insert(t.tmux.clone(), s.clone());
                if l.state == "OTHER" {
                    let mut data = json!({"screen_hash":l.hash});
                    if !l.menu.is_null() {
                        data["menu"] = l.menu["kind"].clone()
                    }
                    self.event(&t, "seen_other", data)
                }
                s
            }
        };
        if l.kind() == "refusal_fallback" {
            let me = self.clone();
            tokio::spawn(async move {
                if let Err(e) = me.refusal(&t, &l, &s, now).await {
                    me.event(
                        &t,
                        "error",
                        json!({"where":"refusal rule","error":slice(&e,300)}),
                    )
                }
            });
            return;
        }
        self.refusal_gone(&t);
        if l.state == "OTHER" && (l.usage_limit || l.kind() == "usage_limit_options") {
            if s.rec.is_none() {
                self.mark(&t, &l, "not_mine");
                self.event(
                    &t,
                    "not_mine",
                    json!({"why":"usage_limit","screen_hash":l.hash,"menu":l.menu["kind"]}),
                );
            }
            return;
        }
        if l.state != "OTHER" || now - s.since < STALL {
            return;
        }
        if s.rec
            .as_ref()
            .is_some_and(|r| r.action == "suppressed" && now - r.at >= RENOTIFY)
        {
            s.rec = None;
            self.set(&t, &l, None)
        }
        if let Some(r) = s.rec {
            if let Some(id) = r.ask {
                let ask = self.mem.lock().unwrap().asks.get(&id).cloned();
                if let Some(a) = ask.filter(|a| {
                    !truthy(&a["closed"])
                        && now
                            - array(&a["notified"])
                                .last()
                                .and_then(Value::as_i64)
                                .unwrap_or(0)
                            >= RENOTIFY
                }) {
                    self.event(&t, "renotify", json!({"ask":id}));
                    let minutes = (now
                        - crate::render::parse_iso(string(&a["created"])).unwrap_or(now)
                        + 30000)
                        / 60000;
                    self.deliver(&a, &format!("（仍在等你選，{minutes} 分鐘了）\n"))
                        .await;
                }
            }
            return;
        }
        if l.menu.is_null() {
            if let Some(owner) = self.io.owner(&t, &l) {
                self.mark(&t, &l, "left_to_owner");
                self.event(
                    &t,
                    "left_to_owner",
                    json!({"owner":owner,"screen_hash":l.hash,"tail":l.lines}),
                );
                return;
            }
            if l.rate_menu {
                self.mark(&t, &l, "left_to_modal_guard");
                self.event(
                    &t,
                    "left_to_modal_guard",
                    json!({"screen_hash":l.hash,"tail":l.lines}),
                );
                return;
            }
        }
        if let Some(who) = self.io.attended(&t.tmux).await {
            if !s.attended_logged {
                if let Some(current) = self.mem.lock().unwrap().states.get_mut(&t.tmux) {
                    current.attended_logged = true
                }
                self.event(&t,"attended",json!({"screen_hash":l.hash,"last_key_s_ago":(now-who+500)/1000,"tail":l.lines}));
            }
            return;
        }
        let switch = l.kind() == "switch_confirm";
        if !switch
            && !l.hints
            && self
                .io
                .transcript_mtime(&t, &l)
                .is_some_and(|m| self.now() - m < STALL)
        {
            return;
        }
        let Some(busy) = self.lock(&t.tmux) else {
            return;
        };
        if !switch {
            self.mark(&t, &l, "pending");
            self.event(&t,"stalled",json!({"screen_hash":l.hash,"stalled_s":((now-s.since+50)/100)as f64/10.0,"tail":l.lines}));
        }
        let me = self.clone();
        tokio::spawn(async move {
            let _busy = busy;
            if switch {
                let summary=format!("{}：換模型／思考強度的確認沒有程式在接，值班員按了 Esc（No, go back），維持原樣",t.label);
                if let Err(e) = me
                    .program_press(&t, &l, s.since, &["Esc".into()], "switch_confirm", &summary)
                    .await
                {
                    me.event(
                        &t,
                        "error",
                        json!({"where":"switch_confirm","error":slice(&e,300)}),
                    )
                }
            } else {
                me.handle(&t, &l, s.since).await
            }
        });
    }
}
