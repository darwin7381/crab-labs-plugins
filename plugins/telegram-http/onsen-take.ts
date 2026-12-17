import { hostname } from 'os'
import { randomUUID } from 'crypto'
import { linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import type { ActionReq, OnsenClient } from './onsen-client.ts'

export function machineName(host = process.env.ONSEN_HOST): string {
  return (host?.trim() || hostname().replace(/\.local$/, '')).toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+/, '').slice(0, 32) || 'unknown'
}

export function connectorId(stateDir: string, member: string, machine = machineName()): string {
  const dir = join(stateDir, 'onsen'), file = join(dir, 'connector-id')
  let id: string
  try { id = readFileSync(file, 'utf8').trim() }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const candidate = randomUUID(), tmp = file + '.' + candidate
    writeFileSync(tmp, candidate, { mode: 0o600, flag: 'wx' })
    try { linkSync(tmp, file) }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e }
    finally { unlinkSync(tmp) }
    id = readFileSync(file, 'utf8').trim()
  }
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) throw new Error('Invalid Onsen connector-id in ' + dir)
  return (machine + '/' + member).slice(0, 43) + ':' + id
}

export function takeRefusal(o: { inbox: boolean; roamer: boolean; targetRouting?: boolean; lanes: boolean; record: boolean; observation: boolean }): string | undefined {
  if (o.inbox) return 'INBOX_ONLY'
  if (o.roamer && !o.targetRouting) return 'ROAMER'
  if (!o.lanes && !o.targetRouting) return 'LANES_ON is off'
  if (!o.record) return 'recording is off'
  if (!o.observation) return 'ONSEN_OBSERVATION is off'
}

type ModeReply = { status: number; json: any }
// OnsenClient returns null without a credential. A rejected network request has no reply (undefined).
type ListingReply = ModeReply | null | undefined
export function isTakePage(r: ListingReply): r is ModeReply & { status: 200 } {
  return r?.status === 200 && Array.isArray(r.json?.items) && typeof r.json.changed_after === 'string' && !!r.json.changed_after
}

function modeError(r: ListingReply): string | undefined { return r?.json?.error?.code ?? r?.json?.detail?.code }

/** The connector parameter distinguishes this probe from a normal member inbox read. */
export async function deliveryMode(req: ActionReq, path: string, connector: string) {
  const r = await req('GET', path + '?' + new URLSearchParams({ limit: '1', connector }), undefined, 5000).catch(() => undefined)
  const code = modeError(r)
  // Only a successful connector listing carries the take cursor. A plain member listing cannot authorize a write.
  const take = isTakePage(r)
  const mode = take ? 'take' : r?.status === 409 && code === 'not_current_connector' ? 'not_current_connector' : 'unavailable'
  return { mode, take, response: r, status: r?.status, asOf: Date.parse(r?.json?.as_of) }
}

export type ItemRequest = OnsenClient['request']

/** The C1 member-mode check used by the local delivery and notification gates. */
export function takeModeActive(mode?: Pick<TakeMode, 'active'>): boolean { return mode?.active === true }

export class TakeMode {
  readonly path: string
  readonly connector: string
  checking = true
  readonly active: boolean = true  // Take routing applies while intake is paused. Fresh outbound messages can still be sent.
  private stopped = false
  private timer?: ReturnType<typeof setTimeout>
  private reason = ''
  beforeFirstTake?: () => Promise<string[]>
  // Intake may be paused while still on take. Only the server's explicit rollback permits a legacy form poll.
  private pull = false
  private forms?: { start(): void; stop(): void }
  watchForms(forms: { start(): void; stop(): void }): void {
    this.forms = forms
    if (this.pull && !this.stopped) forms.start()
  }
  private formsOnPull(pull: boolean): void {
    this.pull = pull
    if (pull) this.forms?.start()
    else this.forms?.stop()
  }
  private inspected = false
  private readonly inspectionFile?: string
  private modeFile?: string
  private offset = 0
  readonly now = () => Date.now() + this.offset

  /** Convert an Onsen timestamp to the local clock used by the intake timers. */
  localTime(timestamp: string): number { return Date.parse(timestamp) - this.offset }

  constructor(readonly member: string, readonly req: ItemRequest, readonly changed: (canReceive: boolean) => void | Promise<void>,
    readonly log: (line: string, level?: 'info' | 'warn' | 'error') => void, machine: string | { stateDir: string } = machineName(),
    readonly later = (fn: () => void, ms: number) => setTimeout(fn, ms)) {
    this.path = '/v1/members/' + encodeURIComponent(member) + '/items'
    this.connector = typeof machine === 'string' ? machine + '/' + member : connectorId(machine.stateDir, member)
    if (typeof machine !== 'string') {
      this.modeFile = join(machine.stateDir, 'onsen', 'take-member')
      this.inspectionFile = join(machine.stateDir, 'onsen', 'take-preflight')
      try { this.inspected = readFileSync(this.inspectionFile, 'utf8') === member }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e }
    }
  }

  get canReceive(): boolean { return this.active && !this.checking && !this.stopped && !this.reason }

  async probe(): Promise<void> {
    if (this.stopped) return
    this.checking = true
    const probe = await deliveryMode(this.req, this.path, this.connector)
    if (this.stopped) return
    if (!probe.take) {
      this.unconfirmed(probe.response)
      return
    }
    this.formsOnPull(false)
    // Keep the marker for rollback to a previous v2 copy. This process always probes for itself.
    if (this.modeFile) {
      const tmp = this.modeFile + '.' + process.pid
      writeFileSync(tmp, this.member, { mode: 0o600 })
      renameSync(tmp, this.modeFile)
      this.modeFile = undefined
    }
    if (!this.inspected) {
      try {
        const pending = await this.beforeFirstTake?.() ?? []
        if (this.stopped) return
        if (pending.length) {
          this.log('舊路仍有在途：' + pending.join('、') + '；由 Chiron 逐筆決定，60 秒後再檢查', 'warn')
          this.pause('等待 Chiron 逐筆決定舊路在途', 60_000)
          return
        }
        if (this.inspectionFile) {
          const tmp = this.inspectionFile + '.' + process.pid
          writeFileSync(tmp, this.member, { mode: 0o600 })
          renameSync(tmp, this.inspectionFile)
        }
        this.inspected = true
      } catch (e) {
        this.log('無法確認舊路在途：' + e + '；60 秒後再檢查', 'warn')
        this.pause('等待首切檢查', 60_000)
        return
      }
    }
    this.checking = false
    if (Number.isFinite(probe.asOf)) this.offset = probe.asOf - Date.now()
    clearTimeout(this.timer)
    this.timer = undefined
    this.reason = ''
    this.log('onsen take: started ' + this.connector)
    try { await this.changed(true) }
    catch (e) { this.pause('could not start ' + this.connector + ': ' + e, 60_000) }
  }

  unconfirmed(r: ListingReply): void {
    if (this.stopped) return
    if (r?.status === 409) this.formsOnPull(modeError(r) === 'not_take_member')
    if (r === undefined) {
      const reason = 'mode probe: no response, retry in 2s'
      this.pause(reason, 2000, this.reason === reason ? 'info' : 'warn')
      return
    }
    const code = modeError(r)
    const why = r ? 'HTTP ' + r.status + (code ? ' ' + code : '') : 'no credential'
    const delay = r?.status === 409 && code === 'not_current_connector' ? 45_000 : 60_000
    this.pause('mode probe: ' + why + ', retry in ' + delay / 1000 + 's', delay, 'warn')
  }

  pause(reason: string, ms: number, level: 'info' | 'warn' = 'info'): void {
    if (this.stopped) return
    this.checking = true
    if (level === 'warn' || reason !== this.reason) this.log('onsen take: ' + reason, level)
    if (this.reason === reason && this.timer) return
    if (reason !== this.reason) {
      this.reason = reason
      this.changed(false)
    }
    clearTimeout(this.timer)
    this.timer = this.later(() => { this.timer = undefined; void this.probe() }, ms)
    this.timer.unref()
  }

  stop(): void {
    if (this.stopped) return
    this.stopped = this.checking = true
    this.formsOnPull(false)
    clearTimeout(this.timer)
    this.changed(false)
  }
}
