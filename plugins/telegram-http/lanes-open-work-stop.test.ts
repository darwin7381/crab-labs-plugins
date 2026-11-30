import { afterEach, beforeEach, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { dm, startBotApiMock, type BotApiMock } from './test-fixtures/tg-bot-api-mock.ts'
import { startTgDaemon, until, type TgDaemon } from './test-fixtures/tg-daemon.ts'

const reminder = '這一則要你做的事，收下時就開成 Task；收工時程式會照這份清單檢查。'
const agent = 'lab-relay', userId = 2043
const future = '2099-01-01T12:00:00+08:00', past = '2000-01-01T12:00:00+08:00'
const wait = { who: '交易所', since: past, action_to_unblock: '等開盤' }
let root: string, session: string, prompt: string, transcript: string
let api: BotApiMock, daemon: TgDaemon

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'open-work-stop-'))
  session = randomUUID()
  prompt = randomUUID()
  api = startBotApiMock()
})
afterEach(async () => {
  await daemon?.stop()
  api.stop()
  rmSync(root, { recursive: true, force: true })
})

async function start(agents = 'kot, lab-relay', source = 'startup') {
  const config = join(root, 'machine-config')
  writeFileSync(config, `LANES_OPEN_WORK_STOP=${agents}\n`)
  daemon = await startTgDaemon(api, root, userId, {
    LANES_AGENT: agent, AGENT_INBOX_SELF: agent, CRAB_LABS_PLUGINS_ENV: config,
    ONSEN_RECORD: '0', ONSEN_BASE: 'http://127.0.0.1:1', ONSEN_CREDENTIAL_FILE: join(root, 'unused-identity'),
    CLAUDE_CODE_TASK_LIST_ID: 'daemon-only',
  })
  transcript = join(daemon.home, '.claude', 'projects', daemon.ws.replace(/[^a-zA-Z0-9]/g, '-'), session + '.jsonl')
  mkdirSync(dirname(transcript), { recursive: true })
  writeFileSync(transcript, '')
  writeFileSync(join(daemon.ws, '.lanes', 'main-expected'), session)
  await hook('SessionStart', { source })
  expect(mainState()).toMatchObject({ session_id: session, pid: process.pid })
}

async function hook(event: string, fields: object = {}, list?: string, pid = process.pid) {
  const p = Bun.spawn(['python3', join(import.meta.dir, 'lanes-hooks', 'main-hook.py')], {
    cwd: daemon.ws, env: {
      PATH: process.env.PATH ?? '', HOME: daemon.home, TELEGRAM_HTTP_PORT: String(daemon.port), MCP_TOKEN_DIR: join(root, 'tok'),
      CLAUDE_PID: String(pid), PYTHONDONTWRITEBYTECODE: '1', TYPESAFE_KEY_FILE: join(root, 'unused-key'), TYPESAFE_BASE_URL: 'http://127.0.0.1:1',
      ...(list === undefined ? {} : { CLAUDE_CODE_TASK_LIST_ID: list }),
    },
    stdin: new Blob([JSON.stringify({ hook_event_name: event, session_id: session, prompt_id: prompt, transcript_path: transcript, cwd: daemon.ws, ...fields })]),
    stdout: 'pipe', stderr: 'pipe',
  })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  expect(err).toBe('')
  expect(code).toBe(0)
  return out.trim() ? JSON.parse(out) : null
}

function task(id: string, status: string, metadata?: object, subject = '工作' + id, list = session) {
  const dir = join(daemon.home, '.claude', 'tasks', list)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, id + '.json'), JSON.stringify({ id, subject, status, metadata }))
}
function rows(file: string): any[] {
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(s => JSON.parse(s)) : []
}
const journal = () => rows(join(daemon.stateDir, 'lanes', 'state.jsonl'))
const mainState = () => journal().filter(r => r.rec === 'main').at(-1)
const audit = () => rows(join(daemon.stateDir, 'open-work-stops.jsonl'))
const warnings = () => daemon.log().split('\n').filter(l => l.includes('[warn]') && l.includes('open-work-stop'))
const retry = { stop_hook_active: true }
async function allowed(fields: object = {}, list?: string) {
  expect(await hook('Stop', fields, list)).toBeNull()
  expect(mainState()).toMatchObject({ state: 'idle', stopped_prompt: prompt })
}

test('three Tasks, one finished: Stop holds the main with the two remaining IDs and at most 60 characters per subject', async () => {
  await start()
  task('1', 'pending')
  task('2', 'pending', undefined, '🦀'.repeat(60) + '截掉')
  task('10', 'in_progress')
  await hook('UserPromptSubmit')
  task('1', 'completed')
  const held = await hook('Stop')
  expect(held.decision).toBe('block')
  expect(held.reason).toContain(`你手上還有 2 件現在就能做：#2 ${'🦀'.repeat(60)}、#10 工作10。`)
  expect(held.reason).not.toContain('#1 ')
  expect(held.reason).not.toContain('截掉')
  expect(held.reason).toContain('who／since／action_to_unblock')
  expect(mainState()).toMatchObject({ state: 'in_turn', stop_held: true })
})

test('a future check exempts only its blocked Task; all three waiting lets the main stop', async () => {
  await start()
  const waiting = { blocked_on: wait, next_check: future }
  task('1', 'in_progress', waiting)
  task('2', 'pending')
  task('3', 'in_progress')
  expect((await hook('Stop')).reason).toContain('2 件現在就能做：#2 工作2、#3 工作3。')
  task('2', 'pending', waiting)
  task('3', 'in_progress', waiting)
  await allowed(retry)
  expect(audit()).toEqual([])
})

test('an unchanged active retry passes and appends exactly one audit row; subjects and object key order do not change the snapshot', async () => {
  await start()
  const file = join(daemon.stateDir, 'open-work-stops.jsonl')
  writeFileSync(file, '{"previous":true}\n')
  task('2', 'pending', { blocked_on: wait, next_check: past })
  task('1', 'in_progress')
  expect((await hook('Stop')).decision).toBe('block')
  expect(audit()).toEqual([{ previous: true }])
  task('2', 'pending', { blocked_on: { since: past, action_to_unblock: '等開盤', who: '交易所' }, next_check: past }, '改標題')
  task('3', 'completed')
  await allowed(retry)
  const log = audit()
  expect(log).toEqual([{ previous: true }, { at: expect.any(String), agent, open: ['1', '2'], session }])
  expect(new Date(log[1].at).toISOString()).toBe(log[1].at)
  prompt = randomUUID()
  expect((await hook('Stop')).decision).toBe('block')
})

test('missing Tasks directory permits final Stop without a warning (no list yet is normal)', async () => {
  await start()
  await allowed()
  expect(warnings()).toHaveLength(0)
  expect(audit()).toEqual([])
})

test('a Stop without a prompt ID checks the registered session and audits its retry without ending an unidentified turn', async () => {
  await start()
  task('1', 'pending')
  await hook('UserPromptSubmit')
  const state = mainState()
  const noIds = { prompt_id: undefined, session_id: undefined }
  expect((await hook('Stop', noIds)).reason).toContain('#1 工作1')
  expect(await hook('Stop', { ...noIds, ...retry })).toBeNull()
  expect(audit()).toEqual([{ at: expect.any(String), agent, open: ['1'], session }])
  expect(mainState()).toEqual(state)
})

test('an implicit background Agent exempts this main until its completion notice reaches the transcript', async () => {
  await start()
  const list = 'desk.shared'
  task('1', 'pending', {}, '工作1', list)
  const use = { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Agent', id: 'launch', input: {} }] } }
  const result = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'launch', content: 'launched' }] },
    toolUseResult: { status: 'async_launched', isAsync: true, agentId: 'child' } }
  const notice = '<task-notification><task-id>child</task-id><status>completed</status></task-notification>'
  for (const r of [use, result, { type: 'queue-operation', operation: 'enqueue', content: notice }]) appendFileSync(transcript, JSON.stringify(r) + '\n')
  await allowed({}, list)
  expect(audit()).toEqual([])
  appendFileSync(transcript, JSON.stringify({ type: 'user', origin: { kind: 'task-notification' }, message: { content: notice } }) + '\n')
  prompt = randomUUID()
  expect((await hook('Stop', {}, list)).reason).toContain('#1 工作1')
})

test('a past ISO check reopens blocked work; a missing or unparseable check keeps it waiting', async () => {
  await start()
  task('1', 'pending', { blocked_on: wait, next_check: past })
  task('2', 'in_progress', { blocked_on: wait })
  task('3', 'pending', { blocked_on: wait, next_check: '下週' })
  task('4', 'pending', { next_check: future })
  task('5', 'deleted')
  expect((await hook('Stop')).reason).toContain('2 件現在就能做：#1 工作1、#4 工作4。')
})

test('an active retry blocks again when status, blocked_on, next_check or the set of open IDs changes', async () => {
  await start()
  task('1', 'pending')
  expect((await hook('Stop', retry)).decision).toBe('block')
  task('1', 'in_progress')
  expect((await hook('Stop', retry)).decision).toBe('block')
  task('1', 'in_progress', { next_check: past })
  expect((await hook('Stop', retry)).decision).toBe('block')
  task('1', 'in_progress', { next_check: past, blocked_on: wait })
  expect((await hook('Stop', retry)).decision).toBe('block')
  task('2', 'pending')
  expect((await hook('Stop', retry)).reason).toContain('2 件')
  expect(audit()).toEqual([])
  await allowed(retry)
  expect(audit()).toHaveLength(1)
})

test('one malformed file invalidates the whole list, logs once, and a repaired list is checked on the next Stop', async () => {
  await start()
  task('1', 'pending')
  const file = join(daemon.home, '.claude', 'tasks', session, '2.json')
  writeFileSync(file, '{')
  await allowed()
  expect(warnings()).toHaveLength(1)
  expect(warnings()[0]).toContain('invalid JSON')
  task('2', 'completed')
  expect((await hook('Stop')).reason).toContain('1 件現在就能做：#1 工作1。')
})

test('a TUI list overrides the session; an unset TUI list uses the hook session, independent of the daemon environment', async () => {
  await start('*')
  task('1', 'pending')
  task('2', 'in_progress', {}, '指定清單', 'desk.shared')
  task('3', 'pending', {}, 'daemon 清單', 'daemon-only')
  expect((await hook('Stop', {}, 'desk.shared')).reason).toContain('1 件現在就能做：#2 指定清單。')
  expect((await hook('Stop', retry)).reason).toContain('1 件現在就能做：#1 工作1。')
  await allowed({}, '../tasks/' + session)
  expect(warnings()).toHaveLength(1)
})

test('the reminder reaches every main prompt, alongside resumed rules; subagents and other processes receive neither gate', async () => {
  await start('lab-relay', 'resume')
  const first = (await hook('UserPromptSubmit')).hookSpecificOutput.additionalContext
  expect(first.split('\n')).toContain(reminder)
  expect(first.length).toBeGreaterThan(reminder.length)
  await allowed()
  prompt = randomUUID()
  expect((await hook('UserPromptSubmit')).hookSpecificOutput.additionalContext).toBe(reminder)
  task('1', 'pending')
  for (const event of ['UserPromptSubmit', 'Stop']) {
    expect(await hook(event, { agent_id: 'child' })).toBeNull()
    expect(await hook(event, {}, undefined, process.pid + 1)).toBeNull()
  }
  expect(mainState()).toMatchObject({ state: 'in_turn', prompt_id: prompt })
  expect((await hook('Stop')).decision).toBe('block')
})

test('an unlisted agent gets the original prompt and Stop even with open Tasks and a damaged list', async () => {
  await start('kot,lab-relay-2')
  task('1', 'pending')
  expect(await hook('UserPromptSubmit')).toBeNull()
  await allowed()
  writeFileSync(join(daemon.home, '.claude', 'tasks', session, '1.json'), '{')
  await allowed(retry)
  expect(warnings()).toEqual([])
  expect(audit()).toEqual([])
})

test('the real owed gate and open Tasks block in a single reason, with the owed item first', async () => {
  await start()
  task('1', 'pending')
  api.push(dm(userId, 81, '測試用交代事項'))
  const item = () => journal().find(r => r.rec === 'msg' && r.event === `tg-${userId}-81`)
  expect(await until(() => !!item())).toBe(true)
  await hook('UserPromptSubmit', { prompt: `<channel did="${item().id}">測試用交代事項</channel>` })
  const held = await hook('Stop')
  expect(held.decision).toBe('block')
  expect(held.reason).toMatch(/^這一輪還欠事沒交代[^\n]*測試用交代事項[^\n]*\n你手上還有 1 件現在就能做：#1 工作1。/)
  expect(audit()).toEqual([])
}, 15_000)
