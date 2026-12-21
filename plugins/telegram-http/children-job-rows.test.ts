import { afterEach, beforeEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { ChildrenReader } from './children-view.ts'
import { validAgentRow } from './onsen-agent-rows.ts'
import { ObservationAccepts } from './onsen-accepts.ts'
import { osProcStart } from './onsen-status.ts'
import { programRecord } from './screen-status.ts'
import { checkObservation } from './test-fixtures/status-v1-check.ts'
import { startBotApiMock } from './test-fixtures/tg-bot-api-mock.ts'
import { tgDaemonFixture, until } from './test-fixtures/tg-daemon.ts'

const startTgDaemon = tgDaemonFixture(afterEach)

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'children-job-rows-')) })
afterEach(() => rmSync(root, { recursive: true, force: true }))
const at = '2026-12-11T17:04:00.000Z'
const sid = 'fixture-session'
function jobs(stateRoot: string, workspace: string, timestamp: string, count = 1) {
  const dir = join(stateRoot, basename(workspace) + '-' + createHash('sha256').update(workspace).digest('hex').slice(0, 16))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ version: 1, jobs: Array.from({ length: count }, (_, n) => ({
    id: 'codex-' + n, kindLabel: 'rescue', workspaceRoot: workspace, sessionId: sid, status: 'running', pid: process.pid,
    summary: '核對每日報表', phase: 'verifying', startedAt: timestamp, updatedAt: timestamp,
  })) }))
}
function shell(dir: string, session: string, timestamp: string) {
  mkdirSync(dir, { recursive: true })
  const out = join(dir, 'b-report.output')
  writeFileSync(out, 'private shell output')
  utimesSync(out, new Date(timestamp), new Date(timestamp))
  const rows = [{ type: 'assistant', timestamp, message: { content: [{ type: 'tool_use', name: 'Bash', id: 'call-1',
    input: { command: 'TOKEN=abc123secret', description: '產生測試報表', run_in_background: true } }] } },
    { type: 'user', timestamp, message: { content: [{ type: 'tool_result', tool_use_id: 'call-1',
      content: 'Command running in background with ID: b-report. Output is being written to: ' + out }] } }]
  writeFileSync(join(dir, session + '.jsonl'), rows.map(r => JSON.stringify(r) + '\n').join(''))
}
function subagent(dir: string, id: string) {
  const subs = join(dir, sid, 'subagents')
  mkdirSync(subs, { recursive: true })
  writeFileSync(join(subs, 'agent-' + id + '.meta.json'), JSON.stringify({ description: id }))
  const transcript = join(subs, 'agent-' + id + '.jsonl')
  writeFileSync(transcript, JSON.stringify({ type: 'user', timestamp: at, message: { content: [] } }) + '\n')
  utimesSync(transcript, new Date(at), new Date(at))
}

test('health counts agents and lanes separately from work; the off wire bytes and sub-agent ordering survive the new kinds', () => {
  const main = { dir: root, session_id: sid, alive: true }
  const workspace = join(root, 'workspace'), stateRoot = join(root, 'state')
  const lane = { id: 'review', kind: 'worker', session_id: 'lane', transcript: join(root, 'lane.jsonl'),
    run: { state: 'running' as const, at } }
  const sources = { main: () => main, lanes: () => [lane], routingFile: '', now: () => Date.parse(at) }
  subagent(root, 'child')
  shell(root, 'lane', at)
  jobs(stateRoot, workspace, at)
  let setting: string | undefined
  const accepts = new ObservationAccepts()
  const view = new ChildrenReader({ ...sources, jobs: { stateRoot, workspace } })
  const warn = () => { throw Error('unexpected invalid row') }
  const observe = () => programRecord({ state: 'idle' }, { now: Date.parse(at),
    backgroundAgents: () => ({ agents: 1, agent_details: [{ description: 'child', last_activity_at: at }] }),
    agentRows: (n, _, pin) => view.agentRows(n, [], pin, { member: 'adam', detail: accepts.has('rows.detail'),
      job: accepts.allows('rows.job', setting, 'adam'), shell: accepts.allows('rows.shell', setting, 'adam') }, warn) }).observation
  expect(view.read()).toMatchObject({ running: 2, running_jobs: 1, running_shells: 1, truncated: false })
  expect(view.read()!.children.find(c => c.kind === 'shell')?.parent).toBe('review')
  const before = JSON.stringify([{ description: 'child', last_activity_at: at }])
  for (setting of [undefined, '', '0', 'off', 'false']) expect(JSON.stringify(observe().background?.agent_details)).toBe(before)
  setting = '1'
  const observation = observe(), rows = observation.background!.agent_details!
  expect(rows.map(r => [r.id, r.kind, r.for])).toEqual([[undefined, undefined, undefined], ['b-report', 'shell', undefined], ['codex-0', 'job', 'adam']])
  expect(observation.background?.agents).toBe(1)
  expect(checkObservation(observation)).toEqual([])
  expect(checkObservation({ ...observation, background: { ...observation.background, agents: 0 } })).toContain('background live count')
  expect(JSON.stringify(rows)).not.toMatch(/TOKEN|abc123secret|private shell output/)
  for (const extra of [{ kind: 'bogus' }, { kind: 'shell', for: 42 }, { kind: 'job', for: 'x'.repeat(121) }]) {
    expect(validAgentRow({ ...rows[0], ...extra })).toBe(false)
  }
})

test('the 20-row wire cap gives sub-agents priority and the local 60-row cap does not reduce the running counts', () => {
  const workspace = join(root, 'agent'), stateRoot = join(root, 'state')
  jobs(stateRoot, workspace, at, 65)
  subagent(root, 'last-agent')
  const view = new ChildrenReader({ main: () => ({ dir: root, session_id: sid, alive: true }), lanes: () => [],
    routingFile: '', now: () => Date.parse(at), jobs: { stateRoot, workspace } })
  expect(view.read()).toMatchObject({ running: 1, running_jobs: 65, running_shells: 0, truncated: true })
  expect(view.read()!.children).toHaveLength(60)
  const rows = view.agentRows(1, [], [], { member: 'adam', detail: true, job: true, shell: true }, () => {})
  expect(rows).toHaveLength(20)
  expect(rows[0]?.id).toBe('last-agent')
  expect(rows.slice(1).every(r => r.kind === 'job' && r.for === 'adam')).toBe(true)
  expect(view.agentRows(0, [], [], { member: 'adam', detail: true, job: true, shell: true }, () => {}).every(r => r.kind === 'job')).toBe(true)
})

test('an independent Codex process remains visible with no main and can belong to a lane outside the display window', () => {
  const workspace = join(root, 'agent'), stateRoot = join(root, 'state')
  jobs(stateRoot, workspace, at)
  const view = new ChildrenReader({ main: () => null, lanes: () => [{ id: 'previous-lane', session_id: sid, kind: 'worker',
    transcript: join(root, sid + '.jsonl'), run: { state: 'finished', at: '2026-12-10T00:00:00Z' } }],
    routingFile: '', now: () => Date.parse(at), jobs: { stateRoot, workspace } })
  expect(view.read()).toMatchObject({ running: 0, running_jobs: 1, running_shells: 0, children: [{ parent: 'previous-lane' }] })
})

test('the daemon serves a job and a shell over /healthz and PUTs both to a loopback Onsen with the machine switch on', async () => {
  const ws = join(root, 'ws'), claude = join(root, 'home', '.claude'), timestamp = new Date().toISOString()
  const dir = join(claude, 'projects', ws.replace(/[^a-zA-Z0-9]/g, '-'))
  jobs(join(claude, 'plugins', 'data', 'codex-openai-codex', 'state'), ws, timestamp)
  shell(dir, sid, timestamp)
  mkdirSync(join(claude, 'sessions'), { recursive: true })
  writeFileSync(join(claude, 'sessions', process.pid + '.json'), JSON.stringify({ pid: process.pid, sessionId: sid, cwd: ws,
    kind: 'interactive', status: 'busy', startedAt: Date.parse(timestamp) - 1000, procStart: osProcStart(process.pid) }))
  writeFileSync(join(root, 'no-machine-config'), 'ONSEN_JOB_ROWS=1\n')
  const ticket = join(root, 'stand-in')
  writeFileSync(ticket, 'mesh_' + 'localfixture'.repeat(4))
  let observation: any
  const onsen = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    if (req.method === 'PUT' && new URL(req.url).pathname.endsWith('/v1/members/adam/observation')) observation = await req.json()
    return Response.json({ api_version: '1', data: { name: 'adam' }, results: [], agents: [] })
  } })
  const api = startBotApiMock()
  let daemon: Awaited<ReturnType<typeof startTgDaemon>> | undefined
  try {
    daemon = await startTgDaemon(api, root, 111, { GENESIS_LANES: '0', ONSEN_BASE: 'http://127.0.0.1:' + onsen.port + '/api/onsen',
      ONSEN_CREDENTIAL_FILE: ticket, ONSEN_RECORD: '1', ONSEN_OBSERVATION: '*', ONSEN_REGISTRY_CLI: '0' })
    const h = await fetch('http://127.0.0.1:' + daemon.port + '/healthz').then(r => r.json())
    expect(h.children).toMatchObject({ running: 0, running_jobs: 1, running_shells: 1, truncated: false })
    expect(h.children.children.map((c: any) => c.kind).sort()).toEqual(['job', 'shell'])
    expect(JSON.stringify(h.children)).not.toMatch(/TOKEN|abc123secret|private shell output/)
    expect(await until(() => observation?.background?.agent_details?.length === 2, 18_000)).toBe(true)
    expect(checkObservation(observation)).toEqual([])
    expect(observation.background.agent_details).toContainEqual(expect.objectContaining({ id: 'codex-0', kind: 'job', for: 'adam' }))
    expect(observation.background.agent_details).toContainEqual(expect.objectContaining({ id: 'b-report', kind: 'shell' }))
    expect(observation.background.agents ?? 0).toBe(0)
  } finally { await daemon?.stop(); api.stop(); onsen.stop(true) }
}, 30_000)

test('the real connector follows each last observation answer, independently adds features and downgrades to the first shape', async () => {
  const ws = join(root, 'ws'), claude = join(root, 'home', '.claude'), timestamp = new Date().toISOString()
  const dir = join(claude, 'projects', ws.replace(/[^a-zA-Z0-9]/g, '-'))
  jobs(join(claude, 'plugins', 'data', 'codex-openai-codex', 'state'), ws, timestamp)
  shell(dir, sid, timestamp)
  mkdirSync(join(claude, 'sessions'), { recursive: true })
  writeFileSync(join(claude, 'sessions', process.pid + '.json'), JSON.stringify({ pid: process.pid, sessionId: sid, cwd: ws,
    kind: 'interactive', status: 'busy', startedAt: Date.parse(timestamp) - 1000, procStart: osProcStart(process.pid) }))
  const ticket = join(root, 'stand-in')
  writeFileSync(ticket, 'mesh_' + 'localfixture'.repeat(4))
  const observations: any[] = [], replies = [['work','rows.detail','rows.job','rows.shell','queue.priority'], ['rows.shell','capabilities'], undefined]
  const onsen = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    if (req.method === 'PUT' && new URL(req.url).pathname.endsWith('/observation')) {
      observations.push(await req.json())
      return Response.json({ data: { name: 'adam' }, peek: [], accepts: replies.shift() })
    }
    return Response.json({ data: { name: 'adam' }, results: [], agents: [] })
  } })
  const api = startBotApiMock()
  let daemon: Awaited<ReturnType<typeof startTgDaemon>> | undefined
  try {
    daemon = await startTgDaemon(api, root, 111, { GENESIS_LANES: '0', ONSEN_BASE: 'http://127.0.0.1:' + onsen.port + '/api/onsen',
      ONSEN_CREDENTIAL_FILE: ticket, ONSEN_RECORD: '1', ONSEN_OBSERVATION: '*', ONSEN_REGISTRY_CLI: '0' })
    expect(await until(() => observations.length >= 4, 18_000)).toBe(true)
    const [first, details, shellOnly, legacy] = observations
    for (const o of [first, legacy]) {
      expect(Object.keys(o.queue)).toEqual(['pending','unread_by_member'])
      expect(o.work).toBeUndefined(); expect(o.capabilities).toBeUndefined(); expect(o.background?.agent_details).toBeUndefined()
    }
    expect(details.queue).toMatchObject({ from_owner: 0, from_supervisor: 0 })
    expect(Object.keys(shellOnly.queue)).toEqual(['oldest_at','items','pending','unread_by_member'])
    expect(details.capabilities).toBeUndefined(); expect(details.work).toHaveProperty('model')
    expect(details.background.agent_details.map((r: any) => r.kind).sort()).toEqual(['job','shell'])
    expect(details.background.agent_details.find((r: any) => r.kind === 'job')).toMatchObject({ for: 'adam', parent: 'main', depth: 1, what: 'verifying' })
    expect(shellOnly.background.agent_details.map((r: any) => r.kind)).toEqual(['shell'])
    expect(shellOnly.background.agent_details[0].depth).toBeUndefined()
    expect(shellOnly.work).toBeUndefined(); expect(shellOnly.capabilities).toEqual(['peek'])
  } finally { await daemon?.stop(); api.stop(); onsen.stop(true) }
}, 30_000)
