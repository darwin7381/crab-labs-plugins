import { afterEach, expect, test } from 'bun:test'
import { copyFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { SinceTracker } from './onsen-visible.ts'
import { pinLine } from './telegram-bridge/agent.ts'
import { memberLine, memberView } from './watch-view.ts'
import { validAgentRow } from './onsen-agent-rows.ts'

const L = await import('./lanes.ts?s10') as typeof import('./lanes.ts')
const clock = Date.now
const env = { LANES_DIR: process.env.LANES_DIR, LANES_COUNTDOWN: process.env.LANES_COUNTDOWN }
const minute = 60_000
let now: number
afterEach(() => {
  Date.now = clock
  for (const [key, value] of Object.entries(env)) if (value == null) delete process.env[key]; else process.env[key] = value
})

async function setup(agent = 'nestor') {
  const dir = mkdtempSync(join(tmpdir(), 's10-'))
  process.env.LANES_DIR = dir
  delete process.env.LANES_COUNTDOWN
  now = Date.parse('2026-12-15T15:56:00Z')
  Date.now = () => now
  const sid = randomUUID(), offers: any[] = [], notices: string[] = []
  copyFileSync(process.env.LANES_TEST_ROUTER!, join(dir, 'router.json'))
  writeFileSync(join(dir, 'main-expected'), sid)
  const boot = () => {
    L.lanesInit({ role: 'tg', agent, workspaceDir: dir, transcriptDir: dir, httpPort: 0,
      log: () => {}, authOk: () => false, registryNames: () => ['trader'], joeyChatId: () => '1',
      sendBot: async (_chat: string, text: string) => notices.push(text),
      streamOpen: () => true, notifySession: async (_sid: string, n: any) => { offers.push(n.params); return true },
    } as any)
    L.__noteMcpPid('main', process.pid)
  }
  boot()
  let turn = 0
  const hook = (event: string, data: object = {}) => L.__mainEvent({ event, session_id: sid, pid: process.pid, prompt_id: 'p' + turn, ...data })
  expect((await hook('SessionStart', { source: 'startup' })).accepted).toBe(true)
  const start = (offer?: any) => { turn++; return hook('UserPromptSubmit', { dids: offer?.meta.did.split(',') ?? [] }) }
  const stop = async () => {
    expect((await hook('Stop')).block).toBeUndefined()
    await hook('Stop', { phase: 'final' })
    expect(L.__main().mainPhase()).toBe('idle')
  }
  const call = (args: object) => L.callMainTool('countdown', args, 'main')
  const hand = async (id: string, kind = 'feed', original = id, urgency = 'can_wait') => {
    const lane = 'nestor.reflex.1'
    L.__lanesState().lanes[lane] = { id: lane, kind: 'reflex', n: 1, session_id: 's', thread: 'nestor#bench',
      status: 'running', transcript: join(dir, 'lane.jsonl'), runs: 1 } as any
    L.__events().open(id, { class: 'peer', owner: lane, lane, from: 'trader', text: original, obligations: [] })
    L.__putQueue({ lane, state: 'leased', attempts: 1, ev: { id, source: 'mesh', from: 'trader', text: original,
      item_kind: kind, ...(kind === 'guest' && { from_kind: 'guest' }), meta: {},
      notif: { method: 'notifications/claude/channel', params: { content: original, meta: {} } } } } as any)
    const tok = { lane, runId: 'run-' + id, evId: id, cls: 'peer', trigger: kind, closers: [] } as any
    expect(await L.callLaneTool(tok, 'handoff_main', { text: id, urgency, key: id })).toContain('handed to the main')
    await L.__main().pump()
  }
  await start()
  return { boot, start, stop, hook, call, hand, offers, notices }
}

test('WO-S10 main ends its turn, Joey gets through, restart keeps one merged wake and every report', async () => {
  const { boot, start, stop, hook, call, hand, offers, notices } = await setup()
  expect(L.mainToolDefs().some(t => t.name === 'countdown')).toBe(true)
  expect(L.isMainTool('countdown')).toBe(true)
  expect(await call({ until: '00:04', waiting_for: 'KOT' })).toContain('結束')
  await hand('held-one', 'feed', 'held-one', 'now')
  expect((await hook('PostToolUse', { tool_name: 'countdown' })).additionalContext).toBeFalsy()
  await stop()
  now += 4 * minute
  await hand('held-two')
  const meta = { chat_id: '1', message_id: '12580', user: 'joey' }
  await L.routeEvent({ id: 'tg-1-12580', source: 'telegram', from: 'joey', verified: true, text: '進度呢', meta,
    notif: { method: 'notifications/claude/channel', params: { content: '進度呢', meta } } } as any)
  await L.__main().pump()
  expect(offers).toHaveLength(1)
  expect(offers[0].content).toContain('進度呢')
  expect(offers[0].content).not.toMatch(/held-|倒數到了/)
  await start(offers[0])
  L.mainReplied(null, 12581)
  await stop()
  boot()
  now += 4 * minute - 1
  await L.__main().tick()
  expect(offers).toHaveLength(1)
  now++
  await L.__main().tick()
  expect(offers).toHaveLength(2)
  const wake = offers[1]
  expect(wake.content).toStartWith('倒數到了：在等 KOT')
  for (const id of ['held-one', 'held-two']) expect(wake.content).toContain(id)
  await start(wake)
  const check = await hook('Stop')
  for (const id of ['held-one', 'held-two']) {
    expect(check.block).toContain('#' + id)
    expect(L.__events().mainObs(id).some(o => o.kind === 'joey')).toBe(true)
  }
  L.mainReplied(null, 12582)
  await stop()
  await L.__main().tick()
  expect(offers).toHaveLength(2)
  expect(notices).toEqual([])
})

test('WO-S10 people, express originals, alerts and halts bypass the wait. Early end drains the rest at the hook', async () => {
  const { hook, call, hand, stop, offers } = await setup()
  expect(await call({ minutes: 120, waiting_for: '驗收' })).toContain('倒數中')
  await hand('ordinary')
  // A guest can arrive over the mesh too, with the sender kind on the event.
  L.toMainDirect({ id: 'guest-direct', source: 'mesh', from: 'reader', from_kind: 'guest', text: 'guest-direct', meta: {},
    notif: { method: 'notifications/claude/channel', params: { content: 'guest-direct', meta: {} } } } as any)
  expect((await hook('PostToolUse', { tool_name: 'Read' })).additionalContext).toContain('guest-direct')
  L.mainReplied(null, 9)
  for (const kind of ['guest', 'alert', 'halt', 'peer_mail']) {
    await hand('urgent-' + kind, kind, kind === 'peer_mail' ? '【特急】' : kind)
    const result = (await hook('PostToolUse', { tool_name: 'reply' })).additionalContext
    expect(result).toContain('urgent-' + kind)
    expect(result).not.toMatch(/ordinary|倒數到了/)
    L.mainReplied(null, 1)
  }
  now += 16 * minute
  L.dueTick(now)
  expect(await call({ minutes: 0 })).toContain('提前結束')
  expect((await hook('PostToolUse', { tool_name: 'countdown' })).additionalContext).toContain('ordinary')
  L.mainReplied(null, 2)
  await stop()
  now += 120 * minute
  await L.__main().tick()
  expect(offers).toHaveLength(0)
})

test('WO-S10 validation, midnight, pin and detailed watch, empty wake', async () => {
  const { call, stop, offers } = await setup()
  for (const args of [{ minutes: -1 }, { minutes: 121 }, { minutes: 1.2 }, { until: '24:00' }, { until: '01:57' },
    { until: '00:10', minutes: 1 }, {}, { minutes: 2, waiting_for: ' ' }])
    expect(await call({ waiting_for: 'KOT', ...args })).toContain('refused')
  expect(await L.callMainTool('countdown', { minutes: 1, waiting_for: 'other' }, 'other')).toContain('refused')
  const line = '倒數中・到 00:04・在等：KOT'
  expect(await call({ minutes: 8, waiting_for: 'KOT' })).toContain(line)
  expect(await call({ minutes: 120, waiting_for: 'replace' })).toContain('refused')
  await stop()
  const job = L.mainCountdownJob(now)
  expect(validAgentRow(job)).toBe(true)
  expect(L.mainQueueCounts()?.pending).toBe(0)
  const observation = { presence: 'online', sessions: [{ id: 'main', kind: 'main', activity: 'idle', blockers: [] }],
    background: { agents: 0, agent_details: [job] } }
  const raw = { agent: 'nestor', observation }
  expect(pinLine(observation, new SinceTracker({}), now)).toContain(line)
  const busy = { ...observation, background: { agents: 1, agent_details: [job, { description: 'subtask' }] } }
  const pin = pinLine(busy, new SinceTracker({}), now)
  expect(pin.split(line)).toHaveLength(2)
  expect(pin).toContain('subtask')
  expect(memberLine(memberView(raw, now, false), now)).toContain(line)
  expect(memberLine(memberView(raw, now, false, true), now)).not.toContain('KOT')
  now += 8 * minute
  expect(pinLine(observation, new SinceTracker({}), now)).not.toContain(line)
  await L.__main().tick()
  expect(offers).toHaveLength(1)
  expect(offers[0].content).toContain('倒數到了：在等 KOT')
})

test('WO-S10 other members do not get the tool or a callable back door', async () => {
  const { call } = await setup('adam')
  expect(L.isMainTool('countdown')).toBe(false)
  expect(L.mainToolDefs().some(t => t.name === 'countdown')).toBe(false)
  expect(await call({ minutes: 8, waiting_for: 'KOT' })).toContain('refused')
  process.env.LANES_COUNTDOWN = 'nestor,adam'
  expect(L.isMainTool('countdown')).toBe(true)
  process.env.LANES_COUNTDOWN = ''
  expect(L.isMainTool('countdown')).toBe(false)
})

test('WO-S10 take mode claims a guest immediately and both held handbacks only with the wake', async () => {
  const { call, start, stop, offers } = await setup()
  const takes: string[][] = [], bound: string[] = []
  const ids = (refs: any[]) => refs.map(r => r.onsen_item_id)
  L.useItemReceiver({
    mode: { active: true, canReceive: true }, claims: {
      handbackInTurn: () => false, owns: () => true, checkMainCall: () => 'open', inSession: () => false,
      callsInTurn: () => [], contextPrefix: () => '', blocked: () => false, finalStop() {},
    },
    receive: async (refs: any[]) => { takes.push(ids(refs)); return { given: new Set(ids(refs)) } },
    bind: (refs: any[]) => bound.push(...ids(refs)), report() {},
  } as any)
  try {
    await call({ minutes: 15, waiting_for: 'KOT' })
    await stop()
    const send = (id: string, guest = false) => {
      const from = guest ? 'guest' : 'trader'
      const meta = { user: from, from_kind: guest ? 'guest' : 'agent' }
      L.toMainDirect({ id, from, text: id, meta, verified: true, source: guest ? 'telegram' : 'mesh',
        onsen_items: [{ kind: guest ? 'message' : 'mail', onsen_item_id: id, onsen_version: 1,
          from, from_kind: meta.from_kind, main: !guest }],
        notif: { method: 'notifications/claude/channel', params: { content: id, meta } } } as any)
    }
    send('wait-one')
    send('wait-two')
    await L.__main().tick()
    expect(takes).toEqual([])
    send('guest-question', true)
    await Bun.sleep(0)
    expect(takes).toEqual([['guest-question']])
    expect(offers[0].content).not.toContain('wait-')
    await start(offers[0])
    L.mainReplied(null, 1)
    await stop()
    now += 15 * minute
    await L.__main().tick()
    expect(takes).toEqual([['guest-question'], ['wait-one', 'wait-two']])
    expect(offers).toHaveLength(2)
    expect(offers[1].content).toContain('倒數到了：在等 KOT')
    await start(offers[1])
    expect(bound).toEqual(['guest-question', 'wait-one', 'wait-two'])
  } finally { L.useItemReceiver(undefined) }
})

test('WO-S10 the scheduled callback itself wakes an idle main without another incoming message or tick', async () => {
  const { call, stop, offers } = await setup()
  now += minute - 50
  expect(await call({ until: '23:57', waiting_for: 'timer' })).toContain('倒數中')
  await stop()
  expect(offers).toHaveLength(0)
  now += 50
  await Bun.sleep(100)
  expect(offers).toHaveLength(1)
  expect(offers[0].content).toContain('倒數到了：在等 timer')
})
