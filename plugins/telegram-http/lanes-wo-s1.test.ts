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
  const [batch] = J.pending('msg', r => r.review_ids)
  expect(batch!.review_ids).toEqual(answered)
  expect(offers).toHaveLength(1)
  expect({ half, joey: joey.filter(id => ids.includes(id)).length, total: ids.length }).toEqual({ half: 2, joey: 0, total: 4 })
  expect(ids.sort()).toEqual([...todo, late, batch!.id].sort())
  const full = L.ledgerQueryTool({ handoff: batch!.event })
  expect(offers[0]!.content).toContain(`+${handled - 30} 則，完整清單見 ledger_query(handoff="${batch!.event}")`)
  for (const [i, id] of answered.entries()) {
    const row = J.get('msg', id)!
    expect(row).toMatchObject({ state: 'grouped', review: batch!.event })
    expect(L.__events().get(row.event)?.state).toBe('open')
    expect(offers[0]!.content.includes('body-' + id + '!')).toBe(i < 30)
    expect(full).toContain('body-' + id + '!')
  }
  expect(offers[0]!.content).toContain('mailbox_check')
  expect(offers[0]!.content).toContain('部署完成')
  expect(restart.additionalContext).toBeUndefined()
  const first = await hook('UserPromptSubmit', 'next', { dids: ids })
  expect(first.additionalContext).toContain('shell notice')
  expect(first.additionalContext).not.toContain('略過')
  expect((await hook('PostToolUse', 'next', { tool_name: 'Read' })).additionalContext ?? '').not.toContain('切斷前你回過')
  await L.callMainTool('handoff_done', { id: batch!.event }, 'main')
  await hook('Stop', 'next', { phase: 'final' })
  await hook('SessionEnd')
  offers.length = 0
})

test('WO-S1 a session switch groups only successful targeted sends and mail actions', async () => {
  await hook('SessionStart', '', { source: 'startup' })
  const answered = [add({ chat_id: '1', message_id: '10' }), add({ chat_id: '1', message_id: '12', topic: '17' }),
    add({ mail_id: '18' }), add({ line: 'mail', btcc_msg_id: '19' }), add({ chat_id: '1', message_id: '16' }), add({ mail_id: '21' })]
  const pending = [add({ chat_id: '1', message_id: '11' }), add({ chat_id: '1', message_id: '13' }),
    add({ chat_id: '1', message_id: '15', topic: '17' }), add({ chat_id: '2', message_id: '10' }),
    add({ chat_id: '1', message_id: '14', topic: '20' }), add({ line: 'call', btcc_msg_id: '19' })]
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
  for (const id of answered) expect(J.get('msg', id)?.state).toBe('grouped')
  const clear = await hook('SessionStart', '', { source: 'clear' })
  expect(clear.additionalContext).not.toContain('略過')
  const [batch] = J.pending('msg', r => r.review_ids)
  expect(batch!.notif.params.content).toContain('message("mail-18")')
  expect(batch!.notif.params.content).toContain('message("mail-19")')
  expect(batch!.notif.params.content).toContain('收到，稍後回覆')
  await hook('UserPromptSubmit', 'continue', { dids: [...pending, batch!.id] })
  await L.callMainTool('handoff_done', { id: batch!.event }, 'main')
  await hook('Stop', 'continue', { phase: 'final' })
  await hook('SessionEnd')
  offers.length = 0
})

test('WO-S1 a successful peer answer wakes the next process once for review', async () => {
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
  await Bun.sleep(0)
  expect(offers).toHaveLength(1)
  expect(next.additionalContext).not.toContain('略過')
  expect(offers[0]!.content).toContain('message("88")')
  expect(offers[0]!.content).toContain('「done」')
  expect(offers[0]!.content).not.toContain('failed')
  const batch = J.get('msg', offers[0]!.meta.did)!
  await hook('UserPromptSubmit', 'review', { dids: [batch.id] })
  await L.callMainTool('handoff_done', { id: batch.event }, 'main')
  await hook('Stop', 'review', { phase: 'final' })
  await hook('SessionEnd')
  offers.length = 0
})

test.each(['rate_limit', 'server_error'])('WO-S1 targeted reply before %s stays owed through a failed retry', async error => {
  await hook('SessionStart', '', { source: 'startup' })
  const id = add({ chat_id: '1', message_id: '401' }, '把 X 部署完回報')
  await hook('UserPromptSubmit', 'deploy', { dids: [id] })
  await hook('PreToolUse', 'deploy', { tool_name: 'mcp__telegram__react' })
  L.mainChatHandled('1', 'react', 401)
  L.mainReplied(null, 402, 401, '收到，開工', '1')
  await hook('StopFailure', 'deploy', { error })
  const [batch] = J.pending('msg', r => r.review_ids)
  expect(J.get('msg', id)).toMatchObject({ state: 'grouped', review: batch!.event })
  if (error === 'rate_limit') M.statusChanged(Date.now())
  await Bun.sleep(0)
  await M.pump()
  expect(offers.map(n => n.meta.did)).toEqual([batch!.id])
  expect(offers[0]!.content).toContain('收到，開工')
  expect(offers[0]!.content).toContain('把 X 部署完回報')
  await hook('UserPromptSubmit', 'resume', { dids: [batch!.id] })
  await hook('StopFailure', 'resume', { error })
  expect(batch!.state).toBe('queued')
  expect(batch!.fails ?? 0).toBe(error === 'rate_limit' ? 0 : 1)
  expect(L.__events().get(batch!.event)?.state).toBe('open')
  if (error === 'rate_limit') M.statusChanged(Date.now())
  else J.write('msg', batch!.id, 'queued', { fail_retry_at: Date.now() - 1 })
  await Bun.sleep(0)
  await M.pump()
  expect(offers.map(n => n.meta.did)).toEqual([batch!.id, batch!.id])
  await hook('UserPromptSubmit', 'finish', { dids: [batch!.id] })
  L.mainReplied(null, 403, 401, '部署完了，版本 1.59.57，健康檢查 200', '1')
  expect(L.__events().get(batch!.event)?.state).toBe('open')
  await L.callMainTool('handoff_done', { id: batch!.event }, 'main')
  expect(J.get('msg', id)).toMatchObject({ state: 'done', reason: 'handoff_done' })
  await hook('Stop', 'finish', { phase: 'final' })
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
  expect(J.get('msg', one)?.reply_preview).toBe('收到，稍後回覆')
  expect(L.__events().mainObs(J.get('msg', one)!.event)).toHaveLength(1)
  for (const id of [two, other]) expect(J.get('msg', id)?.handled_by).toBeUndefined()
  await L.mainSentTo('eve', 'a', 501, '收到，價格 1200')
  expect(J.get('msg', one)?.handled_by).toBe('send_to_agent')
  expect(J.get('msg', two)?.handled_by).toBeUndefined()
  await L.mainSentTo('eve', 'a', null, '第二件已上傳')
  await hook('SessionEnd')
  const [batch] = J.pending('msg', r => r.review_ids)
  expect(batch!.review_ids).toEqual([one, two])
  expect(batch!.notif.params.content).toContain('收到，價格 1200')
  expect(batch!.notif.params.content).toContain('第二件已上傳')
  expect(J.get('msg', other)?.state).toBe('queued')
  await hook('SessionStart', '', { source: 'resume' })
  await hook('UserPromptSubmit', 'retry', { dids: [other, batch!.id] })
  await L.callMainTool('handoff_done', { id: batch!.event }, 'main')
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

test('WO-S1 a daemon reload preserves the group and the retry for an unrelated tool call', async () => {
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
  const [batch] = J.pending('msg', r => r.review_ids)
  expect(offers).toHaveLength(1)
  expect(offers[0]!.meta.did.split(',').sort()).toEqual([unfinished, batch!.id].sort())
  expect(offers[0]!.content).toContain('body-' + handled + '!')
  const prompt = { event: 'UserPromptSubmit', prompt_id: 'after', ...session, dids: [unfinished, batch!.id] }
  await main.mainEvent(prompt)
  expect(reload().items(r => r.review_ids?.includes(handled))).toHaveLength(1)
  await hook('SessionStart', '', { source: 'startup' })
  await hook('UserPromptSubmit', 'cleanup', { dids: prompt.dids })
  await L.callMainTool('handoff_done', { id: batch!.event }, 'main')
  await hook('Stop', 'cleanup', { phase: 'final' })
  await hook('SessionEnd')
  offers.length = 0
})

test('WO-S1 take cuts go through ClaimStore without a second review of the reply', async () => {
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
  // This spy observes the call into ClaimStore. Only the real store
  // converts the first cut to completed (onsen-take.test.ts, answered at cut).
  expect(results).toEqual(['answered/cut', 'reacted/cut', 'pending/cut'])
  expect(journal.get('msg', 'answered')!.review).toBeUndefined()
  await main.stop()
  journal.close()
})

test('WO-S1 targeted promises and results become one owed handoff until explicit checkoff', async () => {
  await hook('SessionStart', '', { source: 'startup' })
  const receipts = ['收到，開工 🫡', '收到，馬上開工', '收到 開工了', '收到，馬上處理', '收到，我來處理',
    '收到，開始處理', '了解，馬上去做', '好，我去部署', '我這就去查', '現在開始執行', 'OK, starting now!',
    '收到'.repeat(10), 'On it, will do, starting now. '.repeat(4), '👍🏽！', '再等一下']
  const answers = ['部署完了，版本 1.59.57，健康檢查 200', '收到，已上傳', '部署完成', '失敗了', 'OK 16:30',
    '報告在 /tmp/report.md', 'https://example.org/report', '主因是上游服務沒有把設定同步到所有節點',
    'The upstream service had a stale copy of the configuration.']
  const replies = [...receipts, ...answers, '收到，等我 5 分鐘', '收到，10 分鐘內回報', '收到，修好了再通知你', '收到，等測試通過再部署',
    'Got it — will deploy and report when done', '好的：我現在就去部署到正式機…再告訴你', '收到/馬上處理',
    '收到，先查 /var/log/nginx', '等我' + '🫡'.repeat(78) + '稍後告訴你', '部署完成', '收到']
  const originals = replies.map((_, i) => '任務' + i + '🧪'.repeat(80) + '原文結尾')
  const ids = originals.map((body, i) => add({ chat_id: '1', message_id: String(2000 + i) }, body))
  await hook('UserPromptSubmit', 'promises', { dids: ids })
  replies.forEach((text, i) => L.mainReplied(null, 3000 + i, 2000 + i, text, '1'))
  await hook('SessionEnd')
  await hook('SessionStart', '', { source: 'resume' })
  await Bun.sleep(0)
  await M.pump()
  expect(offers).toHaveLength(1)
  const { content, meta } = offers[0]!
  expect(meta.did.split(',')).toHaveLength(1)
  expect(content).toContain('切斷前你回過這幾則舊訊息，不是新的指示。先查做到哪：做過的不要重做，沒做完的接著做；已經做完的不用再回，處理完用 handoff_done 勾掉。')
  const batch = J.get('msg', meta.did)!.event
  expect(L.openHandoffsLines().find(line => line.includes(batch))).toContain(`切斷前回過的 ${ids.length} 則舊訊息，不是新的指示。先查做到哪：做過的不要重做，沒做完的接著做`)
  const preview = (text: string) => Array.from(text).slice(0, 80).join('')
  const pulled = M.renderPulled([J.get('msg', meta.did)!])
  const full = L.ledgerQueryTool({ handoff: batch })
  for (const [i, id] of ids.entries()) {
    expect(J.get('msg', id)?.state).not.toBe('done')
    expect(content.includes(preview(originals[i]!))).toBe(i < 30)
    expect(pulled.includes(preview(originals[i]!))).toBe(i < 30)
    if (i < 30) expect(content).toContain(preview(replies[i]!))
    expect(full).toContain(preview(replies[i]!))
  }
  expect(pulled).toContain(`+${ids.length - 30} 則，完整清單見 ledger_query(handoff="${batch}")`)
  expect(content).not.toContain('原文結尾')
  expect(content).not.toContain('稍後告訴你')
  await hook('UserPromptSubmit', 'check', { dids: [meta.did] })
  L.mainReplied(null, 4444, undefined, '一般公告', '1')
  expect(L.__events().mainObs(batch).map(o => o.kind)).toEqual(['joey'])
  expect((await hook('Stop', 'check')).block).toContain('回 Joey')
  await hook('Stop', 'check', { phase: 'final' })
  expect(L.__events().get(batch)?.state).toBe('open')
  expect(readFileSync(L.openHandoffsFile(), 'utf8')).toContain(batch)
  expect(await L.callMainTool('handoff_done', { id: batch }, 'main')).toContain('已勾掉')
  expect(L.__events().get(batch)?.state).toBe('closed')
  for (const id of ids) expect(J.get('msg', id)?.state).toBe('done')
  expect(readFileSync(L.openHandoffsFile(), 'utf8')).not.toContain(batch)
  await hook('SessionEnd')
  offers.length = 0
})
