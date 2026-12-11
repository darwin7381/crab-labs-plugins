// The fields accepted by Onsen 0.43.3 (app/v1_status.py). A bad row must not take down its siblings.
export type AgentActivity = {
  description: string
  last_activity_at: string | null
  id?: string
  started_at?: string | null
  last_tool?: { name: string; at: string | null } | null
  state?: 'running' | 'walled' | 'stopped' | null
  model?: string | null
  kind?: 'job' | 'shell'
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

const fields = new Set(['description', 'last_activity_at', 'id', 'started_at', 'last_tool', 'state', 'model', 'kind', 'for'])
const short = (v: unknown) => typeof v === 'string' && Array.from(v).length <= 120
const time = (v: unknown) => v === null || isObservationTime(v)

export function validAgentRow(a: any): a is AgentActivity {
  if (!a || typeof a !== 'object' || Array.isArray(a) || !Object.keys(a).every(k => fields.has(k))) return false
  const tool = a.last_tool
  return typeof a.description === 'string' && time(a.last_activity_at)
    && (!('kind' in a) || a.kind === 'job' || a.kind === 'shell')
    && (!('for' in a) || (a.kind === 'job' && short(a.for)))
    && (!('id' in a) || short(a.id)) && (!('started_at' in a) || time(a.started_at))
    && (!('model' in a) || a.model === null || short(a.model))
    && (!('state' in a) || [null, 'running', 'walled', 'stopped'].includes(a.state))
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
