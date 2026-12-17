import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMain, type MainEnv } from './lanes-main.ts'
import { Journal } from './lanes-state.ts'

const mailbox = '〔信箱有 6 件等你決定〕'
function bench() {
  const journal = new Journal(join(mkdtempSync(join(tmpdir(), 'main-clear-')), 'state.jsonl'), Date.now)
  const pid = 22, sid = randomUUID()
  journal.write('main', String(pid), 'in_turn', { pid, session_id: randomUUID(), prompt_id: 'old' })
  const sent: any[] = []
  const env: MainEnv = {
    agent: 'test', journal, memberState: () => 'idle', pidAlive: () => true, streamOpen: () => true,
    offer: async n => { sent.push(n.params); return true },
    mailboxForDigest: async () => ({ lines: [mailbox], cards: [1] }),
    info: box => ({ text: ['〔車道摘要〕', ...box!.lines].join('\n'), fields: { cards: box!.cards } }),
    expectedSession: () => [], context: () => 'main', refused: () => {}, genChanged: () => {},
    tellJoey: () => {}, done: () => {}, undone: () => {}, log: () => {},
  }
  const m = createMain(env)
  m.initMain()
  const hook = (event: string, more = {}) => m.mainEvent({ event, pid, session_id: sid, prompt_id: 'new', ...more })
  const clear = () => hook('SessionStart', { source: 'clear' })
  const add = (kind: 'handoff' | 'joey' | 'peer', content: string) =>
    m.enqueue(kind, { method: 'notifications/claude/channel', params: { content, meta: { kind } } })
  return { m, env, sent, clear, hook, add, journal }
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
