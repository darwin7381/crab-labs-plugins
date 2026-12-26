//! A56. Interpret request times relative to the letter, never the open time.
use super::{pattern::*, *};
use std::collections::{HashSet, VecDeque};
const MIN: i64 = 60000;
const DAY: i64 = 86400000;
const LIMIT: i64 = 8640000000000000;
pub fn parse(t: &str) -> Option<i64> {
    let t = t.trim();
    let h = scan(
        r"(?i)^(\d{4}-\d\d-\d\d)(?:[t ](\d\d:\d\d)(:\d\d)?(\.\d+)?)?(Z|[+-]\d\d:?\d\d)?$",
        t,
    )
    .into_iter()
    .next()?;
    let time = if h.g(2).is_empty() { "00:00" } else { h.g(2) };
    let sec = if h.g(3).is_empty() { ":00" } else { h.g(3) };
    let zone = match h.g(5) {
        "" | "Z" | "z" => "Z".into(),
        z if z.len() == 5 => format!("{}:{}", &z[..3], &z[3..]),
        z => z.to_string(),
    };
    if !(1..=12).contains(&h.g(1)[5..7].parse::<u8>().ok()?)
        || !(1..=31).contains(&h.g(1)[8..10].parse::<u8>().ok()?)
        || time[..2].parse::<u8>().ok()? > 24
        || time[3..].parse::<u8>().ok()? > 59
        || sec[1..].parse::<u8>().ok()? > 59
    {
        return None;
    }
    crate::render::parse_iso(&format!("{}T{time}{sec}{}{zone}", h.g(1), h.g(4)))
}
pub fn deadline(v: &Value, sent: i64) -> Option<i64> {
    let t = js(v);
    if v.is_number() || has(r"^-?\d+(?:\.\d+)?$", &t) {
        let n = sent as f64 + t.parse::<f64>().ok()? * 3600000.;
        return (n.abs() <= LIMIT as f64).then_some(n as i64);
    }
    parse(&t)
}
fn prose(body: &str) -> String {
    let mut lines = vec![];
    let mut fence = "";
    for line in body.lines() {
        let mark = scan(r"^\s*(\x60{3,}|~{3,})", line)
            .first()
            .map(|x| x.g(1))
            .unwrap_or("");
        if !fence.is_empty() {
            if mark.starts_with(fence) && line.trim() == mark {
                fence = ""
            }
            continue;
        }
        if !mark.is_empty() && !line.trim()[mark.len()..].contains(mark) {
            fence = mark;
            continue;
        }
        if has(r"^(?:\s*[>＞]| {4}|\t)", line) {
            continue;
        }
        if has(
            r"(?i)^\s*(?:On .+ wrote:|[-—]*\s*(?:Original Message\b|(?:Begin )?Forwarded message\b|轉寄|转寄|轉發郵件|转发邮件))",
            line,
        ) {
            break;
        }
        lines.push(line)
    }
    let text = replace(
        r"(?is)<(blockquote|pre|code)\b[^>]*>.*?(?:</\1>|$)",
        &lines.join("\n"),
        |_| "\0".into(),
    );
    let text = replace(r"(?s)(\x60+).*?(?:\1|$)", &text, |_| "\0".into());
    let mut parts = vec![];
    let mut start = 0;
    let mut stack = vec![];
    let word = |c: Option<&u8>| c.is_some_and(|c| c.is_ascii_alphanumeric() || *c == b'_');
    for h in scan(r#"\\.|["'「」『』“”‘’]"#, &text) {
        let mark = h.g(0);
        if matches!(mark, "'" | "’")
            && word(text.as_bytes().get(h.start.wrapping_sub(1)))
            && (stack.is_empty() || word(text.as_bytes().get(h.end)))
        {
            continue;
        }
        if stack.last() == Some(&mark) {
            stack.pop();
            if stack.is_empty() {
                start = h.end
            }
        } else {
            let close = match mark {
                "「" => "」",
                "『" => "』",
                "“" => "”",
                "‘" => "’",
                "\"" | "'" => mark,
                _ => continue,
            };
            if stack.is_empty() {
                parts.push(&text[start..h.start])
            }
            stack.push(close)
        }
    }
    if stack.is_empty() {
        parts.push(&text[start..])
    }
    parts.join("\0")
}
fn quantity(t: &str) -> f64 {
    if has("(?i)^(?:an?|one)$", t) {
        return 1.;
    }
    if t == "半" || has(r"(?i)^half\b", t) {
        return 0.5;
    }
    if let Ok(n) = t.parse() {
        return n;
    }
    let digit = |s: &str| {
        "零一二三四五六七八九"
            .chars()
            .position(|c| s.starts_with(c))
            .unwrap_or(0) as f64
    };
    let t = t.replace(['兩', '两'], "二");
    if let Some((a, b)) = t.split_once('十') {
        (if a.is_empty() { 1. } else { digit(a) }) * 10. + digit(b)
    } else {
        digit(&t)
    }
}
fn requested(t: &str, m: &Hit<'_>, kind: &str) -> bool {
    let left = t[..m.start].encode_utf16().collect::<Vec<_>>();
    let left = String::from_utf16_lossy(&left[left.len().saturating_sub(48)..]);
    let right = cut(&t[m.end..], 32);
    let boundary = r"[\x00\n。！？!?；;，,]|\.(?:\s|$)";
    let l = left[scan(boundary, &left).last().map_or(0, |x| x.end)..].trim();
    let r = right[..scan(boundary, &right)
        .first()
        .map_or(right.len(), |x| x.start)]
        .trim();
    if has(
        r"(?i)昨天|昨日|過去|过去|最近|每|已|完成|\b(?:yesterday|in the last|finished|ran|took|completed|moved)\b",
        l,
    ) || has("^(?:已|都已|完成了|的|我|每)", r)
    {
        return false;
    }
    if has(
        r"(?i)幫我|帮我|給我|给我|\b(?:needs?\b(?!\s+to\b)|(?:can|could) (?:I|we) (?:get|have)\b)",
        l,
    ) || has("^(?:要用|需要)", r)
    {
        return true;
    }
    if has(
        r"(?i)我(?:們|们|方|這邊)?\s*(?:會|会|將|将|在|會在|可以|預計)?$|\b(?:I|we|my|our)\b",
        l,
    ) {
        return false;
    }
    if kind == "cutoff" || kind == "clock" && l.is_empty() && r.is_empty() {
        return true;
    }
    has(
        r"(?i)請|请|麻煩|麻烦|需要|要在|務必|期限|截止|盡快|儘快|\b(?:please|by|before|due|deadline|asap|you must|can you|could you|reply|respond|submit|send|deliver|report)\b",
        l,
    ) || has(
        r"(?i)^(?:要|處理|处理|給我|给我|請|请|麻煩|麻烦|先?交(?:付|件|第|稿)|回[我覆复報报答]|答覆|盡快|儘快|asap\b|please\b)",
        r,
    ) || l.is_empty() && has(r"(?i)^within\b", m.g(0))
}

// Read transitions from TZif, without changing process-wide TZ for another seat.
enum Zone {
    Offset(i64),
    Iana(Vec<u8>),
}
impl Zone {
    fn new(z: &str) -> Option<Self> {
        if has("(?i)^(UTC|GMT|Z)$", z) {
            return Some(Self::Offset(0));
        }
        if z.eq_ignore_ascii_case("PST") {
            return Some(Self::Offset(-480 * MIN));
        }
        if let Some(h) = scan(r"(?i)^(?:UTC|GMT)?([+-])(\d{1,2})(?::?(\d{2}))?$", z).first() {
            let hour = h.g(2).parse::<i64>().ok()?;
            let m = h.g(3).parse::<i64>().unwrap_or(0);
            if hour > 14 || m > 59 || hour == 14 && m != 0 {
                return None;
            }
            return Some(Self::Offset(
                (hour * 60 + m) * MIN * if h.g(1) == "-" { -1 } else { 1 },
            ));
        }
        if !has(r"^[A-Za-z_]{1,32}(?:/[A-Za-z0-9_+-]{1,32}){1,3}$", z) {
            return None;
        }
        let data = std::fs::read(std::path::Path::new("/usr/share/zoneinfo").join(z)).ok()?;
        data.starts_with(b"TZif").then_some(Self::Iana(data))
    }
    fn wall(&self, ms: i64) -> Option<i64> {
        let b = match self {
            Self::Offset(n) => return Some(ms + n),
            Self::Iana(b) => b,
        };
        let num = |i: usize| Some(i32::from_be_bytes(b.get(i..i + 4)?.try_into().ok()?));
        let n = |i| usize::try_from(num(i)?).ok();
        let (head, w) = if *b.get(4)? == 0 {
            (0, 4)
        } else {
            (
                44 + n(20)? + n(24)? + 8 * n(28)? + 5 * n(32)? + 6 * n(36)? + n(40)?,
                8,
            )
        };
        let len = n(head + 32)?;
        let start = head + 44;
        let idx = start + len * w;
        let mut kind = 0;
        for i in 0..len {
            let at = start + i * w;
            let sec = if w == 4 {
                num(at)? as i64
            } else {
                i64::from_be_bytes(b.get(at..at + 8)?.try_into().ok()?)
            };
            if sec > ms.div_euclid(1000) {
                break;
            }
            kind = *b.get(idx + i)? as usize;
        }
        Some((ms + num(idx + len + 6 * kind)? as i64 * 1000).div_euclid(MIN) * MIN)
    }
}
fn clock(sent: i64, z: &str, day: &str, h: i64, m: i64, sender: &str) -> Option<i64> {
    let zone = Zone::new(z)?;
    let mut d = zone.wall(sent)?.div_euclid(DAY);
    if day.is_empty() && z != sender {
        d = d.max(Zone::new(sender)?.wall(sent)?.div_euclid(DAY))
    }
    if day == "明天" || day.eq_ignore_ascii_case("tomorrow") {
        d += 1
    }
    let goal = d * DAY + (h * 60 + m) * MIN;
    let mut utc = goal;
    for _ in 0..3 {
        let delta = goal - zone.wall(utc)?;
        if delta == 0 {
            return Some(utc);
        }
        utc += delta
    }
    None
}
pub fn body_deadline(body: &str, sent: i64, sender: &str, tz: &str) -> Option<Value> {
    if body.is_empty() || sent.unsigned_abs() > LIMIT as u64 {
        return None;
    }
    let text = prose(&cut(body, 8192));
    let sender = if !sender.is_empty() {
        sender
    } else if has(r"\p{Han}", &text) || tz.is_empty() {
        "Asia/Taipei"
    } else {
        tz
    };
    let mut first = i64::MAX;
    let mut parsed = None;
    let mut consider = |phrase: &str, ms: i64, zone: &str, elapsed: bool| {
        if (elapsed || ms > sent) && ms < first && ms.unsigned_abs() <= LIMIT as u64 {
            first = ms;
            let mut v = json!({"phrase":phrase.trim(),"at":iso(ms)});
            if !zone.is_empty() {
                v["zone"] = json!(zone)
            }
            parsed = Some(v)
        }
    };
    let duration =
        r"(\d+(?:\.\d+)?|an?|one|half(?:[ \t]+an?)?)[ \t]*(minutes?|mins?|m|hours?|hrs?|h)\b";
    let zh = r"(?<![\d.\-])([0-9]+(?:\.[0-9]+)?|半|[一二兩两三四五六七八九]?十[一二三四五六七八九]?|[一二兩两三四五六七八九])[ \t]*(分[鐘钟]?|(?:[個个]半?)?小[時时]半?)[ \t]*(?:之?[內内後后]|之前(?=回)|(?=交(?:付|件|第|稿)|回報|回覆))";
    for pat in [
        zh,
        &format!(r"(?i)\b(?:within|in)[ \t]+(?:the next[ \t]+)?{duration}"),
        &format!(r"(?i)\b{duration}[ \t]+from now\b"),
    ] {
        for m in scan(pat, &text) {
            if !requested(&text, &m, "duration") {
                continue;
            }
            let n = quantity(m.g(1)) + if m.g(2).contains('半') { 0.5 } else { 0. };
            if n > 0. {
                let unit = if has("(?i)^h|小", m.g(2)) { 60. } else { 1. };
                consider(
                    m.g(0),
                    (sent as f64 + n * unit * MIN as f64) as i64,
                    "",
                    false,
                )
            }
        }
    }
    let zone = r"(?:UTC|GMT)?[+\-]\d{1,2}(?::?\d{2})?|UTC|GMT|PST\b|Z\b|[A-Za-z_]{1,32}(?:/[A-Za-z0-9_+\-]{1,32}){1,3}(?![\w/])|[台臺]北時間|Taipei time";
    let re = format!(
        r"(?i)(?<![\w:])(?:(by\b|before\b|due\b|deadline\b|期限|截止)[ \t]*[：:]?[ \t]*)?(?:(today\b|tomorrow\b|今天|今日|明天)[ \t]*)?(?:({zone})[ \t]*)?(?:(上午|早上|中午|下午|晚上)[ \t]*)?(?:(noon)\b|([01]?\d|2[0-3]|十[一二]?|[一二兩两三四五六七八九])(?:[:：]([0-5]\d)(?![\d:])|[ \t]*[點点](?:[ \t]*(半)|[ \t]*([0-5]?\d)[ \t]*分)?|(?=[ \t]*(?:am|pm)\b))(?:[ \t]*(am|pm)\b)?)(?:[ \t]*[(（]?({zone})[)）]?)?(?:[ \t]*(之?前|以前))?(?:[ \t]+(today|tomorrow)\b)?"
    );
    let mut seen = HashSet::new();
    for m in scan(&re, &text) {
        let g = |n| m.g(n);
        let present = |n| !g(n).is_empty();
        let short = !present(7);
        if present(3) && present(11) {
            continue;
        }
        if present(1) || present(12) {
            if short && !requested(&text, &m, "cutoff") {
                continue;
            }
        } else if !short
            || !(present(4) || present(10) || present(5))
            || !requested(&text, &m, "clock")
        {
            continue;
        }
        let zone = if present(3) {
            g(3)
        } else if present(11) {
            g(11)
        } else {
            sender
        };
        let zone = if has("(?i)^(?:[台臺]北|Taipei time)", zone) {
            "Asia/Taipei"
        } else {
            zone
        };
        let mut h = if present(5) {
            12
        } else {
            quantity(g(6)) as i64
        };
        if present(4) || present(10) {
            if !(1..=12).contains(&h) {
                continue;
            }
            let period = if present(4) { g(4) } else { g(10) };
            let pm = if period == "中午" {
                h == 12 || h < 6
            } else {
                has("(?i)^(?:下午|晚上|pm)$", period)
            };
            h = if period == "晚上" && h == 12 {
                24
            } else {
                h % 12 + if pm { 12 } else { 0 }
            };
        }
        if !seen.insert(g(0)) {
            continue;
        }
        if seen.len() > 32 {
            break;
        }
        let mins = if present(8) {
            30
        } else {
            g(7).parse().or_else(|_| g(9).parse()).unwrap_or(0)
        };
        if let Some(ms) = clock(
            sent,
            zone,
            if present(2) { g(2) } else { g(13) },
            h,
            mins,
            sender,
        ) {
            consider(g(0), ms, zone, short)
        }
    }
    parsed
}
#[derive(Default)]
pub struct Timing {
    pub tz: String,
    recent: VecDeque<(String, Option<Value>)>,
}
impl Timing {
    pub fn new(tz: &str) -> Self {
        Self {
            tz: tz.into(),
            ..Default::default()
        }
    }
    pub fn mail(&mut self, m: &Value, received: i64) -> Value {
        let stamp = if yes(&m["sent_at"]) {
            s(&m["sent_at"])
        } else {
            s(&m["created_at"])
        };
        let sent = parse(stamp).unwrap_or(received);
        let zone = ["sender_tz", "sender_timezone", "timezone", "tz"]
            .into_iter()
            .map(|k| s(&m[k]))
            .find(|t| !t.is_empty())
            .or_else(|| scan(r"[+-]\d\d:?\d\d$", stamp).first().map(|x| x.g(0)))
            .unwrap_or("");
        let text = cut(s(&m["body"]), 8192);
        let key = json!([sent, zone, self.tz, text]).to_string();
        let parsed = if let Some((_, v)) = self.recent.iter().find(|(k, _)| *k == key) {
            v.clone()
        } else {
            if self.recent.len() >= 128 {
                self.recent.pop_front();
            }
            let v = body_deadline(&text, sent, zone, &self.tz);
            self.recent.push_back((key, v.clone()));
            v
        };
        let mut ms = deadline(&m["deadline"], sent);
        let mut out = json!({});
        if let Some(v) = m.get("deadline") {
            out["deadline"] = v.clone()
        }
        if let Some(p) = parsed {
            let body = parse(s(&p["at"]));
            if body.is_some() && (ms.is_none() || body < ms) {
                out["deadline"] = p["at"].clone();
                ms = body
            }
            out["body_deadline"] = p
        }
        if let Some(at) = ms {
            out["read_by"] = json!(iso(at));
            out["deadline_ms"] = json!(at)
        }
        out
    }
    pub fn prepare(&mut self, ev: &mut Value, now: i64) {
        if ev["source"] != "mesh"
            || ev["line"] != "mail" && ev["item_kind"] != "peer_mail"
            || yes(&ev["wake"])
        {
            return;
        }
        let mut timing = ev["mail_timing"].clone();
        if timing.is_null() {
            timing=self.mail(&json!({"sent_at":if ev["sent_at"].is_null(){&ev["meta"]["ts"]}else{&ev["sent_at"]},"body":ev["text"],"deadline":ev["deadline"],"sender_tz":ev["sender_tz"]}),now);
            remove(&mut timing, "deadline");
            remove(&mut timing, "deadline_ms")
        }
        for r in ev
            .get_mut("onsen_items")
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
            .filter(|r| r["kind"] == "mail")
        {
            if yes(&r["deadline"])
                && (!yes(&timing["read_by"])
                    || parse(s(&r["deadline"]))
                        .zip(parse(s(&timing["read_by"])))
                        .is_some_and(|(x, y)| x < y))
            {
                timing["read_by"] = r["deadline"].clone()
            } else if yes(&timing["read_by"]) {
                r["deadline"] = timing["read_by"].clone()
            }
        }
        ev["mail_timing"] = timing;
    }
}
