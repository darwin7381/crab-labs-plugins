import { expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { programRecord } from './screen-status.ts'
import { StatusFacts } from './onsen-status.ts'
import { bashWait, menuOf, publishVerdict, WatchHistory, watchSettings, watchVerdict, type VerdictFacts } from './watch-verdict.ts'

const now = Date.parse('2026-12-11T16:00:00Z'), past = now - 360_000, iso = (t: number) => new Date(t).toISOString()
function facts(state: 'busy' | 'idle' | 'waiting' = 'busy', detail = {}): VerdictFacts {
  const r = programRecord({ state, detail }, { now, session_id: 'test', since: () => past })
  return { ...r, children: { running: 0, children: [], truncated: false, read_at: iso(now) },
    history: { assistants: [], results: [], calls: [], bash: null }, menuSince: past, wallSince: past, noRunningSince: past, openTasks: 0 }
}

test('idle work includes open commitments through the next 30 minutes without publishing the promise', () => {
  const f = facts('idle')
  const due = (ms: number) => ({ id: 'cm-x', who: 'peer', what: 'private', due: iso(now + ms) })
  const commitments = [due(1_800_001), { ...due(0), due: null }, { ...due(0), due: 'invalid' }]
  f.observation.work = { commitments } as any
  expect(watchVerdict(f, now)?.kind).toBe('idle')
  commitments.push(due(1_800_000), due(-1), due(0))
  expect(watchVerdict(f, now)).toMatchObject({ kind: 'idle_with_work', evidence: '閒 6 分；Task 0 件；佇列 0；承諾 3 件' })
  f.observation.background = { agents: 0, shells: 1, monitors: 0, tasks: 0 }
  expect(watchVerdict(f, now)?.kind).toBe('idle')
})

test('menu precedes the wall, which precedes repeated API errors; thresholds apply on their boundary', () => {
  const f = facts('waiting', { waitingFor: 'permission', walled: { until: iso(now) } })
  f.history.assistants = [1,2,3].map(i => ({ at: past + i, error: true, status: 'HTTP 429', wall: true }))
  expect(menuOf(f.view, f.observation)).toBe('permission')
  expect(watchVerdict(f, now)).toMatchObject({ kind: 'menu_wait', level: 2, evidence: 'permission' })
  expect(watchVerdict(f, now, watchSettings({ WATCH_MENU_S: '360' }))).toMatchObject({ kind: 'walled', level: 1 })
  const g = facts()
  g.history = f.history
  expect(watchVerdict(g, now)?.kind).toBe('walled')
  g.clearedWallMs = now
  expect(watchVerdict(g, now)?.kind).toBe('working')
})

test('three assistant errors or three consecutive errors from one tool, no error body', () => {
  const f = facts()
  f.history.assistants = [0,1,2].map(i => ({ at: past + i, error: true, status: 'HTTP 503', wall: false }))
  expect(watchVerdict(f, now)).toMatchObject({ kind: 'error_loop', since: iso(past), evidence: 'HTTP 503 ×3' })
  f.history.assistants[1]!.error = false
  f.history.results = [0,1,2].map(i => ({ at: past + i, error: true, name: 'Read' }))
  expect(watchVerdict(f, now)?.evidence).toBe('Read ×3')
  f.history.results[1]!.name = 'Bash'
  expect(watchVerdict(f, now)?.kind).toBe('working')
})

test('tool timeout takes precedence over waits; no timeout has the 15-minute bound', () => {
  const tool = { name: 'Bash', since: iso(past), timeout_s: 60 }
  const f = facts('busy', { tool })
  f.history.bash = bashWait('TOKEN=abc123secret; sleep 600')
  expect(f.history.bash).toEqual({ seconds: 600 })
  expect(watchVerdict(f, now)?.kind).toBe('tool_hung')
  tool.timeout_s = 0
  expect(watchVerdict(f, now)).toMatchObject({ kind: 'sleep_wait', evidence: 'Bash sleep 600，已 6 分' })
  expect(watchVerdict(f, past + 901_000)?.kind).toBe('tool_hung')
  expect(watchVerdict(f, now, watchSettings({ WATCH_SLEEP_S: '400' }))?.kind).toBe('working')
  expect(bashWait('until test -f done; do sleep 2; done')).toEqual({ seconds: null })
  expect(bashWait('sleep 2 && echo done')).toBeNull()
  expect(bashWait('echo sleep 600')).toBeNull()
  expect(bashWait('while true; do make all; sleep 2; done')).toBeNull()
})

test('hook polling is a contiguous suffix of eight digests in ten minutes, isolated by session', () => {
  const h = new WatchHistory(), f = facts()
  const call = { event: 'PreToolUse', tool_name: 'Read', tool_brief: { file_path: '/private/never-report' } }
  for (let i = 0; i < 12; i++) h.hook('sid', call, past + i * 1000)
  f.history = h.read(null, 'sid')
  expect(f.history.calls.length).toBe(8)
  expect(JSON.stringify(f.history)).not.toContain('/private')
  expect(watchVerdict(f, now)).toMatchObject({ kind: 'sleep_wait', evidence: 'Read 同一個動作 ×8（5 分）' })
  expect(watchVerdict(f, now + 600_000)?.kind).toBe('working')
  h.hook('sid', { ...call, tool_brief: { file_path: 'other' } }, now)
  expect(watchVerdict({ ...f, history: h.read(null, 'sid') }, now)?.kind).toBe('working')
  expect(h.read(null, 'new').calls).toEqual([])
})

test('known ended children, quiet children, and idle open work have distinct conditions', () => {
  const f = facts('idle')
  f.observation.background = { agents: 2, shells: 0, monitors: 0, tasks: 0 }
  expect(watchVerdict(f, now)?.kind).toBe('waiting_on_done')
  const child = { kind: 'subagent', state: 'running', last_activity_at: iso(past) } as const
  f.children!.children = [child as any]
  expect(watchVerdict(f, now)?.kind).toBe('children_quiet')
  expect(watchVerdict(f, now, watchSettings({ WATCH_QUIET_RED_S: '500' }))?.kind).toBe('idle')
  f.children!.children.push({ ...child, last_activity_at: iso(now) } as any)
  expect(watchVerdict(f, now)?.kind).toBe('idle')
  f.children!.children = []; f.observation.background.agents = 0; f.openTasks = 3; f.observation.queue.pending = 2
  expect(watchVerdict(f, now)).toMatchObject({ kind: 'idle_with_work', evidence: '閒 6 分；Task 3 件；佇列 2' })
  expect(watchVerdict(f, now, watchSettings({ WATCH_IDLE_WORK_S: '400' }))?.kind).toBe('idle')
  f.observation.background.monitors = 1
  expect(watchVerdict(f, now)).toMatchObject({ kind: 'idle', level: 0, evidence: '監看 1' })
})

test('read the main transcript tail, including matching failed tool results while hooks are unavailable', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'watch-')), 'sid.jsonl')
  const rows = [0,1,2].flatMap(i => [
    { type: 'assistant', timestamp: iso(past + i * 10), message: { content: [{ type: 'tool_use', id: 't' + i, name: 'Read', input: { file_path: 'private' } }] } },
    { type: 'user', timestamp: iso(past + i * 10 + 1), message: { content: [{ type: 'tool_result', tool_use_id: 't' + i, is_error: true, content: 'private' }] } },
  ])
  writeFileSync(path, rows.map(r => JSON.stringify(r)).join('\n') + '\n{')
  const f = facts(); f.history = new WatchHistory().read(path, 'sid')
  expect(watchVerdict(f, now)?.evidence).toBe('Read ×3')
  expect(JSON.stringify(f.history)).not.toContain('private')
})

test('status counts change independently of the state, without copying row descriptions or queue previews', async () => {
  const { withWatchCounts } = await import('./watch-verdict.ts')
  const f = facts('idle'), writes: any[] = []
  const status = new StatusFacts({ agent: 'me', sink: r => writes.push(r), now: () => now, heartbeatMs: 0 })
  const send = () => status.update(withWatchCounts(f.view, f.observation, f.children))
  f.observation.background = { agents: 23, shells: 4, monitors: 2, tasks: 6, agent_details: [{ description: 'private', last_activity_at: null }] }
  f.observation.queue = { pending: 8, unread_by_member: 1, items: [{ at: iso(now), kind: 'peer', from: 'eve', preview: 'private' }] }
  f.children!.running_jobs = 2
  send(); send()
  expect(writes).toHaveLength(1)
  expect(writes[0].detail.counts).toEqual({ agents: 23, shells: 4, monitors: 2, tasks: 6, jobs: 2, pending: 8, unread_by_member: 1 })
  f.observation.queue.pending = 0
  send()
  expect(writes[1].detail.counts.pending).toBe(0)
  expect(JSON.stringify(writes)).not.toContain('private')
  status.stop()
})

test('wire switch off preserves both legacy payloads byte for byte; switching on alone sends a changed status', () => {
  const f = facts(), before = JSON.stringify([f.view, f.observation]), verdict = watchVerdict(f, now)
  const writes: any[] = []
  const status = new StatusFacts({ agent: 'me', sink: f => writes.push(f), now: () => now, heartbeatMs: 0 })
  status.update(f.view); publishVerdict(f, verdict, false); status.update(f.view)
  expect(JSON.stringify([f.view, f.observation])).toBe(before)
  expect(writes.length).toBe(1); expect(writes[0]).not.toHaveProperty('verdict')
  publishVerdict(f, verdict, true); status.update(f.view)
  expect(f.observation.verdict).toEqual(verdict); expect(writes[1].verdict).toEqual(verdict); expect(status.current()?.verdict).toEqual(verdict)
  status.stop()
})

test('long Bash hooks join the full local transcript by digest without storing the command', () => {
  const command = 'TOKEN=' + 'x'.repeat(401) + '; sleep 600', path = join(mkdtempSync(join(tmpdir(), 'watch-hash-')), 's.jsonl')
  writeFileSync(path, JSON.stringify({ type: 'assistant', timestamp: iso(past), message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command } }] } }) + '\n')
  const h = new WatchHistory(), hash = new Bun.CryptoHasher('sha256').update(command).digest('hex')
  h.hook('s', { event: 'PreToolUse', tool_name: 'Bash', tool_brief: { command: command.slice(0, 300) }, watch_command_clipped: true, watch_hash: hash }, past + 10)
  expect(h.read(path, 's').bash).toEqual({ seconds: 600 })
  expect(JSON.stringify(h.read(path, 's'))).not.toContain('TOKEN')
  h.hook('s', { event: 'PostToolUse', tool_name: 'Bash' }, now)
  expect(h.read(path, 's').bash).toBeNull()
})
