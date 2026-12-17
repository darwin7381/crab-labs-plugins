import type { Req } from './onsen-inbox.ts'
import type { InboxItem } from './onsen-items.ts'

export const SELF_CONTROL_TOOL = {
  name: 'self_control',
  description: '只限主線。請 Onsen 在本回合結束後清除自己的對話（/clear）或重啟自己（/restart）。先寫完交接，原因會記在 Onsen。',
  inputSchema: {
    type: 'object' as const, additionalProperties: false,
    properties: {
      command: { type: 'string', enum: ['/clear', '/restart'] },
      reason: { type: 'string', minLength: 1, maxLength: 500 },
    },
    required: ['command', 'reason'],
  },
}

type Main = { pid: number; sessionId: string; turn: string | null; last: string | null; ready: boolean }
type Command = '/clear' | '/restart'
type Control = Pick<InboxItem, 'id' | 'member' | 'from' | 'session_id' | 'kind' | 'payload' | 'state' | 'message_id' | 'action_id' | 'relay' | 'created_at' | 'expires_at'>
type Deps = {
  agent: string
  req: Req
  owns: (sid: string | undefined, pid: number) => boolean
  main: () => Main | null
  execute: (cmd: Command, by: string, current: (pid?: number, sessionId?: string) => boolean) => Promise<boolean>
  warn: (message: string) => void
}

const commandOf = (cmd: unknown): cmd is Command => cmd === '/clear' || cmd === '/restart'
const error = (text: string) => ({ text, isError: true })

/** Onsen authorizes the requester. Only the target connector runs the delivered control Item.
 * Keep the claim while waiting for the matching final Stop, without blocking the rest of the inbox. */
export class MemberControls {
  private requester?: Main & { command: Command; id?: string; confirmed: Promise<boolean> }
  private pending?: { item: Control; main: Main; expires: number; finish: (ok: boolean) => void }
  private latest?: { id: string; result: Promise<boolean> }

  constructor(private d: Deps) {}

  async call(sid: string | undefined, args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> {
    const main = this.d.main()
    if (!main || !this.d.owns(sid, main.pid)) return error('只有登記中的主線能要求清對話或重啟自己。')
    if (!main.turn) return error('無法確認主線目前的回合，沒有送出。')
    const { command, reason } = args
    if (Object.keys(args).some(k => k !== 'command' && k !== 'reason') || !commandOf(command)
      || typeof reason !== 'string' || !reason.trim() || [...reason].length > 500)
      return error('只收 /clear 或 /restart 和 1–500 字的原因。')
    const path = '/v1/members/' + encodeURIComponent(this.d.agent) + '/controls'
    const body = { command, reason: reason.trim(), session_id: 'main', turn_id: main.turn }
    // Delivery can beat the POST response. Bind the authenticated main before the request leaves.
    const { promise, resolve } = Promise.withResolvers<boolean>()
    const binding: NonNullable<typeof this.requester> = { ...main, command, confirmed: promise }
    this.requester = binding
    const r = await this.d.req('POST', path, body).catch(() => null)
    const item = r?.json?.data
    if (r?.status !== 201 || !item?.id) {
      if (this.requester === binding) this.requester = undefined
      resolve(false)
      return error(r?.json?.error?.message ?? '未收到 Onsen 的確認，請查收件。')
    }
    binding.id = item.id
    resolve(true)
    return { text: 'Onsen 已記錄 #' + item.id + '，本回合結束、主線空閒後執行 ' + command + '。' }
  }

  private authorized(item: Control, target: Main): boolean {
    const by = this.requester
    return item.from === this.d.agent && !!by && by.turn === item.payload.turn_id
      && by.id === item.id && by.command === item.payload.command
      && by.pid === target.pid && by.sessionId === target.sessionId
  }

  // Legacy pull hands across only the id. Never accept a command from the loopback body.
  async pull(id: unknown): Promise<boolean> {
    if (typeof id !== 'string' || !/^[1-9]\d*$/.test(id)) return false
    if (this.latest?.id === id) return true
    const r = await this.d.req('GET', '/v1/items/' + id, undefined, 3000).catch(() => null)
    if (r?.status !== 200 || r.json?.data?.id !== id) {
      this.d.warn('control #' + id + ' lookup failed, dropping it')
      void this.reportPull(id, false)
      return true
    }
    if (r.json.data.state !== 'waiting') return true
    void this.accept(r.json.data).then(ok => this.reportPull(id, ok))
    return true
  }

  private async reportPull(id: string, applied: boolean): Promise<void> {
    const path = '/v1/members/' + encodeURIComponent(this.d.agent) + '/controls/' + id + '/outcome'
    const outcome = applied ? 'applied' : 'not_applied'
    for (const delay of [0, 1000, 5000]) {
      if (delay) await Bun.sleep(delay)
      const r = await this.d.req('POST', path, { outcome }).catch(() => null)
      if (r && r.status >= 200 && r.status < 300) return
      if (r && r.status < 500 && r.status !== 429) break
    }
    this.d.warn('control #' + id + ' could not report ' + outcome)
  }

  accept(item: Control): Promise<boolean> {
    if (item.kind !== 'control' || item.member !== this.d.agent || item.session_id !== 'main' || item.state !== 'waiting'
      || item.message_id || item.action_id || item.relay || !item.from || !commandOf(item.payload?.command)
      || !item.payload.turn_id || !item.payload.reason) return Promise.resolve(false)
    if (this.latest?.id === item.id) return this.latest.result
    const by = this.requester
    if (by && !by.id && by.turn === item.payload.turn_id)
      return by.confirmed.then(ok => ok && this.requester === by && this.accept(item))
    // Older Items can lack an explicit expiry. Never let a delayed Stop run an old command.
    const expires = item.expires_at != null ? Date.parse(item.expires_at)
      : (item.created_at ? Date.parse(item.created_at) : Date.now()) + 15 * 60_000
    if (!(expires > Date.now())) return Promise.resolve(false)
    this.statusRecord()
    const main = this.d.main()
    if (!main || this.pending || !this.authorized(item, main) || (main.turn ?? main.last) !== item.payload.turn_id) return Promise.resolve(false)
    const { promise, resolve } = Promise.withResolvers<boolean>()
    this.latest = { id: item.id, result: promise }
    const timer = setTimeout(() => {
      if (this.pending?.item === item) this.pending = undefined
      resolve(false)
    }, expires - Date.now())
    timer.unref()
    this.pending = { item, main: { ...main }, expires, finish: ok => { clearTimeout(timer); resolve(ok) } }
    this.statusRecord()
    return promise
  }

  statusRecord(): void {
    const waiting = this.pending
    if (!waiting) return
    const { item, main, expires, finish } = waiting
    const turn = item.payload.turn_id
    const now = this.d.main()
    if (Date.now() >= expires || !now || now.pid !== main.pid || now.sessionId !== main.sessionId || (now.turn ?? now.last) !== turn) {
      this.pending = undefined
      finish(false)
      return
    }
    if (now.turn || !now.ready) return
    this.pending = undefined
    // /clear can wait behind a person's command. Check the binding again immediately before typing.
    const current = (pid = main.pid, sessionId = main.sessionId) => {
      const live = this.d.main()
      return Date.now() < expires && !!live && live.ready && !live.turn && live.last === turn && pid === main.pid && sessionId === main.sessionId
        && live.pid === pid && live.sessionId === sessionId
    }
    void this.d.execute(item.payload.command, item.from, current).then(finish, e => {
      this.d.warn('control #' + item.id + ' failed: ' + String(e))
      finish(false)
    })
  }
}
