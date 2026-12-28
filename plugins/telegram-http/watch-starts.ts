import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writeJsonAtomic } from './atomic-json.ts'
import { fileId } from './background-agent-history.ts'

type Pending = { session_id_before: string; by: string; at: string; personMessage?: string }
type Registration = { session_id: string; source: string | null; session_started_at: string; session_start_by: string | null }
type State = { pid: number; pending: Pending | null; registration: Registration | null; quiet?: { by: string; message: string } }

/** Both halves of a clear live in the daemon state dir. Only the next registration of the bound main can claim it. */
export class WatchStarts {
  private file: string
  private state: State | null = null
  /** `marker`: <workspace>/.lanes/person-clear.json. A person's /clear writes it before the command is typed, so the SessionStart
   *  re-anchor hook (~/.claude/hooks/reanchor_hook.py) of the new session knows this clear is the person's and puts nothing back
   *  (Joey TG 9032: 「clear 只是不要載入預設附帶」). An agent's own clear (self_control) and a failed /clear remove it */
  constructor(dir: string, private marker?: string) {
    this.file = join(dir, 'watch-session-start.json')
    try { this.state = JSON.parse(readFileSync(this.file, 'utf8')) } catch { /* first registration */ }
  }

  private save(state: State) {
    this.state = state
    try { writeJsonAtomic(this.file, state) } catch { /* reporting must not hold a control command */ }
  }

  request(pid: number, before: string, by: string, now = Date.now(), personMessage?: string) {
    if (!fileId(before) || !by || !(pid > 0)) return
    const pending = { session_id_before: before, by, at: new Date(now).toISOString(), personMessage }
    this.save({ ...this.state, pid, pending, registration: this.state?.registration ?? null })
    this.mark(personMessage ? { by, at: pending.at, session_id_before: before } : null)
    return () => { if (this.state?.pending === pending) { this.save({ ...this.state, pending: null }); this.mark(null) } }
  }

  private mark(m: { by: string; at: string; session_id_before: string } | null) {
    if (!this.marker) return
    try {
      if (!m) { rmSync(this.marker, { force: true }); return }
      mkdirSync(dirname(this.marker), { recursive: true })
      writeJsonAtomic(this.marker, m)
    } catch { /* the marker must not hold a control command */ }
  }

  get quiet(): boolean { return !!this.state?.quiet }

  // The registry and the hook can confirm in either order. Consume the request
  // once, so a late confirmation cannot re-arm it after the person's next message.
  confirmed(): void {
    const pending = this.state?.pending
    if (!this.state || !pending?.personMessage) return
    const quiet = { by: pending.by, message: pending.personMessage }
    delete pending.personMessage
    this.save({ ...this.state, quiet })
  }

  /** The person's own message was already waiting, unread, when the clear took effect: it is the next message. */
  release(): void {
    if (this.state?.quiet) this.save({ ...this.state, quiet: undefined })
  }

  personArrived(by: string, message: string): boolean {
    const quiet = this.state?.quiet
    if (!this.state || !quiet || by !== quiet.by || message === quiet.message) return false
    this.save({ ...this.state, quiet: undefined })
    return true
  }

  leaving(pid: number, sid: string) {
    // A typed /clear can reach the hook before Claude updates its session file.
    return this.state?.pid === pid && (this.state.pending?.session_id_before === sid || this.state.registration?.session_id === sid)
  }

  register(pid: number, sid: string, source: string | null, at: string, before?: string) {
    if (!fileId(sid) || !(pid > 0)) return
    const pending = this.state?.pid === pid ? this.state.pending : null
    const elapsed = Date.parse(at) - Date.parse(pending?.at ?? '')
    const previous = this.state?.pid === pid ? this.state.registration : null
    const duplicate = !pending && source === 'clear' && previous?.session_id === sid && previous.source === 'clear'
    const by = source === 'clear' && pending && pending.session_id_before !== sid && (!before || before === pending.session_id_before)
      && elapsed >= 0 && elapsed <= 120_000 ? pending.by : duplicate ? previous.session_start_by : null
    if (by && pending) this.confirmed()
    this.save({ ...this.state, pid, pending: null, registration: { session_id: sid, source, session_started_at: at, session_start_by: by } })
    return before ?? (by ? pending?.session_id_before : undefined) ?? previous?.session_id
  }

  registration(sid: string | null) {
    const reg = this.state?.registration
    return reg && reg.session_id === sid ? reg : null
  }
}
