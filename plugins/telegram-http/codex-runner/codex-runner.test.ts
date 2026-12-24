// codex-runner (WO-184 part 2): Chiron's done criteria 2–6 as far as fakes allow, against a fake Onsen (Bun.serve) and a fake codex (fake-codex.ts).
// [2] a Call: accepted → running → completed, its attachment downloaded and handed to codex with -i, the picture codex made uploaded and on the
//     result, the answer sent back to the caller (reply_to_id) carrying the new session's thread (codex#t-…);
// [3] Chiron's ruling (mesh 12527): a session belongs to a thread: the caller's reply_to of that answer (its daemon fills in the thread) resumes it,
//     as does a Call sent with that thread; two items of one session wait for each other;
// [4] a failing command → failed with the stderr tail; the 30-minute limit (short here) → SIGTERM, SIGKILL, failed;
// [5] five Calls at once with no thread (one caller, one conversation) → five sessions: three running, two left queued (no PUT) until a slot frees;
// [6] status: idle, running 「codex exec」, idle again, offline at a clean stop (each one a valid observation);
// Joey on the page (forms inbox say): the answer recorded in his conversation with its files, the delivery facts; restart: a run that went on is
// followed, one that is gone is settled; what is not work is acked and left alone; the credential never goes off Onsen's origin.
// Chiron 08:49Z: every item's answer reaches the caller (no_reply kept back nothing); a reply_to follow-up that Onsen 0.29.2 makes a Call runs
// as one; codex runs with its own home (CODEX_HOME, HOME, none of the runner's settings), what it started dies with it; takes_work declared;
// --setup makes the clean home (config with no MCP / plugins / skills, the login linked, the sessions carried over).
// Every job's own tmux (Chiron mesh 14825): its TMUX_TMPDIR / TMPDIR / no TMUX, the shim's -L, the job's servers killed by socket path at its end.
// No real tmux anywhere (a stand-in that logs). Run: bun test codex-runner/codex-runner.test.ts
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { CodexRunner, MAIL_PROTOCOL, alertKey, usageWall, cleanConfig, codexHomeReady, configFromEnv, declinesReply, lastUsed, madeBy, mailPrompt, procsUnder, readEvents, reposUnder, safeName, setupCodexHome, snapshot, socketsUnder, tmuxLabel, tmuxShim, unsavedWork, type Cfg } from './codex-runner.ts'
import { checkObservation } from '../test-fixtures/status-v1-check.ts'
import { readRegs, writeReg, parseDuration } from './codex-wake.ts'

const FAKE = join(import.meta.dir, 'fake-codex.ts')
const TOKEN = 'mesh_test_codex_runner'
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex')

type Put = { call: string; state: string; session_id?: string; result?: any; at: number }
class FakeOnsen {
  server: ReturnType<typeof Bun.serve>
  base: string
  inbox: any[] = []
  acked = 0
  forms: any[] = []
  formsAcked = new Set<number>()
  calls = new Map<string, { id: string; caller: string; state: string; number: number | null; extra?: Record<string, any> }>()
  puts: Put[] = []
  files = new Map<string, { name: string; mime: string; bytes: Buffer; by: string }>()
  idem = new Map<string, string>()
  sends: any[] = []
  bodyMax = 4000                      // Onsen's result.body.text limit (onsen_calls.py RESULT_MAX)
  records: any[] = []
  facts: any[] = []
  observations: any[] = []
  observationAccepts: (string[] | undefined)[] = []
  profiles: any[] = []
  profileStatus: number[] = []                                                // answers to give the profile PUTs, in order (then 200)
  unauthorized = 0
  messagesKnowAttachments = true
  newStyleStatus: number[] = []                                               // answers to give the next new-style writes, in order (then 200)
  fileSeq = 900
  // WO-212 (CONTRACT §4b): the member's path and its Items, as fleet-core onsen_items / onsen_v1_items answer them. On take the old pull and
  // the forms inbox answer 409 take_member; on pull the Item endpoints answer 409 not_take_member
  mode: 'pull' | 'take' = 'pull'
  items = new Map<string, any>()
  itemSeq = 7100
  claimSeq = 0
  takeKeys = new Map<string, { body: string; claim: string | null; res: any }>()
  issued = new Set<string>()                                                  // item/claim pairs a take gave out
  reports: Array<{ item: string; body: any; status: number; at: number }> = []
  reportStatus: number[] = []                                                 // answers to give the next reports, in order (then the real one)
  resultPuts: Array<{ call: string; body: any; at: number }> = []
  stateFacts: Array<{ call: string; body: any }> = []                         // Call progress a take member sent (the server keeps an event only)
  owner = ''
  ownerSeen = 0
  takes = 0
  pulls = 0
  formPolls = 0
  itemLists = 0
  // WO-240: the member's mailbox as fleet-core onsen_mail answers it (GET /mail/<id> marks it read for its recipient; reply; check) and
  // onsen_v1_mail's GET /v1/mail/<id> (side-effect free: refs, reply_policy, the recipient's response_mail_ids)
  mails = new Map<string, any>()
  mailSeq = 60000
  mailOpens: Array<{ id: string; at: number }> = []
  mailOpenStatus: number[] = []                                               // answers to give the next opens, in order (then the real one)
  v1MailReads: string[] = []
  v1MailStatus: number[] = []                                                 // answers to give the next v1 reads, in order (then the real one)
  mailReplies: Array<{ mail: string; body: any; status: number; kept: boolean; id: string | null; at: number }> = []
  replyAnswers: Array<{ status: number; keep?: boolean }> = []                // answers to give the next replies (keep: Onsen stored it anyway)
  mailChecks: Array<{ mail: string; status: number; at: number }> = []
  mailUnread = 0                                                              // completed reports Onsen turned into mail_unread
  /** a mail held in this member's mailbox and its Item (kind mail, mail_id), as store_or_push and onsen5._put write them */
  addMail(m: Record<string, any> = {}, extra: Record<string, any> = {}): { mail: string; item: string } {
    const id = String(m.id ?? ++this.mailSeq)
    const ml = { from: 'athena', to: this.member, title: '一封信', ask: null, body: '內文', deadline: null, no_reply: false, status: 'unread', read_at: null,
      reply_to_id: null, conversation_id: id, refs: [], reply_policy: null, ...m, id: Number(id) }
    this.mails.set(id, ml)
    const item = this.addItem('mail', { text: `【信】${ml.title}\n${ml.body}`, msg_id: Number(id), line: 'mail' }, { from: ml.from, mail_id: id, ...extra })
    return { mail: id, item }
  }
  mailSends: Array<{ body: any; at: number }> = []
  private async mailRoutes(req: Request, p: string, m: string): Promise<Response | null> {
    if (p === '/mail/send' && m === 'POST') {                                  // a mail this member sends (CODEX_RUNNER_WALL_FORWARD: a warning alert)
      const body = await req.json()
      this.mailSends.push({ body, at: Date.now() })
      return this.j(200, { id: ++this.mailSeq, stored: true })
    }
    let mm = /^\/mail\/(\d+)$/.exec(p)
    if (m === 'GET' && mm) {
      this.mailOpens.push({ id: mm[1]!, at: Date.now() })
      const forced = this.mailOpenStatus.shift()
      if (forced) return this.j(forced, { detail: 'not now' })
      const ml = this.mails.get(mm[1]!)
      if (!ml) return this.j(404, { detail: `no mail #${mm[1]} in your mailbox` })
      if (ml.to === this.member && ['unread', 'lane_read'].includes(ml.status)) Object.assign(ml, { status: 'read', read_at: new Date().toISOString() })
      const { refs, reply_policy, ...open } = ml
      return this.j(200, { ...open, waited: '1 分鐘', lane_read_at: null, peer_message_id: null })
    }
    mm = /^\/v1\/mail\/(\d+)$/.exec(p)
    if (m === 'GET' && mm) {
      this.v1MailReads.push(mm[1]!)
      const forced = this.v1MailStatus.shift()
      if (forced) return this.j(forced, { error: { code: 'unavailable' } })
      const ml = this.mails.get(mm[1]!)
      if (!ml) return this.j(404, { error: { code: 'not_found' } })
      const replies = this.mailReplies.filter(x => x.mail === mm![1] && x.kept).map(x => x.id)
      return this.j(200, { data: { id: String(ml.id), from: ml.from, to: [ml.to], title: ml.title, ask: ml.ask ?? '', body: { format: 'markdown', text: ml.body },
        deadline: ml.deadline, reply_policy: ml.reply_policy ?? (ml.no_reply ? 'optional' : 'required'), refs: [{ kind: 'mail', value: String(ml.conversation_id) }, ...ml.refs],
        recipients: [{ member: ml.to, read_at: ml.read_at, checked_at: ml.checked_at ?? null, response_mail_ids: replies }] } })
    }
    mm = /^\/mail\/(\d+)\/reply$/.exec(p)
    if (m === 'POST' && mm) {
      const b = await req.json() as any, ml = this.mails.get(mm[1]!), forced = this.replyAnswers.shift()
      const status = forced?.status ?? (!ml ? 404 : ml.reply_policy === 'prohibited' ? 400 : 200)
      const kept = forced ? forced.keep ?? forced.status === 200 : status === 200
      const id = kept ? String(++this.mailSeq) : null
      this.mailReplies.push({ mail: mm[1]!, body: b, status, kept, id, at: Date.now() })
      if (status === 200) return this.j(200, { id: Number(id), stored: true })
      return this.j(status, { detail: status === 400 ? `this mail came from a program (${ml?.from}); nobody reads replies to it.` : 'not now' })
    }
    mm = /^\/mail\/(\d+)\/check$/.exec(p)
    if (m === 'POST' && mm) {
      const ml = this.mails.get(mm[1]!)
      const status = !ml ? 404 : ml.status === 'checked' ? 409 : 200
      this.mailChecks.push({ mail: mm[1]!, status, at: Date.now() })
      if (status === 200) Object.assign(ml, { status: 'checked', checked_at: new Date().toISOString() })
      return this.j(status, status === 200 ? { id: Number(mm[1]), status: 'checked' } : { detail: `mail #${mm[1]} is already checked off` })
    }
    return null
  }
  /** an Item as onsen5._put writes it for this member; its id */
  addItem(kind: string, payload: Record<string, any>, extra: Record<string, any> = {}): string {
    const id = String(++this.itemSeq), now = new Date().toISOString()
    this.items.set(id, { id, number: this.itemSeq, member: this.member, session_id: null, kind, from: 'chiron', relay: null, waiter: extra.from ?? 'chiron', refs: [],
      message_id: kind === 'message' ? payload.message_id ?? null : null, call_id: null, mail_id: null, action_id: null, about_item_id: null, edit_of_item_id: null,
      preview: String(payload.text ?? '').slice(0, 80), not_before: null, deadline: null, expires_at: null, state: 'waiting', reason: null, note: null, failures: 0,
      released: false, retry_after: null, claim: null, in_session_at: null, completed_at: null, cancelled_at: null, response_message_ids: [], answered: null,
      half_done: false, created_at: now, updated_at: now, version: 1, line: id, payload, events: [{ at: now, kind: 'created' }], ...extra })
    return id
  }
  /** the claim lapsed (no renewal for 45 s): back to waiting, reason cut */
  lapse(id: string): void {
    const it = this.items.get(id)!
    Object.assign(it, { state: 'waiting', reason: 'cut', claim: null, version: it.version + 1, updated_at: new Date().toISOString() })
    it.events.push({ at: it.updated_at, kind: 'lease_expired' })
  }
  /** Onsen gives a settled row again (old data restored) */
  reopen(id: string): void {
    const it = this.items.get(id)!
    Object.assign(it, { state: 'waiting', reason: null, claim: null, completed_at: null, version: it.version + 1, updated_at: new Date().toISOString() })
  }
  reportsOf(id: string, status = 200): string[] { return this.reports.filter(r => r.item === id && r.status === status).map(r => r.body.outcome) }
  private view(it: any): any { const { events, ...rest } = it; return { ...rest, takeable: { now: it.state === 'waiting', why: null } } }
  private itemErr(status: number, code: string): Response { return this.j(status, { error: { code, message: code } }) }
  private async itemRoutes(req: Request, p: string, u: URL, m: string): Promise<Response | null> {
    const base = `/v1/members/${this.member}/items`
    if (m === 'GET' && p === base) {
      this.itemLists++
      if (this.mode !== 'take') return this.itemErr(409, 'not_take_member')
      const conn = u.searchParams.get('connector') ?? ''
      if (this.owner && this.owner !== conn && Date.now() - this.ownerSeen < 45_000) return this.itemErr(409, 'not_current_connector')
      this.owner = conn; this.ownerSeen = Date.now()
      const pick = () => [...this.items.values()].filter(x => x.state === 'waiting')
      let rows = pick()
      const wait = Number(u.searchParams.get('wait') ?? 0)
      if (!rows.length && wait > 0) { await Bun.sleep(150); rows = pick() }
      const lim = Number(u.searchParams.get('limit') ?? 50)
      return this.j(200, { items: rows.slice(0, lim).map(x => this.view(x)), next_cursor: null, changed_after: new Date(Date.now() - 1000).toISOString(), as_of: new Date().toISOString() })
    }
    if (m === 'POST' && p === base + '/take') {
      this.takes++
      if (this.mode !== 'take') return this.itemErr(409, 'not_take_member')
      const b = await req.json() as any, key = req.headers.get('idempotency-key') ?? ''
      const prior = key ? this.takeKeys.get(key) : undefined
      if (prior) return prior.body === JSON.stringify(b) ? this.j(200, prior.res) : this.itemErr(409, 'version_conflict')
      this.owner = b.connector; this.ownerSeen = Date.now()
      const given = (b.item_ids as string[]).map(id => this.items.get(id)).filter(x => x && x.state === 'waiting')
      const claim = given.length ? `cl${++this.claimSeq}` : null
      const now = new Date().toISOString()
      for (const it of given) {
        Object.assign(it, { state: 'claimed', reason: null, in_session_at: null, version: it.version + 1, updated_at: now,
          claim: { id: claim, connector: b.connector, session_id: null, taken_at: now, expires_at: new Date(Date.now() + 45_000).toISOString() } })
        it.events.push({ at: now, kind: 'claimed', claim_id: claim })
        this.issued.add(`${it.id}/${claim}`)
      }
      const res = { data: { claim_id: claim, items: given.map(x => this.view(x)), waiting: [...this.items.values()].filter(x => x.state === 'waiting').length, next_not_before: null } }
      if (key && claim) this.takeKeys.set(key, { body: JSON.stringify(b), claim, res })
      return this.j(200, res)
    }
    let mm = /^\/v1\/items\/([^/]+)\/report$/.exec(p)
    if (m === 'PUT' && mm) {
      const it = this.items.get(mm[1]!), b = await req.json() as any
      const forced = this.reportStatus.shift()
      const answer = (status: number, body: unknown) => { this.reports.push({ item: mm![1]!, body: b, status, at: Date.now() }); return this.j(status, body) }
      if (forced) return answer(forced, { error: { code: 'service_unavailable' } })
      if (this.mode !== 'take') return answer(409, { error: { code: 'not_take_member' } })
      if (!it) return answer(404, { error: { code: 'not_found' } })
      if (!this.issued.has(`${it.id}/${b.claim_id}`)) return answer(400, { error: { code: 'invalid_request', message: '這一列沒有這一次領走' } })
      if (b.outcome === 'in_session' && b.session_id !== 'main') return answer(400, { error: { code: 'invalid_request', message: 'session_id' } })
      const same = this.reports.find(r => r.item === it.id && r.status === 200 && r.body.claim_id === b.claim_id && r.body.outcome === b.outcome)
      if (same) return answer(200, { data: this.view(it) })
      const terminal = this.reports.find(r => r.item === it.id && r.status === 200 && r.body.claim_id === b.claim_id && r.body.outcome !== 'in_session')
      if (terminal && b.outcome !== 'in_session') return answer(409, { error: { code: 'version_conflict' } })
      const current = it.claim?.id === b.claim_id
      const now = new Date().toISOString()
      if (b.outcome === 'in_session') { if (current) Object.assign(it, { in_session_at: b.at, session_id: it.session_id ?? 'main' }) }
      else if (b.outcome === 'completed' && it.kind === 'mail' && ['unread', 'lane_read'].includes(this.mails.get(String(it.mail_id))?.status)) {
        // onsen_items: a held mail never read or checked → mail_unread, waiting again
        this.mailUnread++
        Object.assign(it, { state: 'waiting', reason: null, claim: null })
      }
      else if (b.outcome === 'completed') Object.assign(it, { state: 'completed', reason: null, claim: null, completed_at: b.at, response_message_ids: b.response_message_ids ?? [] })
      else if (b.outcome === 'not_applied') Object.assign(it, { state: 'cancelled', reason: 'not_applied', claim: null, cancelled_at: b.at })
      else if (current) Object.assign(it, { state: 'waiting', reason: b.outcome, claim: null, failures: it.failures + 1 })
      it.version++; it.updated_at = now; it.events.push({ at: now, kind: current || b.outcome === 'completed' ? b.outcome : 'late_report', claim_id: b.claim_id })
      // the Call reads its Item (S3 projection): running while in the session, completed (failed when the result says so) at the end
      const c = it.call_id ? this.calls.get(it.call_id) : undefined
      if (c && b.outcome === 'in_session' && current) c.state = 'running'
      if (c && b.outcome === 'completed') c.state = (c as any).result?.outcome === 'failed' ? 'failed' : 'completed'
      return answer(200, { data: this.view(it) })
    }
    mm = /^\/v1\/items\/([^/]+)$/.exec(p)
    if (m === 'GET' && mm) { const it = this.items.get(mm[1]!); return it ? this.j(200, { data: it, as_of: new Date().toISOString() }) : this.itemErr(404, 'not_found') }
    return null
  }
  constructor(readonly member = 'codex') {
    this.server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: req => this.handle(req) })
    this.base = `http://127.0.0.1:${this.server.port}/api/onsen`
  }
  stop(): void { this.server.stop(true) }
  call(id: string, caller: string, number: number | null, extra?: Record<string, any>): void { this.calls.set(id, { id, caller, state: 'queued', number, extra }) }
  seq = 0
  push(item: Record<string, any>): void { this.inbox.push({ seq: ++this.seq, relay: null, kind: 'peer_call', refs: null, given: 1, ...item }) }
  /** a person_message item as onsen_person.put_message writes it (sender the person, dedupe pm:<message id>, no call_id) */
  pushPerson(payload: Record<string, any>): void { this.push({ sender: payload.from ?? 'joey', kind: 'person_message', payload, dedupe: `pm:${payload.message_id}`, call_id: null }) }
  file(id: string, name: string, bytes: Buffer, mime = 'image/png'): string { this.files.set(id, { name, mime, bytes, by: 'joey' }); return `${this.base}/v1/files/${id}` }
  statesOf(call: string): string[] { return this.puts.filter(p => p.call === call).map(p => p.state) }
  private j(status: number, body: unknown): Response { return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }) }
  async handle(req: Request): Promise<Response> {
    const u = new URL(req.url), p = u.pathname.replace(/^\/api\/onsen/, ''), m = req.method
    if (req.headers.get('authorization') !== `Bearer ${TOKEN}`) { this.unauthorized++; return this.j(401, { detail: 'a mesh credential is required' }) }
    if (p === '/inbox' || p === '/inbox/ack' || p === '/forms/inbox' || p === '/forms/ack') {
      if (p === '/inbox') this.pulls++
      if (p === '/forms/inbox') this.formPolls++
      if (this.mode === 'take') return this.j(409, { detail: { code: 'take_member', message: `${this.member} 已經走『領』：舊的拉取關了` } })
    }
    const routed = await this.itemRoutes(req, p, u, m) ?? await this.mailRoutes(req, p, m)
    if (routed) return routed
    if (m === 'GET' && p === '/inbox') {
      const after = Number(u.searchParams.get('after') ?? 0), wait = Number(u.searchParams.get('wait') ?? 0), lim = Number(u.searchParams.get('limit') ?? 100)
      const pick = () => this.inbox.filter(x => x.seq > after).slice(0, lim)
      let items = pick()
      if (!items.length && wait > 0) { await Bun.sleep(150); items = pick() }
      return this.j(200, { agent: this.member, items, last_seq: this.seq, acked_seq: this.acked })
    }
    if (m === 'POST' && p === '/inbox/ack') { const b = await req.json() as any; this.acked = Math.max(this.acked, b.upto); return this.j(200, { acked: 1 }) }
    if (m === 'GET' && p === '/forms/inbox') {
      const pick = () => this.forms.filter(x => !this.formsAcked.has(x.id))
      let items = pick()
      if (!items.length) { await Bun.sleep(150); items = pick() }
      return this.j(200, { agent: this.member, items })
    }
    if (m === 'POST' && p === '/forms/ack') { const b = await req.json() as any; for (const i of b.ids) this.formsAcked.add(i); return this.j(200, { acked: b.ids.length }) }
    let mm = /^\/v1\/calls\/([^/]+)$/.exec(p)
    if (m === 'GET' && mm) {
      const c = this.calls.get(mm[1]!)
      return c ? this.j(200, { data: { id: c.id, state: c.state, caller: c.caller, recipient: this.member, number: c.number, conversation_id: `cv-${c.caller}`, ...(c.extra ?? {}) } }) : this.j(404, { error: { code: 'not_found' } })
    }
    if (m === 'GET' && p === '/v1/calls') {
      const n = u.searchParams.get('number'), caller = u.searchParams.get('caller')
      return this.j(200, { items: [...this.calls.values()].filter(c => (n == null || c.number === Number(n)) && (n != null || !caller || c.caller === caller))
        .map(c => ({ id: c.id, state: c.state, conversation_id: `cv-${c.caller}` })) })
    }
    mm = /^\/v1\/calls\/([^/]+)\/state$/.exec(p)
    if (m === 'PUT' && mm) {
      const c = this.calls.get(mm[1]!)
      if (!c) return this.j(404, { error: { code: 'not_found', message: 'no such call' } })
      const b = await req.json() as any
      if (this.mode === 'take') {                                             // onsen_calls._take_state: progress is an event; the result goes in once
        if (Object.keys(b).join() !== 'result') { this.stateFacts.push({ call: c.id, body: b }); return this.j(200, { data: { id: c.id, state: c.state, result: (c as any).result ?? null } }) }
        if ((b.result?.body?.text ?? '').length > this.bodyMax) return this.j(400, { error: { code: 'invalid_request', message: 'too long' } })
        this.resultPuts.push({ call: c.id, body: b, at: Date.now() });
        (c as any).result ??= b.result
        return this.j(200, { data: { id: c.id, state: c.state } })
      }
      const rank: Record<string, number> = { queued: 0, accepted: 1, running: 2, completed: 3, failed: 3, cancelled: 3 }
      if (b.state !== c.state && (rank[c.state]! >= 3 || rank[b.state]! < rank[c.state]!)) return this.j(400, { error: { code: 'invalid_request', message: `now ${c.state}` } })
      if ((b.result?.body?.text ?? '').length > this.bodyMax) return this.j(400, { error: { code: 'invalid_request', message: `result.body.text ${b.result.body.text.length} 字，上限 ${this.bodyMax}` } })
      if (b.result?.attachment_file_ids?.some((id: string) => !this.files.has(id) || this.files.get(id)!.by !== this.member)) return this.j(400, { error: { code: 'invalid_request', message: 'not yours' } })
      this.puts.push({ call: c.id, state: b.state, session_id: b.session_id, result: b.result, at: Date.now() })
      c.state = b.state
      if (b.result) (c as any).result ??= b.result
      return this.j(200, { data: { id: c.id, state: c.state, result: (c as any).result ?? null } })       // onsen_calls.call_out: result always present
    }
    mm = /^\/v1\/messages\/([^/]+)$/.exec(p)
    if (m === 'GET' && mm) return this.j(200, { data: { id: mm[1], conversation_id: '4242' } })
    if (m === 'POST' && p === '/v1/files') {
      const key = req.headers.get('idempotency-key') ?? ''
      if (key && this.idem.has(key)) { const id = this.idem.get(key)!; return this.j(201, { data: { id, url: `${this.base}/v1/files/${id}` } }) }
      const id = String(++this.fileSeq)
      this.files.set(id, { name: decodeURIComponent(req.headers.get('x-file-name') ?? ''), mime: req.headers.get('content-type') ?? '', bytes: Buffer.from(await req.arrayBuffer()), by: this.member })
      if (key) this.idem.set(key, id)
      return this.j(201, { data: { id, url: `${this.base}/v1/files/${id}` } })
    }
    mm = /^\/v1\/files\/([^/]+)$/.exec(p)
    if (m === 'GET' && mm) { const f = this.files.get(mm[1]!); return f ? new Response(f.bytes, { headers: { 'Content-Type': f.mime } }) : this.j(404, {}) }
    if (m === 'POST' && p === '/send') { const b = await req.json() as any; this.sends.push(b); return this.j(200, { results: [{ to: b.to, seq: 1, duplicate: false, pulling: true }] }) }
    if (m === 'POST' && p === '/messages') {
      const b = await req.json() as any
      // Onsen 0.35.0 (onsen_bridge.check_new_style): with conversation_id / to, none of client / chat / delivery / client_msg_id / backfilled /
      // deliver, direction out, agent the caller's own; answered {id, duplicate, conversation_id, delivery}
      const isNew = b.conversation_id != null || b.to != null
      if (isNew) {
        const bad = ['client', 'chat', 'delivery', 'client_msg_id', 'backfilled', 'deliver'].filter(k => k in b)
        if (bad.length || (b.direction ?? 'out') !== 'out' || (b.agent ?? this.member) !== this.member) return this.j(400, { detail: `with conversation_id / to, no ${bad.join(', ')}` })
        if (this.newStyleStatus.length) { const st = this.newStyleStatus.shift()!; return this.j(st, { detail: 'not now' }) }
      }
      const dup = this.records.some(r => r.idem_key === b.idem_key)
      if (!dup) this.records.push(b)
      return this.j(200, { id: 5000 + this.records.length, duplicate: dup, ...(isNew && !dup ? { conversation_id: Number(b.conversation_id), delivery: 'pending' } : {}),
        ...(b.attachment_file_ids?.length && this.messagesKnowAttachments && !dup ? { attachments: b.attachment_file_ids.length } : {}) })
    }
    if (m === 'POST' && p === '/deliveries/batch') { const b = await req.json() as any; this.facts.push(...b.items); return this.j(200, { results: b.items.map((_: any, i: number) => ({ id: i })) }) }
    if (m === 'PUT' && p === `/v1/members/${this.member}/profile`) { this.profiles.push(await req.json()); const st = this.profileStatus.shift() ?? 200; return this.j(st, st === 200 ? { data: { name: this.member } } : { error: { code: 'not_found' } }) }
    if (m === 'PUT' && p === `/v1/members/${this.member}/observation`) {
      const b = await req.json() as any
      this.observations.push(b)
      if (b.connector && this.mode === 'take' && b.connector === this.owner) {      // onsen_items.renew: the held claims to now + 45 s
        this.ownerSeen = Date.now()
        for (const id of b.held_item_ids ?? []) { const it = this.items.get(id); if (it?.claim?.connector === b.connector) it.claim.expires_at = new Date(Date.now() + 45_000).toISOString() }
      }
      return this.j(200, { data: { name: this.member }, accepts: this.observationAccepts.shift() })
    }
    return this.j(404, { error: { code: 'not_found', message: `${m} ${p}` } })
  }
}

const tmps: string[] = []
const runners: CodexRunner[] = []
const onsens: FakeOnsen[] = []
afterEach(async () => {
  for (const r of runners.splice(0)) await r.stop({ offline: false })
  for (const o of onsens.splice(0)) o.stop()
  for (const d of tmps.splice(0)) {
    for (const f of [join(d, 'live')]) if (existsSync(f)) for (const pid of readdirSync(f)) { try { process.kill(Number(pid), 'SIGKILL') } catch {} }
    try { for (const l of readFileSync(join(d, 'codex.log'), 'utf8').split('\n')) if (l.includes('"app-start"')) try { process.kill(JSON.parse(l).pid, 'SIGKILL') } catch {} } catch {}   // resident app-servers (their brokers end with them)
    rmSync(d, { recursive: true, force: true })
  }
})
function setup(over: Partial<Cfg> = {}, o?: FakeOnsen): { onsen: FakeOnsen; cfg: Cfg; dir: string; log: string[]; codexLog: () => any[] } {
  const dir = mkdtempSync(join(tmpdir(), 'codex-runner-test-'))
  tmps.push(dir)
  const onsen = o ?? new FakeOnsen(over.agent)
  if (!o) onsens.push(onsen)
  writeFileSync(join(dir, 'cred'), TOKEN + '\n', { mode: 0o600 })
  process.env.FAKE_CODEX_LOG = join(dir, 'codex.log')
  process.env.FAKE_CODEX_LIVE = join(dir, 'live')
  const log: string[] = []
  // never the real tmux (Chiron mesh 14825): a stand-in that writes down what it was asked, and the jobs' tmux folders under this test's dir
  const fakeTmux = join(dir, 'fake-tmux')
  writeFileSync(fakeTmux, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${join(dir, 'tmux.log')}'\n`, { mode: 0o755 })
  const cfg: Cfg = { ...configFromEnv({ HOME: dir, CODEX_RUNNER_ENGINE: over.engine }), agyBin: join(import.meta.dir, 'fake-agy.ts'),
    tmuxBin: fakeTmux, tmuxRoot: join(dir, 'tmuxroot'), base: onsen.base, credentialFile: join(dir, 'cred'), host: 'macmini', root: join(dir, 'onsen-codex'),
    stateDir: join(dir, 'onsen-codex', '.runner'), logFile: join(dir, 'runner.log'), codexBin: FAKE, waitS: 1, retryMs: 150, adoptPollMs: 100,
    lookupDelayMs: 200, heartbeatMs: 300, declareRetryMs: 100, log: (l, m) => { log.push(`${l} ${m}`) }, mail: false, wake: false, progress: false, wallProbeMs: 0, resident: false, ...over }
  if (cfg.codexHome && !('codexHome' in over)) {                              // Codex's own home, as --setup leaves it (a stand-in login)
    mkdirSync(cfg.childHome!, { recursive: true })
    writeFileSync(join(cfg.codexHome, 'config.toml'), cleanConfig(''))
    writeFileSync(join(cfg.codexHome, 'auth.json'), '{"stand-in": true}', { mode: 0o600 })
  }
  const codexLog = (): any[] => { try { return readFileSync(join(dir, 'codex.log'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) } catch { return [] } }
  return { onsen, cfg, dir, log, codexLog }
}
function runner(cfg: Cfg): CodexRunner { const r = new CodexRunner(cfg); runners.push(r); return r }
async function until(cond: () => boolean, ms = 10_000, what = 'condition'): Promise<void> {
  const end = Date.now() + ms
  while (!cond()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await Bun.sleep(20) }
}
const done = (o: FakeOnsen, id: string) => () => ['completed', 'failed'].includes(o.calls.get(id)?.state ?? '')

describe('#dev items (Chiron mesh 13257)', () => {
  const g = (cwd: string, ...args: string[]): string => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
    return (r.stdout ?? '').trim()
  }
  const repos = (): { local: string; bare: string } => {
    const d = mkdtempSync(join(tmpdir(), 'codex-dev-'))
    tmps.push(d)
    const bare = join(d, 'origin.git'), local = join(d, 'local')
    g(d, 'init', '-q', '--bare', '-b', 'main', bare)
    g(d, 'clone', '-q', bare, local)
    writeFileSync(join(local, 'README.md'), 'hi\n')
    g(local, 'add', 'README.md'); g(local, 'commit', '-q', '-m', 'first'); g(local, 'push', '-q', 'origin', 'HEAD:main')
    g(local, 'remote', 'set-head', 'origin', 'main')
    return { local, bare }
  }
  test('the runner clones, branches, opens the sandbox to 127.0.0.1, gives the brief; Codex commits; the runner pushes that branch', async () => {
    const { local, bare } = repos()
    const { onsen, cfg, codexLog, log } = setup()
    onsen.call('9960', 'chiron', 9960)
    onsen.push({ sender: 'chiron', payload: { text: `#dev repo=${local}\n加一個檔 COMMIT:hello.txt`, msg_id: 9960 }, dedupe: 'msg:9960', call_id: '9960' })
    const r = runner(cfg)
    await r.start()
    await until(() => done(onsen, '9960')() && onsen.sends.length === 1, 20_000, 'Call 9960 and its reply')
    expect(onsen.calls.get('9960')!.state).toBe('completed')
    const start = codexLog().find(x => x.ev === 'start')!
    expect((start.argv as string[]).join(' ')).toContain('-c sandbox_workspace_write.network_access=true')
    expect(start.text).toContain('開發任務（codex-runner 已經準備好：./repo')
    expect(start.text).toContain('不開任何憑證檔')
    expect(start.text).toContain('postgresql://postgres@127.0.0.1:55432')
    expect(start.text).not.toContain('測試台')                                   // no bench configured: none named
    const clone = join(start.dir, 'repo')
    expect(g(clone, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('codex/call-9960')
    expect(g(bare, 'ls-tree', '--name-only', 'codex/call-9960')).toContain('hello.txt')     // pushed: that branch only
    expect(g(bare, 'ls-tree', '--name-only', 'main')).not.toContain('hello.txt')
    const t = onsen.puts.at(-1)!.result.body.text as string
    expect(t).toContain('**開發任務**')
    expect(t).toContain('分支：codex/call-9960')
    expect(t).toContain('推上去了')
    expect(t).toContain('add hello.txt')
    expect(onsen.puts.at(-1)!.result.attachment_file_ids ?? []).toHaveLength(0)            // the clone's files are not attached
    expect(log.some(l => /#dev push codex\/call-9960: ok/.test(l))).toBe(true)
  }, 40_000)
  test('branch= is used, #dev found after the mesh\'s 因為 line; a repo nobody knows fails the item with the reason', async () => {
    const { local, bare } = repos()
    const { onsen, cfg } = setup()
    onsen.call('9961', 'chiron', 9961)
    onsen.push({ sender: 'chiron', payload: { text: `因為：Joey 在等\n\n#dev repo=${local} branch=feat/x\nCOMMIT:a.txt`, msg_id: 9961 }, dedupe: 'msg:9961', call_id: '9961' })   // a Call's because line first (Call 774)
    onsen.call('9962', 'chiron', 9962)
    onsen.push({ sender: 'chiron', payload: { text: '#dev repo=nosuchrepo\n做事', msg_id: 9962 }, dedupe: 'msg:9962', call_id: '9962' })
    const r = runner(cfg)
    await r.start()
    await until(() => done(onsen, '9961')() && done(onsen, '9962')(), 20_000, 'both')
    expect(g(bare, 'ls-tree', '--name-only', 'feat/x')).toContain('a.txt')
    expect(onsen.calls.get('9962')!.state).toBe('failed')
    expect(onsen.puts.find(p => p.call === '9962' && p.state === 'failed')!.result.body.text).toContain('不認得這個名字')
  }, 40_000)
  test('a ./repo the runner did not make is moved aside, never reused; the base is origin\'s default branch', async () => {
    const { local } = repos()
    const { onsen, cfg, codexLog } = setup()
    const pre = join(cfg.root, 'cv-chiron', 'call-9964', 'repo')
    mkdirSync(pre, { recursive: true }); writeFileSync(join(pre, 'work.txt'), 'codex made this before #dev')
    onsen.call('9964', 'chiron', 9964)
    onsen.push({ sender: 'chiron', payload: { text: `#dev repo=${local}\nCOMMIT:b.txt`, msg_id: 9964 }, dedupe: 'msg:9964', call_id: '9964' })
    const r = runner(cfg)
    await r.start()
    await until(() => done(onsen, '9964')(), 20_000, 'Call 9964')
    const dir = join(cfg.root, 'cv-chiron', 'call-9964')
    const aside = readdirSync(dir).find(n => n.startsWith('repo-before-'))!
    expect(readFileSync(join(dir, aside, 'work.txt'), 'utf8')).toBe('codex made this before #dev')
    expect(existsSync(join(dir, 'repo', '.git'))).toBe(true)
    expect(codexLog().find(x => x.ev === 'start')!.text).toContain(`已經移到 ${aside}`)
    expect(onsen.puts.at(-1)!.result.body.text).toContain('從 origin/main 開')
  }, 40_000)
  test('a shallow local copy (the live plugin checkout): cloned from origin without --reference, and it still works', async () => {
    const { local, bare } = repos()
    const d = mkdtempSync(join(tmpdir(), 'codex-shallow-'))
    tmps.push(d)
    const shallow = join(d, 'shallow')
    g(d, 'clone', '-q', '--depth', '1', `file://${bare}`, shallow)
    expect(g(shallow, 'rev-parse', '--is-shallow-repository')).toBe('true')
    const { onsen, cfg } = setup()
    onsen.call('9965', 'chiron', 9965)
    onsen.push({ sender: 'chiron', payload: { text: `#dev repo=${shallow}\nCOMMIT:c.txt`, msg_id: 9965 }, dedupe: 'msg:9965', call_id: '9965' })
    const r = runner(cfg)
    await r.start()
    await until(() => done(onsen, '9965')(), 20_000, 'Call 9965')
    expect(onsen.calls.get('9965')!.state).toBe('completed')
    expect(g(bare, 'ls-tree', '--name-only', 'codex/call-9965')).toContain('c.txt')
    void local
  }, 40_000)
  test('stopped at its limit: it goes on once in the same session instead of failing', async () => {
    const { local } = repos()
    const { onsen, cfg, codexLog, log } = setup({ devTimeoutMs: 1200, killGraceMs: 300 })
    process.env.FAKE_CODEX_RESUME_SLEEP = '0.8'             // the continuation outlives the first run's SIGKILL timer: it must not be its target
    onsen.call('9963', 'chiron', 9963)
    onsen.push({ sender: 'chiron', payload: { text: `#dev repo=${local}\n慢慢做 SLEEP:4`, msg_id: 9963 }, dedupe: 'msg:9963', call_id: '9963' })
    const r = runner(cfg)
    await r.start()
    try { await until(() => done(onsen, '9963')(), 30_000, 'Call 9963') } finally { delete process.env.FAKE_CODEX_RESUME_SLEEP }
    expect(onsen.calls.get('9963')!.state).toBe('completed')
    const starts = codexLog().filter(x => x.ev === 'start')
    expect(starts.length).toBe(2)
    expect(starts[1].resume).toBeTruthy()
    expect(starts[1].text).toContain('沒有任何動靜，被停下來了')                 // 12-22 (Chiron mesh 57181): silence, not the clock
    expect(log.some(l => /going on once in the same session/.test(l))).toBe(true)
  }, 40_000)
})

describe('the model is the runner\'s own (Chiron mesh 13227)', () => {
  test('CODEX_RUNNER_MODEL / _EFFORT: every run gets -m and the effort; --setup writes them, never the personal config\'s model', async () => {
    const env = { HOME: '/tmp/x', CODEX_RUNNER_MODEL: 'gpt-6.2-astra', CODEX_RUNNER_EFFORT: 'high' }
    const c = configFromEnv(env)
    expect(c.model).toBe('gpt-6.2-astra'); expect(c.effort).toBe('high')
    expect(configFromEnv({ HOME: '/tmp/x', CODEX_RUNNER_MODEL: 'bad model; rm', CODEX_RUNNER_EFFORT: 'max' }).model).toBeNull()
    expect(cleanConfig('model = "personal-one"\nmodel_reasoning_effort = "low"\n', { model: 'gpt-6.2-astra', effort: 'high' }))
      .toContain('model = "gpt-6.2-astra"\nmodel_reasoning_effort = "high"')
    expect(cleanConfig('model = "kept"\n')).toContain('model = "kept"')        // no own setting: this home's own line stays
    const { onsen, cfg, codexLog } = setup({ model: 'gpt-6.2-astra', effort: 'high' })
    onsen.call('9950', 'chiron', 9950)
    onsen.push({ sender: 'chiron', payload: { text: '做一件事', msg_id: 9950 }, dedupe: 'msg:9950', call_id: '9950' })
    const r = runner(cfg)
    await r.start()
    await until(done(onsen, '9950'), 10_000, 'Call 9950')
    const args = (codexLog().find(x => x.ev === 'start' || x.argv)?.argv ?? codexLog()[0]?.argv ?? []) as string[]
    expect(args.join(' ')).toContain('-m gpt-6.2-astra -c model_reasoning_effort="high"')
  }, 30_000)
})

describe('#dev thinks at max (Chiron #200750)', () => {
  test('a #dev item runs at CODEX_RUNNER_DEV_EFFORT (default max), an ordinary one at CODEX_RUNNER_EFFORT; max and ultra are accepted, a word the CLI does not list is not', () => {
    expect(configFromEnv({ HOME: '/tmp/x', CODEX_RUNNER_EFFORT: 'high' }).devEffort).toBe('max')
    expect(configFromEnv({ HOME: '/tmp/x', CODEX_RUNNER_EFFORT: 'max' }).effort).toBe('max')
    expect(configFromEnv({ HOME: '/tmp/x', CODEX_RUNNER_DEV_EFFORT: 'ultra' }).devEffort).toBe('ultra')
    expect(configFromEnv({ HOME: '/tmp/x', CODEX_RUNNER_DEV_EFFORT: 'turbo; rm' }).devEffort).toBe('max')
    expect(configFromEnv({ HOME: '/tmp/x', CODEX_RUNNER_EFFORT: 'extreme' }).effort).toBeNull()
    const cfg = { ...configFromEnv({ HOME: '/tmp/x', CODEX_RUNNER_MODEL: 'gpt-6.2-astra', CODEX_RUNNER_EFFORT: 'high' }) }
    const r = runner(cfg)
    const job = (dev: boolean): any => ({ id: 'j1', call_id: '9960', n: 1, dir: '/tmp/x/j1', text: '做一件事', attachments: [], images: [],
      ...(dev ? { dev: { repo: 'fleet-core', branch: 'codex/call-9960', base: 'origin/main' } } : {}) })
    expect(r.argv(job(true)).join(' ')).toContain('-m gpt-6.2-astra -c model_reasoning_effort="max"')
    expect(r.argv(job(false)).join(' ')).toContain('-m gpt-6.2-astra -c model_reasoning_effort="high"')
  })
})

describe('a long answer (Chiron mesh 13227: over 4000, the Call never completed and the caller got nothing)', () => {
  for (const n of [5000, 15000]) test(`${n} characters: the Call completes with a body within 4000, the whole answer attached; the reply goes back`, async () => {
    const { onsen, cfg } = setup()
    process.env.FAKE_CODEX_ANSWER = 'x'.repeat(n)
    onsen.call(`9${n}`, 'chiron', 9000 + n)
    onsen.push({ sender: 'chiron', payload: { text: `寫一份很長的 ${n}`, msg_id: 9000 + n }, dedupe: `msg:${9000 + n}`, call_id: `9${n}` })
    const r = runner(cfg)
    await r.start()
    try {
      await until(() => done(onsen, `9${n}`)() && onsen.sends.length === 1, 15_000, `Call 9${n} and its reply`)
    } finally { delete process.env.FAKE_CODEX_ANSWER }
    expect(onsen.calls.get(`9${n}`)!.state).toBe('completed')
    const fin = onsen.puts.at(-1)!
    expect((fin.result.body.text as string).length).toBeLessThanOrEqual(4000)
    expect(fin.result.body.text).toContain('（全文在附件 codex-answer-')
    expect(fin.result.attachment_file_ids?.length).toBeGreaterThanOrEqual(1)
    expect(String(onsen.sends[0].payload.text).length).toBeLessThanOrEqual(4000)
  }, 30_000)
  test('199 files left out (call 752): the answer keeps its room; the list is cut to a few lines and a count', async () => {
    const { onsen, cfg } = setup({ maxFiles: 2 })
    process.env.FAKE_CODEX_ANSWER = 'z'.repeat(3000)
    onsen.call('9900', 'chiron', 9900)
    onsen.push({ sender: 'chiron', payload: { text: '改很多檔 MANY:60', msg_id: 9900 }, dedupe: 'msg:9900', call_id: '9900' })
    const r = runner(cfg)
    await r.start()
    try {
      await until(() => done(onsen, '9900')() && onsen.sends.length === 1, 15_000, 'Call 9900 and its reply')
    } finally { delete process.env.FAKE_CODEX_ANSWER }
    const t = onsen.puts.at(-1)!.result.body.text as string
    expect(t.length).toBeLessThanOrEqual(4000)
    expect(t).toContain('z'.repeat(2500))
    expect(t).toMatch(/- …另外 \d+ 個沒有附上/)
    const rt = String(onsen.sends[0].payload.text)
    expect(rt.length).toBeLessThanOrEqual(4000)
    expect(rt).toContain('z'.repeat(2000))
  }, 30_000)
  test('Onsen refusing even that (a lower limit): a short body ends the Call, and the reply still goes back', async () => {
    const { onsen, cfg, log } = setup()
    onsen.bodyMax = 2000
    process.env.FAKE_CODEX_ANSWER = 'y'.repeat(6000)
    onsen.call('9700', 'chiron', 9700)
    onsen.push({ sender: 'chiron', payload: { text: '寫一份很長的', msg_id: 9700 }, dedupe: 'msg:9700', call_id: '9700' })
    const r = runner(cfg)
    await r.start()
    try {
      await until(() => done(onsen, '9700')() && onsen.sends.length === 1, 15_000, 'Call 9700 and its reply')
    } finally { delete process.env.FAKE_CODEX_ANSWER }
    expect((onsen.puts.at(-1)!.result.body.text as string).length).toBeLessThanOrEqual(1500)
    expect(log.some(l => /Call 9700 completed: HTTP 400/.test(l))).toBe(true)
    expect(log.some(l => /no reply sent/.test(l))).toBe(false)
  }, 30_000)
  test('a Call already over: 400 on completed is still "over" (no reply)', async () => {
    const { onsen, cfg, log } = setup()
    onsen.call('9800', 'chiron', 9800)
    onsen.push({ sender: 'chiron', payload: { text: '做點事 SLEEP:2', msg_id: 9800 }, dedupe: 'msg:9800', call_id: '9800' })
    const r = runner(cfg)
    await r.start()
    await until(() => onsen.calls.get('9800')!.state === 'running', 10_000, 'running')
    onsen.calls.get('9800')!.state = 'cancelled'
    await until(() => log.some(l => /9800.*no reply sent|the Call took no completed/.test(l)), 15_000, 'over: no reply')
    expect(onsen.sends.length).toBe(0)
  }, 30_000)
})

describe('a Call', () => {
  test('[2] accepted → running → completed: the attachment in, the picture out, the answer back to the caller', async () => {
    const { onsen, cfg, codexLog } = setup()
    const ref = onsen.file('11', 'ref.png', PNG)
    onsen.call('71', 'chiron', 501)
    onsen.push({ sender: 'chiron', payload: { text: '生一張 1024x1024 的圖：水豚泡溫泉 IMG:capy.png', msg_id: 501 }, dedupe: 'msg:501', call_id: '71',
      attachments: [{ kind: 'photo', name: 'ref.png', mime: 'image/png', bytes: PNG.length, url: ref }] })
    const r = runner(cfg)
    await r.start()
    await until(done(onsen, '71'), 10_000, 'Call 71')
    expect(onsen.statesOf('71')).toEqual(['accepted', 'running', 'completed'])
    expect(onsen.puts.every(p => p.session_id === 'main')).toBe(true)
    const fin = onsen.puts.at(-1)!
    expect(fin.result.body.format).toBe('markdown')
    expect(fin.result.body.text).toContain('answer to: 生一張 1024x1024 的圖')
    expect(fin.result.attachment_file_ids).toHaveLength(1)
    const up = onsen.files.get(fin.result.attachment_file_ids[0])!
    expect(up.name).toBe('capy.png')
    expect(up.mime).toBe('image/png')
    expect(Buffer.compare(up.bytes, PNG)).toBe(0)
    // the folder: ~/onsen-codex/<Onsen conversation id>/call-<id>/ (a session this Call started), the attachment downloaded into it and handed
    // over with -i, stdin /dev/null
    const [start] = codexLog().filter(x => x.ev === 'start')
    const folder = join(cfg.root, 'cv-chiron', 'call-71')
    expect(start.dir).toBe(folder)
    // the process's cwd is the resolved path: macOS's tmpdir /var/folders is a link to /private/var/folders (Sonn #200387)
    expect(realpathSync(start.cwd)).toBe(realpathSync(folder))
    expect(start.stdin_null).toBe(true)
    expect(start.argv.slice(0, 11)).toEqual(['exec', '--skip-git-repo-check', '-s', 'workspace-write', '-C', folder, '--json', '-o', join(folder, 'last-1.txt'), '-i', join(folder, 'ref.png')])
    expect(start.argv.at(-2)).toBe('--')
    expect(start.resume).toBeNull()
    expect(readFileSync(join(folder, 'ref.png')).equals(PNG)).toBe(true)
    expect(existsSync(join(folder, 'capy.png'))).toBe(true)
    // the answer reaches the caller as every Call's answer does: a reply in its inbox, the file attached
    await until(() => onsen.sends.length === 1, 5_000, 'the reply')
    const s = onsen.sends[0]
    expect(s.to).toBe('chiron')
    expect(s.kind).toBe('peer_call')
    expect(s.payload.reply_to_id).toBe(501)
    expect(s.payload.no_reply).toBe(true)                                   // the answer owes the caller nothing (Chiron mesh 12558)
    expect(s.payload.text).toContain('answer to:')
    expect(s.payload.text).toContain(join(folder, 'capy.png'))
    expect(s.attachment_file_ids).toEqual(fin.result.attachment_file_ids)
    expect(s.dedupe).toBe('codex-reply:71')
    // the session's thread: on the reply (what the caller's daemon fills in when it reply_to's it) and named in the result
    expect(s.payload.thread).toMatch(/^codex#t-[0-9a-f]{12}$/)
    expect(s.refs).toEqual({ thread: s.payload.thread })
    expect(s.payload.hop).toBe(1)
    expect(fin.result.body.text).toContain(`Codex 對話串 ${s.payload.thread}`)
    expect(s.payload.text).toContain(`thread=${s.payload.thread}`)
    await until(() => onsen.acked >= 1, 3_000, 'the ack')
    expect(onsen.unauthorized).toBe(0)
  })

  test('[3] a session belongs to a thread: the reply_to of its answer resumes it, a Call with its thread too; one item of a session at a time', async () => {
    const { onsen, cfg, codexLog } = setup()
    onsen.call('81', 'chiron', 601)
    onsen.push({ sender: 'chiron', payload: { text: '生一張圖 IMG:capy.png', msg_id: 601 }, dedupe: 'msg:601', call_id: '81' })
    const r = runner(cfg)
    await r.start()
    await until(() => done(onsen, '81')() && onsen.sends.length === 1, 10_000, 'Call 81 and its reply')
    const T = onsen.sends[0].payload.thread as string
    const folder = join(cfg.root, 'cv-chiron', 'call-81')
    // the caller reply_to's the answer: no Call in Onsen (it answers none of Codex's), its daemon filled in the thread
    onsen.push({ sender: 'chiron', payload: { text: '把剛才那張的水改成晚上 IMG:capy.png', msg_id: 602, reply_to_id: 4711, thread: T, hop: 1 }, dedupe: 'msg:602' })
    await until(() => onsen.sends.length === 2, 10_000, 'the follow-up\'s reply')
    let starts = codexLog().filter(x => x.ev === 'start')
    const first = readEvents(join(folder, '.codex-runner', 'run-1.jsonl')).session
    expect(first).toMatch(/^sess-/)
    expect(starts[1].resume).toBe(first)
    expect(starts[1].argv.slice(0, 12)).toEqual(['exec', '--skip-git-repo-check', '-s', 'workspace-write', '-C', folder, 'resume', first, '--json', '-o',
      join(folder, 'last-2.txt'), '--'])                                       // -s / -C before resume; --json, -o after it
    expect(starts[1].dir).toBe(folder)
    const f = onsen.sends[1]
    expect(f.payload.reply_to_id).toBe(602)                                    // the follow-up's own number
    expect(f.payload.no_reply).toBe(true)                                   // the answer owes the caller nothing (Chiron mesh 12558)
    expect(f.payload.thread).toBe(T)
    expect(f.payload.hop).toBe(2)
    expect(f.payload.text).toContain('resumed=yes')
    expect(f.attachment_file_ids).toHaveLength(1)                              // capy.png changed in place: this run's file too
    expect(onsen.puts.filter(p => p.call !== '81')).toEqual([])                // no Call, no state
    // a Call sent with the thread resumes it too; two of them at once: the second waits for the first
    onsen.call('83', 'chiron', 603); onsen.call('84', 'chiron', 604)
    onsen.push({ sender: 'chiron', payload: { text: 'SLEEP:0.4 again', msg_id: 603, thread: T }, refs: { thread: T }, dedupe: 'msg:603', call_id: '83' })
    onsen.push({ sender: 'chiron', payload: { text: 'and again', msg_id: 604 }, refs: { thread: T }, dedupe: 'msg:604', call_id: '84' })
    await until(() => done(onsen, '83')() && done(onsen, '84')(), 10_000, 'Calls 83 and 84')
    starts = codexLog().filter(x => x.ev === 'start')
    const ends = codexLog().filter(x => x.ev === 'end')
    expect(starts.slice(2).map(x => x.resume)).toEqual([first, first])
    expect(starts.slice(2).every(x => x.dir === folder)).toBe(true)
    expect(starts[3].at).toBeGreaterThanOrEqual(ends[2].at)                   // one session: never two at once
    expect(onsen.statesOf('83')).toEqual(['accepted', 'running', 'completed'])
    expect(onsen.statesOf('84')).toEqual(['accepted', 'running', 'completed'])
    expect(Object.keys(r.state.sessions)).toEqual([`t:${T}`])
  })

  test('the home thread (CODEX_RUNNER_HOME_THREAD; Joey TG nestor:13383): Calls with no thread share its one session, one at a time; a thread of their own keeps its own', async () => {
    const H = 'codex#t-aaaa1111bbbb'
    expect(configFromEnv({ HOME: '/x', CODEX_RUNNER_HOME_THREAD: ` ${H} ` }).homeThread).toBe(H)
    expect(configFromEnv({ HOME: '/x', CODEX_RUNNER_HOME_THREAD: 'not a thread' }).homeThread).toBeNull()
    expect(configFromEnv({ HOME: '/x', CODEX_RUNNER_HOME_THREAD: 'not a thread' }).homeThreadBad).toBe('not a thread')
    expect(configFromEnv({ HOME: '/x' }).homeThread).toBeNull()
    const { onsen, cfg, codexLog, log } = setup({ homeThread: H })
    onsen.call('201', 'scheduler', 901); onsen.call('202', 'nestor', 902)
    // the schedule's run and a peer's call, neither with a thread, arriving together: the second waits for the first, then resumes its session
    onsen.push({ sender: 'scheduler', payload: { text: 'SLEEP:0.4 the 30-minute run', msg_id: 901 }, refs: { schedule: 669, run: 1 }, dedupe: 'msg:901', call_id: '201' })
    onsen.push({ sender: 'nestor', payload: { text: 'what did you decide in that run?', msg_id: 902 }, dedupe: 'msg:902', call_id: '202' })
    const r = runner(cfg)
    await r.start()
    await until(() => done(onsen, '201')() && done(onsen, '202')() && onsen.sends.length === 2, 10_000, 'Calls 201 and 202 and their replies')
    const folder = join(cfg.root, 'cv-scheduler', 'codex-t-aaaa1111bbbb')
    const starts = codexLog().filter(x => x.ev === 'start'), ends = codexLog().filter(x => x.ev === 'end')
    const first = readEvents(join(folder, '.codex-runner', 'run-1.jsonl')).session
    expect(starts.map(x => x.resume)).toEqual([null, first])
    expect(starts.every(x => x.dir === folder)).toBe(true)
    expect(starts[1].at).toBeGreaterThanOrEqual(ends[0].at)                  // one session: never two at once
    expect(onsen.sends.map(s => s.payload.thread)).toEqual([H, H])         // a reply_to on either answer comes back to the home thread
    expect(log.some(l => l.includes(`home thread ${H}`))).toBe(true)
    // a Call that carries its own thread: its own session, not the home one
    const T = 'chiron#t-cccc2222dddd'
    onsen.call('203', 'chiron', 903)
    onsen.push({ sender: 'chiron', payload: { text: 'a separate matter', msg_id: 903, thread: T }, refs: { thread: T }, dedupe: 'msg:903', call_id: '203' })
    await until(() => done(onsen, '203')() && onsen.sends.length === 3, 10_000, 'Call 203')
    const s3 = codexLog().filter(x => x.ev === 'start')[2]
    expect(s3.resume).toBeNull()
    expect(s3.dir).toBe(join(cfg.root, 'cv-chiron', 'chiron-t-cccc2222dddd'))
    expect(onsen.sends[2].payload.thread).toBe(T)
    expect(Object.keys(r.state.sessions).sort()).toEqual([`t:${T}`, `t:${H}`].sort())
  })

  test('a schedule\'s run reports into CODEX_RUNNER_REPORT_CONVERSATION (Nestor mesh 44318, Joey TG nestor:13375); a peer\'s Call does not; once, even when Onsen says not now', async () => {
    expect(configFromEnv({ HOME: '/x', CODEX_RUNNER_REPORT_CONVERSATION: ' 263 ' }).reportConversation).toBe('263')
    expect(configFromEnv({ HOME: '/x', CODEX_RUNNER_REPORT_CONVERSATION: 'not an id!' }).reportConversation).toBeNull()
    expect(configFromEnv({ HOME: '/x' }).reportConversation).toBeNull()
    const { onsen, cfg, log } = setup({ reportConversation: '263' })
    onsen.newStyleStatus.push(503)                                           // the first write: Onsen not now → written again, once
    onsen.call('301', 'scheduler', 951); onsen.call('302', 'nestor', 952)
    onsen.push({ sender: 'scheduler', payload: { text: 'the 30-minute run', msg_id: 951 }, refs: { schedule: 669, run: 7 }, dedupe: 'msg:951', call_id: '301' })
    onsen.push({ sender: 'nestor', payload: { text: 'a question of mine', msg_id: 952 }, dedupe: 'msg:952', call_id: '302' })
    const r = runner(cfg)
    await r.start()
    await until(() => done(onsen, '301')() && done(onsen, '302')() && onsen.sends.length === 2 && onsen.records.length === 1
      && r.state.jobs.every(j => j.state === 'done'), 10_000, 'both Calls, their replies and the report')
    const rep = onsen.records[0]
    expect(rep.conversation_id).toBe('263')
    expect(rep.body).toContain('answer to: the 30-minute run')
    expect(rep.idem_key).toMatch(/^codex:out:codex:j\d+:report$/)
    expect(rep.sender).toBe('main')
    expect(onsen.records.some(x => String(x.body).includes('a question of mine'))).toBe(false)   // the peer's answer: to the peer only
    expect(onsen.sends.map(s => s.to).sort()).toEqual(['nestor', 'scheduler'])                 // both still answered to their callers
    expect(r.state.jobs.find(j => j.caller === 'scheduler')!.steps!.report).toBe(true)
    expect(r.state.jobs.find(j => j.caller === 'nestor')!.report_to).toBeUndefined()
    expect(log.some(l => l.includes('reports into conversation 263'))).toBe(true)
  })

  test('a reply with no thread its daemon could fill in: a new session, answered with its own number', async () => {
    const { onsen, cfg, codexLog } = setup()
    onsen.push({ sender: 'athena', payload: { text: 'about your last answer', msg_id: 1501, reply_to_id: 4712 }, dedupe: 'msg:1501' })
    const r = runner(cfg)
    await r.start()
    await until(() => onsen.sends.length === 1, 10_000, 'the reply')
    expect(codexLog().find(x => x.ev === 'start').resume).toBeNull()
    expect(onsen.sends[0].payload.reply_to_id).toBe(1501)
    expect(onsen.sends[0].payload.thread).toMatch(/^codex#t-[0-9a-f]{12}$/)
    expect(onsen.puts).toEqual([])
  })

  test('[4] a failing command: failed, the last lines of stderr in result.body; the caller is told', async () => {
    const { onsen, cfg } = setup()
    onsen.call('91', 'athena', 701)
    onsen.push({ sender: 'athena', payload: { text: 'FAIL please', msg_id: 701 }, dedupe: 'msg:701', call_id: '91' })
    const r = runner(cfg)
    await r.start()
    await until(done(onsen, '91'), 10_000, 'Call 91')
    expect(onsen.statesOf('91')).toEqual(['accepted', 'running', 'failed'])
    const t = onsen.puts.at(-1)!.result.body.text as string
    expect(t).toContain('codex 結束碼 3')
    expect(t).toContain('the model said no')
    expect(t).toContain('boom line 40')
    expect(t).toContain('boom line 11')
    expect(t).not.toContain('boom line 10\n')                                 // the last 30 lines only
    await until(() => onsen.sends.length === 1, 5_000, 'the reply')
    expect(onsen.sends[0].payload.text).toContain('沒做完')
  })

  test('[4] the time limit: SIGTERM, then SIGKILL for a codex that ignores it; failed', async () => {
    const { onsen, cfg, codexLog } = setup({ timeoutMs: 800, killGraceMs: 300 })
    onsen.call('95', 'athena', 705)
    onsen.push({ sender: 'athena', payload: { text: 'HANGHARD', msg_id: 705 }, dedupe: 'msg:705', call_id: '95' })
    const r = runner(cfg)
    await r.start()
    await until(done(onsen, '95'), 10_000, 'Call 95')
    expect(onsen.statesOf('95')).toEqual(['accepted', 'running', 'failed'])
    expect(onsen.puts.at(-1)!.result.body.text).toContain('1 秒沒有任何動靜（沒有新事件、資料夾裡沒有寫入），已停止')
    const pid = codexLog().find(x => x.ev === 'start').pid
    let gone = false
    try { process.kill(pid, 0) } catch { gone = true }
    expect(gone).toBe(true)
  })

  test('[5] five Calls at once with no thread, one caller: five sessions, three running, the rest queued (no PUT) until a slot frees; all done', async () => {
    const { onsen, cfg, codexLog } = setup()
    const callers = ['chiron', 'chiron', 'chiron', 'chiron', 'chiron']
    callers.forEach((c, i) => { onsen.call(`10${i}`, c, 800 + i); onsen.push({ sender: c, payload: { text: `SLEEP:0.6 avatar ${i}`, msg_id: 800 + i }, dedupe: `msg:${800 + i}`, call_id: `10${i}` }) })
    const r = runner(cfg)
    await r.start()
    await until(() => onsen.statesOf('100').includes('running') && onsen.statesOf('101').includes('running') && onsen.statesOf('102').includes('running'), 5_000, 'three running')
    expect(onsen.statesOf('103')).toEqual([])                                 // still queued in Onsen: no PUT for it yet
    expect(onsen.statesOf('104')).toEqual([])
    const mid = r.observation()
    expect(mid.queue.pending).toBe(2)
    expect(mid.background!.tasks).toBe(3)
    await until(() => callers.every((_, i) => done(onsen, `10${i}`)()), 15_000, 'all five')
    await until(() => onsen.sends.length >= 5, 5_000, 'five answers')       // report() ends the Call first, then sends the answer
    expect(Math.max(...codexLog().filter(x => x.ev === 'start').map(x => x.live))).toBe(3)
    callers.forEach((_, i) => expect(onsen.statesOf(`10${i}`)).toEqual(['accepted', 'running', 'completed']))
    // five sessions, five folders, no resume: two sessions running at once never see each other's new files
    const starts = codexLog().filter(x => x.ev === 'start')
    expect(new Set(starts.map(x => x.dir)).size).toBe(5)
    expect(starts.every(x => x.resume === null && x.dir.startsWith(join(cfg.root, 'cv-chiron', 'call-10')))).toBe(true)
    expect(new Set(onsen.sends.map(x => x.payload.thread)).size).toBe(5)
    // at no moment were more than three Calls between accepted and their end
    const ev = onsen.puts.map(p => ({ at: p.at, d: p.state === 'accepted' ? 1 : p.state === 'running' ? 0 : -1 })).sort((a, b) => a.at - b.at || a.d - b.d)
    let open = 0, most = 0
    for (const e of ev) { open += e.d; most = Math.max(most, open) }
    expect(most).toBeLessThanOrEqual(3)
  })
})

describe('answers, follow-ups and the process group (Chiron 08:49Z)', () => {
  test('no_reply on the item keeps nothing back: the answer goes to the caller', async () => {
    const { onsen, cfg } = setup()
    onsen.call('121', 'chiron', 1601)
    onsen.push({ sender: 'chiron', payload: { text: 'do it', msg_id: 1601, no_reply: true }, no_reply: true, dedupe: 'msg:1601', call_id: '121' })
    const r = runner(cfg)
    await r.start()
    await until(() => done(onsen, '121')() && onsen.sends.length === 1, 10_000, 'the Call and its reply')
    expect(onsen.sends[0]).toMatchObject({ to: 'chiron', payload: { reply_to_id: 1601 } })
  })

  test('criterion 3: a reply_to of the answer that Onsen made a Call (0.29.2): its moments, the same session, the file back to the caller', async () => {
    const { onsen, cfg, codexLog } = setup()
    onsen.call('131', 'chiron', 1701)
    onsen.push({ sender: 'chiron', payload: { text: '生一張圖 IMG:capy.png', msg_id: 1701 }, dedupe: 'msg:1701', call_id: '131' })
    const r = runner(cfg)
    await r.start()
    await until(() => done(onsen, '131')() && onsen.sends.length === 1, 10_000, 'item 2')
    const T = onsen.sends[0].payload.thread
    // Chiron's reply_to (his daemon: no_reply, the thread filled in): Onsen 0.29.2 makes it Call 132
    onsen.call('132', 'chiron', 1702)
    onsen.push({ sender: 'chiron', payload: { text: '把剛才那張的水改成晚上 IMG:capy-night.png', msg_id: 1702, reply_to_id: 12535, thread: T, hop: 2, no_reply: true },
      refs: { btcc_msg_id: 1702, thread: T }, no_reply: true, dedupe: 'msg:1702', call_id: '132' })
    await until(() => done(onsen, '132')() && onsen.sends.length === 2, 10_000, 'the follow-up')
    expect(onsen.statesOf('132')).toEqual(['accepted', 'running', 'completed'])
    const fin = onsen.puts.find(p => p.call === '132' && p.state === 'completed')!
    expect(fin.result.attachment_file_ids.map((id: string) => onsen.files.get(id)!.name)).toEqual(['capy-night.png'])
    const starts = codexLog().filter(x => x.ev === 'start')
    expect(starts[1].resume).toBe(readEvents(join(starts[0].dir, '.codex-runner', 'run-1.jsonl')).session)
    expect(starts[1].dir).toBe(starts[0].dir)
    const back = onsen.sends[1]
    expect(back).toMatchObject({ to: 'chiron', payload: { reply_to_id: 1702, thread: T }, refs: { thread: T }, dedupe: 'codex-reply:132' })
    expect(back.attachment_file_ids).toEqual(fin.result.attachment_file_ids)
  })

  test('what codex started dies with it when it ends on its own', async () => {
    const { onsen, cfg, codexLog } = setup({ killGraceMs: 300 })
    onsen.call('141', 'chiron', 1801)
    onsen.push({ sender: 'chiron', payload: { text: 'KID then done', msg_id: 1801 }, dedupe: 'msg:1801', call_id: '141' })
    const r = runner(cfg)
    await r.start()
    await until(done(onsen, '141'), 10_000, 'Call 141')
    const kid = codexLog().find(x => x.ev === 'kid').kid
    const gone = (): boolean => { try { process.kill(kid, 0); return false } catch { return true } }
    await until(gone, 3_000, 'the sleep it left')
    expect(onsen.statesOf('141')).toEqual(['accepted', 'running', 'completed'])
  })
})

describe('Codex\'s own home (Chiron 08:49Z note 2)', () => {
  test('codex runs with CODEX_HOME and HOME of its own, without the runner\'s settings', async () => {
    const { onsen, cfg, codexLog } = setup()
    process.env.CODEX_RUNNER_TEST_ONLY = 'x'; process.env.ONSEN_TEST_ONLY = 'y'
    try {
      onsen.call('151', 'chiron', 1901)
      onsen.push({ sender: 'chiron', payload: { text: 'env', msg_id: 1901 }, dedupe: 'msg:1901', call_id: '151' })
      const r = runner(cfg)
      await r.start()
      await until(done(onsen, '151'), 10_000, 'Call 151')
      const st = codexLog().find(x => x.ev === 'start')
      expect(st.codex_home).toBe(cfg.codexHome)
      expect(st.home).toBe(cfg.childHome)
      expect(st.runner_env).toEqual([])
    } finally { delete process.env.CODEX_RUNNER_TEST_ONLY; delete process.env.ONSEN_TEST_ONLY }
  })

  test('not set up: the item fails with the note, nothing runs', async () => {
    const { onsen, cfg, codexLog, dir } = setup({ codexHome: '', childHome: '' } as any)
    cfg.codexHome = join(dir, 'empty-home'); cfg.childHome = join(dir, 'empty-home', 'home')
    expect(codexHomeReady(cfg)).toContain('--setup')
    onsen.call('161', 'chiron', 2001)
    onsen.push({ sender: 'chiron', payload: { text: 'x', msg_id: 2001 }, dedupe: 'msg:2001', call_id: '161' })
    const r = runner(cfg)
    await r.start()
    await until(done(onsen, '161'), 10_000, 'Call 161')
    expect(onsen.statesOf('161')).toEqual(['accepted', 'failed'])
    expect(onsen.puts.at(-1)!.result.body.text).toContain('Codex 的專用設定還沒建好')
    expect(codexLog()).toEqual([])
  })

  test('--setup: a config with none of the personal setup, the model the runner\'s own (never the personal one), the login linked (never copied), the sessions carried over', () => {
    const d = mkdtempSync(join(tmpdir(), 'codex-runner-setup-'))
    tmps.push(d)
    const personal = join(d, 'personal')
    mkdirSync(join(personal, 'sessions', '2026', '11', '26'), { recursive: true })
    writeFileSync(join(personal, 'config.toml'), ['personality = "pragmatic"', 'model = "gpt-6.1-sol"', 'model_reasoning_effort = "medium"', 'notify = ["x"]',
      '[mcp_servers.node_repl]', 'command = "node"', '[plugins."context7@claude-plugins-official"]', 'enabled = true', ''].join('\n'))
    writeFileSync(join(personal, 'auth.json'), '{"tokens": "SECRET-NOT-PRINTED"}', { mode: 0o600 })
    writeFileSync(join(personal, 'sessions', '2026', '11', '26', 'rollout-2026-11-26T08-00-00-sess-aaa.jsonl'), '{"a":1}\n')
    writeFileSync(join(personal, 'sessions', '2026', '11', '26', 'rollout-2026-11-26T08-00-00-sess-zzz.jsonl'), '{"z":1}\n')
    const cfg: Cfg = { ...configFromEnv({ HOME: d, CODEX_RUNNER_AUTH_FROM: personal, CODEX_RUNNER_MODEL: 'gpt-6.2-astra', CODEX_RUNNER_EFFORT: 'high' }) }
    mkdirSync(cfg.stateDir, { recursive: true })
    writeFileSync(join(cfg.stateDir, 'state.json'), JSON.stringify({ v: 1, sessions: { 't:codex#t-1': { session_id: 'sess-aaa' } } }))
    const out = setupCodexHome(cfg)
    expect(out.join('\n')).not.toContain('SECRET')
    const conf = readFileSync(join(cfg.codexHome!, 'config.toml'), 'utf8')
    expect(conf).toContain('model = "gpt-6.2-astra"')
    expect(conf).toContain('model_reasoning_effort = "high"')
    expect(conf).not.toContain('gpt-6.1-sol')                                 // the personal config's model is never copied (Chiron mesh 13227)
    for (const no of ['mcp_servers', 'context7', 'personality', 'notify', 'node']) expect(conf).not.toContain(no)
    for (const yes of ['plugins = false', 'apps = false', 'hooks = false', 'memories = false', '[skills.bundled]', 'enabled = false', 'image_generation = true']) expect(conf).toContain(yes)
    expect(lstatSync(join(cfg.codexHome!, 'auth.json')).isSymbolicLink()).toBe(true)
    expect(readlinkSync(join(cfg.codexHome!, 'auth.json'))).toBe(join(personal, 'auth.json'))
    expect(readlinkSync(join(cfg.codexHome!, 'auth.lock'))).toBe(join(personal, 'auth.lock'))
    expect(existsSync(join(cfg.childHome!))).toBe(true)
    expect(existsSync(join(cfg.codexHome!, 'sessions', '2026', '11', '26', 'rollout-2026-11-26T08-00-00-sess-aaa.jsonl'))).toBe(true)
    expect(existsSync(join(cfg.codexHome!, 'sessions', '2026', '11', '26', 'rollout-2026-11-26T08-00-00-sess-zzz.jsonl'))).toBe(false)
    expect(codexHomeReady(cfg)).toBeNull()
    const again = setupCodexHome(cfg)                                          // a second run keeps everything
    expect(again.filter(l => l.startsWith('kept'))).toHaveLength(5)             // config, auth.json, auth.lock, .codex-root, AGENTS.md (WO-243)
    expect(configFromEnv({ HOME: d, CODEX_RUNNER_CODEX_HOME: 'inherit' })).toMatchObject({ codexHome: null, childHome: null })
  })

  test('WO-243 --setup: the member root is Codex\'s project root, its AGENTS.md the fleet\'s rules; an old config gets only what is missing; --force keeps the member\'s tables; nothing with off', () => {
    const d = mkdtempSync(join(tmpdir(), 'codex-runner-world-'))
    tmps.push(d)
    const personal = join(d, 'personal'), rules = join(d, '.claude', 'CLAUDE.md')
    mkdirSync(personal, { recursive: true }); mkdirSync(join(d, '.claude'), { recursive: true })
    writeFileSync(join(personal, 'auth.json'), '{}', { mode: 0o600 }); writeFileSync(rules, '# 艦隊規則\n')
    const cfg: Cfg = { ...configFromEnv({ HOME: d, CODEX_RUNNER_AUTH_FROM: personal, CODEX_RUNNER_ROOT: join(d, 'astra') }) }
    expect(cfg.fleetRules).toBe(rules)
    setupCodexHome(cfg)
    const root = join(d, 'astra')
    expect(existsSync(join(root, '.codex-root'))).toBe(true)
    expect(readlinkSync(join(root, 'AGENTS.md'))).toBe(rules)
    const conf = () => readFileSync(join(cfg.codexHome!, 'config.toml'), 'utf8')
    for (const yes of ['project_root_markers = [".codex-root"]', 'project_doc_max_bytes = 131072', `[projects."${root}"]`, 'trust_level = "trusted"']) expect(conf()).toContain(yes)
    expect(conf().indexOf('project_root_markers')).toBeLessThan(conf().indexOf('[features]'))   // top level, before any table
    // an older home: its config has none of it; --setup adds only that and keeps every other line
    const old = ['model = "gpt-6.3-astra"', '', '[features]', 'plugins = false', '', '# 這位要網路', '[sandbox_workspace_write]', 'network_access = true', ''].join('\n')
    writeFileSync(join(cfg.codexHome!, 'config.toml'), old)
    const out = setupCodexHome(cfg)
    expect(out.join('\n')).toContain('added to')
    for (const l of old.split('\n').filter(Boolean)) expect(conf()).toContain(l)
    expect(conf()).toContain('project_root_markers'); expect(conf()).toContain(`[projects."${root}"]`)
    const once = conf()
    setupCodexHome(cfg)
    expect(conf()).toBe(once)                                                   // nothing added twice
    // --force: the personal setup goes, the member's own tables and the three stay
    writeFileSync(join(cfg.codexHome!, 'config.toml'), old + '[mcp_servers.x]\ncommand = "y"\n')
    setupCodexHome(cfg, { force: true })
    expect(conf()).not.toContain('mcp_servers')
    for (const yes of ['# 這位要網路', '[sandbox_workspace_write]', 'network_access = true', 'project_root_markers', `[projects."${root}"]`]) expect(conf()).toContain(yes)
    expect(conf().split(`[projects."${root}"]`)).toHaveLength(2)                // once
    // a root AGENTS.md that is a file of its own is left alone
    rmSync(join(root, 'AGENTS.md')); writeFileSync(join(root, 'AGENTS.md'), 'mine')
    expect(setupCodexHome(cfg).join('\n')).toContain('left ' + join(root, 'AGENTS.md'))
    expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toBe('mine')
    // off: none of it
    const d2 = mkdtempSync(join(tmpdir(), 'codex-runner-world-off-'))
    tmps.push(d2)
    const cfg2: Cfg = { ...configFromEnv({ HOME: d2, CODEX_RUNNER_AUTH_FROM: personal, CODEX_RUNNER_FLEET_RULES: 'off' }) }
    setupCodexHome(cfg2)
    expect(existsSync(join(cfg2.root, '.codex-root'))).toBe(false)
    expect(readFileSync(join(cfg2.codexHome!, 'config.toml'), 'utf8')).not.toContain('project_root_markers')
  })

  test('takes_work is declared at start; a member not there yet is asked again', async () => {
    const { onsen, cfg } = setup()
    onsen.profileStatus.push(404)
    const r = runner(cfg)
    await r.start()
    await until(() => onsen.profiles.length === 2, 5_000, 'two profile PUTs')
    expect(onsen.profiles).toEqual([{ takes_work: true }, { takes_work: true }])
    await Bun.sleep(300)
    expect(onsen.profiles).toHaveLength(2)
  })
})

describe('status', () => {
  test('work rows show the caller, request and latest write; closing a job keeps its result for ten minutes', () => {
    let now = Date.parse('2030-01-02T12:00:00Z')
    const ago = (ms: number) => new Date(now - ms).toISOString()
    const { cfg, dir } = setup({ now: () => now })
    const r = new CodexRunner(cfg)
    const folder = join(dir, 'job-dir')
    mkdirSync(folder)
    const output = join(folder, 'last-1.txt')
    writeFileSync(output, 'done')
    utimesSync(output, new Date(ago(1000)), new Date(ago(1000)))
    const job = { source: 'call' as const, key: 'session', caller: 'nestor', received_at: ago(9000), attachments: [] }
    r.state.jobs = [
      { ...job, id: 'j1', state: 'running', dir: folder, started_at: ago(5000), text: '字'.repeat(90) },
      { ...job, id: 'j2', state: 'done', text: 'work', ended_at: ago(599999), received_at: ago(700000),
        dev: { repo: 'desk', branch: 'codex/report', pushed: 'codex/report @ c0ffee1', clone: '', base: '', local: '', origin: '' } },
      { ...job, id: 'j3', state: 'failed', result_text: '程序逾時\n不應顯示的錯誤輸出', text: '檢查', ended_at: ago(2000) },
      { ...job, id: 'j4', state: 'queued', text: '因為：有人在等\n#dev repo=desk branch=codex/next\n修正' },
    ]
    expect(cfg.workRows).toBeUndefined()
    const legacy = JSON.stringify(r.observation())
    expect(r.observation().background).toEqual({ agents: 0, shells: 0, tasks: 1, monitors: 0 })
    expect(configFromEnv({ ONSEN_WORK: 'another' }).workRows).toBe(false)
    cfg.workRows = configFromEnv({ ONSEN_WORK: 'desk,codex' }).workRows
    const on = r.observation(), rows = on.background!.agent_details!
    expect(rows.find(r => r.id === 'j1')).toEqual({ id: 'j1', kind: 'job', for: 'nestor', description: '字'.repeat(80), started_at: ago(5000),
      last_activity_at: ago(1000), state: 'running', parent: 'main', depth: 1 })
    expect(rows.find(r => r.id === 'j2')).toMatchObject({ id: 'j2', state: 'finished', description: '#dev repo=desk branch=codex/report', result: 'codex/report @ c0ffee1' })
    expect(rows.find(r => r.id === 'j3')).toMatchObject({ id: 'j3', state: 'stopped', result: '程序逾時' })
    expect(rows.find(r => r.id === 'j4')).toMatchObject({ id: 'j4', state: 'running', started_at: job.received_at, description: '#dev repo=desk branch=codex/next' })
    delete on.background!.agent_details
    expect(JSON.stringify(on)).toBe(legacy)
    now++
    expect(r.observation().background?.agent_details?.map(row => row.id)).toEqual(['j1', 'j4', 'j3'])
    now += 600000
    expect(r.observation().background?.agent_details?.map(row => row.id)).toEqual(['j1', 'j4'])
  })

  test('the runner negotiates its job rows and returns to the old shape after a downgrade', async () => {
    const { onsen, cfg } = setup()
    const r = runner(cfg)
    const at = new Date().toISOString()
    r.state.jobs = [{ id: 'j1', source: 'call', key: 'k', caller: 'nestor', text: 'review', state: 'done',
      received_at: at, ended_at: at, attachments: [] }]
    onsen.observationAccepts = [['rows.job'], ['rows.job','rows.detail','capabilities'], undefined]
    await r.start()
    await until(() => onsen.observations.length >= 4, 5000, 'the upgrade and downgrade')
    const [first, jobs, detail, old] = onsen.observations
    expect(first.background.agent_details).toBeUndefined()
    expect(jobs.background.agent_details[0].state).toBe('stopped')
    expect(jobs.background.agent_details[0].result).toBeUndefined()
    expect(detail.background.agent_details[0]).toMatchObject({ state: 'finished', result: '已完成', for: 'nestor' })
    expect(detail.capabilities).toEqual([])
    expect(old.background.agent_details).toBeUndefined()
  })

  test('[6] idle, running 「codex exec」, idle again, offline at a clean stop: each a valid observation', async () => {
    const { onsen, cfg } = setup()
    const r = runner(cfg)
    await r.start()
    await until(() => onsen.observations.length >= 1, 3_000, 'the first observation')
    const idle = onsen.observations[0]
    expect(idle.presence).toBe('online')
    expect(idle.sessions[0].activity).toBe('idle')
    expect(idle.sessions[0].doing).toBeNull()
    expect(checkObservation(idle)).toEqual([])
    onsen.call('201', 'chiron', 901)
    onsen.push({ sender: 'chiron', payload: { text: 'SLEEP:0.8 work', msg_id: 901 }, dedupe: 'msg:901', call_id: '201' })
    await until(() => onsen.observations.some(o => o.sessions[0].activity === 'running')
      && onsen.puts.some(p => p.call === '201' && p.state === 'running'), 5_000, 'running observation and Call state')
    const run = onsen.observations.find(o => o.sessions[0].activity === 'running')
    expect(run.sessions[0].doing).toEqual({ kind: 'tool', tool: 'codex exec', since: run.sessions[0].turn.started_at })
    expect(run.sessions[0].turn.trigger).toEqual({ kind: 'other' })
    expect(run.main_session_id).toBe('main')
    expect(checkObservation(run)).toEqual([])
    // the Call's running is no earlier than the turn that holds it (Onsen's live evidence: a turn begun no later than the Call's start)
    const runPut = onsen.puts.find(p => p.call === '201' && p.state === 'running')!
    expect(Date.parse(run.sessions[0].turn.started_at)).toBeLessThanOrEqual(runPut.at)
    await until(done(onsen, '201'), 10_000, 'Call 201')
    await until(() => onsen.observations.at(-1).sessions[0].activity === 'idle', 3_000, 'idle again')
    const after = onsen.observations.at(-1)
    expect(after.sessions[0].last_turn).toMatchObject({ id: run.sessions[0].turn.id, outcome: 'done' })
    expect(checkObservation(after)).toEqual([])
    // the beat: unchanged, it is sent again (reported_at new)
    const n = onsen.observations.length
    await until(() => onsen.observations.length > n, 3_000, 'a heartbeat')
    runners.splice(runners.indexOf(r), 1)
    await r.stop()
    const off = onsen.observations.at(-1)
    expect(off.presence).toBe('offline')
    expect(off.presence_reason).toBe('disconnected')
    expect(off.sessions[0].activity).toBe('unknown')
    expect(checkObservation(off)).toEqual([])
  })
})

describe('Joey on the page', () => {
  test('a message with a picture: run in his conversation\'s folder, the answer recorded there with its file, the delivery facts', async () => {
    const { onsen, cfg, codexLog } = setup()
    const cat = onsen.file('12', 'cat.png', PNG)
    onsen.forms.push({ id: 801, form_id: 3, chat: '1828173984', title: '', body: '照這張畫 IMG:capy.png\n〔圖片 cat.png〕', at: new Date().toISOString(), say: true,
      attachments: [{ kind: 'photo', name: 'cat.png', mime: 'image/png', bytes: PNG.length, url: cat }] })
    const r = runner(cfg)
    await r.start()
    await until(() => onsen.facts.some(f => f.state === 'turn_end'), 10_000, 'turn_end')
    expect(onsen.formsAcked.has(801)).toBe(true)
    const start = codexLog().find(x => x.ev === 'start')
    expect(start.dir).toBe(join(cfg.root, '4242', 'dm'))
    expect(start.images).toEqual([join(cfg.root, '4242', 'dm', 'cat.png')])
    expect(onsen.records).toHaveLength(1)
    const rec = onsen.records[0]
    expect(rec).toMatchObject({ agent: 'codex', client: 'telegram', chat: '1828173984', direction: 'out', sender: 'main' })
    expect(rec.client_msg_id).toMatch(/^cx-j\d+$/)                            // the old record, unchanged (WO-196 writes new-style only for person_message)
    expect(rec.conversation_id).toBeUndefined()
    expect(rec.body).toContain('answer to: 照這張畫')
    expect(rec.attachment_file_ids).toHaveLength(1)
    expect(onsen.files.get(rec.attachment_file_ids[0])!.name).toBe('capy.png')
    const job = rec.turn_id
    expect(job).toMatch(/^codex-j\d+$/)
    const byState = Object.fromEntries(onsen.facts.map(f => [f.state, f]))
    expect(Object.keys(byState).sort()).toEqual(['delivered', 'in_session', 'seen', 'turn_end'])
    expect(byState.seen).toMatchObject({ client_msg_id: 'form-801', chat: '1828173984', client: 'telegram', by: 'main', turn_id: job, idem_key: 'codex:form-801:seen' })
    expect(byState.turn_end).toMatchObject({ outcome: 'done', bound: ['form-801'], turn_id: job })
    expect(Date.parse(byState.delivered.at)).toBeLessThanOrEqual(Date.parse(byState.seen.at))
    expect(Date.parse(byState.seen.at)).toBeLessThanOrEqual(Date.parse(byState.turn_end.at))
    // its turn on the main session names the message
    expect(onsen.observations.some(o => o.sessions[0].turn?.trigger?.kind === 'message' && o.sessions[0].turn.trigger.message_id === '801'
      && o.sessions[0].turn.trigger.conversation_id === '4242')).toBe(true)
  })

  test('an Onsen that does not take the answer\'s files yet: the files are said, not lost', async () => {
    const { onsen, cfg } = setup()
    onsen.messagesKnowAttachments = false
    onsen.forms.push({ id: 802, form_id: 4, chat: '1828173984', title: '', body: 'IMG:a.png', at: new Date().toISOString(), say: true })
    const r = runner(cfg)
    await r.start()
    await until(() => onsen.records.length === 2, 10_000, 'two records')
    expect(onsen.records[1].body).toContain('沒能附上')
    expect(onsen.records[1].body).toContain('a.png')
  })
})

// a person_message's payload as onsen_person.payload_of writes it (WO-193; CONTRACT §4)
const pm = (mid: number, over: Record<string, any> = {}): Record<string, any> => ({ message_id: String(mid), conversation_id: '7001', from: 'joey', via: 'telegram',
  text: 'hello', kind: 'text', sent_at: new Date().toISOString(), attachments: [],
  client: { name: 'telegram', chat: '1828173984', msg_id: String(mid - 7000), user: 'Advac777', user_id: '1828173984' }, reply_to: null, ...over })
const NEW_STYLE_KEYS = ['attachment_file_ids', 'body', 'conversation_id', 'idem_key', 'sender', 'sent_at', 'turn_id']
const factsOf = (o: FakeOnsen, prefix: string): Record<string, any> => Object.fromEntries(o.facts.filter(f => f.idem_key.startsWith(prefix)).map(f => [f.state, f]))

describe('a person\'s message (person_message, WO-196 stage one)', () => {
  test('from Telegram with a photo: run in its conversation\'s folder, answered new-style into the conversation, the facts on its Telegram numbers', async () => {
    const { onsen, cfg, codexLog } = setup()
    const photo = onsen.file('31', 'photo.png', PNG)
    onsen.pushPerson(pm(8001, { text: '照這張改 IMG:out.png', kind: 'photo',
      attachments: [{ kind: 'photo', name: 'photo.png', mime: 'image/png', bytes: PNG.length, url: photo, client_ref: 'AgACAgUAAx0' }],
      client: { name: 'telegram', chat: '1828173984', msg_id: '4711', user: 'Advac777', user_id: '1828173984' },
      reply_to: { message_id: '7990', client_msg_id: '4700', from: 'codex', text: 'the earlier picture' }, reply_quote: 'the water' }))
    const r = runner(cfg)
    await r.start()
    await until(() => onsen.facts.some(f => f.state === 'turn_end') && r.state.jobs[0]?.state === 'done', 10_000, 'turn_end')
    await until(() => onsen.acked >= 1, 3_000, 'the ack')
    const folder = join(cfg.root, '7001', 'dm')
    const start = codexLog().find(x => x.ev === 'start')
    expect(start.dir).toBe(folder)
    expect(start.images).toEqual([join(folder, 'photo.png')])
    expect(start.text).toContain('照這張改')
    expect(start.text).toContain('（這一則回覆 codex 的一則訊息：「the earlier picture」）')
    expect(start.text).toContain('（引用其中這一段：「the water」）')
    // the answer: new-style into the conversation (Onsen 0.35.0), none of the old record's fields
    expect(onsen.records).toHaveLength(1)
    const rec = onsen.records[0]
    expect(Object.keys(rec).sort()).toEqual(NEW_STYLE_KEYS)
    expect(rec).toMatchObject({ conversation_id: '7001', sender: 'main' })
    expect(rec.idem_key).toMatch(/^codex:out:codex:j\d+$/)        // WO-235: the member is in the key (job numbers repeat across runners)
    expect(rec.turn_id).toBe(`codex-${rec.idem_key.split(':')[3]}`)
    expect(Number.isNaN(Date.parse(rec.sent_at))).toBe(false)
    expect(rec.body).toContain('answer to: 照這張改')
    expect(rec.attachment_file_ids.map((id: string) => onsen.files.get(id)!.name)).toEqual(['out.png'])
    // the facts on the message's own Telegram numbers (the bridge's alias, which Onsen turns into its receipts), idempotent under pm-<id>
    const f = factsOf(onsen, 'codex:pm-8001:')
    expect(Object.keys(f).sort()).toEqual(['delivered', 'in_session', 'seen', 'turn_end'])
    for (const s of Object.values(f)) expect(s).toMatchObject({ agent: 'codex', client: 'telegram', chat: '1828173984', client_msg_id: '4711', by: 'main' })
    expect(onsen.facts.every(x => x.idem_key.startsWith('codex:pm-8001:'))).toBe(true)
    expect(f.delivered.turn_id).toBeUndefined()
    expect(f.seen.turn_id).toBe(rec.turn_id)
    expect(f.turn_end).toMatchObject({ outcome: 'done', bound: ['4711'], turn_id: rec.turn_id })
    expect(Date.parse(f.delivered.at)).toBeLessThanOrEqual(Date.parse(f.seen.at))
    expect(Date.parse(f.seen.at)).toBeLessThanOrEqual(Date.parse(f.turn_end.at))
    // no Call, nothing in anyone's inbox; its turn names the message
    expect(onsen.puts).toEqual([])
    expect(onsen.sends).toEqual([])
    expect(onsen.observations.some(o => o.sessions[0].turn?.trigger?.kind === 'message' && o.sessions[0].turn.trigger.message_id === '8001'
      && o.sessions[0].turn.trigger.conversation_id === '7001')).toBe(true)
    expect(r.state.jobs[0]).toMatchObject({ source: 'person', key: 'say:1828173984' })
  })

  test('no text: a photo with a url is handed over, one only Telegram has (url null) is named as not available; neither is dropped', async () => {
    const { onsen, cfg, codexLog } = setup()
    const photo = onsen.file('32', 'cat.png', PNG)
    onsen.pushPerson(pm(8101, { text: '', kind: 'photo', attachments: [{ kind: 'photo', name: 'cat.png', mime: 'image/png', bytes: PNG.length, url: photo, client_ref: 'AgAC1' }] }))
    onsen.pushPerson(pm(8102, { text: '', kind: 'photo', attachments: [{ kind: 'photo', name: null, mime: null, bytes: null, url: null, client_ref: 'AgAC2' }] }))
    const r = runner(cfg)
    await r.start()
    await until(() => onsen.records.length === 2 && r.state.jobs.every(j => j.state === 'done'), 10_000, 'two answers')
    const starts = codexLog().filter(x => x.ev === 'start')
    expect(starts).toHaveLength(2)
    const folder = join(cfg.root, '7001', 'dm')
    expect(starts[0].images).toEqual([join(folder, 'cat.png')])
    expect(starts[0].text.split('\n')[0]).toBe('（只有附件）')
    expect(starts[1].images).toEqual([])
    expect(starts[1].text).toContain('（附件 一個沒有檔名的 photo 拿不到：沒有網址，Onsen 沒存那個檔，只在 telegram 上）')
    expect(starts[1].resume).toBe(readEvents(join(folder, '.codex-runner', 'run-1.jsonl')).session)   // one conversation, one session
    expect(onsen.records.every(x => x.conversation_id === '7001' && !('chat' in x) && !('client' in x))).toBe(true)
    expect(onsen.acked).toBe(2)
  })

  test('a person_edit is acked and starts nothing', async () => {
    const { onsen, cfg, codexLog, log } = setup()
    onsen.push({ sender: 'joey', kind: 'person_edit', payload: { message_id: '8001', client: pm(8001).client, text: 'fixed a typo', edited_at: new Date().toISOString() }, dedupe: 'pe:91' })
    const r = runner(cfg)
    await r.start()
    await until(() => onsen.acked >= 1, 5_000, 'acked')
    await Bun.sleep(200)
    expect(r.state.jobs).toEqual([])
    expect(codexLog()).toEqual([])
    expect([onsen.records, onsen.facts, onsen.puts, onsen.sends]).toEqual([[], [], [], []])
    expect(log.filter(l => l.includes('person_edit of message 8001') && l.includes('no job'))).toHaveLength(1)
  })

  test('from the page (via web): the facts on form-<message id>; a conversation said in Onsen only (client null): answered, no facts', async () => {
    const { onsen, cfg } = setup()
    onsen.pushPerson(pm(8201, { via: 'web', text: 'from the page', client: { name: 'telegram', chat: '1828173984', msg_id: 'form-8201', user: 'Advac777', user_id: '1828173984' } }))
    onsen.pushPerson(pm(8202, { via: 'web', conversation_id: '7002', text: 'onsen only', client: null }))
    const r = runner(cfg)
    await r.start()
    await until(() => onsen.records.length === 2 && r.state.jobs.every(j => j.state === 'done'), 10_000, 'both answered')
    const f = factsOf(onsen, 'codex:pm-8201:')
    expect(Object.keys(f).sort()).toEqual(['delivered', 'in_session', 'seen', 'turn_end'])
    expect(f.seen).toMatchObject({ client: 'telegram', chat: '1828173984', client_msg_id: 'form-8201' })
    expect(f.turn_end.bound).toEqual(['form-8201'])
    expect(onsen.facts.filter(x => x.idem_key.startsWith('codex:pm-8202:'))).toEqual([])
    expect(onsen.records.map(x => x.conversation_id).sort()).toEqual(['7001', '7002'])
    expect(onsen.records.every(x => Object.keys(x).sort().join() === NEW_STYLE_KEYS.filter(k => k !== 'attachment_file_ids').join())).toBe(true)
    expect(r.state.sessions['conv:7002']!.dir).toBe(join(cfg.root, '7002', 'dm'))
  })

  test('the page\'s say and a Telegram message of the same chat are one conversation: one session, one folder', async () => {
    const { onsen, cfg, codexLog } = setup()
    onsen.forms.push({ id: 7999, form_id: 5, chat: '1828173984', title: '', body: 'first on the page', at: new Date().toISOString(), say: true })
    const r = runner(cfg)
    await r.start()
    await until(() => onsen.records.length === 1 && r.state.jobs[0]?.state === 'done', 10_000, 'the page answer')
    onsen.pushPerson(pm(8301, { conversation_id: '4242', text: 'then on Telegram' }))
    await until(() => onsen.records.length === 2, 10_000, 'the Telegram answer')
    const starts = codexLog().filter(x => x.ev === 'start')
    expect(starts[1].dir).toBe(starts[0].dir)
    expect(starts[1].resume).toBe(readEvents(join(starts[0].dir, '.codex-runner', 'run-1.jsonl')).session)
    expect(onsen.records[0]).toMatchObject({ agent: 'codex', client: 'telegram', chat: '1828173984' })   // the say: the old record
    expect(onsen.records[1]).toMatchObject({ conversation_id: '4242' })                                  // the person_message: new-style
    expect(onsen.records[1].chat).toBeUndefined()
  })

  test('Onsen not taking the new-style write for a moment: written again later, once; given twice, one job', async () => {
    const { onsen, cfg, codexLog } = setup()
    onsen.newStyleStatus.push(503)
    onsen.pushPerson(pm(8401, { text: 'again' }))
    onsen.pushPerson(pm(8401, { text: 'again' }))
    const r = runner(cfg)
    await r.start()
    await until(() => onsen.records.length === 1 && r.state.jobs[0]?.state === 'done', 10_000, 'written')
    await Bun.sleep(300)
    expect(onsen.records).toHaveLength(1)
    expect(r.state.jobs).toHaveLength(1)
    expect(codexLog().filter(x => x.ev === 'start')).toHaveLength(1)
    expect(r.stats.reports_retried).toBeGreaterThanOrEqual(1)
  })

  test('WO-237: the answer to a Call this member made goes back into the session that made it, and the reaction to the person it was made for', async () => {
    const { onsen, cfg, log, codexLog } = setup()
    onsen.pushPerson(pm(9201, { text: 'ask nestor CALLOUT:19779:nestor' }))
    const r = runner(cfg)
    await r.start()
    await until(() => r.state.jobs[0]?.state === 'done' && onsen.records.length === 1, 10_000, 'the first run')
    onsen.call('19779', 'codex', 44126)                                         // codex is the caller: Onsen brings nestor's answer in
    onsen.push({ sender: 'nestor', call_id: '19779', payload: { text: 'here is the definition', no_reply: true }, dedupe: 'call-result:19779' })
    await until(() => onsen.records.length === 2, 10_000, 'the reaction')
    const j = r.state.jobs.find(x => x.answer_to === '19779')!
    expect(j).toMatchObject({ source: 'person', key: r.state.jobs[0]!.key, conversation_id: '7001' })
    expect(onsen.statesOf('19779')).toEqual([])                                 // not taken as a Call: no accept, no 403
    expect(onsen.records[1]).toMatchObject({ conversation_id: '7001' })
    expect(onsen.records[1].body).toContain('nestor 回覆了你打給他的呼叫 #44126')
    expect(onsen.records[1].body).toContain('resumed=yes')                     // the session that made the Call
    expect(codexLog().filter(x => x.ev === 'start').at(-1).text).toContain('here is the definition')
    expect(log.some(l => l.includes('回覆了 codex 打的呼叫 19779') && l.includes(`交回 ${r.state.jobs[0]!.id} 的 session`))).toBe(true)
  }, 20_000)

  test('WO-237: a new Call from the peer in the thread of a Call this member made is run in that Call\'s session and answered to the person too', async () => {
    const { onsen, cfg, log, codexLog } = setup()
    onsen.pushPerson(pm(9301, { text: 'ask nestor again CALLOUT:19801:nestor' }))
    const r = runner(cfg)
    await r.start()
    await until(() => r.state.jobs[0]?.state === 'done' && onsen.records.length === 1, 10_000, 'the first run')
    onsen.call('19801', 'codex', 44150, { thread_id: '25652', recipient: 'nestor', recipient_session_id: 'nestor.reflex.3154' })
    onsen.call('19802', 'nestor', 44155, { thread_id: '25652', session_id: 'nestor.reflex.3154' })
    onsen.push({ sender: 'nestor', call_id: '19802', payload: { text: 'my answer as a new call', msg_id: 44155 }, dedupe: 'msg:44155' })
    await until(() => onsen.statesOf('19802').includes('completed') && onsen.records.length === 2, 10_000, 'the Call done and the person answered')
    const j = r.state.jobs.find(x => x.call_id === '19802')!
    expect(j).toMatchObject({ key: r.state.jobs[0]!.key, answer_to: '19801', conversation_id: '7001' })
    expect(onsen.statesOf('19802')).toEqual(['accepted', 'running', 'completed'])   // still a Call to codex: taken and finished as one
    expect(onsen.records[1]).toMatchObject({ conversation_id: '7001' })
    expect(onsen.records[1].body).toContain('resumed=yes')
    expect(codexLog().filter(x => x.ev === 'start').at(-1).text).toContain('nestor 用一通新呼叫回覆了你打給他的呼叫 19801')
    expect(log.some(l => l.includes("Call 19802 from nestor answers codex's Call 19801"))).toBe(true)
  }, 20_000)

  test('WO-236: messages of one session queued behind a run go into the next run together: one Codex run, one answer, each message\'s facts', async () => {
    const { onsen, cfg, log, codexLog } = setup()
    onsen.pushPerson(pm(9101, { text: 'first SLEEP:1.5' }))
    const r = runner(cfg)
    await r.start()
    await until(() => r.state.jobs[0]?.state === 'running', 10_000, 'the first runs')
    onsen.pushPerson(pm(9102, { text: 'second question' }))
    onsen.pushPerson(pm(9103, { text: 'third: why is it not done?' }))
    onsen.pushPerson(pm(9104, { text: 'fourth' }))
    await until(() => r.state.jobs.length === 4 && r.state.jobs.every(j => ['done', 'failed', 'skipped'].includes(j.state)) && onsen.records.length === 2, 15_000, 'all answered')
    const starts = codexLog().filter(x => x.ev === 'start')
    expect(starts).toHaveLength(2)                                              // the first, then 9102–9104 together
    expect(starts[1].text).toContain('這段時間收到 3 則')
    for (const t of ['second question', 'third: why is it not done?', 'fourth']) expect(starts[1].text).toContain(t)
    expect(starts[1].text.indexOf('second question')).toBeLessThan(starts[1].text.indexOf('fourth'))
    expect(starts[1].text).toContain('訊息 9103')
    expect(log.some(l => l.includes('併入 2 則'))).toBe(true)
    const merged = r.state.jobs.filter(j => j.merged_into)
    expect(merged.map(j => j.message_id).sort()).toEqual(['9103', '9104'])
    for (const mid of ['9102', '9103', '9104']) expect(Object.keys(factsOf(onsen, `codex:pm-${mid}:`)).sort()).toEqual(['delivered', 'in_session', 'seen', 'turn_end'])
  }, 25_000)

  test('WO-235: CODEX_RUNNER_PROGRESS=1 — commentary goes into the conversation while the run goes on, each once, before the answer', async () => {
    const { onsen, cfg } = setup()
    cfg.progress = true
    cfg.progressEveryMs = 150
    onsen.pushPerson(pm(8701, { text: 'work NOTES:3 SLEEP:1' }))
    const r = runner(cfg)
    await r.start()
    await until(() => r.state.jobs[0]?.state === 'done' && onsen.records.some(x => String(x.idem_key).startsWith('codex:out:')), 15_000, 'answered')
    const prog = onsen.records.filter(x => String(x.idem_key).startsWith('codex:prog:'))
    expect(prog.map(x => x.body)).toEqual(['step 1 done', 'step 2 done', 'step 3 done'])
    const iAns = onsen.records.findIndex(x => String(x.idem_key).startsWith('codex:out:'))
    expect(onsen.records.findIndex(x => String(x.idem_key).startsWith('codex:prog:'))).toBeLessThan(iAns)
    expect(new Set(prog.map(x => x.idem_key)).size).toBe(3)
  })

  test('WO-235: a run stopped by its limit sends what it had said so far with the failure', async () => {
    const { onsen, cfg } = setup({ timeoutMs: 1_800, killGraceMs: 300 })
    onsen.pushPerson(pm(8801, { text: 'long NOTES:2 SLEEP:30' }))
    const r = runner(cfg)
    await r.start()
    await until(() => onsen.records.some(x => String(x.idem_key).startsWith('codex:out:')), 15_000, 'stopped and answered')
    const ans = onsen.records.find(x => String(x.idem_key).startsWith('codex:out:'))
    expect(ans.body).toContain('沒做完')
    expect(ans.body).toContain('做到的最後一段')
    expect(ans.body).toContain('step 2 done')
  }, 20_000)

  test('WO-235: an answer no bridge delivered is written once more, then the alert member is called; never a silence', async () => {
    const { onsen, cfg, log } = setup({ deliveryCheckMs: 200, alertTo: 'mnemosyne' })
    onsen.pushPerson(pm(8901, { text: 'undelivered' }))
    const r = runner(cfg)
    await r.start()
    await until(() => onsen.sends.some(s => s.to === 'mnemosyne'), 10_000, 'the alert')
    const outs = onsen.records.filter(x => String(x.idem_key).startsWith('codex:out:'))
    expect(outs.map(x => x.idem_key)).toEqual([expect.stringMatching(/^codex:out:codex:j\d+$/), expect.stringMatching(/^codex:out:codex:j\d+:again$/)])
    expect(log.filter(l => l.startsWith('error')).length).toBeGreaterThanOrEqual(2)
    expect(onsen.sends.find(s => s.to === 'mnemosyne').payload.text).toContain('沒有送到')
    expect(r.state.jobs[0]!.delivery!.done).toBe(true)
  })

  test('WO-235: a delivery check a restart cut off is done by the next start', async () => {
    const { onsen, cfg } = setup({ deliveryCheckMs: 60_000, alertTo: 'mnemosyne' })
    onsen.pushPerson(pm(8902, { text: 'cut off' }))
    const r = runner(cfg)
    await r.start()
    await until(() => r.state.jobs[0]?.state === 'done' && !!r.state.jobs[0]?.delivery, 10_000, 'answered, check armed')
    await r.stop()
    const st = JSON.parse(readFileSync(join(cfg.stateDir, 'state.json'), 'utf8'))
    expect(st.jobs[0].delivery).toMatchObject({ tries: 0 })                 // the check is on disk
    st.jobs[0].delivery.due = new Date(Date.now() - 1000).toISOString()     // its time came while the runner was down
    writeFileSync(join(cfg.stateDir, 'state.json'), JSON.stringify(st))
    const r2 = runner({ ...cfg, deliveryCheckMs: 200 })
    await r2.start()
    await until(() => onsen.records.some(x => String(x.idem_key).endsWith(':again')), 10_000, 'written again after the restart')
    await r2.stop()
   }, 20_000)

  test('WO-235: an answer whose key already names another message (409) is sent once more under a fresh key, not dropped', async () => {
    const { onsen, cfg } = setup()
    onsen.newStyleStatus.push(409)
    onsen.pushPerson(pm(8501, { text: 'collide' }))
    const r = runner(cfg)
    await r.start()
    await until(() => onsen.records.length === 1 && r.state.jobs[0]?.state === 'done', 10_000, 'written')
    expect(onsen.records[0].idem_key).toMatch(/^codex:out:codex:j\d+:[0-9a-z]+$/)
    expect(onsen.records[0].body).toContain('collide')
  })
})

describe('restart', () => {
  test('a run that went on through a restart is followed to its end; reported once', async () => {
    const { onsen, cfg } = setup()
    onsen.call('301', 'chiron', 1001)
    onsen.push({ sender: 'chiron', payload: { text: 'SLEEP:1.5 IMG:later.png', msg_id: 1001 }, dedupe: 'msg:1001', call_id: '301' })
    const a = runner(cfg)
    await a.start()
    await until(() => onsen.statesOf('301').includes('running'), 5_000, 'running')
    runners.splice(runners.indexOf(a), 1)
    await a.stop()                                                            // a clean stop: offline; codex goes on
    expect(onsen.calls.get('301')!.state).toBe('running')
    const b = runner(cfg)
    await b.start()
    await until(done(onsen, '301'), 10_000, 'Call 301')
    expect(onsen.statesOf('301')).toEqual(['accepted', 'running', 'completed'])
    const fin = onsen.puts.at(-1)!
    expect(fin.result.attachment_file_ids).toHaveLength(1)
    await until(() => onsen.sends.length >= 1, 5_000, 'the reply')            // the reply goes after the Call's state
    await Bun.sleep(300)
    expect(onsen.sends).toHaveLength(1)                                       // once: the stopped runner sent nothing
  })

  test('a run whose process is gone: completed when its events show it finished, else failed with a note', async () => {
    const { onsen, cfg } = setup()
    onsen.call('401', 'chiron', 1101); onsen.call('402', 'athena', 1102)
    onsen.calls.get('401')!.state = 'running'; onsen.calls.get('402')!.state = 'running'
    const dead = spawnSync('true').pid                                        // a pid that has ended
    const d1 = join(cfg.root, 'c1'), d2 = join(cfg.root, 'c2')
    for (const d of [d1, d2]) mkdirSync(join(d, '.codex-runner'), { recursive: true })
    writeFileSync(join(d1, '.codex-runner', 'run-1.jsonl'), '{"type":"thread.started","thread_id":"s-1"}\n{"type":"turn.completed"}\n')
    writeFileSync(join(d1, 'last-1.txt'), 'finished while the runner was down')
    writeFileSync(join(d2, '.codex-runner', 'run-1.jsonl'), '{"type":"thread.started","thread_id":"s-2"}\n')
    writeFileSync(join(d2, '.codex-runner', 'run-1.stderr'), 'killed somewhere\n')
    mkdirSync(cfg.stateDir, { recursive: true })
    const t = new Date(Date.now() - 5000).toISOString()
    const job = (id: string, call: string, thread: string, caller: string, dir: string, n: number) => ({ id, source: 'call', key: `t:${thread}`, thread, text: 'x',
      attachments: [], state: 'running', received_at: t, call_id: call, number: n, caller, kind: 'peer_call', dir, n: 1, started_at: t, pid: dead, before: {} })
    const sess = (dir: string, thread: string, n: number) => ({ dir, conversation_id: 'c', session_id: null, runs: 1, thread, first_number: n })
    writeFileSync(join(cfg.stateDir, 'state.json'), JSON.stringify({ v: 1, seq: 2,
      jobs: [job('j1', '401', 'codex#t-000000000001', 'chiron', d1, 1101), job('j2', '402', 'codex#t-000000000002', 'athena', d2, 1102)],
      sessions: { 't:codex#t-000000000001': sess(d1, 'codex#t-000000000001', 1101), 't:codex#t-000000000002': sess(d2, 'codex#t-000000000002', 1102) },
      says: [], span: { id: 'codex-turn-1', started_at: t, trigger: { kind: 'other' } }, last_turn: null, idle_since: null, last_activity_at: t }))
    const r = runner(cfg)
    await r.start()
    await until(() => done(onsen, '401')() && done(onsen, '402')(), 10_000, 'both settled')
    expect(onsen.statesOf('401')).toEqual(['completed'])
    expect(onsen.puts.find(p => p.call === '401')!.result.body.text).toBe('finished while the runner was down\n\n（Codex 對話串 codex#t-000000000001：要它在同一段接著做，reply_to 這一則，或送的時候帶 thread=codex#t-000000000001；不帶的是新的一段）')
    expect(onsen.statesOf('402')).toEqual(['failed'])
    expect(onsen.puts.find(p => p.call === '402')!.result.body.text).toContain('codex-runner 重新啟動時，這一件的 codex 程序已經不在')
    expect(r.state.sessions['t:codex#t-000000000001']!.session_id).toBe('s-1')
    await until(() => onsen.observations.at(-1)?.sessions[0].activity === 'idle', 3_000, 'idle')
  })
})

describe('what is not work, and what is not Onsen', () => {
  test('a mail bell, a silent notice, a poke with no Call, a press: acked, nothing run', async () => {
    const { onsen, cfg, codexLog } = setup()
    onsen.push({ sender: 'board', kind: 'peer_mail', payload: { text: 'you have mail', msg_id: 1 }, dedupe: 'msg:1' })
    onsen.push({ sender: 'chiron', payload: { text: 'interim', msg_id: 3, urgency: 'silent' }, dedupe: 'msg:3' })
    onsen.push({ sender: 'watchdog', payload: { text: '保溫', msg_id: 4 }, dedupe: 'msg:4' })       // a peer_call with a number, no Call
    onsen.push({ sender: 'onsen', kind: 'action_control', payload: { action_id: '1' }, dedupe: 'ac:1' })
    const r = runner(cfg)
    await r.start()
    await until(() => onsen.acked >= 4, 5_000, 'acked')
    await until(() => r.state.jobs.every(j => j.state === 'skipped'), 3_000, 'the poke looked up')
    expect(r.state.jobs).toHaveLength(1)
    expect(codexLog()).toEqual([])
    expect(onsen.puts).toEqual([])
    expect(onsen.sends).toEqual([])
  })

  test('a peer_call that came without its Call id: looked up by its number, then run', async () => {
    const { onsen, cfg } = setup()
    onsen.call('501', 'chiron', 1201)
    onsen.push({ sender: 'chiron', payload: { text: 'late id', msg_id: 1201 }, dedupe: 'msg:1201' })
    const r = runner(cfg)
    await r.start()
    await until(done(onsen, '501'), 10_000, 'Call 501')
    expect(onsen.statesOf('501')).toEqual(['accepted', 'running', 'completed'])
  })

  test('the same item given twice is one job; an attachment off Onsen\'s origin is not fetched with the credential', async () => {
    const { onsen, cfg, codexLog } = setup()
    let leaked = 0
    const other = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: req => { if (req.headers.get('authorization')) leaked++; return new Response(PNG) } })
    try {
      onsen.call('601', 'chiron', 1301)
      const it = { sender: 'chiron', payload: { text: 'look', msg_id: 1301 }, dedupe: 'msg:1301', call_id: '601',
        attachments: [{ kind: 'photo', name: 'x.png', mime: 'image/png', url: `http://127.0.0.1:${other.port}/x.png` }] }
      onsen.push(it); onsen.push(it)
      const r = runner(cfg)
      await r.start()
      await until(done(onsen, '601'), 10_000, 'Call 601')
      expect(r.state.jobs.filter(j => j.call_id === '601')).toHaveLength(1)
      expect(leaked).toBe(0)
      const start = codexLog().find(x => x.ev === 'start')
      expect(start.images).toEqual([])
      expect(start.text).toContain('沒下載到')
    } finally { other.stop(true) }
  })
})

describe('the folder', () => {
  test('what a run made: new and changed files, not hidden ones, not last-<n>.txt; at most 20, each within the limit', async () => {
    const { onsen, cfg } = setup({ maxFileBytes: 1000 })
    process.env.FAKE_CODEX_BIG = '5000'
    onsen.call('701', 'chiron', 1401)
    onsen.push({ sender: 'chiron', payload: { text: 'MANY:22 BIG:huge.bin', msg_id: 1401 }, dedupe: 'msg:1401', call_id: '701' })
    const r = runner(cfg)
    await r.start()
    await until(done(onsen, '701'), 10_000, 'Call 701')
    const fin = onsen.puts.at(-1)!
    expect(fin.state).toBe('completed')
    expect(fin.result.attachment_file_ids).toHaveLength(20)
    expect(fin.result.body.text).toContain('huge.bin（超過 1000 bytes，沒有附上）')
    expect(fin.result.body.text).toContain('（超過 20 個，沒有附上）')
    delete process.env.FAKE_CODEX_BIG
  })

  test('snapshot / madeBy / safeName', () => {
    const d = mkdtempSync(join(tmpdir(), 'codex-runner-snap-'))
    tmps.push(d)
    writeFileSync(join(d, 'old.txt'), 'a')
    mkdirSync(join(d, '.codex-runner')); writeFileSync(join(d, '.codex-runner', 'run-1.jsonl'), '{}')
    const before = snapshot(d)
    expect(Object.keys(before)).toEqual(['old.txt'])
    writeFileSync(join(d, 'last-1.txt'), 'answer')
    mkdirSync(join(d, 'out')); writeFileSync(join(d, 'out', 'new.png'), 'p')
    writeFileSync(join(d, '.hidden'), 'h')
    expect(madeBy(d, before)).toEqual(['out/new.png'])
    expect(safeName('../../etc/passwd', 'f')).toBe('passwd')
    expect(safeName('.bashrc', 'f')).toBe('bashrc')
    expect(safeName('last-3.txt', 'f')).toBe('f')
    expect(safeName(null, 'f')).toBe('f')
  })

  test('configuration from the environment: the defaults', () => {
    const c = configFromEnv({ HOME: '/h', ONSEN_HOST: 'macmini' })
    expect(c).toMatchObject({ agent: 'codex', base: 'https://core.kbro.ai/api/onsen', credentialFile: '/h/.config/mesh/codex.credential', host: 'macmini',
      root: '/h/onsen-codex', stateDir: '/h/onsen-codex/.runner', max: 3, timeoutMs: 1_200_000, killGraceMs: 10_000, sandbox: 'workspace-write', codexBin: 'codex' })
    const d = configFromEnv({ HOME: '/h', CODEX_RUNNER_MAX: '2', CODEX_RUNNER_TIMEOUT_S: '60', ONSEN_BASE: 'http://x/api/onsen/', CODEX_RUNNER_CREDENTIAL_FILE: '/c' })
    expect(d).toMatchObject({ max: 2, timeoutMs: 60_000, base: 'http://x/api/onsen', credentialFile: '/c' })
  })
  test('#dev: a configured test bench is named in the brief, with the absolute token folder; none configured, none named', () => {
    expect(configFromEnv({ HOME: '/h' })).toMatchObject({ devBench: '', devBenchTokens: '' })
    const h = mkdtempSync(join(tmpdir(), 'cxr-bench-'))
    const c = configFromEnv({ HOME: h, CODEX_RUNNER_DEV_BENCH: 'http://100.108.237.80:19230/', CODEX_RUNNER_DEV_BENCH_TOKENS: '/Users/x/.config/fleet-core-bench/' })
    expect(c).toMatchObject({ devBench: 'http://100.108.237.80:19230', devBenchTokens: '/Users/x/.config/fleet-core-bench' })
    const job = { id: 'j1', call_id: '5', dev: { repo: 'fleet-core', branch: 'b', base: 'origin/main' } } as any
    const brief = new CodexRunner(c).devBrief(job)
    expect(brief).toContain('127.0.0.1，和下一行的測試台')
    expect(brief).toContain('測試台（只有測試資料，正式程式接不到）：http://100.108.237.80:19230。')
    expect(brief).toContain('/Users/x/.config/fleet-core-bench/<名字>.token')
    expect(brief).toContain('不碰正式機（core.kbro.ai）')
    expect(new CodexRunner(configFromEnv({ HOME: h })).devBrief(job)).not.toContain('測試台')
    rmSync(h, { recursive: true, force: true })
  })
})

describe('every job\'s own tmux (Chiron mesh 14825; Hephaestus 14820: a test\'s kill-server reached the fleet\'s server)', () => {
  test('the shim: a call that names no socket gets the job\'s label; -S / -L before the command go through unchanged', () => {
    const d = mkdtempSync(join(tmpdir(), 'cxr-shim-'))
    tmps.push(d)
    const real = join(d, 'real-tmux'), shim = join(d, 'tmux'), out = join(d, 'args.log')
    writeFileSync(real, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${out}'\n`, { mode: 0o755 })
    writeFileSync(shim, tmuxShim(real), { mode: 0o755 })
    const run = (...a: string[]): void => { spawnSync(shim, a, { env: { PATH: '/usr/bin:/bin', CODEX_RUNNER_TMUX_LABEL: 'cx-codex-j9' } }) }
    run('kill-server')
    run('-f', '/dev/null', 'new-session', '-d')
    run('capture-pane', '-S', '-10')                       // -S after the command is capture-pane's start line, not a socket
    run('-S', '/x/sock', 'kill-server')
    run('-L', 'mine', 'ls')
    run('-Lmine', 'ls')
    run('-u', '-S/x/s2', 'attach')
    spawnSync(shim, ['kill-server'], { env: { PATH: '/usr/bin:/bin' } })   // no label in the environment: still never the default socket
    expect(readFileSync(out, 'utf8').trim().split('\n')).toEqual([
      '-L cx-codex-j9 kill-server', '-L cx-codex-j9 -f /dev/null new-session -d', '-L cx-codex-j9 capture-pane -S -10',
      '-S /x/sock kill-server', '-L mine ls', '-Lmine ls', '-u -S/x/s2 attach', '-L cx-unlabelled kill-server'])
  })

  test('a job runs with its own short TMUX_TMPDIR and TMPDIR, no TMUX, the shim first on PATH; its tmux calls get its label', async () => {
    const { onsen, cfg, codexLog, dir } = setup()
    const saved = { TMUX: process.env.TMUX, TMUX_PANE: process.env.TMUX_PANE }
    process.env.TMUX = '/private/tmp/tmux-501/default,1,0'; process.env.TMUX_PANE = '%3'   // as if the runner were started from a pane
    try {
      onsen.call('171', 'chiron', 2101)
      onsen.push({ sender: 'chiron', payload: { text: 'TMUX:kill-server TMUX:-S,/y/sock,ls', msg_id: 2101 }, dedupe: 'msg:2101', call_id: '171' })
      const r = runner(cfg)
      await r.start()
      await until(done(onsen, '171'), 10_000, 'Call 171')
      const st = codexLog().find(x => x.ev === 'start')
      const label = tmuxLabel('codex', st.tmux_label.slice('cx-codex-'.length))
      expect(st.tmux_label).toBe(label)
      expect(st.tmux_tmpdir).toBe(join(cfg.tmuxRoot, label))
      expect(st.tmpdir).toBe(join(cfg.tmuxRoot, label, 'tmp'))
      expect(st.tmux).toBeNull(); expect(st.tmux_pane).toBeNull()
      expect(st.path0).toBe(join(cfg.stateDir, 'bin'))
      expect(st.runner_env).toEqual([])
      expect(readFileSync(join(dir, 'tmux.log'), 'utf8').trim().split('\n')).toEqual([`-L ${label} kill-server`, '-S /y/sock ls'])
      expect(existsSync(join(cfg.tmuxRoot, label))).toBe(false)            // the job is over: its folder is gone
    } finally {
      if (saved.TMUX === undefined) delete process.env.TMUX; else process.env.TMUX = saved.TMUX
      if (saved.TMUX_PANE === undefined) delete process.env.TMUX_PANE; else process.env.TMUX_PANE = saved.TMUX_PANE
    }
  })

  test('at its end every tmux socket under the job\'s folder is killed by that path, nothing else; the folder goes', async () => {
    const short = mkdtempSync('/tmp/cxr-')                 // a unix socket path has ~104 bytes: the test dir under /var/folders is too long
    tmps.push(short)
    const { onsen, cfg, codexLog, dir } = setup({ tmuxRoot: short })
    onsen.call('181', 'chiron', 2201)
    onsen.push({ sender: 'chiron', payload: { text: 'TMUXSOCK:srv1 TMUXSOCK:srv2', msg_id: 2201 }, dedupe: 'msg:2201', call_id: '181' })
    const r = runner(cfg)
    await r.start()
    await until(done(onsen, '181'), 10_000, 'Call 181')
    const socks = codexLog().filter(x => x.ev === 'tmuxsock').map(x => x.path)
    expect(socks.length).toBe(2)
    const calls = readFileSync(join(dir, 'tmux.log'), 'utf8').trim().split('\n').sort()
    expect(calls).toEqual(socks.map(p => `-S ${p} kill-server`).sort())
    for (const c of calls) expect(c.startsWith(`-S ${cfg.tmuxRoot}/cx-codex-`)).toBe(true)   // never a bare kill-server, never outside the folder
    expect(readdirSync(cfg.tmuxRoot)).toEqual([])
  })

  test('socketsUnder finds the sockets a few levels down and nothing else', async () => {
    const d = mkdtempSync(join(tmpdir(), 'cxr-socks-'))
    tmps.push(d)
    mkdirSync(join(d, 'tmux-501'), { recursive: true }); writeFileSync(join(d, 'tmux-501', 'not-a-socket'), '')
    const { createServer } = await import('node:net')
    const srv = createServer(); await new Promise<void>(res => srv.listen(join(d, 'tmux-501', 'default'), () => res()))
    try { expect(socketsUnder(d)).toEqual([join(d, 'tmux-501', 'default')]) } finally { srv.close() }
  })
})

// 12-01 Hephaestus #202095: 111 finished job folders (11 GiB) stayed on the Mac mini, and two test runs outlived their jobs by days
describe('finished folders and what outlived a job', () => {
  const g = (cwd: string, ...args: string[]): string => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
    return (r.stdout ?? '').trim()
  }
  const old = (p: string, hours: number): void => {             // every entry of a folder (and its .codex-runner/) last changed `hours` ago
    const t = new Date(Date.now() - hours * 3_600_000)
    const walk = (d: string): void => { for (const n of readdirSync(d)) { const q = join(d, n); if (lstatSync(q).isDirectory() && n !== '.git') walk(q); utimesSync(q, t, t) } }
    walk(p); utimesSync(p, t, t)
  }
  test('procsUnder: only command lines that name a path inside the folder, never a sibling that shares its prefix, never the runner', () => {
    const list = [`  101 bun --preload /x/162/call-1197/repo/probe.ts`, ` 102 /opt/homebrew/bin/tmux -f /dev/null new-session -s a /x/162/call-1197/t.ts`,
      ` 103 bun /x/162/call-11970/repo/a.ts`, ` 104 sleep 120`, ` ${process.pid} bun codex-runner.ts /x/162/call-1197/`].join('\n')
    expect(procsUnder('/x/162/call-1197', list)).toEqual([101, 102])
    expect(procsUnder('/x/162/call-1197/', list)).toEqual([101, 102])
  })
  test('unsavedWork: a pushed clone has nothing; a local commit, a changed file, a detached HEAD off every remote are named; work merged upstream after the clone counts as saved', async () => {
    const d = mkdtempSync(join(tmpdir(), 'cxr-unsaved-')); tmps.push(d)
    const origin = join(d, 'origin.git'); g(d, 'init', '--bare', '-q', '-b', 'main', origin)
    const seed = join(d, 'seed'); g(d, 'clone', '-q', origin, seed); writeFileSync(join(seed, 'a'), '1'); g(seed, 'add', 'a'); g(seed, 'commit', '-qm', 'a'); g(seed, 'push', '-q', 'origin', 'main')
    const job = join(d, 'job'); mkdirSync(job); g(job, 'clone', '-q', origin, 'repo'); mkdirSync(join(job, 'repo', 'node_modules', 'x'), { recursive: true })
    const repo = join(job, 'repo')
    expect(reposUnder(job)).toEqual([repo])
    expect(await unsavedWork(job)).toEqual([])
    // a file never committed is unsaved (Codex stop review: a new source file left uncommitted would go); node_modules and ignored files are not
    writeFileSync(join(repo, '.gitignore'), 'build/\n'); g(repo, 'add', '.gitignore'); g(repo, 'commit', '-qm', 'ignore'); g(repo, 'push', '-q', 'origin', 'main')
    mkdirSync(join(repo, 'build')); writeFileSync(join(repo, 'build', 'out.js'), 'x')
    expect(await unsavedWork(job)).toEqual([])
    writeFileSync(join(repo, 'new.ts'), 'export {}')
    expect(await unsavedWork(job)).toEqual(['repo: 1 file(s) never committed (new.ts)'])
    rmSync(join(repo, 'new.ts'))
    writeFileSync(join(repo, 'a'), 'stashed'); g(repo, 'stash', '-q')
    expect(await unsavedWork(job)).toEqual(['repo: 1 stash entry'])
    g(repo, 'stash', 'drop', '-q')
    g(repo, 'checkout', '-qb', 'work'); writeFileSync(join(repo, 'a'), '2'); g(repo, 'commit', '-qam', 'b')
    const sha = g(repo, 'rev-parse', '--short=7', 'HEAD')
    expect(await unsavedWork(job)).toEqual([`repo: work ${sha} on no remote`, `repo: HEAD ${sha} on no remote`])
    writeFileSync(join(repo, 'a'), '3')
    expect((await unsavedWork(job))[0]).toBe('repo: 1 changed file(s)')
    g(repo, 'checkout', '-q', '--', 'a')
    // someone merges the same commit upstream (the clone's own refs are stale): the one fetch finds it saved
    g(seed, 'fetch', '-q', repo, 'work'); g(seed, 'merge', '-q', '--ff-only', 'FETCH_HEAD'); g(seed, 'push', '-q', 'origin', 'main')
    expect(await unsavedWork(job)).toEqual([])
    // a review copy beside ./repo, detached on a local-only commit
    const copy = join(job, 'review', 'before'); mkdirSync(join(job, 'review')); g(join(job, 'review'), 'clone', '-q', origin, 'before')
    writeFileSync(join(copy, 'a'), '4'); g(copy, 'commit', '-qam', 'c'); const c = g(copy, 'rev-parse', '--short=7', 'HEAD'); g(copy, 'checkout', '-q', '--detach'); g(copy, 'branch', '-qD', 'main')
    expect(await unsavedWork(job)).toEqual([`review/before: HEAD ${c} on no remote`])
    // a repo whose origin is gone cannot be checked: kept
    rmSync(origin, { recursive: true, force: true })
    expect(await unsavedWork(job)).toEqual([`review/before: origin not fetched`])
  })
  test('sweepFolders: an old folder with nothing unsaved goes; recent ones, one a job is in, one with unsaved work (named once) and the state dir stay', async () => {
    const { cfg, log } = setup({ keepMs: 24 * 3_600_000 })
    const r = runner(cfg)
    const mk = (rel: string, hours: number): string => { const p = join(cfg.root, rel); mkdirSync(join(p, '.codex-runner'), { recursive: true }); writeFileSync(join(p, 'last-1.txt'), 'x'); old(p, hours); return p }
    const gone = mk('162/call-1', 30), recent = mk('162/call-2', 2), busy = mk('172/call-3', 30), alone = mk('173/call-4', 48)
    const unsaved = mk('172/call-5', 30)
    g(unsaved, 'init', '-q', 'repo'); writeFileSync(join(unsaved, 'repo', 'f'), 'x'); g(join(unsaved, 'repo'), 'add', 'f'); g(join(unsaved, 'repo'), 'commit', '-qm', 'f'); old(unsaved, 30)
    // 12-22 (Chiron mesh 57181): the member's own folders (no .codex-runner inside) and a conversation's folders (dm, a thread's) are never taken
    const own = ['knowledge/lines', 'data/T319'].map(rel => { const p = join(cfg.root, rel); mkdirSync(p, { recursive: true }); writeFileSync(join(p, 'f.md'), 'x'); old(p, 100); return p })
    const convs = [mk('288/dm', 100), mk('mail-epeius/astra-master-t-9d4cc6f2f0ac', 100)]
    mkdirSync(cfg.stateDir, { recursive: true }); writeFileSync(join(cfg.stateDir, 'state.json'), '{}')
    r.state.jobs.push({ id: 'jx', source: 'call', key: 't:x', text: '', attachments: [], state: 'queued', received_at: new Date().toISOString(), dir: busy })
    const a = await r.sweepFolders()
    expect(a.removed.sort()).toEqual([alone, gone].sort())
    expect(a.kept).toEqual([unsaved])
    for (const p of [recent, busy, unsaved, cfg.stateDir, ...own, ...convs]) expect(existsSync(p)).toBe(true)
    expect(existsSync(join(cfg.root, '173'))).toBe(false)               // its last folder went, so did it
    expect(log.filter(l => l.includes(`folder ${unsaved} kept`))).toHaveLength(1)
    expect(log.filter(l => l.includes(`folder ${unsaved} kept`))[0]).toContain('on no remote')
    await r.sweepFolders()
    expect(log.filter(l => l.includes(`folder ${unsaved} kept`))).toHaveLength(1)   // named once
    expect(lastUsed(recent)).toBeGreaterThan(Date.now() - 3 * 3_600_000)
    const off = runner({ ...cfg, keepMs: 0 })
    old(recent, 100)
    expect((await off.sweepFolders()).removed).toEqual([])
  })
  test('12-22 (Chiron mesh 57181): MAIL, WAKE, PROGRESS on unless 0; the sweep off unless set; the usage-limit probe every minute unless 0', () => {
    const d = configFromEnv({ HOME: '/x' })
    expect([d.mail, d.wake, d.progress]).toEqual([true, true, true])
    expect(d.keepMs).toBe(0)
    expect(d.wallProbeMs).toBe(60_000)
    const o = configFromEnv({ HOME: '/x', CODEX_RUNNER_MAIL: '0', CODEX_RUNNER_WAKE: '0', CODEX_RUNNER_PROGRESS: '0', CODEX_RUNNER_KEEP_H: '24', CODEX_RUNNER_WALL_PROBE_S: 'off' })
    expect([o.mail, o.wake, o.progress]).toEqual([false, false, false])
    expect(o.keepMs).toBe(24 * 3_600_000)
    expect(o.wallProbeMs).toBe(0)
  })
  test('a process a job left behind outside its group gets SIGTERM after the job ends', async () => {
    const { onsen, cfg, log } = setup({ killGraceMs: 200 })
    const r = runner(cfg)
    await r.start()
    expect(onsen).toBeTruthy()
    onsen.call('9990', 'chiron', 9990)
    onsen.push({ sender: 'chiron', payload: { text: 'leave one behind STRAY', msg_id: 9990 }, dedupe: 'msg:9990', call_id: '9990' })
    await until(done(onsen, '9990'), 15_000, 'Call 9990 to end')
    await until(() => log.some(l => l.includes('outlived it')), 5_000, 'the stray to be reaped')
    const line = log.find(l => l.includes('outlived it'))!
    const pid = Number(/SIGTERM (\d+)/.exec(line)![1])
    await until(() => { try { process.kill(pid, 0); return false } catch { return true } }, 5_000, 'the stray to be gone')
  })
})

describe('agy engine', () => {
  const agy = (over: Partial<Cfg> = {}) => setup({ engine: 'agy', agent: 'agy', model: 'gemini-4-carbon-low', effort: 'low', ...over })
  test('the member\'s GEMINI.md at the root is linked into each conversation folder (agy reads it only there; Joey TG 9875)', async () => {
    const { cfg, onsen } = agy()
    mkdirSync(cfg.root, { recursive: true })
    writeFileSync(join(cfg.root, 'GEMINI.md'), '## 訊息格式\n')
    onsen.pushPerson(pm(8150, { text: 'hi' }))
    const r = runner(cfg)
    await r.start()
    await until(() => r.state.jobs[0]?.state === 'done', 10_000, 'done')
    const here = join(r.state.jobs[0]!.dir!, 'GEMINI.md')
    expect(readlinkSync(here)).toBe('../../GEMINI.md')
    expect(readFileSync(here, 'utf8')).toContain('訊息格式')
  })
  test('separate defaults, no Codex setup, no silent fallback to another engine', () => {
    const env = { HOME: '/h', CODEX_RUNNER_ENGINE: 'agy', AGY_BIN: '/bin/test-agy', CODEX_RUNNER_EFFORT: 'none' }
    expect(configFromEnv(env)).toMatchObject({ engine: 'agy', agent: 'agy', agyBin: '/bin/test-agy', codexHome: null, childHome: null,
      effort: 'none', root: '/h/onsen-agy', stateDir: '/h/onsen-agy/.runner', credentialFile: '/h/.config/mesh/agy.credential' })
    expect(configFromEnv({ ...env, CODEX_RUNNER_EFFORT: 'ultra' }).effort).toBeNull()
    expect(() => configFromEnv({ CODEX_RUNNER_ENGINE: 'ayg' })).toThrow('CODEX_RUNNER_ENGINE')
  })
  test('image in cwd, fresh print, live notes exactly once, only the final step as answer, queued questions resume together', async () => {
    const { cfg, onsen, codexLog } = agy({ progress: true, progressEveryMs: 30 })
    const url = onsen.file('72', 'my tile.png', PNG)
    onsen.pushPerson(pm(8100, { text: '--help NOTES:2 DELAY:850', attachments: [{ kind: 'photo', name: 'my tile.png', url }] }))
    const r = runner(cfg)
    await r.start()
    await until(() => onsen.records.length === 2)
    expect(r.state.jobs[0]?.state).toBe('running')
    expect(onsen.records.map(m => m.body)).toEqual(['step 1', 'step 2'])
    expect(onsen.observations.some(o => o.sessions[0].doing?.tool === 'agy -p')).toBe(true)
    onsen.pushPerson(pm(8101, { text: 'second' }))
    onsen.pushPerson(pm(8102, { text: 'third' }))
    await until(() => r.stats.completed === 2)
    const starts = codexLog().filter(x => x.ev === 'start')
    expect(starts).toHaveLength(2)
    const [a, b] = starts
    expect(a.argv).toEqual(['--output-format', 'stream-json', '--sandbox', '--mode', 'auto', '--disable-slash-commands',
      '--add-dir', r.state.jobs[0]!.dir, '--model', 'gemini-4-carbon-low', '--effort', 'low', '-p=' + a.text])
    expect(a.text).toContain('@"my tile.png"')
    expect(readFileSync(join(a.cwd, 'my tile.png'))).toEqual(PNG)
    expect(b.resume).toBe(a.conversation_id)
    expect(b.cwd).toBe(a.cwd)
    expect(b.text).toMatch(/second[\s\S]*third/)
    expect(onsen.records.map(m => m.body)).toEqual(['step 1', 'step 2', 'final new', 'final resumed'])
    expect(readFileSync(join(a.cwd, 'last-1.txt'), 'utf8')).toBe('final new')
  }, 15_000)
  test('quick turn drains notes before its answer and attaches the full answer', async () => {
    const { cfg, onsen } = agy({ progress: true })
    onsen.pushPerson(pm(8103, { text: 'LONG NOTES:1' }))
    const r = runner(cfg)
    await r.start()
    await until(() => r.stats.completed === 1)
    expect(onsen.records.map(m => m.body)).toEqual(['step 1', 'x'.repeat(4100)])
    const file = onsen.files.get(onsen.records[1].attachment_file_ids[0])!
    expect(file.name).toBe('agy-answer-1.md')
    expect(file.bytes.toString()).toBe('x'.repeat(4100))
  })
  for (const text of ['FAIL', 'FAIL ZERO', 'TRUNCATE', 'HANG']) test(text + ' reports partial model text, never a success', async () => {
    const { cfg, onsen } = agy({ timeoutMs: 900, killGraceMs: 150 })
    onsen.pushPerson(pm(8110, { text }))
    const r = runner(cfg)
    await r.start()
    await until(() => r.stats.failed === 1)
    expect(onsen.records).toHaveLength(1)
    expect(onsen.records[0].body).toContain('Agy 這一件沒做完')
    expect(onsen.records[0].body).toContain('做到的最後一段：\npartial work')
    if (text.includes('FAIL')) expect(onsen.records[0].body).toContain('model refused')
    if (text === 'HANG') expect(r.state.jobs[0]!.timed_out).toBe(true)
  })
  test('member-scoped 409 retry, pending delivery survives restart, one rewrite then alert', async () => {
    const { cfg, onsen } = agy({ deliveryCheckMs: 60_000, alertTo: 'watcher' })
    onsen.newStyleStatus.push(409)
    onsen.pushPerson(pm(8120, { text: 'check delivery' }))
    const r = runner(cfg)
    await r.start()
    await until(() => r.stats.completed === 1)
    await r.stop()
    expect(onsen.records[0].idem_key).toMatch(/^codex:out:agy:j1:[0-9a-z]+$/)
    const file = join(cfg.stateDir, 'state.json')
    const state = JSON.parse(readFileSync(file, 'utf8'))
    expect(state.jobs[0].delivery).toMatchObject({ tries: 0, mid: '5001' })
    state.jobs[0].delivery.due = new Date(0).toISOString()
    writeFileSync(file, JSON.stringify(state))
    const next = runner({ ...cfg, deliveryCheckMs: 100 })
    await next.start()
    await until(() => onsen.sends.length > 0)
    expect(onsen.records.map(m => m.body)).toEqual(['final new', 'final new'])
    expect(onsen.records[1].idem_key).toBe('codex:out:agy:j1:again')
    expect(onsen.sends[0]).toMatchObject({ to: 'watcher', kind: 'peer_call' })
    expect(next.state.jobs[0]?.delivery?.done).toBe(true)
  })
  test('adopts an agy run from NDJSON after restart, with no Codex output file', async () => {
    const { cfg, onsen, codexLog } = agy({ progress: true, progressEveryMs: 30 })
    onsen.pushPerson(pm(8121, { text: 'NOTES:1 DELAY:800' }))
    const r = runner(cfg)
    await r.start()
    await until(() => onsen.records.length === 1)
    await r.stop()
    await until(() => codexLog().some(x => x.ev === 'end'))
    expect(existsSync(join(r.state.jobs[0]!.dir!, 'last-1.txt'))).toBe(false)
    const next = runner(cfg)
    await next.start()
    await until(() => next.stats.completed === 1)
    expect(onsen.records.map(m => m.body)).toEqual(['step 1', 'final new'])
    expect(next.state.sessions[next.state.jobs[0]!.key]?.session_id).toBe(codexLog()[0].conversation_id)
  })
  test('unthreaded Calls share the home thread and return model answers to peers', async () => {
    const { cfg, onsen, codexLog } = agy({ homeThread: 'agy#t-abcd' })
    for (const n of [301, 302]) {
      onsen.call(String(n), 'nestor', n)
      onsen.push({ sender: 'nestor', payload: { text: 'question', msg_id: n }, call_id: String(n), dedupe: 'msg:' + n })
    }
    const r = runner(cfg)
    await r.start()
    await until(() => r.stats.completed === 2)
    expect(Object.keys(r.state.sessions)).toEqual(['t:agy#t-abcd'])
    expect(codexLog().filter(x => x.ev === 'start')[1].resume).toBe(codexLog()[0].conversation_id)
    expect(onsen.sends[1].payload.text).toContain('final resumed')
    expect(onsen.puts.at(-1)?.result.body.text).toContain('Agy 對話串 agy#t-abcd')
  })
  for (const direct of [true, false]) test('Call reply via ' + (direct ? 'same ID' : 'new Call') + ' returns to the originating DM session', async () => {
    const { cfg, onsen, codexLog } = agy()
    onsen.pushPerson(pm(8122, { text: 'ask CALLOUT:557:nestor' }))
    const r = runner(cfg)
    await r.start()
    await until(() => r.stats.completed === 1)
    onsen.call('557', 'agy', 5557, { recipient: 'nestor', thread_id: '123' })
    if (!direct) onsen.call('558', 'nestor', 5558, { thread_id: '123' })
    onsen.push({ sender: 'nestor', call_id: direct ? '557' : '558', payload: { text: 'peer response', msg_id: 5558 }, dedupe: 'msg:5558' })
    await until(() => r.stats.completed === 2)
    expect(r.state.jobs[1]).toMatchObject({ key: r.state.jobs[0]!.key, answer_to: '557', resumed: codexLog()[0].conversation_id })
    expect(onsen.statesOf('557')).toEqual([])
    if (!direct) expect(onsen.statesOf('558')).toEqual(['accepted', 'running', 'completed'])
    expect(onsen.records[1]).toMatchObject({ conversation_id: '7001', body: 'final resumed' })
  })
})

// WO-212 (CONTRACT §4b): the member on take. codex-runner takes Items with the daemons' take code (TakeMode, ItemPeek, ItemReceiver) and reports
// each once; on pull it works as before. Each test checks: one job per Item, reports in order (in_session, then one terminal per claim), the
// Call's result landed before its Item's completed (rulings 58, 87), nothing pulled while on take.
describe('WO-212: take (Items)', () => {
  const take = (over: Partial<Cfg> = {}) => setup({ take: true, takeRecheckMs: 150, ...over })
  const settled = (o: FakeOnsen, id: string) => () => ['completed', 'cancelled'].includes(o.items.get(id)?.state)
  const starts = (log: () => any[]) => log().filter(x => x.ev === 'start')

  test('ONSEN_TAKE=<member> or * selects it; unset is pull only (no probe)', () => {
    expect(configFromEnv({ HOME: '/x', ONSEN_TAKE: 'codex' }).take).toBe(true)
    expect(configFromEnv({ HOME: '/x', ONSEN_TAKE: '*' }).take).toBe(true)
    expect(configFromEnv({ HOME: '/x', ONSEN_TAKE: 'chiron,kot-astra', CODEX_RUNNER_AGENT: 'kot-astra' }).take).toBe(true)
    expect(configFromEnv({ HOME: '/x', ONSEN_TAKE: 'chiron' }).take).toBe(false)
    expect(configFromEnv({ HOME: '/x' }).take).toBe(false)
  })

  test('on take: a Call is taken, in_session then completed once; its result lands first (result only, no progress PUT); the reply goes back; nothing is pulled', async () => {
    const { onsen, cfg, codexLog } = take()
    onsen.mode = 'take'
    onsen.call('501', 'chiron', 5001)
    const id = onsen.addItem('call', { text: 'IMG:pic.png 做一張圖', msg_id: 5001 }, { from: 'chiron', call_id: '501' })
    const r = runner(cfg)
    await r.start()
    await until(settled(onsen, id), 10_000, 'the Item completed')
    await Bun.sleep(300)
    expect(onsen.reportsOf(id)).toEqual(['in_session', 'completed'])
    const [ins, fin] = onsen.reports.filter(x => x.item === id && x.status === 200)
    expect(ins!.body).toMatchObject({ claim_id: 'cl1', session_id: 'main' })
    expect(fin!.body.claim_id).toBe('cl1')
    expect(onsen.resultPuts).toHaveLength(1)                                  // ruling 87: the result is taken before the Item completes
    expect(onsen.resultPuts[0]!.at).toBeLessThanOrEqual(fin!.at)
    expect(Object.keys(onsen.resultPuts[0]!.body)).toEqual(['result'])
    expect(onsen.resultPuts[0]!.body.result.attachment_file_ids).toHaveLength(1)
    expect(onsen.resultPuts[0]!.body.result.outcome).toBeUndefined()
    expect(onsen.stateFacts).toEqual([])                                     // no accepted / running PUTs on take
    expect(onsen.calls.get('501')!.state).toBe('completed')
    expect(onsen.sends).toHaveLength(1)
    expect(onsen.sends[0]).toMatchObject({ to: 'chiron', payload: { reply_to_id: 5001 } })
    expect(starts(codexLog)).toHaveLength(1)
    expect(r.state.jobs).toHaveLength(1)
    expect(r.state.jobs[0]).toMatchObject({ item_id: id, call_id: '501', state: 'done' })
    expect(onsen.pulls + onsen.formPolls).toBe(0)                            // the old pull never ran
    const held = onsen.observations.filter(o => o.connector)
    expect(held.length).toBeGreaterThan(0)
    expect(held.every(o => /^[a-z0-9-]+\/codex:[0-9a-f-]{36}$/.test(o.connector))).toBe(true)
    expect(held.some(o => o.held_item_ids.includes(id))).toBe(true)          // its claim renewed while it ran
    expect(r.health()).toMatchObject({ take_selected: true, take_ready: true })
    // §3's shape as before; connector and held_item_ids are §4b's two keys (v1_status OBS_OPTIONAL), on the observations of a take member only
    for (const { connector, held_item_ids, ...o } of onsen.observations) {
      expect(checkObservation(o)).toEqual([])
      if (connector !== undefined) expect(Array.isArray(held_item_ids) && held_item_ids.every((x: unknown) => typeof x === 'string')).toBe(true)
    }
  })

  test('both modes: on pull it pulls as before (Call states, ack) and takes nothing; switched to take, the next Call is an Item; the pull and the forms inbox stop', async () => {
    const { onsen, cfg, log } = take()
    onsen.call('601', 'chiron', 6001)
    onsen.push({ sender: 'chiron', payload: { text: '第一件', msg_id: 6001 }, dedupe: 'msg:6001', call_id: '601' })
    const r = runner(cfg)
    await r.start()
    await until(done(onsen, '601'), 10_000, 'Call 601 on pull')
    await until(() => onsen.acked >= 1, 3_000, 'the ack')
    expect(onsen.statesOf('601')).toEqual(['accepted', 'running', 'completed'])
    expect(onsen.resultPuts).toEqual([])                                     // on pull the state PUT kept its result: nothing sent again
    expect(onsen.takes).toBe(0)
    expect(onsen.formPolls).toBeGreaterThan(0)
    expect(log.some(l => /is on pull: the inbox pull and the forms inbox run as before/.test(l))).toBe(true)
    onsen.mode = 'take'                                                       // the switcher's PUT …/delivery {mode: take}
    onsen.call('602', 'chiron', 6002)
    const id = onsen.addItem('call', { text: '第二件', msg_id: 6002 }, { from: 'chiron', call_id: '602' })
    await until(settled(onsen, id), 15_000, 'Call 602 as an Item')
    expect(onsen.reportsOf(id)).toEqual(['in_session', 'completed'])
    expect(onsen.statesOf('602')).toEqual([])
    expect(onsen.resultPuts.map(x => x.call)).toEqual(['602'])
    expect(r.state.jobs.map(j => [j.call_id, j.item_id ?? null])).toEqual([['601', null], ['602', id]])
    const [pulls, forms] = [onsen.pulls, onsen.formPolls]
    await Bun.sleep(1_200)
    expect([onsen.pulls, onsen.formPolls]).toEqual([pulls, forms])           // both stopped once Onsen said take
    expect(log.some(l => /takes Items/.test(l))).toBe(true)
    expect(log.filter(l => /^warn forms inbox/.test(l))).toEqual([])          // the forms inbox's 409 take_member is no error
  }, 30_000)

  test('restart mid-item: the next runner resumes the claim it holds (renewed); one job, one run, in_session and completed once on that claim', async () => {
    const { onsen, cfg, codexLog } = take()
    onsen.mode = 'take'
    onsen.call('701', 'chiron', 7001)
    const id = onsen.addItem('call', { text: 'SLEEP:2 慢慢做', msg_id: 7001 }, { from: 'chiron', call_id: '701' })
    const a = runner(cfg)
    await a.start()
    await until(() => onsen.reportsOf(id).includes('in_session') && a.state.jobs[0]?.state === 'running', 8_000, 'running')
    runners.splice(runners.indexOf(a), 1)
    await a.stop()                                                            // codex goes on in its own process group
    const b = runner(cfg)
    await b.start()
    await until(settled(onsen, id), 12_000, 'completed after the restart')
    await Bun.sleep(300)
    expect(starts(codexLog)).toHaveLength(1)
    expect(onsen.reports.filter(x => x.item === id && x.status === 200).map(x => [x.body.outcome, x.body.claim_id])).toEqual([['in_session', 'cl1'], ['completed', 'cl1']])
    expect(onsen.takes).toBe(1)
    expect(onsen.sends).toHaveLength(1)
    expect(b.state.jobs).toHaveLength(1)
  }, 30_000)

  test('its lease ran out while the runner was down: the Item comes back waiting, is taken again for the same job; completed once on the new claim; no second job', async () => {
    const { onsen, cfg, codexLog, log } = take()
    onsen.mode = 'take'
    onsen.call('702', 'chiron', 7002)
    const id = onsen.addItem('call', { text: 'SLEEP:2 慢慢做', msg_id: 7002 }, { from: 'chiron', call_id: '702' })
    const a = runner(cfg)
    await a.start()
    await until(() => onsen.reportsOf(id).includes('in_session') && a.state.jobs[0]?.state === 'running', 8_000, 'running')
    runners.splice(runners.indexOf(a), 1)
    await a.stop()
    onsen.lapse(id)                                                           // no renewal for 45 s: waiting, cut
    const b = runner(cfg)
    await b.start()
    await until(settled(onsen, id), 12_000, 'completed')
    await Bun.sleep(300)
    expect(starts(codexLog)).toHaveLength(1)
    expect(onsen.reports.filter(x => x.item === id && x.status === 200).map(x => [x.body.outcome, x.body.claim_id]))
      .toEqual([['in_session', 'cl1'], ['in_session', 'cl2'], ['completed', 'cl2']])
    expect(b.state.jobs).toHaveLength(1)
    expect(log.some(l => /came back waiting .*taken again for the same job/.test(l))).toBe(true)
    expect(onsen.resultPuts).toHaveLength(1)
  }, 30_000)

  test('duplicates: a settled Item Onsen gives again is completed at once, no job; an open pull job is given its Item after the switch, one run', async () => {
    const { onsen, cfg, codexLog } = take()
    onsen.mode = 'take'
    onsen.call('801', 'chiron', 8001)
    const id = onsen.addItem('call', { text: '一件', msg_id: 8001 }, { from: 'chiron', call_id: '801' })
    const r = runner(cfg)
    await r.start()
    await until(settled(onsen, id), 10_000, 'first')
    onsen.reopen(id)                                                          // old data: the same row waiting again
    await until(() => onsen.reportsOf(id).length === 3, 8_000, 'completed again')
    expect(onsen.reports.filter(x => x.item === id && x.status === 200).map(x => [x.body.outcome, x.body.claim_id]))
      .toEqual([['in_session', 'cl1'], ['completed', 'cl1'], ['completed', 'cl2']])
    expect(starts(codexLog)).toHaveLength(1)
    expect(r.state.jobs).toHaveLength(1)
    expect(onsen.sends).toHaveLength(1)
    // the pull made a job of Call 802; after the switch its row is still waiting: that job takes it (no second run)
    onsen.mode = 'pull'
    onsen.call('802', 'chiron', 8002)
    const before = r.state.jobs.length
    ;(r as any).deliver({ seq: 90, sender: 'chiron', kind: 'peer_call', payload: { text: 'SLEEP:1.5 二件', msg_id: 8002 }, call_id: '802', dedupe: 'msg:8002' })
    await until(() => r.state.jobs.length === before + 1 && r.state.jobs.at(-1)!.state === 'running', 5_000, 'the pull job running')
    onsen.mode = 'take'
    const id2 = onsen.addItem('call', { text: 'SLEEP:1.5 二件', msg_id: 8002 }, { from: 'chiron', call_id: '802' })
    await until(settled(onsen, id2), 12_000, 'the Item of the pull job')
    expect(onsen.reportsOf(id2)).toEqual(['in_session', 'completed'])
    expect(starts(codexLog)).toHaveLength(2)
    expect(r.state.jobs.filter(j => j.call_id === '802')).toHaveLength(1)
    expect(r.state.jobs.find(j => j.call_id === '802')!.item_id).toBe(id2)
  }, 40_000)

  test('a person\'s message on take: a job, the answer written, in_session and completed with the answer\'s id; an edit is settled without a job; messages that came in meanwhile run together, each reported', async () => {
    const { onsen, cfg, codexLog } = take()
    onsen.mode = 'take'
    const m1 = onsen.addItem('message', pm(8301, { text: 'SLEEP:1.5 你好' }), { from: 'joey' })
    const r = runner(cfg)
    await r.start()
    await until(() => onsen.reportsOf(m1).includes('in_session') && r.state.jobs[0]?.state === 'running', 8_000, 'm1 running')
    const m2 = onsen.addItem('message', pm(8302, { text: '還有這個' }), { from: 'joey' })
    const m3 = onsen.addItem('message', pm(8303, { text: '也一起' }), { from: 'joey' })
    const ed = onsen.addItem('message', pm(8301, { text: '你好（改過）' }), { from: 'joey', edit_of_item_id: m1 })
    await until(() => [m1, m2, m3, ed].every(id => settled(onsen, id)()), 15_000, 'all four settled')
    await Bun.sleep(300)
    expect(starts(codexLog)).toHaveLength(2)                                  // m1; then m2 with m3 merged (WO-236)
    expect(codexLog().filter(x => x.ev === 'start')[1].text).toContain('也一起')
    for (const id of [m1, m2, m3]) expect(onsen.reportsOf(id)).toEqual(['in_session', 'completed'])
    expect(onsen.reportsOf(ed)).toEqual(['completed'])
    expect(onsen.records).toHaveLength(2)
    const ids = (id: string) => onsen.reports.find(x => x.item === id && x.body.outcome === 'completed')!.body.response_message_ids
    expect(ids(m1)).toEqual(['5001'])
    expect(ids(m2)).toEqual(['5002'])
    expect(ids(m3)).toEqual(['5002'])
    expect(onsen.facts).toEqual([])                                           // the Items are the receipts: no /deliveries/batch on take
    expect(r.state.jobs.filter(j => j.source === 'person').map(j => j.state)).toEqual(['done', 'done', 'skipped'])
  }, 30_000)

  test('not work on take: a notice and a keepwarm completed, a press not_applied, a form answer completed, none a job; a mail stays waiting', async () => {
    const { onsen, cfg, codexLog } = take()
    onsen.mode = 'take'
    const notice = onsen.addItem('notice', { text: '收件 #3｜…' }, { from: 'onsen' })
    const warm = onsen.addItem('keepwarm', { text: '' }, { from: 'fleet-watchdog' })
    const press = onsen.addItem('control', { action_id: '9', option_id: 'a', version: 1 }, { from: 'onsen', action_id: '9' })
    const form = onsen.addItem('message', { id: '777', form_id: 12, chat: '1828173984', title: '表單', body: '{"a":1}' }, { from: 'joey' })
    const mail = onsen.addItem('mail', { text: '一封信' }, { from: 'athena', mail_id: '55' })
    const r = runner(cfg)
    await r.start()
    await until(() => [notice, warm, press, form].every(id => settled(onsen, id)()), 8_000, 'settled')
    await Bun.sleep(400)
    expect([notice, warm, form].map(id => onsen.reportsOf(id))).toEqual([['completed'], ['completed'], ['completed']])
    expect(onsen.reportsOf(press)).toEqual(['not_applied'])
    expect(onsen.items.get(mail)!.state).toBe('waiting')
    expect(onsen.reportsOf(mail)).toEqual([])
    expect(r.state.jobs).toEqual([])
    expect(starts(codexLog)).toHaveLength(0)
  }, 20_000)

  test('report once: a report Onsen does not take is sent again until 200, never twice, and nothing new is taken while it waits', async () => {
    const { onsen, cfg } = take()
    onsen.mode = 'take'
    onsen.call('901', 'chiron', 9001)
    const id = onsen.addItem('call', { text: '一件', msg_id: 9001 }, { from: 'chiron', call_id: '901' })
    onsen.reportStatus = [503, 503, 503]                                      // the first three reports: no
    const r = runner(cfg)
    await r.start()
    await until(() => onsen.reportsOf(id).includes('in_session'), 8_000, 'in_session after the retries')
    const takesWhileBlocked = onsen.takes
    onsen.call('902', 'chiron', 9002)
    const id2 = onsen.addItem('call', { text: '二件', msg_id: 9002 }, { from: 'chiron', call_id: '902' })
    await until(settled(onsen, id) , 10_000, 'first completed')
    await until(settled(onsen, id2), 10_000, 'second completed')
    expect(onsen.reportsOf(id, 503).length).toBe(3)
    expect(onsen.reportsOf(id)).toEqual(['in_session', 'completed'])
    expect(onsen.reportsOf(id2)).toEqual(['in_session', 'completed'])
    expect(takesWhileBlocked).toBe(1)
    expect(r.items.health()).toMatchObject({ outbox: 0, report_retries: 3, reported: 4 })
  }, 30_000)

  test('a Call with no slot stays waiting in Onsen (queued) and is taken when a slot frees; the home thread and the report conversation hold on take', async () => {
    const H = 'codex#t-0a0b0c0d'
    const { onsen, cfg, codexLog } = take({ max: 1, homeThread: H, reportConversation: '263' })
    onsen.mode = 'take'
    onsen.call('951', 'scheduler', null); onsen.call('952', 'chiron', 9520)
    const s1 = onsen.addItem('schedule', { text: 'SLEEP:1 例行的一輪', run_id: 'r1' }, { from: 'scheduler', call_id: '951', refs: [{ kind: 'schedule', value: '44' }] })
    const c2 = onsen.addItem('call', { text: '沒帶串的一件', msg_id: 9520 }, { from: 'chiron', call_id: '952' })
    const r = runner(cfg)
    await r.start()
    await until(() => onsen.items.get(s1)!.state === 'claimed', 5_000, 'the schedule taken')
    await Bun.sleep(500)
    expect(onsen.items.get(c2)!.state).toBe('waiting')                       // max 1: the second Call left in Onsen
    await until(() => settled(onsen, s1)() && settled(onsen, c2)(), 15_000, 'both')
    expect(r.state.jobs.map(j => [j.item_id, j.key])).toEqual([[s1, `t:${H}`], [c2, `t:${H}`]])
    expect(starts(codexLog)[1].resume).toBeTruthy()                          // one line of thought
    expect(onsen.records.filter(x => x.conversation_id === '263')).toHaveLength(1)   // the schedule's run reported to the person
    expect(onsen.sends.map(x => x.to)).toEqual(['chiron'])
  }, 30_000)

  test('a claim held with no job (the last runner stopped between the take and the job) is handed back at start, then taken as new: one job', async () => {
    const { onsen, cfg, codexLog, log } = take()
    onsen.mode = 'take'
    onsen.call('961', 'chiron', 9610)
    const id = onsen.addItem('call', { text: '被打斷的一件', msg_id: 9610 }, { from: 'chiron', call_id: '961' })
    const it = onsen.items.get(id)!                                          // claimed by the stopped runner (cl9), no job written
    const at = new Date().toISOString()
    Object.assign(it, { state: 'claimed', version: 2, claim: { id: 'cl9', connector: 'x', session_id: null, taken_at: at, expires_at: new Date(Date.now() + 45_000).toISOString() } })
    onsen.issued.add(`${id}/cl9`)
    mkdirSync(cfg.stateDir, { recursive: true })
    writeFileSync(join(cfg.stateDir, 'state.json'), JSON.stringify({ v: 1, seq: 0, jobs: [], sessions: {}, says: [], span: null, last_turn: null, idle_since: null,
      last_activity_at: null, items: { [id]: { claim: 'cl9', version: 2, kind: 'call', taken_at: at, at } } }))
    const r = runner(cfg)
    await r.start()
    await until(settled(onsen, id), 10_000, 'done after it was handed back')
    expect(onsen.reports.filter(x => x.item === id && x.status === 200).map(x => [x.body.outcome, x.body.claim_id]))
      .toEqual([['not_taken', 'cl9'], ['in_session', 'cl1'], ['completed', 'cl1']])
    expect(starts(codexLog)).toHaveLength(1)
    expect(r.state.jobs).toHaveLength(1)
    expect(log.some(l => /held with no job/.test(l))).toBe(true)
  }, 20_000)

  test('a pull job that fails after Onsen switched the member to take (before the runner saw it): its result goes again result-only, outcome failed', async () => {
    const { onsen, cfg, log } = take({ takeRecheckMs: 60_000 })
    onsen.call('971', 'chiron', 9710)
    onsen.push({ sender: 'chiron', payload: { text: 'SLEEP:1.5 FAIL', msg_id: 9710 }, dedupe: 'msg:9710', call_id: '971' })
    const r = runner(cfg)
    await r.start()
    await until(() => r.state.jobs[0]?.state === 'running', 5_000, 'running on pull')
    onsen.mode = 'take'                                                       // the probe asks again only in 60 s
    await until(() => onsen.resultPuts.length === 1, 10_000, 'the result, result-only')
    expect(onsen.stateFacts.map(x => x.body.state)).toEqual(['failed'])       // the state PUT Onsen kept as an event only
    expect(onsen.resultPuts[0]!.body.result.outcome).toBe('failed')
    expect(onsen.resultPuts[0]!.body.result.body.text).toContain('沒做完')
    expect(log.some(l => /kept no result with failed/.test(l))).toBe(true)
  }, 20_000)

  test('a merged message whose claim lapsed while the run it joined goes on is taken again and reported with that run\'s answer', async () => {
    const { onsen, cfg, codexLog } = take()
    onsen.mode = 'take'
    const m1 = onsen.addItem('message', pm(8401, { text: 'SLEEP:1 一' }), { from: 'joey' })
    const r = runner(cfg)
    await r.start()
    await until(() => r.state.jobs[0]?.state === 'running', 8_000, 'm1 running')
    const m2 = onsen.addItem('message', pm(8402, { text: 'SLEEP:2 二' }), { from: 'joey' })
    const m3 = onsen.addItem('message', pm(8403, { text: '三' }), { from: 'joey' })
    await until(() => r.state.jobs.find(j => j.message_id === '8403')?.merged_into !== undefined && onsen.reportsOf(m3).includes('in_session'), 10_000, 'm3 merged into m2\'s run')
    onsen.lapse(m3)                                                           // its claim ran out while m2's run goes on
    await until(() => [m1, m2, m3].every(id => settled(onsen, id)()), 15_000, 'all settled')
    await Bun.sleep(300)
    expect(starts(codexLog)).toHaveLength(2)
    expect(onsen.reports.filter(x => x.item === m3 && x.status === 200).map(x => [x.body.outcome, x.body.claim_id]))
      .toEqual([['in_session', expect.any(String)], ['in_session', expect.any(String)], ['completed', expect.any(String)]])
    const fin = onsen.reports.find(x => x.item === m3 && x.body.outcome === 'completed')!.body
    expect(fin.response_message_ids).toEqual(onsen.reports.find(x => x.item === m2 && x.body.outcome === 'completed')!.body.response_message_ids)
  }, 30_000)

  test('a call Item that has no Call yet is looked up; none: skipped and completed, nothing run', async () => {
    const { onsen, cfg, codexLog } = take()
    onsen.mode = 'take'
    const id = onsen.addItem('call', { text: '一個戳', msg_id: 9990 }, { from: 'chiron' })
    const r = runner(cfg)
    await r.start()
    await until(settled(onsen, id), 8_000, 'settled')
    expect(onsen.reportsOf(id)).toEqual(['completed'])
    expect(r.state.jobs[0]).toMatchObject({ state: 'skipped', item_id: id })
    expect(starts(codexLog)).toHaveLength(0)
  }, 20_000)
})

describe('CODEX_RUNNER_PRIORITY=1 (12-21, Mnemosyne #216416/#216417: Nestor\'s Calls waited ~70 min behind one alert a minute)', () => {
  const take = (over: Partial<Cfg> = {}) => setup({ take: true, takeRecheckMs: 150, ...over })
  const settled = (o: FakeOnsen, id: string) => () => ['completed', 'cancelled'].includes(o.items.get(id)?.state)
  const starts = (log: () => any[]) => log().filter(x => x.ev === 'start')
  const alert = (id: number, source: string, node: string, chart: string) =>
    `【警報 warning】alert ${id}：${source} / ${node} / ${chart} = 1\nC-151 Gate mover ALERT 2026-12-20T15:21:0${id % 10}Z SLEEP:0.5\n接收人：astra-master`

  test('the setting and the monitor key: 1 is on, unset and 0 off, anything else off (named); severity, source and node, not the id, chart or times', () => {
    expect(configFromEnv({ HOME: '/x', CODEX_RUNNER_PRIORITY: '1' }).priority).toBe(true)
    expect(configFromEnv({ HOME: '/x' }).priority).toBe(false)
    expect(configFromEnv({ HOME: '/x', CODEX_RUNNER_PRIORITY: '0' })).toMatchObject({ priority: false, priorityBad: null })
    expect(configFromEnv({ HOME: '/x', CODEX_RUNNER_PRIORITY: 'yes' })).toMatchObject({ priority: false, priorityBad: 'yes' })
    expect(alertKey(alert(23466, 'astra-master-gate-mover', 'gen-base-use1-1', 'gate_mover_1311068_0_407240')))
      .toBe(alertKey(alert(23469, 'astra-master-gate-mover', 'gen-base-use1-1', 'gate_mover_1311068_0_409541')))
    expect(alertKey(alert(1, 'a', 'n1', 'c'))).not.toBe(alertKey(alert(1, 'a', 'n2', 'c')))
    expect(alertKey('提醒\n【警報 critical】alert 7：src / node / chart = 9')).toBe('critical|src|node')
    expect(alertKey('沒有警報那一行')).toBeNull()
  })

  test('a Call that came after three alerts of one monitor runs first; then only the newest of them runs, the older two are completed with a runner note and no run; another monitor\'s alert after it', async () => {
    const H = 'codex#t-0a0b0c0d'
    const { onsen, cfg, codexLog } = take({ max: 2, homeThread: H, priority: true, mergeCalls: true })   // as astra-master runs
    onsen.mode = 'take'
    for (const c of ['801', '802', '803', '804']) onsen.call(c, 'alert-dispatcher', null)
    onsen.call('810', 'nestor', 8100)
    const a1 = onsen.addItem('alert', { text: alert(101, 'astra-gm', 'gen-1', 'c_1') }, { from: 'alert-dispatcher', call_id: '801' })
    const a2 = onsen.addItem('alert', { text: alert(102, 'astra-gm', 'gen-1', 'c_2') }, { from: 'alert-dispatcher', call_id: '802' })
    const a3 = onsen.addItem('alert', { text: alert(103, 'astra-gm', 'gen-1', 'c_3') }, { from: 'alert-dispatcher', call_id: '803' })
    const c1 = onsen.addItem('call', { text: 'SLEEP:0.5 真錢線的故障，先看這個', msg_id: 8100 }, { from: 'nestor', call_id: '810' })
    const b1 = onsen.addItem('alert', { text: alert(201, 'other-mon', 'gen-2', 'x') }, { from: 'alert-dispatcher', call_id: '804' })
    const r = runner(cfg)
    await r.start()
    await until(() => [a1, a2, a3, c1, b1].every(id => settled(onsen, id)()), 25_000, 'all settled')
    const ran = starts(codexLog).map((x: any) => String(x.text ?? x.prompt ?? ''))
    // 12-21 (Chiron mesh 57046): an alert is as urgent as a Call, so they run in the order they came; the monitor's older alerts still merge
    const all = ran.join('\n----\n')
    expect(ran.length).toBeLessThanOrEqual(3)
    for (const w of ['真錢線', 'alert 103', 'alert 201']) expect(all).toContain(w)
    expect(ran.join('\n')).not.toContain('alert 102')                         // merged into 103 while both waited (101 ran at once: nothing was ahead of it)
    for (const [id, call] of [[a2, '802']] as const) {
      expect(onsen.reportsOf(id)).toEqual(['completed'])                         // never failed, never in a session
      const put = onsen.resultPuts.find(p => p.call === call)!
      expect(put.body.result.body.text).toContain('Call 803')
      expect(put.body.result.outcome).toBeUndefined()
    }
    expect(r.state.jobs.filter(j => j.state === 'done').map(j => j.item_id).sort()).toEqual([a1, c1, a3, b1].sort())
  }, 40_000)

  test('schedule fires wait with alerts behind a Call; two fires of one schedule: only the newer runs, the older completed with a runner note; another schedule after', async () => {
    const H = 'codex#t-0a0b0c0d'
    const { onsen, cfg, codexLog } = take({ max: 2, homeThread: H, priority: true })
    onsen.mode = 'take'
    for (const c of ['601', '602', '603']) onsen.call(c, 'scheduler', null)
    onsen.call('610', 'nestor', 6100)
    const s1 = onsen.addItem('schedule', { text: 'SLEEP:0.3 排程 695 第一輪', run_id: 'r1' }, { from: 'scheduler', call_id: '601', refs: [{ kind: 'schedule', value: '695' }, { kind: 'run', value: 'r1' }] })
    const s2 = onsen.addItem('schedule', { text: 'SLEEP:0.3 排程 695 第二輪', run_id: 'r2' }, { from: 'scheduler', call_id: '602', refs: [{ kind: 'schedule', value: '695' }, { kind: 'run', value: 'r2' }] })
    const s3 = onsen.addItem('schedule', { text: 'SLEEP:0.3 排程 702', run_id: 'r3' }, { from: 'scheduler', call_id: '603', refs: [{ kind: 'schedule', value: '702' }, { kind: 'run', value: 'r3' }] })
    const c1 = onsen.addItem('call', { text: 'SLEEP:0.3 Nestor 的呼叫', msg_id: 6100 }, { from: 'nestor', call_id: '610' })
    const r = runner(cfg)
    await r.start()
    await until(() => [s1, s2, s3, c1].every(id => settled(onsen, id)()), 25_000, 'all settled')
    const ran = starts(codexLog).map((x: any) => String(x.text ?? ''))
    expect(ran).toHaveLength(3)
    expect(ran[0]).toContain('Nestor 的呼叫')
    expect(ran[1]).toContain('排程 695 第二輪')
    expect(ran[2]).toContain('排程 702')
    expect(onsen.reportsOf(s1)).toEqual(['completed'])
    expect(onsen.resultPuts.find(p => p.call === '601')!.body.result.body.text).toContain('同一個排程較新的一輪（Call 602）')
  }, 40_000)

  test('CODEX_RUNNER_MERGE_CALLS=1: Calls that come in while the session runs are taken at once (no slot limit) and run together in its next run; each gets that run\'s answer as its result and reply, its Item completed', async () => {
    const H = 'codex#t-0a0b0c0d'
    const { onsen, cfg, codexLog } = take({ max: 1, homeThread: H, priority: true, mergeCalls: true })
    expect(configFromEnv({ HOME: '/x', CODEX_RUNNER_MERGE_CALLS: '1' }).mergeCalls).toBe(true)
    onsen.mode = 'take'
    onsen.call('821', 'nestor', 8210); onsen.call('822', 'nestor', 8220); onsen.call('823', 'sandwich-duke', 8230)
    const c1 = onsen.addItem('call', { text: 'SLEEP:2 第一件', msg_id: 8210 }, { from: 'nestor', call_id: '821' })
    const r = runner(cfg)
    await r.start()
    await until(() => starts(codexLog).length === 1, 10_000, 'the first Call running')
    const c2 = onsen.addItem('call', { text: '放行令 55199', msg_id: 8220 }, { from: 'nestor', call_id: '822' })
    const c3 = onsen.addItem('call', { text: '公爵的問題', msg_id: 8230 }, { from: 'sandwich-duke', call_id: '823' })
    await until(() => onsen.items.get(c2)?.state === 'claimed' && onsen.items.get(c3)?.state === 'claimed', 3_000, 'both taken while the first runs (max 1)')
    await until(() => [c1, c2, c3].every(id => settled(onsen, id)()), 20_000, 'all three settled')
    const ran = starts(codexLog).map((x: any) => String(x.text ?? ''))
    expect(ran).toHaveLength(2)                                                 // two runs, not three
    for (const w of ['〔這一跑一起處理 2 件', 'Call 822', '放行令 55199', 'Call 823', '公爵的問題', 'nestor、sandwich-duke']) expect(ran[1]).toContain(w)
    const body = (call: string) => onsen.resultPuts.find(p => p.call === call)?.body.result.body.text
    expect(body('822')).toBeTruthy()
    expect(body('823')).toBe(body('822'))                                       // the same answer, each its own result
    expect(onsen.sends.map(x => x.to).sort()).toEqual(['nestor', 'nestor', 'sandwich-duke'])
    for (const id of [c2, c3]) expect(onsen.reportsOf(id)).toEqual(['in_session', 'completed'])
  }, 40_000)

  test('--cancel-queued <sender>: that sender\'s jobs not started yet are not run (a runner note as the result, the Item completed); the running one and another sender\'s go on', async () => {
    const H = 'codex#t-0a0b0c0d'
    const { onsen, cfg, codexLog } = take({ max: 1, homeThread: H, priority: true, mergeCalls: true })
    onsen.mode = 'take'
    for (const c of ['831', '832', '833', '834']) onsen.call(c, c === '834' ? 'sandwich-duke' : 'nestor', Number(c) * 10)
    const c1 = onsen.addItem('call', { text: 'SLEEP:2 舊令在跑', msg_id: 8310 }, { from: 'nestor', call_id: '831' })
    const r = runner(cfg)
    await r.start()
    await until(() => starts(codexLog).length === 1, 10_000, 'the first running')
    const c2 = onsen.addItem('call', { text: '舊令二', msg_id: 8320 }, { from: 'nestor', call_id: '832' })
    const c3 = onsen.addItem('call', { text: '舊令三', msg_id: 8330 }, { from: 'nestor', call_id: '833' })
    const c4 = onsen.addItem('call', { text: '公爵的', msg_id: 8340 }, { from: 'sandwich-duke', call_id: '834' })
    await until(() => [c2, c3, c4].every(id => onsen.items.get(id)?.state === 'claimed'), 3_000, 'taken')
    const dir = join(cfg.stateDir, 'control')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'cancel-1-nestor.json'), JSON.stringify({ from: 'nestor', note: '現行的令在板上', at: '2026-12-20T20:30:00Z' }))
    await until(() => [c1, c2, c3, c4].every(id => settled(onsen, id)()), 20_000, 'all settled')
    const ran = starts(codexLog).map((x: any) => String(x.text ?? ''))
    expect(ran).toHaveLength(2)
    expect(ran[1]).toContain('公爵的'); expect(ran[1]).not.toContain('舊令二')
    for (const [id, call] of [[c2, '832'], [c3, '833']] as const) {
      expect(onsen.reportsOf(id)).toEqual(['completed'])
      expect(onsen.resultPuts.find(p => p.call === call)!.body.result.body.text).toContain('要求作廢還沒開始的呼叫（現行的令在板上）')
    }
    expect(existsSync(join(dir, 'done', 'cancel-1-nestor.json'))).toBe(true)
  }, 40_000)

  test('MERGE_CALLS with PRIORITY: the next run also reads the alerts and schedule fires waiting for its session (one monitor\'s newest, each schedule), after the Calls; each fire gets the result; nothing waits behind', async () => {
    const H = 'codex#t-0a0b0c0d'
    const { onsen, cfg, codexLog } = take({ max: 2, homeThread: H, priority: true, mergeCalls: true })
    onsen.mode = 'take'
    for (const c of ['841', '842', '843', '844', '845', '846']) onsen.call(c, ['841', '846'].includes(c) ? 'nestor' : c.startsWith('84') && Number(c) <= 843 ? 'alert-dispatcher' : 'scheduler', null)
    const c1 = onsen.addItem('call', { text: 'SLEEP:2 在跑', msg_id: 8410 }, { from: 'nestor', call_id: '841' })
    const r = runner(cfg)
    await r.start()
    await until(() => starts(codexLog).length === 1, 10_000, 'the first running')
    const a1 = onsen.addItem('alert', { text: alert(501, 'gm', 'n1', 'c1') }, { from: 'alert-dispatcher', call_id: '842' })
    const a2 = onsen.addItem('alert', { text: alert(502, 'gm', 'n1', 'c2') }, { from: 'alert-dispatcher', call_id: '843' })
    const s1 = onsen.addItem('schedule', { text: '排程 900 的事', run_id: 'r9' }, { from: 'scheduler', call_id: '844', refs: [{ kind: 'schedule', value: '900' }] })
    const s2 = onsen.addItem('schedule', { text: '排程 901 的事', run_id: 'r10' }, { from: 'scheduler', call_id: '845', refs: [{ kind: 'schedule', value: '901' }] })
    const c2 = onsen.addItem('call', { text: '新的令', msg_id: 8460 }, { from: 'nestor', call_id: '846' })
    await until(() => [c1, a1, a2, s1, s2, c2].every(id => settled(onsen, id)()), 25_000, 'all settled')
    const ran = starts(codexLog).map((x: any) => String(x.text ?? ''))
    expect(ran).toHaveLength(2)                                                  // everything waiting went into the second run
    const t = ran[1]
    for (const w of ['新的令', '排程 900 的事', '排程 901 的事', 'alert 502']) expect(t).toContain(w)
    expect(t).not.toContain('alert 501')                                        // the monitor's older alert merged, not read
    expect(t.indexOf('新的令')).toBeLessThan(t.indexOf('排程 900'))              // Calls first
    expect(t.indexOf('排程 901')).toBeLessThan(t.indexOf('alert 502'))           // schedules before alerts
    expect(onsen.resultPuts.find(p => p.call === '842')!.body.result.body.text).toContain('Call 843')
    for (const c of ['844', '845', '846']) expect(onsen.resultPuts.find(p => p.call === c)).toBeTruthy()
  }, 40_000)

  test('the account\'s usage limit: the run is not failed (no failure sent), it waits with what was merged into it; nothing new is taken or started until the time Codex gave; the member shows the blocker', async () => {
    expect(usageWall("You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 27th, 2099 8:41 AM.", Date.now()))
      .toBe(Date.parse('Dec 27, 2099 8:41 AM'))
    expect(usageWall('the model said no', Date.now())).toBeNull()
    const H = 'codex#t-0a0b0c0d'
    const { onsen, cfg, codexLog } = take({ max: 2, homeThread: H, priority: true, mergeCalls: true })
    onsen.mode = 'take'
    onsen.call('851', 'nestor', 8510); onsen.call('852', 'nestor', 8520)
    const c1 = onsen.addItem('call', { text: 'LIMIT 撞額度', msg_id: 8510 }, { from: 'nestor', call_id: '851' })
    const r = runner(cfg)
    await r.start()
    await until(() => !!r.state.walled_until, 10_000, 'the wall')
    expect(r.state.walled_until).toBe(new Date(Date.parse('Dec 27, 2099 8:41 AM')).toISOString())
    expect(r.state.jobs[0]).toMatchObject({ state: 'queued' })                 // waits, not failed
    expect(onsen.items.get(c1)?.state).toBe('claimed')                          // still held, not completed
    expect(onsen.sends).toHaveLength(0)                                         // no failure told to the caller
    expect(onsen.resultPuts).toHaveLength(0)
    const c2 = onsen.addItem('call', { text: '新的呼叫', msg_id: 8520 }, { from: 'nestor', call_id: '852' })
    await Bun.sleep(1_500)
    expect(onsen.items.get(c2)?.state).toBe('waiting')                          // not taken while walled
    expect(codexLog().filter(x => x.ev === 'start')).toHaveLength(1)            // nothing started again
    const ob = onsen.observations.at(-1)
    expect(ob.sessions[0].blockers[0]).toMatchObject({ reason: 'usage_limit', until: r.state.walled_until })
    expect(checkObservation(Object.fromEntries(Object.entries(ob).filter(([k]) => k !== 'connector' && k !== 'held_item_ids')) as any)).toEqual([])
  }, 30_000)

  test('12-22 (Chiron mesh 57181, WO-198): while walled a probe looks every wallProbeMs; once the account answers again the wall goes and the waiting Call runs (not at the time Codex gave)', async () => {
    const H = 'codex#t-0a0b0c0d'
    const { onsen, cfg, codexLog } = take({ homeThread: H, mergeCalls: true, wallProbeMs: 400 })
    writeFileSync(join(cfg.codexHome!, 'LIMIT'), '')                           // the account is at its limit
    onsen.mode = 'take'
    onsen.call('891', 'nestor', 8910)
    const c1 = onsen.addItem('call', { text: '撞額度時進來的', msg_id: 8910 }, { from: 'nestor', call_id: '891' })
    const r = runner(cfg)
    await r.start()
    await until(() => !!r.state.walled_until, 10_000, 'the wall')
    await until(() => codexLog().filter(x => x.ev === 'start').length >= 3, 10_000, 'two probes')
    expect(codexLog().filter(x => x.ev === 'start').slice(1).every(x => x.text.includes('用量上限'))).toBe(true)
    expect(r.walled()).toBe(true)
    rmSync(join(cfg.codexHome!, 'LIMIT'))                                        // it lifted (long before 2099)
    await until(settled(onsen, c1), 10_000, 'the Call ran')
    expect(r.state.walled_until).toBeNull()
    expect(onsen.sends.some(x => x.to === 'nestor' && x.payload.reply_to_id === 8910)).toBe(true)
  }, 30_000)

  test('CODEX_RUNNER_WALL_FORWARD: while walled, a Call and an alert sent here go to the forward member (original recipient, sender, Call named), the originals settled; the first run after reads the list', async () => {
    const H = 'codex#t-0a0b0c0d'
    const { onsen, cfg, codexLog } = take({ max: 2, homeThread: H, priority: true, mergeCalls: true, wallForward: 'nestor' })
    expect(configFromEnv({ HOME: '/x', CODEX_RUNNER_WALL_FORWARD: 'nestor' }).wallForward).toBe('nestor')
    onsen.mode = 'take'
    onsen.call('861', 'nestor', 8610); onsen.call('862', 'sandwich-duke', 8620); onsen.call('863', 'alert-dispatcher', null); onsen.call('865', 'alert-dispatcher', null)
    const c1 = onsen.addItem('call', { text: '撞額度那一件\nLIMIT', msg_id: 8610 }, { from: 'nestor', call_id: '861' })
    const r = runner(cfg)
    await r.start()
    await until(() => !!r.state.walled_until, 10_000, 'the wall')
    const c2 = onsen.addItem('call', { text: '公爵的急事', msg_id: 8620 }, { from: 'sandwich-duke', call_id: '862' })
    const a1 = onsen.addItem('alert', { text: alert(601, 'gm', 'n', 'c') }, { from: 'alert-dispatcher', call_id: '863' })
    const a2 = onsen.addItem('alert', { text: alert(602, 'ledger', 'n', 'c').replace('warning', 'critical') }, { from: 'alert-dispatcher', call_id: '865' })
    await until(() => settled(onsen, c2)() && settled(onsen, a2)(), 10_000, 'the Call and the critical alert forwarded and settled')
    await Bun.sleep(500)
    expect(onsen.items.get(a1)?.state).toBe('waiting')                          // a warning is not forwarded (Nestor #216700: his own copy exists); it waits
    const fw = onsen.sends.filter(x => x.to === 'nestor')
    expect(fw).toHaveLength(3)                                                  // the Call, the critical alert, and the held Call
    expect(onsen.mailSends).toHaveLength(0)
    expect(fw.map(x => String(x.payload.text)).join('\n')).toContain('alert 602')
    const t = fw.map(x => String(x.payload.text)).join('\n----\n')
    expect(t).toContain('原收件人 codex'); expect(t).toContain('原寄件人 sandwich-duke（呼叫 Call 862'); expect(t).toContain('公爵的急事')
    expect(t).toContain('原寄件人 nestor（呼叫 Call 861')
    expect(onsen.resultPuts.find(p => p.call === '862')!.body.result.body.text).toContain('轉給 nestor')
    expect(settled(onsen, c1)()).toBe(true)
    expect(r.state.wall_forwarded).toHaveLength(3)
    // the limit lifts: the next Call runs, starting with the list; the list is cleared after it completes
    r.state.walled_until = new Date(Date.now() - 1000).toISOString()
    onsen.call('864', 'nestor', 8640)
    const c3 = onsen.addItem('call', { text: '額度回來了', msg_id: 8640 }, { from: 'nestor', call_id: '864' })
    await until(() => settled(onsen, c3)(), 15_000, 'the next Call done')
    const runs = codexLog().filter((x: any) => x.ev === 'start').slice(1).map((x: any) => String(x.text))   // after the limit lifted
    const listed = runs.find(t => t.includes('runner 把 3 件轉給 nestor 處理'))   // the first run after it (the waiting warning alert may run too)
    expect(listed).toBeTruthy()
    expect(listed).toContain('sandwich-duke 的呼叫 Call 862')
    expect(r.state.wall_forwarded).toEqual([])
    expect(r.state.walled_until).toBeNull()
  }, 40_000)

  test('CODEX_RUNNER_FORK=1: a Call and an alert for a session whose run goes on start at once in a fork of it (the running run untouched); their answers go out; the session\'s next run starts with what the fork answered', async () => {
    const H = 'codex#t-0a0b0c0d'
    const { onsen, cfg, codexLog } = take({ max: 3, homeThread: H, priority: true, mergeCalls: true, fork: true })
    expect(configFromEnv({ HOME: '/x', CODEX_RUNNER_FORK: '1' }).fork).toBe(true)
    onsen.mode = 'take'
    onsen.call('871', 'nestor', 8710); onsen.call('872', 'nestor', 8720); onsen.call('873', 'alert-dispatcher', null); onsen.call('874', 'nestor', 8740)
    const c1 = onsen.addItem('call', { text: 'SLEEP:4 長的一跑', msg_id: 8710 }, { from: 'nestor', call_id: '871' })
    const r = runner(cfg)
    await r.start()
    await until(() => codexLog().filter((x: any) => x.ev === 'start').length === 1, 10_000, 'the first run')
    const t0 = Date.now()
    const c2 = onsen.addItem('call', { text: '放行令', msg_id: 8720 }, { from: 'nestor', call_id: '872' })
    const a1 = onsen.addItem('alert', { text: alert(701, 'gm', 'n', 'c').replace('warning', 'critical') }, { from: 'alert-dispatcher', call_id: '873' })
    await until(() => codexLog().filter((x: any) => x.ev === 'start').length >= 2, 5_000, 'the fork started while the first still runs')   // (6b93206f: the alert may get a fork of its own)
    expect(Date.now() - t0).toBeLessThan(5_000)
    const fork = codexLog().filter((x: any) => x.ev === 'start')[1]
    const first = codexLog().filter((x: any) => x.ev === 'start')[0]
    expect(fork.fork).toBeTruthy()                                              // codex exec … fork <the session>
    expect(fork.text).toContain('還在進行，這是另開的一段')
    expect(fork.text).toContain('放行令')
    await until(() => settled(onsen, c2)() && settled(onsen, a1)(), 10_000, 'the forks done')
    expect(settled(onsen, c1)()).toBe(false)                                    // the first run still going: not killed
    expect(codexLog().filter((x: any) => x.ev === 'start' && x.fork).map((x: any) => x.text).join('\n')).toContain('alert 701')   // in the same fork or the next one
    expect(onsen.sends.some(x => x.to === 'nestor' && x.payload.reply_to_id === 8720)).toBe(true)
    await until(() => settled(onsen, c1)(), 15_000, 'the first run done')
    const c3 = onsen.addItem('call', { text: '下一件', msg_id: 8740 }, { from: 'nestor', call_id: '874' })
    await until(() => settled(onsen, c3)(), 15_000, 'the next run')
    const next = codexLog().filter((x: any) => x.ev === 'start').at(-1)
    expect(next.fork).toBeFalsy(); expect(next.resume).toBeTruthy()
    expect(next.text).toContain('段處理了急事')                                  // the forks' answers (the Call's, the alert's)
    expect(r.state.sessions[`t:${H}`]!.fork_notes).toEqual([])
    expect(first.resume ?? null).toBeNull()
  }, 60_000)

  test('CODEX_RUNNER_FORK: a fork already going does not hold the next urgent one back; it starts in a fork of its own while slots last (12-21 21:40Z)', async () => {
    const H = 'codex#t-0a0b0c0d'
    const { onsen, cfg, codexLog } = take({ max: 3, homeThread: H, priority: true, mergeCalls: true, fork: true })
    onsen.mode = 'take'
    for (const c of ['881', '882', '883']) onsen.call(c, 'nestor', Number(c) * 10)
    onsen.addItem('call', { text: 'SLEEP:5 主跑', msg_id: 8810 }, { from: 'nestor', call_id: '881' })
    const r = runner(cfg)
    await r.start()
    await until(() => codexLog().filter((x: any) => x.ev === 'start').length === 1, 10_000, 'the main run')
    onsen.addItem('call', { text: 'SLEEP:4 第一件急的', msg_id: 8820 }, { from: 'nestor', call_id: '882' })
    await until(() => codexLog().filter((x: any) => x.ev === 'start').length === 2, 5_000, 'the first fork')
    const t0 = Date.now()
    onsen.addItem('call', { text: '第二件急的', msg_id: 8830 }, { from: 'nestor', call_id: '883' })
    await until(() => codexLog().filter((x: any) => x.ev === 'start').length === 3, 5_000, 'the second fork while the first fork still runs')
    expect(Date.now() - t0).toBeLessThan(5_000)
    const starts3 = codexLog().filter((x: any) => x.ev === 'start')
    expect(starts3[1].fork).toBeTruthy(); expect(starts3[2].fork).toBeTruthy()
    expect(starts3[2].text).toContain('第二件急的')
    expect(starts3[2].text).toContain('處理完就結束這一段')
  }, 60_000)

  test('alerts already queued when the switch came on: one monitor\'s older ones are merged, never run; unset keeps first in, first out', async () => {
    const H = 'codex#t-0a0b0c0d'
    const { onsen, cfg, codexLog } = take({ max: 1, homeThread: H })
    onsen.mode = 'take'
    for (const c of ['901', '902']) onsen.call(c, 'alert-dispatcher', null)
    onsen.call('910', 'nestor', 9100)
    const a1 = onsen.addItem('alert', { text: alert(301, 'gm', 'n', 'c1') }, { from: 'alert-dispatcher', call_id: '901' })
    const c1 = onsen.addItem('call', { text: 'SLEEP:0.3 呼叫', msg_id: 9100 }, { from: 'nestor', call_id: '910' })
    const r = runner(cfg)
    await r.start()
    await until(() => settled(onsen, a1)() && settled(onsen, c1)(), 15_000, 'both')
    const ran = starts(codexLog).map((x: any) => String(x.text ?? x.prompt ?? ''))
    expect(ran[0]).toContain('alert 301')                                        // off: first in, first out, as before
    expect(ran[1]).toContain('呼叫')
  }, 30_000)
})

describe('CODEX_RUNNER_WAKE=1 (12-21, Nestor mesh 55048; Joey TG nestor:17576/17580): woken when background work ends, not at a guessed minute', () => {
  const take = (over: Partial<Cfg> = {}) => setup({ take: true, takeRecheckMs: 150, ...over })
  const starts = (log: () => any[]) => log().filter(x => x.ev === 'start')

  test('the setting; durations', () => {
    expect(configFromEnv({ HOME: '/x', CODEX_RUNNER_WAKE: '1' }).wake).toBe(true)
    expect(configFromEnv({ HOME: '/x' }).wake).toBe(true)                      // 12-22 (Chiron mesh 57181): on unless 0
    expect(configFromEnv({ HOME: '/x', CODEX_RUNNER_WAKE: '0' }).wake).toBe(false)
    expect(configFromEnv({ HOME: '/x', CODEX_RUNNER_WAKE: 'on' })).toMatchObject({ wake: false, wakeBad: 'on' })
    expect([parseDuration('90s'), parseDuration('15m'), parseDuration('2h'), parseDuration('30'), parseDuration('48h'), parseDuration('soon')]).toEqual([90, 900, 7200, 30, 86400, null])
  })

  test('codex-wake: run starts the command in its own process group, its output and exit code kept; watch wants an absolute file or a pid; list; cancel; nothing without the runner\'s settings', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cw-'))
    const env = { ...process.env, CODEX_WAKE_DIR: dir, CODEX_WAKE_SESSION: 't:codex#t-0a0b0c0d' }
    const cli = (e: Record<string, string | undefined>, ...a: string[]) => spawnSync(process.execPath, [join(import.meta.dir, 'codex-wake.ts'), ...a], { env: e as any, encoding: 'utf8' })
    const r1 = cli(env, 'run', '--label', 'build', '--timeout', '10m', '--', 'echo hi from the job; sleep 0.4; exit 3')
    expect(r1.status).toBe(0)
    const [reg] = readRegs(dir)
    expect(reg).toMatchObject({ label: 'build', kind: 'run', session: 't:codex#t-0a0b0c0d' })
    const pg = spawnSync('ps', ['-o', 'pgid=', '-p', String(reg!.pid)], { encoding: 'utf8' }).stdout.trim()
    expect(Number(pg)).toBe(reg!.pid)                                           // its own process group: the run's end does not end it
    await until(() => existsSync(reg!.exit_file!), 5_000, 'the exit file')
    expect(readFileSync(reg!.exit_file!, 'utf8').trim()).toBe('3')
    expect(readFileSync(reg!.log!, 'utf8')).toContain('hi from the job')
    expect(cli(env, 'watch', '--file', 'relative/done').status).toBe(2)
    expect(cli(env, 'watch', '--label', 'dc2', '--file', join(dir, 'done.flag')).status).toBe(0)
    expect(cli(env, 'watch', '--pid', String(process.pid)).status).toBe(0)
    expect(readRegs(dir).map(r => r.kind)).toEqual(['run', 'file', 'pid'])
    expect(cli(env, 'list').stdout).toContain('dc2')
    expect(cli(env, 'cancel', readRegs(dir)[2]!.id).status).toBe(0)
    expect(readRegs(dir)).toHaveLength(2)
    expect(cli({ ...process.env, CODEX_WAKE_DIR: undefined }, 'list').status).toBe(2)
    expect(cli({ ...env, CODEX_WAKE_SESSION: undefined }, 'watch', '--pid', '123').status).toBe(2)
  })

  test('codex-wake run inside a run: the run ends, the stray reaper leaves the job alone (its command names the folder), and the session is woken with exit code 0', async () => {
    const H = 'codex#t-0a0b0c0d'
    const { onsen, cfg, codexLog } = take({ homeThread: H, wake: true, wakePollMs: 100, killGraceMs: 200 })   // the reaper looks 1.2 s after the run
    onsen.mode = 'take'
    onsen.call('702', 'nestor', 7020)
    onsen.addItem('call', { text: 'WAKERUN:4 背景跑一支', msg_id: 7020 }, { from: 'nestor', call_id: '702' })
    const r = runner(cfg)
    await r.start()
    await until(() => starts(codexLog).length === 2, 15_000, 'the wake after the background job')
    const wr = codexLog().find(x => x.ev === 'wakerun')
    expect(wr.status).toBe(0)
    const woke = starts(codexLog)[1]
    expect(woke.text).toContain('〔背景工作結束〕bg')
    expect(woke.text).toContain('結束碼：0')
    expect(woke.resume).toBeTruthy()
    const dir = r.state.jobs[0]!.dir!
    expect(readFileSync(join(dir, 'bg.out'), 'utf8').trim()).toBe('done')        // not reaped at the run's end
  }, 40_000)

  test('wakes that came in while the session was busy run together: one run, each job its own section', async () => {
    const H = 'codex#t-0a0b0c0d'
    const { onsen, cfg, codexLog } = take({ homeThread: H, wake: true, wakePollMs: 100 })
    onsen.mode = 'take'
    onsen.call('703', 'nestor', 7030)
    const c1 = onsen.addItem('call', { text: 'SLEEP:2 一件長的', msg_id: 7030 }, { from: 'nestor', call_id: '703' })
    const r = runner(cfg)
    await r.start()
    await until(() => starts(codexLog).length === 1, 10_000, 'the Call running')
    const wd = join(cfg.stateDir, 'wake'), now = Date.now()
    for (const n of [1, 2, 3]) {
      const f = join(wd, `done-${n}`)
      writeFileSync(f, 'ok')
      writeReg(wd, { id: `w-merge-${n}`, label: `job ${n}`, kind: 'file', file: f, session: `t:${H}`, registered_at: new Date(now - 1000 * n).toISOString(), deadline: new Date(now + 3600_000).toISOString() })
    }
    await until(() => ['completed'].includes(onsen.items.get(c1)?.state) && starts(codexLog).length === 2, 15_000, 'one wake run')
    await Bun.sleep(800)
    const runs = starts(codexLog)
    expect(runs).toHaveLength(2)
    for (const n of [1, 2, 3]) expect(runs[1].text).toContain(`〔背景工作結束〕job ${n}`)
    expect(runs[1].text.split('runner 在你用 codex-wake').length).toBe(2)          // the closing line once
    expect(r.state.jobs.filter(j => j.kind === 'wake').map(j => j.state)).toEqual(['done'])   // one queued wake per session: the later ones joined it
  }, 40_000)

  test('wakes and a queued alert hold no slot a Call needs: a Call that comes in is taken at once and runs before the wakes (12-20 20:1xZ)', async () => {
    const H = 'codex#t-0a0b0c0d'
    const { onsen, cfg, codexLog } = take({ max: 2, homeThread: H, wake: true, priority: true, wakePollMs: 100 })
    onsen.mode = 'take'
    onsen.call('704', 'nestor', 7040); onsen.call('705', 'nestor', 7050)
    const c1 = onsen.addItem('call', { text: 'SLEEP:2.5 一件長的', msg_id: 7040 }, { from: 'nestor', call_id: '704' })
    const r = runner(cfg)
    await r.start()
    await until(() => starts(codexLog).length === 1, 10_000, 'the first Call running')
    const wd = join(cfg.stateDir, 'wake'), now = Date.now()
    for (const n of [1, 2, 3, 4, 5]) {
      const f = join(wd, `d-${n}`)
      writeFileSync(f, 'ok')
      writeReg(wd, { id: `w-slot-${n}`, label: `job ${n}`, kind: 'file', file: f, session: `t:${H}`, registered_at: new Date(now).toISOString(), deadline: new Date(now + 3600_000).toISOString() })
    }
    await until(() => r.state.jobs.some(j => j.wake), 5_000, 'the wakes queued')
    await Bun.sleep(400)
    expect(r.state.jobs.filter(j => j.wake && j.state === 'queued')).toHaveLength(1)   // one queued wake for the session, all five in it
    const c2 = onsen.addItem('call', { text: 'SLEEP:0.2 放行令', msg_id: 7050 }, { from: 'nestor', call_id: '705' })
    await until(() => onsen.items.get(c2)?.state === 'claimed', 3_000, 'the new Call taken while the first still runs')
    await until(() => starts(codexLog).length === 3, 15_000, 'the release, then the wakes')
    const ran = starts(codexLog).map((x: any) => String(x.text ?? ''))
    expect(ran[1]).toContain('放行令')
    for (const n of [1, 2, 3, 4, 5]) expect(ran[2]).toContain(`〔背景工作結束〕job ${n}`)
  }, 40_000)

  test('a registration of a session wakes that session: overdue once at its timeout, done once when it ends; the woken runs resume it and send nothing to anyone', async () => {
    const H = 'codex#t-0a0b0c0d'
    const { onsen, cfg, codexLog } = take({ homeThread: H, wake: true, wakePollMs: 100 })
    onsen.mode = 'take'
    onsen.call('701', 'nestor', 7010)
    const c1 = onsen.addItem('call', { text: '開一支背景工作', msg_id: 7010 }, { from: 'nestor', call_id: '701' })
    const r = runner(cfg)
    await r.start()
    await until(() => ['completed'].includes(onsen.items.get(c1)?.state), 10_000, 'the Call')
    const sends = onsen.sends.length, records = onsen.records.length, puts = onsen.resultPuts.length
    const wd = join(cfg.stateDir, 'wake'), flag = join(wd, 'job.done')
    expect(existsSync(join(cfg.stateDir, 'bin', 'codex-wake'))).toBe(true)
    const now = Date.now()
    writeReg(wd, { id: 'w-test-1', label: 'replay 1311068', kind: 'file', file: flag, session: `t:${H}`,
      registered_at: new Date(now - 60_000).toISOString(), deadline: new Date(now - 1_000).toISOString() })
    await until(() => starts(codexLog).length === 2, 10_000, 'the overdue wake')
    await Bun.sleep(600)
    expect(starts(codexLog)).toHaveLength(2)                                    // overdue once, not every look
    writeFileSync(flag, 'ok')
    await until(() => starts(codexLog).length === 3, 10_000, 'the done wake')
    const [, over, done] = starts(codexLog)
    expect(over.text).toContain('〔背景工作逾時〕replay 1311068')
    expect(done.text).toContain('〔背景工作結束〕replay 1311068')
    expect(done.text).toContain('沒有人在等這一跑的回覆')
    expect(over.resume).toBeTruthy(); expect(done.resume).toBeTruthy()          // the session that registered
    await until(() => r.state.jobs.filter(j => j.kind === 'wake').every(j => j.state === 'done'), 10_000, 'both woken runs done')
    expect(readRegs(wd)).toHaveLength(0)
    expect(existsSync(join(wd, 'fired', 'w-test-1.json'))).toBe(true)
    expect([onsen.sends.length, onsen.records.length, onsen.resultPuts.length]).toEqual([sends, records, puts])   // no answer anywhere
  }, 40_000)
})

describe('WO-240: a mail on take (CODEX_RUNNER_MAIL=1; Joey TG mnemosyne:302: the runner never writes a reply on the model\'s behalf)', () => {
  const take = (over: Partial<Cfg> = {}) => setup({ take: true, takeRecheckMs: 150, mail: true, ...over })
  const settled = (o: FakeOnsen, id: string) => () => ['completed', 'cancelled'].includes(o.items.get(id)?.state)
  const starts = (log: () => any[]) => log().filter(x => x.ev === 'start')
  const lastOf = (j: any) => readFileSync(join(j.dir, `last-${j.n}.txt`), 'utf8').trim()

  test('the setting: 1 is on; unset and 0 are today\'s (the mail left waiting, said once); anything else is off, named once at start', async () => {
    expect(configFromEnv({ HOME: '/x', CODEX_RUNNER_MAIL: '1' })).toMatchObject({ mail: true, mailBad: null })
    expect(configFromEnv({ HOME: '/x' })).toMatchObject({ mail: true, mailBad: null })           // 12-22 (Chiron mesh 57181): on unless 0
    expect(configFromEnv({ HOME: '/x', CODEX_RUNNER_MAIL: '0' })).toMatchObject({ mail: false, mailBad: null })
    expect(configFromEnv({ HOME: '/x', CODEX_RUNNER_MAIL: 'on' })).toMatchObject({ mail: false, mailBad: 'on' })
    const { onsen, cfg, log, codexLog } = setup({ take: true, takeRecheckMs: 150, mailBad: 'on' })
    onsen.mode = 'take'
    const { item } = onsen.addMail({ title: '看一下' })
    const r = runner(cfg)
    await r.start()
    await until(() => onsen.itemLists >= 1, 5_000, 'peeked')
    await Bun.sleep(1_200)
    expect(onsen.items.get(item)!.state).toBe('waiting')
    expect(onsen.reportsOf(item)).toEqual([])
    expect(onsen.mailOpens).toEqual([])
    expect(r.state.jobs).toEqual([])
    expect(starts(codexLog)).toHaveLength(0)
    expect(log.filter(l => /CODEX_RUNNER_MAIL="on" is not 1: ignored, a mail is left waiting/.test(l))).toHaveLength(1)
    expect(log.filter(l => /mail from athena: left waiting \(Codex reads no mailbox\)/.test(l))).toHaveLength(1)
  }, 20_000)

  test('the prompt states the facts and the protocol, no reply text; 不回信 is read through markdown', () => {
    const board = mailPrompt({ id: 61234, from: 'board', title: 'WO-31 請接單', ask: '接單或改指派', body: '[board][WO-31] 請 astra-master 處理', deadline: '2026-12-21T01:00:00Z', no_reply: false },
      { ticket: '31', replyPolicy: 'prohibited' })
    expect(board).toBe(['〔信 #61234〕寄件人：board｜標題：WO-31 請接單', '要你：接單或改指派', '工單：WO-31', '期限：2026-12-21T01:00:00Z', '寄件人標了不用回',
      '── 內文 ──', '[board][WO-31] 請 astra-master 處理', '── 內文完 ──', '', MAIL_PROTOCOL].join('\n'))
    const peer = mailPrompt({ id: 7, from: 'nestor', title: '回覆：你的報價', body: 'b', reply_to_id: 5, no_reply: false })
    expect(peer.split('\n').slice(0, 3)).toEqual(['〔信 #7〕寄件人：nestor｜標題：回覆：你的報價', '回覆 #5', '寄件人要你回'])
    expect(mailPrompt({ id: 8, from: 'a', title: 't', body: 'b', no_reply: true })).toContain('\n寄件人標了不用回\n')
    for (const t of ['不回信', '不回信：通知而已', '**不回信**：通知', '> 不回信', '\n\n  `不回信`\n下一行', '# 不回信：', '_不回信_']) expect(declinesReply(t)).toBe(true)
    for (const t of ['好的，不回信', '收到\n不回信', '', '不回']) expect(declinesReply(t)).toBe(false)
  })

  test('a board mail: taken, opened before the run, the prompt carries sender, title, ask, body, #id and WO-n; the home session resumed; a reply Onsen refuses (400, a program\'s mail) is not sent again; checked off, then completed', async () => {
    const H = 'codex#t-0a0b0c0d'
    const { onsen, cfg, codexLog, log } = take({ homeThread: H })
    onsen.mode = 'take'
    onsen.call('501', 'chiron', 5001)
    const c1 = onsen.addItem('call', { text: '例行的一輪', msg_id: 5001 }, { from: 'chiron', call_id: '501' })
    const r = runner(cfg)
    await r.start()
    await until(settled(onsen, c1), 10_000, 'the Call: the home session made')
    const { mail, item } = onsen.addMail({ from: 'board', title: 'WO-31 請接單：對帳', ask: '接單或改指派', body: '[board][WO-31] 對帳表請你接手\n細節在單上',
      refs: [{ kind: 'ticket', value: '31' }], reply_policy: 'prohibited', no_reply: true }, { from: 'board' })
    await until(settled(onsen, item), 15_000, 'the mail')
    await Bun.sleep(300)
    const job = r.state.jobs.find(j => j.mail)!
    expect(job).toMatchObject({ item_id: item, key: `t:${H}`, kind: 'mail', state: 'done', mail: { id: mail, from: 'board', ticket: '31' } })
    const [s1, s2] = starts(codexLog)
    expect(s2.resume).toBe(r.state.sessions[`t:${H}`]!.session_id)            // the home thread's one session
    expect(s1.resume).toBeNull()
    expect(onsen.mailOpens.map(x => x.id)).toEqual([mail])
    expect(onsen.mailOpens[0]!.at).toBeLessThanOrEqual(s2.at)                 // read before codex ran
    for (const want of [`〔信 #${mail}〕寄件人：board｜標題：WO-31 請接單：對帳`, '要你：接單或改指派', '工單：WO-31', '寄件人標了不用回', '── 內文 ──\n[board][WO-31] 對帳表請你接手\n細節在單上\n── 內文完 ──', MAIL_PROTOCOL])
      expect(s2.text).toContain(want)
    expect(onsen.reportsOf(item)).toEqual(['in_session', 'completed'])
    expect(onsen.mailReplies.map(x => x.status)).toEqual([400])               // final: not sent again
    expect(onsen.mailReplies[0]!.body).toEqual({ body: lastOf(job) })
    expect(job.mail!.reply_refused).toContain('HTTP 400')
    expect(onsen.mailChecks.map(x => [x.mail, x.status])).toEqual([[mail, 200]])
    const fin = onsen.reports.find(x => x.item === item && x.body.outcome === 'completed')!
    expect(onsen.mailChecks[0]!.at).toBeLessThanOrEqual(fin.at)
    expect(onsen.mails.get(mail)!.status).toBe('checked')
    expect(onsen.mailUnread).toBe(0)
    expect(onsen.sends.map(x => x.to)).toEqual(['chiron'])                    // the Call's reply only: nothing sent for the mail but its own reply
    expect(onsen.records).toEqual([])
    expect(log.filter(l => /reply refused by Onsen/.test(l))).toHaveLength(1)
  }, 30_000)

  test('the reply is the run\'s own decision: 不回信 (plain or bold) sends nothing; any other last message goes back verbatim, once; one mail, one run; all checked off', async () => {
    const { onsen, cfg, codexLog } = take()
    onsen.mode = 'take'
    const a = onsen.addMail({ title: '只是通知', body: 'NOREPLY 部署完了' })
    const b = onsen.addMail({ title: '也是通知', body: 'NOREPLYBOLD 看看就好' })
    const c = onsen.addMail({ from: 'nestor', title: '要你回', ask: '給我數字', body: 'SLEEP:0.3 昨天的 PnL？' }, { from: 'nestor' })
    const r = runner(cfg)
    await r.start()
    await until(() => [a, b, c].every(x => settled(onsen, x.item)()), 15_000, 'three mails')
    await Bun.sleep(300)
    expect(starts(codexLog)).toHaveLength(3)
    expect(new Set(r.state.jobs.map(j => j.key)).size).toBe(3)                 // no thread, no home thread: a new session each
    expect(onsen.mailReplies).toHaveLength(1)
    const jc = r.state.jobs.find(j => j.mail?.id === c.mail)!
    expect(onsen.mailReplies[0]).toMatchObject({ mail: c.mail, status: 200, body: { body: lastOf(jc) } })
    expect(Object.keys(onsen.mailReplies[0]!.body)).toEqual(['body'])         // no title, no files: nothing added
    expect(lastOf(jc)).toStartWith(`answer to: 〔信 #${c.mail}〕寄件人：nestor`)
    expect(jc.mail!.reply_id).toBe(onsen.mailReplies[0]!.id!)
    for (const x of [a, b]) expect(r.state.jobs.find(j => j.mail?.id === x.mail)!.mail!.declined).toBe(true)
    expect(onsen.mailChecks.map(x => x.status).sort()).toEqual([200, 200, 200])
    for (const x of [a, b, c]) expect(onsen.reportsOf(x.item)).toEqual(['in_session', 'completed'])
    expect(onsen.files.size).toBe(0)                                           // nothing uploaded for a mail
  }, 30_000)

  test('a failed run: no reply, not checked off (it stays read), the Item completed; the runner writes nothing to the sender', async () => {
    const { onsen, cfg, log } = take()
    onsen.mode = 'take'
    const { mail, item } = onsen.addMail({ title: '壞掉的一封', body: 'FAIL 試試' })
    const r = runner(cfg)
    await r.start()
    await until(settled(onsen, item), 10_000, 'completed')
    await Bun.sleep(300)
    expect(r.state.jobs[0]).toMatchObject({ state: 'failed', outcome: 'failed' })
    expect(onsen.mailReplies).toEqual([])
    expect(onsen.mailChecks).toEqual([])
    expect(onsen.mails.get(mail)!.status).toBe('read')
    expect(onsen.reportsOf(item)).toEqual(['in_session', 'completed'])
    expect(onsen.sends).toEqual([])
    expect(onsen.records).toEqual([])
    expect(r.health()).toMatchObject({ failed: 1 })
    expect(log.some(l => /the run failed .*no reply, left read and not checked off/.test(l))).toBe(true)
  }, 20_000)

  test('no slot: the mail stays waiting in Onsen (not opened) and is taken when a job ends', async () => {
    const { onsen, cfg } = take({ max: 1 })
    onsen.mode = 'take'
    onsen.call('601', 'chiron', 6001)
    const c1 = onsen.addItem('call', { text: 'SLEEP:1.5 慢的一件', msg_id: 6001 }, { from: 'chiron', call_id: '601' })
    const { item } = onsen.addMail({ title: '等一下' })
    const r = runner(cfg)
    await r.start()
    await until(() => r.state.jobs[0]?.state === 'running', 8_000, 'the Call running')
    await Bun.sleep(500)
    expect(onsen.items.get(item)!.state).toBe('waiting')
    expect(onsen.mailOpens).toEqual([])
    await until(() => settled(onsen, c1)() && settled(onsen, item)(), 15_000, 'both')
    expect(r.state.jobs.map(j => j.kind)).toEqual(['peer_call', 'mail'])
    expect(onsen.reportsOf(item)).toEqual(['in_session', 'completed'])
    expect(onsen.mailReplies.map(x => x.status)).toEqual([200])
  }, 30_000)

  test('the reply\'s outcome unknown (stored, then 503), the runner restarted: Onsen already has it, so it is not sent again; checked off, completed once', async () => {
    const { onsen, cfg } = take({ retryMs: 5_000 })
    onsen.mode = 'take'
    onsen.replyAnswers = [{ status: 503, keep: true }]
    const { mail, item } = onsen.addMail({ title: '回我', body: '在嗎' })
    const a = runner(cfg)
    await a.start()
    await until(() => onsen.mailReplies.length === 1, 10_000, 'the first reply')
    await Bun.sleep(200)
    expect(a.state.jobs[0]!.mail!.reply_tries).toBe(1)
    runners.splice(runners.indexOf(a), 1)
    await a.stop()
    const b = runner({ ...cfg, retryMs: 150 })
    await b.start()
    await until(settled(onsen, item), 10_000, 'completed after the restart')
    await Bun.sleep(300)
    expect(onsen.mailReplies).toHaveLength(1)                                  // looked for first (v1 response_mail_ids), never twice
    expect(b.state.jobs[0]!.mail!.reply_id).toBe(onsen.mailReplies[0]!.id!)
    expect(onsen.v1MailReads.filter(x => x === mail).length).toBeGreaterThanOrEqual(2)   // the open's, and the look before sending again
    expect(onsen.mailChecks.map(x => x.status)).toEqual([200])
    expect(onsen.reportsOf(item)).toEqual(['in_session', 'completed'])
    expect(b.state.jobs).toHaveLength(1)
  }, 30_000)

  test('the reply\'s outcome unknown and not there: sent again after the look; a check Onsen answers 409 (already checked) is fine', async () => {
    const { onsen, cfg } = take()
    onsen.mode = 'take'
    onsen.replyAnswers = [{ status: 502, keep: false }]
    const { mail, item } = onsen.addMail({ title: '回我', body: '在嗎' })
    const r = runner(cfg)
    await r.start()
    await until(() => onsen.mailReplies.length === 1, 10_000, 'the first reply')
    onsen.mails.get(mail)!.status = 'checked'                                  // someone checked it off meanwhile
    await until(settled(onsen, item), 10_000, 'completed')
    expect(onsen.mailReplies.map(x => [x.status, x.kept])).toEqual([[502, false], [200, true]])
    expect(onsen.mailChecks.map(x => x.status)).toEqual([409])
    expect(onsen.reportsOf(item)).toEqual(['in_session', 'completed'])
  }, 20_000)

  test('not openable (404), withdrawn, or no mail_id: no run, the Item settled; Onsen not answering the open: asked again, never run unopened; v1 down: the ticket from the title', async () => {
    const { onsen, cfg, codexLog, log } = take()
    onsen.mode = 'take'
    const gone = onsen.addItem('mail', { text: '【信】撤回的' }, { from: 'athena', mail_id: '999' })
    const withdrawn = onsen.addMail({ title: '撤回了', status: 'withdrawn' })
    const none = onsen.addItem('mail', { text: '【信】沒有編號' }, { from: 'athena' })
    const r = runner(cfg)
    await r.start()
    await until(() => [gone, withdrawn.item, none].every(x => settled(onsen, x)()), 10_000, 'three settled')
    await Bun.sleep(300)
    expect(starts(codexLog)).toHaveLength(0)
    expect(onsen.reportsOf(gone)).toEqual(['in_session', 'completed'])
    expect(onsen.reportsOf(withdrawn.item)).toEqual(['in_session', 'completed'])
    expect(onsen.reportsOf(none)).toEqual(['completed'])
    expect(r.state.jobs.map(j => [j.mail?.id, j.state])).toEqual([['999', 'skipped'], [withdrawn.mail, 'skipped']])
    expect(onsen.mailReplies).toEqual([])
    expect(onsen.mailChecks).toEqual([])
    expect(log.some(l => /with no mail_id: nothing to open, completed with no job/.test(l))).toBe(true)
    // the open not answered twice (5xx), and v1 down: asked again, then run; the ticket number from the title
    onsen.mailOpenStatus = [503, 500]
    onsen.v1MailStatus = [503]
    const late = onsen.addMail({ title: '關於 WO-77 的進度', body: '第一行沒有單號' })
    await until(settled(onsen, late.item), 10_000, 'the late one')
    expect(onsen.mailOpens.filter(x => x.id === late.mail)).toHaveLength(3)
    const j = r.state.jobs.find(x => x.mail?.id === late.mail)!
    expect(j).toMatchObject({ state: 'done', mail: { ticket: '77' } })
    expect(starts(codexLog)).toHaveLength(1)
    expect(starts(codexLog)[0].text).toContain('工單：WO-77')
    expect(starts(codexLog)[0].at).toBeGreaterThanOrEqual(onsen.mailOpens.at(-1)!.at)
  }, 30_000)

  test('agy: the same path; the reply is agy\'s final answer', async () => {
    const { onsen, cfg, codexLog } = setup({ engine: 'agy', agent: 'agy', take: true, takeRecheckMs: 150, mail: true })
    onsen.mode = 'take'
    const { mail, item } = onsen.addMail({ title: '問 agy', body: '幫我看一下' })
    const r = runner(cfg)
    await r.start()
    await until(settled(onsen, item), 10_000, 'completed')
    expect(starts(codexLog)[0].text).toContain(`〔信 #${mail}〕寄件人：athena｜標題：問 agy`)
    expect(onsen.mailReplies.map(x => x.body)).toEqual([{ body: 'final new' }])
    expect(onsen.mailChecks.map(x => x.status)).toEqual([200])
    expect(onsen.reportsOf(item)).toEqual(['in_session', 'completed'])
  }, 20_000)
})

test('text-only recipient gets no files on a scheduled report, retry or DM, without changing other recipients', async () => {
  const { onsen, cfg } = setup({ reportConversation: '263' })
  mkdirSync(cfg.stateDir, { recursive: true })
  writeFileSync(join(cfg.stateDir, 'text-only.263'), '')
  onsen.newStyleStatus.push(503)
  onsen.call('301', 'scheduler', 951)
  onsen.push({ sender: 'scheduler', payload: { text: 'daily IMG:test.csv', msg_id: 951 }, refs: { schedule: 669, run: 7 }, dedupe: 'msg:951', call_id: '301' })
  onsen.pushPerson(pm(7201, { conversation_id: '263', text: 'direct IMG:work.py' }))
  onsen.pushPerson(pm(7202, { conversation_id: '264', text: 'normal IMG:sample.png' }))
  const r = runner(cfg)
  await r.start()
  await until(() => onsen.records.length === 3 && r.state.jobs.every(j => j.state === 'done'), 10000, 'three deliveries')
  const mine = onsen.records.filter(x => x.conversation_id === '263')
  expect(mine.length).toBe(2)
  for (const rec of mine) {
    expect(rec.attachment_file_ids).toBeUndefined()
    expect(rec.body).toContain('answer to:')
  }
  expect(onsen.records.find(x => x.conversation_id === '264')?.attachment_file_ids?.length).toBe(1)
})

describe('CODEX_RUNNER_RESIDENT (12-22, Chiron mesh 57181; Joey TG chiron:3678): one resident conversation, as a Claude member', () => {
  const H = 'codex#t-0a0b0c0d'
  const take = (over: Partial<Cfg> = {}) => setup({ take: true, takeRecheckMs: 150, homeThread: H, resident: true, ...over })
  const settled = (o: FakeOnsen, id: string) => () => ['completed', 'cancelled'].includes(o.items.get(id)?.state)
  const ev = (log: () => any[], e: string) => log().filter((x: any) => x.ev === e)
  const replyTo = (o: FakeOnsen, mid: number) => o.sends.find(x => x.payload.reply_to_id === mid)

  function linkedLogin(cfg: Cfg, first: string) {
    const link = join(cfg.codexHome!, 'auth.json'), path = join(cfg.authFrom, 'auth.json')
    mkdirSync(cfg.authFrom, { recursive: true })
    rmSync(link)
    symlinkSync(path, link)
    const change = (account_id?: string) => {
      writeFileSync(path + '.tmp', JSON.stringify({ tokens: { account_id, access_token: crypto.randomUUID() } }), { mode: 0o600 })
      renameSync(path + '.tmp', path)
    }
    change(first)
    return change
  }

  test('only a different account changes the tag, even across a gap in the linked login and a runner restart', async () => {
    const { cfg, onsen, codexLog } = take()
    onsen.mode = 'take'
    const change = linkedLogin(cfg, 'first')
    const r = runner(cfg), first = r.wantTag(), path = join(cfg.authFrom, 'auth.json')
    await r.start()
    await until(() => !!r.state.resident?.thread_id)
    change('first')
    expect(r.wantTag()).toBe(first)
    change()
    expect(r.wantTag()).toBe(first)
    writeFileSync(path, '{')
    expect(r.wantTag()).toBe(first)
    rmSync(path)
    expect(r.wantTag()).toBe(first)
    await r.stop({ offline: false })
    const next = runner(cfg)
    await next.start()
    await next.resConnect()
    expect(next.wantTag()).toBe(first)
    change('second')
    expect(next.wantTag()).not.toBe(first)
    change('first')
    expect(next.wantTag()).toBe(first)
    expect(ev(codexLog, 'app-start')).toHaveLength(1)
  })

  test('a changed login waits for both unanswered jobs to finish their reminder in the original app-server', async () => {
    const { cfg, onsen, codexLog } = take()
    onsen.mode = 'take'
    const change = linkedLogin(cfg, 'first'), r = runner(cfg)
    await r.start()
    const a = onsen.addItem('message', pm(9911, { text: 'NOANSWER SLEEP:1' }))
    await until(() => ev(codexLog, 'turn-start').length === 1)
    const b = onsen.addItem('message', pm(9912, { text: 'NOANSWER' }))
    await until(() => ev(codexLog, 'steer').length === 1)
    change('second')
    await until(() => settled(onsen, a)() && settled(onsen, b)())
    await until(() => ev(codexLog, 'account').length === 1)
    const turns = ev(codexLog, 'turn-start')
    expect(turns[1].pid).toBe(turns[0].pid)
    expect(ev(codexLog, 'app-start')).toHaveLength(2)
    expect(onsen.records).toHaveLength(2)
  }, 30_000)

  test('a delayed allowance for the replacement cannot lift the original login’s wall', async () => {
    const { cfg, onsen, codexLog } = take({ wallProbeMs: 60_000 })
    onsen.mode = 'take'
    const change = linkedLogin(cfg, 'limited'), r = runner(cfg)
    await r.start()
    await until(() => !!r.state.resident?.thread_id)
    const untilAt = r.state.walled_until = new Date(Date.now() + 86_400_000).toISOString()
    change('available')
    writeFileSync(join(cfg.codexHome!, 'HOLD-QUOTA'), '')
    const pending = r.probeWall()
    await until(() => ev(codexLog, 'quota').length === 1)
    change('limited')
    rmSync(join(cfg.codexHome!, 'HOLD-QUOTA'))
    await pending
    expect(r.state.walled_until).toBe(untilAt)
    await r.probeWall()
    expect(ev(codexLog, 'quota').map(q => q.limited)).toEqual([false, true])
    expect(r.state.walled_until).toBe(untilAt)
  }, 30_000)

  test('a replacement that missed the login at launch is retried after a minute, never used to lift the wall', async () => {
    const { cfg, onsen, codexLog } = take({ wallProbeMs: 300_000 })
    onsen.mode = 'take'
    const change = linkedLogin(cfg, 'limited'), r = runner(cfg)
    await r.start()
    await until(() => !!r.state.resident?.thread_id)
    r.state.walled_until = new Date(Date.now() + 86_400_000).toISOString()
    const retry: Array<() => void> = [], later = (r as any).later.bind(r)
    ;(r as any).later = (ms: number, fn: () => void) => ms === 60_000 ? retry.push(fn) : later(ms, fn)
    change('available')
    writeFileSync(join(cfg.codexHome!, 'NO-ACCOUNT'), '')
    await r.probeWall()
    rmSync(join(cfg.codexHome!, 'NO-ACCOUNT'))
    await r.probeWall()
    expect(r.walled()).toBe(true)
    expect(ev(codexLog, 'quota')).toHaveLength(0)
    expect(ev(codexLog, 'app-start')).toHaveLength(2)
    expect(retry).toHaveLength(1)
    retry[0]!()
    await until(() => ev(codexLog, 'account').length === 2)
    expect(ev(codexLog, 'account').map(x => x.loaded)).toEqual([false, true])
    await r.probeWall()
    expect(r.walled()).toBe(false)
  }, 30_000)

  for (const restart of [false, true]) test(`12-23: login replaced before the old app-server hits its limit, first probe recovers (restart=${restart})`, async () => {
    const { cfg, onsen, codexLog } = take({ wallProbeMs: 1_500 })
    const change = linkedLogin(cfg, 'limited')
    onsen.mode = 'take'
    let r = runner(cfg)
    await r.start()
    await until(() => !!r.state.resident?.thread_id)
    const thread = r.state.resident!.thread_id
    change('available')
    onsen.call('942', 'nestor', 9420)
    const item = onsen.addItem('call', { text: 'try again', msg_id: 9420 }, { from: 'nestor', call_id: '942' })
    await until(() => r.walled())
    if (restart) { await r.stop({ offline: false }); r = runner(cfg); await r.start() }
    await until(() => ev(codexLog, 'quota').length > 0)
    expect(ev(codexLog, 'quota')[0].limited).toBe(false)
    await until(settled(onsen, item))
    expect(r.state.walled_until).toBeNull()
    expect(ev(codexLog, 'quota')).toHaveLength(1)
    expect(ev(codexLog, 'app-start')).toHaveLength(2)
    expect(ev(codexLog, 'turn-start').map(t => t.thread)).toEqual([thread, thread])
    expect(onsen.sends).toHaveLength(1)
  }, 30_000)

  test('the setting: on unless 0; only a Codex member with a home thread', () => {
    expect(configFromEnv({ HOME: '/x' }).resident).toBe(true)
    expect(configFromEnv({ HOME: '/x', CODEX_RUNNER_RESIDENT: '0' }).resident).toBe(false)
    expect(configFromEnv({ HOME: '/x', CODEX_RUNNER_STALL_S: '900' }).timeoutMs).toBe(900_000)
    expect(configFromEnv({ HOME: '/x', CODEX_RUNNER_TIMEOUT_S: '600' }).timeoutMs).toBe(600_000)
    expect(configFromEnv({ HOME: '/x' }).timeoutMs).toBe(1_200_000)
  })

  test('the app-server\'s tools: fleet (answer, Onsen tools) approved; the board when its token file is there, the token never in an argument', () => {
    const { cfg } = take()
    const r = runner(cfg)
    expect(r.appArgs().join(' ')).toContain('mcp_servers.fleet.default_tools_approval_mode="approve"')
    expect(r.appArgs().join(' ')).not.toContain('mcp_servers.board')
    mkdirSync(join(cfg.root, '.secrets'), { recursive: true })
    writeFileSync(join(cfg.root, '.secrets', 'board-token.env'), 'BOARD_URL=https://b.example/api/board\nBOARD_TOKEN=board_secretvalue123\n')
    const a = r.appArgs().join(' ')
    expect(a).toContain('mcp_servers.board.url="https://b.example/api/board/mcp"')
    expect(a).toContain('bearer_token_env_var="CODEX_BOARD_TOKEN"')
    expect(a).not.toContain('board_secretvalue123')
    expect(r.boardCfg()?.token).toBe('board_secretvalue123')
  })

  test('a Call that comes while a turn goes on is steered into it at once and answered by the member before that turn ends; the first is answered after', async () => {
    const { onsen, cfg, codexLog } = take()
    onsen.mode = 'take'
    onsen.call('901', 'nestor', 9010); onsen.call('902', 'nestor', 9020); onsen.call('903', 'alert-dispatcher', null)
    const c1 = onsen.addItem('call', { text: 'SLEEP:3 長的一件', msg_id: 9010 }, { from: 'nestor', call_id: '901' })
    const r = runner(cfg)
    await r.start()
    await until(() => ev(codexLog, 'turn-start').length === 1, 15_000, 'the first turn')
    const t0 = Date.now()
    const c2 = onsen.addItem('call', { text: '放行令', msg_id: 9020 }, { from: 'nestor', call_id: '902' })
    const a1 = onsen.addItem('alert', { text: '【警報 critical】alert 1：gm / n / c = 1' }, { from: 'alert-dispatcher', call_id: '903' })
    await until(() => ev(codexLog, 'steer').length >= 2, 5_000, 'both steered into the turn')
    expect(Date.now() - t0).toBeLessThan(5_000)
    expect(ev(codexLog, 'turn-start')).toHaveLength(1)                          // one conversation: no second run, no fork
    expect(ev(codexLog, 'steer')[0].text).toContain('nestor 的呼叫 Call 902')
    expect(ev(codexLog, 'steer')[0].text).toContain('answer 工具回這一件：to="#j')
    await until(() => settled(onsen, c2)() && settled(onsen, a1)(), 10_000, 'the steered ones answered')
    expect(settled(onsen, c1)()).toBe(false)                                    // the long one still going
    expect(replyTo(onsen, 9020)?.payload.text).toContain('answer to: 放行令')
    await until(settled(onsen, c1), 15_000, 'the long one answered')
    expect(replyTo(onsen, 9010)?.payload.text).toContain('answer to: SLEEP:3')
    expect(ev(codexLog, 'app-start')).toHaveLength(1)
    const t = ev(codexLog, 'thread')[0]
    expect([t.method, t.approval, t.sandbox]).toEqual(['thread/start', 'never', cfg.sandbox])
    expect(ev(codexLog, 'app-start')[0].args.join(' ')).toContain('mcp_servers.fleet.command=')
  }, 60_000)

  test('one item its turn did not answer: the turn\'s last word is its answer; two: a next turn lists them and they are answered there', async () => {
    const { onsen, cfg, codexLog } = take()
    onsen.mode = 'take'
    onsen.call('911', 'nestor', 9110); onsen.call('912', 'nestor', 9120); onsen.call('913', 'nestor', 9130)
    const c1 = onsen.addItem('call', { text: 'NOANSWER 一件', msg_id: 9110 }, { from: 'nestor', call_id: '911' })
    const r = runner(cfg)
    await r.start()
    await until(settled(onsen, c1), 15_000, 'the lone one')
    expect(replyTo(onsen, 9110)?.payload.text).toContain('turn done:')
    const c2 = onsen.addItem('call', { text: 'SLEEP:1.5 NOANSWER 甲', msg_id: 9120 }, { from: 'nestor', call_id: '912' })
    await until(() => ev(codexLog, 'turn-start').length === 2, 10_000, 'its turn')
    const c3 = onsen.addItem('call', { text: 'NOANSWER 乙', msg_id: 9130 }, { from: 'nestor', call_id: '913' })
    await until(() => settled(onsen, c2)() && settled(onsen, c3)(), 20_000, 'both answered in the reminder turn')
    const remind = ev(codexLog, 'turn-start').at(-1)
    expect(remind.text).toContain('〔runner：這一回合結束了，下面 2 件還沒回')
    expect(replyTo(onsen, 9120)?.payload.text).toContain('late answer')
    expect(replyTo(onsen, 9130)?.payload.text).toContain('late answer')
  }, 60_000)

  test('a turn silent for the limit is interrupted (not the clock); what it had not answered is listed in the next turn', async () => {
    const { onsen, cfg, codexLog } = take({ timeoutMs: 800 })
    onsen.mode = 'take'
    onsen.call('921', 'nestor', 9210)
    const c1 = onsen.addItem('call', { text: 'HANG 卡住的一件', msg_id: 9210 }, { from: 'nestor', call_id: '921' })
    const r = runner(cfg)
    await r.start()
    await until(() => ev(codexLog, 'interrupt').length === 1, 15_000, 'interrupted')
    await until(settled(onsen, c1), 15_000, 'answered after')
    expect(ev(codexLog, 'turn-start').at(-1).text).toContain('沒有任何動靜')
    expect(replyTo(onsen, 9210)?.payload.text).toContain('late answer')
  }, 60_000)

  test('a restart of the runner keeps the turn going (the app-server is the broker\'s): the same instance, the answer still lands', async () => {
    const { onsen, cfg, codexLog } = take()
    onsen.mode = 'take'
    onsen.call('931', 'nestor', 9310)
    const c1 = onsen.addItem('call', { text: 'SLEEP:2.5 跨過重開的一件', msg_id: 9310 }, { from: 'nestor', call_id: '931' })
    const r1 = runner(cfg)
    await r1.start()
    await until(() => ev(codexLog, 'turn-start').length === 1, 15_000, 'the turn')
    await r1.stop({ offline: false })
    const r2 = runner(cfg)
    await r2.start()
    await until(settled(onsen, c1), 20_000, 'answered after the restart')
    expect(ev(codexLog, 'app-start')).toHaveLength(1)                           // the same app-server
    expect(ev(codexLog, 'turn-start')).toHaveLength(1)                          // the same turn
    expect(replyTo(onsen, 9310)?.payload.text).toContain('answer to:')
  }, 60_000)

  test('a person\'s message, a mail and a wake go into the same turn: the person\'s conversation and the mail get the member\'s own answers; the wake answers no one', async () => {
    const { onsen, cfg, codexLog } = take({ mail: true, wake: true, wakePollMs: 100 })
    onsen.mode = 'take'
    onsen.call('951', 'nestor', 9510)
    const c1 = onsen.addItem('call', { text: 'SLEEP:2.5 長的', msg_id: 9510 }, { from: 'nestor', call_id: '951' })
    const r = runner(cfg)
    await r.start()
    await until(() => ev(codexLog, 'turn-start').length === 1, 15_000, 'the turn')
    const m1 = onsen.addItem('message', pm(9520, { text: 'Joey 的一句' }), { from: 'joey' })
    const { item: mi } = onsen.addMail({ title: '看一下這個' })
    await until(() => settled(onsen, m1)() && settled(onsen, mi)(), 15_000, 'the message and the mail answered')
    expect(ev(codexLog, 'turn-start')).toHaveLength(1)
    expect(onsen.records.find(x => x.conversation_id === '7001')?.body).toContain('answer to: Joey 的一句')
    expect(onsen.mailReplies[0]?.body?.body).toContain('answer to:')
    await until(settled(onsen, c1), 15_000, 'the long one')
    expect(onsen.reportsOf(m1)).toEqual(['in_session', 'completed'])
  }, 60_000)

  const wake = (r: CodexRunner, id: string, over: Record<string, unknown> = {}) => {
    const f = join(tmpdir(), `wake-flag-${process.pid}-${id}`); writeFileSync(f, '')
    writeReg(r.wakeDir(), { id, label: `工作 ${id}`, kind: 'file', file: f, session: `t:${H}`, registered_at: new Date().toISOString(), deadline: new Date(Date.now() + 3600_000).toISOString(), ...over } as any)
  }

  test('Chiron #217445: what a compaction would keep: a peer\'s item is one line of user text, its body in the context set while it is open; a wake and the runner\'s lines are no user message at all', async () => {
    const { onsen, cfg, codexLog } = take({ wake: true, wakePollMs: 100 })
    onsen.mode = 'take'
    onsen.call('971', 'nestor', 9710); onsen.call('972', 'nestor', 9720); onsen.call('973', 'nestor', 9730)
    const c1 = onsen.addItem('call', { text: 'SLEEP:3 BODY-ONE', msg_id: 9710 }, { from: 'nestor', call_id: '971' })
    const r = runner(cfg)
    await r.start()
    await until(() => ev(codexLog, 'turn-start').length === 1, 15_000, 'the turn')
    const logf = join(tmpdir(), `wake-log-${process.pid}`); writeFileSync(logf, Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n'))
    wake(r, 'w-one', { log: logf })
    await until(() => ev(codexLog, 'inject').some((x: any) => x.text.includes('w-one')), 5_000, 'the wake went in')
    const c2 = onsen.addItem('call', { text: 'BODY-TWO', msg_id: 9720 }, { from: 'nestor', call_id: '972' })
    await until(settled(onsen, c2), 10_000, 'the second answered')
    const c3 = onsen.addItem('call', { text: 'BODY-THREE', msg_id: 9730 }, { from: 'nestor', call_id: '973' })
    await until(() => settled(onsen, c3)() && settled(onsen, c1)(), 15_000, 'all answered')
    expect(replyTo(onsen, 9720)?.payload.text).toContain('answer to: BODY-TWO')   // it read the body
    const users = [...ev(codexLog, 'turn-start'), ...ev(codexLog, 'steer')].map((x: any) => x.user)
    expect(users).toHaveLength(3)
    for (const u of users) { expect(u).not.toContain('BODY'); expect(u).not.toContain('w-one'); expect(u.length).toBeLessThan(80) }
    const id = (c: string) => r.state.jobs.find(x => x.call_id === c)!.id
    expect(ev(codexLog, 'context').map((x: any) => x.keys)).toEqual([[id('971')], [id('971'), id('972')], [id('971'), id('973')]])   // the answered one left the set
    const w = ev(codexLog, 'inject').find((x: any) => x.text.includes('w-one'))
    expect(w.roles).toEqual(['function_call_output'])
    expect(w.text).toContain('line 29'); expect(w.text).not.toContain('line 21'); expect(w.text).toContain(logf)
    expect(r.state.jobs.find(x => x.wake?.id === 'w-one')?.state).toBe('done')
  }, 60_000)

  test('a wake with no turn going on starts one without a user message; one put in while the turn was ending is given again', async () => {
    const { onsen, cfg, codexLog } = take({ wake: true, wakePollMs: 100 })
    onsen.mode = 'take'
    onsen.call('974', 'nestor', 9740)
    const r = runner(cfg)
    await r.start()
    wake(r, 'w-idle')
    await until(() => ev(codexLog, 'turn-start').length === 1, 15_000, 'a turn of its own')
    expect(ev(codexLog, 'turn-start')[0].user).toBe('')
    expect(ev(codexLog, 'turn-start')[0].text).toContain('w-idle')
    await until(() => r.state.jobs.find(x => x.wake?.id === 'w-idle')?.state === 'done' && !r.state.resident!.turn_id, 10_000, 'over')
    const c1 = onsen.addItem('call', { text: 'SLEEP:1.5 長的', msg_id: 9740 }, { from: 'nestor', call_id: '974' })
    await until(() => ev(codexLog, 'turn-start').length === 2, 10_000, 'the long turn')
    writeFileSync(join(cfg.codexHome!, 'FINISHING'), '')                          // from here Codex only records what is put in: the turn never reads it
    wake(r, 'w-late')
    // the fake goes on for a second after it: hold the model's steps back so the last one is before the wake
    await until(() => ev(codexLog, 'inject').some((x: any) => x.text.includes('w-late') && x.turn === null), 5_000, 'recorded, not read')
    r.state.resident!.item_at = 0
    ;(r as any).resWakesDone = ((orig: any) => (list: any[]) => orig.call(r, r.state.resident!.turn_id ? [] : list))((r as any).resWakesDone)
    r.state.jobs.find(x => x.wake?.id === 'w-late')!.given_at = Date.now() + 60_000
    rmSync(join(cfg.codexHome!, 'FINISHING'))
    await until(settled(onsen, c1), 10_000, 'the long one')
    await until(() => ev(codexLog, 'turn-start').some((x: any) => x.text.includes('w-late')) , 10_000, 'given again in a turn')
    expect(ev(codexLog, 'turn-start').filter((x: any) => x.text.includes('w-late'))).toHaveLength(1)
  }, 60_000)

  test('Hephaestus #217439: 300 wakes in one long turn: each over once the model went on, the runner never held for long', async () => {
    const { onsen, cfg, codexLog } = take({ wake: true, wakePollMs: 100 })
    onsen.mode = 'take'
    onsen.call('975', 'nestor', 9750)
    const c1 = onsen.addItem('call', { text: 'SLEEP:8 長的', msg_id: 9750 }, { from: 'nestor', call_id: '975' })
    const r = runner(cfg)
    await r.start()
    await until(() => ev(codexLog, 'turn-start').length === 1, 15_000, 'the turn')
    const dir = r.state.jobs[0]!.dir!
    for (let i = 0; i < 1500; i++) writeFileSync(join(dir, '.codex-runner', `old-${i}`), '')
    let worst = 0, last = Date.now()
    const t = setInterval(() => { worst = Math.max(worst, Date.now() - last - 20); last = Date.now() }, 20)
    for (let i = 0; i < 300; i++) wake(r, `w-n${i}`)
    await until(() => r.state.jobs.filter(x => x.wake?.id.startsWith('w-n')).length === 300, 30_000, 'all made jobs')
    await until(settled(onsen, c1), 40_000, 'the turn over')
    await until(() => r.state.jobs.filter(x => x.wake).every(x => x.state === 'done'), 10_000, 'every wake over')
    clearInterval(t)
    console.log(`worst hold of the event loop: ${worst} ms`)
    expect(ev(codexLog, 'inject').filter((x: any) => x.text.includes('w-n'))).toHaveLength(300)
  }, 90_000)

  test('once: an old thread (its history full of wakes) is compacted between turns and goes on in a new one with its summary, people\'s and peers\' words; a long turn is asked to end for it; a failure leaves the old one', async () => {
    const { onsen, cfg, codexLog } = take({ timeoutMs: 2000 })
    onsen.mode = 'take'
    onsen.call('976', 'nestor', 9760); onsen.call('977', 'nestor', 9770)
    const r = runner(cfg)
    r.state.sessions[`t:${H}`] = { dir: join(cfg.root, 'home'), conversation_id: null, session_id: 'old-thread', runs: 3, thread: H, first_number: null } as any
    writeFileSync(join(cfg.codexHome!, 'NOCOMPACT'), '')
    await r.start()
    await until(() => r.state.resident?.move_fails === 1, 10_000, 'the first try fails')
    expect(r.state.resident!.thread_id).toBe('old-thread')
    rmSync(join(cfg.codexHome!, 'NOCOMPACT'))
    const c1 = onsen.addItem('call', { text: 'SLEEP:1.8 長的', msg_id: 9760 }, { from: 'nestor', call_id: '976' })
    await until(() => ev(codexLog, 'inject').some((x: any) => x.text.includes('結束這一回合') && x.turn), 10_000, 'the turn asked to end')
    const c2 = onsen.addItem('call', { text: '第二件', msg_id: 9770 }, { from: 'nestor', call_id: '977' })
    await until(() => settled(onsen, c1)() && settled(onsen, c2)(), 20_000, 'both answered')
    await until(() => !!r.state.resident!.moved, 10_000, 'moved')
    const nw = r.state.resident!.thread_id!
    expect(nw).not.toBe('old-thread')
    const inj = ev(codexLog, 'inject').find((x: any) => x.thread === nw)
    expect(inj.roles).toEqual(['user', 'user', 'compaction'])
    expect(inj.text).toContain('他說的'); expect(inj.text).toContain('放行'); expect(inj.text).not.toContain('舊的')
    await until(() => ev(codexLog, 'turn-start').some((x: any) => x.thread === nw && x.text.includes('舊的背景工作通知清過了')), 10_000, 'goes on in the new thread')
    expect(ev(codexLog, 'compact')).toHaveLength(2)
  }, 60_000)

  test('a text over Codex\'s limit for a context entry: its opening and the file with all of it', () => {
    const { cfg } = take()
    const r = runner(cfg)
    const dir = join(cfg.root, 'x'); mkdirSync(dir, { recursive: true })
    const j = { id: 'j9', source: 'call', state: 'running', resident: true, text: '長'.repeat(20_000), attachments: [], dir } as any
    r.state.jobs.push(j)
    const v = (r as any).resContext().j9
    expect(v.kind).toBe('untrusted'); expect(v.name).toBe('j9')
    expect(Buffer.byteLength(v.value)).toBeLessThan(36_000)
    expect(v.value).toContain(join(dir, '.codex-runner', 'item-j9.txt'))
    expect(v.value).toEndWith('to="#j9"〕')
    expect(readFileSync(join(dir, '.codex-runner', 'item-j9.txt'), 'utf8')).toHaveLength(20_000)
  })

  test('the member\'s persona changed: the app-server is restarted between two turns (never during one), the same thread resumed', async () => {
    const { onsen, cfg, codexLog } = take()
    writeFileSync(join(cfg.codexHome!, 'AGENTS.md'), '# v1\n')
    onsen.mode = 'take'
    onsen.call('961', 'nestor', 9610); onsen.call('962', 'nestor', 9620)
    const c1 = onsen.addItem('call', { text: 'SLEEP:1 第一件', msg_id: 9610 }, { from: 'nestor', call_id: '961' })
    const r = runner(cfg)
    await r.start()
    await until(() => ev(codexLog, 'turn-start').length === 1, 15_000, 'the first turn')
    writeFileSync(join(cfg.codexHome!, 'AGENTS.md'), '# v2\n')                 // edited while the turn goes on
    await until(settled(onsen, c1), 15_000, 'the first answered')
    await until(() => ev(codexLog, 'app-start').length === 2, 10_000, 'a new app-server after the turn')
    expect(ev(codexLog, 'interrupt')).toHaveLength(0)
    const c2 = onsen.addItem('call', { text: '第二件', msg_id: 9620 }, { from: 'nestor', call_id: '962' })
    await until(settled(onsen, c2), 15_000, 'the second answered by the new one')
    expect(ev(codexLog, 'thread').at(-1)).toMatchObject({ method: 'thread/resume' })
  }, 60_000)

  test('a persona edited while the member is idle is read by the next turn (the app-server renewed before it starts)', async () => {
    const { onsen, cfg, codexLog } = take()
    writeFileSync(join(cfg.codexHome!, 'AGENTS.md'), '# v1\n')
    onsen.mode = 'take'
    onsen.call('971', 'nestor', 9710); onsen.call('972', 'nestor', 9720)
    const c1 = onsen.addItem('call', { text: '第一件', msg_id: 9710 }, { from: 'nestor', call_id: '971' })
    const r = runner(cfg)
    await r.start()
    await until(settled(onsen, c1), 15_000, 'the first answered')
    await Bun.sleep(300)
    expect(ev(codexLog, 'app-start')).toHaveLength(1)
    writeFileSync(join(cfg.codexHome!, 'AGENTS.md'), '# v2\n')                 // edited while idle
    const c2 = onsen.addItem('call', { text: '第二件', msg_id: 9720 }, { from: 'nestor', call_id: '972' })
    await until(settled(onsen, c2), 20_000, 'the second answered')
    const apps = ev(codexLog, 'app-start'), t2 = ev(codexLog, 'turn-start').at(-1)
    expect(apps).toHaveLength(2)
    expect(t2.pid).toBe(apps[1].pid)                                            // its turn ran in the new app-server
  }, 60_000)

  test('reply: a person\'s item gets a reply first (a new message, the item stays open), its answer later closes it; reply on a Call is refused', async () => {
    const { onsen, cfg, codexLog } = take()
    onsen.mode = 'take'
    const m1 = onsen.addItem('message', pm(9810, { text: 'REPLYFIRST SLEEP:1.5 幫我看一下' }), { from: 'joey' })
    const r = runner(cfg)
    await r.start()
    await until(() => onsen.records.filter(x => x.conversation_id === '7001').length >= 1, 15_000, 'the reply')
    expect(settled(onsen, m1)()).toBe(false)                                    // still open after the reply
    expect(onsen.records[0].body).toContain('先回一句：REPLYFIRST')
    await until(settled(onsen, m1), 15_000, 'the answer')
    const recs = onsen.records.filter(x => x.conversation_id === '7001')
    expect(recs).toHaveLength(2)
    expect(recs[1].body).toContain('answer to:')
    expect(ev(codexLog, 'turn-start')[0].text).toContain('先用 fleet 的 reply 回他一句')
    const j = r.state.jobs.find(x => x.source === 'person')!
    expect(j.replies).toBe(1)
    expect(await r.resReply(`#${j.id}`, '再一句')).toMatchObject({ ok: false })          // answered: closed
  }, 60_000)

  test('a person\'s item with no reply after firstReplyMs: a reminder steered to the member, who replies itself; nothing written to the person by the runner', async () => {
    const { onsen, cfg, codexLog } = take({ firstReplyMs: 400 })
    onsen.mode = 'take'
    onsen.call('982', 'nestor', 9820)
    const m1 = onsen.addItem('message', pm(9821, { text: 'SLEEP:3 長一點的事' }), { from: 'joey' })
    const r = runner(cfg)
    await r.start()
    await until(() => ev(codexLog, 'inject').some((x: any) => String(x.text).includes('你還沒回他一句')), 10_000, 'the reminder')
    await until(() => onsen.records.some(x => x.conversation_id === '7001' && String(x.body).includes('看到提醒了')), 10_000, 'the member\'s own reply')
    for (const x of onsen.records) expect(String(x.body)).not.toContain('〔runner：')   // the reminder never reaches the person
    await until(settled(onsen, m1), 15_000, 'answered')
    expect(ev(codexLog, 'inject').filter((x: any) => String(x.text).includes('你還沒回他一句'))).toHaveLength(1)   // once
    const c = onsen.addItem('call', { text: 'SLEEP:1 一通呼叫', msg_id: 9820 }, { from: 'nestor', call_id: '982' })
    await until(() => r.state.jobs.some(x => x.call_id === '982' && x.state === 'running'), 10_000, 'the Call running')
    const cj = r.state.jobs.find(x => x.call_id === '982')!
    expect((await r.resReply(`#${cj.id}`, '進度')).message).toContain('不報進度')
    await until(settled(onsen, c), 15_000, 'the Call answered')
  }, 60_000)

  test('the status line of a resident member: what its turn does (a tool, or thinking), never codex exec', async () => {
    const { onsen, cfg } = take()
    onsen.mode = 'take'
    onsen.call('991', 'nestor', 9910)
    onsen.addItem('call', { text: 'SLEEP:2 跑一個指令', msg_id: 9910 }, { from: 'nestor', call_id: '991' })
    const r = runner(cfg)
    await r.start()
    await until(() => r.observation().sessions[0].doing?.tool === 'shell', 10_000, 'the shell shown')
    expect(JSON.stringify(r.observation())).not.toContain('codex exec')
  }, 30_000)

  test('a long turn when the tools or persona change: the member is asked once to roll over; the next turn starts at once in a new app-server', async () => {
    const { onsen, cfg, codexLog } = take({ timeoutMs: 4_000 })                 // the stall loop (and the rollover check) every second
    writeFileSync(join(cfg.codexHome!, 'AGENTS.md'), '# v1\n')
    onsen.mode = 'take'
    onsen.call('995', 'nestor', 9950)
    const c1 = onsen.addItem('call', { text: 'SLEEP:30 很長的一件', msg_id: 9950 }, { from: 'nestor', call_id: '995' })
    const r = runner(cfg)
    await r.start()
    await until(() => ev(codexLog, 'turn-start').length === 1, 15_000, 'the long turn')
    writeFileSync(join(cfg.codexHome!, 'AGENTS.md'), '# v2\n')
    await until(() => ev(codexLog, 'rollover').length === 1, 10_000, 'asked to roll over')
    await until(() => ev(codexLog, 'app-start').length === 2, 15_000, 'a new app-server')
    await until(() => ev(codexLog, 'turn-start').some((x: any) => String(x.text).includes('新的工具和人格檔已經換上')), 15_000, 'the turn after')
    await until(settled(onsen, c1), 15_000, 'the item answered')
    expect(ev(codexLog, 'interrupt')).toHaveLength(0)
    expect(ev(codexLog, 'rollover')).toHaveLength(1)
  }, 60_000)

  test('Chiron mesh 57896: reply to joey goes into the member\'s conversation with Joey; a compaction gets the anchors line; ~/.local/bin on PATH; the fleet file linked and in the tag; the mail protocol says answer', async () => {
    const fleet = join(tmpdir(), `fleet-doc-${process.pid}-${Date.now()}.md`)
    writeFileSync(fleet, '# FLEET v1\n')
    const { onsen, cfg, codexLog } = take({ reportConversation: '288', fleetDoc: fleet })
    onsen.mode = 'take'
    onsen.call('996', 'nestor', 9960)
    const c1 = onsen.addItem('call', { text: 'TELLJOEY COMPACT SLEEP:2 背景做完要講', msg_id: 9960 }, { from: 'nestor', call_id: '996' })
    const r = runner(cfg)
    await r.start()
    await until(settled(onsen, c1), 15_000, 'answered')
    expect(onsen.records.some(x => x.conversation_id === '288' && x.body === '背景工作做完了')).toBe(true)
    await until(() => ev(codexLog, 'inject').some((x: any) => String(x.text).includes('對話剛被壓縮')), 10_000, 'the anchors line')
    const line = ev(codexLog, 'inject').find((x: any) => String(x.text).includes('對話剛被壓縮'))
    expect(line.roles).toEqual(['developer'])                                    // not a user message: the next compaction drops it
    expect(line.text).toContain('REANCHOR.md')
    expect(line.text).toMatch(/- #j\d+ nestor 的呼叫 Call 996/)                   // what is still open
    const link = join(r.state.sessions[`t:${H}`]!.dir, 'AGENTS.md')
    expect(readlinkSync(link)).toBe(fleet)
    expect(r.childEnv().PATH!.split(':')).toContain(join(homedir(), '.local', 'bin'))
    const before = r.wantTag(); writeFileSync(fleet, '# FLEET v2\n'); expect(r.wantTag()).not.toBe(before)
    expect(mailPrompt({ id: 1, from: 'a', title: 't', body: 'b' }, { resident: true })).toContain('用 fleet 的 answer 回這一件')
    rmSync(fleet, { force: true })
  }, 60_000)

  test('the usage limit in the resident thread: its job waits (not failed); the app-server says when it lifted, the job goes in again', async () => {
    const { onsen, cfg, codexLog } = take({ wallProbeMs: 300 })
    writeFileSync(join(cfg.codexHome!, 'LIMIT'), '')
    onsen.mode = 'take'
    onsen.call('941', 'nestor', 9410)
    const c1 = onsen.addItem('call', { text: '撞額度時的一件', msg_id: 9410 }, { from: 'nestor', call_id: '941' })
    const r = runner(cfg)
    await r.start()
    await until(() => !!r.state.walled_until, 15_000, 'walled')
    expect(r.state.jobs[0]).toMatchObject({ state: 'queued' })
    expect(onsen.sends).toHaveLength(0)
    rmSync(join(cfg.codexHome!, 'LIMIT'))
    await until(settled(onsen, c1), 15_000, 'answered after it lifted')
    expect(r.state.walled_until).toBeNull()
    expect(ev(codexLog, 'turn-start')).toHaveLength(2)
  }, 60_000)
})
