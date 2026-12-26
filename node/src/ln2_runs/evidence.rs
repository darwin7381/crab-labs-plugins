use super::*;
pub fn resolve(cwd: &Path, path: &str) -> PathBuf {
    let mut p = PathBuf::new();
    for c in cwd.join(path).components() {
        match c {
            std::path::Component::ParentDir => {
                p.pop();
            }
            std::path::Component::CurDir => (),
            _ => p.push(c),
        }
    }
    p
}
fn relative(ws: &Path, path: &str) -> String {
    if path.is_empty() {
        return String::new();
    }
    let abs = if let Some(rest) = path.strip_prefix("~/") {
        resolve(
            &PathBuf::from(std::env::var_os("HOME").unwrap_or_default()),
            rest,
        )
    } else {
        resolve(ws, path)
    };
    let real = abs
        .canonicalize()
        .ok()
        .or_else(|| Some(abs.parent()?.canonicalize().ok()?.join(abs.file_name()?)))
        .unwrap_or_else(|| abs.clone());
    for c in [&real, &abs] {
        for root in [ws.to_path_buf(), ws.canonicalize().unwrap_or_default()] {
            if let Ok(sub) = c.strip_prefix(root) {
                return if sub.as_os_str().is_empty() {
                    ".".into()
                } else {
                    sub.to_string_lossy().into()
                };
            }
        }
    }
    real.to_string_lossy().into()
}
fn bash_writes(cmd: &str, target: &str) -> bool {
    if target.is_empty() || !cmd.contains(target) {
        return false;
    }
    let t = target.replace(r"\E", r"\E\\E\Q");
    if matches(
        &format!(
            r#">\|?\s*['"]?(?:\S*/)?\Q{t}\E(?=['"\s;&|)]|$)|\bopen\(\s*['"](?:\S*/)?\Q{t}\E['"]\s*,\s*['"][^'"]*[wax+]|\bdd\b[^;&|\n]*\bof=['"]?(?:\S*/)?\Q{t}\E"#
        ),
        cmd,
    ) {
        return true;
    }
    cmd.split([';', '&', '|', '\n'])
        .filter(|seg| seg.contains(target))
        .any(|seg| {
            let mut words = seg.split_whitespace().filter(|w| {
                !matches(r"^[A-Za-z_]\w*=", w)
                    && !has("sudo env command nice nohup time then do {", w)
            });
            let p = words.next().unwrap_or("").rsplit('/').next().unwrap_or("");
            let hit = |w: &str| {
                let w = w.trim_matches(['\'', '"']);
                w == target || w.ends_with(&format!("/{target}"))
            };
            if has("cp mv install rsync scp ln", p) && words.clone().last().is_some_and(hit) {
                return true;
            }
            (has("tee touch truncate sponge", p)
                || has("sed perl", p)
                    && words
                        .clone()
                        .any(|x| matches(r"^-[A-Za-z]*i|^--in-place", x)))
                && words.any(hit)
        })
}
pub fn blocked_line(tok: &V) -> String {
    let mut targets = vec![];
    let mut n = 0;
    for rec in list(&tok["blocked"]).iter().filter(|r| !yes(&r["cleared"])) {
        n += 1;
        let t = s(&rec["target"]);
        if !targets.contains(&t) {
            targets.push(t)
        }
    }
    if n == 0 {
        return String::new();
    }
    let suffix = if targets.len() > 3 {
        format!(" 等 {} 個", targets.len())
    } else {
        String::new()
    };
    format!(
        "〔系統〕這一趟 {n} 次寫入或指令被擋：{}{suffix}",
        targets[..targets.len().min(3)].join("、")
    )
}
impl Book {
    pub fn blocked(&mut self, id: &str, b: &V, at: i64) -> bool {
        let Some(l) = self.runs.get_mut(id) else {
            return false;
        };
        let target = cut(&fold(&string(&b["target"])), 300);
        if target.is_empty() {
            return false;
        }
        let category = if b["category"] == "command" {
            "command"
        } else {
            "file"
        };
        let tool = cut(&string(&b["tool"]), 40);
        push(
            &mut l.tok["blocked"],
            json!({"target":target,"category":category,"tool":tool,"at":iso(at)}),
        );
        let row = json!({"lane":id,"kind":"blocked","run":l.tok["runId"],"event":l.tok["evId"],"tool":tool,"category":category,"target":target});
        self.emit("lanes.jsonl", row);
        true
    }
    pub fn clear_blocked(&self, tok: &mut V, name: &str, input: &V) {
        let Some(records) = tok["blocked"].as_array_mut() else {
            return;
        };
        let target = if has("Write Edit MultiEdit NotebookEdit append_file", name) {
            relative(
                self.conf.workspace.as_deref().unwrap_or(Path::new(".")),
                ["file_path", "notebook_path", "path"]
                    .iter()
                    .find_map(|k| input[*k].as_str())
                    .unwrap_or(""),
            )
        } else if name == "Bash" {
            fold(s(&input["command"])).chars().take(80).collect()
        } else {
            return;
        };
        let at = iso(now_ms());
        for r in records.iter_mut().filter(|r| !yes(&r["cleared"])) {
            let hit = if name == "Bash" && r["category"] == "file" {
                bash_writes(s(&input["command"]), s(&r["target"]))
            } else {
                (name == "Bash" || r["category"] == "file") && r["target"] == target
            };
            if hit {
                r["cleared"] = at.clone().into()
            }
        }
    }
    pub fn note_blocked(&mut self, id: &str) {
        let Some(l) = self.runs.get_mut(id) else {
            return;
        };
        let line = blocked_line(&l.tok);
        if s(&l.tok["blockedNoted"]) == line {
            return;
        }
        l.tok["blockedNoted"] = line.clone().into();
        let event = s(&l.tok["evId"]);
        let value = if line.is_empty() {
            V::Null
        } else {
            line.into()
        };
        self.events[event]["blocked"] = value.clone();
        let row = json!({"event":event,"blocked":value});
        self.emit("eventNote", row)
    }
    pub fn receipt_filed(&self, run: &str) -> bool {
        values(&self.events).any(|e| {
            list(&e["obligations"]).iter().any(|o| {
                o["kind"] == "receipt"
                    && string(&o["run_id"]) == run
                    && has("met requested", s(&o["state"]))
            })
        })
    }
}
