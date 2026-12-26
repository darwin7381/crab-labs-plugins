//! Unicode matches with byte offsets into the original UTF-8 input. The
//! routing rules include JS lookahead and Unicode property escapes. Use
//! the host's PCRE2 library, with the match and recursion limits enabled.
use std::ffi::c_void;
#[cfg_attr(
    target_os = "linux",
    link(name = "libpcre2-8.so.0", kind = "dylib", modifiers = "+verbatim")
)]
#[cfg_attr(not(target_os = "linux"), link(name = "pcre2-8"))]
unsafe extern "C" {
    fn pcre2_compile_8(
        p: *const u8,
        len: usize,
        options: u32,
        error: *mut i32,
        offset: *mut usize,
        ctx: *mut c_void,
    ) -> *mut c_void;
    fn pcre2_match_data_create_from_pattern_8(re: *mut c_void, ctx: *mut c_void) -> *mut c_void;
    fn pcre2_match_8(
        re: *mut c_void,
        p: *const u8,
        len: usize,
        at: usize,
        options: u32,
        data: *mut c_void,
        ctx: *mut c_void,
    ) -> i32;
    fn pcre2_get_ovector_pointer_8(data: *mut c_void) -> *const usize;
    fn pcre2_match_data_free_8(data: *mut c_void);
    fn pcre2_code_free_8(re: *mut c_void);
}
struct Pattern(*mut c_void, *mut c_void);
impl Drop for Pattern {
    fn drop(&mut self) {
        unsafe {
            pcre2_match_data_free_8(self.1);
            pcre2_code_free_8(self.0)
        }
    }
}
pub(super) fn matches(pattern: &str, text: &str) -> bool {
    !scan(pattern, text, true).is_empty()
}
pub(super) fn find_all(pattern: &str, text: &str) -> Vec<(usize, usize)> {
    scan(pattern, text, false)
}
fn scan(pattern: &str, text: &str, first: bool) -> Vec<(usize, usize)> {
    const UTF: u32 = 0x80000;
    let null = std::ptr::null_mut();
    // SAFETY: PCRE2 receives explicit lengths, the code and its match data
    // remain live throughout, and only group zero of successful matches is read.
    unsafe {
        let re = pcre2_compile_8(pattern.as_ptr(), pattern.len(), UTF, &mut 0, &mut 0, null);
        if re.is_null() {
            return vec![];
        }
        let p = Pattern(re, pcre2_match_data_create_from_pattern_8(re, null));
        if p.1.is_null() {
            return vec![];
        }
        let mut out = Vec::new();
        let mut at = 0;
        while at <= text.len()
            && pcre2_match_8(p.0, text.as_ptr(), text.len(), at, 0x40000000, p.1, null) >= 0
        {
            let vec = pcre2_get_ovector_pointer_8(p.1);
            let (a, b) = (*vec, *vec.add(1));
            if text.get(a..b).is_none() {
                break;
            }
            out.push((a, b));
            if first || b <= at {
                break;
            }
            at = b;
        }
        out
    }
}
