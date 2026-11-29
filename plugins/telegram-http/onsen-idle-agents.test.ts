import { expect, test } from 'bun:test'
import { composeRecord, programRecord, regions, Since, type ScreenVerdict } from './screen-status.ts'
import { changeKey } from './onsen-observation.ts'
import { SinceTracker, statusLine } from './onsen-visible.ts'
import { pinLine } from './telegram-bridge/agent.ts'
import { Drawer } from './telegram-bridge/outbound.ts'
import { checkObservation } from './test-fixtures/status-v1-check.ts'

const since = Date.parse('2026-11-28T23:12Z'), last = '2026-11-28T23:15:10.000Z'
const idle = { state: 'idle' as const, last_activity_at: last }
const judge: ScreenVerdict = { state: 'idle', by: 'jev', menu: 'none', p: 1 }
const child = { description: '寫 MEXC 只掛單交易程式', last_activity_at: last }
const one = { agents: 1, agent_details: [child] }, none = { agents: 0, agent_details: [] }
const quiet = regions(''), waiting = regions('✻ Waiting for 4 background agents to finish')
const expected = '🟢1️⃣ 閒置（07:12 起）· 子 agent：寫 MEXC 只掛單交易程式（最後動作 07:15）'

test('idle with a quiet screen, a stale positive screen, an unreadable transcript, or no screen reader', () => {
  const sinceMem = new Since()
  const facts = { backgroundAgents: () => one, since: (k: string, v: string) => sinceMem.at(k, v, since), now: since }
  const active = composeRecord(judge, quiet, idle, facts)
  expect(statusLine(active.view, since)).toBe(expected)
  expect(active.view.detail?.judged_by).toBe('jev')
  expect(active.observation.background).toEqual({ agents: 1, shells: 0, tasks: 0, monitors: 0 })
  expect(checkObservation(active.observation)).toEqual([])
  const returned = composeRecord({ ...judge, state: 'idle_background_running' }, waiting, idle, { ...facts, backgroundAgents: () => none })
  expect(statusLine(returned.view, since)).toBe('🟢 閒置（07:12 起）')
  expect(returned.observation.background?.agents).toBe(0)
  expect(returned.observation.sessions[0]?.activity_since).toBe(active.observation.sessions[0]?.activity_since)
  expect(changeKey(active.observation)).not.toBe(changeKey(returned.observation))
  const fallback = composeRecord(judge, waiting, idle, { ...facts, backgroundAgents: () => null })
  expect(fallback.observation.background?.agents).toBe(4)
  expect(statusLine(fallback.view, since)).toBe('🟢4️⃣ 閒置（07:12 起）')
  const program = programRecord(idle, facts)
  expect(statusLine(program.view, since)).toBe(expected)
  expect(program.observation.background).toEqual({ agents: 1, shells: null, tasks: null, monitors: null })
  expect(checkObservation(program.observation)).toEqual([])
  expect(programRecord(idle, { backgroundAgents: () => null }).observation.background).toBeNull()
  const busy = composeRecord({ ...judge, state: 'working' }, waiting, idle, facts)
  expect(busy.view.state).toBe('busy')
  expect(busy.observation.background?.agents).toBe(1)
  expect(busy.view.detail?.background).toEqual({ ...one })
  const offline = programRecord({ state: 'offline' }, { backgroundAgents() { throw Error('read for an offline main') } })
  expect(offline.observation.background).toBeNull()
})

test('the pin lists the first two descriptions and the total, and keeps the other background counts', () => {
  const background = { agents: 3, agent_details: [child, { description: '第二\n項', last_activity_at: null }, { description: '第三項' }], shells: 1, monitors: 2 }
  expect(statusLine({ ...idle, detail: { background } }, since)).toBe('🟢3️⃣ 閒置（07:12 起）：背景還有 1 個 shell、2 個 monitor· 子 agent：寫 MEXC 只掛單交易程式（最後動作 07:15）、第二 項等 3 隻')
})

test('the bridge joins both reports for the actual pinned line, even with a phrase and no main state change', async () => {
  const status = { ...programRecord(idle, { now: since, backgroundAgents: () => one }).observation, phrase: '閒置' }
  const sinceTracker = new SinceTracker({ now: () => since })
  const pins: string[] = [], member = 'kot', calls: string[] = []
  const a = { member, status: new Map(), pinAllowed: () => true, observe(chat: string, st: any) {
    this.status.set(chat, { status: st })
    pins.push(pinLine(st, sinceTracker, since))
  } }
  let nextRead: Promise<void> | undefined, arrived: (() => void) | undefined
  let row: any = { agent: member, state: 'idle', last_activity_at: last, detail: { background: one } }
  const drawer = new Drawer({ now: () => since, log() {}, agentOf: () => a, onsen: { async req(_m: string, path: string, _b: unknown, o: any) {
    expect(o.root).toBe(true)
    calls.push(path)
    arrived?.()
    await nextRead
    return { status: 200, json: { agents: row ? [row] : [] } }
  } } } as any)
  const draw = (st: any) => drawer.enqueue({ type: 'observation', member, chat: '1', at: last, status: st })
  await draw(status)
  await draw({ ...status, background: { ...status.background, agents: 0 } })
  expect(pins).toEqual([expected, '🟢 閒置（07:12 起）'])
  expect(calls).toEqual(['/status?agent=kot'])
  row = { ...row, last_activity_at: new Date(since).toISOString() }
  await draw(status)
  expect(pins.at(-1)).toBe('🟢1️⃣ 閒置（07:12 起）') // an earlier child's name is never borrowed
  row = { ...row, last_activity_at: last }
  await new Promise<void>(resolve => { arrived = resolve })
  await Bun.sleep(0)
  expect(pins.at(-1)).toBe(expected)

  row = { ...row, last_activity_at: new Date(since).toISOString() }
  await draw(status)
  row = { ...row, last_activity_at: last }
  let release!: () => void
  nextRead = new Promise<void>(resolve => { release = resolve })
  await new Promise<void>(resolve => { arrived = resolve }) // the next lookup is in flight
  await draw({ ...status, background: { ...status.background, agents: 0 } })
  release()
  await Bun.sleep(0)
  expect(pins.at(-1)).toBe('🟢 閒置（07:12 起）')
})

test('the foreground text stays after the keycap in every online state, including a wall over an idle main', () => {
  const facts = { backgroundAgents: () => one, now: since }
  const tracker = new SinceTracker({ now: () => since })
  const suffix = '· 子 agent：寫 MEXC 只掛單交易程式（最後動作 07:15）'
  for (const [state, mark] of [['working', '🟡'], ['compacting', '🟡'], ['waiting_for_human', '🟠'],
    ['usage_limit', '🔴'], ['starting', '⚪'], ['interrupted', '🟢']] as const) {
    const verdict: ScreenVerdict = { ...judge, state, menu: state === 'waiting_for_human' ? 'permission' : 'none' }
    const before = composeRecord(verdict, quiet, idle, { now: since })
    const after = composeRecord(verdict, quiet, idle, facts)
    expect(after.observation.background?.agents).toBe(1)
    expect(checkObservation(after.observation)).toEqual([])
    expect(statusLine(after.view, since)).toBe(statusLine(before.view, since).replace(mark, mark + '1️⃣') + suffix)
    const observed = { ...after.observation, background: one }
    expect(pinLine(observed, tracker, since)).toBe(pinLine(before.observation, tracker, since).replace(mark, mark + '1️⃣') + suffix)
  }
  const stuck = programRecord({ state: 'stuck', last_activity_at: last }, facts)
  expect(statusLine(stuck.view, since, since)).toBe('🟡1️⃣ 處理中（07:12 起）：已經 0 分鐘沒動靜' + suffix)
  const wall = programRecord({ state: 'walled', detail: { walled: { until: null } } }, facts)
  expect(pinLine({ ...wall.observation, background: one, phrase: '撞上限' }, tracker, since)).toBe('🔴1️⃣ 撞上限' + suffix)
  for (const presence of ['offline', 'unknown']) {
    const st = { presence, background: one, phrase: '失連' }
    expect(pinLine(st, tracker, since)).toBe('⚫ 失連（07:12 起）')
  }
})

test('counts one through nine have their own keycap, ten and above share 🔟, and only the first two children are listed', () => {
  const keycaps = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟', '🔟']
  for (const [i, keycap] of keycaps.entries()) {
    const agents = i + 1, background = { agents, agent_details: [
      { description: 'A', last_activity_at: last }, { description: 'B', last_activity_at: last }, { description: 'C' }] }
    const body = ' 處理中（07:12 起）：Bash· 子 agent：A（最後動作 07:15）'
    expect(statusLine({ state: 'busy', detail: { tool: { name: 'Bash' }, background } }, since))
      .toBe('🟡' + keycap + body + (agents > 1 ? `、B（最後動作 07:15）等 ${agents} 隻` : ''))
  }
})

test('the bridge fetches activity for a busy pin, preserves the feed phrase and drops both children when they return', async () => {
  const two = { agents: 2, agent_details: [{ description: 'A', last_activity_at: last }, { description: 'B', last_activity_at: last }] }
  const busy = { state: 'busy' as const, last_activity_at: last, detail: { tool: { name: 'Bash' } } }
  const { observation, view } = programRecord(busy, { now: since, backgroundAgents: () => two })
  const tracker = new SinceTracker({ now: () => since }), pins: string[] = []
  const a = { member: 'kot', status: new Map(), pinAllowed: () => true, observe(chat: string, st: any) {
    this.status.set(chat, { status: st })
    pins.push(pinLine(st, tracker, since))
  } }
  let lookups = 0
  const drawer = new Drawer({ agentOf: () => a, now: () => since, log() {}, onsen: { async req() {
    lookups++
    return { status: 200, json: { agents: [{ agent: a.member, ...view }] } }
  } } } as any)
  const draw = (st: any) => drawer.enqueue({ type: 'observation', member: a.member, chat: '1', at: last, status: st })
  const status = { ...observation, phrase: '正在執行 Bash' }
  await draw(status)
  await draw({ ...status, background: none })
  await draw({ ...status, presence: 'offline', phrase: '失連' })
  expect(lookups).toBe(1)
  expect(pins).toEqual(['🟡2️⃣ 正在執行 Bash（07:12 起）· 子 agent：A（最後動作 07:15）、B（最後動作 07:15）等 2 隻',
    '🟡 正在執行 Bash（07:12 起）', '⚫ 失連（07:12 起）'])
})
