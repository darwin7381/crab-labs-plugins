//! PCRE2 in UTF-8 mode. All subject offsets returned to Rust are byte offsets.
//! Each compiled expression owns its match data and never crosses threads.
use std::ffi::c_void;

type Ptr = *mut c_void;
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
        err: *mut i32,
        at: *mut usize,
        ctx: Ptr,
    ) -> Ptr;
    fn pcre2_code_free_8(code: Ptr);
    fn pcre2_match_data_create_from_pattern_8(code: Ptr, ctx: Ptr) -> Ptr;
    fn pcre2_match_data_free_8(data: Ptr);
    fn pcre2_match_8(
        code: Ptr,
        sub: *const u8,
        len: usize,
        start: usize,
        options: u32,
        data: Ptr,
        ctx: Ptr,
    ) -> i32;
    fn pcre2_get_ovector_pointer_8(data: Ptr) -> *const usize;
}
pub struct Pattern {
    code: Ptr,
    data: Ptr,
}
impl Drop for Pattern {
    fn drop(&mut self) {
        unsafe {
            pcre2_match_data_free_8(self.data);
            pcre2_code_free_8(self.code)
        }
    }
}
impl Pattern {
    pub fn new(pattern: &str, ignore_case: bool) -> Option<Self> {
        let mut err = 0;
        let mut at = 0;
        // PCRE2_UTF | PCRE2_NEVER_BACKSLASH_C prevents splitting UTF-8 characters.
        let opts = 0x80000 | 0x100000 | if ignore_case { 8 } else { 0 };
        unsafe {
            let code = pcre2_compile_8(
                pattern.as_ptr(),
                pattern.len(),
                opts,
                &mut err,
                &mut at,
                std::ptr::null_mut(),
            );
            if code.is_null() {
                return None;
            }
            let data = pcre2_match_data_create_from_pattern_8(code, std::ptr::null_mut());
            if data.is_null() {
                pcre2_code_free_8(code);
                return None;
            }
            Some(Self { code, data })
        }
    }
    pub fn find<'a>(
        &mut self,
        text: &'a str,
        start: usize,
    ) -> Option<(usize, usize, Vec<&'a str>)> {
        if !text.is_char_boundary(start) {
            return None;
        }
        unsafe {
            let size = pcre2_match_8(
                self.code,
                text.as_ptr(),
                text.len(),
                start,
                0,
                self.data,
                std::ptr::null_mut(),
            );
            if size <= 0 {
                return None;
            }
            // A positive return value counts the pairs written into this match data.
            let offsets = std::slice::from_raw_parts(
                pcre2_get_ovector_pointer_8(self.data),
                2 * size as usize,
            );
            let caps = offsets
                .chunks_exact(2)
                .map(|a| text.get(a[0]..a[1]).unwrap_or(""))
                .collect();
            Some((offsets[0], offsets[1], caps))
        }
    }
    pub fn test(&mut self, text: &str) -> bool {
        self.find(text, 0).is_some()
    }
}
pub fn caps<'a>(pattern: &str, text: &'a str) -> Option<Vec<&'a str>> {
    Some(Pattern::new(pattern, false)?.find(text, 0)?.2)
}
pub fn test(pattern: &str, text: &str) -> bool {
    Pattern::new(pattern, false).is_some_and(|mut p| p.test(text))
}
pub fn replace(pattern: &str, text: &str, with: impl Fn(&[&str]) -> String) -> String {
    let mut p = Pattern::new(pattern, false).expect("static expression");
    let mut out = String::new();
    let mut at = 0;
    while let Some((start, end, groups)) = p.find(text, at) {
        if end <= at {
            break;
        }
        out.push_str(&text[at..start]);
        out.push_str(&with(&groups));
        at = end;
    }
    out.push_str(&text[at..]);
    out
}
