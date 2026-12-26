//! Keep the credential inside the existing Member reader.
use super::*;
impl Member {
    pub(crate) async fn registry_alert(&self, base: &str, body: Value) -> bool {
        let Some(cred) = self.credential() else {
            return false;
        };
        self.net
            .http
            .post(format!(
                "{}/api/fleet/main-registry",
                base.trim_end_matches('/')
            ))
            .bearer_auth(cred)
            .timeout(Duration::from_millis(6000))
            .json(&body)
            .send()
            .await
            .is_ok_and(|r| r.status().is_success())
    }
}

impl Member {
    /// Only remove an unbound item after its report is durably queued.
    pub(crate) async fn expire_offer(&self, item: &str, claim: &str, outcome: &str) -> bool {
        let body = json!({"claim_id":claim,"outcome":outcome,"at":iso(now_ms())}).to_string();
        let (name, path, idem) = (
            self.name.clone(),
            format!("/v1/items/{item}/report"),
            format!("ir:{item}:{claim}:{outcome}"),
        );
        let saved=self.store.call(move|db|db.execute("INSERT INTO outbox(agent,report,method,path,body,idem,created) VALUES(?1,1,'PUT',?2,?3,?4,?5)",rusqlite::params![name,path,body,idem,now_ms()])).await.is_ok();
        if saved {
            self.kick.notify_one()
        }
        saved
    }
}
