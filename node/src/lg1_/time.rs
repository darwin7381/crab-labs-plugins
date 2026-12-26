use super::*;
const H: i64 = 3600000;
const DAY: i64 = 24 * H;
pub(super) struct Zone(Vec<(i64, i64)>);
impl Zone {
    pub fn new(name: &str) -> Self {
        if name.is_empty() || name == "Asia/Taipei" {
            return Self(vec![(i64::MIN, 8 * H)]);
        }
        if !name
            .split('/')
            .all(|c| !c.is_empty() && c != ".." && c != ".")
        {
            return Self(vec![]);
        }
        // TZif v2+ has a 64-bit section after the compatibility block.
        let bytes = fs::read(Path::new("/usr/share/zoneinfo").join(name)).unwrap_or_default();
        let parse = || -> Option<Vec<_>> {
            if bytes.get(..4)? != b"TZif" {
                return None;
            }
            let n = |i| Some(u32::from_be_bytes(bytes.get(i..i + 4)?.try_into().ok()?) as usize);
            let header = if bytes[4] == 0 {
                0
            } else {
                44 + n(20)? + n(24)? + 8 * n(28)? + 5 * n(32)? + 6 * n(36)? + n(40)?
            };
            let width = if header > 0 { 8 } else { 4 };
            let count = n(header + 32)?;
            let start = header + 44;
            let offset = |k: usize| {
                Some(i32::from_be_bytes(bytes.get(k..k + 4)?.try_into().ok()?) as i64 * 1000)
            };
            let offsets = start + count * (width + 1);
            let mut out = vec![(i64::MIN, offset(offsets)?)];
            for i in 0..count {
                let p = start + i * width;
                let sec = if width == 4 {
                    n(p)? as i32 as i64
                } else {
                    i64::from_be_bytes(bytes.get(p..p + 8)?.try_into().ok()?)
                };
                let idx = *bytes.get(start + count * width + i)? as usize;
                out.push((sec.saturating_mul(1000), offset(offsets + 6 * idx)?))
            }
            Some(out)
        };
        Self(parse().unwrap_or_default())
    }
    fn offset(&self, ms: i64) -> i64 {
        let i = self.0.partition_point(|(at, _)| *at <= ms);
        self.0.get(i.saturating_sub(1)).map_or(0, |x| x.1)
    }
    pub fn stamp(&self, ts: &str) -> String {
        date(ts)
            .map(|ms| iso(ms + self.offset(ms))[5..16].replace('T', " "))
            .unwrap_or_else(|| ts.into())
    }
    pub fn local(&self, raw: &str) -> Option<i64> {
        let t = raw.trim().replacen(' ', "T", 1);
        let utc = date(&t)?;
        if matches_re(r"(?i)(z|[+-]\d{2}:?\d{2})$", &t) {
            Some(utc)
        } else {
            Some(utc - self.offset(utc) + utc.rem_euclid(1000))
        }
    }
}
impl Ledger {
    pub(super) fn since(&self, v: &V) -> Result<Option<i64>, String> {
        let t = s(v).trim();
        if t.is_empty() {
            return Ok(None);
        }
        if let Some(m) = captures(r"(?i)^-?(\d+(?:\.\d+)?)\s*([smhd])$", t) {
            let factor = match m[2].to_ascii_lowercase().as_str() {
                "s" => 1000,
                "m" => 60000,
                "h" => H,
                _ => DAY,
            };
            return Ok(Some(self.now().saturating_sub(
                (m[1].parse::<f64>().unwrap() * factor as f64) as i64,
            )));
        }
        self.zone.local(t).map(Some).ok_or_else(||format!("since 格式不對：{}。用時間（2026-11-13 12:00；不寫時區就當成 {}）或相對時間（-4h、-30m、-2d）。",s(v),self.label))
    }
    pub fn promise_time(&self, words: &str, at: i64, by: &str) -> Option<i64> {
        if !by.is_empty() && by != "未說明" {
            return self.time_in(by, at);
        }
        let joined = Re::new(r"(?<=內|後)\s*[，,]\s*(?=我(?:們)?[會將]|回報|給你)").unwrap();
        let mut t = words.to_owned();
        let mut pos = 0;
        while let Some(m) = joined.captures(&t, pos) {
            let i = m[0].as_ptr() as usize - t.as_ptr() as usize;
            let end = i + m[0].len();
            if matches_re(
                r"\d+(?:\.\d+)?\s*(?:分鐘|小時|天)\s*(?:以內|之後|內|後)$",
                &t[..i],
            ) {
                t.replace_range(i..end, " ");
                pos = i + 1
            } else {
                pos = end
            }
        }
        let t = Re::new(r"\.\s+").unwrap().replace(&t, "\n");
        for c in t.split(['，', ',', '。', '；', ';', '！', '？', '!', '?', '\n']) {
            if !sentences(c).is_empty()
                || matches_re(
                    r"(?:分鐘|小時|天)(?:內|後)\s*(?:再|回|給|交|寄|查)|(?:點|時|:\d\d)(?:半|\d+分)?\s*(?:前|回|給|交|寄)",
                    c,
                )
            {
                if let Some(d) = self.time_in(c, at) {
                    return Some(d);
                }
            }
        }
        None
    }
    fn time_in(&self, t: &str, at: i64) -> Option<i64> {
        if let Some(m) = captures(
            r"(?i)\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)?",
            t,
        ) {
            return self.zone.local(m[0]).filter(|v| *v >= at);
        }
        if let Some(m) = captures(r"(\d+(?:\.\d+)?)\s*(分鐘|小時|天)\s*(?:以內|之後|內|後)", t)
            .or_else(|| {
                captures(
                    r"(?i)\b(?:in|within)\s+(\d+(?:\.\d+)?)\s+(minutes?|hours?|days?)\b",
                    t,
                )
            })
        {
            let unit = match m[2].to_ascii_lowercase().as_str() {
                "小時" | "hour" | "hours" => H,
                "天" | "day" | "days" => DAY,
                _ => 60000,
            };
            return at.checked_add((m[1].parse::<f64>().ok()? * unit as f64) as i64);
        }
        let clock = Re::new(
            r"(?<!\d)(今天|明天|後天|明早|今晚|(?:星期|週)[日一二三四五六])?\s*(凌晨|早上|上午|中午|下午|晚上)?\s*(\d{1,2})\s*(?::(\d{2})|[點時](?:(\d{1,2})分|(半))?)(?!\d)",
        )?;
        let mut pos = 0;
        let m = loop {
            let m = clock.captures(t, pos)?;
            let start = m[0].as_ptr() as usize - t.as_ptr() as usize;
            if !t[..start].trim_end().ends_with('第') {
                break m;
            }
            pos = start + m[0].len()
        };
        let local = at + 8 * H;
        let days = local.div_euclid(DAY);
        let weekday = m[1]
            .strip_prefix("星期")
            .or_else(|| m[1].strip_prefix('週'));
        let day = if let Some(w) = weekday {
            ("日一二三四五六".find(w)? as i64 / 3 - days - 4).rem_euclid(7)
        } else {
            match m[1] {
                "後天" => 2,
                "明天" | "明早" => 1,
                _ => 0,
            }
        };
        let mut h = m[3].parse::<i64>().ok()?;
        if h < 12 && (m[1] == "今晚" || matches!(m[2], "中午" | "下午" | "晚上")) {
            h += 12
        }
        if h == 12 && matches!(m[2], "凌晨" | "上午") {
            h = 0
        }
        let min = if !m[6].is_empty() {
            30
        } else {
            m[4].parse().or_else(|_| m[5].parse()).unwrap_or(0)
        };
        if h > 23 || min > 59 {
            return None;
        }
        let due = (days + day) * DAY + (h - 8) * H + min * 60000;
        if matches!(m[1], "" | "今天")
            && m[2].is_empty()
            && m[0].contains(['點', '時'])
            && (1..=12).contains(&h)
        {
            let first = if h == 12 { due - 12 * H } else { due };
            let next = first + ((at - first + 12 * H - 1) / (12 * H)).max(0) * 12 * H;
            return (m[1] != "今天" || next < (days + 1) * DAY - 8 * H).then_some(next);
        }
        if due >= at {
            Some(due)
        } else if weekday.is_some() {
            Some(due + 7 * DAY)
        } else if m[1].is_empty() {
            Some(due + DAY)
        } else {
            None
        }
    }
}
fn captures<'a>(re: &str, t: &'a str) -> Option<Vec<&'a str>> {
    Re::new(re)?.captures(t, 0)
}
pub(super) fn sim(ms: i64) -> String {
    iso(ms + 8 * H)[..16].replace('T', " ")
}
fn numeric(id: &str) -> Option<String> {
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some(match id {
        "1828173984" => "joey".into(),
        "6736970916" => "joey-test".into(),
        _ => format!("tg-{id}"),
    })
}
pub fn waiter(t: &str) -> Option<String> {
    let name = t.trim().to_ascii_lowercase();
    numeric(&name).or_else(|| {
        let n = name.strip_prefix("member:").unwrap_or(&name);
        matches_re(r"^[a-z0-9][a-z0-9_.-]{0,63}$", n).then(|| n.to_string())
    })
}
pub fn chat_waiter(id: &str, origins: &[V]) -> Option<String> {
    if let Some(m) = captures(r"^member:([a-z0-9][a-z0-9_.-]{0,63})$", id) {
        return Some(m[1].into());
    }
    if let Some(n) = numeric(id) {
        return Some(n);
    }
    let senders = origins
        .iter()
        .filter(|r| r["kind"] == "message")
        .map(|r| r["from"].as_str())
        .collect::<HashSet<_>>();
    if senders.len() == 1 {
        senders.into_iter().next().flatten().map(String::from)
    } else {
        None
    }
}
pub fn sentences(text: &str) -> Vec<String> {
    const LATER: &str = r"(?:明天|明早|明晚|明日|今天內|今日內|後天|稍後|晚點|晚一點|待會|等一下|回頭|下週[一二三四五六日]?|下周[一二三四五六日]?|下禮拜|週[一二三四五六日]|星期[一二三四五六日]|月底|\d+\s*(?:分鐘|小時|天)後)";
    const OWED:&str="(?:給|回你|回妳|回您|回覆|回報|回信|答覆|告訴|通知|交|寄|送|完成|做好|做完|弄好|處理|整理|補|提供|確認|查|修好|上線|推上|發|決定)";
    let when = format!(
        r"(?:{LATER}|今天|今晚|\d{{1,2}}\s*(?::\d{{2}}|點|時)(?:\d{{1,2}}\s*分)?|\d{{1,2}}[/-]\d{{1,2}}|\d+\s*(?:分鐘|小時|天))"
    );
    let forms=Re::new(&format!(r"(?i)(?:我|我們|我们|咱們)(?:這邊|这边)?\s*(?:會|会|將|将)(?![議议員员計计談谈面]|不[會会])|\b(?:I|we)(?:'ll|’ll|\s+will|\s+shall)\b|\bI'm going to\b|{when}\s*(?:之前|以前|前|以內|內)[^。！？；\n]{{0,40}}?{OWED}|{LATER}[^。！？；\n]{{0,30}}?{OWED}|(?:之後|以後|(?<![然最])後|到時)[^。！？；\n]{{0,16}}?(?:回你|回妳|回您|給你|給妳|告訴你|通知你|交給你|寄給你)|\bby (?:tomorrow|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|end of (?:day|week)|eod|\d{{1,2}}(?::\d{{2}})?\s*(?:am|pm)?)\b|\btomorrow\b[^.!?\n]{{0,30}}\b(?:send|give|reply|answer|deliver|finish|fix|check)")).unwrap();
    let clean = Re::new(r"第\s*\d+\s*(?:點|项|項|條|条|題|题|步|件)")
        .unwrap()
        .replace(text, "第N");
    let prefix = Re::new(r"^(?:[\s>*#|•·-]+|\d+[.、)）]\s*)+").unwrap();
    let question = Re::new(r"(?:[？?]|嗎[。.!！]?)\s*$|([會会能要可])不\1").unwrap();
    let neg=Re::new(r"(?i)(?:不用|不必|不需要|不會|不会|無需|无需|別|别|沒有要|不打算|don't|won't|will not|not going to)[^，,。；;！!？?\n]*").unwrap();
    clean
        .split_inclusive(['。', '！', '？', '!', '?', '；', ';', '\n'])
        .map(|x| flat(&prefix.replace(x, "")))
        .filter(|x| units(x) >= 2 && !question.has(x) && forms.has(&neg.replace(x, "")))
        .collect()
}
pub fn from_report(promised: &str, from: &str, peer: &str) -> Option<V> {
    if promised.is_empty()
        || matches_re(
            r"(?i)^(無|无|沒有|没有|無需|不需要|不用|none|nothing|n/a|no|nil|-|—|–)[\s.。!！]*$|^(?:無|无|沒有|没有|無需|不需要|不用|none|nothing|n/a|nil)(?=[\s.,;:!?(\[{<\-—–~…/。，、；：！？（）【】「」『』〔〕《》～])",
            promised.trim(),
        )
    {
        return None;
    }
    let what = cut(&flat(promised), 500).to_string();
    let day = "(?:今天|明天|明早|今晚|後天|週[一二三四五六日]|星期[一二三四五六日])";
    let by_re=Re::new(&format!(r"(?:{day}\s*)?\d{{1,2}}\s*(?::\d{{2}}|點|時)\s*前?|\d+\s*(?:分鐘|小時)\s*(?:內|後|以內)?|{day}(?:前|內)?")).unwrap();
    let mut pos = 0;
    let mut by = "未說明";
    while let Some(m) = by_re.captures(&what, pos) {
        let i = m[0].as_ptr() as usize - what.as_ptr() as usize;
        if !what[..i].trim_end().ends_with('第') || !m[0].contains(['點', '時', ':']) {
            by = m[0].trim();
            break;
        }
        pos = i + m[0].len()
    }
    let who = [peer, from, "未指明"]
        .into_iter()
        .find(|x| !x.is_empty())
        .unwrap()
        .trim();
    Some(json!({"who":who,"what":what,"by":by}))
}
pub(super) fn commitment_args(a: &V) -> Result<V, &'static str> {
    let field = |k: &str, n| cut(&flat(s(&a[k])), n).to_string();
    let (who, what, by) = (field("who", 80), field("what", 500), field("by", 120));
    if who.is_empty() || what.is_empty() {
        return Err("who and what are required (to whom, and what was promised); by = deadline, or leave empty");
    }
    let who = waiter(&who).ok_or("who must identify the Onsen member waiting for the answer")?;
    Ok(json!({"who":who,"what":what,"by":if by.is_empty(){"未說明"}else{&by}}))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn times_and_forms() {
        let lab = Lab::new();
        let l = lab.open();
        let t = date("2026-12-26T05:00Z").unwrap();
        assert_eq!(waiter("6736970916").as_deref(), Some("joey-test"));
        assert_eq!(
            chat_waiter(
                "-100",
                &[
                    json!({"kind":"message","from":"eve"}),
                    json!({"kind":"message","from":"cain"})
                ]
            ),
            None
        );
        assert_eq!(l.promise_time("我會4點前給你", t, ""), Some(t + 3 * H));
        assert_eq!(l.promise_time("我會4點前給你", t, "未定"), None);
        assert_eq!(
            l.promise_time("10 分鐘後，我會回報", t, ""),
            Some(t + 600000)
        );
        assert_eq!(
            l.promise_time("I will check in 1.5 hours", t, ""),
            Some(t + 5400000)
        );
        assert_eq!(l.promise_time("我會今天12點前給你", t, ""), None);
        assert_eq!(
            l.promise_time("我會週日凌晨12點半回報", t, ""),
            Some(t + 11 * H + 1800000)
        );
        assert_eq!(
            sentences("第 1 點，已完成。明天給你結果。"),
            ["明天給你結果。"]
        );
        assert!(sentences("明天不用給。你會不會明天給？我開會。").is_empty());
        assert!(from_report("無（只說了稍後回報）", "", "").is_none());
        assert_eq!(
            from_report("明天 4 點前給你", "eve", "kai").unwrap()["by"],
            "明天 4 點前"
        );
        assert_eq!(
            Zone::new("America/New_York").stamp("2026-12-26T05:00Z"),
            "12-26 00:00"
        );
    }
}
