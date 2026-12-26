//! A50. Read-only use of the ledger's indexed records, in ordinal order.
use super::*;
use digest::View;
use std::{
    collections::HashMap,
    os::unix::fs::{FileExt, MetadataExt},
    path::Path,
};

const KINDS: [&str; 10] = [
    "action",
    "commitment",
    "escalation",
    "memory_proposal",
    "memory_decision",
    "receipt",
    "notify",
    "fyi",
    "stop",
    "lane_lifecycle",
];

pub fn indexed(dir: &Path, name: &str, ident: &str, start: u64, bytes: usize) -> crate::Res<V> {
    if Path::new(name).file_name() != Some(name.as_ref()) {
        return Err("unknown ledger segment".into());
    }
    let file = std::fs::File::open(dir.join(name))?;
    let meta = file.metadata()?;
    if format!("{}:{}", meta.dev(), meta.ino()) != ident {
        return Err("ledger segment changed during lookup".into());
    }
    if bytes as u64 > meta.len().saturating_sub(start) {
        return Err("short ledger record".into());
    }
    let mut data = vec![0; bytes];
    file.read_exact_at(&mut data, start)
        .map_err(|_| "short ledger record")?;
    let row: V = serde_json::from_slice(&data).map_err(|_| "invalid ledger record")?;
    if !row["kind"].is_string() {
        return Err("invalid ledger record".into());
    }
    Ok(normalize(row))
}
fn normalize(mut r: V) -> V {
    if r["kind"] == "commitment" && r["refs"]["from"] == "handoff-interim" {
        r["kind"] = json!("action")
    }
    for k in ["text", "lane", "ts"] {
        r[k] = json!(st(&r[k]))
    }
    r
}
fn folded(rows: &[V]) -> Vec<V> {
    let mut out: Vec<V> = vec![];
    let mut at: HashMap<String, usize> = HashMap::new();
    for r in rows.iter().filter(|r| r["kind"].is_string()) {
        let r = normalize(r.clone());
        let k = &r["refs"]["settles"];
        if let Some(&i) = at.get(&st(k)).filter(|_| !k.is_null()) {
            out[i]["text"] = r["text"].clone();
            let mut refs = r["refs"].clone();
            refs["record"] = json!(st(k));
            refs["settled_at"] = r["ts"].clone();
            out[i]["refs"] = refs;
            continue;
        }
        if !r["refs"]["record"].is_null() {
            at.insert(st(&r["refs"]["record"]), out.len());
        }
        out.push(r)
    }
    out
}
pub fn since(v: &V, now: i64) -> Result<Option<i64>, String> {
    let t = s(v).trim();
    if t.is_empty() {
        return Ok(None);
    }
    if let Some(m) = pattern::caps(r"(?i)^-?(\d+(?:\.\d+)?)\s*([smhd])$", t) {
        let unit = match m[2].to_ascii_lowercase().as_str() {
            "s" => 1000,
            "m" => 60_000,
            "h" => 3600_000,
            _ => 86400_000,
        };
        return Ok(Some(now.saturating_sub(
            (m[1].parse::<f64>().unwrap() * unit as f64) as i64,
        )));
    }
    let iso = t.replacen(' ', "T", 1);
    let zoned = pattern::test(r"(?i)(z|[+-]\d{2}:?\d{2})$", &iso);
    parse(&iso).map(|ms|Some(if zoned{ms}else{ms-OFFSET+ms.rem_euclid(1000)})).ok_or_else(||format!("since 格式不對：{}。用時間（2026-11-13 12:00；不寫時區就當成 {ZONE}）或相對時間（-4h、-30m、-2d）。",s(v)))
}
pub fn activity(view: View, from: Option<i64>) -> String {
    let range = from
        .map(|ms| format!("{} 起", stamp(&crate::onsen::iso(ms))))
        .unwrap_or_else(|| "最近 24 小時".into());
    let start = from.unwrap_or(view.now - 86400_000);
    let lines = view
        .events
        .iter()
        .filter(|e| digest::in_views(e) && parse(s(&e["ts"])).unwrap_or(0) >= start)
        .map(|e| view.line(e, true));
    digest::render(lines, view.standing(&Default::default()).0, Some(&range)).0
}
fn row(r: &V, exact: bool) -> String {
    let kind = s(&r["kind"]);
    let refs = &r["refs"];
    let id = &refs[if kind == "commitment" {
        "id"
    } else {
        "proposal_id"
    }];
    let text = s(&r["text"]);
    let preview = if exact {
        text.into()
    } else if kind == "escalation" && yes(&refs["handoff"]) {
        digest::preview(text, 600, s(&refs["handoff"]), 0)
    } else {
        clip(text, 600)
    };
    let lane = if r["lane"] == "router" {
        "分流器"
    } else {
        s(&r["lane"])
    };
    let thread = if yes(&r["thread"]) {
        format!("｜{}", st(&r["thread"]))
    } else {
        String::new()
    };
    let id = if yes(id) {
        format!("{}｜", st(id))
    } else {
        String::new()
    };
    format!(
        "{}｜{kind}｜{lane}{thread}｜{id}{preview}",
        stamp(s(&r["ts"]))
    )
}
fn search<'a>(
    rows: &'a [V],
    kind: &str,
    from: Option<i64>,
    needle: &str,
    summary: &str,
    told: bool,
) -> (usize, Vec<&'a V>) {
    let low = needle.to_lowercase();
    let mut re = if !needle.is_empty() && units(needle) <= 200 {
        pattern::Pattern::new(needle, true)
    } else {
        None
    };
    let (mut total, mut exact, mut found) = (0, false, vec![]);
    for r in rows.iter().rev() {
        if !kind.is_empty() && r["kind"] != kind
            || from.is_some_and(|ms| parse(s(&r["ts"])).is_none_or(|t| t < ms))
        {
            continue;
        }
        if told && !pattern::test(r"^(reply_agent|send_to_agent)\s*→", s(&r["text"])) {
            continue;
        }
        if !needle.is_empty() {
            let refs = if yes(&r["refs"]) {
                r["refs"].to_string()
            } else {
                String::new()
            };
            let hay = format!(
                "{} {} {} {refs}",
                s(&r["text"]),
                s(&r["lane"]),
                st(&r["thread"])
            );
            if !hay.to_lowercase().contains(&low) && !re.as_mut().is_some_and(|p| p.test(&hay)) {
                continue;
            }
        }
        if !summary.is_empty() && r["refs"]["summary_item"] == summary {
            if !exact {
                found.clear();
                total = 0;
                exact = true
            }
        } else if exact {
            continue;
        }
        total += 1;
        if found.len() < 30 {
            found.push(r)
        }
    }
    found.reverse();
    (total, found)
}
fn cap(total: usize, len: usize) -> String {
    if total > len {
        format!("，只顯示最新 {len} 筆")
    } else {
        String::new()
    }
}
pub fn query(view: View, raw: &[V], q: &V) -> String {
    if yes(&q["handoff"]) {
        let rows = raw
            .iter()
            .filter(|r| r["kind"] == "escalation" && r["refs"]["handoff"] == q["handoff"])
            .map(|r| s(&r["text"]))
            .collect::<Vec<_>>();
        return if rows.is_empty() {
            format!("帳本沒有交接 {} 的紀錄。", st(&q["handoff"]))
        } else {
            rows.join("\n\n")
        };
    }
    let from = match since(&q["since"], view.now) {
        Ok(t) => t,
        Err(e) => return e,
    };
    let k = s(&q["kind"]).trim().to_lowercase();
    let kind = k.as_str();
    let text = s(&q["text"]).trim();
    if st(&q["kind"]).trim().is_empty() && st(&q["text"]).trim().is_empty() {
        return activity(view, from);
    }
    let rows = folded(raw);
    let total = rows.len();
    let counts = KINDS
        .iter()
        .map(|&k| format!("{k} {}", rows.iter().filter(|r| r["kind"] == k).count()))
        .collect::<Vec<_>>()
        .join("、");
    let kinds = KINDS.join(" | ");
    let dash = |x: &str| {
        if x.is_empty() {
            "-".into()
        } else {
            x.to_owned()
        }
    };
    let echo = format!(
        "since={} kind={} text={}",
        dash(s(&q["since"]).trim()),
        dash(kind),
        dash(&clip(text, 80))
    );
    let base = (|| {
        if total == 0 {
            return format!("帳本還沒有任何紀錄（ledger.jsonl 不存在或是空的）。{echo}");
        }
        let mut lines = vec![];
        let known = kind.is_empty() || KINDS.contains(&kind);
        let mut hit = if !known {
            let needle = if text.is_empty() { kind } else { text };
            lines.push(format!("kind「{kind}」不是帳本的種類。可用的種類：{kinds}（帳本現有筆數：{counts}）。已改成在全部種類裡做全文比對「{needle}」。"));
            search(&rows, "", from, needle, text, false)
        } else {
            search(&rows, kind, from, text, text, false)
        };
        if known && hit.0 == 0 && !kind.is_empty() {
            let what = if text.is_empty() {
                "（不限內容）".into()
            } else {
                format!("「{text}」")
            };
            lines.push(format!("帳本裡沒有符合的 kind={kind} 紀錄。可用的種類：{kinds}（帳本現有筆數：{counts}）。已改成在全部種類裡比對{what}。"));
            hit = search(&rows, "", from, text, text, false)
        }
        if hit.0 == 0 && !kind.is_empty() {
            let len = total.min(10);
            lines.push(format!("在指定的範圍內沒有符合的紀錄（帳本共 {total} 筆；各種類：{counts}）。改列帳本最新的 {len} 筆。"));
            hit = (len, rows[total - len..].iter().collect())
        }
        if hit.0 == 0 {
            return format!(
                "帳本查詢：沒有符合的紀錄（帳本共 {total} 筆；各種類現有筆數：{counts}）。{echo}"
            );
        }
        lines.push(format!(
            "帳本查詢：符合 {} 筆{}（舊→新，時間為 {ZONE}）。{echo}",
            hit.0,
            cap(hit.0, hit.1.len())
        ));
        lines.extend(
            hit.1
                .iter()
                .map(|r| row(r, !text.is_empty() && r["refs"]["summary_item"] == text)),
        );
        lines.push(format!("（以上只是符合條件的紀錄。帳本各種類現有筆數：{counts}。整天每件事一行的完整清單：ledger_query() 不帶參數。）"));
        lines.join("\n")
    })();
    if kind != "commitment" {
        return base;
    }
    let (total, items) = search(&rows, "action", from, text, "", true);
    let mut fresh = items
        .iter()
        .map(|r| row(r, false))
        .filter(|line| !base.contains(line))
        .collect::<Vec<_>>();
    if fresh.is_empty() {
        fresh.push(
            if items.is_empty() {
                "（這個範圍內沒有）"
            } else {
                "（都已列在上面）"
            }
            .into(),
        )
    }
    format!("{base}\n〔窗口內對 peer 說過的話：{total} 筆{}（reply_agent / send_to_agent 的 action 紀錄；沒有記成承諾的轉述或答應也在這裡，要自己看一眼；舊→新，時間為 {ZONE}）〕\n{}",cap(total,items.len()),fresh.join("\n"))
}
pub fn brief(
    view: View,
    agent: &str,
    generation: i64,
    focus: Option<&str>,
    running: &[String],
) -> String {
    let mut commitments = vec![];
    let mut replies = vec![];
    let mut pending = vec![];
    for e in view.events {
        for t in arr(&e["promised"]) {
            commitments.push(format!(
                "- {}",
                cut(t.as_str().unwrap_or(s(&t["text"])), 240)
            ))
        }
        if e["state"] != "open" {
            continue;
        }
        for o in arr(&e["obligations"])
            .iter()
            .filter(|o| o["owner"] == "main" && o["state"] == "open")
        {
            if o["kind"] == "main" && !yes(&o["into"]) {
                pending.push(format!(
                    "- {}〔{}〕{}",
                    if yes(&o["told"]) {
                        "（已直接告訴 Joey）"
                    } else {
                        ""
                    },
                    digest::hid(o),
                    digest::handoff(o, s(&e["text"]), 240)
                ))
            }
            let commit = o["level"] == "commitment";
            if o["kind"] == "peer" || commit {
                let due = if yes(&o["due_at"]) {
                    format!(
                        "（{} {}）",
                        if commit { "期限" } else { "提醒時間" },
                        crate::onsen::iso(n(&o["due_at"]) + OFFSET)[..16].replace("T", " ")
                    )
                } else {
                    String::new()
                };
                replies.push(format!(
                    "- {} {}：「{}」{due}",
                    if commit { "答應" } else { "待回覆" },
                    st(&o["to"]),
                    cut(s(&o["what"]), 120)
                ))
            }
        }
    }
    let lanes = view
        .lanes
        .iter()
        .filter(|l| l["status"] != "closed")
        .map(|l| {
            format!(
                "- {}（{}）{} {}",
                digest::label(l),
                st(&l["id"]),
                if yes(&l["title"]) {
                    format!("「{}」", st(&l["title"]))
                } else {
                    String::new()
                },
                if running.contains(&st(&l["id"])) {
                    "執行中"
                } else {
                    "閒置"
                }
            )
        })
        .collect::<Vec<_>>();
    let tail = |a: Vec<String>, max, empty: &str| {
        if a.is_empty() {
            empty.to_owned()
        } else {
            a[a.len().saturating_sub(max)..].join("\n")
        }
    };
    let mut out=vec![format!("〔系統通知｜主線交接〕你是 {agent} 的主線（第 {generation} 代）。Joey 要求把主線換成新的 session，你就是新的主線；上一代 session 已經結束，它的對話不在你的 context 裡。"),
    "下面是交接內容，全部來自磁碟上的焦點卡與帳本。要細節用 ledger_query。先把焦點卡讀過，接著做手上的事；不用回覆這則通知。".into(),
    "\n## 焦點卡（上一代主線寫的）".into(),focus.unwrap_or(context::NO_FOCUS).into(),"\n## 答應過別人的事".into(),tail(commitments,12,"（帳本裡沒有）")];
    if !replies.is_empty() {
        out.extend(["\n## 主線待回覆與承諾".into(), replies.join("\n")])
    }
    out.extend([
        "\n## 交給主線、還要你處理的事".into(),
        tail(pending, 8, "（沒有）"),
        "\n## 開著的車道".into(),
        tail(lanes, usize::MAX, "（沒有）"),
        "\n## 最近 24 小時的活動清單".into(),
        activity(view, None),
    ]);
    out.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn time_and_matching() {
        let t = parse("2026-12-20T04:00:00Z").unwrap();
        assert_eq!(since(&json!("2026-12-20 12:00"), 0), Ok(Some(t)));
        let data = [
            json!({"kind":"action","ts":crate::onsen::iso(t-14400000),"text":"RESTART"}),
            json!({"kind":"receipt","ts":crate::onsen::iso(t-14400001),"text":"retry"}),
        ];
        let out = query(
            View {
                now: t,
                ..View::default()
            },
            &data,
            &json!({"since":"-4h","text":"re(st|tr)"}),
        );
        assert!(out.contains("符合 1 筆") && out.contains("RESTART"));
    }
    #[test]
    fn newest_thirty_and_exact() {
        let long = "甲".repeat(800);
        let rows=(0..35).map(|i|json!({"kind":"action","text":format!("[{i}]{long}"),"refs":{"summary_item":format!("s-{i}")}})).collect::<Vec<_>>();
        let r = query(View::default(), &rows, &json!({"kind":"action"}));
        assert!(
            r.contains("符合 35 筆，只顯示最新 30 筆")
                && !r.contains("[4]")
                && r.find("[5]").unwrap() < r.find("[34]").unwrap()
                && !r.contains(&long)
        );
        assert!(query(View::default(), &rows, &json!({"text":"s-8"})).contains(&long));
    }
    #[test]
    fn settlements_and_corrections() {
        let rows = [
            json!({"kind":"action","text":"sent","refs":{"record":"k"}}),
            json!({"kind":"action","text":"done","refs":{"settles":"k"}}),
            json!({"kind":"escalation","text":"1","refs":{"handoff":"h"}}),
            json!({"kind":"escalation","text":"2","refs":{"handoff":"h"}}),
        ];
        assert_eq!(folded(&rows)[0]["text"], "done");
        assert_eq!(
            query(
                View::default(),
                &rows,
                &json!({"handoff":"h","since":"bad"})
            ),
            "1\n\n2"
        );
    }
}
