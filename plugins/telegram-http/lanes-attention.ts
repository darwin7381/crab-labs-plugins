// The journal keeps a separate event, delivery and (in take mode) claim for each source.
// Group only the text the main sees, after verifying which rows it can actually receive.
import { parseMailDeadline } from './mail-deadline.ts'
import type { Row } from './lanes-state.ts'

export type Handoff = {
  urgency: 'now' | 'can_wait'
  interruptCountdown?: boolean
  at: number
  deadline?: number
  peer: string
  key: string
  source: string
}
export type WakeCounts = { hour: number; last_10m: number }
const MINUTE = 60_000
const HOUR = 60 * MINUTE
export const deadlineWindowStart = (deadline: number) => deadline - HOUR
export const MERGE_MS = 5 * MINUTE
// Match the longest idle batch, measured from the original handoff even if
// the take claim is reassigned or the main is restarted.
const WAIT_LIMIT = 15 * MINUTE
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
  kind?: string; line?: string; noReply?: boolean; status?: string; failed?: boolean; waiting?: boolean
  deadline?: string; deadlines?: (string | undefined)[]; express?: boolean
}

// Only the router supplies these facts. The lane's source label is for display.
export const personOrHalt = new Set([
  'human', 'guest', 'person_message', 'person_edit', 'joey', 'joey_tg', 'joey_edit', 'joey_form', 'telegram',
  'halt', 'halted', 'stop', 'stopped', 'wd_stall', 'wd_down',
])
export const alertKinds = new Set(['alert', 'critical', 'alert-critical', 'alert-info', 'mesh-alert', 'mesh-alert-critical', 'mesh-alert-info'])
export const callKinds = new Set(['peer_call', 'mesh-peer-call', 'call'])
export const handoffSignals = new Set([...personOrHalt, ...alertKinds, 'failure', 'failed', 'stuck', 'timeout'])
const immediateKinds = new Set([...handoffSignals, ...callKinds])
const scheduled = new Set(['scheduled', 'schedule', 'mesh-scheduled'])
const mail = new Set(['mail', 'peer_mail', 'mesh-peer-mail'])
const failed = new Set(['failed', 'stuck', 'timeout'])

function priority(choice: Handoff['urgency'] | undefined, origin: Origin): Handoff['urgency'] {
  const { kind = '', status = '', line } = origin
  // Origin can only promote a lane's can_wait. Older callers omit the
  // required choice and keep immediate delivery.
  if (choice !== 'can_wait' || immediateKinds.has(kind) || origin.waiting || origin.failed) return 'now'
  // Schedules can ride the call transport without being a peer Call.
  if (scheduled.has(kind)) return failed.has(status) ? 'now' : choice
  return line === 'call' ? 'now' : choice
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
  const express = origin.express || text.includes('【特急】')
  const urgency = express || deadlineWindowStart(deadline) <= at ? 'now' : priority(choice, origin)
  // Keep normal handoff priority outside a countdown. A routine alert or notice
  // can be promoted by that policy even when its original line must wait here.
  const kind = origin.kind ?? ''
  const routine = alertKinds.has(kind) ? origin.line === 'mail' || origin.line === 'feed'
    : origin.noReply && !callKinds.has(kind) && origin.line !== 'call'
  const hold = choice === 'can_wait' && routine && !express && !personOrHalt.has(kind)
  return { at, urgency, interruptCountdown: urgency === 'now' && !hold,
    ...(Number.isFinite(deadline) ? { deadline } : {}),
    peer: (label(args.peer) || origin.peer).toLowerCase(), key: label(args.key) || origin.key,
    source: label(args.source) || origin.source }
}

export function canWait(h?: Handoff, now = Date.now()): boolean {
  return h?.urgency === 'can_wait' && (h.deadline == null || now < deadlineWindowStart(h.deadline))
}

// Keep the original limit even when a deadline promotes queued work.
export function waitLimit(h?: Handoff): number {
  return h?.urgency === 'can_wait' ? h.at + WAIT_LIMIT : Infinity
}

export function waitForStop(h?: Handoff, now = Date.now()): boolean {
  return canWait(h, now) && now < waitLimit(h)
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
