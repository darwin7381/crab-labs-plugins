//! String operations used by the TypeScript screen readers. The JS source
//! distinguishes code points, UTF-16 units, and bytes throughout.
use std::{ffi::c_void, ptr::NonNull};

pub fn cut(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}
pub fn units(s: &str, n: usize) -> String {
    String::from_utf16_lossy(&s.encode_utf16().take(n).collect::<Vec<_>>())
}
pub fn tail_units(s: &str, n: usize) -> String {
    let a: Vec<_> = s.encode_utf16().collect();
    String::from_utf16_lossy(&a[a.len().saturating_sub(n)..])
}
pub fn squash(s: &str) -> String {
    s.split(white)
        .filter(|x| !x.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}
pub fn white(c: char) -> bool {
    c == '\u{feff}' || c != '\u{85}' && c.is_whitespace()
}

// Use the host's digest functions for the two existing file and pane IDs.
#[cfg_attr(not(target_os = "macos"), link(name = "crypto"))]
unsafe extern "C" {
    #[cfg_attr(target_os = "macos", link_name = "CC_SHA1")]
    fn SHA1(s: *const u8, n: DigestLen, out: *mut u8) -> *mut u8;
    #[cfg_attr(target_os = "macos", link_name = "CC_SHA256")]
    fn SHA256(s: *const u8, n: DigestLen, out: *mut u8) -> *mut u8;
}
#[cfg(target_os = "macos")]
type DigestLen = u32;
#[cfg(not(target_os = "macos"))]
type DigestLen = usize;
pub fn hash(s: &str, sha256: bool) -> String {
    let mut bytes = [0u8; 32];
    // SAFETY: the input lives through this call and both outputs fit.
    unsafe {
        (if sha256 { SHA256 } else { SHA1 })(
            s.as_ptr(),
            s.len().try_into().unwrap(),
            bytes.as_mut_ptr(),
        );
    }
    bytes[..if sha256 { 6 } else { 8 }]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

// Keep the source's regular expressions (including lookahead and Unicode
// glyphs). Only literals are compiled, once. Match data is private to a scan.
#[cfg_attr(
    target_os = "linux",
    link(name = "libpcre2-8.so.0", kind = "dylib", modifiers = "+verbatim")
)]
#[cfg_attr(not(target_os = "linux"), link(name = "pcre2-8"))]
unsafe extern "C" {
    fn pcre2_compile_8(
        pattern: *const u8,
        len: usize,
        opts: u32,
        err: *mut i32,
        offset: *mut usize,
        context: *mut c_void,
    ) -> *mut c_void;
    fn pcre2_match_data_create_from_pattern_8(
        code: *const c_void,
        context: *mut c_void,
    ) -> *mut c_void;
    fn pcre2_match_8(
        code: *const c_void,
        s: *const u8,
        len: usize,
        at: usize,
        opts: u32,
        data: *mut c_void,
        context: *mut c_void,
    ) -> i32;
    fn pcre2_get_ovector_pointer_8(data: *mut c_void) -> *const usize;
    fn pcre2_match_data_free_8(data: *mut c_void);
    fn pcre2_code_free_8(code: *mut c_void);
}
pub struct Pattern(NonNull<c_void>);
// SAFETY: The compiled code is immutable. No JIT or shared match context.
unsafe impl Sync for Pattern {}
unsafe impl Send for Pattern {}
impl Drop for Pattern {
    fn drop(&mut self) {
        unsafe { pcre2_code_free_8(self.0.as_ptr()) }
    }
}
pub struct Scan<'a> {
    re: &'a Pattern,
    s: &'a str,
    at: usize,
    data: NonNull<c_void>,
}
impl Drop for Scan<'_> {
    fn drop(&mut self) {
        unsafe { pcre2_match_data_free_8(self.data.as_ptr()) }
    }
}
pub struct Hit<'a> {
    pub start: usize,
    pub end: usize,
    pub groups: Vec<&'a str>,
}
impl<'a> Hit<'a> {
    pub fn get(&self, i: usize) -> &'a str {
        self.groups.get(i).copied().unwrap_or("")
    }
}
impl<'a> Iterator for Scan<'a> {
    type Item = Hit<'a>;
    fn next(&mut self) -> Option<Hit<'a>> {
        let s = self.s;
        if self.at > s.len() {
            return None;
        }
        // SAFETY: subject and compiled pattern are borrowed by this scan.
        // A successful match returns the number of pairs in the ovector,
        // up to the last participating capture. UNSET pairs map to "".
        let pairs = unsafe {
            let n = pcre2_match_8(
                self.re.0.as_ptr(),
                s.as_ptr(),
                s.len(),
                self.at,
                0,
                self.data.as_ptr(),
                std::ptr::null_mut(),
            );
            if n <= 0 {
                return None;
            }
            std::slice::from_raw_parts(
                pcre2_get_ovector_pointer_8(self.data.as_ptr()),
                2 * n as usize,
            )
        };
        let (start, end) = (pairs[0], pairs[1]);
        self.at = if start == end {
            end + s[end..].chars().next().map_or(1, char::len_utf8)
        } else {
            end
        };
        Some(Hit {
            start,
            end,
            groups: pairs
                .chunks_exact(2)
                .map(|p| s.get(p[0]..p[1]).unwrap_or(""))
                .collect(),
        })
    }
}
impl Pattern {
    pub fn new(raw: &'static str) -> Self {
        let (mut err, mut offset) = (0, 0);
        let pattern = format!("(*UTF){raw}");
        // SAFETY: PCRE2 reads len bytes and returns a separately owned code.
        let code = unsafe {
            pcre2_compile_8(
                pattern.as_ptr(),
                pattern.len(),
                0,
                &mut err,
                &mut offset,
                std::ptr::null_mut(),
            )
        };
        Self(
            NonNull::new(code)
                .unwrap_or_else(|| panic!("invalid screen expression {raw} at {offset} ({err})")),
        )
    }
    pub fn scan<'a>(&'a self, s: &'a str) -> Scan<'a> {
        let data = unsafe {
            pcre2_match_data_create_from_pattern_8(self.0.as_ptr(), std::ptr::null_mut())
        };
        Scan {
            re: self,
            s,
            at: 0,
            data: NonNull::new(data).expect("match data"),
        }
    }
    pub fn find<'a>(&'a self, s: &'a str) -> Option<Hit<'a>> {
        self.scan(s).next()
    }
    pub fn test(&self, s: &str) -> bool {
        self.find(s).is_some()
    }
    pub fn replace(&self, s: &str, mut f: impl FnMut(&Hit<'_>) -> String) -> String {
        let mut out = String::new();
        let mut at = 0;
        for m in self.scan(s) {
            out.push_str(&s[at..m.start]);
            out.push_str(&f(&m));
            at = m.end
        }
        out.push_str(&s[at..]);
        out
    }
    pub fn sub(&self, s: &str, r: &str) -> String {
        self.replace(s, |_| r.into())
    }
}
macro_rules! re {
    ($pattern:literal) => {{
        static RE: std::sync::OnceLock<$crate::scr1_::util::Pattern> = std::sync::OnceLock::new();
        RE.get_or_init(|| $crate::scr1_::util::Pattern::new($pattern))
    }};
}

#[cfg(test)]
pub fn temp() -> std::path::PathBuf {
    let p = std::env::temp_dir().join(format!("onwtest-s1-{}", crate::onsen::uuid()));
    std::fs::create_dir_all(&p).unwrap();
    p
}

use serde_json::{json, Value};
pub fn string(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        _ => v.to_string(),
    }
}
pub fn text(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}
pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}
pub fn array(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], |a| a)
}
pub fn number(v: &Value) -> Option<f64> {
    v.as_f64()
        .or_else(|| v.as_str()?.trim().parse().ok())
        .filter(|s| s.is_finite())
}
pub fn num(n: f64) -> Value {
    if n.fract() == 0. && n.abs() < i64::MAX as f64 {
        json!(n as i64)
    } else {
        json!(n)
    }
}
pub fn merge(mut v: Value, w: &Value) -> Value {
    if let Some(m) = w.as_object() {
        for (k, x) in m {
            v[k] = x.clone()
        }
    }
    v
}
pub fn remove(v: &mut Value, k: &str) {
    if let Some(m) = v.as_object_mut() {
        m.remove(k);
    }
}
pub fn safe<T>(f: impl FnOnce() -> T) -> Option<T> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)).ok()
}
