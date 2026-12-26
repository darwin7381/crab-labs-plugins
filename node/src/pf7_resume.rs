//! A resume can be named after the old release was spooled. Its next
//! claim belongs to the prompt that actually received the text.
use super::*;
use std::collections::HashSet;
#[derive(serde::Serialize, Deserialize, Clone, Debug, PartialEq)]
struct Receipt {
    key: String,
    session: String,
    prompt: Option<String>,
    waiting: bool,
    terminal: Option<(String, Value)>,
    stop: Option<Value>,
    #[serde(default)]
    text: Option<String>,
}
impl Receipt {
    fn replay(&self) -> Option<(&str, Value)> {
        if let Some((outcome, fields)) = &self.terminal {
            return Some((outcome, fields.clone()));
        }
        self.stop.as_ref().map(|v| ("completed", v.clone()))
    }
    fn bind(&mut self, session: &str, prompt: &str, ids: &HashSet<String>, id: &str) -> bool {
        if self.prompt.is_some()
            || self.session != session
            || !(ids.contains(&self.key) || ids.contains(id))
        {
            return false;
        }
        self.prompt = Some(prompt.into());
        self.waiting = false;
        true
    }
    fn end(&mut self, session: &str, prompt: &str, why: &str, fields: Value) -> bool {
        if self.session != session || self.prompt.as_deref() != Some(prompt) {
            return false;
        }
        if why == "stop" {
            self.stop = Some(fields)
        } else {
            self.terminal = Some((why.into(), fields))
        }
        true
    }
}
#[derive(Default)]
pub(super) struct Receipts {
    rows: HashMap<String, Receipt>,
    asking: HashSet<String>,
}
pub(crate) enum Retake {
    Granted(String),
    Gone,
    Claimed,
    Later,
}
impl Agent {
    pub(super) async fn reload_receipts(&mut self) -> Res<()> {
        let agent = self.name.clone();
        let rows = self
            .store
            .call(move |db| {
                let mut q = db.prepare("SELECT item, receipt FROM pf7_resume WHERE agent=?1")?;
                let rows = q
                    .query_map([agent], |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                Ok(rows)
            })
            .await?;
        self.receipts.rows.clear();
        self.receipts.asking.clear();
        for (id, text) in rows {
            self.receipts.rows.insert(id, serde_json::from_str(&text)?);
        }
        let missing = self
            .receipts
            .rows
            .iter()
            .filter(|(_, r)| r.text.is_none())
            .map(|(id, r)| (id.clone(), r.key.clone()))
            .collect::<Vec<_>>();
        for (id, key) in missing {
            let (agent, item) = (self.name.clone(), id.clone());
            let text=self.store.call(move|db|db.query_row(
                "SELECT body FROM item WHERE agent=?1 AND (onsen_item=?2 OR key=?3) AND body!='' ORDER BY (onsen_item=?2) DESC,id DESC LIMIT 1",
                rusqlite::params![agent,item,key],|r|r.get::<_,String>(0)).optional()).await?;
            if let Some(text) = text {
                self.receipts.rows.get_mut(&id).unwrap().text = Some(text);
                self.save_receipt(&id).await;
            }
        }
        Ok(())
    }
    async fn save_receipt(&self, id: &str) {
        let (agent, id, data) = (
            self.name.clone(),
            id.to_owned(),
            self.receipts.rows.get(id).map(|r| json!(r).to_string()),
        );
        if self
            .store
            .call(move |db| match data {
                Some(data) => db.execute(
                    "INSERT OR REPLACE INTO pf7_resume(agent,item,receipt) VALUES(?1,?2,?3)",
                    rusqlite::params![agent, id, data],
                ),
                None => db.execute(
                    "DELETE FROM pf7_resume WHERE agent=?1 AND item=?2",
                    rusqlite::params![agent, id],
                ),
            })
            .await
            .is_err()
        {
            tracing::error!("{}: resume receipt could not be stored", self.name)
        }
    }
    pub(super) async fn release_resume(&mut self, row: &Item) {
        let (Some(c), Some(session)) = (&row.claim, &self.session) else {
            return;
        };
        if !row.resume(&self.name) {
            return;
        }
        self.receipts
            .rows
            .entry(c.item.clone())
            .or_insert_with(|| Receipt {
                key: row.key.clone(),
                session: session.clone(),
                prompt: None,
                terminal: None,
                stop: None,
                text: Some(row.body.clone()),
                waiting: false,
            });
        self.save_receipt(&c.item).await;
    }
    pub(super) async fn named_resumes(&mut self, ids: &HashSet<String>) {
        let (Some(session), Some(prompt)) = (&self.session, &self.turn) else {
            return;
        };
        let mut changed = vec![];
        // The release report can still be ahead of a named prompt.
        for row in self.queued.iter().chain(&self.offered) {
            if row.resume(&self.name)
                && row.named(ids)
                && !row.owns()
                && row.meta["awaiting_input"] == true
                && row.meta["cancelling"] != true
                && self.for_gen(row)
            {
                if let Some(id) = row.ref_ids().next() {
                    self.receipts
                        .rows
                        .entry(id.into())
                        .or_insert_with(|| Receipt {
                            key: row.key.clone(),
                            session: session.clone(),
                            prompt: None,
                            terminal: None,
                            stop: None,
                            waiting: false,
                            text: Some(row.body.clone()),
                        });
                }
            }
        }
        for (id, r) in &mut self.receipts.rows {
            if r.bind(session, prompt, ids, id) {
                changed.push(id.clone())
            }
        }
        for id in changed {
            self.waiting.retain(|w| w.row.id != id);
            self.save_receipt(&id).await;
        }
    }
    pub(super) async fn end_receipts(&mut self, why: &str, fields: Value) {
        let (Some(session), Some(prompt)) = (&self.session, &self.turn) else {
            return;
        };
        let mut changed = vec![];
        for (id, r) in &mut self.receipts.rows {
            if r.end(session, prompt, why, fields.clone()) {
                changed.push(id.clone())
            }
        }
        for id in changed {
            self.save_receipt(&id).await
        }
    }
    pub(super) async fn receipt_listed(&mut self, row: &Row) -> bool {
        let Some(r) = self.receipts.rows.get_mut(&row.id) else {
            return false;
        };
        if let Some(text) = row.raw["payload"]["text"]
            .as_str()
            .filter(|s| !s.is_empty())
        {
            r.text = Some(text.into())
        }
        if r.prompt.is_none() {
            self.save_receipt(&row.id).await;
            return false;
        }
        if r.waiting {
            r.waiting = false;
            self.save_receipt(&row.id).await
        }
        true
    }
    pub(super) async fn retry_receipts(&mut self) {
        let Some(member) = &self.deps.member else {
            return;
        };
        if self.receipts.rows.is_empty() || !self.receipts.asking.is_empty() {
            return;
        }
        if member.reports_pending().await {
            if self
                .receipts
                .rows
                .values()
                .any(|r| r.prompt.is_some() && !r.waiting)
                && !self.waking
            {
                self.waking = true;
                self.wake_in(Duration::from_millis(1000));
            }
            return;
        }
        let ready = self
            .receipts
            .rows
            .iter()
            .filter(|(id, r)| {
                r.prompt.is_some() && !r.waiting && !self.receipts.asking.contains(*id)
            })
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        for id in ready {
            if self.finished.contains_key(&id) || self.closing.contains_key(&id) {
                self.receipts.rows.remove(&id);
                self.save_receipt(&id).await;
                continue;
            }
            self.receipts.asking.insert(id.clone());
            let (tx, member) = (self.tx.clone(), member.clone());
            tokio::spawn(async move {
                let got = member.take(std::slice::from_ref(&id), HOOK_TAKE).await;
                let outcome = if let Some(g) = got.into_iter().find(|t| t.row.id == id) {
                    Retake::Granted(g.claim)
                } else {
                    match member
                        .get(
                            &format!("/v1/items/{}", crate::onsen::encode(&id)),
                            Duration::from_secs(3),
                        )
                        .await
                    {
                        Ok((404, _)) => Retake::Gone,
                        Ok((200, j)) if j["data"]["state"] == "claimed" => Retake::Claimed,
                        Ok((200, j))
                            if j["data"]["state"].is_string()
                                && j["data"]["state"] != "waiting" =>
                        {
                            Retake::Gone
                        }
                        _ => Retake::Later,
                    }
                };
                let _ = tx.send(Msg::Resume(id, outcome)).await;
            });
            break;
        }
    }
    pub(super) async fn retaken(&mut self, id: String, outcome: Retake) {
        self.receipts.asking.remove(&id);
        let Some(r) = self.receipts.rows.get_mut(&id) else {
            return;
        };
        match outcome {
            Retake::Later => {
                self.wake_in(Duration::from_secs(1));
                return;
            }
            Retake::Claimed => {
                r.waiting = true;
                self.save_receipt(&id).await;
                self.retry_receipts().await;
                return;
            }
            Retake::Gone => {}
            Retake::Granted(claim) => {
                let saved = r.clone();
                let c = Claim {
                    item: id.clone(),
                    claim: claim.clone(),
                };
                self.report(&c, "in_session", json!({"session_id":"main"}))
                    .await;
                if let Some((end, fields)) = saved.replay() {
                    self.report(&c, end, fields).await;
                    if end == "completed" {
                        self.closing.insert(id.clone(), claim);
                    }
                } else if self.session == Some(saved.session) && self.turn == saved.prompt {
                    let (name, key, row, cl) =
                        (self.name.clone(), saved.key.clone(), id.clone(), claim);
                    let stored = self
                        .store
                        .call(move |db| {
                            db.execute(
                                "UPDATE item SET state='bound',claim=?3 WHERE agent=?1 AND key=?2",
                                rusqlite::params![name, key, cl],
                            )?;
                            db.query_row(
                                "SELECT id,body,meta FROM item WHERE agent=?1 AND key=?2",
                                rusqlite::params![name, key],
                                |r| {
                                    Ok(Item {
                                        id: r.get(0)?,
                                        key: key.clone(),
                                        body: r.get(1)?,
                                        meta: serde_json::from_str(&r.get::<_, String>(2)?)
                                            .unwrap_or_default(),
                                        tries: 0,
                                        claim: Some(Claim {
                                            item: row.clone(),
                                            claim: cl.clone(),
                                        }),
                                        from_owner: false,
                                        kind: "resume".into(),
                                    })
                                },
                            )
                        })
                        .await;
                    if let Ok(item) = stored {
                        self.bound.retain(|i| i.key != item.key);
                        self.record_bindings(std::slice::from_ref(&item)).await;
                        self.bound.push(item)
                    } else {
                        self.report(&c, "cut", json!({})).await
                    }
                } else {
                    self.report(&c, "cut", json!({})).await
                }
            }
        }
        self.receipts.rows.remove(&id);
        self.save_receipt(&id).await;
        self.retry_receipts().await;
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn late_claim_stays_with_first_prompt_and_terminal_precedes_stop() {
        let mut r = Receipt {
            key: "oR".into(),
            session: "A".into(),
            prompt: None,
            waiting: true,
            terminal: None,
            stop: None,
            text: None,
        };
        let ids = HashSet::from(["R".into()]);
        assert!(!r.bind("B", "P", &ids, "R"));
        assert!(r.bind("A", "P", &ids, "R"));
        assert!(!r.waiting);
        assert!(!r.bind("A", "Q", &ids, "R"));
        assert!(r.end("A", "P", "stop", json!({"response_message_ids":["s"]})));
        assert!(!r.end("A", "Q", "cut", json!({})));
        assert_eq!(r.replay().unwrap().0, "completed");
        r.end("A", "P", "cut", json!({"half_done":true}));
        assert_eq!(r.replay().unwrap().0, "cut");
        assert_eq!(serde_json::from_value::<Receipt>(json!(r)).unwrap(), r);
    }
}
