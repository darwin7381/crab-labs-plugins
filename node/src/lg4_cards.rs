//! A70–71. The hold belongs to the run. A mailbox read alone never marks a card told.
use super::*;
pub const HELD:&str="not handed over: this run still has not opened any mail (mailbox_open), and this hand-over was sent back once already. Open the mails first (mailbox_open on each), then hand over what the main must decide; if mailbox_open fails, call handoff_main again: the failed open counts. Rewording the hand-over does not count.";
const FIRST:&str="not handed over: this run has not opened any mail (mailbox_open). Open each mail first: the sender then sees 車道讀過, not the main's read, and a category your focus card leaves to the main is still yours to read and prepare. Then hand over what the main must decide, written so that it does not have to open the mail: #id, sender, deadline, what is asked, the facts in the mail (numbers, file paths, the options given), your recommendation and its ground, what you did not check. Pure notices: check them off and put one line in the receipt. If a mail cannot be opened (mailbox_open fails), call handoff_main again: the failed open counts. Until a mailbox_open in this run, handoff_main is sent back again, whatever its wording.";
pub fn words(d: &Value) -> String {
    match s(&d["decision"]) {
        "changed" => format!("改成：{}", s(&d["note"]).trim()),
        "declined" => "不做".into(),
        "as_recommended" => "照建議".into(),
        x => x.into(),
    }
}
pub fn card_lines(c: &Value, clock: &Clock) -> Vec<String> {
    let mut lines = vec![];
    for (k, label, default) in [
        ("decide", "要你決定", "（卡上沒寫）"),
        ("deadline", "期限", ""),
        ("facts", "關鍵事實", ""),
        ("recommend", "建議", "（沒有建議）"),
        ("basis", "根據", ""),
        ("then", "說好之後", ""),
    ] {
        let val = string(&c[k]);
        let x = if val.trim().is_empty() {
            default
        } else {
            val.trim()
        };
        if !x.is_empty() {
            lines.push(format!(
                "{label}：{}",
                if k == "deadline" {
                    clock.when(x)
                } else {
                    x.into()
                }
            ))
        }
    }
    lines
}
pub fn title(d: &Value) -> String {
    if yes(&d["title"]) {
        format!("「{}」", string(&d["title"]))
    } else {
        String::new()
    }
}
fn tool_brief(t: &Value) -> String {
    let name = s(&t["name"]);
    let mut name = name
        .strip_prefix("mcp__lane__")
        .map(|s| format!("lane:{s}"))
        .unwrap_or(name.into());
    let a = &t["input"];
    let arg = ["command", "file_path", "query", "text"]
        .iter()
        .find_map(|k| a.get(k).filter(|v| !v.is_null()).map(string))
        .unwrap_or_else(|| {
            if a.as_object().is_some_and(|o| !o.is_empty()) {
                a.to_string()
            } else {
                String::new()
            }
        });
    if !arg.is_empty() {
        name += &format!(" `{}`", take(&fold(&arg), 120))
    }
    name
}
fn hand_back(tok: &Value, actions: Option<Rows>, clock: &Clock) -> String {
    let d = &tok["decision"];
    if !d.is_object() {
        tracing::warn!("lanes: handBackBlock formatting failed");
        return String::new();
    }
    let mut lines=vec![String::new(),format!("〔系統附上｜一來一回〕主線先前回的決定：{}（信箱 #{}{}）。分身照決定做不下去，整件交回你；這件事不會再問第二次。",words(d),string(&d["mail_id"]),title(d)),"── 決定卡 ──".into()];
    lines.extend(card_lines(&d["card"], clock));
    lines.push("── 這一趟做到哪（帳本）──".into());
    match actions {
        None => {
            tracing::warn!("lanes: handBackBlock ledger unavailable");
            lines.push("- （帳本暫時無法讀取）".into())
        }
        Some(a) if a.is_empty() => lines.push("- （這一趟在帳本裡還沒有紀錄）".into()),
        Some(a) => lines.extend(
            a.iter()
                .map(|x| format!("- {}", clip(&string(&x["text"]), 200))),
        ),
    }
    let used: Vec<_> = arr(&tok["calls"])
        .iter()
        .rev()
        .filter(|c| c["name"] != "mcp__lane__handoff_main")
        .take(10)
        .collect();
    if !used.is_empty() {
        lines.push("── 這一趟用過的工具 ──".into());
        lines.extend(
            used.into_iter()
                .rev()
                .map(|c| format!("- {}", tool_brief(c))),
        )
    }
    lines.join("\n")
}
fn cards_block(tok: &mut Value, e: &Value, clock: &Clock) -> String {
    let Some(cards) = tok["cards"].as_array_mut() else {
        return String::new();
    };
    let mut lines = vec![];
    let mut n = 0;
    for c in cards {
        if yes(&c["handed"])
            || c["urgency"] == "defer"
            || !arr(&e["waits"])
                .iter()
                .any(|w| w["mail_id"] == c["mail_id"] && pending(w))
        {
            continue;
        }
        n += 1;
        lines.push(format!("── 信 #{} 的決定卡 ──", string(&c["mail_id"])));
        if yes(&c["urgent_because"]) {
            lines.push(format!("等不起：{}", string(&c["urgent_because"])))
        }
        let mut card = c["card"].clone();
        if yes(&c["deadline"]) {
            card["deadline"] = c["deadline"].clone()
        }
        lines.extend(card_lines(&card, clock));
        c["handed"] = json!(true);
    }
    if n == 0 {
        return String::new();
    }
    format!("\n〔系統附上｜這一趟附了決定卡的信（{n} 封）〕照卡就能決定的，用 mailbox_decide(id, decision) 回：讀信線會接著做完（回信、勾掉）並向 Joey 回報，你不用再為那幾封回報。\n{}",lines.join("\n"))
}

/// A65–68 own attention, blocked facts and the actual reassignment.
pub trait Handover {
    fn request(&mut self) -> Result<(), String>;
    fn actions(&self, event: &str, lane: &str) -> Option<Rows> {
        let _ = (event, lane);
        None
    }
    fn note_blocked(&mut self) -> Option<String> {
        None
    }
    fn deliver(&mut self, request: Value) -> String;
    fn interim(&mut self, _hid: &str) -> Option<(String, String)> {
        None
    }
}
pub fn handoff(
    tok: &mut Value,
    lane: &Value,
    e: &Value,
    args: &Value,
    attention: &Value,
    receipted: bool,
    has_call: bool,
    main_phase: Option<&str>,
    now: i64,
    clock: &Clock,
    port: &mut impl Handover,
    out: &mut Effects,
) -> Tool {
    let text = string(&args["text"]);
    let text = text.trim();
    if text.is_empty() {
        return Err("empty text".into());
    }
    let decision = yes(&tok["decision"]);
    let mail = lane["kind"] == "mail" && !decision;
    if mail && num(&tok["mailOpened"]) <= 0 && arr(&tok["sameRefused"]).is_empty() {
        if !yes(&tok["mailHandoffWarned"]) {
            tok["mailHandoffWarned"] = json!(true);
            push(
                &mut tok["holds"],
                json!({"check":"mail_open","tools":["handoff_main"],"need":"mail_open","again":HELD,"at":iso(now),"n":0}),
            );
            return Ok(FIRST.into());
        }
        if !yes(&tok["mailOpenTried"]) {
            let n = if let Some(h) = tok["holds"]
                .as_array_mut()
                .and_then(|v| v.iter_mut().find(|x| x["check"] == "mail_open"))
            {
                h["n"] = json!(num(&h["n"]) + 1);
                h["n"].clone()
            } else {
                json!(1)
            };
            let row = json!({"lane":lane["id"],"run":tok["runId"],"event":tok["evId"],"check":"mail_open","tool":"handoff_main","n":n});
            out.push(Run(merge(row.clone(), json!({"kind":"refusal_held"}))));
            out.push(Logos("lane.refusal_held", row));
            return Ok(HELD.into());
        }
    }
    if lane["kind"] == "fork" && !decision {
        return Ok("refused: a fork does not hand its work back to the main (it does not merge back). Tell Joey the result yourself with notify_joey (ask_joey if he must decide); the main reads it in its digest. Nothing was handed over.".into());
    }
    if receipted {
        return Ok("排程回執已記錄，這件工作不會再交給主線。".into());
    }
    let close = if has_call || yes(&e["call_id"]) {
        ". 這一趟的 Call 已經交給主線，由主線交 complete；你用 `receipt` 收尾時不要帶 run_id，steps 照列。"
    } else {
        "; close with receipt."
    };
    let obs = arr(&e["obligations"]);
    let deferred = obs.iter().find(|o| {
        o["kind"] == "main" && o["state"] == "open" && yes(&o["defer"]) && !yes(&o["woke"])
    });
    let woken = obs
        .iter()
        .find(|o| o["kind"] == "main" && o["state"] == "open" && yes(&o["item"]))
        .filter(|o| mail && yes(&o["card"]));
    let correction = obs.iter().find(|o| {
        !decision && o["kind"] == "main" && owing(o) && !yes(&o["defer"]) && !yes(&o["card"])
    });
    let mut flags = json!({});
    let mut full = text.to_owned();
    let mut appendix = String::new();
    let (rule, urgency, ob, mode) = if let Some(o) = deferred {
        flags = json!({"woke":"urgent"});
        let block = cards_block(tok, e, clock);
        if !block.is_empty() {
            full += &format!("\n{block}")
        }
        ("handoff-woke-deferred", "interrupt", o, 0)
    } else if let Some(o) = woken {
        flags = json!({"woke":"urgent","added":true});
        ("handoff-addToMain", "interrupt", o, 1)
    } else if let Some(o) = correction {
        flags = json!({"added":true,"correction":true});
        full = format!("〔更正｜同一件事先前交給你的那則〕{text}");
        ("handoff-addToMain", "ordered", o, 2)
    } else {
        if let Err(why) = port.request() {
            return Ok(why);
        }
        let cards = cards_block(tok, e, clock);
        appendix = if decision {
            hand_back(tok, port.actions(s(&tok["evId"]), s(&lane["id"])), clock)
        } else {
            cards
        };
        ("handoff_main", "ordered", &Value::Null, 3)
    };
    if mode != 2 {
        if let Some(line) = port.note_blocked() {
            let target = if mode == 3 { &mut appendix } else { &mut full };
            if !target.is_empty() {
                target.push('\n')
            }
            target.push_str(&line);
        }
    }
    let hid=port.deliver(json!({"kind":"handoff","rule":rule,"urgency":urgency,"lane":lane["id"],"event":tok["evId"],"text":full,"ob":ob,"attention":attention,"appendix":appendix,"request":mode==3}));
    tok["handedOver"] = json!(true);
    out.push(Logos("lane.escalate",merge(json!({"lane":lane["id"],"thread":lane["thread"],"event":tok["evId"],"class":tok["cls"],"to":"main","handoff":hid,"main_phase":main_phase}),flags)));
    let mut reply=match mode{
        0=>format!("handed to the main: {} (this matter was waiting in its mailbox). It takes over and reports to Joey. Do not notify Joey about this yourself",if can_wait(attention,now){"it gets your text at turn end, the next tool boundary after 15 minutes, or in an idle batch"}else{"it is woken now with your text"}),
        1=>format!("handed to the main: your text goes to it with the hand-over its card already woke it for ({hid}). It takes over and reports to Joey. Do not notify Joey about this yourself"),
        2=>format!("handed to the main as a correction of {hid}: it gets this text marked 更正 with the earlier hand-over. It takes over and reports to Joey. Do not notify Joey about this yourself"),
        _=>"handed to the main: it gets your text, takes over and reports to Joey. Do not notify Joey about this yourself".into()
    };
    reply += close;
    if mode == 3 {
        if let Some((receipt, to)) = port.interim(&hid) {
            reply+=&format!(" {receipt} The answer is the main's now. You may still tell {to} your own part (what you are doing, by when) with reply_agent, once; do not answer for the main.")
        }
    }
    Ok(reply)
}

pub fn waiting(mail: &Value, now: i64) -> Rows {
    arr(mail).iter().filter(|m|yes(&m["card"])&&!yes(&m["decision"])&&m["status"]!="checked").map(|m|{
        let c=&m["card"];let deadline=string(&c["deadline"]);
        json!({"id":num(&m["id"]),"title":string(&m["title"]),"decide":string(&c["decide"]),"deadline":deadline,"overdue":parse_iso(&deadline).is_some_and(|t|t<now)})
    }).collect()
}
#[derive(Default, Debug)]
pub struct View {
    pub lines: Vec<String>,
    pub cards: Vec<i64>,
}
impl View {
    pub fn context(&self) -> String {
        if self.lines.is_empty() {
            "〔信箱〕現在沒有等你決定的件。".into()
        } else {
            self.lines.join("\n")
        }
    }
    pub fn render(r: &Value, ms: u64, clock: &Clock) -> Self {
        let mut view = Self::default();
        if yes(&r["ok"]) && r["items"].is_array() {
            let items = arr(&r["items"]);
            if items.is_empty() {
                return view;
            }
            view.lines.push(format!("〔信箱有 {} 件等你決定（從信箱讀的；等得起的不會單獨叫醒你，快到期才會；用 mailbox_decide 回，要看卡用 mailbox_open）〕",items.len()));
            for it in items.iter().take(10) {
                let id = num(&it["id"]);
                view.cards.push(id);
                let title = if yes(&it["title"]) {
                    format!("「{}」", clip(&string(&it["title"]), 60))
                } else {
                    String::new()
                };
                let what = if it["decide"].is_null() {
                    "（卡上沒寫）".into()
                } else {
                    clip(&string(&it["decide"]), 160)
                };
                let due = if yes(&it["deadline"]) {
                    clock.stamp(&string(&it["deadline"]))
                } else {
                    "—".into()
                };
                let overdue = if yes(&it["overdue"]) {
                    "（已過期）"
                } else {
                    ""
                };
                view.lines.push(format!(
                    "• #{id}{title}｜要你決定：{what}｜期限 {due}{overdue}"
                ));
            }
            if items.len() > 10 {
                view.lines
                    .push(format!("另有 {} 件：用 mailbox_list 看", items.len() - 10))
            }
        } else {
            let why = if r == "timeout" {
                format!("{} 秒內沒有回應", (ms as f64 / 1000.).round())
            } else if yes(&r["why"]) {
                take(&string(&r["why"]), 120)
            } else {
                "agent-inbox daemon 沒有回應".into()
            };
            view.lines.push(format!(
                "〔信箱〕等你決定的件現在讀不到（{why}）；用 mailbox_list 看。"
            ))
        }
        view
    }
    pub async fn read(
        clock: &Clock,
        ms: u64,
        read: impl std::future::Future<Output = Value>,
    ) -> Self {
        let r = tokio::time::timeout(Duration::from_millis(ms), read)
            .await
            .unwrap_or(json!("timeout"));
        Self::render(&r, ms, clock)
    }
}
pub async fn with_mailbox(
    context: Option<String>,
    accepted: bool,
    clear: bool,
    mail: impl std::future::Future<Output = View>,
    watch: impl std::future::Future<Output = String>,
) -> Option<String> {
    if !accepted || context.is_none() {
        return context;
    }
    let (m, w) = tokio::join!(
        async {
            if clear {
                String::new()
            } else {
                mail.await.context()
            }
        },
        watch
    );
    Some(
        [context.unwrap(), m, w]
            .into_iter()
            .filter(|x| !x.is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[derive(Default)]
    struct Mock(Value);
    impl Handover for Mock {
        fn request(&mut self) -> Result<(), String> {
            Ok(())
        }
        fn deliver(&mut self, r: Value) -> String {
            self.0 = r;
            "ho-7".into()
        }
    }
    fn give(tok: &mut Value, port: &mut Mock) -> String {
        handoff(
            tok,
            &json!({"kind":"mail","id":"m"}),
            &json!({}),
            &json!({"text":"  轉交 "}),
            &Value::Null,
            false,
            false,
            None,
            0,
            &Clock::default(),
            port,
            &mut vec![],
        )
        .unwrap()
    }
    #[test]
    fn read_first_and_hold_until_attempted() {
        let mut p = Mock::default();
        let mut t = json!({});
        assert_eq!(give(&mut t, &mut p), FIRST);
        assert_eq!(give(&mut t, &mut p), HELD);
        assert!(p.0.is_null());
        t["mailOpenTried"] = json!(true);
        assert!(give(&mut t, &mut p).starts_with("handed"));
        assert!(give(&mut json!({"sameRefused":["mail-1"]}), &mut p).starts_with("handed"));
    }
    #[test]
    fn missing_segment_preserves_card_and_calls() {
        let mut p = Mock::default();
        let mut t = json!({"decision":{"mail_id":8,"decision":"declined","card":{"decide":"哪一天"}},"calls":[{"name":"Read","input":{"file_path":"x"}},{"name":"mcp__lane__handoff_main"}]});
        give(&mut t, &mut p);
        let a = s(&p.0["appendix"]);
        assert!(
            a.contains("哪一天")
                && a.contains("帳本暫時無法讀取")
                && a.contains("Read `x`")
                && !a.contains("handoff_main")
        );
    }
    #[tokio::test]
    async fn context_order_timeout_and_clear() {
        let mut mail = (2..=12)
            .rev()
            .map(|m| json!({"id":m,"card":{"deadline":iso(1000)}}))
            .collect::<Rows>();
        mail.push(json!({"id":1,"card":{},"status":"checked"}));
        let items = waiting(&json!(mail), 1001);
        let c = Clock::new(None, None);
        let view = View::render(&json!({"ok":true,"items":items}), 4000, &c);
        assert_eq!(view.cards, (3..=12).rev().collect::<Vec<_>>());
        assert!(view.lines[1].starts_with("• #12") && view.lines[1].ends_with("（已過期）"));
        assert_eq!(view.lines.last().unwrap(), "另有 1 件：用 mailbox_list 看");
        let t = View::render(&json!("timeout"), 4000, &c);
        assert!(t.cards.is_empty() && t.context().contains("4 秒內沒有回應"));
        assert!(View::read(&c, 1, std::future::pending())
            .await
            .cards
            .is_empty());
        for clear in [true, false] {
            let text = with_mailbox(
                Some("ctx".into()),
                true,
                clear,
                async { View::default() },
                async { "watch".into() },
            )
            .await
            .unwrap();
            assert_eq!(
                text,
                if clear {
                    "ctx\nwatch"
                } else {
                    "ctx\n〔信箱〕現在沒有等你決定的件。\nwatch"
                }
            );
        }
    }
}
