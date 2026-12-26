//! A request contains whole deliveries. An Item refusal invalidates its
//! delivery only. All the network work here runs outside the agent.
use super::*;
use crate::onsen::{encode, Taken};
use std::collections::HashSet;
pub(super) type Batches = Vec<Vec<String>>;
#[derive(Default)]
pub(super) struct Groups {
    members: HashMap<String, Arc<Vec<String>>>,
    back: HashMap<String, String>,
    cancelled: HashMap<String, &'static str>,
    epoch: u64,
    pub(super) checks: HashSet<String>,
}
impl Groups {
    pub(super) fn checking(&mut self, ids: Vec<String>, pending: bool) {
        if pending {
            self.checks.extend(ids)
        } else {
            for id in ids {
                self.checks.remove(&id);
            }
        }
    }
    pub(super) fn register(&mut self, rows: &[Row]) {
        let mut seen = HashSet::new();
        let ids = rows
            .iter()
            .filter(|r| seen.insert(&r.id))
            .map(|r| r.id.clone())
            .collect::<Vec<_>>();
        if ids.len() < 2
            || !rows
                .iter()
                .all(|r| pf7_pull::person(r) == pf7_pull::person(&rows[0]))
        {
            return;
        }
        let ids = Arc::new(ids);
        for id in ids.iter() {
            self.members.insert(id.clone(), ids.clone());
        }
    }
    fn members(&self, id: &str) -> Vec<String> {
        self.members
            .get(id)
            .map(|v| v.as_ref().clone())
            .unwrap_or_else(|| vec![id.to_owned()])
    }
    pub(super) fn batches(&self, ids: &[String]) -> Batches {
        let mut seen = HashSet::new();
        let mut batches = vec![];
        for id in ids {
            if seen.contains(id) {
                continue;
            }
            let batch = self.members(id);
            if !batch.iter().all(|i| ids.contains(i) && !seen.contains(i)) {
                continue;
            }
            seen.extend(batch.iter().cloned());
            batches.push(batch);
        }
        batches
    }
    pub(super) fn expand(&self, ids: &mut HashSet<String>) {
        let extra = ids
            .iter()
            .filter_map(|k| {
                self.members
                    .get(k)
                    .or_else(|| self.members.get(k.strip_prefix('o')?))
            })
            .flat_map(|v| v.iter().cloned())
            .collect::<Vec<_>>();
        ids.extend(extra);
    }
    pub(super) fn advance(&mut self) {
        self.epoch = self.epoch.wrapping_add(1);
    }
    pub(super) fn cancel(&mut self, id: String, withdrawn: bool) {
        self.cancelled
            .insert(id, if withdrawn { "not_taken" } else { "superseded" });
    }
    pub(super) fn outcome(&self, id: &str) -> &'static str {
        self.cancelled.get(id).copied().unwrap_or("not_taken")
    }
    fn lost(&mut self, ids: &[String]) {
        for id in ids {
            for member in self.members(id) {
                self.members.remove(&member);
            }
        }
    }
}
impl Handle {
    /// o1 passes the already assembled members in delivery order.
    #[allow(dead_code)]
    pub(crate) async fn waiting_group(&self, rows: Vec<Row>) {
        let _ = self.tx.send(Msg::Assembled(rows)).await;
    }
    /// c2 marks a resume before or during its take.
    #[allow(dead_code)]
    pub(crate) async fn cancel_resume(&self, id: String, withdrawn: bool) {
        let _ = self.tx.send(Msg::CancelResume(id, withdrawn)).await;
    }
}
impl Agent {
    pub(super) async fn release_late(&mut self, rows: Vec<Taken>) {
        for t in rows {
            let outcome = self.groups.outcome(&t.row.id);
            self.report(
                &Claim {
                    item: t.row.id,
                    claim: t.claim,
                },
                outcome,
                json!({}),
            )
            .await;
        }
    }
    pub(super) async fn cancel_pending_resume(&mut self, id: String, withdrawn: bool) {
        self.groups.cancel(id.clone(), withdrawn);
        self.waiting
            .retain(|w| w.row.id != id || w.row.kind != "resume");
        let mut returned = false;
        for item in std::mem::take(&mut self.offered) {
            if item.resume(&self.name) && item.claim.as_ref().is_some_and(|c| c.item == id) {
                let claim = item.claim.as_ref().unwrap();
                self.report(claim, self.groups.cancelled[&id], json!({}))
                    .await;
                self.forget(item.id).await;
                returned = true;
            } else {
                self.offered.push(item);
            }
        }
        if returned {
            self.pump().await;
        }
    }
    fn take_state(&self) -> String {
        format!(
            "{}|{}|{}",
            self.groups.epoch,
            self.auth.generation,
            self.ready("tg").is_some()
        )
    }
    pub(super) fn remember_back(&mut self, id: &str) {
        if self.groups.back.len() > 5000 {
            self.groups.back.clear()
        }
        let key = self.take_state();
        for id in self.groups.members(id) {
            self.groups.back.insert(id, key.clone());
        }
    }
    pub(super) fn available_groups(&self, ids: Vec<String>, max: usize) -> Vec<String> {
        let state = self.take_state();
        let mut out = vec![];
        for group in self.groups.batches(&ids) {
            if out.len() + group.len() > 100
                || group.iter().any(|id| {
                    self.groups.checks.contains(id)
                        || self.groups.back.get(id) == Some(&state)
                        || self.groups.cancelled.contains_key(id)
                })
            {
                continue;
            }
            out.extend(group);
            if out.len() >= max {
                break;
            }
        }
        out
    }
    pub(super) fn lose_group(&mut self, ids: Vec<String>) {
        self.waiting.retain(|w| !ids.contains(&w.row.id));
        self.groups.lost(&ids);
        if ids.len() > 1 {
            if let Some(m) = &self.deps.member {
                m.pf7_revisit.notify_one();
            }
        }
    }
    pub(super) async fn valid_grants(
        &mut self,
        ids: &[String],
        got: Vec<Prepared>,
        hook: bool,
    ) -> Vec<Prepared> {
        let mut by_id: HashMap<_, _> = got.into_iter().map(|v| (v.row.id.clone(), v)).collect();
        let mut out = vec![];
        for batch in self.groups.batches(ids) {
            let granted = batch
                .iter()
                .filter_map(|id| by_id.remove(id))
                .collect::<Vec<_>>();
            let cancel = batch
                .iter()
                .find_map(|id| self.groups.cancelled.get(id).copied());
            if let Some(outcome) = cancel {
                for grant in granted {
                    self.report(
                        &Claim {
                            item: grant.row.id,
                            claim: grant.claim,
                        },
                        outcome,
                        json!({}),
                    )
                    .await;
                }
                continue;
            }
            let ready = granted.len() == batch.len()
                && granted.iter().all(|v| {
                    !pf7_pull::person(&v.row)
                        && self.wall_allows(false, Some(&v.row.id))
                        && v.r.drop.is_none()
                        && (!hook
                            || (pf7_pull::program(&v.row, now_ms())
                                && !(v.row.kind == "call"
                                    && self
                                        .same_call(v.r.meta["user"].as_str().unwrap_or_default()))))
                });
            if ready {
                out.extend(granted)
            } else {
                self.hand_back(granted).await
            }
        }
        self.hand_back(by_id.into_values().collect()).await;
        out
    }
    pub(super) async fn offer_group(&mut self, items: Vec<Item>) {
        if items.is_empty() {
            return;
        }
        let lead = &items[0];
        let side = self.side(&lead.meta);
        let mut meta = lead.meta.clone();
        meta["did"] = json!(items
            .iter()
            .map(|i| i.key.as_str())
            .collect::<Vec<_>>()
            .join(","));
        let text = items
            .iter()
            .map(|i| i.body.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        let note = json!({"jsonrpc":"2.0","method":"notifications/claude/channel","params":{"meta":meta,"content":text}});
        if items
            .iter()
            .any(|i| self.side(&i.meta) != side || !self.ordinary(i))
            || !self.ready(side).is_some_and(|s| s.try_send(note).is_ok())
        {
            self.watch_capacity(side);
            self.return_items(items).await;
            return;
        }
        self.spend_probe(lead).await;
        self.offer_no += 1;
        self.start_lease(true);
        let ids = items.iter().map(|i| i.id).collect();
        self.offered.extend(items);
        self.mark(ids, "offered").await;
    }
    pub(super) async fn return_items(&mut self, items: Vec<Item>) {
        for row in items {
            if let Some(c) = row.claim {
                self.remember_back(&c.item);
                self.report(&c, "not_taken", json!({})).await;
                self.forget(row.id).await;
            }
        }
    }
    pub(super) async fn store_groups(&mut self, got: Vec<Prepared>) -> Vec<Item> {
        let ids = got.iter().map(|p| p.row.id.clone()).collect::<Vec<_>>();
        let mut grants = got
            .into_iter()
            .map(|p| (p.row.id.clone(), p))
            .collect::<HashMap<_, _>>();
        let mut items = vec![];
        for batch in self.groups.batches(&ids) {
            let prepared = batch.iter().filter_map(|id| grants.remove(id)).collect();
            let rows = self.store_taken(prepared, "queued").await;
            if rows.len() == batch.len() {
                items.extend(rows)
            } else {
                self.return_items(rows).await;
            }
        }
        self.hand_back(grants.into_values().collect()).await;
        items
    }
    /// Return None for an ordinary single delivery. A full stream keeps all members in place.
    pub(super) async fn push_group(&mut self, at: usize) -> Option<bool> {
        let group = self.groups.members.get(&self.waiting[at].row.id)?.clone();
        let members = group
            .iter()
            .filter_map(|id| {
                self.waiting.iter().find(|w| {
                    &w.row.id == id && pf7_pull::person(&w.row) && !self.wall_refused.contains(id)
                })
            })
            .collect::<Vec<_>>();
        if members.len() != group.len() {
            return None;
        }
        let mut meta = members[0].r.meta.clone();
        meta["did"] = json!(group
            .iter()
            .map(|id| format!("o{id}"))
            .collect::<Vec<_>>()
            .join(","));
        let body = members
            .iter()
            .map(|w| w.r.body.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        let note = json!({"jsonrpc":"2.0","method":"notifications/claude/channel","params":{"content":body,"meta":meta}});
        if !self
            .ready("tg")
            .is_some_and(|s| s.try_send(note.clone()).is_ok())
        {
            self.watch_capacity("tg");
            return Some(false);
        }
        let at = now_ms();
        for id in group.iter() {
            let Some(index) = self.waiting.iter().position(|w| &w.row.id == id) else {
                continue;
            };
            let Waiting { row, r } = self.waiting.remove(index);
            pf7_delivery::sent_to_main(&self.name, &row, &r.meta);
            self.adopt_direct(row, r, self.phase == Phase::Turn).await;
            if let Some(d) = self.direct.last_mut() {
                d.note = note.clone();
                d.at = at;
            }
        }
        self.remember_direct_group(group).await;
        Some(true)
    }
}
#[derive(Debug, PartialEq)]
enum Call {
    Wait,
    Open,
    Final(String),
}
fn classify(status: u16, v: &Value, scheduled: bool) -> Call {
    if status == 404 {
        return Call::Final("http_404".into());
    }
    if status != 200 {
        return Call::Wait;
    }
    match v["state"].as_str() {
        Some(s @ ("failed" | "cancelled" | "completed" | "expired")) => Call::Final(s.into()),
        Some("queued" | "accepted" | "running") if scheduled && !v["result"].is_null() => {
            Call::Final("receipted".into())
        }
        Some("queued" | "accepted" | "running") => Call::Open,
        _ => Call::Wait,
    }
}
fn call_id(row: &Row) -> Option<String> {
    match &row.raw["call_id"] {
        Value::String(id) if !id.is_empty() => Some(id.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}
fn delay(ms: u64) -> u64 {
    (ms * 2).min(30_000)
}
// Shared with p1 S14 at merge. Missing evidence never means open.
async fn check_main_call(member: &Member, t: &Taken) -> Call {
    let Some(id) = call_id(&t.row) else {
        return Call::Open;
    };
    let scheduled = t.row.raw["scheduled"] == true || t.row.raw["payload"]["scheduled"] == true;
    let check = if scheduled && schedule_receipt(&member.name, &t.row.id, &id) {
        Call::Final("receipted".into())
    } else {
        let Ok((status, v)) = member
            .get(
                &format!("/v1/calls/{}", encode(&id)),
                Duration::from_secs(2),
            )
            .await
        else {
            return Call::Wait;
        };
        classify(status, &v["data"], scheduled)
    };
    let Call::Final(state) = &check else {
        return check;
    };
    let Ok((status, v)) = member
        .get(
            &format!("/v1/items/{}", encode(&t.row.id)),
            Duration::from_secs(2),
        )
        .await
    else {
        return Call::Wait;
    };
    if status != 404 && (status != 200 || !v["data"].is_object()) {
        return Call::Wait;
    }
    let current = &v["data"];
    if status == 200 && current["state"] == "claimed" && current["claim"]["id"] == t.claim {
        let note = if state == "receipted" {
            format!("Call {id} 已有回執")
        } else {
            format!("Call 已不在（{id}，{state}）")
        };
        member
            .report(&t.row.id, &t.claim, "completed", json!({"note":note}))
            .await;
    }
    check
}
fn schedule_receipt(_agent: &str, _item: &str, _call: &str) -> bool {
    false
}
async fn missing(member: &Arc<Member>, id: &str) -> bool {
    match member
        .get(&format!("/v1/items/{}", encode(id)), Duration::from_secs(3))
        .await
    {
        Ok((404, _)) => true,
        Ok((200, v)) => {
            if let Some(at) = v["data"]["not_before"]
                .as_str()
                .and_then(crate::render::parse_iso)
                .filter(|at| *at > now_ms())
            {
                let member = member.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis((at - now_ms()).max(0) as u64)).await;
                    member.pf7_revisit.notify_one();
                });
            }
            v["data"]["state"] != "waiting"
        }
        _ => false,
    }
}
async fn settle(
    member: &Arc<Member>,
    hook: bool,
    groups: Batches,
    grants: Vec<Taken>,
    tx: mpsc::Sender<Msg>,
) -> Vec<Taken> {
    let mut by_id = grants
        .into_iter()
        .map(|t| (t.row.id.clone(), t))
        .collect::<HashMap<_, _>>();
    let mut accepted = vec![];
    for ids in groups {
        let mut gone = false;
        let mut given = vec![];
        let mut refused = vec![];
        for id in &ids {
            if let Some(t) = by_id.remove(id) {
                given.push(t);
            } else {
                refused.push(id.clone());
            }
        }
        if !hook {
            gone = futures_util::future::join_all(refused.iter().map(|id| missing(member, id)))
                .await
                .into_iter()
                .any(|gone| gone);
        }
        if given.len() == ids.len() {
            let mut pending = given;
            given = vec![];
            let mut ms = 500;
            while !pending.is_empty() {
                let mut again = vec![];
                for t in pending {
                    match check_main_call(member, &t).await {
                        Call::Open => given.push(t),
                        Call::Wait => again.push(t),
                        Call::Final(_) => gone = true,
                    }
                }
                if again.is_empty() {
                    break;
                }
                if gone || tx.is_closed() {
                    given.extend(again);
                    gone = true;
                    break;
                }
                ms = delay(ms);
                tokio::time::sleep(Duration::from_millis(ms)).await;
                pending = again;
            }
        }
        if gone || given.len() != ids.len() {
            if !given.is_empty() {
                let _ = tx.send(Msg::Returned(given[0].row.id.clone())).await;
            }
            for t in given {
                member
                    .report(&t.row.id, &t.claim, "not_taken", json!({}))
                    .await;
            }
            if gone {
                let _ = tx.send(Msg::GroupGone(ids)).await;
            } else if hook && !refused.is_empty() {
                let (m, tx) = (member.clone(), tx.clone());
                tokio::spawn(async move {
                    if futures_util::future::join_all(refused.iter().map(|id| missing(&m, id)))
                        .await
                        .into_iter()
                        .any(|gone| gone)
                    {
                        let _ = tx.send(Msg::GroupGone(ids)).await;
                    }
                });
            }
        } else {
            accepted.extend(given);
        }
    }
    accepted
}
pub(super) async fn receive(
    member: Arc<Member>,
    groups: Batches,
    hook: bool,
    tx: mpsc::Sender<Msg>,
) -> Vec<Taken> {
    let ids = groups.iter().flatten().cloned().collect::<Vec<_>>();
    if ids.is_empty() || ids.len() > 100 || member.reports_pending().await {
        return vec![];
    }
    let late = tx.clone();
    let run = async move {
        let granted = member
            .take(&ids, Duration::from_secs(if hook { 3 } else { 15 }))
            .await;
        let checking = granted
            .iter()
            .any(|t| ids.contains(&t.row.id) && call_id(&t.row).is_some());
        if checking {
            let _ = tx.send(Msg::Checking(ids.clone(), true)).await;
        }
        let items = settle(&member, hook, groups, granted, tx.clone()).await;
        if checking {
            let _ = tx.send(Msg::Checking(ids, false)).await;
        }
        (member, items)
    };
    if !hook {
        return run.await.1;
    }
    let mut task = tokio::spawn(run);
    match tokio::time::timeout(HOOK_TAKE, &mut task).await {
        Ok(Ok((_, got))) => got,
        Ok(Err(_)) => vec![],
        Err(_) => {
            tokio::spawn(async move {
                if let Ok((m, rows)) = task.await {
                    if let Err(err) = late.send(Msg::LateGrants(rows)).await {
                        if let Msg::LateGrants(rows) = err.0 {
                            for t in rows {
                                m.report(&t.row.id, &t.claim, "not_taken", json!({})).await;
                            }
                        }
                    }
                }
            });
            vec![]
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        http::StatusCode,
        routing::{get, post},
        Json, Router,
    };
    struct Server {
        member: Arc<Member>,
        store: Store,
        dir: std::path::PathBuf,
        task: tokio::task::JoinHandle<()>,
    }
    impl Drop for Server {
        fn drop(&mut self) {
            self.task.abort();
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }
    impl Server {
        async fn new(items: Value, current: &str) -> Self {
            let current = current.to_owned();
            let app = Router::new()
                .route(
                    "/v1/members/test/items/take",
                    post(move |Json(b): Json<Value>| async move {
                        assert_eq!(b["wait"], 0);
                        assert_eq!(b["limit"], b["item_ids"].as_array().unwrap().len());
                        Json(json!({"data":{"items":items}}))
                    }),
                )
                .route(
                    "/v1/items/Y",
                    get(move || async move {
                        if current.is_empty() {
                            (StatusCode::NOT_FOUND, Json(json!({})))
                        } else {
                            (
                                StatusCode::OK,
                                Json(json!({"data":{"state":"claimed","claim":{"id":current}}})),
                            )
                        }
                    }),
                )
                .route(
                    "/v1/calls/C",
                    get(|| async { Json(json!({"data":{"state":"cancelled"}})) }),
                );
            let sock = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let net =
                crate::onsen::Net::new(&format!("http://{}", sock.local_addr().unwrap())).unwrap();
            let task = tokio::spawn(async move { axum::serve(sock, app).await.unwrap() });
            let dir = std::env::temp_dir().join(crate::onsen::uuid());
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("fixture"), crate::onsen::uuid()).unwrap();
            let store = Store::open(std::path::Path::new(":memory:")).unwrap();
            let member = Member::new(
                "test",
                "test-connector".into(),
                net,
                dir.join("fixture"),
                store.clone(),
                dir.join("rejected"),
            );
            Self {
                member,
                store,
                dir,
                task,
            }
        }
        async fn reports(&self) -> Vec<Value> {
            self.store
                .call(|db| {
                    let mut q = db.prepare("SELECT body FROM outbox WHERE report=1 ORDER BY id")?;
                    let reports = q
                        .query_map([], |r| {
                            Ok(serde_json::from_str::<Value>(&r.get::<_, String>(0)?).unwrap())
                        })?
                        .collect::<rusqlite::Result<Vec<_>>>()?;
                    Ok(reports)
                })
                .await
                .unwrap()
        }
    }
    async fn actor(s: &Server) -> Handle {
        spawn(
            "test".into(),
            s.store.clone(),
            Deps {
                member: Some(s.member.clone()),
                lab: true,
                ..Default::default()
            },
        )
        .await
        .unwrap()
    }
    fn fixture_row(id: &str, kind: &str) -> Row {
        Row {
            id: id.into(),
            kind: kind.into(),
            version: 1,
            raw: json!({"from":"test","payload":{"text":"go"}}),
        }
    }
    #[tokio::test]
    async fn unbound_report_retries_only_while_still_unbound() {
        let s=Server::new(json!([{"id":"X","from":"test","version":1,"kind":"control","claim":{"id":"first"},"payload":{"text":"go"}}]),"").await;
        let a = actor(&s).await;
        a.hook(HookEvent {
            event: "SessionStart".into(),
            session_id: Some("S".into()),
            ..Default::default()
        })
        .await;
        let mut channel = a.stream("tg", "T".into(), None).await.unwrap();
        a.waiting(vec![fixture_row("X", "control")]).await;
        let msg = tokio::time::timeout(Duration::from_secs(6), channel.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(msg["params"]["meta"]["did"], "oX");
        assert_eq!(a.snapshot().await["offered"], 1);
        s.store.call(|c|c.execute_batch("CREATE TRIGGER reject BEFORE INSERT ON outbox BEGIN SELECT RAISE(FAIL,'disk failure'); END;")).await.unwrap();
        a.tx.send(Msg::OfferExpired(1)).await.unwrap();
        assert_eq!(a.snapshot().await["offered"], 1);
        s.store
            .call(|c| c.execute_batch("DROP TRIGGER reject"))
            .await
            .unwrap();
        a.hook(HookEvent {
            event: "UserPromptSubmit".into(),
            session_id: Some("S".into()),
            prompt_id: Some("P".into()),
            channel_dids: Some(vec!["oX".into()]),
            ..Default::default()
        })
        .await;
        assert_eq!(a.snapshot().await["bound"], 1);
        tokio::time::sleep(Duration::from_millis(1100)).await;
        let reports = s.reports().await;
        assert_eq!(reports.len(), 1);
        assert_eq!(reports[0]["outcome"], "in_session");
    }
    #[tokio::test]
    async fn cancellation_between_take_and_binding_is_final() {
        for (withdrawn, outcome) in [(true, "not_taken"), (false, "superseded")] {
            let s = Server::new(json!([]), "").await;
            let a = actor(&s).await;
            a.hook(HookEvent {
                event: "SessionStart".into(),
                session_id: Some("S".into()),
                ..Default::default()
            })
            .await;
            a.hook(HookEvent {
                event: "UserPromptSubmit".into(),
                session_id: Some("S".into()),
                prompt_id: Some("P".into()),
                ..Default::default()
            })
            .await;
            let row = fixture_row("R", "resume");
            let r = Look {
                owner: None,
                agent: "test".into(),
                access: None,
            }
            .render(&row);
            let grant = Prepared {
                row,
                r,
                claim: "r1".into(),
            };
            let p = Pull {
                ids: vec!["R".into()],
                local: vec![],
                generation: 1,
                session: Some("S".into()),
                prompt: Some("P".into()),
                closing: false,
                check: false,
            };
            a.cancel_resume("R".into(), withdrawn).await;
            let (tx, rx) = oneshot::channel();
            a.tx.send(Msg::Pulled(p, vec![grant], tx)).await.unwrap();
            assert_eq!(rx.await.unwrap(), Answer::Nothing);
            assert_eq!(a.snapshot().await["bound"], 0);
            let reports = s.reports().await;
            assert_eq!(reports.len(), 1);
            assert_eq!(reports[0]["outcome"], outcome);
        }
    }
    #[tokio::test]
    async fn partial_group_gone_returns_only_granted() {
        let s = Server::new(
            json!([{"id":"X","claim":{"id":"first"}},{"id":"other","claim":{"id":"unrequested"}}]),
            "",
        )
        .await;
        let (tx, mut rx) = mpsc::channel(5);
        let got = receive(
            s.member.clone(),
            vec![vec!["X".into(), "Y".into()]],
            true,
            tx,
        )
        .await;
        assert!(got.is_empty());
        assert!(matches!(rx.recv().await, Some(Msg::Returned(_))));
        assert!(matches!(rx.recv().await,Some(Msg::GroupGone(v)) if v==["X","Y"]));
        let r = s.reports().await;
        assert_eq!(r.len(), 1);
        assert_eq!(r[0]["outcome"], "not_taken");
        assert_eq!(r[0]["claim_id"], "first");
    }
    #[tokio::test]
    async fn terminal_call_requires_matching_live_claim() {
        for current in ["second", "replacement"] {
            let s=Server::new(json!([{"id":"X","claim":{"id":"first"}},{"id":"Y","call_id":"C","claim":{"id":"second"}}]),current).await;
            let (tx, _rx) = mpsc::channel(5);
            let got = receive(
                s.member.clone(),
                vec![vec!["X".into(), "Y".into()]],
                false,
                tx,
            )
            .await;
            assert!(got.is_empty());
            let reports = s.reports().await;
            assert_eq!(reports.last().unwrap()["outcome"], "not_taken");
            if current == "second" {
                assert_eq!(reports.len(), 2);
                assert_eq!(reports[0]["outcome"], "completed");
                assert_eq!(reports[0]["note"], "Call 已不在（C，cancelled）");
            } else {
                assert_eq!(reports.len(), 1);
            }
        }
    }
    #[test]
    fn group_selection_and_late_cancellation() {
        let mut groups = Groups::default();
        groups.register(&["X", "Y"].map(|id| Row {
            id: id.into(),
            version: 1,
            kind: "mail".into(),
            raw: json!({}),
        }));
        assert!(groups.batches(&["Y".into()]).is_empty());
        assert_eq!(
            groups.batches(&["Y".into(), "X".into(), "X".into()]),
            [["X", "Y"]]
        );
        groups.cancel("R".into(), true);
        assert_eq!(groups.cancelled["R"], "not_taken");
        groups.cancel("R".into(), false);
        assert_eq!(groups.cancelled["R"], "superseded");
        assert_eq!(
            classify(200, &json!({"state":"running","result":false}), true),
            Call::Final("receipted".into())
        );
        assert_eq!(
            classify(200, &json!({"state":"running"}), false),
            Call::Open
        );
        assert_eq!(classify(500, &json!({}), false), Call::Wait);
        assert_eq!((delay(500), delay(1000), delay(16000)), (1000, 2000, 30000));
    }
}

impl Direct {
    pub(super) fn delivery_tag(&self) -> &str {
        self.note["params"]["meta"]["did"]
            .as_str()
            .unwrap_or(&self.item.key)
    }
}
impl Agent {
    pub(super) async fn restore_direct_groups(&mut self) -> Res<()> {
        let agent = self.name.clone();
        let tags=self.store.call(move|db|{
            let mut q=db.prepare("SELECT DISTINCT json_extract(p.binding,'$.delivery_ids') FROM pf7_ref p JOIN item i ON i.agent=p.agent AND i.key=p.delivery WHERE p.agent=?1 AND i.state='direct' AND json_type(p.binding,'$.delivery_ids')='array'")?;
            let tags=q.query_map([agent],|row|row.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(tags)
        }).await?;
        for raw in tags {
            let ids: Vec<String> = serde_json::from_str(&raw)?;
            let rows = ids
                .iter()
                .filter_map(|id| self.direct.iter().find(|d| &d.row == id))
                .collect::<Vec<_>>();
            if rows.len() != ids.len() || rows.len() < 2 {
                continue;
            }
            let mut note = rows[0].note.clone();
            note["params"]["meta"]["did"] = json!(rows
                .iter()
                .map(|d| d.item.key.as_str())
                .collect::<Vec<_>>()
                .join(","));
            note["params"]["content"] = json!(rows
                .iter()
                .filter_map(|d| d.note["params"]["content"].as_str())
                .collect::<Vec<_>>()
                .join("\n"));
            let at = rows[0].at;
            let group = Arc::new(ids);
            for d in &mut self.direct {
                if group.contains(&d.row) {
                    self.groups.members.insert(d.row.clone(), group.clone());
                    d.note = note.clone();
                    d.at = at;
                }
            }
        }
        Ok(())
    }
    async fn remember_direct_group(&self, ids: Arc<Vec<String>>) {
        let agent = self.name.clone();
        if self.store.call(move|db|{
            let tx=db.transaction()?;
            let tags=json!(ids.as_ref()).to_string();
            for id in ids.iter(){
                tx.execute("UPDATE pf7_ref SET binding=json_set(binding,'$.delivery_ids',json(?3)) WHERE agent=?1 AND item=?2",rusqlite::params![agent,id,tags])?;
            }
            tx.commit()
        }).await.is_err(){tracing::error!("{}: failed to remember grouped delivery ids",self.name);}
    }
}
