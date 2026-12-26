//! A53. The effective deadline is relative to sending, even for a delayed open.
use super::*;
use std::collections::HashSet;
const MIN: i64 = 60_000;
const DAY: i64 = 86_400_000;
const MAX: i64 = 8_640_000_000_000_000;
pub fn date(x: &str) -> Option<i64> {
    let m = re(
        r"(?i)^(\d{4})-(\d\d)-(\d\d)(?:[T ](\d\d):(\d\d)(?::(\d\d)(\.\d+)?)?)?(Z|[+-]\d\d:?\d\d)?$",
    )
    .first(x.trim())?;
    let val = |n| m.get(n).parse::<i64>().unwrap_or(0);
    if !(1..=12).contains(&val(2))
        || !(1..=31).contains(&val(3))
        || val(4) > 24
        || val(5) > 59
        || val(6) > 59
        || val(4) == 24 && (val(5) != 0 || val(6) != 0)
    {
        return None;
    }
    let mut z = m.get(8).to_uppercase();
    if z.len() == 5 {
        z.insert(3, ':')
    }
    crate::render::parse_iso(&format!(
        "{}-{}-{}T{:02}:{:02}:{:02}{}{}",
        m.get(1),
        m.get(2),
        m.get(3),
        val(4),
        val(5),
        val(6),
        m.get(7),
        z
    ))
}
pub fn deadline_ms(field: &V, sent: i64) -> Option<i64> {
    if field.is_number() || re(r"^-?\d+(?:\.\d+)?$").test(&text(field)) {
        Some((sent as f64 + number(field) * 3600000.) as i64)
    } else {
        date(s(field))
    }
}
/// TZif transition table. Do not change the process TZ while evaluating a
/// different agent's wall time. Only zone names are allowed under zoneinfo.
fn zone_offset(zone: &str, ms: i64) -> Option<i64> {
    if zone.eq_ignore_ascii_case("PST") {
        return Some(-480 * MIN);
    }
    if matches!(zone.to_ascii_uppercase().as_str(), "Z" | "UTC" | "GMT") {
        return Some(0);
    }
    if let Some(c) = re(r"(?i)^(?:UTC|GMT)?([+-])(\d{1,2})(?::?(\d{2}))?$").first(zone) {
        let h = c.get(2).parse::<i64>().ok()?;
        let m = c.get(3).parse::<i64>().unwrap_or(0);
        if h > 14 || m > 59 || h == 14 && m != 0 {
            return None;
        }
        return Some((h * 60 + m) * MIN * if c.get(1) == "-" { -1 } else { 1 });
    }
    if !re(r"^[A-Za-z_]{1,32}(?:/[A-Za-z0-9_+-]{1,32}){1,3}$").test(zone) {
        return None;
    }
    let data = std::fs::read(std::path::Path::new("/usr/share/zoneinfo").join(zone)).ok()?;
    if !data.starts_with(b"TZif") {
        return None;
    }
    let u32at = |i| Some(u32::from_be_bytes(data.get(i..i + 4)?.try_into().ok()?) as usize);
    let mut base = 0;
    let size = if data[4] == 0 {
        4
    } else {
        base = 44
            + u32at(20)?
            + u32at(24)?
            + u32at(28)? * 8
            + u32at(32)? * 5
            + u32at(36)? * 6
            + u32at(40)?;
        8
    };
    let n = u32at(base + 32)?;
    let pos = base + 44;
    let index = pos + size * n;
    let i = data
        .get(pos..index)?
        .chunks_exact(size)
        .take_while(|b| {
            let t = if size == 8 {
                i64::from_be_bytes((*b).try_into().unwrap())
            } else {
                i32::from_be_bytes((*b).try_into().unwrap()) as i64
            };
            t <= ms.div_euclid(1000)
        })
        .count();
    let ty = if i == 0 {
        0
    } else {
        *data.get(index + i - 1)? as usize
    };
    Some(u32at(index + n + 6 * ty)? as i32 as i64 * 1000)
}
pub fn wall(zone: &str, ms: i64) -> Option<i64> {
    ms.checked_add(zone_offset(zone, ms)?)
}
fn clock(sent: i64, zone: &str, day: &str, h: i64, m: i64, sender: &str) -> Option<i64> {
    let mut d = wall(zone, sent)?.div_euclid(DAY);
    if day.is_empty() && zone != sender {
        d = d.max(wall(sender, sent)?.div_euclid(DAY))
    }
    if day == "明天" || day.eq_ignore_ascii_case("tomorrow") {
        d += 1
    }
    let goal = d * DAY + (60 * h + m) * MIN;
    let mut utc = goal;
    for _ in 0..3 {
        let delta = goal - wall(zone, utc)?;
        if delta == 0 {
            return Some(utc);
        }
        utc += delta
    }
    None
}
fn prose(body: &str) -> String {
    let mut lines = vec![];
    let mut fence = "";
    let mark = re(r"^\s*(\x60{3,}|~{3,})");
    let indent = re(r"^(?:\s*[>＞]| {4}|\t)");
    let forwarded = re(
        r"(?i)^\s*(?:On .+ wrote:|[-—]*\s*(?:Original Message\b|(?:Begin )?Forwarded message\b|轉寄|转寄|轉發郵件|转发邮件))",
    );
    for line in body.lines() {
        let m = mark.first(line).map(|h| h.get(1)).unwrap_or("");
        if !fence.is_empty() {
            if m.starts_with(fence) && line.trim() == m {
                fence = ""
            }
            continue;
        }
        if !m.is_empty() && !line.trim()[m.len()..].contains(m) {
            fence = m;
            continue;
        }
        if indent.test(line) {
            continue;
        }
        if forwarded.test(line) {
            break;
        }
        lines.push(line);
    }
    let x = re(r"(?i)<(blockquote|pre|code)\b[^>]*>[\s\S]*?(?:</\1>|$)")
        .replace(&lines.join("\n"), "\0");
    let x = re(r"(\x60+)[\s\S]*?(?:\1|$)").replace(&x, "\0");
    let mut stack = vec![];
    let mut parts = vec![];
    let mut start = 0;
    for m in re(r#"\\.|["'「」『』“”‘’]"#).all(&x) {
        let mark = m.get(0);
        let word = |b: &u8| b.is_ascii_alphanumeric() || *b == b'_';
        if matches!(mark, "'" | "’")
            && x.as_bytes().get(m.start.wrapping_sub(1)).is_some_and(word)
            && (stack.is_empty() || x.as_bytes().get(m.end).is_some_and(word))
        {
            continue;
        }
        if stack.last() == Some(&mark) {
            stack.pop();
            if stack.is_empty() {
                start = m.end
            }
        } else {
            let end = match mark {
                "「" => "」",
                "『" => "』",
                "“" => "”",
                "‘" => "’",
                "\"" => mark,
                "'" => "'",
                _ => continue,
            };
            if stack.is_empty() {
                parts.push(&x[start..m.start])
            }
            stack.push(end);
        }
    }
    if stack.is_empty() {
        parts.push(&x[start..])
    }
    parts.join("\0")
}
fn quantity(x: &str) -> f64 {
    let x = x.to_lowercase();
    if matches!(x.as_str(), "a" | "an" | "one") {
        return 1.;
    }
    if x == "半" || x.starts_with("half") {
        return 0.5;
    }
    if let Ok(n) = x.parse() {
        return n;
    }
    let digit = |s: &str| {
        if s.is_empty() {
            0.
        } else if matches!(s, "兩" | "两") {
            2.
        } else {
            "零一二三四五六七八九"
                .chars()
                .position(|c| s.starts_with(c))
                .map_or(-1., |n| n as f64)
        }
    };
    if let Some((t, o)) = x.split_once('十') {
        (if t.is_empty() { 1. } else { digit(t) }) * 10. + digit(o)
    } else {
        digit(&x)
    }
}
fn requested(x: &str, m: &pattern::Hit, kind: &str) -> bool {
    let before = &x[..m.start];
    let before = &before[before.char_indices().rev().nth(47).map_or(0, |(i, _)| i)..];
    let after = cut(&x[m.end..], 32);
    let boundary = re(r"[\0\n。！？!?；;，,]|\.(?:\s|$)");
    let l = before[boundary.all(before).last().map_or(0, |h| h.end)..].trim();
    let r = after[..boundary.first(after).map_or(after.len(), |h| h.start)].trim();
    if re(r"(?i)昨天|昨日|過去|过去|最近|每|已|完成|\b(?:yesterday|in the last|finished|ran|took|completed|moved)\b").test(l)||re("^(?:已|都已|完成了|的|我|每)").test(r){return false}
    if re(
        r"(?i)幫我|帮我|給我|给我|\b(?:needs?\b(?!\s+to\b)|(?:can|could) (?:I|we) (?:get|have)\b)",
    )
    .test(l)
        || re("^(?:要用|需要)").test(r)
    {
        return true;
    }
    if re(r"(?i)我(?:們|们|方|這邊)?\s*(?:會|会|將|将|在|會在|可以|預計)?$|\b(?:I|we|my|our)\b")
        .test(l)
    {
        return false;
    }
    kind=="cutoff"||kind=="clock"&&l.is_empty()&&r.is_empty()||
 re(r"(?i)請|请|麻煩|麻烦|需要|要在|務必|期限|截止|盡快|儘快|\b(?:please|by|before|due|deadline|asap|you must|can you|could you|reply|respond|submit|send|deliver|report)\b").test(l)||
 re(r"(?i)^(?:要|處理|处理|給我|给我|請|请|麻煩|麻烦|先?交(?:付|件|第|稿)|回[我覆复報报答]|答覆|盡快|儘快|asap\b|please\b)").test(r)||l.is_empty()&&re(r"(?i)^within\b").test(m.get(0))
}
pub fn parse(body: &str, sent: i64, sender: &str, default: &str) -> V {
    let x = prose(cut(body, 8192));
    let sender = if !sender.is_empty() {
        sender
    } else if re(r"\p{Han}").test(&x) {
        "Asia/Taipei"
    } else {
        default
    };
    let mut first = i64::MAX;
    let mut parsed = V::Null;
    let mut consider = |phrase: &str, ms: i64, zone: &str, elapsed: bool| {
        if (elapsed || ms > sent) && ms < first && ms.unsigned_abs() <= MAX as u64 {
            first = ms;
            parsed = json!({"phrase":phrase.trim(),"at":iso(ms)});
            if !zone.is_empty() {
                parsed["zone"] = json!(zone)
            }
        }
    };
    let duration =
        r"(\d+(?:\.\d+)?|an?|one|half(?:[ \t]+an?)?)[ \t]*(minutes?|mins?|m|hours?|hrs?|h)\b";
    for pat in [
        re(
            r"(?<![\d.\-])([0-9]+(?:\.[0-9]+)?|半|[一二兩两三四五六七八九]?十[一二三四五六七八九]?|[一二兩两三四五六七八九])[ \t]*(分[鐘钟]?|(?:[個个]半?)?小[時时]半?)[ \t]*(?:之?[內内後后]|之前(?=回)|(?=交(?:付|件|第|稿)|回報|回覆))",
        ),
        re(&format!(
            r"(?i)\b(?:within|in)[ \t]+(?:the next[ \t]+)?{duration}"
        )),
        re(&format!(r"(?i)\b{duration}[ \t]+from now\b")),
    ] {
        for m in pat.all(&x) {
            if !requested(&x, &m, "duration") {
                continue;
            }
            let n = quantity(m.get(1)) + if m.get(2).contains('半') { 0.5 } else { 0. };
            if n > 0. {
                let k = if m.get(2).to_lowercase().starts_with('h') || m.get(2).contains('小') {
                    60.
                } else {
                    1.
                };
                consider(
                    m.get(0),
                    sent.saturating_add((n * k * 60000.) as i64),
                    "",
                    false,
                )
            }
        }
    }
    let zone = r"(?:UTC|GMT)?[+\-]\d{1,2}(?::?\d{2})?|UTC|GMT|PST\b|Z\b|[A-Za-z_]{1,32}(?:/[A-Za-z0-9_+\-]{1,32}){1,3}(?![\w/])|[台臺]北時間|Taipei time";
    let pat = re(&format!(
        r"(?i)(?<![\w:])(?:(by\b|before\b|due\b|deadline\b|期限|截止)[ \t]*[：:]?[ \t]*)?(?:(today\b|tomorrow\b|今天|今日|明天)[ \t]*)?(?:({zone})[ \t]*)?(?:(上午|早上|中午|下午|晚上)[ \t]*)?(?:(noon)\b|([01]?\d|2[0-3]|十[一二]?|[一二兩两三四五六七八九])(?:[:：]([0-5]\d)(?![\d:])|[ \t]*[點点](?:[ \t]*(半)|[ \t]*([0-5]?\d)[ \t]*分)?|(?=[ \t]*(?:am|pm)\b))(?:[ \t]*(am|pm)\b)?)(?:[ \t]*[(（]?({zone})[)）]?)?(?:[ \t]*(之?前|以前))?(?:[ \t]+(today|tomorrow)\b)?"
    ));
    let mut clocks = HashSet::new();
    for m in pat.all(&x) {
        let g = |i| m.get(i);
        let has = |i| !g(i).is_empty();
        let short = !has(7);
        if has(3) && has(11) {
            continue;
        }
        if has(1) || has(12) {
            if short && !requested(&x, &m, "cutoff") {
                continue;
            }
        } else if !short || !(has(4) || has(10) || has(5)) || !requested(&x, &m, "clock") {
            continue;
        }
        let z = if has(3) { g(3) } else { g(11) };
        let z = if z.is_empty() {
            sender
        } else if re("(?i)^(?:[台臺]北|Taipei time)").test(z) {
            "Asia/Taipei"
        } else {
            z
        };
        let mut h = if has(5) { 12 } else { quantity(g(6)) as i64 };
        if has(4) || has(10) {
            if !(1..=12).contains(&h) {
                continue;
            }
            let pm = match g(4) {
                "中午" => h == 12 || h < 6,
                "下午" | "晚上" => true,
                "" => g(10).eq_ignore_ascii_case("pm"),
                _ => false,
            };
            h = if g(4) == "晚上" && h == 12 {
                24
            } else {
                h % 12 + if pm { 12 } else { 0 }
            };
        }
        if !clocks.insert(g(0)) {
            continue;
        }
        if clocks.len() > 32 {
            break;
        }
        let day = if has(2) { g(2) } else { g(13) };
        let minute = if has(8) {
            30
        } else {
            g(7).parse().or_else(|_| g(9).parse()).unwrap_or(0)
        };
        if let Some(ms) = clock(sent, z, day, h, minute, sender) {
            consider(g(0), ms, z, short)
        }
    }
    parsed
}
impl Agent {
    pub fn tz(&self) -> &str {
        self.conf
            .lanes_tz
            .as_deref()
            .filter(|v| !v.is_empty())
            .unwrap_or("Asia/Taipei")
    }
    pub fn timing(&self, m: &V, received: i64) -> V {
        let stamp = if yes(&m["sent_at"]) {
            s(&m["sent_at"])
        } else {
            s(&m["created_at"])
        };
        let sent = date(stamp).unwrap_or(received);
        let offset = re(r"[+\-]\d\d:?\d\d$").first(stamp);
        let zone = ["sender_tz", "sender_timezone", "timezone", "tz"]
            .into_iter()
            .map(|k| s(&m[k]))
            .find(|v| !v.is_empty())
            .unwrap_or_else(|| offset.as_ref().map_or("", |m| m.get(0)));
        let body = cut(s(&m["body"]), 8192);
        let key = json!([sent, zone, self.tz(), body]);
        let hit = self
            .deadlines
            .lock()
            .unwrap()
            .iter()
            .find(|(k, _)| k == &key)
            .map(|(_, v)| v.clone());
        let parsed = hit.unwrap_or_else(|| {
            let v = parse(body, sent, zone, self.tz());
            let mut cache = self.deadlines.lock().unwrap();
            if cache.len() >= 128 {
                cache.pop_front();
            }
            cache.push_back((key, v.clone()));
            v
        });
        let mut ms = deadline_ms(&m["deadline"], sent);
        let mut field = m["deadline"].clone();
        if let Some(t) = date(s(&parsed["at"])).filter(|t| ms.is_none_or(|ms| *t < ms)) {
            ms = Some(t);
            field = parsed["at"].clone()
        }
        let mut out = json!({"deadline":field,"deadline_ms":ms});
        if !parsed.is_null() {
            out["body_deadline"] = parsed
        }
        if let Some(t) = ms.filter(|t| t.unsigned_abs() <= MAX as u64) {
            out["read_by"] = json!(iso(t))
        }
        out
    }
    pub fn mail_read_time(&self, m: &V) -> V {
        let mut out = json!({});
        copy(
            &mut out,
            &self.timing(m, self.now()),
            &["read_by", "body_deadline"],
        );
        out
    }
}
