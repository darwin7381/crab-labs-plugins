import { peerResultKey, writeResultFile } from './peer-results.ts'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { dirname } from 'path'
import { runOf } from './lanes-threads.ts'
import type { ItemResultLine, OnsenClient } from './onsen-client.ts'
import type { Journal } from './lanes-state.ts'
import { genuineAssistantAfterFile } from './liveness.ts'
import { claudeSessionId, messageContext, roamerSessionId, type InboxItem, type ItemRef, type ReceivingState, type ReceivingTarget } from './onsen-items.ts'
import { ImmutableReceiptError, receiptMismatch, type ClaimStore, type HeldCall, type MainReceipt, type ItemReport, type Outcome, type ReportFields, type RetryDelivery } from './onsen-receive.ts'

const intermediate = new Set<Outcome>(['in_session', 'owed', 'background', 'stuck', 'deferred'])
const week = 7 * 86400_000
type Claim = {
  claim_id: string; taken_at: string; offer_version?: number; taken_version?: number; session_id?: string; in_session_at?: string; last_outcome?: Outcome
  mail_id?: string; mailText?: string; no_reply?: true
  turn?: string; registry_session?: string; conversation?: string; message_id?: string; replies?: string[]
  context?: string; read_mail?: string
  peerResultKeyFree?: true; alertCall?: true
  awaitingReceipt?: true // The turn ended. A later receipt can now complete this same claim.
  cutPending?: true // An earlier daemon queued the new cut version while still holding this expired binding.
  pendingSwitch?: 'control' | 'command'; scheduled?: boolean; run_id?: string; call_id?: string; handback?: true; forMain?: true; intakeAt?: string; target?: ReceivingTarget
  stop?: { turn: string; at: number }
}
// Away from a target the registry still supplies its status. Only its own transcript can supply a turn.
function sameState(before: ReceivingState, now: ReceivingState): boolean {
  return before.status === now.status && (now.turn === undefined || (before.turn === now.turn && before.lastTurn === now.lastTurn))
}
// Hooks and transcripts identify a Claude process locally. Lane events identify their lane directly.
const localSession = (row: Claim) => row.registry_session ?? row.session_id
type Done = { item_id: string; claim_id: string; at: number; version?: number; replies?: string[] }
// The Item lease can end at a handoff or Stop while its Call still belongs to this main.
type MainCall = HeldCall & { call: string; claim?: string; turn?: string; retiredAt?: number; final?: string }
const needsReceipt = (row: Claim): boolean => !!(row.scheduled || row.alertCall)
type Spool = Pick<OnsenClient, 'recordItemReport' | 'recordCall' | 'recordDetachedResult' | 'unreceiptedMainCalls'
  | 'hasCallResult' | 'filedRunResult' | 'findRunCall' | 'receiptCallState' | 'hasItemReports' | 'lookupItem' | 'checkClaimedCall'> & {
  cfg: { agent: string; log?: (level: 'info', message: string) => void }
}

/** The spool owns retries. Only its acknowledgement can retire a terminal claim. */
export class Claims implements ClaimStore {
  private journal?: Journal
  private rows: Record<string, Claim> = Object.create(null)
  private done: Done[] = []
  private mainCalls = new Map<string, MainCall>()
  private waits = new Map<string, { state: ReceivingState; ids: string[] }>()
  private selections: Array<{ at: number; target: ReceivingTarget | null }> = []
  private receivers = new Map<string, string>()
  pollOffset: number | null = null
  private connector?: string
  private unrenewed = new WeakSet<Claim>()
  private mainCallChecks = new WeakMap<Claim, { next: number; delay: number }>()
  private timers = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(readonly file: string, readonly spool: Spool, readonly missed: (id: string, outcome: 'not_taken' | 'superseded') => void,
    readonly changed: () => void, readonly now = Date.now, readonly unboundOutcome: (id: string) => 'not_taken' | 'superseded' = () => 'not_taken',
    readonly targetState?: (t: ReceivingTarget) => ReceivingState | undefined) {
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'))
      this.rows = Object.assign(Object.create(null), data.claims)
      // C6 persisted the registry UUID in session_id. Earlier ledgers already kept the two identities apart.
      for (const row of Object.values(this.rows)) if (row.session_id && claudeSessionId(row.session_id)) {
        row.registry_session = row.session_id
        row.session_id = row.target ? roamerSessionId(spool.cfg.agent, row.registry_session) : 'main'
      }
      this.waits = new Map(data.waits ?? [])
      this.selections = data.selections ?? []
      this.receivers = new Map(data.receivers ?? [])
      // A C6 ledger from before ruling 27 can still hold an accepted or unacknowledged cut claim.
      for (const [id, r] of Object.entries(this.rows))
        if (r.target && r.in_session_at && !this.receivers.has(id)) this.receivers.set(id, r.target.session_id)
      this.done = data.done ?? []
      for (const c of data.mainCalls ?? []) this.mainCalls.set(c.call, c)
      this.connector = data.connector
      this.pollOffset = data.pollOffset ?? null
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e }
    // Earlier daemons kept the binding on an active claim, or in the result spool after Stop.
    for (const c of spool.unreceiptedMainCalls()) if (!this.mainCalls.has(c.call)) this.mainCalls.set(c.call, c)
    for (const [id, row] of Object.entries(this.rows)) this.rememberMainCall(id, row)
  }

  /** Older claim ledgers omitted message_id. The original delivery recorded its Item and message ids together, in album order. */
  restoreMessageIds(journal: Journal): void {
    this.journal = journal
    const missing = new Set(this.held().filter(id => this.rows[id]!.conversation && !this.rows[id]!.message_id))
    const count = missing.size
    if (!count) return
    const restore = (delivery?: { onsen_items?: ItemRef[]; person_message_ids?: string[] }) => {
      const refs = delivery?.onsen_items, ids = delivery?.person_message_ids
      if (!refs || !ids || refs.length !== ids.length) return
      refs.forEach((ref, i) => {
        if (ids[i] && missing.delete(ref.onsen_item_id)) this.rows[ref.onsen_item_id]!.message_id = ids[i]
      })
    }
    for (const id of missing) for (const msg of journal.deliveries(id)) {
      restore({ onsen_items: msg.onsen_items, person_message_ids: msg.person_message_ids })
      if (!missing.size) break
    }
    for (const id of missing) for (const run of journal.scan('run', { reference: 'run-item:' + id })) {
      for (const event of [run.ev, ...(run.extra ?? []), ...(run.steered ?? [])]) restore(event)
      if (!missing.size) break
    }
    if (missing.size < count) this.save()
  }

  wasOwed(id: string): boolean { return this.rows[id]?.last_outcome === 'owed' }
  hasScheduleReceipt(id: string): boolean {
    const row = this.rows[id]
    return !!row?.scheduled && this.spool.hasCallResult(id, row.call_id)
  }
  missingReceipt(id: string): boolean {
    const row = this.rows[id]
    if (!row?.in_session_at || !this.owns(id) || !needsReceipt(row)) return false
    if (row.call_id && this.mainCalls.get(row.call_id)?.retiredAt !== undefined) return false
    return !this.spool.hasCallResult(id, row.call_id)
  }
  carriedBy(connector: string): boolean { return this.connector === connector }
  upgradeCarrier(previous: string, connector: string): void {
    if (!this.carriedBy(previous)) return
    this.save(connector, this.pollOffset)
    this.connector = connector
  }
  rememberCarrier(connector: string): void {
    if (this.carriedBy(connector)) return
    this.save(connector, null)
    this.connector = connector
    this.pollOffset = null
  }
  rememberPollOffset(offset: number | null): void {
    if (this.pollOffset === offset) return
    this.save(this.connector, offset)
    this.pollOffset = offset
  }
  held(): string[] { return Object.keys(this.rows).filter(id => this.owns(id)) }
  renewable(mainStream: boolean): string[] {
    return Object.keys(this.rows).filter(id => {
      const row = this.rows[id]!
      // A completion held behind its result is locally closed, but Core still needs its lease.
      if (!this.owns(id)) return row.last_outcome === 'completed' && this.hasScheduleReceipt(id)
      if (row.in_session_at || !(row.forMain || row.handback)) return true
      if (!mainStream) { this.unrenewed.add(row); this.clock(id) }
      return !this.unrenewed.has(row)
    })
  }
  needsConfirmation(id: string): boolean {
    const row = this.rows[id]
    return !!row && !row.in_session_at && this.unrenewed.has(row)
  }
  async confirmLease(id: string): Promise<boolean> {
    const row = this.rows[id]
    if (!row || !this.unrenewed.has(row) || row.in_session_at) return true
    const item = await this.spool.lookupItem(id)
    if (this.rows[id] !== row || row.in_session_at || item === undefined) return false
    if (item?.claim?.id !== row.claim_id) {
      delete this.rows[id]
      this.save()
    } else {
      // Core may still show the old claim until its next sweep.
      if (!(Date.parse(item.claim.expires_at) > this.now())) return false
      this.unrenewed.delete(row)
    }
    this.clock(id)
    return true
  }
  callsInTurn(session: string, turn?: string): HeldCall[] { return this.heldCalls(session, turn, false) }
  private heldCalls(session: string, turn: string | undefined, includeOwed: boolean): HeldCall[] {
    if (!turn) return []
    return this.held().flatMap<HeldCall>(item => {
      const row = this.rows[item]!
      if (row.session_id !== session || !row.in_session_at || !(row.scheduled || row.call_id)) return []
      const previousTurn = row.turn !== turn
      if (previousTurn && !(includeOwed && row.awaitingReceipt)) return []
      return [{ item, call: row.call_id, run: row.run_id, scheduled: !!row.scheduled, ...(previousTurn && { previousTurn: true }) }]
    })
  }
  mainOwnsCall(id: string): boolean {
    const call = this.rows[id]?.call_id
    return !!call && this.mainCalls.has(call)
  }
  private rememberMainCall(item: string, row: Claim): void {
    if (!row.call_id) return
    const bound = row.session_id === 'main' && !!row.in_session_at
    if (!bound && !row.handback && row.last_outcome !== 'reassigned') return
    const call = row.call_id
    const binding: MainCall = this.mainCalls.get(call) ?? { call, item, scheduled: !!row.scheduled }
    Object.assign(binding, { item, claim: row.claim_id, run: row.run_id })
    if (bound) binding.turn = row.turn
    this.mainCalls.set(call, binding)
  }
  owns(id: string, offerVersion?: number): boolean {
    const row = this.rows[id]
    return !!row && !row.cutPending && (offerVersion === undefined || offerVersion >= (row.offer_version ?? 0)) && (!row.last_outcome || intermediate.has(row.last_outcome))
  }
  handbackInTurn(session: string): boolean {
    return Object.values(this.rows).some(row => row.handback && !row.awaitingReceipt && localSession(row) === session
      && (row.last_outcome === 'in_session' || row.last_outcome === 'owed'))
  }
  inSession(id: string): boolean { return !!this.rows[id]?.in_session_at }
  cutBinding(id: string) {
    const row = this.rows[id]
    if (!row?.in_session_at || !row.session_id || !row.turn || !(row.cutPending || this.owns(id))) return
    return { session: row.session_id, turn: row.turn, version: row.taken_version ?? row.offer_version ?? 0, call: row.call_id,
      // A Stop can settle this binding while /take is in flight, even before the old report is acknowledged.
      get ended() { return !!row.awaitingReceipt || row.last_outcome === 'completed' } }
  }
  recoverQueuedCut(ref: ItemRef): boolean {
    const prior = this.cutBinding(ref.onsen_item_id)
    if (!prior || ref.onsen_version <= prior.version || (prior.session === 'main' && !prior.ended)) return false
    this.rows[ref.onsen_item_id]!.cutPending = true
    this.save()
    return true
  }
  finishRetake(id: string, result?: ItemResultLine['body']['result'], alreadyFiled = false): void {
    const row = this.rows[id]
    if (!row || !this.owns(id)) return
    if (result && !alreadyFiled && !this.spool.hasCallResult(id, row.call_id)) {
      const line = this.resultLine(id, row, result)
      if (!line || !this.recordResult(line, row)) throw new Error('could not restore receipt for ' + id)
    }
    this.report(id, 'completed', {}, !alreadyFiled)
  }
  blocked(): boolean { return this.spool.hasItemReports() }
  completed(id: string, offered?: InboxItem): boolean {
    if (offered?.kind === 'schedule' && this.spool.hasCallResult(id, offered.call_id ?? undefined)) return true
    const prior = this.done.find(d => d.item_id === id && d.at > this.now() - week)
    if (!prior) return false
    // Old ledgers cached HTTP success even for unread mail returned to waiting.
    if (offered?.kind === 'mail' && offered.state === 'waiting' && (prior.version === undefined || offered.version > prior.version)) {
      this.done = this.done.filter(d => d.item_id !== id)
      this.save()
      return false
    }
    return true
  }

  // The TG journal retains ownership as it was when a disconnected peer submitted a reply.
  onPeerClaimsChanged?: () => void
  private save(connector = this.connector, pollOffset = this.pollOffset, durable = false): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
    this.done = this.done.filter(d => d.at > this.now() - week).slice(-5000)
    for (const [call, c] of this.mainCalls) if (c.retiredAt !== undefined && c.retiredAt < this.now() - week) this.mainCalls.delete(call)
    const data = { claims: this.rows, done: this.done, mainCalls: this.mainCalls.size ? [...this.mainCalls.values()] : undefined,
      connector, pollOffset: pollOffset ?? undefined, waits: [...this.waits],
      selections: this.selections.length ? this.selections : undefined, receivers: this.receivers.size ? [...this.receivers] : undefined }
    if (durable) writeResultFile(this.file, data)
    else {
      const tmp = this.file + '.' + process.pid + '.tmp'
      writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 })
      renameSync(tmp, this.file)
    }
    this.onPeerClaimsChanged?.()
  }
  waitingSessions() { return this.waits.keys() }
  recordSelection(target: ReceivingTarget | null, at: number): void {
    const last = this.selections.at(-1)
    if (last?.target?.session_id === target?.session_id && last?.target?.claude_pid === target?.claude_pid) return
    this.selections.push({ at: Math.max(last?.at ?? 0, at), target })
    this.save()
  }
  selectedAt(at: number): ReceivingTarget | null {
    return this.selections.findLast(s => s.at <= at)?.target ?? null
  }
  lastTarget(session: string): ReceivingTarget | null {
    return this.selections.findLast(s => s.target?.session_id === session)?.target ?? null
  }
  firstReceiver(id: string): string | undefined { return this.receivers.get(id) }
  recoverReceiver(id: string, session: string): void {
    if (!this.receivers.has(id)) { this.receivers.set(id, session); this.save() }
  }
  waitingForState(session: string, id: string): boolean { return this.waits.get(session)?.ids.includes(id) ?? false }
  observeState(session: string, state: ReceivingState): void {
    const wait = this.waits.get(session)
    if (wait && !sameState(wait.state, state)) { this.waits.delete(session); this.save() }
  }
  private clock(id: string, offeredAt?: number): void {
    clearTimeout(this.timers.get(id))
    this.timers.delete(id)
    const row = this.rows[id]
    if (!this.owns(id) || row.in_session_at || row.pendingSwitch || this.mainCallChecks.has(row) || this.unrenewed.has(row)) return
    const expire = () => {
      if (!this.owns(id) || this.rows[id]?.in_session_at) return
      const outcome = this.unboundOutcome(id)
      try { this.report(id, outcome) }
      catch { this.timers.set(id, setTimeout(expire, 1000).unref()); return }
      this.missed(id, outcome)
    }
    const delay = Math.max(0, (offeredAt ?? Date.parse(row.taken_at)) + 20_000 - this.now())
    this.timers.set(id, setTimeout(expire, delay).unref())
  }
  waitForSwitch(id: string, control: boolean, verified: Promise<boolean>): void {
    if (!this.owns(id)) return
    const row = this.rows[id]!
    row.pendingSwitch = control ? 'control' : 'command'
    this.save()
    this.clock(id)
    if (control) this.report(id, 'deferred')
    // A typed command gets one attempt (1.59.29+: a choice that did not switch now is saved and used at the next start, and
    // the person is told so): a redelivery would run it again, so its Item completes either way. An Action press reports
    // whether the switch applied.
    const finish = (applied: boolean) => {
      if (this.rows[id]?.claim_id === row.claim_id) this.report(id, applied || !control ? 'completed' : 'not_applied')
    }
    void verified.then(finish, () => finish(false))
  }
  // A reply can outlive the turn and the process. Check the delivery of
  // this offer, never a preceding version of the same Item.
  private answered(id: string, row: Claim): boolean {
    if (row.replies?.length || (row.in_session_at && row.no_reply)) return true
    if (!this.journal) return false
    for (const msg of this.journal.deliveries(id)) {
      if (!msg.onsen_items?.some((r: ItemRef) => r.onsen_item_id === id &&
          (row.offer_version == null || r.onsen_version === row.offer_version))) continue
      if (['reply','mailbox_check','mailbox_decide','mailbox_reply','send_to_agent'].includes(msg.handled_by)) return true
      // Old claim files lack this bit. Read the bound notification and event.
      if (row.in_session_at && (msg.notif?.params?.meta?.no_reply === 'true' ||
          (msg.event && this.journal.get('event',msg.event)?.no_reply === true))) return true
    }
    return false
  }
  cutBackground(session: string): void {
    for (const id of this.held()) {
      const row = this.rows[id]!
      if (!row.target && row.last_outcome === 'background' && localSession(row) === session) this.report(id, 'cut')
    }
  }
  cutUnfinished(inReview?: ReadonlySet<string>): void {
    for (const id of this.held()) {
      if (inReview?.has(id) && this.wasOwed(id)) continue
      const row = this.rows[id]!
      // A daemon restart alone does not end a settled turn's background
      // work. The member record detects a session change or an offline main.
      if (!row.target && row.last_outcome === 'background' && !this.answered(id,row)) continue
      // A finished turn's receipt may already be in the result spool after a crash.
      if (needsReceipt(row) && (row.last_outcome === 'owed' || row.stop)) this.complete(id, row)
      else this.report(id, 'cut')
    }
  }
  start(): void {
    for (const id of this.held()) if (!this.waitingForMainCall(id)) this.clock(id)
  }
  stop(): void { for (const timer of this.timers.values()) clearTimeout(timer); this.timers.clear() }

  taken(row: InboxItem, ref: ItemRef, forMain = false, retake = false): void {
    const claim = row.claim!
    const prior = this.rows[row.id]
    if (prior?.claim_id === claim.id) return
    if (retake && prior?.in_session_at) {
      // The original run still reports with its original offer version. Only the lease changed.
      this.rows[row.id] = { ...prior, claim_id: claim.id, taken_at: claim.taken_at, taken_version: row.version,
        last_outcome: undefined, awaitingReceipt: undefined, cutPending: undefined }
      this.rememberMainCall(row.id, this.rows[row.id]!)
      this.save(); this.clock(row.id); this.changed()
      return
    }
    const message = row.message_id ?? row.payload?.message_id
    const context = messageContext(row)
    const run = row.kind === 'schedule' || row.kind === 'alert' ? runOf(Object.fromEntries(row.refs.map(r => [r.kind, r.value])), row.payload.run_id) : null
    // A reply's call_id belongs to its addressee as caller. Its own Item still needs delivery.
    const call = row.call_id && !row.refs.some(ref => ref.kind === 'call' && ref.value === row.call_id) ? row.call_id : null
    const quiet = (row as { no_reply?: unknown }).no_reply === true || row.payload?.no_reply === true
    this.rows[row.id] = { ...(quiet && {no_reply:true as const}), ...(row.kind === 'call' && call && { peerResultKeyFree: true }), ...(run && { run_id: run }), ...(call && { call_id: call }), claim_id: claim.id, taken_at: claim.taken_at, offer_version: ref.onsen_version, ...(ref.main ? { handback: true } : {}), ...(forMain ? { forMain: true } : {}), conversation: ref.conversation, target: ref.target, ...(ref.mail_call_reply && { read_mail: ref.mail_id }), ...(row.kind === 'schedule' ? { scheduled: true } : {}),
      ...(row.kind === 'alert' && call && { alertCall: true }),
      ...(row.kind === 'mail' && row.mail_id && row.payload.ring !== true && row.payload.wake !== 'mail' && { mail_id: row.mail_id }),
      ...(message != null ? { message_id: String(message) } : {}), ...(context ? { context } : {}) }
    if (ref.reason === 'cut') this.rows[row.id]!.replies = this.done.findLast(d => d.item_id === row.id)?.replies
    this.rememberMainCall(row.id, this.rows[row.id]!)
    this.save(); this.clock(row.id); this.changed()
  }
  contextPrefix(refs?: ItemRef[]): string {
    const context = refs?.map(r => this.rows[r.onsen_item_id]?.context).filter(Boolean).join('\n')
    return context ? context + '\n' : ''
  }
  /** Only an observed claim from the transcript of the offered target can bind a row. */
  targets(): ReceivingTarget[] {
    return Object.entries(this.rows).flatMap(([id, r]) => this.owns(id) && r.target ? [r.target] : [])
  }
  // Only the TG owns this file. An older claim can already have a result at Core, so only
  // freshly taken claims have a free slot. Commit its consumption before giving the key to an inbox.
  reservePeerResultKey(id: string, claim: string): string | undefined {
    const row = this.rows[id]
    // A terminal report stays on disk until acknowledged. Its unused key
    // stops being available as soon as this process releases ownership.
    if (!row?.peerResultKeyFree || row.claim_id !== claim || !this.owns(id)) return
    delete row.peerResultKeyFree
    this.save(this.connector, this.pollOffset, true)
    return peerResultKey(id, claim)
  }
  receipt(id: string): string { return this.rows[id]!.claim_id }
  accept(session: string, receipts: string[], turn: string, at: string): void {
    for (const [id, r] of Object.entries(this.rows))
      if (r.target?.session_id === session && !r.in_session_at && receipts.includes(r.claim_id)) {
        r.intakeAt = at
        this.bind(id, roamerSessionId(this.spool.cfg.agent, session), turn, session)
      }
  }
  cutTarget(t: ReceivingTarget): void {
    for (const [id, r] of Object.entries(this.rows)) {
      if (!this.owns(id) || r.target?.session_id !== t.session_id || r.target.claude_pid !== t.claude_pid) continue
      if (r.stop) this.complete(id, r)
      else {
        const intake = r.intakeAt ?? r.in_session_at
        const output = intake && genuineAssistantAfterFile(t.transcript, Date.parse(intake))
        this.report(id, 'cut', { half_done: !!r.replies?.length || !!output })
      }
    }
  }
  /** The roamer learns which text was offered before its transcript confirms the receipt. */
  offeredMail(id: string, text: string): void {
    const row = this.rows[id]
    if (row?.mail_id && this.owns(id)) { row.mailText = text; this.save() }
  }
  bind(id: string, session: string, turn: string, registrySession?: string, text?: string, routeNote?: string): void {
    if (!this.owns(id)) return
    const row = this.rows[id]!
    const binding = { session_id: session, registry_session: registrySession, turn,
      ...(row.mail_id && text !== undefined ? { mailText: text } : {}) }
    if (!row.in_session_at) {
      this.report(id, 'in_session', routeNote ? { note: routeNote } : {}, true, binding)
      return
    }
    Object.assign(row, binding)
    if (session === 'main' && row.call_id) { this.rememberMainCall(id, row); this.save() }
  }
  private resultLine(id: string, row: Partial<Pick<Claim, 'claim_id' | 'call_id' | 'run_id'>>, result: ItemResultLine['body']['result']): ItemResultLine | undefined {
    const claim = row.claim_id ? { item_id: id, claim_id: row.claim_id } : undefined
    if (row.run_id && row.call_id) return { claim, event: id, idem: `call:${row.call_id}:result`, run_id: row.run_id, call_id: row.call_id, body: { result } }
    if (row.call_id && claim) return { claim, event: id, idem: peerResultKey(id, claim.claim_id), call_id: row.call_id, body: { result } }
  }
  private recordResult(line: ItemResultLine, row?: Claim): boolean {
    const recorded = row ? this.spool.recordCall(line) : this.spool.recordDetachedResult(line)
    if (recorded && row?.awaitingReceipt) this.complete(line.event, row)
    return recorded
  }
  recordTurnResult(id: string, session: string, turn: string, result: ItemResultLine['body']['result']): boolean {
    const row = this.rows[id]
    if (!this.owns(id) || row.session_id !== session || (row.turn !== turn && !row.awaitingReceipt) || (session !== 'main' && this.mainOwnsCall(id))) return false
    if (needsReceipt(row) && this.spool.hasCallResult(id, row.call_id)) return false
    const line = this.resultLine(id, row, result)
    return !!line && this.recordResult(line, row)
  }
  // A result-only PUT leaves a Call running until Core receives the Item completion.
  // Preserve the first result. A duplicate receipt must never replace it or restart the Call.
  private existingScheduleReceipt(c: HeldCall, final: string | undefined, hasResult: boolean, recorded: boolean): HeldCall | undefined {
    if (!c.scheduled || !c.call) return
    if (final && final !== 'completed') throw new ImmutableReceiptError(c.call, final)
    if (!final && !hasResult && !recorded) return
    const row = this.rows[c.item]
    // A local receipt still belongs to this turn. Its exit will settle the claim.
    if (!recorded && row?.call_id === c.call && row.scheduled && this.owns(c.item))
      this.report(c.item, 'completed', {}, false)
    const status = final ? '已完成' : recorded ? '回執已記錄' : '已有回執'
    return { ...c, existingReceipt: `Call ${c.call} ${status}，無須重送。` }
  }
  private async mainReceiptState(c: MainCall): Promise<string | undefined> {
    if (c.final) return c.final
    const remote = await this.spool.receiptCallState(c.call)
    if (remote?.final || (remote?.hasResult && c.retiredAt === undefined)) {
      if (remote.final) c.final = remote.state
      c.retiredAt ??= this.now()
      this.save()
    }
    return c.final ?? remote?.state
  }
  async recordMainReceipt(turn: string | undefined, run: string, call: string, result: ItemResultLine['body']['result']): Promise<MainReceipt> {
    const named = !!(run || call)
    const held = [...this.mainCalls.values()]
    const open = held.filter(c => c.retiredAt === undefined)
    const matches = held.filter(c => (!run || c.run === run) && (!call || c.call === call))
    const here = turn ? open.filter(c => c.turn === turn) : []
    // A turn chooses the unnamed default. An explicit pair must identify the same owned Call.
    const groups = named ? [matches] : [here, turn ? open.filter(c => c.turn !== turn) : open]
    for (const group of groups) {
      if (!group.length) continue
      const checked = await Promise.all(group.map(async c => ({ c, state: await this.mainReceiptState(c) })))
      const available = named && checked.length === 1 ? checked : checked.filter(({ c }) => c.retiredAt === undefined)
      if (!available.length) continue
      if (available.length !== 1) throw receiptMismatch(available.map(({ c }) => c), run, call)
      const { c, state } = available[0]!
      // The status read may overlap another receipt or a re-take. Admission and the spool write are synchronous.
      const recorded = this.spool.hasCallResult(c.item, c.call)
      const existing = this.existingScheduleReceipt(c, c.final, c.retiredAt !== undefined, recorded)
      if (existing) return existing
      if (!state) throw new Error(`無法確認 Call ${c.call} 的狀態，請稍後再交回執。`)
      if (c.retiredAt !== undefined || recorded) throw new ImmutableReceiptError(c.call, c.final ?? state)
      const row = this.rows[c.item]
      const bound = row?.call_id === c.call && row.session_id === 'main' && this.owns(c.item)
      const line = this.resultLine(c.item, { call_id: c.call, run_id: c.run, claim_id: bound ? row.claim_id : c.claim }, result)
      if (!line || !this.recordResult(line, bound ? row : undefined)) throw new Error('無法記錄 Call ' + c.call + ' 的回執')
      c.retiredAt = this.now()
      this.save()
      return c
    }
    // A lane can file without a main binding. Only the owned branch above
    // may write a receipt or settle an Item, even if Core still says running.
    if (run && !matches.length) {
      const local = this.spool.filedRunResult(run, call)
      const existing = local ?? await this.lookupUnheldReceipt(run, call, true)
      if (existing) return { run, call: existing.id,
        existingReceipt: `Call ${existing.id} ${local ? '回執已記錄' : '已有回執'}，無須重送。\n${JSON.stringify(existing.result)}` }
    } else if (named && !matches.length) await this.lookupUnheldReceipt(run, call)
    throw receiptMismatch(open, run, call)
  }
  private async lookupUnheldReceipt(run: string, call: string, readResult = false) {
    const lookup = run ? await this.spool.findRunCall(run, 2000) : undefined
    const found = lookup && 'found' in lookup ? lookup.found : undefined
    const id = run ? found?.id : call
    if (!id || (call && id !== call)) return
    if (readResult && found?.result != null) return found
    const remote = await this.spool.receiptCallState(id)
    if (readResult && remote?.result != null) return { id, result: remote.result }
    if (remote?.final && remote.state !== 'http_404') throw new ImmutableReceiptError(id, remote.state)
  }
  async laneReceiptTarget(session: string, turn: string, run: string, call: string): Promise<HeldCall> {
    const named = !!(run || call)
    const calls = this.heldCalls(session, turn, named)
    const matches = calls.filter(c => (!run || c.run === run) && (!call || c.call === call) && (named || c.scheduled))
    if (matches.length === 1 && matches[0]!.call) {
      const target = matches[0]!, id = target.call!
      if (!needsReceipt(this.rows[target.item]!)) return target
      const remote = await this.spool.receiptCallState(id)
      const recorded = this.spool.hasCallResult(target.item, id)
      const existing = this.existingScheduleReceipt(target, remote?.final ? remote.state : undefined, !!remote?.hasResult, recorded)
      if (existing) return existing
      if (!remote) {
        // Intake already checked this turn's Call. Its first receipt can still use the retry spool.
        if (!target.previousTurn && !recorded) return target
        throw new Error(`無法確認 Call ${id} 的狀態，請稍後再交回執。`)
      }
      if (remote.final || remote.hasResult || recorded) throw new ImmutableReceiptError(id, remote.state)
      return target
    }
    if (!matches.length && named) await this.lookupUnheldReceipt(run, call)
    throw receiptMismatch(calls, run, call)
  }
  waitingForMainCall(id: string): boolean { return this.mainCallChecks.has(this.rows[id]!) }
  async checkMainCall(id: string, retry?: RetryDelivery): Promise<'open' | 'wait' | { final: string; note: string }> {
    const row = this.rows[id]
    if (!this.owns(id)) return 'wait'
    if (!row.call_id) return 'open'
    const prior = this.mainCallChecks.get(row)
    if (prior && this.now() < prior.next) return 'wait'
    // A lookup is upstream of delivery. Start the local binding deadline when Core can confirm the Call.
    const delay = Math.min(30_000, (prior?.delay ?? 500) * 2)
    this.mainCallChecks.set(row, { next: Infinity, delay })
    this.clock(id)
    const check = this.hasScheduleReceipt(id)
      ? { final: 'receipted' }
      : await this.spool.checkClaimedCall(row.call_id, row.scheduled).catch(() => 'wait' as const)
    if (this.rows[id] !== row || !this.owns(id)) return 'wait'
    // Completion is also accepted from an old claim. Check the Item before sending it:
    // a caller may already have withdrawn it after our lease expired.
    const item = typeof check === 'object' ? await this.spool.lookupItem(id).catch(() => undefined) : undefined
    if (this.rows[id] !== row || !this.owns(id)) return 'wait'
    if (check === 'wait' || (typeof check === 'object' && item === undefined)) {
      this.mainCallChecks.set(row, { next: this.now() + delay, delay })
      // The main has its own pump. Wake other owners on the same backoff, even if the
      // claimed Item no longer appears in peek. The next GET or a released claim clears this timer.
      if (retry) this.timers.set(id, setInterval(() => {
        if (this.rows[id] === row && this.owns(id) && !row.in_session_at)
          void Promise.resolve().then(() => retry(id)).catch(e => this.spool.cfg.log?.('info', '重查 Item ' + id + '：' + e))
      }, delay).unref())
      return 'wait'
    }
    this.mainCallChecks.delete(row)
    if (check === 'open') {
      this.clock(id, prior ? this.now() : Date.parse(row.taken_at))
      return check
    }
    const note = check.final === 'receipted' ? `Call ${row.call_id} 已有回執` : `Call 已不在（${row.call_id}，${check.final}）`
    if (item?.state === 'claimed' && item.claim?.id === row.claim_id) this.report(id, 'completed', { note }, false)
    else {
      delete this.rows[id]
      this.save(); this.clock(id); this.changed()
    }
    this.spool.cfg.log?.('info', note + '，Item ' + id + ' 未交進對話')
    return { ...check, note }
  }
  report(id: string, outcome: Outcome, fields: ReportFields = {}, expectReceipt = true,
      binding?: Pick<Claim,'session_id'|'registry_session'|'turn'|'mailText'>): boolean {
    if (!this.owns(id)) return false
    // Build the report from a candidate. The timer and final Stop must
    // see the original claim until the spool accepts the receipt.
    const current = this.rows[id]!
    const row = binding ? { ...current, ...binding } : current
    // A filed receipt decides this schedule's outcome even on a cap, kill, handback or boot cut.
    // Only 'completed' waits behind the Call result in the spool. Keep the binding until turn end.
    if (!intermediate.has(outcome) && outcome !== 'completed' && this.hasScheduleReceipt(id)) {
      outcome = 'completed'
      fields = {}
    }
    if ((outcome === 'cut' || outcome === 'cut_person' || outcome === 'stopped') && !row.target && this.answered(id, row)) {
      outcome = 'completed'
      fields = { response_message_ids: row.replies ?? [] }
    }
    if (outcome === 'cut' && row.awaitingReceipt) return false
    const awaitingReceipt = outcome === 'completed' && expectReceipt && this.missingReceipt(id)
    if (awaitingReceipt) outcome = 'owed'
    if (row.last_outcome === outcome && (!awaitingReceipt || row.awaitingReceipt)) return true
    const body = { claim_id: row.claim_id, outcome, at: new Date(this.now()).toISOString(),
      ...(row.session_id ? { session_id: row.session_id } : {}),
      ...(outcome === 'completed' && (row.replies || row.registry_session) ? { response_message_ids: row.replies ?? [] } : {}), ...(awaitingReceipt ? {} : fields) }
    const line: ItemReport = { item_id: id, body, ...(outcome === 'in_session' && row.read_mail && { read_mail: row.read_mail }) }
    if (outcome === 'completed' && row.in_session_at && row.mail_id && row.mailText && row.session_id) {
      line.mail = { id: row.mail_id, text: row.mailText, ...(row.session_id !== 'main' && !row.target && { lane: row.session_id }) }
    }
    if (awaitingReceipt || outcome === 'completed' && (row.call_id || row.run_id)) line.resultFor = { call_id: row.call_id, run_id: row.run_id }
    if (outcome === 'in_session' && row.turn) line.binding = { turn: row.turn, registry_session: row.registry_session }
    if (row.last_outcome !== outcome && !this.spool.recordItemReport(line)) throw new Error('could not spool item report for ' + id)
    if (binding) Object.assign(current,binding)
    this.replay(line)
    this.clock(id)
    return true
  }
  /** Restore a line appended before a crash between the spool append and ledger rename. */
  replay({ item_id: id, body, binding, resultFor }: ItemReport): void {
    const row = this.rows[id]
    if (row?.claim_id !== body.claim_id) return
    if (body.outcome === 'not_taken' && row.target && row.last_outcome !== 'not_taken') {
      const session = row.target.session_id
      const state = this.targetState?.(row.target) ?? row.target.stateAtOffer
      if (state) {
        const old = this.waits.get(session)
        const ids = old && sameState(old.state, state) ? old.ids : []
        if (!ids.includes(id)) ids.push(id)
        this.waits.set(session, { state, ids })
      }
    }
    row.last_outcome = body.outcome
    if (body.outcome === 'owed' && resultFor) {
      row.awaitingReceipt = true
      delete row.stop
    } else if (body.outcome !== 'owed') delete row.awaitingReceipt
    if (body.outcome === 'in_session') {
      row.in_session_at = body.at
      const legacy = claudeSessionId(body.session_id) ? body.session_id : undefined
      row.registry_session ??= binding?.registry_session ?? row.target?.session_id ?? legacy
      row.turn ??= binding?.turn
      row.session_id ??= legacy ? (row.target ? roamerSessionId(this.spool.cfg.agent, legacy) : 'main') : body.session_id
      if (row.target && !this.receivers.has(id)) this.receivers.set(id, row.target.session_id)
    }
    this.rememberMainCall(id, row)
    this.save()
  }
  acknowledged(line: ItemReport, accepted: boolean, item?: InboxItem): void {
    const { item_id: id, body } = line
    if (intermediate.has(body.outcome)) {
      // Core may already have accepted an old daemon's completion before its response was lost.
      if (!(body.outcome === 'owed' && line.resultFor && accepted && (item?.state === 'completed' || item?.state === 'cancelled'))) return
    }
    if (accepted && ['completed', 'stopped', 'not_applied'].includes(body.outcome)) this.receivers.delete(id)
    if (accepted && body.outcome === 'completed' && item?.state === 'completed') {
      if (!this.done.some(d => d.claim_id === body.claim_id && d.item_id === id))
        this.done.push({ item_id: id, claim_id: body.claim_id, at: this.now(), version: item.version, replies: body.response_message_ids })
      for (const [sid, wait] of this.waits) {
        wait.ids = wait.ids.filter(waiting => waiting !== id)
        if (!wait.ids.length) this.waits.delete(sid)
      }
    }
    if (accepted && item?.state === 'waiting') this.done = this.done.filter(d => d.item_id !== id)
    if (this.rows[id]?.claim_id === body.claim_id) delete this.rows[id]
    this.save(); this.clock(id); this.changed()
  }
  reply(turn: string | null | undefined, conversation: string, message: string, session?: string | null, replyToMessageId?: string): void {
    let updated = false
    for (const row of Object.values(this.rows)) {
      if (row.conversation !== conversation) continue
      // Receipts match an explicit quote by its Onsen message id. Unquoted replies belong to the work of this turn in this session.
      if (replyToMessageId != null) { if (row.message_id !== replyToMessageId) continue }
      else {
        if (!session || localSession(row) !== session || !turn || row.turn !== turn) continue
      }
      const replies = row.replies ??= []
      if (!replies.includes(message)) { replies.push(message); updated = true }
    }
    if (updated) this.save()
  }
  continueBackground(refs: ItemRef[], session: string, turn: string): void {
    let changed = false
    for (const ref of refs) {
      const row = this.rows[ref.onsen_item_id]
      if (row?.last_outcome === 'background' && localSession(row) === session && row.turn !== turn) {
        row.turn = turn
        this.rememberMainCall(ref.onsen_item_id, row)
        changed = true
      }
    }
    if (changed) this.save()
  }
  finalStop(session: string, turn: string): void {
    let updated = false
    for (const row of Object.values(this.rows)) {
      if (!row.in_session_at || localSession(row) !== session || row.awaitingReceipt) continue
      if (row.stop?.turn !== turn && (row.turn === turn || row.last_outcome === 'background')) { row.stop = { turn, at: this.now() }; updated = true }
    }
    if (updated) this.save()
  }
  continued(session: string, turn: string): void {
    let updated = false
    for (const row of Object.values(this.rows)) if (localSession(row) === session && row.stop?.turn === turn) { delete row.stop; updated = true }
    if (updated) this.save()
  }
  completeMissingResult(id: string, claim: string): void {
    const row = this.rows[id]
    if (row?.claim_id === claim && row.in_session_at && this.owns(id)) this.complete(id, row)
  }
  private complete(id: string, row: Claim): void {
    this.report(id, 'completed', { response_message_ids: row.replies ?? [] })
  }
  /** A member-wide record can also establish that a stopped main departed. A transcript watcher speaks only for its own UUID. */
  statusRecord(session: string | null, member: string, background: (session: string) => number | null, settleMs: number, memberRecord = false): void {
    for (const [id, row] of Object.entries(this.rows)) {
      if (!row.in_session_at || !this.owns(id)) continue
      if (memberRecord && !row.target && row.last_outcome === 'background' &&
          (member === 'offline' || (session && session !== localSession(row)))) {
        this.report(id, 'cut')
        continue
      }
      if (!row.stop) continue
      if (memberRecord && !row.target && (member === 'offline' || (session && session !== localSession(row)))) {
        this.complete(id, row)
        continue
      }
      if (!session || localSession(row) !== session || ['busy', 'stuck', 'compacting'].includes(member) || this.now() < row.stop.at + settleMs) continue
      const count = background(session)
      if (count == null) continue
      if (count > 0 && (row.target || !this.answered(id, row))) this.report(id, 'background')
      else this.complete(id, row)
      delete row.stop
      this.save()
    }
  }
}
