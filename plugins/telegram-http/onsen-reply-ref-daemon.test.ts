import { mainToolUse } from './test-fixtures/main-tool.ts'
import { PeerDeliveries } from './onsen-peer-deliveries.ts'
// WO-175 item 2, the agent-inbox daemon's half end to end: a real agent-inbox daemon (server.ts, lanes on, ONSEN_SEND) against a stand-in Onsen (onsen5.py's
// /send: refs is a key → value object; an Onsen that does not know a key answers 400 「unknown field … in refs」) and a stand-in Telegram daemon (its
// router's /lanes/call-answered, the one place that knows which Call a reply_to names). No BTCC here: an item answered has no BTCC number, as on the lab.
//   a lane's reply (the router's /lanes/send with `call`): /send's refs.call is that call id; reply_to an event id (not a number) gives no
//   payload.reply_to_id; a BTCC number gives both; no call → no refs.call
//   the main's send_to_agent with reply_to: the daemon asks the router which Call that names (as the main gave it) and sends it as refs.call; nothing
//   named → none
//   an Onsen that does not take refs.call yet: the send goes once more without it (stored, not failed), counted, said once in the log
import { test, expect, afterAll, beforeAll } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { createServer } from 'http'
import { join } from 'path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { until, freePort } from './test-fixtures/tg-daemon.ts'
import { callTool, peekOwnMail } from './fleet-mail.ts'

const CRED = 'mesh_REPLYREFsecretSECRETsecretSECRET012345'
const REF_KEYS = ['btcc_msg_id', 'run_id', 'ticket', 'alert', 'thread', 'op', 'form', 'schedule', 'run', 'incident', 'conversation']
let oldOnsen = false
let strictServer: number | undefined
const attempts: { path: string; fields: string[] }[] = []
const retraction = { id: '34412', at: '2026-12-10T02:07:11Z', preview: '撤回，先停' }
const guarded: any[] = []
const replies: string[] = [], laneOpens: string[] = []
const sends: any[] = [], asked: any[] = [], mails: any[] = [], checked: number[] = [], opened: number[] = [], outbound: any[] = []
let seq = 0
const callOf: Record<string, string> = { '12601': '424', 'm-mwxajn16-1': '431' }      // what the router answers for a reply_to (as the main gave it)
let onsen: ReturnType<typeof Bun.serve>, tg: ReturnType<typeof Bun.serve>
let root = '', port = 0, proc: { kill(): void; exited: Promise<number> } | null = null, client: Client | null = null
const logOf = () => { try { return readFileSync(join(root, 'ws', '.agent-inbox-state', 'server.log'), 'utf8') } catch { return '' } }
const health = () => fetch(`http://127.0.0.1:${port}/healthz`).then(r => r.json()).catch(() => null) as Promise<any>

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'onsen-reply-ref-'))
  onsen = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    const path = new URL(req.url).pathname.replace(/^\/api\/onsen/, '')
    if (req.headers.get('authorization') !== `Bearer ${CRED}`) return Response.json({ detail: 'auth' }, { status: 401 })
    if (strictServer && req.method === 'POST' && (path === '/send' || path.startsWith('/mail/'))) {
      const body = await req.json() as any
      const fields = ['if_no_newer_from', 'seen_ids', 'sender_session', 'idempotency_key'].filter(k => k in body)
      attempts.push({ path, fields })
      if (path.endsWith('/guarded') && strictServer === 404) return Response.json({ detail: 'Not Found' }, { status: 404 })
      if (fields.length) return Response.json({ detail: `unknown field${fields.length > 1 ? 's' : ''} ${fields.join(', ')}; allowed: to, kind, payload` }, { status: 400 })
      return Response.json(path === '/send' ? { results: [{ to: body.to, seq: ++seq, pulling: true }] } : { id: 800, stored: true })
    }
    if (path === '/v1/mail/88') return Response.json({}, { status: 503 })
    if (path === '/mail/88/reply') {
      replies.push(path)
      return Response.json({ id: 89, stored: true })
    }
    if (path === '/mail/81' && new URL(req.url).searchParams.get('by') === 'lane') {
      laneOpens.push(new URL(req.url).search)
      return Response.json({ id: 81, from: 'eve' })
    }
    if (path === '/v1/mail/81') return Response.json({ data: { id: '81', from: 'eve', to: ['kot'] } })
    if (path === '/mail/81') opened.push(81)
    if (path === '/mail/81/reply') return Response.json({ id: 82, stored: true, in_flight: [retraction] })
    if (path.endsWith('/guarded')) {
      guarded.push({ path, ...await req.json() as any })
      return Response.json({ detail: { code: 'newer_from', in_flight: [], newer_from: [retraction] } }, { status: 409 })
    }
    if (path === '/mail/send' && req.method === 'POST') {
      mails.push(await req.json())
      return Response.json({ id: 206587 + mails.length, stored: true, in_flight: [retraction] })
    }
    const mailId = /^\/mail\/(\d+)(\/check)?$/.exec(path)
    const lookup = /^\/v1\/mail\/(\d+)$/.exec(path)
    if (lookup) {
      const id = Number(lookup[1]), m = mails[id - 206588]
      if (!m) return Response.json({}, { status: 404 })
      return Response.json({ data: { id: String(id), from: 'kot', to: [m.to], title: m.title, ask: m.ask,
        body: { text: m.body }, reply_policy: m.no_reply ? 'optional' : 'required',
        refs: [{ kind: 'mail', value: m.refs?.conversation ?? String(id) }] } })
    }
    if (mailId) {
      const id = Number(mailId[1]), m = mails[id - 206588]
      if (!m) return Response.json({}, { status: 404 })
      if (mailId[2]) checked.push(id)
      else opened.push(id)
      // Onsen's /mail/send stores the conversation. Opening it returns conversation_id and no mail parent.
      return Response.json({ id, from: 'kot', to: m.to, title: m.title, ask: m.ask, body: m.body,
        conversation_id: m.refs?.conversation ?? String(id), reply_to_id: null, no_reply: m.no_reply })
    }
    if (path === '/send' && req.method === 'POST') {
      const b: any = await req.json()
      sends.push(b)
      if (b.if_no_newer_from) return Response.json({ detail: { code: 'newer_from', in_flight: [retraction], newer_from: [retraction] } }, { status: 409 })
      if (b.payload.text.includes('等你確認')) return Response.json({ results: [{ to: b.to, seq: ++seq, in_flight: [retraction] }] })
      const bad = Object.keys(b.refs ?? {}).filter(k => !(oldOnsen ? REF_KEYS : [...REF_KEYS, 'call']).includes(k)).sort()
      if (bad.length) return Response.json({ detail: `unknown ${bad.length === 1 ? 'field' : 'fields'} ${bad.join(', ')} in refs; allowed: ${REF_KEYS.join(', ')}` }, { status: 400 })
      return Response.json({ results: [{ to: b.to, seq: ++seq, duplicate: false, pulling: true, ...(!b.no_reply ? { call_id: '422' } : {}) }] })
    }
    return Response.json({ detail: 'no route' }, { status: 404 })
  } })
  tg = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    const path = new URL(req.url).pathname
    if (path === '/healthz') return Response.json({ ok: true, plugin: 'telegram-http', agent: 'kot', connector: { on: true } })
    const b: any = req.method === 'POST' ? await req.json().catch(() => ({})) : {}
    if (path === '/lanes/call-answered') { asked.push(b); return Response.json({ call: b.to === 'chiron' ? callOf[String(b.reply_to)] ?? null : null }) }
    if (path === '/lanes/outbound') outbound.push(b)
    return Response.json({})
  } })
  const home = join(root, 'home'), ws = join(root, 'ws'), stateDir = join(ws, '.agent-inbox-state')
  for (const d of [home, ws, stateDir, join(root, 'tok')]) mkdirSync(d, { recursive: true })
  writeFileSync(join(stateDir, 'mesh-credential'), CRED + '\n')
  writeFileSync(join(root, 'registry.json'), JSON.stringify({ chiron: { url: 'http://127.0.0.1:9/inject' }, eve: { url: 'http://127.0.0.1:9/inject' }, kot: { url: 'http://127.0.0.1:9/inject' } }))
  port = await freePort()
  proc = Bun.spawn(['bun', join(import.meta.dir, 'server.ts')], {
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH ?? '', HOME: home, CHANNEL_INBOX_ONLY: '1', TELEGRAM_HTTP_PORT: String(port), TELEGRAM_STATE_DIR: stateDir, AGENT_WORKSPACE_DIR: ws,
      MCP_READY_DELAY_MS: '200', CRAB_LABS_PLUGINS_ENV: join(root, 'no-machine-config'), HUB_SYNC: '0', USAGE_WALL_READ: '0', TYPESAFE_KEY_FILE: '/nonexistent/typesafe.env',
      ONSEN_BASE: `http://127.0.0.1:${onsen.port}/api/onsen`, ONSEN_SEND: 'kot', MAIL_ONSEN: '1', FLEET_CORE_BASE: `http://127.0.0.1:${onsen.port}`, AGENT_INBOX_SELF: 'kot', GENESIS_LANES: '1', LANES_AGENT: 'kot',
      LANES_TG_PORT: String(tg.port), LANES_DIR: join(root, 'lanes'), MCP_TOKEN_DIR: join(root, 'tok'), AGENT_INBOX_REGISTRY: join(root, 'registry.json') },
    stdout: 'ignore', stderr: 'ignore',
  })
  if (!await until(async () => (await health())?.ok === true, 20000)) throw new Error('the agent-inbox daemon did not start')
  client = new Client({ name: 'reply-ref-main', version: '0' }, { capabilities: {} })
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)))
}, 60000)
afterAll(async () => { try { await client?.close() } catch {}; try { proc?.kill() } catch {}; onsen?.stop(true); tg?.stop(true) })

/** what the Telegram daemon's router sends for a lane's reply_agent (lanes.ts reply_agent → laneMeshSend → /lanes/send) */
async function inboxRpc(path: string, body: Record<string, unknown>): Promise<any> {
  const tok = readFileSync(join(root, 'tok', String(port)), 'utf8').trim()
  const r = await fetch(`http://127.0.0.1:${port}/lanes/${path}`, { method: 'POST', headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
    body: JSON.stringify(body) })
  expect(r.status).toBe(200)
  return r.json()
}
const laneSend = (body: Record<string, unknown>) => inboxRpc('send', {
  lane: 'kot.reflex.38', owner: 'kot.reflex.38', thread: 'kot#t-0cc100', hop: 1, turn_id: 'kot.reflex.38.r1', line: 'call', ...body,
})
const lastSend = () => sends.at(-1)

test('a lane\'s reply naming its Call: /send carries refs.call; reply_to an event id gives no reply_to_id, a BTCC number gives both; none named, no refs.call', async () => {
  const a = await laneSend({ to: 'chiron', text: '23 × 7 = 161', reply_to: 'mesh-1795681792065-0cc1', no_reply: true, call: '422' })
  expect(a.delivered).toBe(true)
  expect(lastSend()).toMatchObject({ to: 'chiron', kind: 'peer_call', refs: { call: '422', thread: 'kot#t-0cc100' }, no_reply: true })
  expect(lastSend().payload.reply_to_id).toBeUndefined()
  expect(lastSend().payload.text).toBe('23 × 7 = 161')
  await laneSend({ to: 'chiron', text: '23 × 8 = 184', reply_to: '12601', no_reply: true, call: '424' })
  expect(lastSend()).toMatchObject({ refs: { call: '424' }, payload: { reply_to_id: 12601, no_reply: true } })
  expect((await laneSend({ to: 'chiron', text: '一則新的呼叫', because: 'chiron 在等' })).callId).toBe('422')
  expect(lastSend().refs?.call).toBeUndefined()
  await laneSend({ to: 'chiron', text: '不是號碼的 call', reply_to: 'x', no_reply: true, call: 'not-a-number' })
  expect(lastSend().refs?.call).toBeUndefined()
})

test('WO-227: the mailbox receives the call reference on replies and a fresh envelope for a third party', async () => {
  const mail = { line: 'mail', to: 'nestor', title: '淨額核對', ask: '無需動作，供公爵與馬保國算淨額用', text: '核對後淨額為 25。' }
  expect((await laneSend({ ...mail, reply_to: '34050' })).delivered).toBe(true)
  expect(mails.at(-1)).toMatchObject({ to: 'nestor', ask: mail.ask, body: mail.text, reply_to_id: 34050, refs: { conversation: 'mesh-34050' } })
  expect((await laneSend({ ...mail, reply_to: 'item-61-v1', call: '422' })).delivered).toBe(true)
  expect(mails.at(-1).refs).toEqual({ conversation: 'call:422' })
  expect((await laneSend({ ...mail, to: 'eve' })).delivered).toBe(true)
  expect(mails.at(-1).reply_to_id).toBeUndefined()
  expect(mails.at(-1).refs).toBeUndefined()
})

for (const peek of [false, true]) test('WO-227 #206588: KOT mails the result of Nestor’s 00:43Z main call, once (' + (peek ? 'v1 mailbox' : 'legacy open') + ')', async () => {
  mails.length = checked.length = opened.length = 0
  const read: { id: string; session: string }[] = []
  const kot = await import(`./lanes.ts?wo227-kot-${peek}`) as typeof import('./lanes.ts')
  const nestor = await import(`./lanes.ts?wo227-nestor-${peek}`) as typeof import('./lanes.ts')
  const prevDir = process.env.LANES_DIR, prevWake = process.env.LANES_WAKE_DECIDE
  process.env.LANES_WAKE_DECIDE = 'nestor'
  const id = '34050', answer = '核對後淨額為 25。', ask = '無需動作，供公爵與馬保國算淨額用'
  const startLaneRun = (agent: typeof kot, name: string, kind: 'mail' | 'reflex', ev: any) => {
    const dir = join(root, name + '-' + peek), lane = name + '.' + kind + '.1', thread = name + '#t-1234'
    mkdirSync(dir)
    process.env.LANES_DIR = dir
    writeFileSync(join(dir, 'router.json'), readFileSync(join(import.meta.dir, 'lanes-router.fleet.json')))
    agent.lanesInit({ role: 'tg', agent: name, workspaceDir: dir, transcriptDir: dir, httpPort: 0, log: () => {},
      authOk: () => true, mainStatus: () => ({ state: 'idle' }), registryNames: () => ['kot', 'nestor'], joeyChatId: () => '1',
      ...(peek ? { peekMail: (id: number) => peekOwnMail(id, name, async path => {
        const r = await fetch(`http://127.0.0.1:${onsen.port}${path}`, { headers: { authorization: `Bearer ${CRED}` } })
        return { status: r.status, json: await r.json() }
      }), readMail: (id: string, session: string) => { read.push({ id, session }) } } : {}) })
    const st = agent.__lanesState(), at = new Date().toISOString()
    st.lanes[lane] = { id: lane, kind, n: 1, session_id: 's', thread, status: 'running', created: at, last: at,
      transcript: join(dir, 'lane.jsonl'), runs: 1, tokens_in: 0, tokens_out: 0 }
    st.threads[thread] = { id: thread, lane, peer: null, hops: 0, tokens: 0, created: at, last: at }
    agent.__putQueue({ ev, lane, state: 'leased', attempts: 1, priority: 1, enqueued: at })
    return { runId: lane + '.r1', lane, evId: ev.id, closers: [], trigger: kind === 'mail' ? 'mail' : 'peer', cls: 'peer' } as any
  }
  const call = { id: 'mesh-' + id, btcc_msg_id: id, from: 'nestor', source: 'mesh', line: 'call', item_kind: 'peer_call', verified: true,
    text: '請核對淨額', meta: { ts: '2026-12-10T00:43:00Z' }, notif: { method: '', params: {} } }
  const caller = startLaneRun(kot, 'kot', 'reflex', call)
  const reader = startLaneRun(nestor, 'nestor', 'mail', { ...call, id: 'mail-ring', from: 'mailbox', line: 'mail', wake: 'mail', text: '讀信箱' })
  const router = createServer((req, res) => { void nestor.handleLanesHttp(new URL(req.url!, 'http://127.0.0.1'), req, res) })
  await new Promise<void>(resolve => router.listen(0, '127.0.0.1', resolve))
  try {
    const port = (router.address() as { port: number }).port
    const sent = await fetch(`http://127.0.0.1:${port}/lanes/outbound`, { method: 'POST',
      body: JSON.stringify({ owner: 'main', to: 'kot', line: 'call', msgId: Number(id), text: call.text, delivered: true }) })
    expect(sent.status).toBe(200)
    kot.__setMeshSend(laneSend)
    nestor.__setMailTool(b => inboxRpc('mail-tool', b))
    const mailId = 206588
    const result = await kot.callLaneTool(caller, 'reply_agent', { line: 'mail', to: 'nestor', title: '淨額', ask, text: answer, no_reply: true })
    expect(result).toContain('#' + mailId)
    expect(kot.__events().get(call.id)?.obligations).toContainEqual(expect.objectContaining({ kind: 'peer', state: 'met' }))
    if (peek) {
      // A ring can overlap take mode. A legacy open/check would complete the waiting Item before the main could claim it.
      nestor.useItemReceiver({ mode: { active: true } } as any)
      try {
        expect(await nestor.callLaneTool({ ...reader }, 'mailbox_check', { id: mailId })).toContain('交由主線')
        expect(nestor.__main().items(r => r.event === 'mail-' + mailId)).toHaveLength(0)
        expect(checked).not.toContain(mailId)
        expect(opened).not.toContain(mailId)
      } finally { nestor.useItemReceiver(null) }
      expect(await nestor.callLaneTool(reader, 'mailbox_check', { id: mailId })).toContain('交由主線')
    }
    expect(await nestor.callLaneTool(reader, 'mailbox_open', { id: mailId })).toContain('交由主線')
    expect(await nestor.callLaneTool(reader, 'mailbox_check', { id: mailId })).toContain('交由主線')
    const nextRun = { ...reader, mailSeen: undefined, mailRouted: undefined }
    expect(await nestor.callLaneTool(nextRun, 'mailbox_check', { id: mailId })).toContain('交由主線')
    const entries = nestor.__main().items(r => r.event === 'mail-' + mailId)
    expect(entries).toHaveLength(1)
    expect(entries[0]!.notif.params.content).toContain(answer)
    expect(entries[0]).toMatchObject({ state: 'queued', notif: { params: { meta: { reply_to_id: id, no_reply: 'true' } } } })
    expect(entries[0]!.reason).not.toBe('batched')
    expect(nestor.__lanesState().outbound[id]?.answer).toBe('mail-' + mailId)
    expect(nestor.__events().get('mail-' + mailId)?.obligations?.some(o => o.kind === 'peer')).toBe(false)
    expect(checked).not.toContain(mailId)
    expect(read).toHaveLength(0)
    if (peek) expect(opened).not.toContain(mailId)
    const ordinary = 206588 + mails.length
    nestor.__lanesState().outbound['34051'] = { owner: 'main', thread: null, peer: 'kot', awaiting: true }
    mails.push({ to: 'nestor', title: '知會', ask, body: '例行通知', no_reply: true })
    await nestor.callLaneTool(nextRun, 'mailbox_check', { id: ordinary })
    expect(checked).toContain(ordinary)
    if (peek) expect(opened).not.toContain(ordinary)
    expect(nestor.__main().items(r => r.event === 'mail-' + ordinary)).toHaveLength(0)
    nestor.__setMainConnected('nestor-main')
    const turn = { pid: process.pid, prompt_id: 'nestor-net', transcript_path: join(root, 'nestor-main.jsonl') }
    await nestor.__mainEvent({ event: 'UserPromptSubmit', ...turn })
    const delivered = await nestor.__mainEvent({ event: 'PostToolUse', tool_name: 'Read', ...turn, ...mainToolUse(turn.transcript_path) })
    expect(delivered.additionalContext).toContain(answer)
    expect(nestor.__main().items(r => r.event === 'mail-' + mailId)[0]).toMatchObject({ state: 'bound', prompt_id: turn.prompt_id })
    if (peek) expect(read).toEqual([{ id: String(mailId), session: 'main' }])
  } finally {
    kot.__setMeshSend(null); nestor.__setMailTool(null)
    await new Promise<void>(resolve => router.close(() => resolve()))
    if (prevDir === undefined) delete process.env.LANES_DIR; else process.env.LANES_DIR = prevDir
    if (prevWake === undefined) delete process.env.LANES_WAKE_DECIDE; else process.env.LANES_WAKE_DECIDE = prevWake
  }
})

test('the main\'s send_to_agent with reply_to: the daemon asks the router which Call that names, as the main gave it; refs.call when one, none otherwise', async () => {
  const send = async (args: Record<string, unknown>) => String(((await client!.callTool({ name: 'send_to_agent', arguments: args })) as any).content?.[0]?.text ?? '')
  const k = asked.length
  expect(await send({ line: 'call', to: 'chiron', reply_to: '12601', text: '161' })).toMatch(/^queued in /)
  expect(asked.slice(k)).toEqual([{ to: 'chiron', reply_to: '12601' }])
  expect(lastSend()).toMatchObject({ to: 'chiron', refs: { call: '424' }, payload: { reply_to_id: 12601, no_reply: true }, no_reply: true })
  // the did of its delivery (not a number: a call that is no answer to fleet-mail's rule, so it needs a because) still names the Call
  expect(await send({ line: 'call', to: 'chiron', reply_to: 'm-mwxajn16-1', because: 'chiron 在等結果', text: '161' })).toMatch(/^queued in /)
  expect(asked.at(-1)).toEqual({ to: 'chiron', reply_to: 'm-mwxajn16-1' })
  expect(lastSend().refs).toMatchObject({ call: '431' })
  expect(lastSend().payload.reply_to_id).toBeUndefined()
  const n = asked.length
  expect(await send({ line: 'call', to: 'eve', because: 'eve 在等', text: '新的事' })).toMatch(/^queued in /)
  expect(outbound.at(-1)).toMatchObject({ owner: 'main', to: 'eve', callId: '422', delivered: true })
  expect(asked.length).toBe(n)                                                              // no reply_to: nothing to ask
  expect(lastSend().refs?.call).toBeUndefined()
  expect(await send({ line: 'call', to: 'eve', reply_to: '12601', text: '回 eve' })).toMatch(/^queued in /)
  expect(lastSend().refs?.call).toBeUndefined()                                             // the router names no Call of eve's
}, 30000)

test('no local peer id refuses seen before any call, mail, reply or retry can go out', async () => {
  const count = sends.length + guarded.length
  const a = { to: 'eve', title: '確認', ask: '確認', text: 'GO', because: '確認', if_no_newer_from: 'seen' }
  const reply = { id: 81, body: 'GO', if_no_newer_from: 'seen' }
  for (const args of [{ ...a, line: 'mail' }, { ...a, line: 'call' }, reply]) {
    const r: any = await client!.callTool({ name: 'id' in args ? 'mailbox_reply' : 'send_to_agent', arguments: args })
    expect(r.isError).toBe(true)
    expect(r.content[0].text).toContain('I cannot tell what you have seen from eve')
    expect(r.content[0].text).toContain('cm<id>')
  }
  const lane = await inboxRpc('mail-tool', { name: 'mailbox_reply', lane: 'kot.mail.9', args: reply })
  expect(lane.text).toContain('cm<id>')
  expect((await laneSend(a)).text).toContain('cm<id>')
  expect(sends.length + guarded.length).toBe(count)
})

test('a delivery write failure warns in the tool result, including across daemons', async () => {
  const dir = join(root, 'broken')
  mkdirSync(join(dir, 'peer-deliveries.sqlite'), { recursive: true })
  const a = new PeerDeliveries('kot', dir, () => {})
  const b = new PeerDeliveries('kot', dir, () => {})
  const deps = {
    btcc: async () => ({ status: 200, json: { id: 1, from: 'eve', peer_message_id: 'cm1', body: 'GO' } }),
    call: async () => 'queued in test', core: async () => ({ status: 404, json: {} }),
    opened: () => a.record('main', 'eve', 'cm1'), deliveryWarning: () => a.warning(),
  }
  const opened = await callTool('mailbox_open', { id: 1 }, deps)
  expect(opened.content[0].text).toContain('⚠')
  const sent = await callTool('call', { to: 'eve', text: 'ok' }, { ...deps, deliveryWarning: () => b.warning() })
  expect(sent.content[0].text).toContain('⚠')
  expect(b.options('main', 'eve', 'seen').error).toContain('cm<id>')
  expect(b.options('main', 'eve', 'cm1').if_no_newer_from).toBe('cm1')
})

test('show in-flight traffic on success and refusal, without reading the parent mail to check a reply', async () => {
  const invoke = async (args: any) => {
    const r: any = await client!.callTool({ name: args.id ? 'mailbox_reply' : 'send_to_agent', arguments: args })
    const text = r.content[0].text
    expect(text).toContain(retraction.at)
    expect(text).toContain(retraction.id)
    expect(text.split(retraction.preview)).toHaveLength(2)
    expect(!!r.isError).toBe(!!args.if_no_newer_from)
  }
  const call = { line: 'call', to: 'eve', because: '在等', text: '等你確認' }
  const mail = { line: 'mail', to: 'eve', ask: '請確認', title: '確認', text: '等你確認' }
  await invoke(call)
  await invoke(mail)
  await invoke({ id: 81, body: '等你確認' })
  const before = outbound.length
  await invoke({ ...call, text: 'GO', if_no_newer_from: 'cm51' })
  expect(lastSend().if_no_newer_from).toBe('cm51')
  expect(outbound).toHaveLength(before)
  await invoke({ ...mail, if_no_newer_from: 34411 })
  await invoke({ id: 81, body: 'GO', if_no_newer_from: 'cm51' })
  const lane = await inboxRpc('mail-tool', { name: 'mailbox_reply', args: { id: 81, body: 'GO', if_no_newer_from: 'cm51' }, lane: 'kot.mail.4' })
  expect(lane.isError).toBe(true)
  expect(lane.text).toContain(retraction.preview)
  expect(guarded).toMatchObject([{ path: '/mail/send/guarded', if_no_newer_from: 34411 },
    { path: '/mail/81/reply/guarded', if_no_newer_from: 'cm51' },
    { path: '/mail/81/reply/guarded', if_no_newer_from: 'cm51', sender_session: 'kot.mail.4' }])
  expect(opened).not.toContain(81)
  const tools = (await client!.listTools()).tools
  for (const name of ['send_to_agent', 'mailbox_reply']) expect(tools.find(t => t.name === name)?.inputSchema.properties).toHaveProperty('if_no_newer_from')
}, 30_000)

test('unguarded main and lane replies survive an unavailable lookup, guarded ones stop and successful lane replies mark lane_read', async () => {
  for (const guard of [undefined, 'seen']) {
    const args = { id: 88, body: '回答', if_no_newer_from: guard }
    const main: any = await client!.callTool({ name: 'mailbox_reply', arguments: args })
    const lane = await inboxRpc('mail-tool', { name: 'mailbox_reply', args, lane: 'kot.mail.4' })
    expect(!!main.isError).toBe(!!guard)
    expect(!!lane.isError).toBe(!!guard)
    expect(replies).toHaveLength(2)
  }
  expect(logOf()).toContain('mailbox_reply #88')
  expect(laneOpens).toHaveLength(0)
  const lane = await inboxRpc('mail-tool', { name: 'mailbox_reply', args: { id: 81, body: '回答' }, lane: 'kot.mail.4' })
  expect(!!lane.isError).toBe(false)
  expect(laneOpens).toEqual(['?by=lane&lane=kot.mail.4'])
}, 30000)

test('the lane inbox adapter preserves guards on both rails', async () => {
  const guard = { if_no_newer_from: 'cm71', to: 'eve', text: 'GO' }
  expect((await laneSend({ ...guard, because: '正在等' })).text).toContain(retraction.preview)
  expect(lastSend()).toMatchObject({ if_no_newer_from: 'cm71', payload: { lane: 'kot.reflex.38' } })
  expect((await laneSend({ ...guard, line: 'mail', title: '確認', ask: '執行' })).text).toContain(retraction.preview)
  expect(guarded.at(-1)).toMatchObject({ if_no_newer_from: 'cm71', sender_session: 'kot.reflex.38' })
})

test('main and lane sends and mailbox replies use the same per-session deliveries across daemons', async () => {
  const tg = new PeerDeliveries('kot', join(root, 'lanes'), console.warn)
  tg.record('main', 'eve', 'cm105')
  tg.record('kot.reflex.38', 'eve', 'cm104')
  tg.record('kot.mail.4', 'eve', 'cm91')
  tg.record('main', 'eve', 'cm99') // delayed delivery, smaller inbox id
  tg.record('main', 'chiron', 'cm115')
  const sid = crypto.randomUUID()
  const dir = join(root, 'home', '.claude', 'projects', join(root, 'ws').replace(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(root, 'lanes', 'main-expected'), sid)
  const before = Date.now() + 5
  const assistant = (at: number) => JSON.stringify({ type: 'assistant', message: { id: 'one-response' }, timestamp: new Date(at).toISOString() }) + '\n'
  writeFileSync(join(dir, sid + '.jsonl'), assistant(before) + assistant(before + 2))
  for (const session of ['main', 'kot.mail.4', 'kot.reflex.38']) tg.record(session, 'eve', 'cm120', before + 1)
  const args = { to: 'eve', text: 'GO', if_no_newer_from: 'seen', because: '等結果', title: '確認', ask: '確認' }
  const reply = { id: 81, body: 'GO', if_no_newer_from: 'seen' }
  await client!.callTool({ name: 'send_to_agent', arguments: { ...args, line: 'call' } })
  expect(lastSend()).toMatchObject({ if_no_newer_from: 'cm105', seen_ids: ['cm105', 'cm99'] })
  await client!.callTool({ name: 'mailbox_reply', arguments: reply })
  expect(guarded.at(-1)).toMatchObject({ if_no_newer_from: 'cm105' })
  await inboxRpc('mail-tool', { name: 'mailbox_reply', args: reply, lane: 'kot.mail.4', before })
  expect(guarded.at(-1)).toMatchObject({ if_no_newer_from: 'cm91' })
  await laneSend({ ...args, line: 'mail', before })
  expect(guarded.at(-1)).toMatchObject({ if_no_newer_from: 'cm104' })
  await laneSend({ ...args, before })
  expect(lastSend()).toMatchObject({ if_no_newer_from: 'cm104' })
}, 30000)

test('out-of-order or duplicate deliveries preserve the latest 100 exact ids and never leak to another agent', () => {
  const dir = join(root, 'bounded')
  const a = new PeerDeliveries('kot', dir, console.warn)
  for (let n = 120; n >= 1; n--) a.record('main', 'eve', 'cm' + n)
  a.record('main', 'eve', 'cm30')
  a.record('main', 'eve', '501')
  expect(new PeerDeliveries('kot', dir, console.warn).options('kot.main', 'eve', 'seen')).toEqual({
    if_no_newer_from: 'cm120', seen_ids: Array.from({ length: 100 }, (_, i) => 'cm' + (120 - i)) })
  expect(new PeerDeliveries('adam', dir, console.warn).options('main', 'eve', 'seen')).toHaveProperty('error')
})

test('lane mail and reply carry a retry key to guarded routes', async () => {
  const guard = { if_no_newer_from: 'cm51', idempotency_key: 'decision-1' }
  await laneSend({ ...guard, line: 'mail', to: 'eve', title: '確認', ask: '執行', text: 'GO' })
  expect(guarded.at(-1)).toMatchObject({ ...guard, path: '/mail/send/guarded' })
  await inboxRpc('mail-tool', { name: 'mailbox_reply', args: { ...guard, id: 81, body: 'GO' }, lane: 'kot.mail.4' })
  expect(guarded.at(-1)).toMatchObject({ ...guard, path: '/mail/81/reply/guarded' })
})

test('8321833 and rollback: no new fields without a guard and never downgrade a guarded request', async () => {
  const tg = new PeerDeliveries('kot', join(root, 'lanes'), console.warn)
  for (const session of ['main', 'kot.reflex.38']) tg.record(session, 'eve', 'cm808')
  const call = { line: 'call', text: 'answer', to: 'eve', because: '等結果' }
  const mail = { ...call, line: 'mail', title: '確認', ask: '確認' }
  try {
    for (const args of [call, mail, { id: 81, body: 'answer' }]) {
      const reply = 'id' in args
      for (const lane of [false, true]) for (const status of [200, 400, 404]) {
        if (status === 404 && args === call) continue
        strictServer = status
        attempts.length = 0
        const a = { ...args, ...(status !== 200 ? { if_no_newer_from: 'cm808' } : {}) }
        const r: any = !lane ? await client!.callTool({ name: reply ? 'mailbox_reply' : 'send_to_agent', arguments: a })
          : reply ? await inboxRpc('mail-tool', { name: 'mailbox_reply', args: a, lane: 'kot.reflex.38' }) : await laneSend(a)
        expect(attempts).toHaveLength(1)
        if (status === 200) {
          expect(attempts[0].fields).toEqual([])
          expect(r.isError || r.delivered === false).toBe(false)
        } else {
          expect(attempts[0].fields).toContain('if_no_newer_from')
          expect(r.isError || r.delivered === false).toBe(true)
          expect(lane ? r.text : r.content[0].text).toContain('Onsen server does not support guards yet')
        }
      }
    }
  } finally { strictServer = undefined }
}, 30000)
