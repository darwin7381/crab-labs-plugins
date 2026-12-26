//! A7–A9. Per-agent differences, structured source classification and wake rules.
use super::{pattern::has, *};
use crate::wake::{self, Item, Rule, Table};
use std::time::SystemTime;

pub struct Router {
    pub cfg: V,
    pub rules: Vec<Rule>,
    pub table: Table,
}
#[derive(Default)]
pub struct Cache {
    last: Option<(SystemTime, ArcRouter)>,
}
pub type ArcRouter = std::sync::Arc<Router>;
impl Cache {
    pub fn get(&mut self, path: &Path) -> ArcRouter {
        let load = (|| -> Res<ArcRouter> {
            let stamp = fs::metadata(path)?.modified()?;
            if let Some((old, cfg)) = &self.last {
                if *old == stamp {
                    return Ok(cfg.clone());
                }
            }
            let cfg = ArcRouter::new(Router::parse(&fs::read_to_string(path)?)?);
            self.last = Some((stamp, cfg.clone()));
            Ok(cfg)
        })();
        load.unwrap_or_else(|e|{
            tracing::warn!("lanes: router.json unreadable ({e}) — everything goes to main");
            ArcRouter::new(Router::parse(r#"{"version":0,"alert_senders":[],"rules":[{"id":"fallback","match":{},"to":"main"}]}"#).unwrap())
        })
    }
}
// serde_json's Value sorts map keys. json_each preserves input property order
// while removing insignificant whitespace, as the old JSON.stringify did.
fn ordered_matches(raw: &str) -> Res<Vec<String>> {
    let db = Connection::open_in_memory()?;
    let mut q=db.prepare("SELECT coalesce(json_extract(value,'$.match'),'{}') FROM json_each(?,'$.rules') ORDER BY key")?;
    let matches = q
        .query_map([raw], |r| r.get(0))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(matches)
}
impl Router {
    pub fn parse(raw: &str) -> Res<Self> {
        let cfg: V = serde_json::from_str(raw)?;
        let mut table = Table::fleet();
        for r in &mut table.rules {
            r.origin.get_or_insert_with(|| "fleet".into());
        }
        let mut rules = vec![];
        if cfg["version"] == 0
            && list(&cfg["rules"]).len() == 1
            && cfg["rules"][0]["id"] == "fallback"
        {
            rules.push(serde_json::from_value(json!({"id":"legacy:fallback","when":{},"to":"main","map":"main","origin":"legacy:fallback"}))?);
            return Ok(Self { cfg, rules, table });
        }
        for r in list(&cfg["wake_rules"]) {
            let mut rule: Rule = serde_json::from_value(r.clone())?;
            rule.origin.get_or_insert_with(|| "agent".into());
            rules.push(rule)
        }
        let fleet: V = serde_json::from_str(fleet::ROUTER).unwrap_or_else(|_| json!({"rules":[]}));
        let baseline = ordered_matches(fleet::ROUTER).unwrap_or_default();
        let own = ordered_matches(raw)?;
        for (i, r) in list(&cfg["rules"]).iter().enumerate() {
            let id = s(&r["id"]);
            if let Some((j, f)) = list(&fleet["rules"])
                .iter()
                .enumerate()
                .rev()
                .find(|(_, f)| f["id"] == id)
            {
                if r["to"] == f["to"] && own.get(i) == baseline.get(j) {
                    continue;
                }
            }
            let to = match s(&r["to"]) {
                "main" => "main",
                "reflex" => "lane:reflex",
                "mail_lane" => "lane:mail",
                "ledger" => "ledger",
                "worker_for_ticket" => "lane:worker",
                "thread_owner" | "quoted_lane" | "topic_worker" => "owner",
                _ => continue,
            };
            let m = &r["match"];
            let kinds = match id {
                "tg-main" => "joey_tg joey_edit joey_form",
                "tg-quote-lane" | "tg-worker-topic" => "joey_tg joey_edit",
                "mesh-mail" => "peer_mail",
                "mesh-scheduled" => "scheduled",
                "mesh-alert" => "alert",
                "mesh-board" => "board",
                "mesh-peer-call" => "peer_call",
                "mail-event" => "mail_event",
                _ if m["source"] == "telegram" => "joey_tg joey_edit joey_form",
                _ => "",
            };
            let mut when = json!({});
            if !kinds.is_empty() {
                when["kind"] = json!(kinds.split(' ').collect::<Vec<_>>())
            }
            if m["from"].is_array() {
                when["sender"] = m["from"].clone()
            }
            if m["no_reply"] == true {
                when["no_reply"] = json!(true)
            }
            if when == json!({}) {
                continue;
            }
            let origin = format!("legacy:{id}");
            rules.push(Rule {
                id: origin.clone(),
                origin: Some(origin),
                when: serde_json::from_value(when)?,
                to: to.into(),
                map: (to == "main").then(|| "main".into()),
            });
        }
        Ok(Self { cfg, rules, table })
    }
    pub fn batch(&self, id: &str) -> bool {
        id == "owner-mail-main"
            || self
                .rules
                .iter()
                .chain(&self.table.rules)
                .find(|r| r.id == id)
                .is_some_and(|r| r.map.as_deref() == Some("batch"))
    }
    pub fn decide(&self, item: &Item, state: &wake::State) -> wake::Verdict {
        wake::decide(item, state, &self.table, &self.rules)
    }
    pub fn item(&self, ev: &V, roster: &[String]) -> Item {
        let explicit = s(&ev["item_kind"]);
        let kind = if !yes(&ev["wake"]) && explicit != "peer_call" && wake_kind(explicit) {
            explicit
        } else {
            source_kind(ev, ev, list(&self.cfg["alert_senders"]), roster)
        };
        let mut sub = if yes(&ev["mail_call"]) {
            "call_reply"
        } else if ev["source"] == "mail" {
            match s(&ev["kind"]) {
                "mail_decision" => "decision",
                "mail_due" => "due",
                k => k,
            }
        } else {
            ""
        };
        if ev["source"] == "mesh" && ev["from"] == "onsen" && ev["no_reply"] == true {
            let take = ev["item_kind"] == "notice" && ev["onsen_items"][0]["kind"] == "notice";
            let fields = s(&ev["text"]).split('｜').take(8).collect::<Vec<_>>();
            let f = |i: usize| fields.get(i).copied().unwrap_or_default();
            if (explicit == "item_notice" || take)
                && has(r"^收件 #\d+\z", f(0))
                && f(1).contains('/')
                && f(2) == "通知"
                && f(3).starts_with("onsen → 等的人 ")
                && !f(4).is_empty()
                && has(r"^失敗 \d+\z", f(5))
                && !f(6).is_empty()
            {
                sub = f(7)
            } else if take && has(r"^[a-z0-9_.-]+\z", f(0)) {
                sub = f(1)
            }
        }
        let opt = |v: &V| yes(v).then(|| string(v));
        Item {
            kind: kind.to_string(),
            urgency: opt(&ev["urgency"]),
            sender: string(&ev["from"]),
            no_reply: yes(&ev["no_reply"]),
            sub: (!sub.is_empty()).then(|| sub.to_owned()),
            deadline: opt(&ev["deadline"]),
            unverified: ev["source"] == "mesh" && ev["verified"] != true,
        }
    }
}
pub fn item_refs(ev: &V) -> V {
    let mut refs = json!({"event_id":ev["id"]});
    for (k, x) in [
        ("thread", &ev["thread"]),
        ("reply_to", &ev["reply_to_id"]),
        ("btcc_msg_id", &ev["btcc_msg_id"]),
        ("run_id", &ev["meta"]["run_id"]),
    ] {
        if yes(x) {
            refs[k] = json!(string(x))
        }
    }
    refs
}
pub fn tag(v: &wake::Verdict, did: &str) -> String {
    let mut out = format!("wake:{}", v.rule);
    if !did.is_empty() && did != out && did != v.rule {
        out.push('/');
        out += did
    }
    out
}
pub fn wake_kind(k: &str) -> bool {
    matches!(
        k,
        "joey_tg"
            | "joey_edit"
            | "joey_form"
            | "peer_call"
            | "peer_mail"
            | "mail_ring"
            | "mail_event"
            | "scheduled"
            | "alert"
            | "board"
            | "wd_keepwarm"
            | "wd_mail"
            | "wd_stall"
            | "wd_restart"
            | "wd_resume"
            | "external"
            | "handoff"
            | "card"
            | "batch"
            | "lane_exit"
            | "own"
            | "mention"
            | "other"
    )
}
pub fn source_kind<'a>(row: &V, ev: &'a V, alerts: &[V], roster: &[String]) -> &'a str {
    let rs = row["source"].as_str().unwrap_or(s(&ev["source"]));
    if rs == "joey" {
        return "joey_tg";
    }
    if ev.is_null() || matches!(rs, "followup" | "main" | "ledger") {
        return "other";
    }
    let meta = &ev["meta"];
    let from = ev["from"]
        .as_str()
        .unwrap_or(s(&row["from"]))
        .trim()
        .to_lowercase();
    match ev["wake"].as_str().unwrap_or(s(&row["wake"])) {
        "keepwarm" => return "wd_keepwarm",
        "stall" => return "wd_stall",
        "restart" => return "wd_restart",
        "resume" => return "wd_resume",
        "mail" => {
            return if meta["ring"] == "true" || from == "mailbox" {
                "mail_ring"
            } else {
                "wd_mail"
            }
        }
        _ => {}
    }
    match s(&ev["source"]) {
        "telegram" => {
            return if meta["via"] == "web-form" || row["rule"] == "web-form" {
                "joey_form"
            } else if yes(&meta["edited_at"]) || s(&ev["id"]).contains("-edit-") {
                "joey_edit"
            } else {
                "joey_tg"
            }
        }
        "mail" => return "mail_event",
        "mesh" => {}
        _ => return "other",
    }
    if yes(&ev["verified"]) && meta["from_kind"] == "agent" {
        return "peer_call";
    }
    if from == "main" || yes(&ev["fanout"]) {
        return "other";
    }
    let sent = s(&ev["item_kind"]);
    if !matches!(sent, "peer_call" | "own" | "mention") && wake_kind(sent) {
        return sent;
    }
    if from == "scheduler" {
        return "scheduled";
    }
    if alerts.iter().any(|a| s(a).trim().to_lowercase() == from) {
        return "alert";
    }
    if from == "board" || has(r"(?i)^\[board\]\[(WO-\d+)\]", s(&ev["text"]).trim_start()) {
        return "board";
    }
    if from == "fleet-watchdog" {
        return "wd_stall";
    }
    let mail = ev["line"] == "mail";
    if from == "mailbox" {
        return if mail { "peer_mail" } else { "other" };
    }
    if from == "joey (btcc)" {
        return "other";
    }
    if roster.iter().any(|name| name.trim().to_lowercase() == from) {
        return if mail {
            "peer_mail"
        } else if ev["line"] == "feed" {
            "other"
        } else {
            "peer_call"
        };
    }
    "external"
}
impl state::State {
    pub fn keys_on(&self) -> bool {
        !self.agent.is_empty()
            && state::switched(
                self.conf.lanes_wake_decide.as_deref().unwrap_or(""),
                &self.agent,
            )
    }
    pub fn router(&mut self) -> ArcRouter {
        let path = self
            .conf
            .lanes_router
            .clone()
            .unwrap_or_else(|| self.dir.join("router.json"));
        let cfg = self.router_cache.get(&path);
        self.taps.alert_senders = cfg.cfg.get("alert_senders").cloned();
        cfg
    }
    pub fn roster(&self) -> Vec<String> {
        let mut roster = self
            .taps
            .roster
            .as_ref()
            .and_then(|f| std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| f())).ok())
            .unwrap_or_default();
        if !self.agent.is_empty() && !roster.contains(&self.agent) {
            roster.push(self.agent.clone())
        }
        roster
    }
}
#[test]
fn overrides_precede_legacy_and_unreadable_falls_back() -> Res<()> {
    assert!(Router::parse(fleet::ROUTER)?.rules.is_empty());
    let r = Router::parse(
        r#"{"rules":[{"id":"mesh-scheduled","to":"main","match":{}}],"wake_rules":[{"id":"mine","when":{"sender":[" Scheduler "]},"to":"ledger"}]}"#,
    )?;
    assert_eq!(r.rules[1].id, "legacy:mesh-scheduled");
    let item = Item {
        kind: "scheduled".into(),
        sender: "scheduler".into(),
        ..Default::default()
    };
    let st = wake::State {
        member: "idle".into(),
        ..Default::default()
    };
    assert_eq!(r.decide(&item, &st).target, "ledger");
    let root = temp();
    let r = Cache::default().get(&root.join("missing"));
    let v = r.decide(&item, &st);
    assert_eq!(v.target, "main_now");
    assert_eq!(tag(&v, ""), "wake:legacy:fallback");
    fs::remove_dir_all(root)?;
    Ok(())
}
#[test]
fn classify_notice_and_self() -> Res<()> {
    let r = Router::parse(fleet::ROUTER)?;
    let mut ev = json!({"source":"mesh","item_kind":"peer_call","from":"iris-slack","no_reply":true,"verified":true});
    assert_eq!(r.item(&ev, &[]).kind, "external");
    ev["from"] = json!("wdtest");
    assert_eq!(r.item(&ev, &["wdtest".into()]).kind, "peer_call");
    let mut notice = json!({"source":"mesh","from":"onsen","no_reply":true,"item_kind":"notice","onsen_items":[{"kind":"notice"}],"text":"x｜過了該回的時間，還沒做完"});
    assert_eq!(
        r.item(&notice, &[]).sub.as_deref(),
        Some("過了該回的時間，還沒做完")
    );
    notice["text"] = json!("quoted text｜x｜過了該回的時間，還沒做完");
    assert_eq!(r.item(&notice, &[]).sub, None);
    Ok(())
}
#[test]
fn exact_verdict_and_hold() -> Res<()> {
    let r = Router::parse(fleet::ROUTER)?;
    let st = wake::State {
        member: "idle".into(),
        owner: Some(" MaIn ".into()),
        gate: Some("".into()),
        ..Default::default()
    };
    let mut i = Item {
        kind: "peer_call".into(),
        no_reply: true,
        ..Default::default()
    };
    assert_eq!(r.decide(&i, &st).rule, "owner");
    i.urgency = Some("silent".into());
    assert_eq!(r.decide(&i, &st).target, "ledger");
    i = Item {
        kind: "peer_mail".into(),
        deadline: Some("2026-12-09T11:21:00Z".into()),
        ..Default::default()
    };
    assert_eq!(r.decide(&i, &st).wake_at, timing::date("2026-12-09T11:06Z"));
    let wall = wake::State {
        member: "walled".into(),
        person_target: Some("".into()),
        ..Default::default()
    };
    let scheduled = Item {
        kind: "scheduled".into(),
        ..Default::default()
    };
    let v = r.decide(&scheduled, &wall);
    assert_eq!(v.target, "held:wall");
    assert_eq!(v.then.as_deref(), Some("lane:reflex"));
    assert_eq!(
        r.decide(&scheduled, &wake::State::default()).target,
        "lane:reflex"
    );
    Ok(())
}
