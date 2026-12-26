//! Use the host ICU Unicode tables for topic names and NFKC slugs. The
//! versioned symbols on Linux and unversioned symbols on macOS have the same
//! ICU C ABI. The handle stays loaded for as long as its functions are used.
use std::ffi::{c_void, CString};
type Get = unsafe extern "C" fn(*mut i32) -> *const c_void;
type Normalize =
    unsafe extern "C" fn(*const c_void, *const u16, i32, *mut u16, i32, *mut i32) -> i32;
type Binary = unsafe extern "C" fn(i32, i32) -> i8;
type Category = unsafe extern "C" fn(i32) -> i8;
struct Unicode {
    get: Get,
    norm: Normalize,
    has: Binary,
    category: Category,
}
impl Unicode {
    fn load() -> Option<Self> {
        let versions =
            std::iter::once((String::from("/usr/lib/libicucore.A.dylib"), String::new())).chain(
                (60..=99)
                    .rev()
                    .map(|v| (format!("libicuuc.so.{v}"), format!("_{v}"))),
            );
        for (file, suffix) in versions {
            let name = CString::new(file).ok()?;
            // SAFETY: each symbol is cast only to its ICU declaration. Never
            // unload a successfully resolved library while the OnceLock exists.
            unsafe {
                let h = libc::dlopen(name.as_ptr(), libc::RTLD_LAZY | libc::RTLD_LOCAL);
                if h.is_null() {
                    continue;
                }
                let symbol = |n: &str| {
                    libc::dlsym(h, CString::new(format!("{n}{suffix}")).unwrap().as_ptr())
                };
                let [get, norm, has, category] = [
                    "unorm2_getNFKCInstance",
                    "unorm2_normalize",
                    "u_hasBinaryProperty",
                    "u_charType",
                ]
                .map(symbol);
                if [get, norm, has, category].iter().any(|p| p.is_null()) {
                    libc::dlclose(h);
                    continue;
                }
                return Some(Self {
                    get: std::mem::transmute::<*mut c_void, Get>(get),
                    norm: std::mem::transmute::<*mut c_void, Normalize>(norm),
                    has: std::mem::transmute::<*mut c_void, Binary>(has),
                    category: std::mem::transmute::<*mut c_void, Category>(category),
                });
            }
        }
        None
    }
    fn nfkc(&self, t: &str) -> Option<String> {
        let src: Vec<_> = t.encode_utf16().collect();
        let len = src.len().try_into().ok()?;
        // SAFETY: use the immutable NFKC instance. Preflight to size the
        // independent destination in UChar units and check both error codes.
        unsafe {
            let mut err = 0;
            let instance = (self.get)(&mut err);
            if err > 0 || instance.is_null() {
                return None;
            }
            let n = (self.norm)(
                instance,
                src.as_ptr(),
                len,
                std::ptr::null_mut(),
                0,
                &mut err,
            );
            if n < 0 || err > 0 && err != 15 {
                return None;
            }
            let mut out = vec![0u16; n as usize];
            err = 0;
            if (self.norm)(instance, src.as_ptr(), len, out.as_mut_ptr(), n, &mut err) != n
                || err > 0
            {
                return None;
            }
            String::from_utf16(&out).ok()
        }
    }
}
fn icu() -> Option<&'static Unicode> {
    static ICU: std::sync::OnceLock<Option<Unicode>> = std::sync::OnceLock::new();
    ICU.get_or_init(Unicode::load).as_ref()
}
pub fn strip_emoji(s: &str) -> String {
    s.chars().filter(|c|{
        let cp=*c as i32;
        !matches!(cp,0x1f1e6..=0x1f1ff|0x1f3fb..=0x1f3ff|0xfe0e|0xfe0f|0x200d|0x20e3|0xe0020..=0xe007f)
        // SAFETY: Unicode scalar, UCHAR_EXTENDED_PICTOGRAPHIC = 64.
        &&!icu().map_or_else(||matches!(cp,0x1f300..=0x1faff|0x2600..=0x27bf),|u|unsafe{(u.has)(cp,64)!=0})
    }).collect()
}
pub fn slug(title: &str, n: i64) -> String {
    let plain = strip_emoji(title);
    let normalized = icu()
        .and_then(|u| u.nfkc(&plain))
        .unwrap_or(plain)
        .to_lowercase();
    let mut out = String::new();
    for c in normalized.chars() {
        // SAFETY: ICU general categories L* and N* take scalar values.
        if icu().map_or_else(
            || c.is_alphanumeric(),
            |u| matches!(unsafe{(u.category)(c as i32)},1..=5|9..=11),
        ) {
            out.push(c)
        } else if !out.is_empty() && !out.ends_with('-') {
            out.push('-')
        }
    }
    if out.is_empty() {
        format!("worker-{n}")
    } else {
        out.chars()
            .take(48)
            .collect::<String>()
            .trim_end_matches('-')
            .into()
    }
}
