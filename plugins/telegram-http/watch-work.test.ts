import { expect, test } from 'bun:test'
import { appendFileSync, closeSync, openSync, writeSync, mkdirSync, mkdtempSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ObservationAccepts } from './onsen-accepts.ts'
import { programRecord } from './screen-status.ts'
import { Journal } from './lanes-state.ts'
import { WatchWork } from './watch-work.ts'
import { WatchTranscript } from './watch-transcript.ts'

const dir = () => mkdtempSync(join(tmpdir(), 'watch-work-'))
const noContext = { context_limit: null, context_pct: null, context_at: null, session_start_by: null }
const noCompactions = { count: 0, last_at: null, last_trigger: null, last_pre_tokens: null, last_post_tokens: null }
const start = '2026-12-11T15:00:00.000Z'
const now = Date.parse(start)
const jsonl = (rows: object[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n'
const promise = (id: string, num: number, due?: string) => ({ ts: new Date(now + num).toISOString(), lane: 'main', kind: 'commitment',
  refs: { from: 'main-tool', id, who: 'nestor', what: '交付盤後摘要', due } })

test('work uses the registered transcript and the Stop task list, including the cache fields of exactly one genuine main row', () => {
  const root = dir(), list = join(root, '.claude', 'tasks', 'desk'), file = join(root, 'main-one.jsonl')
  mkdirSync(list, { recursive: true })
  for (const [i, subject] of ['核對報表', '通知 desk@example.com', '字'.repeat(121), '第四筆', '待辦', '完成', '被擋住'].entries()) {
    writeFileSync(join(list, i + '.json'), JSON.stringify({ id: i, subject, status: i === 5 ? 'completed' : i === 4 ? 'pending' : 'in_progress',
      ...(i === 6 ? { metadata: { blocked_on: '資料' } } : {}) }))
  }
  const answer = (model: string, usage?: object) => ({ type: 'assistant', message: { model, usage } })
  writeFileSync(file, jsonl([answer('previous', { input_tokens: 500 }), answer('claude-sonnet-4-5', {
    input_tokens: 227, cache_read_input_tokens: 8192, cache_creation_input_tokens: 512, output_tokens: 57 }),
    { ...answer('wrong'), isApiErrorMessage: true }, answer('<synthetic>'), { ...answer('lane'), isSidechain: true },
    { type: 'user', text: 'x'.repeat(70_000) }]))
  writeFileSync(join(root, 'focus.md'), '\n- 盤後對帳\n\n - 通知 desk@example.com\n第三行')
  writeFileSync(join(root, 'ledger.jsonl'), jsonl([promise('cm-desk', 1, '2026-12-11T16:00:00Z'),
    { ...promise('auto', 2), refs: { from: 'handoff-interim', who: 'nestor', what: '主線會回你' } },
    { ...promise('lane', 3), lane: 'worker' }, promise('closed', 4), { lane: 'main', kind: 'action', refs: { commitment_done: 'closed' } }]))
  const reg = { session_id: 'main-one', transcript_path: file, source: 'clear', session_started_at: start, task_list_id: 'old-list' }
  const result = Bun.spawnSync([process.execPath, '--no-env-file', '-e', `
    import { WatchWork } from './watch-work.ts'
    const w = new WatchWork(process.env.HOME, 'wrong-project', () => JSON.parse(process.env.REG), () => 'some-lane', () => 'desk')
    console.log(JSON.stringify(w.read(${now})))
  `], { cwd: import.meta.dir, env: { ...process.env, HOME: root, REG: JSON.stringify(reg) } })
  expect(result.exitCode).toBe(0)
  expect(JSON.parse(result.stdout.toString())).toEqual({ ...noContext, compactions: noCompactions, model: 'claude-sonnet-4-5', context_tokens: 8931, session_started_at: start, session_start: 'clear',
    focus: '盤後對帳\n通知 de***@example.com', tasks: { in_progress: ['核對報表', '通知 de***@example.com', '字'.repeat(120)], open: 5 },
    commitments: [{ id: 'cm-desk', who: 'nestor', what: '交付盤後摘要', due: '2026-12-11T16:00:00.000Z' }] })
  const work = new WatchWork(root, root, () => null, () => 'main-one', () => undefined)
  work.read(now)
  appendFileSync(file, jsonl([answer('new-model')]))
  writeFileSync(join(root, 'focus.md'), '🙂'.repeat(350))
  expect(work.read(now + 14_999).model).toBe('claude-sonnet-4-5')
  expect(work.read(now + 15_000)).toMatchObject({ model: 'new-model', context_tokens: null, focus: '🙂'.repeat(300) })
})

test('open tool promises survive appends and rotation, sorted by due then newest, with exact limits', () => {
  const root = dir(), file = join(root, 'ledger.jsonl'), work = new WatchWork(root, root, () => null, () => null, () => undefined)
  const rows = Array.from({ length: 8 }, (_, i) => promise('cm-' + i, i, i < 3 ? start : undefined))
  rows[2]!.refs.what = '甲'.repeat(161)
  writeFileSync(file, jsonl(rows))
  expect(work.read(now).commitments.map(c => c.id)).toEqual(['cm-2', 'cm-1', 'cm-0', 'cm-7', 'cm-6'])
  expect(work.read(now).commitments[0]!.what).toHaveLength(160)
  appendFileSync(file, JSON.stringify({ lane: 'main', kind: 'action', refs: { commitment_done: 'cm-2' } }))
  expect(work.read(now + 15_000).commitments[0]!.id).toBe('cm-2')
  appendFileSync(file, '\n')
  expect(work.read(now + 30_000).commitments.map(c => c.id)).toEqual(['cm-1', 'cm-0', 'cm-7', 'cm-6', 'cm-5'])
  renameSync(file, file + '.old')
  writeFileSync(file, jsonl([promise('rotated', 10)]))
  expect(work.read(now + 45_000).commitments.map(c => c.id)).toEqual(['rotated'])
})

test('verdict deadlines include every open dated promise even when watch only shows five rows', () => {
  const root = dir(), work = new WatchWork(root, root, () => null, () => null, () => undefined)
  writeFileSync(join(root, 'ledger.jsonl'), jsonl([...Array.from({ length: 9 }, (_, i) => promise('cm-' + i, i, start)),
    promise('undated', 9), { lane: 'main', kind: 'action', refs: { commitment_done: 'cm-1' } }]))
  expect(work.commitmentDues(now)).toEqual(Array(8).fill(now))
  expect(work.read(now).commitments).toHaveLength(5)
})

test('SessionStart time survives later turns and journal replay, including a clear in the same pid', () => {
  const file = join(dir(), 'state.jsonl')
  let clock = now
  const j = new Journal(file, () => clock)
  for (const source of ['startup', 'resume', 'clear', 'compact']) {
    clock += 1000
    j.write('main', '10', 'idle', { pid: 10, session_id: 'current', source })
    clock += 500
    j.write('main', '10', 'in_turn', { prompt_id: 'p' })
    const loaded = new Journal(file)
    loaded.load()
    const w = new WatchWork(dir(), dir(), () => loaded.lastMain, () => null, () => undefined).read(clock)
    expect(w.session_start).toBe(source)
    expect(w.session_started_at).toBe(new Date(clock - 500).toISOString())
  }
})

test('unreadable sources are explicit and observation bytes are identical whenever work is off', () => {
  const root = dir(), work = new WatchWork(root, root, () => null, () => 'missing', () => undefined)
  const obs = { reported_at: start, background: { agents: 1 }, queue: null, ...{} } as { work?: ReturnType<WatchWork['read']> }
  const before = JSON.stringify(obs)
  for (const setting of [undefined, '', '0', 'another']) {
    work.publish(obs, setting, 'nestor')
    expect(JSON.stringify(obs)).toBe(before)
  }
  work.publish(obs, 'nestor', 'nestor')
  expect(obs.work).toEqual({ ...noContext, compactions: null, model: null, context_tokens: null, session_started_at: null, session_start: null, focus: null, tasks: null, commitments: [] })
  work.publish(obs, '0', 'nestor')
  expect(JSON.stringify(obs)).toBe(before)
})

test('context reads only this session’s top-level sample, carries decimals, and keeps a legacy wire byte-for-byte', () => {
  const root = dir(), sid = 'desk', path = join(root, sid + '.json')
  const work = new WatchWork(root, root, () => ({ session_id: sid }), () => null, () => undefined, root)
  const sample = { session_id: 'other', context_used_pct: 82.5, context_at: start, context_window_size: 1_000_000 }
  writeFileSync(path, JSON.stringify(sample))
  expect(work.read(now)).toMatchObject(noContext)
  writeFileSync(path, JSON.stringify({ session_id: sid, nested: sample, comment: '", "context_used_pct": 72' }))
  expect(work.read(now + 15_000)).toMatchObject(noContext)
  // This unrelated key is a sentinel only, never an account-usage value.
  writeFileSync(path, JSON.stringify({ ...sample, session_id: sid, seven_day_pct: null }))
  const full = work.read(now + 30_000)
  expect(full).toMatchObject({ context_limit: 1_000_000, context_pct: 82.5, context_at: start, compactions: null })
  const obs = programRecord({ state: 'idle', detail: {} }, { now }).observation
  const legacy = { model: null, context_tokens: null, session_started_at: null, session_start: null, focus: null, tasks: null, commitments: [] }
  const accepts = new ObservationAccepts()
  accepts.replace(['work'])
  const before = JSON.stringify({ ...obs, work: legacy })
  obs.work = full
  work.sessions(obs, () => null, 'desk')
  expect(JSON.stringify(accepts.forWire(obs))).toBe(before)
  // A daemon can have a surviving clear registration before lanes attaches to its main.
  obs.work = { ...full, session_start: 'clear', session_started_at: start, session_start_by: 'nestor' }
  expect(JSON.stringify(accepts.forWire(obs, false))).toBe(before)
  expect(accepts.forWire(obs, true).work?.session_start).toBe('clear')
  accepts.replace(['work', 'work.context'])
  expect(accepts.forWire(obs).sessions[0]?.work?.context_pct).toBe(82.5)
  for (const bytes of [JSON.stringify(obs), JSON.stringify(accepts.forWire(obs))]) expect(bytes).not.toContain('seven_day_pct')
})

test('compact boundaries fold only complete appended bytes and are scoped to each transcript and inode', () => {
  const root = dir(), sid = 'desk', path = join(root, sid + '.jsonl'), lane = join(root, 'lane-sid.jsonl')
  const b = (n: number, trigger: string, sessionId = sid) => ({ type: 'system', subtype: 'compact_boundary', sessionId,
    timestamp: new Date(now + n).toISOString(), compactMetadata: { trigger, preTokens: 968224 + n, postTokens: 19401 + n } })
  const first = jsonl([b(1, 'auto'), b(2, 'manual')])
  writeFileSync(path, first)
  writeFileSync(lane, jsonl([b(9, 'manual', 'lane-sid')]))
  const work = new WatchWork(root, root, () => ({ session_id: sid }), () => null, () => undefined, root)
  expect(work.read(now).compactions).toMatchObject({ count: 2, last_trigger: 'manual' })
  // In-place replacement of a consumed row stands in for a read counter: rescanning it would lose one boundary.
  const fd = openSync(path, 'r+')
  try { writeSync(fd, first.replace('compact_boundary', 'ignored_boundary'), 0, 'utf8') } finally { closeSync(fd) }
  appendFileSync(path, JSON.stringify(b(3, 'auto')))
  expect(work.read(now + 15_000).compactions?.count).toBe(2)
  appendFileSync(path, '\n' + jsonl([b(4, 'manual', 'other'), { ...b(5, 'auto'), isSidechain: true }]))
  expect(work.read(now + 30_000).compactions).toEqual({ count: 3, last_at: new Date(now + 3).toISOString(),
    last_trigger: 'auto', last_pre_tokens: 968227, last_post_tokens: 19404 })
  const obs = programRecord({ state: 'busy', detail: { lanes: [{ id: 'desk.fork.1' }] } }, { now }).observation
  work.sessions(obs, () => lane, 'desk')
  expect(obs.sessions.map(s => s.work?.compactions?.count)).toEqual([3, 1])
  renameSync(path, path + '.previous')
  writeFileSync(path, '')
  expect(work.read(Date.now() + 30_000).compactions).toEqual(noCompactions)
})

test('two transcript refusals stick to their session, survive synthetic replies, and clear on the next genuine reply', () => {
  const root = dir(), sid = 'desk', lane = 'worker', file = (id: string) => join(root, id + '.jsonl')
  const at = (n: number) => new Date(now + n * 60_000).toISOString()
  const refused = (sessionId: string, n: number) => ({ type: 'system', subtype: 'model_refusal_no_fallback', isSidechain: false,
    level: 'warning', sessionId, timestamp: at(n), apiRefusalCategory: n === 2 ? 'reasoning_extraction' : null,
    apiRefusalExplanation: 'fixture-private-explanation', requestId: 'fixture-private-request', refusedUserMessageUuid: 'fixture-private-uuid' })
  const reply = (n: number) => ({ type: 'assistant', timestamp: at(n), message: { model: 'claude-test' } })
  writeFileSync(file(sid), jsonl([reply(0), refused(sid, 1), refused(sid, 2), { ...reply(3), isApiErrorMessage: true },
    { ...reply(4), message: { model: '<synthetic>' } }, { ...reply(5), isSidechain: true }, refused('other', 5)]))
  writeFileSync(file(lane), jsonl([refused(lane, 1)]))
  const work = new WatchWork(root, root, () => null, () => sid, () => undefined, root)
  const record = (lanes: boolean) => programRecord({ state: 'idle', detail: lanes ? { lanes: [{ id: 'desk.fork.1' }] } : {} }, { now }).observation
  const accepts = new ObservationAccepts()
  for (const lanes of [true, false]) {
    const obs = record(lanes), before = JSON.stringify(accepts.forWire(obs))
    work.sessions(obs, () => file(lane), 'desk')
    expect(obs.sessions[0]).toMatchObject({ activity: 'stuck', doing: null, activity_since: at(1), blockers: [{
      reason: 'model_refused', count: 2, since: at(1), last_at: at(2), until: null, action_id: null, menu_kind: null, assignee: 'desk',
      category: 'reasoning_extraction', summary: '被模型安全檢查擋下 2 次（最近 15:02Z，reasoning_extraction）' }] })
    if (lanes) expect(obs.sessions[1]).toMatchObject({ activity: 'stuck', blockers: [{ reason: 'model_refused', count: 1, category: null }] })
    expect(JSON.stringify(accepts.forWire(obs))).toBe(before)
    accepts.replace(['blockers.model_refused'])
    expect(accepts.forWire(obs).sessions[0]?.blockers[0]?.count).toBe(2)
    expect(JSON.stringify(obs)).not.toMatch(/fixture-private|apiRefusalExplanation|requestId|refusedUserMessageUuid/)
    accepts.replace(['work.context'])
    expect(accepts.forWire(obs).sessions[0]).toMatchObject({ activity: 'idle', blockers: [], work: { compactions: noCompactions } })
    accepts.replace([])
  }
  appendFileSync(file(sid), jsonl([reply(6)]))
  const updated = record(true)
  work.sessions(updated, () => file(lane), 'desk')
  expect(updated.sessions[0]).toMatchObject({ activity: 'idle', blockers: [] })
  expect(updated.sessions[1]?.blockers[0]?.reason).toBe('model_refused')
})

test('an assistant record larger than the legacy work window clears a refusal; a final JSON object without newline still provides the legacy model', () => {
  const root = dir(), sid = 'main-large', path = join(root, sid + '.jsonl')
  const r = new WatchTranscript()
  writeFileSync(path, jsonl([{ type: 'system', subtype: 'model_refusal_no_fallback', timestamp: start }]))
  expect(r.read(path, sid, true).refusal?.count).toBe(1)
  appendFileSync(path, '{"message":{"content":"')
  const chunk = Buffer.alloc(64 * 1024, 120)
  for (let i = 0; i < 129; i++) appendFileSync(path, chunk)
  appendFileSync(path, '","model":"large"},"type":"assistant","timestamp":"' + new Date(now + 1).toISOString() + '"}\n')
  expect(r.read(path, sid, true)).toMatchObject({ refusal: null, model: null })
  appendFileSync(path, JSON.stringify({ type: 'assistant', message: { model: 'tail', usage: { input_tokens: 987 } } }))
  expect(r.read(path, sid, true)).toMatchObject({ model: 'tail', context_tokens: 987 })
})

test('large cold transcripts catch up in bounded polls and count split records once', () => {
  const root = dir(), sid = 'long-history', path = join(root, sid + '.jsonl')
  const boundary = JSON.stringify({ type: 'system', subtype: 'compact_boundary', sessionId: sid }) + '\n'
  writeFileSync(path, boundary)
  const chunk = Buffer.from(JSON.stringify({ type: 'user', content: 'x'.repeat(32000) }) + '\n')
  for (let i = 0; i < 550; i++) appendFileSync(path, chunk)
  appendFileSync(path, boundary)
  const reader = new WatchTranscript()
  expect(reader.read(path, sid, true).compactions).toBeNull()
  expect(reader.read(path, sid, true).compactions?.count).toBe(2)
  expect(reader.read(path, sid, true).compactions?.count).toBe(2)
})
