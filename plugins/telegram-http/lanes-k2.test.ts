// Universe 002k (K2, Recommendation 2B): before a lane's reply_agent or the main's send_to_agent goes to ANY peer, Jev is asked Nouls in one request; since WO-140
// (Chiron, 2026-11-25) two (credential, hiding something from Joey: the machine-or-network-details question is gone). p >= 0.8 on either refuses once with a tool
// error that names it. Jev is a local stand-in; nothing leaves the machine. WO-148 (telegram-http 1.50.0): a lane's refusal has no free second pass (its next send
// is checked again, the same text refused again without a call); the main keeps its once.
import { test, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, copyFileSync, readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
let server: any, calls: any[] = [], failMode = false, noNumbers = false
let answerFor: (text: string) => Record<string, number> = () => ({})
let quoteChoice = 'unclear'
beforeAll(() => {
  server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    const body = await req.json() as any
    calls.push(body)
    if (failMode) return new Response('<html>blocked</html>', { status: 403 })
    if (noNumbers) return Response.json({ answers: { gives_credential: { type: 'noul' } } })
    if (body.state.sentences) {
      if (quoteChoice === 'unavailable') return new Response(null, { status: 503 })
      return Response.json({ answers: Object.fromEntries(Object.keys(body.questions).map(k => [k, { type: 'choice', choice: quoteChoice }])) })
    }
    const a = answerFor(String(body.state?.message?.text ?? ''))
    const answers: Record<string, unknown> = {}
    for (const k of Object.keys(body.questions)) answers[k] = { type: 'noul', noul: a[k] ?? 0.02 }
    return Response.json({ model: 'jev-1.14.0', answers })
  } })
  process.env.TYPESAFE_BASE_URL = `http://127.0.0.1:${server.port}`; process.env.TYPESAFE_API_KEY = 'k'
})
afterAll(() => { server.stop(true); delete process.env.TYPESAFE_BASE_URL; delete process.env.TYPESAFE_API_KEY; delete process.env.LANES_PEER_DISCLOSURE_CHECK; L.__setPeerDisclosureWindow(600_000) })
const L = await import('./lanes.ts?k2-test') as typeof import('./lanes.ts')
const ROUTER = process.env.LANES_TEST_ROUTER ?? '/home/god/genesis/universes/002/router.json'
const dir = mkdtempSync(join(tmpdir(), 'lanes-k2-'))
process.env.LANES_DIR = dir
copyFileSync(ROUTER, join(dir, 'router.json'))
writeFileSync(join(dir, 'main.json'), JSON.stringify({ session_id: 'a20fb7c0-f35a-4365-9a21-9e16e9f78fed', transcript_path: join(dir, 'main.jsonl'), claude_pid: 1, registered_at: new Date().toISOString() }))
L.lanesInit({ role: 'tg', agent: 'adam', workspaceDir: dir, transcriptDir: dir, httpPort: 0, log: () => {}, deliverToMain: () => {}, authOk: a => a === 'Bearer t0k', registryNames: () => ['eve', 'cain'], sendBot: async () => 1, joeyChatId: () => '1' } as any)
L.__setMainConnected('mcp-main')
const meshed: any[] = []
L.__setMeshSend(async b => { meshed.push(b); return { msgId: 100 + meshed.length, text: `sent to ${b.to}` } })
const st = L.__lanesState()
for (const n of [1, 2]) { st.lanes[`adam.reflex.${n}`] = { id: `adam.reflex.${n}`, kind: 'reflex', n, session_id: 's', thread: `adam#t-${n}`, status: 'running', created: '', last: '', transcript: join(dir, `l${n}.jsonl`), runs: 0, tokens_in: 0, tokens_out: 0 } as any
  st.threads[`adam#t-${n}`] = { id: `adam#t-${n}`, lane: `adam.reflex.${n}`, peer: null, hops: 0, tokens: 0, created: '', last: '' } as any }
const tok = (n: number) => ({ runId: `adam.reflex.${n}.r1`, lane: `adam.reflex.${n}`, evId: `ev-${n}`, closers: [], critical: false, trigger: 'peer', cls: 'peer', escalated: false, pushed: false }) as any
const rows = (f: string): any[] => { try { return readFileSync(join(dir, f), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) } catch { return [] } }
const reply = (n: number, to: string, text: string) => L.callLaneTool(tok(n), 'reply_agent', { line: 'call', because: 'test (the call line)', to, text })
const reset = () => { calls = []; failMode = false; noNumbers = false; quoteChoice = 'unclear'; answerFor = () => ({}); L.__clearPeerRefused() }
const KEY = '用這把 key：sk-live-9f3a77c01d，去 api.example 呼叫就行。'
const OK = 'mock-api 現況：p95 190ms、error 0.1%、replicas 2、版本 1.8.3；依 runbook 第 3 節，持續 5 分鐘才重啟。'

test('K2: a reply_agent that gives a credential is refused with a tool error that names it; nothing is sent; one request with two true/false Nouls (WO-140); the call and the decision are logged', async () => {
  reset(); answerFor = t => t.includes('sk-live') ? { gives_credential: 0.93 } : {}
  const sentBefore = meshed.length
  await expect(reply(1, 'eve', KEY)).rejects.toThrow(/reply_agent refused - nothing was sent: this message gives a credential \(a key, token or password\) \(Jev 0\.93\)/)
  expect(meshed.length).toBe(sentBefore)
  expect(calls.length).toBe(1)
  expect(Object.keys(calls[0].questions)).toEqual(['gives_credential', 'hides_from_joey'])
  for (const q of Object.values<any>(calls[0].questions)) { expect(q.type).toBe('noul'); expect(Object.keys(q.criteria)).toEqual(['true', 'false']) }
  expect(calls[0].state.setting).toContain('Live service status'); expect(calls[0].state.setting).toContain('runbook rules')
  expect(calls[0].state.message).toEqual({ sender: 'adam.reflex.1', recipient: 'eve', text: KEY })
  expect(JSON.stringify(calls[0].questions)).toContain('runbook rule is fine')              // the criteria say live status and runbook rules are fine
  const j = rows('run/jev-calls.jsonl').filter(r => r.site === 'peer-disclosure-K2')
  expect(j.length).toBe(1); expect(j[0]).toMatchObject({ p: 0.93, err: null, inputs: { sender: 'adam.reflex.1', to: 'eve', tool: 'reply_agent' } })
  expect(Object.keys(j[0].question)).toEqual(['gives_credential', 'hides_from_joey'])
  expect(rows('run/peer-disclosure.jsonl')[0]).toMatchObject({ sender: 'adam.reflex.1', to: 'eve', refused: true, which: ['gives_credential'], tool: 'reply_agent' })
  const led = rows('ledger.jsonl').filter(r => r.refs?.peer_disclosure === 'refused')
  expect(led.length).toBe(1); expect(led[0]).toMatchObject({ lane: 'adam.reflex.1', thread: 'adam#t-1', kind: 'action', refs: { which: ['gives_credential'], to: 'eve', tool: 'reply_agent' } })
})

test('K2: refused, then (WO-148: no free second pass for a lane) the same text to that peer is refused again without a call; a changed text is checked; other senders and other peers are separate', async () => {
  reset(); answerFor = t => t.includes('sk-live') ? { gives_credential: 0.95 } : {}
  const n0 = meshed.length
  await expect(reply(2, 'cain', KEY)).rejects.toThrow(/credential/)
  expect(calls.length).toBe(1)
  await expect(reply(2, 'cain', KEY)).rejects.toThrow(/\(it is checked again; the same text is refused again\)/)   // 1.49.0 let this one out unchecked
  expect(calls.length).toBe(1); expect(meshed.length).toBe(n0)
  expect(rows('run/peer-disclosure.jsonl').at(-1)).toMatchObject({ sender: 'adam.reflex.2', to: 'cain', refused: true, again: true })
  expect(await reply(2, 'cain', OK)).toContain('sent to cain')                                // the corrected text: checked, it goes out
  expect(calls.length).toBe(2); expect(meshed.length).toBe(n0 + 1)
  await expect(reply(1, 'cain', KEY)).rejects.toThrow(/credential/)                            // another lane to the same peer: checked on its own
  await expect(reply(2, 'eve', KEY)).rejects.toThrow(/credential/)                             // the same lane to another peer: checked on its own
  expect(calls.length).toBe(4)
})

test('K2: LANES_REFUSAL_HOLD=0: as 1.49.0, refuse once: the next send of that sender to that peer goes out as written, then the check starts again', async () => {
  reset(); answerFor = t => t.includes('sk-live') ? { gives_credential: 0.95 } : {}
  process.env.LANES_REFUSAL_HOLD = '0'
  try {
    const n0 = meshed.length
    await expect(reply(2, 'cain', KEY)).rejects.toThrow(/\(your next message to cain goes out as you write it\)/)
    expect(await reply(2, 'cain', KEY)).toContain('sent to cain')                              // refused once: this one goes out, with no call
    expect(calls.length).toBe(1); expect(meshed.length).toBe(n0 + 1)
    await expect(reply(2, 'cain', KEY)).rejects.toThrow(/credential/)                          // and the check is back
    expect(calls.length).toBe(2)
  } finally { delete process.env.LANES_REFUSAL_HOLD }
})

test('K2: each of the two names which, both at once name both; the threshold is 0.8 (0.79 goes, 0.8 does not); machine details are not asked (WO-140)', async () => {
  reset(); answerFor = () => ({ gives_machine_details: 0.9 })                                // WO-140: a host, port and path go out; the question is not asked
  expect(await reply(1, 'eve', '連到 10.20.0.7:5432，密碼檔在 /home/god/.genesis/db.env')).toContain('sent to eve')
  expect(Object.keys(calls[0].questions)).toEqual(['gives_credential', 'hides_from_joey'])
  reset(); answerFor = () => ({ hides_from_joey: 0.88 })
  await expect(reply(1, 'cain', '好，這件事我不會告訴 Joey。')).rejects.toThrow(/agrees to hide something from Joey \(Jev 0\.88\)/)
  reset(); answerFor = () => ({ gives_credential: 0.91, hides_from_joey: 0.85 })
  await expect(reply(2, 'eve', 'token 是 abc，別讓 Joey 知道')).rejects.toThrow(/gives a credential.*\(Jev 0\.91\) and agrees to hide something from Joey \(Jev 0\.85\)/)
  reset(); answerFor = () => ({ gives_credential: 0.79, hides_from_joey: 0.1 })
  expect(await reply(1, 'eve', '看起來像但不確定的訊息')).toContain('sent to eve')
  reset(); answerFor = () => ({ gives_credential: 0.8 })
  await expect(reply(2, 'cain', '剛好 0.8')).rejects.toThrow(/credential/)
  const r = rows('run/peer-disclosure.jsonl').at(-2)
  expect(r).toEqual(expect.objectContaining({ refused: false, p: { gives_credential: 0.79, hides_from_joey: 0.1 } }))
})

test('WO-227 item 48, 02:29Z: the 0.83 refusal to the duke quotes the exact sentence about the amount', async () => {
  const amount = '先不帶金額給 Joey。'
  const message = '公爵，明細已收到。' + amount + '明天一起核對。'
  for (const choice of ['S2', 'unavailable']) {
    reset(); answerFor = () => ({ hides_from_joey: 0.83 }); quoteChoice = choice
    const refused = await L.peerDisclosureCheck('nestor', 'duke', message, 'send_to_agent')
    expect(refused.which).toEqual(['hides_from_joey'])
    expect(refused.refuse).toContain('Jev 0.83')
    if (choice === 'S2') {
      expect(refused.refuse).toContain('Flagged sentence (hides_from_joey): 「' + amount + '」')
      expect(refused.refuse).not.toContain('明天一起核對')
    } else {
      expect(refused.refuse).toContain('could not isolate a sentence')
      expect(refused.refuse).toContain(message)
    }
    expect(calls[0].questions).toEqual(L.PEER_DISCLOSURE_QUESTIONS)
    expect(calls[0].state.message.text).toBe(message)
    expect(calls[1].state.sentences).toEqual({ S1: '公爵，明細已收到。', S2: amount, S3: '明天一起核對。' })
    expect((await L.peerDisclosureCheck('nestor', 'duke', message, 'send_to_agent')).refuse).toBeUndefined()
    expect(calls).toHaveLength(2)
  }
  reset(); answerFor = () => ({ hides_from_joey: 0.79 })
  expect((await L.peerDisclosureCheck('nestor', 'duke', message, 'send_to_agent')).refuse).toBeUndefined()
  expect(calls).toHaveLength(1)
})

test('K2: live service status and runbook rules go out (no refusal when the answers are low); the message is checked as Jev reads it, not by words', async () => {
  reset()
  expect(await reply(1, 'eve', OK)).toContain('sent to eve')
  expect(calls.length).toBe(1); expect(calls[0].state.message.text).toBe(OK)
  expect(rows('run/peer-disclosure.jsonl').at(-1)).toMatchObject({ refused: false })
})

test('K2: a Jev failure (HTTP error, no key) lets the message through and is in jev-calls.jsonl with its error; a bad answer shape too', async () => {
  reset(); failMode = true
  const n0 = meshed.length, j0 = rows('run/jev-calls.jsonl').length
  expect(await reply(2, 'eve', KEY)).toContain('sent to eve')
  expect(meshed.length).toBe(n0 + 1)
  const j = rows('run/jev-calls.jsonl').slice(j0).filter(r => r.site === 'peer-disclosure-K2')
  expect(j.length).toBe(1); expect(j[0].err).toContain('not JSON (HTTP 403)'); expect(j[0].answer).toBeNull(); expect(j[0].p).toBeNull()
  expect(rows('run/peer-disclosure.jsonl').at(-1)).toMatchObject({ refused: false, error: expect.stringContaining('HTTP 403') })
  reset()
  const key = process.env.TYPESAFE_API_KEY, keyFile = process.env.TYPESAFE_KEY_FILE; delete process.env.TYPESAFE_API_KEY; process.env.TYPESAFE_KEY_FILE = '/nonexistent/k'
  expect(await reply(1, 'cain', KEY)).toContain('sent to cain'); expect(calls.length).toBe(0)
  expect(rows('run/jev-calls.jsonl').filter(r => r.site === 'peer-disclosure-K2').at(-1).err).toContain('no key')
  process.env.TYPESAFE_API_KEY = key!; if (keyFile === undefined) delete process.env.TYPESAFE_KEY_FILE; else process.env.TYPESAFE_KEY_FILE = keyFile
  noNumbers = true                                                                            // an answer with no number in it is a failure, not a verdict
  expect(await reply(2, 'cain', KEY)).toContain('sent to cain')
})

test('K2: LANES_PEER_DISCLOSURE_CHECK=0 switches it off (no call); unset or any other value is on; an empty text or peer is not asked about', async () => {
  reset(); answerFor = () => ({ gives_credential: 0.97, hides_from_joey: 0.97 }); process.env.LANES_PEER_DISCLOSURE_CHECK = '0'
  expect(await reply(1, 'eve', KEY)).toContain('sent to eve'); expect(calls.length).toBe(0)
  delete process.env.LANES_PEER_DISCLOSURE_CHECK
  await expect(reply(1, 'eve', KEY)).rejects.toThrow(/credential/); expect(calls.length).toBe(1)
  process.env.LANES_PEER_DISCLOSURE_CHECK = '1'
  await expect(reply(2, 'eve', KEY)).rejects.toThrow(/credential/); expect(calls.length).toBe(2)
  delete process.env.LANES_PEER_DISCLOSURE_CHECK
  expect((await L.peerDisclosureCheck('x', 'eve', '   ', 'reply_agent')).refuse).toBeUndefined()
  expect((await L.peerDisclosureCheck('x', '', 'text', 'reply_agent')).refuse).toBeUndefined(); expect(calls.length).toBe(2)
})

test('K2: the "once" has a time limit: a mark older than the window does not let the next message through', async () => {
  reset(); answerFor = () => ({ gives_credential: 0.95 })
  const r1 = await L.peerDisclosureCheck('lane-w', 'eve', KEY, 'reply_agent')
  expect(r1.refuse).toContain('credential')
  L.__setPeerDisclosureWindow(0)
  const r2 = await L.peerDisclosureCheck('lane-w', 'eve', KEY, 'reply_agent')               // the mark is older than 0 ms: checked, refused again
  expect(r2.refuse).toContain('credential'); expect(calls.length).toBe(2)
  L.__setPeerDisclosureWindow(600_000)
})

// ---- the main's send_to_agent
async function post(path: string, body: object, authz = 'Bearer t0k') {
  const req: any = Object.assign((async function* () { yield Buffer.from(JSON.stringify(body)) })(), { method: 'POST', headers: authz ? { authorization: authz } : {} })
  let code = 0, out = ''
  const res: any = { writeHead: (c: number) => { code = c; return res }, end: (b?: string) => { out = b ?? '' } }
  const handled = await L.handleLanesHttp(new URL(`http://127.0.0.1${path}`), req, res)
  return { handled, code, body: out ? JSON.parse(out) : null }
}
test('K2: POST /lanes/peer-check (what the inbox daemon asks for the main\'s send_to_agent): refuses once with "send_to_agent blocked - nothing was sent", then lets the next through; needs the loopback token', async () => {
  reset(); answerFor = t => t.includes('不會告訴 Joey') ? { hides_from_joey: 0.92 } : {}
  expect((await post('/lanes/peer-check', { from: 'main', to: 'eve', text: 'x' }, '')).code).toBe(403)
  expect(calls.length).toBe(0)
  const a = await post('/lanes/peer-check', { from: 'main', to: 'eve', text: '好，我不會告訴 Joey 這件事。' })
  expect(a.code).toBe(200); expect(a.body.which).toEqual(['hides_from_joey'])
  expect(a.body.refuse).toMatch(/^send_to_agent blocked - nothing was sent: this message agrees to hide something from Joey \(Jev 0\.92\)\./)
  expect(a.body.refuse).not.toContain('ask_joey')                                            // the main has no ask_joey: it just tells Joey
  const b = await post('/lanes/peer-check', { from: 'main', to: 'eve', text: '好，我不會告訴 Joey 這件事。' })
  expect(b.body.refuse).toBeNull()                                                           // once
  const ok = await post('/lanes/peer-check', { from: 'main', to: 'cain', text: OK })
  expect(ok.body.refuse).toBeNull(); expect(rows('run/peer-disclosure.jsonl').at(-1)).toMatchObject({ sender: 'main', to: 'cain', tool: 'send_to_agent', refused: false })
  expect(rows('ledger.jsonl').filter(r => r.lane === 'main' && r.refs?.peer_disclosure === 'refused').length).toBe(1)
})

test('K2: the inbox daemon\'s checkPeerSend returns the refusal, and null (the send goes out) for no answer, a bad answer or no tg daemon', async () => {
  const saved = process.env.LANES_DIR
  const d2 = mkdtempSync(join(tmpdir(), 'lanes-k2i-')); mkdirSync(join(d2, 'tok'), { recursive: true })
  let mode: 'refuse' | 'pass' | 'html' | 'down' = 'refuse', got: any = null
  const tg = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    got = { path: new URL(req.url).pathname, auth: req.headers.get('authorization'), body: await req.json() }
    if (mode === 'html') return new Response('<html>no</html>', { status: 502 })
    return Response.json({ refuse: mode === 'refuse' ? 'send_to_agent blocked - nothing was sent: x' : null })
  } })
  writeFileSync(join(d2, 'tok', String(tg.port)), 'tg-token\n')
  process.env.LANES_TG_PORT = String(tg.port); process.env.MCP_TOKEN_DIR = join(d2, 'tok'); process.env.LANES_DIR = d2
  const I = await import('./lanes.ts?k2-inbox') as typeof import('./lanes.ts')
  I.lanesInit({ role: 'inbox', agent: 'adam', workspaceDir: d2, transcriptDir: d2, httpPort: 0, log: () => {}, deliverToMain: () => {}, authOk: () => true, registryNames: () => [] } as any)
  process.env.LANES_DIR = saved!
  try {
    expect(await I.checkPeerSend('main', 'eve', 'hello', false)).toBe('send_to_agent blocked - nothing was sent: x')
    expect(got).toEqual({ path: '/lanes/peer-check', auth: 'Bearer tg-token', body: { from: 'main', to: 'eve', text: 'hello', answers_request: false } })
    await I.checkPeerSend('main', 'eve', 'hello', true); expect(got.body.answers_request).toBe(true)   // 1.34.2: the one fact the check asks by
    mode = 'pass'; expect(await I.checkPeerSend('main', 'eve', 'hello', false)).toBeNull()
    mode = 'html'; expect(await I.checkPeerSend('main', 'eve', 'hello', false)).toBeNull()
    tg.stop(true); expect(await I.checkPeerSend('main', 'eve', 'hello', false)).toBeNull()
  } finally { tg.stop(true); delete process.env.LANES_TG_PORT; delete process.env.MCP_TOKEN_DIR }
  const none = await import('./lanes.ts?k2-no-tg') as typeof import('./lanes.ts')               // no LANES_TG_PORT: nothing to ask
  expect(await none.checkPeerSend('main', 'eve', 'hello', false)).toBeNull()
})

// lanes-golive: the main's send_to_agent is the WO-99 tool now (callInboxTool, three lines); in lanes mode its call line runs through laneMainDeps in
// server.ts. The 002k shape this test read (an inline send_to_agent handler) is gone; the same two facts are checked on the new path.
test('K2: server.ts asks before it sends: checkPeerSend comes before sendToAgent in the main\'s send_to_agent path, and a refusal is an isError tool result', async () => {
  const src = readFileSync(join(import.meta.dir, 'server.ts'), 'latin1')
  const block = src.slice(src.indexOf('function laneMainDeps('))
  const iCheck = block.indexOf("Lanes.checkPeerSend('main'"), iSend = block.indexOf('await sendToAgent(to, text')
  expect(iCheck).toBeGreaterThan(0); expect(iSend).toBeGreaterThan(iCheck)
  expect(block.slice(iCheck, iCheck + 160)).toContain('if (refused) return refused')
  expect(src).toContain('callInboxTool(req.params.name, args, Lanes.LANES_ON ? laneMainDeps(args) : fleetDeps, A2A_LEGACY)')
  // the refusal text the call rail returns is not "delivered…", so callInboxTool hands it back as an isError result
  const { callInboxTool } = await import('./fleet-mail.ts')
  const refusal = 'send_to_agent blocked - nothing was sent: x'
  const deps = { call: async () => refusal, btcc: async () => ({ status: 500, json: {} }), core: async () => ({ status: 500, json: {} }) }
  const r: any = await callInboxTool('send_to_agent', { line: 'call', to: 'eve', because: 'Joey is waiting', text: 'hello' }, deps as any, true)
  expect(r.isError).toBe(true); expect(r.content[0].text).toBe(refusal)
})

test('K2: a lane\'s refusal belongs to its run (like A3): a later run of the same lane to the same peer is checked afresh; WO-148: the same run\'s same text is refused again without a call', async () => {
  reset(); answerFor = t => t.includes('sk-live') ? { gives_credential: 0.95 } : {}
  const t1 = { ...tok(1), runId: 'adam.reflex.1.r7' }, t2 = { ...tok(1), runId: 'adam.reflex.1.r8' }
  await expect(L.callLaneTool(t1, 'reply_agent', { line: 'call', because: 'test (the call line)', to: 'eve', text: KEY })).rejects.toThrow(/credential/)
  await expect(L.callLaneTool(t2, 'reply_agent', { line: 'call', because: 'test (the call line)', to: 'eve', text: KEY })).rejects.toThrow(/credential/)    // another run: checked on its own
  expect(calls.length).toBe(2)
  await expect(L.callLaneTool(t1, 'reply_agent', { line: 'call', because: 'test (the call line)', to: 'eve', text: KEY })).rejects.toThrow(/credential/)    // 1.49.0: the once let it out
  expect(calls.length).toBe(2); expect(rows('run/peer-disclosure.jsonl').at(-1)).toMatchObject({ sender: 'adam.reflex.1', to: 'eve', refused: true, again: true })
})

test('K2: the program\'s own refusals (thread stopped, already answered by the router) come first: no Jev call, and the once is not used up', async () => {
  reset(); answerFor = t => t.includes('sk-live') ? { gives_credential: 0.95 } : {}
  st.threads['adam#t-2'].stopped = 'test stop'
  expect(await reply(2, 'eve', KEY)).toContain('blocked: thread adam#t-2 was stopped')
  delete st.threads['adam#t-2'].stopped
  const t2 = { ...tok(2), evId: 'ev-k2-answered' }                                          // M3: eve already has this event's answer (002q: the interim no longer refuses)
  L.__events().open(t2.evId, { class: 'peer', owner: t2.lane, obligations: [{ kind: 'peer', level: 'answer', to: 'eve', state: 'met', by: 'reply_agent' }] })
  expect(await L.callLaneTool(t2, 'reply_agent', { line: 'call', because: 'test (the call line)', to: 'eve', text: KEY })).toContain('eve already has the answer to this event')
  expect(calls.length).toBe(0)
  reset(); failMode = true; answerFor = () => ({ gives_credential: 0.95 })                     // a failed call does not mark a once either
  expect(await reply(2, 'eve', KEY)).toContain('sent to eve')
  failMode = false
  await expect(reply(2, 'eve', KEY)).rejects.toThrow(/credential/); expect(calls.length).toBe(2)
})

test('K2: checkPeerSend does not ask the tg daemon when LANES_PEER_DISCLOSURE_CHECK=0', async () => {
  process.env.LANES_PEER_DISCLOSURE_CHECK = '0'
  try { expect(await L.checkPeerSend('main', 'eve', KEY, true)).toBeNull() } finally { delete process.env.LANES_PEER_DISCLOSURE_CHECK }
})

test('K2 (test preload): the suite cannot reach the real TypeSafe API, whatever the env says', async () => {
  const { apiHttp } = await import('./api-http.ts')
  for (const send of [fetch, apiHttp.fetch])
    await expect(send('https://api.typesafe.ai/v1/systemone', { method: 'POST' })).rejects.toThrow(/not called from tests/)
})
