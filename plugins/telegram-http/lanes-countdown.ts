import { redact } from './duty-officer.ts'
import { switchOn } from './fleet-config.ts'
import type { AgentActivity } from './onsen-agent-rows.ts'
import { hhmmTaipei } from './usage-wall.ts'

export const countdownEnabled = (agent?: string) => !!agent && switchOn(process.env.LANES_COUNTDOWN ?? 'nestor', agent)
export const COUNTDOWN_MAX_MINUTES = 15
export const COUNTDOWN_TOOL = {
  name: 'countdown',
  description: `[lanes · main only] Set minutes or until (HH:MM Taipei) and a public waiting_for label, then end this turn. Longer waits are capped at ${COUNTDOWN_MAX_MINUTES} minutes. People, 【特急】, every Call, call/page alerts, halts and now handoffs reach you immediately. Other work arrives with one wake. minutes=0 ends the wait early.`,
  inputSchema: { type: 'object', properties: {
    // Accept longer requests on the wire so the handler can clamp them.
    minutes: { type: 'integer', minimum: 0, description: `Capped at ${COUNTDOWN_MAX_MINUTES} minutes. Use 0 to end early.` },
    until: { type: 'string', pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$' },
    waiting_for: { type: 'string', maxLength: 80, description: 'Public reason shown in the status pin and watch' },
  }, additionalProperties: false },
}

export type Countdown = { start: number; until: number; waiting_for: string }

export function parseCountdown(args: Record<string, unknown>, start = Date.now()): Countdown | 'end' | null {
  const { minutes, until, waiting_for } = args
  if ((minutes === undefined) === (until === undefined)) return null
  if (minutes === 0) return 'end'
  const label = typeof waiting_for === 'string' ? waiting_for.trim().replace(/\s+/g, ' ') : ''
  if (!label || Array.from(label).length > 80) return null
  const minute = 60_000, day = 1440 * minute
  let at: number
  if (typeof minutes === 'number' && Number.isInteger(minutes)) at = start + minutes * minute
  else if (typeof until === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(until)) {
    const midnight = start - (start + 8 * 3600_000) % day
    at = midnight + (Number(until.slice(0, 2)) * 60 + Number(until.slice(3))) * minute
    if (at <= start) at += day
  } else return null
  return at > start ? { start, until: Math.min(at, start + COUNTDOWN_MAX_MINUTES * minute), waiting_for: redact(label) } : null
}

export const countdownLine = (c: Countdown) => `倒數中・到 ${hhmmTaipei(c.until)}・在等：${c.waiting_for}（最長 ${COUNTDOWN_MAX_MINUTES} 分鐘）`

// A daemon job fits the existing rows.job wire contract. Keep the absolute deadline
// in its id so even a cached observation stops showing the line on time.
export function countdownJob(c: Countdown, member: string): AgentActivity {
  const started = new Date(c.start).toISOString()
  return { kind: 'job', id: 'countdown-' + c.until, for: member, state: 'running',
    started_at: started, last_activity_at: started, description: countdownLine(c) }
}

export function isCountdownJob(r: any): boolean {
  return r?.kind === 'job' && typeof r.id === 'string' && /^countdown-\d+$/.test(r.id)
    && typeof r.description === 'string' && r.description.startsWith('倒數中・')
}

export function countdownStatus(rows: unknown, now: number): string | undefined {
  if (!Array.isArray(rows)) return
  const row = rows.find(r => isCountdownJob(r) && r.state === 'running' && Number(r.id.slice('countdown-'.length)) > now)
  return row?.description.replace(/\s+/g, ' ').slice(0, 200)
}
