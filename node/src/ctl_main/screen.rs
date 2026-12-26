//! A27–A28. Facts for controls are local to the current visible frame. Scrollback
//! is only used later to count occurrences of a receipt.
use super::{
    after_space, digits, last,
    model::selection,
    pane::{segments, Snap, SYNC_INPUT},
    word,
};

fn rule(s: &str) -> bool {
    let s = s.trim();
    s.chars().count() >= 20 && s.trim_matches(['─', '━']).is_empty()
}
fn border(s: &str, chars: &str, min: usize) -> bool {
    s.trim_start().chars().take(min).filter(|c| chars.contains(*c)).count() == min
}
fn top(s: &str) -> bool {
    let p = s.split_whitespace().next().unwrap_or("");
    border(p, "▔", 8) && p.trim_matches('▔').is_empty() || rule(p)
}
fn chrome(s: &str) -> bool {
    let mut parts = s.split_whitespace();
    matches!(parts.next(), Some("◐" | "◑" | "◒" | "◓" | "○" | "●" | "◔" | "◕"))
        && parts.next().is_some_and(|p| p.bytes().all(word))
        && parts.eq(["·", "/effort"])
}
fn marked<'a>(s: &'a str, glyphs: &str) -> Option<&'a str> {
    let s = s.trim_start();
    let c = s.chars().next()?;
    if !glyphs.contains(c) {
        return None;
    }
    after_space(&s[c.len_utf8()..]).filter(|s| !s.is_empty())
}
fn glyph(s: &str) -> Option<&str> {
    marked(s, "*·✢✳✶✻✽")
}
fn activity(s: &str) -> bool {
    glyph(s).is_some_and(|s| {
        s.match_indices('…').any(|(i, _)| {
            let tail = s[i + '…'.len_utf8()..].trim_start();
            i > 0 && (tail.is_empty() || tail.starts_with('('))
        })
    })
}
fn finished(s: &str) -> bool {
    glyph(s)
        .and_then(|s| s.split_once(" for "))
        .filter(|(head, _)| !head.contains(char::is_whitespace))
        .map(|(_, p)| p)
        .is_some_and(|p| p.contains("· done "))
}
fn limit(s: &str) -> bool {
    s.contains("Claude Code will continue automatically at")
        || s.trim_start()
            .strip_prefix('❯')
            .is_some_and(|p| p.trim_start().starts_with("/rate-limit-options"))
        || s.match_indices("You've hit your ").any(|(i, p)| {
            s[i + p.len()..]
                .split_once("limit")
                .is_some_and(|(t, _)| t.encode_utf16().count() <= 40)
        })
}
fn latest(rows: &[String], interrupted: bool) -> Option<bool> {
    let i = rows.iter().rposition(|r| {
        if interrupted {
            r.contains("Interrupted · What should Claude do instead?")
        } else {
            limit(r)
        }
    })?;
    let after = &rows[i + 1..];
    let skip = usize::from(after.first().is_some_and(|r| finished(r)));
    Some(!after[skip..].iter().any(|r| {
        let s = r.trim_start();
        s.strip_prefix(['●', '⏺']).is_some_and(|p| !p.trim().is_empty())
            || activity(s)
            || finished(s)
            || interrupted
                && (marked(s, "←").is_some()
                    || s.strip_prefix('❯')
                        .and_then(|p| p.trim_start().strip_prefix('/'))
                        .is_some_and(|p| p.starts_with(|c: char| !c.is_whitespace())))
    }))
}
fn count(s: &str, what: &str) -> usize {
    s.match_indices(what)
        .find_map(|(i, _)| {
            let p = &s[..i];
            p[p.trim_end_matches(|c: char| c.is_ascii_digit()).len()..].parse().ok()
        })
        .unwrap_or(0)
}
#[derive(Default, Debug)]
pub struct Regions {
    pub above: Vec<String>,
    pub input: Vec<String>,
    pub below: Vec<String>,
    pub has_input_box: bool,
    pub input_box: String,
    pub running_agents: usize,
    pub shells: usize,
    pub monitors: usize,
    pub background_tasks: usize,
    pub live: Option<String>,
    pub finished_after: bool,
    pub tool_running: bool,
    pub esc_to_interrupt: bool,
    pub limit_latest: Option<bool>,
    pub interrupted_latest: Option<bool>,
    pub busy: bool,
    pub compacting: bool,
}
fn rules(rows: &[&str]) -> Option<(usize, usize)> {
    let mut rr = rows.iter().enumerate().rev().filter(|(_, r)| rule(r));
    let bot = rr.next()?.0;
    Some((rr.next()?.0, bot))
}

pub fn regions(text: &str) -> Regions {
    let rows: Vec<_> = text.split('\n').map(str::trim_end).collect();
    let keep = |xs: &[&str], filter: bool| {
        xs.iter()
            .filter(|r| !r.is_empty() && (!filter || !chrome(r)))
            .map(|r| r.chars().take(200).collect::<String>())
            .collect::<Vec<_>>()
    };
    let mut st = Regions::default();
    if let Some((a, b)) = rules(&rows) {
        st.has_input_box = true;
        st.above = last(&keep(&rows[..a], true), 14).to_vec();
        st.input = keep(&rows[a + 1..b], false);
        st.input_box = st.input.join("\n").chars().take(300).collect();
        st.below = keep(&rows[b + 1..], false);
    } else {
        st.above = last(&keep(&rows, false), 18).to_vec();
    }
    let below = st.below.join("\n");
    st.shells = count(&below, " shell");
    st.monitors = count(&below, " monitor");
    st.background_tasks = count(&below, " background task");
    st.running_agents = st.below.iter().filter(|s| marked(s, "◯").is_some()).count();
    if let Some(row) = st.above.iter().rev().find(|s| glyph(s).is_some()) {
        for (_, tail) in row.match_indices("Waiting for ").map(|(i, k)| (i, &row[i + k.len()..])) {
            let Some((n, _)) = tail.split_once(" background agent") else {
                continue;
            };
            if digits(n) {
                st.running_agents = st.running_agents.max(n.parse().unwrap_or_default());
                break;
            }
        }
    }
    let act = st.above.iter().rposition(|r| activity(r));
    st.live = act.map(|i| st.above[i].trim().into());
    st.finished_after = act.is_some_and(|i| st.above[i + 1..].iter().any(|s| finished(s)));
    st.limit_latest = latest(&st.above, false);
    st.interrupted_latest = latest(&st.above, true);
    st.tool_running = last(&st.above, 10).iter().any(|s| s.contains("Running…"));
    st.esc_to_interrupt = if st.has_input_box {
        below.contains("esc to interrupt")
    } else {
        st.above.iter().any(|s| s.contains("esc to interrupt"))
    };
    let live = act.is_some() && !st.finished_after;
    st.busy = live || st.tool_running || st.esc_to_interrupt;
    st.compacting = live && st.live.as_ref().unwrap().to_ascii_lowercase().contains("compacting");
    st
}

fn style(row: &str) -> Option<(bool, bool)> {
    let (mut bold, mut fg, mut dim, mut first, mut all) = (false, false, false, None, true);
    segments(row, |control, s| {
        if !control {
            if !s.trim().is_empty() {
                first.get_or_insert(bold);
                all &= fg || dim;
            }
            return;
        }
        let mut parts = s.split([';', ':']).peekable();
        while let Some(p) = parts.next() {
            match p {
                "" | "0" => {
                    bold = false;
                    fg = false;
                    dim = false;
                }
                "1" => bold = true,
                "2" => dim = true,
                "22" => {
                    bold = false;
                    dim = false;
                }
                "39" => fg = false,
                "38" | "48" => {
                    match parts.peek() {
                        Some(&"5") => {
                            parts.nth(1);
                        }
                        Some(&"2") => {
                            parts.nth(3);
                        }
                        _ => {}
                    }
                    fg |= p == "38";
                }
                _ if matches!(p.as_bytes(), [b'3' | b'9', b'0'..=b'7']) => fg = true,
                _ => {}
            }
        }
    });
    first.map(|b| (b, all))
}

fn inverse_hint(row: &str) -> bool {
    row.match_indices("\x1b[7m").any(|(i, p)| {
        let mut tail = &row[i + p.len()..];
        while let Some(next) = tail
            .strip_prefix("\x1b[")
            .and_then(|s| s.split_once('m'))
            .filter(|(s, _)| s.bytes().all(|b| b.is_ascii_digit() || b == b';'))
        {
            tail = next.1;
        }
        tail.strip_prefix("P\x1b[").is_some_and(|s| {
            s.strip_prefix("0;")
                .unwrap_or(s)
                .starts_with("2mress up to edit queued messages")
        })
    })
}

fn input_typed(rows: &[&str]) -> bool {
    for (i, row) in rows.iter().enumerate() {
        let (mut dim, mut ink) = (false, String::new());
        segments(row.trim_end(), |control, s| {
            if control {
                for p in s.split([';', ':']) {
                    match p {
                        "2" => dim = true,
                        "0" | "22" | "" => dim = false,
                        _ => {}
                    }
                }
            } else if !dim {
                ink.push_str(s);
            }
        });
        let mut t = ink.trim();
        if i == 0 {
            if marked(t, "❯") == Some("P") && inverse_hint(row) {
                continue;
            }
            if let Some(p) = t
                .strip_prefix(['❯', '>', '!'])
                .filter(|p| p.is_empty() || p.starts_with(char::is_whitespace))
            {
                t = p.trim();
            }
        }
        if !t.is_empty() {
            return true;
        }
    }
    false
}

#[derive(Debug, Default, Clone)]
pub struct Choice {
    pub n: Option<usize>,
    pub text: String,
    pub cursor: bool,
}
fn tidy(s: &str) -> String {
    let s = s.trim_end().trim_end_matches(['│', '╮', '╯', '╰', '╭']).trim_start();
    s.strip_prefix('│').unwrap_or(s).trim().into()
}
fn numbered(r: &str) -> Option<(usize, bool, &str)> {
    let r = r.trim_start();
    let cursor = r.strip_prefix(['❯', '›', '▶', '>']);
    let (n, rest) = cursor.unwrap_or(r).trim_start().split_once('.')?;
    if !digits(n) {
        return None;
    }
    Some((n.parse().ok()?, cursor.is_some(), after_space(rest)?.trim_end()))
}
fn indent(s: &str) -> usize {
    s[..s.len() - s.trim_start().len()].encode_utf16().count()
}
fn cursor_col(r: &str) -> Option<usize> {
    Some(r[..r.find(marked(r, "❯")?)?].encode_utf16().count())
}
#[derive(Debug, Default)]
struct Options {
    items: Vec<Choice>,
    first: Option<usize>,
    headings: Vec<usize>,
}
fn options(rows: &[&str], ansi: Option<&[&str]>) -> Options {
    let rows: Vec<_> = rows
        .iter()
        .map(|r| {
            if let Some(tail) = r
                .trim_start()
                .strip_prefix(['↑', '↓'])
                .filter(|s| s.starts_with(char::is_whitespace))
            {
                format!("{} {tail}", &r[..r.len() - r.trim_start().len()])
            } else {
                r.to_string()
            }
        })
        .collect();
    let mut out = Options::default();
    for (i, r) in rows.iter().enumerate() {
        let Some((n, cursor, text)) = numbered(r) else {
            continue;
        };
        if n == 1 {
            out.items.clear();
            out.first = Some(i);
        }
        if n == out.items.len() + 1 {
            out.items.push(Choice {
                n: Some(n),
                cursor,
                text: tidy(text),
            });
        }
    }
    if out.items.len() >= 2 && out.items.iter().any(|o| o.cursor) {
        return out;
    }
    let Some(ci) = rows.iter().rposition(|s| cursor_col(s).is_some()) else {
        return Options::default();
    };
    let col = cursor_col(&rows[ci]).unwrap();
    let at = |s: &str| indent(s) == col || cursor_col(s) == Some(col);
    let mut first = ci;
    for i in (0..ci).rev() {
        let r = &rows[i];
        if r.trim().is_empty() {
            continue;
        }
        if at(r) {
            first = i;
        } else if indent(r) < col {
            break;
        }
    }
    let mut out = Options::default();
    let mut prev = None;
    for (i, row) in rows.iter().enumerate().skip(first) {
        if row.trim().is_empty() {
            continue;
        }
        if at(row) {
            let cursor = marked(row, "❯");
            if cursor.is_none()
                && ansi
                    .and_then(|a| style(a[i]))
                    .is_some_and(|(b, c)| b || c && prev != i.checked_sub(1))
            {
                out.headings.push(i);
                continue;
            }
            out.first.get_or_insert(i);
            out.items.push(Choice {
                n: None,
                text: tidy(cursor.unwrap_or(row)),
                cursor: cursor.is_some(),
            });
            prev = Some(i);
        } else if indent(row) < col {
            break;
        }
    }
    if out.items.len() < 2 {
        Options::default()
    } else {
        out
    }
}

#[derive(Debug, Default)]
pub struct Facts {
    pub menu_open: bool,
    pub menu_kind: Option<&'static str>,
    pub question: String,
    pub options: Vec<Choice>,
    pub typed: Option<bool>,
    pub usage_notice: bool,
}
fn footer(s: &str) -> bool {
    [
        "Esc to cancel",
        "Esc to exit",
        "Esc to go back",
        "Esc to close",
        "Enter to confirm",
        "Enter to select",
        "Enter to set",
        "Enter to continue",
        "enter confirm",
        "esc not now",
    ]
    .iter()
    .any(|phrase| {
        let matches = |p: &str| {
            s.match_indices(p).any(|(i, _)| {
                !s[..i].as_bytes().last().is_some_and(|b| word(*b))
                    && !s.as_bytes().get(i + p.len()).is_some_and(|b| word(*b))
            })
        };
        matches(phrase) || matches(&phrase.to_ascii_lowercase())
    })
}
fn shallow(r: &str) -> Option<&str> {
    let body = r.trim_start_matches(' ');
    (r.len() - body.len() <= 4).then_some(body)
}
fn refusal(tail: &[&str]) -> bool {
    let line = |s: &str| {
        tail.iter().any(|r| {
            r.strip_prefix("❯ ")
                .or_else(|| r.strip_prefix("  "))
                .and_then(single)
                .is_some_and(|p| p.starts_with(s))
        })
    };
    let other = |s: &str| {
        tail.iter().filter_map(|r| shallow(r)).any(|r| {
            let p = r.strip_prefix("❯ ").map(|p| p.trim_start_matches(' ')).unwrap_or(r);
            single(p).is_some_and(|p| p.starts_with(s))
        })
    };
    fn single(s: &str) -> Option<&str> {
        if !s.as_bytes().first()?.is_ascii_digit() {
            return None;
        }
        s[1..].strip_prefix(". ")
    }
    line("Switch automatically")
        && ["Opus", "Fable", "Sonnet"].iter().any(|k| line(&format!("Stay on {k}")))
        && tail.iter().filter_map(|r| shallow(r)).any(|r| {
            r.to_ascii_lowercase()
                .strip_prefix("enter to select ")
                .is_some_and(|p| p.contains("esc to cancel"))
        })
        || tail
            .iter()
            .filter_map(|r| shallow(r))
            .any(|r| r.starts_with("Session paused"))
            && ["Opus", "Fable", "Sonnet", "Haiku"]
                .iter()
                .any(|k| other(&format!("Switch to {k}")))
            && other("Edit prompt and retry")
}

pub fn facts(visible: &str, ansi: Option<&str>, prompt: bool) -> Facts {
    let rows: Vec<_> = visible
        .strip_suffix('\n')
        .unwrap_or(visible)
        .split('\n')
        .map(str::trim_end)
        .collect();
    let ansi = ansi
        .map(|s| s.strip_suffix('\n').unwrap_or(s).split('\n').collect::<Vec<_>>())
        .filter(|a| a.len() == rows.len());
    let mut out = Facts::default();
    if prompt {
        out.usage_notice = rows.iter().any(|r| {
            r.contains("Usage limit reached")
                || r.contains("Continuing automatically at")
                || r.contains("/usage-credits")
                || r.trim() == "to continue now"
        });
        if let (Some(a), Some((top, bot))) = (ansi, rules(&rows)) {
            out.typed = Some(input_typed(&a[top + 1..bot]));
        }
        return out;
    }
    let ne: Vec<_> = rows
        .iter()
        .enumerate()
        .filter_map(|(i, r)| (!r.is_empty()).then_some(i))
        .collect();
    let Some(&end) = ne.last() else { return out };
    let tail: Vec<_> = last(&ne, 30).iter().map(|&i| rows[i]).collect();
    let refused = refusal(&tail);
    let text = tail.join("\n").to_ascii_lowercase();
    let confirm = tail
        .iter()
        .filter_map(|r| shallow(r))
        .any(|r| r.starts_with("Switch model?") || r.starts_with("Change effort level?"))
        && text.split('❯').skip(1).any(|t| {
            t.trim_start()
                .strip_prefix("1.")
                .is_some_and(|p| p.trim_start().starts_with("yes"))
        })
        && text.split("no,").skip(1).any(|p| {
            p.trim_start()
                .strip_prefix("go")
                .is_some_and(|p| p.trim_start().starts_with("back"))
        });
    let footer_index = last(&ne, 12)
        .iter()
        .rev()
        .copied()
        .find(|&i| indent(rows[i]) <= 8 && footer(rows[i]));
    if footer_index.is_none() && !refused && !confirm {
        return out;
    }
    let mut end = footer_index.unwrap_or(end + 1);
    if let Some(i) = footer_index.and_then(|f| ne.iter().rev().copied().find(|&i| i < f)) {
        let prev = rows[i].trim_start();
        if ["·", "↑/↓", "←/→"].iter().any(|p| prev.starts_with(p)) && numbered(prev).is_none() {
            end = i;
        }
    }
    let mut from = end.saturating_sub(40);
    if let Some(i) = rows[..end].iter().rposition(|r| top(r)) {
        from = from.min(i);
    }
    let win = &rows[from..end];
    let menu = |start: usize| options(&win[start..], ansi.as_ref().map(|a| &a[from + start..end]));
    let mut opts = menu(0);
    let numbered = opts.items.first().is_some_and(|o| o.n.is_some());
    let search_end = if numbered { opts.first.unwrap() } else { win.len() };
    let start = win[..search_end].iter().rposition(|r| top(r)).map_or(0, |n| n + 1);
    if !numbered {
        opts = menu(start);
    }
    let q_end = opts.first.map_or(win.len(), |i| if numbered { i } else { start + i });
    let mut q = Vec::new();
    let mut i = start;
    while i < q_end {
        let s = win[i].trim();
        if s.starts_with("╭─") {
            if let Some(j) = win[i + 1..q_end].iter().position(|r| r.trim_start().starts_with("╰─")) {
                i += j + 2;
                continue;
            }
        }
        if !opts.headings.contains(&(i - start))
            && !(s.chars().count() >= 8 && s.trim_matches(['─', '━', '╌', '┄', '▔']).is_empty())
        {
            let line = tidy(s);
            if !line.is_empty() {
                q.push(line);
            }
        }
        i += 1;
    }
    out.menu_open = true;
    out.question = q.join("\n");
    out.options = opts.items;
    let rate = std::iter::once(&out.question)
        .chain(out.options.iter().map(|o| &o.text))
        .any(|s| s.contains("Stop and wait") || s.contains("Switch to usage credits") || s.contains("Upgrade your plan"));
    out.menu_kind = if refused {
        Some("refusal_fallback")
    } else if confirm {
        Some("switch_confirm")
    } else if rate
        && footer_index.is_some_and(|i| {
            let s = rows[i].to_ascii_lowercase();
            s.split_once("esc").is_some_and(|(_, p)| p.contains("cancel"))
                || s.split_once("enter").is_some_and(|(_, p)| p.contains("confirm"))
        })
    {
        Some("usage_limit_options")
    } else if out.question.contains("Resume session") {
        Some("resume_picker")
    } else {
        None
    };
    out
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum Kind {
    Idle,
    Busy,
    #[default]
    Blocked,
    Limit,
    Confirm,
    Synchronized,
}
#[derive(Debug, Default, Clone)]
pub struct Screen {
    pub kind: Kind,
    pub description: String,
    pub effort: bool,
    pub target: Option<String>,
    pub options: Vec<Choice>,
    pub choice: usize,
    pub writable: bool,
    pub typable: bool,
    pub queued: Option<String>,
    pub model_toast: Option<String>,
    pub effort_toast: Option<String>,
    pub draft: Option<String>,
}
impl Screen {
    fn new(kind: Kind, s: &str) -> Self {
        Self {
            kind,
            description: s.into(),
            ..Default::default()
        }
    }
}
pub fn claude(cmd: &str) -> bool {
    matches!(cmd, "claude" | "node") || (cmd.split('.').count() == 3 && cmd.split('.').all(digits))
}
pub fn toast(row: &str) -> &str {
    let s = row.trim();
    s.strip_prefix('⎿').and_then(after_space).unwrap_or(s)
}
fn exact_footer(s: &str) -> bool {
    s.split_once('·').is_some_and(|(l, r)| {
        l.trim().eq_ignore_ascii_case("Enter to confirm") && r.trim().eq_ignore_ascii_case("Esc to cancel")
    })
}
fn stop(s: &str) -> bool {
    let s = s.strip_suffix('.').unwrap_or(s);
    s.eq_ignore_ascii_case("Stop and wait for the limit to reset")
        || s.eq_ignore_ascii_case("Stop and wait for limit to reset")
}
fn row_width(row: &str) -> usize {
    // Prompt, punctuation and Latin labels are narrow. CJK and emoji occupy two cells.
    row.trim_end()
        .chars()
        .map(|c| match c as u32 {
            0..=31 | 127..=159 | 0x300..=0x36f | 0x200b..=0x200f | 0xfe00..=0xfe0f => 0,
            0x1100..=0x115f
            | 0x2329..=0x232a
            | 0x2e80..=0xa4cf
            | 0xac00..=0xd7a3
            | 0xf900..=0xfaff
            | 0xfe10..=0xfe19
            | 0xfe30..=0xfe6f
            | 0xff01..=0xff60
            | 0xffe0..=0xffe6
            | 0x1f300..=0x1faff
            | 0x20000..=0x3fffd => 2,
            _ => 1,
        })
        .sum()
}
fn between<'a>(s: &'a str, prefix: &str, suffix: &str) -> Option<&'a str> {
    let lower = s.to_ascii_lowercase();
    let i = lower.find(prefix)? + prefix.len();
    let end = i + lower[i..].find(suffix)?;
    (end > i).then_some(&s[i..end])
}
fn dialog_screen(dialog: &[&str], has_border: bool, width: Option<usize>) -> Option<Screen> {
    let footer = exact_footer(dialog.last()?);
    let full = |s: &str| numbered(s).is_some_and(|(_, _, t)| !t.is_empty());
    if has_border && dialog.len() >= 4 && dialog[0].trim().eq_ignore_ascii_case("What do you want to do?") && footer {
        let lines = &dialog[1..dialog.len() - 1];
        if lines
            .iter()
            .enumerate()
            .all(|(i, r)| full(r) && numbered(r).unwrap().0 == i + 1)
        {
            let opts = options(lines, None).items;
            if let Some(choice) = opts.iter().position(|o| stop(&o.text)) {
                if opts.len() == lines.len() && opts.iter().filter(|o| o.cursor).count() == 1 {
                    return Some(Screen {
                        choice,
                        options: opts,
                        ..Screen::new(Kind::Limit, "用量上限選單")
                    });
                }
            }
        }
    }
    let opts = options(dialog, None);
    let first = opts.first?;
    if opts.items.len() != 2 || opts.items[0].n != Some(1) || opts.items[1].n != Some(2) {
        return None;
    }
    let no = opts.items[1].text.to_ascii_lowercase();
    if !no.strip_prefix("no,").is_some_and(|s| s.trim_start() == "go back") {
        return None;
    }
    let raw = dialog[..first].join("\n");
    let question = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let lower = question.to_ascii_lowercase();
    let cached = between(
        &question,
        "this conversation is cached for the current model. switching to ",
        " means the full history gets re-read",
    );
    let starts = |p: &str| lower.strip_prefix(p).is_some_and(|s| s.is_empty() || s.starts_with(' '));
    let effort = starts("change effort level?");
    if !(effort
        || starts("switch model?")
        || lower.starts_with("this conversation is cached for the current model.") && cached.is_some())
    {
        return None;
    }
    let line = &opts.items[0].text;
    let prefix = "yes, switch to ";
    let yes = line
        .get(..prefix.len())
        .filter(|s| s.eq_ignore_ascii_case(prefix))
        .and_then(|_| line.get(prefix.len()..))
        .filter(|s| !s.is_empty());
    let label = yes.or_else(|| if line.eq_ignore_ascii_case("Yes") { cached } else { None });
    let raw_target = between(&raw, "switching to", "means the full history gets re-read")
        .filter(|s| s.starts_with(char::is_whitespace) && s.ends_with(char::is_whitespace))
        .map(str::trim);
    let choices = &dialog[first..dialog.len() - usize::from(footer)];
    let target = label
        .filter(|s| {
            choices.len() == 2
                && choices.iter().all(|r| full(r))
                && !raw_target.is_some_and(|t| t.contains('\n'))
                && !s.contains('…')
                && !s.contains("..")
                && width.is_none_or(|n| n == 0 || row_width(dialog[first]) < n)
                && cached
                    .zip(yes)
                    .is_none_or(|(a, b)| selection(a).map(|s| s.id) == selection(b).map(|s| s.id))
        })
        .map(str::to_owned);
    let title = if effort {
        "effort 確認框（"
    } else {
        "換模型確認框（"
    };
    let description = format!("{title}{}）", target.as_deref().unwrap_or("目標不明"));
    Some(Screen {
        kind: Kind::Confirm,
        effort,
        target,
        options: opts.items,
        description,
        ..Default::default()
    })
}

fn prompt(s: &str) -> bool {
    s.strip_prefix('❯')
        .is_some_and(|p| p.is_empty() || p.starts_with(char::is_whitespace))
}
fn queue_label(s: &str) -> bool {
    s.trim_start()
        .strip_prefix('⎿')
        .and_then(after_space)
        .and_then(|p| p.split_once('·'))
        .is_some_and(|(l, r)| {
            l.trim_end().eq_ignore_ascii_case("Queued") && r.trim().eq_ignore_ascii_case("ctrl+x ctrl+s to send now")
        })
}

pub fn classify(snap: &Snap, busy: bool) -> Screen {
    use Kind::*;
    if snap.synchronized {
        return Screen::new(Synchronized, SYNC_INPUT);
    }
    if snap.in_mode || !claude(&snap.cmd) {
        return Screen::new(Blocked, "主對話沒有停在 Claude Code 輸入畫面");
    }
    let st = regions(&snap.visible);
    let input = st.input.first().is_some_and(|s| prompt(s.trim_start())) && !st.below.iter().any(|s| border(s, "▔", 8));
    let facts = facts(&snap.visible, snap.visible_ansi.as_deref(), input);
    let mut heading = None;
    if !input {
        let lines: Vec<_> = snap.visible.trim_end().split('\n').collect();
        let start = lines.iter().rposition(|s| border(s, "─━▔", 8));
        let dialog: Vec<_> = lines[start.map_or(0, |i| i + 1)..]
            .iter()
            .copied()
            .filter(|s| !s.trim().is_empty())
            .collect();
        if start.is_some() {
            heading = dialog.first().map(|s| s.trim());
        }
        if let Some(s) = dialog_screen(&dialog, start.is_some(), snap.width) {
            return s;
        }
    }
    if facts.menu_open {
        let reason = heading
            .or_else(|| facts.question.lines().next())
            .or_else(|| facts.options.first().map(|o| o.text.as_str()))
            .filter(|s| !s.is_empty())
            .unwrap_or("其他選單");
        return Screen::new(Blocked, reason);
    }
    let latest = toast(st.above.last().map_or("", String::as_str));
    let model_toast = latest.starts_with("Set model to ").then(|| latest.into());
    let effort_toast = latest.starts_with("Set effort level to ").then(|| latest.into());
    if facts.typed == Some(true) {
        let draft = st
            .input
            .first()
            .and_then(|s| s.trim_start().strip_prefix('❯'))
            .map(|s| s.trim().into());
        return Screen {
            model_toast,
            draft,
            ..Screen::new(Blocked, "輸入框已有文字")
        };
    }
    let typable = input && facts.typed == Some(false);
    let editing = st
        .input
        .iter()
        .chain(&st.below)
        .any(|s| s.to_ascii_lowercase().contains("press up to edit queued messages"));
    if busy || st.busy || editing {
        let labels: Vec<_> = st
            .above
            .iter()
            .enumerate()
            .filter_map(|(i, r)| queue_label(r).then_some(i))
            .collect();
        let queued = match labels.as_slice() {
            &[i] if editing && i > 0 && (i < 2 || !prompt(&st.above[i - 2])) => st.above[i - 1]
                .strip_prefix('❯')
                .and_then(after_space)
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
            _ => None,
        };
        let description = if editing {
            queued
                .as_ref()
                .map_or_else(|| "輸入佇列有其他訊息".to_string(), |s| format!("{s} 已排隊"))
        } else {
            model_toast.clone().unwrap_or_else(|| "回合進行中".to_string())
        };
        return Screen {
            kind: Busy,
            model_toast,
            effort_toast,
            typable,
            writable: typable && !editing,
            description,
            queued: if typable { queued } else { None },
            ..Default::default()
        };
    }
    if typable {
        return Screen {
            model_toast,
            effort_toast,
            ..Screen::new(Idle, "空白輸入框")
        };
    }
    Screen::new(Blocked, "無法辨識的畫面")
}

#[cfg(test)]
pub(super) fn snap(ansi: &str) -> Snap {
    let visible = super::pane::strip_ansi(ansi);
    Snap {
        cmd: "claude".into(),
        pane_id: Some("%7".into()),
        text: visible.clone(),
        visible,
        visible_ansi: Some(ansi.into()),
        ..Default::default()
    }
}
#[cfg(test)]
pub(super) fn prompt_snap(above: &str, draft: &str, below: &str) -> Snap {
    snap(&format!(
        "{above}\n────────────────────\n❯ {draft}\n────────────────────\n{below}"
    ))
}
#[cfg(test)]
mod tests {
    use super::*;
    use Kind::*;
    fn read(s: &str) -> Screen {
        classify(&snap(s), false)
    }
    #[test]
    fn strict_drafts_and_activity() {
        let s = prompt_snap(
            "esc to interrupt\n✻ Thinking…\n✻ Worked for 17s · done 1:37 AM\n◐ medium · /effort",
            "\x1b[2mTry this\x1b[0m",
            "◯ abc · 3 shells · 1 monitor · 2 background tasks",
        );
        let r = regions(&s.visible);
        assert!(r.finished_after && !r.busy);
        assert_eq!((r.running_agents, r.shells, r.monitors, r.background_tasks), (1, 3, 1, 2));
        assert_eq!(classify(&s, false).kind, Idle);
        for draft in ["│", "\n❯ ", "real"] {
            assert_eq!(classify(&prompt_snap("", draft, ""), false).kind, Blocked);
        }
        let mut s = prompt_snap("Usage limit reached", "", "");
        assert_eq!(classify(&s, false).kind, Idle);
        assert!(facts(&s.visible, None, true).usage_notice);
        s.visible_ansi = None;
        assert_eq!(classify(&s, false).kind, Blocked);
        let st = regions(
            "You've hit your weekly limit\n✶ Worked for 2s · done 1\nInterrupted · What should Claude do instead?\n← msg",
        );
        assert_eq!((st.limit_latest, st.interrupted_latest), (Some(true), Some(false)));
    }
    #[test]
    fn menus_preserve_headings_and_gutters() {
        let f = facts("Help\nEsc to exit", None, false);
        assert!(f.menu_open && f.options.is_empty());
        let s=snap(&format!("▔▔▔▔▔▔▔▔\nResume session\n╭───╮\n│ ⌕ Search │\n╰───╯\n  \x1b[1mToday\x1b[0m\n❯ first\n{}↓ last\nEnter to select", "  session\n".repeat(42)));
        let f = facts(&s.visible, s.visible_ansi.as_deref(), false);
        assert_eq!(f.options.len(), 44);
        assert_eq!(f.question, "Resume session");
        assert_eq!(f.menu_kind, Some("resume_picker"));
        assert_eq!(f.options.last().unwrap().text, "last");
        assert_eq!(style("\x1b[38;2;1;0;0mX\x1b[39mY"), Some((false, false)));
        let f = facts(
            "Session paused\n❯ 1. Switch to Haiku\n  2. Edit prompt and retry",
            None,
            false,
        );
        assert_eq!(f.menu_kind, Some("refusal_fallback"));
    }
    #[test]
    fn only_complete_dialogs() {
        let limit="▔▔▔▔▔▔▔▔\nWhat do you want to do?\n❯ 1. Upgrade your plan\n  2. Stop and wait for the limit to reset.\nEnter to confirm · Esc to cancel";
        let p = read(limit);
        assert_eq!((p.kind, p.choice), (Limit, 1));
        for broken in [
            limit.replace("2.", "3."),
            limit.replace("  2.", "❯ 2."),
            limit.replace("▔", ""),
            limit.replace("confirm", "select"),
        ] {
            assert_ne!(read(&broken).kind, Limit);
        }
        let q = "Switch model?\n❯ 1. Yes, switch to Opus 4.6\n  2. No, go back";
        assert_eq!(read(q).target.as_deref(), Some("Opus 4.6"));
        for bad in ["Opus 4.6…", "Opus 4..", "Opus\n4.6"] {
            let p = read(&q.replace("Opus 4.6", bad));
            assert_eq!((p.kind, p.target), (Confirm, None));
        }
        let mut s = snap(q);
        s.width = Some(row_width(q.lines().nth(1).unwrap()));
        assert!(classify(&s, false).target.is_none());
        let cached="This conversation is cached for the current model. Switching to Sonnet 4 means the full history gets re-read.\n❯ 1. Yes\n2. No, go back";
        assert_eq!(read(cached).target.as_deref(), Some("Sonnet 4"));
        assert!(read(&cached.replace("Sonnet 4", "Sonnet\n4")).target.is_none());
        assert!(read(&cached.replace("Yes", "Yes, switch to Opus")).target.is_none());
    }
    #[test]
    fn busy_queue_needs_one_unambiguous_label() {
        let label = "❯ /clear\n  ⎿ Queued · ctrl+x ctrl+s to send now";
        let hint = "\x1b[7mP\x1b[0;2mress up to edit queued messages";
        let classify_queue = |s: &str| classify(&prompt_snap(s, hint, ""), false);
        assert_eq!(classify_queue(label).queued.as_deref(), Some("/clear"));
        for mixed in [format!("{label}\n{label}"), format!("❯ other\n{label}")] {
            let p = classify_queue(&mixed);
            assert!(p.kind == Busy && p.typable && !p.writable && p.queued.is_none());
        }
    }
}
