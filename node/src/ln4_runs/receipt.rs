//! A73 follows A72's validation, result spool and closeAccount.
use super::*;

fn word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}
fn digits(s: &[u8], n: usize) -> bool {
    s.get(..n).is_some_and(|b| b.iter().all(u8::is_ascii_digit))
}
fn ignored(s: &[u8], boundary: bool) -> Option<usize> {
    if digits(s, 4)
        && s.get(4) == Some(&b'-')
        && digits(&s[5..], 2)
        && s.get(7) == Some(&b'-')
        && digits(&s[8..], 2)
    {
        return Some(10);
    }
    for n in [2, 1] {
        if digits(s, n) && s.get(n) == Some(&b':') && digits(&s[n + 1..], 2) {
            let end = n + 3;
            return Some(if s.get(end) == Some(&b':') && digits(&s[end + 1..], 2) {
                end + 3
            } else {
                end
            });
        }
    }
    if boundary {
        for prefix in ["fu", "run", "ev", "mesh"] {
            let n = prefix.len();
            if !s
                .get(..n)
                .is_some_and(|x| x.eq_ignore_ascii_case(prefix.as_bytes()))
            {
                continue;
            }
            let p = n + usize::from(s.get(n) == Some(&b'-'));
            let count = s[p..].iter().take_while(|x| x.is_ascii_hexdigit()).count();
            if count >= 2 && !s.get(p + count).is_some_and(|x| word(*x)) {
                return Some(p + count);
            }
        }
    }
    None
}
pub fn fingerprint(outcome: &str, a: &Value) -> String {
    let raw = ["did", "summary", "happened"]
        .into_iter()
        .filter_map(|k| a[k].as_str())
        .find(|s| !s.trim().is_empty())
        .unwrap_or("");
    let mut body = String::new();
    let mut pos = 0;
    while pos < raw.len() {
        if let Some(n) = ignored(
            &raw.as_bytes()[pos..],
            pos == 0 || !word(raw.as_bytes()[pos - 1]),
        ) {
            body.push('#');
            pos += n
        } else {
            let ch = raw[pos..].chars().next().unwrap();
            body.push(ch);
            pos += ch.len_utf8()
        }
    }
    format!(
        "{}|{}",
        outcome.trim().to_lowercase(),
        folded(&body).trim().to_lowercase()
    )
}
fn bigrams(s: &str) -> HashSet<(u16, u16)> {
    s.encode_utf16().zip(s.encode_utf16().skip(1)).collect()
}
pub fn same_outcome(x: &str, y: &str) -> bool {
    let (Some((a, l)), Some((b, r))) = (x.split_once('|'), y.split_once('|')) else {
        return false;
    };
    if a != b || l.is_empty() || r.is_empty() {
        return false;
    }
    if l == r {
        return true;
    }
    let (l, r) = (bigrams(l), bigrams(r));
    let n = l.intersection(&r).count();
    n > 0 && n * 100 >= 85 * (l.len() + r.len() - n)
}

/// Clean report, step text, blocked facts and stripped summary come from validation.
/// A45 resolves the deadline expression. A49 owns the held line and step suffix.
pub trait ReceiptIo: Journal {
    fn queued_check(&self, _f: &Value) -> Option<Item> {
        None
    }
    fn drop_check(&mut self, _it: Item, _why: &str) {}
    fn withdraw_check(&mut self, _f: &Value) {}
    fn chain_ended(&mut self, _lane: &Lane, _tok: &mut Value, _reason: &str, _chain: i64) {}
    fn submit_staged(&mut self, _s: &mut State, _run: &str) -> bool {
        false
    }
    fn note_blocked(&mut self, _tok: &mut Value) {}
    fn commitment_by(&self, _what: &str) -> Option<String> {
        None
    }
    fn promise(&mut self, _id: &str, _data: Value) {}
    async fn flush_held(&mut self, _lane: &Lane, _tok: &mut Value) -> String {
        String::new()
    }
}
pub struct Accepted<'a> {
    pub args: &'a Value,
    pub outcome: &'a str,
    pub run_id: &'a str,
    pub scheduled: bool,
    pub report: Option<&'a Value>,
    pub summary: &'a str,
    pub steps: Option<&'a [Value]>,
    pub not_done: &'a str,
    pub blocked: Option<&'a Value>,
    pub sender: &'a str,
}
pub(super) fn blocked_line(f: &Value) -> String {
    let targets = list(&f["targets"]);
    let first = targets
        .iter()
        .take(3)
        .map(string)
        .collect::<Vec<_>>()
        .join("、");
    let more = if targets.len() > 3 {
        format!(" 等 {} 個", targets.len())
    } else {
        String::new()
    };
    format!("〔系統〕這一趟 {} 次寫入或指令被擋：{first}{more}", f["n"])
}
fn is_none(s: &str) -> bool {
    if s.is_empty() {
        return true;
    }
    let lower = s.trim().to_lowercase();
    for w in [
        "無",
        "无",
        "沒有",
        "没有",
        "無需",
        "不需要",
        "不用",
        "none",
        "nothing",
        "n/a",
        "nil",
        "no",
        "-",
        "—",
        "–",
    ] {
        if let Some(rest) = lower.strip_prefix(w) {
            if rest
                .chars()
                .all(|c| c.is_whitespace() || ".。!！".contains(c))
            {
                return true;
            }
            if !matches!(w, "no" | "-" | "—" | "–")
                && rest.starts_with(|c: char| {
                    c.is_whitespace()
                        || ".,;:!?([{<-—–~…/。，、；：！？（）【】「」『』〔〕《》～".contains(c)
                })
            {
                return true;
            }
        }
    }
    false
}
pub async fn finish(
    io: &mut impl ReceiptIo,
    s: &mut State,
    lane: &Lane,
    tok: &mut Value,
    a: Accepted<'_>,
) -> String {
    let run = string(&tok["runId"]);
    let id = string(&tok["evId"]);
    let fp = fingerprint(a.outcome, a.args);
    let thread = s.threads.get_mut(&lane.thread);
    let has_thread = thread.is_some();
    let mut prev = Value::Null;
    if let Some(th) = thread {
        prev = std::mem::replace(&mut th["fu_fp"], json!(fp))
    }
    let unchanged = flag(&tok["followup"]) && prev.as_str().is_some_and(|p| same_outcome(p, &fp));
    let mut chain = "";
    if unchanged {
        tok["unchanged"] = json!(true);
        let mut dropped = Vec::new();
        for f in &mut s.followups {
            if f["thread"] == lane.thread
                && f["run"] == run
                && (f["state"] == "pending" || io.queued_check(f).is_some())
            {
                f["state"] = json!("ended");
                f["ended"] = json!("no-change");
                dropped.push(f.clone());
            }
        }
        if !dropped.is_empty() {
            io.save(s);
            for f in &dropped {
                if let Some(it) = io.queued_check(f) {
                    io.drop_check(it, "followup ended before delivery")
                }
                if f["onsen"] == "submitted" {
                    io.withdraw_check(f)
                }
            }
            io.chain_ended(
                lane,
                tok,
                "no-change",
                dropped
                    .iter()
                    .map(|f| f["chain"].as_i64().unwrap_or(1))
                    .max()
                    .unwrap()
                    - 1,
            );
            chain="; the follow-up you scheduled in this run was cancelled: your outcome is the same as the previous run's, so this thread now waits for a new event or Joey";
        }
        io.save(s)
    }
    if !io.submit_staged(s, &run) && !unchanged && has_thread && prev != fp {
        io.snapshot(s)
    }
    let note = cut(
        if flag(&a.args["summary"]) {
            a.summary
        } else {
            a.report.map_or("", |r| field(r, "happened"))
        },
        200,
    );
    let undone = if a.not_done.is_empty() {
        String::new()
    } else {
        format!("沒做：{}", a.not_done)
    };
    let mut refs = json!({});
    if let Some(rep) = a.report {
        let did = [field(rep, "happened"), &undone, field(rep, "did")]
            .into_iter()
            .filter(|s| !s.is_empty() && *s != "無" && !s.eq_ignore_ascii_case("none"))
            .collect::<Vec<_>>()
            .join("；");
        io.note(&id, json!({"did":cut(&did,300)}));
        refs = json!({"report":rep,"class":tok["cls"]});
    } else if !note.is_empty() && !io.event(&id).is_some_and(|e| flag(&e["did"])) {
        io.note(
            &id,
            json!({"did":if undone.is_empty(){note.to_owned()}else{format!("{note}；{undone}")}}),
        )
    }
    let mut text = format!(
        "run {}: {}",
        if a.run_id.is_empty() { "-" } else { a.run_id },
        a.outcome
    );
    if !note.is_empty() {
        text.push_str(&format!(" — {note}"))
    }
    if let Some(steps) = a.steps {
        refs["steps"] = json!(steps);
        text.push_str(&format!(
            "\n步驟 {} 步，{}",
            steps.len(),
            if undone.is_empty() {
                "都做了"
            } else {
                &undone
            }
        ))
    }
    if let Some(bl) = a.blocked {
        refs["blocked"] = bl.clone();
        text.push_str(&format!("\n{}", blocked_line(bl)))
    }
    let mut row =
        json!({"lane":lane.id,"thread":lane.thread,"event":id,"kind":"receipt","text":text});
    if refs != json!({}) {
        row["refs"] = refs
    }
    io.ledger(row);
    if a.blocked.is_some() {
        io.note_blocked(tok)
    }
    if let Some(rep) = a.report.filter(|_| !flag(&tok["commitments"])) {
        let words = field(rep, "promised");
        if !is_none(words) {
            let who = s
                .threads
                .get(&lane.thread)
                .map(|t| field(t, "peer"))
                .filter(|p| !p.is_empty())
                .unwrap_or(if a.sender.is_empty() {
                    "未指明"
                } else {
                    a.sender
                })
                .trim();
            let normalized = folded(words);
            let what = cut(normalized.trim(), 500);
            let by = io.commitment_by(what).unwrap_or_else(|| "未說明".into());
            let text = format!("答應 {who}：{what}（時限：{by}）");
            tok["commitments"] = json!(1);
            io.promise(
                &id,
                json!({"by":lane.id,"to":who,"text":text,"words":words,"thread":lane.thread}),
            );
            io.ledger(json!({"lane":lane.id,"thread":lane.thread,"event":id,"kind":"commitment","text":text,
                "refs":{"who":who,"what":what,"by":by,"from":"receipt.promised"},"detail":lane.transcript}));
        }
    }
    let held = if flag(&tok["heldLine"]) {
        format!(" {}", io.flush_held(lane, tok).await)
    } else {
        String::new()
    };
    if a.scheduled && !a.run_id.is_empty() {
        format!(
            "Call result queued for scheduler run {}.{chain}{held}",
            a.run_id
        )
    } else {
        format!("receipt recorded{chain}. {}{held}", io.open_text(&id))
    }
}
