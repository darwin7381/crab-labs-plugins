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
// Match the longest idle batch, measured from the original handoff even if
// the take claim is reassigned or the main is restarted.
const BUSY_LIMIT = 15 * MINUTE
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
type Origin = {
  peer: string; source: string; key: string
  kind?: string; line?: string; status?: string; failed?: boolean; waiting?: boolean
  deadline?: string; deadlines?: (string | undefined)[]; express?: boolean
}

// Only the router supplies these facts. The lane's source label is for display.
const immediateKinds = new Set([
  'human', 'guest', 'person_message', 'person_edit', 'joey', 'joey_tg', 'joey_edit', 'joey_form', 'telegram',
  'alert', 'critical', 'alert-critical', 'alert-info', 'mesh-alert', 'mesh-alert-critical', 'mesh-alert-info',
  'halt', 'halted', 'stop', 'stopped', 'wd_stall', 'wd_down', 'failure', 'failed', 'stuck', 'timeout',
  'peer_call', 'mesh-peer-call', 'call',
])
const scheduled = new Set(['scheduled', 'schedule', 'mesh-scheduled'])
const mail = new Set(['mail', 'peer_mail', 'mesh-peer-mail'])
const failed = new Set(['failed', 'stuck', 'timeout'])
const succeeded = new Set(['ok', 'done', 'nothing-to-do', 'nothing_to_do'])

function priority(choice: Handoff['urgency'] | undefined, origin: Origin): Handoff['urgency'] {
  const { kind = '', status = '', line } = origin
  if (!choice || immediateKinds.has(kind) || origin.waiting || origin.failed) return 'now'
  // A schedule can ride the call transport. An unfinished run has no
  // recorded result yet, so its lane still has to make the judgement.
  if (scheduled.has(kind)) {
    if (failed.has(status)) return 'now'
    return succeeded.has(status) ? 'can_wait' : choice
  }
  if (mail.has(kind) || kind === 'feed') return 'can_wait'
  if (line === 'call') return 'now'
  if (line === 'mail' || line === 'feed') return 'can_wait'
  return choice
}

export function handoffPlan(args: Record<string, unknown>, origin: Origin, at = Date.now()): Handoff {
  const choice = args.urgency ?? undefined
  if (choice !== undefined && choice !== 'now' && choice !== 'can_wait')
    throw new Error('handoff_main: urgency must be now or can_wait')
  const due = Date.parse(label(args.deadline))
  if (args.deadline != null && !Number.isFinite(due)) throw new Error('handoff_main: deadline must be a timestamp')
  const text = typeof args.text === 'string' ? args.text : ''
  const by = origin.line === 'mail' || mail.has(origin.kind ?? '') ? parseMailDeadline(text, at)?.at : undefined
  const dates = [origin.deadline, by, ...(origin.deadlines ?? [])].map(value => Date.parse(value ?? ''))
  const deadline = Math.min(...[due, ...dates].filter(Number.isFinite))
  const urgency = origin.express || text.includes('【特急】') || deadline <= at + HOUR ? 'now' : priority(choice, origin)
  return { at, urgency,
    ...(Number.isFinite(deadline) ? { deadline } : {}),
    peer: (label(args.peer) || origin.peer).toLowerCase(), key: label(args.key) || origin.key,
    source: label(args.source) || origin.source }
}

export function canWait(h?: Handoff, now = Date.now()): boolean {
  return h?.urgency === 'can_wait' && (h.deadline == null || h.deadline - now > HOUR)
}

// Keep the busy limit independent of idle eligibility so an expired idle
// batch can still deliver all its younger routine riders together.
export function busyLimitReached(h: Handoff | undefined, now: number): boolean {
  return h?.urgency === 'can_wait' && now - h.at >= BUSY_LIMIT
}

export function waitForStop(h?: Handoff, now = Date.now()): boolean {
  return canWait(h, now) && !busyLimitReached(h, now)
}

export function sameMatter(a?: Handoff, b?: Handoff): boolean {
  return !!a?.key && !!a.peer && a.peer === b?.peer && a.key === b.key && a.urgency === b.urgency &&
    canWait(a) === canWait(b) && Math.abs(a.at - b.at) <= MERGE_MS
}

/** Only the first source opens a channel item. Keep each source's content, including its ledger link and Joey's original words. */
export function renderGroups(rows: Row[], render: (row: Row, body?: string) => string, body: (row: Row) => string): string[] {
  const groups: Row[][] = []
  const latest = new Map<string, Row[]>()
  for (const r of rows) {
    const h: Handoff | undefined = r.attention
    const key = h && JSON.stringify([h.peer, h.key, h.urgency, canWait(h)])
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
