//! Only a proved tool boundary or the owning turn's Stop may pull program work.
use super::*;
use std::collections::HashSet;
pub(super) fn truth(v: &Value) -> bool {
    !v.is_null() && v != false && v != "" && v != 0
}
pub(super) fn proof(row: &Value, session: Option<&str>, prompt: Option<&str>) -> bool {
    let conflict = |v: &Value, desired: Option<&str>| truth(v) && v.as_str() != desired;
    row["type"] == "assistant"
        && !["isSidechain", "agentId", "agent_id", "isApiErrorMessage"]
            .iter()
            .any(|k| truth(&row[k]))
        && !conflict(&row["sessionId"], session)
        && !conflict(&row["promptId"], prompt)
        && !conflict(&row["querySource"], Some("repl_main_thread"))
        && !conflict(&row["message"]["role"], Some("assistant"))
}
pub(super) fn person(row: &Row) -> bool {
    let raw = &row.raw;
    let payload = &raw["payload"];
    let kind = raw["from_kind"].as_str().or(payload["from_kind"].as_str());
    (row.kind == "message"
        || truth(&raw["message_id"])
        || (truth(&payload["conversation_id"]) && truth(&payload["message_id"])))
        && !matches!(kind, Some("agent" | "system"))
}
fn due(v: &Value, now: i64) -> bool {
    v.as_str()
        .and_then(crate::render::parse_iso)
        .or_else(|| v.as_i64())
        .is_some_and(|at| at <= now)
}
pub(super) fn can_wait(att: &Value, now: i64) -> bool {
    att["urgency"] == "can_wait" && !due(&att["deadline"], now + 3_600_000)
}
fn waiting(att: &Value, now: i64) -> bool {
    can_wait(att, now) && att["at"].as_i64().is_some_and(|at| now < at + 900_000)
}
pub(super) fn program(row: &Row, now: i64) -> bool {
    !person(row)
        && (matches!(row.kind.as_str(), "call" | "control") || due(&row.raw["deadline"], now))
}
fn interrupts(item: &Item, now: i64, private: Option<&str>) -> bool {
    let m = &item.meta;
    let a = &m["attention"];
    let mut kinds = vec![item.kind.as_str()];
    kinds.extend(
        ["item_kind", "kind", "class"]
            .iter()
            .filter_map(|k| m[k].as_str()),
    );
    kinds.extend(item.refs().filter_map(|r| r["kind"].as_str()));
    let contains = |v: &[&str]| kinds.iter().any(|k| v.contains(k));
    let program = matches!(m["from_kind"].as_str(), Some("agent" | "system"));
    if matches!(m["from_kind"].as_str(), Some("human" | "guest"))
        || contains(&[
            "human",
            "guest",
            "person_message",
            "person_edit",
            "telegram",
            "halt",
            "halted",
            "stop",
            "stopped",
            "wd_stall",
            "wd_down",
        ])
        || !program && contains(&["joey", "joey_tg", "joey_edit", "joey_form"])
    {
        return true;
    }
    if m["express"] == true
        || item.body.contains("【特急】")
        || private.is_some_and(|s| s.contains("【特急】"))
    {
        return true;
    }
    if due(&m["wake_at"], now)
        || due(&a["deadline"], now + 3_600_000)
        || due(&m["mail_read_by"], now + 3_600_000)
        || due(&m["body_deadline"]["at"], now + 3_600_000)
        || (a["urgency"] == "can_wait" && due(&a["at"], now - 900_000))
        || item
            .refs()
            .any(|r| r["kind"] == "mail" && due(&r["deadline"], now + 3_600_000))
        || contains(&["call"])
        || m["call"]["kind"] == "peer_call"
    {
        return true;
    }
    if a.is_object() {
        return a["interruptCountdown"]
            .as_bool()
            .unwrap_or(a["urgency"] == "now");
    }
    let line = m["line"].as_str().or(m["tier"].as_str());
    if matches!(line, Some("mail" | "feed")) || contains(&["mail", "peer_mail", "feed"]) {
        return false;
    }
    if m["interruptCountdown"] == true
        || contains(&[
            "alert",
            "critical",
            "alert-critical",
            "alert-info",
            "mesh-alert",
            "mesh-alert-critical",
            "mesh-alert-info",
        ])
        || m["source_kind"] == "alert"
    {
        return true;
    }
    if contains(&["board"]) || m["source_kind"] == "board" {
        return false;
    }
    matches!(line, Some("call" | "page"))
        || contains(&["peer_call", "mesh-peer-call"])
        || (m["no_reply"] != "true"
            && m["item_kind"].is_null()
            && item.refs().next().is_none()
            && !program
            && matches!(
                m["source_kind"].as_str(),
                Some("peer_call" | "mesh-peer-call" | "call")
            ))
}
impl Agent {
    pub(super) fn same_call(&self, from: &str) -> bool {
        self.bound.iter().any(|i| {
            i.kind == "call" && i.meta["user"] == from
                || i.refs().any(|r| r["kind"] == "call" && r["from"] == from)
        })
    }
    pub(super) fn can_pull(&self, row: &Item, closing: bool, now: i64) -> bool {
        let m = &row.meta;
        if !self.for_gen(row)
            || !row.owns()
            || self.offers.pending_local.contains(&row.id)
            || m["pending_correction"] == true
            || row.kind == "digest"
            || m["task_checks"].is_array()
            || m["clear_quiet"] == true
            || m["in_flight"] == true
            || m["reason"] == "stop_failure_cap"
            || m["fail_retry_at"].as_i64().is_some_and(|at| at > now)
            || m["owed"] == false
            || m["cancelling"] == true
        {
            return false;
        }
        if let Some(owed) = m["obligations"].as_array() {
            if !owed.iter().any(|o| {
                o["kind"] == "main"
                    && o["state"] == "open"
                    && (o["item"].is_null()
                        || o["item"] == row.key
                        || o["earlier"]
                            .as_array()
                            .is_some_and(|a| a.iter().any(|id| id == &row.key)))
            }) {
                return false;
            }
        }
        if !self.wall_allows(false, row.claim.as_ref().map(|c| c.item.as_str())) {
            return false;
        }
        if self.queued.iter().any(|i| {
            i.meta["countdown"]["until"]
                .as_i64()
                .is_some_and(|at| at > now)
        }) {
            return !m["countdown"].is_object() && interrupts(row, now, self.supplied(row));
        }
        if m["attention"].is_object() {
            return closing || !waiting(&m["attention"], now);
        }
        if row.kind == "call" && self.same_call(m["user"].as_str().unwrap_or("")) {
            return false;
        }
        if row.claim.is_some() {
            return matches!(row.kind.as_str(), "call" | "control") || due(&m["deadline"], now);
        }
        !matches!(m["from_kind"].as_str(), Some("agent" | "system")) || row.kind == "joey"
    }
    pub(super) async fn pull_boundary(&mut self, closing: bool, check: bool) -> InTurn {
        if self.cmd2_controls.starts.quiet() { return InTurn::of(Vec::new()); } // [c2] A50
        let mut ids = vec![];
        let mut size = HEAD.encode_utf16().count();
        let now = now_ms();
        for row in &self.queued {
            if !self.can_pull(row, closing, now) {
                continue;
            }
            let n = self
                .render_pull(&[row])
                .iter()
                .map(|t| t.encode_utf16().count() + 1)
                .sum::<usize>();
            if !ids.is_empty() && size + n > CONTEXT_MAX {
                break;
            }
            size += n;
            ids.push(row.id);
        }
        if self.may_take(true).await {
            let wanted = self.pick(true, CONTEXT_MAX.saturating_sub(size), 100);
            if !wanted.is_empty() {
                self.offers.pending_local.extend(ids.iter().copied());
                self.index_flight(&wanted);
                self.offers.in_flight.extend(wanted.iter().cloned());
                self.waiting.retain(|w| !wanted.contains(&w.row.id));
                return InTurn::Later(Pull {
                    ids: wanted,
                    local: ids,
                    generation: self.auth.generation,
                    session: self.session.clone(),
                    prompt: self.turn.clone(),
                    closing,
                    check,
                });
            }
        }
        self.finish_pull(ids, vec![], closing).await
    }
    async fn finish_pull(
        &mut self,
        local: Vec<i64>,
        mut granted: Vec<Item>,
        closing: bool,
    ) -> InTurn {
        let now = now_ms();
        let chosen: HashSet<_> = local
            .into_iter()
            .filter(|id| {
                self.queued
                    .iter()
                    .any(|r| r.id == *id && self.can_pull(r, closing, now))
            })
            .collect();
        let mut items = vec![];
        for row in std::mem::take(&mut self.queued) {
            if chosen.contains(&row.id) {
                items.push(row)
            } else {
                self.queued.push_back(row)
            }
        }
        items.append(&mut granted);
        if items.is_empty() {
            return InTurn::Nothing;
        }
        let parts = self.render_pull(&items.iter().collect::<Vec<_>>());
        let ids = items.iter().map(|i| i.id).collect();
        self.mark(ids, "bound").await;
        self.bind_now(items, vec![]).await;
        self.auth.clear_first = false;
        InTurn::of(parts)
    }
    pub(super) async fn finish_wait(&mut self, p: Pull, got: Vec<Prepared>) -> Answer {
        self.refresh_wall().await;
        for id in &p.local {
            self.offers.pending_local.remove(id);
        }
        for id in &p.ids {
            self.offers.in_flight.remove(id);
        }
        if self.auth.generation != p.generation
            || self.session != p.session
            || self.turn != p.prompt
            || self.phase != Phase::Turn
        {
            self.hand_back(got).await;
            return Answer::Nothing;
        }
        let valid = self.valid_grants(&p.ids, got, true).await;
        let items = self.store_groups(valid).await;
        match self.finish_pull(p.local, items, p.closing).await {
            InTurn::Text(t) if p.closing => Answer::Block(format!("這一輪先不要結束。{t}")),
            InTurn::Text(t) => Answer::Context(t),
            _ if p.check => Answer::Check(self.stop_check().await),
            _ if p.closing => {
                self.on_hook(HookEvent {
                    event: "Stop".into(),
                    phase: Some("final".into()),
                    session_id: self.session.clone(),
                    prompt_id: self.turn.clone(),
                    pid: self.main_pid,
                    ..Default::default()
                })
                .await
            }
            _ => Answer::Nothing,
        }
    }
    pub(super) async fn hand_back(&mut self, got: Vec<Prepared>) {
        for row in got {
            let outcome = self.groups.outcome(&row.row.id);
            self.remember_back(&row.row.id);
            self.report(
                &Claim {
                    item: row.row.id,
                    claim: row.claim,
                },
                outcome,
                json!({}),
            )
            .await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn proof_and_program_filters() {
        for mark in [
            json!({"isApiErrorMessage":true}),
            json!({"querySource":"sdk"}),
            json!({"message":{"role":"user"}}),
            json!({"isSidechain":true}),
        ] {
            let mut row = json!({"type":"assistant"});
            row.as_object_mut()
                .unwrap()
                .extend(mark.as_object().unwrap().clone());
            assert!(!proof(&row, None, None));
        }
        let row = Row {
            id: "24".into(),
            kind: "control".into(),
            raw: json!({}),
            version: 1,
        };
        assert!(program(&row, 0));
        let row = Row {
            kind: "mail".into(),
            raw: json!({"deadline":60000}),
            ..row
        };
        assert!(!program(&row, 59999));
        assert!(program(&row, 60000));
        let a = json!({"urgency":"can_wait","at":1,"deadline":9999999});
        assert!(waiting(&a, 900000));
        assert!(!waiting(&a, 900001));
    }
}
