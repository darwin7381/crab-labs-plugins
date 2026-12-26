//! Regular expressions from the wire grammars. PCRE2 supplies lookbehind,
//! Unicode scripts and backreferences without process-wide locale changes.
use std::ffi::c_void;
type Ptr = *mut c_void;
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
        code: *mut i32,
        offset: *mut usize,
        ctx: Ptr,
    ) -> Ptr;
    fn pcre2_code_free_8(code: Ptr);
    fn pcre2_match_data_create_from_pattern_8(code: Ptr, ctx: Ptr) -> Ptr;
    fn pcre2_match_8(
        code: Ptr,
        s: *const u8,
        len: usize,
        start: usize,
        flags: u32,
        data: Ptr,
        ctx: Ptr,
    ) -> i32;
    fn pcre2_get_ovector_pointer_8(data: Ptr) -> *const usize;
    fn pcre2_match_data_free_8(data: Ptr);
}
pub struct Hit<'a> {
    pub start: usize,
    pub end: usize,
    groups: Vec<&'a str>,
}
impl<'a> Hit<'a> {
    pub fn g(&self, i: usize) -> &'a str {
        self.groups.get(i).copied().unwrap_or("")
    }
}
struct Compiled {
    code: Ptr,
    data: Ptr,
}
impl Drop for Compiled {
    fn drop(&mut self) {
        unsafe {
            pcre2_match_data_free_8(self.data);
            pcre2_code_free_8(self.code)
        }
    }
}
fn matches<'a>(pat: &str, text: &'a str, first: bool) -> Vec<Hit<'a>> {
    const UTF: u32 = 0x00080000;
    let mut error = 0;
    let mut at = 0;
    let null = std::ptr::null_mut();
    let mut out = vec![];
    // PCRE2 borrows the two slices only for the duration of compile/match.
    // Its capture vector contains two size_t offsets per returned group.
    unsafe {
        let code = pcre2_compile_8(pat.as_ptr(), pat.len(), UTF, &mut error, &mut at, null);
        if code.is_null() {
            return out;
        }
        let re = Compiled {
            code,
            data: pcre2_match_data_create_from_pattern_8(code, null),
        };
        if re.data.is_null() {
            return out;
        }
        let mut pos = 0;
        while pos <= text.len() {
            let n = pcre2_match_8(re.code, text.as_ptr(), text.len(), pos, 0, re.data, null);
            if n <= 0 {
                break;
            }
            let spans =
                std::slice::from_raw_parts(pcre2_get_ovector_pointer_8(re.data), n as usize * 2);
            let groups = spans
                .chunks_exact(2)
                .map(|p| text.get(p[0]..p[1]).unwrap_or(""))
                .collect();
            let (start, end) = (spans[0], spans[1]);
            out.push(Hit { start, end, groups });
            if first {
                break;
            }
            pos = if start == end {
                end + text[end..].chars().next().map(char::len_utf8).unwrap_or(1)
            } else {
                end
            };
        }
    }
    out
}
pub fn all<'a>(pat: &str, text: &'a str) -> Vec<Hit<'a>> {
    matches(pat, text, false)
}
pub fn find<'a>(pat: &str, text: &'a str) -> Option<Hit<'a>> {
    matches(pat, text, true).pop()
}
pub fn has(pat: &str, text: &str) -> bool {
    find(pat, text).is_some()
}
pub fn replace(pat: &str, text: &str, with: &str) -> String {
    let mut result = String::new();
    let mut last = 0;
    for m in all(pat, text) {
        result += &text[last..m.start];
        result += with;
        last = m.end
    }
    result + &text[last..]
}
