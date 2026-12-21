// codex-runner's Items (WO-212, CONTRACT §4b): what the runner holds when its member is on take. The take itself is the daemons' code
// (onsen-take.ts TakeMode, onsen-items.ts ItemPeek, onsen-receive.ts ItemReceiver); this is the small claim store ItemReceiver asks
// (ClaimStore: owns, taken, blocked, report) and the one place reports are sent from.
//
//   ledger    state.items: every Item the runner took, by id: the claim it holds, the version it took, the job it became (if any), the
//             terminal outcome once decided. It is the runner's state file, so a restart keeps every claim and every pending report.
//             Bounded (KEEP_ITEMS, oldest settled first); a settled Item kept is the contract's 「舊資料」小抄: Onsen giving it again is
//             answered with completed, never a second job.
//   outbox    state.item_reports: the reports Onsen has not taken yet, in order (in_session before completed). PUT /v1/items/<id>/report
//             until Onsen answers 200; the same claim and outcome again is a 200 that changes nothing (the server's dedupe). A 4xx that
//             will repeat (400, 403, 404, a version_conflict) is an [error] line and the report is dropped (ruling 80); not_take_member
//             (switched back to pull) and no answer are tried again later. While the outbox holds anything, nothing new is taken
//             (blocked(): 「連接器連上 Onsen 後先把存著的回報送完，再領」).
//   renewal   held(): the ids the observation lists in held_item_ids (renewed by Onsen to now + 45 s), every claim still open and every
//             claim whose terminal report has not landed yet.
//   lost      a held Item seen `waiting` again (its lease ran out while the runner was away): lose() marks it, so ItemReceiver takes it
//             again; taken() then moves the same ledger row (and its job) to the new claim.
import type { TakeMode } from '../onsen-take.ts'
import type { InboxItem, ItemRef } from '../onsen-items.ts'
import type { Outcome, ReportFields } from '../onsen-receive.ts'

type Log = (level: 'info' | 'warn' | 'error', msg: string) => void
type Answer = { status: number; json: any } | null
export type ItemReq = (method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown, timeoutMs?: number) => Promise<Answer>

const ONGOING = new Set<Outcome>(['in_session', 'background', 'owed', 'stuck', 'deferred'])
export const KEEP_ITEMS = 2000
const BACKOFF_MIN = 2_000, BACKOFF_MAX = 60_000

export type ItemRec = {
  claim: string; version: number; kind: string; taken_at: string
  /** the job this Item became (none: answered without a job) */
  job?: string
  /** This claim already has its in_session report, even if the usage limit paused the job. */
  in_session?: true
  marker?: string
  stuck?: true
  /** seen waiting again: the claim is gone, the next take moves this row to a new one */
  lost?: true
  /** the terminal outcome decided for the current claim (its report is in the outbox or landed) */
  end?: Outcome
  at: string
}
export type ReportBody = ReportFields & { session_id?: string }
export type ReportLine = { item: string; claim: string; outcome: Outcome; at: string; fields?: ReportBody }
export type ItemsState = { items?: Record<string, ItemRec>; item_reports?: ReportLine[] }

export class RunnerItems {
  readonly stats = { taken: 0, taken_again: 0, reported: 0, report_retries: 0, report_refused: 0 }
  private sending = false
  private backoff = 0
  private timer?: ReturnType<typeof setTimeout>
  private stopped = false
  /** the row as the take gave it (its payload, its claim), until the runner made it a job */
  private given = new Map<string, InboxItem>()
  constructor(private o: { state: () => ItemsState; mode?: () => TakeMode | null; save: () => void; req: ItemReq; log: Log; now?: () => number
    /** the first retry's delay (2 s, doubling to 60 s; tests shorten it) */
    retryMs?: number
    /** the observation and the queue changed (a claim taken or settled) */
    changed?: () => void
    /** the outbox emptied: the runner may take again */
    drained?: () => void }) {}

  private now(): number { return (this.o.now ?? Date.now)() }
  private iso(): string { return new Date(this.now()).toISOString() }
  private get recs(): Record<string, ItemRec> { const s = this.o.state(); return s.items ??= {} }
  private get lines(): ReportLine[] { const s = this.o.state(); return s.item_reports ??= [] }

  rec(id: string): ItemRec | undefined { return this.recs[id] }
  /** a held claim with no terminal outcome yet */
  owns(id: string, _offerVersion?: number): boolean { const r = this.recs[id]; return !!r && !r.lost && !r.end }
  ended(id: string): boolean { return !!this.recs[id]?.end }
  pending(id?: string): boolean { return id ? this.lines.some(l => l.item === id) : this.lines.length > 0 }

  // ------------------------------------------------------------------ ClaimStore (the subset ItemReceiver uses)
  blocked(): boolean { return this.lines.length > 0 }
  needsConfirmation(id: string): boolean { return this.owns(id) }
  async confirmLease(id: string): Promise<boolean> {
    const mode = this.o.mode?.()
    return !!mode && !!(await this.verifyLease(id, mode))?.()
  }

  /** Recheck the local claim at the point of use too. Subtract the whole
   * request duration from the server's remaining lease, independent of clock skew. */
  async verifyLease(id: string, mode: TakeMode, inspect?: (events: any[]) => boolean):
      Promise<((() => boolean) & {deadline: number}) | null> {
    if (!mode.canReceive || !this.owns(id)) return null
    const rec = this.recs[id]!
    const start = performance.now()
    const r = await this.o.req('GET', '/v1/items/' + encodeURIComponent(id), undefined, 5000).catch(() => null)
    const row: InboxItem = r?.json?.data
    if (r?.status !== 200 || row?.id !== id || row.member !== mode.member || row.state !== 'claimed'
        || row.claim?.id !== rec.claim || row.claim.connector !== mode.connector) return null
    if (inspect && (!Array.isArray(row.events) || !inspect(row.events))) return null
    const expiry = Math.min(Date.parse(row.claim.expires_at), row.expires_at ? Date.parse(row.expires_at) : Infinity)
    const deadline = start + expiry - Date.parse(r.json.as_of)
    return Object.assign(() => mode.canReceive && this.recs[id] === rec && this.owns(id) && performance.now() < deadline, {deadline})
  }
  waitingForMainCall(_id: string): boolean { return false }
  taken(row: InboxItem, _ref: ItemRef): void {
    const claim = row.claim!
    const had = this.recs[row.id]
    if (had?.claim === claim.id) return
    if (had) this.stats.taken_again++; else this.stats.taken++
    this.recs[row.id] = { claim: claim.id, version: row.version, kind: row.kind, taken_at: claim.taken_at, ...(had?.job ? { job: had.job } : {}), at: this.iso() }
    this.given.set(row.id, row)
    this.trim()
    this.o.save()
    this.o.changed?.()
  }
  /** a report for the claim this runner holds now; false when it holds none */
  report(id: string, outcome: Outcome, fields?: ReportBody): boolean {
    const r = this.recs[id]
    // a lapsed claim takes only a completed (Onsen applies a late completed on its old claim: the row is done, not run again)
    if (!r || r.end || (r.lost && outcome !== 'completed')) return false
    if (outcome === 'in_session') {
      if (r.in_session) return true
      r.in_session = true
      r.marker = 'runner-attempt/1 ' + crypto.randomUUID()
      fields = {...fields,note:r.marker}
    }
    if (outcome === 'stuck') {
      if (r.stuck) return true
      r.stuck = true
    }
    if (!ONGOING.has(outcome)) r.end = outcome
    r.at = this.iso()
    // ruling 98: the same claim and outcome once (the server answers a repeat 200 and changes nothing; it is never sent twice from here)
    if (!this.lines.some(l => l.item === id && l.claim === r.claim && l.outcome === outcome))
      this.lines.push({ item: id, claim: r.claim, outcome, at: this.iso(), ...(fields && Object.keys(fields).length ? { fields } : {}) })
    this.o.save()
    this.o.changed?.()
    void this.flush()
    return true
  }

  // ------------------------------------------------------------------ the runner's side
  /** the row the take gave (once): the runner builds its job from it */
  takeGiven(id: string): InboxItem | undefined { const r = this.given.get(id); this.given.delete(id); return r }
  attach(id: string, job: string): void {
    const r = this.recs[id]
    if (!r || r.job === job) return
    r.job = job
    this.o.save()
  }
  /** seen waiting again: the claim is gone (ItemReceiver takes it again; taken() moves this row) */
  lose(id: string): void {
    const r = this.recs[id]
    if (!r || r.lost || r.end) return               // settled: its report stands (a row Onsen gives again is completed again by the caller)
    r.lost = true                                   // the next take starts the row afresh
    this.o.save()
  }
  /** held_item_ids: every open claim, and every claim whose terminal report has not landed */
  held(): string[] {
    return Object.entries(this.recs).filter(([id, r]) => !r.lost && (!r.end || this.lines.some(l => l.item === id && l.claim === r.claim))).map(([id]) => id)
  }
  /** ItemPeek's index: the Items this runner holds (a waiting row with a newer version is one of them coming back) */
  index(): Map<string, number> {
    const m = new Map<string, number>()
    for (const [id, r] of Object.entries(this.recs)) if (!r.end || r.lost) m.set(id, r.version)
    return m
  }
  /** settled rows beyond KEEP_ITEMS go, oldest first; an open claim or a pending report never does */
  private trim(): void {
    const ids = Object.keys(this.recs)
    if (ids.length <= KEEP_ITEMS) return
    const settled = ids.filter(id => this.recs[id]!.end && !this.recs[id]!.lost && !this.pending(id))
      .sort((a, b) => Date.parse(this.recs[a]!.at) - Date.parse(this.recs[b]!.at))
    for (const id of settled.slice(0, ids.length - KEEP_ITEMS)) delete this.recs[id]
  }

  stop(): void { this.stopped = true; clearTimeout(this.timer) }
  start(): void { this.stopped = false; void this.flush() }

  /** send the outbox in order; a line leaves it only on Onsen's 200, or on a refusal that will repeat (an [error] line) */
  async flush(): Promise<void> {
    if (this.sending || this.stopped) return
    this.sending = true
    let again = 0
    try {
      while (this.lines.length && !this.stopped) {
        const l = this.lines[0]!
        let r: Answer | undefined
        try {
          r = await this.o.req('PUT', `/v1/items/${encodeURIComponent(l.item)}/report`, { claim_id: l.claim, outcome: l.outcome, at: l.at, ...(l.fields ?? {}) }, 15_000)
        } catch (e) { r = undefined; this.o.log('warn', `item ${l.item} ${l.outcome}: no answer (${e instanceof Error ? e.message : e}); sent again later`) }
        const code = r?.json?.error?.code ?? r?.json?.detail?.code
        if (r?.status === 200) {
          this.lines.shift(); this.stats.reported++; this.backoff = 0
          this.o.log('info', `item ${l.item}: ${l.outcome} reported (claim ${l.claim})`)
          this.o.save()
          continue
        }
        if (r && [400, 403, 404].includes(r.status) || r?.status === 409 && code !== 'not_take_member') {
          this.lines.shift(); this.stats.report_refused++
          this.o.log('error', `item ${l.item}: ${l.outcome} refused by Onsen (HTTP ${r.status}${code ? ` ${code}` : ''}: ${JSON.stringify(r.json?.error?.message ?? r.json?.detail ?? '').slice(0, 200)}); not sent again`)
          this.o.save()
          continue
        }
        this.stats.report_retries++
        this.backoff = this.backoff ? Math.min(this.backoff * 2, BACKOFF_MAX) : Math.min(BACKOFF_MIN, this.o.retryMs ?? BACKOFF_MIN)
        if (r !== undefined) this.o.log('warn', `item ${l.item} ${l.outcome}: ${r ? `HTTP ${r.status}${code ? ` ${code}` : ''}` : 'no mesh credential'}; sent again in ${this.backoff / 1000} s`)
        again = this.backoff
        break
      }
    } finally {
      this.sending = false
      if (again) { clearTimeout(this.timer); this.timer = setTimeout(() => void this.flush(), again); this.timer.unref?.() }
      else if (!this.lines.length && !this.stopped) { this.o.changed?.(); this.o.drained?.() }
    }
  }
  health(): Record<string, unknown> {
    const recs = Object.values(this.recs)
    return { ...this.stats, held: this.held().length, open: recs.filter(r => !r.end && !r.lost).length, lost: recs.filter(r => r.lost).length,
      outbox: this.lines.length, ledger: recs.length }
  }
}
