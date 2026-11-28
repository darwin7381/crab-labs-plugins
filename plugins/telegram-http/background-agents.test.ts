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
