import { mainToolUse } from './test-fixtures/main-tool.ts'
import { appendRow, interruptRow } from './test-fixtures/turn-interrupt.ts'
import { afterEach, expect, setSystemTime, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMain, MAIN_FAIL_MAX, MAIN_STUCK_MS, type ItemKind, type MainEnv, type MainWall } from './lanes-main.ts'
import { Journal } from './lanes-state.ts'
import { OnsenClient } from './onsen-client.ts'
import { recipientNote } from './onsen-inbox.ts'
import { DeliveryFacts, LanesTap } from './onsen-status.ts'
import { decideWake, loadWakeTable } from './wake-decide.ts'

const sid = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const T = Date.parse('2026-11-27T03:00:00Z')
afterEach(() => setSystemTime())

function daemon(age = 300_000, m2: 'idle' | 'walled' | 'offline' = 'walled', thread?: string) {
  setSystemTime(T)
  const dir = mkdtempSync(join(tmpdir(), 'wo200-'))
  const journal = new Journal(join(dir, 'journal'), () => Date.now())
  const wall: MainWall = { walled: true, lastWallMs: T - age, clearedMs: null, resets_at: '2026-12-02T07:00:00Z' }
  const offers: string[][] = [], texts: string[] = [], notices: string[] = []
  const requests: Array<{ method: string; path: string; body: any }> = []
  const logs: string[] = [], threadEvents: Record<string, unknown>[] = []
  const calls = new Map<string, string | number>() // Call state or HTTP error status
  const client = new OnsenClient({ agent: 'adam', base: 'http://127.0.0.1', record: true, dir, credential: () => 'test', log: (level, msg) => logs.push(`${level} ${msg}`),
    fetch: (async (input, init) => {
      const path = new URL(String(input)).pathname, body = init?.body ? JSON.parse(String(init.body)) : null
      requests.push({ method: init?.method ?? 'GET', path, body })
      if (path.endsWith('/messages') && body?.type !== 'message') return new Response(null, { status: 400 })
      const id = path.match(/^\/v1\/calls\/(\d+)$/)?.[1]
      if (id) {
        const state = calls.get(id)
        if (typeof state === 'number') return new Response(null, { status: state })
        return Response.json({ data: { state, thread_id: '9', conversation_id: '2', caller: 'scheduler' } })
      }
      return Response.json(path === '/deliveries/batch' ? { results: body.items.map(() => ({})) } : {})
    }) as typeof fetch })
  client.observe(line => { if (line.k === 't') threadEvents.push(line.r) })
  if (m2 !== 'offline') journal.write('main', '123', m2, { pid: 123, session_id: sid })
  const env: MainEnv = { journal, agent: 'adam', usageWall: () => wall, memberState: () => wall.walled ? 'walled' : 'idle',
    offer: async n => { const p = n.params as any; offers.push(p.meta.did?.split(',') ?? []); texts.push(p.content); return true },
    streamOpen: () => true, pidAlive: () => true, info: () => null, done: () => {}, undone: () => {},
    tellJoey: (_s, rule) => notices.push(rule), log: () => {}, expectedSession: () => [sid], refused: () => {}, genChanged: () => {}, context: () => '',
    blocked: (r, retry_after) => { for (const id of r.person_message_ids) client.recordBlocked({ message_id: id, retry_after }) },
    checkCall: (id, why) => client.checkWaitingCall(id, why, thread) }
  const main = createMain(env)
  main.initMain()
  const facts = new DeliveryFacts({ agent: 'adam', sink: f => client.recordDelivery(f) })
  const tap = new LanesTap({ facts, joey: () => null, gen: () => main.currentGen(), changed: () => {} })
  journal.observe((r, l) => tap.journal(r, l))
  const add = (kind: ItemKind, n: string, batched = false) => main.enqueue(kind, { method: 'notifications/claude/channel',
    params: { content: n, meta: { chat_id: '44', message_id: 'client-' + n } } },
    { fields: kind === 'joey' ? { person_message_ids: [n] } : { call_id: n }, batched })
  const flush = async () => { await Bun.sleep(0); await main.pump(); await Bun.sleep(0) }
  const hook = (event: string, prompt_id: string, other: object = {}) => main.mainEvent({ event, prompt_id, session_id: sid, pid: 123, ...other })
  const clear = () => { wall.walled = false; wall.clearedMs = Date.now(); main.statusChanged(wall.clearedMs) }
  return { env, journal, main, add, wall, offers, texts, notices, requests, logs, threadEvents, calls, client, tap, hook, clear, flush }
}

test('WO-200 (a) human probes an old wall immediately', async () => {
  const d = daemon(300_000, 'idle')
  const item = d.add('joey', '100')
  await d.flush()
  expect(d.offers).toEqual([[item]])
  expect(decideWake({ kind: 'joey_tg' }, { member: 'walled', personTarget: 'main_now' }, loadWakeTable()).target).toBe('main_now')
})

// Joey TG 9392 (12-12 01:15 台北): 「額度上限禁止擋我打字給他們的路…你只能警告和紀錄有沒有被他們已讀」. 1.59.45 let every item probe a wall but paced
// all of them, a person's too, at one a minute: his 00:50:38 message went in at 00:51:31. (WO-200 (b) asserted that wait; it is gone.)
test('Joey TG 9392: a person\'s message goes in at once, 10 s after the wall\'s last refusal (no pace for what a person types)', async () => {
  const d = daemon(10_000), item = d.add('joey', '101')
  await d.flush()
  expect(d.offers).toEqual([[item]])
})

test('Joey TG 9392: a second message of his right after his first was refused goes in at once; a program item still waits the pace', async () => {
  const d = daemon(), first = d.add('joey', '9370')
  await d.flush()
  await d.hook('UserPromptSubmit', '9370', { dids: [first] })
  await d.hook('StopFailure', '9370', { error: 'rate_limit' })
  setSystemTime(Date.now() + 12_000)                                       // 12 s after the refusal (his were 13 s apart)
  const call = d.add('peer', '7')
  d.calls.set('7', 'accepted')
  await d.flush()
  expect(d.offers).toEqual([[first]])                                      // the program's item is paced as before
  const second = d.add('joey', '9372')
  await d.flush()
  expect(d.offers).toEqual([[first], [second]])
  expect(d.journal.get('msg', call)).toMatchObject({ state: 'queued' })
})

test('Joey TG 9392: a message this process refused is not typed in again by itself; a restarted process gets it at once, before any clear', async () => {
  const d = daemon(), item = d.add('joey', '9370')
  await d.flush()
  await d.hook('UserPromptSubmit', '9370', { dids: [item] })
  await d.hook('StopFailure', '9370', { error: 'rate_limit' })
  expect(d.journal.get('msg', item)).toMatchObject({ state: 'queued', wall_gen: '123' })
  for (const ms of [5_000, 60_000, 180_000]) { setSystemTime(T + ms); await d.main.tick(); await d.flush() }
  expect(d.offers).toEqual([[item]])                                       // same process, the wall still up: no loop of the same text
  // the main is restarted (Joey moved it to another account: 00:52:38); the keeper has not probed yet and still says walled
  await d.hook('SessionEnd', '')
  await d.hook('SessionStart', '', { pid: 124 })
  await d.flush()
  expect(d.wall.walled).toBe(true)
  expect(d.offers).toEqual([[item], [item]])
  // the new process refuses it too (the new account is also out): it waits again, for this process
  await d.main.mainEvent({ event: 'UserPromptSubmit', prompt_id: 'again', session_id: sid, pid: 124, dids: [item] })
  await d.main.mainEvent({ event: 'StopFailure', prompt_id: 'again', session_id: sid, pid: 124, error: 'rate_limit' })
  expect(d.journal.get('msg', item)).toMatchObject({ state: 'queued', wall_gen: '124' })
  setSystemTime(T + 400_000); await d.main.tick(); await d.flush()
  expect(d.offers).toHaveLength(2)
  d.clear(); await d.flush()
  expect(d.offers).toHaveLength(3)
})

test('Joey TG 9090: a program item probes the wall itself, like a person\'s message (nothing is held for a quota wall)', async () => {
  const d = daemon(), call = d.add('peer', '5')
  d.calls.set('5', 'accepted')
  await d.flush()
  expect(d.offers).toEqual([[call]])
})

test('WO-200 ordinary registration keeps an older handoff out of a prompt naming a human message', async () => {
  const d = daemon(0, 'offline')
  d.wall.walled = false
  const handoff = d.main.enqueue('handoff', { method: 'notifications/claude/channel', params: { content: 'handoff', meta: {} } })
  // As in the daemon, stream registration and SessionStart can both ask M1 to offer in the same turn of the event loop.
  d.main.streamOpened(123)
  await d.hook('SessionStart', '', { source: 'startup' })
  const weekly = d.add('joey', 'weekly')
  await d.hook('UserPromptSubmit', 'p-weekly', { dids: [weekly] })
  const bound = d.main.turnWork(d.main.currentGen()!, 'p-weekly').items.map(r => r.id)
  expect(bound).toEqual([weekly])
  expect(d.journal.get('msg', handoff)?.state).toBe('offered')
})

test('WO-200 a new item and a keeper clear each wake an offer pass (Joey TG 9090: the program item is the probe)', async () => {
  for (const wake of ['item', 'clear']) {
    const d = daemon()
    d.calls.set('9', 'accepted')
    const program = d.add('peer', '9')
    if (wake === 'clear') d.clear()
    await Bun.sleep(0)
    expect(d.offers).toEqual([[program]])
  }
})

test('Joey TG 9090: a program item waits only the probe pace of a fresh wall (a minute), then probes it', async () => {
  const d = daemon(0)                                   // the keeper's wall was hit just now
  d.calls.set('9', 'accepted')
  const item = d.add('peer', '9')
  await d.flush()
  expect(d.offers).toEqual([])                         // into a wall hit seconds ago it would only be eaten
  setSystemTime(T + 61_000)
  await d.main.tick(); await d.flush()
  expect(d.offers).toEqual([[item]])
})

test('WO-209 a walled gen without a keeper never spends a timed probe, even with a legacy deadline; its queued item probes it (Joey TG 9090)', async () => {
  const d = daemon()
  d.env.usageWall = () => null
  // Replay an M2 record from 1.59.5 whose scheduled probe is now overdue.
  d.journal.write('main', '123', 'walled', { retry_at: T + 3_600_000 })
  d.calls.set('9', 'accepted')
  const item = d.add('peer', '9')
  let menuReads = 0
  d.env.menu = async () => { menuReads++; return null }
  await d.flush()
  setSystemTime(T + 86_400_000)
  await d.main.tick(); await d.main.tick()
  expect(d.offers).toEqual([[item]])                   // the item is the probe, once; no timer re-offers it
  await d.main.tick(); await d.main.tick()
  expect(d.offers).toEqual([[item]])
})

test('WO-200 a keeper clear in the same second releases a refused message', async () => {
  const d = daemon(), item = d.add('joey', '108')
  await d.flush()
  await d.hook('UserPromptSubmit', 'p', { dids: [item] })
  setSystemTime(T + 123)
  await d.hook('StopFailure', 'p', { error: 'rate_limit' })
  d.wall.walled = false
  d.wall.clearedMs = T
  d.main.statusChanged(T)
  await d.flush()
  expect(d.offers).toEqual([[item], [item]])
})

test('WO-209 a same-millisecond refusal still needs a newer keeper clear for another program offer', async () => {
  const d = daemon()
  d.calls.set('9', 'accepted')
  const item = d.add('peer', '9')
  d.clear(); await d.flush()
  expect(d.offers).toEqual([[item]])
  await d.hook('UserPromptSubmit', 'probe', { dids: [item] })
  await d.hook('StopFailure', 'probe', { error: 'rate_limit' })
  await d.main.tick()
  expect(d.offers).toEqual([[item]])
  setSystemTime(T + 1_000)
  d.clear(); await d.flush()
  expect(d.offers).toEqual([[item], [item]])
})

test('WO-200 (d) two refusals write blocked receipts and replay in order once', async () => {
  const d = daemon(), ids: string[] = []
  for (const n of ['101', '102']) {
    const item = d.add('joey', n)
    ids.push(item)
    await d.flush()
    await d.hook('UserPromptSubmit', n, { dids: [item] })
    await d.hook('StopFailure', n, { error: 'rate_limit' })
    d.wall.resets_at = null
    setSystemTime(Date.now() + 60_000)
    await d.main.tick()
  }
  await d.client.syncNow(true)
  expect(d.requests.filter(r => r.method === 'PUT')).toEqual(['101', '102'].map(n => ({
    method: 'PUT', path: '/v1/messages/' + n + '/receipt', body: { handling: { state: 'blocked', blocked_by: 'usage_limit', retry_after: n === '101' ? '2026-12-02T07:00:00Z' : null } },
  })))
  expect(d.requests.some(r => r.path.includes('messages') && r.method === 'POST')).toBe(false)
  expect(d.requests.flatMap(r => r.body?.items ?? []).some(f => f.state === 'turn_end')).toBe(false)
  expect(d.offers).toEqual(ids.map(id => [id]))
  d.clear(); await d.flush()
  expect(d.offers).toEqual([[ids[0]], [ids[1]], ids])
  await d.hook('UserPromptSubmit', 'retry', { dids: ids })
  await d.hook('Stop', 'retry', { phase: 'final' }); await d.flush(); await d.main.tick()
  expect(d.offers).toHaveLength(3)
  await d.client.syncNow(true)
  expect(d.requests.flatMap(r => r.body?.items ?? []).filter(f => f.state === 'seen').map(f => f.turn_id)).toEqual(['101', '102', 'retry', 'retry'])
  expect(d.notices).toEqual(['main-wall-up', 'main-wall-down'])
})

const accountCutLine = '〔這一則你做到一半被打斷了：先看已經做了什麼，接著做沒做完的；已經送出去的回覆和已經做完的動作不要重做。〕'

async function interruptedOffer(error: string) {
  const d = daemon(), item = d.add('joey', '107')
  await d.flush()
  await d.hook('UserPromptSubmit', 'work', { dids: [item] })
  await d.hook('PreToolUse', 'work', { tool_name: 'Read' })
  await d.hook('StopFailure', 'work', { error })
  expect(d.journal.get('msg', item)).toMatchObject({ state: 'queued', reason: 'interrupted', cut_by: 'stop_failure:' + error })
  await d.main.tick()
  expect(d.offers).toEqual([[item]])
  d.clear(); await Bun.sleep(0)
  expect(d.offers).toEqual([[item], [item]])
  return d.texts[1]
}

test('WO-200 (e) the keeper clear immediately offers an account cut with the interrupted line', async () => {
  expect(await interruptedOffer('rate_limit')).toBe(accountCutLine + '\n107')
})

test('WO-200 (f) final Call gets one thread line and only the open Call reaches main', async () => {
  const d = daemon(300_000, 'walled', 'asker-thread')
  d.calls.set('5', 'failed'); d.calls.set('6', 'accepted')
  const stale = d.add('peer', '5'), open = d.add('peer', '6')
  await d.flush()                                      // Joey TG 9090: the Calls are checked and the open one probes the wall now
  expect(d.offers).toEqual([[open]])
  d.clear(); await d.flush(); await d.main.tick()
  expect(d.offers).toEqual([[open]])                   // the clear does not offer it a second time
  expect(d.journal.get('msg', stale)).toMatchObject({ state: 'done', reason: 'call_already_final' })
  expect(d.threadEvents).toEqual([expect.objectContaining({ thread: 'asker-thread', event: 'item', dedupe: 'waited-call:5:failed',
    item: expect.objectContaining({ id: 'waited-call:5:failed', kind: 'notice', text: '上限解除時這件已經是 failed，沒有交給主線' }) })])
  expect(d.requests.filter(r => r.method === 'POST')).toEqual([])
})

test('WO-200 offline and restored Calls are checked before a hook can pull them', async () => {
  for (const cause of ['offline', 'restart']) {
    const d = daemon(300_000, cause === 'offline' ? 'offline' : 'idle', 'asker-thread')
    d.wall.walled = false
    // A batched Call cannot lead an offer. On restart this is an older journal without wait metadata.
    const item = d.add('peer', '8', true)
    const m = cause === 'restart' ? createMain(d.env) : d.main
    if (cause === 'restart') m.initMain()
    else expect((await m.mainEvent({ event: 'SessionStart', session_id: sid, pid: 123 })).accepted).toBe(true)
    const transcript = d.journal.path + '.jsonl'
    await m.mainEvent({ event: 'UserPromptSubmit', prompt_id: 'work', session_id: sid, pid: 123, transcript_path: transcript })
    const boundary = () => m.mainEvent({ event: 'PostToolUse', prompt_id: 'work', session_id: sid, pid: 123, ...mainToolUse(transcript) })
    expect((await boundary()).additionalContext).toBeUndefined() // lookup has no state
    expect(d.journal.get('msg', item)?.state).toBe('queued')
    d.calls.set('8', cause === 'restart' ? 'expired' : 'cancelled')
    expect((await boundary()).additionalContext).toBeUndefined()
    expect((await boundary()).additionalContext).toBeUndefined()
    expect(d.journal.get('msg', item)).toMatchObject({ state: 'done', call_state: d.calls.get('8') })
    expect(d.threadEvents).toMatchObject([{ thread: 'asker-thread', item: { kind: 'notice',
      text: cause === 'restart' ? '重新啟動時這件已經是 expired，沒有交給主線' : '主線恢復連線時這件已經是 cancelled，沒有交給主線' } }])
    expect(d.offers).toEqual([])
  }
})

test.each([401, 404, 425])('a delayed Call whose GET returns HTTP %i closes after one check', async status => {
  const d = daemon()
  d.calls.set('8', status)
  const item = d.add('peer', '8')
  await d.flush()
  d.clear(); await d.flush()
  setSystemTime(T + 5_000)
  await d.main.tick()
  expect(d.journal.get('msg', item)).toMatchObject({ state: 'done', call_state: `http_${status}` })
  expect(d.requests).toEqual([{ method: 'GET', path: '/v1/calls/8', body: null }])
  expect(d.logs).toEqual([expect.stringMatching(new RegExp(`Call 8.*HTTP ${status}`))])
  expect(d.offers).toEqual([])
  expect(d.threadEvents).toEqual([])
})

test('WO-200 a wall returning during Call lookup keeps the program queued', async () => {
  const d = daemon(), item = d.add('peer', '5')
  await d.flush()
  let complete!: (result: 'open') => void
  d.env.checkCall = () => new Promise(resolve => { complete = resolve })
  d.clear()
  d.wall.walled = true
  d.wall.lastWallMs = Date.now()
  complete('open')
  await d.flush()
  expect(d.offers).toEqual([])
  expect(d.journal.get('msg', item)?.state).toBe('queued')
  d.env.checkCall = async () => 'open'
  d.clear(); await d.flush()
  expect(d.offers).toEqual([[item]])
})

const resumeText = '上一回合 11:00（台北）被打斷，接著做沒做完的；沒有要接的就直接結束這一回合。'
async function bareRefusal(error = 'rate_limit') {
  const d = daemon(0, 'idle')
  await d.hook('UserPromptSubmit', 'work')
  await d.hook('StopFailure', 'work', { error })
  return d
}

test.each(['', 'adam, eve'])('all five automatic deliveries honor QUOTA_TEXT_AGENTS="%s"', async grants => {
  const L = await import('./lanes.ts?quota-text') as typeof import('./lanes.ts')
  const original = process.env.QUOTA_TEXT_AGENTS, prevDir = process.env.LANES_DIR
  const dir = mkdtempSync(join(tmpdir(), 'quota-delivery-'))
  const until = '2026-12-02T07:00:00Z' // 15:00 Taipei; the interruption itself was at 11:00.
  try {
    process.env.QUOTA_TEXT_AGENTS = grants
    process.env.LANES_DIR = dir
    L.lanesInit({ role: 'tg', agent: 'adam', workspaceDir: dir, transcriptDir: dir, httpPort: 0, log: () => {}, authOk: () => false,
      usageWall: () => ({ walled: true, resets_at: until, clearedMs: null }) } as any)
    const line = await interruptedOffer('authentication_failed')
    const d = await bareRefusal('billing_error')
    d.clear(); await d.flush()
    const messages = [
      recipientNote('eve', { walled_until: until }, 'adam'), L.mainNowWords({ state: 'busy', detail: { walled: { until } } }),
      line, d.texts[0], L.interimText('eve'),
    ]
    if (grants) {
      expect(messages).toEqual([
        'eve 現在撞到用量上限，約 15:00 恢復。你的訊息排著，它恢復後才會看到。', '主線：撞上限，15:00 前收不到東西。',
        accountCutLine.replace('打斷了', '打斷了（用量上限）') + '\n107', resumeText.replace('打斷', '打斷（用量上限）'),
        '這件事已經交給 adam 的主線。主線目前受用量或帳號限制，恢復後才能處理。',
      ])
    } else {
      expect(messages).toEqual([
        'eve 現在沒有在收訊息。你的訊息排著，它能收了才會看到。', '主線：現在收不到東西。', accountCutLine + '\n107', resumeText,
        '這件事已經交給 adam 的主線。主線現在收不到東西，能收了才會處理。',
      ])
      for (const msg of messages) expect(msg).not.toMatch(/用量|額度|上限|受限|撞|帳號|limit|quota|15:00|07:00|2026-12-02/i)
    }
  } finally {
    if (original === undefined) delete process.env.QUOTA_TEXT_AGENTS
    else process.env.QUOTA_TEXT_AGENTS = original
    if (prevDir === undefined) delete process.env.LANES_DIR
    else process.env.LANES_DIR = prevDir
  }
})

test('WO-204 (a,d) the menu precedes a bare resume, once across repeated refusals and daemon restart', async () => {
  const d = await bareRefusal()
  const episode = d.main.currentGen()!.wall_since
  setSystemTime(T + 60_000)
  await d.hook('UserPromptSubmit', 'another')
  await d.hook('StopFailure', 'another', { error: 'billing_error' })
  const steps: string[] = []
  d.env.menu = async drive => { if (drive) steps.push('menu'); return null }
  d.env.offer = async (n, via, pid) => {
    steps.push(`${via}/${pid} ${(n.params as any).content}`)
    // The session can open its turn before the stream write returns.
    await d.hook('UserPromptSubmit', 'resume')
    return true
  }
  setSystemTime(T + 180_000)
  await d.main.tick()
  expect(steps).toEqual([])
  d.clear(); await Bun.sleep(0)
  expect(steps).toEqual(['menu', 'tg/123 ' + resumeText.replace('11:00', '11:01')])
  expect(d.main.currentGen()).toMatchObject({ state: 'in_turn', prompt_id: 'resume', resume_sent: T + 60_000, resumes: 1 })
  expect(d.journal.rows('msg')).toEqual([])

  d.wall.walled = true
  await d.hook('StopFailure', 'resume', { error: 'rate_limit' })
  setSystemTime(T + 181_000)
  const journal = new Journal(d.journal.path)
  journal.load()
  const restarted = createMain({ ...d.env, journal })
  restarted.initMain()
  d.wall.walled = false
  d.wall.clearedMs = Date.now()
  restarted.statusChanged(d.wall.clearedMs)
  await restarted.tick()
  expect(restarted.currentGen()).toMatchObject({ state: 'walled', wall_since: episode, resume_sent: T + 60_000, resumes: 1 })
  expect(steps).toHaveLength(2)
})

test('WO-204 (c) both orders of refusal and account cut reach the same clear offer', async () => {
  for (const cutFirst of [true, false]) {
    const d = daemon()
    const ids: string[] = []
    for (const [i, cut] of [cutFirst, !cutFirst].entries()) {
      const id = d.add('joey', String(110 + i))
      ids.push(id)
      await d.flush()
      expect(d.offers[i]).toEqual([id])
      await d.hook('UserPromptSubmit', id, { dids: [id] })
      if (cut) await d.hook('PreToolUse', id, { tool_name: 'Read' })
      await d.hook('StopFailure', id, { error: 'billing_error' })
      setSystemTime(Date.now() + 60_001)
    }
    d.clear(); await Bun.sleep(0)
    expect(d.offers).toEqual([[ids[0]], [ids[1]], ids])
    expect(d.texts[2].split(accountCutLine)).toHaveLength(2)
  }
})

test('WO-204 (e,g) a waiting Call takes the clear, a cancelled Call without a local thread closes once and leaves a bare resume', async () => {
  for (const final of [false, true]) {
    const d = await bareRefusal()
    const item = d.add('peer', '7')
    d.calls.set('7', final ? 'cancelled' : 'accepted')
    await d.flush()
    expect(d.offers).toEqual([])
    d.clear(); await Bun.sleep(0)
    if (final) {
      setSystemTime(T + 5_000)
      await d.main.tick()
      expect(d.journal.get('msg', item)).toMatchObject({ state: 'done', reason: 'call_already_final', call_state: 'cancelled' })
      expect(d.requests).toEqual([{ method: 'GET', path: '/v1/calls/7', body: null }])
      expect(d.threadEvents).toEqual([])
      expect(d.logs).toEqual([expect.stringMatching(/^info .*Call 7.*cancelled.*no notice.*no local thread/i)])
      expect(d.texts).toEqual([resumeText])
    } else {
      expect(d.offers).toEqual([[item]])
      expect(d.texts[0]).not.toContain('接著做沒做完的')
    }
  }
})

test('WO-204 (f) a successful person turn ends the episode before the keeper clears', async () => {
  const d = await bareRefusal()
  setSystemTime(T + 60_000)
  const item = d.add('joey', '122')
  await d.flush()
  await d.hook('UserPromptSubmit', 'person', { dids: [item] })
  await d.hook('Stop', 'person', { phase: 'final' })
  expect(d.main.currentGen()?.wall_since).toBeUndefined()
  d.clear(); await d.main.tick()
  expect(d.offers).toEqual([[item]])
})

test('WO-204 a failed stream write leaves the bare resume available on the same clear', async () => {
  const d = await bareRefusal(), offer = d.env.offer
  d.env.offer = async () => false
  d.clear(); await Bun.sleep(0)
  expect(d.main.currentGen()?.resume_sent).toBeUndefined()
  d.env.offer = offer
  await d.main.tick(); await d.main.tick()
  expect(d.texts).toEqual([resumeText])
  expect(d.main.currentGen()?.resume_sent).toBe(d.main.currentGen()?.cut_turn.at)
})

test('WO-204 a person can finish during the wall while an older account cut still waits for the clear', async () => {
  const d = daemon(), cut = d.add('joey', '123')
  await d.flush()
  await d.hook('UserPromptSubmit', 'work', { dids: [cut] })
  await d.hook('PreToolUse', 'work', { tool_name: 'Read' })
  await d.hook('StopFailure', 'work', { error: 'rate_limit' })
  setSystemTime(T + 60_001)
  const person = d.add('joey', '124')
  await d.flush()
  await d.hook('UserPromptSubmit', 'person', { dids: [person] })
  await d.hook('Stop', 'person', { phase: 'final' })
  await d.flush()
  expect(d.offers).toEqual([[cut], [person]])
  d.clear(); await Bun.sleep(0)
  expect(d.offers).toEqual([[cut], [person], [cut]])
  expect(d.texts[2]).toStartWith(accountCutLine)
})

test('WO-204 a Call queued while the menu closes takes precedence; an unknown Call keeps the clear available', async () => {
  const d = await bareRefusal()
  let call: string
  d.env.menu = async () => {
    call ??= d.add('peer', '8')
    return null
  }
  d.clear(); await Bun.sleep(0)
  expect(d.offers).toEqual([])
  expect(d.main.currentGen()?.resume_sent).toBeUndefined()
  d.calls.set('8', 'accepted')
  await d.main.tick()
  expect(d.offers).toEqual([[call!]])
})

function liveMain() {
  const d = daemon(0, 'idle')
  d.wall.walled = false
  return d
}

test('WO-209 a process cut with output waits through a human wall probe, then goes once and closes on a second crash', async () => {
  const d = liveMain()
  const told: string[] = []
  d.env.tellJoey = (text, rule) => { if (rule === 'main-cut') told.push(text) }
  const item = d.add('joey', '半途的工作')
  await d.flush()
  await d.hook('UserPromptSubmit', 'work', { dids: [item] })
  await d.hook('PreToolUse', 'work', { tool_name: 'Bash' })
  await d.hook('SessionEnd', '')
  expect(d.journal.get('msg', item)).toMatchObject({ state: 'queued', cut_by: 'gen_end', output_by: 'hook:PreToolUse', cuts: 1 })
  d.wall.walled = true
  setSystemTime(T + 60_000)
  await d.hook('SessionStart', '', { pid: 124 })
  await d.flush()
  const person = d.add('joey', '新的訊息')
  await d.flush()
  expect(d.offers).toEqual([[item], [person]])
  await d.hook('UserPromptSubmit', 'person', { dids: [person], pid: 124 })
  expect((await d.hook('PostToolUse', 'person', { tool_name: 'Read', pid: 124 })).additionalContext).toBeUndefined()
  await d.hook('Stop', 'person', { phase: 'final', pid: 124 })
  await d.flush()
  expect(d.offers).toHaveLength(2)
  d.clear()
  await Bun.sleep(0)
  expect(d.offers).toEqual([[item], [person], [item]])
  expect(d.texts[2]).toBe('〔這一則你做到一半被打斷了（對話結束）：先看已經做了什麼，接著做沒做完的；已經送出去的回覆和已經做完的動作不要重做。〕\n半途的工作')
  await d.hook('UserPromptSubmit', 'retry', { dids: [item], pid: 124 })
  await d.hook('PreToolUse', 'retry', { tool_name: 'Read', pid: 124 })
  await d.hook('SessionEnd', '', { pid: 124 })
  expect(d.journal.get('msg', item)).toMatchObject({ state: 'done', reason: 'cut_twice', cuts: 2 })
  expect(told).toHaveLength(1)
  expect(told[0]).toMatch(/處理到一半就結束了.*1 則.*「半途的工作」/)
  expect(told[0]).toEndWith('message("ho-cut-' + item + '")')
  await d.hook('SessionStart', '', { pid: 125 })
  await d.main.tick()
  expect(d.offers).toHaveLength(3)
})

test('WO-209 an interrupted item held by 1.59.5 keeps its first cut across upgrade', async () => {
  const d = liveMain(), id = 'old-item'
  d.journal.write('msg', id, 'queued', { kind: 'joey', reason: 'interrupted', cut_by: 'gen_end', cut_at: new Date(T - 1).toISOString(),
    output_by: 'transcript', via: 'tg', notif: { method: 'notifications/claude/channel', params: { content: '舊訊息' } } })
  await d.main.pump()
  expect(d.offers).toEqual([[id]])
  await d.hook('UserPromptSubmit', 'retry', { dids: [id] })
  await d.hook('PreToolUse', 'retry', { tool_name: 'Read' })
  await d.hook('SessionEnd', '')
  expect(d.journal.get('msg', id)).toMatchObject({ state: 'done', reason: 'cut_twice', cuts: 2 })
})

test('WO-209 one close notice groups items from the same crash by whether they had output', async () => {
  const d = liveMain(), told: string[] = []
  d.env.tellJoey = (text, rule) => { if (rule === 'main-cut') told.push(text) }
  d.env.genuineAfter = () => 0
  const transcript = d.journal.path + '.jsonl'
  await d.hook('SessionStart', '', { transcript_path: transcript })
  const first = d.add('joey', '先到')
  await d.flush()
  await d.hook('UserPromptSubmit', 'retry', { dids: [first] })
  const late = d.add('joey', '後到')
  await d.hook('PostToolUse', 'retry', { tool_name: 'Read', ...mainToolUse(transcript) })  // evidence for first, then pulls late
  for (const id of [first, late]) {
    expect(d.journal.get('msg', id)?.state).toBe('bound')
    d.journal.write('msg', id, 'bound', { cuts: 1 })
  }
  await d.hook('SessionEnd', '')
  for (const id of [first, late]) expect(d.journal.get('msg', id)).toMatchObject({ state: 'done', reason: 'cut_twice', cuts: 2 })
  expect(told).toHaveLength(1)
  expect(told[0]!.split('\n')).toEqual([
    expect.stringMatching(/處理到一半就結束了.*1 則.*「先到」/),
    expect.stringMatching(/還沒有任何輸出就結束了.*1 則.*「後到」/),
  ])
  expect(told[0]!.match(/message\("ho-[\w-]+"\)/g)).toEqual(['message("ho-cut-' + first + '")'])
})

test('WO-209 (1,4) a bare turn killed before final Stop gets exactly one line on the next idle stream', async () => {
  const d = liveMain(), meta = { chat_id: 'lanes', user: 'lanes', via: 'lanes', no_reply: 'true' }
  const writes: any[] = []
  d.env.offer = async (n, via, pid) => { writes.push({ n, via, pid }); return true }
  await d.hook('UserPromptSubmit', 'bare')
  setSystemTime(T + 120_000)
  d.env.pidAlive = pid => pid !== 123
  await d.main.tick()
  expect(d.journal.lastMain).toMatchObject({ state: 'gone', cut_turn: { at: T + 120_000, why: 'gen_end' } })
  d.env.streamOpen = () => false
  await d.hook('SessionStart', '', { pid: 124 })
  expect(writes).toBeEmpty()
  d.main.streamOpened(124)
  await d.main.tick()
  expect(writes).toEqual([{ via: 'tg', pid: 124, n: { method: 'notifications/claude/channel', params: {
    content: '上一回合 11:02（台北）被打斷（對話結束），接著做沒做完的；沒有要接的就直接結束這一回合。', meta } } }])
  expect(d.main.currentGen()).toMatchObject({ resume_sent: T + 120_000, resumes: 1 })
  expect(d.journal.rows('msg')).toBeEmpty()
  await d.hook('Stop', 'continued', { pid: 124, phase: 'final' })
  await d.hook('SessionEnd', '', { pid: 124 })
  d.env.streamOpen = () => true
  await d.hook('SessionStart', '', { pid: 125 })
  await d.main.tick()
  expect(writes).toHaveLength(1)
  expect(d.main.currentGen()?.cut_turn).toBeUndefined()
  expect(d.main.currentGen()?.resume_sent).toBeUndefined()
  expect(d.main.currentGen()?.resumes).toBe(1)
})

test('WO-209 (2) an item of an ended turn is re-offered and a digest does not turn a bare prompt into an item turn', async () => {
  for (const kind of ['alert', 'digest'] as const) {
    const d = liveMain(), id = d.main.enqueue(kind, { method: 'notifications/claude/channel', params: { content: 'item' } })
    await d.flush()
    await d.hook('UserPromptSubmit', 'work', { dids: [id] })
    expect(d.journal.get('msg', id)?.state).toBe('bound')
    await d.hook('SessionEnd', '')
    await d.hook('SessionStart', '', { pid: 124 })
    await d.main.tick()
    if (kind === 'alert') {
      expect(d.offers).toEqual([[id], [id]])
      expect(d.main.currentGen()?.cut_turn).toBeUndefined()
    } else {
      expect(d.offers).toEqual([[]])
      expect(d.texts[0]).toContain('（對話結束）')
    }
  }
})

test('WO-209 (3) plutus: a bare account refusal survives death, a keeper clear while gone, and a journal reload', async () => {
  const d = await bareRefusal()
  setSystemTime(T + 600_000)
  await d.hook('SessionEnd', '')
  d.clear()
  const journal = new Journal(d.journal.path)
  journal.load()
  const next = createMain({ ...d.env, journal })
  next.initMain()
  await next.mainEvent({ event: 'SessionStart', session_id: sid, pid: 124 })
  await next.tick()
  expect(d.texts).toEqual([resumeText])
  expect(next.currentGen()).toMatchObject({ state: 'idle', cut_turn: { why: 'rate_limit', at: T }, resume_sent: T, resumes: 1 })
  expect(journal.rows('msg')).toBeEmpty()
})

test('WO-209 (6) a bare model error waits for the item backoff and for program delivery; only an own final Stop rearms', async () => {
  const d = liveMain()
  d.env.wallBackoff = (err, probes) => { expect(err).toBe('overloaded'); expect(probes).toBe(0); return 2000 }
  const fail = (p: string) => d.hook('StopFailure', p, { error: 'overloaded' })
  await fail('bare')
  expect(d.main.currentGen()?.cut_turn).toEqual({ at: T, why: 'overloaded', retry_at: T + 2000 })
  setSystemTime(T + 1999)
  await d.main.tick()
  expect(d.texts).toBeEmpty()
  setSystemTime(T + 2000)
  d.wall.walled = true; d.wall.lastWallMs = T - 120_000  // a person could probe; a program still waits
  await d.main.tick()
  expect(d.texts).toBeEmpty()
  d.clear(); await d.flush()
  expect(d.texts).toEqual([resumeText.replace('打斷', '打斷（模型回應錯誤 overloaded）')])
  await fail('resume')
  await d.hook('Stop', 'subagent', { phase: 'final', sub: true })
  await d.hook('Stop', 'still-open', { phase: 'check' })
  await d.hook('SessionEnd', '')
  await d.hook('SessionStart', '', { pid: 124 })
  setSystemTime(T + 60_000)
  await d.main.tick()
  expect(d.texts).toHaveLength(1)
  expect(d.main.currentGen()).toMatchObject({ resume_sent: T, resumes: 1 })
  await d.hook('Stop', 'good', { pid: 124, phase: 'final' })
  await d.hook('StopFailure', 'new cut', { pid: 124, error: 'overloaded' })
  setSystemTime(T + 62_000)
  await d.main.tick()
  expect(d.texts).toHaveLength(2)
  expect(d.texts[1]).toContain('11:01（台北）被打斷（模型回應錯誤 overloaded）')
  expect(d.main.currentGen()).toMatchObject({ resume_sent: T + 60_000, resumes: 2 })
})

test.each(['Esc', 'asked', 'clear', 'resume', 'new prompt'])('WO-209 (7) %s does not request continuation', async end => {
  const d = liveMain()
  const path = d.journal.path + '.jsonl'
  await d.hook('UserPromptSubmit', 'old', { transcript_path: path })
  if (end === 'Esc') {
    await d.hook('PreToolUse', 'old', { transcript_path: path })
    appendRow(path, interruptRow(sid, 'old'))
    expect(d.main.checkTranscript()).toBe(true)
  }
  else if (end === 'asked') {
    d.main.markEnd('asked')
    await d.hook('SessionEnd', '')
    await d.hook('SessionStart', '', { pid: 124 })
  } else if (end === 'new prompt') await d.hook('UserPromptSubmit', 'new')
  else await d.hook('SessionStart', '', { source: end, session_id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' })
  await d.main.tick()
  expect(d.main.currentGen()?.cut_turn).toBeUndefined()
  expect(d.texts).toBeEmpty()
})

test.each([2, 0, null, 'unreadable'])('WO-209 (8) a gen end snapshots its own background count (%s)', async count => {
  const d = liveMain(), queried: Array<string | null> = []
  d.env.registry = { mainForAdoption: () => null, backgroundAgents: session => {
    queried.push(session)
    if (typeof count === 'string') throw new Error(count)
    return count
  } }
  await d.hook('UserPromptSubmit', 'bare')
  await d.hook('SessionEnd', '')
  expect(queried).toEqual([sid])
  d.env.registry.backgroundAgents = () => 9  // the new gen's count is irrelevant
  await d.hook('SessionStart', '', { pid: 124 })
  await d.flush()
  expect(d.texts).toEqual([resumeText.replace('打斷', '打斷（對話結束）') + (count === 2 ? '當時有 2 個背景工作在跑，重開後已經不在。' : '')])
})

test.each([0, 2])('WO-209 (9) wall-down reports Taipei time and only the %i messages still held', async n => {
  const d = await bareRefusal(), down: string[] = []
  d.env.tellJoey = (text, rule) => { if (rule === 'main-wall-down') down.push(text) }
  for (let i = 0; i < n; i++) d.add('joey', String(i))
  d.main.enqueue('digest', { method: 'notifications/claude/channel', params: {} })
  await d.hook('Stop', 'good', { phase: 'final' })
  expect(down).toHaveLength(1)
  expect(down[0]).toContain('11:00（台北）')
  if (n) expect(down[0]).toContain('保留的 2 則')
  else expect(down[0]).not.toContain('保留')
})

test.each(['refusal', 'final Stop'])('WO-209 counts a successful stream write even if a %s and a gen end arrive before it returns', async edge => {
  const d = await bareRefusal()
  let release!: (ok: boolean) => void
  const writes: string[] = []
  d.env.offer = n => { writes.push((n.params as any).content); return new Promise(resolve => { release = resolve }) }
  d.clear()
  expect(writes).toEqual([resumeText])
  setSystemTime(T + 6000)
  if (edge === 'final Stop') await d.hook('Stop', 'resume', { phase: 'final' })
  await d.hook('StopFailure', 'again', { error: 'server_error' })
  await d.hook('SessionEnd', '')
  release(true)
  await Bun.sleep(0)
  expect(d.journal.lastMain).toMatchObject({ state: 'gone', resumes: 1 })
  await d.hook('SessionStart', '', { pid: 124 })
  const g = d.main.currentGen()!
  if (edge === 'refusal') {
    expect(g).toMatchObject({ cut_turn: { at: T, why: 'rate_limit' }, resume_sent: T })
  } else {
    expect(g.resume_sent).toBeUndefined()
    expect(g.cut_turn).toMatchObject({ at: T + 6000, why: 'server_error' })
    setSystemTime(g.cut_turn.retry_at)
  }
  d.env.offer = async n => { writes.push((n.params as any).content); return true }
  await d.main.tick()
  expect(writes.length).toBe(edge === 'refusal' ? 1 : 2)
  expect(g.resumes).toBe(writes.length)
})

test('WO-209 a reused pid and a journal reload inherit the last registration, including its cleared guard and lifetime total', async () => {
  const d = liveMain()
  await d.hook('UserPromptSubmit', 'bare')
  await d.hook('SessionEnd', '')
  await d.hook('SessionStart', '', { pid: 124 })
  await d.flush()
  await d.hook('Stop', 'finished', { phase: 'final', pid: 124 })
  await d.hook('SessionEnd', '', { pid: 124 })
  await d.hook('SessionStart', '') // pid 123 again, whose earlier turn had a cut
  expect(d.main.currentGen()?.cut_turn).toBeUndefined()
  setSystemTime(T + 60_000)
  await d.hook('UserPromptSubmit', 'another')
  await d.hook('SessionEnd', '')
  const journal = new Journal(d.journal.path)
  journal.load()
  const next = createMain({ ...d.env, journal })
  next.initMain()
  await next.mainEvent({ event: 'SessionStart', pid: 125, session_id: sid })
  await next.tick()
  expect(next.currentGen()).toMatchObject({ cut_turn: { at: T + 60_000 }, resume_sent: T + 60_000, resumes: 2 })
  expect(d.texts).toHaveLength(2)
})

test.each(['SessionEnd', 'StopFailure'])('WO-209 %s log counts the interrupted item without its riding digest', async event => {
  const d = liveMain(), logs: string[] = []
  d.env.log = (_level, text) => logs.push(text)
  d.env.info = () => ({ text: 'digest', fields: {} })
  const id = d.main.enqueue('alert', { method: 'notifications/claude/channel', params: { content: 'work' } })
  await d.flush()
  await d.hook('UserPromptSubmit', 'both', { dids: [id] })
  expect(d.journal.rows('msg', r => r.state === 'bound')).toHaveLength(2)
  await d.hook('PreToolUse', 'both', { tool_name: 'Read' })
  await d.hook(event, 'both', { error: 'server_error' })
  expect(logs.find(l => l.includes('held with interrupted work'))).toMatch(/1 (?:item\(s\) )?held with interrupted work/)
  expect(d.journal.lastMain?.cut_turn).toBeUndefined()
})

test.each(['closed stream', 'last gen gone', 'never registered'])('WO-209 one undelivered episode across two daemon restarts (%s)', async start => {
  const d = daemon(0, start === 'never registered' ? 'offline' : 'idle')
  d.wall.walled = false
  let open = false
  const notices: string[] = []
  d.env.streamOpen = () => open
  d.env.offer = async () => open
  d.env.tellJoey = text => notices.push(text)
  if (start === 'last gen gone') await d.hook('SessionEnd', '')
  const item = d.add('joey', '等待投遞')
  await d.flush()
  const since = T + MAIN_STUCK_MS + 1_000
  setSystemTime(since)
  await d.main.tick(since)
  expect(notices).toHaveLength(0)
  expect(d.journal.rows('main', r => r.undelivered_since === since)).toHaveLength(1)

  const restart = () => {
    const journal = new Journal(d.journal.path)
    journal.load()
    const main = createMain({ ...d.env, journal })
    main.initMain()
    return main
  }
  let main = restart()
  await main.tick()
  setSystemTime((Math.floor(since / 60_000) + 1) * 60_000)
  await main.tick()
  expect(notices).toHaveLength(1)
  expect(notices[0]).toStartWith(start === 'closed stream' ? '主線收不到訊息' : '主線不在')
  await main.mainEvent({ event: 'SessionStart', pid: 124, session_id: sid })
  expect(main.currentGen()).toMatchObject({ state: 'starting', undelivered_since: since })
  main = restart()
  await main.tick()
  expect(notices).toHaveLength(1)
  open = true
  main.streamOpened(124)
  await Bun.sleep(0)
  expect(main.items(r => r.id === item)[0].state).toBe('offered')
  expect(main.currentGen()?.undelivered_since).toBeUndefined()
  await main.mainEvent({ event: 'UserPromptSubmit', pid: 124, session_id: sid, prompt_id: 'take', dids: [item] })
  await main.mainEvent({ event: 'Stop', pid: 124, session_id: sid, prompt_id: 'take', phase: 'final' })
  expect(notices).toHaveLength(2)
  expect(notices[1]).toStartWith('主線接到訊息了')
  main = restart()
  await main.mainEvent({ event: 'SessionStart', pid: 123, session_id: sid })  // reuse an earlier pid
  expect(main.currentGen()?.undelivered_since).toBeUndefined()
  expect(notices).toHaveLength(2)
})

test('WO-209 a silent open turn keeps its in-memory stuck episode', async () => {
  const d = liveMain()
  await d.hook('UserPromptSubmit', 'silent')
  await d.main.tick(T + MAIN_STUCK_MS + 1_000)
  expect(d.notices).toEqual(['main-stuck'])
  expect(d.journal.lastMain?.undelivered_since).toBeUndefined()
  const journal = new Journal(d.journal.path)
  journal.load()
  const main = createMain({ ...d.env, journal })
  main.initMain()
  await main.mainEvent({ event: 'PreToolUse', pid: 123, session_id: sid, prompt_id: 'silent', tool_name: 'Read' })
  expect(d.notices).toEqual(['main-stuck'])
})

test('TG 9676: a resumed turn hits a wall with 40 answered riders and a fresh message', async () => {
  const d = liveMain()
  d.calls.set('42442', 'accepted')
  const old = [d.add('peer', '42442', true), ...Array.from({ length: 38 }, (_, i) => d.add('joey', String(12506 + i), true))]
  old.push(d.add('joey', '12603'))
  await d.flush()
  await d.hook('UserPromptSubmit', 'work', { dids: old })
  await d.hook('PreToolUse', 'work', { tool_name: 'Bash' })
  setSystemTime(T + 3 * 3600_000)
  d.env.pidAlive = pid => pid !== 123
  await d.main.tick()
  for (const id of old) expect(d.journal.get('msg', id)).toMatchObject({ state: 'queued', cut_by: 'gen_end', output_by: 'hook:PreToolUse' })

  const fresh = d.add('joey', '12604')
  await d.hook('SessionStart', '', { pid: 124, source: 'resume' })
  await d.flush()
  expect(d.offers.at(-1)).toEqual([fresh, ...old])
  await d.hook('UserPromptSubmit', 'resume', { pid: 124, dids: d.offers.at(-1) })
  // Only the riders answered during the retry have a delivery receipt.
  for (const id of old) d.journal.write('msg', id, 'bound', { handled_by: id === old[0] ? 'send_to_agent' : 'reply' })
  await d.hook('StopFailure', 'resume', { pid: 124, error: 'rate_limit' })
  await d.client.syncNow(true)
  expect(d.requests.filter(r => r.method === 'PUT').map(r => r.path)).toEqual(['/v1/messages/12604/receipt'])
  expect(d.tap.lastTurn()).toMatchObject({ id: 'resume', outcome: 'failed' })
  const [batch] = d.main.items(r => r.review_ids)
  expect(batch!.review_ids).toEqual(old)
  for (const id of old) expect(d.journal.get('msg', id)).toMatchObject({ state: 'grouped', review: batch!.event })
  expect(d.journal.get('msg', fresh)).toMatchObject({ state: 'queued', wall_blocked: 'resume' })
  expect(d.notices).toEqual(['main-wall-up'])
  setSystemTime(Date.now() + 60_000)
  d.clear(); await d.flush()
  expect(d.offers.slice(2)).toEqual([[fresh, batch!.id]])
})

test('WO-S1: a tool call before a process cut does not settle a failed retry', async () => {
  const d = liveMain(), id = d.add('joey', '100')
  await d.flush()
  await d.hook('UserPromptSubmit', 'first', { dids: [id] })
  await d.hook('PreToolUse', 'first', { tool_name: 'Read' })
  await d.hook('SessionEnd', '')
  await d.hook('SessionStart', '', { pid: 124 })
  await d.flush()
  await d.hook('UserPromptSubmit', 'second', { pid: 124, dids: [id] })
  await d.hook('StopFailure', 'second', { pid: 124, error: 'server_error' })
  expect(d.journal.get('msg', id)).toMatchObject({ state: 'queued', reason: 'stop_failure:server_error', fails: 1 })
  expect(d.journal.get('msg', id)?.fail_retry_at).toBeGreaterThan(Date.now())
  expect(d.notices).toEqual([])
})

test('WO-S1: repeated server errors with tool output keep the retry pause and raise the alarm once at the cap', async () => {
  const error = 'server_error'
  const d = liveMain(), id = d.add('joey', '100')
  const notices: string[] = []
  d.env.tellJoey = (text, rule) => { if (rule === 'main-stuck') notices.push(text) }
  await d.flush()
  async function attempt(prompt: string, failure: string) {
    expect(d.journal.get('msg', id)?.state).toBe('offered')
    await d.hook('UserPromptSubmit', prompt, { dids: [id] })
    await d.hook('PreToolUse', prompt, { tool_name: 'mcp__telegram__react' })
    await d.hook('StopFailure', prompt, { error: failure })
  }
  await attempt('first', 'rate_limit')
  for (let i = 1; i <= MAIN_FAIL_MAX + 1; i++) {
    setSystemTime(Date.now() + 3600_000)
    d.clear()
    await d.flush()
    await attempt('retry-' + i, error)
    expect(d.journal.get('msg', id)).toMatchObject({ reason: 'stop_failure:server_error', fails: i })
    expect(notices).toHaveLength(Number(i >= MAIN_FAIL_MAX))
  }
  await d.flush()
  expect(d.journal.get('msg', id)?.state).toBe('queued')
  setSystemTime(Date.now() + 1800_000)
  await d.flush()
  expect(d.journal.get('msg', id)?.state).toBe('offered')
})

test.each([0, 2])('WO-S1: only %i recent cuts from a 72-row legacy cleanup need review', async recent => {
  const d = liveMain(), logs: string[] = []
  const ids = Array.from({ length: 72 }, (_, i) => 'legacy-' + i)
  for (const [i, id] of ids.entries()) {
    // All 72 closing writes are fresh. The cuts straddle the one-hour boundary.
    const age = i < recent ? [60_000, 3600_000][i]! : 3600_001 + i
    d.journal.write('msg', id, 'done', { kind: 'joey', via: 'tg', reason: 'answered_before_cut',
      cut_at: new Date(T - age).toISOString(), notif: { params: { content: id } } })
  }
  const boot = () => {
    const journal = new Journal(d.journal.path, () => Date.now())
    journal.load()
    const main = createMain({ ...d.env, journal, log: (_, text) => logs.push(text) })
    main.initMain()
    return { journal, main }
  }
  const first = boot()
  const expected = recent ? [ids.slice(0, recent)] : []
  expect(first.main.items(r => r.review_ids).map(r => r.review_ids)).toEqual(expected)
  first.journal.close()
  setSystemTime(T + 2 * 3600_000)
  const { main, journal } = boot()
  const batches = main.items(r => r.review_ids)
  expect(batches.map(r => r.review_ids)).toEqual(expected)
  for (const id of ids.slice(recent)) {
    expect(journal.get('msg', id)).toMatchObject({ state: 'done', reason: 'answered_before_cut', version: 1 })
  }
  expect(logs.filter(s => s.includes('answered_before_cut'))).toEqual([expect.stringContaining(String(72 - recent))])
  await main.pump()
  expect(d.offers.flat()).toEqual(batches.map(r => r.id))
  expect(d.notices).toEqual([])
})

test('WO-S1: process exit groups the interrupted prompt and other bound replies in one review', async () => {
  const d = liveMain()
  d.journal.write('main', '123', 'idle', { interrupted_prompt: 'paused' })
  for (const prompt_id of ['paused', 'other']) {
    const msg = { gen: '123', prompt_id, kind: 'joey', via: 'tg', notif: { params: { content: prompt_id } } }
    d.journal.write('msg', prompt_id, 'bound', { ...msg, handled_by: 'reply' })
    d.journal.write('msg', prompt_id + '-todo', 'bound', msg)
  }
  await d.hook('SessionEnd', '')
  const batches = d.main.items(r => r.review_ids)
  expect(batches.map(r => r.review_ids)).toEqual([['paused', 'other']])
  expect(d.journal.get('msg', 'paused-todo')).toMatchObject({ state: 'queued', reason: 'interrupted' })
  expect(d.journal.get('msg', 'other-todo')).toMatchObject({ state: 'queued', reason: 'gen_end' })
  d.main.finishReview(batches[0]!.event)
  for (const id of ['paused', 'other']) expect(d.journal.get('msg', id)).toMatchObject({ state: 'done', reason: 'handoff_done' })
})

test('WO-S1: upgrade groups only cuts with an explicit target, preserving unknowns and reactions', async () => {
  const d = daemon()
  const wall = { reason: 'stop_failure:rate_limit', wall_gen: '123', waited: 'wall' }
  const cut = { cut_at: new Date(T - 3600_000).toISOString(), cut_by: 'gen_end', output_by: 'transcript', cuts: 1 }
  const msg = { kind: 'joey', via: 'tg', notif: { params: { content: 'message' } } }
  d.journal.write('msg', 'old', 'queued', { ...msg, ...cut, reason: 'interrupted' })
  d.journal.write('msg', 'old', 'bound', { gen: '123', prompt_id: 'resume' })
  d.journal.write('msg', 'old', 'queued', { ...wall, gen: null, prompt_id: null, wall_blocked: 'resume' })
  d.journal.write('msg', 'mesh', 'queued', { ...msg, kind: 'peer', ...cut, ...wall })
  d.journal.write('msg', 'held', 'queued', { ...msg, ...cut, reason: 'interrupted' })
  d.journal.write('msg', 'react', 'queued', { ...msg, ...cut, ...wall, handled_by: 'react' })
  d.journal.write('msg', 'answered', 'queued', { ...msg, ...cut, ...wall, handled_by: 'reply' })
  d.journal.write('msg', 'fresh', 'queued', { ...msg, ...wall, wall_blocked: 'resume' })
  d.journal.write('msg', 'retired', 'done', { ...msg, reason: 'answered_before_cut', handled_by: 'reply' })
  const journal = new Journal(d.journal.path, () => Date.now())
  journal.load()
  const main = createMain({ ...d.env, journal })
  main.initMain()
  const [batch] = main.items(r => r.review_ids)
  expect(batch!.review_ids).toEqual(['answered', 'retired'])
  expect(batch!.notif.params.content).toContain('未存回覆文字')
  main.initMain()
  expect(main.items(r => r.review_ids)).toHaveLength(1)
  expect(journal.get('msg', 'answered')).toMatchObject({ state: 'grouped', review: batch!.event })
  for (const id of ['old', 'mesh', 'held', 'react', 'fresh']) expect(journal.get('msg', id)?.state).toBe('queued')
  expect(d.notices).toEqual([])
  d.wall.walled = false
  d.wall.clearedMs = Date.now()
  await main.pump()
  expect(d.offers.flat().sort()).toEqual(['fresh', 'held', 'mesh', 'old', 'react', batch!.id].sort())
})

test('TG 9392: three walled processes cannot park interrupted work or trigger stuck notices', async () => {
  const d = liveMain(), id = d.add('joey', '9392')
  await d.flush()
  await d.hook('UserPromptSubmit', 'work', { dids: [id] })
  await d.hook('PreToolUse', 'work', { tool_name: 'Read' })
  await d.hook('SessionEnd', '')
  for (const pid of [124, 125, 126, 127]) {
    await d.hook('SessionStart', '', { pid })
    await d.flush()
    expect(d.journal.get('msg', id)).toMatchObject({ state: 'offered', gen: String(pid) })
    const p = 'turn-' + pid
    await d.hook('UserPromptSubmit', p, { pid, dids: [id] })
    if (pid === 127) {
      await d.hook('Stop', p, { pid, phase: 'final' })
      break
    }
    await d.hook('StopFailure', p, { pid, error: 'rate_limit' })
    expect(d.journal.get('msg', id)?.state).toBe('queued')
    await d.hook('SessionEnd', '', { pid })
  }
  expect(d.journal.get('msg', id)).toMatchObject({ state: 'done', received: 'stop' })
  expect(d.journal.get('msg', id)?.fails ?? 0).toBe(0)
  expect(d.notices).toEqual(['main-wall-up', 'main-wall-down'])
})

test('TG 9392: interrupted work goes to a new process even before a stale wall clears', async () => {
  const d = liveMain(), id = d.add('joey', '9393')
  await d.flush()
  await d.hook('UserPromptSubmit', 'work', { dids: [id] })
  await d.hook('PreToolUse', 'work', { tool_name: 'Read' })
  d.wall.walled = true
  await d.hook('StopFailure', 'work', { error: 'rate_limit' })
  await d.flush()
  expect(d.offers).toHaveLength(1)
  await d.hook('SessionEnd', '')
  await d.hook('SessionStart', '', { pid: 124 })
  await d.flush()
  expect(d.offers).toEqual([[id], [id]])
  expect(d.texts[1]).toContain('做到一半')
})

test('TG 9392: a wall refusal cannot announce recovery from a silent turn', async () => {
  const d = liveMain()
  await d.hook('UserPromptSubmit', 'silent')
  await d.main.tick(T + MAIN_STUCK_MS + 1_000)
  expect(d.notices).toEqual(['main-stuck'])
  await d.hook('StopFailure', 'silent', { error: 'billing_error' })
  await d.hook('SessionEnd', '')
  expect(d.notices).toEqual(['main-stuck', 'main-wall-up'])
})

test('TG 9392: a restarted main still at the wall follows up on its stuck alert once', async () => {
  const d = liveMain(), lines: string[] = []
  d.env.tellJoey = (text, rule) => { d.notices.push(rule); lines.push(text) }
  await d.hook('UserPromptSubmit', 'first')
  await d.hook('StopFailure', 'first', { error: 'rate_limit' })
  await d.hook('SessionEnd', '')
  const pid = 124
  await d.hook('SessionStart', '', { pid })
  await d.hook('UserPromptSubmit', 'silent', { pid })
  await d.main.tick(T + MAIN_STUCK_MS + 1_000)
  expect(d.notices).toEqual(['main-wall-up', 'main-stuck'])
  for (let i = 0; i < 2; i++) await d.hook('StopFailure', 'silent', { pid, error: 'rate_limit', reason: 'quota details' })
  expect(d.notices).toEqual(['main-wall-up', 'main-stuck', 'main-stuck-wall'])
  expect(lines[2]).toContain('使用限制')
  expect(lines[2]).not.toMatch(/恢復|解除|quota details|\n/)
  expect(d.main.currentGen()?.state).toBe('walled')
})

test('a person retries after every backoff with one alarm in ten failures', async () => {
  const d = liveMain(), id = d.add('joey', '100')
  const alarms: string[] = []
  d.env.tellJoey = (text, rule) => { if (rule === 'main-stuck') alarms.push(text) }
  await d.flush()
  for (let n = 1; n <= 10; n++) {
    const p = 'turn-' + n
    expect(d.journal.get('msg', id)?.state).toBe('offered')
    await d.hook('UserPromptSubmit', p, { dids: [id] })
    await d.hook('StopFailure', p, { error: 'server_error' })
    const delay = [300_000, 600_000, 1200_000, 1800_000][Math.min(n - 1, 3)]!
    const due = Date.now() + delay
    expect(d.journal.get('msg', id)).toMatchObject({ state:'queued', fail_retry_at:due, fails:n })
    setSystemTime(due-1)
    await d.flush()
    expect(d.journal.get('msg', id)?.state).toBe('queued')
    setSystemTime(due)
    await d.flush()
    expect(d.journal.get('msg', id)).toMatchObject({ state: 'offered', fails: n })
    expect(alarms).toHaveLength(Number(n >= MAIN_FAIL_MAX))
    if (n >= MAIN_FAIL_MAX) expect(alarms[0]).toContain(`交給它 ${MAIN_FAIL_MAX} 次`)
  }
  expect(alarms.join('')).not.toContain('先不再交給它')
})

test.each([false, true])('a personal item from an old cap is neither stranded nor closed (released=%s)', async released => {
  const d = liveMain()
  d.journal.write('msg', 'legacy', 'queued', {
    kind: 'joey', via: 'tg', fails: MAIN_FAIL_MAX, fail_released: released,
    reason: released ? 'stop_failure_released' : 'stop_failure_cap',
    notif: { method: 'notifications/claude/channel', params: { content: 'ask', meta: { chat_id: '44' } } },
  })
  await d.flush()
  expect(d.offers).toEqual([['legacy']])
  await d.hook('UserPromptSubmit', 'old', { dids: ['legacy'] })
  await d.hook('StopFailure', 'old', { error: 'server_error' })
  await d.flush()
  expect(d.offers).toEqual([['legacy']])
  setSystemTime(Date.now() + 1800_000)
  await d.flush()
  expect(d.offers).toEqual([['legacy'], ['legacy']])
  expect(d.notices).toEqual([])

})

test('a fresh person can lead while the failed input waits for its retry time', async () => {
  const d = liveMain(), id = d.add('joey','100')
  await d.flush()
  await d.hook('UserPromptSubmit','old',{ dids:[id] })
  await d.hook('StopFailure','old',{ error:'server_error' })
  const next = d.add('joey','101')
  await d.flush()
  expect(d.offers).toEqual([[id],[next]])
  expect(d.journal.get('msg', id)?.state).toBe('queued')
})
