import { closeSync, fstatSync, openSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fileId } from './background-agent-history.ts'
import { redact } from './duty-officer.ts'
import { switchOn } from './fleet-config.ts'
import { parseLedgerLine } from './lanes-digest.ts'
import { readOpenTasks, taskListId } from './lanes-open-work.ts'
import { lastGenuineAssistantFile } from './liveness.ts'
import { HEARTBEAT_MS } from './onsen-observation.ts'
import { linesBack } from './transcript-lines.ts'
import { callUsage } from './transcript-usage.ts'

type Start = 'startup' | 'resume' | 'clear' | 'compact'
type Commitment = { id: string; who: string; what: string; due: string | null }
export type Work = {
  model: string | null; context_tokens: number | null; session_started_at: string | null; session_start: Start | null
  focus: string | null; tasks: { in_progress: string[]; open: number } | null; commitments: Commitment[]
}

type Registration = { session_id?: string; source?: string; session_started_at?: string; transcript_path?: string; task_list_id?: string }
const isStart = (s: unknown): s is Start => s === 'startup' || s === 'resume' || s === 'clear' || s === 'compact'
const masked = (s: string, max: number): string => Array.from(redact(s)).slice(0, max).join('')

function focus(dir: string): string | null {
  try {
    const lines = readFileSync(join(dir, 'focus.md'), 'utf8').split(/\r?\n/).map(l => l.trim().replace(/^-\s+/, '').trim()).filter(Boolean)
    return masked(lines.slice(0, 2).join('\n'), 300) || null
  } catch { return null }
}

function tasks(sid: string | null, list: string | undefined, now: number): Work['tasks'] {
  if (!sid) return null
  try {
    const open = readOpenTasks(taskListId(sid, list), now)
    return { in_progress: open.filter(t => t.state.status === 'in_progress').slice(0, 3).map(t => masked(t.subject, 120)), open: open.length }
  } catch { return null }
}

// The ledger is append-only. Fold complete new lines only, keeping the open tool promises across reads.
class Commitments {
  private inode = -1
  private offset = 0
  private open = new Map<string, { value: Commitment; created: number; offset: number }>()

  read(path: string): Commitment[] {
    let fd: number
    try { fd = openSync(path, 'r') } catch { return [] }
    try {
      const stat = fstatSync(fd)
      if (stat.ino !== this.inode || stat.size < this.offset) {
        this.open.clear()
        this.offset = 0
        this.inode = stat.ino
      }
      if (stat.size > this.offset) {
        const seen = new Set<string>()
        let next = this.offset
        for (const line of linesBack(fd, stat.size, this.offset)) {
          next = Math.max(next, line.next)
          const row = parseLedgerLine(line.text)
          if (row?.lane !== 'main') continue
          const refs = row.refs
          const done = row.kind === 'action' && typeof refs?.commitment_done === 'string'
          const id = done ? refs.commitment_done : row.kind === 'commitment' && refs?.from === 'main-tool' ? refs.id : null
          if (typeof id !== 'string' || !id || seen.has(id)) continue
          seen.add(id)  // newest change to this promise wins
          if (done) this.open.delete(id)
          else if (typeof refs.who === 'string' && typeof refs.what === 'string') {
            const due = typeof refs.due === 'string' && Number.isFinite(Date.parse(refs.due)) ? new Date(refs.due).toISOString() : null
            this.open.set(id, { value: { id: redact(id), who: redact(refs.who), what: masked(refs.what, 160), due }, created: Date.parse(row.ts) || 0, offset: line.start })
          }
        }
        this.offset = next // an incomplete last line is retried after its newline arrives
      }
      const dueTime = (c: Commitment) => c.due ? Date.parse(c.due) : Infinity
      return [...this.open.values()].sort((a, b) => dueTime(a.value) - dueTime(b.value) ||
        b.created - a.created || b.offset - a.offset).slice(0, 5).map(c => c.value)
    } catch { return [] } finally { closeSync(fd) }
  }
}

export class WatchWork {
  private commitments = new Commitments()
  private cached?: { at: number; work: Work }

  constructor(private lanesDir: string, private transcripts: string, private registration: () => Registration | null,
    private session: () => string | null, private hookTaskList: (sid: string) => string | undefined) {}

  read(now = Date.now()): Work {
    if (this.cached && now - this.cached.at < HEARTBEAT_MS) return this.cached.work
    const reg = this.registration()
    const sid = reg?.session_id || this.session()
    const hookPath = reg?.transcript_path
    const path = sid && fileId(sid) ? (hookPath && basename(hookPath) === sid + '.jsonl' ? hookPath : join(this.transcripts, sid + '.jsonl')) : null
    const msg = path ? lastGenuineAssistantFile(path, r => !r.isSidechain && !r.agentId && (!r.sessionId || r.sessionId === sid) &&
      (!r.querySource || r.querySource === 'repl_main_thread'))?.message : null
    const u = msg?.usage
    const inputs = [u?.input_tokens, u?.cache_read_input_tokens, u?.cache_creation_input_tokens].filter(v => v !== undefined)
    const work: Work = {
      model: typeof msg?.model === 'string' ? redact(msg.model.trim()) || null : null,
      context_tokens: inputs.length && inputs.every(v => Number.isSafeInteger(v) && v! >= 0) ? callUsage(u).in : null,
      session_started_at: reg?.source === 'adopt' ? null : reg?.session_started_at ?? null,
      session_start: isStart(reg?.source) ? reg.source : null,
      focus: focus(this.lanesDir),
      tasks: tasks(sid, (sid && this.hookTaskList(sid)) || reg?.task_list_id, now),
      commitments: this.commitments.read(join(this.lanesDir, 'ledger.jsonl')),
    }
    this.cached = { at: now, work }
    return work
  }

  publish(observation: { work?: Work }, setting: string | undefined, agent: string): void {
    const work = this.read()
    if (setting === '1' || switchOn(setting, agent)) observation.work = work
    else delete observation.work
  }
}
