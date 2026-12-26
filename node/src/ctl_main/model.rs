//! A25. Keep the wider typed alphabet separate from Action validation.
use super::digits;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Selection {
    pub id: String,
    pub default: bool,
}

pub fn valid_model(s: &str) -> bool {
    let s = s.strip_suffix("[1m]").or_else(|| s.strip_suffix("[1M]")).unwrap_or(s);
    s.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

fn family(s: &str) -> bool {
    matches!(s, "opus" | "sonnet" | "haiku" | "fable")
}

pub fn selection(label: &str) -> Option<Selection> {
    let lower = label.to_lowercase();
    let marker = |s: &str| s.strip_suffix("(default)").is_some_and(|p| p.ends_with(char::is_whitespace));
    let default = marker(&lower);
    let mut name = lower.trim();
    if marker(name) {
        name = name.strip_suffix("(default)")?.trim_end();
    }
    let window = name
        .strip_suffix("(1m context window)")
        .or_else(|| name.strip_suffix("(1m context)"))
        .map(str::trim_end)
        .or_else(|| name.strip_suffix("[1m]"));
    let name = window.unwrap_or(name);
    let mut id = name.to_owned();
    if let Some((kind, version)) = name.strip_prefix("claude ").unwrap_or(name).split_once(' ') {
        if family(kind) && version.split('.').all(digits) {
            id = format!("claude-{kind}-{}", version.replace('.', "-"));
        }
    }
    if name == "opus in plan mode, else sonnet" {
        id = "opusplan".into();
    }
    if !valid_model(&id) {
        return None;
    }
    if window.is_some() {
        id.push_str("[1m]");
    }
    Some(Selection {
        id,
        default: default || name == "default",
    })
}

pub fn receipt(text: &str) -> Option<Selection> {
    let mut name = text.strip_prefix("Set model to ")?;
    if name.contains(['<', '>']) {
        return None;
    }
    if let Some((model, level)) = name.strip_suffix("` effort").and_then(|p| p.rsplit_once(" with `")) {
        if !level.is_empty() && level.bytes().all(|b| b.is_ascii_lowercase()) {
            name = model;
        }
    }
    let name = name
        .strip_suffix(" and saved as your default for new sessions")
        .or_else(|| name.strip_suffix(" for this session only"))
        .unwrap_or(name);
    let name = name.strip_prefix('`').and_then(|p| p.strip_suffix('`')).unwrap_or(name);
    selection(name)
}

impl Selection {
    pub fn matches(&self, value: &str) -> bool {
        let want = value.to_lowercase();
        if want == self.id {
            return true;
        }
        if want.ends_with("[1m]") != self.id.ends_with("[1m]") {
            return false;
        }
        let base = want.strip_suffix("[1m]").unwrap_or(&want);
        if base == "default" {
            return self.default;
        }
        family(base) && self.id.starts_with(&format!("claude-{base}-"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_windows_and_aliases() {
        let s = selection("Claude Opus 4.6 (1M context window) (default)").unwrap();
        assert_eq!(s.id, "claude-opus-4-6[1m]");
        assert!(s.default && s.matches("Opus[1m]") && s.matches("DEFAULT[1M]"));
        assert!(!s.matches("opus") && !s.matches("claude-opus"));
        assert_eq!(selection("opus in plan mode, else sonnet").unwrap().id, "opusplan");
        assert_eq!(selection("Fable 5 (1M context)").unwrap().id, "claude-fable-5[1m]");
        assert!(valid_model("a:b-9.8_c[1M]"));
        for bad in ["", "-x", "a b", "opus[2m]", "foo/abc", "x\n"] {
            assert!(!valid_model(bad));
        }
    }

    #[test]
    fn exact_receipts() {
        assert!(receipt("Set model to Haiku 4.5 for this session only")
            .unwrap()
            .matches("haiku"));
        assert!(
            receipt("Set model to `Sonnet 4` and saved as your default for new sessions with `high` effort")
                .unwrap()
                .matches("sonnet")
        );
        for s in [
            "Set model to Haiku 4.5 for this session only!",
            "Set model to <opus>",
            "Set model to `opus` with `High` effort",
            "Else Set model to foo",
        ] {
            assert!(receipt(s).is_none());
        }
    }
}
