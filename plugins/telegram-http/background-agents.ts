import { closeSync, fstatSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

export type AgentActivity = { description: string; last_activity_at: string | null }
export type IdleAgents = { agents: number; agent_details: AgentActivity[] }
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
  private decoder = new StringDecoder('utf8')
  private partial = ''
  private pending = new Map<string, Dispatch>()

  read(dir: string | null, sid: string | null): IdleAgents | null {
    if (!dir || !fileId(sid)) return null
    const file = join(dir, sid + '.jsonl'), sub = join(dir, sid, 'subagents')
    let fd: number | undefined
    try {
      fd = openSync(file, 'r')
      const st = fstatSync(fd)
      if (!st.isFile()) return null
      if (file !== this.file || st.ino !== this.ino || st.size < this.offset || (st.size === this.offset && st.mtimeMs !== this.mtime)) {
        this.file = file
        this.ino = st.ino
        this.offset = 0
        this.partial = ''
        this.decoder = new StringDecoder('utf8')
        this.pending.clear()
      }
      this.mtime = st.mtimeMs
      if (this.offset < st.size) {
        const buf = Buffer.allocUnsafe(Math.min(256 * 1024, st.size - this.offset))
        while (this.offset < st.size) {
          const n = readSync(fd, buf, 0, Math.min(buf.length, st.size - this.offset), this.offset)
          if (!n) throw new Error('transcript shortened during read')
          this.offset += n
          const lines = (this.partial + this.decoder.write(buf.subarray(0, n))).split('\n')
          this.partial = lines.pop()!
          for (const line of lines) if (line.trim()) this.record(JSON.parse(line), sub)
        }
      }
      return this.summary(sub)
    } catch {
      this.file = ''  // retry from the beginning after a failed read
      return null
    } finally { if (fd !== undefined) closeSync(fd) }
  }

  private record(row: any, sub: string): void {
    if (!row || row.isSidechain || row.isCompactSummary) return
    const content = row.message?.content
    if (row.type === 'assistant' && Array.isArray(content)) {
      for (const b of content) {
        if (b?.type === 'tool_use' && (b.name === 'Agent' || b.name === 'Task') && b.input?.run_in_background === true
          && typeof b.id === 'string' && !this.pending.has(b.id)) {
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
        if (b.is_error) { this.pending.delete(b.tool_use_id); continue }
        const result = results.length === 1 ? row.toolUseResult : null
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
    if ((origin && origin !== 'task-notification') || row.promptSource === 'user') return
    for (const text of textOf(queued ? row.attachment.prompt : content)) {
      const notice = typeof text === 'string' && /^\s*<task-notification>\s*<task-id>([\w-]+)<\/task-id>\s*(?:<tool-use-id>([^<>]+)<\/tool-use-id>\s*)?<status>(?:completed|failed|killed|stopped|cancelled)<\/status>/.exec(text)
      if (!notice) continue
      const [, id, tool] = notice
      if (tool) this.pending.delete(tool)
      else {
        const dispatch = [...this.pending].find(([, d]) => d.agentId === id)?.[0] ?? this.meta(sub, id!)?.toolUseId
        if (dispatch) this.pending.delete(dispatch)
      }
    }
  }

  private meta(sub: string, id: string): any {
    try { return JSON.parse(readFileSync(join(sub, `agent-${id}.meta.json`), 'utf8')) } catch { return null }
  }

  private summary(sub: string): IdleAgents {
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
