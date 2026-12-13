import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { redact } from './duty-officer.ts'
import { isGenuineAssistant } from './liveness.ts'
import { isObservationTime } from './onsen-agent-rows.ts'
import { appendedLines } from './transcript-lines.ts'
import { callUsage } from './transcript-usage.ts'
import { selectRecord } from './watch-json.ts'

export type ModelRefusal = { since: string; count: number; last_at: string; category: string | null }
export type Compactions = { count: number; last_at: string | null; last_trigger: 'auto' | 'manual' | null;
  last_pre_tokens: number | null; last_post_tokens: number | null }
type Row = Record<string, any>
const emptyCompactions = (): Compactions => ({ count: 0, last_at: null, last_trigger: null, last_pre_tokens: null, last_post_tokens: null })
const tokens = (v: unknown): number | null => Number.isSafeInteger(v) && Number(v) >= 0 ? Number(v) : null
const belongs = (r: Row | null, sid: string | null): r is Row => !!r && !r.isSidechain && !r.agentId && (!r.sessionId || r.sessionId === sid)
const forWork = (r: Row, main: boolean) => !main || !r.querySource || r.querySource === 'repl_main_thread'
const workWindow = 8 * 1024 * 1024 // the outer window of 1.59.51's lastGenuineAssistantFile
const fields = { type: true, subtype: true, timestamp: true, sessionId: true, isSidechain: true, agentId: true, querySource: true,
  isApiErrorMessage: true, apiRefusalCategory: true, compactMetadata: { trigger: true, preTokens: true, postTokens: true },
  message: { model: true, usage: { input_tokens: true, cache_read_input_tokens: true, cache_creation_input_tokens: true } } } as const

function reply(row: Row, offset: number) {
  const msg = row.message, u = msg?.usage
  const inputs = [u?.input_tokens, u?.cache_read_input_tokens, u?.cache_creation_input_tokens].filter(v => v !== undefined)
  return { offset, model: typeof msg?.model === 'string' ? redact(msg.model.trim()) || null : null,
    context_tokens: inputs.length && inputs.every(v => tokens(v) !== null) ? callUsage(u).in : null }
}

function transcriptRow(fd: number, line: { start: number; next: number; text: string }): Row | null {
  if (!line.text) return line.next - line.start > 1 ? selectRecord(fd, line.start, line.next - line.start - 1, fields) : null
  if (!line.text.includes('"compact_boundary"') && !line.text.includes('"model_refusal_no_fallback"') && !line.text.includes('"assistant"')) return null
  try { return JSON.parse(line.text) } catch { return null }
}

// One cursor per observed session. A partial last line waits for its newline, a replaced file starts from zero.
export class WatchTranscript {
  private file = ''
  private cursor = { scanned: 0, start: 0 }
  private size = 0
  private mtime = 0
  private compactions = emptyCompactions()
  private lastReply?: ReturnType<typeof reply>
  private partialReply?: ReturnType<typeof reply>
  private genuine = -Infinity
  private refusals: { at: string; ms: number; offset: number; category: string | null }[] = []
  private refusal: ModelRefusal | null = null

  private result() {
    const last = this.partialReply ?? this.lastReply
    const visible = last && (this.size <= workWindow || last.offset > this.size - workWindow)
    return { compactions: this.compactions, model: visible ? last.model : null, context_tokens: visible ? last.context_tokens : null, refusal: this.refusal }
  }

  read(path: string | null, sid: string | null, main: boolean) {
    const unavailable = { compactions: null, model: null, context_tokens: null, refusal: null }
    if (!path) return unavailable
    let fd: number
    try { fd = openSync(path, 'r') } catch { this.file = ''; return unavailable }
    try {
      const stat = fstatSync(fd), file = JSON.stringify([sid, path, stat.dev, stat.ino])
      if (!stat.isFile()) return unavailable
      if (file !== this.file || stat.size < this.size || stat.size === this.size && stat.mtimeMs !== this.mtime) {
        this.file = file
        this.cursor = { scanned: 0, start: 0 }
        this.size = 0
        this.genuine = -Infinity
        this.refusals = []
        this.refusal = null
        this.compactions = emptyCompactions()
        this.lastReply = this.partialReply = undefined
      }
      if (stat.size === this.size && this.cursor.scanned === stat.size) return this.result()
      for (const line of appendedLines(fd, stat.size, this.cursor)) {
        const row = transcriptRow(fd, line)
        if (!belongs(row, sid)) continue
        if (row.type === 'system' && row.subtype === 'compact_boundary') {
          const meta = row.compactMetadata
          this.compactions = { count: this.compactions.count + 1, last_at: isObservationTime(row.timestamp) ? row.timestamp : null,
            last_trigger: meta?.trigger === 'auto' || meta?.trigger === 'manual' ? meta.trigger : null,
            last_pre_tokens: tokens(meta?.preTokens), last_post_tokens: tokens(meta?.postTokens) }
        } else if (row.type === 'system' && row.subtype === 'model_refusal_no_fallback') {
          if (isObservationTime(row.timestamp) && Date.parse(row.timestamp) > this.genuine) {
            const category = typeof row.apiRefusalCategory === 'string' ? redact(row.apiRefusalCategory.trim()) || null : null
            this.refusals.push({ at: row.timestamp, ms: Date.parse(row.timestamp), offset: line.start, category })
          }
        } else if (isGenuineAssistant(row)) {
          if (isObservationTime(row.timestamp)) this.genuine = Math.max(this.genuine, Date.parse(row.timestamp))
          if (forWork(row, main) && (!this.lastReply || line.start > this.lastReply.offset)) this.lastReply = reply(row, line.start)
        }
      }
      this.size = stat.size
      this.mtime = stat.mtimeMs
      if (this.cursor.scanned < stat.size) return unavailable // still reconstructing this inode's totals
      this.refusals = this.refusals.filter(r => r.ms > this.genuine).sort((a, b) => a.ms - b.ms || a.offset - b.offset)
      const last = this.refusals.at(-1)
      this.refusal = last ? { since: this.refusals[0]!.at, count: this.refusals.length, last_at: last.at, category: last.category } : null
      // The legacy work tail also accepts a complete assistant JSON object that has no final newline.
      this.partialReply = undefined
      const next = this.cursor.start
      const lastByte = Buffer.allocUnsafe(1)
      if (next < stat.size && stat.size - next <= workWindow && readSync(fd, lastByte, 0, 1, stat.size - 1) === 1
        && (lastByte[0] === 125 || lastByte[0]! <= 32)) {
        const partial = selectRecord(fd, next, stat.size - next, fields)
        if (belongs(partial, sid) && isGenuineAssistant(partial) && forWork(partial, main)) this.partialReply = reply(partial, next)
      }
      return this.result()
    } catch {
      this.file = '' // a concurrent truncation may have interrupted a fold
      return unavailable
    } finally { closeSync(fd) }
  }
}
