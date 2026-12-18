import { expectNoLaneFiles } from './test-fixtures/lanes-shutdown.ts'
import { afterAll, expect, test } from 'bun:test'
import { copyFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { InEvent } from './lanes.ts'

const dir = mkdtempSync(join(tmpdir(), 'wo218-'))
copyFileSync(join(import.meta.dir, 'lanes-router.fleet.json'), join(dir, 'router.json'))
const offers: string[] = [], offerIds: string[][] = []
const inbox = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
  if (new URL(req.url).pathname === '/lanes/offer') {
    const { content, meta } = (await req.json()).notif.params
    offers.push(content)
    offerIds.push(meta.did.split(','))
  }
  return Response.json({ offered: true })
} })
const saved = Object.fromEntries(['LANES_DIR', 'LANES_INBOX_PORT', 'LANES_MAX', 'LANES_WAKE_DECIDE'].map(k => [k, process.env[k]]))
process.env.LANES_DIR = dir
process.env.LANES_INBOX_PORT = String(inbox.port)
process.env.LANES_MAX = '0' // keep the lane's run queued so the test can inspect it
delete process.env.LANES_WAKE_DECIDE
const L = await import('./lanes.ts?wo218') as typeof import('./lanes.ts')
L.lanesInit({ role: 'tg', agent: 'adam', workspaceDir: dir, transcriptDir: dir, httpPort: 0, log: () => {},
  authOk: () => false, registryNames: () => ['codex', 'eve'], streamOpen: () => true, mainStatus: () => ({ state: 'idle', detail: {} }) })
L.__setMainConnected('mcp-main')
afterAll(async () => {
  await L.stopLanes()
  await inbox.stop(true)
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  expectNoLaneFiles(dir)
})

const state = L.__lanesState()
const items = (event: string) => L.__main().items(row => row.event === event)
function answer(id: string, fields: Partial<InEvent> = {}): InEvent {
  const meta: Record<string, string> = fields.no_reply === false ? {} : { no_reply: 'true' }
  return { id, from: 'eve', source: 'mesh', verified: true, text: id, no_reply: true, meta,
    notif: { method: 'notifications/claude/channel', params: { content: id, meta } }, ...fields }
}
function laneCall(n: number, status: 'idle' | 'closed') {
  const lane = `adam.reflex.${n}`, thread = `adam#t-abc${n}`, at = new Date().toISOString()
  state.lanes[lane] = { id: lane, n, kind: 'reflex', session_id: `s${n}`, status, thread, created: at, last: at,
    transcript: join(dir, `lane-${n}.jsonl`), runs: 1, tokens_in: 0, tokens_out: 0 }
  state.threads[thread] = { id: thread, lane, peer: 'eve', hops: 1, tokens: 0, created: at, last: at }
  const reply_to_id = String(21800 + n)
  state.outbound[reply_to_id] = { owner: lane, thread }
  return { lane, thread, reply_to_id }
}

test('Codex’s first answer supplies its thread and wakes the idle main with nothing owed at Stop', async () => {
  const pid = process.pid
  for (const [id, rule] of [['fleet', 'mesh-no-reply'], ['wo164', 'wake:peer-no-reply']] as const) {
    process.env.LANES_WAKE_DECIDE = id === 'wo164' ? 'adam' : ''
    try {
      await L.__mainEvent({ event: 'Stop', pid })
      const ev = answer(id, { from: 'codex', thread: id === 'fleet' ? 'codex#t-de01' : 'codex#t-de02', reply_to_id: '21800' })
      state.outbound['21800'] = { owner: 'main', thread: null }
      const threadsBefore = Object.keys(state.threads)
      const d = await L.routeEvent(ev)
      expect(d).toMatchObject({ rule, target: 'main', thread: ev.thread })
      expect(d).not.toHaveProperty('batch')
      expect(Object.keys(state.threads)).toEqual(threadsBefore)
      expect(state.outbound['21800'].thread).toBeNull()
      expect(L.__events().get(id)).toMatchObject({ owner: 'router', answers: 'main', thread: ev.thread, obligations: [{ kind: 'main', state: 'open' }] })
      expect(L.__events().mainObs(id)).toEqual([])
      for (let i = 0; i < 100 && items(id)[0]?.state !== 'offered'; i++) await Bun.sleep(10)
      expect(items(id)).toMatchObject([{ state: 'offered' }])
      await L.__mainEvent({ event: 'UserPromptSubmit', pid, prompt_id: id, dids: [items(id)[0].id] })
      expect(items(id)[0].state).toBe('bound')
      expect((await L.__mainEvent({ event: 'Stop', pid, prompt_id: id })).block).toBeUndefined()
      await L.__mainEvent({ event: 'Stop', pid, prompt_id: id, phase: 'final' })
      expect(L.__events().get(id)?.obligations).toMatchObject([{ kind: 'main', state: 'met' }])
    } finally { delete process.env.LANES_WAKE_DECIDE }
  }
})

test('a peer answer to an open lane’s call is queued for that lane with nothing owed', async () => {
  const { lane, thread, reply_to_id } = laneCall(1, 'idle')
  const ev = answer('open', { reply_to_id })
  expect(await L.routeEvent(ev)).toMatchObject({ rule: 'mesh-no-reply', target: 'lane', lane, thread })
  expect(L.__journal().rows('run', r => r.event === ev.id)).toMatchObject([{ state: 'queued', lane, ev: { no_reply: true } }])
  expect(L.__events().get(ev.id)).toMatchObject({ answers: lane, thread, obligations: [] })
  expect(items(ev.id)).toHaveLength(0)
})

test('WO-227: three calls on a budget-stopped thread reach one main turn, no_reply and silent ride its digest', async () => {
  const { thread, reply_to_id } = laneCall(3, 'idle')
  state.threads[thread].fresh = 1_000_000_000
  const pid = process.pid
  await L.__mainEvent({ event: 'Stop', pid })
  // A no_reply at the budget limit stops the thread without using its first wake.
  expect(await L.routeEvent(answer('budget-notice', { thread }))).toMatchObject({ target: 'ledger', rule: 'thread-gate' })
  expect(L.__events().get('budget-notice')?.stop.why).toBe('budget')
  expect(items('budget-notice')).toHaveLength(0)
  const calls = ['first call', 'second call', 'third call'].map((id, i) =>
    answer(id, { reply_to_id: i === 0 ? reply_to_id : String(22700 + i), no_reply: false, btcc_msg_id: String(22701 + i) }))
  L.holdMainOffers(60_000)
  const start = offers.length
  try {
    for (const [i, ev] of calls.entries()) {
      const d = await L.routeEvent(ev)
      expect(d).toMatchObject({ target: 'main', thread })
      expect(d.batch).toBe(i === 0 ? undefined : true)
      expect(items(ev.id)).toHaveLength(1)
      expect(L.__events().mainObs(ev.id)).toContainEqual(expect.objectContaining({ kind: 'peer', req: ev.btcc_msg_id }))
    }
    for (const ev of [answer('no reply', { thread }), answer('silent', { thread, no_reply: false, urgency: 'silent' })]) {
      expect(await L.routeEvent(ev)).toMatchObject({ target: 'ledger', thread })
      expect(L.__events().get(ev.id)).toMatchObject({ owner: 'router', obligations: [] })
      expect(items(ev.id)).toHaveLength(0)
    }
  } finally { L.holdMainOffers(0) }
  for (let i = 0; i < 100 && items(calls[0].id)[0].state !== 'offered'; i++) await Bun.sleep(10)
  expect(offers.slice(start)).toHaveLength(1)
  const dids = calls.map(ev => {
    expect(offers[start]).toContain(ev.text)
    expect(items(ev.id)[0].state).toBe('offered')
    return items(ev.id)[0].id
  })
  await L.__mainEvent({ event: 'UserPromptSubmit', pid, prompt_id: 'batched', dids })
  for (const ev of calls) expect(items(ev.id)[0].state).toBe('bound')
  await L.__mainEvent({ event: 'Stop', pid, prompt_id: 'batched', phase: 'final' })
})

test('WO-227: after the first wake, later calls on the stopped thread share one deadline wake', async () => {
  const { thread, reply_to_id } = laneCall(4, 'idle')
  state.threads[thread].stopped = 'hop limit'
  state.threads[thread].stopped_at = new Date().toISOString()
  const pid = process.pid, start = offers.length
  process.env.LANES_WAKE_DECIDE = 'adam'
  try {
    // This thread was already stopped without a recorded handoff.
    const first = answer('first after stop', { reply_to_id, no_reply: false })
    expect((await L.routeEvent(first)).batch).toBeUndefined()
    for (let i = 0; i < 100 && items(first.id)[0]?.state !== 'offered'; i++) await Bun.sleep(10)
    expect(offers.slice(start)).toHaveLength(1)
    await L.__mainEvent({ event: 'UserPromptSubmit', pid, prompt_id: 'first', dids: [items(first.id)[0].id] })
    await L.__mainEvent({ event: 'Stop', pid, prompt_id: 'first', phase: 'final' })
    delete state.threads[thread].stop_call_handed  // pre-upgrade state: the first delivery is in the journal
    const later = ['waiting A', 'waiting B'].map(id => answer(id, { thread, no_reply: false }))
    for (const d of await Promise.all(later.map(ev => L.routeEvent(ev)))) expect(d).toMatchObject({ target: 'main', batch: true, thread })
    await L.__main().pump()
    expect(offers.slice(start)).toHaveLength(1)
    for (const ev of later) expect(items(ev.id)).toMatchObject([{ state: 'queued', reason: 'batched' }])
    // Advance the oldest item's wait past the batch window.
    L.__journal().write('msg', items(later[0].id)[0].id, 'queued', { batched_at: '2000-01-01T00:00:00Z' })
    await L.__main().pump()
    expect(offers.slice(start)).toHaveLength(2)
    for (const ev of later) expect(offers[start + 1]).toContain(ev.text)
    await L.__mainEvent({ event: 'UserPromptSubmit', pid, prompt_id: 'deadline', dids: later.map(ev => items(ev.id)[0].id) })
    await L.__mainEvent({ event: 'Stop', pid, prompt_id: 'deadline', phase: 'final' })
  } finally { delete process.env.LANES_WAKE_DECIDE }
})

test('a peer answer to a closed lane’s call goes to the main', async () => {
  const { reply_to_id, thread } = laneCall(2, 'closed')
  const ev = answer('closed', { reply_to_id })
  const route = await L.routeEvent(ev)
  expect(route).toMatchObject({ target: 'main', rule: 'closed-thread', thread })
  expect(route.batch).toBeUndefined()
  expect(items(ev.id)).toHaveLength(1)
  expect(L.__events().mainObs(ev.id)).toEqual([])
  state.threads[thread].stopped = 'hop limit'   // a lane explicitly closed after a previous stop
  for (const id of ['closed assignment', 'closed follow-up']) {
    const next = await L.routeEvent(answer(id, { reply_to_id, no_reply: false }))
    expect(next).toMatchObject({ target: 'main', thread })
    expect(next.batch).toBeUndefined()
  }
  expect(await L.routeEvent(answer('closed result', { reply_to_id }))).toMatchObject({ target: 'main', thread })
  state.outbound[reply_to_id].thread = null
  const later = answer('closed-fresh-thread', { reply_to_id, thread: 'eve#t-de03' })
  expect(await L.routeEvent(later)).toMatchObject({ target: 'main', thread: later.thread })
  expect(state.threads[later.thread!]).toBeUndefined()
  expect(state.outbound[reply_to_id].thread).toBeNull()
})

test('quiet deliveries on stopped threads ride the next wake once, even with a full digest', async () => {
  const pid = process.pid
  await L.__mainEvent({ event: 'Stop', pid })
  const start = offers.length
  for (let i = 0; i < 10; i++) L.__events().open('busy-' + i, { owner: 'router', class: 'peer', text: '其他消息', obligations: [] })
  const { thread } = laneCall(5, 'idle')
  state.threads[thread].stopped = 'hop 7 > limit 6'
  const stopped = laneCall(6, 'idle')
  state.threads[stopped.thread].stopped = 'budget'
  const quiet = [
    answer('mesh-34511', { thread, btcc_msg_id: '34511', text: '交件\n核對完成' }),
    answer('quiet-result', { thread, btcc_msg_id: '34512', no_reply: false, urgency: 'silent', text: '報告'.repeat(500) }),
    answer('budget-reply', { reply_to_id: stopped.reply_to_id, btcc_msg_id: '34513' }),
  ]
  process.env.LANES_WAKE_DECIDE = 'adam'
  try {
    for (const ev of quiet) {
      expect((await L.routeEvent(ev)).target).toBe('ledger')
      expect(items(ev.id)).toHaveLength(0)
      expect(L.__events().get(ev.id)).toMatchObject({ owner: 'router', obligations: [] })
    }
    await L.__main().pump()
    expect(offers.length).toBe(start)
    const wake = answer('wake-with-digest', { thread, no_reply: false })
    expect((await L.routeEvent(wake)).target).toBe('main')
    for (let i = 0; i < 100 && !offers[start]; i++) await Bun.sleep(10)
    expect(offers.slice(start)).toHaveLength(1)
    for (const ev of quiet) {
      const lines = offers[start].split('\n').filter(l => l.includes(`message(${ev.btcc_msg_id})`))
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('已停止')
      expect(lines[0]).toContain('不用回')
      expect(lines[0]).toContain(ev.text.trim().slice(0, 2))
    }
    // Intake can precede the HTTP response. Submit the IDs the main received,
    // even when the journal has yet to mark the offer acknowledged.
    const dids = offerIds[start]!
    await L.__mainEvent({ event: 'UserPromptSubmit', pid, prompt_id: 'quiet', dids })
    expect(L.__main().items(r => dids.includes(r.id) && r.state === 'bound')).toHaveLength(dids.length)
    await L.__mainEvent({ event: 'Stop', pid, prompt_id: 'quiet', phase: 'final' })
    for (const ev of quiet) expect(L.__digest()?.text ?? '').not.toContain(`message(${ev.btcc_msg_id})`)
  } finally { delete process.env.LANES_WAKE_DECIDE }
})

test('the main sees the warning on the effective fifth hop, even without a wire hop', async () => {
  const thread = 'adam#t-abca'
  state.threads[thread] = { id: thread, lane: 'main', peer: 'eve', hops: 4, tokens: 0, created: '', last: '' }
  const ev = answer('fifth', { thread, btcc_msg_id: '34514', no_reply: false })
  expect((await L.routeEvent(ev)).target).toBe('main')
  expect(items(ev.id)[0].notif.params.content).toMatch(/下一則.*最後一則.*新線.*message\(34514\)/)
  const last = answer('sixth', { thread, btcc_msg_id: '34515', no_reply: false })
  expect((await L.routeEvent(last)).target).toBe('main')
  expect(items(last.id)[0].notif.params.content).toBe(last.text)
  expect(state.threads[thread].hops).toBe(6)
})

test('a no_reply notice with no thread or reply_to_id stays in the ledger', async () => {
  const ev = answer('announcement')
  expect(await L.routeEvent(ev)).toMatchObject({ rule: 'mesh-no-reply', target: 'ledger' })
  expect(items(ev.id)).toHaveLength(0)
})

test('a silent notice quoting the main’s call stays in the ledger and gives the main zero items', async () => {
  state.outbound['21804'] = { owner: 'main', thread: null }
  const ev = answer('interim', { reply_to_id: '21804', urgency: 'silent' })
  expect(await L.routeEvent(ev)).toMatchObject({ rule: 'mesh-no-reply', target: 'ledger' })
  expect(L.__events().get(ev.id)).toMatchObject({ owner: 'router', answers: 'main', obligations: [] })
  expect(items(ev.id)).toHaveLength(0)
})

for (const close of ['mail rotation', 'lane_close']) test(close + ' forwards the full no_reply answer without a peer obligation', async () => {
  const { lane, thread, reply_to_id } = laneCall(close === 'mail rotation' ? 7 : 8, 'idle')
  if (close === 'mail rotation') {
    state.mail_lane = lane
    Object.assign(state.lanes[lane], { kind: 'mail', last_fresh: 1_000_000 })
    await L.routeEvent(answer('rotate', { from: 'fleet-watchdog', line: 'mail', wake: 'mail' }))
    expect(state.lanes[lane].rotated?.where).toBe('event')
  } else await L.callMainTool('lane_close', { lane_id: lane }, 'mcp-main')
  expect(state.lanes[lane].status).toBe('closed')
  expect(state.threads[thread].stopped).toBeUndefined()
  const ev = answer('complete result ' + close + '詳細內容'.repeat(60), { reply_to_id })
  expect(await L.routeEvent(ev)).toMatchObject({ rule: 'closed-thread', target: 'main', thread })
  expect(items(ev.id)[0].notif.params.content).toContain(ev.text)
  expect(L.__events().mainObs(ev.id)).toEqual([])
  expect(L.__events().get(ev.id)?.stopped_delivery).toBeUndefined()
  const silent = answer('silent ' + close, { reply_to_id, urgency: 'silent' })
  expect((await L.routeEvent(silent)).target).toBe('ledger')
  expect(L.__events().get(silent.id)?.stopped_delivery).toBeUndefined()
})

test('WO-227: a stopped call reaches M1 only on reassignment, later calls batch and only quiet work completes at the router', async () => {
  const { thread } = laneCall(71, 'idle')
  const reports: any[] = []
  L.holdMainOffers(60_000)
  L.useItemReceiver({
    claims: { owns: (id: string) => id === '701' || id === '703', inSession: () => false, blocked: () => false }, mode: { active: true },
    receive: async (refs: any[]) => ({ given: new Set(refs.map(r => r.onsen_item_id)), gone: new Set() }),
    report: (refs: unknown, outcome: string, fields: unknown) => reports.push({ refs, outcome, fields }),
  } as any)
  const call = (id: string, quiet = false) => answer(id, { text: '請回報進度', thread, hop: 7, no_reply: quiet, btcc_msg_id: id,
    onsen_items: [{ onsen_item_id: id, onsen_version: 1, kind: 'call', from: 'eve' }] })
  try {
    const stop = call('701'), next = call('702'), quiet = call('703', true)
    expect(await L.routeEvent(stop)).toMatchObject({ rule: 'thread-gate', handoff: true })
    expect(items(stop.id)).toHaveLength(0)
    expect(reports).toMatchObject([{ refs: [{ onsen_item_id: '701' }], outcome: 'reassigned' }])
    const handed = call('701')
    Object.assign(handed.onsen_items![0]!, { main: true, onsen_version: 2, reason: 'reassigned', note: reports[0].fields.note })
    expect(await L.routeEvent(handed)).toMatchObject({ rule: 'onsen-main', target: 'main' })
    expect(items(stop.id)).toMatchObject([{ state: 'queued', onsen_items: [{ onsen_item_id: '701', route_note: expect.stringContaining('已達轉手上限') }] }])
    expect(L.__events().mainObs(stop.id)).toContainEqual(expect.objectContaining({ kind: 'peer', req: '701' }))
    expect(await L.routeEvent(next)).toMatchObject({ rule: 'thread-gate', target: 'main', batch: true })
    expect(items(next.id)).toMatchObject([{ reason: 'batched', onsen_items: [{ onsen_item_id: '702', route_note: expect.stringContaining('已交主線，併批') }] }])
    expect(L.__events().mainObs(next.id)).toMatchObject([{ kind: 'peer', level: 'answer', to: 'eve', req: '702' }])
    expect(items(next.id)[0].notif.params.content).toContain('reply_to="702"')
    expect(reports).toHaveLength(1)
    expect(await L.routeEvent(quiet)).toMatchObject({ target: 'ledger' })
    expect(items(quiet.id)).toHaveLength(0)
    expect(L.__events().mainObs(quiet.id)).toEqual([])
    expect(reports.slice(1)).toMatchObject([{ refs: [{ onsen_item_id: '703' }], outcome: 'completed', fields: { note: expect.stringContaining('只記帳') } }])
  } finally {
    L.useItemReceiver(undefined)
    L.holdMainOffers(0)
  }
})
