import { mainHookFields } from './test-fixtures/main-tool.ts'
import { afterEach, expect, setSystemTime, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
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
    clearRelease: () => starts.release(),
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

// 12-29, Nestor 20:34–20:37Z and Sonn 20:49–20:57Z (Joey TG 11140): after his /clear the first thing the new conversation got was one
// bundle of what had waited (the interrupted turn's items with the interrupted line, the review of old replies, hand-overs), and his
// own first message came after it, pulled together with a peer's call from before the clear.
test('person /clear: nothing for 60 s, then his next message goes in alone, and what waited follows one at a time', async () => {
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
  expect(new WatchStarts(dir).quiet).toBe(true)
  expect(starts.personArrived('other', '90049')).toBe(false)
  expect(starts.personArrived('joey', '90048')).toBe(false)
  await m.pump()
  expect(sent).toHaveLength(0)
  for (const id of [handoff, held, peer, other]) expect(journal.get('msg', id)?.state).toBe('queued')
  expect(starts.personArrived('joey', '90050')).toBe(true)
  const next = add('joey', '下一則')
  await Bun.sleep(0)
  // his message, and only his message
  expect(sent).toHaveLength(1)
  expect(sent[0].content).toBe('下一則')
  expect(sent[0].meta.did).toBe(next)
  await hook('UserPromptSubmit', { dids: [next] })
  // nothing from before the clear is pulled into his turn; a new message of his is
  expect((await hook('PostToolUse', { tool_name: 'Read' })).additionalContext).toBeUndefined()
  const second = add('joey', '他接著說的')
  const pulled = (await hook('PostToolUse', { tool_name: 'Read' })).additionalContext!
  expect(pulled).toContain('他接著說的')
  for (const text of ['積著的交接', '清除前的原文', '同事轉交', '另一位使用者', '車道摘要', mailbox]) expect(pulled).not.toContain(text)
  await hook('Stop', { phase: 'final' })
  expect(journal.get('msg', next)?.state).toBe('done')
  expect(journal.get('msg', second)?.state).toBe('done')
  // then everything that waited, nothing lost, each as its own delivery, without the interrupted line
  const seen: string[] = []
  for (let i = 0; i < 4; i++) {
    await m.pump()
    await Bun.sleep(10)                                                    // the delivery's lookups (mentions, mailbox) are asynchronous
    expect(sent).toHaveLength(2 + i)
    const d = sent[1 + i]
    expect(d.meta.did.split(',')).toHaveLength(1)
    expect(d.content).not.toContain('做到一半')
    expect(d.content).not.toContain('車道摘要')
    seen.push(d.content)
    await hook('UserPromptSubmit', { prompt_id: 'p' + i, dids: [d.meta.did] })
    expect((await hook('PostToolUse', { prompt_id: 'p' + i, tool_name: 'Read' })).additionalContext).toBeUndefined()
    await hook('Stop', { prompt_id: 'p' + i, phase: 'final' })
  }
  expect(seen.sort()).toEqual(['另一位使用者', '同事轉交', '清除前的原文', '積著的交接'].sort())
  for (const id of [handoff, held, peer, other]) expect(journal.get('msg', id)?.state).toBe('done')
})

// Nestor 12-29: 20:34:15Z Joey wrote while a turn ran (never read), 20:34:39Z /clear, then nothing reached the new conversation for
// 2 min 14 s, until he wrote again. What he wrote before the clear and nobody read is his next message.
test('person /clear: a message of his that the cleared turn never read goes into the new conversation at once, alone', async () => {
  const { add, m, clear, hook, sent, journal, starts, pid } = bench()
  const read = add('joey', '清除前讀過的')
  const old = m.currentGen()!.session_id
  journal.write('msg', read, 'bound', { gen: String(pid), prompt_id: 'old', received: 'stop' })
  const unread = add('joey', '回合中傳的、沒被讀到')
  const later = add('joey', '回合中又傳一則')
  const handoff = add('handoff', '積著的交接')
  const peer = add('peer', '同事的呼叫')
  await Bun.sleep(0)
  expect(sent).toHaveLength(0)                                                // the main is in its turn: none of them was read
  starts.request(pid, old, 'joey', Date.now(), '23682')
  await clear()
  await Bun.sleep(0)
  // he writes nothing more: the unread one is there within the same tick, alone
  expect(starts.quiet).toBe(false)
  expect(sent).toHaveLength(1)
  expect(sent[0].content).toBe('回合中傳的、沒被讀到')
  expect(sent[0].meta.did).toBe(unread)
  await hook('UserPromptSubmit', { dids: [unread] })
  expect((await hook('PostToolUse', { tool_name: 'Read' })).additionalContext).toBeUndefined()   // nothing from before rides his turn
  await hook('Stop', { phase: 'final' })
  // his second unread message, alone as well, before anything a program left
  await m.pump(); await Bun.sleep(10)
  expect(sent).toHaveLength(2)
  expect(sent[1].content).toBe('回合中又傳一則')
  await hook('UserPromptSubmit', { prompt_id: 'p2', dids: [later] })
  await hook('Stop', { prompt_id: 'p2', phase: 'final' })
  // then what waited, one delivery each, the one the cleared turn had read without the interrupted line
  const seen: string[] = []
  for (let i = 0; i < 3; i++) {
    await m.pump(); await Bun.sleep(10)
    expect(sent).toHaveLength(3 + i)
    const d = sent[2 + i]
    expect(d.meta.did.split(',')).toHaveLength(1)
    expect(d.content).not.toContain('做到一半')
    seen.push(d.content)
    await hook('UserPromptSubmit', { prompt_id: 'q' + i, dids: [d.meta.did] })
    await hook('Stop', { prompt_id: 'q' + i, phase: 'final' })
  }
  expect(seen.sort()).toEqual(['同事的呼叫', '清除前讀過的', '積著的交接'].sort())
  for (const id of [read, unread, later, handoff, peer]) expect(journal.get('msg', id)?.state).toBe('done')
})

// right after the clear, a program's item and his message arrive together: his goes in first and alone (the bench main is idle)
test('person /clear: his message and a program item arriving together after the clear: his goes in alone, the other follows', async () => {
  const { add, m, clear, hook, sent, starts, pid } = bench()
  const old = m.currentGen()!.session_id
  starts.request(pid, old, 'joey', Date.now(), '90048')
  await clear()
  const before = add('peer', '清完才到的程式進件')
  await Bun.sleep(0)
  expect(sent).toHaveLength(0)
  expect(starts.personArrived('joey', '90050')).toBe(true)
  const after = add('peer', '跟他那一則同時到的')
  const mine = add('joey', '他的那一則')
  await Bun.sleep(0)
  expect(sent).toHaveLength(1)
  expect(sent[0].content).toBe('他的那一則')
  expect(sent[0].meta.did).toBe(mine)
  await hook('UserPromptSubmit', { dids: [mine] })
  await hook('Stop', { phase: 'final' })
  await m.pump(); await Bun.sleep(10)
  expect(sent.length).toBeGreaterThanOrEqual(2)
  expect(sent[1].meta.did.split(',')).toHaveLength(1)
  expect([before, after]).toContain(sent[1].meta.did)
})

test('person /clear: the review of replies sent before the cut is not handed to the new conversation', async () => {
  const { add, m, clear, sent, journal, starts, pid } = bench()
  const answered = add('joey', '已經回過的舊訊息')
  const old = m.currentGen()!.session_id
  journal.write('msg', answered, 'bound', { gen: String(pid), prompt_id: 'old', handled_by: 'reply', reply_preview: '回過了' })
  await Bun.sleep(0)
  starts.request(pid, old, 'joey', Date.now(), '90048')
  await clear()
  expect(journal.pending('msg', r => !!r.review_ids && r.state === 'queued')).toHaveLength(1)   // the cut made it, as for any cut
  expect(starts.personArrived('joey', '90050')).toBe(true)
  add('joey', '下一則')
  await Bun.sleep(0)
  expect(sent).toHaveLength(1)
  expect(sent[0].content).toBe('下一則')
  expect(journal.pending('msg', r => !!r.review_ids && r.state === 'queued')).toHaveLength(0)
  expect(journal.get('msg', answered)?.state).toBe('done')
})

test('person /clear: a next message that never reaches the main does not hold what waited', async () => {
  const { add, m, clear, sent, starts, pid } = bench()
  const old = m.currentGen()!.session_id
  starts.request(pid, old, 'joey', Date.now(), '90048')
  await clear()
  add('peer', '同事轉交')
  await Bun.sleep(0)
  expect(sent).toHaveLength(0)
  expect(starts.personArrived('joey', '90050')).toBe(true)                 // routed elsewhere: no row for the main
  const now = Date.now()
  await m.tick()
  expect(sent).toHaveLength(0)
  setSystemTime(now + 11_000)
  await m.tick()
  await Bun.sleep(0)
  expect(sent).toHaveLength(1)
  expect(sent[0].content).toBe('同事轉交')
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

// The SessionStart re-anchor hook (~/.claude/hooks/reanchor_hook.py) puts the anchor directory and the open hand-overs back after any
// cut. After a person's /clear it must not (Joey TG 9032): the marker tells it whose clear this is.
test('person /clear leaves the marker the re-anchor hook reads; a failed one and the agent\'s own clear remove it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'clear-marker-'))
  const marker = join(dir, 'ws', '.lanes', 'person-clear.json')
  const starts = new WatchStarts(dir, marker)
  const before = randomUUID()
  const cancel = starts.request(22, before, 'joey', Date.parse('2026-12-28T20:49:37.651Z'), '11156')!
  expect(JSON.parse(readFileSync(marker, 'utf8'))).toEqual({ by: 'joey', at: '2026-12-28T20:49:37.651Z', session_id_before: before })
  cancel()
  expect(existsSync(marker)).toBe(false)
  starts.request(22, before, 'joey', Date.now(), '11157')
  expect(existsSync(marker)).toBe(true)
  starts.request(22, before, 'agent')                                       // self_control: its own clear gets the anchor back
  expect(existsSync(marker)).toBe(false)
})
