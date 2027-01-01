import { expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BackgroundAgents } from './background-agents.ts'

const dispatch = (id: string, description: string, background = true) => ({ type: 'assistant', message: { content: [
  { type: 'tool_use', name: 'Agent', id, input: { description, run_in_background: background } }] } })
const launch = (tool: string, child: string) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: tool, content: 'launched' }] },
  toolUseResult: { status: 'async_launched', agentId: child } })
const notice = (id: string, tool?: string, status = 'completed') => `<task-notification>\n<task-id>${id}</task-id>\n${tool ? `<tool-use-id>${tool}</tool-use-id>\n` : ''}<status>${status}</status>\n<summary>finished</summary>\n</task-notification>`
const delivered = (text: string) => ({ type: 'user', origin: { kind: 'task-notification' }, message: { content: text } })
const lines = (...rows: any[]) => rows.map(r => JSON.stringify(r) + '\n').join('')

test('only the main dispatch and delivery decide membership, even across restart and a long silent tool', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idle-agents-')), file = join(dir, 'main.jsonl'), sub = join(dir, 'main', 'subagents')
  mkdirSync(sub, { recursive: true })
  const at = new Date('2026-11-28T23:15:10Z')
  writeFileSync(join(sub, 'agent-child.jsonl'), '')
  utimesSync(join(sub, 'agent-child.jsonl'), at, at)
  writeFileSync(join(sub, 'agent-unrelated.jsonl'), '')
  const add = (...rows: any[]) => appendFileSync(file, lines(...rows))
  const d = dispatch('one', '寫 MEXC 只掛單交易程式'), done = notice('child', 'one')
  add(dispatch('fg', 'foreground', false), { ...d, isSidechain: true }, d, d, launch('one', 'child'),
    { type: 'system', subtype: 'turn_duration' }, { type: 'queue-operation', operation: 'enqueue', content: done },
    { type: 'user', promptSource: 'user', message: { content: done } }, delivered(notice('child', 'one', 'in_progress')))
  const running = { agents: 1, agent_details: [{ description: '寫 MEXC 只掛單交易程式', last_activity_at: at.toISOString() }] }
  const reader = new BackgroundAgents()
  expect(reader.read(dir, 'main')).toEqual(running)
  add({ type: 'user', message: { content: 'x'.repeat(2 << 20) } })
  expect(new BackgroundAgents().read(dir, 'main')).toEqual(running)
  const newer = new Date(+at + 60_000)
  utimesSync(join(sub, 'agent-child.jsonl'), newer, newer)
  expect(reader.read(dir, 'main')?.agent_details[0]?.last_activity_at).toBe(newer.toISOString())
  add(delivered(done), d, launch('one', 'child')) // replayed context after the handback
  expect(reader.read(dir, 'main')).toEqual({ agents: 0, agent_details: [] })
})

test('failed launches, missing child files, sidecar association, task-id-only delivery and the first two dispatches', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idle-agents-')), file = join(dir, 'sid.jsonl'), sub = join(dir, 'sid', 'subagents')
  mkdirSync(sub, { recursive: true })
  writeFileSync(join(sub, 'agent-child.meta.json'), JSON.stringify({ requestShape: 'background', toolUseId: 'b', description: 'second' }))
  writeFileSync(file, lines(dispatch('err', 'refused'), { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'err', is_error: true }] } },
    dispatch('a', 'first'), dispatch('b', ''), dispatch('c', 'third')))
  const reader = new BackgroundAgents()
  const read = () => reader.read(dir, 'sid')
  expect(read()).toEqual({ agents: 3, agent_details: [{ description: 'first', last_activity_at: null }, { description: 'second', last_activity_at: null }] })
  const failed = notice('child', undefined, 'failed').replace('<status>', '<output-file>/tmp/output</output-file>\n<status>')
  appendFileSync(file, lines({ type: 'attachment', attachment: { type: 'queued_command', prompt: [{ type: 'text', text: failed }] } }))
  expect(read()?.agent_details.map(d => d.description)).toEqual(['first', 'third'])
  expect(new BackgroundAgents().read(dir, 'sid')).toEqual(read())
})

test('an unreadable main, a partial UTF-8 append, replacement, truncation and a different main', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idle-agents-')), file = join(dir, 's.jsonl')
  const reader = new BackgroundAgents(), read = () => reader.read(dir, 's')
  expect(read()).toBeNull()
  writeFileSync(file, '{"type":')
  expect(read()).toBeNull()
  appendFileSync(file, '"user"}\n')
  expect(read()?.agents).toBe(0)
  writeFileSync(file, lines({ type: 'user', message: { content: 'hello' } }))
  expect(read()?.agents).toBe(0)
  const row = Buffer.from(lines(dispatch('first', '驗證'))), split = row.indexOf('驗') + 1
  appendFileSync(file, row.subarray(0, split))
  expect(read()?.agents).toBe(0)
  appendFileSync(file, row.subarray(split))
  expect(read()?.agent_details[0]?.description).toBe('驗證')
  writeFileSync(file + '.new', lines(dispatch('second', 'replacement')))
  renameSync(file + '.new', file)
  expect(read()?.agent_details[0]?.description).toBe('replacement')
  writeFileSync(file, '')
  expect(read()?.agents).toBe(0)
  appendFileSync(file, 'unreadable json\n')
  expect(read()).toBeNull()
  expect(read()).toBeNull()
  writeFileSync(file, lines(dispatch('repaired', 'repaired')))
  expect(read()?.agent_details[0]?.description).toBe('repaired')
  writeFileSync(join(dir, 'next.jsonl'), lines(dispatch('n', 'new session')))
  expect(reader.read(dir, 'next')?.agents).toBe(1)
  rmSync(file)
  expect(read()).toBeNull()
})

test('replays a transcript rewritten to a larger size between reads, including a final record without a newline', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idle-agents-')), file = join(dir, 'main.jsonl')
  const reader = new BackgroundAgents(), read = () => reader.read(dir, 'main')
  writeFileSync(file, JSON.stringify(dispatch('a', 'old')))
  expect(read()?.agent_details[0]?.description).toBe('old')
  writeFileSync(file, lines({ type: 'user', message: { content: 'padding'.repeat(256) } }) + JSON.stringify(dispatch('b', 'new')))
  expect(read()).toEqual({ agents: 1, agent_details: [{ description: 'new', last_activity_at: null }] })
  appendFileSync(file, '\n' + lines(delivered(notice('child', 'b'))))
  expect(read()?.agents).toBe(0)
})

function session(...rows: any[]) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-history-')), file = join(dir, 'main.jsonl'), reader = new BackgroundAgents()
  writeFileSync(file, lines(...rows))
  return { dir, file, read: () => reader.read(dir, 'main'), add: (...rows: any[]) => appendFileSync(file, lines(...rows)) }
}
const running = (id: string) => [dispatch('tool-' + id, id), launch('tool-' + id, id)]
const preamble = '[SYSTEM NOTIFICATION - NOT USER INPUT]\n'

test('terminal notifications with a preamble, joined notices, multiple IDs and old spellings', () => {
  for (const status of ['completed', 'finished', 'failed', 'killed', 'stopped', 'cancelled', 'canceled']) {
    const s = session(...running('a'))
    s.add(delivered(notice('a', undefined, status)))
    expect(s.read()?.agents).toBe(0)
  }
  for (const msg of [notice('a') + '\n\n' + notice('b'), preamble + notice('a') + '\n\n' + preamble + notice('b')]) {
    const s = session(...running('a'), ...running('b'))
    expect(s.read()?.agents).toBe(2)
    s.add({ ...delivered(msg), joinedNoticeLengths: [notice('a').length, notice('b').length] })
    expect(s.read()).toEqual({ agents: 0, agent_details: [] })
  }
  const s = session(...running('a'), ...running('b'), ...running('c'))
  s.add(delivered(preamble + notice('a', undefined, 'stopped').replace('</task-id>', '</task-id>\n<task-id>b</task-id>\n<task-id>c</task-id>')))
  expect(s.read()?.agents).toBe(0)
  const old = session(...running('a'), ...running('b'))
  old.add(delivered(notice('a').replace('<status>completed</status>', '')),
    delivered(notice('b').replace('<summary>finished', '<summary>completed; waiting for its children')))
  expect(old.read()?.agents).toBe(0)
})

test('handback needs system delivery, ignores quoted child output and matches IDs over conflicting tool IDs', () => {
  const s = session(...running('a'), ...running('b'))
  const xml = notice('a')
  s.add({ type: 'user', message: { content: xml } }, { ...delivered(xml), turnOrigin: 'human' },
    { ...delivered(xml), isVisibleInTranscriptOnly: true }, { ...delivered(xml), origin: { kind: 'user' } },
    { type: 'queue-operation', operation: 'enqueue', content: xml },
    { type: 'attachment', isVisibleInTranscriptOnly: true, attachment: { type: 'queued_command', prompt: xml } },
    delivered(notice('a', undefined, 'running')), delivered(notice('unknown', 'tool-a')))
  expect(s.read()?.agents).toBe(2)
  s.add(delivered(notice('a', 'tool-b').replace('</task-notification>', '<result>' + notice('b') + '</result></task-notification>')))
  expect(s.read()?.agent_details.map(d => d.description)).toEqual(['b'])
  s.add({ type: 'attachment', attachment: { type: 'queued_command', origin: { kind: 'task-notification' }, prompt: [{ type: 'text', text: preamble + notice('b') }] } })
  expect(s.read()?.agents).toBe(0)
})

const use = (name: string, id: string, input: object) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', name, id, input }] } })
const result = (id: string, toolUseResult: object, error = false) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: error }] }, toolUseResult })

test('Claude Code 2.1.332 confirms a background Agent in the result when its input omits run_in_background', () => {
  const call = use('Agent', 'hold', { description: 'Hold a background slot longer', subagent_type: 'general-purpose', model: 'haiku' })
  const receipt = result('hold', { status: 'async_launched', isAsync: true, agentId: 'child' })
  const s = session(call)
  const sub = join(s.dir, 'main', 'subagents')
  mkdirSync(sub, { recursive: true })
  const time = new Date('2026-11-29T06:05:15.313Z')
  writeFileSync(join(sub, 'agent-child.jsonl'), '')
  utimesSync(join(sub, 'agent-child.jsonl'), time, time)
  expect(s.read()?.agents).toBe(0)
  s.add(receipt, receipt)
  expect(s.read()).toEqual({ agents: 1, agent_details: [{ description: 'Hold a background slot longer', last_activity_at: time.toISOString() }] })
  expect(new BackgroundAgents().read(s.dir, 'main')).toEqual(s.read())
  const done = notice('child', 'hold')
  s.add({ type: 'queue-operation', operation: 'enqueue', content: done })
  expect(s.read()?.agents).toBe(1)
  s.add(delivered(done))
  expect(s.read()).toEqual({ agents: 0, agent_details: [] })
  s.add(use('SendMessage', 'wake', { to: 'child' }), result('wake', { success: true }))
  expect(s.read()?.agents).toBe(1)
})

test('only a matching successful Agent or Task launch receipt confirms an implicit background dispatch', () => {
  const s = session(use('Agent', 'fg', { name: 'foreground' }), use('Task', 'bg', { description: 'Legacy task' }),
    use('Agent', 'err', {}), use('Bash', 'shell', {}))
  const asyncResult = { status: 'async_launched', isAsync: true, agentId: 'child' }
  s.add(result('shell', asyncResult), result('unknown', asyncResult), result('err', asyncResult, true),
    result('fg', { status: 'completed', agentId: 'foreground' }), use('SendMessage', 'm', { to: 'foreground' }), result('m', { success: true }))
  expect(s.read()?.agents).toBe(0)
  s.add(result('bg', asyncResult))
  expect(s.read()?.agent_details.map(d => d.description)).toEqual(['Legacy task'])
  const early = session(use('Agent', 'bg', {}), delivered(notice('child')), result('bg', asyncResult))
  expect(early.read()?.agents).toBe(0)
})

test('stop waits for delivery; a successful SendMessage wakes only a previously dispatched child', () => {
  const s = session(...running('a'))
  s.add(use('TaskStop', 's1', { task_id: 'a' }), result('s1', { success: false }, true),
    use('TaskStop', 's2', { task_id: 'a' }), result('s2', { task_id: 'a', task_type: 'local_agent', success: true }))
  expect(s.read()?.agents).toBe(1)
  s.add(delivered(notice('a', 'tool-a', 'killed')))
  expect(s.read()?.agents).toBe(0)
  s.add(use('SendMessage', 'm1', { to: 'a' }), result('m1', { success: false }, true),
    use('SendMessage', 'm2', { to: 'unknown' }), result('m2', { success: true, revivedAgentId: 'unknown' }))
  expect(s.read()?.agents).toBe(0)
  s.add(use('SendMessage', 'm3', { to: 'a' }), result('m3', { success: true, revivedAgentId: 'a' }),
    use('SendMessage', 'm4', { to: 'a' }), result('m4', { success: true }))
  expect(s.read()?.agent_details.map(d => d.description)).toEqual(['a'])
  s.add(delivered(notice('a', 'm3', 'failed')), result('m3', { success: true, revivedAgentId: 'a' }))
  expect(s.read()?.agents).toBe(0)
  expect(new BackgroundAgents().read(s.dir, 'main')).toEqual(s.read())
})

test('synchronous/failed launches, replay and a handback received before the launch ID is available', () => {
  const s = session(dispatch('x', 'sync'), result('x', { status: 'completed' }), dispatch('x', 'replayed'),
    dispatch('y', 'failed'), result('y', {}, true), dispatch('y', 'replayed'),
    dispatch('z', 'late'), delivered(notice('child')), launch('z', 'child'))
  expect(s.read()?.agents).toBe(0)
})

test('new SID, compaction, abandoned branches and replay select the active transcript history', () => {
  const node = (row: any, uuid: string, parentUuid: string | null) => ({ ...row, uuid, parentUuid, sessionId: 'main' })
  const root = node({ type: 'user', message: { content: 'start' } }, 'root', null)
  const s = session(root, node(dispatch('t', 'A'), 'A', 'root'), node(launch('t', 'a'), 'launch', 'A'))
  expect(s.read()?.agents).toBe(1)
  s.add(node(delivered(notice('a')), 'returned', 'launch'))
  expect(s.read()?.agents).toBe(0)
  s.add(node(dispatch('b', 'B'), 'B', 'launch'))
  expect(s.read()?.agent_details.map(d => d.description)).toEqual(['A', 'B'])
  s.add(node({ type: 'system', subtype: 'compact_boundary', logicalParentUuid: 'B' }, 'cut', null),
    node({ type: 'user', isCompactSummary: true, message: { content: 'summary' } }, 'sum', 'cut'),
    node({ type: 'assistant', message: { content: [] } }, 'after', 'sum'))
  expect(s.read()?.agents).toBe(2)
  s.add(node({ type: 'assistant', message: { content: [] } }, 'other', 'returned'),
    node(dispatch('t', 'duplicate'), 'A', 'root'), { ...dispatch('old', 'wrong SID'), sessionId: 'old' })
  expect(s.read()?.agents).toBe(0)
  const reader = new BackgroundAgents(), fresh = join(s.dir, 'new.jsonl')
  writeFileSync(fresh, '')
  expect(reader.read(s.dir, 'new')?.agents).toBe(0)
  writeFileSync(fresh, lines({ ...dispatch('old', 'old'), sessionId: 'main' }, { type: 'user', isCompactSummary: true }))
  expect(reader.read(s.dir, 'new')?.agents).toBe(0)
  writeFileSync(fresh, '{"type"')
  expect(reader.read(s.dir, 'new')).toBeNull()
})

test('a separately appended newline does not hide an in-place rewrite; appending to a bad row permits a later repair', () => {
  const s = session(), old = JSON.stringify(dispatch('old', 'old'))
  writeFileSync(s.file, old)
  expect(s.read()?.agents).toBe(1)
  appendFileSync(s.file, '\n')
  expect(s.read()?.agents).toBe(1)
  const dummy = JSON.stringify({ type: 'user' }).padEnd(Buffer.byteLength(old)) + '\n'
  writeFileSync(s.file, dummy + lines({ type: 'user' }))
  expect(s.read()).toEqual({ agents: 0, agent_details: [] })
  appendFileSync(s.file, 'oops\n')
  expect(s.read()).toBeNull()
  s.add(dispatch('a', 'A'))
  expect(s.read()).toBeNull()
  writeFileSync(s.file, dummy + lines({ type: 'user' }) + 'null\n' + lines(dispatch('a', 'A'), dispatch('b', 'B')))
  expect(s.read()?.agents).toBe(2)
})

test('a late or initially incomplete sidecar can supply an identity without recounting old unrelated children', () => {
  const s = session(dispatch('a', '')), sub = join(s.dir, 'main', 'subagents'), side = join(sub, 'agent-child.meta.json')
  mkdirSync(sub, { recursive: true })
  writeFileSync(side, '{')
  expect(s.read()?.agent_details[0]?.description).toBe('')
  writeFileSync(side, JSON.stringify({ toolUseId: 'a', description: 'late' }))
  expect(s.read()?.agent_details[0]?.description).toBe('late')
  s.add(delivered(notice('child')))
  expect(s.read()?.agents).toBe(0)
})

test('a delayed sidecar for a returned child outside the first two rows updates the total', () => {
  const s = session(...running('a'), ...running('b'), dispatch('t-c', 'C'), delivered(notice('c')))
  expect(s.read()?.agents).toBe(3)
  const sub = join(s.dir, 'main', 'subagents')
  mkdirSync(sub, { recursive: true })
  writeFileSync(join(sub, 'agent-c.meta.json'), JSON.stringify({ toolUseId: 't-c' }))
  expect(s.read()?.agents).toBe(2)
})

test('a replay of an old run notification cannot close a later SendMessage revival', () => {
  const s = session(...running('a'), ...running('b'))
  const old = { ...delivered(notice('a') + '\n' + notice('b')), joinedNoticeRunIds: ['old-a', 'old-b'] }
  s.add(old, use('SendMessage', 'wake', { to: 'a' }), result('wake', { success: true, resumedAgentId: 'a' }),
    { ...delivered(notice('a')), origin: { kind: 'task-notification', runId: 'old-a' } })
  expect(s.read()?.agents).toBe(1)
  s.add({ type: 'user', turnOrigin: 'task_notification', message: { content: notice('a') } })
  expect(s.read()?.agents).toBe(0)
})

test('two launch results identifying the same child and a queued human prompt', () => {
  const s = session(...running('a'), dispatch('second', 'duplicate'), launch('second', 'a'))
  s.add({ type: 'attachment', attachment: { type: 'queued_command', commandMode: 'prompt', prompt: notice('a') } })
  expect(s.read()?.agents).toBe(1)
  s.add(delivered(notice('a')))
  expect(s.read()?.agents).toBe(0)
})

test('a sidecar can gain a description in place after its tool ID was already known', () => {
  const s = session(dispatch('t', '')), sub = join(s.dir, 'main', 'subagents'), side = join(sub, 'agent-child.meta.json')
  mkdirSync(sub, { recursive: true })
  writeFileSync(side, JSON.stringify({ toolUseId: 't' }))
  expect(s.read()?.agent_details[0]?.description).toBe('')
  writeFileSync(side, JSON.stringify({ toolUseId: 't', description: 'ready' }))
  expect(s.read()?.agent_details[0]?.description).toBe('ready')
})

test('all task-id fields belong to the handback even after a summary; child output is opaque', () => {
  const s = session(...running('a'), ...running('b'), ...running('c'))
  s.add(delivered('<task-notification><summary>stopped</summary><task-id>a</task-id>'
    + '<result>example <task-notification><task-id>c</task-id></result><task-id>b</task-id><status>stopped</status></task-notification>'))
  expect(s.read()?.agent_details.map(d => d.description)).toEqual(['c'])
})

// ---- the open children's models (Joey TG 8800, 12-01: sub-agents opened before a model switch stay on the old model) ----
import { openChildModels, childTranscript } from './background-agents.ts'
import { lastAnswerModel } from './model-transcript.ts'

test('the open children are listed by the model each last answered with; one from before this main process is left out', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idle-agents-')), file = join(dir, 'main.jsonl'), sub = join(dir, 'main', 'subagents')
  mkdirSync(sub, { recursive: true })
  const said = (model: string) => JSON.stringify({ type: 'assistant', isSidechain: true, agentId: 'x', timestamp: '2026-12-01T11:19:00Z', message: { model, content: [] } }) + '\n'
  writeFileSync(file, lines(dispatch('a', 'rules'), launch('a', 'kid-a'), dispatch('b', 'wiring'), launch('b', 'kid-b'),
    dispatch('c', 'old'), launch('c', 'kid-c'), dispatch('d', 'silent'), launch('d', 'kid-d'), dispatch('e', 'done'), launch('e', 'kid-e'), delivered(notice('kid-e', 'e'))))
  writeFileSync(childTranscript(dir, 'main', 'kid-a'), said('claude-opus-5-5') + said('claude-opus-5-5'))
  writeFileSync(childTranscript(dir, 'main', 'kid-b'), said('claude-opus-5-5') + said('claude-fable-5-2'))
  writeFileSync(childTranscript(dir, 'main', 'kid-c'), said('claude-haiku-5-5'))
  writeFileSync(childTranscript(dir, 'main', 'kid-d'), '')                       // opened, has not answered yet
  writeFileSync(childTranscript(dir, 'main', 'kid-e'), said('claude-haiku-5-5')) // handed back: not open
  const started = new Date('2026-12-01T13:29:28Z'), before = new Date(+started - 3_600_000), after = new Date(+started + 60_000)
  for (const id of ['kid-a', 'kid-b', 'kid-d', 'kid-e']) utimesSync(childTranscript(dir, 'main', id), after, after)
  utimesSync(childTranscript(dir, 'main', 'kid-c'), before, before)              // not written since this TUI started
  const reader = new BackgroundAgents(), modelOf = (path: string) => lastAnswerModel(path, false)?.id ?? null
  expect(reader.open(dir, 'main').map(c => c.id)).toEqual(['kid-a', 'kid-b', 'kid-c', 'kid-d'])
  expect(openChildModels(reader, dir, 'main', +started, modelOf)).toEqual(['claude-opus-5-5', 'claude-fable-5-2'])
  expect(openChildModels(reader, dir, 'main', null, modelOf)).toEqual(['claude-opus-5-5', 'claude-fable-5-2', 'claude-haiku-5-5'])
  expect(reader.read(dir, 'main')?.agents).toBe(4)                               // the pin's count is the same reader, unchanged
  expect(openChildModels(new BackgroundAgents(), dir, 'none', null, modelOf)).toEqual([])
})

test('a child of an earlier main process is not counted or pinned once the main process that runs now is known', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idle-agents-')), file = join(dir, 'main.jsonl'), sub = join(dir, 'main', 'subagents')
  mkdirSync(sub, { recursive: true })
  // two checkers dispatched and launched, never returned (their main process was restarted), and one launched by the new process
  const old = new Date('2026-12-29T21:47:27Z'), started = Date.parse('2027-01-01T05:06:35Z'), fresh = new Date('2027-01-01T09:12:15Z')
  for (const [id, at] of [['third', old], ['fifth', old], ['review', fresh]] as const) {
    writeFileSync(join(sub, `agent-${id}.jsonl`), '')
    utimesSync(join(sub, `agent-${id}.jsonl`), at, at)
  }
  writeFileSync(file, lines(
    dispatch('t3', 'Third checker: lanes rows marked fixed'), launch('t3', 'third'),
    dispatch('t5', 'Fifth checker: server and gate rows'), launch('t5', 'fifth'),
    dispatch('t9', 'Independent review of node diff'), launch('t9', 'review'),
    dispatch('t10', 'just dispatched, no child file yet')))
  const reader = new BackgroundAgents()
  // the process start is not known: membership is decided by dispatch and delivery alone, as before
  expect(reader.read(dir, 'main')?.agents).toBe(4)
  expect(reader.pinOrder()).toEqual(['t3', 'third', 't5', 'fifth'])
  // known: the two that last wrote before it are gone; the one that wrote after it and the one without a file stay
  expect(reader.read(dir, 'main', started)).toEqual({ agents: 2, agent_details: [
    { description: 'Independent review of node diff', last_activity_at: fresh.toISOString() },
    { description: 'just dispatched, no child file yet', last_activity_at: null }] })
  expect(reader.pinOrder()).toEqual(['t9', 'review', 't10', 't10'])
  // a child of the earlier process that is resumed writes again and counts again
  const again = new Date(started + 60_000)
  utimesSync(join(sub, 'agent-fifth.jsonl'), again, again)
  expect(reader.read(dir, 'main', started)?.agents).toBe(3)
  expect(new BackgroundAgents().read(dir, 'main', started)?.agents).toBe(3)
  rmSync(dir, { recursive: true, force: true })
})
