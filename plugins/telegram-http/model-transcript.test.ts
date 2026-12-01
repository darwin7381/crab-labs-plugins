import { expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MainModelTranscript, matchesModel, nextMainRequest, selection } from './model-transcript'

const command = '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args></command-args>'
const output = (label: string) => '<local-command-stdout>Set model to `' + label + '` and saved as your default for new sessions</local-command-stdout>'
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'model-')), path = join(dir, 'main.jsonl'), manifest = join(dir, '.cc-agent.json')
  writeFileSync(manifest, JSON.stringify({ model: 'opus', model_override: 'existing[1m]', other: 3 }))
  writeFileSync(path, '')
  const file = () => JSON.parse(readFileSync(manifest, 'utf8'))
  const boot = Date.now()
  let stamp = boot
  const row = (content: string, more = {}) => JSON.stringify({ type: 'user', sessionId: 'main', message: { role: 'user', content }, timestamp: new Date(++stamp).toISOString(), ...more }) + '\n'
  const start = (initial: string | null = path) => new MainModelTranscript(manifest, 'bot', initial, e => { throw e }, boot)
  const set = (label: string) => appendFileSync(path, row(command) + row(output(label)))
  return { path, manifest, file, row, start, set, boot }
}

test('offline and transcript selections share the manifest format and preserve newer choices over older history', () => {
  const f = fixture(), t = f.start()
  f.set('Opus 5.5')
  Bun.sleepSync(5)
  t.remember('CLAUDE-SONNET-5-5[1m]')
  const saved = readFileSync(f.manifest, 'utf8')
  expect(f.file()).toEqual({ model: 'opus', model_override: 'claude-sonnet-5-5[1m]', other: 3 })
  t.read(f.path)
  expect(readFileSync(f.manifest, 'utf8')).toBe(saved)
  appendFileSync(f.path, f.row(command) + f.row(output('Sonnet 5.5 (1M context)'), { timestamp: new Date(Date.now() + 1).toISOString() }))
  expect(t.read(f.path)?.id).toBe('claude-sonnet-5-5[1m]')
  expect(readFileSync(f.manifest, 'utf8')).toBe(saved)
  t.remember('claude-opus-5-5')
  expect(f.file()).toEqual({ model: 'opus', other: 3 })
})

test('a competing receipt cannot change the restart model during a switch, and later TUI selections still apply', async () => {
  const f = fixture(), t = f.start(), model = 'claude-fable-5-2'
  const outputAt = (label: string, at: number) => appendFileSync(f.path, f.row(command) + f.row(output(label), { timestamp: new Date(at).toISOString() }))
  await t.withSelection(model, async () => {
    outputAt('Haiku 5.5', Date.now() + 1)
    expect(t.read(f.path)?.id).toBe('claude-haiku-5-5')
    expect(f.file().model_override).toBe(model)
    return 'done'
  })
  outputAt('Sonnet 5.5', Date.now() + 10)
  t.read(f.path)
  expect(f.file().model_override).toBe('claude-sonnet-5-5')
})

test('an offline selection rejects an invalid CLI value or a different tmux session without touching the file', () => {
  const f = fixture(), t = f.start()
  const previous = JSON.stringify({ ...f.file(), tmux_session: 'other' })
  writeFileSync(f.manifest, previous)
  expect(t.remember('Opus 5.5')).toBe('模型代號無效')
  expect(t.remember('opus')).toBe('主對話的 .cc-agent.json 不符')
  expect(readFileSync(f.manifest, 'utf8')).toBe(previous)
})

test('boot reads the last selection for display, leaving both a live mismatch and an existing override alone', () => {
  const f = fixture()
  f.set('Haiku 5.5')
  const t = f.start(), before = readFileSync(f.manifest, 'utf8')
  expect(t.read(f.path)).toBeNull()
  expect(t.read(f.path, true)?.id).toBe('claude-haiku-5-5')
  expect(readFileSync(f.manifest, 'utf8')).toBe(before)
  f.set('Sonnet 5.5 (1M context)')
  expect(t.read(f.path)?.id).toBe('claude-sonnet-5-5[1m]')
  expect(f.file()).toEqual({ model: 'opus', model_override: 'claude-sonnet-5-5[1m]', other: 3 })
  f.set('Opus 5.5 (1M context)'); t.read(f.path)
  expect(f.file().model_override).toBe('claude-opus-5-5[1m]')
  f.set('Opus 5.5'); t.read(f.path)
  expect(f.file()).toEqual({ model: 'opus', other: 3 })
})

test('only a main /model success counts, by timestamp, across partial JSONL writes', () => {
  const f = fixture(), t = f.start()
  const append = (s: string) => appendFileSync(f.path, s)
  for (const meta of [{ isSidechain: true }, { sessionId: 'sibling' }, { isApiErrorMessage: true }, { querySource: 'compact' }]) {
    append(f.row(command, meta) + f.row(output('Opus 5.5'), meta))
  }
  append(f.row(command) + f.row('<local-command-stdout>Kept model as Opus</local-command-stdout>'))
  append(f.row(command.replace('/model', '/effort')) + f.row(output('Opus 5.5')))
  append(f.row('', { type: 'assistant', message: { model: 'claude-opus-5-5' } }))
  expect(t.read(f.path)).toBeNull()
  expect(f.file().model_override).toBe('existing[1m]')
  const earlier = new Date(f.boot + 1).toISOString()
  f.set('Fable 5.2')
  append(f.row(command, { timestamp: earlier }))
  const last = f.row(output('Opus in plan mode, else Sonnet'), { timestamp: earlier })
  append(last.slice(0, -4))
  expect(t.read(f.path)?.id).toBe('claude-fable-5-2')
  expect(f.file().model_override).toBe('claude-fable-5-2')
  append(last.slice(-4))
  expect(t.read(f.path)?.id).toBe('claude-fable-5-2')
  expect(f.file().model_override).toBe('claude-fable-5-2')
  f.set('Haiku 5.5')
  append(f.row(command) + f.row(output('Sonnet 5.5'), { timestamp: '2020-01-01' }))
  expect(t.read(f.path)?.id).toBe('claude-haiku-5-5')
  expect(f.file().model_override).toBe('claude-haiku-5-5')
})

test('a late main can display history and adopt a fresh selection after file replacement', () => {
  const f = fixture()
  appendFileSync(f.path, f.row(command) + f.row(output('Sonnet 5.5'), { timestamp: '2020-01-01' }))
  const t = f.start(null)
  expect(t.read(f.path)?.id).toBe('claude-sonnet-5-5')
  expect(f.file().model_override).toBe('existing[1m]')
  Bun.sleepSync(3)
  renameSync(f.path, f.path + '.old'); f.set('Haiku 5.5')
  expect(t.read(f.path)?.id).toBe('claude-haiku-5-5')
  expect(f.file().model_override).toBe('claude-haiku-5-5')
})

test('the reported window, snapshot and default marker distinguish selections', () => {
  expect(matchesModel('default', selection('Opus 5.5 (default)')!)).toBe(true)
  expect(matchesModel('default', selection('Opus 5.5')!)).toBe(false)
  expect(matchesModel('opus[1m]', selection('Opus 5.5')!)).toBe(false)
  expect(matchesModel('opus[1m]', selection('claude-opus-5-5[1m]')!)).toBe(true)
  expect(matchesModel('claude-haiku-4-5-20251001', selection('Haiku 4.5')!)).toBe(false)
})

test('session-only and saved picker choices can also set an effort level', () => {
  const f = fixture(), t = f.start()
  for (const [label, suffix] of [['Fable 5.2', ' for this session only with `high` effort'],
    ['Opus 5.5', ' and saved as your default for new sessions with `xhigh` effort']]) {
    appendFileSync(f.path, f.row(command) + f.row('<local-command-stdout>Set model to `' + label + '`' + suffix + '</local-command-stdout>'))
    expect(t.read(f.path)?.id).toBe(selection(label!)?.id)
    expect(f.file().model_override).toBe(label === 'Opus 5.5' ? undefined : 'claude-fable-5-2')
  }
})

test('rollout in the middle of an output row never replays it, even after a menu reads history', () => {
  const f = fixture(), line = f.row(output('Haiku 5.5'))
  appendFileSync(f.path, f.row(command) + line.slice(0, -5))
  const t = f.start()
  appendFileSync(f.path, line.slice(-5))
  expect(t.read(f.path, true)?.id).toBe('claude-haiku-5-5')
  appendFileSync(f.path, f.row('normal input'))
  t.read(f.path)
  expect(f.file().model_override).toBe('existing[1m]')
  f.set('Opus 5.5'); t.read(f.path)
  expect(f.file().model_override).toBeUndefined()
})

test('a missing main JSONL restored with pre-launch records is display-only', () => {
  const f = fixture(); unlinkSync(f.path)
  const t = f.start()
  writeFileSync(f.path, f.row(command) + f.row(output('Haiku 5.5'), { timestamp: '2020-01-01' }))
  expect(t.read(f.path)?.id).toBe('claude-haiku-5-5')
  expect(f.file().model_override).toBe('existing[1m]')
})

test('a restored pair, a new inode with an old tail and an event at daemon start never roll back the model', () => {
  const f = fixture(), t = f.start(null)
  const pair = (label: string, ms: number) => f.row(command) + f.row(output(label), { timestamp: new Date(ms).toISOString() })
  const old = pair('Opus 5.5', f.boot + 1)
  writeFileSync(f.path, pair('Fable 5.2', f.boot))
  t.read(f.path)
  expect(f.file().model_override).toBe('existing[1m]')
  appendFileSync(f.path, old); t.read(f.path)
  expect(f.file().model_override).toBeUndefined()
  appendFileSync(f.path, pair('Haiku 5.5', f.boot + 2)); t.read(f.path)
  appendFileSync(f.path, old); t.read(f.path)
  expect(f.file().model_override).toBe('claude-haiku-5-5')
  renameSync(f.path, f.path + '.old')
  writeFileSync(f.path, pair('Sonnet 5.5', f.boot + 3) + old)
  expect(t.read(f.path)?.id).toBe('claude-sonnet-5-5')
  expect(f.file().model_override).toBe('claude-sonnet-5-5')
  appendFileSync(f.path, pair('Opus 5.5', f.boot + 3))
  expect(t.read(f.path)?.id).toBe('claude-sonnet-5-5')
})

test('a direct switch pairs the local request ID across partial writes and ignores unrelated assistants', () => {
  const f = fixture(), model = 'claude-fable-5-2', at = f.boot + 10, deadline = at + 90
  const read = nextMainRequest(f.path, 'main', f.boot)
  const stamp = new Date(at).toISOString()
  const request = { type: 'api-request', sessionId: 'main', timestamp: stamp, querySource: 'repl_main_thread', params: { model }, id: 'local' }
  const assistant = { type: 'assistant', sessionId: 'main', timestamp: stamp, requestRef: 'local', message: { model } }
  const append = (r: object) => appendFileSync(f.path, JSON.stringify(r) + '\n')
  append({ ...request, id: 'stale', timestamp: new Date(f.boot - 1).toISOString() })
  append({ ...request, id: 'subagent', agentId: 'lane' })
  append({ ...request, id: 'compact', querySource: 'compact' })
  const line = JSON.stringify(request)
  appendFileSync(f.path, line.slice(0, -2))
  expect(read(deadline)).toBeNull()
  appendFileSync(f.path, line.slice(-2) + '\n')
  for (const fields of [{ sessionId: 'other' }, { isSidechain: true }, { isApiErrorMessage: true }, { agentId: 'lane' },
    { querySource: 'compact' }, { requestRef: 'stale' }, { requestRef: undefined, requestId: 'local' },
    { timestamp: new Date(deadline + 1).toISOString() }]) append({ ...assistant, ...fields })
  expect(read(deadline)).toBeNull()
  append(assistant)
  expect(read(deadline)?.id).toBe(model)
})

test('a main request already in flight at the press cannot confirm when its assistant arrives', () => {
  const f = fixture(), model = 'claude-fable-5-2', meta = { sessionId: 'main', timestamp: new Date(f.boot).toISOString() }
  appendFileSync(f.path, JSON.stringify({ ...meta, type: 'api-request', querySource: 'repl_main_thread', id: 'old', params: { model } }) + '\n')
  const read = nextMainRequest(f.path, 'main', f.boot + 1)
  appendFileSync(f.path, JSON.stringify({ ...meta, timestamp: new Date(f.boot + 2).toISOString(), type: 'assistant', requestRef: 'old', message: { model } }) + '\n')
  expect(read(f.boot + 100)).toBeNull()
})

test('replay the two main exchanges recorded around the press in Claude Code 2.1.332', () => {
  const rows = readFileSync(join(import.meta.dir, 'test-fixtures/model-switch/mid-tool-2.1.332.jsonl'), 'utf8').trim().split('\n')
  const [previous, , next, answer] = rows.map(line => JSON.parse(line))
  const path = join(mkdtempSync(join(tmpdir(), 'model-replay-')), previous.sessionId + '.jsonl')
  writeFileSync(path, rows.slice(0, 2).join('\n') + '\n')
  const read = nextMainRequest(path, previous.sessionId, Date.parse(previous.timestamp) + 1)
  const until = Date.parse(answer.timestamp) + 1
  appendFileSync(path, rows[2] + '\n')
  expect(read(until)).toBeNull()
  appendFileSync(path, rows[3] + '\n')
  expect(read(until)).toMatchObject({ id: 'claude-fable-5-2', requestRef: next.id })
})

test('a large first request cannot be skipped in favor of a later matching model', () => {
  const f = fixture(), at = new Date(f.boot + 1).toISOString(), read = nextMainRequest(f.path, 'main', f.boot)
  for (const [id, model] of [['first', 'wrong'], ['later', 'wanted']]) {
    const meta = { timestamp: at, sessionId: 'main' }
    const request = { ...meta, type: 'api-request', querySource: 'repl_main_thread', id, params: { model }, tail: ['x'.repeat(300_000)] }
    const assistant = { ...meta, type: 'assistant', requestRef: id, message: { model } }
    appendFileSync(f.path, JSON.stringify(request) + '\n' + JSON.stringify(assistant) + '\n')
  }
  expect(read(f.boot + 100)?.id).toBe('wrong')
})

test('an assistant appended one poll ahead of its request metadata confirms only after both arrive', () => {
  const f = fixture(), read = nextMainRequest(f.path, 'main', f.boot)
  const model = 'claude-fable-5-2', until = f.boot + 100
  const append = (r: object) => appendFileSync(f.path, JSON.stringify({ sessionId: 'main', ...r }) + '\n')
  append({ type: 'assistant', timestamp: new Date(f.boot + 2).toISOString(), requestRef: 'local', message: { model } })
  expect(read(until)).toBeNull()
  append({ type: 'api-request', timestamp: new Date(f.boot + 1).toISOString(), querySource: 'repl_main_thread', id: 'local', params: { model } })
  expect(read(until)?.id).toBe(model)
})

// ---- the newest answer's model (Joey TG 8800, 12-01) ----
import { lastAnswerModel } from './model-transcript'

function answers(rows: Array<Record<string, unknown>>) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-answer-')), path = join(dir, 'main.jsonl')
  writeFileSync(path, rows.map(r => JSON.stringify({ sessionId: 'main', ...r })).join('\n') + (rows.length ? '\n' : ''))
  return path
}
const iso = (s: number) => new Date(Date.UTC(2026, 11, 1, 13, 0, s)).toISOString()
const said = (model: string, s: number, more: Record<string, unknown> = {}) => ({ type: 'assistant', timestamp: iso(s), message: { model, content: [] }, ...more })

test('the newest answer of the main thread names the model: sub-agent rows, API errors and synthetic rows do not', () => {
  expect(lastAnswerModel(answers([]))).toBeNull()
  expect(lastAnswerModel(join(tmpdir(), 'no-such-main.jsonl'))).toBeNull()
  const path = answers([
    said('claude-opus-5-5', 1),
    said('claude-fable-5-2', 2),
    said('claude-sonnet-5-5', 3, { isSidechain: true }),
    said('claude-sonnet-5-5', 4, { agentId: 'a1' }),
    said('claude-haiku-5-5', 5, { sessionId: 'another' }),
    said('claude-haiku-5-5', 6, { querySource: 'compact' }),
    said('<synthetic>', 7, { isApiErrorMessage: true }),
    said('<synthetic>', 8),
    { type: 'user', timestamp: iso(9), message: { content: '<command-name>/model</command-name>' } },
  ])
  expect(lastAnswerModel(path)).toEqual({ id: 'claude-fable-5-2', at: Date.parse(iso(2)), answered: Date.parse(iso(2)) })
  // a child's own transcript: every row is a sub-agent row
  expect(lastAnswerModel(path, false)?.id).toBe('claude-haiku-5-5')
})

test('an answer is as old as its request: the request row may be written before or after it', () => {
  const before = answers([
    { type: 'api-request', id: 'r1', querySource: 'repl_main_thread', timestamp: iso(10), params: { model: 'claude-opus-5-5' } },
    said('claude-opus-5-5', 40, { requestRef: 'r1' }),
  ])
  expect(lastAnswerModel(before)).toEqual({ id: 'claude-opus-5-5', at: Date.parse(iso(10)), answered: Date.parse(iso(40)) })
  const after = answers([
    said('claude-opus-5-5', 40, { requestRef: 'r1' }),
    { type: 'api-request', id: 'r1', querySource: 'repl_main_thread', timestamp: iso(10), params: { model: 'claude-opus-5-5' } },
    { type: 'api-request', id: 'r2', querySource: 'repl_main_thread', timestamp: iso(41), params: { model: 'claude-fable-5-2' } },
  ])
  expect(lastAnswerModel(after)).toEqual({ id: 'claude-opus-5-5', at: Date.parse(iso(10)), answered: Date.parse(iso(40)) })
  // no request row at all (older Claude Code): the answer's own time
  expect(lastAnswerModel(answers([said('claude-opus-5-5', 40, { requestRef: 'gone' })]))?.at).toBe(Date.parse(iso(40)))
})

test('the manifest names what the main starts with: the override, else the pin', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-desired-')), manifest = join(dir, '.cc-agent.json')
  const t = new MainModelTranscript(manifest, 'bot', null, e => { throw e })
  expect(t.desired()).toBeNull()
  writeFileSync(manifest, JSON.stringify({ model: 'claude-opus-5-5' }))
  expect(t.desired()).toBe('claude-opus-5-5')
  writeFileSync(manifest, JSON.stringify({ model: 'claude-opus-5-5', model_override: 'claude-fable-5-2' }))
  expect(t.desired()).toBe('claude-fable-5-2')
  writeFileSync(manifest, '{ not json')
  expect(t.desired()).toBeNull()
})
