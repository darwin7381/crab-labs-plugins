import { afterEach, expect, setSystemTime, test } from 'bun:test'
import { appendFileSync, copyFileSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Decision, InEvent } from './lanes.ts'
import type { MainWall } from './lanes-main.ts'
import { MainModelControl } from './model-control.ts'
import { MainModelTranscript } from './model-transcript.ts'
import { Claims } from './onsen-claims.ts'
import { OnsenClient } from './onsen-client.ts'
import { ItemPeek, itemRef, type InboxItem } from './onsen-items.ts'
import { ItemReceiver } from './onsen-receive.ts'
import { TakeMode } from './onsen-take.ts'
import { fakeItems } from './test-fixtures/onsen-items.ts'
import { WallReader } from './usage-wall.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  try { while (cleanup.length) await cleanup.pop()!() } finally { setSystemTime() }
})
async function until(check: () => boolean) {
  const end = performance.now() + 3000
  while (!check() && performance.now() < end) await Bun.sleep(2)
  expect(check()).toBe(true)
}

const start = Date.parse('2026-12-23T23:15:50Z')
const sid = '00000000-0000-4000-8000-000000000001'
const answer = '核對完成，共有八份報表。'

function modelSession(dir: string) {
  const transcript = join(dir, sid + '.jsonl'), manifest = join(dir, '.cc-agent.json')
  const append = (type: string, message: object) => appendFileSync(transcript,
    JSON.stringify({ sessionId: sid, type, timestamp: new Date().toISOString(), message }) + '\n')
  append('assistant', { model: 'claude-fable-5-2' })
  writeFileSync(manifest, JSON.stringify({ model: 'fable' }))
  let toast = '', restarts = 0
  const restart = async () => { restarts++; return 'unexpected restart' }
  const history = new MainModelTranscript(manifest, 'adam', transcript, e => { throw e }, start - 1000)
  const control = new MainModelControl({
    main: () => ({ pid: process.pid, sessionId: sid, transcript, busy: false }),
    startedAt: () => start - 1000, look: async () => {
      const visible = [toast, '─'.repeat(70), '❯ ', '─'.repeat(70)].join('\n')
      return { cmd: '2.1.332', path: dir, inMode: false, paneId: '%7', visible, visibleAnsi: visible, text: visible }
    },
    type: async (_, command) => {
      expect(command).toBe('/model opus')
      toast = 'Set model to Opus 5.5 for this session only'
    },
    key: async () => { throw Error('unexpected key') }, restart, idleMs: 1000, verifyMs: 1000, tries: 1,
  }, history)
  function tui(label: string) {
    append('user', { content: '<command-name>/model</command-name>' })
    append('user', { content: '<local-command-stdout>Set model to ' + label + '</local-command-stdout>' })
  }
  return { control, history, tui, restart, get restarts() { return restarts } }
}

async function setup(at = start, take = true, watchModel = false) {
  setSystemTime(at)
  const dir = mkdtempSync(join(tmpdir(), 'wall-bounce-'))
  const live = watchModel ? modelSession(dir) : null
  const offers: { at: number; text: string }[] = [], sends: { text: string; call?: string }[] = []
  const inbox = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    if (new URL(req.url).pathname === '/lanes/offer') offers.push({ at: Date.now(), text: (await req.json()).notif.params.content })
    return Response.json({ offered: true })
  } })
  const env = { LANES_DIR: dir, LANES_INBOX_PORT: String(inbox.port), LANES_WAKE_DECIDE: 'adam', LANES_MODEL: 'sonnet', LANES_MAIN_CHAT: '0' }
  const saved = Object.entries(env).map(([k]) => [k, process.env[k]] as const)
  Object.assign(process.env, env)
  copyFileSync(join(import.meta.dir, 'lanes-router.fleet.json'), join(dir, 'router.json'))
  writeFileSync(join(dir, 'main-expected'), sid)
  const bin = join(dir, 'model')
  writeFileSync(bin, `#!/bin/sh
echo "$5 $6" >> sessions
while [ ! -f result ]; do sleep 0.005; done
cat result
`, { mode: 0o700 })
  const f = fakeItems('adam', undefined, live ? () => Date.now() : undefined)
  const deadlines: number[] = []
  let wall: MainWall | null = null
  let keeper: WallReader | undefined
  const usageWall = () => keeper ? keeper.state() : wall
  let L: typeof import('./lanes.ts'), claims: Claims, client: OnsenClient, mode: TakeMode
  let prompt = 0, pid = process.pid
  const hook = (event: string, fields = {}) => L.__mainEvent({ event, session_id: sid, pid, prompt_id: 'p' + prompt, ...fields })
  async function stop() {
    await L.stopLanes()
    mode.stop(); claims.stop(); client.stop()
  }
  cleanup.push(async () => {
    try { await stop() } finally {
      await f.stop(); await inbox.stop(true)
      for (const [k, v] of saved) if (v === undefined) delete process.env[k]; else process.env[k] = v
      rmSync(dir, { recursive: true, force: true })
    }
  })
  async function boot() {
    L = await import(new URL('./lanes.ts?wall-' + crypto.randomUUID(), import.meta.url).href)
    client = new OnsenClient({ dir, agent: 'adam', record: true, base: f.base, credential: () => 'test-member', log: () => {} })
    mode = new TakeMode('adam', client.request.bind(client), () => {}, () => {})
    claims = new Claims(join(dir, 'claims.json'), client, L.offerMissed, () => {}, f.now)
    client.watchItemReports(line => claims.replay(line), (...args) => claims.acknowledged(...args))
    if (take) {
      await mode.probe()
      L.useItemReceiver(new ItemReceiver(mode, claims, ms => deadlines.push(ms)))
    }
    L.__setClaudeBin(bin)
    L.__setMeshSend(async msg => { sends.push(msg); return { delivered: true, text: 'sent', msgId: 90000 + sends.length } })
    L.lanesInit({ role: 'tg', agent: 'adam', workspaceDir: dir, transcriptDir: dir, httpPort: 0, log: () => {},
      registryNames: () => ['eve'], mainStatus: () => ({ state: 'idle', detail: { walled: live && usageWall()?.walled } }), usageWall, authOk: () => false,
      observedModel: () => live?.control.observed() ?? null, restartSession: live?.restart,
      joeyChatId: () => '1', sendBot: async () => 100, streamOpen: () => true,
      notifySession: async (_, n) => { offers.push({ at: Date.now(), text: (n.params as { content: string }).content }); return true } })
    await L.lanesReady
    L.__noteMcpPid('main', process.pid)
    if (!L.__main().currentGen()) await hook('SessionStart', { source: 'startup' })
  }
  await boot()
  const call = (id: string, mesh = id, thread?: string) => {
    f.scheduleCalls.set(mesh, { id: mesh, run: '', result: null })
    return f.add(id, 'call', { from: 'eve', call_id: mesh, payload: { text: '請核對報表 ' + mesh, thread } })
  }
  const route = (r: InboxItem) => {
    const ref = itemRef(r), person = r.kind === 'message'
    const text = [ref.note, ref.half_done && '上一回合被打斷，接著做。', r.payload.text].filter(Boolean).join('\n')
    const meta: Record<string, string> = person ? { user: r.from, chat_id: '1', message_id: r.message_id! } : { user: r.from, btcc_msg_id: r.call_id! }
    const event: InEvent = { id: 'mesh-' + r.call_id, source: person ? 'telegram' : 'mesh', from: r.from, text, verified: true,
      item_kind: person ? 'joey_tg' : 'peer_call', thread: r.payload.thread, btcc_msg_id: r.call_id ?? undefined,
      call_id: r.call_id ?? undefined, line: 'call', ...(take && { onsen_items: [ref] }), meta,
      notif: { method: 'notifications/claude/channel', params: { content: text, meta } } }
    return L.routeEvent(event)
  }
  // Poll one real waiting page per simulated daemon tick. Lists omit the detail's event history.
  async function peek() {
    const decisions: Decision[] = []
    const peek = new ItemPeek(mode, L.itemIndex, async (r, change) => {
      if (change) L.updateWaitingItem(itemRef(r), change === 'edited' ? { content: r.payload.text, at: r.updated_at } : undefined)
      else decisions.push(await route(r))
    }, () => true, L.sweepQueue)
    try { await peek.poll() } finally { peek.stop() }
    return decisions
  }
  const item = (r: InboxItem) => L.__main().items(m => m.state !== 'done' && m.onsen_items?.[0]?.onsen_item_id === r.id)[0]
  async function bind(r: InboxItem) {
    await L.__main().pump()
    await until(() => item(r)?.state === 'offered')
    prompt++
    await hook('UserPromptSubmit', { dids: [item(r)!.id] })
    await client.syncNow(true)
    expect(r.claim?.session_id).toBe('main')
  }
  async function refuse(reason = "You've hit your Fable limit") {
    await hook('StopFailure', { error: 'rate_limit', reason })
    await client.syncNow(true)
  }
  async function finish(r: InboxItem) {
    await bind(r)
    expect(await L.resolveMainCall(r.from, r.call_id)).toMatchObject({ call: r.call_id })
    expect(claims.recordTurnResult(r.id, 'main', 'p' + prompt, { body: { text: answer } })).toBe(true)
    await L.mainSentTo(r.from, null, r.call_id, answer, '90001')
    L.mainReplied(null, 90002)
    await hook('Stop', { phase: 'final' })
    f.advance(4000); claims.statusRecord(sid, 'idle', () => 0, 3000)
    await client.syncNow(true)
    await L.__main().pump()
  }
  async function run(lane: string, action: 'handoff' | '429' | 'reply') {
    await until(() => !!L.__runTok(lane))
    const tok = L.__runTok(lane)!
    if (action === 'handoff') expect(await L.callLaneTool(tok, 'handoff_main', { urgency: 'now', text: '需要主線確認報表。' })).toContain('handed to the main')
    if (action === 'reply') {
      expect(await L.callLaneTool(tok, 'reply_agent', { to: 'eve', line: 'call', text: answer })).toContain('sent')
      await L.callLaneTool(tok, 'notify_joey', { outcome: 'normal', text: answer })
    }
    writeFileSync(join(dir, 'result.tmp'), JSON.stringify(action === '429'
      ? { type: 'result', is_error: true, terminal_reason: 'api_error', api_error_status: 429 }
      : { type: 'result', subtype: 'success', result: 'done' }) + '\n')
    renameSync(join(dir, 'result.tmp'), join(dir, 'result'))
    await until(() => !L.__runTok(lane))
    rmSync(join(dir, 'result'))
    await client.syncNow(true)
  }
  const outcomes = (r: InboxItem) => f.history.filter(h => h.item_id === r.id).map(h => h.body.outcome)
  const sessions = () => readFileSync(join(dir, 'sessions'), 'utf8').trim().split('\n')
  const mainModel = (model: string) => writeFileSync(join(dir, sid + '.jsonl'), JSON.stringify({ type: 'assistant', message: { model } }))
  const clear = (by = 'probe_after_reset') => { wall = { walled: false, clearedMs: Date.now() }; L.usageWallChanged({ ...wall, by }) }
  function staleKeeper(reset: number) {
    const now = new Date(start).toISOString()
    writeFileSync(join(dir, 'adam.json'), JSON.stringify({ tmux: 'adam', episode: 'fable', in_wall: true,
      updated_at: now, last_wall_at: now, resets_at: new Date(reset).toISOString() }))
    keeper = new WallReader({ tmux: 'adam' }, { dir, onChange: (prev, next) => {
      if (prev?.walled && !next) L.usageWallChanged(null)
    } })
  }
  const changeAccount = async () => {
    L.markDeliberateRestart()
    L.__noteMcpPid('replacement', ++pid)
    expect(await hook('SessionStart', { source: 'startup' })).toMatchObject({ accepted: true })
    clear('probe_after_switch')
  }
  return { f, live, staleKeeper, usageWall, mainModel, get L() { return L }, offers, sends, call, run, item, peek, route, sessions, outcomes, deadlines, bind, refuse, finish,
    hook, clear, changeAccount, limit: () => { wall = { walled: true, lastWallMs: Date.now(), clearedMs: null } }, restart: async () => { await stop(); await boot() } }
}

test('95770: replay the Fable refusals through the final 65 s tick, then deliver the original handoff once', async () => {
  const d = await setup()
  d.mainModel('fable')
  const row = d.call('95770', '62191')
  const decisions: string[] = []
  async function receive() {
    const [decision] = await d.peek()
    if (decision) decisions.push(decision.target)
    if (decision?.target === 'lane') {
      await d.run(decision.lane!, 'handoff')
      expect(row.reason).toBe('reassigned')
      expect((await d.peek())[0]?.target).toBe('main')
    }
    if (row.reason === 'usage_limit') expect(d.item(row)).toMatchObject({ event: 'item-95770-v1', state: 'queued' })
  }
  await receive()
  await d.bind(row)
  const original = d.L.__events().get('item-95770-v1')!.obligations.find((o: any) => o.kind === 'main')
  const time = (t: string) => setSystemTime(Date.parse('2026-12-24T' + t + 'Z'))
  setSystemTime(Date.parse('2026-12-23T23:18:18Z'))
  d.limit()
  time('00:45:22')
  await d.refuse()
  expect(row.version).toBe(7)
  time('00:45:25')
  await receive()
  // The last tick extends the ten supplied timestamps by 65 s to reproduce the eleventh run.
  // The old router trades the refusal for a fresh reassignment, which can probe again.
  for (const stamp of ['00:54:04', '00:55:08', '00:56:12', '00:57:17', '00:58:22', '00:59:27', '01:00:33', '01:01:37', '01:02:42']) {
    time(stamp); const now = Date.now()
    setSystemTime(now - 2000)
    await d.L.__main().pump()
    if (row.reason !== 'usage_limit') { await d.bind(row); await d.refuse() }
    setSystemTime(now)
    await receive()
  }
  const before = d.offers.length
  const refused = d.outcomes(row).filter(o => o === 'usage_limit').length
  d.clear()
  await d.finish(row)
  const replies = d.f.calls.filter(c => c.path === '/v1/calls/62191/state')
  console.log('95770', { starts: d.sessions().length, refused, delivered: d.offers.length - before, replies: replies.length })
  expect(d.sessions()).toHaveLength(1)
  expect(decisions).toEqual(['lane', 'main'])
  expect(d.offers.slice(before)).toHaveLength(1)
  expect(d.offers.at(-1)?.text).toContain('需要主線確認報表。')
  expect(d.outcomes(row)).toEqual(['in_session', 'reassigned', 'in_session', 'usage_limit', 'in_session', 'completed'])
  expect(replies).toHaveLength(1)
  expect(d.L.__events().get('item-95770-v1')!.obligations).toContainEqual(expect.objectContaining({ id: original.id, state: 'met', due_at: original.due_at }))
}, 20_000)

test('79660: one lane and one minute between 429s even when the list loses the session, then one reply', async () => {
  const t = Date.parse('2026-12-20T08:24:00Z')
  const d = await setup(t)
  d.mainModel('sonnet')
  await d.hook('UserPromptSubmit', { dids: [] })
  await d.refuse("You've hit your account limit")
  const row = d.call('79660')
  const starts: number[] = []
  let lane = ''
  for (let i = 0; i < 65; i++) {
    setSystemTime(t + 5000 * i)
    if (row.reason === 'usage_limit') row.session_id = null
    const before = d.deadlines.length
    const [decision] = await d.peek()
    if (decision) lane = decision.lane!
    if (d.deadlines.length === before) {
      starts.push(Date.now())
      await d.run(lane, '429')
      expect(row.reason).toBe('usage_limit')
    }
  }
  const sessions = d.sessions()
  setSystemTime(t + 325_000)
  row.session_id = null
  const [next] = await d.peek()
  d.clear()
  await d.run(next?.lane ?? lane, 'reply')
  console.log('79660', { starts: starts.length, sessions: new Set(sessions.map(s => s.split(' ')[1])).size,
    afterClear: d.sessions().length - sessions.length, replies: d.sends.filter(m => m.text === answer).length })
  expect(sessions).toHaveLength(6)
  expect(sessions[0]).toMatch(/^--session-id [0-9a-f-]{36}$/)
  expect(starts.slice(1).every((at, i) => at - starts[i]! >= 60_000)).toBe(true)
  expect(d.sessions().slice(1)).toEqual(Array(6).fill(sessions[0]!.replace('--session-id', '--resume')))
  expect(d.outcomes(row).filter(o => o === 'completed')).toHaveLength(1)
  expect(d.sends.filter(m => m.text === answer)).toHaveLength(1)
  expect(d.L.__journal().rows('event', undefined, { reference: 'event-item:' + row.id }).map(e => e.state)).toEqual(['closed'])
}, 20_000)

async function refusedHandoff(d: Awaited<ReturnType<typeof setup>>, thread?: string) {
  const row = d.call('95770', '62191', thread)
  const [first] = await d.peek()
  await d.run(first!.lane!, 'handoff')
  await d.peek()
  await d.bind(row)
  await d.refuse()
  expect(row).toMatchObject({ reason: 'usage_limit', state: 'waiting' })
  return { row, lane: first!.lane!, thread: first!.thread! }
}

const refusedAt = start + 1000, switchedAt = refusedAt + 10_000
const origins = ['handoff', 'owner'] as const
const limitText = "You've hit your Fable limit · resets 7:20am (Asia/Taipei)"
const resetAt = Date.parse('2026-12-24T07:20:00+08:00')

async function waitingOnFable(origin: typeof origins[number], keeper: 'up' | 'stale' | 'absent' = 'up') {
  const d = await setup(start, true, true)
  const live = d.live!
  await live.control.poll()
  expect(live.control.observed()?.id).toBe('claude-fable-5-2')
  const thread = 'eve#t-95693', last = new Date().toISOString()
  if (origin === 'owner') d.L.__lanesState().threads[thread] = { id: thread, peer: 'eve', lane: 'main', hops: 1, tokens: 0, created: last, last }
  const row = origin === 'owner' ? d.call('95693', '62178', thread) : d.call('95770', '62191')
  async function receive() {
    let [decision] = await d.peek()
    if (origin === 'owner') expect(decision?.rule).toBe('wake:owner')
    // a789e477 sends the same waiting item through another lane and a new reassignment.
    if (decision?.target === 'lane') {
      await d.run(decision.lane!, 'handoff')
      decision = (await d.peek())[0]
    }
    expect(decision?.target).toBe('main')
  }
  await receive()
  await d.bind(row)
  setSystemTime(refusedAt)
  if (keeper === 'stale') d.staleKeeper(resetAt)
  if (keeper === 'up') d.limit()
  await d.refuse(keeper === 'up' ? undefined : limitText)
  expect(row.reason).toBe('usage_limit')
  setSystemTime(start + 5000)
  await receive()
  const tick = async (at: number) => {
    setSystemTime(at)
    await d.L.__main().tick()
  }
  await tick(start + 10_000)
  expect(d.item(row)?.state).toBe('queued')
  return { d, live, row, tick, receive }
}

for (const origin of origins) for (const via of ['TUI', 'Telegram']) test('same session: ' + origin + ' after /model via ' + via, async () => {
  const { d, live, row, tick } = await waitingOnFable(origin)
  setSystemTime(switchedAt)
  if (via === 'TUI') live.tui('Opus 5.5')
  else expect(await live.control.request('opus')).toBe('✅ 主對話已切換為 claude-opus-5-5')
  await live.control.poll()
  expect(live.control.observed()).toMatchObject({ id: 'claude-opus-5-5', source: 'command', at: switchedAt })
  // No SessionStart, keeper clear, new input, or assistant reply. Just the normal 5 s main tick.
  for (let t = start + 15_000; t < switchedAt + 57 * 60_000 + 5000 && d.offers.length === 1; t += 5000) await tick(t)
  const delay = d.offers[1] ? d.offers[1].at - switchedAt : null
  console.log('same session', origin, via, delay === null ? 'no offer in 57 min' : delay + ' ms')
  expect(d.usageWall()?.walled).toBe(true)
  expect(d.L.mainGenRow()).toMatchObject({ pid: process.pid, session_id: sid })
  expect(live.restarts).toBe(0)
  expect(delay).toBe(4000)
  await d.finish(row)
  expect(d.offers).toHaveLength(2)
  expect(d.outcomes(row).filter(o => o === 'completed')).toHaveLength(1)
  expect(d.f.calls.filter(c => c.path === '/v1/calls/' + row.call_id + '/state')).toHaveLength(1)
  if (origin === 'handoff') expect(d.sessions()).toHaveLength(1)
})

test('same session: a saved preference or the same model does not retry, a refused switch waits again', async () => {
  const { d, live, row, tick, receive } = await waitingOnFable('handoff')
  setSystemTime(switchedAt)
  expect(live.history.remember('opus')).toBeNull()
  await tick(start + 65_000)
  for (const label of ['Fable 5.2', 'fable', 'Fable 5.2 (1M context)', 'default']) {
    live.tui(label)
    await tick(Date.now() + 5000)
  }
  expect(d.offers).toHaveLength(1)
  live.tui('Opus 5.5')
  await tick(start + 135_000)
  expect(d.offers).toHaveLength(2)
  await d.bind(row)
  await d.refuse("You've hit your Opus limit")
  expect(row.reason).toBe('usage_limit')
  await receive()
  for (let t = 140_000; t <= 330_000; t += 5000) await tick(start + t)
  expect(live.restarts).toBe(0)
  expect(d.offers).toHaveLength(2)
  expect(d.item(row)?.state).toBe('queued')
  live.tui('Sonnet 5.5')
  await tick(start + 335_000)
  expect(d.offers).toHaveLength(3)
  await d.finish(row)
  expect(d.sessions()).toHaveLength(1)
})

test('same session: a switch drains both refused calls while the keeper still reports Fable', async () => {
  const { d, live, row, tick } = await waitingOnFable('handoff')
  const thread = 'eve#t-95693', last = new Date().toISOString()
  d.L.__lanesState().threads[thread] = { id: thread, peer: 'eve', lane: 'main', hops: 1, tokens: 0, created: last, last }
  const next = d.call('95693', '62178', thread)
  expect((await d.peek())[0]).toMatchObject({ rule: 'wake:owner', target: 'main' })
  await tick(start + 65_000)
  await d.bind(next)
  await d.refuse()
  await d.peek()
  expect([row.reason, next.reason]).toEqual(['usage_limit', 'usage_limit'])
  setSystemTime(start + 66_000)
  live.tui('Opus 5.5')
  await tick(start + 70_000)
  await tick(start + 75_000)
  expect(d.offers).toHaveLength(3)
  expect(d.item(row)?.state).toBe('offered')
  await d.finish(row)
  await tick(start + 80_000)
  await until(() => d.item(next)?.state === 'offered')
  await d.finish(next)
  for (const r of [row, next]) expect(d.outcomes(r).filter(o => o === 'completed')).toHaveLength(1)
  expect(d.usageWall()?.walled).toBe(true)
  expect(d.offers).toHaveLength(4)
  expect(d.sessions()).toHaveLength(1)
})

test('same session: a switch never replays Joey’s refused message or delays a new one', async () => {
  const d = await setup(start, true, true)
  const first = d.f.add('first'), live = d.live!
  await d.peek()
  await d.bind(first)
  setSystemTime(refusedAt)
  d.limit()
  await d.refuse()
  await d.peek()
  setSystemTime(switchedAt)
  live.tui('Opus 5.5')
  await live.control.poll()
  await d.L.__main().tick()
  expect(d.offers).toHaveLength(1)
  const second = d.f.add('second')
  await d.peek()
  await d.bind(second)
  expect(d.offers.map(o => o.at)).toEqual([start, switchedAt])
  expect(first.claim).toBeNull()
})

test('same session: a fresh Joey message still goes first when a switched model can take an older handoff', async () => {
  const { d, live, row } = await waitingOnFable('handoff')
  setSystemTime(switchedAt)
  live.tui('Opus 5.5')
  await live.control.poll()
  const joey = d.f.add('immediate')
  await d.peek()
  await until(() => d.offers.length === 2)
  expect(d.offers[1]).toMatchObject({ at: switchedAt, text: expect.stringContaining(joey.id) })
  expect(row.claim).toBeNull()
})

for (const origin of origins) for (const keeper of ['stale', 'absent'] as const) test(keeper + ' keeper: ' + origin + ' after Fable reset', async () => {
  const { d, live, row, tick, receive } = await waitingOnFable(origin, keeper)
  if (keeper === 'stale') expect(d.usageWall()?.resets_at).toBe(new Date(resetAt).toISOString())
  let offered: number | undefined
  for (let t = start + 15_000; t <= resetAt + 57 * 60_000; t += 5000) {
    await tick(t)
    if (d.item(row)?.state !== 'offered') continue
    if (t >= resetAt) { offered = d.offers.at(-1)!.at; break }
    await d.bind(row)
    await d.refuse(limitText)
    await receive()
  }
  console.log(keeper + ' keeper', origin, offered ? (offered - resetAt) + ' ms' : 'no offer in 57 min', 'offers', d.offers.length)
  expect(d.usageWall()).toBeNull()
  if (keeper === 'stale') {
    expect(offered).toBe(resetAt)
    await d.bind(row)
    await d.refuse()
    await receive()
    for (let t = 5000; t <= 180_000; t += 5000) await tick(resetAt + t)
    expect(d.offers).toHaveLength(2)
  }
  // Without a recorded timestamp, a confirmed switch can still release the item.
  expect(d.offers.filter(o => o.at < resetAt)).toHaveLength(1)
  if (d.item(row)?.state === 'queued') {
    live.tui('Opus 5.5')
    await tick(Date.now() + 5000)
  }
  expect(live.restarts).toBe(0)
  expect(d.offers).toHaveLength(keeper === 'stale' ? 3 : 2)
  await d.finish(row)
})

for (const recovery of ['account', 'model', 'successful turn']) test('refused handoff survives daemon restart and ' + recovery, async () => {
  const d = await setup()
  d.mainModel('fable')
  const { row } = await refusedHandoff(d)
  setSystemTime(start + 1000)
  await d.restart()
  expect((await d.peek())[0]?.target).toBe('main')
  expect(d.item(row)).toMatchObject({ state: 'queued', event: 'item-95770-v1' })
  setSystemTime(start + 2000)
  if (recovery === 'account') await d.changeAccount()
  if (recovery === 'model') {
    d.mainModel('sonnet')
    await d.hook('SessionStart', { source: 'resume' })
  }
  if (recovery === 'successful turn') {
    await d.hook('UserPromptSubmit', { prompt_id: 'typed', dids: [] })
    await d.hook('Stop', { prompt_id: 'typed', phase: 'final' })
  }
  await until(() => d.item(row)?.state === 'offered')
  await d.finish(row)
  expect(d.offers.map(o => o.at - start)).toEqual([0, 2000])
  expect(d.sessions()).toHaveLength(1)
  expect(d.outcomes(row).filter(o => o === 'completed')).toHaveLength(1)
})

test('a second refusal on a keeper probe retains the handoff and the minute for new calls', async () => {
  const d = await setup()
  const { row } = await refusedHandoff(d)
  expect((await d.peek())[0]?.target).toBe('main')
  setSystemTime(start + 65_000)
  d.clear()
  await d.bind(row)
  await d.refuse()
  expect(row.reason).toBe('usage_limit_probe')
  expect((await d.peek())[0]?.target).toBe('main')
  const thread = 'eve#t-95693', last = new Date().toISOString()
  d.L.__lanesState().threads[thread] = { id: thread, peer: 'eve', lane: 'main', hops: 1, tokens: 0, created: last, last }
  const next = d.call('95693', '62178', thread)
  expect((await d.peek())[0]).toMatchObject({ rule: 'wake:owner', target: 'main' })
  setSystemTime(start + 124_999)
  await d.L.__main().pump()
  expect(d.offers).toHaveLength(2)
  setSystemTime(start + 125_000)
  await d.bind(next)
  await d.refuse()
  expect(d.item(row)?.state).toBe('queued')
  expect(d.sessions()).toHaveLength(1)
  expect(d.offers.map(o => o.at - start)).toEqual([0, 65_000, 125_000])
  await d.peek()
  setSystemTime(start + 126_000)
  d.clear()
  await d.finish(row)
  await d.finish(next)
  for (const r of [row, next]) {
    expect(d.outcomes(r).filter(o => o === 'completed')).toHaveLength(1)
    expect(d.f.calls.filter(c => c.path === '/v1/calls/' + r.call_id + '/state')).toHaveLength(1)
  }
  expect(d.offers.map(o => o.at - start)).toEqual([0, 65_000, 125_000, 126_000, 126_000])
})

for (const listed of [false, true]) test('429 across daemon restart, lane ID in waiting list = ' + listed, async () => {
  const d = await setup()
  const row = d.call('79660')
  const [first] = await d.peek()
  await d.run(first!.lane!, '429')
  if (!listed) row.session_id = null
  setSystemTime(start + 5000)
  await d.restart()
  expect((await d.peek())[0]?.lane).toBe(first!.lane)
  expect(d.deadlines).toContain(start + 60_000)
  expect(d.L.itemIndex().get(row.id)).toBe(row.version)
  setSystemTime(start + 60_000)
  d.L.sweepQueue()
  await d.run(first!.lane!, 'reply')
  expect(d.sessions()[1]).toBe(d.sessions()[0]!.replace('--session-id', '--resume'))
  expect(row.state).toBe('completed')
})

test('both queues survive a restart after redispatch and drain once on the same keeper clear', async () => {
  const d = await setup()
  d.mainModel('sonnet')
  const { row } = await refusedHandoff(d)
  const peer = d.call('79660')
  const routes = await d.peek()
  expect(routes.map(r => r.target)).toEqual(['main', 'lane'])
  const lane = routes[1]!.lane!
  await d.run(lane, '429')
  peer.session_id = null
  setSystemTime(start + 5000)
  expect((await d.peek())[0]?.lane).toBe(lane)
  await d.restart()
  setSystemTime(start + 10_000)
  await d.peek()
  expect(d.item(row)?.event).toBe('item-95770-v1')
  expect(d.L.laneBusy(lane)).toBe(true)
  d.clear()
  await d.run(lane, 'reply')
  await d.finish(row)
  expect(d.offers.map(o => o.at - start)).toEqual([0, 10_000])
  expect(d.sessions()).toHaveLength(3)
  expect(d.sessions()[2]).toBe(d.sessions()[1]!.replace('--session-id', '--resume'))
  for (const r of [row, peer]) expect(d.outcomes(r).filter(o => o === 'completed')).toHaveLength(1)
})

test('Joey’s two messages are offered immediately while a call waits at a fresh wall', async () => {
  const d = await setup()
  const thread = 'eve#t-95693', last = new Date().toISOString()
  d.L.__lanesState().threads[thread] = { id: thread, peer: 'eve', lane: 'main', hops: 1, tokens: 0, created: last, last }
  d.limit()
  const peer = d.call('95693', '62178', thread)
  for (const offset of [1000, 13_000]) {
    setSystemTime(start + offset)
    const joey = d.f.add('joey-' + offset)
    await d.peek()
    await d.bind(joey)
    expect(d.offers.at(-1)?.text).toContain(joey.id)
    await d.refuse()
    expect(peer.claim).toBeNull()
  }
  console.log('Joey offers', d.offers.map(o => new Date(o.at).toISOString()))
  expect(d.offers.map(o => o.at - start)).toEqual([1000, 13_000])
  setSystemTime(start + 72_999)
  await d.L.__main().pump()
  expect(peer.claim).toBeNull()
  setSystemTime(start + 73_000)
  await d.bind(peer)
  expect(d.offers).toHaveLength(3)
})

test('fresh program items can try the same refused main only once per minute', async () => {
  const d = await setup()
  d.limit()
  for (const minute of [1, 2]) {
    const row = d.f.add('program-' + minute, 'self', { from: 'adam', session_id: 'main' })
    d.L.routeOwnItem(row, itemRef(row), row.payload.text)
    setSystemTime(start + minute * 60_000 - 1)
    await d.L.__main().pump()
    expect(d.offers).toHaveLength(minute - 1)
    setSystemTime(start + minute * 60_000)
    await d.bind(row)
    await d.refuse()
  }
  expect(d.offers.map(o => o.at - start)).toEqual([60_000, 120_000])
})

test('another item on the same peer thread follows its owner independently of a refused handoff', async () => {
  const d = await setup()
  const { thread, lane } = await refusedHandoff(d, 'eve#t-abcde')
  const next = d.call('95771', '62192', thread)
  expect(await d.route(next)).toMatchObject({ target: 'lane', lane, rule: 'wake:owner' })
  await d.run(lane, 'reply')
  expect(next.state).toBe('completed')
})

test('a new edit of a handed item is routed with the edited text', async () => {
  const d = await setup()
  const { row, lane } = await refusedHandoff(d)
  row.payload.text = '更正，請改查報表 B。'
  d.f.change(row, 'edited')
  const [decision] = await d.peek()
  expect(decision).toMatchObject({ target: 'lane', rule: 'wake:peer-call' })
  expect(decision!.lane).not.toBe(lane)
  expect(d.L.__events().get('item-95770-v8')?.text).toBe(row.payload.text)
  await d.run(decision!.lane!, 'reply')
  // The pre-existing main Call binding still owns settlement when an edit keeps the same call ID.
  console.log('edited handoff', { state: row.state, reports: d.outcomes(row), replies: d.sends.filter(m => m.text === answer).length })
  expect(d.sends.filter(m => m.text === answer)).toHaveLength(1)
})

test('the resume prefix on a partial turn is not an edit to a handed item', async () => {
  const d = await setup()
  const { row } = await refusedHandoff(d)
  row.half_done = true
  expect((await d.peek())[0]?.target).toBe('main')
  d.clear()
  await d.finish(row)
  expect(d.offers.at(-1)?.text).toContain('上一回合被打斷，接著做。')
  expect(d.sessions()).toHaveLength(1)
})

test('a change after the event preview is still an edit when the session is missing', async () => {
  const d = await setup()
  const row = d.call('79660')
  row.payload.text = '請核對報表'.repeat(80) + ' A'
  const [first] = await d.peek()
  await d.run(first!.lane!, '429')
  row.session_id = null
  row.payload.text = row.payload.text.slice(0, -1) + 'B'
  d.f.change(row, 'edited')
  const [next] = await d.peek()
  expect(next?.rule).toBe('wake:peer-call')
  expect(next?.lane).not.toBe(first!.lane)
  await d.run(next!.lane!, 'reply')
  expect(row.state).toBe('completed')
})

for (const state of ['closed', 'stopped']) test('a ' + state + ' peer thread retains its normal routing after 429', async () => {
  const d = await setup()
  const thread = 'eve#t-abcde', row = d.call('79660', '62192', thread)
  const [first] = await d.peek()
  await d.run(first!.lane!, '429')
  const s = d.L.__lanesState()
  if (state === 'closed') s.lanes[first!.lane!]!.status = 'closed'
  else s.threads[thread]!.stopped = 'hop limit'
  expect((await d.peek())[0]).toMatchObject({ target: 'main', thread, rule: expect.stringContaining('closed-thread') })
  expect(row.version).toBeGreaterThan(1)
  expect(d.sessions()).toHaveLength(1)
})

test('push mode keeps its original queued run and shared wall', async () => {
  const d = await setup(start, false)
  const row = d.call('79660')
  const first = await d.route(row)
  await d.run(first.lane!, '429')
  expect(d.L.wallActive()).toBe(true)
  expect(d.L.laneBusy(first.lane!)).toBe(true)
  expect(d.L.itemIndex().size).toBe(0)
  expect(d.f.history).toHaveLength(0)
})

test('a retry on an explicit thread consumes no new hop, including after a refused keeper probe', async () => {
  const d = await setup()
  const thread = 'eve#t-aaaa', row = d.call('79661', '79661', thread)
  const [first] = await d.peek()
  const hops = () => d.L.__lanesState().threads[thread]!.hops
  const before = hops()
  await d.run(first!.lane!, '429')
  d.mainModel('sonnet')
  setSystemTime(start + 5000)
  await d.peek()
  d.clear()
  await d.run(first!.lane!, '429')
  expect(row.reason).toBe('usage_limit_probe')
  setSystemTime(start + 10_000)
  row.session_id = null
  expect((await d.peek())[0]?.lane).toBe(first!.lane)
  expect(hops()).toBe(before)
  expect(d.deadlines).toContain(start + 65_000)
})
