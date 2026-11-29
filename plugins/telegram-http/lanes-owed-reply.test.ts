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

const dir = mkdtempSync(join(tmpdir(), 'owed-reply-'))
const env = { LANES_DIR: dir, LANES_TG_PORT: '49219', LANES_MAIN_COMMITMENTS: '0', LANES_PEER_DISCLOSURE_CHECK: '0',
  MCP_TOKEN_DIR: dir, LANES_DECISIONS: '1' }
const before = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]))
Object.assign(process.env, env)
writeFileSync(join(dir, env.LANES_TG_PORT), 'test')
const L = await import('./lanes.ts?owed-reply') as typeof import('./lanes.ts')
const sid = randomUUID(), pid = process.pid
L.lanesInit({ role: 'tg', agent: 'adam', workspaceDir: dir, transcriptDir: dir, httpPort: 0, log: () => {},
  authOk: (v: string) => v === 'Bearer test', registryNames: () => ['chiron', 'sonn'],
  notifySession: async () => true, streamOpen: () => true, toolsChanged: () => {}, sendBot: async () => 1, joeyChatId: () => '1' } as any)
writeFileSync(join(dir, 'main-expected'), sid)
L.__noteMcpPid('mcp-main', pid)
const hook = (event: string, args: object = {}) => L.__mainEvent({ event, pid, session_id: sid, ...args } as any)
await hook('SessionStart', { source: 'startup' })
await L.__main().pump()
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
    notif: { method: 'notifications/claude/channel', params: { content: '請決定 ' + id, meta: {} } } })
  const record = () => E.get(event)!.obligations.find((o: any) => o.kind === 'peer')
  return { id, event, record, card, from }
}
async function turn(...letters: ReturnType<typeof letter>[]) {
  await L.__main().pump()
  const prompt = randomUUID()
  const dids = L.__main().items(r => letters.some(m => m.event === r.event)).map(r => r.id)
  await hook('UserPromptSubmit', { prompt_id: prompt, dids })
  L.mainReplied(null, 21)  // the separate Joey line is already delivered
  const stop = async () => {
    let verdict = await hook('Stop', { prompt_id: prompt })
    // A fresh delivery during the turn reaches Stop before the obligation check.
    if (verdict.block?.includes('交給主線｜')) {
      L.mainReplied(null, 22)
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

test('mailbox_reply settles only the original letter on delivery, even when two from Chiron share the turn', async () => {
  const one = letter(), two = letter(), t = await turn(one, two)
  expect((await mailbox(one, false)('mailbox_reply', { body: '尚未送達' })).isError).toBe(true)
  expect(one.record().state).toBe('handed')
  await mailbox(one)('mailbox_reply', { body: '驗收完成' })
  expect(one.record()).toMatchObject({ state: 'met', by: 'mailbox_reply', ref: 'mail-' + (one.id + 10000) })
  expect(two.record().state).toBe('handed')
  // Replaying the receipt cannot close the second letter, or record a second delivery.
  await L.noteMainOutbound(undefined, undefined, undefined, 'chiron', '驗收完成', one.id, true, { line: 'mail', ref: 'mail-' + (one.id + 10000) })
  expect(E.get(one.event)!.main_sends.filter((s: any) => s.to === 'chiron')).toHaveLength(1)
  expect((await t.stop()).block).toContain('回 chiron')
  await t.end()
  const nextTurn = await turn(two)
  await L.noteMainOutbound(undefined, undefined, undefined, 'chiron', '好', two.id, true)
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

for (const name of ['mailbox_decide', 'mailbox_check']) {
  test(name + ' meets only the answer whose card explicitly waives it', async () => {
    const yes = letter({ recommend: '不攔就不用回' }), other = letter({ recommend: '請回信' })
    const t = await turn(yes, other)
    const args = name === 'mailbox_decide' ? { decision: 'as_recommended' } : {}
    await mailbox(yes, true, 409)(name, args)
    expect(yes.record().state).toBe('handed')
    await mailbox(yes)(name, args)
    expect(yes.record()).toMatchObject({ state: 'met', by: 'decision card no_reply' })
    await mailbox(other)(name, args)
    expect(other.record().state).toBe('handed')
    expect((await t.stop()).block).toContain('回 chiron')
    await t.end()
    const nextTurn = await turn(other)
    await mailbox(other)('mailbox_reply', { body: '照卡回你' })
    expect((await nextTurn.stop()).block).toBeUndefined()
    await nextTurn.end()
  })
}
test('send_to_agent with a quote or thread can answer old work while another request from that peer is bound', async () => {
  const old = letter(undefined, 'chiron', false, 'adam#t-aaaa'), current = letter(undefined, 'chiron', false, 'adam#t-bbbb')
  const t = await turn(current)
  await L.noteMainOutbound(90, undefined, undefined, 'sonn', '完成', old.id, true)
  await L.noteMainOutbound(91, 'adam#t-bbbb', undefined, 'chiron', '完成', old.id, false)
  expect(old.record().state).toBe('handed')
  await L.noteMainOutbound(92, 'adam#t-bbbb', undefined, 'chiron', '完成', 'mesh-' + old.id, true)
  expect(old.record().by).toBe('send_to_agent (reply_to)')
  expect(current.record().state).toBe('handed')
  await L.noteMainOutbound(93, 'adam#t-bbbb', undefined, 'chiron', '完成', undefined, true)
  expect(current.record().by).toBe('send_to_agent (thread)')
  expect((await t.stop()).block).toBeUndefined()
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
  await mailbox({ ...m, card: saved })('mailbox_check')
  expect(m.record().by).toBe('decision card no_reply')
  expect((await t.stop()).block).toBeUndefined()
  await t.end()
})

test('a lane item uses its origin event, never the no_reply on its own envelope', async () => {
  const yes = letter(), no = letter()
  for (const [m, card] of [[yes, { then: '不用回信' }], [no, { then: '回信' }]] as const) {
    const cardId = ++next
    E.note(m.event, { waits: [{ mail_id: cardId, item: 'lane_item', card, no_reply: true }] })
    expect(L.mailChecked(cardId, 'main')).toBe(1)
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
