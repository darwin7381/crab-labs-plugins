//! A38–40. A permission belongs to the MCP server that requested it.
//! An SSE reconnect can restore that server. A transport DELETE ends it.
use super::*;
use actions::H;
use axum::http::HeaderMap;
use std::collections::VecDeque;
pub fn capabilities(role: &str) -> Value {
    if role == "inbox" {
        json!({"claude/channel":{}})
    } else {
        json!({"claude/channel":{},"claude/channel/permission":{}})
    }
}
pub fn request(
    node: &crate::http::Node,
    agent: &str,
    role: &str,
    headers: &HeaderMap,
    sid: Option<&str>,
    msg: &Value,
) -> bool {
    if msg["method"] != "notifications/claude/channel/permission_request" {
        return false;
    }
    let params = &msg["params"];
    if let (Some(sid), Ok(seat)) = (sid, node.seat(agent, headers)) {
        let role = if role == "inbox" { "inbox" } else { "tg" };
        if ["request_id", "tool_name", "description", "input_preview"]
            .iter()
            .all(|k| params[*k].is_string())
        {
            seat.handle
                .screen
                .prompt(role, &format!("{role}:{sid}"), params, now_ms());
        }
    }
    true
}
pub fn buttons(id: &str, tool: &str) -> Value {
    json!({"text":format!("🔐 Permission: {tool}"),"keyboard":[[{"text":"See more","callback_data":format!("perm:more:{id}")},{"text":"✅ Allow","callback_data":format!("perm:allow:{id}")},{"text":"❌ Deny","callback_data":format!("perm:deny:{id}")}]]})
}
pub fn shaped(options: &[String]) -> bool {
    options.len() >= 2
        && test(r"(?i)^Yes\b", &options[0])
        && test(r"(?i)^No\b", options.last().unwrap())
}
struct Stream {
    no: u64,
    tx: mpsc::Sender<Value>,
    pid: Option<i64>,
}
#[derive(Clone)]
pub struct Prompt {
    pub id: String,
    pub server: String,
    pub tool: String,
    pub preview: String,
    pub opened: i64,
    pub action: Option<H>,
    pub ended: Value,
}
impl Prompt {
    fn open(&self) -> bool {
        self.ended.is_null()
            && self
                .action
                .as_ref()
                .is_some_and(|h| matches!(h.read().state.as_str(), "pending" | "open"))
    }
    fn key(&self) -> &str {
        self.action.as_ref().map_or("", |a| &a.key)
    }
    fn gone(&mut self, reason: &str) {
        if self.ended.is_null() {
            self.ended = json!({"how":"gone","via":"daemon","at":now_ms()});
            if let Some(h) = &self.action {
                h.cancel(reason)
            }
        }
    }
}
#[derive(Default)]
struct Prompts {
    pending: HashMap<String, (String, Value)>,
    items: VecDeque<Prompt>,
    left: HashMap<String, Value>,
}
impl Prompts {
    fn saved(&self) -> Value {
        let mut v = json!(self.left);
        for p in &self.items {
            if p.ended.is_null() {
                if let Some(d) = p.action.as_ref().map(|h| h.read()) {
                    if let Some(id) = d.id {
                        v[id] = json!({"v":d.version,"copies":[]})
                    }
                }
            }
        }
        v
    }
    fn import(&mut self, v: &Value) {
        if let Some(o) = v.as_object() {
            for (id, x) in o {
                if !test(r"^\d{1,18}$", id) {
                    continue;
                }
                if let Some(ver) = x.as_i64().or(x["v"].as_i64()) {
                    let copies = arr(&x["copies"])
                        .iter()
                        .filter(|c| truth(&c["chat"]) && c["msg"].is_i64())
                        .collect::<Vec<_>>();
                    self.left
                        .insert(id.clone(), json!({"v":ver,"copies":copies}));
                }
            }
        }
    }
}
#[derive(Default)]
pub struct Relay {
    streams: Mutex<HashMap<String, Stream>>,
    tg: Mutex<Prompts>,
    inbox: Mutex<Prompts>,
    save: tokio::sync::Mutex<()>,
}
impl Relay {
    fn role(&self, role: &str) -> &Mutex<Prompts> {
        if role == "inbox" {
            &self.inbox
        } else {
            &self.tg
        }
    }
    pub fn stream(&self, key: &str, no: u64, tx: mpsc::Sender<Value>) {
        self.streams
            .lock()
            .unwrap()
            .insert(key.into(), Stream { no, tx, pid: None });
    }
    pub fn peer(&self, key: &str, no: u64, pid: i64) {
        if let Some(st) = self
            .streams
            .lock()
            .unwrap()
            .get_mut(key)
            .filter(|st| st.no == no)
        {
            st.pid = Some(pid)
        }
    }
    pub fn closed(&self, key: &str, no: u64) {
        let mut all = self.streams.lock().unwrap();
        if all.get(key).is_some_and(|st| st.no == no) {
            all.remove(key);
        }
    }
    pub fn end_streams(&self) {
        self.streams.lock().unwrap().clear()
    }
    fn live(&self, key: &str) -> Option<mpsc::Sender<Value>> {
        self.streams
            .lock()
            .unwrap()
            .get(key)
            .filter(|st| !st.tx.is_closed())
            .map(|st| st.tx.clone())
    }
}
impl Screen {
    async fn save_open(&self) {
        let _serial = self.permissions.save.lock().await;
        let v = self.permissions.tg.lock().unwrap().saved();
        self.db.save("open_permissions", &v).await
    }
    pub async fn restore_permissions(self: &Arc<Self>, a: &AgentConf) {
        let mut v = self.db.load("open_permissions").await;
        if v.is_null() {
            if let Some(dir) = a.daemon_state("tg") {
                if let Ok(b) = tokio::fs::read(dir.join("onsen/open-permission-actions.json")).await
                {
                    v = serde_json::from_slice(&b).unwrap_or_default()
                }
            }
        }
        {
            let mut p = self.permissions.tg.lock().unwrap();
            p.import(&v);
            if p.left.is_empty() {
                return;
            }
        }
        let delay = a
            .onsen_perm_restart_grace_ms
            .filter(|n| *n >= 0)
            .unwrap_or(180000);
        let weak = Arc::downgrade(self);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(delay as u64)).await;
            if let Some(scr) = weak.upgrade() {
                scr.expire_permissions().await
            }
        });
    }
    pub async fn expire_permissions(&self) {
        if let Some(a) = self.actions.get() {
            let left = std::mem::take(&mut self.permissions.tg.lock().unwrap().left);
            for (id, v) in left {
                a.adopt(&id, v["v"].as_i64().unwrap_or(1), None)
                    .cancel("常駐程式重開了，這個權限詢問已經按不到了")
            }
            self.save_open().await
        }
    }
    pub fn prompt(self: &Arc<Self>, role: &str, server: &str, b: &Value, now: i64) {
        let (id, tool, desc, preview) = (
            s(&b["request_id"]),
            s(&b["tool_name"]),
            s(&b["description"]),
            s(&b["input_preview"]),
        );
        let mut p = self.permissions.role(role).lock().unwrap();
        p.pending.insert(id.into(), (server.into(), b.clone()));
        p.items
            .retain(|x| x.ended.is_null() || now - x.ended["at"].as_i64().unwrap_or(0) <= 86400000);
        while p.items.len() >= 300 {
            p.items.pop_front();
        }
        let h=self.actions.get().filter(|_|role!="inbox").and_then(|a|{
 let input=serde_json::from_str::<Value>(preview).ok().and_then(|x|serde_json::to_string_pretty(&x).ok()).unwrap_or_else(||preview.into());
 let fence="\x60\x60\x60";
 let text=format!("**{tool}**\n\n{desc}\n\n{fence}\n{}\n{fence}",slice(&input.replace(fence,"'''"),3500));
 a.open(json!({"source":"permission","menu_kind":"permission","session_id":"main","assignees":a.askees(),"summary":format!("{tool}：{desc}"),"body":text,"options":[{"id":"allow","label":"允許"},{"id":"deny","label":"拒絕"}]}),format!("perm:{}:{id}:{now}",a.member.name))
 });
        let prompt = Prompt {
            id: id.into(),
            server: server.into(),
            tool: tool.into(),
            preview: preview.into(),
            opened: now,
            action: h.clone(),
            ended: Value::Null,
        };
        if let Some(old) = p.items.iter_mut().find(|x| x.id == id) {
            *old = prompt
        } else {
            p.items.push_back(prompt)
        }
        drop(p);
        if let Some(h) = h {
            self.permission_takeover();
            let scr = self.clone();
            tokio::spawn(async move {
                h.tail().await;
                if h.read().id.is_some() {
                    scr.save_open().await
                }
            });
        }
    }
    pub fn transport_close(self: &Arc<Self>, key: &str, evicted: bool) {
        self.permissions.streams.lock().unwrap().remove(key);
        let mut p = self
            .permissions
            .role(key.split(':').next().unwrap_or(""))
            .lock()
            .unwrap();
        let ids = p
            .pending
            .iter()
            .filter(|(_, v)| v.0 == key)
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        if ids.is_empty() {
            return;
        }
        for id in ids {
            p.pending.remove(&id);
            if let Some(x) = p.items.iter_mut().find(|x| x.id == id) {
                x.gone(if evicted {
                    "對話斷了（常駐程式清掉了這個 session）"
                } else {
                    "對話關了"
                })
            }
        }
        drop(p);
        let scr = self.clone();
        tokio::spawn(async move { scr.save_open().await });
    }
    pub fn open_main(&self) -> Vec<Prompt> {
        let main = self.generation.lock().unwrap()["pid"].as_i64();
        let p = self.permissions.tg.lock().unwrap();
        let streams = self.permissions.streams.lock().unwrap();
        p.items
            .iter()
            .filter(|x| {
                x.ended.is_null()
                    && !p
                        .pending
                        .get(&x.id)
                        .and_then(|v| streams.get(&v.0)?.pid)
                        .zip(main)
                        .is_some_and(|(pid, main)| pid != main)
            })
            .cloned()
            .collect()
    }
    pub fn off_screen(self: &Arc<Self>, prompt: &Prompt, why: &str) {
        let mut p = self.permissions.tg.lock().unwrap();
        if p.items
            .iter()
            .any(|x| x.id == prompt.id && x.opened == prompt.opened && x.ended.is_null())
        {
            p.pending.remove(&prompt.id);
            p.items
                .iter_mut()
                .find(|x| x.id == prompt.id)
                .unwrap()
                .gone(why);
            drop(p);
            let scr = self.clone();
            tokio::spawn(async move { scr.save_open().await });
        }
    }
    pub async fn permission_control(&self, h: &H, option: &str) -> Option<bool> {
        let (id, stream) = {
            let mut prompts = self.permissions.tg.lock().unwrap();
            let p = &mut *prompts;
            let x = p
                .items
                .iter_mut()
                .find(|x| x.action.as_ref().is_some_and(|a| Arc::ptr_eq(a, h)))?;
            if x.ended["how"] == "answered" {
                h.applied(json!({"option_id":x.ended["option"],"resolved_by":h.read().assignee(s(&x.ended["member"]))}));
                return Some(true);
            }
            let live = p
                .pending
                .get(&x.id)
                .and_then(|(server, _)| self.permissions.live(server));
            if live.is_none() {
                p.pending.remove(&x.id);
            }
            if truth(&x.ended) {
                h.cancel("權限詢問已經不在了（對話關了或重開了，或在畫面上按掉了），沒有按");
                return Some(false);
            }
            if live.is_none() {
                x.gone("權限詢問已經不在了（對話斷了或重開了）")
            } else if !matches!(option, "allow" | "deny") {
                h.cancel(&format!("不認得的選項 {option}"));
                return Some(false);
            } else {
                p.pending.remove(&x.id);
                x.ended = json!({"how":"answered","option":option,"member":null,"via":"onsen","at":now_ms()})
            }
            (x.id.clone(), live)
        };
        self.save_open().await;
        let Some(tx) = stream else { return Some(false) };
        let msg = json!({"jsonrpc":"2.0","method":"notifications/claude/channel/permission","params":{"request_id":id,"behavior":option}});
        if !matches!(
            tokio::time::timeout(Duration::from_secs(5), tx.send(msg)).await,
            Ok(Ok(()))
        ) {
            if let Some(x) = self
                .permissions
                .tg
                .lock()
                .unwrap()
                .items
                .iter_mut()
                .find(|x| x.key() == h.key)
            {
                x.ended = json!({"how":"gone","via":"daemon","at":now_ms()})
            }
            h.cancel("權限的回答送不回那個對話（對話已經斷了）");
            return Some(false);
        }
        h.applied(json!({"at":iso(now_ms())}));
        Some(true)
    }
}

// A40. Snapshot the binding before deciding. Never reselect a newer local
// prompt after a key press or when sharing an officer question.
fn preview_fits(preview: &str, input: &Value) -> bool {
    if !(input.is_object() || input.is_array()) {
        return false;
    }
    let head = |v: &Value| {
        let t = js(v);
        slice(t.strip_suffix('…').unwrap_or(&t), 60)
    };
    if let Ok(Value::Object(o)) = serde_json::from_str(preview) {
        return !o.is_empty()
            && o.iter().all(|(k, v)| {
                input.get(k).is_some_and(|i| {
                    let (a, b) = (head(i), head(v));
                    a.starts_with(&slice(&b, 40)) || b.starts_with(&slice(&a, 40))
                })
            });
    }
    let p = slice(preview, 60);
    !p.is_empty()
        && input
            .to_string()
            .contains(&slice(&p, 40).chars().skip(1).collect::<String>())
}
fn bind(prompts: &[&Prompt], waiting: &Value, now: i64) -> Value {
    let mut list = prompts
        .iter()
        .copied()
        .filter(|x| x.opened <= now + 1000)
        .collect::<Vec<_>>();
    if list.is_empty() {
        return json!("none");
    }
    let tool = s(&waiting["tool"]);
    if !tool.is_empty() {
        list.retain(|x| {
            !x.tool.is_empty()
                && (x.tool == tool || x.tool.rsplit("__").next() == tool.rsplit("__").next())
        });
        if list.len() > 1 {
            list.retain(|x| preview_fits(&x.preview, &waiting["input"]))
        }
    }
    if list.len() == 1 {
        json!({"key":list[0].key()})
    } else {
        json!("unsure")
    }
}
pub fn menu_kind(own: bool, b: &Value, view: &Value) -> Value {
    let valid = |v: &Value| {
        matches!(
            s(v),
            "permission"
                | "model_picker"
                | "trust_folder"
                | "usage_limit_options"
                | "resume_picker"
                | "plan_or_question"
                | "login"
                | "refusal_fallback"
                | "switch_confirm"
                | "other"
        )
    };
    if valid(&b["_menu_kind"]) {
        return b["_menu_kind"].clone();
    }
    if own && view["state"] == "waiting" {
        let w = &view["detail"]["waitingFor"];
        if valid(w) {
            return w.clone();
        }
        if s(w).to_lowercase().contains("permission") {
            return json!("permission");
        }
    }
    let p = &b["pending_tool_call"];
    if !truth(p) {
        Value::Null
    } else if matches!(s(&p["tool"]), "AskUserQuestion" | "ExitPlanMode") {
        json!("plan_or_question")
    } else {
        json!("permission")
    }
}
pub fn remote_match(items: &[Value], lookup: &Value) -> Result<Value, &'static str> {
    let Some(before) = at(&lookup["before"]) else {
        return Err("none");
    };
    let tool = s(&lookup["tool"]);
    let list = items
        .iter()
        .filter(|d| {
            d["source"] == "permission"
                && (d["session_id"].is_null() || d["session_id"] == "main")
                && at(&d["created_at"]).is_some_and(|t| t <= before + 1000)
                && (tool.is_empty() || s(&d["summary"]).starts_with(&format!("{tool}：")))
        })
        .collect::<Vec<_>>();
    match list.as_slice() {
        [] => Err("none"),
        [v] => Ok((*v).clone()),
        _ => Err("unsure"),
    }
}
impl Screen {
    pub fn own_pane(&self) -> String {
        self.conf
            .get()
            .map(|a| {
                a.tmux
                    .clone()
                    .unwrap_or_else(|| format!("claude-{}", a.name))
                    .trim()
                    .to_string()
            })
            .unwrap_or_default()
    }
    pub fn pane_action(&self, tmux: &str, test: bool, b: &Value) -> Option<Value> {
        let mine = !tmux.is_empty() && tmux == self.own_pane();
        (mine||test).then(||json!({"session_id":mine.then_some("main"),"menu_kind":menu_kind(mine,b,&self.local())}))
    }
    pub fn bind_permission(&self, tmux: &str, b: &Value, now: i64) -> Value {
        if tmux.is_empty() || tmux != self.own_pane() {
            return Value::Null;
        }
        let p = self.permissions.tg.lock().unwrap();
        let waiting = &b["pending_tool_call"];
        let bound = bind(
            &p.items.iter().filter(|x| x.open()).collect::<Vec<_>>(),
            waiting,
            now,
        );
        if bound == "none" && !p.left.is_empty() {
            json!({"lookup":{"tool":waiting["tool"].as_str(),"before":iso(now)}})
        } else {
            bound
        }
    }
    async fn bound_action(
        &self,
        tmux: &str,
        bound: &Value,
        press: Option<&str>,
    ) -> Result<H, &'static str> {
        if tmux.is_empty() || tmux != self.own_pane() || bound.is_null() || bound == "none" {
            return Err("none");
        }
        if bound == "unsure" {
            return Err("unsure");
        }
        let a = self.actions.get().ok_or("none")?;
        if let Some(key) = bound["key"].as_str() {
            let h = {
                let mut p = self.permissions.tg.lock().unwrap();
                let x = p
                    .items
                    .iter_mut()
                    .find(|x| x.key() == key)
                    .ok_or("unsure")?;
                if truth(&x.ended) {
                    return Err("done");
                }
                if let Some(option) = press {
                    x.ended = json!({"how":"answered","option":option,"member":"duty-officer","via":"officer","at":now_ms()})
                }
                x.action.clone().ok_or("unsure")?
            };
            if press.is_some() {
                self.save_open().await
            }
            return Ok(h);
        }
        let d = remote_match(&a.list().await, &bound["lookup"])?;
        let h = a.adopt_data(&d, &format!("perm:{}:adopted:", a.member.name));
        let removed = self
            .permissions
            .tg
            .lock()
            .unwrap()
            .left
            .remove(&js(&d["id"]))
            .is_some();
        if removed {
            self.save_open().await
        }
        Ok(h)
    }
    pub async fn pressed_permission(
        &self,
        tmux: &str,
        bound: &Value,
        option: &str,
        time: &str,
    ) -> &'static str {
        match self.bound_action(tmux, bound, Some(option)).await {
            Ok(h) => {
                h.resolve(option, "duty-officer", Some(time), true);
                "done"
            }
            Err(v) => v,
        }
    }
    pub async fn shared(
        &self,
        tmux: &str,
        menu: &str,
        bound: &Value,
        people: Vec<String>,
    ) -> Option<H> {
        if menu != "permission" {
            return None;
        }
        let h = self.bound_action(tmux, bound, None).await.ok()?;
        h.join(people);
        Some(h)
    }
    pub fn officer_action(
        &self,
        mut fields: Value,
        key: String,
        press: Option<(&str, &Value)>,
    ) -> Option<H> {
        let a = self.actions.get()?;
        fields["source"] = json!("menu");
        if let Some((option, times)) = press {
            fields["resolved"] = json!({"option_id":option,"by":"duty-officer"});
            merge(&mut fields["resolved"], times)
        }
        a.open(fields, key)
    }
    pub fn action_ref(&self, r: &Value) -> Option<H> {
        let a = self.actions.get()?;
        let key = r["key"].as_str();
        if let Some(id) = r["id"].as_str() {
            Some(a.adopt(id, r["version"].as_i64().unwrap_or(1), key))
        } else {
            a.find(key, None)
        }
    }
    pub fn applied_ref(&self, r: &Value, mut o: Value) {
        if let Some(h) = self.action_ref(r) {
            if truth(&o["option_id"]) {
                o["resolved_by"] = json!(h.read().assignee(s(&o["resolved_by"])))
            }
            h.applied(o)
        }
    }
    pub async fn cancel_ref(&self, r: &Value, why: &str) {
        let Some(h) = self.action_ref(r) else { return };
        {
            let mut p = self.permissions.tg.lock().unwrap();
            if let Some(x) = p
                .items
                .iter_mut()
                .find(|x| x.action.as_ref().is_some_and(|a| Arc::ptr_eq(a, &h)))
            {
                x.gone(why)
            } else {
                if !p.left.contains_key(s(&r["id"])) {
                    h.cancel(why)
                }
                return;
            }
        }
        self.save_open().await
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn original_stream_replay_closed_and_restart() {
        let mut f = fake::Server::start().await;
        let scr = Screen::new("alice", f.member.store.clone());
        scr.configure(
            &toml::from_str("name='alice'\nowner='joey'").unwrap(),
            Some(&f.member),
        )
        .await;
        let (a, mut ar) = mpsc::channel(2);
        let (b, mut br) = mpsc::channel(2);
        scr.permissions.stream("tg:A", 1, a);
        scr.permissions.stream("tg:B", 2, b);
        for n in 17..=18 {
            scr.prompt("tg","tg:B",&json!({"request_id":format!("p{n}"),"tool_name":"Bash","description":"ls /n","input_preview":"{}"}),n);
            let (path, body, reply) = f.hit().await;
            assert_eq!(path, "/v1/actions");
            assert_eq!(body["summary"], "Bash：ls /n");
            assert_eq!(body["assignees"], json!(["joey"]));
            reply
                .send((201, json!({"data":{"id":n,"version":1,"state":"open"}})))
                .unwrap();
            let a = scr.actions.get().unwrap();
            a.wait_creation(&n.to_string()).await;
            let h = a.find(None, Some(&n.to_string())).unwrap();
            if n == 17 {
                for _ in 0..2 {
                    assert_eq!(scr.permission_control(&h, "allow").await, Some(true))
                }
                assert_eq!(br.try_recv().unwrap()["params"]["request_id"], "p17");
                assert!(br.try_recv().is_err() && ar.try_recv().is_err())
            } else {
                scr.permissions.closed("tg:B", 2);
                assert_eq!(scr.permission_control(&h, "deny").await, Some(false));
                let (path, _, reply) = f.hit().await;
                assert_eq!(path, "/v1/actions/18/cancel");
                reply
                    .send((200, json!({"data":{"state":"cancelled"}})))
                    .unwrap()
            }
        }
        scr.permissions
            .tg
            .lock()
            .unwrap()
            .import(&json!({"77":3,"n":2}));
        scr.expire_permissions().await;
        let (path, b, reply) = f.hit().await;
        assert_eq!(path, "/v1/actions/77/cancel");
        assert_eq!(b["expected_version"], 3);
        reply.send((200, json!({}))).unwrap();
        assert_eq!(scr.db.load("open_permissions").await, json!({}));
        assert!(capabilities("inbox")
            .get("claude/channel/permission")
            .is_none());
    }
    #[tokio::test]
    async fn exact_binding_and_remote_cutoff() {
        let f = fake::Server::start().await;
        let a = actions::Actions::new(f.member.clone(), None);
        let make = |key: &str, cmd: &str, opened| Prompt {
            id: key.into(),
            server: String::new(),
            tool: "Bash".into(),
            preview: json!({"command":cmd}).to_string(),
            opened,
            action: Some(a.adopt(key, 1, Some(key))),
            ended: Value::Null,
        };
        let x = make("1", "ls", 100);
        let y = make("2", "pwd", 200);
        let z = make("3", "pwd", 1201);
        assert_eq!(
            bind(
                &[&x, &y, &z],
                &json!({"tool":"mcp__Bash","input":{"command":"pwd"}}),
                200
            ),
            json!({"key":"2"})
        );
        assert!(preview_fits(
            r#"{"command":"pw…"}"#,
            &json!({"command":"pwd"})
        ));
        let l = json!({"tool":"Bash","before":iso(100)});
        let r = json!({"source":"permission","created_at":iso(1100),"summary":"Bash：ls"});
        assert_eq!(remote_match(&[r.clone(), r.clone()], &l), Err("unsure"));
        assert!(remote_match(&[r], &l).is_ok())
    }
}
