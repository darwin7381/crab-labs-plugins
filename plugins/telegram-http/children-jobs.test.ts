import { afterEach, beforeEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { readCodexJobs } from './children-jobs.ts'

const started = '2026-12-11T17:00:00.000Z', updated = '2026-12-11T17:09:00.000Z', logAt = '2026-12-11T17:10:00.000Z'
const cutoff = Date.parse('2026-12-11T16:40:00Z')
let root: string, workspace: string, dir: string
function stateDir(workspace: string) {
  return join(root, basename(workspace) + '-' + createHash('sha256').update(workspace).digest('hex').slice(0, 16))
}
function job(id: string, changes: Record<string, unknown> = {}) {
  // codex-companion's real job (a Mac mini's state, 2026-12-12): `summary` starts as the request's first line and is rewritten with the outcome
  return { id, kindLabel: 'rescue', title: 'Codex Task', summary: '檢查 password=abc123secret 的測試',
    request: { cwd: workspace, model: null, effort: 'high', prompt: '檢查 password=abc123secret 的測試\n第二行是私下的細節', write: true, resumeLast: false, jobId: id },
    workspaceRoot: workspace, startedAt: started, updatedAt: updated, sessionId: 'lane-session',
    status: 'running', phase: 'verifying', pid: process.pid, logFile: join(dir, 'jobs', id + '.log'), ...changes }
}
const save = (jobs: unknown[]) => writeFileSync(join(dir, 'state.json'), JSON.stringify({ version: 1, config: {}, jobs }))
const read = () => readCodexJobs(root, workspace, new Map([['lane-session', 'review']]), cutoff)
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'children-jobs-')); workspace = join(root, 'team', 'member'); dir = stateDir(workspace)
  mkdirSync(join(dir, 'jobs'), { recursive: true })
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

test('a live PID, the lane session and log mtime describe a running job; only the masked request is shown', () => {
  const log = join(dir, 'jobs', 'review.log')
  writeFileSync(log, 'private log content')
  utimesSync(log, new Date(logAt), new Date(logAt))
  save([job('review')])
  const rows = read()
  expect(rows).toEqual([{ id: 'review', kind: 'job', agent_type: 'codex', parent: 'review', depth: 1,
    title: 'Codex rescue：檢查 password=(hidden) 的測試', title_source: 'description', tokens: null, model: null,
    started_at: started, last_activity_at: logAt, ended_at: null, state: 'running', last_text: null,
    doing: { kind: 'tool', tool: 'codex', what: 'verifying', since: updated } }])
  expect(JSON.stringify(rows)).not.toMatch(/private log content|第二行/)
})

test('dead PID, completion, failure and cancellation distinguish activity from the last update', () => {
  const old = '2026-12-01T12:00:00.000Z'
  save([job('dead', { pid: 2147483647 }), job('done', { status: 'completed', sessionId: 'unknown' }),
    job('empty', { status: 'completed' }), job('told', { status: 'completed', summary: '已建立 report.py，測試 12 過' }), job('failed', { status: 'failed', result: 'private failure output' }),
    job('cancelled', { status: 'cancelled' }), job('old-done', { status: 'completed', updatedAt: old }),
    job('old-live', { updatedAt: old }), job('old-dead', { updatedAt: old, pid: 0 })])
  // the real detail file: result {rawOutput, reasoningSummary, status, threadId, touchedFiles}
  writeFileSync(join(dir, 'jobs', 'done.json'), JSON.stringify({ result: { rawOutput: '\n完成 token=abc123secret ' + '🌿'.repeat(310) + '\n第二行輸出', reasoningSummary: [], status: 0, touchedFiles: [] } }))
  const rows = read()
  expect(rows.map(c => [c.id, c.state])).toEqual([['dead', 'ended'], ['done', 'finished'], ['empty', 'finished'], ['told', 'finished'],
    ['failed', 'ended'], ['cancelled', 'ended'], ['old-live', 'running']])
  expect(rows[0]).toMatchObject({ ended_at: updated, doing: null, last_activity_at: updated, last_text: null })
  expect(rows[1]?.parent).toBe('main')
  expect(rows[1]?.last_text).toStartWith('完成 token=(hidden) ')
  expect(Array.from(rows[1]!.last_text!)).toHaveLength(300)
  expect(rows[2]?.last_text).toBeNull()
  // the plugin rewrote the summary with the outcome: that is the result, and the title is still what was asked
  expect(rows[3]).toMatchObject({ title: 'Codex rescue：檢查 password=(hidden) 的測試', last_text: '已建立 report.py，測試 12 過' })
  expect(JSON.stringify(rows)).not.toMatch(/abc123secret|private failure|第二行/)
})

test('a similarly named workspace, mixed state and links cannot supply another workspace’s rows or output', () => {
  const other = join(root, 'other', 'member'), otherDir = stateDir(other)
  mkdirSync(join(otherDir, 'jobs'), { recursive: true })
  writeFileSync(join(otherDir, 'state.json'), JSON.stringify({ jobs: [job('foreign', { workspaceRoot: other })] }))
  const outside = join(otherDir, 'jobs', 'foreign.json')
  writeFileSync(outside, JSON.stringify({ resultSummary: 'foreign text' }))
  symlinkSync(outside, join(dir, 'jobs', 'own.json'))
  symlinkSync(outside, join(dir, 'jobs', 'own.log'))
  save([null, job('foreign', { workspaceRoot: other }), job('../escape'), job('own', { status: 'completed', logFile: outside })])
  expect(read()).toMatchObject([{ id: 'own', last_activity_at: updated, last_text: null }])
  rmSync(join(dir, 'jobs', 'own.json'))
  writeFileSync(join(dir, 'jobs', 'own.json'), JSON.stringify({ workspaceRoot: other, resultSummary: 'foreign text' }))
  expect(read()[0]?.last_text).toBeNull()
})

test('the workspace digest locates a sanitized directory name without consuming a namesake’s state', () => {
  save([job('own')])
  renameSync(dir, join(root, 'sanitized-' + dir.slice(-16)))
  expect(read().map(c => c.id)).toEqual(['own'])
})

test('missing, half-written and oversized state are skipped; request cuts count Unicode after redaction', () => {
  expect(read()).toEqual([])
  writeFileSync(join(dir, 'state.json'), '{')
  expect(read()).toEqual([])
  save([job('too-big', { summary: 'x'.repeat(3 * 1024 * 1024) })])
  expect(read()).toEqual([])
  save([job('fits', { summary: '🌿'.repeat(65), request: { prompt: '🌿'.repeat(65) } })])
  expect(read()[0]?.title).toBe('Codex rescue：' + '🌿'.repeat(60))
  save([job('no-request', { summary: '🌿'.repeat(65), request: undefined })])   // an older plugin's job without a request: the summary is the title
  expect(read()[0]?.title).toBe('Codex rescue：' + '🌿'.repeat(60))
})
