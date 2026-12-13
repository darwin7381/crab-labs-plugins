import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileId } from './background-agent-history.ts'
import { selectBytes } from './watch-json.ts'
import { isObservationTime } from './onsen-agent-rows.ts'

export type ContextSample = { context_limit: number | null; context_pct: number | null; context_at: string | null }
const fields = { session_id: true, context_window_size: true, context_used_pct: true, context_at: true } as const

export function readContext(dir: string, sid: string | null): ContextSample {
  if (fileId(sid)) try {
    const r = selectBytes(readFileSync(join(dir, sid + '.json')), fields)
    if (r?.session_id === sid) return {
      context_limit: Number.isSafeInteger(r.context_window_size) && Number(r.context_window_size) >= 0 ? Number(r.context_window_size) : null,
      context_pct: typeof r.context_used_pct === 'number' && Number.isFinite(r.context_used_pct) ? r.context_used_pct : null,
      context_at: isObservationTime(r.context_at) ? r.context_at : null,
    }
  } catch { /* no complete statusline record for this session */ }
  return { context_limit: null, context_pct: null, context_at: null }
}
