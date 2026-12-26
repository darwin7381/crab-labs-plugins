//! The source patterns include lookaround and backreferences. Use the system PCRE2
//! UTF-8 ABI, with a bounded search and no access to files or external programs.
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
        n: usize,
        options: u32,
        error: *mut i32,
        offset: *mut usize,
        ctx: Ptr,
    ) -> Ptr;
    fn pcre2_match_data_create_from_pattern_8(code: Ptr, ctx: Ptr) -> Ptr;
    fn pcre2_match_8(
        code: Ptr,
        p: *const u8,
        n: usize,
        offset: usize,
        opts: u32,
        data: Ptr,
        ctx: Ptr,
    ) -> i32;
    fn pcre2_get_ovector_pointer_8(data: Ptr) -> *const usize;
    fn pcre2_get_ovector_count_8(data: Ptr) -> u32;
    fn pcre2_match_data_free_8(data: Ptr);
    fn pcre2_code_free_8(code: Ptr);
}
struct Pattern(Ptr, Ptr);
impl Drop for Pattern {
    fn drop(&mut self) {
        unsafe {
            pcre2_match_data_free_8(self.1);
            pcre2_code_free_8(self.0)
        }
    }
}
fn compile(p: &str) -> Option<Pattern> {
    let p = format!("(*LIMIT_MATCH=250000)(*LIMIT_DEPTH=500){p}");
    let null = std::ptr::null_mut();
    // SAFETY: explicit byte lengths, UTF-8 input, null default contexts. Both
    // allocations are owned by Pattern until the capture slices have been copied.
    unsafe {
        let code = pcre2_compile_8(p.as_ptr(), p.len(), 0x80000, &mut 0, &mut 0, null);
        if code.is_null() {
            return None;
        }
        let data = pcre2_match_data_create_from_pattern_8(code, null);
        if data.is_null() {
            pcre2_code_free_8(code);
            return None;
        }
        Some(Pattern(code, data))
    }
}
pub fn valid(p: &str) -> bool {
    compile(p).is_some()
}
pub fn captures<'a>(p: &str, t: &'a str) -> impl Iterator<Item = Vec<&'a str>> {
    let pat = compile(p);
    let mut at = 0;
    std::iter::from_fn(move || {
        let Pattern(code, data) = *pat.as_ref()?;
        if at > t.len() {
            return None;
        }
        // SAFETY: data belongs to this pattern and this iterator is its only user.
        let offsets = unsafe {
            if pcre2_match_8(code, t.as_ptr(), t.len(), at, 0, data, std::ptr::null_mut()) < 0 {
                return None;
            }
            std::slice::from_raw_parts(
                pcre2_get_ovector_pointer_8(data),
                pcre2_get_ovector_count_8(data) as usize * 2,
            )
        };
        at = offsets[1];
        if offsets[0] == at {
            at += t.get(at..)?.chars().next().map_or(1, char::len_utf8)
        }
        Some(
            offsets
                .chunks_exact(2)
                .map(|x| t.get(x[0]..x[1]).unwrap_or(""))
                .collect(),
        )
    })
}
pub fn find<'a>(p: &str, t: &'a str) -> Option<Vec<&'a str>> {
    captures(p, t).next()
}
pub fn matches(p: &str, t: &str) -> bool {
    find(p, t).is_some()
}
pub fn replace(p: &str, t: &str, mut f: impl FnMut(usize, &[&str]) -> String) -> String {
    let mut last = 0;
    let mut out = String::new();
    for c in captures(p, t) {
        let i = c[0].as_ptr() as usize - t.as_ptr() as usize;
        out.push_str(&t[last..i]);
        out.push_str(&f(i, &c));
        last = i + c[0].len();
    }
    out.push_str(&t[last..]);
    out
}
