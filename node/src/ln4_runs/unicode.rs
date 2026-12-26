//! Unicode properties and NFKC for A75–76. Use the system ICU C API (Linux
//! appends the ICU major version to exported names, Darwin doesn't).
use std::ffi::CString;
type Normalizer = *const libc::c_void;
type Instance = unsafe extern "C" fn(*mut i32) -> Normalizer;
type Normalize = unsafe extern "C" fn(Normalizer, *const u16, i32, *mut u16, i32, *mut i32) -> i32;
type HasProperty = unsafe extern "C" fn(i32, i32) -> i8;
type Category = unsafe extern "C" fn(i32) -> i8;
struct Icu {
    nfkc: Instance,
    normalize: Normalize,
    property: HasProperty,
    category: Category,
}
fn icu() -> Option<&'static Icu> {
    static LIB: std::sync::OnceLock<Option<Icu>> = std::sync::OnceLock::new();
    LIB.get_or_init(|| {
        let mut versions = vec![("/usr/lib/libicucore.A.dylib".to_string(), String::new())];
        versions.extend(
            (62..=100)
                .rev()
                .map(|v| (format!("libicuuc.so.{v}"), format!("_{v}"))),
        );
        for (soname, suffix) in versions {
            // SAFETY: fixed system library names and the stable ICU signatures
            // above. The library remains loaded for the lifetime of the process.
            unsafe {
                let lib = libc::dlopen(
                    CString::new(soname).ok()?.as_ptr(),
                    libc::RTLD_LOCAL | libc::RTLD_LAZY,
                );
                if lib.is_null() {
                    continue;
                }
                macro_rules! symbol {
                    ($name:literal,$ty:ty) => {{
                        let symbol = CString::new(format!("{}{}", $name, suffix)).ok()?;
                        let ptr = libc::dlsym(lib, symbol.as_ptr());
                        if ptr.is_null() {
                            libc::dlclose(lib);
                            continue;
                        }
                        std::mem::transmute::<*mut libc::c_void, $ty>(ptr)
                    }};
                }
                return Some(Icu {
                    nfkc: symbol!("unorm2_getNFKCInstance", Instance),
                    normalize: symbol!("unorm2_normalize", Normalize),
                    property: symbol!("u_hasBinaryProperty", HasProperty),
                    category: symbol!("u_charType", Category),
                });
            }
        }
        None
    })
    .as_ref()
}
pub fn strip_emoji(s: &str) -> String {
    // UCHAR_EXTENDED_PICTOGRAPHIC = 64. Regional indicators, skin tones,
    // presentation selectors, ZWJ, keycap and tag sequences are removed separately.
    s.chars().filter(|&c|{
        let cp=c as i32;
        !matches!(cp,0x1f1e6..=0x1f1ff|0x1f3fb..=0x1f3ff|0xfe0e|0xfe0f|0x200d|0x20e3|0xe0020..=0xe007f)
        && !icu().map_or_else(||matches!(cp,0x1f300..=0x1faff|0x2705|0x2764),|lib|unsafe{(lib.property)(cp,64)!=0})
    }).collect()
}
pub fn letter_or_number(c: char) -> bool {
    // Lu Ll Lt Lm Lo and Nd Nl No.
    icu().map_or_else(
        || c.is_alphanumeric(),
        |lib| matches!(unsafe{(lib.category)(c as i32)},1..=5|9..=11),
    )
}
pub fn nfkc(s: &str) -> String {
    let Some(lib) = icu() else { return s.into() };
    let src: Vec<_> = s.encode_utf16().collect();
    let Ok(len) = i32::try_from(src.len()) else {
        return s.into();
    };
    let mut err = 0;
    // SAFETY: ICU owns the immutable normalizer. Supply exact buffer lengths in
    // UTF-16 units, retrying on U_BUFFER_OVERFLOW_ERROR with the required size.
    unsafe {
        let norm = (lib.nfkc)(&mut err);
        if err > 0 || norm.is_null() {
            return s.into();
        }
        let mut out = vec![0u16; src.len()];
        loop {
            let n = (lib.normalize)(
                norm,
                src.as_ptr(),
                len,
                out.as_mut_ptr(),
                out.len() as i32,
                &mut err,
            );
            if err == 15 && n > out.len() as i32 {
                out.resize(n as usize, 0);
                err = 0;
                continue;
            }
            if err > 0 || n < 0 {
                return s.into();
            }
            return String::from_utf16_lossy(&out[..n as usize]);
        }
    }
}
