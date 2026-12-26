//! A66. Only visible numbered menus qualify. The cursor and option
//! expressions deliberately have different allowed prefixes.
use super::text::{head, space, trim, units};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Picker {
    pub key: String,
    pub title: String,
    pub options: Vec<String>,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Surface {
    pub title: String,
    pub buttons: Vec<Button>,
    pub tmux: String,
    pub label: String,
    pub picker: Picker,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Button {
    pub text: String,
    pub callback_data: String,
}

pub fn hash6(s: &str) -> String {
    let hash = s
        .chars()
        .fold(5381u32, |h, c| h.wrapping_mul(33) ^ u32::from(c.encode_utf16(&mut [0; 2])[0]));
    format!("{:06x}", hash >> 8)
}
pub fn callback(tmux: &str, key: &str, index: usize) -> String {
    format!("spick:{}:{}:{index}", hash6(tmux), hash6(key))
}
pub fn numbered(options: &[String]) -> Vec<String> {
    options
        .iter()
        .enumerate()
        .map(|(i, label)| format!("{}. {label}", i + 1))
        .collect()
}
impl Picker {
    pub fn describe(&self, tmux: &str) -> String {
        format!(
            "startup picker '{}' on pane {tmux} ({} options: {})",
            self.key,
            self.options.len(),
            numbered(&self.options).join(" | ")
        )
    }
    pub fn surface(self, tmux: &str, label: &str) -> Surface {
        let buttons = numbered(&self.options)
            .into_iter()
            .enumerate()
            .map(|(i, text)| Button {
                text,
                callback_data: callback(tmux, &self.key, i),
            })
            .collect();
        Surface {
            title: format!("{}\n（{label}）點下面選項，我幫你選：", self.title),
            buttons,
            tmux: tmux.into(),
            label: label.into(),
            picker: self,
        }
    }
}

fn prefix(s: &str, cursor: bool) -> Option<(&str, &str)> {
    let s = s.trim_start_matches(space);
    let t = if cursor {
        s.strip_prefix(['❯', '›', '▶', '>'])?
    } else {
        s.strip_prefix(['❯', '>', '●', '*']).unwrap_or(s)
    };
    let t = t.trim_start_matches(space);
    let n = t.bytes().take_while(u8::is_ascii_digit).count();
    if n == 0 {
        return None;
    }
    Some((&t[..n], t[n..].strip_prefix('.')?))
}
fn option(s: &str, cursor: bool) -> Option<(usize, &str)> {
    let (n, tail) = prefix(s, cursor)?;
    if !tail.starts_with(space) {
        return None;
    }
    let label = trim(tail);
    // OPTION_LINE permits a whitespace-only capture after a separator.
    if label.is_empty() && (cursor || units(tail) < 2) {
        return None;
    }
    if label.contains(['\r', '\u{2028}', '\u{2029}']) {
        return None;
    }
    Some((n.parse().unwrap_or(usize::MAX), label))
}
pub(super) fn cursor(pane: &str) -> Option<(usize, &str)> {
    pane.rsplit('\n').find_map(|s| option(s, true))
}

fn parse_options<'a>(lines: impl Iterator<Item = &'a str>) -> Vec<String> {
    let mut opts: Vec<_> = lines.filter_map(|s| option(s, false)).collect();
    opts.sort_by_key(|(n, _)| *n);
    let mut run = vec![];
    for (n, label) in opts {
        if n > run.len() + 1 {
            break;
        }
        if n == run.len() + 1 {
            run.push(label.to_string())
        }
    }
    run
}

fn rule(s: &str) -> bool {
    let t = s.trim_start_matches(space);
    let t = t.strip_prefix(['╭', '╰', '│']).unwrap_or(t);
    t.chars().take_while(|c| matches!(c, '─' | '━' | '═')).take(10).count() == 10
}
fn prompt(s: &str) -> bool {
    let t = trim(s);
    let t = trim(t.strip_prefix(['│', '|']).unwrap_or(t));
    let t = trim(t.strip_suffix(['│', '|']).unwrap_or(t));
    matches!(t, ">" | "❯")
}
fn generic_options(lines: &[&str]) -> Option<Vec<String>> {
    let nonblank: Vec<_> = lines.iter().copied().filter(|s| !trim(s).is_empty()).collect();
    let tail = &nonblank[nonblank.len().saturating_sub(15)..];
    let (cur, n) = tail
        .iter()
        .enumerate()
        .rev()
        .find_map(|(i, line)| option(line, true).map(|(n, _)| (i, n)))?;
    if tail[cur + 1..].iter().any(|s| rule(s) || prompt(s)) || (cur > 0 && rule(tail[cur - 1])) {
        return None;
    }
    let opts = parse_options(tail.iter().copied());
    (opts.len() >= 2 && (1..=opts.len()).contains(&n)).then_some(opts)
}

fn generic_title(lines: &[&str]) -> String {
    const TITLE: &str = "🔀 claude 停在一個選單，請選擇：";
    if let Some(first) = lines.iter().position(|line| {
        prefix(line, false).is_some_and(|(n, tail)| n == "1" && tail.starts_with(space) && !trim(tail).is_empty())
    }) {
        for s in lines[..first].iter().rev().take(4) {
            if prefix(s, false).is_some() {
                continue;
            }
            let t = s
                .split(['│', '╭', '╮', '╰', '╯', '─', '�', '<', ' ', '>'])
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
            let t = trim(&t);
            if units(t) > 3 {
                return format!("{TITLE}\n{}", head(t, 200));
            }
        }
    }
    TITLE.into()
}

fn large_heading(pane: &str) -> Option<&str> {
    // The heading's two .+ groups cannot cross lines. The following
    // "Resume from summary" can appear anywhere after the tokens period.
    let lower = pane.to_ascii_lowercase();
    let resume = lower.rfind("resume from summary")?;
    let mut offset = 0;
    for line in lower.split_inclusive(['\n', '\r', '\u{2028}', '\u{2029}']) {
        let start_at = offset;
        offset += line.len();
        if start_at >= resume {
            break;
        }
        let Some(start) = line.find("this session is ") else {
            continue;
        };
        let left = start + "this session is ".len();
        let before_resume = &line[..line.len().min(resume - start_at)];
        let Some(end) = before_resume.rfind(" tokens.").filter(|&i| i > left) else {
            continue;
        };
        if line[left..end]
            .match_indices(" old and ")
            .any(|(i, sep)| i > 0 && left + i + sep.len() < end)
        {
            // The separate title expression is greedy to the last period on this line.
            let end = line.rfind(" tokens.")? + " tokens.".len();
            return Some(&pane[start_at + start..start_at + end]);
        }
    }
    None
}

pub fn detect(pane: &str) -> Option<Picker> {
    if let Some(heading) = large_heading(pane) {
        let options = parse_options(pane.split('\n'));
        return (options.len() >= 2).then(|| Picker {
            key: "resume-large-session".into(),
            title: format!("🔀 claude 開機停在 session resume 選單\n{heading}"),
            options,
        });
    }
    let lines: Vec<_> = pane.split('\n').collect();
    let options = generic_options(&lines)?;
    Some(Picker {
        key: format!("generic-{}", hash6(&options.join("|"))),
        title: generic_title(&lines),
        options,
    })
}

pub(super) fn word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}
pub(super) fn starts_word(s: &str, w: &str) -> bool {
    s.get(..w.len()).is_some_and(|p| p.eq_ignore_ascii_case(w)) && !s[w.len()..].starts_with(word)
}
pub fn permission_shaped(options: &[String]) -> bool {
    options.len() >= 2 && starts_word(&options[0], "yes") && starts_word(&options[options.len() - 1], "no")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn require_a_bottom_cursor_with_no_prompt_or_border() {
        let menu = "❯ 1. A\n2. B";
        for s in [
            "● 1. Yes\n2. No",
            "1. a\n2. b\n❯ 3. ",
            "❯ 1. A\n3. gap",
            "❯ 1. A\n2. B\n╰──────────",
            "1. A\n2. B\n❯ 4. X",
            "──────────\n❯ 1. A\n2. B",
            "❯ 1. A\n2. B\n│ >   │",
            "❯ 1. A\n2. B\n❯",
        ] {
            assert!(detect(s).is_none(), "{s}")
        }
        assert!(detect(&format!("{menu}{}", "\nnoise".repeat(14))).is_none());
        assert!(detect(&format!("{menu}{}", "\n  \nnoise".repeat(13))).is_some());
        let s = detect("╭─── title  here ───╮\n● 1. First\n1. duplicate\n ❯ 2. Second\n4. four").unwrap();
        assert_eq!(s.options, ["First", "Second"]);
        assert_eq!(s.title, "🔀 claude 停在一個選單，請選擇：\ntitle here");
        assert!(s.describe("agent").contains("2 options: 1. First | 2. Second"));
        assert_eq!(detect(menu).unwrap().key, detect("1. A\n> 2. B").unwrap().key);
    }
    #[test]
    fn resume_takes_precedence_and_static_key_needs_two_options() {
        let s = "🔀 This session is 44d 6h old and 511.2k tokens.\n1. Resume from summary";
        assert!(detect(s).is_none());
        let picker = detect(&format!("{s}\n2. Full\n│ > │")).unwrap();
        assert_eq!(
            picker.title,
            "🔀 claude 開機停在 session resume 選單\nThis session is 44d 6h old and 511.2k tokens."
        );
        assert_eq!(picker.key, "resume-large-session");
        assert_eq!(picker.options, ["Resume from summary", "Full"]);
        assert!(permission_shaped(&["YES, once".into(), "no".into()]));
        assert!(!permission_shaped(&["Yesterday".into(), "No".into()]));
    }
    #[test]
    fn hash_uses_only_the_first_unit_of_each_scalar() {
        assert_eq!(hash6("😺abc😎"), hash6("😀abc😀"));
        assert_eq!(callback("claude-ava", "generic-123456", 1), "spick:df1c42:aa35cf:1");
    }
}
