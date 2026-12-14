// The journal keeps a separate event, delivery and (in take mode) claim for each source.
// Group only the text the main sees, after verifying which rows it can actually receive.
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
export function handoffPlan(args: Record<string, unknown>, origin: {
  peer: string; source: string; key: string; deadline?: string
}, at = Date.now()): Handoff {
  if (args.urgency != null && args.urgency !== 'now' && args.urgency !== 'can_wait')
    throw new Error('handoff_main: urgency must be now or can_wait')
  const due = Date.parse(label(args.deadline))
  if (args.deadline != null && !Number.isFinite(due)) throw new Error('handoff_main: deadline must be a timestamp')
  const deadline = Math.min(...[due, Date.parse(origin.deadline ?? '')].filter(Number.isFinite))
  // The lane chooses from the situation. Preserve the immediate path for older callers.
  return { at, urgency: args.urgency === 'can_wait' ? 'can_wait' : 'now',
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
