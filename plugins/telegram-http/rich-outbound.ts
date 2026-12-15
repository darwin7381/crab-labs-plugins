// Telegram interprets $…$ and $$…$$ as math. Escape only the rich_message payload,
// so the Onsen source and the plain fallback keep the author's Markdown.
export function telegramRichMessage(markdown: string): { markdown: string } {
  if (!markdown.includes('$')) return { markdown }

  const out: string[] = []
  const paragraph: string[] = []
  function flushParagraph() {
    if (!paragraph.length) return
    // Skip existing escapes and code spans (equal-length backtick runs, possibly
    // across lines). An unmatched run is literal and must not hide later dollars.
    const tokens = /\\[\\`$]|(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)|`+|\$/g
    out.push(paragraph.join('\n').replace(tokens, token => token === '$' ? '\\$' : token))
    paragraph.length = 0
  }

  let fence = ''
  for (const line of markdown.split('\n')) {
    const [, run, info = ''] = /^[ \t]*(`{3,}|~{3,})(.*)/.exec(line) ?? []
    if (fence) {
      if (run?.startsWith(fence) && !info.trim()) fence = ''
    } else {
      // A backtick in the info string rules out a backtick fence (e.g. ```$x```).
      if (run && (run[0] === '~' || !info.includes('`'))) fence = run
      else if (line.trim()) {
        paragraph.push(line)
        continue
      }
      flushParagraph()
    }
    out.push(line)
  }
  flushParagraph()
  return { markdown: out.join('\n') }
}
