import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createMain, PRIVATE_MAIN_TARGET } from './lanes-main.ts'
import { Journal } from './lanes-state.ts'
import { ItemReceiver, type ClaimStore } from './onsen-receive.ts'
import type { TakeMode } from './onsen-take.ts'

const L = await import('./lanes.ts?wo-s1') as typeof import('./lanes.ts')
const dir = mkdtempSync(join(tmpdir(), 'wo-s1-'))
const previousDir = process.env.LANES_DIR
process.env.LANES_DIR = dir
const sid = randomUUID()
writeFileSync(join(dir, 'main-expected'), sid)
const offers: Array<{ content: string; meta: { did: string } }> = []
L.lanesInit({ role: 'tg', agent: 'nestor', workspaceDir: dir, transcriptDir: dir, httpPort: 0,
  log: () => {}, authOk: () => false, registryNames: () => ['eve'], joeyChatId: () => '1',
  streamOpen: () => true, notifySession: async (_s, n) => { offers.push(n.params as any); return true },
  restartNote: () => 'shell notice' })
if (previousDir == null) delete process.env.LANES_DIR
else process.env.LANES_DIR = previousDir
const M = L.__main(), J = L.__journal()
L.__noteMcpPid('main', process.pid)
const hook = (event: string, prompt_id = '', fields = {}) =>
  L.__mainEvent({ event, pid: process.pid, session_id: sid, prompt_id, ...fields })
let seq = 0
function add(meta: Record<string, string>, body?: string) {
  const id = 'm-' + ++seq, event = 'event-' + seq
  const kind = meta.message_id ? 'joey' : 'peer'
  const content = body ?? 'body-' + id + '!\nsecond line'
  L.__events().open(event, { owner: 'main', class: kind, text: content, from: kind === 'joey' ? 'joey' : 'eve',
    obligations: [{ kind: 'main', level: 'handed', owner: 'main' }] })
  J.write('msg', id, 'queued', { event, kind, via: 'tg', notif: { method: 'notifications/claude/channel', params: { content, meta: { ...meta, did: id } } } })
  return id
}

// Reconstruct the counts from Nestor's 20:11:19Z queue-operation and the larger router batch.
// The last arrival has no output after intake. A generic tool call follows all the others.
test.each([55, 59])('WO-S1 process exit with %i handled items and three unfinished', async handled => {
  await hook('SessionStart', '', { source: 'startup' })
  const joey = Array.from({ length: 29 }, (_, i) => add({ chat_id: '1', message_id: String(100 + i) }))
  const letters = Array.from({ length: handled - joey.length }, (_, i) =>
    add({ chat_id: '1', line: 'mail', btcc_msg_id: String(500 + i) }))
  const todo = [add({ chat_id: '1', line: 'mail', btcc_msg_id: '800' }), add({ chat_id: '2', message_id: '100' })]
  const answered = [...joey, ...letters]
  await hook('UserPromptSubmit', 'work', { dids: [...answered, ...todo] })
  L.mainReplied(null, 899, undefined, '一般公告', '1')
  expect(joey.some(id => J.get('msg', id)?.handled_by)).toBe(false)
  joey.forEach((_, i) => L.mainReplied(null, 900 + i, 100 + i, '部署完成', '1'))
  letters.forEach((_, i) => L.mailChecked(500 + i, 'main'))
  await hook('PreToolUse', 'work', { tool_name: 'Read' })
  const late = add({ chat_id: '1', message_id: '999' })
  await hook('UserPromptSubmit', 'work', { dids: [late] })
  await hook('SessionEnd')
  const restart = await hook('SessionStart', '', { source: 'resume' })
  await Bun.sleep(0)
  await M.pump()
  const ids = offers.flatMap(n => n.meta.did.split(','))
  const half = offers.reduce((n, o) => n + (o.content.match(/做到一半/g)?.length ?? 0), 0)
  expect({ half, joey: joey.filter(id => ids.includes(id)).length, total: ids.length }).toEqual({ half: 2, joey: 0, total: 3 })
  expect(ids.sort()).toEqual([...todo, late].sort())
  for (const id of answered) {
    const row = J.get('msg', id)!
    expect(row).toMatchObject({ state: 'done', reason: 'answered_before_cut' })
    expect(L.__events().get(row.event)?.state).toBe('closed')
    expect(offers.some(o => o.content.includes('body-' + id + '!'))).toBe(false)
  }
  expect(restart.additionalContext).toBeUndefined()
  const first = await hook('UserPromptSubmit', 'next', { dids: ids })
  const note = first.additionalContext!.split('\n').find(s => s.includes('切斷前已回過'))!
  expect(first.additionalContext).toContain('shell notice')
  expect(note).toContain(handled + ' 則')
  expect(note).toContain('不用再回')
  expect(note.match(/body-m-\d+!/g)).toEqual(joey.slice(0, 10).map(id => 'body-' + id + '!'))
  expect(note).not.toContain('second line')
  expect((await hook('PostToolUse', 'next', { tool_name: 'Read' })).additionalContext ?? '').not.toContain('切斷前已回過')
  await hook('Stop', 'next', { phase: 'final' })
  await hook('SessionEnd')
  offers.length = 0
})

test('WO-S1 only targeted answers and completed mail actions survive a session switch', async () => {
  await hook('SessionStart', '', { source: 'startup' })
  const answered = [add({ chat_id: '1', message_id: '10' }), add({ chat_id: '1', message_id: '12', topic: '17' }),
    add({ mail_id: '18' }), add({ line: 'mail', btcc_msg_id: '19' })]
  const pending = [add({ chat_id: '1', message_id: '11' }), add({ chat_id: '1', message_id: '13' }),
    add({ chat_id: '1', message_id: '15', topic: '17' }), add({ chat_id: '1', message_id: '16' }), add({ chat_id: '2', message_id: '10' }),
    add({ chat_id: '1', message_id: '14', topic: '20' }), add({ mail_id: '21' }), add({ line: 'call', btcc_msg_id: '19' })]
  await hook('UserPromptSubmit', 'mixed', { dids: [...answered, ...pending] })
  L.mainReplied(null, 101, '10', '價格 1200', '1')
  L.mainChatHandled('1', 'react', 11)
  L.mainReplied(null, 102, '12', '已上傳', '1', 17)
  L.mainReplied(null, 103, undefined, '一般公告', '1', 17)
  L.mainReplied(null, 104, undefined, '一般公告', '1')
  L.mainReplied(null, 105, '16', undefined, '1')
  L.mainReplied(null, 106, '16', '稍後回覆', '1')
  L.mainMailHandled(18, 'mailbox_decide')
  L.mainMailHandled(19, 'mailbox_reply', '已完成驗收')
  L.mainReplied(null, null, '13', '已完成', '1')
  L.mainMailHandled(21, 'mailbox_reply', '收到，稍後回覆')
  L.mailChecked(21, 'nestor.mail.1')
  await hook('PostToolUse', 'mixed', { tool_name: 'mcp__telegram__react', tool_input: { chat_id: '1', message_id: '13' }, tool_error: true })
  await hook('SessionEnd', '', { reason: 'clear' })
  for (const id of pending) expect(J.get('msg', id)?.state).toBe('queued')
  for (const id of answered) expect(J.get('msg', id)?.reason).toBe('answered_before_cut')
  const clear = await hook('SessionStart', '', { source: 'clear' })
  expect(clear.additionalContext).toContain('略過 4 則')
  expect(clear.additionalContext).toContain('message("mail-18")')
  expect(clear.additionalContext).toContain('message("mail-19")')
  const next = await hook('UserPromptSubmit', 'continue', { dids: pending })
  expect(next.additionalContext).not.toContain('切斷前已回過')
  await hook('Stop', 'continue', { phase: 'final' })
  await hook('SessionEnd')
  offers.length = 0
})

test('WO-S1 a successful peer answer finishes the only item without waking the next process', async () => {
  await hook('SessionStart', '', { source: 'startup' })
  const id = add({ line: 'call', btcc_msg_id: '88' }), event = J.get('msg', id)!.event
  L.__events().add(event, { kind: 'peer', level: 'answer', state: 'handed', owner: 'main', to: 'eve', req: '88' })
  await hook('UserPromptSubmit', 'peer', { dids: [id] })
  await L.mainSentTo('eve', null, 88, 'failed', '89', false)
  expect(J.get('msg', id)?.handled_by).toBeUndefined()
  await L.mainSentTo('eve', null, 88, 'done', '90')
  await hook('SessionEnd')
  const next = await hook('SessionStart', '', { source: 'startup' })
  await M.pump()
  expect(offers).toBeEmpty()
  expect(next.additionalContext).toContain('略過 1 則')
  expect(next.additionalContext).toContain('message("88")')
  await hook('SessionEnd')
})

test.each(['rate_limit', 'server_error'])('WO-S1 after 🫡 and 收到，開工 a retry that hits %s still owes Joey a result', async error => {
  await hook('SessionStart', '', { source: 'startup' })
  const id = add({ chat_id: '1', message_id: '401' }, '把 X 部署完回報')
  await hook('UserPromptSubmit', 'deploy', { dids: [id] })
  await hook('PreToolUse', 'deploy', { tool_name: 'mcp__telegram__react' })
  L.mainChatHandled('1', 'react', 401)
  L.mainReplied(null, 402, 401, '收到，開工', '1')
  await hook('StopFailure', 'deploy', { error: 'rate_limit' })
  expect(J.get('msg', id)).toMatchObject({ state: 'queued', reason: 'interrupted', cut_by: 'stop_failure:rate_limit' })
  M.statusChanged(Date.now())
  await Bun.sleep(0)
  await M.pump()
  expect(offers.map(n => n.meta.did)).toEqual([id])
  expect(offers[0].content).toContain('做到一半被打斷了')
  expect(offers[0].content).toContain('把 X 部署完回報')
  await hook('UserPromptSubmit', 'resume', { dids: [id] })
  await hook('StopFailure', 'resume', { error })
  expect(J.get('msg', id)).toMatchObject({ state: 'queued', fails: 1, output_by: 'hook:PreToolUse' })
  expect(L.__events().get(J.get('msg', id)!.event)?.state).toBe('open')
  if (error === 'rate_limit') M.statusChanged(Date.now())
  else J.write('msg', id, 'queued', { fail_retry_at: Date.now() - 1 })
  await Bun.sleep(0)
  await M.pump()
  expect(offers.map(n => n.meta.did)).toEqual([id, id])
  await hook('UserPromptSubmit', 'finish', { dids: [id] })
  L.mainReplied(null, 403, 401, '部署完了，版本 1.59.57，健康檢查 200', '1')
  await hook('StopFailure', 'finish', { error: 'server_error' })
  expect(J.get('msg', id)).toMatchObject({ state: 'done', reason: 'answered_before_cut', handled_by: 'reply' })
  await hook('SessionEnd')
  offers.length = 0
})

test('WO-S1 peer receipts leave the quoted request open for its answer, and a thread answer matches only its thread', async () => {
  await hook('SessionStart', '', { source: 'startup' })
  function request(req: string, thread: string) {
    const id = add({ line: 'call', btcc_msg_id: req }), event = J.get('msg', id)!.event
    L.__events().note(event, { thread })
    L.__events().add(event, { kind: 'peer', level: 'answer', state: 'handed', owner: 'main', to: 'eve', req })
    return id
  }
  const one = request('501', 'a'), two = request('502', 'a'), other = request('503', 'b')
  await hook('UserPromptSubmit', 'calls', { dids: [one, two, other] })
  await L.mainSentTo('eve', null, null, '另外一件事')
  await L.mainSentTo('eve', 'a', 501, '收到，稍後回覆')
  await L.mainSentTo('eve', 'b', null, 'on it')
  for (const id of [one, two, other]) expect(J.get('msg', id)?.handled_by).toBeUndefined()
  await L.mainSentTo('eve', 'a', 501, '收到，價格 1200')
  expect(J.get('msg', one)?.handled_by).toBe('send_to_agent')
  expect(J.get('msg', two)?.handled_by).toBeUndefined()
  await L.mainSentTo('eve', 'a', null, '第二件已上傳')
  await hook('SessionEnd')
  for (const id of [one, two]) expect(J.get('msg', id)?.reason).toBe('answered_before_cut')
  expect(J.get('msg', other)?.state).toBe('queued')
  await hook('SessionStart', '', { source: 'resume' })
  await hook('UserPromptSubmit', 'retry', { dids: [other] })
  await hook('Stop', 'retry', { phase: 'final' })
  await hook('SessionEnd')
  offers.length = 0
})

test('WO-S2 a failed private file write keeps the handoff open without exposing the body or aborting SessionEnd', async () => {
  await hook('SessionStart', '', { source: 'startup' })
  const id = add({ chat_id: '1', message_id: '601' }), event = J.get('msg', id)!.event
  const handoff = 'ho-cut-' + id, file = join(dir, handoff + '-0.txt')
  M.supplyPrivateNotice(event, 'private notice contents')
  J.write('msg', id, 'queued', { target: PRIVATE_MAIN_TARGET, cuts: 1 })
  await hook('UserPromptSubmit', 'private', { dids: [id] })
  await hook('PreToolUse', 'private', { tool_name: 'Read' })
  writeFileSync(file, 'existing')
  await hook('SessionEnd')
  expect(M.currentGen()).toBeFalsy()
  expect(L.__events().get(handoff)?.state).toBe('open')
  expect(readFileSync(file, 'utf8')).toBe('existing')
  const ledger = readFileSync(join(dir, 'ledger.jsonl'), 'utf8')
  expect(ledger).toContain(handoff)
  expect(ledger).not.toContain('private notice contents')
  expect(ledger).not.toContain(handoff + '-0.txt')
})

test('WO-S1 a daemon reload preserves both the one-time notice and the retry for an unrelated tool call', async () => {
  await hook('SessionStart', '', { source: 'startup' })
  const handled = add({ chat_id: '1', message_id: '301' }), unfinished = add({ chat_id: '1', message_id: '302' })
  await hook('UserPromptSubmit', 'before', { dids: [handled, unfinished] })
  L.mainReplied(null, 303, 301, '已處理', '1')
  await hook('PreToolUse', 'before', { tool_name: 'Bash' })
  await hook('SessionEnd')
  function reload() {
    const journal = new Journal(J.path)
    journal.load()
    const main = createMain({ journal, agent: 'nestor', log: () => {}, tellJoey: () => {}, done: () => {}, undone: () => {},
      expectedSession: () => [sid], genChanged: () => {}, refused: () => {}, context: () => 'rules',
      streamOpen: () => true, pidAlive: () => true, info: () => null,
      offer: async n => { offers.push(n.params as any); return true } })
    main.initMain()
    return main
  }
  const main = reload()
  const session = { pid: 999, session_id: sid }
  await main.mainEvent({ event: 'SessionStart', source: 'resume', ...session })
  await Bun.sleep(0)
  expect(offers.map(n => n.meta.did)).toEqual([unfinished])
  const prompt = { event: 'UserPromptSubmit', prompt_id: 'after', ...session, dids: [unfinished] }
  const first = await main.mainEvent(prompt)
  expect(first.additionalContext).toContain('略過 1 則')
  expect(first.additionalContext).toContain('body-' + handled + '!')
  expect((await reload().mainEvent(prompt)).additionalContext ?? '').not.toContain('切斷前已回過')
})

test('WO-S1 take mode cuts even a legacy reaction receipt and completes only the answer', async () => {
  const journal = new Journal(join(dir, 'take.jsonl')), results: string[] = []
  const receiver = new ItemReceiver({} as TakeMode, {
    blocked: () => false, owns: () => true,
    report: (id, outcome) => { results.push(id + '/' + outcome); return true },
  } as ClaimStore, () => {})
  const main = createMain({ journal, agent: 'nestor', log: () => {}, tellJoey: () => {}, done: () => {}, undone: () => {},
    expectedSession: () => [sid], genChanged: () => {}, refused: () => {}, context: () => 'rules',
    streamOpen: () => true, pidAlive: () => true, info: () => null, offer: async () => true,
    itemReceiver: () => receiver, takingItems: () => true })
  main.initMain()
  await main.mainEvent({ event: 'SessionStart', pid: 123, session_id: sid, source: 'startup' })
  await main.mainEvent({ event: 'UserPromptSubmit', pid: 123, session_id: sid, prompt_id: 'work' })
  for (const id of ['answered', 'reacted', 'pending']) journal.write('msg', id, 'bound', { gen: '123', prompt_id: 'work',
    kind: 'joey', handled_by: id === 'answered' ? 'reply' : id === 'reacted' ? 'react' : undefined, onsen_items: [{ onsen_item_id: id, kind: 'message' }] })
  await main.mainEvent({ event: 'SessionEnd', pid: 123, session_id: sid })
  expect(results).toEqual(['answered/completed', 'reacted/cut', 'pending/cut'])
})

test('WO-S1 only substantive targeted Telegram replies settle Joey’s instructions', async () => {
  await hook('SessionStart', '', { source: 'startup' })
  const receipts = ['收到，開工 🫡', '收到，馬上開工', '收到 開工了', '收到，馬上處理', '收到，我來處理',
    '收到，開始處理', '了解，馬上去做', '好，我去部署', '我這就去查', '現在開始執行', 'OK, starting now!',
    '收到'.repeat(10), 'On it, will do, starting now. '.repeat(4), '👍🏽！', '再等一下']
  const answers = ['部署完了，版本 1.59.57，健康檢查 200', '收到，已上傳', '部署完成', '失敗了', 'OK 16:30',
    '報告在 /tmp/report.md', 'https://example.org/report', '主因是上游服務沒有把設定同步到所有節點',
    'The upstream service had a stale copy of the configuration.']
  const replies = [...receipts, ...answers]
  const ids = replies.map((_, i) => add({ chat_id: '1', message_id: String(700 + i) }))
  await hook('UserPromptSubmit', 'targeted', { dids: ids })
  replies.forEach((text, i) => L.mainReplied(null, 800 + i, 700 + i, text, '1'))
  await hook('SessionEnd')
  ids.forEach((id, i) => expect(J.get('msg', id)?.state, replies[i]).toBe(i < receipts.length ? 'queued' : 'done'))
})
