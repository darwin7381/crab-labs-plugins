import { closeSync, fstatSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { BackgroundAgentHistory, descriptionOf, fileId, type AgentMeta } from './background-agent-history.ts'

import type { AgentActivity } from './onsen-agent-rows.ts'
export type { AgentActivity } from './onsen-agent-rows.ts'
export type BackgroundAgentSummary = { agents: number; agent_details: AgentActivity[] }

// Sidecars provide a tool-to-child association, never evidence that a child is running.
class Sidecars {
  private directoryVersion = ''
  private byTool = new Map<string, string>()
  private byId = new Map<string, AgentMeta>()
  private incomplete = new Map<string, { version: string; meta: AgentMeta | null }>()

  constructor(private readonly dir: string) {}

  get(id: string): AgentMeta | null {
    const known = this.byId.get(id)
    if (known) return known
    const path = join(this.dir, `agent-${id}.meta.json`)
    try {
      const st = statSync(path), version = [st.ino, st.size, st.mtimeMs, st.ctimeMs].join(':')
      const cached = this.incomplete.get(id)
      if (cached?.version === version) return cached.meta
      let meta: AgentMeta | null = null
      try {
        const { toolUseId, description } = JSON.parse(readFileSync(path, 'utf8'))
        meta = { toolUseId: typeof toolUseId === 'string' ? toolUseId : undefined, description: descriptionOf(description) }
      } catch { /* a concurrent writer may not have finished its JSON */ }
      if (meta?.toolUseId) this.byTool.set(meta.toolUseId, id)
      if (meta?.toolUseId && meta.description) {
        this.byId.set(id, meta)
        this.incomplete.delete(id)
      } else this.incomplete.set(id, { version, meta })
      return meta
    } catch { this.incomplete.delete(id); return null }
  }

  refresh(): void {
    try {
      const st = statSync(this.dir), version = [st.ino, st.mtimeMs, st.ctimeMs].join(':')
      if (version === this.directoryVersion) {
        for (const id of this.incomplete.keys()) this.get(id)
        return
      }
      this.directoryVersion = version
      const names = readdirSync(this.dir)
      for (const name of names) {
        const id = /^agent-([\w-]+)\.meta\.json$/.exec(name)?.[1]
        if (id) this.get(id)
      }
    } catch { /* the directory is created on the first child write */ }
  }

  id(tool: string): string | undefined { return this.byTool.get(tool) }

  lastWrite(id: string): string | null {
    try { return statSync(join(this.dir, `agent-${id}.jsonl`)).mtime.toISOString() } catch { return null }
  }
}

function matches(fd: number, offset: number, bytes: Buffer): boolean {
  const previous = Buffer.allocUnsafe(bytes.length)
  return readSync(fd, previous, 0, previous.length, offset) === previous.length && previous.equals(bytes)
}

class Transcript {
  private offset = 0
  private size = -1
  private mtime = 0
  private boundary: Buffer = Buffer.alloc(0)
  private partial: Buffer[] = []
  private hasRecord = false
  private bad: { offset: number; line: Buffer } | null = null
  private since: number | null = null
  private readonly history: BackgroundAgentHistory

  constructor(readonly file: string, readonly ino: number, private readonly sid: string, private readonly sidecars: Sidecars) {
    this.history = new BackgroundAgentHistory(id => sidecars.get(id))
  }

  replaced(fd: number, size: number, mtime: number): boolean {
    if (size < this.size || (size === this.size && mtime !== this.mtime)) return true
    if (size <= this.size) return false
    // Check just the malformed row on append. A repair needs a replay, another append does not.
    if (this.bad) return !matches(fd, this.bad.offset, this.bad.line)
    return this.boundary.length > 0 && !matches(fd, this.offset - this.boundary.length, this.boundary)
  }

  private parse(bytes: Buffer): boolean {
    const line = bytes.toString('utf8').trim()
    if (!line) return true
    let row
    try { row = JSON.parse(line) } catch { return false }
    this.history.record(row, this.sid)
    this.hasRecord = true
    return true
  }

  /** since: when the main process that is running now was started (ms), or null when it is not known. */
  read(fd: number, size: number, mtime: number, since: number | null = null): BackgroundAgentSummary | null {
    this.size = size
    this.mtime = mtime
    this.since = since
    if (this.bad) return null
    if (this.offset < size) {
      const buf = Buffer.allocUnsafe(Math.min(256 * 1024, size - this.offset))
      while (this.offset < size) {
        const n = readSync(fd, buf, 0, Math.min(buf.length, size - this.offset), this.offset)
        if (!n) throw Error('transcript shortened during read')
        const bytes = buf.subarray(0, n)
        let start = 0
        for (let nl = bytes.indexOf(10); nl >= 0; nl = bytes.indexOf(10, start)) {
          const end = bytes.subarray(start, nl + 1)
          const line = this.partial.length ? Buffer.concat([...this.partial, end]) : end
          this.partial = []
          if (!this.parse(line)) {
            this.bad = { offset: this.offset + nl + 1 - line.length, line: Buffer.from(line) }
            return null
          }
          start = nl + 1
        }
        if (start < n) this.partial.push(Buffer.from(bytes.subarray(start)))
        this.offset += n
        this.boundary = n >= 128 ? Buffer.from(bytes.subarray(n - 128)) : Buffer.concat([this.boundary, bytes]).subarray(-128)
      }
      const tail = this.partial.at(-1)
      if (tail && tail.toString('utf8', Math.max(0, tail.length - 128)).trimEnd().endsWith('}')) {
        if (this.parse(Buffer.concat(this.partial))) this.partial = []
      }
    }
    if (this.partial.length && !this.hasRecord) return null
    const pending = this.history.pending
    const agent_details: AgentActivity[] = []
    let refreshed = false
    const refresh = () => {
      if (!refreshed) { this.sidecars.refresh(); refreshed = true }
    }
    this.history.reconcileReturns(refresh, tool => this.sidecars.id(tool))
    let agents = 0
    for (const child of pending.values()) {
      if (!child.id) {
        refresh()
        const id = this.sidecars.id(child.tool)
        if (id) this.history.bind(child, id)
        if (!pending.has(child.tool)) continue
      }
      if (this.ended(child)) continue
      agents++
      if (agent_details.length < 2) agent_details.push({
        description: child.description || descriptionOf(child.id && this.sidecars.get(child.id)?.description),
        last_activity_at: child.id ? this.sidecars.lastWrite(child.id) : null,
      })
    }
    return { agents, agent_details }
  }

  // A child runs inside the main process that started it. One whose own transcript was last written before the
  // main process that runs now was started belongs to an earlier process: it is gone and no return for it will
  // ever be recorded. (2027-01-01: two checkers of 12-30 stayed listed under their main for 63 hours.)
  private ended(child: { id: string | null }): boolean {
    if (this.since === null || !child.id) return false
    const at = this.sidecars.lastWrite(child.id)
    return at !== null && Date.parse(at) < this.since
  }

  pinOrder(): string[] {
    const ids: string[] = []
    for (const child of this.history.pending.values()) {
      if (this.ended(child)) continue
      ids.push(child.tool, child.id ?? child.tool)
      if (ids.length === 4) break
    }
    return ids
  }

  /** The children the history holds open, by id, with the time each one's own transcript was last written. */
  open(): Array<{ id: string; last_write_at: string | null }> {
    this.sidecars.refresh()
    const out: Array<{ id: string; last_write_at: string | null }> = []
    for (const child of this.history.pending.values()) {
      const id = child.id ?? this.sidecars.id(child.tool)
      if (id) out.push({ id, last_write_at: this.sidecars.lastWrite(id) })
    }
    return out
  }
}

/** Read only this main's transcript. An empty readable file is authoritative after /clear. */
export type AgentReadReason = 'session_unknown' | 'transcript_missing' | 'transcript_unreadable'
export class BackgroundAgents {
  unavailable?: AgentReadReason
  private current: Transcript | null = null

  /** since: when the main process that is running now was started (ms): children of an earlier process are not counted. */
  read(dir: string | null, sid: string | null, since: number | null = null): BackgroundAgentSummary | null {
    this.unavailable = !fileId(sid) ? 'session_unknown' : !dir ? 'transcript_missing' : 'transcript_unreadable'
    if (!dir || !fileId(sid)) return null
    const file = join(dir, sid + '.jsonl')
    let fd: number | undefined
    try {
      fd = openSync(file, 'r')
      const st = fstatSync(fd)
      if (!st.isFile()) return null
      if (!this.current || this.current.file !== file || this.current.ino !== st.ino || this.current.replaced(fd, st.size, st.mtimeMs)) {
        this.current = new Transcript(file, st.ino, sid, new Sidecars(join(dir, sid, 'subagents')))
      }
      const summary = this.current.read(fd, st.size, st.mtimeMs, since)
      if (summary) this.unavailable = undefined
      return summary
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') this.unavailable = 'transcript_missing'
      this.current = null
      return null
    } finally { if (fd !== undefined) closeSync(fd) }
  }

  /** Identifiers of the first two pending dispatches in the pin's existing order (after read). */
  pinOrder(): string[] { return this.current?.pinOrder() ?? [] }

  /** The children still open under this main (read() first, same cursor): [] when there are none or it cannot be read. */
  open(dir: string | null, sid: string | null): Array<{ id: string; last_write_at: string | null }> {
    return this.read(dir, sid) && this.current ? this.current.open() : []
  }
}

/** A child's own transcript: <dir>/<main session>/subagents/agent-<id>.jsonl */
export function childTranscript(dir: string, sid: string, id: string): string {
  return join(dir, sid, 'subagents', `agent-${id}.jsonl`)
}

/** The model each sub-agent still open under a main last answered with. since: when the main process was started;
 *  a child whose own transcript was not written after that belongs to an earlier process and is not running in this one. */
export function openChildModels(reader: BackgroundAgents, dir: string, sid: string, since: number | null,
  modelOf: (transcript: string) => string | null): string[] {
  const out: string[] = []
  for (const child of reader.open(dir, sid)) {
    if (since !== null && (!child.last_write_at || Date.parse(child.last_write_at) < since)) continue
    const model = modelOf(childTranscript(dir, sid, child.id))
    if (model) out.push(model)
  }
  return out
}
