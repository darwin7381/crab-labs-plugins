//! The sheet uses lookarounds and backreferences. Use the host's PCRE2
//! with UTF-8 subjects and byte offsets. No locale or process-wide settings.
use std::{ffi::c_void, ptr};
#[cfg_attr(
    target_os = "linux",
    link(name = "libpcre2-8.so.0", kind = "dylib", modifiers = "+verbatim")
)]
#[cfg_attr(not(target_os = "linux"), link(name = "pcre2-8"))]
extern "C" {
    fn pcre2_compile_8(
        pattern: *const u8,
        len: usize,
        flags: u32,
        err: *mut i32,
        offset: *mut usize,
        ctx: *mut c_void,
    ) -> *mut c_void;
    fn pcre2_match_data_create_from_pattern_8(code: *const c_void, ctx: *mut c_void)
        -> *mut c_void;
    fn pcre2_match_8(
        code: *const c_void,
        subject: *const u8,
        len: usize,
        start: usize,
        flags: u32,
        data: *mut c_void,
        ctx: *mut c_void,
    ) -> i32;
    fn pcre2_get_ovector_pointer_8(data: *mut c_void) -> *mut usize;
    fn pcre2_get_ovector_count_8(data: *mut c_void) -> u32;
    fn pcre2_match_data_free_8(data: *mut c_void);
    fn pcre2_code_free_8(code: *mut c_void);
}
#[cfg_attr(target_os = "linux", link(name = "crypto"))]
#[cfg_attr(target_os = "macos", link(name = "System"))]
extern "C" {
    #[cfg_attr(target_os = "macos", link_name = "CC_SHA256")]
    fn SHA256(input: *const u8, n: usize, out: *mut u8) -> *mut u8;
}
pub(super) fn sha(t: &str) -> String {
    let mut d = [0u8; 32];
    // SHA256 writes exactly 32 bytes to the caller-provided buffer.
    unsafe {
        SHA256(t.as_ptr(), t.len(), d.as_mut_ptr());
    }
    d.iter().map(|b| format!("{b:02x}")).collect()
}
pub(super) struct Re(*mut c_void);
impl Drop for Re {
    fn drop(&mut self) {
        unsafe { pcre2_code_free_8(self.0) }
    }
}
impl Re {
    pub fn new(pattern: &str) -> Option<Self> {
        let mut err = 0;
        let mut off = 0;
        // PCRE2_UTF. All inputs are Rust str and have a supplied length.
        let p = unsafe {
            pcre2_compile_8(
                pattern.as_ptr(),
                pattern.len(),
                0x00080000,
                &mut err,
                &mut off,
                ptr::null_mut(),
            )
        };
        if p.is_null() {
            None
        } else {
            Some(Self(p))
        }
    }
    pub fn captures<'a>(&self, t: &'a str, from: usize) -> Option<Vec<&'a str>> {
        if !t.is_char_boundary(from) {
            return None;
        }
        // Match data and its ovector are private to this call. Check all
        // offsets with str::get, including unset optional capture groups.
        unsafe {
            let d = pcre2_match_data_create_from_pattern_8(self.0, ptr::null_mut());
            if d.is_null() {
                return None;
            }
            let n = pcre2_match_8(self.0, t.as_ptr(), t.len(), from, 0, d, ptr::null_mut());
            let result = (n > 0).then(|| {
                let pairs = std::slice::from_raw_parts(
                    pcre2_get_ovector_pointer_8(d),
                    2 * pcre2_get_ovector_count_8(d) as usize,
                );
                pairs
                    .chunks_exact(2)
                    .map(|a| t.get(a[0]..a[1]).unwrap_or(""))
                    .collect()
            });
            pcre2_match_data_free_8(d);
            result
        }
    }
    pub fn has(&self, t: &str) -> bool {
        self.captures(t, 0).is_some()
    }
    pub fn replace(&self, t: &str, with: &str) -> String {
        let mut out = String::new();
        let mut at = 0;
        while let Some(m) = self.captures(t, at) {
            if m[0].is_empty() {
                break;
            }
            let i = m[0].as_ptr() as usize - t.as_ptr() as usize;
            out.push_str(&t[at..i]);
            out.push_str(with);
            at = i + m[0].len()
        }
        out.push_str(&t[at..]);
        out
    }
}
pub(super) fn matches_re(pattern: &str, t: &str) -> bool {
    Re::new(pattern).is_some_and(|re| re.has(t))
}
