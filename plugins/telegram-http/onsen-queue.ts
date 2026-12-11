import { redact } from './duty-officer.ts'
import { isObservationTime } from './onsen-agent-rows.ts'

export type QueueItem = { kind: string; from: string; at: string; preview: string }
export type QueueDetails = { oldest_at: string | null; items: QueueItem[] | null; from_owner?: number; from_supervisor?: number }
export type ObservationQueue = { pending: number | null; unread_by_member: number | null } & Partial<QueueDetails>
export type QueuePriority = { supervisor?: string | null; withPriorityCounts?: boolean }

/** The connector also records Joey's Telegram account name, numeric ID and form
 * answers under these source kinds. A message mentioning Joey has no priority. */
const ownerKind = (kind: unknown) => kind === 'joey_tg' || kind === 'joey_form' || kind === 'joey_edit' || kind === 'joey'
export type QueueSender = { from: string; from_kind?: string | null }

/** Onsen knows who wrote a person_message even when it arrived through Joey's
 * Telegram or form path. Keep this identity with the queue across a restart. */
export function queueOrigin(kind: string, from: string, sender?: QueueSender) {
  if (typeof sender?.from !== 'string' || !sender.from.trim()) return { kind, from }
  if (ownerKind(kind) && sender.from.toLowerCase() !== 'joey') {
    kind = sender.from_kind === 'agent' ? 'peer_call' : 'other'
  }
  return { kind, from: sender.from }
}

export function queueRank(item: { kind?: unknown; from?: unknown }, supervisor?: string | null): 0 | 1 | 2 {
  const from = typeof item.from === 'string' ? item.from.trim().toLowerCase() : ''
  if (from === 'joey') return 0
  if (from && typeof supervisor === 'string' && from === supervisor.trim().toLowerCase()) return 1
  return ownerKind(item.kind) ? 0 : 2
}

export function queueItem(kind: unknown, from: unknown, at: string, text: unknown): QueueItem | null {
  if (typeof kind !== 'string' || !kind || typeof from !== 'string' || !from || typeof text !== 'string') return null
  // Mask the whole input before cutting it. A credential can straddle the preview boundary.
  const flat = redact(text.replace(/\s+/gu, ' ').trim())
  return { kind, from, at, preview: Array.from(flat.slice(0, 160)).slice(0, 80).join('') }
}

/** Both sources describe the instant an item entered the queue, even after it was offered or put back. */
export function queueDetails<T extends { kind: unknown; from: unknown; at: unknown }>(rows: readonly (T | null)[],
  describe: (row: T, at: string) => QueueItem | null, priority: QueuePriority = {}): QueueDetails {
  let oldest: { at: string; ms: number } | undefined
  let from_owner = 0, from_supervisor = 0, knownSenders = true
  const dated: { row: T; at: string; ms: number; rank: number }[] = []
  for (const row of rows) {
    if (!row || typeof row.from !== 'string' || !row.from) knownSenders = false
    if (!row) continue
    const rank = queueRank(row, priority.supervisor)
    if (rank === 0) from_owner++
    if (rank === 1) from_supervisor++
    if (!isObservationTime(row.at)) continue
    const at = row.at, ms = Date.parse(at)
    if (!oldest || oldest.ms > ms) oldest = { at, ms }
    dated.push({ row, at, ms, rank })
  }
  const totals = priority.withPriorityCounts && knownSenders ? { from_owner, from_supervisor } : {}
  if (dated.length !== rows.length) return { oldest_at: null, items: null, ...totals }
  dated.sort((a, b) => a.rank - b.rank || a.ms - b.ms)
  const items: QueueItem[] = []
  for (const { row, at } of dated.slice(0, 5)) {
    const item = describe(row, at)
    if (!item) return { oldest_at: oldest?.at ?? null, items: null, ...totals }
    items.push(item)
  }
  return { oldest_at: oldest?.at ?? null, items, ...totals }
}
