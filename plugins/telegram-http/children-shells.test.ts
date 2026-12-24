import { afterEach, beforeEach, expect, test } from 'bun:test'
import { estimateShallowMemoryUsageOf } from 'bun:jsc'
import { appendFileSync, mkdtempSync, readSync, rmSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChildShells, SHELL_READ_BYTES, SHELL_UNKNOWN_BYTES, type ShellOwner } from './children-shells.ts'
import { Journal } from './lanes-state.ts'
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
  expect(read([{ ...owner, alive: false, ended_at: last }])[0]).toMatchObject({ state: 'ended', ended_at: last, ended_by: 'owner' })
  expect(read([])[0]).toMatchObject({ state: 'ended', ended_at: last })
  expect(read([], now + windowMs)).toEqual([])
  reader = new ChildShells()
  expect(read([{ ...owner, since: Date.parse(last) }])[0]).toMatchObject({ state: 'ended', ended_at: last })
})

test('a cold scan recovers the launch and a warm cursor retains it across a long append', () => {
  add(use('a', 'A'), receipt('a', 'sa'))
  expect(read()[0]?.state).toBe('running')
  add({ type: 'assistant', uuid: 'oversized', data: 'x'.repeat(TRANSCRIPT_TAIL_BYTES + 200) })
  expect(read()[0]?.state).toBe('running')
  expect(new ChildShells().read([owner], now, now - windowMs)[0]?.state).toBe('running')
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

test('a launch 20 MiB before the tail survives cold start; seeking and draining share the byte and time budgets', () => {
  const old = '2026-12-09T00:00:00Z'
  const padding = (timestamp: string) => lines({ type: 'progress', timestamp, data: 'x'.repeat(8000) }).repeat(2700)
  writeFileSync(path, padding(old))
  add(use('a','報表'), receipt('a','long-running'))
  appendFileSync(path, padding(last))
  let bytes = 0, calls = 0
  reader = new ChildShells((fd, buf, off, len, pos) => { bytes += len; return readSync(fd, buf, off, len, pos) }, () => 0)
  const o = { ...owner, since: Date.parse(start) - 1000 }
  let rows
  do {
    bytes = 0; rows = read([o]); calls++
    expect(bytes).toBeLessThanOrEqual(SHELL_READ_BYTES)
  } while (reader.scanning && calls < 60)
  expect(calls).toBeGreaterThan(1); expect(calls).toBeLessThan(18)
  expect(rows).toMatchObject([{ id: 'long-running', state: 'running' }])
  // A recently restarted process has no reason to drain the previous process's 20 MiB,
  // even when that other process was working within the display window.
  bytes = 0
  reader = new ChildShells((fd, buf, off, len, pos) => { bytes += len; return readSync(fd, buf, off, len, pos) }, () => 0)
  read([{ ...o, since: Date.parse(last) + 1 }])
  expect(reader.scanning).toBe(false); expect(bytes).toBeLessThan(1024 * 1024)
  let tick = 0; bytes = 0
  reader = new ChildShells((fd, buf, off, len, pos) => { bytes += len; return readSync(fd, buf, off, len, pos) }, () => tick++ * 5)
  read([o])
  expect(reader.scanning).toBe(true); expect(bytes).toBeLessThan(SHELL_READ_BYTES)
})

test('unknown process start reports its 64 MiB coverage; a Monitor receipt cannot create a Bash row', () => {
  const other = use('monitor','an observer'); other.message.content[0]!.name = 'Monitor'
  add(other, receipt('monitor','sm'))
  expect(read()).toEqual([])
  truncateSync(path, SHELL_UNKNOWN_BYTES + 8192)
  reader = new ChildShells()
  read()
  expect(reader.historyLimited).toBe(true); expect(reader.scanning).toBe(true)
})

test('without an explicit clear boundary a session switch keeps live commands and a notice in the new transcript closes the old launch', () => {
  const before = { ...owner, processKey: '12/start' }
  add(use('a','old shell'), receipt('a','sa'))
  expect(read([before])[0]?.state).toBe('running')
  const after = { ...before, session_id: 'next', transcript: join(root, 'next.jsonl') }
  writeFileSync(after.transcript, '')
  expect(read([after])[0]?.state).toBe('running')
  writeFileSync(after.transcript, lines(notice('sa','completed')))
  expect(read([after])[0]?.state).toBe('finished')
})

test('journal replay recovers only transcript registrations since the current process start', () => {
  let at = now - 1000
  const journal = new Journal(join(root, 'journal'), () => at)
  for (const sid of ['reused-pid-session', 'before-clear', 'after-clear']) {
    journal.write('main', '42', 'idle', { pid: 42, session_id: sid, transcript_path: join(root, sid + '.jsonl') })
    at += 1000
  }
  const restarted = new Journal(journal.path); restarted.load()
  expect(restarted.mainTranscripts(42, now).map(f => f.session_id)).toEqual(['before-clear','after-clear'])
  expect(restarted.mainTranscripts(43, now)).toEqual([])
})

test('branch and task keys do not retain large tool results or notifications', () => {
  const uuid = '11111111-2222-4333-8444-555555555555', task = 'a1234567890abcdef', text = 'x'.repeat(96 * 1024)
  add({ type: 'user', uuid, message: { content: [{ type: 'tool_result', tool_use_id: 'read', content: text }] } },
    notice(task, 'completed', text))
  reader = new ChildShells(readSync, () => 0)
  read()
  // JSC charges the backing storage to the actual Map key, even when it compares equal to a short string.
  const history = reader['cursors'].get(path)!.history
  const [branchKey] = history['at'].keys(), [taskKey] = history.returns.keys()
  expect([branchKey, taskKey]).toEqual([uuid, task])
  for (const key of [branchKey, taskKey]) expect(estimateShallowMemoryUsageOf(key)).toBeLessThan(1024)
  read([])
  read([], now + windowMs + 1)
  expect(reader['cursors'].has(path)).toBe(false)
})

test('a fork from a neutral row retracts the launch on the abandoned branch', () => {
  add({ ...use('one'), uuid: 'u1' }, { ...receipt('one','one'), uuid: 'r1', parentUuid: 'u1' },
    { type: 'assistant', uuid: 'neutral', parentUuid: 'r1', message: { content: [] } },
    { ...use('two'), uuid: 'u2', parentUuid: 'neutral' }, { ...receipt('two','two'), uuid: 'r2', parentUuid: 'u2' })
  expect(read().length).toBe(2)
  add({ type: 'assistant', uuid: 'fork', parentUuid: 'neutral', message: { content: [] } })
  expect(read().map(c => c.id)).toEqual(['one'])
})

for (const finalRow of [{ type: 'assistant', message: { content: [], stop_reason: 'end_turn' } }, { type: 'system', subtype: 'turn_duration' }]) {
  test('the real Bash receipt separates the output pathname from its instructions and ends turn-bound work on ' + finalRow.type, () => {
    out = join(root, 'output with spaces.output')
    writeFileSync(out, output); utimesSync(out, new Date(last), new Date(last))
    const result = (tool: string, id: string, notice: string) => {
      const r = receipt(tool, id)
      r.message.content[0]!.content[0]!.text += '. ' + notice
      return r
    }
    add(use('bounded', 'one turn'), result('bounded', 's1', 'If it exits while you are still working you will be notified, but it is terminated when you give your final response and no notification can follow that — so do not end your turn to wait for it.'),
      use('persistent', 'more than one turn'), result('persistent', 's2', 'You will be notified when it completes, even after your final response.'))
    expect(read().map(c => [c.state, c.last_activity_at])).toEqual([['running',last],['running',last]])
    add({ ...finalRow, timestamp: end })
    expect(read().map(c => [c.id,c.state,c.ended_at])).toEqual([['s1','ended',end],['s2','running',null]])
    add(notice('s1','completed'))
    expect(read()[0]?.state).toBe('finished')
  })
}
