//! A10. Mail prose affects reading deadlines, never the explicit wake field.
use super::{
    pattern::{all, find, has, replace, Hit},
    *,
};
use std::collections::VecDeque;
const MIN: i64 = 60_000;
const DAY: i64 = 86_400_000;
const BOUND: i64 = 8_640_000_000_000_000;
pub fn date(t: &str) -> Option<i64> {
    let t = t.trim();
    if let Some(m) = find(
        r"(?i)^(\d{4})-(\d\d)-(\d\d)(?:[T ](\d\d):(\d\d)(?::(\d\d)(\.\d+)?)?(Z|[+-]\d\d:?\d\d)?)?$",
        t,
    ) {
        let field = |i| m.g(i).parse::<i64>().unwrap_or(0);
        if !(1..=12).contains(&field(2))
            || !(1..=31).contains(&field(3))
            || field(4) > 24
            || field(5) > 59
            || field(6) > 59
            || field(4) == 24
                && (field(5) != 0
                    || field(6) != 0
                    || m.g(7).contains(|c: char| c.is_ascii_digit() && c != '0'))
        {
            return None;
        }
        let z = m.g(8).replace(':', "");
        let tz = if z.len() == 5 {
            if z[1..3].parse::<u8>().ok()? > 23 || z[3..].parse::<u8>().ok()? > 59 {
                return None;
            }
            format!("{}:{}", &z[..3], &z[3..])
        } else {
            "Z".to_string()
        };
        return parse_iso(&format!(
            "{}-{}-{}T{:02}:{:02}:{:02}{}{tz}",
            m.g(1),
            m.g(2),
            m.g(3),
            field(4),
            field(5),
            field(6),
            m.g(7)
        ));
    }
    if let Some(m) = find(r"^(\d{4})(?:-(\d\d))?$", t) {
        return date(&format!(
            "{}-{}-01",
            m.g(1),
            if m.g(2).is_empty() { "01" } else { m.g(2) }
        ));
    }
    // Legacy RFC 2822 mail headers.
    if let Some(m) = find(
        r"(?i)^(?:\w+, )?(\d{1,2}) (\w{3}) (\d{4}) (\d\d:\d\d(?::\d\d)?) (GMT|UTC|[+-]\d{4})$",
        t,
    ) {
        let month = "jan feb mar apr may jun jul aug sep oct nov dec"
            .split(' ')
            .position(|v| v.eq_ignore_ascii_case(m.g(2)))?
            + 1;
        return date(&format!(
            "{}-{month:02}-{:0>2}T{}{}",
            m.g(3),
            m.g(1),
            m.g(4),
            if m.g(5).len() == 3 { "Z" } else { m.g(5) }
        ));
    }
    None
}
fn prose(body: &str) -> String {
    let mut lines = vec![];
    let mut fence = "";
    for line in body.lines() {
        let mark = find(r"^\s*(\x60{3,}|~{3,})", line)
            .map(|m| m.g(1))
            .unwrap_or_default();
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
    let t = replace(
        r"(?i)<(blockquote|pre|code)\b[^>]*>[\s\S]*?(?:</\1>|$)",
        &lines.join("\n"),
        "\0",
    );
    let t = replace(r"(\x60+)[\s\S]*?(?:\1|$)", &t, "\0");
    let mut stack = vec![];
    let mut parts = vec![];
    let mut start = 0;
    let word = |v: &u8| v.is_ascii_alphanumeric() || *v == b'_';
    for m in all(r#"\\.|["'「」『』“”‘’]"#, &t) {
        let mark = m.g(0);
        if matches!(mark, "'" | "’")
            && t[..m.start].as_bytes().last().is_some_and(word)
            && (stack.is_empty() || t.as_bytes().get(m.end).is_some_and(word))
        {
            continue;
        }
        if stack.last() == Some(&mark) {
            stack.pop();
            if stack.is_empty() {
                start = m.end
            }
        } else {
            let close = match mark {
                "「" => "」",
                "『" => "』",
                "“" => "”",
                "‘" => "’",
                "\"" => "\"",
                "'" => "'",
                _ => continue,
            };
            if stack.is_empty() {
                parts.push(&t[start..m.start])
            }
            stack.push(close)
        }
    }
    if stack.is_empty() {
        parts.push(&t[start..])
    }
    parts.join("\0")
}
fn quantity(st: &str) -> f64 {
    if has(r"(?i)^(?:an?|one)$", st) {
        return 1.;
    }
    if st == "半" || has(r"(?i)^half\b", st) {
        return 0.5;
    }
    if let Ok(n) = st.parse::<f64>() {
        return n;
    }
    let num = |v: &str| {
        if v.is_empty() {
            0.
        } else {
            "零一二三四五六七八九"
                .chars()
                .position(|c| v.starts_with(c))
                .map(|n| n as f64)
                .unwrap_or(-1.)
        }
    };
    let text = st.replace(['兩', '两'], "二");
    if let Some((t, o)) = text.split_once('十') {
        (if t.is_empty() { 1. } else { num(t) }) * 10. + num(o)
    } else {
        num(&text)
    }
}
fn requested(t: &str, m: &Hit, kind: &str) -> bool {
    let left = &t[..m.start];
    let units = left.encode_utf16().count();
    let left = String::from_utf16_lossy(
        &left
            .encode_utf16()
            .skip(units.saturating_sub(48))
            .collect::<Vec<_>>(),
    );
    let right = clip(&t[m.end..], 32);
    let boundary = r"[\x00\n。！？!?；;，,]|\.(?:\s|$)";
    let l = left[all(boundary, &left).last().map_or(0, |x| x.end)..].trim();
    let r = right[..find(boundary, &right).map_or(right.len(), |x| x.start)].trim();
    if has(
        r"(?i)昨天|昨日|過去|过去|最近|每|已|完成|\b(?:yesterday|in the last|finished|ran|took|completed|moved)\b",
        l,
    ) || has(r"^(?:已|都已|完成了|的|我|每)", r)
    {
        return false;
    }
    if has(
        r"(?i)幫我|帮我|給我|给我|\b(?:needs?\b(?!\s+to\b)|(?:can|could) (?:I|we) (?:get|have)\b)",
        l,
    ) || has(r"^(?:要用|需要)", r)
    {
        return true;
    }
    if has(
        r"(?i)我(?:們|们|方|這邊)?\s*(?:會|会|將|将|在|會在|可以|預計)?$|\b(?:I|we|my|our)\b",
        l,
    ) {
        return false;
    }
    kind == "cutoff"
        || kind == "clock" && l.is_empty() && r.is_empty()
        || has(
            r"(?i)請|请|麻煩|麻烦|需要|要在|務必|期限|截止|盡快|儘快|\b(?:please|by|before|due|deadline|asap|you must|can you|could you|reply|respond|submit|send|deliver|report)\b",
            l,
        )
        || has(
            r"(?i)^(?:要|處理|处理|給我|给我|請|请|麻煩|麻烦|先?交(?:付|件|第|稿)|回[我覆复報报答]|答覆|盡快|儘快|asap\b|please\b)",
            r,
        )
        || l.is_empty() && has(r"(?i)^within\b", m.g(0))
}
// Read TZif transitions directly so concurrent agents never change process TZ.
enum Zone {
    Fixed(i64),
    Iana(Vec<(i64, i64)>),
}
impl Zone {
    fn read(zone: &str) -> Option<Self> {
        if has(r"(?i)^(?:UTC|GMT|Z)$", zone) {
            return Some(Self::Fixed(0));
        }
        if zone.eq_ignore_ascii_case("PST") {
            return Some(Self::Fixed(-480 * MIN));
        }
        if let Some(m) = find(r"(?i)^(?:UTC|GMT)?([+\-])(\d{1,2})(?::?(\d{2}))?$", zone) {
            let h = m.g(2).parse::<i64>().ok()?;
            let minutes = m.g(3).parse::<i64>().unwrap_or(0);
            if h > 14 || minutes > 59 || h == 14 && minutes != 0 {
                return None;
            }
            return Some(Self::Fixed(
                (if m.g(1) == "-" { -1 } else { 1 }) * (h * 60 + minutes) * MIN,
            ));
        }
        if !has(r"^[A-Za-z_]{1,32}(?:/[A-Za-z0-9_+\-]{1,32}){0,3}\z", zone) {
            return None;
        }
        let b = fs::read(Path::new("/usr/share/zoneinfo").join(zone)).ok()?;
        if !b.starts_with(b"TZif") {
            return None;
        }
        let int = |at: usize| Some(i32::from_be_bytes(b.get(at..at + 4)?.try_into().ok()?));
        let mut base = 0;
        let mut w = 4;
        if b[4] != 0 {
            base = 44
                + (int(20)? + int(24)? + int(28)? * 8 + int(32)? * 5 + int(36)? * 6 + int(40)?)
                    as usize;
            w = 8;
        }
        let n = int(base + 32)? as usize;
        let times = base + 44;
        let types = times + n * w;
        let info = types + n;
        let mut changes = vec![(i64::MIN, int(info)? as i64 * 1000)];
        for i in 0..n {
            let at = times + i * w;
            let sec = if w == 4 {
                int(at)? as i64
            } else {
                i64::from_be_bytes(b.get(at..at + 8)?.try_into().ok()?)
            };
            let offset = int(info + 6 * (*b.get(types + i)? as usize))? as i64 * 1000;
            changes.push((sec.saturating_mul(1000), offset))
        }
        Some(Self::Iana(changes))
    }
    fn wall(&self, t: i64) -> i64 {
        match self {
            Self::Fixed(delta) => t + delta,
            Self::Iana(changes) => {
                (t + changes[changes.partition_point(|(at, _)| *at <= t) - 1].1).div_euclid(MIN)
                    * MIN
            }
        }
    }
}
fn clock_time(sent: i64, zone: &str, day: &str, h: i64, min: i64, sender: &str) -> Option<i64> {
    let wall = Zone::read(zone)?;
    let mut d = wall.wall(sent).div_euclid(DAY);
    if day.is_empty() && zone != sender {
        d = d.max(Zone::read(sender)?.wall(sent).div_euclid(DAY))
    }
    if day == "明天" || day.eq_ignore_ascii_case("tomorrow") {
        d += 1
    }
    let goal = d * DAY + (h * 60 + min) * MIN;
    let mut utc = goal;
    for _ in 0..3 {
        let diff = goal - wall.wall(utc);
        if diff == 0 {
            return Some(utc);
        }
        utc += diff
    }
    None
}
pub fn parse(body: &str, sent: i64, zone: &str, default: &str) -> Option<V> {
    if body.is_empty() {
        return None;
    }
    let t = prose(&clip(body, 8192));
    let sender = if !zone.is_empty() {
        zone
    } else if default.is_empty() || has(r"\p{Han}", &t) {
        "Asia/Taipei"
    } else {
        default
    };
    let mut first = i64::MAX;
    let mut answer = None;
    let mut consider = |phrase: &str, ms: i64, zone: &str, elapsed: bool| {
        if (elapsed || ms > sent) && ms < first && ms.unsigned_abs() <= BOUND as u64 {
            first = ms;
            let mut d = json!({"phrase":phrase.trim(),"at":iso(ms)});
            if !zone.is_empty() {
                d["zone"] = json!(zone)
            }
            answer = Some(d)
        }
    };
    let duration =
        r"(\d+(?:\.\d+)?|an?|one|half(?:[ \t]+an?)?)[ \t]*(minutes?|mins?|m|hours?|hrs?|h)\b";
    let zh = r"(?<![\d.\-])([0-9]+(?:\.[0-9]+)?|半|[一二兩两三四五六七八九]?十[一二三四五六七八九]?|[一二兩两三四五六七八九])[ \t]*(分[鐘钟]?|(?:[個个]半?)?小[時时]半?)[ \t]*(?:之?[內内後后]|之前(?=回)|(?=交(?:付|件|第|稿)|回報|回覆))";
    for re in [
        zh.to_owned(),
        format!(r"(?i)\b(?:within|in)[ \t]+(?:the next[ \t]+)?{duration}"),
        format!(r"(?i)\b{duration}[ \t]+from now\b"),
    ] {
        for m in all(&re, &t) {
            if !requested(&t, &m, "duration") {
                continue;
            }
            let n = quantity(m.g(1)) + if m.g(2).contains('半') { 0.5 } else { 0. };
            if n > 0. {
                let unit = if has(r"(?i)^h|小", m.g(2)) { 60. } else { 1. };
                consider(m.g(0), (sent as f64 + n * unit * 60000.) as i64, "", false)
            }
        }
    }
    let z = r"(?:UTC|GMT)?[+\-]\d{1,2}(?::?\d{2})?|UTC|GMT|PST\b|Z\b|[A-Za-z_]{1,32}(?:/[A-Za-z0-9_+\-]{1,32}){1,3}(?![\w/])|[台臺]北時間|Taipei time";
    let pattern=r"(?i)(?<![\w:])(?:(by\b|before\b|due\b|deadline\b|期限|截止)[ \t]*[：:]?[ \t]*)?(?:(today\b|tomorrow\b|今天|今日|明天)[ \t]*)?(?:(ZONE)[ \t]*)?(?:(上午|早上|中午|下午|晚上)[ \t]*)?(?:(noon)\b|([01]?\d|2[0-3]|十[一二]?|[一二兩两三四五六七八九])(?:[:：]([0-5]\d)(?![\d:])|[ \t]*[點点](?:[ \t]*(半)|[ \t]*([0-5]?\d)[ \t]*分)?|(?=[ \t]*(?:am|pm)\b))(?:[ \t]*(am|pm)\b)?)(?:[ \t]*[(（]?(ZONE)[)）]?)?(?:[ \t]*(之?前|以前))?(?:[ \t]+(today|tomorrow)\b)?".replace("ZONE",z);
    let mut clocks = HashSet::new();
    for m in all(&pattern, &t) {
        let exists = |i| !m.g(i).is_empty();
        let short = !exists(7);
        if exists(3) && exists(11) {
            continue;
        }
        if exists(1) || exists(12) {
            if short && !requested(&t, &m, "cutoff") {
                continue;
            }
        } else if !short || !(exists(4) || exists(10) || exists(5)) || !requested(&t, &m, "clock") {
            continue;
        }
        let z = if exists(3) {
            m.g(3)
        } else if exists(11) {
            m.g(11)
        } else {
            sender
        };
        let zone = if has(r"(?i)^(?:[台臺]北|Taipei time)", z) {
            "Asia/Taipei"
        } else {
            z
        };
        let mut hour = if exists(5) {
            12
        } else {
            quantity(m.g(6)) as i64
        };
        if exists(4) || exists(10) {
            if !(1..=12).contains(&hour) {
                continue;
            }
            let period = if exists(4) { m.g(4) } else { m.g(10) };
            let pm = if period == "中午" {
                hour == 12 || hour < 6
            } else {
                matches!(period, "下午" | "晚上") || period.eq_ignore_ascii_case("pm")
            };
            hour = if period == "晚上" && hour == 12 {
                24
            } else {
                hour % 12 + if pm { 12 } else { 0 }
            };
        }
        if clocks.contains(m.g(0)) {
            continue;
        }
        if clocks.len() >= 32 {
            break;
        }
        clocks.insert(m.g(0));
        let day = if exists(2) { m.g(2) } else { m.g(13) };
        let min = if exists(8) {
            30
        } else {
            m.g(7).parse().or_else(|_| m.g(9).parse()).unwrap_or(0)
        };
        if let Some(ms) = clock_time(sent, zone, day, hour, min, sender) {
            consider(m.g(0), ms, zone, short)
        }
    }
    answer
}
#[derive(Default)]
pub struct Timing(VecDeque<(V, Option<V>)>);
impl Timing {
    pub fn read_time(&mut self, mail: &V, received: i64, tz: &str) -> V {
        let stamp = if yes(&mail["sent_at"]) {
            s(&mail["sent_at"])
        } else {
            s(&mail["created_at"])
        };
        let sent = date(stamp).unwrap_or(received);
        let zone = ["sender_tz", "sender_timezone", "timezone", "tz"]
            .iter()
            .map(|k| s(&mail[*k]))
            .find(|x| !x.is_empty())
            .or_else(|| find(r"[+\-]\d\d:?\d\d$", stamp).map(|m| m.g(0)))
            .unwrap_or("");
        let body = clip(s(&mail["body"]), 8192);
        let key = json!([sent, zone, tz, body]);
        let parsed = if let Some((_, r)) = self.0.iter().find(|(k, _)| k == &key) {
            r.clone()
        } else {
            let d = parse(&body, sent, zone, tz);
            if self.0.len() >= 128 {
                self.0.pop_front();
            }
            self.0.push_back((key, d.clone()));
            d
        };
        let f = &mail["deadline"];
        let mut ms = if f.is_number() || has(r"^-?\d+(?:\.\d+)?$", s(f)) {
            string(f)
                .parse::<f64>()
                .ok()
                .map(|h| (sent as f64 + h * 3_600_000.) as i64)
        } else {
            date(s(f))
        };
        let mut out = json!({});
        if let Some(d) = parsed {
            if let Some(body_ms) = date(s(&d["at"])) {
                if ms.is_none_or(|t| body_ms < t) {
                    ms = Some(body_ms)
                }
            }
            out["body_deadline"] = d
        }
        if let Some(t) = ms.filter(|t| t.unsigned_abs() <= BOUND as u64) {
            out["read_by"] = json!(iso(t))
        }
        out
    }
    pub fn prepare(&mut self, ev: &mut V, now: i64, tz: &str) {
        if ev["source"] != "mesh"
            || ev["line"] != "mail" && ev["item_kind"] != "peer_mail"
            || yes(&ev["wake"])
        {
            return;
        }
        let mut timing = ev["mail_timing"].clone();
        if timing.is_null() {
            timing=self.read_time(&json!({"body":ev["text"],"sent_at":if ev["sent_at"].is_null(){&ev["meta"]["ts"]}else{&ev["sent_at"]},"sender_tz":ev["sender_tz"],"deadline":ev["deadline"]}),now,tz)
        }
        if let Some(refs) = ev.get_mut("onsen_items").and_then(V::as_array_mut) {
            for r in refs.iter_mut().filter(|r| r["kind"] == "mail") {
                if yes(&r["deadline"])
                    && (!yes(&timing["read_by"])
                        || date(s(&r["deadline"]))
                            .zip(date(s(&timing["read_by"])))
                            .is_some_and(|(a, b)| a < b))
                {
                    timing["read_by"] = r["deadline"].clone()
                } else if yes(&timing["read_by"]) {
                    r["deadline"] = timing["read_by"].clone()
                }
            }
        }
        ev["mail_timing"] = timing;
    }
}
#[test]
fn deadlines_are_read_times_not_batch_wakes() {
    let t = date("2026-12-09T03:00:00Z").unwrap();
    let text = "within 1h, 今天 11:15 前先交草稿，20 分鐘內定稿";
    assert_eq!(parse(text, t, "", "").unwrap()["at"], iso(t + 15 * MIN));
    assert!(parse(
        "by 02:30",
        date("2026-03-08T06:00Z").unwrap(),
        "America/New_York",
        ""
    )
    .is_none());
    assert!(parse("「within 1h」\n> within 2h\n我會在 5 分鐘內回覆", t, "", "").is_none());
    let mut ev = json!({"source":"mesh","line":"mail","text":text,"onsen_items":[{"kind":"mail"}]});
    Timing::default().prepare(&mut ev, t, "");
    assert_eq!(ev["onsen_items"][0]["deadline"], iso(t + 15 * MIN));
    assert!(ev.get("deadline").is_none());
}

pub fn stamp(ts: &str, tz: &str) -> String {
    let Some(ms) = date(ts) else {
        return ts.to_owned();
    };
    let local = Zone::read(if tz.is_empty() { "Asia/Taipei" } else { tz })
        .map_or(ms + 8 * 60 * MIN, |z| z.wall(ms));
    iso(local)[5..16].replace('T', " ")
}
