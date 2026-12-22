import { afterEach, expect, setSystemTime, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMain, MAIN_STUCK_MS, type ItemKind, type MainEnv } from './lanes-main.ts'
import { Journal } from './lanes-state.ts'

const start = Date.parse('2026-12-16T08:00:00Z')
const nextMinute = (ms: number) => (Math.floor(ms / 60_000) + 1) * 60_000
afterEach(() => setSystemTime())

function bench({ member = 'idle', session = 'cur-sid' } = {}) {
  setSystemTime(start)
  let currentMember = member
  const journal = new Journal(join(mkdtempSync(join(tmpdir(), 'stall-reg-')), 'state.jsonl'), () => Date.now())
  journal.write('main', '22', 'idle', { pid: 22, session_id: session })
  const notices: { text: string; rule: string }[] = []
  const env: MainEnv = {
    agent: 'test', journal, memberState: () => currentMember, pidAlive: () => true, streamOpen: () => true,
    offer: async () => true,
    tellJoey: (text, rule) => notices.push({ text, rule }), done: () => {}, undone: () => {}, info: () => null,
    expectedSession: () => [session, 'new-sid'], genChanged: () => {}, context: () => '', refused: () => {}, log: () => {},
  }
  const main = createMain(env)
  main.initMain()
  const setMember = (m: string) => { currentMember = m }
  const add = (event: string, kind: ItemKind = 'carry', options: Parameters<typeof main.enqueue>[2] = {}) =>
    main.enqueue(kind, { method: 'notifications/claude/channel', params: { content: event } }, { ...options, event })
  const tick = async (now: number) => { setSystemTime(now); await main.tick(now) }
  return { main, journal, env, notices, setMember, add, tick }
}

test('1. stale task_checks targeting a past session are retired on initMain and sessionStart', async () => {
  setSystemTime(start)
  const journal = new Journal(join(mkdtempSync(join(tmpdir(), 'stall-reg-')), 'state.jsonl'), () => Date.now())
  const curSid = '11111111-1111-4111-8111-111111111111'
  const nextSid = '22222222-2222-4222-8222-222222222222'
  const deadSid = '00000000-0000-4000-8000-000000000000'
  journal.write('main', '22', 'idle', { pid: 22, session_id: curSid })
  journal.write('msg', 'm-zombie-1', 'queued', {
    kind: 'carry', via: 'tg', event: 'task-check-old', target: deadSid,
    task_checks: [['29', '2026-12-10T15:50:00Z']],
  })
  const notices: { text: string; rule: string }[] = []
  const env: MainEnv = {
    agent: 'test', journal, memberState: () => 'busy', pidAlive: () => true, streamOpen: () => true,
    offer: async () => false, tellJoey: (text, rule) => notices.push({ text, rule }),
    done: () => {}, undone: () => {}, info: () => null, expectedSession: () => [curSid, nextSid],
    genChanged: () => {}, context: () => '', refused: () => {}, log: () => {},
  }
  const main = createMain(env)
  main.initMain()
  expect(journal.get('msg', 'm-zombie-1')?.state).toBe('done')
  expect(journal.get('msg', 'm-zombie-1')?.reason).toBe('session_ended')

  // Also test sessionStart retiring a task_check from curSid when /clear opens nextSid
  journal.write('msg', 'm-zombie-2', 'queued', {
    kind: 'carry', via: 'tg', event: 'task-check-cur', target: curSid,
    task_checks: [['14', '2026-12-16T08:00:00Z']],
  })
  const res = await main.mainEvent({ event: 'SessionStart', source: 'clear', session_id: nextSid, pid: 22 })
  expect(res.accepted).toBe(true)
  expect(journal.get('msg', 'm-zombie-2')?.state).toBe('done')
  expect(journal.get('msg', 'm-zombie-2')?.reason).toBe('session_ended')

  const later = start + MAIN_STUCK_MS + 5_000
  setSystemTime(later); await main.tick(later)
  setSystemTime(nextMinute(later)); await main.tick(nextMinute(later))
  expect(notices).toEqual([])
})

test('2. target-mismatched item (e.g. renew brief) is reported as target even when screen is busy', async () => {
  const b = bench({ member: 'busy' })
  b.add('renew', 'carry', { target: 'next-main' })
  const t1 = start + MAIN_STUCK_MS + 1_000
  await b.tick(t1)
  await b.tick(nextMinute(t1))
  const sent = b.notices.filter(n => n.rule === 'main-undelivered')
  expect(sent).toHaveLength(1)
  expect(sent[0].text).toBe('有 1 則排著還沒交進主線。路由器保留給指定的主線工作階段，等它登記後再投遞。')
  expect(sent[0].text).not.toContain('沒有任何回合事件')
})

test('3. transient idle+busy right after Stop (< MAIN_STUCK_MS since lastEventAt) does NOT fire 10m stall alarm', async () => {
  const b = bench({ member: 'busy' })
  b.env.offer = async () => false
  b.add('old-item', 'peer')
  // 11 min later, a turn just ended (Stop hook fired 2 seconds ago -> lastEventAt updated)
  const stopAt = start + MAIN_STUCK_MS + 60_000
  setSystemTime(stopAt)
  await b.main.mainEvent({ event: 'UserPromptSubmit', session_id: 'cur-sid', pid: 22, prompt_id: 'p1' })
  await b.main.mainEvent({ event: 'Stop', phase: 'final', session_id: 'cur-sid', pid: 22, prompt_id: 'p1' })
  // 2 seconds after Stop, screen still says busy (e.g., parallel Stop hook blocked Stop)
  await b.tick(stopAt + 2_000)
  await b.tick(nextMinute(stopAt + 2_000))
  expect(b.notices.filter(n => n.rule === 'main-undelivered')).toHaveLength(0)

  // Now if it ACTUALLY stays silent for > MAIN_STUCK_MS with screen busy, it DOES fire!
  const realStuck = stopAt + MAIN_STUCK_MS + 5_000
  await b.tick(realStuck)
  await b.tick(nextMinute(realStuck))
  const sent = b.notices.filter(n => n.rule === 'main-undelivered')
  expect(sent).toHaveLength(1)
  expect(sent[0].text).toBe('主線的畫面顯示在處理中，但 10 分鐘沒有任何回合事件；有 1 件排著還沒交進去。')
})

test('4. delivered() does not ping-pong main-delivered/main-undelivered while stale target item remains queued', async () => {
  const b = bench({ member: 'idle' })
  b.add('renew', 'carry', { target: 'next-main' })
  const t1 = start + MAIN_STUCK_MS + 1_000
  await b.tick(t1)
  await b.tick(nextMinute(t1))
  expect(b.notices.filter(n => n.rule === 'main-undelivered')).toHaveLength(1)

  // Now deliver an unrelated message to main
  const t2 = nextMinute(t1) + 5_000
  setSystemTime(t2)
  b.add('normal-msg', 'joey')
  await Bun.sleep(0)
  await b.tick(t2 + 1_000)
  await b.tick(nextMinute(t2 + 1_000))
  expect(b.notices.filter(n => n.rule === 'main-delivered')).toHaveLength(0)
  expect(b.notices.filter(n => n.rule === 'main-undelivered')).toHaveLength(1)
})
