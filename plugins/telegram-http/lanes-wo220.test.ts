import { afterEach, expect, setSystemTime, test } from 'bun:test'
import { copyFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { __setMainStuckMs, batchWaitMs, createMain, MAIN_STUCK_MS, type ItemKind, type MainEnv } from './lanes-main.ts'
import { Journal } from './lanes-state.ts'
import { hhmmTaipei } from './usage-wall.ts'

const start = Date.parse('2026-11-28T05:38:00Z')
const alarm = start + MAIN_STUCK_MS + 1000
const nextMinute = (ms: number) => (Math.floor(ms / 60_000) + 1) * 60_000
afterEach(() => setSystemTime())

function bench({ registered = true, member = 'idle', stream = true } = {}) {
  setSystemTime(start)
  const journal = new Journal(join(mkdtempSync(join(tmpdir(), 'wo220-')), 'state.jsonl'), () => Date.now())
  if (registered) journal.write('main', '22', 'idle', { pid: 22, session_id: 'main' })
  const notices: { text: string; rule: string }[] = []
  const env: MainEnv = {
    agent: 'test', journal, memberState: () => member, pidAlive: () => true, streamOpen: () => stream, offer: async () => false,
    tellJoey: (text, rule) => notices.push({ text, rule }), done: () => {}, undone: () => {}, info: () => null,
    expectedSession: () => ['main'], genChanged: () => {}, context: () => '', refused: () => {}, log: () => {},
    nextLaneProbe: () => Date.parse('2026-11-28T05:58:14Z'),
  }
  const main = createMain(env)
  main.initMain()
  const add = (event: string, kind: ItemKind = 'peer', options: Parameters<typeof main.enqueue>[2] = {}) =>
    main.enqueue(kind, { method: 'notifications/claude/channel', params: { content: event } }, { ...options, event })
  const tick = async (now: number) => { setSystemTime(now); await main.tick(now) }
  const notice = async (at = alarm) => {
    await Bun.sleep(0)
    await tick(at)
    await tick(nextMinute(at))
    const sent = notices.filter(n => n.rule === 'main-undelivered')
    expect(sent).toHaveLength(1)
    return sent[0].text
  }
  return { main, journal, env, notices, add, tick, notice }
}

test('an unregistered main reports the queue size and oldest wait', async () => {
  const b = bench({ registered: false })
  b.add('one'); b.add('two')
  expect(await b.notice()).toBe('主線不在：現在沒有登記中的主線，2 則訊息等它（最久的等了 11 分鐘）。警報和同事的事由車道照常處理；主線一登記我就交給它並告訴你。')
})

test.each(['busy', 'stuck'])('the screen shows %s while the hook has no turn', async member => {
  const b = bench({ member, stream: false })
  b.add('one')
  expect(await b.notice()).toBe('主線的畫面顯示在處理中，但 10 分鐘沒有任何回合事件；有 1 件排著還沒交進去。')
})

test('a rate-limited event queued for its lane retry, with the main idle and connected', async () => {
  const b = bench()
  b.journal.write('run', 'r3', 'exited', { event: '14064', lane: 'reflex.144', reason: 'wall:rate_limit' })
  b.journal.write('run', 'r4', 'queued', { event: '14064', lane: 'reflex.144' })
  b.add('14064')
  const text = await b.notice()
  expect(text).toBe('分身撞上限，1 則已排回分身佇列。路由器預定在 13:58（台北）從佇列挑一件重試。')
  expect(text).not.toContain('通道沒有開')
})

test('a handed-over event reports its present owner, including an event that rode the rate-limited run', async () => {
  const b = bench()
  b.journal.write('run', 'r3', 'queued', { event: 'lead', lane: 'reflex.144' })
  b.journal.write('run', 'rider-queue', 'queued', { event: 'rider', lane: 'reflex.144' })
  b.journal.write('run', 'rider-queue', 'exited', { reason: 'merged', into: 'lead' })
  b.journal.write('run', 'r3', 'exited', { event: 'lead', extra: [{ id: 'rider' }], lane: 'reflex.144', reason: 'wall:rate_limit' })
  b.add('rider', 'handoff')
  expect(await b.notice()).toBe('分身撞上限，1 則已交由主線接手，目前仍在主線的投遞佇列。')
})

test('an exited run followed only by a main queue item reports the hand-over without promising a lane retry', async () => {
  const b = bench()
  b.journal.write('run', 'r3', 'exited', { event: '14064', lane: 'reflex.144', reason: 'wall:rate_limit' })
  b.add('14064')
  expect(await b.notice()).toBe('分身撞上限，1 則已交由主線接手，目前仍在主線的投遞佇列。')
})

test('a completed hand-over also names a verified closed main stream', async () => {
  const b = bench({ stream: false })
  b.journal.write('run', 'r3', 'exited', { event: '14064', lane: 'reflex.144', reason: 'wall:rate_limit' })
  b.add('14064', 'handoff')
  expect(await b.notice()).toBe('分身撞上限，1 則已交由主線接手，但主線的訊息通道沒有開，最久的等了 11 分鐘。')
})

test('a lane retry waiting for an external clear gives no invented probe time', async () => {
  const b = bench()
  b.env.nextLaneProbe = () => undefined
  b.journal.write('run', 'r3', 'exited', { event: 'lead', steered: [{ id: 'reply' }], lane: 'reflex.144', reason: 'wall:rate_limit' })
  b.journal.write('run', 'r4', 'queued', { event: 'lead', steered: [{ id: 'reply' }], lane: 'reflex.144' })
  b.add('reply')
  expect(await b.notice()).toBe('分身撞上限，1 則已排回分身佇列。路由器保留這些訊息，等分身重試。')
})

test('only a confirmed closed transport gets the channel sentence', async () => {
  const b = bench({ stream: false })
  b.add('tg', 'joey')
  expect(await b.notice()).toContain('它的訊息通道沒有開，最久的等了 11 分鐘')
})

test('a renew brief waits for its designated session even when the current session has a closed stream', async () => {
  const b = bench({ stream: false })
  b.add('renew', 'carry', { target: 'next-main' })
  expect(await b.notice()).toBe('有 1 則排著還沒交進主線。路由器保留給指定的主線工作階段，等它登記後再投遞。')
})

test.each([true, false])('an unsuccessful inbox write with the Telegram stream open=%s reports the queue', async stream => {
  const b = bench({ stream })
  b.journal.write('run', 'r1', 'exited', { event: 'other', lane: 'reflex.144', reason: 'wall:rate_limit' })
  b.journal.write('run', 'r2', 'exited', { event: 'current', lane: 'reflex.145', reason: 'wall:rate_limit' })
  b.journal.write('run', 'r3', 'exited', { event: 'current', lane: 'reflex.145', reason: 'normal' })
  b.add('current', 'handoff', { via: 'inbox' })
  expect(await b.notice()).toBe('有 1 則排著還沒交進主線。路由器已保留訊息，下次檢查佇列時會再確認能否投遞。')
})

test('a due batch leads one offer with younger riders and no undelivered or recovery push', async () => {
  const b = bench(), offers: string[] = []
  b.env.offer = async notif => { offers.push((notif.params as { content: string }).content); return true }
  const first = b.add('14063', 'peer', { batched: true })
  await b.tick(alarm)
  const second = b.add('second', 'peer', { batched: true })
  const due = start + batchWaitMs()
  await b.tick(due - 1)
  expect(offers).toBeEmpty()
  await b.tick(due)
  expect(offers).toHaveLength(1)
  for (const [id, text] of [[first, '14063'], [second, 'second']]) {
    expect(b.journal.get('msg', id)?.state).toBe('offered')
    expect(offers[0]).toContain(text)
  }
  await b.tick(nextMinute(due))
  expect(b.notices).toBeEmpty()
})

test('Chiron’s due batch 14063 does not mask or add to the rate-limited retry of 14064', async () => {
  const b = bench()
  b.journal.write('run', 'r3', 'exited', { event: '14064', lane: 'reflex.144', reason: 'wall:rate_limit' })
  b.journal.write('run', 'r4', 'queued', { event: '14064', lane: 'reflex.144' })
  b.add('14063', 'peer', { batched: true })
  b.add('14064', 'peer', { batched: true })
  expect(await b.notice(start + batchWaitMs())).toBe('分身撞上限，1 則已排回分身佇列。路由器保留這些訊息，等分身重試。')
})

test('a batch that reached the main before its own rate limit creates no undelivered episode', async () => {
  const b = bench()
  const id = b.add('14063', 'peer', { batched: true })
  b.env.offer = async () => true
  const due = start + batchWaitMs() + 1
  await Bun.sleep(0)
  await b.tick(due)
  const prompt = { pid: 22, session_id: 'main', prompt_id: 'p' }
  await b.main.mainEvent({ ...prompt, event: 'UserPromptSubmit', dids: [id] })
  await b.main.mainEvent({ ...prompt, event: 'StopFailure', error: 'rate_limit' })
  expect(b.journal.get('msg', id)).toMatchObject({ state: 'queued', reason: 'stop_failure:rate_limit' })
  await b.tick(nextMinute(due))
  const notices = b.notices.filter(n => n.rule === 'main-undelivered' || n.rule === 'main-delivered')
  expect(notices).toBeEmpty()
})

test('replaying a pending batch-only notice from 1.59.26 dispatches quietly', async () => {
  const b = bench()
  const id = b.add('batch from the previous daemon', 'peer', { batched: true })
  const due = start + batchWaitMs()
  b.journal.write('main', '22', 'idle', { undelivered_since: due, undelivered_notice: { at: due, items: [{ id, since: start, reason: 'batch' }] } })
  const journal = new Journal(b.journal.path)
  journal.load()
  const main = createMain({ ...b.env, journal, offer: async () => true })
  main.initMain()
  setSystemTime(nextMinute(due))
  await main.tick()
  expect(journal.get('msg', id)?.state).toBe('offered')
  expect(journal.get('main', '22')?.undelivered_since).toBeUndefined()
  expect(b.notices).toBeEmpty()
})

test('three items arriving on different ticks of the same minute produce one notice with three unique items', async () => {
  const b = bench({ registered: false })
  b.add('one')
  await b.tick(alarm)
  setSystemTime(alarm + 15_000)
  b.add('two')
  await b.tick(alarm + 20_000)
  await b.tick(alarm + 25_000)
  setSystemTime(nextMinute(alarm) - 1)
  b.add('three') // after the last tick inside the minute
  expect(b.notices).toBeEmpty()
  await b.tick(nextMinute(alarm))
  await b.tick(nextMinute(alarm) + 65_000)
  expect(b.notices.map(n => n.rule)).toEqual(['main-undelivered'])
  expect(b.notices[0].text).toContain('3 則訊息等它')
})

test('three separate waits that recover in one minute survive a restart and include the recoveries in one push', async () => {
  const b = bench(), original = MAIN_STUCK_MS
  let main = b.main
  __setMainStuckMs(1000)
  try {
    for (const i of [0, 1, 2]) {
      const at = start + i * 15_000
      setSystemTime(at)
      b.env.offer = async () => false
      b.env.streamOpen = () => i === 0
      const id = main.enqueue('joey', { method: 'notifications/claude/channel', params: { content: String(i) } })
      await Bun.sleep(0)
      setSystemTime(at + 2000)
      await main.tick()
      b.env.streamOpen = () => true
      b.env.offer = async () => true
      await main.pump()
      const prompt = { pid: 22, prompt_id: String(i), session_id: 'main' }
      await main.mainEvent({ ...prompt, event: 'UserPromptSubmit', dids: [id] })
      await main.mainEvent({ ...prompt, event: 'Stop', phase: 'final' })
      if (i === 0) {
        const journal = new Journal(b.journal.path, () => Date.now())
        journal.load()
        main = createMain({ ...b.env, journal, offer: (...args) => b.env.offer(...args), streamOpen: pid => b.env.streamOpen(pid) })
        main.initMain()
      }
    }
    expect(b.notices).toBeEmpty()
    setSystemTime(nextMinute(start))
    await main.tick()
    await main.tick()
    expect(b.notices.map(n => n.rule)).toEqual(['main-undelivered'])
    const text = b.notices[0].text
    expect(text).toContain('共有 3 則')
    expect(text).toContain('有 1 則排著還沒交進主線')
    expect(text).toContain('2 則訊息送不進主線（它的訊息通道沒有開')
    expect(text).toEndWith('這批已有 3 則送進主線。')

    b.env.offer = async () => false
    main.enqueue('peer', { method: 'notifications/claude/channel', params: {} })
    await Bun.sleep(0)
    setSystemTime(start + 62_000)
    await main.tick()
    setSystemTime(start + 120_000)
    await main.tick()
    expect(b.notices.map(n => n.rule)).toEqual(['main-undelivered', 'main-undelivered'])
    expect(b.notices[1].text).toContain('有 1 則排著')
  } finally { __setMainStuckMs(original) }
})

test('a 429 from a real lane process requeues the event and tells Joey the scheduled probe with no main hand-over', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wo220-retry-'))
  const bin = join(dir, 'rate-limit.sh')
  writeFileSync(bin, `#!/bin/sh
echo '{"type":"result","is_error":true,"terminal_reason":"api_error","api_error_status":429}'
exit 1
`, { mode: 0o755 })
  copyFileSync(join(import.meta.dir, 'lanes-router.fleet.json'), join(dir, 'router.json'))
  const L = await import('./lanes.ts?wo220-lane') as typeof import('./lanes.ts')
  const oldDir = process.env.LANES_DIR, oldBin = L.__setClaudeBin(bin)
  process.env.LANES_DIR = dir
  try {
    const sent: string[] = []
    L.lanesInit({ role: 'tg', agent: 'test', workspaceDir: dir, transcriptDir: dir, httpPort: 0,
      authOk: () => false, registryNames: () => ['eve'], mainStatus: () => ({ state: 'idle' }), log: () => {},
      streamOpen: () => true, notifySession: async () => true, joeyChatId: () => '1', sendBot: async (_chat, text) => sent.push(text) })
    L.__setMainConnected('main')
    const event = 'mesh-14064'
    const route = await L.routeEvent({ id: event, source: 'mesh', from: 'eve', line: 'call', verified: true,
      text: '請確認本次測試', meta: {}, notif: { method: 'notifications/claude/channel', params: {} } })
    expect(route.target).toBe('lane')
    for (let i = 0; i < 200 && !L.__lanesState().wall; i++) await Bun.sleep(10)
    const runs = L.__journal().rows('run', r => r.event === event)
    expect(runs.map(r => [r.state, r.reason])).toEqual([['exited', 'wall:rate_limit'], ['queued', undefined]])
    const at = L.__lanesState().wall!.probe_at
    expect(sent.filter(t => t.includes('分身撞上限'))).toHaveLength(1)
    expect(sent.join('\n')).toContain(`分身撞上限，1 則已排回分身佇列。路由器預定在 ${hhmmTaipei(at)}（台北）從佇列挑一件重試。`)
    expect(sent.join('\n')).not.toContain('通道沒有開')
    expect(L.__main().items(r => r.event === event)).toBeEmpty()
  } finally {
    L.__setClaudeBin(oldBin)
    if (oldDir === undefined) delete process.env.LANES_DIR; else process.env.LANES_DIR = oldDir
  }
})
