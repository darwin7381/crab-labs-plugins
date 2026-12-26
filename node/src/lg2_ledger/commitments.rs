//! A26. A3 supplies the folded, open main-tool rows. Only the display gets a cap.
use super::*;
use crate::render::parse_iso;
#[derive(Default)]
pub struct Commitments {
    pub visible: Vec<V>,
    pub dues: Vec<i64>,
}
#[derive(Default)]
pub struct WatchCache(Option<(V, i64, Commitments)>);
impl WatchCache {
    pub fn read(
        &mut self,
        now: i64,
        reg: &V,
        session: &str,
        read: impl FnOnce() -> crate::Res<Vec<V>>,
    ) -> &Commitments {
        let sid = reg["session_id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(session);
        let key = json!([
            sid,
            reg["transcript_path"],
            reg["source"],
            reg["session_started_at"],
            reg["session_start_by"]
        ]);
        if !self
            .0
            .as_ref()
            .is_some_and(|(k, t, _)| *k == key && now - t < 15000)
        {
            self.0 = Some((key, now, project(read().unwrap_or_default())))
        }
        &self.0.as_ref().unwrap().2
    }
}
fn project(rows: Vec<V>) -> Commitments {
    let mut dues = vec![];
    let mut top = vec![];
    for r in rows {
        let f = &r["refs"];
        if !truth(&f["id"]) || !f["who"].is_string() || !f["what"].is_string() {
            continue;
        }
        let due = f["due"].as_str().and_then(parse_iso);
        if let Some(at) = due {
            dues.push(at)
        }
        top.push((
            due,
            std::cmp::Reverse(parse_iso(s(&r["ts"])).unwrap_or_default()),
            r,
        ));
        top.sort_by_key(|(d, t, _)| (d.unwrap_or(i64::MAX), *t));
        top.truncate(5)
    }
    dues.sort_unstable();
    let visible=top.into_iter().map(|(due,_,r)|{
        let f=&r["refs"];
        json!({"id":redact(&txt(&f["id"])),"who":redact(s(&f["who"])),"what":redact(s(&f["what"])).chars().take(160).collect::<String>(),"due":due.map(iso)})
    }).collect();
    Commitments { visible, dues }
}
fn tokenish(run: &str) -> bool {
    if run.trim_matches('/').contains('/') && run.matches('/').count() >= 2 {
        return false;
    }
    let mut counts = [0usize; 128];
    for b in run.bytes() {
        counts[b as usize] += 1
    }
    let entropy = -counts
        .iter()
        .filter(|n| **n > 0)
        .map(|n| {
            let p = *n as f64 / run.len() as f64;
            p * p.log2()
        })
        .sum::<f64>();
    if run.matches('-').count() >= 4 && entropy < 4.3 {
        return false;
    }
    if run.len() >= 40
        && run
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return true;
    }
    let classes = [
        run.bytes().any(|b| b.is_ascii_lowercase()),
        run.bytes().any(|b| b.is_ascii_uppercase()),
        run.bytes().any(|b| b.is_ascii_digit()),
    ];
    classes.iter().filter(|v| **v).count() >= 2 && entropy >= 4.3
}
fn word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}
fn count(t: &str, p: impl Fn(u8) -> bool) -> usize {
    t.bytes().take_while(|b| p(*b)).count()
}
fn boundary(t: &str, end: usize) -> bool {
    t.as_bytes().get(end).is_none_or(|c| !word(*c))
}
fn match_at(t: &str, pass: usize) -> Option<(usize, String)> {
    let hidden = |n| (n, "(hidden)".to_owned());
    let starts = |p: &str| t.get(..p.len()).is_some_and(|v| v.eq_ignore_ascii_case(p));
    let key = |c| word(c) || c == b'-';
    match pass {
        0 if starts("bearer") => {
            let r = t[6..].trim_start();
            let n = count(r, |c| key(c) || b".~+/=".contains(&c));
            if r.len() + 6 < t.len() && n >= 8 {
                return Some(hidden(t.len() - r.len() + n));
            }
        }
        1..=3 => {
            let prefixes: &[&str] = match pass {
                1 => &["apikey_"],
                2 => &["sk-"],
                _ => &[
                    "ghp",
                    "gho",
                    "ghs",
                    "ghu",
                    "github_pat",
                    "xoxa",
                    "xoxb",
                    "xoxp",
                    "xoxr",
                    "glpat",
                    "AKIA",
                ],
            };
            for p in prefixes {
                if let Some(r) = t.strip_prefix(p) {
                    let n = count(r, key);
                    if n >= if pass == 1 { 6 } else { 10 } {
                        return Some(hidden(p.len() + n));
                    }
                }
            }
        }
        4 if t.as_bytes()[0].is_ascii_digit() => {
            let n = count(t, |c| c.is_ascii_digit());
            if (8..=10).contains(&n) && t[n..].starts_with(':') {
                let r = &t[n + 1..];
                let mut m = count(r, key);
                while m >= 30 {
                    if word(r.as_bytes()[m - 1]) && boundary(r, m) {
                        return Some(hidden(n + 1 + m));
                    }
                    m -= 1
                }
            }
        }
        5 => {
            for key in [
                "token", "secret", "password", "passwd", "apikey", "api_key", "api-key",
            ] {
                if !starts(key) {
                    continue;
                }
                let r = t[key.len()..]
                    .trim_start()
                    .strip_prefix([':', '='])?
                    .trim_start();
                let v = r.strip_prefix(['\'', '"']).unwrap_or(r);
                let val = v.split(['\'', '"']).next()?.split_whitespace().next()?;
                if v.starts_with(val) && val.encode_utf16().count() >= 8 {
                    return Some((
                        t.len() - v.len() + val.len(),
                        format!("{}(hidden)", &t[..t.len() - r.len()]),
                    ));
                }
            }
        }
        6 => {
            let n = count(t, |c| key(c) || b"+/=".contains(&c));
            if n > 0 {
                return Some(if n >= 32 && tokenish(&t[..n]) {
                    hidden(n)
                } else {
                    (n, t[..n].into())
                });
            }
        }
        7 => {
            let n = count(t, |c| word(c) || b".%+-".contains(&c));
            if (1..=64).contains(&n) {
                let d = t[n..].strip_prefix('@')?;
                let end = count(d, |c| c.is_ascii_alphanumeric() || b".-".contains(&c));
                for (i, _) in d[..end].rmatch_indices('.') {
                    let m = i + 1 + count(&d[i + 1..], |c| c.is_ascii_alphabetic());
                    if m >= i + 3 && i > 0 && boundary(d, m) {
                        return Some((n + 1 + m, format!("{}***@{}", &t[..n.min(2)], &d[..m])));
                    }
                }
            }
        }
        _ => {}
    }
    None
}
pub fn redact(input: &str) -> String {
    let mut t = input.to_owned();
    for pass in 0..8 {
        let mut out = String::new();
        let mut skip = 0;
        for (i, c) in t.char_indices() {
            if i < skip {
                continue;
            }
            let prev = i > 0 && word(t.as_bytes()[i - 1]);
            if pass == 6 || prev != word(t.as_bytes()[i]) {
                if let Some((n, repl)) = match_at(&t[i..], pass) {
                    out.push_str(&repl);
                    skip = i + n;
                    continue;
                }
            }
            out.push(c);
        }
        t = out;
    }
    t
}
#[test]
fn watch_projects_five_and_keeps_all_dates_until_heartbeat() {
    let mut c = WatchCache::default();
    let reg = json!({"source":"clear"});
    let mut rows:Vec<_>=(1..=9).rev().map(|n|json!({"refs":{"id":n,"what":"甲".repeat(180),"who":"abc@example.org","due":(n<=7).then(||iso(n*1000))}})).collect();
    let a = c.read(0, &reg, "a", || Ok(rows.clone()));
    assert_eq!(a.dues, (1..=7).map(|i| i * 1000).collect::<Vec<_>>());
    assert_eq!(a.visible.len(), 5);
    assert_eq!(a.visible[0]["id"], "1");
    assert_eq!(a.visible[0]["who"], "ab***@example.org");
    assert_eq!(s(&a.visible[0]["what"]).chars().count(), 160);
    rows.pop();
    rows.last_mut().unwrap()["refs"]["due"] = json!(iso(15000));
    assert_eq!(c.read(14999, &reg, "a", || panic!()).dues.len(), 7);
    assert_eq!(
        c.read(15000, &reg, "a", || Ok(rows)).dues,
        [3000, 4000, 5000, 6000, 7000, 15000]
    );
    assert!(c
        .read(15001, &reg, "b", || Err("no journal".into()))
        .visible
        .is_empty());
    assert_eq!(
        redact("password = abcdefgh ab@xx.cn"),
        "password = (hidden) ab***@xx.cn"
    );
    assert_eq!(redact(&"abcd1234".repeat(5)), "(hidden)")
}
