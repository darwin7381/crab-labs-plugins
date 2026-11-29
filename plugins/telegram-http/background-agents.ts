import { closeSync, fstatSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

export type AgentActivity = { description: string; last_activity_at: string | null }
export type BackgroundAgentSummary = { agents: number; agent_details: AgentActivity[] }
type Dispatch = { description: string; agentId: string | null }
const fileId = (id: unknown): id is string => typeof id === 'string' && /^[\w-]+$/.test(id)
const descriptionOf = (s: unknown): string => typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : ''
const textOf = (c: any): string[] => typeof c === 'string' ? [c] : Array.isArray(c) ? c.filter(b => b?.type === 'text').map(b => b.text) : []

/** Replay this main's dispatches once, then read only complete appended rows. An agent survives a quiet child,
 * a turn end and a daemon restart, until its terminal notification is delivered into this main's conversation. */
export class BackgroundAgents {
  private file = ''
  private ino = 0
  private offset = 0
  private mtime = 0
  private boundary = Buffer.alloc(0)
  private decoder = new StringDecoder('utf8')
  private partial: string[] = []
  private hasRecord = false
  private malformed = false
  private dispatched = new Set<string>()
  private pending = new Map<string, Dispatch>()

  read(dir: string | null, sid: string | null): BackgroundAgentSummary | null {
    if (!dir || !fileId(sid)) return null
    const file = join(dir, sid + '.jsonl'), sub = join(dir, sid, 'subagents')
    let fd: number | undefined
    try {
      fd = openSync(file, 'r')
      const st = fstatSync(fd)
      if (!st.isFile()) return null
      const changed = st.size !== this.offset || st.mtimeMs !== this.mtime
      let reset = file !== this.file || st.ino !== this.ino || st.size < this.offset || (changed && (this.malformed || st.size === this.offset))
      if (!reset && st.size > this.offset && this.boundary.length) {
        // A truncate and regrow between polls can keep both the inode and a size above the cursor.
        const previous = Buffer.allocUnsafe(this.boundary.length)
        reset = readSync(fd, previous, 0, previous.length, this.offset - previous.length) !== previous.length || !previous.equals(this.boundary)
      }
      if (reset) {
        this.file = file
        this.ino = st.ino
        this.offset = 0
        this.boundary = Buffer.alloc(0)
        this.partial = []
        this.hasRecord = false
        this.malformed = false
        this.decoder = new StringDecoder('utf8')
        this.dispatched.clear()
        this.pending.clear()
      }
      this.mtime = st.mtimeMs
      if (this.malformed) return null
      if (this.offset < st.size) {
        const buf = Buffer.allocUnsafe(Math.min(256 * 1024, st.size - this.offset))
        while (this.offset < st.size) {
          const n = readSync(fd, buf, 0, Math.min(buf.length, st.size - this.offset), this.offset)
          if (!n) throw new Error('transcript shortened during read')
          this.offset += n
          if (this.offset === st.size) this.boundary = Buffer.from(buf.subarray(Math.max(0, n - 128), n))
          const lines = this.decoder.write(buf.subarray(0, n)).split('\n')
          const tail = lines.pop()!
          if (lines.length && this.partial.length) {
            lines[0] = this.partial.join('') + lines[0]
            this.partial = []
          }
          if (tail) this.partial.push(tail)
          for (const line of lines) {
            if (!line.trim()) continue
            let row
            try { row = JSON.parse(line) } catch {
              this.malformed = true
              this.offset = st.size
              return null
            }
            this.record(row, sub)
          }
        }
        // A complete final JSONL record may omit its trailing newline.
        if (this.partial.at(-1)?.trimEnd().endsWith('}')) {
          let row
          try { row = JSON.parse(this.partial.join('')) } catch {}
          if (row) { this.record(row, sub); this.partial = [] }
        }
      }
      return this.partial.length && !this.hasRecord ? null : this.summary(sub)
    } catch {
      this.file = ''  // retry from the beginning after a failed read
      return null
    } finally { if (fd !== undefined) closeSync(fd) }
  }

  private record(row: any, sub: string): void {
    this.hasRecord = true
    if (!row || row.isSidechain || row.isCompactSummary) return
    const content = row.message?.content
    if (row.type === 'assistant' && Array.isArray(content)) {
      for (const b of content) {
        if (b?.type === 'tool_use' && (b.name === 'Agent' || b.name === 'Task') && b.input?.run_in_background === true
          && typeof b.id === 'string' && !this.dispatched.has(b.id)) {
          this.dispatched.add(b.id)
          this.pending.set(b.id, { description: descriptionOf(b.input.description), agentId: null })
        }
      }
      return
    }
    if (!this.pending.size) return
    if (row.type === 'user' && Array.isArray(content)) {
      const results = content.filter(b => b?.type === 'tool_result')
      for (const b of results) {
        const d = this.pending.get(b.tool_use_id)
        if (!d) continue
        const result = results.length === 1 ? row.toolUseResult : null
        if (b.is_error || (result?.isAsync === false && result.status === 'completed')) { this.pending.delete(b.tool_use_id); continue }
        const id = result?.agentId ?? /\bagentId:\s*([\w-]+)/.exec(textOf(b.content).join('\n'))?.[1]
        if (fileId(id)) d.agentId = id
        if (!d.description) d.description = descriptionOf(result?.description)
      }
      if (results.length) return
    }
    // An enqueue can sit outside the turn. Only the user message or an absorbed queued_command is delivery.
    const queued = row.type === 'attachment' && row.attachment?.type === 'queued_command'
    if (row.type !== 'user' && !queued) return
    const origin = (queued ? row.attachment.origin : row.origin)?.kind
    if ((origin && origin !== 'task-notification') || row.turnOrigin === 'human' || row.promptSource === 'typed' || row.promptSource === 'user') return
    for (const text of textOf(queued ? row.attachment.prompt : content)) {
      if (typeof text !== 'string' || !text.trimStart().startsWith('<task-notification>')) continue
      // Older envelopes also have an output-file in the header. Never interpret tags quoted in the child's result.
      const header = text.split(/<summary>|<result>|<\/task-notification>/, 1)[0]!
      const id = /<task-id>([\w-]+)<\/task-id>/.exec(header)?.[1]
      if (!id || !/<status>(?:completed|failed|killed|stopped|cancelled)<\/status>/.test(header)) continue
      const tool = /<tool-use-id>([^<>]+)<\/tool-use-id>/.exec(header)?.[1]
        ?? [...this.pending].find(([, d]) => d.agentId === id)?.[0] ?? this.meta(sub, id)?.toolUseId
      if (tool) this.pending.delete(tool)
    }
  }

  private meta(sub: string, id: string): any {
    try { return JSON.parse(readFileSync(join(sub, `agent-${id}.meta.json`), 'utf8')) } catch { return null }
  }

  private summary(sub: string): BackgroundAgentSummary {
    const first = [...this.pending.values()].slice(0, 2)
    if (first.some(d => !d.agentId)) {
      // Some launch results omit the child id. The sidecar links it to a specific main tool call.
      let names: string[] = []
      try { names = readdirSync(sub) } catch {}
      for (const name of names) {
        const id = /^agent-([\w-]+)\.meta\.json$/.exec(name)?.[1]
        if (!id) continue
        const meta = this.meta(sub, id), d = this.pending.get(meta?.toolUseId)
        if (d && !d.agentId) { d.agentId = id; if (!d.description) d.description = descriptionOf(meta.description) }
      }
    }
    return { agents: this.pending.size, agent_details: first.map(d => {
      let last: string | null = null
      if (d.agentId) {
        try { last = statSync(join(sub, `agent-${d.agentId}.jsonl`)).mtime.toISOString() } catch {}
        if (!d.description) d.description = descriptionOf(this.meta(sub, d.agentId)?.description)
      }
      return { description: d.description, last_activity_at: last }
    }) }
  }
}
