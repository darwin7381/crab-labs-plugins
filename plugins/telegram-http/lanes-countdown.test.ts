import { mainHookFields } from './test-fixtures/main-tool.ts'
import { afterEach, expect, test } from 'bun:test'
import { appendFileSync, copyFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { COUNTDOWN_TOOL, parseCountdown } from './lanes-countdown.ts'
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

async function setup(agent = 'nestor', openWorkStop?: object) {
  const dir = mkdtempSync(join(tmpdir(), 's10-'))
  process.env.LANES_DIR = dir
  delete process.env.LANES_COUNTDOWN
  now = Date.parse('2026-12-15T15:56:00Z')
  Date.now = () => now
  const sid = randomUUID(), offers: any[] = [], notices: string[] = []
  copyFileSync(process.env.LANES_TEST_ROUTER!, join(dir, 'router.json'))
  writeFileSync(join(dir, 'main-expected'), sid)
  const boot = () => {
    L.lanesInit({ role: 'tg', agent, openWorkStop, workspaceDir: dir, transcriptDir: dir, httpPort: 0,
      log: () => {}, authOk: () => false, registryNames: () => ['trader'], joeyChatId: () => '1',
      sendBot: async (_chat: string, text: string) => notices.push(text),
      streamOpen: () => true, notifySession: async (_sid: string, n: any) => { offers.push(n.params); return true },
    } as any)
    L.__noteMcpPid('main', process.pid)
  }
  boot()
  let turn = 0
  const transcript = join(dir, sid + '.jsonl')
  const send = (event: string, data: object) => L.__mainEvent({ event, session_id: sid, pid: process.pid, prompt_id: 'p' + turn, ...data })
  const hook = (event: string, data: object = {}) => send(event, { ...mainHookFields(event, transcript), ...data })
  expect((await hook('SessionStart', { source: 'startup' })).accepted).toBe(true)
  const start = (offer?: any) => { turn++; return hook('UserPromptSubmit', { dids: offer?.meta.did.split(',') ?? [] }) }
  const stop = async () => {
    expect((await hook('Stop')).block).toBeUndefined()
    await hook('Stop', { phase: 'final' })
    expect(L.__main().mainPhase()).toBe('idle')
  }
  const call = (args: object) => L.callMainTool('countdown', args, 'main')
  const hand = async (id: string, kind = 'feed', original = id, urgency = 'can_wait', line?: 'call' | 'mail' | 'feed', no_reply = false) => {
    const lane = 'nestor.reflex.1'
    L.__lanesState().lanes[lane] = { id: lane, kind: 'reflex', n: 1, session_id: 's', thread: 'nestor#bench',
      status: 'running', transcript: join(dir, 'lane.jsonl'), runs: 1 } as any
    L.__events().open(id, { class: 'peer', owner: lane, lane, from: 'trader', text: original, obligations: [] })
    L.__putQueue({ lane, state: 'leased', attempts: 1, ev: { id, source: 'mesh', from: 'trader', text: original,
      item_kind: kind, line, no_reply, ...(kind === 'guest' && { from_kind: 'guest' }), meta: {},
      notif: { method: 'notifications/claude/channel', params: { content: original, meta: {} } } } } as any)
    const tok = { lane, runId: 'run-' + id, evId: id, cls: 'peer', trigger: kind, closers: [] } as any
    expect(await L.callLaneTool(tok, 'handoff_main', { text: id, urgency, key: id })).toContain('handed to the main')
    await L.__main().pump()
  }
  await start()
  return { boot, start, stop, hook, call, hand, offers, notices, send, sid, transcript }
}

test('a 47-minute turn receives now handoffs at ID-less tool boundaries while routine work waits for its tier', async () => {
  const { call, hand, offers, send, sid, transcript, start, stop } = await setup()
  // Three recent handoff wakes raise the idle batch delay from 5 to 15 minutes.
  await stop()
  for (let i = 1; i <= 3; i++) {
    await hand('wake-' + i, 'feed', 'update', 'now')
    await start(offers.shift())
    L.mainReplied(null, i)
    await stop()
  }
  await start()
  const prompt = L.__main().currentGen()!.prompt_id
  const started = now
  const deliveries = new Map([[1, 'busy-now'], [13, 'first-now'], [27, 'routine'], [34, 'second-now'],
    [36, 'joey-question'], [39, 'incoming-call'], [44, 'urgent-letter']])
  const row = (event: string) => L.__journal().rows('msg').find(r => r.event === event)!
  const append = (type: string, block: object) => appendFileSync(transcript, JSON.stringify({
    type, sessionId: sid, isSidechain: false, timestamp: new Date(now).toISOString(),
    ...(type === 'user' && { promptId: prompt }), message: { role: type, content: [block] },
  }) + '\n')
  for (let m = 1; m <= 47; m++) {
    now = started + m * minute
    const id = 'toolu_' + m, input = { command: 'tail -n ' + m + ' progress.log' }
    append('assistant', { type: 'tool_use', name: 'Bash', input, id })
    await send('PreToolUse', { tool_name: 'Bash', transcript_path: transcript })
    if (m === 1) await hand('busy-now', 'feed', 'update', 'now')
    if (m === 12) await hand('routine')
    if (m === 13) await hand('first-now', 'feed', 'update', 'now')
    if (m === 32) await call({ minutes: 15, waiting_for: 'build' })
    if (m === 33) {
      await hand('held-feed')
      await hand('held-alert', 'alert', 'report', 'can_wait', 'mail')
      expect(row('held-alert').attention).toMatchObject({ urgency: 'now', interruptCountdown: false })
    }
    if (m === 34) await hand('second-now', 'feed', 'update', 'now', 'feed')
    if (m === 36) direct('joey-question', { source: 'telegram', from: 'joey', meta: { chat_id: '1', message_id: '12580', user: 'joey' } })
    if (m === 39) await hand('incoming-call', 'peer_call', 'question', 'can_wait', 'call')
    if (m === 44) await hand('urgent-letter', 'peer_mail', '【特急】', 'can_wait', 'mail')
    append('user', { type: 'tool_result', tool_use_id: id, content: 'ok' })
    const { additionalContext } = await send('PostToolUse', {
      tool_name: 'Bash', tool_input: input, transcript_path: transcript, tool_response: 'ok',
    })
    const expected = deliveries.get(m)
    if (m === 47) {
      for (const text of ['倒數到了', 'held-feed', 'held-alert']) expect(additionalContext).toContain(text)
    } else if (expected) {
      expect(additionalContext).toContain(expected)
      expect(additionalContext).not.toMatch(/held-|倒數到了/)
      expect(row(expected)).toMatchObject({ state: 'bound', via_pull: true, prompt_id: prompt })
      if (expected.endsWith('-now')) {
        expect(row(expected)).toMatchObject({ idle_delay: (m === 1 ? 15 : 5) * minute, attention: { urgency: 'now', interruptCountdown: true } })
        expect(L.__main().waitingForBatch(row(expected))).toBe(false)
      }
    } else expect(additionalContext).toBeFalsy()
    if (m >= 12 && m < 27) expect(row('routine').state).toBe('queued')
    if (m >= 33 && m < 47) {
      expect(row('held-feed').state).toBe('queued')
      expect(row('held-alert').state).toBe('queued')
    }
  }
  expect(offers).toHaveLength(0)
})

test('WO-S10 main ends its turn, Joey gets through, restart keeps one merged wake and every report', async () => {
  const { boot, start, stop, hook, call, hand, offers, notices } = await setup()
  expect(L.mainToolDefs().some(t => t.name === 'countdown')).toBe(true)
  expect(L.isMainTool('countdown')).toBe(true)
  expect(await call({ until: '00:04', waiting_for: 'KOT' })).toContain('結束')
  await hand('held-one')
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

test('WO-S10 people, express originals, Calls, page alerts, halts and now handoffs bypass the wait. Early end drains the rest at the hook', async () => {
  const { hook, call, hand, stop, offers } = await setup()
  expect(await call({ minutes: 15, waiting_for: '驗收' })).toContain('倒數中')
  await hand('ordinary')
  // A guest can arrive over the mesh too, with the sender kind on the event.
  L.toMainDirect({ id: 'guest-direct', source: 'mesh', from: 'reader', from_kind: 'guest', text: 'guest-direct', meta: {},
    notif: { method: 'notifications/claude/channel', params: { content: 'guest-direct', meta: {} } } } as any)
  expect((await hook('PostToolUse', { tool_name: 'Read' })).additionalContext).toContain('guest-direct')
  L.mainReplied(null, 9)
  await hand('routine-alert', 'alert', 'routine-alert', 'can_wait', 'mail')
  for (const kind of ['guest', 'alert', 'halt', 'peer_mail', 'peer_call', 'feed', 'watch']) {
    await hand('urgent-' + kind, kind, kind === 'peer_mail' ? '【特急】' : kind,
      kind === 'feed' || kind === 'watch' ? 'now' : 'can_wait', kind === 'alert' ? 'call' : undefined)
    const result = (await hook('PostToolUse', { tool_name: 'reply' })).additionalContext
    expect(result).toContain('urgent-' + kind)
    expect(result).not.toMatch(/ordinary|routine-alert|倒數到了/)
    L.mainReplied(null, 1)
  }
  now += 14 * minute
  L.dueTick(now)
  expect(await call({ minutes: 0 })).toContain('提前結束')
  const batch = (await hook('PostToolUse', { tool_name: 'countdown' })).additionalContext
  expect(batch).toContain('ordinary')
  expect(batch).toContain('routine-alert')
  L.mainReplied(null, 2)
  await stop()
  now += 15 * minute
  await L.__main().tick()
  expect(offers).toHaveLength(0)
})

test('WO-S10 accepts longer inputs and clamps either form to 15 minutes across midnight', () => {
  const start = Date.parse('2026-12-15T15:56:30Z')
  expect(COUNTDOWN_TOOL.description).toContain('15 minutes')
  expect(COUNTDOWN_TOOL.inputSchema.properties.minutes).not.toHaveProperty('maximum')
  for (const input of [{ minutes: 15 }, { minutes: 16 }, { minutes: 999 }, { until: '00:12' }, { until: '23:55' }])
    expect(parseCountdown({ ...input, waiting_for: 'KOT' }, start)).toEqual({ start, until: start + 15 * minute, waiting_for: 'KOT' })
})

test('WO-S10 validation, midnight, pin and detailed watch, empty wake', async () => {
  const { call, stop, offers } = await setup()
  for (const args of [{ minutes: -1 }, { minutes: 1.2 }, { until: '24:00' }, { until: '01:60' },
    { until: '00:10', minutes: 1 }, {}, { minutes: 2, waiting_for: ' ' }])
    expect(await call({ waiting_for: 'KOT', ...args })).toContain('refused')
  expect(await L.callMainTool('countdown', { minutes: 1, waiting_for: 'other' }, 'other')).toContain('refused')
  const line = '倒數中・到 00:11・在等：KOT（最長 15 分鐘）'
  expect(await call({ minutes: 60, waiting_for: 'KOT' })).toContain(line)
  expect(await call({ minutes: 15, waiting_for: 'replace' })).toContain('refused')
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
  now += 15 * minute - 1
  await L.__main().tick()
  expect(offers).toHaveLength(0)
  now++
  expect(memberLine(memberView(raw, now, false), now)).not.toContain(line)
  expect(pinLine(observation, new SinceTracker({}), now)).not.toContain(line)
  await L.__main().tick()
  expect(offers).toHaveLength(1)
  expect(offers[0].content).toContain('倒數到了：在等 KOT')
})

test('WO-S10 a restored longer countdown is capped from its original start', async () => {
  const { call, stop, boot, offers } = await setup()
  await call({ minutes: 15, waiting_for: 'KOT' })
  await stop()
  const alarm = L.__journal().rows('msg').find(r => r.countdown)!
  L.__journal().write('msg', alarm.id, 'queued', { countdown: { ...alarm.countdown, until: now + 60 * minute } })
  now += 10 * minute
  boot()
  await L.__main().tick()
  expect(L.__main().countdown()?.until).toBe(now + 5 * minute)
  now += 5 * minute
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

test('WO-S10 take mode claims a guest and a Call immediately, both held handbacks only with the wake', async () => {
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
    const send = (id: string, kind = 'mail') => {
      const guest = kind === 'message'
      const from = guest ? 'guest' : 'trader'
      const meta = { user: from, from_kind: guest ? 'guest' : 'agent' }
      L.toMainDirect({ id, from, text: id, meta, verified: true, source: guest ? 'telegram' : 'mesh',
        onsen_items: [{ kind, onsen_item_id: id, onsen_version: 1,
          from, from_kind: meta.from_kind, main: !guest }],
        notif: { method: 'notifications/claude/channel', params: { content: id, meta } } } as any)
    }
    send('wait-one')
    send('wait-two')
    await L.__main().tick()
    expect(takes).toEqual([])
    send('guest-question', 'message')
    await Bun.sleep(0)
    expect(takes).toEqual([['guest-question']])
    expect(offers[0].content).not.toContain('wait-')
    await start(offers[0])
    L.mainReplied(null, 1)
    await stop()
    send('plain-call', 'call')
    await Bun.sleep(0)
    expect(takes).toEqual([['guest-question'], ['plain-call']])
    expect(offers[1].content).not.toContain('wait-')
    await start(offers[1])
    await L.mainSentTo('trader', null, 'plain-call', 'done', '42')
    L.mainReplied(null, 2)
    await stop()
    now += 15 * minute
    await L.__main().tick()
    expect(takes).toEqual([['guest-question'], ['plain-call'], ['wait-one', 'wait-two']])
    expect(offers).toHaveLength(3)
    expect(offers[2].content).toContain('倒數到了：在等 KOT')
    await start(offers[2])
    expect(bound).toEqual(['guest-question', 'plain-call', 'wait-one', 'wait-two'])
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

function direct(id: string, fields: Partial<import('./lanes.ts').InEvent>) {
  const meta = fields.meta ?? { from_kind: 'system' }
  L.toMainDirect({ id, source: 'mesh', from: 'service', text: id, ...fields, meta,
    notif: { method: 'notifications/claude/channel', params: { content: id, meta } } })
}

test('WO-S10 a busy main pulls only the handoff whose original 15 minutes have elapsed', async () => {
  const { call, hand, hook } = await setup()
  await hand('older')
  now += 14 * minute
  await call({ minutes: 15, waiting_for: 'KOT' })
  await hand('younger')
  const pull = async () => (await hook('PostToolUse', { tool_name: 'Read' })).additionalContext
  now += minute - 1
  expect(await pull()).toBeFalsy()
  now++
  const got = await pull()
  expect(got).toContain('older')
  expect(got).not.toMatch(/younger|倒數到了/)
  expect(L.__main().countdown()?.until).toBe(now + 14 * minute)
})

test('WO-S10 the idle timer wakes at a prior handoff limit and retains the countdown wake', async () => {
  const { call, hand, stop, start, offers } = await setup()
  await hand('prior-handoff')
  now += 15 * minute - 50
  await call({ minutes: 15, waiting_for: 'KOT' })
  await stop()
  expect(offers).toHaveLength(0)
  now += 50
  await Bun.sleep(100)
  expect(offers[0]?.content).toContain('prior-handoff')
  expect(offers[0].content).not.toContain('倒數到了')
  await start(offers[0])
  L.mainReplied(null, 42)
  await stop()
  now += 15 * minute - 50
  await L.__main().tick()
  expect(offers[1]?.content).toContain('倒數到了')
})

test('WO-S10 mail interrupts when its body deadline is at most an hour away', async () => {
  const { call, hook, hand } = await setup()
  await call({ minutes: 15, waiting_for: 'KOT' })
  direct('61 分鐘內回覆', { line: 'mail' })
  direct('10 分鐘內回覆', { line: 'mail' })
  direct('explicit', { line: 'mail', deadline: new Date(now + 60 * minute).toISOString() })
  await hand('mail-handoff', 'peer_mail', '61 分鐘內回覆', 'can_wait', 'mail')
  const pull = async () => (await hook('PostToolUse', { tool_name: 'Read' })).additionalContext
  const got = await pull()
  expect(got).toContain('10 分鐘內回覆')
  expect(got).toContain('explicit')
  expect(got).not.toMatch(/61 分鐘內回覆|mail-handoff/)
  now += minute - 1
  expect(await pull()).toBeFalsy()
  now++
  const due = await pull()
  expect(due).toContain('61 分鐘內回覆')
  expect(due).toContain('mail-handoff')
})

test('WO-S10 no_reply does not silence a Call', async () => {
  const { call, stop, offers, hook, hand } = await setup()
  await call({ minutes: 15, waiting_for: 'KOT' })
  await hand('quiet-handoff', 'peer_call', 'FYI', 'can_wait', 'call', true)
  expect((await hook('PostToolUse', { tool_name: 'Read' })).additionalContext).toContain('quiet-handoff')
  L.mainReplied(null, 1)
  await stop()
  direct('quiet-call', { item_kind: 'peer_call', no_reply: true })
  await L.__main().pump()
  expect(offers[0]?.content).toContain('quiet-call')
})

test('WO-S10 Stop checks open work on Joey’s interrupting turn but lets the countdown setter stop', async () => {
  const { call, stop, start, hook, offers } = await setup('nestor', {
    check: () => 'open task', stopped() {}, backgroundRunning: () => false, dueChecks() {},
  })
  await call({ minutes: 15, waiting_for: 'KOT' })
  await stop()
  direct('進度呢', { source: 'telegram', from: 'joey', meta: { chat_id: '1', message_id: '12580', user: 'joey' } })
  expect(offers[0]?.content).toContain('進度呢')
  await start(offers[0])
  L.mainReplied(null, 12581)
  expect((await hook('Stop')).block).toContain('open task')
  await hook('Stop', { phase: 'final' })
  await start()
  await stop() // a background turn carrying Joey's prior work did not interrupt
})

test('WO-S10 an idle main takes each Call, page and now handoff without picking up the held batch', async () => {
  const { call, stop, start, hand, offers, hook } = await setup()
  await call({ until: '01:00', waiting_for: 'KOT' })
  await stop()
  direct('held-letter', { line: 'mail' })
  direct('held-feed', { line: 'feed' })
  direct('held-notice', { no_reply: true })
  direct('held-board', { item_kind: 'board', line: 'call' })
  direct('held-alert-mail', { from: 'alert-dispatcher', line: 'mail', item_kind: 'alert' })
  direct('held-alert-feed', { line: 'feed', item_kind: 'alert', klass: 'critical' })
  L.deliverWatchNotice('s10', 'held-watch')
  await hand('held-handoff')
  await L.__main().tick()
  expect(offers).toHaveLength(0)
  const checkImmediate = async (id: string) => {
    await Bun.sleep(0)
    const offer = offers.shift()
    expect(offer?.content).toContain(id)
    expect(offer.content).not.toMatch(/held-|倒數到了/)
    await start(offer)
    L.mainReplied(null, 1)
    await stop()
  }
  direct('plain-line', { line: 'call' })
  await checkImmediate('plain-line')
  direct('peer-call', { item_kind: 'peer_call' })
  await checkImmediate('peer-call')
  direct('page-alert', { from: 'alert-dispatcher', line: L.lineOf('page')!, no_reply: true })
  await checkImmediate('page-alert')
  direct('express【特急】', { line: 'mail', no_reply: true })
  await checkImmediate('express【特急】')
  await hand('lane-now', 'feed', 'lane-now', 'now', 'feed')
  await checkImmediate('lane-now')
  now += 15 * minute
  await L.__main().tick()
  expect(offers).toHaveLength(1)
  const wake = offers[0]
  expect(wake.content).toStartWith('倒數到了')
  expect(wake.content).toContain('held-watch')
  const ids = ['held-letter', 'held-feed', 'held-notice', 'held-board', 'held-alert-mail', 'held-alert-feed', 'held-handoff']
  await start(wake)
  const check = await hook('Stop')
  for (const id of ids) {
    expect(wake.content).toContain(id)
    expect(L.__events().mainObs(id).some(o => o.kind === 'joey'), id).toBe(true)
    expect(check.block).toContain('#' + id)
  }
  L.mainReplied(null, 2)
  await stop()
  for (const id of ids) expect(L.__events().mainObs(id), id).toHaveLength(0)
})

test('WO-S10 Joey gets the same alert at the same time while only the main copy waits', async () => {
  async function run(wait: boolean) {
    const { call, hook, notices } = await setup()
    if (wait) await call({ minutes: 15, waiting_for: 'KOT' })
    direct('routine-tier', { from: 'alert-dispatcher', item_kind: 'alert', line: 'mail', klass: 'critical' })
    now += L.criticalDeadlineMs() - 1
    L.dueTick(now)
    expect(notices).toHaveLength(0)
    L.dueTick(++now)
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain('routine-tier')
    const result = (await hook('PostToolUse', { tool_name: 'Read' })).additionalContext
    if (wait) {
      expect(result).toBeFalsy()
      await call({ minutes: 0 })
      expect((await hook('PostToolUse', { tool_name: 'countdown' })).additionalContext).toContain('routine-tier')
    } else expect(result).toContain('routine-tier')
    expect(L.__events().mainObs('routine-tier').some(o => o.kind === 'joey')).toBe(true)
    return notices
  }
  const normal = await run(false)
  expect(await run(true)).toEqual(normal)
})
