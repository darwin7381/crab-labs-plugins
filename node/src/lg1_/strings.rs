use super::*;
pub(super) fn s(v: &V) -> &str {
    v.as_str().unwrap_or_default()
}
pub(super) fn js(v: &V) -> String {
    match v {
        V::String(t) => t.clone(),
        V::Object(_) => "[object Object]".into(),
        V::Array(a) => a.iter().map(strval).collect::<Vec<_>>().join(","),
        V::Number(n) if n.is_f64() => n.as_f64().unwrap().to_string(),
        _ => v.to_string(),
    }
}
pub(super) fn strval(v: &V) -> String {
    if v.is_null() {
        String::new()
    } else {
        js(v)
    }
}
pub(super) fn truth(v: &V) -> bool {
    match v {
        V::Null => false,
        V::Bool(b) => *b,
        V::String(t) => !t.is_empty(),
        V::Number(n) => n.as_f64() != Some(0.),
        _ => true,
    }
}
pub(super) fn list(v: &V) -> &[V] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
pub(super) fn map(v: &V) -> impl Iterator<Item = (&String, &V)> {
    v.as_object().into_iter().flatten()
}
pub(super) fn merge(mut a: V, b: &V) -> V {
    for (k, v) in map(b) {
        a[k] = v.clone()
    }
    a
}
pub(super) fn remove(a: &mut V, k: &str) {
    if let Some(m) = a.as_object_mut() {
        m.remove(k);
    }
}
pub(super) fn units(t: &str) -> usize {
    t.encode_utf16().count()
}
pub(super) fn cut(t: &str, mut n: usize) -> &str {
    for (i, ch) in t.char_indices() {
        if n < ch.len_utf16() {
            return &t[..i];
        }
        n -= ch.len_utf16()
    }
    t
}
pub(super) fn flat(t: &str) -> String {
    t.split_whitespace().collect::<Vec<_>>().join(" ")
}
pub(super) fn clip(t: &str, n: usize) -> String {
    let t = flat(t);
    if units(&t) > n {
        format!("{}…", cut(&t, n.saturating_sub(1)))
    } else {
        t
    }
}
pub(super) fn peer_number(id: &V) -> Option<String> {
    if !id.is_string()
        && !id
            .as_f64()
            .is_some_and(|n| n.fract() == 0. && n.abs() <= 9007199254740991.)
    {
        return None;
    }
    let raw = js(id).trim().to_ascii_lowercase();
    let mut t = raw.as_str();
    for prefix in ["mesh ", "mesh-", "mail-", "#", "btcc_msg_id"] {
        if let Some(tail) = t.strip_prefix(prefix) {
            t = tail;
            if prefix == "btcc_msg_id" {
                t = tail.trim_start_matches(|c: char| c.is_whitespace() || matches!(c, ':' | '='));
                if t == tail {
                    return None;
                }
            }
            break;
        }
    }
    ((1..=18).contains(&t.len()) && !t.starts_with('0') && t.bytes().all(|c| c.is_ascii_digit()))
        .then(|| t.into())
}
pub(super) fn date(t: &str) -> Option<i64> {
    let mut raw = t.trim().to_ascii_uppercase();
    if !raw.is_ascii() {
        return None;
    }
    if raw.len() == 10 {
        raw.push_str("T00:00:00")
    }
    if raw.len() < 16 || raw.as_bytes()[13] != b':' {
        return None;
    }
    if raw.as_bytes().get(16) != Some(&b':') {
        raw.insert_str(16, ":00")
    }
    if raw.len() < 19 {
        return None;
    }
    let num = |a: usize, b: usize| raw[a..b].parse::<u32>().ok();
    if !(1..=12).contains(&num(5, 7)?)
        || !(1..=31).contains(&num(8, 10)?)
        || num(11, 13)? > 23
        || num(14, 16)? > 59
        || num(17, 19)? > 59
    {
        return None;
    }
    let mut zone = &raw[19..];
    if let Some(f) = zone.strip_prefix('.') {
        zone = f.trim_start_matches(|c: char| c.is_ascii_digit());
        if zone.len() == f.len() {
            return None;
        }
    }
    if !matches!(zone, "" | "Z") {
        let z = zone.strip_prefix(['+', '-'])?.replace(':', "");
        if z.len() != 4 || z[..2].parse::<u8>().ok()? > 23 || z[2..].parse::<u8>().ok()? > 59 {
            return None;
        }
        raw.truncate(raw.len() - zone.len() + 1);
        raw.push_str(&format!("{}:{}", &z[..2], &z[2..]));
    }
    crate::render::parse_iso(&raw)
}
