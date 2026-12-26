//! Private notice bodies are supplied by a separate outbox. The item, turn
//! evidence, and public views contain only the label or a watch title.
use super::*;
use std::os::unix::fs::OpenOptionsExt;

#[derive(Default)]
pub(super) struct Private {
    bodies: HashMap<String, String>,
    views: HashMap<String, Value>,
}
pub(super) fn label(kind: &str) -> bool {
    matches!(
        kind,
        "watch_keep" | "peer_delivery_failed" | "message_refused"
    )
}
fn title(id: &str, body: &str, deadline: Option<i64>) -> Value {
    let title = if body.starts_with("watch_keep「") || body.starts_with("watch_keep 已") {
        String::from_utf16_lossy(
            &body
                .split('\n')
                .next()
                .unwrap_or("")
                .encode_utf16()
                .take(180)
                .collect::<Vec<_>>(),
        )
        .replace('｜', "│")
    } else {
        "watch_keep 已結束".into()
    };
    json!({"what":format!("{title}，請查看觸發結果並跟進：watch_keep(action=\"result\", id={})",json!(id)),"deadline":deadline})
}
fn notice(key: String, kind: String, body: String) -> NewItem {
    NewItem {
        key,
        meta: json!({"chat_id":"lanes","user":"lanes","user_id":"lanes","via":"lanes","kind":kind,"no_reply":"true"}),
        kind,
        body,
    }
}

// No command line contains the outbox key. This is only called by the
// outbox reader, outside the agent actor.
async fn delay_id(key: &str) -> Option<String> {
    use std::process::Stdio;
    use tokio::io::AsyncWriteExt;
    let mut cmd = if cfg!(target_os = "macos") {
        let mut c = tokio::process::Command::new("/usr/bin/shasum");
        c.args(["-a", "256"]);
        c
    } else {
        tokio::process::Command::new("/usr/bin/sha256sum")
    };
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    child.stdin.take()?.write_all(key.as_bytes()).await.ok()?;
    let out = child.wait_with_output().await.ok()?;
    let digest = std::str::from_utf8(&out.stdout)
        .ok()?
        .split_whitespace()
        .next()?;
    (out.status.success() && digest.len() == 64).then(|| format!("onsen-delay-{digest}"))
}
impl Handle {
    pub(crate) async fn message_notice(&self, key: &str, text: String) -> bool {
        let Some(event) = delay_id(key).await else {
            return false;
        };
        let kind = if key.starts_with("refused:") {
            "message_refused"
        } else {
            "message_delay"
        };
        self.enqueue(notice(event, kind.into(), text)).await
    }
    pub(crate) async fn watch_notice(&self, id: &str, text: String) -> bool {
        self.enqueue(notice(
            format!("watch-keep-{id}"),
            "watch_keep".into(),
            text,
        ))
        .await
    }
    #[allow(dead_code)]
    pub(crate) async fn peer_failure(&self, id: &str, text: String) -> bool {
        self.enqueue(notice(
            format!("peer-failed-{id}"),
            "peer_delivery_failed".into(),
            text,
        ))
        .await
    }
    pub(crate) async fn resupply(&self, agent: &str, store: &Store) {
        let name = agent.to_string();
        let rows = store
            .call(move |db| {
                let mut q =
                    db.prepare("SELECT event, label, body FROM pf7_private_outbox WHERE agent=?1")?;
                let found = q
                    .query_map([name], |row| {
                        Ok(notice(row.get(0)?, row.get(1)?, row.get(2)?))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                Ok(found)
            })
            .await
            .unwrap_or_default();
        for row in rows {
            self.enqueue(row).await;
        }
    }
}
impl Agent {
    pub(super) async fn supply(&mut self, new: &mut NewItem) -> Option<bool> {
        if !label(&new.kind) {
            return None;
        }
        if self.private.bodies.contains_key(&new.key) {
            return Some(false);
        }
        let (agent, event, kind, text) = (
            self.name.clone(),
            new.key.clone(),
            new.kind.clone(),
            new.body.clone(),
        );
        let result=self.store.call(move|db|{
            let tx=db.transaction()?;
            let state=tx.query_row("SELECT state FROM item WHERE agent=?1 AND key=?2",rusqlite::params![agent,event],|r|r.get::<_,String>(0)).optional()?;
            let done=state.as_deref()==Some("done");
            if done{tx.execute("DELETE FROM pf7_private_outbox WHERE agent=?1 AND event=?2",rusqlite::params![agent,event])?;}
            else{tx.execute("INSERT OR IGNORE INTO pf7_private_outbox(agent,event,label,body) VALUES(?1,?2,?3,?4)",rusqlite::params![agent,event,kind,text])?;}
            let deadline=tx.query_row("SELECT deadline FROM watch WHERE agent=?1 AND id=?2",rusqlite::params![agent,event.strip_prefix("watch-keep-")],|r|r.get::<_,i64>(0)).optional()?;
            tx.commit()?;
            Ok((done,state.is_some(),deadline))
        }).await;
        let Ok((done, exists, deadline)) = result else {
            return Some(false);
        };
        if done {
            return Some(true);
        }
        if let Some(id) = new.key.strip_prefix("watch-keep-") {
            self.private
                .views
                .entry(new.key.clone())
                .or_insert_with(|| title(id, &new.body, deadline));
        }
        self.private.bodies.insert(
            new.key.clone(),
            std::mem::replace(&mut new.body, new.kind.clone()),
        );
        exists.then_some(false)
    }
    pub(super) fn for_gen(&self, item: &Item) -> bool {
        if label(&item.kind) || item.meta["target"] == "main:private" {
            return self.private.bodies.contains_key(&item.key);
        }
        item.meta["target"]
            .as_str()
            .is_none_or(|s| s.is_empty() || Some(s) == self.session.as_deref())
    }
    pub(super) fn supplied<'a>(&'a self, item: &'a Item) -> Option<&'a str> {
        self.private
            .bodies
            .get(&item.key)
            .map(String::as_str)
            .or_else(|| item.meta["watch_result"].as_str())
    }
    pub(super) async fn private_done(&mut self, key: &str) {
        self.private.views.remove(key);
        if self.private.bodies.remove(key).is_none() {
            return;
        }
        let (agent, event) = (self.name.clone(), key.to_string());
        let _ = self
            .store
            .call(move |c| {
                c.execute(
                    "DELETE FROM pf7_private_outbox WHERE agent=?1 AND event=?2",
                    rusqlite::params![agent, event],
                )
            })
            .await;
    }
    /// p8 calls before closing a cut_twice or stop_failure_gave_up row.
    #[allow(dead_code)]
    pub(super) async fn private_handover(
        &mut self,
        key: &str,
        first: &str,
        index: usize,
    ) -> Option<String> {
        let body = self.private.bodies.get(key)?;
        if first.contains('/') {
            return None;
        }
        let filename = format!("ho-cut-{first}-{index}.txt");
        let saved = self.deps.workspace.as_ref().and_then(|ws| {
            let mut f = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(ws.join(".lanes").join(&filename))
                .ok()?;
            std::io::Write::write_all(&mut f, body.as_bytes()).ok()
        });
        self.private_done(key).await;
        Some(if saved.is_some() {
            format!("（主線專用，全文見 .lanes/{filename}）")
        } else {
            "（主線專用，全文未能儲存）".into()
        })
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn delay_event_and_watch_view() {
        assert_eq!(
            delay_id("abc").await.unwrap(),
            "onsen-delay-ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let view = title("17", "watch_keep「A｜B」\nsecret-tail-17", Some(44));
        assert!(!view.to_string().contains("secret-tail"));
        assert!(view["what"].as_str().unwrap().contains("A│B"));
    }
}
