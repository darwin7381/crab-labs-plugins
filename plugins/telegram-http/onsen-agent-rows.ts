import type { Child } from './children-view.ts'
import { clipped } from './children-transcript.ts'
import { redact } from './duty-officer.ts'

export type AgentActivity = {
  description: string
  last_activity_at: string | null
  id?: string
  started_at?: string | null
  last_tool?: { name: string; at: string | null } | null
  state?: 'running' | 'walled' | 'stopped' | 'finished' | null
  model?: string | null
  kind?: Child['kind']
  parent?: string
  depth?: number
  tokens?: { in: number; out: number }
  what?: string
  result?: string | null
  for?: string
}

export function isObservationTime(v: unknown): v is string {
  if (typeof v !== 'string' || !Number.isFinite(Date.parse(v))) return false
  const m = /^(\d{4})-(\d\d)-(\d\d)T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.exec(v)
  if (!m) return false
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3])
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  return day >= 1 && day <= ([31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0)
}

const fields = new Set(['description', 'last_activity_at', 'id', 'started_at', 'last_tool', 'state', 'model', 'kind', 'for', 'parent', 'depth', 'tokens', 'what', 'result'])
const short = (v: unknown) => typeof v === 'string' && Array.from(v).length <= 120
const nonnegative = (v: unknown) => Number.isSafeInteger(v) && Number(v) >= 0
const time = (v: unknown) => v === null || isObservationTime(v)

export function validAgentRow(a: any): a is AgentActivity {
  if (!a || typeof a !== 'object' || Array.isArray(a) || !Object.keys(a).every(k => fields.has(k))) return false
  const tool = a.last_tool
  return typeof a.description === 'string' && time(a.last_activity_at)
    && (!('kind' in a) || ['subagent', 'lane', 'job', 'shell'].includes(a.kind))
    && (!('for' in a) || short(a.for))
    && (!('parent' in a) || short(a.parent)) && (!('what' in a) || short(a.what))
    && (!('depth' in a) || Number.isInteger(a.depth) && a.depth >= 1 && a.depth <= 9)
    && (!('tokens' in a) || !!a.tokens && typeof a.tokens === 'object' && !Array.isArray(a.tokens) && Object.keys(a.tokens).length === 2 && nonnegative(a.tokens.in) && nonnegative(a.tokens.out))
    && (!('result' in a) || a.result === null || typeof a.result === 'string' && Array.from(a.result).length <= 300)
    && (!('id' in a) || short(a.id)) && (!('started_at' in a) || time(a.started_at))
    && (!('model' in a) || a.model === null || short(a.model))
    && (!('state' in a) || [null, 'running', 'walled', 'stopped', 'finished'].includes(a.state))
    && (!('last_tool' in a) || tool === null || (typeof tool === 'object' && !Array.isArray(tool)
      && Object.keys(tool).every(k => k === 'name' || k === 'at') && short(tool.name) && time(tool.at)))
}

export type ChildAgentRow = AgentActivity & { id: string; state: 'running' | 'walled' | 'stopped' }
export const agentRowsEnabled = (value?: string): boolean => !/^(0|off|false)$/i.test(value?.trim() ?? '')
export const jobRowsEnabled = (value?: string): boolean => /^(1|on|true)$/i.test(value?.trim() ?? '')
export const MAX_AGENT_ROWS = 20
const priority = { running: 0, walled: 1, stopped: 2 }

export function selectAgentRows(rows: ChildAgentRow[], agents: number | null, pinOrder: readonly string[],
  now: number, warn: (message: string) => void): ChildAgentRow[] {
  const eligible = rows.filter(row => {
    if (!validAgentRow(row)) { warn('onsen: dropped an invalid background agent row'); return false }
    return row.state === 'running' || Date.parse(row.last_activity_at ?? '') >= now - 10 * 60_000
  })
  eligible.sort((a, b) => priority[a.state] - priority[b.state]
    || (b.last_activity_at ?? '').localeCompare(a.last_activity_at ?? '') || a.id.localeCompare(b.id))
  let live = 0
  const selected = eligible.filter(row => row.state === 'stopped' || ++live <= (agents ?? 0)).slice(0, MAX_AGENT_ROWS)
  // Pick the newest eligible children before restoring the display order of the pin's two surviving rows.
  const pinRank = (id: string) => { const i = pinOrder.indexOf(id); return i < 0 ? pinOrder.length : i }
  return selected.sort((a, b) => priority[a.state] - priority[b.state] || pinRank(a.id) - pinRank(b.id))
}


export type RowFeatures = { detail: boolean; job: boolean; shell: boolean; member: string }
export type ReportChild = { child: Child; id: string; lastTool: AgentActivity['last_tool']; walled?: boolean }

/** Build from all local children before the health view's display cap. The two rows from
 * the old reporter are already in their wire shape and order when detail isn't accepted. */
export function watchAgentRows(children: ReportChild[], features: RowFeatures, agents: number | null,
  pinOrder: readonly string[], pinned: AgentActivity[], now: number, warn: (message: string) => void): AgentActivity[] {
  const active: AgentActivity[] = [], jobs: AgentActivity[] = [], ended: { row: AgentActivity; at: number }[] = []
  const ids = new Map(children.map(({ child, id }) => [child.id, id]))
  const cutoff = now - 10 * 60_000
  for (const { child: c, id, lastTool, walled } of children) {
    const work = c.kind === 'job' || c.kind === 'shell'
    if (!(c.kind === 'job' ? features.job : c.kind === 'shell' ? features.shell : features.detail)) continue
    const live = c.state === 'running', at = Date.parse((live ? c.last_activity_at : c.ended_at ?? c.last_activity_at) ?? '')
    if ((!live || walled) && !(at >= cutoff)) continue
    const row: AgentActivity = { id, description: redact(c.title), started_at: c.started_at, last_activity_at: c.last_activity_at,
      last_tool: lastTool ?? null, state: live ? walled ? 'walled' : 'running' : features.detail && c.state === 'finished' ? 'finished' : 'stopped' }
    row.kind = c.kind
    if (c.kind === 'job') row.for = features.member
    if (features.detail) {
      row.parent = clipped(redact(ids.get(c.parent) ?? c.parent), 120) ?? 'main'
      row.depth = Math.min(9, c.depth)
      if (c.model !== null) row.model = c.model
      if (c.tokens) row.tokens = c.tokens
      const what = c.doing?.kind === 'tool' && clipped(redact(c.doing.what), 120)
      if (what) row.what = what
      const result = !live && clipped(redact(c.last_text), 300)
      if (result) row.result = result
    }
    if (!validAgentRow(row)) { warn('onsen: dropped an invalid background ' + c.kind + ' row'); continue }
    if (!live) ended.push({ row, at })
    else (work ? jobs : active).push(row)
  }
  const newest = (a: AgentActivity, b: AgentActivity) => (b.last_activity_at ?? '').localeCompare(a.last_activity_at ?? '') || a.id!.localeCompare(b.id!)
  const rank = (r: AgentActivity) => { const i = pinOrder.indexOf(r.id!); return i < 0 ? pinOrder.length : i }
  active.sort((a, b) => Number(a.state === 'walled') - Number(b.state === 'walled') || newest(a, b))
  const live = features.detail ? active.slice(0, Math.min(MAX_AGENT_ROWS, agents ?? 0)) : [...pinned]
  if (features.detail) live.sort((a, b) => Number(a.state === 'walled') - Number(b.state === 'walled') || rank(a) - rank(b))
  jobs.sort(newest)
  ended.sort((a, b) => b.at - a.at || newest(a.row, b.row))
  return [...live, ...jobs, ...ended.map(e => e.row)].slice(0, MAX_AGENT_ROWS)
}
