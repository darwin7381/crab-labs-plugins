import { expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Journal } from './lanes-state.ts'
import { WatchWork } from './watch-work.ts'

const dir = () => mkdtempSync(join(tmpdir(), 'watch-work-'))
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
  expect(JSON.parse(result.stdout.toString())).toEqual({ model: 'claude-sonnet-4-5', context_tokens: 8931, session_started_at: start, session_start: 'clear',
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
  expect(obs.work).toEqual({ model: null, context_tokens: null, session_started_at: null, session_start: null, focus: null, tasks: null, commitments: [] })
  work.publish(obs, '0', 'nestor')
  expect(JSON.stringify(obs)).toBe(before)
})
