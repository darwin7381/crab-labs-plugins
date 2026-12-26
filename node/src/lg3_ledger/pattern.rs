//! The mail expressions require lookbehind and backreferences. PCRE2 runs
//! these fixed expressions in UTF-8 mode with ASCII word boundaries.
use std::{
    ffi::c_void,
    ptr::{null_mut, NonNull},
};
#[cfg_attr(
    target_os = "linux",
    link(name = "libpcre2-8.so.0", kind = "dylib", modifiers = "+verbatim")
)]
#[cfg_attr(not(target_os = "linux"), link(name = "pcre2-8"))]
unsafe extern "C" {
    fn pcre2_compile_8(
        p: *const u8,
        n: usize,
        opts: u32,
        err: *mut i32,
        at: *mut usize,
        ctx: *mut c_void,
    ) -> *mut c_void;
    fn pcre2_code_free_8(code: *mut c_void);
    fn pcre2_match_data_create_from_pattern_8(code: *mut c_void, ctx: *mut c_void) -> *mut c_void;
    fn pcre2_match_data_free_8(data: *mut c_void);
    fn pcre2_match_8(
        code: *mut c_void,
        p: *const u8,
        n: usize,
        offset: usize,
        opts: u32,
        data: *mut c_void,
        ctx: *mut c_void,
    ) -> i32;
    fn pcre2_get_ovector_pointer_8(data: *mut c_void) -> *const usize;
}
struct Regex(NonNull<c_void>);
struct Data(NonNull<c_void>);
impl Drop for Regex {
    fn drop(&mut self) {
        unsafe { pcre2_code_free_8(self.0.as_ptr()) }
    }
}
impl Drop for Data {
    fn drop(&mut self) {
        unsafe { pcre2_match_data_free_8(self.0.as_ptr()) }
    }
}
#[derive(Debug)]
pub struct Hit<'a> {
    pub start: usize,
    pub end: usize,
    groups: Vec<&'a str>,
}
impl<'a> Hit<'a> {
    pub fn g(&self, n: usize) -> &'a str {
        self.groups.get(n).copied().unwrap_or("")
    }
}
pub fn scan<'a>(pat: &str, t: &'a str) -> Vec<Hit<'a>> {
    const UTF: u32 = 0x00080000;
    let (mut err, mut at) = (0, 0);
    // SAFETY: both strings are borrowed until all matches finish. The vector
    // from this match data holds two size_t offsets for each returned capture.
    unsafe {
        let re = Regex(
            NonNull::new(pcre2_compile_8(
                pat.as_ptr(),
                pat.len(),
                UTF,
                &mut err,
                &mut at,
                null_mut(),
            ))
            .unwrap_or_else(|| panic!("invalid constant regex at {at} ({err})")),
        );
        let data = Data(
            NonNull::new(pcre2_match_data_create_from_pattern_8(
                re.0.as_ptr(),
                null_mut(),
            ))
            .expect("match data"),
        );
        let mut start = 0;
        let mut hits = vec![];
        while start <= t.len() {
            let n = pcre2_match_8(
                re.0.as_ptr(),
                t.as_ptr(),
                t.len(),
                start,
                0,
                data.0.as_ptr(),
                null_mut(),
            );
            if n <= 0 {
                break;
            }
            let ranges = std::slice::from_raw_parts(
                pcre2_get_ovector_pointer_8(data.0.as_ptr()),
                2 * n as usize,
            );
            let groups = ranges
                .chunks_exact(2)
                .map(|r| t.get(r[0]..r[1]).unwrap_or(""))
                .collect();
            hits.push(Hit {
                start: ranges[0],
                end: ranges[1],
                groups,
            });
            start = ranges[1];
            if ranges[0] == start {
                start += t[start..].chars().next().map_or(1, char::len_utf8)
            }
        }
        hits
    }
}
pub fn has(p: &str, t: &str) -> bool {
    !scan(p, t).is_empty()
}
pub fn replace(p: &str, t: &str, f: impl Fn(&Hit<'_>) -> String) -> String {
    let mut out = String::new();
    let mut from = 0;
    for h in scan(p, t) {
        out.push_str(&t[from..h.start]);
        out.push_str(&f(&h));
        from = h.end
    }
    out.push_str(&t[from..]);
    out
}
