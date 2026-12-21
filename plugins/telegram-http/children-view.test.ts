import { afterEach, beforeEach, expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, readSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Journal } from './lanes-state.ts'
import { childLaneOwners, daemonChildren } from './children-daemon.ts'
import { osProcStart } from './onsen-status.ts'
import { startBotApiMock } from './test-fixtures/tg-bot-api-mock.ts'
import { startTgDaemon, until } from './test-fixtures/tg-daemon.ts'
import { validAgentRow } from './onsen-agent-rows.ts'
import { BackgroundAgents } from './background-agents.ts'
import { formatStatusLine } from './onsen-visible.ts'
import { programRecord } from './screen-status.ts'
import { checkObservation } from './test-fixtures/status-v1-check.ts'
import { ChildUsage, USAGE_BYTES_PER_COMPOSITION } from './children-usage.ts'
import { ChildTranscripts } from './children-transcript.ts'
import { ChildrenReader, type ChildLane, type MainOwner } from './children-view.ts'

import { featureOn } from './onsen-accepts.ts'
const detailed = { detail: true, job: false, shell: false, member: 'self' }
const first = '2026-12-11T14:48:00.000Z'
const step = '2026-12-11T14:49:00.000Z'
const done = '2026-12-11T14:50:00.000Z'
const assistant = (content: unknown[], timestamp = step) => ({
  type: 'assistant', timestamp, isSidechain: true, message: { model: 'fixture-model', content },
})
const user = (content: unknown[], timestamp = first) => ({ type: 'user', timestamp, message: { content } })
const tool = (name: string, input: unknown) => ({ type: 'tool_use', id: 'open', name, input })
const result = (id: string) => user([{ type: 'tool_result', tool_use_id: id }], done)
const text = (value: string) => ({ type: 'text', text: value })
const jsonl = (...rows: unknown[]) => rows.map(row => JSON.stringify(row) + '\n').join('')
let root: string, path: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'children-view-')); path = join(root, 'child.jsonl') })
afterEach(() => rmSync(root, { recursive: true, force: true }))

const read = (reader = new ChildTranscripts()) => reader.read(path, statSync(path))

test('tool summaries copy only their whitelisted field', () => {
  const input = { command: 'TOKEN=abc123secret', file_path: '  a/\n b  ', pattern: '界'.repeat(90),
    query: '🔎'.repeat(85), description: '  review   tests ', url: 'https://user:password@example.test:444/path?q=private',
    skill: 'a-skill', content: 'private file content', prompt: 'private prompt' }
  const cases: [string, string | null][] = [
    ['Read', 'a/ b'], ['Edit', 'a/ b'], ['Write', 'a/ b'], ['NotebookEdit', 'a/ b'],
    ['Bash', 'review tests'], ['Agent', 'review tests'], ['Task', 'review tests'],
    ['Grep', '界'.repeat(80)], ['Glob', '界'.repeat(80)], ['WebSearch', '🔎'.repeat(80)],
    ['WebFetch', 'example.test:444'], ['Skill', 'a-skill'], ['mcp__x__y', null], ['Other', null],
  ]
  for (const [name, what] of cases) {
    writeFileSync(path, jsonl(assistant([tool(name, input)])))
    expect(read().doing).toEqual({ kind: 'tool', tool: name, what, since: step })
  }
  writeFileSync(path, jsonl(assistant([tool('WebFetch', { url: 'not a URL' })])))
  expect(read().doing).toMatchObject({ what: null })
  writeFileSync(path, jsonl(assistant([tool('Read', { file_path: '🌿'.repeat(130) })])))
  expect(read().doing).toMatchObject({ what: '🌿'.repeat(120) })
})

test('a partial line and unrelated results leave the open tool in progress', () => {
  const reader = new ChildTranscripts()
  writeFileSync(path, jsonl(user([]), assistant([tool('Bash', { command: 'TOKEN=abc123secret' })]), result('other')) +
    JSON.stringify(result('open')))
  expect(read(reader)).toEqual({ model: 'fixture-model', started_at: first, last_text: null,
    walled: false, last_tool: { name: 'Bash', at: step },
    doing: { kind: 'tool', tool: 'Bash', what: null, since: step } })
  appendFileSync(path, '\n' + jsonl({ type: 'attachment' }) + '{"type":"assistant"')
  expect(read(reader).doing).toEqual({ kind: 'thinking', since: done })
})

test('writing, thinking and handback use the last blocks of the relevant rows', () => {
  const reader = new ChildTranscripts()
  writeFileSync(path, jsonl(assistant([text('earlier'), text('  work\n done  ')])))
  expect(read(reader)).toMatchObject({ doing: { kind: 'writing', since: step }, last_text: 'work done' })
  appendFileSync(path, jsonl(assistant([text('文'.repeat(350)), { type: 'thinking', thinking: 'private' }], done)))
  expect(read(reader)).toMatchObject({ doing: { kind: 'thinking', since: done }, last_text: '文'.repeat(300) })
  appendFileSync(path, jsonl({ ...assistant([text('error')]), isApiErrorMessage: true },
    { ...assistant([]), message: { model: '<synthetic>', content: [text('placeholder')] } }))
  expect(read(reader)).toMatchObject({ model: 'fixture-model', last_text: '文'.repeat(300) })
  appendFileSync(path, jsonl(assistant([{ type: 'thinking' }])))
  expect(read(reader).last_text).toBeNull()
})

test('a 5 MiB transcript widens once and unchanged reads cost zero bytes', () => {
  let bytes = 0
  const reader = new ChildTranscripts((fd, buf, off, len, pos) => {
    const n = readSync(fd, buf, off, len, pos)
    bytes += n
    return n
  })
  writeFileSync(path, jsonl(user([]), { type: 'api-request-blob', data: 'x'.repeat(5 * 1024 * 1024) },
    assistant([text('handback')]), { type: 'attachment', data: 'x'.repeat(80 * 1024) }))
  expect(read(reader)).toMatchObject({ started_at: first, last_text: 'handback' })
  expect(bytes).toBeGreaterThan(64 * 1024)
  expect(bytes).toBeLessThanOrEqual((512 + 64) * 1024)
  bytes = 0
  read(reader)
  expect(bytes).toBe(0)
  appendFileSync(path, jsonl(assistant([text('new')])))
  expect(read(reader).last_text).toBe('new')
  expect(bytes).toBeLessThanOrEqual(64 * 1024 + 1)
})

test('a cold read with a long first row and trailing blob shares one 576 KiB budget', () => {
  let bytes = 0
  const reader = new ChildTranscripts((fd, buf, off, len, pos) => {
    const n = readSync(fd, buf, off, len, pos)
    bytes += n
    return n
  })
  writeFileSync(path, jsonl({ type: 'user', data: 'x'.repeat(240 * 1024), timestamp: first },
    { type: 'api-request-blob', data: 'x'.repeat(5 * 1024 * 1024) },
    assistant([text('handback')]), { type: 'attachment', data: 'x'.repeat(250 * 1024) }))
  expect(read(reader)).toMatchObject({ started_at: first, last_text: 'handback' })
  expect(bytes).toBeLessThanOrEqual((512 + 64) * 1024)
})

test('birthtime is used only for an oversized first line', () => {
  writeFileSync(path, jsonl({ type: 'user', data: 'x'.repeat(256 * 1024), timestamp: first }, assistant([text('ok')])))
  const st = statSync(path)
  expect(read().started_at).toBe(st.birthtimeMs > 0 ? st.birthtime.toISOString() : null)
  writeFileSync(path, '{"type":"user"')
  const reader = new ChildTranscripts()
  expect(read(reader).started_at).toBeNull()
  appendFileSync(path, ',"timestamp":"' + first + '"}\n')
  expect(read(reader).started_at).toBe(first)
})

function fixture() {
  const main: MainOwner = { dir: join(root, 'main-project'), session_id: 'session', alive: true }
  const data = { main: main as MainOwner | null, lanes: [] as ChildLane[], clock: Date.parse(done) }
  const routingFile = join(root, 'routing.jsonl')
  const view = new ChildrenReader({ main: () => data.main, lanes: () => data.lanes, routingFile, now: () => data.clock })
  return { main, data, routingFile, view }
}
function putChild(owner: { dir: string; session_id: string }, id: string, meta: object = {}, rows = jsonl(user([]), assistant([text('done')])), at = step) {
  const dir = join(owner.dir, owner.session_id, 'subagents')
  mkdirSync(dir, { recursive: true })
  const sidecar = join(dir, 'agent-' + id + '.meta.json'), transcript = join(dir, 'agent-' + id + '.jsonl')
  writeFileSync(sidecar, JSON.stringify({ description: id, agentType: 'general-purpose', ...meta }))
  writeFileSync(transcript, rows)
  utimesSync(transcript, new Date(at), new Date(at))
  return sidecar
}
function lane(id: string, run: ChildLane['run'], extra: Partial<ChildLane> = {}): ChildLane {
  const dir = join(root, 'lane-project'), session_id = 'session-' + id.replaceAll('.', '-')
  const transcript = join(dir, session_id + '.jsonl')
  mkdirSync(dir, { recursive: true })
  writeFileSync(transcript, jsonl(user([]), assistant([text('work report')])))
  utimesSync(transcript, new Date(step), new Date(step))
  return { id, kind: 'reflex', session_id, transcript, run, ...extra }
}

test('a main lists all three children, exposes only the tool description, and keeps the finished handback', () => {
  const { main, view } = fixture()
  putChild(main, 'read', {}, jsonl(user([]), assistant([tool('Read', { file_path: 'README.md' })])))
  putChild(main, 'shell', {}, jsonl(assistant([tool('Bash', { command: 'TOKEN=abc123secret' })])))
  putChild(main, 'report', { finished: true }, jsonl(assistant([text(' first '), text('Tests\n   passed.')])), done)
  const v = view.read()!
  expect(v.running).toBe(2)
  expect(v.children.map(c => c.id)).toEqual(['read', 'shell', 'report'])
  expect(v.children[0]).toMatchObject({ parent: 'main', depth: 1, title: 'read', title_source: 'description',
    doing: { kind: 'tool', tool: 'Read', what: 'README.md', since: step }, ended_at: null, last_text: null })
  expect(v.children[1]!.doing).toMatchObject({ tool: 'Bash', what: null })
  expect(v.children[2]).toMatchObject({ state: 'finished', doing: null, last_text: 'Tests passed.', ended_at: done })
  expect(JSON.stringify(v)).not.toContain('abc123secret')
})

test('depth and liveness follow each parent, even when an ancestor is outside the display window', () => {
  const { data, main, view } = fixture()
  putChild(main, 'parent')
  putChild(main, 'middle', { parentAgentId: 'parent' })
  putChild(main, 'leaf', { parentAgentId: 'middle' })
  putChild(main, 'old', { finished: true }, undefined, first.replace('14:', '13:'))
  putChild(main, 'abandoned', { parentAgentId: 'old' })
  putChild(main, 'handed-back', { parentAgentId: 'old', finished: true })
  const v = view.read()!
  expect(v.running).toBe(3)
  expect(v.children.find(c => c.id === 'leaf')).toMatchObject({ parent: 'middle', depth: 3, state: 'running' })
  expect(v.children.find(c => c.id === 'abandoned')).toMatchObject({ parent: 'old', depth: 2, state: 'ended', last_text: 'done' })
  expect(v.children.find(c => c.id === 'handed-back')).toMatchObject({ parent: 'old', depth: 2, state: 'finished' })
  expect(v.children.some(c => c.id === 'old')).toBe(false)
  main.alive = false
  data.clock += 2000
  expect(view.read()!.running).toBe(0)
  expect(view.read()!.children.find(c => c.id === 'middle')).toMatchObject({ state: 'ended', doing: null })
})

test('a restarted main cannot own an unfinished transcript from its previous process', () => {
  const { main, view } = fixture()
  main.since = Date.parse(step)
  putChild(main, 'earlier', {}, undefined, first)
  putChild(main, 'current', {}, undefined, done)
  expect(view.read()!.children.map(c => [c.id, c.state])).toEqual([['current', 'running'], ['earlier', 'ended']])
})

test('lane trees use their own project directory, with running and recent owners', () => {
  const { data, view } = fixture()
  const active = lane('agent.worker.1', { state: 'running', at: first }, { kind: 'worker', title: 'Review' })
  // The stored transcript locates the lane's steps. Its session id locates its subagents.
  const recordedPath = join(root, 'lane-project', 'recorded-transcript.jsonl')
  renameSync(active.transcript, recordedPath)
  active.transcript = recordedPath
  const finished = lane('agent.worker.2', { state: 'finished', at: done }, { kind: 'worker' })
  const stale = lane('agent.worker.3', { state: 'ended', at: first.replace('14:', '13:') })
  data.lanes.push(active, finished, stale)
  for (const l of data.lanes) putChild({ dir: join(root, 'lane-project'), session_id: l.session_id }, l.id + '-sub')
  putChild({ dir: join(root, 'lane-project'), session_id: active.session_id }, 'deep', { parentAgentId: active.id + '-sub' })
  const v = view.read()!
  expect(v.running).toBe(3)
  expect(v.children.find(c => c.id === active.id)).toMatchObject({ kind: 'lane', parent: 'main', depth: 1, title: 'Review',
    title_source: 'lane_title', doing: { kind: 'writing', since: step }, model: 'fixture-model' })
  expect(v.children.find(c => c.id === active.id + '-sub')).toMatchObject({ parent: active.id, depth: 1, state: 'running' })
  expect(v.children.find(c => c.id === 'deep')).toMatchObject({ parent: active.id + '-sub', depth: 2, state: 'running' })
  expect(v.children.find(c => c.id === finished.id)).toMatchObject({ state: 'finished', ended_at: done, last_text: 'work report' })
  expect(v.children.find(c => c.id === finished.id + '-sub')!.state).toBe('ended')
  expect(v.children.some(c => c.id.startsWith(stale.id))).toBe(false)
})

test('lane titles prefer a title, topic and the run item, then its matching route', () => {
  const { data, routingFile, view } = fixture()
  const run = { state: 'running' as const, at: first, event: 'original' }
  const item = { from: 'Joey', text: 'in memory\nsecond line' }
  data.lanes.push(lane('worker', run, { title: 'worker title', topic_name: 'topic' }), lane('topic', run, { topic_name: 'topic' }),
    lane('in-memory', { ...run, item }), lane('routed', run), lane('untitled', run))
  writeFileSync(routingFile, jsonl(
    { lane: 'in-memory', event: 'original', from: 'wrong', text: 'from disk' },
    { lane: 'routed', event: 'original', from: 'Joey', text: '界'.repeat(80) + '\nnext' },
    { lane: 'routed', event: 'queued-later', from: 'wrong', text: 'still queued' }))
  const titles = Object.fromEntries(view.read()!.children.map(c => [c.id, [c.title_source, c.title]]))
  expect(titles).toEqual({ worker: ['lane_title', 'worker title'], topic: ['topic', 'topic'], 'in-memory': ['trigger', 'Joey：in memory'],
    routed: ['trigger', 'Joey：' + '界'.repeat(60)], untitled: ['none', ''] })
})

test('only recent finished children are listed; all running children count before the cap', () => {
  const { data, main, view } = fixture()
  const when = (minutes: number) => new Date(data.clock - minutes * 60_000).toISOString()
  putChild(main, 'old', { finished: true }, undefined, when(31))
  putChild(main, 'recent', { finished: true }, undefined, when(29))
  expect(view.read()!.children.map(c => c.id)).toEqual(['recent'])
  // half-minute steps: all 70 stay inside CHILD_STALE_MS (an unmarked child silent for an hour is ended, not running)
  for (let i = 0; i < 70; i++) putChild(main, String(i), {}, undefined, when((i + 1) / 2))
  data.clock += 2000
  const v = view.read()!
  expect(v).toMatchObject({ truncated: true, running: 70 })
  expect(v.children.map(c => c.id)).toEqual(Array.from({ length: 60 }, (_, i) => String(i)))
})

test('the two-second cache, terminal sidecars, and malformed or missing files are independent', () => {
  const { data, main, view } = fixture()
  data.main = null
  expect(view.read()).toBeNull()
  data.main = main
  const pending = putChild(main, 'pending')
  const marked = putChild(main, 'marked', { finished: true })
  const broken = putChild(main, 'broken')
  writeFileSync(broken, '{')
  const missing = putChild(main, 'missing')
  rmSync(missing.replace('.meta.json', '.jsonl'))
  data.clock += 2000
  const before = view.read()!
  expect(before.children.map(c => c.id)).toEqual(['pending', 'marked'])
  writeFileSync(pending, JSON.stringify({ finished: true, description: 'updated title' }))
  writeFileSync(marked, '{}')
  data.clock += 1999
  expect(view.read()).toBe(before)
  data.clock++
  const after = view.read()!
  expect(after.running).toBe(0)
  expect(after.children.map(c => [c.title, c.state])).toEqual([['marked', 'finished'], ['updated title', 'finished']])
})

test('the daemon joins the live or last actual run and uses a first fork’s registered session', () => {
  const fork = { ...lane('fork', { state: 'running', at: first }), kind: 'fork', runs: 0, status: 'running', last: first }
  const closed = { ...fork, id: 'closed', runs: 1, status: 'idle', last: done }
  const never = { ...fork, id: 'never', status: 'new' }
  const owners = childLaneOwners([fork, closed, never], [{ id: fork.id, run: 'fork.r1', since: first }], [
    { lane: 'fork', run: 'fork.r1', ts: first, state: 'running', pid: 123, event: 'e', ev: { from: 'main', text: 'fork item' } },
    { lane: 'fork', ts: step, state: 'queued', event: 'waiting' },
    { lane: 'closed', run: 'closed.r1', ts: done, state: 'exited', reason: 'normal', event: 'previous' },
    { lane: 'closed', ts: done, state: 'exited', reason: 'dropped', event: 'dropped before spawn' },
  ], [{ sessionId: 'actual-id', pid: 123, cwd: root, kind: 'interactive', status: 'busy', entrypoint: 'sdk-cli' }])
  expect(owners).toHaveLength(2)
  expect(owners[0]).toMatchObject({ id: 'fork', session_id: 'actual-id', transcript: join(root, 'lane-project', 'actual-id.jsonl'),
    run: { state: 'running', event: 'e', item: { from: 'main', text: 'fork item' }, at: first } })
  expect(owners[1]).toMatchObject({ id: 'closed', run: { state: 'finished', event: 'previous', at: done } })
})

test('/healthz serves children with Onsen and lanes off, including null for an unknown main', async () => {
  const api = startBotApiMock()
  let daemon: Awaited<ReturnType<typeof startTgDaemon>> | undefined
  try {
    daemon = await startTgDaemon(api, root, 111, { GENESIS_LANES: '0', ONSEN_RECORD: '0', ONSEN_OBSERVATION: '0',
      ONSEN_BASE: api.url, ONSEN_REGISTRY_CLI: '0' })
    const health = () => fetch('http://127.0.0.1:' + daemon!.port + '/healthz').then(r => r.json())
    expect((await health()).children).toBeNull()
    const sid = 'fixture-session', at = new Date().toISOString()
    const registry = join(daemon.home, '.claude', 'sessions')
    const dir = join(daemon.home, '.claude', 'projects', daemon.ws.replace(/[^a-zA-Z0-9]/g, '-'))
    putChild({ dir, session_id: sid }, 'review', { description: 'Review tests' },
      jsonl(assistant([tool('Read', { file_path: 'README.md' })], at)), at)
    // An already completed lane remains visible after new lane runs are disabled.
    const ended = lane('agent.reflex.2', { state: 'ended', at })
    utimesSync(ended.transcript, new Date(at), new Date(at))
    writeFileSync(join(daemon.ws, '.lanes', 'state.json'), JSON.stringify({ lanes: {
      [ended.id]: { id: ended.id, kind: ended.kind, session_id: ended.session_id, transcript: ended.transcript, last: at, runs: 1, status: 'idle' },
    } }))
    mkdirSync(registry, { recursive: true })
    writeFileSync(join(registry, process.pid + '.json'), JSON.stringify({ pid: process.pid, sessionId: sid, cwd: daemon.ws,
      kind: 'interactive', status: 'busy', startedAt: Date.parse(at) - 1000, procStart: osProcStart(process.pid) ?? 'unknown' }))
    expect(await until(async () => (await health()).children?.running === 1)).toBe(true)
    const h = await health()
    expect(h.children.children[0]).toMatchObject({ id: 'review', title: 'Review tests', parent: 'main', state: 'running',
      tokens: { in: 0, out: 0 }, doing: { kind: 'tool', tool: 'Read', what: 'README.md', since: at } })
    expect(h.children.children[1]).toMatchObject({ id: ended.id, state: 'ended', last_text: 'work report' })
    expect(h.onsen?.status?.children).toBeUndefined()
  } finally { await daemon?.stop(); api.stop() }
}, 30_000)

for (const count of [0, 1, 2, 5, 25]) {
  test(`Onsen reports ${count} dispatches, preserving the two names on the pin`, () => {
    const { main, data, view } = fixture()
    mkdirSync(main.dir, { recursive: true })
    const ids = Array.from({ length: count }, (_, i) => 'child-' + i)
    const blocks = ids.map((id, i) => {
      const at = new Date(data.clock - (count - i) * 1000).toISOString()
      putChild(main, id, { toolUseId: 'task-' + id }, jsonl(user([]), assistant([tool('Read', {})]), assistant([text('report')])), at)
      return { type: 'tool_use', id: 'task-' + id, name: 'Task', input: { run_in_background: true, description: id } }
    })
    writeFileSync(join(main.dir, main.session_id + '.jsonl'), jsonl({ type: 'assistant', sessionId: main.session_id, message: { content: blocks } }))
    const bg = new BackgroundAgents()
    const observe = (setting?: string) => programRecord({ state: 'idle' }, {
      now: data.clock, backgroundAgents: () => bg.read(main.dir, main.session_id),
      agentRows: featureOn(true, setting, 'self') ? n => view.agentRows(n, bg.pinOrder(), [], detailed, () => { throw Error('invalid row') }) : undefined,
    }).observation
    const before = observe('0'), after = observe()
    expect(JSON.stringify(observe('off'))).toBe(JSON.stringify(before))
    const oldRows = ids.slice(0, 2).map((id, i) => ({ description: id, last_activity_at: new Date(data.clock - (count - i) * 1000).toISOString() }))
    expect(before.background).toEqual({ agents: count, screen_reason: 'screen_unconfigured', shells: null, tasks: null, monitors: null, ...(count ? { agent_details: oldRows } : {}) })
    expect(after.background?.agents).toBe(count)
    const rows = after.background?.agent_details ?? []
    const order = count <= 20 ? [...ids.slice(0, 2), ...ids.slice(2).reverse()] : [...ids].reverse().slice(0, 20)
    expect(rows.map(r => r.description)).toEqual(order)
    for (const r of rows) expect(r).toMatchObject({ id: 'task-' + r.description, state: 'running', model: 'fixture-model',
      started_at: first, last_tool: { name: 'Read', at: step } })
    expect(checkObservation(after)).toEqual([])
    if (count <= 5) expect(formatStatusLine('🟢', '閒置', after.background)).toBe(formatStatusLine('🟢', '閒置', before.background))
  })
}

test('Onsen includes nested and lane children, enforces the count, and expires stopped and walled rows', () => {
  const { main, data, view } = fixture()
  putChild(main, 'outer', {})
  putChild(main, 'inner', { parentAgentId: 'outer' })
  const wall = { ...assistant([text('try later')]), isApiErrorMessage: true, apiErrorStatus: 429 }
  putChild(main, 'wall', {}, jsonl(assistant([tool('Bash', {}), text('next')]), wall, result('open')), done)
  putChild(main, 'stopped', { parentAgentId: 'gone' }, undefined, done)
  putChild(main, 'finished', { finished: true })
  const l = lane('worker', { state: 'running', at: first })
  data.lanes.push(l)
  putChild({ dir: join(root, 'lane-project'), session_id: l.session_id }, 'lane-child', {}, jsonl(assistant([text('work')])), done)
  const rows = (n: number) => view.agentRows(n, [], [], detailed, () => { throw Error('invalid row') })
  expect(rows(20).map(r => [r.id, r.state])).toEqual([['lane-child', 'running'], ['inner', 'running'], ['outer', 'running'], ['worker', 'running'], ['wall', 'walled'], ['stopped', 'stopped'], ['finished', 'finished']])
  expect(rows(20).find(r => r.id === 'wall')?.last_tool).toEqual({ name: 'Bash', at: step })
  expect(rows(1).map(r => r.id)).toEqual(['lane-child', 'stopped', 'finished'])
  const offline = programRecord({ state: 'offline' }, { agentRows: () => rows(0) }).observation
  expect(offline.background?.agent_details?.map(r => r.id)).toEqual(['stopped','finished'])
  expect(checkObservation(offline)).toEqual([])
  data.clock += 10 * 60_000 - 1
  expect(rows(20)).toHaveLength(6)
  data.clock += 2000
  expect(rows(20).map(r => r.id)).toEqual(['lane-child', 'inner', 'outer', 'worker'])
})

test('a malformed child is logged and dropped independently; the local validator checks the wire fields', () => {
  const { main, view } = fixture()
  putChild(main, 'good')
  putChild(main, 'broken', { toolUseId: 'x'.repeat(121) })
  const warnings: string[] = []
  const rows = view.agentRows(1, [], [], detailed, m => warnings.push(m))
  expect(warnings).toHaveLength(1)
  expect(rows.map(r => r.id)).toEqual(['good'])
  const a = rows[0]!
  for (const invalid of [{ other: 1 }, { state: 'ended' }, { started_at: '2026-01-01' }, { last_activity_at: '2026-02-30T11:00:00Z' },
    { model: 'x'.repeat(121) }, { id: null }, { last_tool: { name: 'Read' } }, { last_tool: { at: null, name: 'Read', input: {} } }]) {
    expect(validAgentRow({ ...a, ...invalid })).toBe(false)
  }
})

function usageRow(id: string, input: number, output: number) {
  return { type: 'assistant', timestamp: step, message: { id, model: 'fixture-model', content: [text('進度')],
    usage: { input_tokens: input, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: output } } }
}

test('health counts each genuine message ID once, including later usage snapshots, and reports tokens when the server accepts detail', () => {
  const { main, data, view } = fixture()
  const one = usageRow('msg1', 10, 1)
  const synthetic = usageRow('placeholder', 100, 50)
  synthetic.message.model = '<synthetic>'
  const meta = putChild(main, 'review', {}, jsonl(user([]), one, { ...one, isApiErrorMessage: true, message: usageRow('error', 200, 100).message },
    synthetic, usageRow('msg1', 10, 8), usageRow('msg2', 7, 2), one))
  const transcript = meta.replace('.meta.json', '.jsonl')
  const get = () => view.read()!.children[0]!.tokens
  expect(get()).toEqual({ in: 27, out: 10 })
  expect(view.agentRows(1, [], [], detailed, () => {})[0]).toHaveProperty('tokens')
  const row = Buffer.from(JSON.stringify(usageRow('msg3', 3, 1)))
  const split = row.indexOf(Buffer.from('進')) + 1
  appendFileSync(transcript, row.subarray(0, split))
  data.clock += 2000
  expect(get()).toBeNull()
  appendFileSync(transcript, Buffer.concat([row.subarray(split), Buffer.from('\n')]))
  data.clock += 2000
  expect(get()).toEqual({ in: 35, out: 11 })
  writeFileSync(transcript, jsonl(usageRow('msg1', 2, 4)))
  data.clock += 2000
  expect(get()).toEqual({ in: 7, out: 4 })
})

test('a 6 MB child yields null then the whole total on the second composition', () => {
  const { main, view, data } = fixture()
  putChild(main, 'large', {}, jsonl(usageRow('one', 1, 1), { type: 'attachment', data: 'x'.repeat(6_000_000) },
    usageRow('one', 1, 5), usageRow('two', 2, 7)))
  expect(view.read()!.children[0]!.tokens).toBeNull()
  data.clock += 1999
  expect(view.read()!.children[0]!.tokens).toBeNull()
  data.clock++
  expect(view.read()!.children[0]!.tokens).toEqual({ in: 13, out: 12 })
})

test('usage has one byte budget across children and reads only newly appended bytes after catching up', () => {
  const offsets: number[] = []
  const counter = new ChildUsage((fd, buf, offset, length, pos) => {
    offsets.push(pos)
    return readSync(fd, buf, offset, length, pos)
  })
  const paths = [join(root, 'one'), join(root, 'two')]
  for (const p of paths) writeFileSync(p, jsonl({ type: 'attachment', data: 'x'.repeat(2_999_900) }, usageRow('same-id', 3, 4)))
  const run = () => {
    const budget = { remaining: USAGE_BYTES_PER_COMPOSITION }
    const tokens = paths.map(p => counter.read(p, statSync(p), budget))
    return { tokens, bytes: USAGE_BYTES_PER_COMPOSITION - budget.remaining }
  }
  const size = statSync(paths[0]!).size, total = { in: 8, out: 4 }
  expect(run()).toEqual({ tokens: [total, null], bytes: 4_000_000 })
  offsets.length = 0
  expect(run()).toEqual({ tokens: [total, total], bytes: size * 2 - 4_000_000 })
  expect(offsets[0]).toBe(4_000_000 - size)
  expect(run().bytes).toBe(0)
  const addition = jsonl(usageRow('next', 0, 1))
  appendFileSync(paths[1]!, addition)
  expect(run()).toEqual({ tokens: [total, { in: 13, out: 5 }], bytes: Buffer.byteLength(addition) })
  expect(offsets.at(-1)).toBe(size)
})

test('negotiated details include whitelisted targets, parent, tokens and masked terminal results for ten minutes', () => {
  const { main, data, view } = fixture()
  putChild(main, 'outer', { toolUseId: 'dispatch' }, jsonl(assistant([tool('Read', { file_path: 'reports/daily.csv', content: 'secret-body' })])), done)
  putChild(main, 'closed', { parentAgentId: 'outer', finished: true }, jsonl(assistant([text('交回 TOKEN=abc123secret ' + '好'.repeat(350))])), done)
  putChild(main, 'shell-copy', {}, jsonl(assistant([tool('Bash', { command: 'echo private', description: 'echo private' })])), done)
  putChild(main, 'prompt-copy', {}, jsonl(assistant([tool('Agent', { prompt: 'private prompt', description: 'private prompt' })])), done)
  const get = (n: number) => view.agentRows(n, [], [], { detail: true, job: false, shell: false, member: 'self' }, () => {})
  const rows = get(3)
  expect(rows.find(r => r.id === 'dispatch')).toMatchObject({ kind: 'subagent', parent: 'main', depth: 1, what: 'reports/daily.csv',
    tokens: { in: 0, out: 0 }, last_tool: { name: 'Read', at: step }, state: 'running' })
  const closed = rows.at(-1)!
  expect(closed).toMatchObject({ id: 'closed', parent: 'dispatch', depth: 2, state: 'finished' })
  expect(Array.from(closed.result!)).toHaveLength(300)
  expect(JSON.stringify(rows)).not.toMatch(/abc123secret|secret-body|echo private|private prompt/)
  expect(get(0).map(r => r.id)).toEqual(['closed'])
  for (const extra of [{ depth: 0 }, { depth: 10 }, { what: 'x'.repeat(121) }, { result: 'x'.repeat(301) },
    { tokens: { in: -1, out: 2 } }, { tokens: { in: 0 } }, { tokens: null }]) expect(validAgentRow({ ...closed, ...extra })).toBe(false)
  data.clock = Date.parse(done) + 10*60_000 + 1
  expect(get(0)).toEqual([])
})

test('a lane that just ended stays on the wire for ten minutes even if its last output is old', () => {
  const { data, view } = fixture()
  const l = lane('recently-finished', { state: 'finished', at: done })
  utimesSync(l.transcript, new Date(Date.parse(done) - 3600_000), new Date(Date.parse(done) - 3600_000))
  data.lanes.push(l)
  const get = () => view.agentRows(0, [], [], detailed, () => {})
  expect(get()).toMatchObject([{ id: 'recently-finished', kind: 'lane', state: 'finished' }])
  data.clock += 10 * 60_000 + 1
  expect(get()).toEqual([])
})

test('four live observation transcripts use only their own owners, even with many idle lanes', () => {
  const j = new Journal(join(root, 'state.jsonl'))
  const live = Array.from({ length: 4 }, (_, i) => ({ id: 'lane' + i, since: first }))
  const lanes = Object.fromEntries(Array.from({ length: 2500 }, (_, i) => {
    const id = 'lane' + i, transcript = join(root, id + '.jsonl')
    if (i < live.length) writeFileSync(transcript, '')
    return [id, { id, transcript, session_id: id, kind: 'reflex', runs: 1, status: 'idle', last: first }]
  }))
  const source = { LANES_ON: true, __lanesState: () => ({ lanes }), __journal: () => j,
    runningLanes: () => live, mainGenRow: () => null, mainSessionId: () => 'main' }
  const reader = daemonChildren(root, { o: { workspace: root }, entries: () => [] } as any, source as any, () => null)
  let calls = 0
  j.childRuns = function* () { calls++ }
  for (const { id } of live) expect(reader.transcriptFor(id)).toBe(realpathSync(join(root, id + '.jsonl')))
  expect(calls).toBe(0)
})
