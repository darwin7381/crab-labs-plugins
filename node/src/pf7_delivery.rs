//! Personal messages are written before any claim or delivery accounting.
use super::*;
use super::{
    pf7_context::utf16,
    pf7_pull::{person, truth},
};
fn string(v: &Value) -> Option<String> {
    match v {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}
pub(super) fn inbound(row: &Row, look: &Look, access: Option<&crate::render::Access>) -> Rendered {
    let p = &row.raw["payload"];
    let mut fixed;
    let row = if person(row) && !p["client"].is_object() {
        fixed = row.clone();
        for field in ["message_id", "conversation_id", "from"] {
            if p[field].is_null() && !row.raw[field].is_null() {
                fixed.raw["payload"][field] = row.raw[field].clone()
            }
        }
        if fixed.raw["message_id"].is_null() {
            fixed.raw["message_id"] = p["message_id"].clone()
        }
        &fixed
    } else {
        row
    };
    let mut r = render(row, look.owner.as_deref(), access, &look.agent);
    if !person(row) {
        r.from_owner = false;
    }
    if row.kind == "notice" && truth(&p["withdrawn_call_id"]) && r.meta["verified"] == "true" {
        cancellation(row, &mut r);
    }
    r
}
fn cancellation(row: &Row, r: &mut Rendered) {
    let p = &row.raw["payload"];
    let m = &mut r.meta;
    let kind = p["item_kind"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("peer_cancel");
    if kind != "peer_cancel" {
        return;
    }
    m["onsen_peer_id"] = json!(format!("cm{}", row.id));
    m["line"] = json!("call");
    if row.raw["no_reply"] == true {
        m["no_reply"] = json!("true")
    }
    for (k, len) in [
        ("reply_to_from", 64),
        ("reply_to_text", 120),
        ("lane", 48),
        ("frequency", 16),
    ] {
        if let Some(v) = p[k].as_str().filter(|s| !s.is_empty()) {
            m[if k == "lane" { "sender_lane" } else { k }] = json!(utf16(v, len));
        }
    }
    if let Some(thread) = p["thread"].as_str() {
        if let Some((a, b)) = thread.split_once('#') {
            if (1..=32).contains(&a.len())
                && a.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
                && b.to_ascii_lowercase().strip_prefix("t-").is_some_and(|s| {
                    (4..=16).contains(&s.len()) && s.bytes().all(|c| c.is_ascii_hexdigit())
                })
            {
                m["thread"] = json!(thread);
            }
        }
    }
    if let Some(hop) = p["hop"]
        .as_f64()
        .or_else(|| p["hop"].as_str()?.parse().ok())
        .filter(|n| n.is_finite() && *n > 0.)
    {
        m["hop"] = json!(hop.floor().to_string());
    }
    if !m["run_id"]
        .as_str()
        .is_some_and(|s| !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit()))
    {
        m.as_object_mut().unwrap().remove("run_id");
    }
}
pub(super) fn withdrawn(meta: &Value) -> bool {
    meta["via"] == "local-inject"
        && meta["verified"] == "true"
        && meta["onsen_peer_id"]
            .as_str()
            .is_some_and(|id| id.starts_with("cm") && id.len() > 2)
}
pub(super) fn event(row: &Row) -> String {
    format!("item-{}-v{}", row.id, row.version)
}
pub(super) fn sent_to_main(agent: &str, row: &Row, meta: &Value) {
    if withdrawn(meta) {
        let mut payload = row.raw["payload"].clone();
        if !row.raw["call_id"].is_null() {
            payload["call_id"] = row.raw["call_id"].clone()
        }
        payload["item_kind"] = json!("peer_cancel");
        let mut refs = json!({});
        for r in row.raw["refs"].as_array().into_iter().flatten() {
            if let Some(k) = r["kind"].as_str() {
                refs[k] = r["value"].clone()
            }
        }
        record_main(
            agent,
            json!({"id":event(row),"target":"main","rule":"peer-cancel","seq":row.raw["number"],"dedupe":format!("item:{}",row.id),"refs":refs,"payload":payload,"meta":meta,"obligations":[{"kind":"main","level":"handed","owner":"main"}]}),
        );
    } else if person(row) {
        let onsen = meta["via"] == "onsen";
        let chat = string(&meta["chat_id"]).unwrap_or_else(|| "?".into());
        let topic = string(&meta["topic"]);
        let fallback = format!(
            "tg:{chat}{}",
            topic.as_ref().map(|s| format!(":{s}")).unwrap_or_default()
        );
        record_main(
            agent,
            json!({"id":event(row),"target":"main","rule":if truth(&row.raw["main"]){"onsen-main"}else if onsen{"onsen"}else{"web-form"},
            "item_kind":row.raw["payload"]["item_kind"].as_str().unwrap_or(if onsen{"joey_tg"}else{"joey_form"}),
            "meta":meta,"field":row.raw["refs"],"quoted":meta["reply_to_message_id"],"topic":topic,"key":fallback,
            "note":if onsen{"Joey wrote it in Onsen: to the main".to_owned()}else{format!("a page answer (form {}): to the main",meta["form_id"].as_str().unwrap_or("?"))}}),
        );
    }
}
// r1 A11/A16/A22 owns the thread/key index, r2 and g1 own the event ledger.
// Publishing this decision must never enqueue a second notification.
fn record_main(_agent: &str, _event: Value) {}

impl Agent {
    pub(super) fn prepare_pictures(&self, row: &Row, r: &mut Rendered) {
        let Some(meta) = r.meta.as_object_mut() else {
            return;
        };
        if r.takes.is_empty() {
            crate::render::apply_client_meta(meta, &std::mem::take(&mut r.client_meta));
            return;
        }
        let (member, dir, look, copy, tx) = (
            self.deps.member.clone(),
            self.deps.files.clone(),
            self.look(),
            row.clone(),
            self.tx.clone(),
        );
        tokio::spawn(async move {
            let mut fresh = look.render(&copy);
            pictures(
                member.as_deref(),
                dir.as_deref(),
                &mut fresh,
                Duration::from_secs(20),
            )
            .await;
            let _ = tx.send(Msg::Fetched(copy.id, copy.version, fresh)).await;
        });
        // A ready stream need not wait for I/O. The existing attachment
        // tool resolves the same file by id if the file is still coming in.
        for t in &r.takes {
            meta.insert(format!("attachment_kind{}", t.n), json!("photo"));
            meta.insert(format!("attachment_file_id{}", t.n), json!(t.fid));
            if let Some(n) = &t.size {
                meta.insert(format!("attachment_size{}", t.n), json!(n));
            }
        }
        crate::render::apply_client_meta(meta, &std::mem::take(&mut r.client_meta));
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_humans_bypass_takes() {
        let look = Look {
            agent: "test".into(),
            owner: Some("joey".into()),
            access: None,
        };
        let mut r = Row {
            id: "41".into(),
            kind: "notice".into(),
            version: 2,
            raw: json!({"conversation_id":8,"message_id":41,"from_kind":"human","from":"other","reason":"usage_limit","payload":{"text":"web"}}),
        };
        assert!(person(&r));
        let out = look.render(&r);
        assert_eq!(out.meta["chat_id"], "onsen:8");
        assert_eq!(out.meta["message_id"], "form-41");
        assert!(out.drop.is_none());
        for kind in ["agent", "system"] {
            r.raw["from_kind"] = json!(kind);
            assert!(!person(&r))
        }
    }
    #[test]
    fn cancellation_trust_is_on_the_row() {
        let mut row = Row {
            id: "83".into(),
            kind: "notice".into(),
            version: 2,
            raw: json!({"from":"iris","payload":{"withdrawn_call_id":71,"text":"gone"}}),
        };
        let look = Look {
            agent: "agent".into(),
            owner: None,
            access: None,
        };
        for no_reply in [false, true] {
            row.raw["payload"]["no_reply"] = json!(no_reply);
            let r = look.render(&row);
            assert_eq!(r.meta["onsen_peer_id"], "cm83");
            assert_eq!(event(&row), "item-83-v2");
            let facts = turn_item("k", &r.body, &r.meta, None, false);
            assert!(facts.owes_peer.is_none() && !facts.owes_joey);
        }
        row.raw["unverified"] = json!(true);
        assert!(!withdrawn(&look.render(&row).meta));
    }
}
