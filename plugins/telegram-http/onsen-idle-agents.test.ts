import { BackgroundAgents } from './background-agents.ts'
import { ObservationAccepts } from './onsen-accepts.ts'
import { memberLine, memberView } from './watch-view.ts'
import { expect, test } from 'bun:test'
import { composeRecord, programRecord, regions, Since, type ScreenVerdict } from './screen-status.ts'
import { changeKey } from './onsen-observation.ts'
import { SinceTracker, statusLine } from './onsen-visible.ts'
import { Agent, pinLine } from './telegram-bridge/agent.ts'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Bridge, configFromEnv } from './telegram-bridge/telegram-bridge.ts'
import { Drawer } from './telegram-bridge/outbound.ts'
import { checkObservation } from './test-fixtures/status-v1-check.ts'

const since = Date.parse('2026-11-28T23:12Z'), last = '2026-11-28T23:15:10.000Z'
const idle = { state: 'idle' as const, last_activity_at: last }
const judge: ScreenVerdict = { state: 'idle', by: 'jev', menu: 'none', p: 1 }
const child = { description: '寫 MEXC 只掛單交易程式', last_activity_at: last }
const one = { agents: 1, agent_details: [child] }, none = { agents: 0, agent_details: [] }
const quiet = regions(''), waiting = regions('✻ Waiting for 4 background agents to finish')
const expected = '🟢1️⃣ 閒置（07:12 起）· 子 agent：寫 MEXC 只掛單交易程式（最後動作 07:15）'
const workingPin = '🟡1️⃣ 子 agent 1 支在跑（07:12 起）· 子 agent：寫 MEXC 只掛單交易程式（最後動作 07:15）'

test('idle with a quiet screen, a stale positive screen, an unreadable transcript, or no screen reader', () => {
  const sinceMem = new Since()
  const facts = { backgroundAgents: () => one, since: (k: string, v: string) => sinceMem.at(k, v, since), now: since }
  const active = composeRecord(judge, quiet, idle, facts)
  expect(statusLine(active.view, since, since)).toBe(expected)
  expect(active.view.detail?.judged_by).toBe('jev')
  expect(active.observation.background).toEqual({ ...one, shells: 0, tasks: 0, monitors: 0 })
  expect(checkObservation(active.observation)).toEqual([])
  const returned = composeRecord({ ...judge, state: 'idle_background_running' }, waiting, idle, { ...facts, backgroundAgents: () => none })
  expect(statusLine(returned.view, since, since)).toBe('🟢 閒置（07:12 起）')
  expect(returned.observation.background).toEqual({ agents: 0, shells: 0, tasks: 0, monitors: 0 })
  expect(returned.observation.sessions[0]?.activity_since).toBe(active.observation.sessions[0]?.activity_since)
  expect(changeKey(active.observation)).not.toBe(changeKey(returned.observation))
  const fallback = composeRecord(judge, waiting, idle, { ...facts, backgroundAgents: () => null })
  expect(fallback.observation.background?.agents).toBe(4)
  expect(statusLine(fallback.view, since, since)).toBe('🟢4️⃣ 閒置（07:12 起）')
  const program = programRecord(idle, facts)
  expect(statusLine(program.view, since, since)).toBe(expected)
  expect(program.observation.background).toEqual({ ...one, shells: null, tasks: null, monitors: null, screen_reason: 'screen_unconfigured' })
  expect(checkObservation(program.observation)).toEqual([])
  expect(programRecord(idle, { backgroundAgents: () => null }).observation.background?.agents_reason).toBe('session_unknown')
  const busy = composeRecord({ ...judge, state: 'working' }, waiting, idle, facts)
  expect(busy.view.state).toBe('busy')
  expect(busy.observation.background?.agents).toBe(1)
  expect(busy.view.detail?.background).toEqual({ ...one, shells: 0, tasks: 0, monitors: 0 })
  expect(statusLine(busy.view, since, since)).toContain('等 1 隻子 agent')
  const offline = programRecord({ state: 'offline' }, { backgroundAgents() { throw Error('read for an offline main') } })
  expect(offline.observation.background).toBeNull()
})

test('the pin lists the first two descriptions and the total, and keeps the other background counts', () => {
  const background = { agents: 3, agent_details: [child, { description: '第二\n項', last_activity_at: null }, { description: '第三項' }], shells: 1, monitors: 2 }
  expect(statusLine({ ...idle, detail: { background } }, since, since)).toBe('🟢3️⃣ 閒置（07:12 起）：背景還有 1 個 shell、2 個 monitor· 子 agent：寫 MEXC 只掛單交易程式（最後動作 07:15）、第二 項等 3 隻')
})

test('the generic screen task count can stay positive across an agent handback', () => {
  const rule = '─'.repeat(80)
  const screen = regions([rule, '❯ ', rule, '⏵⏵ bypass permissions on · 3 background tasks · ctrl+t to show tasks'].join('\n'))
  for (const summary of [one, none]) {
    const { observation } = composeRecord(judge, screen, idle, { now: since, backgroundAgents: () => summary })
    expect(observation.background?.tasks).toBe(3)
    expect(observation.background?.agents).toBe(summary.agents)
    expect(pinLine(observation, new SinceTracker({ now: () => since }), since)).toStartWith(summary.agents ? '🟡1️⃣ 子 agent 1 支在跑' : '🟢 閒置')
  }
})

test('one observation owns the names, times and phrase; only changed text edits the same silent pin', async () => {
  let now = since, lookups = 0, lookupStatus = 200
  const dir = mkdtempSync(join(tmpdir(), 'pin-observation-'))
  writeFileSync(join(dir, 'access.json'), JSON.stringify({ dmPolicy: 'allowlist', allowFrom: ['1'], groups: {}, pending: {} }))
  const calls: { method: string; body: any }[] = []
  const bot = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const method = String(input).split('/').pop()!
    calls.push({ method, body: JSON.parse(String(init?.body)) })
    const result = method === 'sendMessage' ? { message_id: 57 } : method === 'getChat' ? { pinned_message: { message_id: 57 } } : true
    return Response.json({ ok: true, result })
  }, fetch)
  const a = new Agent('kot', dir, 'test', { token: '1:local', mtime: 0 }, { bridgeDir: dir,
    tgOptions: { apiRoot: 'http://127.0.0.1', fetch: bot }, now: () => now, log() {} })
  const drawer = new Drawer({ agentOf: () => a, log() {}, now: () => now, onsen: { async req() {
    lookups++
    return { status: lookupStatus, json: { agents: [{ agent: 'kot', ...idle, detail: { background: one } }] } }
  } } } as any)
  const snap = (description: string, at = last) => ({ ...programRecord(idle, { now: since, backgroundAgents: () => ({
    agents: 1, agent_details: [{ description, last_activity_at: at }] }) }).observation, phrase: '主對話已完成上一輪' })
  const draw = async (status: any) => {
    now += 6000
    await drawer.enqueue({ type: 'observation', member: 'kot', chat: '1', at: new Date(now).toISOString(), status })
    await Bun.sleep(0)
  }
  const edits = () => calls.filter(c => c.method === 'editMessageText')
  try {
    const first = snap('A'), second = snap('B')
    expect(changeKey(first)).not.toBe(changeKey(second))
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    // A slow status endpoint must not hold the next item in this chat's queue.
    const stalled = new Drawer({ agentOf: () => a, now: () => now, log() {}, onsen: { req: () => held } } as any)
    const queued = stalled.enqueue({ type: 'observation', member: 'kot', chat: '1', at: last, status: first })
    const next = stalled.lane('kot:1', async () => {})
    try { expect(await Promise.race([next.then(() => true), Bun.sleep(25).then(() => false)])).toBe(true) }
    finally { release(); await queued }
    await draw(first)
    expect(calls.map(c => c.method)).toEqual(['sendMessage', 'pinChatMessage'])
    expect(calls.every(c => c.body.disable_notification === true)).toBe(true)
    expect(calls[0]!.body.text).toBe('🟡1️⃣ 子 agent 1 支在跑（07:12 起）· 子 agent：A（最後動作 07:15）')
    await draw(second)
    expect(edits().map(c => c.body.text)).toEqual(['🟡1️⃣ 子 agent 1 支在跑（07:12 起）· 子 agent：B（最後動作 07:15）'])
    lookupStatus = 503
    await draw(snap('B', '2026-11-28T23:15:59Z'))
    lookupStatus = 200
    await draw(second)
    expect(edits()).toHaveLength(1)
    await draw(snap('B', '2026-11-28T23:16:00Z'))
    expect(edits().at(-1)?.body.text).toContain('B（最後動作 07:16）')
    await draw({ ...second, background: { ...second.background, ...none } })
    expect(edits().at(-1)?.body.text).toBe('🟢 主對話已完成上一輪（07:12 起）')
    expect(edits().map(c => c.body.message_id)).toEqual([57, 57, 57])
    await a.pin().dismiss('1')
    const afterDismiss = calls.length
    await draw(first)
    expect(calls.length).toBe(afterDismiss)
    for (const chat of ['2', '-1001']) {
      await drawer.enqueue({ type: 'observation', member: 'kot', chat, at: new Date(now).toISOString(), status: first })
    }
    expect(calls.length).toBe(afterDismiss)
    expect(lookups).toBe(0)
  } finally { a.stop(); rmSync(dir, { recursive: true, force: true }) }
})

test('the bridge shows children working over an idle main and preserves an active foreground or a wall', () => {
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
    expect(statusLine(after.view, since, since)).toBe(statusLine(before.view, since, since).replace(mark, mark + '1️⃣') + suffix)
    const observed = after.observation
    // An interrupted turn leaves the main idle. The bridge still has a running child to show.
    expect(pinLine(observed, tracker, since)).toBe(state === 'interrupted' ? workingPin
      : pinLine(before.observation, tracker, since).replace(mark, mark + '1️⃣') + suffix)
  }
  const stuck = programRecord({ state: 'stuck', last_activity_at: last }, facts)
  expect(statusLine(stuck.view, since, since, since)).toBe('🟡1️⃣ 處理中（07:12 起）：已經 0 分鐘沒動靜' + suffix)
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
    expect(statusLine({ state: 'busy', detail: { tool: { name: 'Bash' }, background } }, since, since))
      .toBe('🟡' + keycap + body + (agents > 1 ? '、B（最後動作 07:15）' : '') + (agents > 2 ? `等 ${agents} 隻` : ''))
  }
})

test('the bridge reads one observation for a busy pin, preserves the feed phrase and drops both children when they return', async () => {
  const two = { agents: 2, agent_details: [{ description: 'A', last_activity_at: last }, { description: 'B', last_activity_at: last }] }
  const busy = { state: 'busy' as const, last_activity_at: last, detail: { tool: { name: 'Bash' } } }
  const { observation } = programRecord(busy, { now: since, backgroundAgents: () => two })
  const tracker = new SinceTracker({ now: () => since }), pins: string[] = []
  const a = { member: 'kot', status: new Map(), pinAllowed: () => true, observe(chat: string, st: any) {
    this.status.set(chat, { status: st })
    pins.push(pinLine(st, tracker, since))
  } }
  let lookups = 0
  const drawer = new Drawer({ agentOf: () => a, now: () => since, log() {}, onsen: { async req() {
    lookups++
    throw Error('unexpected status lookup')
  } } } as any)
  const draw = (st: any) => drawer.enqueue({ type: 'observation', member: a.member, chat: '1', at: last, status: st })
  const status = { ...observation, phrase: '正在執行 Bash' }
  await draw(status)
  await draw({ ...status, background: none })
  await draw({ ...status, presence: 'offline', phrase: '失連' })
  expect(lookups).toBe(0)
  expect(pins).toEqual(['🟡2️⃣ 正在執行 Bash（07:12 起）· 子 agent：A（最後動作 07:15）、B（最後動作 07:15）',
    '🟡 正在執行 Bash（07:12 起）', '⚫ 失連（07:12 起）'])
})

test('the bridge feed recovers from an HTTP 503 without editing an unchanged pin', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-feed-recovery-'))
  writeFileSync(join(dir, 'access.json'), JSON.stringify({ dmPolicy: 'allowlist', allowFrom: ['1'], groups: {}, pending: {} }))
  const { observation } = programRecord(idle, { now: since, backgroundAgents: () => one })
  const methods: string[] = [], answers: number[] = []
  let now = since, bridge: Bridge
  const local = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    const path = new URL(req.url).pathname
    if (path === '/v1/bridge/feed') {
      now += 6000
      const seq = answers.length + 1
      answers.push(seq === 2 ? 503 : 200)
      if (seq === 2) return Response.json({}, { status: 503 })
      if (seq >= 4) { bridge.running = false; return Response.json({ items: [] }) }
      const at = new Date(now).toISOString()
      return Response.json({ next: String(seq), items: [{ type: 'observation', seq, member: 'kot', chat: '1', at,
        status: { ...observation, reported_at: at } }] })
    }
    methods.push(path.split('/').pop()!)
    return Response.json({ ok: true, result: path.endsWith('/sendMessage') ? { message_id: 57 } : true })
  } })
  const base = 'http://127.0.0.1:' + local.port
  try {
    bridge = new Bridge(configFromEnv({ HOME: dir, TELEGRAM_BRIDGE_MACHINE: 'test', ONSEN_BASE: base,
      TELEGRAM_BRIDGE_STATE_DIR: dir, TELEGRAM_API_ROOT: base }), { now: () => now, log() {} })
    bridge.onsen.token = () => 'loopback-test'
    const a = new Agent('kot', dir, 'test', { token: '1:local', mtime: 0 }, { bridgeDir: dir, tgOptions: { apiRoot: base }, now: () => now, log() {} })
    bridge.agents.set('kot', a)
    bridge.registered = bridge.running = true
    await bridge.feedLoop()
    expect(answers).toEqual([200, 503, 200, 200])
    expect(bridge.stats.feed_errors).toBe(1)
    expect(bridge.stats.feed_items).toBe(2)
    expect(methods).toEqual(['sendMessage', 'pinChatMessage'])
    expect(a.pin().view()['1']?.text).toBe(workingPin)
    await bridge.stop()
  } finally { local.stop(true); rmSync(dir, { recursive: true, force: true }) }
})

test('watch explains missing inputs separately and preserves a measured zero on every verdict', () => {
  const dir = mkdtempSync(join(tmpdir(), 'watch-counts-')), reader = new BackgroundAgents()
  const facts = { session_id: 'main', backgroundAgents: () => reader.read(dir, 'main'), backgroundReason: () => reader.unavailable }
  const line = (observation: object) => memberLine(memberView({ id: 'kot', observation }, since, false), since)
  try {
    const missing = programRecord(idle, facts)
    expect(missing.view.detail?.background).toMatchObject({ agents: null, agents_reason: 'transcript_missing', screen_reason: 'screen_unconfigured' })
    expect(line(missing.observation)).toContain('子 agent：沒找到主對話紀錄')
    expect(line(missing.observation)).toContain('未設定主對話畫面')
    const accepts = new ObservationAccepts()
    expect(accepts.forWire(missing.observation).background).not.toHaveProperty('agents_reason')
    accepts.replace(['background.reasons'])
    expect(accepts.forWire(missing.observation).background?.agents_reason).toBe('transcript_missing')
    writeFileSync(join(dir, 'main.jsonl'), 'bad\n')
    expect(line(programRecord(idle, facts).observation)).toContain('無法讀取主對話紀錄')
    writeFileSync(join(dir, 'main.jsonl'), '')
    const empty = programRecord(idle, facts)
    expect(line(empty.observation)).toContain('子 agent 0 執行／0 異常')
    expect(empty.view.detail?.background).toMatchObject({ agents: 0, shells: null, agent_details: [] })
    const screen = { ...quiet, counted_by_program: { running_agents: 3, shells: 10, monitors: 0, background_tasks: 0 } }
    for (const state of ['idle','working','idle_background_running'] as const) {
      const record = composeRecord({ ...judge, state }, screen, idle, facts)
      expect(record.view.detail?.background).toEqual({ ...none, shells: 10, monitors: 0, tasks: 0 })
      expect(line(record.observation)).toContain('子 agent 0 執行／0 異常')
    }
    expect(line({})).toContain('尚未回報數量')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a child that last acted on another day says which day; one that acted today does not', async () => {
  const { formatStatusLine } = await import('./onsen-visible.ts')
  const now = Date.parse('2027-01-01T13:00:00Z') // 21:00 in Taipei
  const bg = (last: string) => ({ agents: 1, agent_details: [{ description: 'Third checker', last_activity_at: last }] })
  // 12-30 05:47 in Taipei, read on 01-01: without the day it read as this morning's
  expect(formatStatusLine('🟢', '閒置', bg('2026-12-29T21:47:27Z'), now)).toBe('🟢1️⃣ 閒置· 子 agent：Third checker（最後動作 12-30 05:47）')
  expect(formatStatusLine('🟢', '閒置', bg('2027-01-01T09:12:15Z'), now)).toBe('🟢1️⃣ 閒置· 子 agent：Third checker（最後動作 17:12）')
  // the Taipei day decides, not the UTC one: 00:30 on 01-01 in Taipei is still 12-31 in UTC
  expect(formatStatusLine('🟢', '閒置', bg('2026-12-31T16:30:00Z'), now)).toBe('🟢1️⃣ 閒置· 子 agent：Third checker（最後動作 00:30）')
})
