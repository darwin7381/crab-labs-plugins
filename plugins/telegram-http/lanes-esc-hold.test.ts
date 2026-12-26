import { mainToolUse } from './test-fixtures/main-tool.ts'
import { stateChanges } from './lanes-retention.ts'
// WO-157c: an Esc-held item rides a different turn, and a person's item never leads a wake.
import { appendRow, finishedTurn, interruptRow } from './test-fixtures/turn-interrupt.ts'
import { test, expect, setSystemTime } from 'bun:test'
import { appendFileSync, mkdtempSync, readFileSync, renameSync, truncateSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createMain, INTERRUPTED_LINE, MAIN_STUCK_MS, OFFER_LEASE_MS, type MainEnv } from './lanes-main.ts'
import { Journal } from './lanes-state.ts'
import { promptState, turnMark } from './lanes-turn-transcript.ts'
import { ScreenStatus } from './screen-status.ts'
import { isClaudeCmd } from './duty-officer.ts'

const SID = 'a20fb7c0-f35a-4365-9a21-9e16e9f78fed', PID = 424242
let np = 0, nm = 500

async function bench(pid = PID, overrides: Partial<MainEnv> = {}) {
  const offers: any[] = [], told: Array<{ text: string; rule: string }> = []
  const dir = mkdtempSync(join(tmpdir(), 'esc-hold-')), transcript = join(dir, 'main.jsonl')
  const logs: string[] = []
  const E = { journal: new Journal(join(dir, 'state.jsonl')), agent: 'adam', log: (_level: string, msg: string) => { logs.push(msg) },
    offer: async (notif: any) => { offers.push(notif); return true }, streamOpen: () => true, info: () => null, done: () => {}, undone: () => {},
    tellJoey: (text: string, rule: string) => { told.push({ text, rule }) }, expectedSession: () => [SID], pidAlive: () => true, refused: () => {},
    genChanged: () => {}, context: () => 'rules', ...overrides }
  const M = createMain(E)
  M.initMain()
  await M.mainEvent({ event: 'SessionStart', pid, session_id: SID, transcript_path: transcript, source: 'startup' })
  const hook = (event: string, o: Record<string, unknown> = {}) => M.mainEvent({ event, pid, session_id: SID,
    ...(event === 'PostToolUse' && !o.sub && mainToolUse(transcript)), ...o } as any)
  const send = async (kind: 'joey' | 'peer', text: string): Promise<string> => {
    const mid = String(++nm)
    const meta = kind === 'joey' ? { chat_id: '1', message_id: mid, user: 'joey' } : { chat_id: 'eve', user: 'eve', btcc_msg_id: mid }
    const id = M.enqueue(kind, { method: 'notifications/claude/channel', params: { content: text, meta } }, { via: kind === 'joey' ? 'tg' : 'inbox', event: `ev-${mid}` })
    await M.pump()
    return id
  }
  const row = (id: string) => M.items(r => r.id === id)[0]
  const dids = (n: any): string[] => String(n.params.meta.did).split(',')
  const esc = (p: string) => { appendRow(transcript, interruptRow(SID, p)); expect(M.checkTranscript()).toBe(true) }
  /** the main takes the offer in (its prompt names the dids), opens a tool, and Joey presses Esc: the transcript gains the interruption marker */
  const takeAndEsc = async (): Promise<string> => {
    const p = `p-${++np}`
    await hook('UserPromptSubmit', { prompt_id: p, dids: dids(offers.at(-1)) })
    await hook('PreToolUse', { prompt_id: p, tool_name: 'Bash', tool_input: { command: 'sleep 60' } })
    esc(p)
    expect(M.mainPhase()).toBe('idle')
    return p
  }
  return { M, offers, told, hook, send, row, dids, takeAndEsc, esc, logs, transcript, E }
}

test('Esc, then nothing: the cut item retains its original binding; no offer and no alarm, even past MAIN_STUCK_MS', async () => {
  const b = await bench()
  const a = await b.send('joey', '數 60 秒的 sha256')
  expect(b.offers.length).toBe(1)
  const p = await b.takeAndEsc()
  expect(b.row(a)).toMatchObject({ state: 'bound', prompt_id: p })
  await b.M.pump(); await b.M.tick()
  await b.M.tick(Date.now() + MAIN_STUCK_MS + 60_000)
  expect(b.offers.length).toBe(1)                                          // the main is not woken to do again what Joey stopped
  expect(b.told).toEqual([])                                               // Joey's own item: neither the untaken path nor 主線收不到訊息
})

test('Esc, then a new message: offered within the same pump, the cut item riding after it with Chiron\'s line in front; one prompt binds both', async () => {
  const b = await bench()
  const a = await b.send('joey', '數 60 秒的 sha256')
  await b.takeAndEsc()
  const c = await b.send('joey', '收到 2 嗎')
  expect(b.offers.length).toBe(2)
  const n = b.offers[1], text = String(n.params.content)
  expect(b.dids(n)).toEqual([c])
  expect(text).not.toContain('數 60 秒的 sha256')
  const p = `p-${++np}`
  const r = await b.hook('UserPromptSubmit', { prompt_id: p, dids: b.dids(n) })
  expect(r.additionalContext).toContain(INTERRUPTED_LINE)
  expect(b.logs.filter(line => line.startsWith('lanes: pull '))).toEqual([
    'lanes: pull event=UserPromptSubmit tool_use_id=- agent_id=false agent_type=false check=not_required',
  ])
  expect(r.additionalContext).toContain('數 60 秒的 sha256')
  expect([b.row(a).state, b.row(c).state]).toEqual(['bound', 'bound'])
  expect([b.row(a).prompt_id, b.row(c).prompt_id]).toEqual([p, p])
})

test('a message that came in during the cut turn (never in the conversation) is offered as soon as the turn is closed, the cut item riding', async () => {
  const b = await bench()
  const a = await b.send('joey', '第一則')
  const p = `p-${++np}`
  await b.hook('UserPromptSubmit', { prompt_id: p, dids: b.dids(b.offers[0]) })
  await b.hook('PreToolUse', { prompt_id: p, tool_name: 'Bash' })
  const c = await b.send('joey', '第二則')                                  // the main is in its turn: queued, not offered
  expect(b.offers.length).toBe(1)
  b.esc(p)
  await b.M.pump()
  expect(b.offers.length).toBe(2)
  expect(b.dids(b.offers[1])).toEqual([c])
  expect(b.offers[1].params.content).not.toContain('第一則')
  const next = await b.hook('UserPromptSubmit', { prompt_id: 'next', dids: [c] })
  expect(next.additionalContext).toContain('第一則')
  expect(b.row(a).prompt_id).toBe('next')
})

test('a turn the main starts by itself pulls the cut item at its first boundary, the line in front of it', async () => {
  const b = await bench()
  const a = await b.send('joey', '第一則')
  await b.takeAndEsc()
  const p = `p-${++np}`
  await b.hook('UserPromptSubmit', { prompt_id: p })                      // Joey typed on the screen (no item named)
  expect(b.row(a).state).toBe('queued')
  const r: any = await b.hook('PostToolUse', { prompt_id: p, tool_name: 'Read' })
  expect(String(r.additionalContext)).toContain('〔交給主線｜')
  expect(String(r.additionalContext)).toContain(`${INTERRUPTED_LINE}\n<channel source="telegram" `)
  expect(b.row(a)).toMatchObject({ state: 'bound', prompt_id: p })
  expect(b.offers.length).toBe(1)
})

test('a turn that never got its Stop (the next prompt began): its items are held and pulled into the new turn with the line, never offered alone', async () => {
  const b = await bench()
  const a = await b.send('joey', '第一則')
  const p1 = `p-${++np}`, p2 = `p-${++np}`
  await b.hook('UserPromptSubmit', { prompt_id: p1, dids: b.dids(b.offers[0]) })
  await b.hook('PreToolUse', { prompt_id: p1, tool_name: 'Bash' })
  await b.hook('UserPromptSubmit', { prompt_id: p2 })
  expect(b.row(a)).toMatchObject({ state: 'queued', reason: 'interrupted' })
  const r: any = await b.hook('Stop', { prompt_id: p2 })
  expect(String(r.block)).toContain(`${INTERRUPTED_LINE}\n<channel source="telegram" `)
  expect(b.offers.length).toBe(1)
})

test('a colleague\'s cut item no new turn took within MAIN_STUCK_MS: the untaken path (Joey told in its words, offered once more, the line first); Joey\'s cut item rides it', async () => {
  const b = await bench()
  const a = await b.send('peer', 'eve：幫我跑一下備份')
  await b.takeAndEsc()
  await b.M.tick(Date.now() + MAIN_STUCK_MS - 60_000)
  expect(b.offers.length).toBe(1); expect(b.told).toEqual([])             // within MAIN_STUCK_MS: held
  const later = Date.now() + MAIN_STUCK_MS + 1_000
  await b.M.tick(later)
  expect(b.told.length).toBe(1)
  expect(b.told[0].rule).toBe('main-stuck')
  expect(b.told[0].text).toMatch(/^主線疑似卡死：交給它的訊息 \d+ 分鐘沒有被接手（行程還活著，但沒有開始新的回合）。有 1 則訊息等它，我再交給它一次。$/)
  expect(b.offers.length).toBe(2)
  expect(b.offers[1].params.content).not.toContain('eve：幫我跑一下備份')
  const next = await b.hook('UserPromptSubmit', { prompt_id: 'new-after-timeout', dids: b.dids(b.offers[1]) })
  expect(next.additionalContext).toContain(INTERRUPTED_LINE)
  expect(next.additionalContext).toContain('eve：幫我跑一下備份')
  expect(b.row(a)).toMatchObject({ state: 'bound', prompt_id: 'new-after-timeout' })
  expect(b.told.map(x => x.rule)).toEqual(['main-stuck', 'main-unstuck'])                                            // one notice per episode

  const j = await bench()                                                  // Joey's and a colleague's item cut in one turn
  const x = await j.send('joey', 'Joey 的')
  const p = `p-${++np}`
  await j.hook('UserPromptSubmit', { prompt_id: p, dids: j.dids(j.offers[0]) })
  const y = await j.send('peer', '同事的')
  await j.hook('PostToolUse', { prompt_id: p, tool_name: 'Read' })        // pulled into the turn
  await j.hook('PreToolUse', { prompt_id: p, tool_name: 'Bash' })
  j.esc(p)
  await j.M.pump()
  expect(j.offers.length).toBe(1)
  await j.M.tick(Date.now() + MAIN_STUCK_MS + 1_000)
  const riding = await j.hook('UserPromptSubmit', { prompt_id: 'both', dids: j.dids(j.offers[1]) })
  expect(riding.additionalContext).toContain('Joey 的')
  expect(riding.additionalContext).toContain('同事的')
  expect(j.row(y).prompt_id).toBe('both')
  expect(j.row(x).reason).toBe('interrupted')
})

test('a take member gets the same wake for a colleague\'s cut item; Onsen, not the connector, tells Joey', async () => {
  const receiver = { mode: { active: true }, claims: { owns: () => true, contextPrefix: () => '', blocked: () => false, handbackInTurn: () => false,
    checkMainCall: async () => 'open', inSession: () => false, completed: () => false, callsInTurn: () => [], waitingForMainCall: () => false },
    receive: async () => ({ given: new Set(), gone: new Set() }), bind: () => {}, report: () => 0 }
  const b = await bench(PID, { itemReceiver: () => receiver as any })
  await b.send('peer', 'eve：幫我跑一下備份')
  await b.takeAndEsc()
  await b.M.tick(Date.now() + MAIN_STUCK_MS - 60_000)
  expect(b.offers.length).toBe(1)
  await b.M.tick(Date.now() + MAIN_STUCK_MS + 1_000)
  expect(b.offers.length).toBe(2)
  expect(b.offers[1].params.meta.did).toBe('interrupt-wake')
  expect(b.told).toEqual([])
  const next = await b.hook('UserPromptSubmit', { prompt_id: 'new-after-timeout', dids: b.dids(b.offers[1]) })
  expect(next.additionalContext).toContain('eve：幫我跑一下備份')
})

test('an offer nobody took: the lease retries only the fresh lead; the old payload stays bound', async () => {
  const b = await bench()
  const a = await b.send('joey', '第一則')
  await b.takeAndEsc()
  const c = await b.send('joey', '第二則')
  expect(b.dids(b.offers[1])).toEqual([c])
  await b.M.tick(Date.now() + OFFER_LEASE_MS + 1_000)
  expect(b.row(a).reason).not.toBe('offer_untaken')
  expect(b.offers.length).toBe(3)
  expect(b.dids(b.offers[2])).toEqual([c])
  expect(b.row(a).state).toBe('bound')
})

test('outbound PreToolUse can read the live PID and prompt for C16 across a session mismatch, without reopening it', async () => {
  const b = await bench(), prompt = 'claims'
  const id = await b.send('joey', 'restart mock-api')
  await b.hook('UserPromptSubmit', { prompt_id: prompt, dids: [id] })
  await b.hook('PostToolUse', { prompt_id: prompt, tool_name: 'Bash', tool_response: '{"error":"forbidden"}' })
  const event = { prompt_id: prompt, session_id: 'different-session', tool_name: 'mcp__inbox__send_to_agent' }
  const before = JSON.stringify([...stateChanges(b.E.journal.path)])
  for (const tool_name of [event.tool_name, 'mcp__telegram__reply']) {
    const reply = await b.hook('PreToolUse', { ...event, tool_name })
    expect(reply.turn).toMatchObject({ prompt_id: prompt, items: [{ id }], calls: [{ name: 'Bash', result: '{"error":"forbidden"}' }] })
  }
  for (const other of [{ pid: PID + 1 }, { prompt_id: 'old' }, { sub: true }, { tool_name: 'Bash' }]) {
    expect(await b.hook('PreToolUse', { ...event, ...other })).toEqual({})
  }
  expect(JSON.stringify([...stateChanges(b.E.journal.path)])).toBe(before)
  b.esc(prompt)
  expect(await b.hook('PreToolUse', event)).toEqual({})
  expect(b.M.currentGen()).toMatchObject({ state: 'idle', interrupted_prompt: prompt })
})

test('300 transcript appends write main rows only at turn boundaries', async () => {
  const b = await bench(), p = 'busy'
  const mainRows = () => [...stateChanges(b.E.journal.path)].filter(row => row.rec === 'main')
  const before = mainRows().length
  await b.hook('UserPromptSubmit', { prompt_id: p })
  for (let n = 0; n < 300; n++) {
    appendRow(b.transcript, { type: 'assistant', sessionId: SID, promptId: p, uuid: String(n) })
    expect(b.M.checkTranscript()).toBe(false)
  }
  expect(mainRows().length - before).toBe(1)
  appendRow(b.transcript, { type: 'assistant', sessionId: SID, promptId: p, uuid: 'before-hook' })
  await b.hook('PreToolUse', { prompt_id: p, tool_name: 'Read' })
  b.esc(p)
  appendRow(b.transcript, { ...interruptRow(SID, p), uuid: 'latest-marker' })
  expect(b.M.checkTranscript()).toBe(false)
  appendRow(b.transcript, { type: 'assistant', sessionId: SID, parentUuid: 'latest-marker' })
  b.M.checkTranscript()
  const edges = mainRows().slice(before)
  expect(edges.map(row => row.state)).toEqual(['in_turn', 'in_turn', 'idle', 'in_turn'])
  expect(edges[1].turn_mark.size).toBeGreaterThan(edges[0].turn_mark.size)
  expect(edges[2].ended_by).toBe('interrupted')
  expect(edges[3].turn_mark.size).toBeGreaterThan(edges[2].turn_mark.size)
})

for (const scenario of [
  'ended', 'late ending', 'lost PostToolUse', 'partial then complete', 'running', 'held', 'veto', 'wrong parent',
  'old summary', 'other prompt', 'other inode', 'other session', 'new request', 'queued prompt', 'another branch',
  'API error', 'interruption', 'missing user', 'unknown', 'sidechain', 'oversized prompt', 'outside tail',
]) test('tick after restart: ' + scenario, async () => {
  let idle = true
  const b = await bench(PID, { screenIdle: () => idle }), prompt_id = 'gap'
  writeFileSync(b.transcript, '')
  if (scenario === 'ended') truncateSync(b.transcript, 1_400_000_000)
  appendFileSync(b.transcript, '\n')
  const write = (row: object) => appendRow(b.transcript, row)
  const [reply, summary, duration, snapshot] = finishedTurn(SID, prompt_id)
  if (scenario !== 'missing user') write({ type: 'user', sessionId: SID, promptId: prompt_id, uuid: 'input' })
  if (scenario === 'old summary') { write(reply); write(summary) }
  const first = await b.send('peer', 'in progress')
  await b.hook('UserPromptSubmit', { prompt_id, dids: [first] })
  const next = await b.send('peer', 'please stop')
  if (scenario === 'held') await b.hook('StopHeld', { prompt_id })
  if (scenario === 'lost PostToolUse') {
    write({ ...reply, uuid: 'tool', message: { content: [{ type: 'tool_use' }] } })
    await b.hook('PreToolUse', { prompt_id, tool_name: 'Bash' })
  }
  await b.M.stop()
  if (scenario === 'other inode') {
    renameSync(b.transcript, b.transcript + '.old')
    writeFileSync(b.transcript, readFileSync(b.transcript + '.old'))
  }
  if (scenario === 'lost PostToolUse') write({ type: 'user', sessionId: SID, message: { content: [{ type: 'tool_result' }] } })
  if (scenario === 'oversized prompt') write({ type: 'user', sessionId: SID, promptId: 'B', text: 'b'.repeat(270_000) })
  if (scenario === 'outside tail') write({ type: 'attachment', text: 'a'.repeat(1024 * 1024) })
  if (scenario === 'unknown') write({ type: 'unknown' })
  const finish = () => {
    if (scenario !== 'old summary') {
      write(scenario === 'API error' ? { ...reply, isApiErrorMessage: true } : scenario === 'interruption' ? interruptRow(SID, prompt_id) :
        scenario === 'sidechain' ? { ...reply, isSidechain: true } : reply)
      if (scenario === 'running') return
      write(scenario === 'veto' ? { ...summary, hookErrors: ['continue'] } : summary)
    }
    write({ ...duration, sessionId: scenario === 'other session' ? 'other' : SID,
      parentUuid: scenario === 'wrong parent' ? 'another-summary' : summary.uuid })
    if (scenario === 'partial then complete') appendFileSync(b.transcript, JSON.stringify(snapshot))
    else write(snapshot)
    if (scenario === 'new request') write({ type: 'api-request', querySource: 'repl_main_thread' })
    if (scenario === 'queued prompt') write({ type: 'queue-operation', operation: 'enqueue', content: 'B' })
    if (scenario === 'other prompt') write({ type: 'user', sessionId: SID, promptId: 'B' })
    if (scenario === 'another branch') write({ ...reply, parentUuid: 'other', isSidechain: true })
  }
  if (scenario !== 'late ending') finish()
  const journal = new Journal(b.E.journal.path)
  journal.load()
  const restored = createMain({ ...b.E, journal })
  const start = Date.now()
  restored.initMain()
  await restored.pump()
  if (scenario === 'late ending') finish()
  const pending = () => {
    expect(restored.currentGen()).toMatchObject({ state: 'in_turn', prompt_id })
    expect(journal.get('msg', first)?.state).toBe('bound')
    expect(journal.get('msg', next)?.state).toBe('queued')
    expect(b.offers).toHaveLength(1)
  }
  pending()
  await restored.tick(start + 59_999)
  pending()
  idle = false
  await restored.tick(start + 61_000)
  pending()
  idle = true
  await restored.tick(start + 65_000)
  if (scenario === 'partial then complete') {
    pending()
    appendFileSync(b.transcript, '\n')
    await restored.tick(start + 70_000)
  }
  if (['ended', 'late ending', 'lost PostToolUse', 'partial then complete', 'outside tail', 'oversized prompt', 'missing user', 'unknown'].includes(scenario)) {
    expect(restored.currentGen()).toMatchObject({ state: 'idle', stopped_prompt: prompt_id })
    expect(restored.currentGen()?.tool_open).toBeUndefined()
    expect(journal.get('msg', first)).toMatchObject({ state: 'done', received: 'stop' })
    expect(b.offers.map(b.dids)).toEqual([[first], [next]])
  } else pending()
})

test('restart takes EOF even when an open turn has an older journal mark', async () => {
  const b = await bench(), p = 'before-restart'
  await b.hook('UserPromptSubmit', { prompt_id: p })
  appendRow(b.transcript, interruptRow(SID, p))
  const journal = new Journal(b.E.journal.path)
  journal.load()
  const restored = createMain({ ...b.E, journal })
  restored.initMain()
  expect(restored.checkTranscript()).toBe(false)
  expect(restored.currentGen()).toMatchObject({ state: 'in_turn', prompt_id: p })
  appendRow(b.transcript, interruptRow(SID, p))
  expect(restored.checkTranscript()).toBe(true)
})

test('sandwich-master gen 22678 at 12:50:01, :16, :32Z keeps ho-08734f in the same running turn', async () => {
  const base = Date.parse('2026-11-30T12:50:00Z'), p = 'f8fe35f0-f759-4e44-ad50-4f8b50910783'
  setSystemTime(base - 10_000)
  try {
    const b = await bench(22678)
    await b.hook('UserPromptSubmit', { prompt_id: p })
    const work = await b.send('peer', 'ho-08734f')
    const first = await b.hook('PostToolUse', { prompt_id: p })
    const replies = [first.additionalContext!]
    expect(b.row(work)).toMatchObject({ state: 'bound', prompt_id: p })
    for (const [idle, pull] of [[1, 10], [16, 25], [32, 34]]) {
      setSystemTime(base + (idle - 4) * 1000)
      b.M.statusChanged()
      expect(b.M.checkTranscript()).toBe(false)
      setSystemTime(base + idle * 1000)
      b.M.statusChanged()
      expect(b.M.checkTranscript()).toBe(false)
      expect(b.M.currentGen()).toMatchObject({ state: 'in_turn', prompt_id: p })
      const fresh = await b.send('peer', 'new arrival ' + idle)
      setSystemTime(base + pull * 1000)
      const result = await b.hook('PostToolUse', { prompt_id: p })
      expect(result.additionalContext).toContain(fresh)
      replies.push(result.additionalContext!)
      expect(b.row(work)).toMatchObject({ state: 'bound', prompt_id: p })
    }
    expect(replies.filter(text => text.includes('ho-08734f'))).toHaveLength(1)
    const journal = [...stateChanges(b.E.journal.path)]
    expect(journal.filter(l => l.id === work && l.reason === 'pulled into the running turn ' + p)).toHaveLength(1)
    expect(journal.filter(l => l.id === work && l.reason === 'interrupted')).toBeEmpty()
    expect(b.offers).toBeEmpty()
  } finally { setSystemTime() }
})

test('a missing terminal hook leaves the original binding in place through the stuck alert', async () => {
  const b = await bench(), id = await b.send('joey', 'slow tool')
  await b.hook('UserPromptSubmit', { prompt_id: 'silent', dids: [id] })
  await b.hook('PreToolUse', { prompt_id: 'silent', tool_name: 'Bash' })
  await b.M.tick(Date.now() + MAIN_STUCK_MS + 1)
  expect(b.told.map(x => x.rule)).toEqual(['main-stuck'])
  expect(b.row(id)).toMatchObject({ state: 'bound', prompt_id: 'silent' })
  expect(b.offers).toHaveLength(1)
  b.E.pidAlive = () => false
  await b.M.tick()
  expect(b.M.mainPhase()).toBe('gone')
  expect(b.row(id)).toMatchObject({ state: 'queued', reason: 'interrupted', cut_by: 'gen_end' })
})

test('only a complete, newly appended main user marker for this session and prompt cuts the turn', async () => {
  const b = await bench(), p = 'matched', marker = interruptRow(SID, p)
  appendRow(b.transcript, marker)
  appendFileSync(b.transcript, JSON.stringify(marker).slice(0, -1))
  await b.hook('UserPromptSubmit', { prompt_id: p })
  appendFileSync(b.transcript, '}\n')
  for (const override of [
    { sessionId: 'another', session_id: SID }, { promptId: 'older' }, { promptId: undefined },
    { isSidechain: true }, { agentId: 'worker' }, { interruptedMessageId: undefined },
    { type: 'assistant' }, { rowSource: 'user' }, { message: { role: 'user', content: [{ type: 'tool_result', content: marker.message.content }] } },
  ]) appendRow(b.transcript, { ...marker, ...override })
  expect(b.M.checkTranscript()).toBe(false)
  appendFileSync(b.transcript, JSON.stringify(marker))
  expect(b.M.checkTranscript()).toBe(false)
  appendFileSync(b.transcript, '\n')
  expect(b.M.checkTranscript()).toBe(true)
  expect(b.M.checkTranscript()).toBe(false)
})

test.each(['hook', 'transcript'] as const)('same-prompt %s reopens with original bindings; an already offered lead has no copy of the old payload', async path => {
  const b = await bench(), id = await b.send('joey', 'original payload')
  const p = await b.takeAndEsc(), at = b.row(id).bound_at
  const lead = await b.send('joey', 'fresh lead')
  expect(b.offers[1].params.content).not.toContain('original payload')
  await b.hook('PreToolUse', { prompt_id: p, session_id: 'old-session' })
  await b.hook('PostToolUse', { prompt_id: p, sub: true })
  appendRow(b.transcript, { type: 'assistant', sessionId: SID, promptId: 'other' })
  expect(b.M.checkTranscript()).toBe(false)
  expect(b.M.mainPhase()).toBe('idle')
  if (path === 'transcript') {
    appendRow(b.transcript, { type: 'assistant', sessionId: SID, promptId: p })
    b.M.checkTranscript()
    expect(b.M.mainPhase()).toBe('in_turn')
  }
  const result = await b.hook('PostToolUse', { prompt_id: p })
  expect(result.additionalContext).toBeUndefined()
  expect(b.M.currentGen()).toMatchObject({ state: 'in_turn', prompt_id: p })
  expect(b.row(id)).toMatchObject({ state: 'bound', prompt_id: p, bound_at: at })
  expect(b.row(lead).state).toBe('offered')
  await b.hook('UserPromptSubmit', { prompt_id: p, dids: [lead] })
  expect(b.row(lead)).toMatchObject({ state: 'bound', prompt_id: p })
  expect(b.row(id).bound_at).toBe(at)
  expect(b.logs.filter(l => l.includes('reopened:'))).toHaveLength(1)
  await b.hook('Stop', { prompt_id: p, phase: 'final' })
  expect(b.row(id).state).toBe('done')
  expect(b.offers.filter(n => n.params.content.includes('original payload'))).toHaveLength(1)
})

test('a marker overtaken by a same-prompt hook, or replayed in a replaced transcript, cannot cut the turn', async () => {
  const b = await bench(), p = 'ordering', marker = interruptRow(SID, p)
  await b.hook('UserPromptSubmit', { prompt_id: p })
  appendRow(b.transcript, marker)
  await b.hook('PreToolUse', { prompt_id: p })
  expect(b.M.checkTranscript()).toBe(false)
  renameSync(b.transcript, b.transcript + '.old')
  writeFileSync(b.transcript, JSON.stringify(marker) + '\n')
  expect(b.M.checkTranscript()).toBe(false)
  appendRow(b.transcript, { ...marker, uuid: 'interrupt' })
  expect(b.M.checkTranscript()).toBe(true)
  const journal = new Journal(b.E.journal.path)
  journal.load()
  const restored = createMain({ ...b.E, journal })
  restored.initMain()
  appendRow(b.transcript, { type: 'assistant', sessionId: SID, parentUuid: 'interrupt' })
  restored.checkTranscript()
  expect(restored.currentGen()).toMatchObject({ state: 'in_turn', prompt_id: p })
  expect(restored.checkTranscript()).toBe(false)
})

test('a reversible Esc retains its Onsen claim until a distinct prompt commits the cut', async () => {
  const reports: string[] = [], bindings: string[] = []
  // v2 take: the main also asks the claims whether a spooled claim blocks takes, a hand-back is in this turn, and a held Call is still open
  const receiver = { mode: { active: true }, claims: { owns: () => true, contextPrefix: () => '', blocked: () => false, handbackInTurn: () => false,
    checkMainCall: async () => 'open', inSession: () => false, completed: () => false, callsInTurn: () => [], waitingForMainCall: () => false },
    receive: async () => ({ given: new Set(['claim']), gone: new Set() }),
    bind: (_refs: unknown, _session: string, prompt: string) => bindings.push(prompt),
    report: (_refs: unknown, outcome: string) => reports.push(outcome) }
  const b = await bench(PID, { itemReceiver: () => receiver as any })
  const id = b.M.enqueue('joey', { method: 'notifications/claude/channel', params: { content: 'claimed', meta: {} } },
    { fields: { onsen_items: [{ kind: 'message', from: 'joey', from_kind: 'human', onsen_item_id: 'claim' }] } })
  await Bun.sleep(0)
  const p = await b.takeAndEsc()
  expect(reports).toEqual([])
  await b.hook('PostToolUse', { prompt_id: p })
  expect(b.row(id)).toMatchObject({ state: 'bound', prompt_id: p })
  expect(bindings).toEqual([p])
  expect(reports).toEqual([])
  expect(b.offers).toHaveLength(1)
  b.esc(p)
  await b.hook('UserPromptSubmit', { prompt_id: 'other' })
  expect(reports).toEqual(['cut_person'])
})

test.each(['clear', 'resume'])('a %s SessionEnd ends the open turn while retaining the original process', async reason => {
  const b = await bench(), id = await b.send('joey', 'old session')
  await b.hook('UserPromptSubmit', { prompt_id: 'p', dids: [id] })
  await b.hook('SessionEnd', { reason })
  b.M.streamOpened(PID)
  expect(b.M.mainPid()).toBe(PID)
  expect(b.M.mainPhase()).toBe('starting')
  expect(b.row(id).state).toBe('queued')
  await b.hook('SessionStart', { source: reason, session_id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' })
  expect(b.M.mainPhase()).toBe('idle')
})

test('when the marker and its assistant child arrive in one poll the prompt is still running', async () => {
  const b = await bench(), p = 'same-append'
  await b.hook('UserPromptSubmit', { prompt_id: p })
  appendRow(b.transcript, { ...interruptRow(SID, p), uuid: 'marker' })
  appendRow(b.transcript, { type: 'assistant', sessionId: SID, parentUuid: 'marker' })
  expect(b.M.checkTranscript()).toBe(false)
  expect(b.M.currentGen()).toMatchObject({ state: 'in_turn', prompt_id: p })
})

test('review6 7 a rejected interrupt wake receipt stops subsequent ticks', async () => {
  const b = await bench(), j = b.E.journal, alerts:Error[] = []
  j.onStateError(e=>alerts.push(e))
  try {
    await b.send('peer','question')
    await b.takeAndEsc()
    j['store']!.db.exec(`CREATE TRIGGER reject_interrupt BEFORE INSERT ON transitions
      WHEN json_extract(NEW.fields,'$.interrupt_wake')=1 BEGIN SELECT RAISE(ABORT,'reject interrupt'); END`)
    const now = Date.now()+MAIN_STUCK_MS+1000
    for (let i=0;i<3;i++) await b.M.tick(now+i*5000)
    expect(b.offers.filter(n=>n.params.meta.did==='interrupt-wake')).toHaveLength(1)
    expect(alerts).toHaveLength(1)
    expect(alerts[0]?.message).toContain('reject interrupt')
    expect(j.failed).toBe(true)
  } finally { await b.M.stop(); j.close() }
})

for (const walled of [false, true]) test('a prompt with only a user row closes after 60 quiet seconds, wall active=' + walled, async () => {
  let wall = true
  const b = await bench(PID, { memberState: () => wall ? 'walled' : 'idle', screenIdle: () => true,
    usageWall: () => ({ walled: wall, clearedMs: wall ? null : Date.now() }) })
  await b.hook('UserPromptSubmit', { prompt_id: 'before' })
  await b.hook('StopFailure', { prompt_id: 'before', error: 'rate_limit' })
  const prompt_id = 'notice'
  const input = { type: 'user', sessionId: SID, promptId: prompt_id, message: { role: 'user', content: '<task-notification>done</task-notification>' } }
  // The transcript may flush the user row on either side of the hook.
  if (walled) appendRow(b.transcript, input)
  const start = Date.now()
  await b.hook('UserPromptSubmit', { source: 'task-notification', prompt_id })
  if (!walled) appendRow(b.transcript, input)
  const id = await b.send('peer', 'stop')
  b.M.checkTranscript()
  wall = walled
  await b.M.tick(start + 59_999)
  expect(b.M.mainPhase()).toBe('in_turn')
  expect(b.offers).toBeEmpty()
  await b.M.tick(Date.now() + 60_000)
  expect(b.M.mainPhase()).toBe(wall ? 'walled' : 'idle')
  expect(b.M.currentGen()?.prompt_id).toBeFalsy()
  if (wall) {
    expect(b.offers).toBeEmpty()
    wall = false
    await b.M.tick()
  }
  expect(b.offers.map(b.dids)).toEqual([[id]])
})

// Claude Code 2.1.x, 12-25 UTC. Keep the observed record order, including rows without timestamps.
const at = (time: string) => '2026-12-25T' + time + 'Z'
const queue = (time: string) => ({ type: 'queue-operation', timestamp: at(time) })
const user = (time: string, promptId: string) => ({ type: 'user', sessionId: SID, promptId, timestamp: at(time) })
const context = (time: string) => ({ type: 'attachment', timestamp: at(time), attachment: { type: 'hook_additional_context' } })
const endings = {
  'sandwich-duke': [
    { type: 'api-request', timestamp: at('12:50:25.372') },
    { type: 'assistant', timestamp: at('12:50:25.661'), isApiErrorMessage: true },
    queue('12:50:40.555'), queue('12:50:44.315'), user('12:50:44.341', 'bbcf8a50'), context('12:50:44.827'),
    { type: 'data-flow-records' }, { type: 'last-prompt' }, { type: 'mode' }, { type: 'permission-mode' },
    { type: 'atis-latch' }, { type: 'api-request-route' }, { type: 'api-request-route' },
    { type: 'file-history-snapshot' },
  ],
  'sandwich-master': [
    queue('12:51:09.000'), queue('12:51:09.308'), user('12:51:09.468', '8994c33d'), context('12:51:09.580'),
    queue('12:51:23.878'), queue('12:51:24.207'), user('12:51:24.429', '920b83cd'), context('12:51:24.581'),
    { type: 'file-history-snapshot' },
  ],
}
for (const [agent, rows] of Object.entries(endings)) for (const active of [true, false]) {
  test(agent + ' closes only the last notification after 60 s with background shells, wall active=' + active, async () => {
    let wall = true
    const screen = new ScreenStatus({ agent, lanesDir: tmpdir(), switchOn: () => true, judge: () => null, snap: async () => null,
      isClaude: isClaudeCmd, program: () => ({ state: wall ? 'walled' : 'idle' }), publish() {}, log() {} })
    screen.active()
    setSystemTime(Date.parse(at('12:50:40.000')))
    try {
      const b = await bench(PID, { memberState: () => wall ? 'walled' : 'idle', screenIdle: () => screen.idleScreen(),
        usageWall: () => ({ walled: wall, clearedMs: wall ? null : Date.now() }) })
      await b.hook('UserPromptSubmit', { prompt_id: 'before' })
      await b.hook('StopFailure', { prompt_id: 'before', error: 'rate_limit' })
      expect(b.M.mainPhase()).toBe('walled')
      let last = 0, prompt_id = ''
      for (const row of rows) {
        appendRow(b.transcript, row)
        if (!('promptId' in row)) continue
        prompt_id = row.promptId
        last = Date.parse(row.timestamp)
        setSystemTime(last)
        await b.hook('UserPromptSubmit', { prompt_id, source: 'task-notification' })
      }
      wall = active
      setSystemTime(last + 59_999)
      b.M.checkTranscript()
      const rule = '─'.repeat(80), hint = active ? '' : 'Try reviewing the change'
      const visible = ["You've hit your limit", rule, '❯ ' + hint, rule, '  3 shells · ctrl+t to show tasks'].join('\n')
      screen.sample({ at: Date.now(), seq: 1, cmd: '2.1.355', inMode: false, path: '/', text: visible, visible,
        visibleAnsi: hint ? visible.replace(hint, '\x1b[2m' + hint + '\x1b[0m') : visible })
      expect(screen.idleScreen()).toBe(true)
      await b.M.tick(last + 59_999)
      expect(b.M.currentGen()).toMatchObject({ state: 'in_turn', prompt_id })
      expect(b.M.currentGen()?.tool_open).toBeFalsy()
      await b.M.tick(last + 60_000)
      expect(b.M.mainPhase()).toBe(active ? 'walled' : 'idle')
      expect(b.M.currentGen()?.prompt_id).toBeFalsy()
    } finally { setSystemTime() }
  })
}

test('13:35 running prompt stops qualifying at api-request, including every later cut', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'prompt-')), 'turn.jsonl'), mark = turnMark(path)
  const input = user('13:35:05.163', '7ad58325')
  const rows = [
    input, context('13:35:06.109'), { type: 'last-prompt' }, { type: 'mode' }, { type: 'permission-mode' }, { type: 'atis-latch' },
    { type: 'api-request-route' }, { type: 'api-request-route' }, { type: 'api-request', timestamp: at('13:35:07.655') },
    { type: 'attachment', timestamp: at('13:35:09.554'), attachment: { type: 'thinking_drop' } }, { type: 'data-flow-records' },
    { type: 'assistant', timestamp: at('13:35:10.675'), message: { content: [{ type: 'thinking' }] } },
  ]
  let ran = false
  for (const row of rows) {
    appendRow(path, row)
    if (row.type === 'api-request') ran = true
    expect(promptState(mark, path, SID, input.promptId), row.type).toBe(ran ? undefined : 'not_run')
  }
})

test('large hook attachments can exceed 256 KiB together, but the user must be inside the bounded tail', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'prompt-')), 'turn.jsonl')
  appendRow(path, user('12:50:44.341', 'bbcf8a50'))
  const mark = turnMark(path)
  const large = { type: 'attachment', attachment: { type: 'hook_additional_context', content: 'x'.repeat(56 * 1024) } }
  for (let i = 0; i < 6; i++) appendRow(path, large)
  expect(promptState(mark, path, SID, 'bbcf8a50')).toBe('not_run')
  for (let i = 0; i < 14; i++) appendRow(path, large)
  expect(promptState(mark, path, SID, 'bbcf8a50')).toBeUndefined()
})

test('a complete user row at byte zero is inside an exactly 1 MiB file', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'prompt-')), 'turn.jsonl')
  const input = user('12:50:44.341', 'bbcf8a50')
  const attachment = { type: 'attachment', text: '' }
  const bytes = Buffer.byteLength(JSON.stringify(input) + '\n' + JSON.stringify(attachment) + '\n')
  appendRow(path, input)
  const mark = turnMark(path)
  appendRow(path, { ...attachment, text: 'x'.repeat(1024 * 1024 - bytes) })
  expect(promptState(mark, path, SID, input.promptId)).toBe('not_run')
})

test('metadata never hides another prompt, a sidechain, an interruption, a tool result or an uncertain tail', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'prompt-')), 'turn.jsonl')
  const input = user('12:51:24.429', '920b83cd'), extra = context('12:51:24.581')
  const check = () => promptState(turnMark(path), path, SID, input.promptId)
  for (const row of [
    { type: 'unknown' }, { type: 'api-request-blob' }, { type: 'api-request-shape' }, { type: 'system' },
    { type: 'call-started' }, { ...input, promptId: 'other' },
    { ...extra, promptId: 'other' }, { ...extra, sessionId: 'other' }, { ...extra, isSidechain: true },
    { ...extra, agentId: 'child' }, { ...extra, querySource: 'subagent' }, interruptRow(SID, input.promptId),
    { ...input, toolUseResult: {} }, { ...input, message: { content: [{ type: 'tool_result' }] } },
  ]) {
    writeFileSync(path, '')
    for (const r of [input, row, extra]) appendRow(path, r)
    expect(check()).toBeUndefined()
  }
  writeFileSync(path, '')
  for (const r of [input, extra, queue('12:51:25.000')]) appendRow(path, r)
  expect(check()).toBe('not_run')
  appendFileSync(path, JSON.stringify(extra))
  expect(check()).toBeUndefined()
})

test('an inconclusive prompt is read again only after size or mtime changes', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'prompt-')), 'turn.jsonl')
  const input = user('12:51:24.429', '920b83cd')
  appendRow(path, { ...input, type: 'xxxx' })
  utimesSync(path, 100, 100)
  const mark = turnMark(path)
  const check = () => promptState(mark, path, SID, input.promptId)
  expect(check()).toBeUndefined()
  writeFileSync(path, JSON.stringify(input) + '\n')
  utimesSync(path, 100, 100)
  expect(check()).toBeUndefined()
  utimesSync(path, 101, 101)
  expect(check()).toBe('not_run')
})

for (const evidence of ['open tool', 'thinking', 'api-request', 'assistant', 'partial', 'busy screen', 'missing user', 'other prompt', 'tool result', 'recent hook']) {
  test('keep an open prompt with ' + evidence, async () => {
    const prompt_id = 'slow', start = Date.now()
    const b = await bench(PID, { memberState: () => 'idle', screenIdle: () => !['thinking', 'busy screen'].includes(evidence) })
    await b.hook('UserPromptSubmit', { prompt_id })
    if (evidence !== 'missing user') appendRow(b.transcript, { type: 'user', sessionId: SID,
      promptId: evidence === 'other prompt' ? 'previous' : prompt_id,
      message: { role: 'user', content: evidence === 'tool result' ? [{ type: 'tool_result' }] : 'question' } })
    if (evidence === 'api-request' || evidence === 'thinking') appendRow(b.transcript, { type: 'api-request', querySource: 'repl_main_thread' })
    if (evidence === 'open tool') await b.hook('PreToolUse', { prompt_id, tool_name: 'Bash' })
    if (evidence === 'assistant') appendRow(b.transcript, { type: 'assistant', sessionId: SID, promptId: prompt_id })
    if (evidence === 'partial') appendFileSync(b.transcript, '{"type":"api-request"')
    b.M.checkTranscript()
    if (evidence === 'recent hook') {
      setSystemTime(start + 50_000)
      try { await b.hook('PreToolUse', { prompt_id, sub: true }) } finally { setSystemTime() }
    }
    await b.M.tick(start + 90_000)
    expect(b.M.currentGen()).toMatchObject({ state: 'in_turn', prompt_id })
  })
}
