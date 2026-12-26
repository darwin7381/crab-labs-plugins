//! One ordinary offer at a time. A pending take retains the generation,
//! session, live GET and wall state that authorized it.
use super::*;
use std::collections::HashSet;

#[derive(Default)]
pub(super) struct Offers {
    capacity: HashSet<u64>,
    stamp: Option<Stamp>,
    at: i64,
    ready_since: Option<i64>,
    retried: HashSet<(u64, i64)>,
    pub(super) in_flight: HashSet<String>,
    pub(super) pending_local: HashSet<i64>,
}
#[derive(PartialEq, Debug)]
struct Stamp {
    generation: u64,
    session: Option<String>,
    stream: u64,
    wall_epoch: u64,
    last_turn: Option<i64>,
}
#[derive(PartialEq, Debug)]
enum Expiry {
    Wait(i64),
    Again(&'static str),
    Stuck(bool),
    Hold,
}

fn local_expiry(
    now: i64,
    since: i64,
    lease: i64,
    limit: i64,
    again: bool,
    ready: bool,
    held: bool,
    walled: bool,
    personal: bool,
) -> Expiry {
    let age = now.saturating_sub(since);
    if ready && !again && age > lease && age <= limit {
        return Expiry::Again("offer_untaken");
    }
    if age > limit {
        if held {
            return if walled && !personal {
                Expiry::Again("probe_untaken")
            } else {
                Expiry::Hold
            };
        }
        return Expiry::Stuck(ready && !again);
    }
    let next = if ready && !again {
        lease.min(limit)
    } else {
        limit
    };
    Expiry::Wait(next.saturating_sub(age).saturating_add(1).max(1))
}
impl Agent {
    fn stream_number(&self, side: &str) -> Option<u64> {
        let open = self.ready(side)?;
        self.streams
            .values()
            .find(|v| v.3.same_channel(&open))
            .map(|v| v.0)
    }
    fn stamp(&self, side: &str) -> Option<Stamp> {
        Some(Stamp {
            generation: self.auth.generation,
            session: self.session.clone(),
            stream: self.stream_number(side)?,
            wall_epoch: self.wall.epoch,
            last_turn: self.last_turn.as_ref().map(|t| t.2),
        })
    }
    pub(super) fn record_take(&mut self, ids: &[String]) {
        self.offers.stamp = self
            .waiting
            .iter()
            .find(|w| ids.contains(&w.row.id))
            .and_then(|w| self.stamp(self.side(&w.r.meta)));
        self.index_flight(ids);
        self.offers.in_flight.extend(ids.iter().cloned());
    }
    pub(super) fn ordinary(&self, i: &Item) -> bool {
        self.for_gen(i)
            && i.owns()
            && !self.offers.pending_local.contains(&i.id)
            && i.meta["cancelling"] != true
            && i.meta["clear_quiet"] != true
            && i.meta["reason"] != "stop_failure_cap"
            && i.meta["fail_retry_at"]
                .as_i64()
                .is_none_or(|t| t <= now_ms())
            && self.ready(self.side(&i.meta)).is_some()
            && self.wall_allows(
                i.from_owner,
                Some(i.claim.as_ref().map_or(i.key.as_str(), |c| c.item.as_str())),
            )
            && (!(i.meta["task_checks"].is_array() || i.kind == "keepwarm") || !self.active_wall())
    }
    pub(super) async fn finish_take(&mut self, ids: Vec<String>, got: Vec<Prepared>) {
        self.claiming = false;
        for id in &ids {
            self.offers.in_flight.remove(id);
        }
        self.refresh_wall().await;
        let stamp = self.offers.stamp.take();
        let got = self.valid_grants(&ids, got, false).await;
        if got.is_empty() {
            return;
        }
        let valid = stamp.is_some()
            && self.phase == Phase::Idle
            && !self.stalled
            && self.offered.is_empty()
            && now_ms() >= self.auth.hold_until
            && got.iter().all(|r| {
                self.stamp(self.side(&r.r.meta)) == stamp
                    && self.allowed(false, Some(&r.row.id))
                    && !pf7_pull::person(&r.row)
            });
        if !valid {
            self.hand_back(got).await;
            return;
        }
        let mut items = self.store_groups(got).await;
        if items.len() > 1 {
            self.offer_group(items).await;
            return;
        }
        if let Some(item) = items.pop() {
            self.offer(item).await
        }
        self.queued.extend(items);
    }
    pub(super) fn watch_capacity(&mut self, role: &str) {
        let (Some(tx), Some(n)) = (self.ready(role), self.stream_number(role)) else {
            return;
        };
        if !self.offers.capacity.insert(n) {
            return;
        }
        let me = self.tx.clone();
        tokio::spawn(async move {
            drop(tx.reserve_owned().await);
            let _ = me.send(Msg::Capacity(n)).await;
        });
    }
    pub(super) fn capacity_ready(&mut self, n: u64) {
        self.offers.capacity.remove(&n);
        self.groups.advance();
    }
    pub(super) fn observe_ready(&mut self) {
        if self.phase != Phase::Idle || self.active_wall() || self.ready("tg").is_none() {
            self.offers.ready_since = None;
        } else if self.offers.ready_since.is_none() {
            self.offers.ready_since = Some(now_ms());
            if self.deps.member.is_none() && self.offered.first().is_some_and(|i| i.claim.is_none())
            {
                self.offer_no += 1;
                self.arm_expiry(self.lease().saturating_add(1));
            }
        }
    }
    fn lease(&self) -> i64 {
        self.deps
            .settings
            .as_ref()
            .and_then(|a| a.lanes_offer_lease_ms)
            .unwrap_or(20_000)
    }
    fn arm_expiry(&self, ms: i64) {
        let (no, tx) = (self.offer_no, self.tx.clone());
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(ms.max(0) as u64)).await;
            let _ = tx.send(Msg::OfferExpired(no)).await;
        });
    }
    pub(super) fn start_lease(&mut self, claimed: bool) {
        self.offers.at = now_ms();
        if claimed {
            self.arm_expiry(CLAIM_WAIT.as_millis() as i64)
        } else if self.deps.member.is_none() {
            self.arm_expiry(self.lease().saturating_add(1))
        }
    }
    pub(super) async fn expire(&mut self, no: u64) {
        if no != self.offer_no || self.offered.is_empty() {
            return;
        }
        let item = &self.offered[0];
        if let Some(claim) = &item.claim {
            if !item.owns()
                || item.meta["pendingSwitch"] == true
                || item.meta["unrenewed"] == true
                || item.meta["main_call_check"] == true
            {
                return;
            }
            let superseded = item.resume(&self.name)
                && self.phase != Phase::Turn
                && !self.offers.in_flight.contains(&claim.item);
            let outcome = if superseded {
                "superseded"
            } else {
                "not_taken"
            };
            if let Some(m) = &self.deps.member {
                if !m.expire_offer(&claim.item, &claim.claim, outcome).await {
                    self.arm_expiry(1000);
                    return;
                }
            }
            let item = self.offered.remove(0);
            let rest = std::mem::take(&mut self.offered);
            self.return_items(rest).await;
            if !superseded && item.resume(&self.name) {
                self.release_resume(&item).await;
                self.mark(vec![item.id], "done").await;
            } else {
                self.forget(item.id).await;
            }
            return;
        }
        if self.deps.member.is_some() {
            return;
        }
        let now = now_ms();
        let held = self.active_wall();
        let ready =
            !held && self.phase == Phase::Idle && self.ready(self.side(&item.meta)).is_some();
        let since = self.auth.last_event.max(self.offers.at).max(if ready {
            self.offers.ready_since.unwrap_or(0)
        } else {
            0
        });
        let limit = self
            .deps
            .settings
            .as_ref()
            .and_then(|a| a.lanes_main_stuck_ms)
            .unwrap_or(600_000);
        let key = (self.auth.generation, item.id);
        let reason = match local_expiry(
            now,
            since,
            self.lease(),
            limit,
            self.offers.retried.contains(&key),
            ready,
            held,
            self.wall_since.is_some(),
            item.meta["person_wall_offer"] == true,
        ) {
            Expiry::Wait(ms) => {
                self.arm_expiry(ms);
                return;
            }
            Expiry::Hold => return,
            Expiry::Again(reason) => reason,
            Expiry::Stuck(again) => {
                self.stalled = true;
                let mins = (((now - since) + 30_000) / 60_000).max(1);
                let queued = self.queued.len() + self.offered.len();
                let action = if again {
                    "我再交給它一次"
                } else {
                    "已經再交給它一次，還是沒有被接手"
                };
                self.owner_notice(format!("主線疑似卡死：交給它的訊息 {mins} 分鐘沒有被接手（行程還活著，但沒有開始新的回合）。有 {queued} 則訊息等它，{action}。"));
                if !again {
                    return;
                }
                "stuck_unbound"
            }
        };
        let mut row = self.offered.remove(0);
        if reason != "probe_untaken" {
            self.offers.retried.retain(|v| v.0 == key.0);
            self.offers.retried.insert(key);
        }
        if !row.meta.is_object() {
            row.meta = json!({})
        }
        if !matches!(row.meta["reason"].as_str(), Some("interrupted" | "batched")) {
            row.meta["reason"] = json!(reason)
        }
        let (id, meta) = (row.id, row.meta.to_string());
        if self
            .store
            .call(move |db| {
                db.execute(
                    "UPDATE item SET meta=?1,state='queued' WHERE id=?2 AND state='offered'",
                    rusqlite::params![meta, id],
                )
            })
            .await
            .is_ok_and(|n| n == 1)
        {
            self.queued.push_front(row);
        } else {
            self.offered.push(row);
            self.arm_expiry(1000);
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn strict_lease_and_stuck_do_not_make_a_third_offer() {
        let since = 1000.max(3000).max(9000);
        let step = |time, retried| {
            local_expiry(
                time, since, 20000, 600000, retried, true, false, false, false,
            )
        };
        assert_eq!(step(29000, false), Expiry::Wait(1));
        assert_eq!(step(29001, false), Expiry::Again("offer_untaken"));
        assert_eq!(step(609001, true), Expiry::Stuck(false));
        for own in [true, false] {
            assert_eq!(
                local_expiry(600001, 0, 20000, 600000, false, false, true, true, own),
                if own {
                    Expiry::Hold
                } else {
                    Expiry::Again("probe_untaken")
                }
            );
        }
    }
}
