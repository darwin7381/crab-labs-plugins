import { afterEach, beforeEach, expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChildShells, type ShellOwner } from './children-shells.ts'
import { TRANSCRIPT_TAIL_BYTES } from './liveness.ts'

const start = '2026-12-11T17:00:00.000Z', last = '2026-12-11T17:01:00.000Z', end = '2026-12-11T17:02:00.000Z'
const now = Date.parse(end), windowMs = 30 * 60_000
const command = 'TOKEN=abc123secret run-private-script', output = 'private shell output'
let root: string, path: string, out: string, reader: ChildShells, owner: ShellOwner
function use(tool: string, description?: string, background = true) {
  return { type: 'assistant', timestamp: start, message: { content: [
    { type: 'tool_use', id: tool, name: 'Bash', input: { command, description, run_in_background: background } }] } }
}
function receipt(tool: string, id: string) {
  return { type: 'user', timestamp: last, message: { content: [{ type: 'tool_result', tool_use_id: tool,
    content: [{ type: 'text', text: 'Command running in background with ID: ' + id + '. Output is being written to: ' + out }] }] } }
}
function notice(id: string, status: string, summary = 'Background command "example" completed (exit code 0)') {
  return { type: 'user', timestamp: end, origin: { kind: 'task-notification' }, message: {
    content: '<task-notification><task-id>' + id + '</task-id><status>' + status + '</status><summary>' + summary
      + '</summary><result>' + output + '</result></task-notification>' } }
}
const lines = (...rows: unknown[]) => rows.map(r => JSON.stringify(r) + '\n').join('')
const add = (...rows: unknown[]) => appendFileSync(path, lines(...rows))
const read = (owners = [owner], at = now) => reader.read(owners, at, at - windowMs)
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'children-shells-')); path = join(root, 'session.jsonl'); out = join(root, 'output file')
  reader = new ChildShells(); owner = { parent: 'main', session_id: 'session', transcript: path, alive: true }
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

test('the launch, receipt and file mtime supply the shell row; a delivered notification supplies its end', () => {
  add(use('call', '檢查   報表'), receipt('call', 'b123'))
  writeFileSync(out, output)
  utimesSync(out, new Date(last), new Date(last))
  const live = read()
  expect(live).toEqual([{ id: 'b123', kind: 'shell', parent: 'main', depth: 1, title: '檢查 報表', title_source: 'description',
    agent_type: null, model: null, tokens: null, state: 'running', started_at: start, last_activity_at: last, ended_at: null,
    doing: null, last_text: null }])
  add({ ...notice('b123', 'failed'), turnOrigin: 'human' }, notice('other', 'completed'))
  expect(read()[0]?.state).toBe('running')
  add(notice('b123', 'completed'))
  const done = read()
  expect(done[0]).toMatchObject({ state: 'finished', ended_at: end, last_activity_at: last, last_text: null })
  expect(JSON.stringify([...live, ...done])).not.toMatch(/TOKEN|abc123secret|run-private-script|private shell output|output file/)
  expect(read([owner], now + windowMs + 1)).toEqual([])
})

test('an unlabelled call or a description quoting the command uses the fallback; foreground and unrelated results are ignored', () => {
  add(use('a'), use('b', command), use('foreground', 'foreground', false), receipt('foreground', 'fg'),
    receipt('missing', 'orphan'), { ...use('foreign', 'foreign'), sessionId: 'other' },
    receipt('foreign', 'other'), receipt('b', 'two'), receipt('a', 'one'))
  const rows = read([{ ...owner, parent: 'worker' }])
  expect(rows.map(r => [r.id, r.parent, r.title, r.title_source, r.last_activity_at])).toEqual(
    ['two', 'one'].map(id => [id, 'worker', '背景指令', 'none', start]))
  expect(JSON.stringify(rows)).not.toContain(command)
})

test('failed, killed and nonzero exits end a shell; an early task notice still matches its receipt', () => {
  add(use('a', 'A'), notice('sa', 'failed'), receipt('a', 'sa'),
    use('b', 'B'), receipt('b', 'sb'), notice('sb', 'killed'),
    use('c', 'C'), receipt('c', 'sc'), notice('sc', 'completed', 'Background command "test" completed (exit code 2)'))
  expect(read().map(r => [r.id, r.state, r.ended_at])).toEqual(['sa', 'sb', 'sc'].map(id => [id, 'ended', end]))
})

test('an exited or replaced owner ends a shell once; a disappeared owner stays visible for the display window', () => {
  add(use('a', 'A'), receipt('a', 'sa'))
  expect(read()[0]?.state).toBe('running')
  expect(read([{ ...owner, alive: false, ended_at: last }])[0]).toMatchObject({ state: 'ended', ended_at: last })
  expect(read([])[0]).toMatchObject({ state: 'ended', ended_at: last })
  expect(read([], now + windowMs)).toEqual([])
  reader = new ChildShells()
  expect(read([{ ...owner, since: Date.parse(last) }])[0]).toMatchObject({ state: 'ended', ended_at: last })
})

test('a cold tail skips an old launch; a warm cursor retains it and drains notices even across a long append', () => {
  add(use('a', 'A'), receipt('a', 'sa'))
  expect(read()[0]?.state).toBe('running')
  add({ type: 'assistant', uuid: 'oversized', data: 'x'.repeat(TRANSCRIPT_TAIL_BYTES + 200) })
  expect(read()[0]?.state).toBe('running')
  expect(new ChildShells().read([owner], now, now - windowMs)).toEqual([])
  add({ ...notice('sa', 'completed'), uuid: 'returned', parentUuid: 'oversized' },
    { type: 'progress', data: 'y'.repeat(TRANSCRIPT_TAIL_BYTES * 2) })
  read()
  expect(read()[0]).toMatchObject({ state: 'finished', ended_at: end })
})

test('a partial receipt is committed at its newline; a transcript replacement drops prior launches', () => {
  add(use('a', 'A'))
  appendFileSync(path, JSON.stringify(receipt('a', 'sa')))
  expect(read()).toEqual([])
  appendFileSync(path, '\n')
  expect(read().map(r => r.id)).toEqual(['sa'])
  writeFileSync(path, lines(use('b'), receipt('b', 'sb')))
  expect(read().map(r => r.id)).toEqual(['sb'])
})
