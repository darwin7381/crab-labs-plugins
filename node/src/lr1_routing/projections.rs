//! Terminal row projections and the corresponding live predicates (lanes-queries.ts).
use super::*;

pub fn message_refs(delta: &V) -> HashSet<String> {
    let mut out = HashSet::new();
    let mut add = |v: &V| {
        if !v.is_string()
            && !v
                .as_i64()
                .is_some_and(|n| n.unsigned_abs() <= 9007199254740991)
        {
            return;
        }
        let t = string(v).trim().to_ascii_lowercase();
        let r = if let Some(rest) = t.strip_prefix("btcc_msg_id") {
            let n = rest.trim_start_matches(|c: char| c.is_whitespace() || matches!(c, ':' | '='));
            if n == rest {
                return;
            }
            n
        } else {
            ["mesh ", "mesh-", "mail-", "#"]
                .iter()
                .find_map(|p| t.strip_prefix(p))
                .unwrap_or(&t)
        };
        if (1..=18).contains(&r.len())
            && !r.starts_with('0')
            && r.bytes().all(|b| b.is_ascii_digit())
        {
            out.insert(r.to_owned());
        }
    };
    add(&delta["notif"]["params"]["meta"]["btcc_msg_id"]);
    if yes(&delta["ev"]) {
        for ev in events(delta) {
            add(if ev["btcc_msg_id"].is_null() {
                &ev["id"]
            } else {
                &ev["btcc_msg_id"]
            });
        }
    }
    out
}
pub fn events(r: &V) -> impl Iterator<Item = &V> {
    std::iter::once(&r["ev"])
        .chain(list(&r["extra"]))
        .chain(list(&r["steered"]))
}
pub fn in_views(r: &V) -> bool {
    r["owner"] != "main"
        && (!yes(&r["episode"]) || r["episode"] == r["id"])
        && (!yes(&r["repeat_of"]) || !list(&r["obligations"]).is_empty())
}
fn refused(o: &V) -> bool {
    if o["state"] != "met" || !matches!(s(&o["by"]), "receipt" | "btcc-receipt") {
        return false;
    }
    let text = s(&o["ref"]);
    let Some(rest) = text
        .strip_prefix("complete run ")
        .or_else(|| text.strip_prefix("ack run "))
    else {
        return matches!(text, "BTCC_API_BASE not set" | "no scheduler");
    };
    let Some((id, t)) = rest.split_once(' ') else {
        return false;
    };
    if id.is_empty() {
        return false;
    }
    if id.ends_with(':') {
        if let Some(code) = t
            .strip_prefix("HTTP ")
            .and_then(|t| t.get(..3))
            .and_then(|n| n.parse::<u16>().ok())
        {
            let l = t.to_lowercase();
            return !(200..300).contains(&code)
                && !(code == 409
                    && (l.contains("is completed")
                        || l.split_whitespace()
                            .collect::<String>()
                            .contains("\"state\":\"completed\"")));
        }
    }
    t.starts_with("failed: ")
}
pub fn tags(r: &V) -> HashSet<String> {
    let mut out = HashSet::new();
    let obs = list(&r["obligations"]);
    let items = list(&r["onsen_items"]);
    let cards = list(&r["cards"]);
    let proposals = list(&r["proposals"]);
    let waits = list(&r["waits"]);
    for (name, present) in [
        (
            "refusedReceipts",
            obs.iter().any(|o| o["kind"] == "receipt" && refused(o)),
        ),
        (
            "pendingItemReceipts",
            !items.is_empty()
                && obs
                    .iter()
                    .any(|o| o["kind"] == "receipt" && matches!(s(&o["state"]), "open" | "handed")),
        ),
        ("waits", !waits.is_empty() || yes(&r["batch"])),
        (
            "waiting",
            yes(&r["batch"]) && r["state"] == "open"
                || waits
                    .iter()
                    .any(|w| !yes(&w["decided"]) && !yes(&w["checked"])),
        ),
        (
            "openProposals",
            proposals.iter().any(|p| !yes(&p["decision"])),
        ),
        ("proposals", !proposals.is_empty()),
        (
            "cutReplies",
            r["reason"] == "answered_before_cut" || r["state"] != "done" && yes(&r["handled_by"]),
        ),
        ("wall", yes(&r["wall_since"])),
        ("wakes", !list(&r["handoff_wakes"]).is_empty()),
        ("cards", !cards.is_empty()),
        ("boundary", yes(&r["boundary_card"])),
        (
            "promises",
            obs.iter()
                .any(|o| yes(&o["self"]) || o["level"] == "commitment"),
        ),
        ("receipts", obs.iter().any(|o| o["kind"] == "receipt")),
        (
            "resume",
            yes(&r["resume_claim"]) && !yes(&r["resume_claim"]["waiting"]),
        ),
        ("items", !items.is_empty()),
    ] {
        if present {
            out.insert(name.to_string());
        }
    }
    let mut add = |prefix: &str, v: &V| {
        if yes(v) {
            out.insert(format!("{prefix}:{}", string(v)));
        }
    };
    match s(&r["rec"]) {
        "msg" => {
            if r["kind"] == "digest" {
                for c in cards {
                    add("card", &json!(number(c).to_string()))
                }
                add("boundary", &r["boundary_card"]);
                for p in proposals {
                    add("shown-proposal", p)
                }
            }
            for x in items {
                add("item", &x["onsen_item_id"])
            }
            for c in list(&r["task_checks"]) {
                add("check", &V::String(c.to_string()))
            }
        }
        "event" => {
            if in_views(r) {
                add("summary", &r["thread"])
            }
            if yes(&r["from"]) && !matches!(s(&r["from"]), "main" | "router" | "joey") {
                add("sender", &r["thread"])
            }
            for p in proposals {
                add("proposal", &p["id"])
            }
            for o in obs {
                if o["kind"] == "receipt" {
                    add("receipt", &o["run_id"])
                }
                if o["kind"] == "peer" && o["owner"] == "main" && yes(&r["thread"]) {
                    if o["state"] == "open" {
                        add("open-peer", &o["to"])
                    }
                    for x in [&o["req"], &o["sent"]] {
                        if yes(x) {
                            add("peer-quote", &json!([o["to"], x]))
                        }
                    }
                }
            }
            for c in list(&r["batch"]["cards"]) {
                add("batched", &json!(number(c).to_string()))
            }
            for (k, p) in [("decision_mail_id", "decision"), ("btcc_msg_id", "btcc")] {
                if !r[k].is_null() {
                    add(p, &json!(string(&r[k])))
                }
            }
            for x in items {
                add("event-item", &x["onsen_item_id"])
            }
            for w in waits {
                if !w["mail_id"].is_null() {
                    add("wait", &json!(string(&w["mail_id"])))
                }
                if yes(&w["told_at"]) {
                    add("told-by", &w["told_by"])
                }
            }
        }
        "run" => {
            add("run", &r["event"]);
            for ev in events(r) {
                add("run", &ev["id"]);
                for x in list(&ev["onsen_items"]) {
                    add("run-item", &x["onsen_item_id"])
                }
            }
        }
        _ => {}
    }
    out
}
pub fn project(db: &Connection, r: &V, finished: bool, n: i64) -> Res<()> {
    let rec = s(&r["rec"]);
    if rec == "event" {
        for table in ["waiting_events", "matters", "news"] {
            db.execute(&format!("DELETE FROM {table} WHERE n=?"), [n])?;
        }
    }
    db.execute("DELETE FROM tagged WHERE n=?", [n])?;
    db.execute("DELETE FROM shown WHERE n=?", [n])?;
    if rec == "msg" {
        db.execute("DELETE FROM handoff_wakes WHERE n=?", [n])?;
    }
    if !finished {
        return Ok(());
    }
    if rec == "msg" {
        for at in list(&r["handoff_wakes"]) {
            db.execute("INSERT INTO handoff_wakes VALUES(?,?)", [n, number(at)])?;
        }
    }
    let tags = tags(r);
    if rec == "event" && tags.contains("waiting") {
        db.execute(
            "INSERT INTO waiting_events VALUES(?,?)",
            params![n, r.to_string()],
        )?;
    }
    for tag in tags {
        db.execute("INSERT OR IGNORE INTO tagged VALUES(?,?)", params![tag, n])?;
    }
    if rec == "event" {
        let v = number(&r["version"]);
        if v > number(&r["main_seen"]) {
            let threshold = if yes(&r["stopped_delivery"]) { 1 } else { v };
            db.execute("INSERT INTO news VALUES(?1,?2,?3,?4,?3>coalesce((select max(version) from shown where event=?2),0))",params![n,s(&r["id"]),threshold,in_views(r)])?;
        }
        if r["class"] != "joey" {
            for o in list(&r["obligations"]) {
                if o["kind"] == "joey" && o["state"] == "met" && yes(&o["subject"]) {
                    db.execute(
                        "INSERT OR IGNORE INTO matters VALUES(?,?,?)",
                        params![string(&o["subject"]), string(&o["met_at"]), n],
                    )?;
                }
            }
        }
    }
    if rec == "msg" && r["kind"] == "digest" {
        for (id, v) in entries(&r["events"]) {
            db.execute("INSERT INTO shown VALUES(?,?,?)", params![id, number(v), n])?;
        }
    }
    Ok(())
}
