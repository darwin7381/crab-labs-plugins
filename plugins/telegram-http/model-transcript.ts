// Model evidence from one registered main transcript. Command output is paired
// with its own local command; newer main-thread calls supersede earlier choices.
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { ModelRecords } from './model-records.ts'
import { validModel } from './switch-picker.ts'

export type TranscriptMark = { path: string; ino: number; size: number }
type Submission = { path: string | null; target: string; at: number; until: number; fence?: TranscriptMark; seen?: { ino: number; pos: number } }
const COMMAND_OUTPUT_MS = 30_000
export function markTranscript(path: string | null): TranscriptMark | undefined {
  if (path) try { const s = statSync(path); return { path, ino: s.ino, size: s.size } } catch {}
}
export class ModelTranscript {
  private file: string | null = null
  private inode = 0
  private offset = 0
  private rest = Buffer.alloc(0)
  private partial = false
  private records = new ModelRecords()
  private issued: Submission[] = []
  catchingUp = false
  get submissions(): readonly Submission[] { return this.issued }
  restoreSubmissions(rows: unknown): void {
    if (Array.isArray(rows)) this.issued = rows.filter(s => typeof s?.path === 'string' && validModel(s.target) && Number.isFinite(s.at) && Number.isFinite(s.until))
  }
  sent(path: string | null, target: string, at: number, fence?: TranscriptMark): void {
    this.issued = this.issued.filter(x => at <= x.until)
    this.issued.push({ path, target, at, until: at + COMMAND_OUTPUT_MS, fence })
  }
  /** A delayed picker may only transcribe the submitted command when it is answered or superseded. */
  awaitOutput(target: string, typed: number, now: number): void {
    const sent = this.issued.find(x => x.target === target && x.at === typed)
    if (sent && !sent.seen) sent.until = now + COMMAND_OUTPUT_MS
  }
  after(mark: TranscriptMark | undefined, pos: number): boolean {
    return !mark || mark.path !== this.file || mark.ino !== this.inode || pos > mark.size
  }
  read(path: string | null): ModelRecords | null {
    this.catchingUp = false
    if (!path) { this.file = null; return null }
    try {
      const st = statSync(path)
      if (path !== this.file || st.ino !== this.inode || st.size < this.offset) {
        this.file = path; this.inode = st.ino; this.offset = 0; this.partial = false
        this.rest = Buffer.alloc(0); this.records = new ModelRecords()
      }
      if (st.size === this.offset) return this.records
      const sid = basename(path, '.jsonl'), stop = Math.min(st.size, this.offset + (8 << 20))
      const fd = openSync(path, 'r')
      try {
        if (fstatSync(fd).ino !== this.inode) return null
        while (this.offset < stop) {
          const b = Buffer.allocUnsafe(Math.min(256 * 1024, stop - this.offset))
          const n = readSync(fd, b, 0, b.length, this.offset)
          if (!n) break
          this.offset += n
          const bytes = Buffer.concat([this.rest, b.subarray(0, n)])
          let start = 0
          for (let end = bytes.indexOf(10); end >= 0; end = bytes.indexOf(10, start)) {
            if (!this.partial) try {
              const row = JSON.parse(bytes.toString('utf8', start, end))
              const pos = this.offset - bytes.length + end + 1
              if (!row.sessionId || row.sessionId === sid) this.records.record(row, pos, (value, at) => {
                const sent = this.issued.find(x => x.path === path && x.target === value && at >= x.at && at <= x.until &&
                  this.after(x.fence, pos) && (!x.seen || (x.seen.ino === this.inode && x.seen.pos === pos)))
                if (!sent) return false
                sent.seen = { ino: this.inode, pos }
                return true
              })
            } catch {}
            this.partial = false; start = end + 1
          }
          this.rest = bytes.subarray(start)
          if (this.rest.length > 4 * 1024 * 1024) { this.rest = Buffer.alloc(0); this.partial = true }
        }
      } finally { closeSync(fd) }
      this.catchingUp = this.offset < st.size
      return this.catchingUp ? null : this.records
    } catch { return null }
  }
}
