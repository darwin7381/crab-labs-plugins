//! Boundaries shared with other writers. A missing command handler declines
//! the command. It never submits keys itself.
use super::{actions::Handle, keyboard::Control, node::space, Asked, Ctl};
use crate::onsen::Row;

pub(super) async fn self_control(_ctl: Ctl, _row: Row) -> bool {
    false
}

pub(super) fn typed(inner: &str, args: &str) -> Option<String> {
    match inner {
        "/model" | "/effort" if !args.is_empty() => Some(format!("{inner} {args}")),
        "/codexgate" => Some("/codex:setup --enable-review-gate".into()),
        "/resume" if !args.is_empty() => None,
        "/clear" | "/agents" | "/mcp" | "/resume" | "/help" | "/init" | "/compact" => {
            Some(inner.into())
        }
        _ => None,
    }
}

pub(super) async fn dispatch(ctl: &Ctl, a: &Asked, inner: &str, args: &str) -> bool {
    if inner == "/effort" && !args.is_empty() && !args.bytes().all(|b| b.is_ascii_alphabetic()) {
        super::say(&ctl.state.member, ctl, a, "沒送：effort 等級無效".into()).await;
        return true;
    }
    if let Some(text) = typed(inner, args) {
        return main_control(ctl, a, &text).await;
    }
    match inner {
        "/model" | "/effort" => picker(ctl, a, inner).await,
        "/resume_list" | "/sessions" | "/list" | "/resume_previous" | "/resume" => {
            resume(ctl, a, inner, args).await
        }
        _ => false,
    }
}

pub(super) async fn server(ctl: &Ctl, a: &Asked, text: &str) -> bool {
    let name = if a.user.is_empty() {
        &a.user_id
    } else {
        &a.user
    };
    if a.command.name == "/lanes" {
        return lanes(ctl, a, text, name).await;
    }
    if text.split(space).filter(|s| !s.is_empty()).nth(1) == Some("renew") {
        return main_renew(ctl, a, name).await;
    }
    super::say(
        &ctl.state.member,
        ctl,
        a,
        "用法：/main renew（把主線換成新的 session，交接焦點卡與帳本）".into(),
    )
    .await;
    true
}

// c3. Forward the clear hooks to c2 before/after a verified /clear.
async fn main_control(_ctl: &Ctl, _a: &Asked, _typed: &str) -> bool {
    false
}
async fn picker(_ctl: &Ctl, _a: &Asked, _command: &str) -> bool {
    false
}
// c2. A resume tap carries no switch hook.
async fn resume(_ctl: &Ctl, _a: &Asked, _cmd: &str, _args: &str) -> bool {
    false
}
// c4.
async fn lanes(_ctl: &Ctl, _a: &Asked, _text: &str, _name: &str) -> bool {
    false
}
async fn main_renew(_ctl: &Ctl, _a: &Asked, _name: &str) -> bool {
    false
}

// MemberControls supplies these for /restart submitted from self_control.
pub trait MemberHook: Send + Sync {
    fn current(&self) -> bool;
    fn applied(&self);
}

pub(super) fn deliberate(ctl: &Ctl, asked: Option<&Asked>, signal_only: bool) {
    let source = asked
        .and_then(|a| a.sender.as_deref().zip(a.command_id.as_deref()))
        .filter(|(_, id)| !id.is_empty());
    if !signal_only || source.is_some() {
        mark_end(ctl, "asked", source, signal_only)
    }
}

// p8 owns the main generation and the lifetime of its stop record.
fn mark_end(_ctl: &Ctl, _why: &str, _source: Option<(&str, &str)>, _signal_only: bool) {}

// None means the handler has no question matching this Action. Some(false)
// is a recognized press that failed and must never reach the next handler.
pub(super) async fn permission(_ctl: &Ctl, _h: &Handle, _c: &Control) -> Option<bool> {
    None
}
pub(super) async fn screen_picker(_ctl: &Ctl, _h: &Handle, _c: &Control) -> Option<bool> {
    None
}
pub(super) async fn clear_choice(_ctl: &Ctl, _h: &Handle, _c: &Control) -> Option<bool> {
    None
}
pub(super) async fn duty(_ctl: &Ctl, _c: &Control) -> Option<bool> {
    None
}
pub(super) fn forget_permission(_ctl: &Ctl, _id: &str) {}

// p3 owns the shared parked and finished inbound keys. c2 owns the quiet
// record. Its release affects lane work only, never direct person delivery.
pub(super) async fn finish_inbound(_ctl: &Ctl, _keys: [&str; 2]) {}
pub(super) fn release_quiet(
    _ctl: &Ctl,
    _key: &str,
    _sender: Option<&str>,
    _user_id: &str,
    _message: &str,
) -> bool {
    false
}
pub(super) fn resume_after_clear(_ctl: &Ctl) {}
