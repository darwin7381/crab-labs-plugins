import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, extname, join } from 'node:path'
import { fileId } from './background-agent-history.ts'
import { redact } from './duty-officer.ts'
import { featureOn } from './onsen-accepts.ts'
import type { LedgerRec } from './lanes-digest.ts'
import { statePath } from './lanes-store.ts'
import { readLedger } from './lanes-history.ts'
import { readOpenTasks, taskListId } from './lanes-open-work.ts'
import { readContext, type ContextSample } from './watch-context.ts'
import { WatchTranscript, type Compactions } from './watch-transcript.ts'
import { withModelRefusal, withoutModelRefusal, type Observation } from './screen-status.ts'
import { HEARTBEAT_MS } from './onsen-observation.ts'

type Start = 'startup' | 'resume' | 'clear' | 'compact'
type Commitment = { id: string; who: string; what: string; due: string | null }
export type ContextWork = ContextSample & {
  compactions: Compactions | null; session_start_by: string | null
}
export type SessionWork = ContextWork & {
  model: string | null; context_tokens: number | null; session_started_at: string | null; session_start: Start | null
}
export type Work = SessionWork & {
  focus: string | null; tasks: { in_progress: string[]; open: number } | null; commitments: Commitment[]
}

type Registration = { session_id?: string; source?: string | null; session_started_at?: string; session_start_by?: string | null; transcript_path?: string; task_list_id?: string }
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

function commitments(dir: string): { visible: Commitment[]; dues: number[] } {
  try {
    // The verdict needs all deadlines. The observation needs only five
    // bodies, even when many outstanding promises have no due date.
    const rows: LedgerRec[] = [], dues: number[] = []
    const due = (r: LedgerRec) => typeof r.refs.due === 'string' && Number.isFinite(Date.parse(r.refs.due)) ? Date.parse(r.refs.due) : Infinity
    for (const r of readLedger(dir, statePath(process.env.TELEGRAM_STATE_DIR ?? join(homedir(), '.claude', 'channels', 'telegram')))) {
      if (!r.refs?.id || typeof r.refs.who !== 'string' || typeof r.refs.what !== 'string') continue
      const at = due(r)
      if (Number.isFinite(at)) dues.push(at)
      rows.push(r)
      rows.sort((a,b) => due(a) - due(b) || (Date.parse(b.ts) || 0) - (Date.parse(a.ts) || 0))
      if (rows.length > 5) rows.pop()
    }
    const visible = rows.map(r => ({
      id: redact(String(r.refs.id)), who: redact(String(r.refs.who)), what: masked(r.refs.what,160),
      due: Number.isFinite(due(r)) ? new Date(due(r)).toISOString() : null,
    }))
    return { visible, dues: dues.sort((a, b) => a - b) }
  } catch { return { visible: [], dues: [] } }
}

export class WatchWork {
  private main = new WatchTranscript()
  private lanes = new Map<string, WatchTranscript>()
  private cached?: { at: number; sid: string | null; registration: string; work: Work; dues: number[] }

  constructor(private lanesDir: string, private transcripts: string, private registration: () => Registration | null,
    private session: () => string | null, private hookTaskList: (sid: string) => string | undefined,
    private contextDir = join(homedir(), '.claude', 'quota-live')) {}

  private transcript(sid: string | null, reg: Registration | null) {
    const hookPath = reg && reg.session_id === sid ? reg.transcript_path : null
    const path = fileId(sid) ? (hookPath && basename(hookPath) === sid + '.jsonl' ? hookPath : join(this.transcripts, sid + '.jsonl')) : null
    return this.main.read(path, sid, true)
  }

  mainRefusal(sid: string) { return this.transcript(sid, this.registration()).refusal }

  /** The local verdict can count all deadlines even if work is not on the wire. */
  commitmentDues(now: number): readonly number[] {
    this.read(now)
    return this.cached!.dues
  }

  read(now = Date.now()): Work {
    const reg = this.registration()
    const sid = reg?.session_id || this.session()
    const registration = JSON.stringify([sid, reg?.transcript_path, reg?.source, reg?.session_started_at, reg?.session_start_by])
    if (this.cached?.registration === registration && now - this.cached.at < HEARTBEAT_MS) return this.cached.work
    const { refusal, ...stats } = this.transcript(sid, reg)
    const { visible, dues } = commitments(this.lanesDir)
    const work: Work = {
      ...stats, ...readContext(this.contextDir, sid),
      session_start_by: reg?.source === 'clear' ? reg.session_start_by ?? null : null,
      session_started_at: reg?.source === 'adopt' ? null : reg?.session_started_at ?? null,
      session_start: isStart(reg?.source) ? reg.source : null,
      focus: focus(this.lanesDir),
      tasks: tasks(sid, (sid && this.hookTaskList(sid)) || reg?.task_list_id, now),
      commitments: visible,
    }
    this.cached = { at: now, sid, registration, work, dues }
    return work
  }

  sessions(observation: Observation, lanePath: (id: string) => string | null, member: string): void {
    const active = new Set<string>()
    observation.sessions = observation.sessions.map(previous => {
      const session = withoutModelRefusal(previous)
      let refused
      if (session.kind === 'main') {
        const { focus, tasks, commitments, ...work } = this.read()
        session.work = work
        if (this.cached?.sid) refused = this.mainRefusal(this.cached.sid)
      } else {
        active.add(session.id)
        let reader = this.lanes.get(session.id)
        if (!reader) this.lanes.set(session.id, reader = new WatchTranscript())
        const path = lanePath(session.id), sid = path && basename(path, extname(path))
        const { refusal, ...stats } = reader.read(path, sid, false)
        refused = refusal
        session.work = { ...stats, ...readContext(this.contextDir, sid),
          session_start: null, session_started_at: null, session_start_by: null }
      }
      return refused && observation.presence === 'online' ? withModelRefusal(session, refused, member) : session
    })
    for (const id of this.lanes.keys()) if (!active.has(id)) this.lanes.delete(id)
  }

  publish(observation: Pick<Observation, 'work'>, setting: string | undefined, agent: string, accepted = false): void {
    if (featureOn(accepted, setting, agent)) observation.work = this.read()
    else delete observation.work
  }
}
