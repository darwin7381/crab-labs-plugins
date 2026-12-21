import { mainHookFields } from './test-fixtures/main-tool.ts'
import { afterEach, expect, setSystemTime, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMain, type MainEnv } from './lanes-main.ts'
import { WatchStarts } from './watch-starts.ts'
import { Journal } from './lanes-state.ts'

afterEach(() => setSystemTime())

const mailbox = '〔信箱有 6 件等你決定〕'
function bench() {
  const dir = mkdtempSync(join(tmpdir(), 'main-clear-'))
  const starts = new WatchStarts(dir)
  const journal = new Journal(join(dir, 'state.jsonl'), Date.now)
  const pid = 22, sid = randomUUID()
  journal.write('main', String(pid), 'in_turn', { pid, session_id: randomUUID(), prompt_id: 'old' })
  const sent: any[] = []
  const env: MainEnv = {
    agent: 'test', journal, memberState: () => 'idle', pidAlive: () => true, streamOpen: () => true,
    sessionRegistered: (...args) => { starts.register(...args) },
    clearQuiet: () => starts.quiet,
    offer: async n => { sent.push(n.params); return true },
    mailboxForDigest: async () => ({ lines: [mailbox], cards: [1] }),
    info: box => ({ text: ['〔車道摘要〕', ...box!.lines].join('\n'), fields: { cards: box!.cards } }),
    expectedSession: () => [], context: () => 'main', refused: () => {}, genChanged: () => {},
    tellJoey: () => {}, done: () => {}, undone: () => {}, log: () => {},
  }
  const m = createMain(env)
  m.initMain()
  const hook = (event: string, more = {}) => m.mainEvent({ event, pid, session_id: sid, prompt_id: 'new', ...mainHookFields(event, join(dir, sid + '.jsonl')), ...more })
  const clear = () => hook('SessionStart', { source: 'clear' })
  const add = (kind: 'handoff' | 'joey' | 'peer', content: string) =>
    m.enqueue(kind, { method: 'notifications/claude/channel', params: { content, meta: { kind } } })
  return { m, env, sent, clear, hook, add, journal, starts, dir, pid }
}

test('/clear: the queued handoff still goes first, the digest and mailbox ride the next real delivery', async () => {
  const { add, m, clear, hook, sent, env, journal } = bench()
  const first = add('handoff', '交接原文')
  await Bun.sleep(0)
  const offer = env.offer
  env.offer = async () => false
  await clear()
  await Bun.sleep(0)
  expect(journal.get('msg', first)?.state).toBe('queued')
  env.offer = offer
  await m.pump()
  expect(sent).toHaveLength(1)
  expect(sent[0].meta.did).toBe(first)
  expect(sent[0].meta.lane_digest).toBeUndefined()
  expect(sent[0].content).toBe('交接原文')
  await hook('UserPromptSubmit', { dids: [first] })
  add('joey', '下一則')
  const next = (await hook('PostToolUse', { tool_name: 'Read' })).additionalContext!
  expect(next).toContain('下一則')
  expect(next).toContain('車道摘要')
  expect(next).toContain(mailbox)
})

test('/clear: an empty pull does not count, the first nonempty pull delivers Joey and peer text without extras', async () => {
  const { clear, hook, add } = bench()
  await clear()
  await hook('UserPromptSubmit')
  const pull = async () => (await hook('PostToolUse', { tool_name: 'Read' })).additionalContext
  expect(await pull()).toBeUndefined()
  add('joey', 'Joey 原文')
  add('peer', '同事原文')
  const first = await pull()
  expect(first).toContain('Joey 原文')
  expect(first).toContain('同事原文')
  expect(first).not.toContain('車道摘要')
  expect(first).not.toContain(mailbox)
  add('handoff', '交接')
  const next = await pull()
  expect(next).toContain('交接')
  expect(next).toContain('車道摘要')
  expect(next).toContain(mailbox)
})

test('person /clear: no channel push for 60 s, then the same person releases the handoff and interrupted work', async () => {
  const { add, m, clear, hook, sent, journal, starts, pid, dir } = bench()
  const held = add('joey', '清除前的原文')
  const old = m.currentGen()!.session_id
  journal.write('msg', held, 'bound', { gen: String(pid), prompt_id: 'old', received: 'stop' })
  const handoff = add('handoff', '積著的交接')
  await Bun.sleep(0)
  starts.request(pid, old, 'joey', Date.now(), '90048')
  await clear()
  const peer = add('peer', '同事轉交')
  const other = add('joey', '另一位使用者')
  const now = Date.now()
  for (let s = 0; s <= 60; s += 5) {
    setSystemTime(now + s * 1000)
    m.streamOpened(pid)
    await m.tick()
    expect(sent).toHaveLength(0)
  }
  expect(journal.get('msg', held)?.reason).toBe('interrupted')
  expect(new WatchStarts(dir).quiet).toBe(true)
  expect(starts.personArrived('other', '90049')).toBe(false)
  expect(starts.personArrived('joey', '90048')).toBe(false)
  await m.pump()
  expect(sent).toHaveLength(0)
  for (const id of [handoff, held, peer, other]) expect(journal.get('msg', id)?.state).toBe('queued')
  expect(starts.personArrived('joey', '90050')).toBe(true)
  add('joey', '下一則')
  await Bun.sleep(0)
  expect(sent).toHaveLength(1)
  expect(sent[0].content).toContain('積著的交接')
  expect(sent[0].content).toContain('清除前的原文')
  expect(sent[0].content).not.toContain('車道摘要')
  expect(sent[0].content).not.toContain(mailbox)
  await hook('UserPromptSubmit', { dids: sent[0].meta.did.split(',') })
  const more = (await hook('PostToolUse', { tool_name: 'Read' })).additionalContext!
  expect(more).toContain('下一則')
  expect(more).toContain('另一位使用者')
  expect(more).toContain('同事轉交')
  expect(more).toContain(mailbox)
})

test('person /clear: a failed command does not pause delivery and a late registration does not pause it twice', async () => {
  const { starts, pid, m, clear, add, sent } = bench()
  const old = m.currentGen()!.session_id
  starts.request(pid, old, 'joey', Date.now(), '101')?.()
  expect(starts.quiet).toBe(false)
  starts.request(pid, old, 'joey', Date.now(), '102')
  starts.confirmed()
  expect(starts.quiet).toBe(true)
  expect(starts.personArrived('joey', '103')).toBe(true)
  add('joey', '下一則')
  await Bun.sleep(0)
  await clear()
  await Bun.sleep(0)
  expect(sent[0].content).toBe('下一則')
})

test('a member control /clear has no person to wait for', async () => {
  const { starts, pid, m, clear, add, sent } = bench()
  starts.request(pid, m.currentGen()!.session_id, 'agent')
  await clear()
  add('handoff', '交接')
  await Bun.sleep(0)
  expect(sent[0].content).toBe('交接')
})
