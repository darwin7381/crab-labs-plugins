import { mainHookFields } from './test-fixtures/main-tool.ts'
// Exercise the inbox tools, their authenticated TG routes, M3 and the real main Stop hook.
// Only the mailbox backend and the HTTP transport are in memory.
import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { randomUUID } from 'crypto'
import { callInboxTool, mainMailBtcc, type FleetDeps } from './fleet-mail.ts'
import { cardNeedsNoReply, decisionEvent } from './mail-events.ts'
import { itemRef, type InboxItem } from './onsen-items.ts'
import type { InEvent } from './lanes.ts'
import { Journal } from './lanes-state.ts'
import { createEvents } from './lanes-events.ts'

const dir = mkdtempSync(join(tmpdir(), 'owed-reply-'))
const env = { LANES_DIR: dir, LANES_TG_PORT: '49219', LANES_MAIN_COMMITMENTS: '0', LANES_PEER_DISCLOSURE_CHECK: '0',
  MCP_TOKEN_DIR: dir, LANES_DECISIONS: '1' }
const before = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]))
Object.assign(process.env, env)
writeFileSync(join(dir, env.LANES_TG_PORT), 'test')
const L = await import('./lanes.ts?owed-reply') as typeof import('./lanes.ts')
const sid = randomUUID(), pid = process.pid
const pushes: string[] = []
let deliveryFails = false
let mainState: string | undefined
L.lanesInit({ role: 'tg', agent: 'adam', workspaceDir: dir, transcriptDir: dir, httpPort: 0, log: () => {},
  mainStatus: () => mainState ? { state: mainState } : null,
  authOk: (v: string) => v === 'Bearer test', registryNames: () => ['chiron', 'sonn', 'sandwich-master', 'sandwich-duke', 'atlas', 'nestor'],
  notifySession: async () => true, streamOpen: () => true, toolsChanged: () => {}, sendBot: async (_chat: string, text: string) => {
    if (deliveryFails) throw Error('Telegram unavailable')
    return pushes.push(text)
  }, joeyChatId: () => '1' } as any)
writeFileSync(join(dir, 'main-expected'), sid)
L.__noteMcpPid('mcp-main', pid)
const hook = (event: string, args: object = {}) => L.__mainEvent({ event, pid, session_id: sid, ...mainHookFields(event, join(dir, sid + '.jsonl')), ...args } as any)
await hook('SessionStart', { source: 'startup' })
// These turns bind the named deliveries through their hook. Keep asynchronous offers out of that hand-off.
L.__main().holdOffers(60_000)
let up = true
const realFetch = globalThis.fetch
globalThis.fetch = (async (url: string, options: RequestInit) => {
  if (!up || new URL(url).port !== env.LANES_TG_PORT) throw new Error('TG unavailable')
  const req = Object.assign((async function* () { yield Buffer.from(String(options.body)) })(), {
    method: options.method, headers: { authorization: new Headers(options.headers).get('authorization') } })
  let status = 0, body = ''
  const res = { writeHead: (s: number) => { status = s; return res }, end: (s: string) => { body = s } }
  await L.handleLanesHttp(new URL(url), req as any, res as any)
  return new Response(body, { status })
}) as typeof fetch
afterAll(() => {
  globalThis.fetch = realFetch
  for (const [k, v] of Object.entries(before)) { if (v == null) delete process.env[k]; else process.env[k] = v }
})

const E = L.__events()
let next = 1000
function letter(card?: Record<string, unknown>, from = 'chiron', item = false, thread?: string) {
  const id = ++next, event = 'item-' + id
  const row = { id: String(id), kind: 'mail', mail_id: String(id), from, version: 1, session_id: 'main', payload: {} } as InboxItem
  const ref = itemRef(row)
  L.toMainDirect({ id: event, source: 'mesh', from, thread, text: '請決定 ' + id, meta: {}, ...(item ? { onsen_items: [ref] } : {}), btcc_msg_id: item ? 'log-' + id : String(id),
    notif: { method: 'notifications/claude/channel', params: { content: '請決定 ' + id, meta: { line: 'mail', btcc_msg_id: String(id) } } } })
  const record = () => E.get(event)!.obligations.find((o: any) => o.kind === 'peer')
  return { id, event, record, card, from }
}
async function turn(...letters: ReturnType<typeof letter>[]) {
  return bindTurn(letters.map(m => m.event), true)
}
async function bindTurn(events: string[], reportToJoey = false) {
  await L.__main().pump()
  const prompt = randomUUID()
  const dids = L.__main().items(r => events.includes(r.event)).map(r => r.id)
  await hook('UserPromptSubmit', { prompt_id: prompt, dids })
  if (reportToJoey) L.mainReplied(null, 21)
  const stop = async () => {
    let verdict = await hook('Stop', { prompt_id: prompt })
    // A fresh delivery during the turn reaches Stop before the obligation check.
    if (verdict.block?.includes('交給主線｜')) {
      if (reportToJoey) L.mainReplied(null, 22)
      verdict = await hook('Stop', { prompt_id: prompt })
    }
    return verdict
  }
  return { stop, end: async () => { await hook('Stop', { prompt_id: prompt }); await hook('Stop', { prompt_id: prompt, phase: 'final' }) } }
}
function mailbox(m: ReturnType<typeof letter>, stored = true, postStatus = 200) {
  const btcc: FleetDeps['btcc'] = async (method, path, body) => {
    if (path === '/api/mesh/mail/' + m.id) return { status: 200, json: m }
    if (method !== 'POST') throw new Error(path)
    if (path.endsWith('/decide')) return { status: postStatus, json: { ...m, ...(body as object) } }
    return { status: postStatus, json: { id: m.id + 10000, stored, delivered: false } }
  }
  const deps = { btcc: mainMailBtcc(btcc, L), mailEvent: async (d: unknown) => {
    const taken = await L.routeRemote(decisionEvent(d))
    return taken ? 'handed' : 'queued'
  } } as FleetDeps
  return (name: string, args: object = {}) => callInboxTool(name, { id: m.id, ...args }, deps, false)
}

function peerMessage(id: string, text: string, fields: Partial<InEvent> = {}): InEvent {
  const meta = { btcc_msg_id: id, user: 'chiron' }
  return { id: 'mesh-' + id, btcc_msg_id: id, source: 'mesh', line: 'call', from: 'chiron', verified: true, text, meta,
    notif: { method: 'notifications/claude/channel', params: { content: text, meta } }, ...fields }
}

// Representative wording for the five reported message shapes.
const reports = [
  ['37038', 'sandwich-master', '收到，照你定的 15:00Z。'],
  ['37107', 'sandwich-master', '確認 15:20，照原定時間。'],
  ['37143', 'sandwich-master', '好，15:40 前我交給你。'],
  ['37157', 'sandwich-duke', '交件：對帳表已上傳，結果在附件。'],
  ['37173', 'sandwich-duke', '本輪淨額核對已完成。附上清單。'],
] as const

const lane = 'adam.reflex.900'
function laneDelivery(ev: InEvent, id = 'lane-' + ev.id) {
  const s = L.__lanesState()
  s.lanes[lane] ??= { id: lane, kind: 'reflex', status: 'running', thread: 'adam#t-900a' } as any
  const copy = { ...ev, id }
  L.__putQueue({ ev: copy, lane, state: 'leased', attempts: 1 })
  return { evId: copy.id, runId: copy.id + '.r1', lane, cls: 'peer', trigger: 'peer', closers: [] } as any
}

test('lane and main Stop agree on twelve deliveries, including both no-reply forms and a deadline', async () => {
  const cases: [InEvent, string | null][] = [
    ...reports.map(([id, from, text]): [InEvent, null] => [peerMessage(id, text, { from }), null]),
    [peerMessage('9101', '收到，15:00Z 可以嗎？'), '同事提問'],
    [peerMessage('9102', '報告已交付。請你定。'), '請你做決定'],
    [peerMessage('9103', '交件。請在 16:00 前回我。'), '同事指定期限'],
    [peerMessage('9104', '你看完了嗎？', { no_reply: true }), null],
    [peerMessage('9105', '不用回這一則。'), null],
    [peerMessage('9106', '交件。', { deadline: '2026-12-11T16:00:00Z' }), '同事指定期限'],
    [peerMessage('9107', '已提交。Can you review it?'), '同事提問'],
  ]
  for (const [ev, reason] of cases) {
    const tok = laneDelivery(ev)
    // Check both Stops before any receipt or reply can discharge the peer's answer.
    if (reason) E.set(tok.evId, o => o.kind === 'joey', { state: 'met', by: 'notify_joey' })
    expect(!!L.laneStop(tok), ev.text).toBe(!!reason)
    L.toMainDirect(ev)
    const t = await bindTurn([ev.id], !!reason)
    const s = await t.stop()
    if (reason) {
      expect(s.block).toContain('#' + ev.btcc_msg_id)
      expect(s.block).toContain(reason)
    } else {
      expect(s.block, ev.text).toBeUndefined()
      expect(s.items?.[0]?.no_reply).toBe(true)
    }
    await t.end()
  }
})

test('a question or decision appended to each report still holds the main, including beyond the journal preview', async () => {
  for (const [id, from, text] of reports) for (const [suffix, reason] of [['主線可以驗收嗎？', '同事提問'], ['請你定。', '請你做決定']]) {
    const ev = peerMessage(id + (++next), text + '明細。'.repeat(110) + suffix, { from })
    L.toMainDirect(ev)
    const t = await bindTurn([ev.id], true)
    const block = (await t.stop()).block
    expect(block).toContain('#' + ev.btcc_msg_id)
    expect(block).toContain(reason)
    await t.end()
  }
})

test('a reply inherits only the named main send to that peer, with distinct mail and call ids', async () => {
  await L.noteMainOutbound(9201, undefined, undefined, 'chiron', '交件。不用回這一則。')
  await L.noteMainOutbound(undefined, undefined, undefined, 'chiron', '照這個時程', undefined, true,
    { line: 'mail', ref: 'mail-9202', noReply: true })
  for (const [id, quote, from, line, owes] of [
    ['9203', '9201', 'chiron', 'call', false], ['9204', '9201', 'sonn', 'call', true],
    ['9205', '9202', 'chiron', 'mail', false], ['9206', '9202', 'chiron', 'call', true],
    ['9207', '9299', 'chiron', 'call', true],
  ] as const) {
    const ev = peerMessage(id, '請你定。', { reply_to_id: quote, from, line })
    L.toMainDirect(ev)
    const t = await bindTurn([ev.id], owes)
    expect(!!(await t.stop()).block, id).toBe(owes)
    await t.end()
  }
})

test('a verified answer to our request creates no peer debt, a new request or a different sender still does', async () => {
  const thread = 'adam#t-req123'
  await L.noteMainOutbound(9870, thread, 1, 'chiron', '請查價', undefined, true, { callId: '551' })
  await L.noteMainOutbound(undefined, undefined, undefined, 'chiron', '請回覆價格', undefined, true, { line: 'mail', ref: 'mail-9871' })
  await L.noteMainOutbound(9872, undefined, undefined, 'chiron', '請查價', undefined, false)
  const requests = structuredClone(L.__lanesState().outbound)
  for (const [text, fields, owes] of [
    ['價格 43.2，來源 https://example.org/p?x=1', { reply_to_id: '9870' }, false],
    ['價格 43.2。「能否降價？」是原問題。', { answers_call: '551' }, false],
    ['43.2。備註欄是 ?。', { thread }, false],
    ['價格 43.2。', { line: 'mail', reply_to_id: '9871' }, false],
    ['價格 43.2。', { line: 'call', reply_to_id: 'mail-9871' }, false],
    ['價格 43.2。核准嗎？', { line: 'call', reply_to_id: 'mail-9871' }, true],
    ['43.2', { line: 'mail', refs: { conversation: '9871' } }, false],
    ['43.2。可以下單嗎？', { thread }, true],
    ['43.2。請你批准。', { reply_to_id: '9870' }, true],
    ['43.2。Who signs off?', { answers_call: '551' }, true],
    ['43.2。', { reply_to_id: '9871' }, true],
    ['43.2。', { reply_to_id: '9872' }, true],
    ['43.2。', { reply_to_id: '9870', from: 'sonn', thread }, true],
    ['43.2。', { reply_to_id: '9870', verified: false }, true],
  ] as const) {
    // Each case answers a still outstanding request.
    Object.assign(L.__lanesState().outbound, structuredClone(requests))
    const ev = peerMessage(String(++next), text, fields)
    L.toMainDirect(ev)
    const t = await bindTurn([ev.id], true)
    const s = await t.stop()
    expect(!!s.block, JSON.stringify(fields) + text).toBe(owes)
    if (!owes) expect(s.items?.[0]?.no_reply).toBe(true)
    await t.end()
  }
})

test('a hand-in handed to the main creates no router promise, while the main’s explicit commitment holds its turn', async () => {
  const ev = peerMessage('9301', '報告已交付。')
  const tok = laneDelivery(ev)
  const sends: unknown[] = []
  L.__setMeshSend(async b => { sends.push(b); return { delivered: true, msgId: 9399 } })
  try {
    expect(await L.callLaneTool(tok, 'handoff_main', { text: '本輪交件備查。' })).toContain('handed to the main')
    const t = await bindTurn([tok.evId])
    expect(sends).toHaveLength(0)
    expect(E.mainObs(tok.evId).map(o => o.kind)).toEqual(['joey'])
    expect((await t.stop()).block).toContain('回 Joey 一句')
    expect((await t.stop()).block).toBeUndefined()
    L.mainReplied(null, 22)
    expect((await t.stop()).block).toBeUndefined()
    await t.end()
    const nextTurn = await bindTurn([])
    const saved = await L.callMainTool('commitment', { who: 'chiron', what: '交給你覆核結果', by: '16:00Z' }, 'mcp-main')
    const id = saved.match(/id (cm-[\w-]+)/)?.[1]
    expect(id).toBeTruthy()
    const reason = (await nextTurn.stop()).block
    expect(reason).toContain('#9301')
    expect(reason).toContain(id!)
    expect(reason).toContain('主線已用 commitment 承諾')
    expect(await L.callMainTool('commitment_done', { commitment_id: id }, 'mcp-main')).toContain('marked done')
    await nextTurn.end()
  } finally { L.__setMeshSend(null) }
})

test('Joey’s unanswered confirmation still holds even when his text waives a reply', async () => {
  const ev = peerMessage('9401', '收到，不用回這一則。', { source: 'telegram', from: 'Joey', meta: { chat_id: '1', message_id: '9401' } })
  L.toMainDirect(ev)
  const t = await bindTurn([ev.id])
  const block = (await t.stop()).block
  expect(block).toContain('#9401')
  expect(block).toContain('回 Joey 一句')
  await t.end()
})

test('restart waives a previously promised hand-in and preserves a question beyond the old preview', async () => {
  const root = mkdtempSync(join(tmpdir(), 'owed-restart-'))
  const j = new Journal(join(root, 'lanes', 'state.jsonl'))
  const old = createEvents(j)
  for (const [id, text] of [['9501', '交件：已交付清單。'], ['9502', '交件。' + '明細。'.repeat(110) + '請你定。']]) {
    const ev = peerMessage(id!, text!)
    j.write('run', 'run-' + id, 'exited', { event: ev.id, ev })
    old.open(ev.id, { class: 'peer', from: ev.from, owner: 'main', text: ev.text, obligations: [
      { kind: 'peer', level: 'answer', owner: 'main', to: ev.from, req: id, due_at: 1, sent: 'router-interim' },
      { kind: 'peer', level: 'interim', owner: 'router', to: ev.from, state: 'met' },
    ] })
  }
  const restarted = await import('./lanes.ts?owed-restart') as typeof L
  process.env.LANES_DIR = root
  try {
    restarted.lanesInit({ role: 'tg', agent: 'adam', workspaceDir: root, transcriptDir: root, httpPort: 0,
      registryNames: () => ['chiron'], log: () => {} } as any)
    const records = restarted.__events()
    expect(records.mainObs('mesh-9501')).toEqual([])
    expect(records.get('mesh-9501')?.state).toBe('closed')
    expect(records.mainObs('mesh-9502')).toHaveLength(1)
    expect(records.get('mesh-9502')?.peer_reply).toBe('decision')
  } finally { process.env.LANES_DIR = dir }
})

test('a verified thread answer restored at startup consumes the request and retains the Joey report', async () => {
  const root = mkdtempSync(join(tmpdir(), 'owed-thread-'))
  const thread = 'adam#t-a113'
  writeFileSync(join(root, 'state.json'), JSON.stringify({
    outbound: { '9503': { owner: 'main', peer: 'chiron', thread, awaiting: true } },
  }))
  const j = new Journal(join(root, 'lanes', 'state.jsonl'))
  const old = createEvents(j)
  for (const [id, text] of [['9504', '價格 1200。'], ['9505', '已停損 2 BTC，實盤虧損 3%']] as const) {
    const ev = peerMessage(id, text, { thread })
    j.write('run', 'run-' + id, 'exited', { event: ev.id, ev })
    old.open(ev.id, { class: 'peer', from: ev.from, owner: 'main', thread, text, obligations: [
      { kind: 'peer', level: 'answer', owner: 'main', to: ev.from, req: id },
      { kind: 'joey', level: 'line', state: 'handed' },
    ] })
  }
  const restarted = await import('./lanes.ts?owed-thread') as typeof L
  process.env.LANES_DIR = root
  try {
    restarted.lanesInit({ role: 'tg', agent: 'adam', workspaceDir: root, transcriptDir: root, httpPort: 0,
      registryNames: () => ['chiron'], log: () => {} } as any)
    const records = restarted.__events()
    expect(records.mainObs('mesh-9504').map(o => o.kind)).toEqual(['joey'])
    expect(records.mainObs('mesh-9505').map(o => o.kind)).toEqual(['peer', 'joey'])
    expect(restarted.__lanesState().outbound['9503']?.answer).toBe('mesh-9504')
  } finally { process.env.LANES_DIR = dir }
})

test('mailbox_reply settles only the original letter on delivery, even when two from Chiron share the turn', async () => {
  const one = letter(), two = letter(), t = await turn(one, two)
  expect((await mailbox(one, false)('mailbox_reply', { body: '尚未送達' })).isError).toBe(true)
  expect(one.record().state).toBe('handed')
  const bound = () => L.__main().items(r => r.event === one.event && r.state === 'bound')[0]
  await mailbox(one)('mailbox_reply', { body: '收到，稍後回覆' })
  expect(bound()).toMatchObject({ handled_by: 'mailbox_reply', reply_preview: '收到，稍後回覆' })
  expect(one.record().state).toBe('handed')
  await mailbox(one)('mailbox_reply', { title: '驗收', body: '收到，稍後回覆' })
  expect(bound()).toMatchObject({ handled_by: 'mailbox_reply', reply_preview: '收到，稍後回覆' })
  await mailbox(one)('mailbox_reply', { body: '驗收完成' })
  expect(bound().handled_by).toBe('mailbox_reply')
  expect(one.record()).toMatchObject({ state: 'met', by: 'mailbox_reply', ref: 'mail-' + (one.id + 10000) })
  expect(two.record().state).toBe('handed')
  // Replaying the receipt cannot close the second letter, or record a second delivery.
  await L.noteMainOutbound(undefined, undefined, undefined, 'chiron', '驗收完成', one.id, true, { line: 'mail', ref: 'mail-' + (one.id + 10000) })
  expect(E.get(one.event)!.main_sends.filter((s: any) => s.to === 'chiron')).toHaveLength(1)
  expect((await t.stop()).block).toContain('回 chiron')
  await t.end()
  const nextTurn = await turn(two)
  await L.noteMainOutbound(undefined, undefined, undefined, 'chiron', '第二件也驗收完成', two.id, true)
  expect(two.record().by).toContain('send_to_agent')
  expect((await nextTurn.stop()).block).toBeUndefined()
  await nextTurn.end()
})

test('an unreported reply leaves Stop holding, and the same receipt can be delivered later', async () => {
  const m = letter(), t = await turn(m)
  up = false
  try { expect((await mailbox(m)('mailbox_reply', { body: '完成' })).isError).toBeUndefined() }
  finally { up = true }
  expect((await t.stop()).block).toContain('回 chiron')
  await t.end()
  const nextTurn = await turn(m)
  await L.noteMainOutbound(undefined, undefined, undefined, m.from, '完成', m.id, true, { line: 'mail', ref: 'mail-' + (m.id + 10000) })
  expect(m.record().by).toBe('mailbox_reply')
  expect((await nextTurn.stop()).block).toBeUndefined()
  await nextTurn.end()
})

test('mailbox_decide meets only the answer whose card explicitly waives it', async () => {
  const yes = letter({ recommend: '不攔就不用回' }), other = letter({ recommend: '請回信' })
  const t = await turn(yes, other)
  const args = { decision: 'as_recommended' }
  await mailbox(yes, true, 409)('mailbox_decide', args)
  expect(yes.record().state).toBe('handed')
  await mailbox(yes)('mailbox_decide', args)
  expect(yes.record()).toMatchObject({ state: 'met', by: 'decision card no_reply' })
  await mailbox(other)('mailbox_decide', args)
  expect(other.record().state).toBe('handed')
  expect((await t.stop()).block).toContain('回 chiron')
  await t.end()
  const nextTurn = await turn(other)
  await mailbox(other)('mailbox_reply', { body: '照卡回你' })
  expect((await nextTurn.stop()).block).toBeUndefined()
  await nextTurn.end()
})

test('main mailbox_check meets the checked letter with or without a waiver or a card', async () => {
  const waived = letter({ recommend: '不用回信' }), required = letter({ recommend: '請回信' }), plain = letter(undefined, 'chiron', true)
  const t = await turn(waived, required, plain)
  await mailbox(required, true, 409)('mailbox_check')
  expect(required.record().state).toBe('handed')
  await mailbox(required)('mailbox_check')
  expect(required.record()).toMatchObject({ state: 'met', by: `main (mailbox_check #${required.id})` })
  expect(waived.record().state).toBe('handed')
  expect(plain.record().state).toBe('handed')
  for (const m of [waived, plain]) {
    await mailbox(m)('mailbox_check')
    expect(m.record()).toMatchObject({ state: 'met', by: `main (mailbox_check #${m.id})` })
  }
  expect((await t.stop()).block).toBeUndefined()
  await t.end()
})

test('WO-227 #209039: a fresh call leaves three Atlas answers owed, a quote answers one, a thread reply answers the rest', async () => {
  const thread = 'atlas#t-ace1'
  const calls = [
    peerMessage('227003', '請確認甲表還有幾筆？', { id: 'item-3-v1', from: 'atlas', thread }),
    peerMessage('227005', '請回報第一筆差額？', { id: 'item-5-v1', from: 'atlas', thread }),
    peerMessage('227006', '請回報第二筆差額？', { id: 'item-6-v1', from: 'atlas', thread }),
  ]
  for (const ev of calls) L.toMainDirect(ev)
  const t = await bindTurn(calls.map(ev => ev.id), true)
  const owed = () => calls.flatMap(ev => E.mainObs(ev.id).filter(o => o.kind === 'peer').map(o => o.req))
  const answers = () => calls.map(ev => E.get(ev.id)!.obligations.find((o: any) => o.kind === 'peer').ref)
  expect(owed()).toEqual(['227003', '227005', '227006'])
  await L.noteMainOutbound(227011, undefined, undefined, 'atlas', '請另外確認丙表欄位。')
  expect(owed()).toEqual(['227003', '227005', '227006'])
  for (const ev of calls) expect(E.get(ev.id)!.main_sends.some((s: any) => s.to === 'atlas')).toBe(false)
  // The inbox also fills in the thread when it recognizes reply_to.
  await L.noteMainOutbound(227012, thread, 4, 'atlas', '第一筆差額是 3。', 227005)
  expect(owed()).toEqual(['227003', '227006'])
  expect(answers()).toEqual([undefined, '227012', undefined])
  await L.noteMainOutbound(227013, thread, 5, 'atlas', '還有兩筆，第二筆差額是 5。')
  expect(owed()).toEqual([])
  expect(answers()).toEqual(['227013', '227012', '227013'])
  expect((await t.stop()).block).toBeUndefined()
  await t.end()
})

test('a delivery ID identifies one member of a batch, including on a later turn', async () => {
  const thread = 'adam#t-feed'
  const one = letter(undefined, 'chiron', false, thread), two = letter(undefined, 'chiron', false, thread)
  const t = await turn(one, two)
  const did = L.__main().items(r => r.event === two.event)[0]!.id
  await t.end()
  await L.noteMainOutbound(94, thread, undefined, 'chiron', '回覆第二件', did)
  expect(one.record().state).toBe('handed')
  expect(two.record()).toMatchObject({ state: 'met', by: 'send_to_agent (reply_to)', ref: '94' })
  await mailbox(one)('mailbox_check')
})

test('one delivered thread reply meets both answers to that peer on that thread', async () => {
  const thread = 'adam#t-bbbb'
  const one = letter(undefined, 'chiron', false, thread), two = letter(undefined, 'chiron', false, thread), other = letter(undefined, 'sonn', false, thread)
  const t = await turn(one, two, other)
  await L.noteMainOutbound(90, thread, undefined, 'chiron', '完成', undefined, false)
  expect(one.record().state).toBe('handed')
  expect(two.record().state).toBe('handed')
  await L.noteMainOutbound(91, thread, undefined, 'chiron', '完成', undefined, true)
  for (const m of [one, two]) expect(m.record()).toMatchObject({ state: 'met', by: 'send_to_agent', ref: '91' })
  expect(other.record().state).toBe('handed')
  await mailbox(other)('mailbox_check')
  expect((await t.stop()).block).toBeUndefined()
  await t.end()
})

test('a quote targets only its request across turns, even with a thread and another answer in the current turn', async () => {
  const quoted = letter(), threaded = letter(undefined, 'chiron', false, 'adam#t-aaaa'), current = letter()
  const t = await turn(current)
  await L.noteMainOutbound(90, 'adam#t-aaaa', undefined, 'chiron', '引用來信', undefined, true, { quoteOnly: true })
  for (const m of [current, quoted, threaded]) expect(m.record().state).toBe('handed')
  await L.noteMainOutbound(92, 'adam#t-aaaa', undefined, 'chiron', '完成', 'mesh-' + quoted.id, true, { quoteOnly: true })
  expect(current.record().state).toBe('handed')
  expect(quoted.record().by).toBe('send_to_agent (reply_to)')
  expect(threaded.record().state).toBe('handed')
  await L.noteMainOutbound(93, 'adam#t-aaaa', undefined, 'chiron', '完成')
  expect(threaded.record().by).toBe('send_to_agent (thread)')
  expect((await t.stop()).block).toContain('回 chiron')
  await mailbox(current)('mailbox_check')
  await t.end()
})

test('only a delivered quote-only answer to the request number marks a delivery handled', async () => {
  const m = letter()
  E.set(m.event, m.record().id, { req: '332005', mail_id: '217008' })
  const t = await turn(m)
  const did = L.__main().items(r => r.event === m.event)[0]!.id
  const send = (ref: string, text = '週五會交件。', delivered = true) =>
    L.mainSentTo(m.from, null, ref, text, '80010', delivered, { quoteOnly: true })
  for (const ref of [m.event, did, '217008', 'mesh-217008']) expect(await send(ref)).toEqual([])
  for (const text of ['', '收到', '因為：先跟你確認我有收到訊息\n收到']) expect(await send('332005', text)).toEqual([])
  expect(await send('332005', undefined, false)).toEqual([])
  expect(m.record().state).toBe('handed')
  expect(L.__journal().get('msg', did)?.handled_by).toBeUndefined()
  expect(await send('332005')).toEqual([m.event])
  expect(L.__journal().get('msg', did)?.handled_by).toBe('send_to_agent')
  await t.end()
})

test('58753 stays owed through a failed or held send and closes on delivered quote 58772', async () => {
  const item = { id: '89594', version: 1, kind: 'call', call_id: '45111', from: 'nestor', payload: { msg_id: 58753 } } as InboxItem
  const ev = peerMessage('58753', '週五可以交嗎？', { from: item.from, item_kind: 'peer_call', call_id: item.call_id, onsen_items: [itemRef(item)] })
  ev.meta.user = item.from
  const tok = laneDelivery(ev, 'item-89594-v1')
  const owed = () => E.mainObs(tok.evId).find(o => o.kind === 'peer')
  L.__setMeshSend(async () => ({ msgId: 58755, delivered: true }))
  L.useItemReceiver({ mode: { active: true }, claims: { owns: () => true, callsInTurn: () => [], blocked: () => false }, report() {} } as any)
  try {
    await L.callLaneTool(tok, 'handoff_main', { text: '請確認交期', urgency: 'now' })
    expect(owed()).toMatchObject({ owner: 'main', req: '58753', sent: '58755' })
    for (const [msg, delivered] of [[58770, false], [undefined, false], [58772, true]] as const) {
      const args = { line: 'call', to: 'nestor', reply_to: 58753, text: '可以，週五上午會交件。' }
      await callInboxTool('send_to_agent', args, {
        callReply: L.resolveMainCall,
        async call(to, text, _reply, noReply, _op, call, quote) {
          expect(call).toBeUndefined()
          expect(quote).toBe('58753')
          await L.noteMainOutbound(msg, undefined, undefined, to, text, quote, delivered, { noReply, quoteOnly: !!quote && !call })
          return delivered ? 'delivered' : msg ? 'send failed' : 'queued in the local result outbox'
        },
      } as FleetDeps, false)
      if (!delivered) expect(owed()?.req).toBe('58753')
    }
    expect(owed()).toBeUndefined()
    expect(E.obsOf(E.get(tok.evId)).find(o => o.level === 'answer')).toMatchObject({ state: 'met', ref: '58772' })
    expect(L.ledgerQueryTool({ text: '主線已回覆 nestor' })).toContain('主線已回覆 nestor')
  } finally { L.__setMeshSend(null); L.useItemReceiver(undefined) }
})

test('Stop gives the event ID for handoff_done and only the peer answer can be waived', async () => {
  const m = letter(), id = m.event
  const receipt = E.add(id, { kind: 'receipt', level: 'run', state: 'handed', run_id: '9301' })!
  const t = await bindTurn([id])
  const others = () => E.mainObs(id).filter(o => o.kind !== 'peer')
  const before = others()
  expect(before.map(o => o.kind)).toEqual(['joey', 'receipt'])
  expect((await t.stop()).block).toContain(`handoff_done(id="${id}", reason=`)
  const done = (reason?: unknown) => L.callMainTool('handoff_done', { id, reason }, 'mcp-main')
  for (const invalid of [undefined, '  ', 42]) {
    expect(await done(invalid)).toContain('reason')
    expect(m.record().state).toBe('handed')
  }
  const reason = '對方已在會議確認撤回此問題'
  expect(await done(reason)).toContain('已勾掉')
  expect(m.record()).toMatchObject({ state: 'waived', by: 'handoff_done' })
  expect(L.ledgerQueryTool({ text: reason })).toContain(reason)
  expect(others()).toEqual(before)
  expect((await t.stop()).items?.find(r => r.mid === String(m.id))?.no_reply).toBe(true)
  E.set(id, receipt.id, { state: 'met' })
  L.mainReplied(null, 23)
  await t.end()
})

test('a structured card survives the mailbox backend that accepts only the original card boxes', async () => {
  const m = letter()
  let saved: any
  const btcc: FleetDeps['btcc'] = async (_method, _path, body) => {
    saved = (body as { card: object }).card
    return { status: 200, json: { id: m.id } }
  }
  await callInboxTool('mailbox_card', { id: m.id, card: { decide: '是否攔下', recommend: '放行', no_reply: true } },
    { openBy: 'lane', lane: 'adam.mail.1', btcc } as FleetDeps, false)
  expect(saved).toEqual({ decide: '是否攔下', recommend: '放行', then: '不用回信。' })
  const t = await turn(m)
  expect(m.record().state).toBe('handed')  // writing or reading a card alone is not a decision
  await mailbox({ ...m, card: saved })('mailbox_decide', { decision: 'as_recommended' })
  expect(m.record().by).toBe('decision card no_reply')
  expect((await t.stop()).block).toBeUndefined()
  await t.end()
})

test('a lane item uses its origin event, never the no_reply on its own envelope', async () => {
  const yes = letter(), no = letter()
  for (const [m, card] of [[yes, { then: '不用回信' }], [no, { then: '回信' }]] as const) {
    const cardId = ++next
    E.note(m.event, { waits: [{ mail_id: cardId, item: 'lane_item', card, no_reply: true }] })
    await L.routeRemote(decisionEvent({ id: cardId, ref: m.event, from_lane: 'adam.mail.1', no_reply: true, card, decision: 'as_recommended' }))
  }
  expect(yes.record().by).toBe('decision card no_reply')
  expect(no.record().state).toBe('handed')
})

test('an Onsen mail item keeps its mail ID when its local event and comms log have different IDs', async () => {
  const m = letter(undefined, 'chiron', true)
  expect(m.record()).toMatchObject({ req: 'log-' + m.id, mail_id: String(m.id) })
  await mailbox(m)('mailbox_reply', { body: '驗收完成' })
  expect(m.record().by).toBe('mailbox_reply')
})

test('a recommendation must be accepted; the decision notification and a mention in the facts do not waive a reply', () => {
  expect(cardNeedsNoReply({ no_reply: true }, false, 'as_recommended')).toBe(true)
  expect(cardNeedsNoReply({ recommend: '不用回信' }, false, 'changed', '請回信')).toBe(false)
  expect(cardNeedsNoReply({ recommend: '是否不用回？', facts: '不用回' }, false)).toBe(false)
  expect(cardNeedsNoReply({ recommend: '若驗收失敗，不用回' }, false)).toBe(false)
  expect(cardNeedsNoReply(undefined, true)).toBe(false)
  expect(decisionEvent({ id: 1, lane: 'mail', decision: 'as_recommended', card: { recommend: '不用回信' } }).text).toContain('不用回信，勾掉')
})

test('a mailbox read-by timestamp on a hand-in creates no lane or main reply obligation', () => {
  const ev = peerMessage('9251', '對帳報告已提交。', { line: 'mail', onsen_items: [
    { onsen_item_id: 'item-9251', onsen_version: 1, from: 'chiron', kind: 'mail', mail_id: '9251', deadline: '2026-12-12T16:00:00Z' },
  ] })
  expect(L.laneStop(laneDelivery(ev))).toBeNull()
  L.toMainDirect(ev)
  expect(E.get(ev.id)?.peer_reply).toBe('none')
  expect(E.mainObs(ev.id)).toEqual([])
})

test('an answer to our call or mail keeps the Joey report through Stop', async () => {
  for (const line of ['call', 'mail'] as const) {
    const req = String(++next)
    await L.noteMainOutbound(Number(req), undefined, undefined, 'chiron', '請查價', undefined, true,
      line === 'mail' ? { line, ref: 'mail-' + req } : { line })
    const ev = peerMessage(String(++next), '價格是 1200。', { reply_to_id: req, line })
    L.toMainDirect(ev)
    const turn = await bindTurn([ev.id])
    expect(E.mainObs(ev.id).map(o => [o.kind, o.state])).toEqual([['joey', 'handed']])
    expect((await turn.stop()).block).toContain('回 Joey 一句')
    L.mainReplied(null, ++next)
    expect(E.mainObs(ev.id)).toHaveLength(0)
    await turn.end()
  }
})

test('short acknowledgements leave a thread request open for its actual answer and preserve Joey reports', async () => {
  for (const text of ['收到', '好。', ' OK! ', '了解', '收到，謝謝', '收到了', 'OK 收到', '好喔', '👍', 'noted', '了解，晚點給你',
    '👍🏼，謝謝！', 'Got it, thanks.', '謝謝 🙏', 'OK，稍後回覆', '收到～', '收到！稍後回覆你', '收到，晚點回你',
    '收到，我晚點回你', '了解，稍等', 'on it', 'will do', 'roger', '收到，處理中', '好，我看一下']) {
    const req = ++next, thread = 'adam#t-req' + req
    await L.noteMainOutbound(req, thread, 1, 'chiron', '請查價')
    const ack = peerMessage(String(++next), text, { thread })
    const answer = peerMessage(String(++next), '價格 1200', { thread })
    L.toMainDirect(ack)
    expect(E.mainObs(ack.id).map(o => o.kind), text).toEqual(['joey'])
    expect(L.__lanesState().outbound[req]?.answer, text).toBeUndefined()
    L.toMainDirect(answer)
    expect(E.mainObs(answer.id).map(o => o.kind)).toEqual(['joey'])
    expect(L.__lanesState().outbound[req]?.answer).toBe(answer.id)
    const t = await bindTurn([ack.id, answer.id])
    const block = (await t.stop()).block
    expect(block).toContain('回 Joey 一句')
    expect(block).not.toContain('回 chiron')
    L.mainReplied(null, ++next)
    await t.end()
  }
})

test('an answered thread cannot waive a later loss or a fresh question', async () => {
  for (const quoted of [true, false]) {
    const req = ++next, thread = 'adam#t-req' + req
    await L.noteMainOutbound(req, thread, 1, 'chiron', '請查價')
    const answer = peerMessage(String(++next), '價格 1200', { thread, ...(quoted && { reply_to_id: String(req) }) })
    L.toMainDirect(answer)
    const ids = [answer.id]
    for (const text of ['已停損 2 BTC，實盤虧損 3%', '報價 1200 還是 1500？', 'Tuesday or Wednesday?', '你那邊是 1,200？']) {
      const followup = peerMessage(String(++next), text, { thread })
      L.toMainDirect(followup)
      ids.push(followup.id)
      expect(E.mainObs(followup.id).map(o => o.kind), text).toEqual(['joey', 'peer'])
    }
    expect(L.__lanesState().outbound[req]?.answer).toBe(answer.id)
    await (await bindTurn(ids, true)).end()
  }
})

test('a pull lane hands Joey’s Telegram acknowledgement to the next tool boundary regardless of trigger', async () => {
  const prompt_id = randomUUID()
  await hook('UserPromptSubmit', { prompt_id, dids: [] })
  for (const [text, urgency] of [['好', undefined], ['收到', 'can_wait']] as const) {
    const tok = laneDelivery(peerMessage(String(++next), text, {
      source: 'telegram', from: 'Joey', line: undefined, item_kind: 'message', meta: { chat_id: '1', message_id: String(next) },
    }))
    expect(E.get(tok.evId)?.class).toBe('joey')
    await L.callLaneTool(tok, 'handoff_main', { text, urgency })
    expect((await hook('PostToolUse', { prompt_id, tool_name: 'Read' })).additionalContext).toContain('處理完由你回報 Joey 一次')
  }
  expect((await hook('Stop', { prompt_id })).block).toContain('回 Joey 一句')
  L.mainReplied(null, ++next)
  await hook('Stop', { prompt_id, phase: 'final' })
})

test('WO-128 an explicit now wakes a deferred peer mail card at the next tool boundary', async () => {
  const tok = laneDelivery(peerMessage(String(++next), '來信', { line: 'mail', item_kind: 'peer_mail' }))
  E.handOver(tok.evId, { handoff: 'ho-card', by: lane, defer: true, card: true })
  const prompt_id = randomUUID()
  await hook('UserPromptSubmit', { prompt_id, dids: [] })
  try {
    const text = 'BTC position liquidated'
    expect(await L.callLaneTool(tok, 'handoff_main', { text, urgency: 'now' })).toContain('it is woken now')
    expect((await hook('PostToolUse', { prompt_id, tool_name: 'Read' })).additionalContext).toContain(text)
    expect((await hook('Stop', { prompt_id })).block).toContain('回 Joey 一句')
    L.mainReplied(null, ++next)
  } finally {
    await hook('Stop', { prompt_id, phase: 'final' })
  }
})

test('a lane receipt never substitutes for scheduler status', async () => {
  for (const [run_status, outcome, urgency, expected] of [
    [undefined, 'done', 'now', 'now'], ['ok', 'done', 'now', 'now'],
    ['failed', 'done', 'can_wait', 'now'], ['timeout', 'done', 'can_wait', 'now'],
    [undefined, 'failed', 'can_wait', 'can_wait'], ['ok', 'failed', 'can_wait', 'can_wait'],
  ] as const) {
    const tok = laneDelivery(peerMessage(String(++next), '排程', { item_kind: 'scheduled', run_status, from: 'scheduler' }))
    tok.cls = 'scheduled'
    const steps = [{ step: '查部位', done: true }]
    expect(await L.callLaneTool(tok, 'receipt', { outcome, steps })).toContain('receipt recorded')
    await L.callLaneTool(tok, 'handoff_main', { text: 'BTC position liquidated', urgency })
    const main = E.obsOf(E.get(tok.evId)).find(o => o.kind === 'main')!
    expect(main.attention?.urgency, JSON.stringify({ run_status, outcome, urgency })).toBe(expected)
    await (await bindTurn([tok.evId], true)).end()
  }
})

test('mail keeps sender-relative hours, the earlier body deadline and human authors through handoff', async () => {
  const sent = Math.floor(Date.now() / 60_000) * 60_000
  for (const [original, from_kind, minutes, urgency] of [
    ['例行交件', undefined, 120, 'can_wait'],
    ['請在半小時內回覆', undefined, 30, 'now'],
    ['半小時後要用', undefined, 30, 'now'],
    ['need it in 30 minutes', undefined, 30, 'now'],
    ['10 分鐘內處理', undefined, 10, 'now'],
    ['例行交件', 'human', 120, 'now'],
  ] as const) {
    const tok = laneDelivery(peerMessage(String(++next), original, {
      line: 'mail', item_kind: 'peer_mail', from_kind, sent_at: new Date(sent).toISOString(), deadline: '2',
    }))
    await L.callLaneTool(tok, 'handoff_main', { text: '摘要', urgency: 'can_wait' })
    const main = E.obsOf(E.get(tok.evId)).find(o => o.kind === 'main')
    expect(main?.attention).toMatchObject({ urgency, deadline: sent + minutes * 60_000 })
    await (await bindTurn([tok.evId], true)).end()
  }
})

for (const [mode, urgency, noticeAt] of [
  ['pull', 'can_wait', 15], ['take', 'can_wait', 15], ['take-restored', 'can_wait', 15],
  ['pull', 'now', 5], ['take', 'now', null],
] as const) test(`one 40-minute tool call preserves the report and local notice timing (${mode}, ${urgency})`, async () => {
  const prompt_id = randomUUID()
  const clock = Date.now
  const start = clock()
  let now = start
  const text = `例行結果：API 回 500 ${mode} ${urgency}`
  const notices = () => pushes.filter(s => s.includes(text))
  const ref = { kind: 'schedule', from: 'scheduler', onsen_item_id: String(++next), onsen_version: 1 }
  const ev = peerMessage(String(++next), 'scheduled', { from: ref.from, trigger: 'scheduled', item_kind: 'scheduled',
    ...(mode !== 'pull' && { onsen_items: [ref] }) })
  await hook('UserPromptSubmit', { prompt_id, dids: [] })
  try {
    Date.now = () => now
    if (mode !== 'pull') {
      mainState = 'busy'
      L.useItemReceiver({ mode: { active: true, canReceive: true }, bind() {}, report() {},
        claims: { owns: () => true, callsInTurn: () => [], hasScheduleReceipt: () => false, handbackInTurn: () => false, checkMainCall: () => 'open',
          inSession: () => false, contextPrefix: () => '', blocked: () => false, continued() {}, finalStop() {} },
        receive: async () => ({ given: new Set([ref.onsen_item_id]) }),
      } as any)
    }
    const tok = laneDelivery(ev)
    await L.callLaneTool(tok, 'handoff_main', { text, urgency })
    if (mode !== 'pull') {
      L.toMainForm({ ...ev, text, notif: { ...ev.notif, params: { content: text, meta: ev.meta } },
        onsen_items: [{ ...ref, main: true, onsen_version: 2, reason: 'reassigned' }] })
      // The persisted fallback can include a 15-minute idle batch plus 5 minutes.
      // A correction restored from handoff_updates after a cut has no due_at.
      if (urgency === 'can_wait')
        E.set(tok.evId, o => o.kind === 'main', { due_at: mode === 'take-restored' ? undefined : start + 20 * 60_000 })
    }
    const queued = () => L.__main().items(r => r.event === tok.evId && r.state === 'queued')
    expect(queued()[0]?.attention.urgency).toBe(urgency)
    for (const ms of [300_000 - 1, 300_000, 600_000, 900_000 - 1, 900_000, 40 * 60_000]) {
      now = start + ms
      L.dueTick(now)
      expect(notices(), `at ${ms} ms`).toHaveLength(Number(noticeAt !== null && ms >= noticeAt * 60_000))
    }
    if (noticeAt === 15) expect(notices()[0]).toContain('排隊已過 15 分鐘')
    expect(queued()).toHaveLength(1)
    expect((await hook('PostToolUse', { prompt_id, tool_name: 'Agent' })).additionalContext).toContain(text)
    expect((await hook('Stop', { prompt_id })).block).toContain('回 Joey 一句')
    L.mainReplied(null, ++next)
    expect(E.mainObs(tok.evId)).toHaveLength(0)
  } finally {
    Date.now = clock
    mainState = undefined
    L.useItemReceiver(undefined)
    await hook('Stop', { prompt_id, phase: 'final' })
  }
})

test('an expired wait bound before the sweep avoids a notice and leaves younger work for Stop', async () => {
  const prompt_id = randomUUID()
  await hook('UserPromptSubmit', { prompt_id, dids: [] })
  const clock = Date.now
  let now = clock()
  const before = pushes.length
  const hand = async (text: string) => {
    const tok = laneDelivery(peerMessage(String(++next), '收到', { line: 'mail' }))
    await L.callLaneTool(tok, 'handoff_main', { text, urgency: 'can_wait' })
  }
  const tool = async () => (await hook('PostToolUse', { prompt_id, tool_name: 'Read' })).additionalContext ?? ''
  try {
    Date.now = () => now
    await hand('報表已交付：/tmp/first.csv')
    now += 15 * 60_000 - 1
    expect(await tool()).not.toContain('first.csv')
    await hand('報表已交付：/tmp/second.csv')
    now += 30_000
    const mid = await tool()
    L.dueTick(now)
    expect(mid).toContain('first.csv')
    expect(mid).not.toContain('second.csv')
    expect(pushes.length).toBe(before)
    expect((await hook('Stop', { prompt_id })).block).toContain('second.csv')
    expect((await hook('Stop', { prompt_id, stop_hook_active: true })).block).toContain('回 Joey 一句')
    L.mainReplied(null, ++next)
  } finally {
    Date.now = clock
    await hook('Stop', { prompt_id, phase: 'final' })
  }
})

test('unrelated handoffs from the same lane thread remain separate at Stop', async () => {
  const prompt_id = randomUUID()
  await hook('UserPromptSubmit', { prompt_id, dids: [] })
  const handed: string[] = []
  for (const text of ['甲案的報表', '乙案的行程']) {
    const tok = laneDelivery(peerMessage(String(++next), '收到', { line: 'mail', thread: 'adam#t-900a' }))
    handed.push(tok.evId)
    expect(await L.callLaneTool(tok, 'handoff_main', { text, urgency: 'can_wait' })).toContain('handed to the main')
  }
  const delivery = (await hook('Stop', { prompt_id })).block
  expect(delivery).toContain('甲案的報表')
  expect(delivery).toContain('乙案的行程')
  expect(delivery).not.toContain('同一件事')
  for (const id of handed) expect(E.mainObs(id).some(o => o.kind === 'joey')).toBe(true)
  L.mainReplied(null, ++next)
  await hook('Stop', { prompt_id, phase: 'final' })
})

test('a failed Joey report holds once in six Stops and remains due until delivery', async () => {
  const tok = laneDelivery(peerMessage(String(++next), '收到'))
  await L.callLaneTool(tok, 'handoff_main', { text: '未送達的交件 420', urgency: 'now' })
  const t = await bindTurn([tok.evId])
  const blocks = []
  for (let i = 0; i < 6; i++) {
    L.mainReplied(null, null)
    blocks.push((await t.stop()).block)
  }
  expect(blocks.filter(Boolean)).toHaveLength(1)
  expect(blocks[0]).toContain('回 Joey 一句')
  await t.end()
  const due = E.mainObs(tok.evId).find(o => o.kind === 'joey')!.due_at!
  expect(due).toBeGreaterThan(Date.now())
  const notices = () => pushes.filter(text => text.includes('未送達的交件 420'))
  L.dueTick(due - 1)
  expect(notices()).toHaveLength(0)
  deliveryFails = true
  try {
    L.dueTick(due)
    await Bun.sleep(10)
    expect(E.mainObs(tok.evId).some(o => o.kind === 'joey')).toBe(true)
  } finally { deliveryFails = false }
  L.dueTick(due + 300_000)
  L.dueTick(due + 300_001)
  await Bun.sleep(10)
  expect(notices()).toHaveLength(1)
  expect(E.mainObs(tok.evId)).toHaveLength(0)
})

test('an earlier Stop block leaves one Joey report hold available', async () => {
  const tok = laneDelivery(peerMessage(String(++next), '收到'))
  await L.callLaneTool(tok, 'handoff_main', { text: '主線待回報', urgency: 'now' })
  const prompt_id = randomUUID()
  const dids = L.__main().items(r => r.event === tok.evId).map(r => r.id)
  await hook('UserPromptSubmit', { prompt_id, dids })
  expect((await hook('Stop', { prompt_id, stop_hook_active: true })).block).toContain('回 Joey 一句')
  expect((await hook('Stop', { prompt_id, stop_hook_active: true })).block).toBeUndefined()
  expect((await hook('Stop', { prompt_id })).block).toBeUndefined()
  expect(E.mainObs(tok.evId).some(o => o.kind === 'joey')).toBe(true)
  L.mainReplied(null, ++next)
  await hook('Stop', { prompt_id, phase: 'final' })
})

for (const [state, take] of [['waiting', false], ['waiting', true], ['compacting', false], ['starting', false], ['walled', false], ['offline', false]] as const) {
  test(`a restored handoff still not offered at minute 15 sends its content once (${state}, ${take ? 'take' : 'pull'})`, async () => {
    const text = '仍在排隊 ' + state + (take ? ' take' : ' pull')
    const tok = laneDelivery(peerMessage(String(++next), text, { line: 'mail' }))
    await L.callLaneTool(tok, 'handoff_main', { text, urgency: 'can_wait' })
    const ob = E.obsOf(E.get(tok.evId)).find(o => o.kind === 'main')!
    const start = ob.attention!.at
    // Old journals have the uncapped fallback, or no due time after a cut.
    E.set(tok.evId, ob.id, { due_at: state === 'compacting' ? undefined : start + 20 * 60_000 })
    const notices = () => pushes.filter(s => s.includes(text))
    try {
      mainState = state
      if (take) L.useItemReceiver({ mode: { active: true, canReceive: true } } as any)
      L.dueTick(start + 15 * 60_000 - 1)
      expect(notices()).toHaveLength(0)
      L.dueTick(start + 15 * 60_000)
      expect(notices()).toHaveLength(1)
      expect(notices()[0]).toContain('排隊已過 15 分鐘')
      L.dueTick(start + 20 * 60_000)
      expect(notices()).toHaveLength(1)
      expect(E.mainObs(tok.evId).some(o => o.kind === 'joey')).toBe(true)
    } finally {
      mainState = undefined
      L.useItemReceiver(undefined)
      L.dueTick(start + 20 * 60_000)
      await (await bindTurn([tok.evId], true)).end()
    }
  })
}

test('an idle, undelivered routine handoff reports its full queue age only after the fallback bound', async () => {
  const tok = laneDelivery(peerMessage(String(++next), '收到', { line: 'mail' }))
  await L.callLaneTool(tok, 'handoff_main', { text: '例行交件 840', urgency: 'can_wait' })
  const main = E.obsOf(E.get(tok.evId)).find(o => o.kind === 'main')!
  const first = main.attention!.at
  expect(main.due_at! - first).toBeGreaterThanOrEqual(600_000)
  const notices = () => pushes.filter(text => text.includes('例行交件 840'))
  L.dueTick(main.due_at! - 1)
  expect(notices()).toHaveLength(0)
  const now = main.due_at! + 60_000
  L.dueTick(now)
  L.dueTick(now + 1)
  await Bun.sleep(10)
  expect(notices()).toHaveLength(1)
  expect(notices()[0]).toContain(`排隊已過 ${Math.floor((now - first) / 60_000)} 分鐘`)
  await (await bindTurn([tok.evId], true)).end()
})
