//! Main's retry is scoped to one agent, shared across its outbound tools.
use super::*;
use crate::{config::AgentConf, http::Seat};
use std::collections::VecDeque;

pub(crate) struct Peer {
    once: Mutex<VecDeque<(String, i64)>>,
    pub(super) enabled: bool,
    pub(super) threshold: f64,
    pub(super) timeout: u64,
    window: i64,
    #[cfg(test)]
    answers: Mutex<VecDeque<Value>>,
}
impl Peer {
    pub(crate) fn new(cfg: Option<&AgentConf>) -> Self {
        let window = cfg
            .and_then(|a| a.lanes_peer_disclosure_window_s)
            .or_else(|| {
                cfg.is_none()
                    .then(|| env_number("LANES_PEER_DISCLOSURE_WINDOW_S", 600.0))
            })
            .filter(|v| v.is_finite() && *v >= 0.)
            .unwrap_or(600.);
        let threshold = cfg
            .and_then(|a| a.lanes_peer_disclosure_p)
            .or_else(|| {
                cfg.is_none()
                    .then(|| env_number("LANES_PEER_DISCLOSURE_P", 0.8))
            })
            .filter(|v| v.is_finite())
            .unwrap_or(0.8);
        let enabled = cfg
            .map(|a| a.lanes_peer_disclosure_check != Some(false))
            .unwrap_or_else(|| std::env::var("LANES_PEER_DISCLOSURE_CHECK").as_deref() != Ok("0"));
        let timeout = cfg.and_then(|a| a.lanes_triage_timeout_ms).unwrap_or(8000);
        Self {
            once: Default::default(),
            enabled,
            threshold,
            timeout,
            window: (window * 1000.) as i64,
            #[cfg(test)]
            answers: Default::default(),
        }
    }
    pub(super) fn pass(&self, key: &str, now: i64) -> bool {
        let mut q = self.once.lock().unwrap();
        let Some(i) = q.iter().position(|v| v.0 == key) else {
            return false;
        };
        q.remove(i).is_some_and(|(_, at)| now - at < self.window)
    }
    pub(super) fn refuse(&self, key: String, now: i64) {
        let mut q = self.once.lock().unwrap();
        if let Some(v) = q.iter_mut().find(|(k, _)| *k == key) {
            v.1 = now;
            return;
        }
        q.push_back((key, now));
        if q.len() > 1000 {
            q.drain(..500);
        }
    }
    pub(super) async fn ask(
        &self,
        ws: Option<&Path>,
        state: Value,
        questions: Value,
        ua: &str,
        timeout: Duration,
    ) -> (Result<Value, String>, u64) {
        #[cfg(test)]
        if let Some(value) = self.answers.lock().unwrap().pop_front() {
            return (Ok(value), 0);
        }
        super::ask(ws, state, questions, ua, timeout).await
    }
}
pub async fn peer_check(
    workspace: Option<&Path>,
    sender: &str,
    to: &str,
    text: &str,
    tool: &str,
) -> Option<String> {
    checked(&Peer::new(None), workspace, sender, to, text, tool, false).await
}
pub(super) fn prefix(s: &str) -> String {
    String::from_utf16_lossy(&s.encode_utf16().take(4000).collect::<Vec<_>>())
}
pub(super) fn excerpts(text: &str, checked: &str) -> (Vec<String>, Vec<String>) {
    let (mut original, mut seen) = (vec![], vec![]);
    let mut offset = 0;
    for sentence in sentences(text) {
        let Some(at) = text[offset..].find(&sentence) else {
            break;
        };
        let start = offset + at;
        if start >= checked.len() {
            break;
        }
        offset = start + sentence.len();
        let part = checked[start..offset.min(checked.len())].trim();
        if !part.is_empty() {
            original.push(sentence);
            seen.push(part.to_string());
        }
    }
    (original, seen)
}
fn combined(body: &Value) -> String {
    ["title", "ask", "body"]
        .into_iter()
        .filter_map(|k| body[k].as_str().filter(|s| !s.is_empty()))
        .collect::<Vec<_>>()
        .join("\n")
}
impl Seat {
    pub(crate) async fn screen_send(
        &self,
        to: &str,
        body: &Value,
        answer: bool,
    ) -> Result<(), String> {
        let to = to.trim().to_lowercase();
        let text = body["payload"]["text"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| combined(body));
        match checked(
            &self.peer,
            self.workspace.as_deref(),
            "main",
            &to,
            &text,
            "send_to_agent",
            answer,
        )
        .await
        {
            Some(refusal) => Err(refusal),
            None => Ok(()),
        }
    }
}
pub(crate) fn sender(peek: Option<(u16, Value)>, guarded: bool) -> Result<String, String> {
    let from = peek
        .filter(|(s, _)| *s == 200)
        .and_then(|(_, m)| m["data"]["from"].as_str().map(str::to_lowercase))
        .unwrap_or_default();
    if guarded && from.is_empty() {
        return Err("查不到原信的寄件人。".into());
    }
    Ok(from)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn one_retry_shared_by_the_main() {
        let peer = Peer::new(None);
        peer.answers.lock().unwrap().extend([
            json!({"hides_from_joey":{"noul":0.80},"gives_credential":{"noul":0.01}}),
            json!({"hides_from_joey":{"noul":0.79}}),
        ]);
        let answer = checked(
            &peer,
            None,
            "main",
            "iris",
            "example.",
            "send_to_agent",
            true,
        )
        .await
        .unwrap();
        assert!(answer.contains("Jev 0.80") && answer.ends_with("「example.」"));
        assert!(
            checked(&peer, None, "main", "Iris", "next", "send_to_agent", false)
                .await
                .is_none()
        );
        assert_eq!(peer.answers.lock().unwrap().len(), 1);
        assert!(
            checked(&peer, None, "main", "iris", "path", "send_to_agent", false)
                .await
                .is_none()
        );
        peer.refuse("k".into(), 0);
        assert!(peer.pass("k", 599_000));
        peer.refuse("k".into(), 0);
        assert!(!peer.pass("k", 600_000));
        assert_eq!(sender(None, true).unwrap_err(), "查不到原信的寄件人。");
        assert_eq!(
            sender(Some((200, json!({"data":{"from":"Iris"}}))), true).unwrap(),
            "iris"
        );
        assert_eq!(
            combined(&json!({"title":"T","body":"/tmp/report"})),
            "T\n/tmp/report"
        );
        let text = "🔴".repeat(2001);
        let (original, seen) = excerpts(&text, &prefix(&text));
        assert_eq!(original[0], text);
        assert_eq!(seen[0].chars().count(), 2000);
    }
}
