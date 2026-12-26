//! A2–A5. Pure readings of one visible pane. Keep the region strings
//! distinct from the unabridged rows used by the menu reader.
use super::util::{cut, hash, squash, Pattern};
use serde::Serialize;
use serde_json::json;

#[derive(Clone, Copy, Debug, Default, Serialize, PartialEq)]
pub struct Counted {
    pub running_agents: usize,
    pub shells: usize,
    pub monitors: usize,
    pub background_tasks: usize,
}
#[derive(Clone, Debug, Default, Serialize)]
pub struct Found {
    pub live_activity_line: Option<String>,
    pub limit_message_is_latest_output: Option<bool>,
    pub interrupted_is_latest_output: Option<bool>,
    pub finished_marker_comes_after_it: bool,
    pub tool_running_line: bool,
    pub esc_to_interrupt: bool,
}
#[derive(Clone, Debug, Default, Serialize)]
pub struct Regions {
    pub has_input_box: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub above_input_box: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_box: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub below_input_box: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screen_bottom: Option<String>,
    pub counted_by_program: Counted,
    pub found_by_program: Found,
}
#[derive(Clone, Debug, Default)]
pub struct Parts {
    pub st: Regions,
    pub above: Vec<String>,
    pub input: Vec<String>,
    pub below: Vec<String>,
}

fn rule(r: &str) -> bool {
    re!(r"^\s*[─━]{20,}\s*$").test(r)
}
fn act(r: &str) -> bool {
    re!(r"^\s*[*·✢✳✶✻✽]\s+\S.*…\s*(\(.*)?$").test(r)
}
fn fin(r: &str) -> bool {
    re!(r"^\s*[*·✢✳✶✻✽]\s+\S+ for .*· done ").test(r)
}
fn glyph(r: &str) -> bool {
    re!(r"^\s*[*·✢✳✶✻✽]\s+\S").test(r)
}
fn compact(r: &str) -> bool {
    re!(r"(?i)Compacting").test(r)
}
fn latest(above: &[String], interrupted: bool) -> Option<bool> {
    let pat = if interrupted {
        re!(r"Interrupted · What should Claude do instead\?")
    } else {
        re!(
            r"You've hit your .{0,40}limit|Claude Code will continue automatically at|^\s*❯\s*/rate-limit-options"
        )
    };
    let hit = above.iter().rposition(|s| pat.test(s))?;
    let mut after = &above[hit + 1..];
    if after.first().is_some_and(|s| fin(s)) {
        after = &after[1..]
    }
    Some(!after.iter().any(|r| {
        re!(r"^\s*[●⏺]\s*\S").test(r)
            || act(r)
            || fin(r)
            || interrupted && re!(r"^\s*❯\s*/\S|^\s*←\s+\S").test(r)
    }))
}
fn last<T>(s: &[T], n: usize) -> &[T] {
    &s[s.len().saturating_sub(n)..]
}
fn number(p: &Pattern, s: &str) -> usize {
    p.find(s).and_then(|m| m.get(1).parse().ok()).unwrap_or(0)
}
pub fn region_parts(text: &str) -> Parts {
    let rows: Vec<_> = text.split('\n').map(str::trim_end).collect();
    let rules: Vec<_> = rows
        .iter()
        .enumerate()
        .filter_map(|(i, r)| rule(r).then_some(i))
        .collect();
    let keep = |rs: &[&str], chrome: bool| -> Vec<String> {
        rs.iter()
            .filter(|r| {
                !r.is_empty() && !(chrome && re!(r"^\s*[◐◑◒◓○●◔◕]\s+\w+\s+·\s+/effort\s*$").test(r))
            })
            .map(|r| cut(r, 200))
            .collect()
    };
    let mut p = Parts::default();
    if let [.., top, bot] = rules[..] {
        p.above = last(&keep(&rows[..top], true), 14).to_vec();
        p.input = keep(&rows[top + 1..bot], false);
        p.below = keep(&rows[bot + 1..], false);
        p.st.has_input_box = true;
        p.st.above_input_box = Some(p.above.join("\n"));
        p.st.input_box = Some(cut(&p.input.join("\n"), 300));
        p.st.below_input_box = Some(p.below.join("\n"));
    } else {
        p.above = last(&keep(&rows, false), 18).to_vec();
        p.st.screen_bottom = Some(p.above.join("\n"));
    }
    let src = p.st.below_input_box.as_deref().unwrap_or("");
    let waiting = p.above.iter().rev().find(|r| glyph(r)).map_or(0, |s| {
        number(re!(r"Waiting for (\d+) background agents?"), s)
    });
    p.st.counted_by_program = Counted {
        running_agents: waiting.max(
            p.below
                .iter()
                .filter(|r| re!(r"^\s*◯\s+\S").test(r))
                .count(),
        ),
        shells: number(re!(r"(\d+) shells?"), src),
        monitors: number(re!(r"(\d+) monitors?"), src),
        background_tasks: number(re!(r"(\d+) background tasks?"), src),
    };
    let a = p.above.iter().rposition(|r| act(r));
    p.st.found_by_program = Found {
        live_activity_line: a.map(|i| p.above[i].trim().into()),
        limit_message_is_latest_output: latest(&p.above, false),
        interrupted_is_latest_output: latest(&p.above, true),
        finished_marker_comes_after_it: a
            .zip(p.above.iter().rposition(|r| fin(r)))
            .is_some_and(|(a, f)| f > a),
        tool_running_line: last(&p.above, 10).iter().any(|s| s.contains("Running…")),
        esc_to_interrupt: p
            .st
            .screen_bottom
            .as_deref()
            .unwrap_or(src)
            .contains("esc to interrupt"),
    };
    p
}
pub fn screen_activity(st: &Regions) -> (bool, bool) {
    let f = &st.found_by_program;
    let live = f
        .live_activity_line
        .as_deref()
        .filter(|_| !f.finished_marker_comes_after_it);
    (
        live.is_some() || f.tool_running_line || f.esc_to_interrupt,
        live.is_some_and(compact),
    )
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct MenuOption {
    pub n: Option<usize>,
    pub text: String,
    pub cursor: bool,
}
#[derive(Clone, Debug, Default, Serialize)]
pub struct ScreenFacts {
    pub menu_open: bool,
    pub menu_kind: Option<&'static str>,
    pub question: String,
    pub options: Vec<MenuOption>,
    pub input_typed: Option<bool>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub usage_notice: bool,
}
fn ansi_tokens() -> &'static Pattern {
    re!(
        r"\x1b\[([0-9;:]*)m|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;:?<=>]*[ -/]*[@-~]|([^\x1b]+)"
    )
}
pub fn row_style(ansi: &str) -> Option<(bool, bool)> {
    let (mut bold, mut fg, mut dim, mut first, mut all) = (false, false, false, None, true);
    for m in ansi_tokens().scan(ansi) {
        if m.groups.len() == 3 {
            if !m.get(2).trim().is_empty() {
                first.get_or_insert(bold);
                all &= fg || dim
            }
        } else if m.groups.len() == 2 {
            let mut ps = m.get(1).split([';', ':']).peekable();
            while let Some(p) = ps.next() {
                match p {
                    "" | "0" => {
                        bold = false;
                        fg = false;
                        dim = false
                    }
                    "1" => bold = true,
                    "2" => dim = true,
                    "22" => {
                        bold = false;
                        dim = false
                    }
                    "39" => fg = false,
                    "38" | "48" => {
                        let n = match ps.peek() {
                            Some(&"5") => 2,
                            Some(&"2") => 4,
                            _ => 0,
                        };
                        for _ in 0..n {
                            ps.next();
                        }
                        fg |= p == "38"
                    }
                    _ if re!(r"^(3[0-7]|9[0-7])$").test(p) => fg = true,
                    _ => {}
                }
            }
        }
    }
    first.map(|b| (b, all))
}
pub fn input_typed(rows: &[&str], strict: bool) -> bool {
    for (k, row) in rows.iter().enumerate() {
        let mut dim = false;
        let mut text = String::new();
        for m in ansi_tokens().scan(row) {
            if m.groups.len() == 3 {
                if !dim {
                    text.push_str(m.get(2))
                }
            } else if m.groups.len() == 2 {
                for p in m.get(1).split([';', ':']) {
                    match p {
                        "2" => dim = true,
                        "0" | "22" | "" => dim = false,
                        _ => {}
                    }
                }
            }
        }
        if strict
            && k == 0
            && re!(r"^❯\s+P$").test(text.trim())
            && re!(r"\x1b\[7m(?:\x1b\[[\d;]*m)*P\x1b\[(?:0;)?2mress up to edit queued messages")
                .test(row)
        {
            continue;
        }
        if !strict {
            text = text.replace('│', " ")
        }
        let mut t = text.trim();
        if k == 0 || !strict {
            if let Some(m) = re!(r"^[❯>!](\s|$)").find(t) {
                t = t[m.end..].trim()
            }
        }
        if !t.is_empty() {
            return true;
        }
    }
    false
}
fn indent(r: &str) -> usize {
    r[..r.len() - r.trim_start().len()].encode_utf16().count()
}
fn tidy(s: &str) -> String {
    let s = s
        .trim_end()
        .trim_end_matches(['│', '╮', '╯', '╰', '╭'])
        .trim_start();
    s.strip_prefix('│').unwrap_or(s).trim().into()
}
fn num_opt() -> &'static Pattern {
    re!(r"^(\s*)([❯›▶>])?(\s*)(\d+)\.\s+(.*?)\s*$")
}
fn cursor(r: &str) -> Option<&str> {
    re!(r"^(\s*)❯\s+(\S.*?)\s*$").find(r).map(|x| x.get(2))
}
#[derive(Default)]
pub struct Options {
    pub options: Vec<MenuOption>,
    pub first: Option<usize>,
    pub headings: Vec<usize>,
}
pub fn menu_options(raw: &[&str], ansi: Option<&[&str]>) -> Options {
    let block: Vec<_> = raw
        .iter()
        .map(|r| re!(r"^(\s*)[↑↓](?=\s)").replace(r, |m| format!("{} ", m.get(1))))
        .collect();
    let mut run = Options::default();
    for (i, r) in block.iter().enumerate() {
        let Some(m) = num_opt().find(r) else { continue };
        let Ok(n) = m.get(4).parse::<usize>() else {
            continue;
        };
        if n == 1 {
            run.options.clear();
            run.first = Some(i)
        }
        if n == run.options.len() + 1 {
            run.options.push(MenuOption {
                n: Some(n),
                text: tidy(m.get(5)),
                cursor: !m.get(2).is_empty(),
            })
        }
    }
    if run.options.len() >= 2 && run.options.iter().any(|o| o.cursor) {
        return run;
    }
    let Some(ci) = block.iter().rposition(|s| cursor(s).is_some()) else {
        return Options::default();
    };
    let column = |r: &str, label: &str| r[..r.find(label).unwrap()].encode_utf16().count();
    let col = column(&block[ci], cursor(&block[ci]).unwrap());
    let at = |r: &str| indent(r) == col || cursor(r).is_some_and(|label| column(r, label) == col);
    let mut first = ci;
    for i in (0..ci).rev() {
        let r = &block[i];
        if r.trim().is_empty() {
            continue;
        }
        if at(r) {
            first = i
        } else if indent(r) < col {
            break;
        }
    }
    let mut out = Options::default();
    let mut prev = None;
    for (i, r) in block.iter().enumerate().skip(first) {
        if r.trim().is_empty() {
            continue;
        }
        if at(r) {
            let cur = cursor(r);
            if cur.is_none() {
                if let Some((bold, coloured)) = ansi
                    .filter(|a| a.len() == block.len())
                    .and_then(|a| row_style(a[i]))
                {
                    if bold || coloured && prev != i.checked_sub(1) {
                        out.headings.push(i);
                        continue;
                    }
                }
            }
            out.options.push(MenuOption {
                n: None,
                text: tidy(cur.unwrap_or(r)),
                cursor: cur.is_some(),
            });
            out.first.get_or_insert(i);
            prev = Some(i)
        } else if indent(r) < col {
            break;
        }
    }
    if out.options.len() >= 2 {
        out
    } else {
        Options::default()
    }
}

pub fn usage_notice(r: &str) -> bool {
    re!(r"Usage limit reached|Continuing automatically at|/usage-credits|^\s*to continue now\s*$")
        .test(r)
}
fn menu_top(r: &str) -> bool {
    re!(r"^\s*(?:▔{8,}|[─━]{20,})(?:\s.*)?$").test(r)
}
fn rows(s: &str) -> Vec<&str> {
    s.strip_suffix('\n').unwrap_or(s).split('\n').collect()
}
pub fn screen_facts(visible: &str, ansi: Option<&str>, st: &Regions, strict: bool) -> ScreenFacts {
    let rs: Vec<_> = rows(visible).into_iter().map(str::trim_end).collect();
    let ansi = ansi.map(rows).filter(|a| a.len() == rs.len());
    let mut f = ScreenFacts::default();
    if st.has_input_box {
        f.usage_notice = rs.iter().any(|r| usage_notice(r));
        if let Some(a) = ansi {
            let mut idx = rs.iter().enumerate().rev().filter(|(_, r)| rule(r));
            if let (Some((bot, _)), Some((top, _))) = (idx.next(), idx.next()) {
                f.input_typed = Some(input_typed(
                    &a[top + 1..bot]
                        .iter()
                        .map(|s| s.trim_end())
                        .collect::<Vec<_>>(),
                    strict,
                ))
            }
        }
        return f;
    }
    let ne: Vec<_> = rs
        .iter()
        .enumerate()
        .filter_map(|(i, r)| (!r.is_empty()).then_some(i))
        .collect();
    if ne.is_empty() {
        return f;
    }
    let tail = last(&ne, 30)
        .iter()
        .map(|&i| rs[i])
        .collect::<Vec<_>>()
        .join("\n");
    let refusal = re!(r"(?m)^(❯ |  )[0-9]\. Switch automatically").test(&tail)
        && re!(r"(?m)^(❯ |  )[0-9]\. Stay on (Opus|Fable|Sonnet)").test(&tail)
        && re!(r"(?im)^ {0,4}Enter to select .*Esc to cancel").test(&tail)
        || re!(r"(?m)^ {0,4}Session paused").test(&tail)
            && re!(r"(?m)^ {0,4}(❯ +)?[0-9]\. Switch to (Opus|Fable|Sonnet|Haiku)").test(&tail)
            && re!(r"(?m)^ {0,4}(❯ +)?[0-9]\. Edit prompt and retry").test(&tail);
    let confirm = re!(r"(?m)^ {0,4}(Switch model\?|Change effort level\?)").test(&tail)
        && re!(r"(?i)❯\s*1\.\s*Yes").test(&tail)
        && re!(r"(?i)No,\s*go\s*back").test(&tail);
    let footer=last(&ne,12).iter().rev().copied().find(|&i|indent(rs[i])<=8&&re!(r"\b[Ee]sc to (cancel|exit|go back|close)\b|\b[Ee]nter to (confirm|select|set|continue)\b|\benter confirm\b|\besc not now\b").test(rs[i]));
    if footer.is_none() && !refusal && !confirm {
        return f;
    }
    let mut end = footer.unwrap_or(ne[ne.len() - 1] + 1);
    if let Some(i) = footer.and_then(|k| ne.iter().rev().copied().find(|&j| j < k)) {
        if re!(r"^\s*(·|↑/↓|←/→)").test(rs[i]) && !num_opt().test(rs[i]) {
            end = i
        }
    }
    let mut from = end.saturating_sub(40);
    if let Some(j) = rs[..end].iter().rposition(|r| menu_top(r)) {
        from = from.min(j)
    }
    let win = &rs[from..end];
    let a = ansi.as_ref().map(|a| &a[from..end]);
    let above = |i: usize| {
        win[..i]
            .iter()
            .rposition(|r| menu_top(r))
            .map_or(0, |i| i + 1)
    };
    let mut opts = menu_options(win, a);
    let start = if opts.options.first().is_some_and(|x| x.n.is_some()) {
        above(opts.first.unwrap())
    } else {
        let start = above(win.len());
        opts = menu_options(&win[start..], a.map(|a| &a[start..]));
        opts.first = opts.first.map(|i| i + start);
        for i in &mut opts.headings {
            *i += start
        }
        start
    };
    let stop = opts.first.unwrap_or(win.len());
    let mut q = vec![];
    let mut i = start;
    while i < stop {
        let r = win[i];
        if r.trim_start().starts_with("╭─") {
            if let Some(j) = (i + 1..stop).find(|&j| win[j].trim_start().starts_with("╰─")) {
                i = j + 1;
                continue;
            }
        }
        if !opts.headings.contains(&i) && !r.is_empty() && !re!(r"^\s*[─━╌┄▔]{8,}\s*$").test(r)
        {
            let s = tidy(r);
            if !s.is_empty() {
                q.push(s)
            }
        }
        i += 1
    }
    f.menu_open = true;
    f.question = q.join("\n");
    f.options = opts.options;
    let rate = re!(r"Stop and wait|Switch to usage credits|Upgrade your plan");
    f.menu_kind = if refusal {
        Some("refusal_fallback")
    } else if confirm {
        Some("switch_confirm")
    } else if (rate.test(&f.question) || f.options.iter().any(|o| rate.test(&o.text)))
        && footer.is_some_and(|i| re!(r"(?i)Esc.*cancel|Enter.*confirm").test(rs[i]))
    {
        Some("usage_limit_options")
    } else if f.question.contains("Resume session") {
        Some("resume_picker")
    } else {
        None
    };
    f
}

fn notice(r: &str) -> bool {
    re!(r"^\s{16,}\S|You've used \d+% of your").test(r)
}
fn hashed_line(r: &str) -> String {
    if act(r) {
        return if compact(r) {
            "<activity line: compacting>"
        } else {
            "<activity line>"
        }
        .into();
    }
    let s = if glyph(r) {
        re!(r"^\s*[*·✢✳✶✻✽]").sub(r, "✻")
    } else {
        r.into()
    };
    squash(&re!(r"\d+(?:[.,:]\d+)*").sub(&s, "#"))
}
fn hash_rows(rows: &[String]) -> Vec<String> {
    let mut lines = Vec::new();
    let mut it = rows.iter();
    let depth = |r: &str| r.matches('(').count() as i32 - r.matches(')').count() as i32;
    while let Some(l) = it.next() {
        if notice(l) {
            continue;
        }
        if act(l) {
            let mut d = depth(l);
            for _ in 0..2 {
                if d <= 0 {
                    break;
                }
                if let Some(next) = it.next() {
                    d += depth(next)
                }
            }
        }
        lines.push(hashed_line(l));
    }
    lines
}
impl Parts {
    pub fn hash_lines(&self) -> Vec<String> {
        let f = &self.st.found_by_program;
        let c = self.st.counted_by_program;
        let mut out = vec![
            if self.st.has_input_box {
                "box"
            } else {
                "nobox"
            }
            .into(),
            json!([
                f.live_activity_line.is_some(),
                f.finished_marker_comes_after_it,
                f.tool_running_line,
                f.esc_to_interrupt,
                f.limit_message_is_latest_output,
                f.interrupted_is_latest_output
            ])
            .to_string(),
            json!([c.running_agents, c.shells, c.monitors, c.background_tasks]).to_string(),
        ];
        let above = hash_rows(&self.above);
        if self.st.has_input_box {
            out.extend_from_slice(last(&above, 2));
            out.push("—below—".into());
            for r in &self.below {
                if notice(r) {
                    continue;
                }
                out.push(
                    re!(r"^\s*◯\s+(\S+)")
                        .find(r)
                        .map_or_else(|| hashed_line(r), |m| format!("◯ {}", m.get(1))),
                )
            }
        } else {
            out.extend(above)
        }
        out
    }
    pub fn screen_hash(&self) -> String {
        hash(&self.hash_lines().join("\n"), false)
    }
    pub fn raw_hash(&self) -> String {
        let r = &self.st;
        hash(
            &json!([
                r.above_input_box,
                r.input_box,
                r.below_input_box,
                r.screen_bottom
            ])
            .to_string(),
            false,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::super::pane::strip_ansi;
    use super::*;
    const LINE: &str = "────────────────────";
    fn parts(top: &str, foot: &str) -> Parts {
        region_parts(&format!("{top}\n{LINE}\n❯\n{LINE}\n{foot}"))
    }
    fn read(s: &str) -> ScreenFacts {
        let plain = strip_ansi(s);
        screen_facts(&plain, Some(s), &region_parts(&plain).st, false)
    }
    #[test]
    fn last_output_and_activity() {
        let p = parts(
            "esc to interrupt\n✻ Compacting…\n✻ Worked for 2s · done 1:37 AM",
            "",
        );
        assert_eq!(screen_activity(&p.st), (false, false));
        let p=parts("Interrupted · What should Claude do instead?\n✻ Worked for 2s · done 1:37 AM\n← sender","2 shells 4 monitors 1 background task\n◯ worker");
        assert_eq!(
            p.st.found_by_program.interrupted_is_latest_output,
            Some(false)
        );
        assert_eq!(p.st.found_by_program.limit_message_is_latest_output, None);
        assert_eq!(
            p.st.counted_by_program,
            Counted {
                shells: 2,
                monitors: 4,
                background_tasks: 1,
                running_agents: 1
            }
        );
        let p = region_parts("ran 1 shell command\n✻ Waiting for 3 background agents");
        assert_eq!(p.st.counted_by_program.running_agents, 3);
        assert_eq!(p.st.counted_by_program.shells, 0);
        assert_eq!(
            parts(
                "You've hit your weekly limit\n✻ Worked for 2s · done 1:37 AM\n❯ /model",
                ""
            )
            .st
            .found_by_program
            .limit_message_is_latest_output,
            Some(true)
        );
    }
    #[test]
    fn input_and_trust() {
        let idle = format!("{LINE}\n❯ \x1b[2msuggestion\x1b[0m\n{LINE}");
        assert_eq!(read(&idle).input_typed, Some(false));
        assert_eq!(
            read(&idle.replace("suggestion", "\x1b[22mwrite this")).input_typed,
            Some(true)
        );
        assert_eq!(
            screen_facts(&idle, None, &region_parts(&idle).st, false).input_typed,
            None
        );
        assert!(!input_typed(
            &["❯ \x1b[7mP\x1b[0;2mress up to edit queued messages"],
            true
        ));
        assert!(input_typed(&["❯", "│"], true));
        assert!(!input_typed(&["❯", "│"], false));
        let f = read("Trust?\n  No, exit\n❯ Yes, I trust this folder\nEnter to select");
        assert_eq!(
            json!(f.options),
            json!([{"n":null,"text":"No, exit","cursor":false},{"n":null,"text":"Yes, I trust this folder","cursor":true}])
        );
    }
    #[test]
    fn tall_picker_filters_headings() {
        let s=format!("❯ /resume\n▔▔▔▔▔▔▔▔\nResume session\n╭───╮\n│ ⌕ Search… │\n╰───╯\n  \x1b[1mproject\x1b[0m\n❯ first\n{}↓ last\nEnter to confirm","  session\n".repeat(42));
        let f = read(&s);
        assert_eq!(f.question, "Resume session");
        assert_eq!(f.menu_kind, Some("resume_picker"));
        assert_eq!(f.options.len(), 44);
        assert_eq!(f.options.last().unwrap().text, "last");
        assert_eq!(row_style("\x1b[38;2;1;2;22mA"), Some((false, true)));
    }
    #[test]
    fn menu_kinds() {
        let f = read("Select model\n❯ 1. a\n  2. b\n  3. c\n  4. d\n  5. e\nEsc to cancel");
        assert!(f.menu_open && f.options[0].cursor);
        assert_eq!(f.question, "Select model");
        assert_eq!(f.menu_kind, None);
        assert_eq!(f.options.len(), 5);
        assert_eq!(
            read("Session paused\n❯ 1. Switch to Opus\n  2. Edit prompt and retry").menu_kind,
            Some("refusal_fallback")
        );
        assert_eq!(read("❯ 1. Switch automatically\n  2. Stay on Opus\nEnter to select · Esc to cancel\n1 task").menu_kind,Some("refusal_fallback"));
        assert_eq!(
            read("Switch model?\n❯ 1. Yes\n  2. No, go back").menu_kind,
            Some("switch_confirm")
        );
        assert_eq!(
            read("Stop and wait\nEsc to cancel").menu_kind,
            Some("usage_limit_options")
        );
        let f = read(&format!(
            "{LINE}\n❯\n{LINE}\nUsage limit reached · Esc to cancel"
        ));
        assert!(f.usage_notice && !f.menu_open);
    }
    #[test]
    fn stable_keys() {
        let a = parts("✳ Thinking… (2s)", "1 shell");
        let b = parts("✶ Working… (3s)", "1 shell");
        assert_eq!(a.screen_hash(), b.screen_hash());
        assert_ne!(a.raw_hash(), b.raw_hash());
        assert_ne!(
            a.screen_hash(),
            parts("✶ Compacting… (3s)", "1 shell").screen_hash()
        );
        assert_ne!(
            a.screen_hash(),
            parts("✳ Thinking… (2s)", "2 shells").screen_hash()
        );
        assert_eq!(hash("abc", false), "a9993e364706816a");
        assert_eq!(hash("abc", true), "ba7816bf8f01");
    }
}
