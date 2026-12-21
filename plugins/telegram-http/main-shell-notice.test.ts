import { afterEach, expect, test } from 'bun:test'
import { fixtureProcesses } from './test-fixtures/fixture-process.ts'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchedAt } from './channel-bot-control.ts'
import { ChildrenReader, type MainOwner } from './children-view.ts'
import { MainShellNotice } from './main-shell-notice.ts'
import { osProcStart } from './onsen-status.ts'
import { startBotApiMock } from './test-fixtures/tg-bot-api-mock.ts'
import { tgDaemonFixture, until } from './test-fixtures/tg-daemon.ts'
import { hhmmTaipei } from './usage-wall.ts'

const fixtures = fixtureProcesses(afterEach)

const startTgDaemon = tgDaemonFixture(afterEach)

const titles = ['監看報價更新', '核對成交回報', '追蹤部位變動']
const command = 'private-runner --private-line'
const jsonl = (...rows: unknown[]) => rows.map(r => JSON.stringify(r) + '\n').join('')
function launch(id: string, title: string, at: string, turnBound = false) {
  const receipt = 'Command running in background with ID: ' + id + '. Output is being written to: /tmp/' + id + '.output. '
    + (turnBound ? 'If it exits while you are still working you will be notified, but it is terminated when you give your final response.'
      : 'You will be notified when it completes, even after your final response.')
  return jsonl({ type: 'assistant', timestamp: at, message: { content: [{ type: 'tool_use', name: 'Bash',
    id: 'tool-' + id, input: { description: title, command, run_in_background: true } }] } },
  { type: 'user', timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: 'tool-' + id, content: receipt }] } })
}
function transcript(start: number, padding: boolean, offset = -10_000) {
  const at = new Date(start + offset).toISOString()
  const pad = padding ? jsonl({ type: 'progress', timestamp: at, data: 'x'.repeat(4000) }).repeat(650) : ''
  return launch('done', '已自行完成', at) + jsonl({ type: 'user', timestamp: at, origin: { kind: 'task-notification' }, message: {
    content: '<task-notification><task-id>done</task-id><status>completed</status><summary>Background command completed (exit code 0)</summary></task-notification>' } })
    + launch('bounded', '只跑這一輪', at, true) + jsonl({ type: 'system', subtype: 'turn_duration', timestamp: at })
    + launch('one', titles[0]!, at) + pad + launch('two', titles[1]!, at) + launch('three', titles[2]!, at)
}

test('ps gives the same restart boundary to bun test and a daemon in another time zone', async () => {
  const root = mkdtempSync(join(tmpdir(), 'restart-ps-')), state = join(root, 'state.json')
  const before = Date.now()
  const main = fixtures.idle(60)
  try {
    // Exercise the Mac path even on Linux. bun test defaults to UTC, but
    // without TZ the system ps can still print the machine's local time.
    const since = launchedAt(main.pid, 'darwin')!
    const daemon = Bun.spawnSync([process.execPath, '--no-env-file', '-e', `
      import { launchedAt } from './channel-bot-control.ts'
      console.log(launchedAt(Number(process.argv[1]), 'darwin'))
    `, String(main.pid)], { cwd: import.meta.dir, env: { ...process.env, TZ: 'America/New_York' } })
    expect(daemon.success).toBe(true)
    const at = Number(daemon.stdout.toString())
    expect(since).toBe(at)
    expect(at).toBeGreaterThanOrEqual(before - 2000)
    expect(at).toBeLessThanOrEqual(Date.now())
    const owner = { pid: main.pid, dir: root, session_id: 's', alive: true, processKey: main.pid + '/' + at, processSince: at }
    writeFileSync(join(root, 's.jsonl'), transcript(since, false))
    const reader = () => new ChildrenReader({ main: () => owner, lanes: () => [], routingFile: '' }, new MainShellNotice(state))
    expect(reader().restartNote(main.pid, 's')).toContain('「' + titles.join('」「') + '」')
    expect(reader().restartNote(main.pid, 's')).toBe('')
  } finally { main.kill(); await main.exited; rmSync(root, { recursive: true, force: true }) }
})

const deliveries = [[true, 'startup', 'PostToolUse'], [false, 'startup', 'SessionStart'], [false, 'startup', 'UserPromptSubmit'],
  [true, 'resume', 'UserPromptSubmit'], [false, 'resume', 'PostToolUse']] as const
for (const [lanes, source, delivery] of deliveries) {
  test('three owner-ended descriptions once across registration and daemon restart, lanes ' + (lanes ? 'on' : 'off') + ', ' + source + ' to ' + delivery, async () => {
    const root = mkdtempSync(join(tmpdir(), 'restart-note-')), api = startBotApiMock(), sid = randomUUID()
    const main = fixtures.idle(60)
    const since = launchedAt(main.pid)!
    const env = { GENESIS_LANES: lanes ? '1' : '0', ONSEN_RECORD: '0', ONSEN_BASE: 'http://127.0.0.1:1', ONSEN_CREDENTIAL_FILE: join(root, 'unused') }
    let d: Awaited<ReturnType<typeof startTgDaemon>> | undefined
    try {
      d = await startTgDaemon(api, root, 111, env)
      const project = join(d.home, '.claude', 'projects', d.ws.replace(/[^a-zA-Z0-9]/g, '-'))
      const reg = join(d.home, '.claude', 'sessions'), path = join(project, sid + '.jsonl')
      mkdirSync(project, { recursive: true }); mkdirSync(reg, { recursive: true })
      writeFileSync(path, transcript(since, source === 'startup' && delivery !== 'SessionStart'))
      writeFileSync(join(reg, main.pid + '.json'), JSON.stringify({ pid: main.pid, sessionId: sid, cwd: d.ws,
        kind: 'interactive', entrypoint: 'cli', status: 'idle', startedAt: since, procStart: osProcStart(main.pid) }))
      if (lanes) writeFileSync(join(d.ws, '.lanes', 'main-expected'), sid)
      async function hook(event: string, extra: Record<string, string> = {}, pid = main.pid) {
        const input = { hook_event_name: event, session_id: sid, source, transcript_path: path,
          prompt_id: 'p', tool_name: 'Read', ...extra }
        const args = lanes ? ['python3', join(import.meta.dir, 'lanes-hooks/main-hook.py')]
          : ['sh', '-c', JSON.parse(readFileSync(join(import.meta.dir, 'hooks/hooks.json'), 'utf8')).hooks[event][0].hooks[0].command]
        const proc = Bun.spawn(args, { stdin: new Blob([JSON.stringify(input)]), stdout: 'pipe', stderr: 'ignore',
          env: { PATH: process.env.PATH, HOME: d!.home, MCP_TOKEN_DIR: join(root, 'tok'), TELEGRAM_HTTP_PORT: String(d!.port),
            CLAUDE_PID: String(pid), CLAUDE_PLUGIN_ROOT: import.meta.dir } })
        const out = await new Response(proc.stdout).text()
        expect(await proc.exited).toBe(0)
        return String(out ? JSON.parse(out).hookSpecificOutput?.additionalContext ?? '' : '')
      }
      const note = `你這個行程是 ${hhmmTaipei(since)} 啟動的。上一個行程開的背景指令有 3 個跟著結束了：「監看報價更新」「核對成交回報」「追蹤部位變動」。還要用的請重新開。現在還在跑的：agent-watch --mine。`
      expect(await hook('SessionStart', { agent_id: 'sub' })).not.toContain('上一個行程')
      expect(await hook('PostToolUse', { session_id: randomUUID() }, process.pid)).not.toContain('上一個行程')
      let context = await hook('SessionStart')
      if (delivery !== 'SessionStart') {
        expect(context).not.toContain('上一個行程')
        const data = async () => (await (await fetch('http://127.0.0.1:' + d!.port + '/healthz')).json() as any).children
        expect(await until(async () => (await data())?.shells_scanning === false, 12_000)).toBe(true)
        const children = (await data()).children
        expect(children.filter((c: any) => c.ended_by === 'owner').map((c: any) => c.title).sort()).toEqual([...titles].sort())
        expect(await hook('PostToolUse', { agent_id: 'sub' })).not.toContain('上一個行程')
        context = await hook(delivery)
      }
      const actual = context.split('\n').find(l => l.startsWith('你這個行程是'))
      expect(actual).toBe(note)
      if (process.env.WATCH_SHOW_EXAMPLES === '1') console.log(actual)
      expect(await hook('UserPromptSubmit')).not.toContain('上一個行程')
      expect(await hook('SessionStart')).not.toContain('上一個行程')
      await d.kill()
      d = await startTgDaemon(api, root, 111, env)
      expect(JSON.parse(readFileSync(join(d.stateDir, 'main-shell-restart.json'), 'utf8')).announced).toBe(main.pid + '/' + since)
      expect(await hook('SessionStart')).not.toContain('上一個行程')
      expect(await hook('PostToolUse')).not.toContain('上一個行程')
    } finally { await d?.stop(); main.kill(); await main.exited; api.stop(); rmSync(root, { recursive: true, force: true }) }
  }, 30_000)
}

test('the notice uses all shell rows, at most eight titles, only from the immediately previous owner and only inside 15 minutes', () => {
  const root = mkdtempSync(join(tmpdir(), 'restart-boundaries-')), state = join(root, 'state.json')
  const since = Date.parse('2026-12-11T12:00:00Z'), at = (delta: number) => new Date(since + delta).toISOString()
  let now = since - 60_000
  const owner = (pid: number, start: number): MainOwner => ({ pid, dir: root, session_id: 's', alive: true, processKey: pid + '/' + start, processSince: start })
  let main = owner(1, now)
  const reader = () => new ChildrenReader({ main: () => main, lanes: () => [], routingFile: '', now: () => now }, new MainShellNotice(state))
  const transcript = Array.from({ length: 70 }, (_, i) => launch(String(i), '標題' + i, at(-5000))).join('')
  writeFileSync(join(root, 's.jsonl'), launch('older', '更早的行程', at(-70_000)) + transcript)
  reader().read()
  now = since; main = owner(2, since)
  const r = reader()
  expect(r.restartNote(1, 's')).toBe(''); expect(r.restartNote(2, 'other')).toBe('')
  const note = r.restartNote(2, 's')
  expect(note).toContain('有 70 個'); expect(note).toContain('「標題7」（另有 62 個）')
  expect(note).not.toMatch(/更早|標題8|private-runner/)
  now += 15 * 60_000
  main = owner(3, since + 1)
  writeFileSync(join(root, 's.jsonl'), launch('next', '新的一支', at(0)))
  now++ // exactly 15 minutes after process 3 started
  expect(reader().restartNote(3, 's')).toBe('')
})

for (const lanes of ['1', '0']) test('same-pid clear reports only that session’s unfinished commands once, lanes ' + lanes, async () => {
  const root = mkdtempSync(join(tmpdir(), 'clear-note-')), api = startBotApiMock(), pid = process.pid
  const env = { GENESIS_LANES: lanes, ONSEN_RECORD: '0', ONSEN_BASE: 'http://127.0.0.1:1', ONSEN_CREDENTIAL_FILE: join(root, 'unused') }
  let d = await startTgDaemon(api, root, 111, env)
  try {
    const project = join(d.home, '.claude', 'projects', d.ws.replace(/[^a-zA-Z0-9]/g, '-'))
    const reg = join(d.home, '.claude', 'sessions')
    mkdirSync(project, { recursive: true }); mkdirSync(reg, { recursive: true })
    const first = randomUUID(), next = randomUUID(), last = randomUUID()
    const path = (sid: string) => join(project, sid + '.jsonl')
    writeFileSync(join(d.ws, '.lanes', 'main-expected'), first)
    async function register(sid: string, source: string) {
      writeFileSync(join(reg, pid + '.json'), JSON.stringify({ pid, sessionId: sid, cwd: d.ws,
        kind: 'interactive', entrypoint: 'cli', status: 'idle', startedAt: launchedAt(pid), procStart: osProcStart(pid) }))
      const res = await fetch('http://127.0.0.1:' + d.port + '/lanes/main-event', { method: 'POST', headers: {
        authorization: 'Bearer ' + readFileSync(join(root, 'tok', String(d.port)), 'utf8').trim(), 'content-type': 'application/json',
      }, body: JSON.stringify({ event: 'SessionStart', pid, session_id: sid, source, transcript_path: path(sid) }) })
      expect(res.status).toBe(200)
      return String((await res.json() as any).additionalContext ?? '')
    }
    await register(first, 'startup')
    writeFileSync(path(first), transcript(Date.now(), false, 0) + launch('wait', '等候核對', new Date().toISOString()).replace(command, 'agent-watch wait adam --until done'))
    expect(await register(first, 'clear')).not.toContain('跟著結束了')
    const note = await register(next, 'clear')
    expect(note).toContain('上一個對話開的背景指令有 4 個跟著結束了：「監看報價更新」「核對成交回報」「追蹤部位變動」「等候核對」')
    expect(note).not.toMatch(/已自行完成|只跑這一輪|private-runner/)
    expect(await register(next, 'clear')).not.toContain('跟著結束了')
    await d.kill()
    d = await startTgDaemon(api, root, 111, env)
    expect(await register(next, 'clear')).not.toContain('跟著結束了')
    writeFileSync(path(next), Array.from({ length: 10 }, (_, i) => launch('new' + i, '第二批' + i, new Date().toISOString())).join(''))
    const again = await register(last, 'clear')
    expect(again).toContain('有 10 個跟著結束了')
    expect(again).toContain('「第二批7」（另有 2 個）')
    expect(again).not.toMatch(/等候核對|第二批8/)
  } finally { await d.stop(); api.stop(); rmSync(root, { recursive: true, force: true }) }
}, 20_000)
