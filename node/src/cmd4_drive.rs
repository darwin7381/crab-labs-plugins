//! A69. A person selected an option in Onsen. This is separate from the
//! guarded automatic wall probe and from callbacks on command keyboards.
use super::{picker, Screen, ScreenHost};
use crate::onsen::iso;

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub enum Drive {
    Ok,
    Gone,
    Stuck,
}

pub async fn drive(host: &dyn ScreenHost, tmux: &str, index: usize, expected: &str) -> Result<Drive, String> {
    let pane = host
        .capture(tmux, 0)
        .await
        .ok_or_else(|| format!("pane {tmux} could not be read"))?;
    let Some(live) = picker::detect(&pane).filter(|p| p.key == expected && index < p.options.len()) else {
        return Ok(Drive::Gone);
    };
    let start = picker::cursor(&pane);
    let from = start.map(|(n, _)| n).unwrap_or(1);
    let target = index + 1;
    for _ in 0..from.abs_diff(target) {
        host.key(tmux, if from > target { "Up" } else { "Down" }).await;
        host.sleep(100).await;
    }
    host.sleep(150).await;
    let Some(ready) = host.capture(tmux, 0).await else {
        return Ok(Drive::Stuck);
    };
    if picker::detect(&ready).is_none_or(|p| p.key != expected) {
        return Ok(Drive::Gone);
    }
    if start.is_some() && picker::cursor(&ready) != Some((target, live.options[index].as_str())) {
        return Ok(Drive::Stuck);
    }
    host.key(tmux, "Enter").await;
    for _ in 0..6 {
        host.sleep(400).await;
        if let Some(after) = host.capture(tmux, 0).await {
            if picker::detect(&after).is_none() {
                return Ok(Drive::Ok);
            }
        }
    }
    Ok(Drive::Stuck)
}

impl Screen {
    /// A17 has waited for creation and adopted the validated control handle.
    /// None continues the dispatch chain. A boolean settles this take claim.
    pub async fn apply(&self, action_id: &str, adopted: &str, option_id: &str) -> Option<bool> {
        let acts = self.host.actions();
        let (tmux, key, handle, index, label) = {
            let mut panes = self.panes.lock().unwrap();
            let ask = panes
                .values_mut()
                .filter_map(|p| p.ask.as_mut())
                .find(|a| acts.id(&a.handle).as_deref() == Some(action_id))?;
            let index = (1..=2)
                .contains(&option_id.len())
                .then_some(option_id)
                .filter(|s| s.bytes().all(|b| b.is_ascii_digit()))
                .and_then(|s| s.parse::<usize>().ok())
                .and_then(|n| n.checked_sub(1));
            if ask.ended || ask.pressing {
                acts.cancel(adopted, "選單已經不在畫面上了，沒有按");
                return Some(false);
            }
            let Some(index) = index.filter(|i| *i < ask.spec.picker.options.len()) else {
                acts.cancel(adopted, &format!("不認得的選項 {option_id}，沒有按"));
                return Some(false);
            };
            ask.pressing = true;
            (
                ask.spec.tmux.clone(),
                ask.spec.picker.key.clone(),
                ask.handle.clone(),
                index,
                ask.spec.picker.options[index].clone(),
            )
        };
        let result = drive(&*self.host, &tmux, index, &key).await;
        {
            let mut panes = self.panes.lock().unwrap();
            if let Some(ask) = panes
                .get_mut(&tmux)
                .and_then(|p| p.ask.as_mut())
                .filter(|a| a.handle == handle)
            {
                ask.ended = true;
                ask.pressing = false;
            }
        }
        let prefix = format!("startup picker '{key}' on pane {tmux}");
        match result {
            Err(e) => {
                tracing::warn!("{prefix}: {option_id} pressed in Onsen (action {action_id}), but the pane could not be read: nothing pressed; looked at again ({e})");
                acts.cancel(adopted, "這一刻讀不到畫面，沒有按；選單還在的話會再問一次");
                self.rearm(&tmux);
                Some(false)
            }
            Ok(Drive::Gone) => {
                tracing::info!("{prefix}: {option_id} pressed in Onsen (action {action_id}), but the menu is not there any more: nothing pressed, cancelled");
                acts.cancel(adopted, "選單已經不在畫面上了（在別處選過、逾時、或畫面已變），沒有按");
                Some(false)
            }
            Ok(result) => {
                acts.applied(adopted, &iso(self.host.now()));
                tracing::info!(
                    "{prefix}: 「{label}」 pressed in Onsen (action {action_id}){}",
                    if result == Drive::Stuck {
                        "; the menu is still up"
                    } else {
                        ""
                    }
                );
                Some(true)
            }
        }
    }
}
