//! Per-agent ownership survives a reconnect, but not DELETE.
use super::*;
use std::collections::HashSet;

#[derive(Default)]
pub(super) struct Authority {
    order: Vec<String>,
    refused: HashSet<i64>,
    pub(super) told: HashSet<String>,
    pub(super) ended: bool,
    pub(super) generation: u64,
    pub(super) last_event: i64,
    pub(super) hold_until: i64,
    pub(super) watched: HashSet<String>,
    pub(super) task_list: Option<String>,
    pub(super) clear_first: bool,
}

#[derive(Clone, Copy, Default, Debug)]
pub(crate) struct Verdict {
    pub denied: bool,
    pub positive: bool,
    pub watch: Option<i64>,
    pub lab: bool,
}

impl Handle {
    pub(crate) async fn authority(&self, role: &str, id: &str) -> Verdict {
        self.ask(|tx| Msg::Authority(format!("{role}:{id}"), tx))
            .await
            .unwrap_or(Verdict {
                denied: true,
                ..Default::default()
            })
    }
    #[allow(dead_code)]
    pub(crate) async fn hold_offers(&self, ms: i64) {
        let _ = self.tx.send(Msg::HoldOffers(ms)).await;
    }
}

impl Agent {
    pub(super) fn verdict(&self, key: &str) -> Verdict {
        let peer = self.stream_peers.get(key).map(|(_, p)| *p);
        let positive = peer.is_some() && peer == self.main_pid;
        let denied = peer.is_some_and(|p| {
            !positive && (self.auth.refused.contains(&p) || self.main_pid.is_some())
        });
        let live = self
            .streams
            .get(key)
            .is_some_and(|(_, _, role, tx)| *role != "inbox" && !tx.is_closed());
        Verdict {
            denied,
            positive,
            watch: peer.filter(|_| positive && live && self.deps.member.is_some()),
            lab: self.deps.lab,
        }
    }

    pub(super) fn changed(&mut self, refused: Option<i64>) {
        if let Some(pid) = refused {
            self.auth.refused.insert(pid);
        } else if let Some(pid) = self.main_pid {
            self.auth.refused.remove(&pid);
        }
        for key in &self.auth.order {
            if refused.is_none_or(|p| self.stream_peers.get(key).is_some_and(|v| v.1 == p)) {
                self.relist(key)
            }
        }
    }
    fn relist(&self, key: &str) {
        if let Some((_, _, _, tx)) = self.streams.get(key) {
            let _ =
                tx.try_send(json!({"jsonrpc":"2.0","method":"notifications/tools/list_changed"}));
        }
    }

    pub(super) fn identify(&mut self, key: String, no: u64, pid: i64) {
        let Some((n, _, role, tx)) = self.streams.get(&key) else {
            return;
        };
        if *n != no || tx.is_closed() {
            return;
        }
        if !self.stream_peers.contains_key(&key) {
            self.auth.order.push(key.clone())
        }
        self.stream_peers.insert(key.clone(), (no, pid));
        if *role != "inbox" {
            if self.verdict(&key).denied {
                self.relist(&key)
            }
        }
    }
    pub(super) fn promote_ready(&mut self) {
        if self.phase == Phase::Unknown
            && self.main_pid.is_some()
            && !self.auth.ended
            && self.ready("tg").is_some()
        {
            self.set_phase(Phase::Idle);
        }
    }
    pub(super) fn forget_peer(&mut self, key: &str) {
        self.auth.order.retain(|k| k != key);
        self.stream_peers.remove(key);
    }
    pub(super) fn owned(&self, role: &str) -> Option<&str> {
        let pid = self.main_pid?;
        let mut last = None;
        for key in &self.auth.order {
            if !key.starts_with(&format!("{role}:")) && !key.starts_with("all:") {
                continue;
            }
            if !self.stream_peers.get(key).is_some_and(|(_, p)| *p == pid) {
                continue;
            }
            last = Some(key.as_str());
            if self
                .streams
                .get(key)
                .is_some_and(|(_, _, _, tx)| !tx.is_closed())
            {
                break;
            }
        }
        last
    }
    pub(super) fn ready_at(&self, role: &str, now: i64) -> Option<mpsc::Sender<Value>> {
        let (_, opened, _, stream) = if self.deps.lab {
            self.streams
                .values()
                .filter(|v| v.2 == role || v.2 == "all")
                .max_by_key(|v| v.0)?
        } else {
            self.streams.get(self.owned(role)?)?
        };
        (!stream.is_closed() && now - opened >= STREAM_READY.as_millis() as i64)
            .then(|| stream.clone())
    }
}

impl Verdict {
    pub(crate) fn tools(self, seat: &crate::http::Seat, role: &str) -> Value {
        if self.denied {
            return json!([]);
        }
        let mut list = crate::tools::list(seat, role);
        if let Some(items) = list.as_array_mut() {
            items.retain(|t| match t["name"].as_str() {
                Some("watch_keep") => self.lab || self.watch.is_some(),
                Some(name) if main_tool(name) => self.positive,
                _ => true,
            });
        }
        list
    }
    pub(crate) fn refusal(
        self,
        agent: &str,
        role: &str,
        name: &str,
        holder: Option<i64>,
    ) -> Option<String> {
        let inbox = defined("inbox", name);
        if (role == "tg" && inbox) || (role == "inbox" && !inbox) {
            return Some(format!("沒有這個工具：{name}"));
        }
        if (name == "watch_keep" && !self.lab && (self.watch.is_none() || self.watch != holder))
            || (self.denied
                && (inbox
                    || matches!(
                        name,
                        "reply"
                            | "react"
                            | "download_attachment"
                            | "edit_message"
                            | "mailbox_decide"
                    )))
        {
            return Some(format!("refused: {name} is only available to {agent}'s registered main session. This claude process is not the main (a second session in the same folder never is); nothing was sent."));
        }
        if !self.positive && main_tool(name) {
            return Some(if name == "receipt" {
                "這段對話沒有主線的 Call。".into()
            } else {
                format!("refused: {name} is only available to {agent}'s registered main session (you are not it).")
            });
        }
        None
    }
}
fn defined(role: &str, name: &str) -> bool {
    crate::tools::defs(role)["tools"]
        .as_array()
        .is_some_and(|ts| ts.iter().any(|t| t["name"] == name))
}
fn main_tool(name: &str) -> bool {
    !matches!(
        name,
        "reply"
            | "react"
            | "download_attachment"
            | "edit_message"
            | "chat_history"
            | "mailbox_decide"
            | "form_close"
    ) && defined("tg", name)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn calls_check_role_and_holder() {
        let main = Verdict {
            positive: true,
            watch: Some(700),
            ..Default::default()
        };
        assert!(main
            .refusal("test", "tg", "watch_keep", Some(702))
            .unwrap()
            .ends_with("nothing was sent."));
        assert_eq!(main.refusal("test", "tg", "watch_keep", Some(700)), None);
        assert!(main.refusal("test", "tg", "send_to_agent", None).is_some());
        assert!(main.refusal("test", "inbox", "reply", None).is_some());
        let other = Verdict {
            denied: true,
            ..Default::default()
        };
        assert!(other.refusal("test", "tg", "reply", None).is_some());
        assert_eq!(other.refusal("test", "tg", "chat_history", None), None);
        assert_eq!(
            other.refusal("test", "tg", "receipt", None).as_deref(),
            Some("這段對話沒有主線的 Call。")
        );
    }
}
