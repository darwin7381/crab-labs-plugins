//! A49–50. Network reads only choose a candidate. Admission always re-reads
//! the binding on the SQLite writer after the last await.
use super::results::Book;
use super::*;

#[derive(Default, Clone)]
struct Remote {
    state: String,
    terminal: bool,
    result: Value,
}
fn immutable(id: &str, state: &str) -> String {
    format!("這一則回執沒有交出去：Call {id} 已經是 {state}，不能再改。")
}
fn unknown(id: &str) -> String {
    format!("無法確認 Call {id} 的狀態，請稍後再交回執。")
}
pub(super) fn failed(id: &str) -> String {
    format!("無法記錄 Call {id} 的回執")
}
pub(super) fn queued(h: &Held) -> String {
    if h.run.is_empty() {
        format!("Call result queued for Call {}.", h.call)
    } else {
        format!("Call result queued for scheduler run {}.", h.run)
    }
}
fn names(run: &str, call: &str) -> Vec<String> {
    let mut parts = vec![];
    if !run.is_empty() {
        parts.push(format!("run {run}"))
    }
    if !call.is_empty() {
        parts.push(format!("Call {call}"))
    }
    parts
}
fn mismatch(held: &[Held], run: &str, call: &str) -> String {
    let wanted = names(run, call).join("、");
    let prefix = if wanted.is_empty() {
        "請寫明 run 或 Call 編號".to_string()
    } else {
        format!("{wanted} 不能對應到你手上的一通 Call")
    };
    let desc = held
        .iter()
        .map(|h| {
            let t = names(&h.run, &h.call).join(" / ");
            if t.is_empty() {
                format!("排程 Item {}", h.item)
            } else {
                t
            }
        })
        .collect::<Vec<_>>()
        .join("、");
    format!(
        "{prefix}；你手上的是 {}",
        if desc.is_empty() {
            "沒有 Call"
        } else {
            &desc
        }
    )
}
pub fn summary(a: &Value) -> String {
    ["summary", "happened", "did", "promised", "needs_main"]
        .into_iter()
        .filter_map(|k| a[k].as_str())
        .collect::<Vec<_>>()
        .join(" ")
}
fn names_of(a: &Value) -> (String, String) {
    (
        js(&a["run_id"]).trim().into(),
        js(&a["call_id"]).trim().into(),
    )
}
fn existing(
    b: &mut Book<'_>,
    h: &Held,
    terminal: Option<&str>,
    remote: bool,
    recorded: bool,
) -> rusqlite::Result<Result<Option<String>, String>> {
    if !h.scheduled || h.call.is_empty() {
        return Ok(Ok(None));
    }
    if let Some(state) = terminal.filter(|v| *v != "completed") {
        return Ok(Err(immutable(&h.call, state)));
    }
    if terminal.is_none() && !remote && !recorded {
        return Ok(Ok(None));
    }
    if !recorded {
        if let Some(r) = b
            .binds
            .row(&h.item)
            .filter(|r| r.held.call == h.call && r.held.scheduled)
            .cloned()
        {
            b.complete(&r, false)?
        }
    }
    let status = if terminal.is_some() {
        "已完成"
    } else if recorded {
        "回執已記錄"
    } else {
        "已有回執"
    };
    Ok(Ok(Some(format!("Call {} {status}，無須重送。", h.call))))
}
impl Member {
    async fn remote(&self, id: &str) -> Option<Remote> {
        let (status, v) = self
            .get(
                &format!("/v1/calls/{}", component(id)),
                Duration::from_millis(2000),
            )
            .await
            .ok()?;
        if status == 404 {
            return Some(Remote {
                state: "http_404".into(),
                terminal: true,
                ..Default::default()
            });
        }
        if status != 200 {
            return None;
        }
        let d = &v["data"];
        let state = d["state"].as_str()?;
        let terminal = matches!(state, "failed" | "cancelled" | "completed" | "expired");
        if !terminal && !matches!(state, "queued" | "accepted" | "running") {
            return None;
        }
        Some(Remote {
            state: state.into(),
            terminal,
            result: d["result"].clone(),
        })
    }
    async fn lookup_run(&self, run: &str) -> Option<(String, Value)> {
        let path = format!(
            "/v1/calls?ref_kind=run&ref_value={}&limit=5",
            component(run)
        );
        let start = tokio::time::Instant::now();
        for t in [0, 1000, 3000, 7000] {
            tokio::time::sleep_until(start + Duration::from_millis(t)).await;
            let left = 2000_u64.saturating_sub(start.elapsed().as_millis() as u64);
            if left <= 100 {
                break;
            }
            match self
                .get(&path, Duration::from_millis((left - 50).min(3000)))
                .await
            {
                Ok((200..=299, v)) => {
                    let row = entries(&v["items"]).iter().find(|r| !r["id"].is_null())?;
                    return Some((js(&row["id"]), row["result"].clone()));
                }
                Ok((n, _)) if (400..500).contains(&n) && !matches!(n, 408 | 429) => break,
                Err(crate::onsen::Fail::NoCredential) => break,
                _ => (),
            }
        }
        None
    }
    async fn lookup_unheld(
        &self,
        run: &str,
        call: &str,
        read: bool,
    ) -> Result<Option<(String, Value)>, String> {
        let (id, result) = if run.is_empty() {
            (call.to_string(), Value::Null)
        } else if let Some(found) = self.lookup_run(run).await {
            found
        } else {
            return Ok(None);
        };
        if id.is_empty() || !call.is_empty() && id != call {
            return Ok(None);
        }
        if read && !result.is_null() {
            return Ok(Some((id, result)));
        }
        if let Some(r) = self.remote(&id).await {
            if read && !r.result.is_null() {
                return Ok(Some((id, r.result)));
            }
            if r.terminal && r.state != "http_404" {
                return Err(immutable(&id, &r.state));
            }
        }
        Ok(None)
    }
    pub async fn lane_target(
        &self,
        session: &str,
        turn: &str,
        args: &Value,
        tool: bool,
    ) -> Result<Option<Held>, String> {
        let (run, call) = names_of(args);
        let named = !run.is_empty() || !call.is_empty();
        let (session, turn) = (session.to_string(), turn.to_string());
        let calls = self
            .book(move |b| {
                Ok(b.binds
                    .owned
                    .iter()
                    .filter_map(|r| {
                        if turn.is_empty()
                            || r.session != session
                            || !r.delivered
                            || (!r.held.scheduled && r.held.call.is_empty())
                        {
                            return None;
                        }
                        let mut h = r.held.clone();
                        h.previous = h.turn != turn;
                        (!h.previous || named && r.awaiting)
                            .then_some((h, r.held.scheduled || r.alert_call))
                    })
                    .collect::<Vec<_>>())
            })
            .await
            .map_err(|e| e.to_string())?;
        if tool && !named && calls.is_empty() {
            return Ok(None);
        }
        let matches = calls
            .iter()
            .filter(|(h, _)| {
                (run.is_empty() || h.run == run)
                    && (call.is_empty() || h.call == call)
                    && (named || h.scheduled)
            })
            .collect::<Vec<_>>();
        if matches.len() == 1 && !matches[0].0.call.is_empty() {
            let (mut h, required) = matches[0].clone();
            if !required {
                return Ok(Some(h));
            }
            let r = self.remote(&h.call).await;
            return self
                .book(move |b| {
                    let recorded = b.recorded(&h.item, &h.call);
                    let terminal = r.as_ref().filter(|x| x.terminal).map(|x| x.state.as_str());
                    match existing(
                        b,
                        &h,
                        terminal,
                        r.as_ref().is_some_and(|x| !x.result.is_null()),
                        recorded,
                    )? {
                        Err(e) => return Ok(Err(e)),
                        Ok(Some(text)) => h.existing = Some(text),
                        _ => match r {
                            None if h.previous || recorded => return Ok(Err(unknown(&h.call))),
                            Some(r) if r.terminal || !r.result.is_null() || recorded => {
                                return Ok(Err(immutable(&h.call, &r.state)))
                            }
                            _ => (),
                        },
                    }
                    Ok(Ok(Some(h)))
                })
                .await
                .map_err(|e| e.to_string())?;
        }
        if matches.is_empty() && named {
            self.lookup_unheld(&run, &call, false).await?;
        }
        Err(mismatch(
            &calls.into_iter().map(|x| x.0).collect::<Vec<_>>(),
            &run,
            &call,
        ))
    }
    pub async fn record_turn_result(
        &self,
        id: &str,
        session: &str,
        turn: &str,
        result: Value,
    ) -> Res<bool> {
        let (id, session, turn) = (id.to_owned(), session.to_owned(), turn.to_owned());
        self.book(move |b| {
            let Some(r) = b.binds.row(&id).cloned() else {
                return Ok(false);
            };
            if r.session != session
                || r.held.turn != turn && !r.awaiting
                || session != "main" && b.binds.main.iter().any(|h| h.call == r.held.call)
            {
                return Ok(false);
            }
            if (r.held.scheduled || r.alert_call) && b.recorded(&id, &r.held.call) {
                return Ok(false);
            }
            b.record(&r.held, Some(&r), result)
        })
        .await
    }
    pub async fn main_receipt(&self, turn: Option<&str>, a: &Value) -> Result<String, String> {
        let codec = self.lg3.port();
        let steps = codec.steps(&a["steps"])?;
        let result = codec.result(&a["outcome"], &summary(a), &steps);
        let (run, call) = names_of(a);
        let named = !run.is_empty() || !call.is_empty();
        let all = self
            .book(|b| Ok(b.binds.main.clone()))
            .await
            .map_err(|e| e.to_string())?;
        let open = all
            .iter()
            .filter(|x| x.retired.is_none())
            .cloned()
            .collect::<Vec<_>>();
        let matches = all
            .into_iter()
            .filter(|x| (run.is_empty() || x.run == run) && (call.is_empty() || x.call == call))
            .collect::<Vec<_>>();
        let groups = if named {
            vec![matches.clone()]
        } else {
            let (here, other) = open
                .iter()
                .cloned()
                .partition(|x| turn.is_some_and(|t| !t.is_empty() && x.turn == t));
            vec![here, other]
        };
        for group in groups {
            if group.is_empty() {
                continue;
            }
            let checked = futures_util::future::join_all(group.into_iter().map(|h| async move {
                let r = if h.final_state.is_some() {
                    None
                } else {
                    self.remote(&h.call).await
                };
                (h, r)
            }))
            .await;
            let (run, call, result) = (run.clone(), call.clone(), result.clone());
            let answer = self
                .book(move |b| {
                    let single = named && checked.len() == 1;
                    let mut available = Vec::new();
                    for (prior, remote) in checked {
                        let Some(mut h) =
                            b.binds.main.iter().find(|c| c.call == prior.call).cloned()
                        else {
                            continue;
                        };
                        if let Some(r) = &remote {
                            if r.terminal || (!r.result.is_null() && h.retired.is_none()) {
                                if r.terminal {
                                    h.final_state = Some(r.state.clone())
                                }
                                h.retired.get_or_insert_with(now_ms);
                                b.save_main(&h)?;
                            }
                        }
                        let state = h.final_state.clone().or_else(|| remote.map(|r| r.state));
                        if single || h.retired.is_none() {
                            available.push((h, state))
                        }
                    }
                    if available.is_empty() {
                        return Ok(None);
                    }
                    if available.len() != 1 {
                        return Ok(Some(Err(mismatch(
                            &available.into_iter().map(|v| v.0).collect::<Vec<_>>(),
                            &run,
                            &call,
                        ))));
                    }
                    let (mut h, state) = available.pop().unwrap();
                    let recorded = b.recorded(&h.item, &h.call);
                    match existing(
                        b,
                        &h,
                        h.final_state.as_deref(),
                        h.retired.is_some(),
                        recorded,
                    )? {
                        Err(e) => return Ok(Some(Err(e))),
                        Ok(Some(v)) => return Ok(Some(Ok(v))),
                        _ => (),
                    }
                    let Some(state) = state else {
                        return Ok(Some(Err(unknown(&h.call))));
                    };
                    if h.retired.is_some() || recorded {
                        return Ok(Some(Err(immutable(&h.call, &state))));
                    }
                    let bound = b
                        .binds
                        .row(&h.item)
                        .filter(|r| r.held.call == h.call && r.session == "main")
                        .cloned();
                    let Some(result) = result else {
                        return Ok(Some(Err(failed(&h.call))));
                    };
                    if !b.record(&h, bound.as_ref(), result)? {
                        return Ok(Some(Err(failed(&h.call))));
                    }
                    h.retired = Some(now_ms());
                    b.save_main(&h)?;
                    Ok(Some(Ok(queued(&h))))
                })
                .await
                .map_err(|e| e.to_string())?;
            if let Some(answer) = answer {
                return answer;
            }
        }
        if !run.is_empty() && matches.is_empty() {
            let (r, c) = (run.clone(), call.clone());
            let local = self
                .book(move |b| Ok(b.filed(&r, &c)))
                .await
                .map_err(|e| e.to_string())?;
            let (status, found) = if local.is_some() {
                ("回執已記錄", local)
            } else {
                ("已有回執", self.lookup_unheld(&run, &call, true).await?)
            };
            if let Some((id, result)) = found {
                return Ok(format!("Call {id} {status}，無須重送。\n{result}"));
            }
        } else if named && matches.is_empty() {
            self.lookup_unheld(&run, &call, false).await?;
        }
        Err(mismatch(&open, &run, &call))
    }
}
