//! A53–55. The ask directory is shared with the existing duty tools and rulings reader.
use super::{officer::*, *};
use std::{fs, os::fd::AsRawFd, path::Path, time::UNIX_EPOCH};

const SCREEN: &str = "\n\n— 畫面最後幾行 —\n";
const TOOL: &str = "\n\n— 等待中的工具呼叫 —\n";
const NO_BUTTONS: &str = "\n畫面上沒有能直接按的編號選項：要處理的話跟它說，或找 Epeius。";
pub fn action_label(v: &str, i: usize) -> Value {
    let id = (i + 1).to_string();
    let label = slice(&flat(v), 80);
    json!({"id":id,"label":if label.is_empty(){&id}else{&label}})
}
pub fn ask_body(s: &str) -> String {
    let Some((head, rest)) = s.split_once(SCREEN) else {
        return s.into();
    };
    let fence = |s: &str| {
        format!(
            "\x60\x60\x60\n{}\n\x60\x60\x60",
            s.replace("\x60\x60\x60", "'''")
        )
    };
    let (screen, tail) = rest
        .split_once(TOOL)
        .map(|(s, t)| (s, format!("\n\n等待中的工具呼叫：\n{}", fence(t))))
        .unwrap_or((rest, String::new()));
    format!("{head}\n\n畫面最後幾行：\n{}{tail}", fence(screen))
}
pub fn permission(o: &Value) -> Option<&'static str> {
    for s in [&o["screen"], &o["button"]] {
        let original = string(s).trim();
        let digits = original
            .strip_prefix(['❯', '›', '▶', '>'])
            .unwrap_or(original)
            .trim_start();
        let after = digits.trim_start_matches(|c: char| c.is_ascii_digit());
        let v = if digits != after {
            after.strip_prefix('.').unwrap_or(original)
        } else {
            original
        }
        .trim()
        .to_ascii_lowercase();
        let starts = |w: &str| {
            v.strip_prefix(w)
                .is_some_and(|s| !s.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_'))
        };
        if starts("allow") || starts("yes") || v.starts_with("允許") {
            return Some("allow");
        }
        if starts("no") || starts("deny") || v.starts_with("拒絕") {
            return Some("deny");
        }
    }
    None
}
pub fn option_index(id: &str) -> Option<usize> {
    if !(1..=2).contains(&id.len())
        || id.starts_with('0')
        || !id.bytes().all(|c| c.is_ascii_digit())
    {
        None
    } else {
        Some(id.parse::<usize>().ok()? - 1)
    }
}
pub fn reference(a: &Value) -> Option<Value> {
    if !truthy(&a["action_key"]) {
        return None;
    }
    let mut r = json!({"key":a["action_key"]});
    for (field, key) in [("action_id", "id"), ("action_version", "version")] {
        if truthy(&a[field]) {
            r[key] = a[field].clone()
        }
    }
    Some(r)
}
pub fn target(a: &Value) -> Target {
    Target {
        tmux: string(&a["tmux"]).into(),
        label: string(&a["label"]).into(),
        test: a["test"] == true,
        ..Default::default()
    }
}
fn valid_id(id: &str) -> bool {
    id.len() == 8
        && id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}
fn modified(p: &Path) -> i64 {
    fs::metadata(p)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|m| m.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
fn open(a: &Value) -> bool {
    !truthy(&a["closed"]) && !truthy(&a["action_closed"])
}

pub fn numbered_menu(pane: &str) -> Vec<Value> {
    let mut run = Vec::new();
    for line in pane.lines() {
        let s = line.trim();
        let text = s
            .strip_prefix(['❯', '›', '▶', '●', '○', '◉', '>', '*'])
            .unwrap_or(s)
            .trim_start();
        let Some((digits, label)) = text.split_once('.') else {
            continue;
        };
        if !label.starts_with(char::is_whitespace)
            || label.trim().is_empty()
            || !digits.bytes().all(|b| b.is_ascii_digit())
        {
            continue;
        }
        let Ok(n) = digits.parse::<usize>() else {
            continue;
        };
        if n == 1 {
            run.clear()
        }
        if n == run.len() + 1 {
            run.push(json!({"n":n,"text":label.trim_end_matches(['│','╮','╯']).trim(),"cursor":s.starts_with(['❯','›','▶','>'])}))
        }
    }
    if run.len() < 2 || !run.iter().any(|r| r["cursor"] == true) {
        return vec![];
    }
    option_buttons(&run)
}
fn option_buttons(rows: &[Value]) -> Vec<Value> {
    let at = rows
        .iter()
        .position(|o| o["cursor"] == true)
        .filter(|_| rows.len() >= 2 && rows.iter().all(|o| !o["n"].is_null()));
    rows.iter()
        .enumerate()
        .map(|(i, r)| {
            let keys = at.map(|a| {
                let mut keys = vec![if i > a { "Down" } else { "Up" }; a.abs_diff(i)];
                keys.push("Enter");
                keys
            });
            let prefix = if r["n"].is_null() {
                String::new()
            } else {
                format!("{}. ", r["n"])
            };
            json!({"button":slice(&format!("{prefix}{}",string(&r["text"])),60),"keys":keys})
        })
        .collect()
}
fn labels(a: &Value) -> Vec<String> {
    array(&a["options"])
        .iter()
        .map(|o| string(&o["button"]).into())
        .collect()
}

impl Officer {
    fn read_ask(&self, id: &str) -> Option<Value> {
        if !valid_id(id) {
            return None;
        }
        let a: Value =
            serde_json::from_slice(&fs::read(self.dir.join(format!("ask/{id}.json"))).ok()?)
                .ok()?;
        (a["id"] == id).then_some(a)
    }
    fn recent(&self) -> Vec<String> {
        let mut names = vec![];
        let since = now_ms() - 2 * 86_400_000;
        if let Ok(files) = fs::read_dir(self.dir.join("ask")) {
            for e in files.flatten() {
                let name = e.file_name();
                let Some(id) = name
                    .to_str()
                    .and_then(|n| n.strip_suffix(".json"))
                    .filter(|id| valid_id(id))
                else {
                    continue;
                };
                let at = modified(&e.path());
                if at >= since {
                    names.push((at, id.to_owned()))
                }
            }
        }
        names.sort_by_key(|e| std::cmp::Reverse(e.0));
        names.into_iter().take(500).map(|e| e.1).collect()
    }
    fn cache(&self, a: &Value) {
        let id = string(&a["id"]);
        let mut mem = self.mem.lock().unwrap();
        if !mem.asks.contains_key(id) {
            mem.order.push(id.into());
            mem.asks.insert(id.into(), a.clone());
        }
    }
    /// Merge callbacks into the current record. In particular a late join must not undo a close.
    pub fn update(&self, id: &str, f: impl FnOnce(&mut Value)) -> Option<Value> {
        if !valid_id(id) {
            return None;
        }
        let mut mem = self.mem.lock().unwrap();
        let a = mem.asks.get_mut(id)?;
        f(a);
        let _ = fs::write(self.dir.join(format!("ask/{id}.json")), indent_one(a));
        Some(a.clone())
    }
    pub fn load(&self, id: &str) -> Option<Value> {
        if !valid_id(id) {
            return None;
        }
        if let Some(a) = self.mem.lock().unwrap().asks.get(id) {
            return Some(a.clone());
        }
        let a = self.read_ask(id)?;
        self.cache(&a);
        Some(a)
    }
    fn chats(&self, a: &Value) -> Vec<String> {
        let cfg = self.io.config();
        let c = array(&cfg["test_recipients"]);
        if a["test"] == true && !c.is_empty() {
            c.iter().map(|s| string(s).into()).collect()
        } else {
            self.io.recipients()
        }
    }
    fn screen_block(&self, l: &Look, b: &Value) -> String {
        let mut text = format!("{SCREEN}{}", self.io.redact(&l.lines.join("\n")));
        let p = &b["pending_tool_call"];
        if truthy(p) {
            let input = self.io.redact(&p["input"].to_string());
            let n = input.encode_utf16().count();
            let input = if n > 400 {
                format!("{}…(+{} chars)", slice(&input, 400), n - 400)
            } else {
                input
            };
            text += &format!(
                "{TOOL}{}（{}，等了 {}）{input}",
                string(&p["tool"]),
                string(&p["source"]),
                string(&p["waiting_for"])
            );
        }
        text
    }
    fn new_ask(
        &self,
        t: &Target,
        l: &Look,
        kind: &str,
        reason: &str,
        text: String,
        opts: Vec<Value>,
        d: &Value,
        b: &Value,
        no_ruling: bool,
    ) -> Value {
        let id = crate::onsen::hex(4);
        let mut a = json!({"id":id,"tmux":t.tmux,"label":t.label,"host":self.host,"hash":l.hash,"created":iso(self.now()),"kind":kind,
            "reason":reason,"text":slice(&text,3900),"options":opts,"decision":d,"screen_tail":self.io.redact(&l.lines.join("\n")),"messages":[],"notified":[]});
        if t.test {
            a["test"] = json!(true)
        }
        if no_ruling {
            a["no_ruling"] = json!(true)
        }
        if l.screen_hash.as_ref().is_some_and(|h| !h.is_empty()) {
            a["screen_hash"] = json!(l.screen_hash)
        }
        if let Some((p, bound)) = self.action_pane(t, b) {
            a["action_key"] = json!(format!("menu:{}:ask:{id}", self.host));
            a["session_id"] = p["session_id"].clone();
            a["menu_kind"] = p["menu_kind"].clone();
            if !bound.is_null() {
                a["perm_bind"] = bound
            }
        }
        self.cache(&a);
        let rec = Some(Record {
            ask: Some(id),
            ..Record::new(
                if kind == "unreadable" {
                    kind
                } else {
                    "ask_joey"
                },
                self.now(),
            )
        });
        let mut m = self.mem.lock().unwrap();
        if let Some(s) = m.states.get_mut(&t.tmux).filter(|s| s.hash == l.hash) {
            s.rec = rec
        } else if kind == "program" {
            m.states
                .insert(t.tmux.clone(), State::new(l, self.now(), rec));
        }
        a
    }
    pub fn keyboard(a: &Value) -> Value {
        let buttons:Vec<_>=array(&a["options"]).iter().enumerate().filter(|(_,o)|truthy(&o["keys"])).map(|(i,o)|
            json!([{"text":slice(string(&o["button"]),60),"callback_data":format!("duty:{}:{i}",string(&a["id"]))}])).collect();
        if buttons.is_empty() {
            Value::Null
        } else {
            json!(buttons)
        }
    }
    pub async fn deliver(self: &Arc<Self>, a: &Value, prefix: &str) {
        let chats = self.chats(a);
        // Connector send and edit return no local copies, even with recipients.
        if !chats.is_empty() {
            let _ = Self::keyboard(a);
        }
        let id = string(&a["id"]);
        let now = self.now();
        let Some(a) = self.update(id, |a| {
            if let Some(times) = a["notified"].as_array_mut() {
                times.push(json!(now))
            }
        }) else {
            return;
        };
        self.event(
            &target(&a),
            "notified",
            json!({"ask":id,"kind":a["kind"],"to":[],"messages":[],"reminder":!prefix.is_empty()}),
        );
        if prefix.is_empty() {
            self.open_action(&a, chats).await;
        }
    }
    async fn open_action(self: &Arc<Self>, a: &Value, chats: Vec<String>) {
        let Some(acts) = self.io.actions() else {
            return;
        };
        if !truthy(&a["action_key"]) || truthy(&a["action_id"]) || truthy(&a["action_shared"]) {
            return;
        }
        let id = string(&a["id"]);
        let names = acts.assignees(&chats);
        let Some(a) = self.update(id, |a| a["assignees"] = json!(names)) else {
            return;
        };
        let t = target(&a);
        if a["menu_kind"] == "permission" {
            let (off, ask) = (Arc::downgrade(self), id.to_owned());
            let joined = Box::new(move |version| {
                if let Some(off) = off.upgrade() {
                    off.update(&ask, |a| {
                        if truthy(&a["action_shared"])
                            && version > a["action_version"].as_i64().unwrap_or(0)
                        {
                            a["action_version"] = json!(version);
                        }
                    });
                }
            });
            if let Some(shared) = acts.shared(&a, joined).await {
                self.update(id, |a| {
                    a["action_shared"] = json!("permission");
                    a["action_key"] = shared["key"].clone();
                    if truthy(&shared["id"]) {
                        a["action_id"] = shared["id"].clone()
                    }
                    if truthy(&shared["version"]) {
                        a["action_version"] = shared["version"].clone()
                    }
                });
                self.event(
                    &t,
                    "action",
                    json!({"ask":id,"action_id":shared["id"],"shared":"permission"}),
                );
                return;
            }
        }
        let options: Vec<_> = array(&a["options"])
            .iter()
            .enumerate()
            .filter(|(_, o)| truthy(&o["keys"]))
            .take(10)
            .map(|(i, o)| action_label(string(&o["button"]), i))
            .collect();
        if options.is_empty() {
            self.event(
                &t,
                "action_skipped",
                json!({"ask":id,"why":"no option with keys"}),
            );
            return;
        }
        let reason = string(&a["reason"]);
        let summary = match string(&a["kind"]) {
            "ask_joey" if truthy(&a["decision"]["what"]) => {
                format!("{}：{}", t.label, string(&a["decision"]["what"]))
            }
            "program" => reason.into(),
            _ => format!(
                "{} 停在一個要按鍵的畫面，值班員判斷不了（{reason}）",
                t.label
            ),
        };
        let (off, ask) = (Arc::downgrade(self), id.to_owned());
        let fields = json!({"menu_kind":a["menu_kind"],"session_id":a["session_id"],"assignees":names,"summary":summary,"body":ask_body(string(&a["text"])),"options":options});
        let made = Box::new(move |action_id: String, version| {
            if let Some(off) = off.upgrade() {
                if let Some(a) = off.update(&ask, |a| {
                    a["action_id"] = json!(action_id);
                    a["action_version"] = json!(version);
                }) {
                    off.event(
                        &target(&a),
                        "action",
                        json!({"ask":ask,"action_id":action_id}),
                    );
                }
            }
        });
        if let Err(e) = acts.open(string(&a["action_key"]), fields, made) {
            self.event(
                &t,
                "error",
                json!({"where":"action open","error":slice(&e,200)}),
            )
        }
    }

    pub async fn ask_joey(
        self: &Arc<Self>,
        t: &Target,
        l: &Look,
        b: &Value,
        d: &Value,
        reason: &str,
        pressed: Option<(&[String], bool, i64)>,
    ) {
        let mut typing = vec![];
        let options = array(&d["options"])
            .iter()
            .map(|o| {
                let name = string(&o["button"]).trim();
                let button = if name.is_empty() {
                    slice(o["on_screen"].as_str().unwrap_or("?"), 20)
                } else {
                    name.into()
                };
                let keys = model::fixed_keys(&o["keys"]);
                if keys.is_none() {
                    typing.push(button.clone())
                }
                let mut opt = json!({"button":button,"keys":keys});
                if let Some(v) = o.get("means") {
                    opt["means"] = v.clone()
                }
                if truthy(&o["on_screen"]) {
                    opt["screen"] = json!(slice(string(&o["on_screen"]), 120))
                }
                opt
            })
            .collect();
        let label = &t.label;
        let note = string(&d["to_joey"]).trim();
        let mut text = if d["action"] == "ask_joey" && !note.is_empty() {
            note.into()
        } else {
            format!(
                "{label}：{}\n{}\n沒人答會怎樣：{}\n建議選「{}」：{}",
                string(&d["what"]),
                string(&d["why_now"]),
                string(&d["if_nobody_answers"]),
                string(&d["choose"]),
                string(&d["reason"])
            )
        };
        text += &format!("\n\n（值班員・{label}・{}）", self.host);
        if let Some((keys, retried, seconds)) = pressed {
            text += &format!("\n我先按了 {}", keys.join(" "));
            if retried {
                text +=
                    &format!("，畫面沒變又按了一次，前後等了 {seconds} 秒畫面都沒變，所以轉給你。")
            } else {
                text += "，畫面沒變，所以轉給你。"
            }
        }
        if !typing.is_empty() {
            text += &format!(
                "\n要打字的選項沒有按鈕（{}）：要選它的話跟 {label} 說。",
                typing.join("、")
            )
        }
        text += &self.screen_block(l, b);
        let ask = self.new_ask(t, l, "ask_joey", reason, text, options, d, b, false);
        self.deliver(&ask, "").await
    }
    fn raw_slot(&self) -> bool {
        // Serialize the old stat/write pair across all agents and processes on the machine.
        let path = self.dir.join("raw-last");
        let Ok(dir) = fs::File::open(&self.dir) else {
            return true;
        };
        if unsafe { libc::flock(dir.as_raw_fd(), libc::LOCK_EX) } != 0 {
            return false;
        }
        if now_ms() - modified(&path) < RENOTIFY {
            return false;
        }
        let _ = fs::write(path, format!("{} {}", std::process::id(), iso(now_ms())));
        true
    }
    pub async fn raw_ask(self: &Arc<Self>, t: &Target, l: &Look, why: &str, b: &Value) {
        if !t.test && !self.raw_slot() {
            self.event(
                t,
                "raw_suppressed",
                json!({"why":why,"screen_hash":l.hash,"tail":l.lines}),
            );
            self.mark(t, l, "suppressed");
            return;
        }
        let menu = numbered_menu(&l.pane);
        let (label, host) = (&t.label, &self.host);
        let mut text=format!("{label} 停在一個要按鍵的畫面，值班員判斷不了（{why}），要你決定。\n這台（{host}）接下來一小時其他停住的畫面不再一則一則通知，紀錄在 ~/.claude/duty-officer/log.jsonl。\n\n（值班員・{label}・{host}）");
        text += if menu.is_empty() {
            NO_BUTTONS
        } else {
            "\n下面的按鈕照畫面上的選項排，按了我才送鍵。"
        };
        text += &self.screen_block(l, b);
        let ask = self.new_ask(t, l, "unreadable", why, text, menu, &Value::Null, b, false);
        self.deliver(&ask, "").await;
    }
    pub async fn program_ask(
        self: &Arc<Self>,
        t: &Target,
        l: &Look,
        summary: &str,
        lead: &str,
        options: Vec<Value>,
        b: &Value,
        no_ruling: bool,
    ) -> Value {
        let mut text = format!("{lead}\n\n（值班員・{}・{}）", t.label, self.host);
        if !options.iter().any(|o| truthy(&o["keys"])) {
            text += NO_BUTTONS
        }
        text += &self.screen_block(l, &Value::Null);
        let ask = self.new_ask(
            t,
            l,
            "program",
            summary,
            text,
            options,
            &Value::Null,
            b,
            no_ruling,
        );
        self.deliver(&ask, "").await;
        self.load(string(&ask["id"])).unwrap_or(ask)
    }

    pub fn cancel(&self, a: &Value, why: &str) {
        if let (Some(acts), Some(r)) = (self.io.actions(), reference(a)) {
            acts.cancel(r, why)
        }
    }
    pub fn cancel_orphans(&self) -> usize {
        let Some(acts) = self.io.actions() else {
            return 0;
        };
        let mut n = 0;
        for id in self.recent() {
            let Some(a) = self.read_ask(&id) else {
                continue;
            };
            if a["host"] != self.host
                || !open(&a)
                || !truthy(&a["action_id"])
                || acts.pane(&target(&a), &Value::Null).is_none()
            {
                continue;
            }
            self.cancel(
                &a,
                "常駐程式重開了：值班員會重新看這個畫面，還在的話會再問一次",
            );
            self.cache(&a);
            self.update(&id, |v| v["action_closed"] = json!(true));
            n += 1;
        }
        if n > 0 {
            self.io
                .event("actions_cancelled_at_start", json!({"count":n}))
        }
        n
    }
    pub fn ask_of_action(&self, action: &str) -> Option<Value> {
        let mut best = {
            let m = self.mem.lock().unwrap();
            m.order
                .iter()
                .filter_map(|id| m.asks.get(id))
                .filter(|a| a["action_id"] == action)
                .max_by_key(|a| (open(a), a["host"] == self.host, string(&a["created"])))
                .cloned()
        };
        if best.as_ref().is_some_and(open) {
            return best;
        }
        for id in self.recent() {
            if self.mem.lock().unwrap().asks.contains_key(&id) {
                continue;
            }
            let Some(a) = self.read_ask(&id) else {
                continue;
            };
            if a["action_id"] == action && a["host"] == self.host {
                self.cache(&a);
                if open(&a) {
                    return Some(a);
                }
                best.get_or_insert(a);
            }
        }
        best
    }
    pub fn open_ask_for(&self, tmux: &str, menu: Option<&str>) -> Option<Value> {
        let a = {
            let m = self.mem.lock().unwrap();
            m.order
                .iter()
                .filter_map(|id| m.asks.get(id))
                .filter(|a| {
                    a["tmux"] == tmux
                        && open(a)
                        && truthy(&a["action_id"])
                        && menu.is_none_or(|kind| {
                            kind.is_empty() || !truthy(&a["menu_kind"]) || a["menu_kind"] == kind
                        })
                })
                .max_by_key(|a| string(&a["created"]))
                .cloned()?
        };
        let mut who = a["assignees"].clone();
        if array(&who).is_empty() {
            if let Some(acts) = self.io.actions() {
                who = json!(acts.assignees(&self.chats(&a)))
            }
        }
        Some(json!({"action_id":a["action_id"],"assignee":who[0]}))
    }
    pub fn close_gone(&self, id: &str, state: &str) {
        let Some(a) = self.load(id).filter(|a| !truthy(&a["closed"])) else {
            return;
        };
        let at = iso(self.now());
        self.update(id, |a| {
            a["closed"] = json!({"how":"gone","at":at,"result":state})
        });
        self.event(&target(&a), "ask_gone", json!({"ask":id,"now_state":state}));
        let status = match state {
            "IDLE" => "閒著",
            "WORKING" => "在做事",
            _ => "在啟動",
        };
        self.cancel(&a, &format!("畫面已經離開這個選單（現在{status}）"));
    }
    pub fn rearm_lanes(self: &Arc<Self>, tmux: &str) {
        if !self.io.handles(tmux) {
            self.io.rearm_picker(tmux);
            return;
        }
        let (me, tmux) = (self.clone(), tmux.to_owned());
        tokio::spawn(async move {
            me.rearm(&tmux, true).await;
        });
    }
    pub async fn rearm(self: &Arc<Self>, tmux: &str, resend: bool) -> (&'static str, Vec<String>) {
        if !self.io.handles(tmux) || !self.io.still_on(tmux) {
            return ("off", vec![]);
        }
        let id = self
            .mem
            .lock()
            .unwrap()
            .states
            .get(tmux)
            .and_then(|s| s.rec.as_ref()?.ask.clone());
        if let Some(a) = id
            .as_deref()
            .and_then(|id| self.load(id))
            .filter(|a| !truthy(&a["closed"]))
        {
            if resend {
                self.deliver(&a, "（選項再傳一次）\n").await;
                self.event(&target(&a), "rearm", json!({"ask":id,"how":"open"}));
            }
            return ("open", labels(&a));
        }
        let Some(_busy) = self.lock(tmux) else {
            return ("busy", vec![]);
        };
        let Some(l) = self.io.look(tmux, 0).await else {
            return ("unreadable", vec![]);
        };
        if l.state != "OTHER" {
            return ("no_menu", vec![]);
        }
        let t = Target {
            label: self
                .mem
                .lock()
                .unwrap()
                .labels
                .get(tmux)
                .cloned()
                .unwrap_or(tmux.into()),
            tmux: tmux.into(),
            ..Default::default()
        };
        if l.usage_limit || l.kind() == "usage_limit_options" {
            self.event(&t, "rearm", json!({"how":"not_mine","why":"usage_limit"}));
            return ("not_mine", vec![]);
        }
        let rows = array(&l.menu["options"]);
        let opts = if rows.is_empty() {
            numbered_menu(&l.pane)
        } else {
            option_buttons(rows)
        };
        let b = if l.menu.is_null() {
            Value::Null
        } else {
            json!({"_menu_kind":l.kind()})
        };
        let a = self
            .program_ask(
                &t,
                &l,
                &format!("{} 停在一個選單，等你選", t.label),
                &format!("{} 停在一個選單，選項在下面；按了我才送那一個鍵。", t.label),
                opts,
                &b,
                false,
            )
            .await;
        self.event(
            &t,
            "rearm",
            json!({"ask":a["id"],"how":"asked","screen_hash":l.hash,"options":labels(&a)}),
        );
        ("asked", labels(&a))
    }
}
