import { closeSync, fstatSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { BackgroundAgentHistory, descriptionOf, fileId, type AgentMeta } from './background-agent-history.ts'

export type AgentActivity = { description: string; last_activity_at: string | null }
export type BackgroundAgentSummary = { agents: number; agent_details: AgentActivity[] }

// Sidecars provide a tool-to-child association, never evidence that a child is running.
class Sidecars {
  private directoryVersion = ''
  private byTool = new Map<string, string>()
  private byId = new Map<string, AgentMeta>()
  private incomplete = new Set<string>()

  constructor(private readonly dir: string) {}

  get(id: string): AgentMeta | null {
    const known = this.byId.get(id)
    if (known) return known
    try {
      const { toolUseId, description } = JSON.parse(readFileSync(join(this.dir, `agent-${id}.meta.json`), 'utf8'))
      const meta = { toolUseId, description: descriptionOf(description) }
      if (typeof meta.toolUseId !== 'string') { this.incomplete.add(id); return meta }
      this.byTool.set(meta.toolUseId, id)
      this.byId.set(id, meta)
      this.incomplete.delete(id)
      return meta
    } catch { return null }
  }

  refresh(): void {
    try {
      const st = statSync(this.dir), version = [st.ino, st.mtimeMs, st.ctimeMs].join(':')
      if (version === this.directoryVersion) {
        for (const id of this.incomplete) this.get(id)
        return
      }
      this.directoryVersion = version
      const names = readdirSync(this.dir)
      for (const name of names) {
        const id = /^agent-([\w-]+)\.meta\.json$/.exec(name)?.[1]
        if (id && !this.byId.has(id) && !this.get(id)) this.incomplete.add(id)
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

  read(fd: number, size: number, mtime: number): BackgroundAgentSummary | null {
    this.size = size
    this.mtime = mtime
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
    for (const child of pending.values()) {
      if (!child.id) {
        refresh()
        const id = this.sidecars.id(child.tool)
        if (id) this.history.bind(child, id)
        if (!pending.has(child.tool)) continue
      }
      agent_details.push({
        description: child.description || descriptionOf(child.id && this.sidecars.get(child.id)?.description),
        last_activity_at: child.id ? this.sidecars.lastWrite(child.id) : null,
      })
      if (agent_details.length === 2) break
    }
    return { agents: pending.size, agent_details }
  }
}

/** Read only this main's transcript. An empty readable file is authoritative after /clear. */
export class BackgroundAgents {
  private current: Transcript | null = null

  read(dir: string | null, sid: string | null): BackgroundAgentSummary | null {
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
      return this.current.read(fd, st.size, st.mtimeMs)
    } catch {
      this.current = null
      return null
    } finally { if (fd !== undefined) closeSync(fd) }
  }
}
