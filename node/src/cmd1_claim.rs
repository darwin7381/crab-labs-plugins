//! A5. A local command owns its claim independently of the main conversation.
//! Hand the last report to the existing outbox in the same transaction that
//! retires the claim. A crash before that point leaves a claim to cut.
use super::Ctl;
use crate::{
    agent::Msg,
    now_ms,
    onsen::{encode, iso, Ack, Row},
    Res,
};
use futures_util::FutureExt;
use rusqlite::{params, Transaction};
use serde_json::json;
use std::{
    collections::BTreeMap,
    future::Future,
    panic::AssertUnwindSafe,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tokio::sync::mpsc;

#[derive(Default)]
pub(super) struct Book {
    held: Mutex<BTreeMap<String, String>>,
    closing: Mutex<BTreeMap<String, String>>,
}
pub fn held(ctl: Option<&Ctl>) -> Vec<String> {
    ctl.map(|c| {
        c.state
            .claims
            .held
            .lock()
            .unwrap()
            .keys()
            .cloned()
            .collect()
    })
    .unwrap_or_default()
}
pub fn ack(ctl: Option<&Ctl>, ack: &Ack) {
    if let Some(c) = ctl.filter(|_| ack.outcome == "completed") {
        let mut map = c.state.claims.closing.lock().unwrap();
        if map.get(&ack.item) == Some(&ack.claim) {
            map.remove(&ack.item);
        }
    }
}
pub(super) fn owned(ctl: &Ctl, item: &str) -> bool {
    let book = &ctl.state.claims;
    book.held.lock().unwrap().contains_key(item) || book.closing.lock().unwrap().contains_key(item)
}

fn write(
    tx: &Transaction,
    member: &str,
    item: &str,
    claim: &str,
    outcome: &str,
    ids: &[String],
) -> rusqlite::Result<()> {
    let now = now_ms();
    let mut body = json!({"claim_id":claim,"outcome":outcome,"at":iso(now)});
    if outcome == "completed" && !ids.is_empty() {
        body["response_message_ids"] = json!(ids);
    }
    let path = format!("/v1/items/{}/report", encode(item));
    let key = format!("ir:{}:{}:{outcome}", encode(item), encode(claim));
    tx.execute("INSERT INTO outbox(agent,report,method,path,body,idem,created) VALUES(?1,1,'PUT',?2,?3,?4,?5)",params![member,path,body.to_string(),key,now])?;
    Ok(())
}

pub async fn recover(ctl: Option<&Ctl>) -> Res<()> {
    let Some(ctl) = ctl else { return Ok(()) };
    let (agent, member) = (ctl.state.name.clone(), ctl.agent.clone());
    ctl.state
        .store
        .call(move |db| {
            let tx = db.transaction()?;
            {
                let mut q = tx.prepare("SELECT item, claim_id FROM cmd1_claim WHERE agent=?1")?;
                let mut rows = q.query([&agent])?;
                while let Some(r) = rows.next()? {
                    write(
                        &tx,
                        &member,
                        r.get_ref(0)?.as_str()?,
                        r.get_ref(1)?.as_str()?,
                        "cut",
                        &[],
                    )?;
                }
            }
            tx.execute("DELETE FROM cmd1_claim WHERE agent=?1", [agent])?;
            tx.commit()
        })
        .await?;
    ctl.state.member.kick.notify_one();
    Ok(())
}

pub struct Switch {
    ctl: Arc<Ctl>,
    tx: mpsc::Sender<Msg>,
    item: String,
    claim: String,
    control: bool,
    pending: AtomicBool,
    replies: Mutex<Vec<String>>,
}

impl Switch {
    pub(super) async fn take(
        ctl: &Arc<Ctl>,
        tx: &mpsc::Sender<Msg>,
        row: &Row,
    ) -> Option<Arc<Self>> {
        let member = &ctl.state.member;
        let granted = member
            .take(std::slice::from_ref(&row.id), Duration::from_millis(15_000))
            .await
            .into_iter()
            .find(|t| t.row.id == row.id)?;
        let (agent, item, claim) = (
            ctl.state.name.clone(),
            row.id.clone(),
            granted.claim.clone(),
        );
        if ctl
            .state
            .store
            .call(move |db| {
                db.execute(
                    "INSERT OR REPLACE INTO cmd1_claim(agent,item,claim_id) VALUES(?1,?2,?3)",
                    params![agent, item, claim],
                )
            })
            .await
            .is_err()
        {
            member
                .report(&row.id, &granted.claim, "not_taken", json!({}))
                .await;
            return None;
        }
        ctl.state
            .claims
            .held
            .lock()
            .unwrap()
            .insert(row.id.clone(), granted.claim.clone());
        let switch = Arc::new(Self {
            ctl: ctl.clone(),
            tx: tx.clone(),
            item: row.id.clone(),
            claim: granted.claim,
            control: row.kind == "control",
            pending: AtomicBool::new(false),
            replies: Mutex::default(),
        });
        let _ = tx.send(Msg::CommandDone(Vec::new())).await;
        let at = granted.row.raw["claim"]["taken_at"]
            .as_str()
            .and_then(crate::render::parse_iso)
            .unwrap_or_else(now_ms);
        let delay = (at + 20_000 - now_ms()).max(0) as u64;
        let weak = Arc::downgrade(&switch);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(delay)).await;
            if let Some(s) = weak.upgrade() {
                s.expire().await;
            }
        });
        Some(switch)
    }

    pub fn pending(&self) -> bool {
        self.pending.load(Ordering::Acquire)
    }
    pub(super) fn reply(&self, id: String) {
        let mut ids = self.replies.lock().unwrap();
        if !ids.contains(&id) {
            ids.push(id)
        }
    }

    // This bit belongs to the shared object, even if the handler has cloned it.
    pub fn switch_result(self: &Arc<Self>, verified: impl Future<Output = bool> + Send + 'static) {
        if self.pending.swap(true, Ordering::AcqRel) {
            return;
        }
        let this = self.clone();
        tokio::spawn(async move {
            if !this.transition(true, "deferred").await {
                return;
            }
            let applied = AssertUnwindSafe(verified)
                .catch_unwind()
                .await
                .unwrap_or(false);
            this.finish(applied || !this.control).await;
        });
    }

    pub(super) async fn settled(&self, handled: bool) {
        if !self.pending() {
            self.finish(handled).await;
        }
    }
    async fn expire(&self) {
        if !self.pending() {
            self.transition(false, "not_taken").await;
        }
    }
    async fn finish(&self, done: bool) {
        self.transition(false, if done { "completed" } else { "not_applied" })
            .await;
    }

    async fn transition(&self, waiting: bool, outcome: &'static str) -> bool {
        let ctl = &self.ctl;
        let (agent, member, item, claim, control) = (
            ctl.state.name.clone(),
            ctl.agent.clone(),
            self.item.clone(),
            self.claim.clone(),
            self.control,
        );
        let book = &ctl.state.claims;
        if book.held.lock().unwrap().get(&item) != Some(&claim) {
            return false;
        }
        if outcome == "completed" {
            book.closing
                .lock()
                .unwrap()
                .insert(item.clone(), claim.clone());
        }
        let ids = self.replies.lock().unwrap().clone();
        let result = ctl
            .state
            .store
            .call(move |db| {
                let tx = db.transaction()?;
                let changed = if waiting {
                    tx.execute(
                        "UPDATE cmd1_claim SET pending_switch=?4
                     WHERE agent=?1 AND item=?2 AND claim_id=?3 AND pending_switch IS NULL",
                        params![
                            agent,
                            item,
                            claim,
                            if control { "control" } else { "command" }
                        ],
                    )?
                } else {
                    tx.execute(
                        "DELETE FROM cmd1_claim WHERE agent=?1 AND item=?2 AND claim_id=?3
                     AND (?4 OR pending_switch IS NULL)",
                        params![agent, item, claim, outcome != "not_taken"],
                    )?
                };
                if changed == 0 {
                    return Ok(false);
                }
                if !waiting || control {
                    write(&tx, &member, &item, &claim, outcome, &ids)?;
                }
                tx.commit()?;
                Ok(true)
            })
            .await;
        if !matches!(result, Ok(true)) {
            if outcome == "completed" {
                let mut closing = book.closing.lock().unwrap();
                if closing.get(&self.item) == Some(&self.claim) {
                    closing.remove(&self.item);
                }
            }
            if let Err(e) = result {
                tracing::error!("{}: command report could not be stored: {e}", ctl.agent);
            }
            return false;
        }
        if !waiting {
            {
                let mut held = book.held.lock().unwrap();
                if held.get(&self.item) == Some(&self.claim) {
                    held.remove(&self.item);
                }
            }
            let _ = self.tx.send(Msg::CommandDone(Vec::new())).await;
        }
        ctl.state.member.kick.notify_one();
        true
    }
}

#[cfg(test)]
mod tests {
    use super::super::fixtures::{row, Fixture};
    use super::*;
    #[tokio::test]
    async fn verification_outlives_the_twenty_second_unbound_clock() {
        for control in [false, true] {
            let f = Fixture::new().await;
            let mut r = row("17", "/model opus");
            if control {
                r.kind = "control".into()
            }
            f.grant("17", "orig");
            let (tx, mut rx) = mpsc::channel(8);
            let s = Switch::take(&f.ctl, &tx, &r).await.unwrap();
            let (done, verified) = tokio::sync::oneshot::channel();
            s.clone()
                .switch_result(async move { verified.await.unwrap_or(false) });
            s.settled(true).await;
            assert!(s.pending());
            s.expire().await; // the 20 s tick
            assert_eq!(held(Some(&f.ctl)), ["17"]);
            drop(done); // rejection at 31 s
            drop(s);
            drop(tx);
            while rx.recv().await.is_some() {}
            assert_eq!(
                f.outcomes().await,
                if control {
                    vec!["deferred", "not_applied"]
                } else {
                    vec!["completed"]
                }
            );
            for v in f.reports().await {
                assert_eq!(v["claim_id"], "orig")
            }
        }
    }
    #[tokio::test]
    async fn old_verification_cannot_close_another_claim_and_restart_cuts_unfinished() {
        let f = Fixture::new().await;
        let r = row("17", "/model opus");
        let (tx, _rx) = mpsc::channel(8);
        f.grant("17", "a");
        let old = Switch::take(&f.ctl, &tx, &r).await.unwrap();
        assert!(old.transition(true, "deferred").await);
        f.grant("17", "b");
        let new = Switch::take(&f.ctl, &tx, &r).await.unwrap();
        old.finish(true).await;
        assert!(f.outcomes().await.is_empty());
        assert!(new.transition(true, "deferred").await);
        recover(Some(&f.ctl)).await.unwrap();
        assert_eq!(f.outcomes().await, ["cut"]);
        assert_eq!(f.reports().await[0]["claim_id"], "b");
    }
}
