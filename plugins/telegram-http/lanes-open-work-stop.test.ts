import { stateChanges } from './lanes-retention.ts'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { dm, startBotApiMock, type BotApiMock } from './test-fixtures/tg-bot-api-mock.ts'
import { startTgDaemon, until, type TgDaemon } from './test-fixtures/tg-daemon.ts'
import { startOnsenStandin, type OnsenStandin } from './test-fixtures/onsen-standin.ts'

const reminder = '這一則要你做的事，收下時就開成 Task；收工時程式會照這份清單檢查。'
const agent = 'lab-relay', userId = 2043
const future = '2099-01-01T12:00:00+08:00', past = '2000-01-01T12:00:00+08:00'
const wait = { who: '交易所', since: past, action_to_unblock: '等開盤' }
let root: string, session: string, prompt: string, transcript: string
let api: BotApiMock, daemon: TgDaemon
let onsen: OnsenStandin | undefined
let messages: string[]

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'open-work-stop-'))
  session = randomUUID()
  prompt = randomUUID()
  api = startBotApiMock()
  messages = []
})
afterEach(async () => {
  await daemon?.stop()
  api.stop()
  onsen?.stop()
  onsen = undefined
  rmSync(root, { recursive: true, force: true })
})

async function boot(agents: string, env: Record<string, string> = {}, preload?: string) {
  const config = join(root, 'machine-config')
  writeFileSync(config, `LANES_OPEN_WORK_STOP=${agents}\n`)
  daemon = await startTgDaemon(api, root, userId, {
    LANES_AGENT: agent, AGENT_INBOX_SELF: agent, CRAB_LABS_PLUGINS_ENV: config,
    ONSEN_RECORD: '0', ONSEN_BASE: 'http://127.0.0.1:1', ONSEN_CREDENTIAL_FILE: join(root, 'unused-identity'),
    CLAUDE_CODE_TASK_LIST_ID: 'daemon-only', ...env,
  }, undefined, preload)
  transcript = join(daemon.home, '.claude', 'projects', daemon.ws.replace(/[^a-zA-Z0-9]/g, '-'), session + '.jsonl')
  mkdirSync(dirname(transcript), { recursive: true })
  if (!existsSync(transcript)) writeFileSync(transcript, '')
  writeFileSync(join(daemon.ws, '.lanes', 'main-expected'), session)
}

async function start(agents = 'kot, lab-relay', source = 'startup') {
  await boot(agents)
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
const journal = () => [...stateChanges(join(daemon.stateDir, 'lanes', 'state.db'))]
const mainState = () => journal().filter(r => r.rec === 'main').at(-1)
const audit = () => rows(join(daemon.stateDir, 'open-work-stops.jsonl'))
const warnings = () => daemon.log().split('\n').filter(l => l.includes('[warn]') && l.includes('open-work-stop'))
const retry = { stop_hook_active: true }
async function allowed(fields: object = {}, list?: string) {
  expect(await hook('Stop', fields, list)).toBeNull()
  expect(mainState()).toMatchObject({ state: 'idle', stopped_prompt: prompt })
}

test('main hook versions are visible and only the last 50 warned sessions survive a resume', async () => {
  await start()
  const health = async () => (await (await fetch(`http://127.0.0.1:${daemon.port}/healthz`)).json() as any).main_hook
  const register = async (session_id: string, hook_version?: string) => {
    const token = readFileSync(join(root, 'tok', String(daemon.port)), 'utf8').trim()
    const result = await fetch(`http://127.0.0.1:${daemon.port}/lanes/main-event`, {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'SessionStart', pid: process.pid, source: 'resume', session_id, hook_version }),
    })
    expect(await result.json()).toMatchObject({ accepted: true })
  }
  const warnings = () => daemon.log().split('\n').filter(l => l.includes('main hook version'))
  expect(await health()).toMatchObject({ version: '1.59.72', daemon_version: '1.59.72', status: 'ok' })
  expect(warnings()).toHaveLength(0)
  await register(session, '1.59.60')
  expect(await health()).toMatchObject({ status: 'mismatch', version: '1.59.60' })
  await register(randomUUID())
  expect(await health()).toMatchObject({ status: 'unknown', version: null })
  await register(session)
  expect(warnings()).toHaveLength(2)
  for (let i = 0; i < 48; i++) await register(randomUUID())
  await register(session)
  expect(warnings()).toHaveLength(50)
  await register(randomUUID())
  await register(session)
  expect(warnings()).toHaveLength(52)
  await daemon.stop()
  expect(readFileSync(join(daemon.ws, '.lanes', 'state.json'), 'utf8')).not.toContain('hook_warnings')
  await boot('')
  await register(session, '1.59.60')
  expect(warnings()).toHaveLength(53)
  await hook('UserPromptSubmit')
  expect(await health()).toMatchObject({ status: 'ok' })
}, 30_000)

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
  expect(held.reason).toMatch(/^（收尾核對，不是新的指示[^）]*）這一輪還欠事沒交代[^\n]*測試用交代事項[^\n]*\n你手上還有 1 件現在就能做：#1 工作1。/)
  expect(audit()).toEqual([])
}, 15_000)

function registryStatus(status: 'idle' | 'waiting') {
  const dir = join(daemon.home, '.claude', 'sessions')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, process.pid + '.json'), JSON.stringify({ pid: process.pid, sessionId: session, cwd: daemon.ws,
    kind: 'interactive', status, statusUpdatedAt: Date.now(), ...(status === 'waiting' ? { waitingFor: 'permission prompt' } : {}) }))
}

async function startWake(agents = agent, list?: string, env: Record<string, string> = {}, register = true) {
  const identity = 'mesh_' + 'localtest'.repeat(5)
  onsen ??= startOnsenStandin({ [identity]: agent })
  const file = join(root, 'loopback-identity')
  writeFileSync(file, identity)
  await boot(agents, { ONSEN_RECORD: '1', ONSEN_BASE: `http://127.0.0.1:${onsen.port}/api/onsen`, ONSEN_CREDENTIAL_FILE: file,
    ONSEN_REGISTRY_CLI: '0', TEST_MAIN_PID: String(process.pid), ...env }, join(import.meta.dir, 'test-fixtures', 'main-peer.ts'))
  const client = await daemon.client()
  client.fallbackNotificationHandler = async n => {
    if (n.method === 'notifications/claude/channel') messages.push(String(n.params?.content))
  }
  registryStatus('idle')
  if (register) await hook('SessionStart', { source: 'startup' }, list)
  expect(mainState()?.session_id).toBe(session)
}

const taskWakes = () => onsen!.seen.filter(r => r.path === '/wake/batch').flatMap(r => r.body.items)
  .filter(r => r.rule === 'wake:hand/task-next-check')
const checkedItems = () => journal().filter(r => r.rec === 'msg' && Array.isArray(r.task_checks))
const tail = '看它在等的那件事好了沒：好了就接著做；還沒好，就把 next_check 改到下一次該看的時間。〕'

async function waitForSpoolAck() {
  expect(await until(async () => {
    const health = await (await fetch(`http://127.0.0.1:${daemon.port}/healthz`)).json()
    return health.onsen.pending_bytes === 0
  })).toBe(true)
}

test('idle ticks deliver each due (id, next_check) once, group simultaneous Tasks, and re-arm at the changed time across a daemon crash', async () => {
  const list = 'desk.shared'
  await startWake(agent, list)
  const blocked = { blocked_on: wait, next_check: past }
  task('1', 'pending', blocked, '🦀'.repeat(61), list)
  task('3', 'completed', blocked, '已完成', list)
  task('4', 'pending', { next_check: past }, '沒有在等', list)
  task('5', 'pending', { blocked_on: wait, next_check: 'yesterday' }, '時間壞掉', list)
  task('6', 'pending', { blocked_on: wait, next_check: future }, '還沒到', list)
  task('7', 'pending', blocked, '另一份清單')
  task('8', 'pending', blocked, 'daemon 的環境', 'daemon-only')
  const first = `〔你 Task #1「${'🦀'.repeat(60)}」的 next_check（04:00 UTC）到了。${tail}`
  expect(await until(() => messages.length > 0 && taskWakes().length > 0, 12_000)).toBe(true)
  expect(messages).toEqual([first])
  expect(taskWakes()).toMatchObject([{ decided_by: 'new', source_kind: 'handoff', urgency: 'ordered', target: 'main_now',
    member_state: 'idle', refs: { event_id: checkedItems()[0].event, did: checkedItems()[0].id } }])

  task('10', 'pending', blocked, '十', list)
  task('2', 'in_progress', blocked, '二', list)
  const group = `〔你 Task 的 next_check（UTC）到了。\n#2「二」（04:00）\n#10「十」（04:00）\n${tail}`
  // Cross both an ordinary idle scan and the M1 offer lease without acknowledging the first reminder.
  expect(await until(() => messages.length >= 2 && taskWakes().length >= 2, 55_000)).toBe(true)
  expect(messages).toEqual([first, group])

  const next = new Date(Date.now() + 36_000).toISOString()
  task('1', 'pending', { blocked_on: wait, next_check: next }, '重看', list)
  await Bun.sleep(31_000) // one scan while the new time is still in the future
  expect(messages).toEqual([first, group])
  expect(checkedItems()).toHaveLength(2)
  const changed = `〔你 Task #1「重看」的 next_check（${next.slice(11, 16)} UTC）到了。${tail}`
  expect(await until(() => messages.length >= 3 && taskWakes().length >= 3, 55_000)).toBe(true)
  expect(messages).toEqual([first, group, changed])
  const items = checkedItems()
  expect(items.map(r => r.task_checks)).toEqual([[['1', past]], [['2', past], ['10', past]], [['1', next]]])
  const lag = Date.parse(items[2].ts) - Date.parse(next)
  expect(lag).toBeGreaterThanOrEqual(0)
  expect(lag).toBeLessThanOrEqual(60_000)
  expect(taskWakes().map(r => r.refs.did)).toEqual(items.map(r => r.id))

  // The stand-in sees the POST before the daemon has saved its cursor. Crash after that acknowledgement.
  await waitForSpoolAck()
  // Replay with no new hook. A change back to an earlier value still counts as given.
  await daemon.kill()
  task('1', 'in_progress', blocked, '改回舊時間', list)
  task('9', 'pending', blocked, '重開後的新件', list)
  await startWake(agent, list, { LANES_WAKE_DECIDE: agent, ONSEN_WAKE_LOG: agent }, false)
  expect(await until(() => messages.length >= 4 && taskWakes().length >= 4, 12_000)).toBe(true)
  expect(messages).toEqual([first, group, changed, `〔你 Task #9「重開後的新件」的 next_check（04:00 UTC）到了。${tail}`])
  expect(checkedItems().map(r => r.task_checks)).toEqual([...items.map(r => r.task_checks), [['9', past]]])
  expect(taskWakes().map(r => r.refs.did)).toEqual(checkedItems().map(r => r.id))
}, 135_000)

test('a crash before the wake acknowledgement retries the same decision and delivers the Task once', async () => {
  await startWake()
  const reply = Promise.withResolvers<void>()
  onsen!.st.afterWake = async items => {
    if (items.some(item => item.rule === 'wake:hand/task-next-check')) await reply.promise
  }
  task('1', 'pending', { blocked_on: wait, next_check: past })
  try {
    expect(await until(() => messages.length === 1 && taskWakes().length === 1, 12_000)).toBe(true)
    await daemon.kill()
  } finally {
    delete onsen!.st.afterWake
    reply.resolve()
  }
  const [first] = taskWakes()
  await startWake(agent, undefined, {}, false)
  expect(await until(() => taskWakes().length >= 2)).toBe(true)
  await waitForSpoolAck()
  expect(taskWakes()).toEqual([first, first])
  expect(onsen!.wakes.filter(w => w.item.rule === first.rule).map(w => w.item)).toEqual([first])
  expect(checkedItems().map(r => r.id)).toEqual([first.refs.did])
  expect(messages).toEqual([`〔你 Task #1「工作1」的 next_check（04:00 UTC）到了。${tail}`])
}, 30_000)

test('a queued reminder survives a lost stream and restart without being pulled into a busy turn or deciding twice', async () => {
  // statusOf sees a connected MCP client. The tg stream for the main PID cannot accept this write.
  await startWake(agent, undefined, { TEST_MAIN_PID: '0', ONSEN_PEER_LOOKUP: '0' })
  expect(mainState().state).toBe('starting')
  await allowed()
  task('3', 'pending', { blocked_on: wait, next_check: past })
  expect(await until(() => taskWakes().length === 1 && journal().some(r => r.last_no_wake === 'unreachable'), 12_000)).toBe(true)
  expect(messages).toBeEmpty()
  const [item] = checkedItems()
  prompt = randomUUID()
  await hook('UserPromptSubmit')
  expect((await hook('Stop')).reason).toStartWith('你手上還有 1 件現在就能做')
  await waitForSpoolAck()
  await daemon.kill()
  await startWake()
  expect(await until(() => messages.length > 0, 12_000)).toBe(true)
  expect(messages).toEqual([`〔你 Task #3「工作3」的 next_check（04:00 UTC）到了。${tail}`])
  expect(journal().filter(r => r.id === item.id && r.state === 'done')).toHaveLength(1)
  expect(checkedItems()).toHaveLength(1)
  expect(taskWakes().map(r => r.refs.did)).toEqual([item.id])
}, 30_000)

test('an open turn, a background Agent and a menu each hold the reminder until the main is idle', async () => {
  await startWake()
  await hook('UserPromptSubmit')
  task('1', 'in_progress', { blocked_on: wait, next_check: past })
  await Bun.sleep(5500)
  expect(checkedItems()).toBeEmpty()
  const notice = '<task-notification><task-id>child</task-id><status>completed</status></task-notification>'
  for (const row of [
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Agent', id: 'launch', input: {} }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'launch', content: 'launched' }] },
      toolUseResult: { status: 'async_launched', isAsync: true, agentId: 'child' } },
  ]) appendFileSync(transcript, JSON.stringify(row) + '\n')
  await allowed()
  await Bun.sleep(5500)
  expect(checkedItems()).toBeEmpty()
  registryStatus('waiting')
  appendFileSync(transcript, JSON.stringify({ type: 'user', origin: { kind: 'task-notification' }, message: { content: notice } }) + '\n')
  await Bun.sleep(5500)
  expect(messages).toBeEmpty()
  expect(checkedItems()).toBeEmpty()
  expect(taskWakes()).toBeEmpty()
  registryStatus('idle')
  expect(await until(() => messages.length > 0 && taskWakes().length > 0, 12_000)).toBe(true)
  expect(messages).toEqual([`〔你 Task #1「工作1」的 next_check（04:00 UTC）到了。${tail}`])
}, 40_000)

test('a rate-limited main holds the due Task and a corrupt sibling invalidates the whole list after recovery', async () => {
  await startWake()
  await hook('UserPromptSubmit')
  await hook('StopFailure', { error: 'rate_limit' })
  expect(mainState()?.state).toBe('walled')
  task('1', 'pending', { blocked_on: wait, next_check: past })
  await Bun.sleep(5500)
  expect(messages).toBeEmpty()
  expect(checkedItems()).toBeEmpty()
  const bad = join(daemon.home, '.claude', 'tasks', session, 'bad.json')
  writeFileSync(bad, '{')
  prompt = randomUUID()
  await hook('UserPromptSubmit')
  await allowed()
  await Bun.sleep(5500)
  expect(checkedItems()).toBeEmpty()
  expect(taskWakes()).toBeEmpty()
  rmSync(bad)
  expect(await until(() => checkedItems().length > 0 && taskWakes().length > 0, 55_000)).toBe(true)
  expect(messages.filter(s => s.includes('next_check'))).toEqual([`〔你 Task #1「工作1」的 next_check（04:00 UTC）到了。${tail}`])
}, 75_000)

test('an unlisted idle main does not read the due Tasks or create any wake', async () => {
  await startWake('lab-relay-2')
  task('1', 'pending', { blocked_on: wait, next_check: past })
  writeFileSync(join(daemon.home, '.claude', 'tasks', session, 'bad.json'), '{')
  await Bun.sleep(5500)
  expect(warnings()).toBeEmpty()
  expect(messages).toBeEmpty()
  expect(checkedItems()).toBeEmpty()
  expect(taskWakes()).toBeEmpty()
}, 15_000)

test('the daemon offers both batched mail replies directly to the main without opening a Joey notice', async () => {
  const offers: Array<{ pid: number; notif: { params: { content: string; meta: { did: string } } } }> = []
  const inbox = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    if (new URL(req.url).pathname === '/lanes/offer') { offers.push(await req.json()); return Response.json({ offered: true }) }
    return Response.json({ ok: true })
  } })
  try {
    await startWake('', undefined, { LANES_WAKE_DECIDE: agent, LANES_INBOX_PORT: String(inbox.port),
      LANES_DEFER_MAX_WAIT_S: '1', LANES_MAIN_STUCK_MS: '500' })
    const post = async (path: string, body: object) => {
      const token = readFileSync(join(root, 'tok', String(daemon.port)), 'utf8').trim()
      const r = await fetch(`http://127.0.0.1:${daemon.port}/lanes/${path}`, { method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
      expect(r.status).toBe(200)
      return r.json()
    }
    await post('outbound', { msgId: '200500', line: 'mail', owner: 'main' })
    for (const [id, text] of [['200501', '第一封回信'], ['200502', '第二封回信']]) {
      const r = await post('route', { id: 'mesh-' + id, source: 'mesh', from: 'eve', text, line: 'mail', item_kind: 'peer_mail',
        verified: true, refs: { conversation: '200500' }, btcc_msg_id: id, meta: { user: 'eve' },
        notif: { method: 'notifications/claude/channel', params: { content: text, meta: { user: 'eve' } } } })
      expect(r).toMatchObject({ target: 'main', batch: true })
    }
    expect(offers).toBeEmpty()
    expect(await until(() => offers.length > 0, 12_000)).toBe(true)
    expect(offers).toHaveLength(1)
    const { pid, notif } = offers[0]
    expect(pid).toBe(process.pid)
    for (const text of ['第一封回信', '第二封回信']) expect(notif.params.content).toContain(text)
    await hook('UserPromptSubmit', { prompt: `<channel did="${notif.params.meta.did}">${notif.params.content}</channel>` })
    const bound = journal().filter(r => r.rec === 'msg' && r.state === 'bound' && r.prompt_id === prompt).map(r => r.id)
    const batched = journal().filter(r => r.rec === 'msg' && r.reason === 'batched').map(r => r.id)
    expect(batched).toHaveLength(2)
    for (const id of batched) expect(bound).toContain(id)
    expect(journal().filter(r => r.undelivered_notice)).toBeEmpty()
    expect(onsen!.connector.filter(r => r.kind === 'message')).toBeEmpty()
    expect(api.calls.filter(c => c.method === 'sendMessage')).toBeEmpty()
  } finally { inbox.stop(true) }
}, 20_000)
