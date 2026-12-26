//! A59–60. Snapshot the permission before sending keys and chain only stable OTHER screens.
use super::{
    asks::{action_label, permission},
    officer::*,
    press::{press_keys, Press},
    *,
};
use futures_util::FutureExt;
use std::panic::AssertUnwindSafe;

fn times(at: i64, since: i64) -> Value {
    json!({"at":iso(at),"opened_at":iso(at.min(since))})
}
fn tenths(ms: i64) -> f64 {
    ((ms + 50) / 100) as f64 / 10.0
}

impl Officer {
    pub async fn record_press(
        &self,
        t: &Target,
        l: &Look,
        d: &Value,
        pane: Option<(Value, Value)>,
        at: i64,
        appeared: i64,
    ) {
        let (Some(acts), Some((p, bound))) = (self.io.actions(), pane) else {
            return;
        };
        let times = times(at, appeared);
        let opts = array(&d["options"]);
        let choose = string(&d["choose"]);
        if p["menu_kind"] == "permission" && !bound.is_null() && bound != "none" {
            let chosen = opts.iter().find(|o| o["button"] == choose);
            let option =
                permission(&json!({"button":choose,"screen":chosen.map(|o|&o["on_screen"])}));
            let mut out = "unsure";
            if let Some(option) = option.filter(|_| bound != "unsure") {
                out=acts.pressed_permission(t,option,json!({"choose":choose,"at":times["at"],"opened_at":times["opened_at"],"bound":bound})).await.unwrap_or("unsure");
            }
            if out == "done" {
                self.event(
                    t,
                    "action",
                    json!({"shared":"permission","pressed":option,"pressed_at":times["at"]}),
                );
                return;
            }
            if out == "unsure" {
                let why = if option.is_none() {
                    format!("「{choose}」 is neither allow nor deny")
                } else {
                    "could not tell which permission prompt it was".into()
                };
                self.event(t, "action_unbound", json!({"why":why,"bound":bound}));
                return;
            }
        }
        let Some(idx) = opts.iter().take(10).position(|o| o["button"] == choose) else {
            return;
        };
        let options: Vec<_> = opts
            .iter()
            .take(10)
            .enumerate()
            .map(|(i, o)| {
                action_label(
                    if truthy(&o["button"]) {
                        string(&o["button"])
                    } else {
                        string(&o["on_screen"])
                    },
                    i,
                )
            })
            .collect();
        let mut body = format!("值班員照規矩按了「{choose}」：{}", string(&d["reason"]));
        if truthy(&d["covered_by"]) {
            body += &format!("\n\n適用的規矩：{}", string(&d["covered_by"]))
        }
        body += &format!("\n\n（值班員・{}・{}）", t.label, self.host);
        let fields = json!({"menu_kind":p["menu_kind"],"session_id":p["session_id"],"assignees":["duty-officer"],"summary":format!("{}：{}",t.label,string(&d["what"])),"body":body,"options":options});
        let key = format!("menu:{}:press:{}:{}:{at}", self.host, t.tmux, l.hash);
        if let Err(e) = acts.pressed(&key, fields, &(idx + 1).to_string(), times) {
            self.event(
                t,
                "error",
                json!({"where":"action pressed","error":slice(&e,200)}),
            )
        }
    }
    /// Outer None is not_pressed. Inner None is a dry send or a lost pane.
    pub async fn program_press(
        &self,
        t: &Target,
        l: &Look,
        since: i64,
        keys: &[String],
        rule: &str,
        summary: &str,
    ) -> Result<Option<Option<Look>>> {
        self.mark(t, l, &format!("program:{rule}"));
        let dry = self.io.config()["dry_keys"] == true;
        let r = press_keys(
            self.io.as_ref(),
            &t.tmux,
            &l.hash,
            keys,
            dry,
            false,
            l.screen_hash.as_deref(),
        )
        .await?;
        let Press::Sent { after, at, .. } = r else {
            self.event(
                t,
                "aborted",
                json!({"rule":rule,"keys":keys,"why":r.abort()}),
            );
            self.set(t, l, None);
            return Ok(None);
        };
        let mut log = json!({"rule":rule,"keys":keys,"screen_hash":l.hash,"record_hash":l.screen_hash,"pressed_at":iso(at)});
        if dry {
            log["dry_keys"] = json!(true);
            self.event(t, "pressed", log);
            return Ok(Some(None));
        }
        log["after_state"] = json!(after.as_ref().map(|x| &x.state));
        log["after_tail"] = json!(after.as_ref().map(|x| &x.lines));
        self.event(t, "pressed", log);
        if let Some(acts) = self.io.actions() {
            if let Some(p) = acts.pane(t, &json!({"_menu_kind":l.menu["kind"]})) {
                let key = format!("menu:{}:rule:{}:{}:{at}", self.host, t.tmux, l.hash);
                let fields = json!({"menu_kind":p["menu_kind"],"session_id":p["session_id"],"assignees":["duty-officer"],"summary":summary,
                    "body":format!("{summary}\n\n（值班員的程式規則・{}・{}）",t.label,self.host),"options":[{"id":"1","label":keys.join(" ")}]});
                if let Err(e) = acts.pressed(&key, fields, "1", times(at, since)) {
                    self.event(
                        t,
                        "error",
                        json!({"where":"action pressed","error":slice(&e,200)}),
                    )
                }
            }
        }
        Ok(Some(after))
    }
    async fn call_model(&self, b: &Value, prompt: &str, name: &str) -> model::ModelResult {
        if let Some(f) = self.io.model(b, prompt, name) {
            return f.await;
        }
        let pin = match self.io.pin() {
            Ok(p) => p,
            Err(e) => {
                return model::ModelResult::failed(
                    format!("could not run claude: {}", slice(&e, 120)),
                    json!({}),
                )
            }
        };
        model::ask_cli(
            self.bin.as_os_str(),
            pin.as_deref(),
            b,
            prompt,
            name,
            model::TIMEOUT,
            self.io.as_ref(),
        )
        .await
    }
    pub async fn handle(self: &Arc<Self>, t: &Target, l: &Look, appeared: i64) {
        let error = match AssertUnwindSafe(self.judge(t, l.clone(), appeared))
            .catch_unwind()
            .await
        {
            Ok(Ok(())) => return,
            Ok(Err(e)) => e,
            Err(_) => "duty officer error".into(),
        };
        self.event(
            t,
            "error",
            json!({"where":"handle","error":slice(&error,300)}),
        );
        let why = format!("duty officer error: {}", slice(&error, 60));
        if AssertUnwindSafe(self.raw_ask(t, l, &why, &Value::Null))
            .catch_unwind()
            .await
            .is_err()
        {
            self.event(
                t,
                "error",
                json!({"where":"raw ask after error","error":why}),
            );
        }
    }
    async fn judge(self: &Arc<Self>, t: &Target, mut l: Look, mut appeared: i64) -> Result<()> {
        for step in 1..=3 {
            if !self.io.still_on(&t.tmux) {
                self.event(
                    t,
                    "aborted",
                    json!({"why":"switched off before judging","step":step,"screen_hash":l.hash}),
                );
                self.set(t, &l, None);
                break;
            }
            let Some(rules) = self.io.rules() else {
                self.raw_ask(t, &l, "aide_prompt.md / rulings.md not found", &Value::Null)
                    .await;
                break;
            };
            let mut b = match self.io.bundle(t, &l, self.now(), &rules.rulings, 60).await {
                Ok(bundle) => bundle,
                Err(e) => {
                    self.event(t, "error", json!({"where":"bundle","error":slice(&e,300)}));
                    self.raw_ask(t, &l, "could not build the evidence bundle", &Value::Null)
                        .await;
                    break;
                }
            };
            if !l.menu.is_null() {
                b["_menu_kind"] = l.menu["kind"].clone()
            }
            if !self.io.budget(&t.tmux) {
                self.event(
                    t,
                    "budget_exceeded",
                    json!({"limit":format!("30/h machine, {}/h pane",self.io.pane_cap())}),
                );
                self.raw_ask(t, &l, "over the hourly budget", &b).await;
                break;
            }
            let mut res = self.call_model(&b, &rules.prompt, model::MODEL).await;
            let cfg = self.io.config();
            let fb = string(&cfg["fallback_model"]);
            if res.meta["refused"] == true && !fb.is_empty() && self.io.still_on(&t.tmux) {
                self.event(t,"model_refused",json!({"step":step,"model":res.meta["model"].as_str().unwrap_or(model::MODEL),"retry_with":fb,"result_head":res.meta["result_head"]}));
                if self.io.budget(&t.tmux) {
                    res = self.call_model(&b, &rules.prompt, fb).await
                } else {
                    res.fail = Some(format!(
                        "{}; no budget left for {fb}",
                        res.fail.as_deref().unwrap_or("null")
                    ));
                    res.decision = None
                }
            }
            let off = !self.io.still_on(&t.tmux);
            if off || self.io.attended(&t.tmux).await.is_some() {
                self.event(t,if off{"aborted"}else{"attended"},json!({"step":step,"why":if off{"switched off while judging"}else{"a person started typing while judging"},"screen_hash":l.hash,"action":res.decision.as_ref().map(|d|&d["action"])}));
                self.set(t, &l, None);
                break;
            }
            let mut log = json!({"step":step,"seconds":res.meta["seconds"],"cost":res.meta["cost"],"since_appeared_s":tenths(self.now()-appeared),"screen_hash":l.hash,"rules_dir":rules.dir});
            let Some(d) = res.decision.filter(|_| res.fail.is_none()) else {
                log["why"] = json!(res.fail);
                log["meta"] = res.meta;
                self.event(t, "model_failed", log);
                self.raw_ask(t, &l, res.fail.as_deref().unwrap_or("no decision"), &b)
                    .await;
                break;
            };
            log["action"] = d["action"].clone();
            log["decision"] = d.clone();
            let keys = match string(&d["action"]) {
                "none" => {
                    self.event(t, "decision", log);
                    self.mark(t, &l, "none");
                    break;
                }
                "do" => match model::check_do(&d) {
                    Err(bad) => {
                        log["action"] = json!("ask_joey");
                        log["downgraded_from"] = json!("do");
                        log["why"] = json!(bad);
                        self.event(t, "decision", log);
                        self.ask_joey(t, &l, &b, &d, &format!("downgraded from do: {bad}"), None)
                            .await;
                        break;
                    }
                    Ok(keys) => keys,
                },
                _ => {
                    self.event(t, "decision", log);
                    self.ask_joey(t, &l, &b, &d, "the duty officer asks Joey", None)
                        .await;
                    break;
                }
            };
            self.event(t, "decision", log);
            let dry = self.io.config()["dry_keys"] == true;
            let pane = if dry { None } else { self.action_pane(t, &b) };
            let r = press_keys(
                self.io.as_ref(),
                &t.tmux,
                &l.hash,
                &keys,
                dry,
                false,
                l.screen_hash.as_deref(),
            )
            .await?;
            let mut log =
                json!({"step":step,"choose":d["choose"],"keys":keys,"screen_hash":l.hash});
            let Press::Sent {
                after,
                left_mode,
                at,
                retried,
                waited_ms,
            } = r
            else {
                log["why"] = json!(r.abort());
                if let Press::Changed(ref now) = r {
                    log["before_tail"] = json!(l.lines);
                    log["now_tail"] = json!(now.as_ref().map(|x| &x.lines))
                }
                self.event(
                    t,
                    if matches!(r, Press::Attended) {
                        "attended"
                    } else {
                        "aborted"
                    },
                    log,
                );
                self.set(t, &l, None);
                break;
            };
            if dry {
                log["dry_keys"] = json!(true);
                log["resolved"] = Value::Null;
                self.event(t, "pressed", log);
                self.mark(t, &l, "do(dry)");
                break;
            }
            let resolved = after
                .as_ref()
                .map(|x| x.moved(&l.hash, l.screen_hash.as_deref()));
            log["pressed_at"] = json!(iso(at));
            log["appeared_to_press_s"] = json!(tenths(at - appeared));
            log["resolved"] = json!(resolved);
            if let Some(x) = &after {
                log["left_copy_mode"] = json!(left_mode);
                log["before_tail"] = json!(l.lines);
                log["after_tail"] = json!(x.lines);
                log["after_state"] = json!(x.state);
                log["to_joey_draft"] = d["to_joey"].clone();
                log["waited_s"] = json!(tenths(waited_ms));
                if retried {
                    log["retried"] = json!(true)
                }
            } else {
                log["why"] = json!("pane gone after pressing")
            }
            self.event(t, "pressed", log);
            self.set(
                t,
                &l,
                Some(Record {
                    resolved,
                    ..Record::new("do", self.now())
                }),
            );
            if resolved == Some(false) {
                let reason = if retried {
                    "pressed the keys twice, the screen did not change"
                } else {
                    "pressed the keys, the screen did not change"
                };
                self.ask_joey(
                    t,
                    &l,
                    &b,
                    &d,
                    reason,
                    Some((&keys, retried, (waited_ms + 500) / 1000)),
                )
                .await;
                break;
            }
            self.record_press(t, &l, &d, pane, at, appeared).await;
            let Some(mut cur) = after.filter(|x| x.state == "OTHER") else {
                break;
            };
            let end = self.now() + 30_000;
            appeared = self.now();
            loop {
                if self.now() >= end {
                    return Ok(());
                }
                self.io.sleep(1000).await;
                let Some(x) = self
                    .io
                    .look(&t.tmux, 0)
                    .await
                    .filter(|x| x.state == "OTHER")
                else {
                    return Ok(());
                };
                if x.hash != cur.hash {
                    cur = x;
                    appeared = self.now();
                    continue;
                }
                if self.now() - appeared >= STALL {
                    self.mem.lock().unwrap().states.insert(
                        t.tmux.clone(),
                        State::new(&x, appeared, Some(Record::new("pending", self.now()))),
                    );
                    if step >= 3 {
                        self.event(t, "chain_limit", json!({"step":step,"tail":x.lines}));
                        self.raw_ask(t, &x, "3 chained dialogs already answered", &Value::Null)
                            .await;
                        return Ok(());
                    }
                    self.event(t, "follow_up", json!({"step":step+1,"screen_hash":x.hash}));
                    l = x;
                    break;
                }
            }
        }
        Ok(())
    }
}
