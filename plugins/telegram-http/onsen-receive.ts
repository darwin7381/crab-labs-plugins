import { randomUUID } from 'crypto'
import type { InboxItem, ItemRef } from './onsen-items.ts'
import type { ItemResultLine } from './onsen-client.ts'
import type { TakeMode } from './onsen-take.ts'
import type { Journal } from './lanes-state.ts'

export type Outcome = 'in_session' | 'not_taken' | 'completed' | 'owed' | 'background' | 'not_applied' | 'deferred'
  | 'usage_limit' | 'usage_limit_probe' | 'error' | 'cut' | 'cut_person' | 'stopped' | 'stuck' | 'reassigned' | 'superseded'
export type ReportFields = { response_message_ids?: string[]; retry_after?: string | null
  half_done?: boolean; command_message_id?: string; note?: string }
export type ItemReport = { item_id: string; read_mail?: string; mail?: { id: string; text: string; lane?: string }; waitForResult?: true; resultFor?: { call_id?: string; run_id?: string }; binding?: { turn: string; registry_session?: string }
  body: { claim_id: string; at: string; outcome: Outcome; session_id?: string } & ReportFields }
export type ReceiveResult = { given: Set<string>; gone: Set<string>; claimed: Set<string> }
const empty = (): ReceiveResult => ({ given: new Set(), gone: new Set(), claimed: new Set() })
// The lane hook closes its HTTP connection after 3 s. Leave time to return the response.
const HOOK_TAKE_MS = 2800
export const itemIds = (refs: ItemRef[]) => refs.map(r => r.onsen_item_id)

export type RetryDelivery = (id: string) => void | Promise<void>
export type HeldCall = { item: string; call?: string; run?: string; scheduled: boolean; previousTurn?: true; existingReceipt?: string }
// A read-only duplicate can name a Call without having held its Item.
export type MainReceipt = HeldCall | { run: string; call: string; existingReceipt: string }
export class ImmutableReceiptError extends Error {
  constructor(call: string, state: string) {
    super(`這一則回執沒有交出去：Call ${call} 已經是 ${state}，不能再改。`)
  }
}
export function heldDescription(calls: HeldCall[]): string {
  return calls.map(c => [c.run && 'run ' + c.run, c.call && 'Call ' + c.call].filter(Boolean).join(' / ') || '排程 Item ' + c.item).join('、') || '沒有 Call'
}
export function receiptMismatch(calls: HeldCall[], run: string, call: string): Error {
  const wanted = [run && 'run ' + run, call && 'Call ' + call].filter(Boolean).join('、')
  return new Error((wanted ? wanted + ' 不能對應到你手上的一通 Call' : '請寫明 run 或 Call 編號') + '；你手上的是 ' + heldDescription(calls))
}
export type ClaimStore = {
  restoreMessageIds(journal: Journal): void
  cutBackground?(session: string): void
  recoverQueuedCut(ref: ItemRef): boolean
  blocked(): boolean
  needsConfirmation(id: string): boolean
  confirmLease(id: string): Promise<boolean>
  reservePeerResultKey?(id: string, claim: string): string | undefined
  receipt?(id: string): string
  callsInTurn(session: string, turn?: string): HeldCall[]
  mainOwnsCall(id: string): boolean
  owns(id: string, offerVersion?: number): boolean
  handbackInTurn(session: string): boolean
  inSession(id: string): boolean
  completed(id: string): boolean
  waitingForMainCall(id: string): boolean
  checkMainCall(id: string, retry?: RetryDelivery): Promise<'open' | 'wait' | { final: string; note: string }>
  recordMainReceipt(turn: string | undefined, run: string, call: string, result: ItemResultLine['body']['result']): Promise<MainReceipt>
  laneReceiptTarget(session: string, turn: string, run: string, call: string): Promise<HeldCall>
  recordTurnResult(id: string, session: string, turn: string, result: ItemResultLine['body']['result']): boolean
  wasOwed(id: string): boolean
  hasScheduleReceipt(id: string): boolean
  missingReceipt(id: string): boolean
  taken(row: InboxItem, ref: ItemRef, forMain?: boolean, retake?: boolean): void
  contextPrefix(refs?: ItemRef[]): string
  bind(id: string, session: string, turn: string, registrySession?: string, text?: string, routeNote?: string): void
  report(id: string, outcome: Outcome, fields?: ReportFields): boolean
  finalStop(session: string, turn: string): void
  continueBackground(refs: ItemRef[], session: string, turn: string): void
  continued(session: string, turn: string): void
}

export class ItemReceiver {
  private refused = new Map<string, { version: number; rides: boolean }>()
  private requesting = new Set<string>()
  constructor(readonly mode: TakeMode, readonly claims: ClaimStore, readonly dueAt: (localMs: number) => void, readonly revisit?: () => void,
    readonly currentKeepwarm?: (due?: string) => boolean) {}
  taking(id: string): boolean { return this.requesting.has(id) }

  private wakeForNotBefore(timestamp: string): void {
    const due = this.mode.localTime(timestamp)
    if (due > Date.now()) this.dueAt(due)
  }

  /** Number of owned claims with this outcome durably recorded. */
  report(refs: ItemRef[], outcome: Outcome, fields?: ReportFields): number {
    let reported = 0
    for (const ref of refs) if (this.claims.owns(ref.onsen_item_id, ref.onsen_version) && this.claims.report(ref.onsen_item_id, outcome, fields)) reported++
    return reported
  }

  bind(refs: ItemRef[] | undefined, session: string, turn: string, registrySession?: string, text?: string): void {
    for (const ref of refs ?? []) {
      if (!this.claims.owns(ref.onsen_item_id, ref.onsen_version)) continue
      // A peek has no claim. Attach the public routing decision to the first genuine session report.
      const note = ref.kind !== 'call' && ref.kind !== 'mail' ? undefined
        : session === 'main' ? ref.route_note ?? '分流：已交主線（主線接手）'
        : ref.kind === 'mail' ? '分流：已交車道（車道處理來信）' : '分流：已交車道（車道處理這次呼叫）'
      this.claims.bind(ref.onsen_item_id, session, turn, registrySession, text, note)
    }
  }

  async receiveForSession(refs: ItemRef[], options: { hook?: boolean; binding?: boolean; onGone?: (ids: Set<string>) => void;
    lateOutcome?: (id: string) => { outcome: 'superseded' | 'reassigned'; note?: string } | undefined; retry?: RetryDelivery }): Promise<ReceiveResult> {
    const { hook, binding, onGone, lateOutcome, retry } = options
    const result = await this.receive(refs, hook, binding || 'main-retry', onGone, lateOutcome)
    for (const id of result.given) {
      const check = await this.claims.checkMainCall(id, retry)
      if (check === 'open') continue
      result.given.delete(id)
      if (typeof check === 'object') { result.gone.add(id); onGone?.(new Set([id])) }
    }
    return result
  }

  async receive(refs: ItemRef[], hook = false, binding: boolean | 'main-retry' | 'retake' = false, onGone?: (ids: Set<string>) => void,
    lateOutcome?: (id: string) => { outcome: 'superseded' | 'reassigned'; note?: string } | undefined, forMain = false): Promise<ReceiveResult> {
    const result = empty()
    if (!this.mode.canReceive || this.claims.blocked()) return result
    const deadline = hook ? performance.now() + HOOK_TAKE_MS : Infinity
    const byId = new Map(refs.map(r => [r.onsen_item_id, r]))
    const ids = [...byId.keys()]
    for (const id of ids) if (this.claims.needsConfirmation(id) && !await this.claims.confirmLease(id)) byId.delete(id)
    if ((hook && performance.now() >= deadline) || ids.some(id => this.requesting.has(id))) return result
    if (binding && binding !== 'retake') for (const [id, ref] of byId) {
      if (this.claims.owns(id, ref.onsen_version) && (binding === true || this.claims.waitingForMainCall(id))) result.given.add(id)
    }
    const leads = new Set(refs.filter(r => r.kind === 'message' && r.reason !== 'cut_person' && r.reason !== 'parked'
      && !this.claims.owns(r.onsen_item_id) && r.onsen_version > (this.refused.get(r.onsen_item_id)?.version ?? -1)).map(r => r.from))
    const need = [...byId.keys()].filter(id => {
      const ref = byId.get(id)!, refusal = this.refused.get(id)
      if (refusal && ref.onsen_version <= refusal.version && !(refusal.rides && leads.has(ref.from))) return false
      this.refused.delete(id)
      if (binding !== 'retake' && this.claims.owns(id)) return false
      if (ref.kind === 'keepwarm' && this.currentKeepwarm && !this.currentKeepwarm(ref.not_before)) {
        result.gone.add(id)
        return false
      }
      return true
    }).slice(0, 100)
    if (!need.length) return result
    for (const id of need) this.requesting.add(id)
    const key = randomUUID()
    const take = () => this.mode.req('POST', this.mode.path + '/take', {
      connector: this.mode.connector, item_ids: need, wait: 0, limit: need.length,
    }, hook ? 3000 : 15_000, { 'Idempotency-Key': key })
    let expired = false
    // A transport timeout and its fast idempotent replay can both beat the JS timer.
    const tooLate = () => expired || (hook && performance.now() >= deadline)
    let timer: ReturnType<typeof setTimeout> | undefined
    const run = async (): Promise<ReceiveResult> => {
      let r = await take().catch(() => null)
      // The first write may have committed before the response was lost. Recover its exact result.
      let retry = 0
      while ((!r || r.status >= 500 || tooLate() && retry === 0) && this.mode.canReceive) {
        if (retry) await new Promise(resolve => setTimeout(resolve, Math.min(30_000, 1000 * retry)).unref())
        if (!this.mode.canReceive) return empty()
        retry++
        if (!this.claims.blocked()) r = await take().catch(() => null)
      }
      clearTimeout(timer)
      if (r?.status === 409) {
        const why = r.json?.error?.code
        if (why === 'not_current_connector' || why === 'not_take_member') this.mode.unconfirmed(r)
      }
      if (r?.status !== 200) return empty()
      const data = r.json.data
      if (data.next_not_before) this.wakeForNotBefore(data.next_not_before)
      for (const row of data.items as InboxItem[]) {
        const ref = byId.get(row.id)
        if (!ref || !row.claim) continue
        this.claims.taken(row, ref, forMain, binding === 'retake')
        result.given.add(row.id)
      }
      const refused = need.filter(id => !result.given.has(id))
      const inspect = async () => {
        await Promise.all(refused.map(async id => {
          const single = await this.mode.req('GET', '/v1/items/' + encodeURIComponent(id), undefined, 3000).catch(() => null)
          if (single?.status === 404 || (single?.status === 200 && single.json.data.state !== 'waiting')) result.gone.add(id)
          const row: InboxItem | undefined = single?.json?.data
          if (row?.state === 'claimed') result.claimed.add(id)
          if (row?.state === 'waiting' && (row.reason === 'parked' && !row.released || row.reason === 'cut_person')) {
            this.refused.set(id, { version: row.version, rides: row.reason === 'cut_person' })
          }
          if (row?.not_before) this.wakeForNotBefore(row.not_before)
        }))
        if (result.gone.size) onGone?.(result.gone)
      }
      if (tooLate() || !this.mode.canReceive) {
        for (const id of need) if (result.given.has(id)) {
          const late = lateOutcome?.(id)
          this.claims.report(id, late?.outcome ?? 'not_taken', late?.note ? { note: late.note } : {})
        }
        return empty()
      }
      // A hook caller learns what is gone through onGone after it returns; a caller without one reads gone and claimed in the result.
      if (refused.length) {
        if (hook && onGone) setTimeout(() => void inspect(), 0)
        else await inspect()
      }
      return result
    }
    const work = run().finally(() => { clearTimeout(timer); for (const id of need) this.requesting.delete(id) })
    if (!hook) return work
    return Promise.race([work, new Promise<ReceiveResult>(resolve => {
      timer = setTimeout(() => { expired = true; resolve(empty()) }, Math.max(0, deadline - performance.now()))
    })])
  }
}
