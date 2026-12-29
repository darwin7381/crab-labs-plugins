import { createHash } from 'node:crypto'
import { isTakePage, type TakeMode } from './onsen-take.ts'
import { contextMessageLine, isNonPersonKind, memberOfTg, type MemberKind } from './onsen-client.ts'

export const claudeSessionId = (id?: string | null): boolean =>
  !!id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)

/** Onsen accepts a decimal suffix. The transcript's UUID survives a new PID, tmux pane or connector. */
export function roamerSessionId(member: string, uuid: string): string {
  const digest = createHash('sha256').update(uuid.toLowerCase()).digest('hex').slice(0, 32)
  return `${member}.roam.${BigInt('0x' + digest)}`
}

export type InboxItem = {
  id: string; number: number; member: string; session_id: string | null; kind: string; from: string; from_kind?: MemberKind | null; waiter?: string
  state: string; reason: string | null; note?: string | null; released?: boolean; failures?: number; version: number; created_at?: string; expires_at?: string | null; updated_at: string; not_before?: string | null
  in_session_at?: string | null; deadline?: string | null; half_done?: boolean; relay?: string | null; refs: Array<{ kind: string; value: string }>
  message_id?: string | null; action_id?: string | null; call_id?: string | null; mail_id?: string | null
  events?: Array<{ kind: string; note: string | null; at?: string; claim_id?: string | null; session_id?: string | null; state?: string; reason?: string | null }>; payload: Record<string, any>
  claim?: { id: string; connector: string; taken_at: string; expires_at: string; session_id: string | null } | null
}

/** Only references travel in the M1 and lane journals. A waiting reference owns no claim. */
export type ReceivingState = { status: string; turn?: string | null; lastTurn?: string | null }
export type ReceivingTarget = { session_id: string; claude_pid: number; tmux: string; transcript: string; transcriptOffset?: number; stateAtOffer?: ReceivingState }
export type ItemRef = {
  destination?: string | null
  target?: ReceivingTarget
  onsen_item_id: string; onsen_version: number; failures?: number; kind: string; from: string; deadline?: string; main?: boolean; refused_lane?: string
  note?: string; route_note?: string; reason?: string; half_done?: true; conversation?: string; from_kind?: MemberKind | null; mail_id?: string; mail_call_reply?: true; waiter?: string; not_before?: string
}
export function callSenders(refs: ItemRef[]): Set<string> {
  return new Set(refs.filter(r => r.kind === 'call').map(r => r.from))
}
export function hasCallFrom(refs: ItemRef[] | undefined, senders: Set<string>): boolean {
  return refs?.some(r => r.kind === 'call' && senders.has(r.from)) === true
}
export function itemRef(it: InboxItem, kind = it.from_kind): ItemRef {
  const handoff = it.reason === 'reassigned' ? it
    : it.session_id === 'main' ? it.events?.findLast(e => e.kind === 'reassigned') : undefined
  // A cut preserves the last main destination even after the take cleared the handoff note.
  const main = !!handoff || (it.session_id === 'main' && it.reason === 'cut')
  return { onsen_item_id: it.id, onsen_version: it.version, kind: it.kind, from: it.from,
    ...(it.kind === 'message' && it.failures != null ? { failures: it.failures } : {}),
    ...(it.kind === 'message' || kind === 'human' || kind === 'guest' ? { from_kind: kind === 'human' || kind === 'guest' || kind === 'agent' || kind === 'system' ? kind : null } : {}),
    ...(it.kind === 'mail' && it.mail_id != null ? { mail_id: String(it.mail_id) } : {}),
    ...(it.waiter ? { waiter: it.waiter } : {}),
    ...(it.kind === 'keepwarm' && it.not_before ? { not_before: it.not_before } : {}),
    ...(main ? { main: true, note: handoff?.note ?? undefined } : it.session_id && it.session_id !== 'main' ? { main: false } : {}), ...(it.deadline ? { deadline: it.deadline } : {}),
    ...(it.session_id && it.session_id !== 'main' && it.reason?.startsWith('usage_limit') ? { refused_lane: it.session_id } : {}),
    ...(it.reason ? { reason: it.reason } : {}), ...(it.half_done ? { half_done: true } : {}),
    ...(it.payload.conversation_id != null ? { conversation: String(it.payload.conversation_id) } : {}) }
}

// The server holds the long poll up to 25 s; the request, its body included, is bounded at 35 s (as before f557b1c). A poll that
// fails (a silent socket after a network change) is logged and asks the take mode to recheck ownership in 2 s (TakeMode.unconfirmed).
const PEEK_WAIT_SECONDS = 25
const PEEK_TIMEOUT_MS = 35_000

/** Older servers and journals may omit the kind. Use the person path until the sender is identified as an agent or system. */
export function personMessage(ref: ItemRef): boolean {
  return ref.kind === 'message' && !isNonPersonKind(ref.from_kind)
}
/** The author of a person message or album. Legacy Telegram DMs identify the person by their account. */
export function personMember(refs: ItemRef[] | undefined, meta: Record<string, string>): string | null {
  if (refs?.length) {
    const author = refs[0]!.from
    return refs.every(ref => personMessage(ref) && ref.from === author) ? author : null
  }
  return /^\d+$/.test(meta.chat_id ?? '') ? memberOfTg(meta.user_id || meta.chat_id) : null
}
export function mayTakeItem(ref: ItemRef, phase: 'in_turn' | 'usage_limit'): boolean {
  if (ref.kind === 'message') return personMessage(ref)
  return phase === 'in_turn' && (ref.kind === 'call' || ref.kind === 'control' || Date.parse(ref.deadline ?? '') <= Date.now())
}

/** The server supplies these rows oldest first on the claim that advances this member's read position. */
export function messageContext(it: InboxItem): string {
  if (it.kind !== 'message') return ''
  const { context, context_omitted } = it.payload
  const lines = context_omitted > 0 ? [`還有 ${context_omitted} 則較早的，用 chat_history 查`] : []
  if (Array.isArray(context)) lines.push(...context.map(contextMessageLine))
  return lines.join('\n')
}

export class ItemPeek {
  private generation = 0
  private changedAfter?: string
  private page?: string
  private nextChangedAfter?: string
  private routed = false
  private previous = new Map<string, number>()
  private seen = new Map<string, number>()
  private failures = new Map<string, { at: number; delay: number }>()
  private wakeAt = Infinity
  private due?: ReturnType<typeof setTimeout>
  private timer?: ReturnType<typeof setTimeout>
  private reading = false
  private request?: AbortController

  constructor(readonly mode: TakeMode, readonly index: () => Map<string, number>,
    readonly route: (it: InboxItem, change?: 'edited' | 'version') => Promise<void>, readonly canRead: () => boolean,
    readonly waitingReady?: () => void, readonly fullList?: (waiting: ReadonlyMap<string, number>) => void) {}

  reset(): void {
    this.generation++
    this.request?.abort()
    this.changedAfter = this.page = this.nextChangedAfter = undefined
    this.routed = false
    this.previous.clear()
    this.seen.clear()
    clearTimeout(this.timer)
    if (this.mode.canReceive && !this.reading) this.schedule(0)
  }

  stop(): void {
    this.reset()
    clearTimeout(this.timer)
    clearTimeout(this.due)
    this.wakeAt = Infinity
  }

  private schedule(ms: number): void {
    this.timer = setTimeout(() => { void this.poll() }, ms)
    this.timer.unref()
  }

  /** Local epoch milliseconds. A deadline can pass between checking the gate and arming the timer. */
  dueAt(ms: number): void {
    if (!(ms < this.wakeAt)) return
    clearTimeout(this.due)
    this.wakeAt = ms
    this.due = setTimeout(() => { this.wakeAt = Infinity; this.reset() }, Math.max(0, ms - Date.now()))
    this.due.unref()
  }

  routeFailed(id: string, error: unknown): void {
    const delay = Math.min(30_000, (this.failures.get(id)?.delay ?? 500) * 2)
    const at = Date.now() + delay
    this.failures.set(id, { at, delay })
    this.dueAt(at)
    this.mode.log('onsen take: routing ' + id + ' failed: ' + error)
  }

  private async routeWaiting(row: InboxItem, heldVersion?: number): Promise<void> {
    // Ruling 54: the list itself identifies the new recipient and carries the note. A lane
    // can still be exiting with an older version in its journal when this change arrives.
    const retryOnMain = row.session_id === 'main' && (row.reason === 'not_taken' || row.reason === 'cut')
    if (row.reason === 'reassigned' || (heldVersion === undefined && !retryOnMain)) return this.route(row)
    const detail = await this.mode.req('GET', '/v1/items/' + encodeURIComponent(row.id))
    if (detail?.status === 404) return
    if (detail?.status !== 200) throw new Error('could not read item history for ' + row.id)
    const current: InboxItem = detail.json.data
    if (current.state === 'waiting') await this.route(current, heldVersion === undefined ? undefined : current.events?.at(-1)?.kind === 'edited' ? 'edited' : 'version')
  }

  async poll(): Promise<void> {
    if (!this.mode.canReceive || this.reading) return
    this.reading = true
    const g = this.generation
    let delay = 0
    try {
      if (!this.canRead()) { delay = 250; return }
      const q = new URLSearchParams({ state: 'waiting', wait: String(PEEK_WAIT_SECONDS), connector: this.mode.connector, limit: '100' })
      if (this.changedAfter) q.set('changed_after', this.changedAfter)
      if (this.page) q.set('cursor', this.page)
      this.request = new AbortController()
      const r = await this.mode.req('GET', this.mode.path + '?' + q, undefined, PEEK_TIMEOUT_MS, undefined, this.request.signal).catch(err => {
        if (g === this.generation) this.mode.log('onsen take: peek failed: ' + err)
        return undefined
      })
      if (g !== this.generation || !this.mode.canReceive) return
      if (!isTakePage(r)) { this.mode.unconfirmed(r); return }
      const known = this.index()
      let queued = false
      // Later pages can miss rows committed since page one. Resume from page one's token.
      this.nextChangedAfter ??= r.json.changed_after
      for (const it of r.json.items as InboxItem[]) {
        if (g !== this.generation || !this.canRead()) return
        if (it.not_before) {
          const due = this.mode.localTime(it.not_before)
          if (due > Date.now()) { this.dueAt(due); continue }
        }
        const version = known.get(it.id)
        if (version !== undefined && !this.changedAfter) queued = true
        if (version === undefined || it.version > version) {
          const failure = this.failures.get(it.id)
          if (failure && failure.at > Date.now()) this.dueAt(failure.at)
          else if ((failure || this.previous.get(it.id) !== it.version) && this.seen.get(it.id) !== it.version) {
            try {
              await this.routeWaiting(it, version)
              // Receipt failure may race the completion of local command routing.
              if (this.failures.get(it.id) === failure) this.failures.delete(it.id)
              if (g !== this.generation) return
              this.routed = true
            } catch (error) {
              this.routeFailed(it.id, error)
            }
          }
        }
        if (g !== this.generation) return
        this.seen.set(it.id, it.version)
      }
      // A dispatched control may lift a gate and reset the cursor while this page is being routed.
      if (g !== this.generation) return
      if (queued) this.waitingReady?.()
      this.page = r.json.next_cursor || undefined
      if (!this.page) {
        if (!this.changedAfter) {
          for (const id of this.failures.keys()) if (!this.seen.has(id)) this.failures.delete(id)
          this.fullList?.(this.seen)
        }
        this.changedAfter = this.nextChangedAfter; this.nextChangedAfter = undefined
        this.previous = this.seen; this.seen = new Map()
        if (r.json.items.length) delay = this.routed ? 100 : 1000
        this.routed = false
      }
    } catch (err) { if (g === this.generation) this.mode.log('onsen take: peek failed: ' + err); delay = 2000 }
    finally {
      this.reading = false
      if (this.mode.canReceive) this.schedule(g === this.generation ? delay : 0)
    }
  }
}
