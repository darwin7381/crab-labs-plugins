import { createHash } from 'node:crypto'
import { closeSync, fstatSync, openSync, statSync } from 'node:fs'
import { clipped } from './children-transcript.ts'
import type { ChildrenView } from './children-view.ts'
import { linesBack } from './transcript-lines.ts'
import { isWallRecord, hhmmTaipei } from './usage-wall.ts'
import { isVerdictMenu, type Observation } from './screen-status.ts'
import type { StatusView } from './onsen-status.ts'

export type VerdictKind = 'working' | 'idle' | 'sleep_wait' | 'waiting_on_done' | 'idle_with_work' | 'menu_wait'
  | 'tool_hung' | 'error_loop' | 'children_quiet' | 'walled'
export type Verdict = { kind: VerdictKind; since: string; evidence: string; level: 0 | 1 | 2 }
export function watchSettings(env: Record<string, string | undefined> = process.env) {
  const seconds = (key: string, fallback: number) => {
    const v = env[key]?.trim(), n = Number(v)
    return v && Number.isFinite(n) && n >= 0 ? n : fallback
  }
  return { menu: seconds('WATCH_MENU_S', 60), sleep: seconds('WATCH_SLEEP_S', 60), idle: seconds('WATCH_IDLE_WORK_S', 120),
    quietWarn: seconds('WATCH_QUIET_WARN_S', 180), quietRed: seconds('WATCH_QUIET_RED_S', 300) }
}

type Wait = { seconds: number | null }
const sleepUnit: Record<string, number> = { '': 1, s: 1, m: 60, h: 3600, d: 86400 }
/** Deliberately recognize a small shell grammar. No part of the command is returned. */
export function bashWait(command: unknown): Wait | null {
  if (typeof command !== 'string') return null
  // Simple assignments are setup, including a TOKEN=value before a wait.
  const s = command.trim().replace(/^(?:(?:export\s+)?[A-Za-z_]\w*=(?:[\w./:+-]+|'[^']*'|"[^"$`]*")[;\s]+)+/, '')
  const duration = /^sleep\s+(\d+(?:\.\d+)?)([smhd]?)$/
  const parts = s.split(/\s*(?:;|\n|&&)\s*/).filter(Boolean)
  if (parts.length && parts.every(p => duration.test(p))) {
    const seconds = parts.reduce((n, p) => { const m = duration.exec(p)!; return n + Number(m[1]) * sleepUnit[m[2]!]! }, 0)
    return { seconds: Number.isFinite(seconds) ? seconds : null }
  }
  if (/^(?:while|until)\s+[\s\S]+?(?:;|\n)\s*do\s+sleep\s+\d+(?:\.\d+)?[smhd]?\s*(?:;|\n)\s*done\s*;?$/.test(s)) return { seconds: null }
  return null
}
type Call = { name: string; hash: string | null; at: number }
type Outcome = { name: string | null; error: boolean; at: number }
type Assistant = { wall: boolean; error: boolean; status: string; at: number }
const atMs = (v: unknown) => typeof v === 'string' ? Date.parse(v) : NaN
const toolName = (v: unknown) => typeof v === 'string' && /^[\w.-]{1,120}$/.test(v) ? v : 'tool'
export function apiErrorKind(row: any): string {
  return Number.isInteger(row.apiErrorStatus) && row.apiErrorStatus >= 100 && row.apiErrorStatus <= 599 ? `HTTP ${row.apiErrorStatus}`
    : typeof row.error === 'string' && /^[a-z_]{1,40}$/.test(row.error) ? row.error : 'API error'
}
function callHash(input: any): string | null {
  const target = input && ['command', 'file_path', 'notebook_path', 'path', 'url', 'pattern', 'query', 'target', 'to', 'id', 'task_id', 'skill']
    .map(k => input[k]).find(v => typeof v === 'string' && v.length)
  return target ? createHash('sha256').update(target).digest('hex') : null
}
type History = { assistants: Assistant[]; results: Outcome[]; calls: Call[]; bash: Wait | null }
const emptyHistory = (): History => ({ assistants: [], results: [], calls: [], bash: null })

/** Read only complete rows. Keep classifications and digests, never messages, commands or results. */
function transcriptHistory(path: string): History {
  const h = emptyHistory(), uses = new Map<string, string>()
  let bashId: string | null = null
  const fd = openSync(path, 'r')
  try {
    const size = fstatSync(fd).size, rows: any[] = []
    for (const { text } of linesBack(fd, size, Math.max(0, size - 256 * 1024 + 1))) {
      try { const r = JSON.parse(text); if (!r.isSidechain && (r.type === 'assistant' || r.type === 'user')) rows.push(r) } catch {}
    }
    for (const row of rows.reverse()) {
      const at = atMs(row.timestamp)
      if (!Number.isFinite(at)) continue
      if (row.type === 'assistant') {
        h.assistants.push({ at, wall: isWallRecord(row), error: row.isApiErrorMessage === true, status: apiErrorKind(row) })
        if (h.assistants.length > 3) h.assistants.shift()
      }
      for (const b of Array.isArray(row.message?.content) ? row.message.content : []) {
        if (row.type === 'assistant' && b?.type === 'tool_use') {
          const name = toolName(b.name)
          uses.set(b.id, name)
          h.calls.push({ name, at, hash: callHash(b.input) })
          if (h.calls.length > 8) h.calls.shift()
          bashId = name === 'Bash' ? b.id : null
          h.bash = bashId ? bashWait(b.input?.command) : null
        } else if (row.type === 'user' && b?.type === 'tool_result') {
          h.results.push({ name: uses.get(b.tool_use_id) ?? null, error: b.is_error === true, at })
          if (h.results.length > 3) h.results.shift()
          if (b.tool_use_id === bashId) { bashId = null; h.bash = null }
        }
      }
    }
    return h
  } finally { closeSync(fd) }
}

export class WatchHistory {
  private key = ''
  private saved = emptyHistory()
  private session = ''
  private calls: Call[] = []
  private results: Outcome[] = []
  private bash: Wait | null = null
  private clippedCommand: string | null = null
  private hookAt = -Infinity
  private taskList: string | undefined
  taskListFor(sid: string): string | undefined { return sid === this.session ? this.taskList : undefined }

  /** Called only for the registered main's hooks. A repeated PreToolUse is a separate call. */
  hook(sid: string, b: any, at: number): void {
    if (sid !== this.session) {
      this.session = sid; this.calls = []; this.results = []; this.bash = null; this.clippedCommand = null; this.hookAt = -Infinity; this.taskList = undefined
    }
    if (typeof b.task_list_id === 'string') this.taskList = b.task_list_id
    const name = toolName(b.tool_name)
    if (b.event === 'PreToolUse') {
      const input = b.tool_input ?? b.tool_brief
      const hash = /^[a-f0-9]{64}$/.test(b.watch_hash ?? '') ? b.watch_hash : callHash(input)
      this.calls.push({ name, hash, at })
      if (this.calls.length > 8) this.calls.shift()
      this.bash = name === 'Bash' && !b.watch_command_clipped ? bashWait(input?.command) : null
      this.clippedCommand = name === 'Bash' && b.watch_command_clipped === true ? hash : null
      this.hookAt = at
    } else if (b.event === 'PostToolUse' || b.event === 'PostToolUseFailure') {
      this.results.push({ name, error: b.tool_error === true || b.event === 'PostToolUseFailure', at })
      if (this.results.length > 3) this.results.shift()
      this.bash = null; this.clippedCommand = null; this.hookAt = at
    } else if (b.event === 'StopFailure' || b.event === 'SessionEnd' || b.event === 'Stop' && b.phase === 'final') {
      this.bash = null; this.clippedCommand = null; this.hookAt = at
    }
  }
  read(path: string | null, sid: string): History {
    let h = emptyHistory()
    if (path) try {
      const st = statSync(path), key = JSON.stringify([path, st.ino, st.size, st.mtimeMs])
      if (key !== this.key) { this.saved = transcriptHistory(path); this.key = key }
      h = this.saved
    } catch {}
    if (this.session !== sid) return h
    return { assistants: h.assistants, calls: this.calls.length ? this.calls : h.calls,
      results: this.results.length >= 3 && this.results.at(-1)!.at >= (h.results.at(-1)?.at ?? 0) ? this.results : h.results,
      bash: this.clippedCommand && this.clippedCommand === h.calls.at(-1)?.hash ? h.bash
        : this.hookAt >= (h.calls.at(-1)?.at ?? 0) ? this.bash : h.bash }
  }
}

export type VerdictFacts = {
  view: StatusView; observation: Observation; children: ChildrenView | null; history: History
  menuSince: number; wallSince: number; noRunningSince: number; openTasks: number; clearedWallMs?: number | null
  commitmentDues?: readonly number[]
}
const minutes = (ms: number) => Math.max(0, Math.floor(ms / 60_000))
export function watchVerdict(f: VerdictFacts, now: number, settings = watchSettings({})): Verdict | null {
  const { view, observation: o, history: h } = f, d = view.detail ?? {}
  const main = o.sessions.find(s => s.kind === 'main')
  const activity = atMs(main?.activity_since), tool = d.tool as { name?: string; since?: string; timeout_s?: number } | undefined
  const since = Number.isFinite(activity) ? activity : now
  const result = (kind: VerdictKind, start: number, evidence: string): Verdict => ({ kind,
    since: new Date(Number.isFinite(start) ? start : since).toISOString(), evidence: clipped(evidence, 160) ?? '',
    level: kind === 'walled' ? 1 : kind === 'working' || kind === 'idle' ? 0 : 2 })
  const menu = menuOf(view, o)
  if (menu && now - f.menuSince > settings.menu * 1000) return result('menu_wait', f.menuSince, menu)
  const last = h.assistants.at(-1), wall = d.walled as { until?: string } | undefined
  const freshLimit = last?.wall && last.at > (f.clearedWallMs ?? -Infinity)
  if (wall || view.state === 'walled' || freshLimit) {
    const until = atMs(wall?.until)
    return result('walled', freshLimit ? last.at : f.wallSince, Number.isFinite(until) ? `至 ${hhmmTaipei(until)}` : '恢復時間未定')
  }
  if (o.presence !== 'online' || o.lifecycle !== 'ready') return null
  if (h.assistants.length === 3 && h.assistants.every(r => r.error && !r.wall)) return result('error_loop', h.assistants[0]!.at, `${last!.status} ×3`)
  if (h.results.length === 3 && h.results[0]!.name && h.results.every(r => r.error && r.name === h.results[0]!.name))
    return result('error_loop', h.results[0]!.at, `${h.results[0]!.name} ×3`)
  const start = atMs(tool?.since), elapsed = now - start
  if (tool?.name && elapsed > (Number(tool.timeout_s) > 0 ? Number(tool.timeout_s) + 30 : 900) * 1000)
    return result('tool_hung', start, `${toolName(tool.name)}，已 ${minutes(elapsed)} 分`)
  if (tool?.name === 'Bash' && h.bash && elapsed > settings.sleep * 1000)
    return result('sleep_wait', start, `Bash${h.bash.seconds == null ? '' : ` sleep ${h.bash.seconds}`}，已 ${minutes(elapsed)} 分`)
  const latest = h.calls.at(-1)
  if (latest?.hash) {
    let count = 0
    for (let i = h.calls.length - 1; i >= 0; i--) {
      const c = h.calls[i]!
      if (c.hash !== latest.hash || c.name !== latest.name || now - c.at > 600_000) break
      count++
    }
    if (count >= 3) {
      const at = h.calls[h.calls.length - count]!.at
      return result('sleep_wait', at, `${latest.name} 同一個動作 ×${count}（${minutes(now - at)} 分）`)
    }
  }
  const idle = view.state === 'idle', bg = o.background
  const children = f.children?.children.filter(c => c.kind === 'subagent') ?? []
  const running = children.filter(c => c.state === 'running')
  const complete = f.children && (!f.children.truncated || f.children.running <= f.children.children.filter(c => c.state === 'running').length)
  const waiting = waitsForChildren(view, o)
  const doneAt = Math.max(f.noRunningSince, since)
  if (complete && waiting && !running.length && now - doneAt > 60_000)
    return result('waiting_on_done', doneAt, `等 ${Math.max(Number(bg?.agents) || 0, Number(d.subagents) || 0) || children.length} 支，都已結束`)
  const times = running.map(c => atMs(c.last_activity_at ?? c.started_at))
  if (complete && times.length && times.every(t => now - t > settings.quietRed * 1000))
    return result('children_quiet', Math.max(...times), `${times.length} 支，最久安靜 ${minutes(now - Math.min(...times))} 分`)
  const shells = Number(bg?.shells) || Number(!!d.background_shell), monitors = Number(bg?.monitors) || 0
  const pending = o.queue.pending ?? 0
  const dues = f.commitmentDues ?? o.work?.commitments.map(c => atMs(c.due)) ?? []
  const commitments = dues.filter(due => due <= now + 30 * 60_000).length
  if (idle && now - since > settings.idle * 1000 && !running.length && !Number(bg?.agents) && !shells && !monitors
    && (f.openTasks > 0 || pending > 0 || commitments > 0) && (!f.children || complete))
    return result('idle_with_work', since, `閒 ${minutes(now - since)} 分；Task ${f.openTasks} 件；佇列 ${pending}` + (commitments ? `；承諾 ${commitments} 件` : ''))
  if (!idle && (main?.turn || view.state === 'busy' || view.state === 'stuck')) return result('working', since, tool?.name ? toolName(tool.name) : '')
  return result('idle', since, [shells ? `背景 shell ${shells}` : '', monitors ? `監看 ${monitors}` : ''].filter(Boolean).join('、'))
}

export function waitsForChildren(view: StatusView, o: Observation): boolean {
  return o.sessions.find(s => s.kind === 'main')?.doing?.kind === 'waiting_subagents' || Number(view.detail?.subagents) > 0
    || view.state === 'idle' && Number(o.background?.agents) > 0
}

export function menuOf(v: StatusView, o: Observation): string | null {
  const blocker = o.sessions.find(s => s.kind === 'main')?.blockers.find(b => b.menu_kind)
  if (v.detail?.waitingFor && (v.state === 'waiting' || v.state === 'walled' || v.detail.walled)) {
    const kind = v.detail.waitingFor
    return isVerdictMenu(kind) && kind !== 'none' ? kind : blocker?.menu_kind ?? 'other'
  }
  return blocker?.menu_kind ?? null
}

/** /status/batch stores detail with each sample. Keep counts independent of
 * capped agent rows, queue previews and negotiated observation extensions. */
export function withWatchCounts(view: StatusView, o: Observation, children: ChildrenView | null): StatusView {
  const bg = o.background
  const agents = bg?.agents ?? (children && !children.truncated
    ? children.children.filter(c => c.kind === 'subagent' && c.state === 'running').length : null)
  const shells = bg?.shells ?? (children?.shells_scanning || children?.shells_history_limited ? null : children?.running_shells ?? null)
  const counts = { agents, shells, monitors: bg?.monitors ?? null, tasks: bg?.tasks ?? null, jobs: children?.running_jobs ?? null,
    pending: o.queue.pending, unread_by_member: o.queue.unread_by_member }
  return { ...view, detail: { ...view.detail, counts } }
}

export function publishVerdict(record: { view: StatusView; observation: Observation }, verdict: Verdict | null, enabled: boolean) {
  if (enabled) {
    record.view = { ...record.view, verdict }
    record.observation.verdict = verdict
  }
}
