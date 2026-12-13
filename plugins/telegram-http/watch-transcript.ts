import { closeSync, fstatSync, openSync } from 'node:fs'
import { redact } from './duty-officer.ts'
import { isGenuineAssistant } from './liveness.ts'
import { isObservationTime } from './onsen-agent-rows.ts'
import { linesBack } from './transcript-lines.ts'
import { callUsage } from './transcript-usage.ts'

type RefusedAt = { at: string; category: string | null }
export type ModelRefusal = { since: string; count: number; last_at: string; category: string | null }
export type Compactions = { count: number; last_at: string | null; last_trigger: 'auto' | 'manual' | null;
  last_pre_tokens: number | null; last_post_tokens: number | null }
const emptyCompactions = (): Compactions => ({ count: 0, last_at: null, last_trigger: null, last_pre_tokens: null, last_post_tokens: null })
const tokens = (v: unknown): number | null => Number.isSafeInteger(v) && Number(v) >= 0 ? Number(v) : null

// One cursor per observed session. A partial last line waits for its newline, a replaced file starts from zero.
export class WatchTranscript {
  private file = ''
  private offset = 0
  private size = 0
  private compactions = emptyCompactions()
  private model: string | null = null
  private contextTokens: number | null = null

  private genuine = -Infinity
  private refusals: RefusedAt[] = []
  private refusal: ModelRefusal | null = null

  private result() {
    return { compactions: this.compactions, model: this.model, context_tokens: this.contextTokens, refusal: this.refusal }
  }

  read(path: string | null, sid: string | null, main: boolean) {
    const unavailable = { compactions: null, model: null, context_tokens: null, refusal: null }
    if (!path) return unavailable
    let fd: number
    try { fd = openSync(path, 'r') } catch { return unavailable }
    try {
      const stat = fstatSync(fd), file = JSON.stringify([sid, path, stat.dev, stat.ino])
      if (file !== this.file || stat.size < this.size) {
        this.file = file
        this.offset = this.size = 0
        this.genuine = -Infinity
        this.refusals = []
        this.refusal = null
        this.compactions = emptyCompactions()
        this.model = this.contextTokens = null
      }
      let next = this.offset, sawBoundary = false, sawReply = false
      if (stat.size === this.size) return this.result()
      for (const line of linesBack(fd, stat.size, this.offset, 8 * 1024 * 1024)) {
        next = Math.max(next, line.next)
        if (!line.text.includes('"compact_boundary"') && !line.text.includes('"model_refusal_no_fallback"') && !line.text.includes('"assistant"')) continue
        let row
        try { row = JSON.parse(line.text) } catch { continue }
        if (!row || row.isSidechain || row.agentId || row.sessionId && row.sessionId !== sid) continue
        if (row.type === 'system' && row.subtype === 'compact_boundary') {
          const meta = row.compactMetadata
          this.compactions = { ...this.compactions, count: this.compactions.count + 1, ...(!sawBoundary ? {
            last_at: isObservationTime(row.timestamp) ? row.timestamp : null,
            last_trigger: meta?.trigger === 'auto' || meta?.trigger === 'manual' ? meta.trigger : null,
            last_pre_tokens: tokens(meta?.preTokens), last_post_tokens: tokens(meta?.postTokens),
          } : {}) }
          sawBoundary = true
        } else if (row.type === 'system' && row.subtype === 'model_refusal_no_fallback') {
          if (isObservationTime(row.timestamp) && Date.parse(row.timestamp) > this.genuine) {
            const category = typeof row.apiRefusalCategory === 'string' ? redact(row.apiRefusalCategory.trim()) || null : null
            this.refusals.push({ at: row.timestamp, category })
          }
        } else if (isGenuineAssistant(row) && (!main || !row.querySource || row.querySource === 'repl_main_thread')) {
          if (isObservationTime(row.timestamp)) this.genuine = Math.max(this.genuine, Date.parse(row.timestamp))
          if (sawReply) continue
          const msg = row.message, u = msg?.usage
          const inputs = [u?.input_tokens, u?.cache_read_input_tokens, u?.cache_creation_input_tokens].filter(v => v !== undefined)
          this.model = typeof msg?.model === 'string' ? redact(msg.model.trim()) || null : null
          this.contextTokens = inputs.length && inputs.every(v => tokens(v) !== null) ? callUsage(u).in : null
          sawReply = true
        }
      }
      this.offset = next
      this.size = stat.size
      this.refusals = this.refusals.filter(r => Date.parse(r.at) > this.genuine)
      this.refusals.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
      const last = this.refusals.at(-1)
      this.refusal = last ? { since: this.refusals[0]!.at, count: this.refusals.length, last_at: last.at, category: last.category } : null
      return this.result()
    } catch {
      this.file = '' // a concurrent truncation may have interrupted a fold
      return unavailable
    } finally { closeSync(fd) }
  }
}
