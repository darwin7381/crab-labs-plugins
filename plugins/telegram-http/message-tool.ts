import type { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from './atomic-json.ts'
import type { InboxItem } from './onsen-items.ts'
import { peerPreviewCaps, peerReference } from './lanes-digest.ts'
import { readLedger } from './lanes-history.ts'
import { SentRoutes } from './onsen-routes.ts'
import { history } from './lanes-retention.ts'
import { optionalReaderStatePath, openState } from './lanes-store.ts'
import { mailTiming, type BodyDeadline, type MailClock } from './mail-deadline.ts'

export const MESSAGE_TOOL = {
  name: 'message', description: '依編號讀一則 agent 通話、信件或交接的全文。可用 mesh 37042、#206874、mail-206874、btcc_msg_id 或交接編號。超過六萬字的下一頁用 part。',
  inputSchema: { type: 'object', required: ['id'], properties: {
    id: { anyOf: [{ type: 'integer', minimum: 1 }, { type: 'string' }], description: '畫面顯示的訊息編號' },
    part: { type: 'integer', minimum: 1, description: '第幾部分，從 1 開始' },
  } },
}

type Line = 'call' | 'mail' | 'handoff'
type Ref = { number: string; line?: Line }
type Message = { number: string; from: string; to: string; line: Line; at: string; text: string; body_deadline?: BodyDeadline }
type Answer = { status: number; json: any } | null
const DENIED = '你不是這一則的寄件人、收件人或他們的主管，讀不到全文。'
const PAGE = 60_000
const digits = (v: unknown): string | null => (typeof v === 'string' || Number.isSafeInteger(v)) && /^[1-9]\d{0,17}$/.test(String(v)) ? String(v) : null

function reference(id: unknown): Ref | null {
  if (typeof id === 'string' && /^ho-[\w-]{1,100}$/.test(id.trim())) return { number:id.trim(), line:'handoff' }
  return peerReference(id)
}

function show(m: Message, part: number, arg: unknown): string {
  const chars = Array.from(m.text), pages = Math.max(1, Math.ceil(chars.length / PAGE))
  if (part > pages) return `這則訊息共 ${pages} 部分，沒有第 ${part} 部分。`
  const end = part * PAGE, rest = chars.length - end
  const label = m.line === 'call' ? 'mesh ' + m.number : m.line === 'mail' ? '#' + m.number : m.number
  const header = [`${m.from} → ${m.to}`, m.line, m.at || '時間不詳', label].map(v => v.replace(/[\r\n]+/g, ' ')).join('｜')
  const due = m.body_deadline
  return header + (due ? `｜內文期限「${due.phrase}」→ ${due.at}` : '') + '\n' + chars.slice(end - PAGE, end).join('') +
    (rest > 0 ? `\n…（還有 ${rest} 字，續讀：message(${JSON.stringify(arg)}, part=${part + 1})）` : '')
}

function readJson(path: string): any {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

function fullResponse(row: any, ref: Ref): Message | null {
  const line: unknown = row?.line ?? row?.kind
  const rail = line === 'peer_call' || line === 'mesh' ? 'call' : line === 'peer_mail' ? 'mail' : line
  if (rail !== 'call' && rail !== 'mail' && rail !== 'handoff' || ref.line && ref.line !== rail) return null
  const id = reference(row.number ?? row.btcc_msg_id ?? row.mail_id ?? row.id)
  const text = row.text ?? row.body?.text ?? row.body
  const from = row.from ?? row.sender ?? row.from_agent, to = row.to ?? row.recipient ?? row.to_agent
  if (id?.number !== ref.number || id.line && id.line !== rail || typeof text !== 'string' || typeof from !== 'string' || typeof to !== 'string') return null
  const at = String(row.at ?? row.sent_at ?? row.created_at ?? row.time ?? row.ts ?? '')
  const body_deadline = rail !== 'mail' ? undefined : 'body_deadline' in row ? row.body_deadline
    : mailTiming({ ...row, body: text, sent_at: at }, Date.parse(at)).body_deadline
  return { number: ref.number, line: rail, from, to, at, text, body_deadline }
}

export class MessageTool {
  readonly routes?: SentRoutes
  constructor(private agent: string, private lanesDir: string, private inboxDir: string, private stateDir: string,
    private request?: (path: string) => Promise<Answer>) {
    if (request) this.routes = new SentRoutes(agent, join(inboxDir, 'full-messages', 'sent.json'), request)
  }

  private file(line: Line, number: string): string { return join(this.inboxDir, 'full-messages', line + '-' + number + '.json') }

  // The old outbound ledger preserves 200/300 characters and the inbox drops acknowledged items.
  // Keep an addressed copy at the point where the daemon still has the original body.
  remember(line: 'call' | 'mail', id: unknown, from: unknown, to: unknown, text: unknown, at?: string, clock?: MailClock): void {
    const ref = peerReference(id)
    if (!ref || ref.line && ref.line !== line) return
    const number = ref.number
    if (!number || typeof from !== 'string' || !from || typeof to !== 'string' || !to || typeof text !== 'string' ||
        (from !== this.agent && to !== this.agent)) return
    try {
      mkdirSync(join(this.inboxDir, 'full-messages'), { recursive: true, mode: 0o700 })
      at ??= new Date().toISOString()
      const body_deadline = line === 'mail' ? mailTiming({ ...clock, body: text, sent_at: at }, Date.now()).body_deadline : undefined
      writeJsonAtomic(this.file(line, number), { number, line, from, to, at, text, ...(line === 'mail' ? { body_deadline: body_deadline ?? null } : {}) })
      if (from === this.agent) this.routes?.remember({ line, number, to })
    } catch { /* delivery can proceed on a read-only or full disk */ }
  }

  received(body: any, from: string, minted: unknown, mailId?: string): void {
    // A versioned letter was captured by item() before its body became a delivery notice.
    if (mailId != null || body.ring || body.item_kind && !['peer_mail', 'peer_call'].includes(body.item_kind)) return
    const mail = body.item_kind === 'peer_mail' || body.line === 'mail'
    const id = (mail ? body.mail_id ?? body.refs?.mail_id : null) ?? minted ?? body.msg_id ?? body.refs?.btcc_msg_id
    this.remember(mail ? 'mail' : 'call', id, from, this.agent, mail && typeof body.body === 'string' ? body.body : body.text, body.sent_at ?? body.created_at, body)
  }

  item(row: InboxItem, kind: unknown): void {
    if (row.kind === 'mail') this.remember('mail', row.mail_id, row.from, row.member, row.payload.body ?? row.payload.text, row.payload.sent_at ?? row.payload.created_at ?? row.created_at ?? row.updated_at, row.payload)
    else if (row.kind === 'call' || row.kind === 'message' && kind === 'agent') {
      const id = row.refs.find(r => r.kind === 'btcc_msg_id')?.value ?? row.payload.msg_id
      this.remember('call', id, row.from, row.member, row.payload.text, row.payload.sent_at)
    }
  }

  mail(method: string, path: string, body: any, result: Answer): string | undefined {
    if (result?.status !== 200) return
    const r = result.json
    const mail = /^\/api\/mesh\/mail\/([1-9]\d*)(?:\?.*)?$/.exec(path)
    if (method === 'GET' && mail && digits(r?.id) === mail[1]) {
      // Legacy GET /mail/:id has only "waited". A later open must not restart a relative deadline.
      const copy = readJson(this.file('mail', mail[1]!))
      const at = r.sent_at ?? r.created_at ?? (copy?.from === r.from && copy?.to === (r.to ?? this.agent) ? copy?.at : null) ?? new Date().toISOString()
      this.remember('mail', mail[1], r.from, r.to ?? this.agent, r.body, at, r)
      return at
    } else if (method === 'POST' && (r?.stored || r?.delivered)) {
      const reply = /^\/api\/mesh\/mail\/([1-9]\d*)\/reply$/.exec(path)
      if (path !== '/api/mesh/mail/send' && !reply) return
      const to = body?.to ?? r.to ?? (reply ? readJson(this.file('mail', reply[1]!))?.from : null)
      const at = r.sent_at ?? r.created_at ?? new Date().toISOString()
      this.remember('mail', r.id, this.agent, to, body?.body, at, { sender_tz: process.env.LANES_TZ || 'Asia/Taipei' })
      return at
    }
  }

  // One query-only snapshot per lookup, closed before any remote fallback.
  private openReader() {
    const path = optionalReaderStatePath(this.stateDir)
    if (!path || !existsSync(path)) return
    let db: Database | undefined
    try {
      db = openState(path,true)
      db.exec('BEGIN')
      return db
    } catch { db?.close() }
  }

  private *stateRows(db: Database | undefined, number: string) {
    if (!db) return
    try { for (const row of history(db,{message:number, reverse:true})) yield row.change }
    catch { /* A degraded router must still allow ledger and remote full-text lookup. */ }
  }

  private *ledgerRows(id: string, source: string | Database | undefined, handoff = false) {
    try { yield* readLedger(this.lanesDir,source,id,handoff) } catch {}
  }

  private handoff(id: string): Message | null {
    const bodies: string[] = []
    let first: any
    for (const row of this.ledgerRows(id, optionalReaderStatePath(this.stateDir), true)) {
      if (row.kind !== 'escalation' || row.refs?.handoff !== id || typeof row.text !== 'string') continue
      const prefix = '〔' + id + '〕'
      bodies.push(row.text.startsWith(prefix) ? row.text.slice(prefix.length) : row.text)
      first = row
    }
    return first ? { number: id, line: 'handoff', from: String(first.lane), to: this.agent, at: String(first.ts ?? ''), text: bodies.reverse().join('\n\n') } : null
  }

  private local(ref: Ref) {
    // A preview identifies its line but cannot supply the full text.
    const hits = new Map<Line, Message | undefined>()
    if (ref.line === 'handoff') {
      const m = this.handoff(ref.number)
      if (m) hits.set(m.line, m)
      return hits
    }
    const add = (row: any, preview = false) => {
      const m = fullResponse(row, ref)
      if (m && (m.from === this.agent || m.to === this.agent) && !hits.get(m.line)) hits.set(m.line, preview ? undefined : m)
    }
    for (const line of ref.line ? [ref.line] : ['call', 'mail'] as const) add(readJson(this.file(line, ref.number)))
    if (ref.line && hits.size || hits.size === 2) return hits
    const pending = readJson(join(this.inboxDir, 'onsen-inbox.json'))?.pending
    for (const it of Array.isArray(pending) ? pending : []) {
      if (it?.unverified || !['peer_call', 'peer_mail'].includes(it?.kind)) continue
      const p = it.payload
      add({ number: (it.kind === 'peer_mail' ? p?.mail_id ?? it.refs?.mail_id : null) ?? p?.msg_id ?? it.refs?.btcc_msg_id,
        line: it.kind, from: it.sender, to: this.agent, at: p?.sent_at ?? it.at, sender_tz: p?.sender_tz, text: it.kind === 'peer_mail' && typeof p?.body === 'string' ? p.body : p?.text })
    }
    // Pre-upgrade run records carry the event before display formatting. M1 also keeps the peer notification.
    if (ref.line && hits.size || hits.size === 2) return hits
    using db = this.openReader()
    for (const r of this.stateRows(db,ref.number)) {
      if (r.rec === 'run' && r.ev) {
        for (const e of [r.ev, ...(Array.isArray(r.extra) ? r.extra : []), ...(Array.isArray(r.steered) ? r.steered : [])]) {
          if (e?.source !== 'mesh' || e.synthetic || e.local_msg_id || typeof e.text !== 'string') continue
          add({ number: e.btcc_msg_id ?? e.id, line: e.line ?? 'call', from: e.from, to: this.agent, at: e.meta?.ts ?? r.ts, text: e.text }, e.text.length === 4000)
        }
      } else if (r.rec === 'msg' && r.kind === 'peer') {
        const p = r.notif?.params, meta = p?.meta
        if (meta?.via === 'local-inject' && typeof p.content === 'string')
          add({ number: meta.btcc_msg_id, line: meta.line ?? 'call', from: meta.user, to: this.agent, at: meta.ts ?? r.ts, text: p.content }, p.content.length >= 4000)
      }
      if (ref.line && hits.get(ref.line) || hits.size === 2) return hits
    }
    // The exact id of a send lives in refs. An old preview at the writer's cap is never passed off as a complete message.
    for (const r of this.ledgerRows(ref.number,db)) {
      if (r.kind !== 'action' || r.refs?.delivered === false || reference(r.refs?.btcc_msg_id)?.number !== ref.number) continue
      const m = /^(send_to_agent\((?:mail|call)\)|mailbox_reply|reply_agent\((?:mail|call)\)) → ([^：（\s]+)(?:（hop \d+）)?：([\s\S]*)$/.exec(r.text)
      if (!m) continue
      // mailbox_reply is written by both main (mail) and workers (priority call).
      const writer = m[1]!.startsWith('reply_agent') || (m[1] === 'mailbox_reply' && r.lane !== 'main') ? 'lane' : 'main'
      add({ number: r.refs.btcc_msg_id, line: r.refs.line, from: this.agent, to: m[2], at: r.ts, text: m[3] },
        m[3]!.length >= peerPreviewCaps[writer])
      if (ref.line && hits.get(ref.line) || hits.size === 2) break
    }
    return hits
  }

  private async display(m: Message, part: number, id: unknown): Promise<string> {
    const note = m.from === this.agent && m.line !== 'handoff' && part === 1
      ? await this.routes?.lookup({ line: m.line, number: m.number, to: m.to }) : undefined
    return (note ? note + '\n' : '') + show(m, part, id)
  }

  async call(args: Record<string, unknown>): Promise<string> {
    const ref = reference(args.id), part = args.part === undefined ? 1 : args.part
    if (!ref) return '請提供完整的訊息編號，例如 mesh 37042、#206874 或交接編號。'
    if (typeof part !== 'number' || !Number.isSafeInteger(part) || part < 1) return 'part 要填從 1 開始的整數。'
    const hits = this.local(ref)
    if (hits.size > 1) return `通話和信件都有編號 ${ref.number}，請指定 mesh ${ref.number} 或 mail-${ref.number}。`
    const [known, hit] = hits.entries().next().value ?? []
    if (hit) return this.display(hit, part, args.id)
    const missing = `查無訊息 ${String(args.id)}。`
    if (ref.line === 'handoff') return missing
    let r: Answer
    try { r = await this.request?.('/v1/messages/' + ref.number + '/full') ?? null } catch { r = null }
    if (!r) return '本機查無這則訊息，目前無法向 Onsen 取得全文。'
    if (r.status === 403) return DENIED
    if (r.status === 404) {
      const e = r.json?.error
      if ((e?.code === 'not_found' && !/沒有這個端點|endpoint|route/i.test(String(e.message ?? ''))) || e?.code === 'message_not_found') return missing
      return '本機查無這則訊息，這個版本的 Onsen 還不能提供訊息全文。'
    }
    if (r.status !== 200) return `Onsen 暫時無法提供訊息全文（HTTP ${r.status}）。`
    const data = r.json?.data ?? r.json
    const m = fullResponse(data?.message ?? data, { ...ref, line: known ?? ref.line })
    return m ? this.display(m, part, args.id) : missing
  }
}
