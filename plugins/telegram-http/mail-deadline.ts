/** A body's deadline is for scheduling the read. Keep the sender's text and reply policy intact. */
export type BodyDeadline = { phrase: string; at: string; zone?: string }
export type MailClock = {
  body?: string; sent_at?: string; created_at?: string; deadline?: string | number | null
  sender_tz?: string; sender_timezone?: string; timezone?: string; tz?: string
}

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const BODY_LIMIT = 8192

// Keep a separator where material was removed. "by" and a time on opposite sides of a quote aren't one instruction.
function prose(body: string): string {
  const lines: string[] = []
  let fence = ''
  for (const line of body.split(/\r?\n/)) {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      if (mark?.startsWith(fence) && line.trim() === mark) fence = ''
      continue
    }
    if (mark && !line.trim().slice(mark.length).includes(mark)) { fence = mark; continue }
    if (/^(?:\s*[>＞]| {4}|\t)/.test(line)) continue
    if (/^\s*(?:On .+ wrote:|[-—]*\s*(?:Original Message\b|(?:Begin )?Forwarded message\b|轉寄|转寄|轉發郵件|转发邮件))/i.test(line)) break
    lines.push(line)
  }
  const text = lines.join('\n')
    .replace(/<(blockquote|pre|code)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, '\0')
    .replace(/(`+)[\s\S]*?(?:\1|$)/g, '\0')
  // Nested quotations and apostrophes in contractions must not end a quotation early.
  const close: Record<string, string> = { '「': '」', '『': '』', '“': '”', '‘': '’', '"': '"', "'": "'" }
  const stack: string[] = [], parts: string[] = []
  let start = 0
  for (const match of text.matchAll(/\\.|["'「」『』“”‘’]/g)) {
    const mark = match[0], i = match.index!
    if ((mark === "'" || mark === '’') && /\w/.test(text[i - 1] ?? '') && (!stack.length || /\w/.test(text[i + 1] ?? ''))) continue
    if (stack.at(-1) === mark) {
      stack.pop()
      if (!stack.length) start = i + 1
    } else if (close[mark]) {
      if (!stack.length) parts.push(text.slice(start, i))
      stack.push(close[mark]!)
    }
  }
  if (!stack.length) parts.push(text.slice(start))
  return parts.join('\0')
}

const chineseDigits = '零一二三四五六七八九'
function quantity(s: string): number {
  if (/^(?:an?|one)$/i.test(s)) return 1
  if (s === '半' || /^half\b/i.test(s)) return 0.5
  if (Number.isFinite(Number(s))) return Number(s)
  const [tens, ones] = s.replace('兩', '二').replace('两', '二').split('十')
  return ones === undefined ? chineseDigits.indexOf(tens!) : (tens ? chineseDigits.indexOf(tens) : 1) * 10 + chineseDigits.indexOf(ones)
}

const zhRelative = /(?<![\d.\-])([0-9]+(?:\.[0-9]+)?|半|[一二兩两三四五六七八九]?十[一二三四五六七八九]?|[一二兩两三四五六七八九])[ \t]*(分[鐘钟]?|(?:[個个]半?)?小[時时]半?)[ \t]*(?:之?[內内後后]|之前(?=回)|(?=交(?:付|件|第|稿)|回報|回覆))/g
const duration = /(\d+(?:\.\d+)?|an?|one|half(?:[ \t]+an?)?)[ \t]*(minutes?|mins?|m|hours?|hrs?|h)\b/
const enRelative = new RegExp(/\b(?:within|in)[ \t]+(?:the next[ \t]+)?/.source + duration.source, 'gi')
const fromNow = new RegExp(/\b/.source + duration.source + /[ \t]+from now\b/.source, 'gi')
// Limit a cue to the same clause as the time. The next clause may be about a different task.
function requested(text: string, m: RegExpMatchArray, kind: 'duration' | 'clock' | 'cutoff' = 'duration'): boolean {
  const i = m.index!, end = i + m[0].length
  const boundary = /[\0\n。！？!?；;，,]|\.(?:\s|$)/
  const left = text.slice(Math.max(0, i - 48), i).split(boundary).at(-1)!.trim()
  const right = text.slice(end, end + 32).split(boundary)[0]!.trim()
  if (/昨天|昨日|過去|过去|最近|每|已|完成|\b(?:yesterday|in the last|finished|ran|took|completed|moved)\b/i.test(left)
      || /^(?:已|都已|完成了|的|我|每)/.test(right)) return false
  // "I need it in ..." asks the reader for something. "I'll reply in ..." is the sender's ETA.
  if (/幫我|帮我|給我|给我|\b(?:needs?\b(?!\s+to\b)|(?:can|could) (?:I|we) (?:get|have)\b)/i.test(left) || /^(?:要用|需要)/.test(right)) return true
  if (/我(?:們|们|方|這邊)?\s*(?:會|会|將|将|在|會在|可以|預計)?$|\b(?:I|we|my|our)\b/i.test(left)) return false
  if (kind === 'cutoff' || (kind === 'clock' && !left && !right)) return true
  return /請|请|麻煩|麻烦|需要|要在|務必|期限|截止|盡快|儘快|\b(?:please|by|before|due|deadline|asap|you must|can you|could you|reply|respond|submit|send|deliver|report)\b/i.test(left)
    || /^(?:要|處理|处理|給我|给我|請|请|麻煩|麻烦|先?交(?:付|件|第|稿)|回[我覆复報报答]|答覆|盡快|儘快|asap\b|please\b)/i.test(right)
    || (!left && /^within\b/i.test(m[0]))
}
// A bounded token, even for a long path or a word with no slash. Intl validates the name.
const zonePattern = /(?:UTC|GMT)?[+\-]\d{1,2}(?::?\d{2})?|UTC|GMT|PST\b|Z\b|[A-Za-z_]{1,32}(?:\/[A-Za-z0-9_+\-]{1,32}){1,3}(?![\w/])|[台臺]北時間|Taipei time/
const clockPattern = new RegExp(
  /(?<![\w:])(?:(?<cue>by\b|before\b|due\b|deadline\b|期限|截止)[ \t]*[：:]?[ \t]*)?(?:(?<day>today\b|tomorrow\b|今天|今日|明天)[ \t]*)?/.source
  + '(?:(?<before>' + zonePattern.source + ')[ \\t]*)?'
  + /(?:(?<period>上午|早上|中午|下午|晚上)[ \t]*)?/.source
  + '(?:' + /(?<noon>noon)\b|(?<hour>[01]?\d|2[0-3]|十[一二]?|[一二兩两三四五六七八九])/.source
  + /(?:[:：](?<minute>[0-5]\d)(?![\d:])|[ \t]*[點点](?:[ \t]*(?<half>半)|[ \t]*(?<mins>[0-5]?\d)[ \t]*分)?|(?=[ \t]*(?:am|pm)\b))/.source
  + /(?:[ \t]*(?<ampm>am|pm)\b)?/.source + ')'
  + '(?:[ \\t]*[(（]?(?<after>' + zonePattern.source + ')[)）]?)?'
  + /(?:[ \t]*(?<suffix>之?前|以前))?(?:[ \t]+(?<dayAfter>today|tomorrow)\b)?/.source, 'gi')

// Work in the sender's calendar day even across midnight. Convert wall time back to UTC using the offset
// at the requested time (which can differ from the offset at sending across a daylight-saving transition).
function wallClock(zone: string): (ms: number) => number {
  if (/^PST$/i.test(zone)) zone = '-08:00'
  const fixed = /^(?:UTC|GMT)?([+\-])(\d{1,2})(?::?(\d{2}))?$/i.exec(zone)
  let wall: (ms: number) => number
  if (fixed) {
    const h = Number(fixed[2]), m = Number(fixed[3] ?? 0)
    if (h > 14 || m > 59 || (h === 14 && m)) return () => NaN
    const delta = (fixed[1] === '-' ? -1 : 1) * (60 * h + m) * MINUTE
    wall = ms => ms + delta
  } else if (/^(?:UTC|GMT|Z)$/i.test(zone)) wall = ms => ms
  else {
    let fmt: Intl.DateTimeFormat
    try {
      fmt = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    } catch { return () => NaN }
    wall = ms => {
      const p = Object.fromEntries(fmt.formatToParts(ms).map(part => [part.type, Number(part.value)]))
      return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute)
    }
  }
  return wall
}

function clockTime(sent: number, zone: string, day: string, hour: number, minute: number, sender: string): number {
  const wall = wallClock(zone)
  // A bare explicit zone may still be on yesterday's date (e.g. 10:00 Taipei, by 14:30 PST).
  // Never roll a past clock forward just because it has already passed.
  let date = Math.floor(wall(sent) / DAY)
  if (!day && zone !== sender) date = Math.max(date, Math.floor(wallClock(sender)(sent) / DAY))
  if (/^(?:明天|tomorrow)$/i.test(day)) date++
  const goal = date * DAY + (hour * 60 + minute) * MINUTE
  let utc = goal
  for (let i = 0; i < 3; i++) {
    const delta = goal - wall(utc)
    if (!delta) return utc
    utc += delta
  }
  return NaN // no such local time
}

export function parseMailDeadline(body: string, sent: number, senderZone?: string): BodyDeadline | undefined {
  if (!body || !Number.isFinite(sent)) return
  const text = prose(body.slice(0, BODY_LIMIT))
  const sender = senderZone || (/\p{Script=Han}/u.test(text) ? 'Asia/Taipei' : process.env.LANES_TZ || 'Asia/Taipei')
  const clocks = new Set<string>()
  let first = Infinity, parsed: BodyDeadline | undefined
  function consider(phrase: string, ms: number, zone?: string, allowElapsed = false) {
    if (!((allowElapsed || ms > sent) && ms < first && Math.abs(ms) <= 8.64e15)) return
    first = ms
    parsed = { phrase: phrase.trim(), at: new Date(ms).toISOString(), ...(zone ? { zone } : {}) }
  }
  for (const re of [zhRelative, enRelative, fromNow]) for (const m of text.matchAll(re)) {
    if (!requested(text, m)) continue
    const n = quantity(m[1]!) + (m[2]!.includes('半') ? 0.5 : 0)
    if (n > 0) consider(m[0], sent + n * (/^h|小/i.test(m[2]!) ? 60 : 1) * MINUTE)
  }
  for (const m of text.matchAll(clockPattern)) {
    const { cue, day, before, period, hour, minute, half, mins, noon, ampm, after, suffix, dayAfter } = m.groups!
    const short = minute == null
    if (before && after) continue
    if (cue || suffix) {
      if (short && !requested(text, m, 'cutoff')) continue
    } else if (!short || !(period || ampm || noon) || !requested(text, m, 'clock')) continue
    const explicit = before ?? after
    const zone = explicit && /^(?:[台臺]北|Taipei time)/i.test(explicit) ? 'Asia/Taipei' : explicit || sender
    let h = noon ? 12 : quantity(hour!)
    if (period || ampm) {
      if (h < 1 || h > 12) continue
      const pm = period === '中午' ? h === 12 || h < 6 : /^(?:下午|晚上|pm)$/i.test(period ?? ampm!)
      h = period === '晚上' && h === 12 ? 24 : h % 12 + (pm ? 12 : 0)
    }
    // Bound expensive time-zone conversions even for a list of distinct invalid zones.
    if (clocks.has(m[0])) continue
    if (clocks.size >= 32) break
    clocks.add(m[0])
    // A short clock like "今天 1 點前" can mean an imminent afternoon
    // cutoff or an overdue one. Keep the earlier reading rather than roll it forward.
    const date = day ?? dayAfter ?? ''
    const minutes = half ? 30 : Number(minute ?? mins ?? 0)
    consider(m[0], clockTime(sent, zone, date, h, minutes, sender), zone, short)
  }
  return parsed
}

/** A numeric mailbox deadline is in hours. */
export function deadlineMs(field: MailClock['deadline'], sent: number): number {
  return typeof field === 'number' || /^-?\d+(?:\.\d+)?$/.test(String(field)) ? sent + Number(field) * 3600_000 : Date.parse(String(field ?? ''))
}

// The archive, router and card reader see separate copies of an envelope. Cache misses too.
const recent = new Map<string, BodyDeadline | undefined>()
/** Preserve the original field (including its wire type) unless the body is earlier. */
export function mailTiming(mail: MailClock, received: number) {
  const stamp = mail.sent_at || mail.created_at || ''
  const start = Date.parse(stamp)
  const sent = Number.isFinite(start) ? start : received
  const zone = [mail.sender_tz, mail.sender_timezone, mail.timezone, mail.tz].find(s => typeof s === 'string' && s) || /[+\-]\d\d:?\d\d$/.exec(stamp)?.[0]
  const body = typeof mail.body === 'string' ? mail.body.slice(0, BODY_LIMIT) : ''
  const key = JSON.stringify([sent, zone, process.env.LANES_TZ, body])
  if (!recent.has(key)) {
    if (recent.size >= 128) recent.delete(recent.keys().next().value!)
    recent.set(key, parseMailDeadline(body, sent, zone))
  }
  const parsed = recent.get(key)
  const field = mail.deadline
  const ms = deadlineMs(field, sent)
  const earlier = parsed && (!Number.isFinite(ms) || Date.parse(parsed.at) < ms)
  return { deadline: earlier ? parsed.at : field, deadline_ms: earlier ? Date.parse(parsed.at) : ms, body_deadline: parsed }
}

/** Send only the scheduling facts to the router, even when the original full mail is longer than its notice. */
export function mailReadTime(mail: MailClock, received: number) {
  const { deadline_ms, body_deadline } = mailTiming(mail, received)
  return { read_by: Math.abs(deadline_ms) <= 8.64e15 ? new Date(deadline_ms).toISOString() : undefined, body_deadline }
}
