// Inbound-entity expansion (1.19.0, 2026-08-10 — Joey hit it live, relayed via Lily).
// Telegram carries formatting as (text, entities[]) pairs; forwarding the visible
// text alone loses any entity payload that isn't printed. The painful case:
// TG-desktop pastes render links as display-text + hidden URL (text_link) — the
// bridge forwarded only the display text, so the agent lost every URL in an
// 11-link document list and the boss had to re-paste. Expand hidden-payload
// entities inline as [label](target) so channel text is self-contained.
//
// Only entity types whose payload is INVISIBLE in the visible text are expanded:
//   text_link    → [label](url)
//   text_mention → [label](tg://user?id=N)   (mention of a user with no @username)
// url / mention / hashtag / bold / … are left alone — their text already says
// everything; expanding them would only duplicate content.
//
// Entity offset/length are UTF-16 code units (Bot API spec) — the same unit JS
// string indexing uses, so direct slicing is emoji/astral-safe, no conversion.

export type InboundEntity = {
  type: string
  offset: number
  length: number
  url?: string
  user?: { id: number }
}

/** A Telegram command addresses a bot in the first token. Its arguments keep their original text. */
export function telegramCommand(text: string): { name: string; target?: string; text: string } | undefined {
  const trimmed = text.trim()
  const head = /^(\/[a-z][\w-]*)(?:@([a-z0-9_]+))?(?=\s|$)/i.exec(trimmed)
  if (!head) return
  const name = head[1]!.toLowerCase()
  return { name, target: head[2], text: name + trimmed.slice(head[0].length) }
}

/** The owner's rule (12-29, Joey TG 11156: 「/clear 之類的明明有幾個是…」 cleared Sonn's main and the sentence never reached it): a person's
 *  text is a command only when the whole text is the command, or the command takes an argument and the argument parses. A sentence that
 *  starts with a command's word is the person's message and goes on to the session as written.
 *   - no argument, ever: BARE_ONLY (the text must be the command alone, or command@bot)
 *   - one argument of a known shape: ARGUMENT (bare is a command too: /model and /resume open their pickers, /main prints its usage)
 *   - anything after it is its own business (/input <keys for the pane>, /lanes <its subcommands>, a roamer's /roam): not judged here */
const BARE_ONLY: ReadonlySet<string> = new Set(['/clear', '/agents', '/mcp', '/help', '/init', '/compact', '/codexgate', '/sigint', '/stop', '/cancel',
  '/restart', '/kill-stuck', '/kill_stuck', '/status', '/start', '/resume_list', '/sessions', '/list', '/resume_previous', '/roam_status', '/whoami'])
const ARGUMENT: Readonly<Record<string, RegExp>> = {
  '/model': /^[A-Za-z0-9][A-Za-z0-9._:[\]-]*$/,          // one model id or alias: claude-fable-5-2, opus, sonnet[1m]
  '/effort': /^[A-Za-z]+$/,                              // one level: low, medium, high, xhigh, max, auto
  '/resume': /^[A-Za-z0-9][A-Za-z0-9._:-]*$/,            // a number of /resume_list, a session id, a session name
  '/main': /^renew$/i,
}
export function commandBySyntax(text: string): boolean {
  const c = telegramCommand(text)
  if (!c) return false
  const args = c.text.slice(c.name.length).trim()
  if (!args) return true
  if (BARE_ONLY.has(c.name)) return false
  const shape = ARGUMENT[c.name]
  return shape ? shape.test(args) : true
}
export function clearCommand(text: string): boolean {
  return telegramCommand(text)?.name === '/clear' && commandBySyntax(text)
}

export function expandHiddenEntities(text: string, entities?: readonly InboundEntity[]): string {
  if (!text || !entities?.length) return text
  const hidden = entities
    .filter(e => (e.type === 'text_link' && e.url) || (e.type === 'text_mention' && e.user))
    .sort((a, b) => a.offset - b.offset)
  if (hidden.length === 0) return text
  let out = ''
  let pos = 0
  for (const e of hidden) {
    if (e.offset < pos) continue // overlapping entities — first one wins
    if (e.offset + e.length > text.length) continue // malformed offsets — skip rather than slice garbage
    const label = text.slice(e.offset, e.offset + e.length)
    const target = e.type === 'text_link' ? e.url! : `tg://user?id=${e.user!.id}`
    out += text.slice(pos, e.offset)
    // Some clients emit text_link whose label IS the url — [x](x) adds nothing.
    out += label === target ? label : `[${label}](${target})`
    pos = e.offset + e.length
  }
  return out + text.slice(pos)
}
