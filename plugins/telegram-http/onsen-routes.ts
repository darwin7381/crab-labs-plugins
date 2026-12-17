import { readFileSync } from 'node:fs'
import { writeJsonAtomic } from './atomic-json.ts'
import type { InboxItem } from './onsen-items.ts'

type Sent = { line: 'mail' | 'call'; number: string; to: string }
type Get = (path: string) => Promise<{ status: number; json: any } | null>
const key = (s: Sent) => [s.to, s.line, s.number].join('/')
const digits = (n: unknown) => /^[1-9]\d{0,18}$/.test(String(n))

// Only the connector's fixed vocabulary. Never surface arbitrary notes (including a lane's private handover).
const route = /^分流：(已交主線(?:，併批)?|已交車道|只記帳)（[\p{Script=Han}，]{2,30}）$/u
function decision(row: InboxItem): string | undefined {
  const events = Array.isArray(row.events) ? row.events : []
  const reported = events.findLast(e => (e.kind === 'in_session' || e.kind === 'completed') && e.note && route.test(e.note))?.note
  if (reported) return reported
  switch (events.findLast(e => e.kind === 'legacy_route')?.note) {
    case 'main': return '分流：已交主線（由主線處理這段對話）'
    case 'batch': return '分流：已交主線，併批（隨下一批處理）'
    case 'lane': return row.kind === 'mail' ? '分流：已交車道（車道處理來信）' : '分流：已交車道（車道處理呼叫）'
    case 'ledger': return '分流：只記帳（未喚醒對話）'
  }
  return row.state === 'waiting' ? '等候收件端回報分流' : undefined
}

/** WO-227. /send's seq is not an Item id. Resolve the sender's own numbered rows on demand
 * through §4b. Cache only their addresses, so a later read sees a newly arrived report. */
export class SentRoutes {
  private ids = new Map<string, string>()
  private pages = new Map<string, Promise<void>>()
  private cursors = new Map<string, string>()
  constructor(private agent: string, private file: string, private get: Get) {}

  private sent(): Sent[] {
    try {
      const rows = JSON.parse(readFileSync(this.file, 'utf8'))
      return rows.agent === this.agent && Array.isArray(rows.sent) ? rows.sent : []
    } catch { return [] }
  }
  remember(s: Sent): void {
    writeJsonAtomic(this.file, { agent: this.agent, sent: [s, ...this.sent().filter(x => key(x) !== key(s))].slice(0, 100) })
  }
  private address(row: InboxItem): string | undefined {
    if (row?.from !== this.agent || !digits(row.id) || (row.kind !== 'call' && row.kind !== 'mail')) return
    const number = row.kind === 'mail' ? row.mail_id : row.payload?.msg_id
    if (digits(number)) return key({ line: row.kind, to: row.member, number: String(number) })
  }
  private async page(path: string): Promise<void> {
    const cursor = this.cursors.get(path)
    const r = await this.get(path + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''))
    if (r?.status === 400) this.cursors.delete(path)
    if (r?.status !== 200 || !Array.isArray(r.json?.items)) return
    for (const row of r.json.items) {
      const address = this.address(row)
      if (!address) continue
      this.ids.set(address, row.id)
      if (this.ids.size > 2000) this.ids.delete(this.ids.keys().next().value!)
    }
    if (r.json.next_cursor) this.cursors.set(path, r.json.next_cursor)
    else this.cursors.delete(path)
  }
  async lookup(s: Sent): Promise<string | undefined> {
    const address = key(s)
    const path = '/v1/members/' + encodeURIComponent(s.to) + '/items?state=all&kind=' + s.line + '&limit=100'
    try {
      // Pages are oldest first. Bound a single lookup and resume a long history on the next pull.
      for (let i = 0; i < 4 && !this.ids.has(address); i++) {
        if (!this.pages.has(path)) this.pages.set(path, this.page(path).finally(() => this.pages.delete(path)))
        await this.pages.get(path)
        if (!this.cursors.has(path)) break
      }
      const id = this.ids.get(address)
      if (!id) return
      const r = await this.get('/v1/items/' + id)
      const row = r?.json?.data
      if (r?.status === 200 && row?.id === id && this.address(row) === address) {
        const note = decision(row)
        if (note || s.line !== 'mail' || !row.events?.some((e: { kind: string }) => e.kind === 'legacy_done')) return note
        // Stored pull mail never passes through the inbox router. Only its first read
        // identifies the receiving session. The v1 detail GET does not mark it read.
        const detail = await this.get('/v1/mail/' + s.number)
        const mail = detail?.json?.data
        if (detail?.status !== 200 || mail?.id !== s.number || mail.from !== this.agent) return
        const receipt = mail.recipients?.find((rec: { member: string }) => rec.member === s.to)
        const by = receipt?.read_by_session
        if (!receipt?.read_at) return
        if (by === 'main') return '分流：已交主線（主線已讀來信）'
        if (typeof by === 'string' && by.startsWith(s.to + '.')) return '分流：已交車道（車道已讀來信）'
      }
      if (r?.status === 404) this.ids.delete(address)
    } catch { /* a missed status read must never hide the original */ }
  }
  async recent(names?: string[], limit = 5, mail: Array<{ id: number; to: string }> = []): Promise<string[]> {
    // The server's sent list also covers mail sent before this connector first saw the mailbox.
    const rows = this.sent()
    for (const m of mail) if (digits(m.id) && m.to && !rows.some(s => s.line === 'mail' && s.number === String(m.id)))
      rows.push({ line: 'mail', number: String(m.id), to: m.to })
    const sent = rows.filter(s => !names || names.includes(s.to)).slice(0, Math.min(5, limit))
    const lines = await Promise.all(sent.map(async s => {
      const note = await this.lookup(s)
      return note ? (s.line === 'call' ? 'mesh ' : '#') + s.number + ' → ' + s.to + '｜' + note : ''
    }))
    return lines.filter(Boolean)
  }
}
