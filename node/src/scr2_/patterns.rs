//! Match the original expressions, including lookaround and non-capturing groups.
//! No patterns come from a transcript or from the network.
use std::{ffi::c_void, ptr::null_mut};
#[cfg_attr(
    target_os = "linux",
    link(name = "libpcre2-8.so.0", kind = "dylib", modifiers = "+verbatim")
)]
#[cfg_attr(not(target_os = "linux"), link(name = "pcre2-8"))]
unsafe extern "C" {
    fn pcre2_compile_8(
        p: *const u8,
        n: usize,
        opt: u32,
        e: *mut i32,
        at: *mut usize,
        ctx: *mut c_void,
    ) -> *mut c_void;
    fn pcre2_match_data_create_from_pattern_8(p: *mut c_void, ctx: *mut c_void) -> *mut c_void;
    fn pcre2_match_8(
        p: *mut c_void,
        s: *const u8,
        n: usize,
        offset: usize,
        opt: u32,
        data: *mut c_void,
        ctx: *mut c_void,
    ) -> i32;
    fn pcre2_get_ovector_pointer_8(data: *mut c_void) -> *const usize;
    fn pcre2_match_data_free_8(data: *mut c_void);
    fn pcre2_code_free_8(p: *mut c_void);
}
#[cfg_attr(not(target_vendor = "apple"), link(name = "crypto"))]
unsafe extern "C" {
    #[cfg_attr(target_vendor = "apple", link_name = "CC_SHA256")]
    fn SHA256(s: *const u8, n: usize, out: *mut u8) -> *mut u8;
    #[cfg_attr(target_vendor = "apple", link_name = "CC_SHA1")]
    fn SHA1(s: *const u8, n: usize, out: *mut u8) -> *mut u8;
}
pub fn digest(text: &str, sha1: bool) -> String {
    let mut out = [0; 32];
    // Both one-shot APIs consume exactly len bytes and write 20 or 32 bytes.
    unsafe {
        if sha1 {
            SHA1(text.as_ptr(), text.len(), out.as_mut_ptr());
        } else {
            SHA256(text.as_ptr(), text.len(), out.as_mut_ptr());
        }
    }
    out[..if sha1 { 20 } else { 32 }]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
pub struct Matches<'a> {
    text: &'a str,
    offset: usize,
    code: *mut c_void,
    data: *mut c_void,
}
pub fn find<'a>(pattern: &'static str, text: &'a str) -> Matches<'a> {
    // PCRE2_UTF. Compile copies the pattern. The match-data allocation uses
    // the pattern's capture count and both allocations are owned by Matches.
    unsafe {
        let (mut err, mut at) = (0, 0);
        let code = pcre2_compile_8(
            pattern.as_ptr(),
            pattern.len(),
            0x80000,
            &mut err,
            &mut at,
            null_mut(),
        );
        assert!(
            !code.is_null(),
            "invalid expression {pattern} at {at} ({err})"
        );
        let data = pcre2_match_data_create_from_pattern_8(code, null_mut());
        assert!(!data.is_null());
        Matches {
            text,
            offset: 0,
            code,
            data,
        }
    }
}
impl<'a> Iterator for Matches<'a> {
    type Item = (usize, usize, Vec<&'a str>);
    fn next(&mut self) -> Option<Self::Item> {
        let t = self.text;
        if self.offset > t.len() {
            return None;
        }
        // t is a live UTF-8 slice. PCRE2 returns one offset pair per matched
        // group, with SIZE_MAX for unmatched groups. No pointers escape this call.
        unsafe {
            let n = pcre2_match_8(
                self.code,
                t.as_ptr(),
                t.len(),
                self.offset,
                0,
                self.data,
                null_mut(),
            );
            if n <= 0 {
                return None;
            }
            let v =
                std::slice::from_raw_parts(pcre2_get_ovector_pointer_8(self.data), n as usize * 2);
            self.offset = v[1]
                + if v[1] == v[0] {
                    t[v[1]..].chars().next().map(char::len_utf8).unwrap_or(1)
                } else {
                    0
                };
            Some((
                v[0],
                v[1],
                v.chunks_exact(2)
                    .map(|p| t.get(p[0]..p[1]).unwrap_or(""))
                    .collect(),
            ))
        }
    }
}
impl Drop for Matches<'_> {
    fn drop(&mut self) {
        unsafe {
            pcre2_match_data_free_8(self.data);
            pcre2_code_free_8(self.code)
        }
    }
}
pub fn test(p: &'static str, t: &str) -> bool {
    find(p, t).next().is_some()
}
pub fn cap<'a>(p: &'static str, t: &'a str) -> Option<Vec<&'a str>> {
    find(p, t).next().map(|x| x.2)
}
pub fn replace(p: &'static str, t: &str, mut f: impl FnMut(&[&str]) -> String) -> String {
    let mut out = String::new();
    let mut pos = 0;
    for (a, b, m) in find(p, t) {
        out.push_str(&t[pos..a]);
        out.push_str(&f(&m));
        pos = b
    }
    out.push_str(&t[pos..]);
    out
}
fn tokenish(run: &str) -> bool {
    if run.trim_matches('/').contains('/') && run.matches('/').count() >= 2 {
        return false;
    }
    let mut counts = [0usize; 128];
    for b in run.bytes() {
        counts[b as usize] += 1
    }
    let entropy = counts
        .into_iter()
        .filter(|n| *n > 0)
        .map(|n| {
            let p = n as f64 / run.len() as f64;
            -p * p.log2()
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
    [
        run.bytes().any(|b| b.is_ascii_lowercase()),
        run.bytes().any(|b| b.is_ascii_uppercase()),
        run.bytes().any(|b| b.is_ascii_digit()),
    ]
    .into_iter()
    .filter(|v| *v)
    .count()
        >= 2
        && entropy >= 4.3
}
pub fn redact(text: &str) -> String {
    let mut t = text.to_owned();
    for p in [
        r"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{8,}",
        r"\bapikey_[A-Za-z0-9_-]{6,}",
        r"\bsk-[A-Za-z0-9_-]{10,}",
        r"\b(?:ghp|gho|ghs|ghu|github_pat|xox[abpr]|glpat|AKIA)[A-Za-z0-9_-]{10,}",
        r"\b\d{8,10}:[A-Za-z0-9_-]{30,}\b",
    ] {
        t = replace(p, &t, |_| "(hidden)".into())
    }
    t = replace(
        r#"(?i)\b(token|secret|password|passwd|api[_-]?key)(\s*[=:]\s*)['"]?[^\s'"]{8,}"#,
        &t,
        |m| format!("{}{}(hidden)", m[1], m[2]),
    );
    t = replace(r"[A-Za-z0-9_\-+/=]{32,}", &t, |m| {
        if tokenish(m[0]) {
            "(hidden)".into()
        } else {
            m[0].into()
        }
    });
    replace(
        r"\b([A-Za-z0-9._%+-]{1,64})@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b",
        &t,
        |m| format!("{}***@{}", &m[1][..m[1].len().min(2)], m[2]),
    )
}
