//! Match channel receipts without interpreting quoted task notifications.
use super::*;
use std::collections::HashSet;

fn word(c: char) -> bool {
    c == '_' || c.is_alphanumeric()
}
pub(super) fn attributes(input: &str) -> Vec<&str> {
    input
        .match_indices("did=\"")
        .filter_map(|(i, _)| {
            if input[..i].chars().next_back().is_some_and(word) {
                return None;
            }
            let (id, _) = input[i + 5..].split_once('"')?;
            (!id.is_empty()).then_some(id)
        })
        .collect()
}
fn without_tasks(prompt: &str) -> (String, bool) {
    const OPEN: &str = "<task-notification";
    const END: &str = "</task-notification>";
    let text = prompt.trim_start();
    let mut start = 0;
    let mut out = String::new();
    let mut task = false;
    for (index, _) in text.match_indices(OPEN) {
        if index < start {
            continue;
        }
        let rest = &text[index + OPEN.len()..];
        if rest.chars().next().is_some_and(word) {
            continue;
        }
        let Some((_, body)) = rest.split_once('>') else {
            break;
        };
        let Some((_, after)) = body.split_once(END) else {
            break;
        };
        task |= index == 0;
        out.push_str(&text[start..index]);
        start = text.len() - after.len();
    }
    out.push_str(&text[start..]);
    (out, task)
}
fn prompt_ids(ev: &HookEvent) -> (HashSet<String>, bool) {
    let raw = ev.prompt.as_deref().unwrap_or_default();
    let (channel, leading) = without_tasks(raw);
    let all = if let Some(given) = ev.channel_dids.as_ref() {
        given.clone()
    } else if raw.trim_start() != channel || ev.dids.is_none() {
        super::dids(&channel)
            .into_iter()
            .map(str::to_owned)
            .collect()
    } else {
        ev.dids.clone().unwrap_or_default()
    };
    let ids = all
        .iter()
        .flat_map(|id| id.split(','))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect();
    (
        ids,
        leading || ev.source.as_deref() == Some("task-notification"),
    )
}
impl Item {
    pub(super) fn refs(&self) -> impl Iterator<Item = &Value> {
        self.meta["onsen_items"].as_array().into_iter().flatten()
    }
    pub(super) fn ref_ids(&self) -> impl Iterator<Item = &str> {
        self.claim
            .iter()
            .map(|c| c.item.as_str())
            .chain(self.refs().filter_map(|v| v["onsen_item_id"].as_str()))
    }
    pub(super) fn owns(&self) -> bool {
        if self.meta["cutPending"] == true {
            return false;
        }
        if let Some(outcome) = self.meta["last_outcome"].as_str() {
            if !matches!(
                outcome,
                "" | "in_session" | "owed" | "background" | "stuck" | "deferred"
            ) {
                return false;
            }
        }
        self.refs().all(|r| {
            self.claim.as_ref().is_some_and(|c| {
                r["onsen_item_id"] == c.item
                    && r["onsen_version"].as_i64().unwrap_or(0)
                        >= self.meta["offer_version"].as_i64().unwrap_or(0)
            })
        })
    }
    pub(super) fn named(&self, ids: &HashSet<String>) -> bool {
        ids.contains(&self.key) || self.ref_ids().any(|k| ids.contains(k))
    }
    pub(super) fn resume(&self, agent: &str) -> bool {
        self.kind == "resume" && self.meta["user"] == agent
            || self
                .refs()
                .next()
                .is_some_and(|r| r["kind"] == "resume" && r["from"] == agent)
    }
}
impl Agent {
    pub(super) async fn submission(&mut self, ev: &HookEvent) {
        let (ids, task) = prompt_ids(ev);
        if ev.prompt_id.as_ref().is_none_or(|p| p.is_empty()) && !self.deps.lab {
            return;
        }
        self.begin_prompt(ev.prompt_id.clone(), Some(ids), task)
            .await;
    }
    pub(super) async fn begin_prompt(
        &mut self,
        prompt: Option<String>,
        ids: Option<HashSet<String>>,
        task: bool,
    ) {
        let open = self.phase == Phase::Turn && (prompt == self.turn || prompt.is_none());
        if open && ids.as_ref().is_none_or(|v| v.is_empty()) {
            return;
        }
        let supplied = ids.is_some();
        let mut ids = ids.unwrap_or_default();
        self.groups.expand(&mut ids);
        let named = ids.clone();
        for row in self.queued.iter().chain(&self.offered).chain(&self.bound) {
            if named.contains(&row.key) {
                ids.extend(row.ref_ids().map(str::to_owned))
            }
        }
        let continuing = self
            .last_turn
            .as_ref()
            .is_some_and(|(p, end, _)| *end == "done" && Some(p) == prompt.as_ref());
        if !open {
            if self.phase == Phase::Turn {
                let offers = std::mem::take(&mut self.offered);
                self.give_back("cut").await;
                self.offered = offers;
            }
            self.tool_open = None;
            self.open_turn(prompt);
            if continuing {
                let local = std::mem::take(&mut self.recent_local);
                self.bind(local).await;
                self.last_turn = None;
            } else {
                self.recent_local.clear()
            }
        }
        self.named_resumes(&ids).await;
        let can_bind = |row: &Item, offered: bool| {
            let named = row.named(&ids);
            let resume = row.resume(&self.name);
            let awaited = resume && row.meta["awaiting_input"] == true;
            if (open || continuing || task || awaited) && !named {
                return false;
            }
            if resume && ((supplied && !named) || row.meta["cancelling"] == true) {
                return false;
            }
            if !self.for_gen(row)
                || (!offered && !named && (!resume || supplied || row.meta["in_flight"] != true))
            {
                return false;
            }
            row.owns() || (awaited && named)
        };
        let chosen: HashSet<i64> = self
            .offered
            .iter()
            .filter(|i| can_bind(i, true))
            .chain(self.queued.iter().filter(|i| can_bind(i, false)))
            .map(|i| i.id)
            .collect();
        let mut taken = Vec::new();
        for row in std::mem::take(&mut self.offered) {
            if chosen.contains(&row.id) {
                taken.push(row)
            } else {
                self.offered.push(row)
            }
        }
        for row in std::mem::take(&mut self.queued) {
            if chosen.contains(&row.id) {
                taken.push(row)
            } else {
                self.queued.push_back(row)
            }
        }
        if !taken.is_empty() {
            for item in &mut taken {
                if item.resume(&self.name) && item.meta["awaiting_input"] == true && !item.owns() {
                    item.claim = None;
                }
            }
            self.bind(taken).await;
        }
        for d in self
            .direct
            .iter_mut()
            .filter(|d| ids.contains(&d.item.key) || ids.contains(&d.row))
        {
            d.bound = self.turn.clone();
            d.received = true;
            d.seen_at = d.seen_at.or(Some(now_ms())); // 01e997a
            if !self.turn_items.iter().any(|t| t.key == d.item.key) {
                self.turn_items.push(d.item.clone())
            }
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_complete_task_blocks_drop_ids() {
        let ev=HookEvent{prompt:Some("  <task-notification id=\"t\">did=\"task\"\n</task-notification>\n<channel did=\" d7, d7 \">x</channel> undid=\"bad\"".into()),..Default::default()};
        assert_eq!(prompt_ids(&ev), (HashSet::from(["d7".into()]), true));
        let ev = HookEvent {
            dids: Some(vec!["hidden".into()]),
            channel_dids: Some(vec![]),
            ..Default::default()
        };
        assert!(prompt_ids(&ev).0.is_empty());
    }
}
