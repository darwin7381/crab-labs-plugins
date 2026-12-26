//! The fleet patterns use lookbehind and backreferences. PCRE2 in UTF mode
//! retains ASCII \w and \d. Only constant, trusted patterns are compiled.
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
        opts: u32,
        err: *mut i32,
        off: *mut usize,
        ctx: Ptr,
    ) -> Ptr;
    fn pcre2_code_free_8(p: Ptr);
    fn pcre2_match_data_create_from_pattern_8(p: Ptr, ctx: Ptr) -> Ptr;
    fn pcre2_match_data_free_8(p: Ptr);
    fn pcre2_match_8(
        p: Ptr,
        str: *const u8,
        len: usize,
        start: usize,
        opts: u32,
        data: Ptr,
        ctx: Ptr,
    ) -> i32;
    fn pcre2_get_ovector_pointer_8(p: Ptr) -> *const usize;
}
pub struct Pattern(Ptr);
impl Drop for Pattern {
    fn drop(&mut self) {
        unsafe { pcre2_code_free_8(self.0) }
    }
}
pub fn re(p: &str) -> Pattern {
    let (mut e, mut i) = (0, 0);
    // SAFETY: explicit lengths, UTF-8 by construction, default contexts.
    let code = unsafe {
        pcre2_compile_8(
            p.as_ptr(),
            p.len(),
            0x00080000,
            &mut e,
            &mut i,
            std::ptr::null_mut(),
        )
    };
    assert!(!code.is_null(), "pattern error {e} at {i} in {p}");
    Pattern(code)
}
#[derive(Clone)]
pub struct Hit<'a> {
    pub start: usize,
    pub end: usize,
    parts: Vec<&'a str>,
}
impl<'a> Hit<'a> {
    pub fn get(&self, n: usize) -> &'a str {
        self.parts.get(n).copied().unwrap_or("")
    }
}
impl Pattern {
    fn at<'a>(&self, x: &'a str, start: usize) -> Option<Hit<'a>> {
        // SAFETY: code lives for the call, match data is private to this
        // invocation. Successful captures have two offsets, absent ones UNSET.
        unsafe {
            let data = pcre2_match_data_create_from_pattern_8(self.0, std::ptr::null_mut());
            if data.is_null() {
                return None;
            }
            let n = pcre2_match_8(
                self.0,
                x.as_ptr(),
                x.len(),
                start,
                0,
                data,
                std::ptr::null_mut(),
            );
            let found = if n > 0 {
                let pairs =
                    std::slice::from_raw_parts(pcre2_get_ovector_pointer_8(data), n as usize * 2);
                Some(Hit {
                    start: pairs[0],
                    end: pairs[1],
                    parts: pairs
                        .chunks_exact(2)
                        .map(|p| x.get(p[0]..p[1]).unwrap_or(""))
                        .collect(),
                })
            } else {
                None
            };
            pcre2_match_data_free_8(data);
            found
        }
    }
    pub fn first<'a>(&self, x: &'a str) -> Option<Hit<'a>> {
        self.at(x, 0)
    }
    pub fn test(&self, x: &str) -> bool {
        self.first(x).is_some()
    }
    pub fn all<'a>(&self, x: &'a str) -> Vec<Hit<'a>> {
        let (mut out, mut at) = (vec![], 0);
        while let Some(m) = self.at(x, at) {
            if m.start == m.end {
                break;
            }
            at = m.end;
            out.push(m)
        }
        out
    }
    pub fn replace(&self, x: &str, y: &str) -> String {
        let mut out = String::new();
        let mut last = 0;
        for m in self.all(x) {
            out.push_str(&x[last..m.start]);
            out.push_str(y);
            last = m.end
        }
        out.push_str(&x[last..]);
        out
    }
}
