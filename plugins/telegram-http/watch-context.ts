import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileId } from './background-agent-history.ts'
import { isObservationTime } from './onsen-agent-rows.ts'

export type ContextSample = { context_limit: number | null; context_pct: number | null; context_at: string | null }
const fields = new Set(['session_id', 'context_window_size', 'context_used_pct', 'context_at'])
const space = (c: number) => c === 32 || c === 9 || c === 10 || c === 13

// Walk the top-level members as bytes. Only the four scalar fields above are decoded.
// Unknown strings and nested objects can contain commas, braces and names of context fields.
function statusline(bytes: Buffer) {
  const values: Record<string, unknown> = {}
  let pos = 0
  const whitespace = () => { while (space(bytes[pos]!)) pos++ }
  const stringEnd = () => {
    pos++
    while (pos < bytes.length) {
      const ch = bytes[pos++]
      if (ch === 34) return
      if (ch === 92) pos++
    }
    throw Error('unfinished string')
  }
  whitespace()
  if (bytes[pos++] !== 123) return null
  whitespace()
  while (bytes[pos] !== 125) {
    const keyStart = pos
    if (bytes[pos] !== 34) return null
    stringEnd()
    const key = JSON.parse(bytes.toString('utf8', keyStart, pos))
    whitespace()
    if (bytes[pos++] !== 58) return null
    whitespace()
    const start = pos
    let depth = 0
    for (; pos < bytes.length;) {
      const ch = bytes[pos]!
      if (ch === 34) { stringEnd(); continue }
      if (!depth && (ch === 44 || ch === 125)) break
      if (ch === 123 || ch === 91) depth++
      if (ch === 125 || ch === 93) depth--
      pos++
    }
    if (depth || pos === start) return null
    if (fields.has(key)) values[key] = bytes[start] === 123 || bytes[start] === 91 ? null : JSON.parse(bytes.toString('utf8', start, pos))
    if (bytes[pos] === 125) break
    if (bytes[pos++] !== 44) return null
    whitespace()
  }
  pos++
  whitespace()
  return pos === bytes.length ? values : null
}

export function readContext(dir: string, sid: string | null): ContextSample {
  if (fileId(sid)) try {
    const r = statusline(readFileSync(join(dir, sid + '.json')))
    if (r?.session_id === sid) return {
      context_limit: Number.isSafeInteger(r.context_window_size) && Number(r.context_window_size) >= 0 ? Number(r.context_window_size) : null,
      context_pct: typeof r.context_used_pct === 'number' && Number.isFinite(r.context_used_pct) ? r.context_used_pct : null,
      context_at: isObservationTime(r.context_at) ? r.context_at : null,
    }
  } catch { /* no complete statusline record for this session */ }
  return { context_limit: null, context_pct: null, context_at: null }
}
