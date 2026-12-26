//! Formats shared by the command answers, ledger and screen.
use serde_json::Value;
use std::{
    fs,
    path::{Component, Path},
};

pub fn trim(s: &str) -> &str {
    s.trim_matches(space)
}

pub fn space(c: char) -> bool {
    c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace())
}

pub fn collapsed(s: &str) -> String {
    let mut out = String::new();
    let mut spaced = false;
    for c in s.chars() {
        if space(c) {
            if !spaced {
                out.push(' ');
            }
            spaced = true;
        } else {
            out.push(c);
            spaced = false;
        }
    }
    out
}

pub fn one_line(s: &str) -> String {
    collapsed(trim(s))
}

pub fn units(s: &str) -> usize {
    s.encode_utf16().count()
}

// JS string budgets count UTF-16 units. Always keep the returned str on a scalar boundary.
pub fn head(s: &str, max: usize) -> &str {
    if s.len() <= max {
        return s;
    }
    let mut left = max;
    for (i, c) in s.char_indices() {
        if c.len_utf16() > left {
            return &s[..i];
        }
        left -= c.len_utf16();
    }
    s
}

pub fn truth(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

pub fn string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => number(n.as_f64().unwrap_or(f64::NAN)),
        Value::Array(a) => a.iter().map(|x| or(x, "")).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
        _ => v.to_string(),
    }
}

pub fn or(v: &Value, fallback: &str) -> String {
    if v.is_null() {
        fallback.into()
    } else {
        string(v)
    }
}

pub fn rows(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}

pub fn number(n: f64) -> String {
    if n == 0.0 {
        return "0".into();
    }
    if n.is_infinite() {
        return if n > 0.0 { "Infinity".into() } else { "-Infinity".into() };
    }
    if n.abs() >= 1e21 {
        return format!("{n:e}").replace('e', "e+");
    }
    if n.abs() < 1e-6 {
        return format!("{n:e}");
    }
    n.to_string()
}

pub fn round(n: f64) -> String {
    number(rounded(n))
}

pub fn rounded(n: f64) -> f64 {
    if n - n.floor() < 0.5 {
        n.floor()
    } else {
        n.ceil()
    }
}

// Whole JS numbers in lane state are written as integers. This also lets
// readers use as_i64 for millisecond deadlines without dropping fractions.
pub fn json_number(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0 {
        Value::from(n as i64)
    } else {
        Value::from(n)
    }
}

pub fn numeric(s: &str) -> f64 {
    let s = trim(s);
    if s.is_empty() {
        return 0.0;
    }
    for (prefix, base) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if s.get(..2).is_some_and(|x| x.eq_ignore_ascii_case(prefix)) && s.len() > 2 {
            return s[2..]
                .chars()
                .try_fold(0.0, |a, c| c.to_digit(base).map(|n| a * f64::from(base) + f64::from(n)))
                .unwrap_or(f64::NAN);
        }
    }
    s.parse().unwrap_or(f64::NAN)
}

pub fn num(v: &Value) -> f64 {
    match v {
        Value::Null | Value::Bool(false) => 0.0,
        Value::Bool(true) => 1.0,
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        _ => numeric(&string(v)),
    }
}

pub fn finite(v: &Value, default: f64) -> f64 {
    let n = num(v);
    if !v.is_null() && n.is_finite() {
        n
    } else {
        default
    }
}

pub fn parse_time(s: &str) -> Option<i64> {
    let s = trim(s);
    let mut ts = s.to_owned();
    if s.len() == 10 {
        ts.push_str("T00:00:00Z");
    } else if s.len() >= 16 && s.as_bytes().get(16) != Some(&b':') && s.is_char_boundary(16) {
        ts.insert_str(16, ":00");
    }
    if !ts.is_ascii() || ts.len() < 19 || &ts[13..14] != ":" || &ts[16..17] != ":" {
        return None;
    }
    let part = |start| ts[start..start + 2].parse::<u8>().ok();
    if !(1..=12).contains(&part(5)?) || !(1..=31).contains(&part(8)?) || part(11)? > 24 || part(14)? > 59 || part(17)? > 59 {
        return None;
    }
    if ts.len() >= 24 && matches!(ts.as_bytes()[ts.len() - 5], b'+' | b'-') {
        ts.insert(ts.len() - 2, ':');
    }
    crate::render::parse_iso(&ts)
}

// Read the machine's TZif transitions once per member. Changing the process TZ
// while rendering a row would also change every other member's local clock.
pub struct Zone {
    initial: i32,
    transitions: Vec<(i64, i32)>,
}

impl Zone {
    pub fn new(name: &str) -> Self {
        let name = if name.is_empty() { "Asia/Taipei" } else { name };
        if Path::new(name).components().all(|c| matches!(c, Component::Normal(_))) {
            if let Some(table) = fs::read(Path::new("/usr/share/zoneinfo").join(name))
                .ok()
                .and_then(|raw| Self::tzif(&raw))
            {
                return table;
            }
        }
        Self {
            initial: if name == "Asia/Taipei" { 8 * 3600 } else { 0 },
            transitions: vec![],
        }
    }

    fn tzif(raw: &[u8]) -> Option<Self> {
        let int = |i| Some(i32::from_be_bytes(raw.get(i..i + 4)?.try_into().ok()?));
        let count = |i| usize::try_from(int(i)?).ok();
        if raw.get(..4)? != b"TZif" {
            return None;
        }
        // Version 2 and later store a second block with signed 64-bit times.
        let (p, width) = if raw[4] == 0 {
            (0, 4)
        } else {
            (
                44 + count(20)? + count(24)? + count(28)? * 8 + count(32)? * 5 + count(36)? * 6 + count(40)?,
                8,
            )
        };
        let n = count(p + 32)?;
        let times = p + 44;
        let types = times + n * width;
        let offsets = types + n;
        let initial = int(offsets)?;
        let mut transitions = Vec::new();
        for i in 0..n {
            let pos = times + i * width;
            let time = if width == 4 {
                i64::from(int(pos)?)
            } else {
                i64::from_be_bytes(raw.get(pos..pos + 8)?.try_into().ok()?)
            };
            transitions.push((time, int(offsets + usize::from(raw[types + i]) * 6)?));
        }
        Some(Self { initial, transitions })
    }

    pub fn local(&self, ms: i64) -> String {
        let at = self.transitions.partition_point(|(t, _)| *t <= ms.div_euclid(1000));
        let seconds = if at == 0 { self.initial } else { self.transitions[at - 1].1 };
        let iso = crate::onsen::iso(ms.saturating_add(i64::from(seconds) * 1000));
        iso.split('.')
            .next()
            .unwrap_or(&iso)
            .trim_end_matches('Z')
            .rsplit_once(':')
            .map(|(hm, _)| hm.replace('T', " "))
            .unwrap_or(iso)
    }

    pub fn stamp(&self, s: &str) -> String {
        let Some(ms) = parse_time(s) else { return s.into() };
        self.local(ms)
            .split_once('-')
            .map(|(_, stamp)| stamp.to_owned())
            .unwrap_or_else(|| s.into())
    }
}

pub fn safe_file(s: &str) -> String {
    s.encode_utf16()
        .map(|u| match char::from_u32(u as u32) {
            Some(c) if c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.') => c,
            _ => '_',
        })
        .collect()
}
