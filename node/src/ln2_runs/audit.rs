//! A27. Parse for the audit journal only. No shell is invoked.
use super::*;
pub fn restart(cmd: &str) -> Option<String> {
    if let Some(m) = find(
        r#"(?i)(?:^|[\s/;&|(])svc\s+POST\s+['"]?/?([A-Za-z0-9._-]+)/restart\b"#,
        cmd,
    ) {
        return Some(m[1].into());
    }
    [
        r"\bsystemctl\s+(?:--\S+\s+)*restart\s+([A-Za-z0-9@._-]+)",
        r"\bdocker\s+(?:compose\s+)?restart\s+([A-Za-z0-9._-]+)",
        r"\bkubectl\s+(?:\S+\s+)*?rollout\s+restart\s+(?:[a-z]+/)?([A-Za-z0-9._-]+)",
    ]
    .iter()
    .find_map(|p| find(p, cmd).map(|m| m[1].strip_suffix(".service").unwrap_or(m[1]).into()))
}
impl Book {
    pub fn restart_ledger(&self, lane: &str, ev: &V, run: &str, r: &V, state: &str, note: &str) {
        let svc = s(&r["svc"]);
        let cmd = s(&r["cmd"]);
        let tail = match state {
            "sent" => format!("（已送出，結果還沒回來）：{lane} 執行 {cmd}"),
            "ok" => format!("：{lane} 執行 {cmd}"),
            "failed" => format!("（沒有成功）：{lane} 執行 {cmd}；結果：{note}"),
            _ => format!(
                "（結果不明：送出後{note}，結果沒有回來；服務可能已經重啟了）：{lane} 執行 {cmd}"
            ),
        };
        let ok = match state {
            "ok" => Some(true),
            "failed" => Some(false),
            _ => None,
        };
        let mut refs = json!({"restart":svc,"ok":ok,"state":state,"cmd":cmd,"run":run});
        refs[if state == "sent" { "record" } else { "settles" }] = r["record"].clone();
        self.ledger(lane, ev, "action", format!("restart {svc}{tail}"), refs);
        if state != "sent" {
            self.emit(
                "lane.restart",
                json!({"lane":lane,"run":run,"event":ev,"svc":svc,"ok":ok,"state":state}),
            )
        }
    }
    pub fn interrupted_restart(&self, lane: &str, ev: &V, run: &str, r: &V) {
        self.restart_ledger(
            lane,
            ev,
            run,
            r,
            "unknown",
            "daemon 重啟時這一趟還在跑，被切斷",
        )
    }
}
pub fn commands(src: &str) -> Vec<Vec<String>> {
    let src = patterns::replace(
        r#"<<-?\s*(['"]?)([A-Za-z_][\w-]*)\1([^\n]*)\n([\s\S]*?)\n[ \t]*\2[ \t]*(?=\n|$)"#,
        src,
        |i, m| {
            if matches(
                r"(?:^|[\s;&|(])(?:\S*/)?ssh\s",
                src[..i].rsplit('\n').next().unwrap_or(""),
            ) {
                format!("{} '{}'", m[3], m[4].replace('\'', "'\\''"))
            } else {
                m[3].into()
            }
        },
    );
    let mut chars = src.chars().peekable();
    let (mut out, mut cur, mut w, mut active) = (Vec::new(), Vec::new(), String::new(), false);
    while let Some(c) = chars.next() {
        match c {
            '\'' | '"' => {
                active = true;
                while let Some(x) = chars.next() {
                    if x == c {
                        break;
                    }
                    w.push(if x == '\\' && c == '"' {
                        chars.next().unwrap_or(x)
                    } else {
                        x
                    })
                }
            }
            '\\' if chars.peek().is_some() => {
                let x = chars.next().unwrap();
                if x != '\n' {
                    w.push(x);
                    active = true
                }
            }
            '#' if !active => {
                while chars.peek().is_some_and(|x| *x != '\n') {
                    chars.next();
                }
            }
            _ if c.is_whitespace() || ";&|()".contains(c) => {
                if active {
                    cur.push(std::mem::take(&mut w));
                    active = false
                }
                if ";&|\n()".contains(c) && !cur.is_empty() {
                    out.push(std::mem::take(&mut cur))
                }
            }
            _ => {
                w.push(c);
                active = true
            }
        }
    }
    if active {
        cur.push(w)
    }
    if !cur.is_empty() {
        out.push(cur)
    }
    out
}
fn opts<'a>(mut a: &'a [String], with: &str, compose: bool) -> &'a [String] {
    while let Some(w) = a
        .first()
        .filter(|w| w.starts_with('-') || compose && w.starts_with('$'))
    {
        a = a
            .get(if has(with, w) { 2 } else { 1 }..)
            .unwrap_or_default()
    }
    a
}
fn bare(mut a: &[String]) -> &[String] {
    while let Some((p, rest)) = a.split_first() {
        a = match p.as_str() {
            "sudo" => opts(rest, "-u -g -C -h -p", false),
            "timeout" => opts(rest, "", false).get(1..).unwrap_or_default(),
            w if has(
                "env nohup time nice ionice command exec stdbuf then do else { !",
                w,
            ) || matches(r"^[A-Za-z_]\w*=", w) =>
            {
                rest
            }
            _ => break,
        };
    }
    a
}
fn program(w: &str) -> &str {
    w.rsplit('/').next().unwrap_or(w)
}
fn scratch(t: &str) -> bool {
    ["/tmp/", "/var/tmp/", "/dev/"]
        .iter()
        .any(|p| t.starts_with(p))
}
fn non(a: &[String]) -> Vec<&str> {
    a.iter()
        .map(String::as_str)
        .filter(|x| !x.starts_with('-'))
        .collect()
}
fn docker(p: &str, a: &[String], depth: u8) -> Vec<String> {
    let mut name = p.to_owned();
    let mut a = if p == "docker-compose" {
        a
    } else {
        opts(a, "-H --host -c --context --config -l --log-level", false)
    };
    let compose = p == "docker-compose" || a.first().is_some_and(|x| x == "compose");
    let mut group = false;
    if compose {
        if p != "docker-compose" {
            name += " compose";
            a = &a[1..]
        }
        a=opts(a,"-f --file -p --project-name --project-directory --env-file --profile --ansi --parallel --progress",true)
    } else if let Some((g, rest)) = a.split_first().filter(|(g, _)| {
        has(
            "container network volume image system service stack swarm node secret config plugin",
            g,
        )
    }) {
        name += &format!(" {g}");
        group = true;
        a = rest
            .iter()
            .position(|x| !x.starts_with('-'))
            .map(|i| &rest[i..])
            .unwrap_or_default()
    }
    let Some((sub, rest)) = a.split_first() else {
        return vec![];
    };
    if sub == "exec" && (!group || name.ends_with(" container")) {
        let flags = if compose {
            "-e --env -u --user -w --workdir --index"
        } else {
            "-e --env -u --user -w --workdir --env-file"
        };
        return changes(
            opts(rest, flags, false).get(1..).unwrap_or_default(),
            depth + 1,
        )
        .iter()
        .map(|x| format!("{name} exec … {x}"))
        .collect();
    }
    let changed = if compose {
        has(
            "up down restart stop start rm kill pull create run pause unpause scale cp",
            sub,
        ) && !rest.iter().any(|x| x == "--dry-run")
    } else {
        has("run start stop restart kill rm rmi create pull update rename pause unpause cp load import commit prune",sub)||group&&has("connect disconnect remove deploy scale rollback init join leave enable disable install upgrade push",sub)
    };
    if changed {
        vec![format!("{name} {sub}")]
    } else {
        vec![]
    }
}
fn changes(words: &[String], depth: u8) -> Vec<String> {
    let mut out = vec![];
    let w = bare(words);
    let Some((exe, a)) = w.split_first().filter(|_| depth <= 4) else {
        return out;
    };
    for (k, x) in w.iter().enumerate() {
        if let Some(m) = find(r"^\d*(>>?)(.*)$", x) {
            let t = if m[2].is_empty() {
                w.get(k + 1).map_or("", String::as_str)
            } else {
                m[2]
            };
            if !t.is_empty() && !t.starts_with('&') && !scratch(t) {
                out.push(format!("{} {t}", m[1]))
            }
        }
    }
    let p = program(exe);
    let pos = non(a);
    let sub = pos.first().copied().unwrap_or("");
    let second = pos.get(1).copied().unwrap_or("");
    let flag = |x: &str| {
        a.iter()
            .position(|w| w == x)
            .map(|i| a.get(i + 1).map_or("", String::as_str))
    };
    let action=match p{
        "bash"|"sh"|"zsh"|"dash"|"su"=>{if let Some(t)=flag("-c"){for c in commands(t){out.extend(changes(&c,depth+1))}}return out}
        "docker"|"podman"|"docker-compose"=>{out.extend(docker(p,a,depth));return out}
        "service" if has("restart stop start reload force-reload",second)=>format!("service {sub} {second}"),
        "systemctl" if has("restart stop start reload try-restart reload-or-restart try-reload-or-restart enable disable mask unmask kill daemon-reload isolate reboot poweroff halt set-property edit revert",sub)=>format!("{p} {sub}"),
        "rm"|"rmdir"|"unlink"|"shred"|"mv"|"cp"|"truncate"|"chmod"|"chown"|"chgrp"|"ln"|"install"|"mkdir"|"touch"|"tee"=>{
            let paths:Vec<_>=pos.iter().filter(|w|!matches(r"^[0-7]{3,4}$|^[ugoa]*[+-=][rwxXst]+$",w)).collect();
            if !paths.is_empty()&&paths.iter().all(|w|scratch(w)){return out}p.into()
        }
        "dd" if a.iter().any(|x|x.strip_prefix("of=").is_some_and(|v|!scratch(v)))=>"dd of=".into(),
        "sed"|"perl" if a.iter().any(|x|matches(r"^-[A-Za-z]*i|^--in-place",x))=>format!("{p} -i"),
        "kill"|"pkill"|"killall"|"reboot"|"shutdown"|"poweroff"|"halt"=>p.into(),
        "nginx" if flag("-s").is_some()=>format!("nginx -s {}",flag("-s").unwrap()).trim().into(),
        "apachectl"|"apache2ctl" if has("restart graceful stop start graceful-stop",sub)=>format!("{p} {sub}"),
        "kubectl" if has("apply delete create replace patch edit scale rollout set label annotate drain cordon uncordon taint",sub)&&!(sub=="rollout"&&has("status history",second))=>format!("{p} {sub}"),
        "ufw" if has("allow deny reject limit delete insert enable disable reset reload route default prepend",sub)=>format!("{p} {sub}"),
        "iptables"|"ip6tables" if a.iter().any(|x|matches(r"^-(?:[AIDRFXPNZ]|-append|-insert|-delete|-replace|-flush|-policy)$",x))=>p.into(),
        "apt"|"apt-get"|"yum"|"dnf"|"apk"|"snap" if has("install remove purge upgrade dist-upgrade full-upgrade autoremove add del refresh",sub)=>format!("{p} {sub}"),
        "pip"|"pip3" if has("install uninstall",sub)=>format!("{p} {sub}"),
        "git" if has("pull push checkout reset merge rebase commit clean stash switch restore apply am cherry-pick revert",sub)=>format!("{p} {sub}"),
        "crontab" if !pos.is_empty()||a.iter().any(|x|has("-r -e",x))=>p.into(),
        "certbot" if sub.is_empty()||has("renew certonly delete revoke install run",sub)=>format!("{p} {sub}").trim().into(),
        _=>return out
    };
    out.push(action);
    out
}
pub fn remote(cmd: &str) -> Vec<V> {
    let mut out: Vec<V> = vec![];
    visit(cmd, 0, &mut |host, what| {
        if what.is_empty() {
            return;
        }
        let i = out
            .iter()
            .position(|v| v["host"] == host)
            .unwrap_or_else(|| {
                out.push(json!({"host":host,"what":[],"cmd":clip(cmd,300)}));
                out.len() - 1
            });
        for x in what {
            if !list(&out[i]["what"]).iter().any(|v| v == &x) {
                push(&mut out[i]["what"], x.into())
            }
        }
    });
    out
}
fn visit(cmd: &str, depth: u8, add: &mut impl FnMut(&str, Vec<String>)) {
    if depth > 3 {
        return;
    }
    for c in commands(cmd) {
        let Some((exe, mut a)) = bare(&c).split_first() else {
            continue;
        };
        let p = program(exe);
        if p == "ssh" {
            while let Some((opt, rest)) = a.split_first().filter(|(w, _)| w.starts_with('-')) {
                a = rest;
                if opt == "--" {
                    break;
                }
                if opt
                    .char_indices()
                    .find(|(_, x)| "BbcDEeFIiJLlmOoPpQRSWw".contains(*x))
                    .is_some_and(|(i, _)| i + 1 == opt.len())
                {
                    a = a.get(1..).unwrap_or_default()
                }
            }
            let Some((host, ws)) = a.split_first() else {
                continue;
            };
            let remote = ws.join(" ");
            if host.is_empty() || remote.trim().is_empty() {
                continue;
            }
            add(
                host,
                commands(&remote)
                    .iter()
                    .flat_map(|x| changes(x, 0))
                    .collect(),
            );
            visit(&remote, depth + 1, add);
        } else if has("scp rsync", p) {
            let pos = non(a);
            if pos.len() < 2 {
                continue;
            }
            let dest = pos.last().unwrap();
            if let Some((host, path)) = dest.split_once(':') {
                if matches(r"^(?:[^/:\s]+@)?([^/:\s]+):", dest)
                    && !scratch(path)
                    && !(p == "rsync"
                        && a.iter()
                            .any(|x| matches(r"^-[A-Za-z]*n[A-Za-z]*$|^--dry-run$", x)))
                {
                    add(host, vec![format!("{p} to remote")])
                }
            }
        }
    }
}
