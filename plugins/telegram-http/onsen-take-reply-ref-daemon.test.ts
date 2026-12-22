// WO-175 item 2, the agent-inbox daemon's half end to end: a real agent-inbox daemon (server.ts, lanes on, ONSEN_SEND) against a stand-in Onsen (onsen5.py's
// /send: refs is a key → value object; an Onsen that does not know a key answers 400 「unknown field … in refs」) and a stand-in Telegram daemon (its
// router's /lanes/call-answered, the one place that knows which Call a reply_to names). No BTCC here: an item answered has no BTCC number, as on the lab.
//   a lane's reply (the router's /lanes/send with `call`): /send's refs.call is that call id; reply_to an event id (not a number) gives no
//   payload.reply_to_id; a BTCC number gives both; no call → no refs.call
//   the main's send_to_agent asks the router for the explicit reference or the call bound to this turn and sends it as refs.call
//   a Core that refuses refs.call: the main receives the refusal and the named write is not queued
import { test, expect, afterAll, beforeAll } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { until, freePort } from './test-fixtures/tg-daemon.ts'

const REF_KEYS = ['btcc_msg_id', 'run_id', 'ticket', 'alert', 'thread', 'op', 'form', 'schedule', 'run', 'incident', 'conversation']
let oldOnsen = false, takeReady = true
let ownershipResponse: (() => Response) | undefined
const mailbox: any[] = [], decisions: any[] = [], replies: any[] = []
const sends: any[] = [], asked: any[] = [], callLookups: string[] = []
const reports: any[] = []
const stored = new Map<string, number>()
let seq = 0
const callOf: Record<string, string> = { 'item-known-v1': '9', '12601': '424', 'm-mwxajn16-1': '431' }      // what the router answers for a reply_to (as the main gave it)
let onsen: ReturnType<typeof Bun.serve>, tg: ReturnType<typeof Bun.serve>
let root = '', port = 0, proc: { kill(): void; exited: Promise<number> } | null = null, client: Client | null = null
const health = () => fetch(`http://127.0.0.1:${port}/healthz`).then(r => r.json()).catch(() => null) as Promise<any>

function spawnInbox(listenPort: number, lanes: boolean) {
  const home = join(root, 'home'), ws = join(root, 'ws'), stateDir = mkdtempSync(join(ws, 'inbox-'))
  return Bun.spawn([process.execPath, '--no-env-file', '--preload', join(import.meta.dir, 'test-fixtures/item-daemon.ts'), join(import.meta.dir, 'server.ts')], {
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH ?? '', HOME: home, TMPDIR: root, GIT_ALLOW_PROTOCOL: 'file', CHANNEL_INBOX_ONLY: '1', TELEGRAM_HTTP_PORT: String(listenPort), TELEGRAM_STATE_DIR: stateDir, AGENT_WORKSPACE_DIR: ws,
      MCP_READY_DELAY_MS: '200', CRAB_LABS_PLUGINS_ENV: join(root, 'no-machine-config'), HUB_SYNC: '0', USAGE_WALL_READ: '0', TYPESAFE_KEY_FILE: join(root, 'no-key'),
      ONSEN_BASE: `http://127.0.0.1:${onsen.port}/api/onsen`, ONSEN_SEND: 'adam',
      MAIL_ONSEN: '1', FLEET_CORE_BASE: `http://127.0.0.1:${onsen.port}`, AGENT_INBOX_SELF: 'adam', GENESIS_LANES: lanes ? '1' : '0', LANES_AGENT: 'adam',
      LANES_TG_PORT: String(tg.port), LANES_DIR: join(root, 'lanes'), MCP_TOKEN_DIR: join(root, 'tok'), AGENT_INBOX_REGISTRY: join(root, 'registry.json') },
    stdout: 'ignore', stderr: 'ignore',
  })
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'onsen-reply-ref-'))
  onsen = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    const path = new URL(req.url).pathname.replace(/^\/api\/onsen/, '')
    if (path === '/api/mesh/mailbox/post/inject') {
      const body = await req.json() as any
      if (body.reply_to_id != null && !/^[0-9]+$/.test(String(body.reply_to_id))) return Response.json({}, { status: 400 })
      mailbox.push(body)
      return Response.json({ injected: true })
    }
    if (req.headers.get('authorization') !== 'Bearer test-member') return Response.json({ detail: 'auth' }, { status: 401 })
    if (path === '/mail/701/decide') return Response.json({ id: 701, lane: 'adam.mail.1', from: 'eve', decision: 'as_recommended' })
    if (path === '/v1/mail/701') return Response.json({ data: { id: '701', from: 'eve', to: ['adam'], conversation_id: '607', refs: [{ kind: 'mail', value: '607' }] } })
    if (path === '/mail/701') return Response.json({ id: 701, from: 'eve', conversation_id: '607' })
    if (path === '/mail/701/reply') {
      replies.push(await req.json())
      return Response.json({ id: 702, stored: true })
    }
    if (path === '/v1/calls') {
      const query = new URL(req.url).searchParams
      callLookups.push(query.toString())
      if (query.get('caller') === 'eve' && query.get('recipient') === 'adam')
        return Response.json({ items: query.get('ref_value') === '701' ? [{ id: '61' }] : [] })
    }
    if (path === '/send' && req.method === 'POST') {
      const b: any = await req.json()
      sends.push(b)
      const bad = Object.keys(b.refs ?? {}).filter(k => !(oldOnsen ? REF_KEYS : [...REF_KEYS, 'call']).includes(k)).sort()
      if (bad.length) return Response.json({ detail: `unknown ${bad.length === 1 ? 'field' : 'fields'} ${bad.join(', ')} in refs; allowed: ${REF_KEYS.join(', ')}` }, { status: 400 })
      const key = JSON.stringify([b.to, b.dedupe])
      const prior = stored.get(key)
      if (prior) return Response.json({ results: [{ to: b.to, seq: prior, duplicate: true, pulling: true }] })
      stored.set(key, ++seq)
      return Response.json({ results: [{ to: b.to, seq, duplicate: false, pulling: true }] })
    }
    return Response.json({ detail: 'no route' }, { status: 404 })
  } })
  tg = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    const path = new URL(req.url).pathname
    const b: any = req.method === 'POST' ? await req.json().catch(() => ({})) : {}
    if (path === '/healthz') return Response.json({ agent: 'adam', connector: { take_selected: true, take_ready: takeReady } })
    if (path === '/lanes/outbound') reports.push(b)
    if (path === '/lanes/route') {
      decisions.push(b)
      return Response.json({ target: 'lane', lane: 'adam.mail.1' })
    }
    if (path === '/lanes/call-answered') {
      asked.push(b)
      if (ownershipResponse) return ownershipResponse()
      if (b.to === 'eve' && b.reply_to != null) return Response.json({ reply_to: String(b.reply_to) })
      if (b.to === 'chiron' && b.reply_to == null && !b.explicit_work) return Response.json({ reply_to: 'item-122-v1', call: '9' })
      return Response.json({ call: b.to === 'chiron' ? callOf[String(b.reply_to)] ?? null : null })
    }
    return Response.json({})
  } })
  for (const dir of ['home', 'ws', 'tok']) mkdirSync(join(root, dir), { recursive: true })
  writeFileSync(join(root, 'registry.json'), JSON.stringify({ post: { url: `http://127.0.0.1:${onsen.port}/api/mesh/mailbox/post/inject` }, chiron: { url: 'http://127.0.0.1:9/inject' }, eve: { url: 'http://127.0.0.1:9/inject' }, adam: { url: 'http://127.0.0.1:9/inject' } }))
  port = await freePort()
  proc = spawnInbox(port, true)
  if (!await until(async () => (await health())?.ok === true, 20000)) throw new Error('the agent-inbox daemon did not start')
  client = new Client({ name: 'reply-ref-main', version: '0' }, { capabilities: {} })
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`),
    { requestInit: { headers: { Authorization: 'Bearer test-loopback' } } }))
}, 60000)
afterAll(async () => {
  try { await client?.close() } finally {
    proc?.kill(); await proc?.exited
    onsen?.stop(true); tg?.stop(true)
    if (root) rmSync(root, { recursive: true, force: true })
  }
})

/** what the Telegram daemon's router sends for a lane's reply_agent (lanes.ts reply_agent → laneMeshSend → /lanes/send) */
async function laneSend(body: Record<string, unknown>): Promise<any> {
  const r = await fetch(`http://127.0.0.1:${port}/lanes/send`, { method: 'POST', headers: { authorization: 'Bearer test-loopback', 'content-type': 'application/json' },
    body: JSON.stringify({ lane: 'adam.reflex.38', owner: 'adam.reflex.38', thread: 'adam#t-0cc100', hop: 1, turn_id: 'adam.reflex.38.r1', line: 'call', ...body }) })
  expect(r.status).toBe(200)
  return r.json()
}
const lastSend = () => sends.at(-1)

test('a lane\'s reply naming its Call: /send carries refs.call; reply_to an event id gives no reply_to_id, a BTCC number gives both; none named, no refs.call', async () => {
  const a = await laneSend({ to: 'chiron', text: '23 × 7 = 161', reply_to: 'mesh-1795681792065-0cc1', no_reply: true, call: '422' })
  expect(a.delivered).toBe(true)
  expect(lastSend()).toMatchObject({ to: 'chiron', kind: 'peer_call', refs: { call: '422', thread: 'adam#t-0cc100' }, no_reply: true })
  expect(lastSend().payload.reply_to_id).toBeUndefined()
  expect(lastSend().payload.text).toBe('23 × 7 = 161')
  await laneSend({ to: 'chiron', text: '23 × 8 = 184', reply_to: '12601', no_reply: true, call: '424' })
  expect(lastSend()).toMatchObject({ refs: { call: '424' }, payload: { reply_to_id: 12601, no_reply: true } })
  await laneSend({ to: 'chiron', text: '一則新的呼叫', because: 'chiron 在等' })
  expect(lastSend().refs?.call).toBeUndefined()
  await laneSend({ to: 'chiron', text: '不是號碼的 call', reply_to: 'x', no_reply: true, call: 'not-a-number' })
  expect(lastSend().refs?.call).toBeUndefined()
})

test('the main\'s send_to_agent with reply_to: the daemon asks the router which Call that names, as the main gave it; refs.call when one, none otherwise', async () => {
  const send = async (args: Record<string, unknown>) => String(((await client!.callTool({ name: 'send_to_agent', arguments: args })) as any).content?.[0]?.text ?? '')
  const count = sends.length
  const unknown = await client!.callTool({ name: 'send_to_agent', arguments: { line: 'call', to: 'chiron', reply_to: 'item-example', text: 'answer' } })
  expect(unknown.isError).toBe(true)
  expect(sends).toHaveLength(count)
  expect(await send({ line: 'call', to: 'chiron', reply_to: 'item-known-v1', text: 'answer' })).toMatch(/^delivered/)
  expect(lastSend()).toMatchObject({ refs: { call: '9' }, no_reply: true })
  const k = asked.length
  expect(await send({ line: 'call', to: 'chiron', reply_to: '12601', text: '161' })).toMatch(/^delivered/)
  expect(asked.slice(k)).toEqual([{ to: 'chiron', reply_to: '12601' }])
  expect(lastSend()).toMatchObject({ to: 'chiron', refs: { call: '424' }, payload: { reply_to_id: 12601, no_reply: true }, no_reply: true })
  // the did of its delivery (not a number: a call that is no answer to fleet-mail's rule, so it needs a because) still names the Call
  expect(await send({ line: 'call', to: 'chiron', reply_to: 'm-mwxajn16-1', because: 'chiron 在等結果', text: '161' })).toMatch(/^delivered/)
  expect(asked.at(-1)).toEqual({ to: 'chiron', reply_to: 'm-mwxajn16-1' })
  expect(lastSend().refs).toMatchObject({ call: '431' })
  expect(lastSend().payload.reply_to_id).toBeUndefined()
  expect(await send({ line: 'call', to: 'chiron', text: '12' })).toMatch(/^delivered/)
  expect(asked.at(-1)).toEqual({ to: 'chiron' })
  expect(lastSend()).toMatchObject({ to: 'chiron', refs: { call: '9' }, no_reply: true, payload: { no_reply: true, text: '12' } })
  expect(lastSend().payload.reply_to_id).toBeUndefined()
  expect(await send({ line: 'call', to: 'chiron', because: '另一件事', text: '請做 B' })).toMatch(/^delivered/)
  expect(asked.at(-1)).toEqual({ to: 'chiron', explicit_work: true })
  expect(lastSend().refs?.call).toBeUndefined()
  expect(lastSend().no_reply).not.toBe(true)
  expect(lastSend().payload.reply_to_id).toBeUndefined()
  expect(await send({ line: 'call', to: 'eve', because: 'eve 在等', text: '新的事' })).toMatch(/^delivered/)
  expect(asked.at(-1)).toEqual({ to: 'eve', explicit_work: true })
  expect(lastSend().refs?.call).toBeUndefined()
  expect(await send({ line: 'call', to: 'eve', reply_to: '12601', text: '回 eve' })).toMatch(/^delivered/)
  expect(lastSend().refs?.call).toBeUndefined()                                             // the router names no Call of eve's
}, 30000)

test('a quote-only reply keeps the local delivery ID when the wire uses mail number 1001', async () => {
  ownershipResponse = () => Response.json({ reply_to: '1001' })
  const did = 'm-mail-1001'
  try {
    const args = { line: 'call', to: 'chiron', text: '關於郵件 1001，請照原定時程交貨。', reply_to: did }
    const result = await client!.callTool({ name: 'send_to_agent', arguments: args })
    expect((result.content as any[])[0].text).toMatch(/^delivered/)
    expect(lastSend().payload.reply_to_id).toBe('mesh-1001')
    expect(reports.at(-1)).toMatchObject({ delivered: true, reply_to: did, quote_only: true })
  } finally { ownershipResponse = undefined }
})

// Independent review repro: a mixed-version TG can return the same claim key for all three lookups.
test.each([false, true])('a held Call keeps both parts and a follow-up (TG reserves one result key: %p)', async reserves => {
  const before = stored.size, start = sends.length
  const canonical = 'call:item:122:c1:result'
  let first = true
  ownershipResponse = () => {
    const result = { idem: canonical, ...(reserves && first && { reserved: true }) }
    first = false
    return Response.json({ reply_to: '12601', call: '424', result })
  }
  try {
    for (const [text, args] of [['part 1/2', { reply_to: '12601' }], ['part 2/2', { reply_to: '12601' }],
      ['unrelated follow-up', { because: 'new question' }]] as const) {
      const r = await client!.callTool({ name: 'send_to_agent', arguments: { line: 'call', to: 'chiron', text, ...args } })
      expect((r.content as any[])[0].text).toMatch(/^delivered/)
    }
    expect(stored.size - before).toBe(3)
    expect(sends.slice(start).filter(s => s.dedupe === canonical)).toHaveLength(reserves ? 1 : 0)
    if (reserves) expect(sends[start].dedupe).toBe(canonical)
    expect(sends.slice(start, start + 2).map(s => [s.refs.call, s.payload.text])).toEqual([['424', 'part 1/2'], ['424', 'part 2/2']])
  } finally { ownershipResponse = undefined }
})

test('a permanent refusal of a named result is returned directly to the main', async () => {
  ownershipResponse = () => Response.json({ reply_to: '12601', call: '424', result: { idem: 'call:item:122:c1:result' } })
  oldOnsen = true
  try {
    const r = await client!.callTool({ name: 'send_to_agent', arguments: { line: 'call', to: 'chiron', reply_to: '12601', text: 'result' } })
    expect(r.isError).toBe(true)
    expect((r.content as any[])[0].text).toContain('HTTP 400')
  } finally { ownershipResponse = undefined; oldOnsen = false }
})

test('an ordinary quote links the original without filing a result on an unheld Call', async () => {
  for (const [ref, wire] of [['702', 'mesh-702'], ['701', 'mesh-701'], ['999999999999999999', 'mesh-999999999999999999'],
    ['mesh-701', 'mesh-701'], ['m-prompt-8', 'm-prompt-8'], ['item-93-v1', 'item-93-v1']] as const) {
    const r = await client!.callTool({ name: 'send_to_agent', arguments: { line: 'call', to: 'eve', reply_to: ref, text: 'ordinary reply' } })
    expect(r.isError).not.toBe(true)
    expect(lastSend()).toMatchObject({ to: 'eve', no_reply: true, payload: { reply_to_id: wire, no_reply: true } })
    expect(lastSend().refs?.call).toBeUndefined()
    expect((await laneSend({ to: 'eve', text: 'ordinary lane reply', reply_to: ref, no_reply: true })).delivered).toBe(true)
    expect(lastSend()).toMatchObject({ no_reply: true, payload: { reply_to_id: wire, no_reply: true } })
    expect(lastSend().refs?.call).toBeUndefined()
  }
  expect(callLookups).toEqual([])
})

test('an inbox with lanes off accepts a quoted TG lane message with its loopback token', async () => {
  const p = await freePort(), inbox = spawnInbox(p, false), base = `http://127.0.0.1:${p}`
  const send = (fields: Record<string, unknown>, token = 'test-loopback') => fetch(base + '/lanes/send', {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ to: 'eve', text: 'quote through paired inbox', line: 'call', no_reply: true, reply_to: '701', ...fields }),
  })
  try {
    expect(await until(() => fetch(base + '/healthz').then(r => r.ok).catch(() => false), 20000)).toBe(true)
    const before = sends.length
    expect((await send({}, 'wrong')).status).toBe(403)
    expect((await send({ call: '61' })).status).toBe(404)
    expect((await send({ reply_to: null })).status).toBe(404)
    expect(sends).toHaveLength(before)
    expect((await (await send({})).json()).delivered).toBe(true)
    expect(lastSend()).toMatchObject({ payload: { reply_to_id: 'mesh-701', no_reply: true }, no_reply: true })
    expect(lastSend().refs?.call).toBeUndefined()
  } finally { inbox.kill(); await inbox.exited }
}, 30000)

test('a paired lanes-off inbox routes a decision, writes its mail and sends the requested call with the same conversation', async () => {
  const p = await freePort(), inbox = spawnInbox(p, false), base = `http://127.0.0.1:${p}`
  const post = (path: string, body: object, token = 'test-loopback') => fetch(base + path, {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  try {
    expect(await until(() => fetch(base + '/healthz').then(r => r.ok).catch(() => false), 20000)).toBe(true)
    const decision = { id: 701, decision: 'as_recommended', line: 'call', because: '時限將至' }
    expect((await post('/lanes/mail-tool', {}, 'wrong')).status).toBe(403)
    const result = await (await post('/mail/decide', decision)).json()
    expect(result.isError, result.text).toBe(false)
    const delivery = decisions.at(-1).delivery
    expect(delivery).toEqual({ line: 'call', because: decision.because })
    const args = { id: 701, body: '請回覆時間？' }
    const saved = await (await post('/lanes/mail-tool', { name: 'mailbox_reply', args, lane: 'adam.mail.1' })).json()
    expect(saved).toMatchObject({ isError: false, to: 'eve', conversation_id: '607' })
    expect(replies).toHaveLength(1)
    const call = { ...delivery, to: saved.to, text: args.body, reply_to: args.id, no_reply: false }
    expect((await post('/lanes/send', call)).status).toBe(404)
    const refs = { conversation: saved.conversation_id }
    expect((await (await post('/lanes/send', { ...call, refs })).json()).delivered).toBe(true)
    expect(lastSend()).toMatchObject({ to: 'eve', refs, payload: { reply_to_id: 'mail-701', thread: 'mail-607' } })
    expect(lastSend().no_reply).not.toBe(true)
    expect(lastSend().payload.no_reply).not.toBe(true)
    expect(lastSend().payload.text).toContain(decision.because)
  } finally { inbox.kill(); await inbox.exited }
}, 30000)

test('the paired sender can send new messages while a Call result waits for take confirmation', async () => {
  const before = sends.length
  const reply = { to: 'chiron', text: 'checked', reply_to: '12601', no_reply: true, call: '424' }
  takeReady = false
  try {
    expect((await laneSend({ to: 'eve', text: 'new message', no_reply: true })).delivered).toBe(true)
    expect(lastSend().payload.text).toBe('new message')
    expect((await laneSend(reply)).delivered).toBe(false)
    expect(sends).toHaveLength(before + 1)
  } finally { takeReady = true }
  expect((await laneSend(reply)).delivered).toBe(true)
  expect(sends).toHaveLength(before + 2)
  expect(lastSend().refs.call).toBe('424')
})


test('the paired main consults TG with inbox lanes off; an unavailable lookup succeeds only after a durable handoff', async () => {
  const p = await freePort(), inbox = spawnInbox(p, false)
  const sdk = new Client({ name: 'mixed-main', version: '1' }, { capabilities: {} })
  const send = () => sdk.callTool({ name: 'send_to_agent', arguments: { line: 'call', to: 'chiron', reply_to: '12601', text: 'main result' } })
  const dir = join(root, 'onsen-peer-results', 'adam')
  try {
    expect(await until(() => fetch(`http://127.0.0.1:${p}/healthz`).then(r => r.ok).catch(() => false), 20000)).toBe(true)
    await sdk.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${p}/mcp`), { requestInit: { headers: { Authorization: 'Bearer test-loopback' } } }))
    expect((await send()).isError).not.toBe(true)
    expect(lastSend().refs.call).toBe('424')
    const before = sends.length
    for (const failed of [() => Response.json({ call: null }, { status: 503 }), () => Response.json({}), () => new Response('truncated')]) {
      ownershipResponse = failed
      const r = await send()
      expect(r.isError).not.toBe(true)
      expect((r.content as any[])[0].text).toContain('已落盤')
    }
    const pending = readdirSync(dir).map(f => JSON.parse(readFileSync(join(dir, f), 'utf8')))
    expect(pending).toHaveLength(3)
    for (const record of pending) expect(record).toMatchObject({ ref: '12601', to: 'chiron', payload: { text: 'main result' } })
    const guarded = await sdk.callTool({ name: 'send_to_agent', arguments: {
      line: 'call', to: 'chiron', reply_to: '12601', text: 'guarded result', if_no_newer_from: 'cm51',
    } })
    expect(guarded.isError).not.toBe(true)
    const note = (guarded.content as any[])[0].text
    expect(note).toContain('已落盤')
    expect(note).toContain('if_no_newer_from')
    expect(note).not.toContain('自動重送')
    const saved = readdirSync(dir).map(f => JSON.parse(readFileSync(join(dir, f), 'utf8')))
    expect(saved.find(r => r.payload.text === 'guarded result').facts.if_no_newer_from).toBe('cm51')
    renameSync(dir, dir + '-saved')
    writeFileSync(dir, 'unwritable queue directory')
    const r = await send()
    expect(r.isError).toBe(true)
    expect((r.content as any[])[0].text).toContain('請重送')
    expect(sends).toHaveLength(before)
  } finally {
    ownershipResponse = undefined
    await sdk.close(); inbox.kill(); await inbox.exited
  }
}, 30000)

test('mailbox delivery retains item and numeric references during take preflight', async () => {
  takeReady = false
  const before = sends.length
  try {
    for (const ref of ['item-243-v2', '713', 'mesh-714', '999999999999999999']) {
      expect((await laneSend({ to: 'post', text: 'mailbox reply', no_reply: true, reply_to: ref })).delivered).toBe(true)
    }
    expect(mailbox.map(m => m.reply_to_id)).toEqual([undefined, 713, 714, '999999999999999999'])
    expect(mailbox[0].text).toContain('item-243-v2')
    expect(mailbox.every(m => m.no_reply)).toBe(true)
    expect(sends).toHaveLength(before)
  } finally { takeReady = true }
})
