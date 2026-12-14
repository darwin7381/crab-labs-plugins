// The journal keeps a separate event, delivery and (in take mode) claim for each source.
// Group only the text the main sees, after verifying which rows it can actually receive.
import { parseMailDeadline } from './mail-deadline.ts'
import type { Row } from './lanes-state.ts'

export type Handoff = {
  urgency: 'now' | 'can_wait'
  at: number
  deadline?: number
  peer: string
  key: string
  source: string
}
export type WakeCounts = { hour: number; last_10m: number }
const MINUTE = 60_000
const HOUR = 60 * MINUTE
export const MERGE_MS = 5 * MINUTE
export const idleDelay = (w: WakeCounts): number => (w.last_10m >= 3 || w.hour >= 12 ? 15 : 5) * MINUTE
export const wakeLine = (w: WakeCounts): string => `交接喚醒主線 本小時 ${w.hour} 次，近 10 分鐘 ${w.last_10m} 次`

export function wakeCounts(times: number[], now: number): WakeCounts {
  const start = Math.floor(now / HOUR) * HOUR
  let hour = 0, last_10m = 0
  for (const t of times) if (t <= now) {
    if (t >= start) hour++
    if (t > now - 10 * MINUTE) last_10m++
  }
  return { hour, last_10m }
}

const label = (s: unknown) => typeof s === 'string' ? s.trim().replace(/\s+/g, ' ') : ''
type Origin = { peer: string; source: string; key: string; deadline?: string; kind?: string; failed?: boolean; waiting?: boolean }

// An alert, a Call or a scheduled run can all deliver an ordinary result. Use the
// handover itself, not keywords in the original request, to decide what is still pending.
function laneUrgency(text: string, origin: Origin, due: number, at: number): Handoff['urgency'] {
  if (!text) return 'now' // legacy client without a classifiable handover
  if (due <= at + HOUR || origin.failed || origin.waiting || /^(?:critical|failure|failed|stop|stopped|wd_stall|wd_down)$/.test(origin.kind ?? '')) return 'now'
  const facts = text.replace(/(?:沒有|未發生|無|零|0\s*次?)\s*(?:失敗|故障|異常)|(?:沒有人|無人|沒人)在等(?:待)?|(?:沒有|不涉及)\s*(?:實盤|真錢|動錢)|\b(?:no|zero|0)\s+(?:failures?|errors?|real money|one (?:is )?waiting)\b/gi, '')
  const failure = /失敗|故障|掛了|中斷|已停|停機|停掉|停止|停損|停單|停用|緊急停|壞了|打不開|做不了|被擋|\b(?:failed|failures?|blocked|outage|crashed|service (?:is )?down|stop|stopped|halt|halted)\b/i
  const money = /動錢|真錢|真單|實盤|實單|下單|付款|轉帳|匯款|出金|扣款|\b(?:real[- ]money|live (?:order|trade|funds)|transfer funds|payment|withdrawal|wire transfer)\b/i
  const waiting = /有人等|在等(?:待)?(?:你|我|回|答|決|確認|主線|Joey)|(?:有人|客戶|對方|Joey|人)\s*還?在等|等不起|\b(?:someone|somebody|person|customer|client|user|owner|caller|Joey) (?:is )?(?:still )?waiting\b/i
  const namedWaiter = /\b[A-Z][a-z]+ is (?:still )?waiting (?:on|for) (?:you|me|a reply|a decision)\b/
  return failure.test(facts) || money.test(facts) || waiting.test(facts) || namedWaiter.test(facts) ? 'now' : 'can_wait'
}

export function handoffPlan(args: Record<string, unknown>, origin: Origin, at = Date.now()): Handoff {
  if (args.urgency != null && args.urgency !== 'now' && args.urgency !== 'can_wait')
    throw new Error('handoff_main: urgency must be now or can_wait')
  const due = Date.parse(label(args.deadline))
  if (args.deadline != null && !Number.isFinite(due)) throw new Error('handoff_main: deadline must be a timestamp')
  const text = label(args.text)
  const by = args.urgency == null && /決定|決策|拍板|核准|答覆|回覆|decid|decision|approv|reply/i.test(text)
    ? parseMailDeadline(String(args.text), at)?.at : undefined
  const deadline = Math.min(...[due, Date.parse(origin.deadline ?? ''), Date.parse(by ?? '')].filter(Number.isFinite))
  const urgency = args.urgency === 'now' || args.urgency === 'can_wait' ? args.urgency : laneUrgency(text, origin, deadline, at)
  return { at, urgency,
    ...(Number.isFinite(deadline) ? { deadline } : {}),
    peer: (label(args.peer) || origin.peer).toLowerCase(), key: label(args.key) || origin.key,
    source: label(args.source) || origin.source }
}

// The idle timer can open an offer. It can never authorize a mid-turn injection.
export function canWait(h?: Handoff, now = Date.now()): boolean {
  return h?.urgency === 'can_wait' && (h.deadline == null || h.deadline - now > HOUR)
}

export function sameMatter(a?: Handoff, b?: Handoff): boolean {
  return !!a?.key && !!a.peer && a.peer === b?.peer && a.key === b.key && Math.abs(a.at - b.at) <= MERGE_MS
}

/** Only the first source opens a channel item. Keep each source's content, including its ledger link and Joey's original words. */
export function renderGroups(rows: Row[], render: (row: Row, body?: string) => string, body: (row: Row) => string): string[] {
  const groups: Row[][] = []
  const latest = new Map<string, Row[]>()
  for (const r of rows) {
    const h: Handoff | undefined = r.attention
    const key = h && JSON.stringify([h.peer, h.key])
    const group = key && latest.get(key)
    if (group && sameMatter(group[0]!.attention, h)) group.push(r)
    else {
      const next = [r]
      groups.push(next)
      if (key) latest.set(key, next)
    }
  }
  return groups.map(group => {
    const first = group[0]!
    if (group.length === 1) return render(first)
    const sources = group.map(r => r.attention.source).join('、')
    return render(first, [`〔同一件事，合併處理並回報一次｜來源：${sources}〕`,
      ...group.map(r => `〔${r.attention.source}｜${r.id}〕${body(r)}`)].join('\n'))
  })
}
