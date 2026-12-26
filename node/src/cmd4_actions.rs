//! A68. Pending Actions use local handles until the Onsen id is known.
//! All calls here enqueue work in the existing per-handle Action serializer.
use super::{
    picker::{self, Picker, Surface},
    Absent, Screen,
};
use crate::cmd4_commands::text::{or, space, trim};
use serde_json::{json, Value};
use std::{collections::HashSet, sync::Arc};

const MENU_CHANGED: &str = "畫面換了一個選單，這個已經不在了，沒有按";
const MENU_GONE: &str = "選單已經不在畫面上了（在畫面上選過，或逾時），沒有按";
const PERM_GONE: &str = "畫面上已經沒有這個詢問了（在畫面上回答了，或逾時）";
const PERM_CHANGED: &str = "畫面上已經換成下一個詢問（這一個在畫面上回答了）";
const PERM_DRAW_GRACE: i64 = 2_000;

/// Snapshot from the permission relay. Only an explicitly excluded server
/// counts as non-main. Unknown server sessions are eligible.
#[derive(Clone)]
pub struct Permission {
    pub request_id: String,
    pub opened: i64,
    pub ended: bool,
    pub non_main: bool,
    pub action: Option<String>,
}
pub trait Actions: Send + Sync {
    fn on(&self) -> bool {
        false
    }
    fn open(&self, _sender: &str, _body: Value, _key: &str) -> Option<String> {
        None
    }
    fn id(&self, _handle: &str) -> Option<String> {
        None
    }
    fn pending_or_open(&self, _handle: &str) -> bool {
        false
    }
    fn cancel(&self, _handle: &str, _why: &str) {}
    fn applied(&self, _handle: &str, _at: &str) {}
    fn status(&self) -> Option<Value> {
        None
    }
    fn prompts(&self) -> Vec<Permission> {
        vec![]
    }
    fn remove_pending(&self, _request: &str) {}
    fn mark_gone(&self, _request: &str, _how: &str, _via: &str, _at: i64) -> bool {
        false
    }
    fn save_perm_open(&self) {}
}
impl Actions for Absent {}

pub(super) struct Ask {
    pub spec: Surface,
    pub handle: String,
    pub opened: i64,
    pub ended: bool,
    pub pressing: bool,
}
pub(super) struct Look {
    key: Option<String>,
    perm: bool,
    since: i64,
    absent: Vec<i64>,
}

fn summary(title: &str) -> String {
    let s = title.strip_prefix('🔀').map(|t| t.trim_start_matches(space)).unwrap_or(title);
    let mut removed = false;
    let mut cleaned = vec![];
    for line in s.split('\n') {
        let mut t = line.trim_end_matches('\r');
        if !removed {
            if let Some(shorter) = t.strip_suffix("，請選擇：") {
                t = shorter;
                removed = true;
            }
        }
        cleaned.push(trim(t));
    }
    let title = if cleaned.len() <= 1 {
        cleaned.join("")
    } else {
        let last = cleaned.len() - 1;
        cleaned
            .iter()
            .enumerate()
            .filter_map(|(i, s)| (i == 0 || i == last || !s.is_empty()).then_some(*s))
            .collect::<Vec<_>>()
            .join("：")
    };
    if title.is_empty() {
        "claude 停在一個選單".into()
    } else {
        title
    }
}

fn menu_kind(status: &Value) -> Option<String> {
    if status["state"] != "waiting" {
        return None;
    }
    let w = or(&status["detail"]["waitingFor"], "");
    match w.as_str() {
        "permission"
        | "model_picker"
        | "trust_folder"
        | "usage_limit_options"
        | "resume_picker"
        | "plan_or_question"
        | "login"
        | "refusal_fallback"
        | "switch_confirm"
        | "other" => Some(w),
        _ if w.to_ascii_lowercase().contains("permission") => Some("permission".into()),
        _ => None,
    }
}

impl Screen {
    fn open_prompts(&self) -> impl Iterator<Item = Permission> {
        self.host.actions().prompts().into_iter().filter(|p| !p.ended && !p.non_main)
    }

    pub(super) fn hot_panes(&self) -> HashSet<String> {
        let acts = self.host.actions();
        let mut hot: HashSet<_> = self
            .panes
            .lock()
            .unwrap()
            .iter()
            .filter_map(|(tmux, p)| {
                let ask = p.ask.as_ref()?;
                (!ask.ended && acts.pending_or_open(&ask.handle)).then(|| tmux.clone())
            })
            .collect();
        if !self.own.is_empty()
            && self
                .open_prompts()
                .any(|p| p.action.is_some_and(|h| acts.pending_or_open(&h)))
        {
            hot.insert(self.own.clone());
        }
        hot
    }
    fn carried(&self, spec: &Surface) -> bool {
        !self.own.is_empty()
            && spec.tmux == self.own
            && picker::permission_shaped(&spec.picker.options)
            && self.open_prompts().any(|p| p.action.is_some())
    }

    pub(super) fn ask(self: &Arc<Self>, spec: Surface) {
        if self.carried(&spec) {
            tracing::info!("startup picker '{}' on pane {} is the permission prompt: its own Action carries it, no second one, nothing to Telegram",spec.picker.key,spec.tmux);
            return;
        }
        if !self.host.actions().on() {
            tracing::warn!("startup picker '{}' on pane {}: connector mode and ONSEN_ACTIONS off for {}: asked nowhere (no Telegram, no Action)",spec.picker.key,spec.tmux,self.agent);
            return;
        }
        if spec.tmux == self.own && picker::permission_shaped(&spec.picker.options) {
            let watcher = Arc::downgrade(self);
            let host = self.host.clone();
            let grace = self.permission_grace;
            tokio::spawn(async move {
                host.sleep(grace).await;
                if let Some(s) = watcher.upgrade() {
                    s.after_grace(spec).await
                }
            });
            return;
        }
        self.open_picker(spec);
    }

    pub(super) async fn after_grace(&self, spec: Surface) {
        if self.carried(&spec) {
            tracing::info!(
                "startup picker '{}' on pane {} is the permission prompt (its request came): its own Action carries it",
                spec.picker.key,
                spec.tmux
            );
            return;
        }
        let Some(live) = self.host.capture(&spec.tmux, 0).await.and_then(|s| picker::detect(&s)) else {
            return;
        };
        if live.key == spec.picker.key {
            self.open_picker(spec)
        }
    }

    pub(super) fn open_picker(&self, spec: Surface) {
        let acts = self.host.actions();
        if !acts.on() {
            return;
        }
        let mut panes = self.panes.lock().unwrap();
        let pane = panes.entry(spec.tmux.clone()).or_default();
        let pk = &spec.picker;
        if let Some(had) = pane.ask.as_mut().filter(|ask| !ask.ended) {
            if had.spec.picker.key == pk.key {
                return;
            }
            had.ended = true;
            acts.cancel(&had.handle, MENU_CHANGED);
        }
        let mine = spec.tmux == self.own;
        let place = if mine { &spec.tmux } else { &spec.label };
        let options: Vec<_> = pk
            .options
            .iter()
            .take(10)
            .enumerate()
            .map(|(i, s)| json!({"id":(i+1).to_string(),"label":s}))
            .collect();
        let summary = format!("{place}：{}", summary(&pk.title));
        let body = format!(
            "{}\n\n{}\n\n（{place} 的畫面；按了就照 Telegram 上點的那樣按鍵）",
            spec.title,
            picker::numbered(&pk.options).join("\n")
        );
        let kind = if mine {
            acts.status().as_ref().and_then(menu_kind)
        } else {
            None
        };
        let command = json!({"source":"menu","menu_kind":kind,"session_id":mine.then_some("main"),
            "assignees":self.owner.iter().collect::<Vec<_>>(),"summary":summary,"body":body,"options":options});
        let key = format!("picker:{}:{}:{}:{}", self.agent, spec.tmux, pk.key, self.host.now());
        let Some(handle) = acts.open("system:startup-picker", command, &key) else {
            return;
        };
        tracing::info!(
            "startup picker '{}' on pane {}: asked in Onsen as an Action ({} options)",
            pk.key,
            spec.tmux,
            options.len()
        );
        pane.ask = Some(Ask {
            spec,
            handle,
            opened: self.host.now(),
            ended: false,
            pressing: false,
        });
    }

    fn retire(&self, p: Permission, why: &str) {
        let acts = self.host.actions();
        acts.remove_pending(&p.request_id);
        if !acts.mark_gone(&p.request_id, "gone", "daemon", self.host.now()) {
            return;
        }
        if let Some(handle) = p.action {
            acts.cancel(&handle, why);
            if acts.id(&handle).is_some() {
                acts.save_perm_open()
            }
        }
    }
    pub fn observe(&self, tmux: &str, picker: Option<&Picker>, at: i64) {
        let mut panes = self.panes.lock().unwrap();
        let pane = panes.entry(tmux.to_owned()).or_default();
        let was = pane.look.take();
        let key = picker.map(|p| p.key.clone());
        let perm = picker.is_some_and(|p| picker::permission_shaped(&p.options));
        let since = was.as_ref().filter(|w| w.key == key).map_or(at, |w| w.since);
        let mut absent = vec![];
        if key.is_none() {
            if let Some(w) = &was {
                absent.clone_from(&w.absent)
            }
            absent.push(at);
            if absent.len() > 4 {
                absent.remove(0);
            }
        }
        let look = pane.look.insert(Look {
            key,
            perm,
            since,
            absent,
        });
        if let Some(pa) = pane.ask.as_mut().filter(|a| !a.ended && !a.pressing) {
            if look.key.as_ref().is_some_and(|k| k != &pa.spec.picker.key) || look.absent.len() >= 2 {
                pa.ended = true;
                self.host
                    .actions()
                    .cancel(&pa.handle, if look.key.is_some() { MENU_CHANGED } else { MENU_GONE });
            }
        }
        if self.own.is_empty() || tmux != self.own {
            return;
        }
        if look.key.is_none() {
            if look.absent.len() < 2 {
                return;
            }
            let second_last = look.absent[look.absent.len() - 2];
            for p in self.open_prompts().filter(|p| p.opened + PERM_DRAW_GRACE <= second_last) {
                self.retire(p, PERM_GONE)
            }
        } else if let Some(old) = was.filter(|w| perm && w.perm && w.key.is_some() && w.key != look.key) {
            let open: Vec<_> = self.open_prompts().collect();
            if open.iter().any(|p| p.opened > old.since) {
                for p in open.into_iter().filter(|p| p.opened <= old.since) {
                    self.retire(p, PERM_CHANGED)
                }
            }
        }
    }
}
