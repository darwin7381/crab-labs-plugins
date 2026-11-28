// Follow only the registered main transcript. A local command by itself is an
// intention. The next real model call distinguishes an applied choice from an
// abandoned picker. Keep the command across partial writes and long turns.
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { labelModel, validModel } from './switch-picker.ts'

export type ModelCommand = { injected: boolean; at: number; value: string; selected: string | null; ran: string | null }

export class ModelTranscript {
  private file: string | null = null
  private inode = 0
  private offset = 0
  private rest = Buffer.alloc(0)
  private partial = false
  private command: ModelCommand | null = null
  private issued: { path: string | null; target: string; at: number }[] = []
  sent(path: string | null, target: string, at: number): void {
    this.issued = this.issued.filter(x => at - x.at < 30_000)
    this.issued.push({ path, target, at })
  }
  read(path: string | null): ModelCommand | null {
    if (!path) { this.file = null; this.command = null; return null }
    try {
      const st = statSync(path)
      if (path !== this.file || st.ino !== this.inode || st.size < this.offset) {
        this.file = path; this.inode = st.ino
        this.offset = Math.max(0, st.size - (1 << 20))
        this.partial = this.offset > 0
        this.rest = Buffer.alloc(0)
        this.command = null
      }
      if (st.size === this.offset) return this.command
      const fd = openSync(path, 'r')
      try {
        if (fstatSync(fd).ino !== this.inode) return null
        while (this.offset < st.size) {
          const b = Buffer.allocUnsafe(Math.min(256 * 1024, st.size - this.offset))
          const n = readSync(fd, b, 0, b.length, this.offset)
          if (!n) break
          this.offset += n
          const bytes = Buffer.concat([this.rest, b.subarray(0, n)])
          let start = 0
          for (let end = bytes.indexOf(10); end >= 0; end = bytes.indexOf(10, start)) {
            if (!this.partial) {
              try { this.record(JSON.parse(bytes.toString('utf8', start, end))) } catch {}
            }
            this.partial = false
            start = end + 1
          }
          this.rest = bytes.subarray(start)
          if (this.rest.length > 4 * 1024 * 1024) { this.rest = Buffer.alloc(0); this.partial = true }
        }
      } finally { closeSync(fd) }
      return this.command
    } catch { return null }
  }
  private record(r: any): void {
    if (!r || r.isSidechain || r.isApiErrorMessage) return
    const content = r.message?.content
    const c = Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' ? content[0].text : content
    if (r.type === 'user' && typeof c === 'string') {
      if (/^<command-name>/.test(c)) {
        if (c.startsWith('<command-name>/model</command-name>')) {
          const value = /<command-args>([^<]*)<\/command-args>/.exec(c)?.[1]?.trim() ?? ''
          const at = Date.parse(r.timestamp)
          const i = this.issued.findIndex(x => (!x.path || x.path === this.file) && x.target === value && at >= x.at && at - x.at < 30_000)
          if (i >= 0) this.issued.splice(i, 1)
          this.command = Number.isFinite(at) && (!value || validModel(value)) ? { injected: i >= 0, at, value, selected: null, ran: null } : null
        }
        return
      }
      if (this.command && /^<local-command-stdout>/.test(c)) {
        const m = /^<local-command-stdout>Set model to (?:`([^`]+)`|([^<]+?)(?: and saved|<\/))/i.exec(c)
        if (m) this.command.selected = labelModel(m[1] ?? m[2])
        else if (/^<local-command-stdout>(?:Kept model|Model unchanged|Cancelled)/i.test(c)) this.command = null
      }
    }
    if (!this.command || this.command.ran) return
    const model = r.type === 'assistant' ? r.message?.model : r.type === 'api-request' || r.subtype === 'api-request' ? r.params?.model : null
    if (r.querySource && r.querySource !== 'repl_main_thread') return
    if (validModel(model)) this.command.ran = model
  }
}
