//! ISO timestamps on control items and in the local restart records. Reject
//! invalid clocks and offsets before using the node's civil date converter.
pub(crate) fn parse_iso(text: &str) -> Option<i64> {
    let text = text.trim_matches(crate::cmd2_resume::space);
    if !text.is_ascii() {
        return None;
    }
    let bytes = text.as_bytes();
    let num = |a: usize, b: usize| {
        let s = text.get(a..b)?;
        if !s.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        s.parse::<u32>().ok()
    };
    num(0, 4)?;
    if bytes.len() < 10
        || bytes[4] != b'-'
        || !(1..=12).contains(&num(5, 7)?)
        || bytes[7] != b'-'
        || !(1..=31).contains(&num(8, 10)?)
    {
        return None;
    }
    if bytes.len() == 10 {
        return crate::render::parse_iso(&format!("{text}T00:00:00Z"));
    }
    if !matches!(bytes[10], b'T' | b't' | b' ') {
        return None;
    }
    let hour = num(11, 13)?;
    if hour > 24 || bytes.get(13) != Some(&b':') {
        return None;
    }
    let minute = num(14, 16)?;
    if minute >= 60 {
        return None;
    }
    let mut rest = &text[16..];
    let mut second = 0;
    let mut fraction = "";
    if rest.starts_with(':') {
        second = num(17, 19)?;
        if second >= 60 {
            return None;
        }
        rest = &text[19..];
        if let Some(digits) = rest.strip_prefix('.') {
            let count = digits.bytes().take_while(u8::is_ascii_digit).count();
            if count == 0 {
                return None;
            }
            fraction = &rest[..count + 1];
            rest = &digits[count..];
        }
    }
    if hour == 24 && (minute != 0 || second != 0 || fraction.contains(|c| c != '.' && c != '0')) {
        return None;
    }
    let offset = match rest {
        "" | "Z" | "z" => 0,
        _ => {
            let sign = match rest.as_bytes()[0] {
                b'+' => 1,
                b'-' => -1,
                _ => return None,
            };
            let p = text.len() - rest.len();
            let h = num(p + 1, p + 3)?;
            let m = match rest.len() {
                5 => num(p + 3, p + 5)?,
                6 if rest.as_bytes()[3] == b':' => num(p + 4, p + 6)?,
                _ => return None,
            };
            if h > 23 || m > 59 {
                return None;
            }
            sign * i64::from(h * 60 + m) * 60_000
        }
    };
    let local = format!("{}T{}:{second:02}{fraction}Z", &text[..10], &text[11..16]);
    crate::render::parse_iso(&local).map(|ms| ms - offset)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn offsets_and_malformed_control_times() {
        let valid = parse_iso("2026-12-26T10:00:00Z").unwrap();
        assert_eq!(parse_iso("2026-12-26T18:00+0800"), Some(valid));
        assert_eq!(
            parse_iso("2026-12-26T05:00:00.1234-05:00"),
            Some(valid + 123)
        );
        for bad in [
            "2026",
            "2026-12",
            "2026-12-26T",
            "2026-12-26T10:00:00Zgarbage",
            "2026-12-26T99:00Z",
            "2026-13-26T10:00:00Z",
            "2026-12-26T10:00:00+99999999999999999",
            "2026-12-26T10:00:00+00:80",
        ] {
            assert_eq!(parse_iso(bad), None, "{bad}");
        }
    }
}
