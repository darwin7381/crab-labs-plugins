import { redact } from './duty-officer.ts'
import { isObservationTime } from './onsen-agent-rows.ts'

export type QueueItem = { kind: string; from: string; at: string; preview: string }
export type QueueDetails = { oldest_at: string | null; items: QueueItem[] | null }
export type ObservationQueue = { pending: number | null; unread_by_member: number | null } & Partial<QueueDetails>

export function queueItem(kind: unknown, from: unknown, at: string, text: unknown): QueueItem | null {
  if (typeof kind !== 'string' || !kind || typeof from !== 'string' || !from || typeof text !== 'string') return null
  // Mask the whole input before cutting it. A credential can straddle the preview boundary.
  const flat = redact(text.replace(/\s+/gu, ' ').trim())
  return { kind, from, at, preview: Array.from(flat.slice(0, 160)).slice(0, 80).join('') }
}

/** Both sources describe the instant an item entered the queue, even after it was offered or put back. */
export function queueDetails<T>(rows: readonly T[], arrived: (row: T) => unknown,
  describe: (row: T, at: string) => QueueItem | null): QueueDetails {
  const unknown = { oldest_at: null, items: null }
  const dated: { row: T; at: string; ms: number }[] = []
  for (const row of rows) {
    const at = arrived(row)
    if (!isObservationTime(at)) return unknown
    dated.push({ row, at, ms: Date.parse(at) })
  }
  dated.sort((a, b) => a.ms - b.ms)
  const items: QueueItem[] = []
  for (const { row, at } of dated.slice(0, 5)) {
    const item = describe(row, at)
    if (!item) return unknown
    items.push(item)
  }
  return { oldest_at: items[0]?.at ?? null, items }
}
