import { mainToolUse } from './test-fixtures/main-tool.ts'
import { stateChanges } from './lanes-retention.ts'
import { connectorId } from './onsen-take.ts'
import { ItemWrites } from './onsen-item-writes.ts'
import { OnsenClient } from './onsen-client.ts'
import { PeerResultHandoff } from './peer-results.ts'
import { afterEach, expect, test } from 'bun:test'
import { randomUUID } from 'crypto'
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createEvents } from './lanes-events.ts'
import { Journal } from './lanes-state.ts'
import { itemRef, mayTakeItem, roamerSessionId } from './onsen-items.ts'
import { osProcStart } from './onsen-status.ts'
import { startOnsenStandin } from './test-fixtures/onsen-standin.ts'
import { fakeItems } from './test-fixtures/onsen-items.ts'
import { PeerDeliveries } from './onsen-peer-deliveries.ts'
import { dm, startBotApiMock } from './test-fixtures/tg-bot-api-mock.ts'
import { modelCommandEnv } from './test-fixtures/model-command-env.ts'
import { freePort, until } from './test-fixtures/tg-daemon.ts'

const clean: Array<() => Promise<void> | void> = []
afterEach(async () => {
  const errors = []
  while (clean.length) {
    try { await clean.pop()!() } catch (e) { errors.push(e) }
  }
  if (errors.length) throw new AggregateError(errors, 'daemon fixture cleanup failed')
})
async function stopDaemonGroup(child: Bun.Subprocess) {
  // Each daemon is its own POSIX process group, including its lane processes and their hooks.
  const signal = (sig: NodeJS.Signals | 0) => {
    try { process.kill(-child.pid, sig); return true } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code === 'ESRCH') return false
      if (sig === 0 && code === 'EPERM') return true // the group still exists; poll until it disappears
      throw e
    }
  }
  const exited = child.exited
  signal('SIGTERM')
  const empty = () => !signal(0)
  if (!await until(empty, 1000)) {
    signal('SIGKILL')
    if (!await until(empty, 3000)) throw new Error('fixture process group still alive: ' + child.pid)
  }
  await exited
}
async function waitFor(ok: () => boolean | Promise<boolean>, ms = 5000) {
  const end = Date.now() + ms
  while (!await ok() && Date.now() < end) await Bun.sleep(15)
  expect(await ok()).toBe(true)
}
async function daemon(env: Record<string, string> = {}, initialMode = 200, setup?: (root: string, f: ReturnType<typeof fakeItems>) => Record<string, string> | Promise<Record<string, string>>, actionPort?: number, clock?: () => number) {
  const f = fakeItems(env.LANES_AGENT || 'adam', actionPort, env.ROAMER_MODE === '1' ? Date.now : clock), root = mkdtempSync(join(tmpdir(), 'take-daemon-')), state = join(root, 'tg'), lanes = join(root, '.lanes')
  clean.push(async () => { try { await f.stop() } finally { rmSync(root, { recursive: true, force: true }) } })
  f.mode(initialMode)
  for (const dir of [state, lanes, join(root, 'home')]) mkdirSync(dir)
  writeFileSync(join(root, 'empty-config'), '')
  writeFileSync(join(state, 'access.json'), JSON.stringify({ dmPolicy: 'allowlist', allowFrom: ['1'], groups: {}, pending: {}, ackReaction: '' }))
  copyFileSync(join(import.meta.dir, 'lanes-router.fleet.json'), join(lanes, 'router.json'))
  const port = await freePort()
  const settings = await setup?.(root, f)
  const childEnv: Record<string, string | undefined> = {
    LANES_TEST_PERSIST_WAL: process.env.LANES_TEST_PERSIST_WAL,
    PATH: process.env.PATH, GIT_ALLOW_PROTOCOL: 'file', TMPDIR: root, HOME: join(root, 'home'), TELEGRAM_HTTP_PORT: String(port), TELEGRAM_STATE_DIR: state,
    AGENT_WORKSPACE_DIR: root, GENESIS_LANES: '1', LANES_AGENT: 'adam', ONSEN_HOST: 'Mac-Mini', ONSEN_TAKE: '*',
    ONSEN_OBSERVATION: 'adam', ONSEN_BASE: f.base, ONSEN_REGISTRY_CLI: '0', JEV_SCREEN: '', CRAB_LABS_PLUGINS_ENV: join(root, 'empty-config'),
    USAGE_WALL_READ: '0', HUB_SYNC: '0', TYPESAFE_KEY_FILE: join(root, 'no-key'), LANES_CLAUDE_BIN: join(import.meta.dir, 'test-fixtures/no-claude.sh'),
    ...env, ...settings,
  }
  if (!childEnv.ONSEN_TAKE) delete childEnv.ONSEN_TAKE
  const journal = () => [...stateChanges(join(state, 'lanes/state.db'))]
  const spawn = () => {
    const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', '--preload', join(import.meta.dir, 'test-fixtures', 'item-daemon.ts'), join(import.meta.dir, 'server.ts')], {
      cwd: import.meta.dir, stdout: 'ignore', stderr: 'pipe', env: childEnv, detached: true,
    })
    clean.push(async () => {
      const draining = child.exitCode === null && existsSync(join(root, 'fixture-lane'))
      try {
        if (draining) {
          writeFileSync(join(root, 'release-lane'), '')
          await until(() => {
            const runs = new Map(journal().filter(r => r.rec === 'run').map(r => [r.id, r.state]))
            return ![...runs.values()].some(s => s === 'running' || s === 'leased')
          }, 1000)
        }
      } finally { await stopDaemonGroup(child) }
      if (draining) journal() // A malformed row in the final snapshot must still fail the test.
    })
    return child
  }
  let proc = spawn()
  const base = 'http://127.0.0.1:' + port
  const log = () => existsSync(join(state, 'server.log')) ? readFileSync(join(state, 'server.log'), 'utf8') : ''
  const ready = () => waitFor(async () => {
    if (proc.exitCode !== null) throw new Error('fixture daemon exited ' + proc.exitCode + ': ' + (await new Response(proc.stderr).text()).slice(-1500))
    const health = await fetch(base + '/healthz').then(r => r.ok ? r.json() : null).catch(() => null)
    return health?.pid === proc.pid
  })
  await ready()
  const restart = async (whileStopped?: (env: typeof childEnv) => void | Promise<void>) => {
    proc.kill('SIGKILL'); await proc.exited; await whileStopped?.(childEnv); proc = spawn(); await ready()
  }
  return { f, root, lanes, state, proc, base, journal, log, restart }
}

async function connectedMain(setup?: (root: string) => Record<string, string>, actionPort?: number, clock?: () => number) {
  const sid = randomUUID(), pid = process.pid, turn = 'person-prompt'
  let registryFile = '', transcript = '', entry: Record<string, unknown> = {}
  const d = await daemon({ MCP_READY_DELAY_MS: '50' }, 200, root => {
    const sessions = join(root, 'home/.claude/sessions')
    const projects = join(root, 'home/.claude/projects', root.replace(/[^a-zA-Z0-9]/g, '-'))
    mkdirSync(sessions, { recursive: true }); mkdirSync(projects, { recursive: true })
    writeFileSync(join(root, '.lanes/main-expected'), sid)
    transcript = join(projects, sid + '.jsonl')
    writeFileSync(transcript, '')
    registryFile = join(sessions, pid + '.json')
    entry = { pid, sessionId: sid, cwd: root, kind: 'interactive', entrypoint: 'cli', status: 'idle', statusUpdatedAt: Date.now() }
    writeFileSync(registryFile, JSON.stringify(entry))
    return setup?.(root) ?? {}
  }, actionPort, clock)
  const headers = { Authorization: 'Bearer test-loopback', 'Content-Type': 'application/json' }
  const hook = async (event: string, more = {}) => {
    const resp = await fetch(d.base + '/lanes/main-event', { method: 'POST', headers,
      body: JSON.stringify({ event, pid, session_id: sid, prompt_id: turn, transcript_path: transcript,
        ...(event === 'PostToolUse' && mainToolUse(transcript)), ...more }) })
    expect(resp.status).toBe(200)
    return resp.json()
  }
  expect((await hook('SessionStart', { source: 'startup' })).accepted).toBe(true)
  const offers: any[] = []
  const client = new Client({ name: 'main-test', version: '1' }, { capabilities: {} })
  client.fallbackNotificationHandler = async n => { if (n.method === 'notifications/claude/channel') offers.push(n.params) }
  await client.connect(new StreamableHTTPClientTransport(new URL(d.base + '/mcp'), { requestInit: { headers } }))
  clean.push(() => client.close())
  return { d, sid, turn, transcript, registryFile, entry, client, offers, hook }
}

async function activePerson(id: string, bind = true) {
  const connected = await connectedMain()
  const { d, offers, hook, registryFile, entry } = connected
  const row = d.f.add(id)
  expect(await until(() => offers.some(n => n.content.includes(row.id)), 6000), d.log().slice(-2500)).toBe(true)
  expect(row.state).toBe('claimed')
  const offer = offers.find(n => n.content.includes(row.id))
  if (bind) {
    await hook('UserPromptSubmit', { dids: [offer.meta.did] })
    await waitFor(() => row.claim?.session_id === 'main')
    expect(row.session_id).toBe('main')
  }
  const stop = async () => {
    await hook('Stop', { phase: 'final' })
    await Bun.sleep(3100)
    writeFileSync(registryFile, JSON.stringify({ ...entry, statusUpdatedAt: Date.now() }))
  }
  return { ...connected, row, stop }
}

test('watch_keep on a take member binds one local result to the main without sending the output to Onsen', async () => {
  const { d, client, offers, hook } = await connectedMain()
  await waitFor(async () => (await client.listTools()).tools.some(t => t.name === 'watch_keep'))
  const result = await client.callTool({ name: 'watch_keep', arguments: { name: 'private check', command: 'printf private-watch-tail' } })
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true)
  const notices = () => offers.filter(n => n.content.includes('private-watch-tail'))
  await waitFor(() => notices().length > 0, 12000)
  const dids = notices()[0].meta.did.split(',')
  await hook('UserPromptSubmit', { dids })
  const records = () => d.journal().filter(r => r.rec === 'msg' && dids.includes(r.id))
  await waitFor(() => records().some(r => r.state === 'bound'))
  expect(new Set(records().map(r => r.id)).size).toBe(1)
  expect(records().some(r => r.onsen_items?.length)).toBe(false)
  expect(d.f.calls.some(c => c.path.endsWith('/take'))).toBe(false)
  expect(JSON.stringify(d.f.calls)).not.toContain('private-watch-tail')
  expect(notices()).toHaveLength(1)
}, 25000)

test('a refused schedule upload survives restart and notifies the main once without an inbox partner', async () => {
  const { d, offers, hook } = await connectedMain(root => {
    const dir = join(root, 'tg', 'onsen')
    mkdirSync(dir, { recursive: true })
    // Simulate a crash after the final PUT, before archiving and queuing the notice.
    const receipt = { event: 'lane', call_id: '91', run_id: '92', idem: 'call:91:result', body: { result: { outcome: 'ok' } } }
    writeFileSync(join(dir, 'scheduled-results.json'), JSON.stringify({
      'fifo:call:91:result': { receipt, putStatus: 422, refusals: 5, rejection: { putId: '91', said: 'invalid', code: 'invalid' } },
    }))
    return {}
  })
  const notices = () => offers.filter(n => n.meta.kind === 'receipt_upload_failed')
  await waitFor(() => notices().length > 0, 16000)
  expect(notices()[0].content).toMatch(/Call 91.*run 92.*HTTP 422.*請勿重跑/)
  await hook('UserPromptSubmit', { dids: notices()[0].meta.did.split(',') })
  await hook('Stop', { phase: 'final' })
  const scheduled = join(d.state, 'onsen', 'scheduled-results.json')
  await waitFor(() => !readFileSync(scheduled, 'utf8').includes('resultNotice'), 12000)
  expect(notices()).toHaveLength(1)
  expect(d.f.calls.filter(req => req.path === '/v1/calls/91/state')).toBeEmpty()
  expect(d.journal().filter(r => r.rec === 'run')).toBeEmpty()
}, 32000)

test('a guarded outbox refusal reaches the sending main once with the newer messages', async () => {
  const inbox = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json({ member: 'adam', pending: [] }) })
  clean.push(async () => { await inbox.stop(true) })
  const { d, offers, hook } = await connectedMain(root => ({ LANES_INBOX_PORT: String(inbox.port), MCP_TOKEN_DIR: join(root, 'tok') }))
  const at = new Date().toISOString()
  d.f.newerFrom.push({ id: 'cm52', at, preview: 'wait for the reviewer' }, { id: 'cm53', at, preview: 'release cancelled' })
  new PeerResultHandoff(join(d.root, 'onsen-peer-results', 'adam')).put({ to: 'eve', ref: '712', at,
    dedupe: 'call:guarded', payload: { text: 'go' }, facts: { if_no_newer_from: 'cm51' } })
  const notices = () => offers.filter(n => n.meta.kind === 'peer_delivery_failed')
  await waitFor(() => notices().length > 0, 12000)
  expect(notices()[0].content).toMatch(/eve.*712.*未送出/)
  expect(notices()[0].content).toContain('wait for the reviewer')
  expect(notices()[0].content).toContain('release cancelled')
  await hook('UserPromptSubmit', { dids: notices()[0].meta.did.split(',') })
  await hook('Stop', { phase: 'final' })
  const scheduled = join(d.state, 'onsen', 'scheduled-results.json')
  await waitFor(() => !readFileSync(scheduled, 'utf8').includes('peerNotice'), 12000)
  expect(d.f.calls.filter(req => req.path === '/send')).toHaveLength(1)
  expect(notices()).toHaveLength(1)
  expect(JSON.stringify(d.journal())).not.toContain('release cancelled')
}, 30000)

test('open-work Stop keeps the take Item owed in the same check', async () => {
  const { d, sid, hook, offers } = await connectedMain(() => ({ LANES_OPEN_WORK_STOP: 'adam' }))
  const list = join(d.root, 'home/.claude/tasks', sid)
  mkdirSync(list, { recursive: true })
  writeFileSync(join(list, '1.json'), JSON.stringify({ id: '1', subject: '核對回執', status: 'pending' }))
  const row = d.f.add('open-work-item')
  // The first idle offer can arrive on M1's five-second tick.
  expect(await until(() => offers.some(n => n.content.includes(row.id)), 8000), d.log().slice(-2500)).toBe(true)
  await hook('UserPromptSubmit', { dids: [offers.find(n => n.content.includes(row.id)).meta.did] })
  const check = await hook('Stop', { phase: 'check' })
  expect(check.item_stop).toBe('check')
  expect(check.block).toMatch(/這一輪還欠事沒交代.*\n你手上還有 1 件現在就能做：#1 核對回執/u)
  await waitFor(() => row.reason === 'owed')
  const retry = await hook('Stop', { phase: 'check', stop_hook_active: true })
  expect(retry.block).toBeUndefined()
  expect(retry.item_stop).toBe('done')
  await hook('Stop', { phase: 'final' })
  await waitFor(() => row.state === 'completed', 8000)
  expect(d.f.history.filter(h => h.item_id === row.id).map(h => h.body.outcome)).toEqual(['in_session', 'owed', 'completed'])
}, 15000)

test('an idle take main receives a due Task while its handed schedule stays owed until the next turn files a receipt', async () => {
  const { d, sid, offers, hook, client } = await connectedMain(() => ({ LANES_OPEN_WORK_STOP: 'adam', ONSEN_WAKE_LOG: 'adam' }))
  const call = '412', run = '713', text = 'Verify the scheduled snapshot.'
  d.f.scheduleCalls.set(call, { id: call, run, result: null })
  const row = d.f.add('owed-snapshot', 'schedule', { from: 'scheduler', session_id: 'main', reason: 'reassigned',
    call_id: call, refs: [{ kind: 'run', value: run }], payload: { text, line: 'call', run_id: run } })
  await waitFor(() => offers.some(n => n.content.includes(text)), 10000)
  await hook('UserPromptSubmit', { dids: offers.find(n => n.content.includes(text)).meta.did.split(',') })
  await waitFor(() => row.claim?.session_id === 'main')
  const claim = row.claim!.id
  await hook('Stop', { phase: 'final' })
  await waitFor(() => row.reason === 'owed', 10000)

  const next = '2020-01-01T04:00:00.000Z', list = join(d.root, 'home/.claude/tasks', sid)
  mkdirSync(list, { recursive: true })
  writeFileSync(join(list, '1.json'), JSON.stringify({ id: '1', subject: '核對快照', status: 'in_progress', metadata: { blocked_on: 'snapshot', next_check: next } }))
  const reminders = () => offers.filter(n => n.meta?.kind === 'task-next-check')
  await waitFor(() => reminders().length === 1, 42000)
  const did = reminders()[0].meta.did
  expect(d.journal().filter(r => r.id === did && r.task_checks).map(r => r.task_checks)).toEqual([[['1', next]]])
  expect(row.claim?.id).toBe(claim)
  expect(row.reason).toBe('owed')
  expect(d.f.scheduleCalls.get(call)!.result).toBeNull()

  await hook('UserPromptSubmit', { prompt_id: 'check-snapshot', dids: [did] })
  const receipt = await client.callTool({ name: 'receipt', arguments: { run_id: run, summary: 'Snapshot verified.' } })
  expect(receipt.isError).not.toBe(true)
  await waitFor(() => row.state === 'completed')
  expect(d.f.history.filter(h => h.item_id === row.id).map(h => [h.body.outcome, h.body.claim_id])).toEqual([
    ['in_session', claim], ['owed', claim], ['completed', claim],
  ])
  expect(d.f.calls.filter(c => c.path === '/v1/calls/' + call + '/state').map(c => c.body.result)).toEqual([
    { outcome: 'ok', body: { format: 'markdown', text: 'Snapshot verified.' } },
  ])
  expect(d.f.calls.some(c => c.path === '/wake/batch')).toBe(false)
}, 70000)

test.each(['none', 'other PID', 'unknown PID'])('a busy main survives a late first notification GET (peer: %s)', async peerIdentity => {
  const { d, client, registryFile, entry, hook } = await connectedMain(root => {
    const file = join(root, 'home/.claude/sessions', process.pid + '.json')
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), procStart: String(process.pid) }))
    return {
      RESTART_CAPTURE: join(root, 'wrapper-requests'), CHANNEL_BOT_TMUX_SESSION: 'fixture-main',
      CHANNEL_BOT_WRAPPER_LABEL: 'fixture-wrapper', MCP_STARTUP_RECONNECT_MS: '1200',
    }
  })
  const capture = join(d.root, 'wrapper-requests')
  await Bun.sleep(1500)
  expect(existsSync(capture)).toBe(false)
  await hook('UserPromptSubmit', { prompt_id: 'still-working' })
  writeFileSync(registryFile, JSON.stringify({ ...entry, status: 'busy', statusUpdatedAt: Date.now(), procStart: String(process.pid) }))
  await client.close()
  const offset = d.log().length
  await d.restart()
  // A tools-only handshake is the review's silent failure: no notification GET ever opens.
  const post = (body: object, sid?: string) => fetch(d.base + '/mcp', { method: 'POST', headers: {
    Authorization: 'Bearer test-loopback', 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
    ...(sid ? { 'mcp-session-id': sid } : {}),
  }, body: JSON.stringify({ jsonrpc: '2.0', ...body }) })
  expect((await post({ id: 1, method: 'tools/list' }, 'expired-session')).status).toBe(404)
  const init = await post({ id: 2, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'tools-only', version: '1' } } })
  const sid = init.headers.get('mcp-session-id')!
  expect(sid).toBeTruthy()
  await init.text()
  expect((await post({ method: 'notifications/initialized' }, sid)).status).toBe(202)
  expect(await (await post({ id: 3, method: 'tools/list' }, sid)).text()).toContain('"tools"')
  const health = async () => (await fetch(d.base + '/healthz')).json()
  const active = async () => (await health()).active_sessions
  expect(await active()).toBe(0)
  const other = peerIdentity !== 'none'
  if (other) {
    const peer = new Client({ name: 'unrelated', version: '1' }, { capabilities: {} })
    await peer.connect(new StreamableHTTPClientTransport(new URL(d.base + '/mcp'), { requestInit: {
      headers: { Authorization: 'Bearer test-loopback', 'x-test-claude-pid': peerIdentity === 'other PID' ? String(process.pid + 1) : '0' },
    } }))
    clean.push(() => peer.close())
    await waitFor(async () => await active() === 1)
  }
  const warnings = () => d.log().slice(offset).split('\n').filter(l => l.includes('[warn]') && l.includes('main MCP notification stream unconfirmed'))
  await waitFor(() => warnings().length === 1)
  expect(warnings()[0]).toContain('active_sessions=' + Number(other))
  expect((await health()).main_stream).toBe(false)
  const abort = new AbortController()
  const get = await fetch(d.base + '/mcp', { headers: { Authorization: 'Bearer test-loopback', Accept: 'text/event-stream', 'mcp-session-id': sid }, signal: abort.signal })
  // Keep the response alive until teardown. Bun can collect an unread
  // response and close its SSE connection while the health checks run.
  clean.push(async () => {
    abort.abort()
    await get.body?.cancel().catch(() => {})
  })
  expect(get.status).toBe(200)
  await waitFor(async () => await active() === Number(other) + 1)
  await waitFor(async () => (await health()).main_stream === true)
  await Bun.sleep(1400)
  expect((await health()).main_stream).toBe(true)
  expect(warnings()).toHaveLength(1)
  expect(existsSync(capture)).toBe(false)
}, 12000)

test('the only live stream in the workspace must belong to the lanes main session', async () => {
  const { d, sid, client, registryFile, entry } = await connectedMain(root => ({ RESTART_CAPTURE: join(root, 'restarts') }))
  const health = () => fetch(d.base + '/healthz').then(r => r.json())
  await waitFor(async () => (await health()).main_stream)
  await client.close()
  const peer = Bun.spawn(['sleep', '45'])
  clean.push(async () => { peer.kill(); await peer.exited })
  const other = join(d.root, 'home/.claude/sessions', peer.pid + '.json')
  await d.restart(() => {
    unlinkSync(registryFile)
    writeFileSync(other, JSON.stringify({ ...entry, pid: peer.pid, sessionId: randomUUID() }))
  })
  const otherClient = new Client({ name: 'other-tui', version: '1' }, { capabilities: {} })
  await otherClient.connect(new StreamableHTTPClientTransport(new URL(d.base + '/mcp'), { requestInit: {
    headers: { Authorization: 'Bearer test-loopback', 'x-test-claude-pid': String(peer.pid) },
  } }))
  clean.push(() => otherClient.close())
  await waitFor(async () => (await health()).active_sessions === 1)
  expect(readFileSync(join(d.lanes, 'main-expected'), 'utf8').trim()).toBe(sid)
  expect((await health()).main_stream).toBe(false)
  writeFileSync(registryFile, JSON.stringify(entry))
  expect((await health()).main_stream).toBe(false)
  const main = new Client({ name: 'returning-main', version: '1' }, { capabilities: {} })
  await main.connect(new StreamableHTTPClientTransport(new URL(d.base + '/mcp'), { requestInit: {
    headers: { Authorization: 'Bearer test-loopback', 'x-test-claude-pid': String(entry.pid) },
  } }))
  clean.push(() => main.close())
  await waitFor(async () => (await health()).main_stream)
}, 15000)

test('a daemon restart discards the previous usage probe restart request', async () => {
  const { d, client } = await connectedMain(root => ({ RESTART_CAPTURE: join(root, 'restarts'), MCP_STARTUP_RECONNECT_MS: '150',
    CHANNEL_BOT_TMUX_SESSION: 'fixture-main', CHANNEL_BOT_WRAPPER_LABEL: 'fixture-wrapper' }))
  await client.close()
  await d.restart(() => {
    const g = d.journal().filter(r => r.rec === 'main').at(-1)
    const writer = new Journal(join(d.state, 'lanes/state.db'))
    writer.write('main', g.id, g.state, { item_restart_retry: 'usage_limit_probe', item_restart_at: Date.now() - 60_000 })
    writer.close()
  })
  await Bun.sleep(5500)
  expect(d.log()).toContain('main MCP notification stream unconfirmed')
  expect(existsSync(join(d.root, 'restarts'))).toBe(false)
  expect(d.journal().filter(r => r.rec === 'main').at(-1).item_restart_retry).toBeFalsy()
}, 15000)

test.each(['unset', 'Core says pull', 'take'])('startup health with no registered main (%s)', async mode => {
  const d = await daemon({ ONSEN_TAKE: mode === 'unset' ? '' : '*', MCP_STARTUP_RECONNECT_MS: '900' }, mode === 'take' ? 200 : 409)
  const headers = { Authorization: 'Bearer test-loopback', 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }
  const init = await fetch(d.base + '/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'tools-only', version: '1' } } }) })
  const sid = init.headers.get('mcp-session-id')!
  await init.text()
  await fetch(d.base + '/mcp', { method: 'POST', headers: { ...headers, 'mcp-session-id': sid },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })
  const health = async () => (await fetch(d.base + '/healthz')).json()
  const h = await health()
  expect(h.active_sessions).toBe(mode === 'unset' ? 1 : 0)
  expect(h.main_stream).toBe(mode === 'unset' ? undefined : false)
  if (mode === 'take') {
    const peer = new Client({ name: 'peer', version: '1' }, { capabilities: {} })
    await peer.connect(new StreamableHTTPClientTransport(new URL(d.base + '/mcp'), { requestInit: { headers } }))
    clean.push(() => peer.close())
    await waitFor(async () => (await health()).active_sessions === 1)
    expect((await health()).main_stream).toBe(false)
  }
  await Bun.sleep(1000)
  expect(d.log().split('main MCP notification stream unconfirmed').length - 1).toBe(Number(mode !== 'unset'))
})

test('real daemon completes an idle main person item with its reply after the final Stop', async () => {
  const { d, row, client, offers, stop } = await activePerson('main-happy')
  const reply = await client.callTool({ name: 'reply', arguments: { chat_id: '1', text: 'received and done' } })
  expect(reply.isError, JSON.stringify(reply.content)).toBeFalsy()
  const replyId = /onsen:(\d+)/.exec(JSON.stringify(reply.content))?.[1]
  expect(replyId, JSON.stringify(reply.content)).toBeTruthy()
  expect(row.state).toBe('claimed')
  // A restart can happen before Stop or any unrelated lane change.
  const saved = JSON.parse(readFileSync(join(d.lanes, 'state.json'), 'utf8'))
  expect(saved.main_reply?.text).toBe('received and done')
  await stop()
  expect(await until(() => row.state === 'completed', 8000), d.log().slice(-2500)).toBe(true)
  expect(d.f.history.filter(h => h.item_id === row.id).map(h => h.body.outcome)).toEqual(['in_session', 'completed'])
  expect(row.response_message_ids).toEqual([replyId])
  expect(offers.filter(n => n.content.includes(row.id))).toHaveLength(1)
}, 25000)

test.each(['interleaved end', 'interleaved blocked Stop', 'continued after blocked Stop'])('restart cuts the original claim regardless of transcript sequence (%s)', async scenario => {
  const { d, row, offers, turn, transcript, sid } = await activePerson('interleaved-stop')
  const claim = row.claim!.id
  await d.restart(() => {
    const input = { type: 'user', uuid: 'A', promptId: turn, message: { content: '<channel source="telegram" did="' + offers[0].meta.did + '">work</channel>' } }
    const other = { type: 'user', uuid: 'B', promptId: 'B', message: { content: 'another input' } }
    const end = { type: 'assistant', uuid: 'end-A', parentUuid: 'A', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } }
    const stop = { type: 'system', parentUuid: 'end-A', subtype: 'stop_hook_summary', hookErrors: [] }
    const blocked = { ...stop, hookErrors: ['continue'] }
    const records = scenario === 'interleaved end' ? [input, other, end, stop]
      : scenario === 'interleaved blocked Stop' ? [input, end, other, blocked]
      : [input, end, blocked, { ...end, parentUuid: 'end-A', uuid: 'end-again' }, { ...stop, parentUuid: 'end-again' }]
    for (const record of records)
      appendFileSync(transcript, JSON.stringify({ sessionId: sid, timestamp: new Date().toISOString(), ...record }) + '\n')
  })
  await waitFor(() => d.f.history.some(h => h.body.claim_id === claim && h.body.outcome === 'cut'))
  expect(d.f.history.filter(h => h.body.claim_id === claim).map(h => h.body.outcome)).toEqual(['in_session', 'cut'])
}, 16000)

test('restart cuts an incomplete delivery quoted by a later task that ended', async () => {
  const { d, row, transcript, sid, offers } = await activePerson('quoted-offline', false)
  const first = { type: 'user', uuid: 'ua', promptId: 'A', message: { content: '<channel source="telegram" did="' + offers[0].meta.did + '">work</channel>' } }
  const claim = row.claim!.id
  await d.restart(() => {
    const records = [first, { type: 'assistant', uuid: 'tool', parentUuid: 'ua', message: { stop_reason: 'tool_use' } },
      { type: 'user', uuid: 'ub', promptId: 'B', message: { content: '<task-notification>' + first.message.content + '</task-notification>' } },
      { type: 'assistant', parentUuid: 'ub', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'task done' }] } }]
    for (const record of records) appendFileSync(transcript, JSON.stringify({ sessionId: sid, timestamp: new Date().toISOString(), ...record }) + '\n')
  })
  await waitFor(() => d.f.history.some(h => h.body.claim_id === claim && h.body.outcome === 'cut'))
  expect(d.f.history.filter(h => h.body.claim_id === claim).map(h => h.body.outcome)).toEqual(['cut'])
}, 16000)

test('a bound stream offer cannot borrow the ending of an unrelated typed prompt', async () => {
  const { d, row, transcript, sid, hook } = await activePerson('unconfirmed-offer', false)
  const claim = row.claim!.id
  await hook('UserPromptSubmit', { prompt_id: 'typed', dids: [] })
  await waitFor(() => row.claim?.session_id === 'main')
  await d.restart(() => {
    for (const record of [{ type: 'user', uuid: 'other', promptId: 'typed', message: { content: 'unrelated question' } },
      { type: 'assistant', parentUuid: 'other', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'answered' }] } }])
      appendFileSync(transcript, JSON.stringify({ sessionId: sid, timestamp: new Date().toISOString(), ...record }) + '\n')
  })
  await waitFor(() => d.f.history.some(h => h.body.claim_id === claim && h.body.outcome === 'cut'))
  expect(d.f.history.filter(h => h.body.claim_id === claim).map(h => h.body.outcome)).toEqual(['in_session', 'cut'])
}, 16000)

test('restart cuts both Items even when one user input quotes both channel tags', async () => {
  const { d, row, transcript, sid, turn, hook, offers } = await activePerson('early-intake')
  const firstClaim = row.claim!.id
  await Bun.sleep(30)
  const late = d.f.add('later-intake')
  await waitFor(() => d.journal().some(r => r.rec === 'msg' && r.onsen_items?.some((ref: any) => ref.onsen_item_id === late.id)))
  await hook('PostToolUse', { tool_name: 'Bash' })
  await waitFor(() => late.claim?.session_id === 'main')
  const secondClaim = late.claim!.id
  const lateDid = d.journal().find(r => r.rec === 'msg' && r.onsen_items?.some((ref: any) => ref.onsen_item_id === late.id)).id
  await d.restart(() => {
    for (const record of [{ type: 'user', uuid: 'u', promptId: turn, origin: { kind: 'user' }, message: { content: '<channel source="telegram" did="' + offers[0].meta.did + '">early-intake</channel><channel source="telegram" did="' + lateDid + '">later-intake</channel>' } },
      { type: 'assistant', parentUuid: 'u', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } }])
      appendFileSync(transcript, JSON.stringify({ sessionId: sid, timestamp: new Date().toISOString(), ...record }) + '\n')
  })
  await waitFor(() => d.f.history.some(h => h.body.claim_id === secondClaim && h.body.outcome === 'cut'))
  const outcomes = (claim: string) => d.f.history.filter(h => h.body.claim_id === claim).map(h => h.body.outcome)
  expect(outcomes(firstClaim)).toEqual(['in_session', 'cut'])
  expect(outcomes(secondClaim)).toEqual(['in_session', 'cut'])
}, 22000)

test('a mid-turn arrival and the original message each complete with only their own quote-reply', async () => {
  const { d, row: first, client, hook, stop, entry } = await activePerson('original-message')
  const second = d.f.add('mid-turn-message', 'message', { message_id: '24', payload: { message_id: '24', conversation_id: 'conv', kind: 'text',
    from: 'joey', via: 'web', text: 'mid-turn-message', client: { chat: '1', msg_id: 'form-24', user_id: '1', user: 'Joey' } } })
  await waitFor(() => d.journal().some(r => r.rec === 'msg' && r.onsen_items?.some((i: any) => i.onsen_item_id === second.id)))
  await hook('PostToolUse', { tool_name: 'Bash' })
  await waitFor(() => second.claim?.session_id === 'main')
  const responseIds: string[] = []
  for (const row of [first, second]) {
    const reply = await client.callTool({ name: 'reply', arguments: { chat_id: '1', reply_to: row.payload.client.msg_id, text: 'answer to ' + row.id } })
    expect(reply.isError, JSON.stringify(reply.content)).toBeFalsy()
    const id = /onsen:(\d+)/.exec(JSON.stringify(reply.content))?.[1]
    expect(id).toBeTruthy()
    responseIds.push(id!)
  }
  const writes = d.f.calls.filter(c => c.path === '/v1/messages' && String(c.body.body).startsWith('answer to '))
  expect(writes.map(w => w.body.reply_to_message_id)).toEqual([first.message_id, second.message_id])
  expect(new Set(writes.map(w => w.body.turn_id)).size).toBe(1)
  expect(responseIds[0]).not.toBe(responseIds[1])
  await stop()
  await waitFor(() => [first, second].every(row => row.state === 'completed'), 8000)
  expect([first.response_message_ids, second.response_message_ids]).toEqual(responseIds.map(id => [id]))
}, 25000)

for (const edge of ['offline', 'new UUID']) test('a main reply completes when its registry reports ' + edge + ' immediately after Stop', async () => {
  const { d, row, client, offers, hook, registryFile, entry } = await activePerson('leaving-main')
  const reply = await client.callTool({ name: 'reply', arguments: { chat_id: '1', text: 'finished' } })
  const id = /onsen:(\d+)/.exec(JSON.stringify(reply.content))?.[1]
  expect(id).toBeTruthy()
  await hook('Stop', { phase: 'final' })
  if (edge === 'offline') unlinkSync(registryFile)
  else writeFileSync(registryFile, JSON.stringify({ ...entry, sessionId: randomUUID(), status: 'busy', statusUpdatedAt: Date.now() }))
  await waitFor(() => row.state === 'completed')
  expect(row.response_message_ids).toEqual([id])
  expect(d.f.history.filter(h => h.item_id === row.id).map(h => h.body.outcome)).toEqual(['in_session', 'completed'])
  expect(offers).toHaveLength(1)
}, 15000)

test('after 45 s without renewal the main completes its original claim with one delivery and no re-take', async () => {
  const { d, row, offers, stop } = await activePerson('lease-expiry')
  await waitFor(() => d.f.calls.some(c => c.path.endsWith('/observation') && c.body.held_item_ids?.includes(row.id)))
  const originalClaimId = row.claim!.id
  const itemPath = '/v1/items/' + row.id
  const lastRenewal = d.f.calls.length
  // Server time advances with no observation in the interval.
  const untilExpiry = Date.parse(row.claim!.expires_at) - d.f.now()
  d.f.advance(untilExpiry - 1)
  expect(row.state).toBe('claimed')
  d.f.advance(1)
  expect(row).toMatchObject({ state: 'waiting', reason: 'cut', claim: null })
  expect(row.events!.at(-1)?.kind).toBe('lease_expired')
  expect(d.f.calls.slice(lastRenewal).some(c => c.path.endsWith('/observation'))).toBe(false)
  await waitFor(() => d.f.calls.slice(lastRenewal).some(c => c.path === itemPath))
  await stop()
  await waitFor(() => d.f.calls.slice(lastRenewal).some(c =>
    c.path.endsWith('/observation') && Array.isArray(c.body.held_item_ids) && !c.body.held_item_ids.includes(row.id)), 18_000)

  const afterExpiry = d.f.calls.slice(lastRenewal)
  expect(offers.filter(n => n.content.includes(row.id))).toHaveLength(1)
  expect(afterExpiry.filter(c => c.path.endsWith('/take') && c.body.item_ids.includes(row.id))).toHaveLength(0)
  const reports = afterExpiry.filter(c => c.path === itemPath + '/report').map(c => c.body)
  expect(reports).toEqual([expect.objectContaining({ outcome: 'completed', claim_id: originalClaimId })])
  expect(d.f.history.filter(h => h.item_id === row.id).map(h => h.body.outcome)).toEqual(['in_session', 'completed'])
  expect(row.state).toBe('completed')
}, 35_000)

for (const [name, cfg, reason] of [
  ['unset', { ONSEN_TAKE: '' }, ''], ['observation off', { ONSEN_OBSERVATION: '' }, 'ONSEN_OBSERVATION'],
  ['lanes off', { GENESIS_LANES: '0' }, 'LANES_ON'], ['recording off', { ONSEN_RECORD: '0' }, 'recording'],
  ['inbox-only', { CHANNEL_INBOX_ONLY: '1' }, 'INBOX_ONLY'],
] as const) test('real daemon startup: ' + name, async () => {
  const d = await daemon(cfg)
  await Bun.sleep(100)
  expect(d.f.calls.filter(c => c.path.endsWith('/items'))).toHaveLength(0)
  const log = d.log().split('\n').filter(s => s.includes('onsen take:'))
  expect(log).toHaveLength(reason ? 1 : 0)
  if (reason) expect(log[0]).toContain(reason)
})

test('a pulled person_edit without a date uses the retained original arrival', async () => {
  const d = await daemon({ ONSEN_TAKE: '', GENESIS_LANES: '0', MCP_READY_DELAY_MS: '50' }, 409)
  const headers = { Authorization: 'Bearer test-loopback', 'Content-Type': 'application/json' }
  const remote = new Client({ name: 'pull-edit-test', version: '1' }, { capabilities: {} })
  const delivered: any[] = []
  remote.fallbackNotificationHandler = async n => { if (n.method === 'notifications/claude/channel') delivered.push(n.params) }
  await remote.connect(new StreamableHTTPClientTransport(new URL(d.base + '/mcp'), { requestInit: { headers } }))
  clean.push(() => remote.close())
  const from = { name: 'telegram', chat: '1', msg_id: '4400', user_id: '1', user: 'joey' }
  const post = async (kind: string, payload: unknown) => {
    const res = await fetch(d.base + '/onsen/person', { method: 'POST', headers, body: JSON.stringify({ kind, payload }) })
    expect(res.status).toBe(200)
  }
  await post('person_message', { message_id: 'message-id', conversation_id: 'conv', client: from, from: 'joey', via: 'telegram',
    kind: 'text', text: 'original text', sent_at: '2020-01-12T03:17:00Z' })
  await waitFor(() => delivered.some(n => n.content === 'original text'))
  await post('person_edit', { message_id: 'message-id', client: from, text: 'edited text', edited_at: '2020-01-14T08:23:00Z' })
  await waitFor(() => delivered.some(n => n.meta.edited === 'true'))
  expect(delivered.find(n => n.meta.edited === 'true').content).toBe('〔@joey 改了他 01-12 03:17Z 那一則（tg:4400）〕\nedited text')
  await post('person_edit', { message_id: 'different-message', client: from, text: 'different original', edited_at: '2020-01-14T08:24:00Z' })
  await waitFor(() => delivered.some(n => n.content.endsWith('different original')))
  expect(delivered.find(n => n.content.endsWith('different original')).content).toBe('〔@joey 改了他 ??:??Z 那一則（tg:4400）〕\ndifferent original')
}, 15_000)

test('the inbox daemon follows take_member and serves the take relays with its local switch unset', async () => {
  const d = await daemon({ CHANNEL_INBOX_ONLY: '1', AGENT_INBOX_SELF: 'adam', ONSEN_PULL: 'adam', ONSEN_TAKE: '' })
  await waitFor(() => d.log().includes('member is on take'))
  // C2 (147a21e) retired the scheduler start relay for take members (Onsen reports a scheduled run's start from its Item); the inbound log stays
  const relay = (endpoint: string) => fetch(d.base + '/lanes/' + endpoint, { method: 'POST', headers: { Authorization: 'Bearer test-loopback' }, body: '{}' })
  expect((await relay('inbound-log')).status).toBe(200)
  expect((await relay('scheduler-taken')).status).toBe(404)
  expect(d.f.calls.some(c => c.path.endsWith('/items'))).toBe(false)
  expect(d.f.calls.filter(c => c.path === '/inbox')).toHaveLength(1)
  const health = await fetch(d.base + '/healthz').then(r => r.json())
  expect(health.onsen_pull).toMatchObject({ on: true, errors: 0, backoff_s: 0, last_error: null })
})

test('a fresh inbox with an unreachable Telegram daemon never fetches or ACKs work for a take member', async () => {
  const port = await freePort()
  const d = await daemon({ CHANNEL_INBOX_ONLY: '1', AGENT_INBOX_SELF: 'adam', ONSEN_PULL: 'adam', ONSEN_TAKE: '',
    LANES_TG_PORT: String(port), ONSEN_PULL_BACKOFF_MS: '100' })
  const row = d.f.add('still-waiting', 'message', { from: 'joey' })
  const probes = () => d.f.calls.filter(c => c.path === '/inbox')
  await waitFor(() => probes().length >= 2)
  expect(probes().every(c => c.method === 'GET' && c.query.get('after') === String(Number.MAX_SAFE_INTEGER))).toBe(true)
  expect(d.f.calls.some(c => c.path === '/inbox/ack' || c.path.endsWith('/take'))).toBe(false)
  expect(row.state).toBe('waiting')
})

for (const [status, code] of [[400, 'invalid_request'], [404, 'not_found'], [409, 'version_conflict']] as const)
  test('cold start preserves the old schedule receipt on ' + status + ' ' + code, async () => {
    let receipt = ''
    const d = await daemon({ C6_FAST_PROBE: '1' }, status, (root, f) => {
      f.mode(status, code)
      const dir = join(root, 'tg/onsen')
      const old = new OnsenClient({ dir, agent: 'adam', base: f.base, record: true, credential: () => 'test-member', log: () => {} })
      old.recordCall({ event: 'schedule', idem: 'old-run-91', run_id: '91', call_id: '71',
        body: { state: 'completed', result: { outcome: 'ok', body: { format: 'markdown', text: 'the old receipt' } } } })
      receipt = readFileSync(join(dir, 'spool.jsonl'), 'utf8')
      return {}
    })
    await waitFor(() => d.log().split('\n').some(s => s.includes('[warn]') && s.includes('HTTP ' + status + ' ' + code)))
    expect(d.f.calls.filter(c => c.method !== 'GET')).toHaveLength(0)
    d.f.mode(200)
    await waitFor(() => d.log().includes('Call 71 run 91'))
    expect(d.f.calls.filter(c => c.method !== 'GET')).toHaveLength(0)
    expect(readFileSync(join(d.state, 'onsen/spool.jsonl'), 'utf8').startsWith(receipt)).toBe(true)
    expect(existsSync(join(d.state, 'onsen/cursor.json'))).toBe(false)
  })

test('real daemon routes one unclaimed notification per album at count or 1.5 s and replaces a newer waiting edit', async () => {
  const d = await daemon()
  const add = (id: string, group: string, count?: number) => {
    const row = d.f.add(id)
    Object.assign(row.payload, { media_group_id: group, kind: 'document', attachments: [{ kind: 'document', name: id + '.pdf', client_ref: id, mime: 'application/pdf' }] })
    row.payload.client.meta = { ...(count ? { media_group_count: String(count) } : {}) }
    return row
  }
  const records = (group: string) => d.journal().filter(l => l.rec === 'msg' && l.notif?.params?.meta?.media_group_id === group)
  const a = add('a', 'album', 3); add('b', 'album', 3)
  await Bun.sleep(120); expect(records('album')).toHaveLength(0)
  add('c', 'album', 3)
  await waitFor(() => records('album').length > 0)
  expect(records('album')).toHaveLength(1); expect(records('album')[0].onsen_items.map((r: any) => r.onsen_item_id)).toEqual(['a', 'b', 'c'])
  const original = records('album')[0].notif
  a.reason = 'not_taken'; d.f.change(a, 'not_taken')
  await waitFor(() => d.journal().some(l => l.onsen_items?.some((i: any) => i.onsen_item_id === a.id && i.onsen_version === a.version)))
  expect(records('album')).toHaveLength(1)
  expect(records('album')[0].notif).toEqual(original)
  expect(d.journal().some(l => l.edited_in_queue)).toBe(false)
  add('x', 'window'); await Bun.sleep(300); add('y', 'window')
  await Bun.sleep(1050); expect(records('window')).toHaveLength(0)
  await waitFor(() => records('window').length > 0)
  expect(records('window')[0].onsen_items).toHaveLength(2)
  const msg = d.f.add('editable')
  await waitFor(() => d.journal().some(l => l.onsen_items?.[0]?.onsen_item_id === msg.id))
  msg.payload.text = 'new content'; d.f.change(msg, 'edited')
  await waitFor(() => d.journal().some(l => l.edited_in_queue && l.notif.params.content === 'new content'))
  expect(d.f.calls.filter(c => c.path.endsWith('/take'))).toHaveLength(0)
}, 10000)

test('a deferred mail hand-back is reattached as a batched unclaimed M1 item', async () => {
  const d = await daemon({}, 200, (root, f) => {
    const row = f.add('mail-deferred', 'mail', { reason: 'reassigned', note: 'Decision for main', from: 'eve' })
    const journal = new Journal(join(root, 'tg', 'lanes', 'state.jsonl'))
    journal.write('event', 'original', 'open', { onsen_items: [itemRef(row)],
      obligations: [{ id: 'ho-mail', kind: 'main', state: 'open', handoff: 'ho-mail', defer: true }] })
    journal.close()
    return {}
  })
  await waitFor(() => d.journal().some(r => r.rec === 'msg' && r.event === 'original'))
  const local = d.journal().find(r => r.rec === 'msg' && r.event === 'original')
  expect(local.reason).toBe('batched')
  expect(local.notif.params.content).toContain('Decision for main')
  expect(d.f.rows.get('mail-deferred')?.state).toBe('waiting')
})

test('stopped and over-budget threads and a missing lane hand their queued items back', async () => {
  const ids = ['stopped', 'budget', 'gone', 'owned-gone']
  const d = await daemon({}, 200, async (root, f) => {
    const journal = new Journal(join(root, 'tg', 'lanes', 'state.jsonl'))
    const lanes: Record<string, any> = {}, threads: Record<string, any> = {}
    for (const id of ids) {
      const row = f.add(id, 'call', { from: 'eve' }), lane = 'adam.worker.' + row.number
      if (id === 'owned-gone') {
        const taken = await fetch(f.base + '/v1/members/adam/items/take', { method: 'POST',
          headers: { Authorization: 'Bearer test-member', 'Idempotency-Key': id },
          body: JSON.stringify({ connector: connectorId(join(root, 'tg'), 'adam', 'mac-mini'), item_ids: [id], wait: 0, limit: 1 }) })
        expect(taken.status).toBe(200)
        const dir = join(root, 'tg', 'onsen')
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, 'claims.json'), JSON.stringify({ claims: { [id]: { claim_id: row.claim!.id, taken_at: row.claim!.taken_at } } }))
      }
      if (!id.endsWith('gone')) {
        lanes[lane] = { id: lane, kind: 'worker', status: 'idle', thread: id, session_id: randomUUID(), runs: 0 }
        threads[id] = { id, lane, fresh: id === 'budget' ? 1000 : 0, stopped: id === 'stopped' ? 'closed' : null }
      }
      journal.write('run', 'run-' + id, 'queued', { lane, event: id, attempt: 1, ev: { id, source: 'mesh', from: 'eve', text: id,
        onsen_items: [itemRef(row)], notif: { method: 'notifications/claude/channel', params: {} } } })
    }
    writeFileSync(join(root, '.lanes', 'state.json'), JSON.stringify({ lanes, threads }))
    journal.close()
    return { LANES_THREAD_BUDGET: '500' }
  })
  for (const id of ids) {
    await waitFor(() => d.f.history.some(h => h.item_id === id && h.body.outcome === 'reassigned'), 12000)
    expect(d.f.rows.get(id)?.note).toBeTruthy()
    const reports = d.f.history.filter(h => h.item_id === id).map(h => h.body)
    const expected = id === 'owned-gone' ? ['cut', 'reassigned'] : ['reassigned']
    expect(reports.map(body => body.outcome)).toEqual(expected)
    expect(new Set(reports.map(body => body.claim_id)).size).toBe(expected.length)
    expect(d.f.calls.filter(c => c.path.endsWith('/take') && c.body.item_ids.includes(id))).toHaveLength(expected.length)
  }
}, 18000)

test('a person item with no chat or a disallowed chat completes with no reply', async () => {
  const d = await daemon()
  const noChat = d.f.add('no-chat', 'message', { payload: {} })
  const denied = d.f.add('denied')
  denied.payload.client.chat = '12345'
  for (const row of [noChat, denied]) {
    await waitFor(() => row.state === 'completed')
    expect(d.f.history.filter(h => h.item_id === row.id).map(h => h.body.response_message_ids)).toEqual([[]])
  }
  expect(d.log()).toContain('no Telegram chat')
  expect(d.log()).toContain('not allowlisted')
})

test('a missing sender is logged once and the following Joey DM reaches the journal in order', async () => {
  const d = await daemon()
  d.f.add('first unknown', 'message', { from: 'missing-member' })
  d.f.add('second unknown', 'message', { from: 'missing-member' })
  d.f.add('following Joey DM')
  const refs = () => d.journal().filter(r => r.rec === 'msg' && r.notif && r.onsen_items).map(r => r.onsen_items[0])
  await waitFor(() => refs().length === 3)
  expect(refs().map(r => [r.onsen_item_id, r.from_kind])).toEqual([
    ['first unknown', null], ['second unknown', null], ['following Joey DM', 'human'],
  ])
  expect(d.log().split('\n').filter(line => line.includes('unknown member kind for missing-member'))).toHaveLength(1)
  expect(d.f.calls.filter(c => c.path === '/v1/members/missing-member')).toHaveLength(1)
})

test('Items without from_kind resolve once per sender and an unknown sender cannot block Joey', async () => {
  const d = await daemon()
  for (const [id, from] of [['a', 'missing-member'], ['b', 'joey'], ['c', 'missing-member'], ['d', 'joey']] as const) {
    d.f.add(id, 'message', { from, from_kind: undefined })
  }
  const refs = () => d.journal().filter(r => r.rec === 'msg' && r.notif && r.onsen_items).map(r => r.onsen_items[0])
  await waitFor(() => refs().length === 4)
  expect(refs().map(r => [r.onsen_item_id, r.from_kind])).toEqual([['a', null], ['b', 'human'], ['c', null], ['d', 'human']])
  expect(refs().map(r => mayTakeItem(r, 'usage_limit'))).toEqual([true, true, true, true])
  for (const from of ['missing-member', 'joey']) expect(d.f.calls.filter(c => c.path === '/v1/members/' + from)).toHaveLength(1)
  expect(d.log().split('\n').filter(line => line.includes('unknown member kind for missing-member'))).toHaveLength(1)
})

test("Joey's DM /stop without from_kind interrupts the session once", async () => {
  const d = await daemon({ CHANNEL_BOT_TMUX_SESSION: 'test-pane' }, 200, root => {
    writeFileSync(join(root, 'tmux'), '#!/bin/sh\necho "$*" >> "$TMPDIR/tmux-calls"\n', { mode: 0o700 })
    return { PATH: root + ':' + process.env.PATH }
  })
  const row = d.f.add('/stop', 'message', { from: 'joey', from_kind: undefined })
  await waitFor(() => row.state === 'completed')
  expect(d.f.calls.filter(c => c.path === '/v1/members/joey')).toHaveLength(1)
  expect(readFileSync(join(d.root, 'tmux-calls'), 'utf8').split('\n').filter(l => l.endsWith(' C-c'))).toEqual(['send-keys -t test-pane C-c'])
  expect(d.journal().filter(r => r.notif?.params?.content === '/stop')).toHaveLength(0)
})

test('self_control holds one take claim for a turn over 60s and reports only the actual outcome', async () => {
  const { d, client, hook, turn, registryFile, entry } = await connectedMain(root => modelCommandEnv(root, root))
  await waitFor(async () => (await client.listTools()).tools.some(t => t.name === 'self_control'))
  await hook('UserPromptSubmit')
  const result = await client.callTool({ name: 'self_control', arguments: { command: '/restart', reason: '已寫完交接' } })
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true)
  const row = [...d.f.rows.values()].find(r => r.kind === 'control')!
  expect(row.payload.turn_id).toBe(turn)
  const reports = () => d.f.history.filter(h => h.item_id === row.id).map(h => [h.body.claim_id, h.body.outcome])
  await waitFor(() => reports().length > 0)
  const claim = row.claim!.id
  const restarts = join(d.root, 'restarts')
  // Cross three 20s offer timeouts and a 45s lease, advancing the fixture clock with the real turn.
  for (let i = 0; i < 2; i++) {
    await Bun.sleep(31_000)
    d.f.advance(31_000)
    expect(row.claim?.id).toBe(claim)
    expect(reports()).toEqual([[claim, 'deferred']])
    expect(existsSync(restarts)).toBe(false)
  }
  await hook('Stop', { phase: 'final' })
  await Bun.sleep(3100)
  writeFileSync(registryFile, JSON.stringify({ ...entry, statusUpdatedAt: Date.now() }))
  await waitFor(() => row.state === 'completed', 10_000)
  expect(reports()).toEqual([[claim, 'deferred'], [claim, 'completed']])
  expect(row.failures).toBe(0)
  expect(readFileSync(restarts, 'utf8').match(/model-main/g)).toHaveLength(1)
  const stale = d.f.add('stale', 'control', { from: 'adam', session_id: 'main', payload: row.payload })
  await waitFor(() => stale.reason === 'not_applied')
  expect(d.f.history.filter(h => h.item_id === stale.id).map(h => h.body.outcome)).toEqual(['deferred', 'not_applied'])
  expect(readFileSync(restarts, 'utf8').match(/model-main/g)).toHaveLength(1)
}, 90_000)

test('daemon handles a control at dispatch and immediately completes a re-served done id', async () => {
  const d = await daemon({ C1_COMMAND_FAILURE: '1' })
  const cmd = d.f.add('help', 'control', { message_id: 'm-help', payload: { message_id: 'm-help', conversation_id: 'conv', from: 'joey',
    text: '/help', kind: 'command', client: { chat: '1', msg_id: '45', user: 'joey', user_id: '1' } } })
  await waitFor(() => cmd.state === 'completed')
  const replies = () => d.f.calls.filter(c => c.path === '/v1/messages').length
  const n = replies(); expect(n).toBe(1)
  cmd.state = 'waiting'; cmd.claim = null; d.f.change(cmd, 'restored')
  await waitFor(() => d.f.history.filter(l => l.item_id === cmd.id && l.body.outcome === 'completed').length === 2)
  expect(replies()).toBe(n)
  const failed = command(d, 'failed-command', '/lanes', '49')
  await waitFor(() => failed.reason === 'not_applied')
  expect(d.f.history.filter(l => l.item_id === failed.id)).toHaveLength(1)
  const action = d.f.add('gone-menu', 'control', { action_id: 'a1', payload: { action_id: 'a1', option_id: '1', version: 1 } })
  await waitFor(() => action.reason === 'not_applied')
  expect(d.journal().filter(l => l.onsen_items)).toHaveLength(0)
})

test('only the owner’s addressed group /clear reaches the handler, which requires a registered main', async () => {
  const chat = '-10042'
  const d = await daemon({ ONSEN_OWNER: 'joey', CHANNEL_BOT_TMUX_SESSION: 'test-pane', CHANNEL_BOT_CONTROL_WAIT_MS: '300' }, 200, root => {
    writeFileSync(join(root, 'tg', 'access.json'), JSON.stringify({ allowFrom: ['1'], groups: { [chat]: { allowFrom: [] } }, pending: {} }))
    writeFileSync(join(root, 'tmux'), '#!/bin/sh\necho "$*" >> "$TMPDIR/tmux-calls"\n', { mode: 0o700 })
    return { PATH: root + ':' + process.env.PATH }
  })
  const command = (id: string, from: string, text: string) => d.f.add(id, 'message', { from, message_id: id, payload: {
    conversation_id: '42', kind: 'command', text, from: 'joey', message_id: id,
    client: { name: 'telegram', chat, msg_id: id, user: 'Joey', user_id: '1828173984' },
  } })
  const ordinary = [command('101', 'tg-42', '/clear'), command('102', 'tg-42', '/clear@lab_a_bot'),
    command('103', 'joey', '/clear'), command('104', 'joey', '/clear@other_bot')]
  const contents = () => d.journal().filter(r => r.rec === 'msg' && r.notif && r.onsen_items).map(r => r.notif.params.content)
  await waitFor(() => contents().length === ordinary.length)
  expect(contents()).toEqual(ordinary.map(row => row.payload.text))
  expect(d.f.calls.filter(c => c.path.endsWith('/take') || ['/v1/messages', '/v1/actions', '/restart-lines'].includes(c.path))).toHaveLength(0)
  const owner = command('105', 'joey', '/clear@LAB_A_BOT')
  await waitFor(() => owner.state === 'completed' && d.f.calls.filter(c => c.path === '/v1/messages').length === 2)
  expect(d.f.calls.filter(c => c.path.endsWith('/extension-records')).map(c => c.query.get('cursor'))).toEqual([null, 'page+2'])
  const calls = join(d.root, 'tmux-calls')
  expect(existsSync(calls) && readFileSync(calls, 'utf8').includes('send-keys')).toBe(false)
  expect(d.f.calls.filter(c => c.path === '/v1/messages').map(c => c.body)).toEqual([
    // no main: said once that it waits, then (after the bound) why it could not run
    expect.objectContaining({ conversation_id: '42', body: '主對話現在不在（正在重開），起來後自動執行 /clear，做完回報' }),
    expect.objectContaining({ conversation_id: '42', body: expect.stringContaining('找不到唯一的主對話 tmux pane') }),
  ])
  expect(ordinary.map(row => row.state)).toEqual(ordinary.map(() => 'waiting'))
})

function webCommand(d: Awaited<ReturnType<typeof daemon>>, id: string, cid: string, from: string, text: string) {
  return d.f.add(id, 'message', { from, message_id: id, payload: {
    conversation_id: cid, message_id: id, from, via: 'web', kind: 'command', text, client: null,
  } })
}

test('an Onsen group requires the owner and its bot name, while a direct chat keeps its command handler', async () => {
  const d = await daemon({ ONSEN_OWNER: 'joey' })
  d.f.conversations.set('51', 'group'); d.f.conversations.set('52', 'direct')
  const guest = webCommand(d, '101', '51', 'tg-42', '/help@lab_a_bot'), bare = webCommand(d, '102', '51', 'joey', '/help')
  const owner = webCommand(d, '103', '51', 'joey', '/help@lab_a_bot'), direct = webCommand(d, '104', '52', 'tg-42', '/help')
  await waitFor(() => owner.state === 'completed' && direct.state === 'completed')
  expect([guest.state, bare.state]).toEqual(['waiting', 'waiting'])
  expect(d.journal().filter(r => r.onsen_items && r.notif).map(r => r.notif.params.content)).toEqual(['/help@lab_a_bot', '/help'])
  expect(d.f.calls.filter(c => c.path === '/v1/messages').map(c => c.body.conversation_id)).toEqual(['51', '52'])
})

test('web command lookup failures log once and the next command runs after recovery', async () => {
  const d = await daemon()
  const cid = '51', path = '/v1/conversations/' + cid
  const command = (id: string) => webCommand(d, id, cid, 'joey', '/help')
  const plain = () => d.journal().filter(r => r.rec === 'msg' && r.notif && r.onsen_items)
  const warnings = () => d.log().split('\n').filter(l => l.includes('could not determine the kind of onsen:51'))
  command('first'); command('second')
  await waitFor(() => plain().length === 2)
  expect(plain().map(r => r.notif.params.content)).toEqual(['/help', '/help'])
  expect(warnings()).toHaveLength(1)
  expect(warnings()[0]).toContain('HTTP 404')
  expect(d.f.calls.filter(c => c.path === path)).toHaveLength(2)
  expect(d.f.calls.filter(c => c.path === '/v1/messages')).toHaveLength(0)
  d.f.conversations.set(cid, 'direct')
  const third = command('third')
  await waitFor(() => third.state === 'completed')
  expect(d.f.calls.filter(c => c.path === path)).toHaveLength(3)
  expect(d.f.calls.filter(c => c.path === '/v1/messages')).toHaveLength(1)
  expect(plain()).toHaveLength(2)
  expect(warnings()).toHaveLength(1)
})

test('an addressed stale /model is refused once without a resend request and only the intended bot handles it', async () => {
  const d = await daemon({ ONSEN_OWNER: 'joey' })
  d.f.conversations.set('51', 'group')
  d.f.conversations.set('52', 'direct')
  const guest = webCommand(d, 'guest', '51', 'tg-42', '/model@lab_a_bot haiku')
  const foreign = webCommand(d, 'foreign', '52', 'joey', '/model@other_bot haiku')
  const owner = webCommand(d, 'owner', '51', 'joey', '/model@LAB_A_BOT haiku')
  const direct = webCommand(d, 'direct', '52', 'tg-42', '/model@lab_a_bot opus')
  await waitFor(() => owner.state === 'completed' && direct.state === 'completed')
  expect([guest.state, foreign.state]).toEqual(['waiting', 'waiting'])
  expect(d.f.calls.filter(c => c.path === '/v1/messages').map(c => [c.body.conversation_id, c.body.body])).toEqual([
    ['51', '沒做：這則 /model 是換版或重開之前送的，太舊了'],
    ['52', '沒做：這則 /model 是換版或重開之前送的，太舊了'],
  ])
})

test('a missing owner and a missing group sender cannot authorize an addressed command', async () => {
  const d = await daemon()
  d.f.conversations.set('51', 'group')
  const r = await fetch(d.base + '/onsen/person', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-loopback' },
    body: JSON.stringify({ kind: 'person_message', payload: { conversation_id: '51', message_id: '501', via: 'web', kind: 'command',
      from: null, text: '/help@lab_a_bot', client: null } }) })
  expect(r.status).toBe(200)
  expect(await r.json()).toEqual({ delivered: true })
  expect(d.journal().some(r => r.notif?.params?.content === '/help@lab_a_bot')).toBe(true)
  expect(d.f.calls.filter(c => c.path === '/v1/messages' || c.path.endsWith('/extension-records'))).toHaveLength(0)
})

test('an agent in a numeric Onsen chat keeps its member identity and replies to the conversation named by the Item', async () => {
  const d = await daemon(), conversation = '42', id = 'msg-a'
  const row = d.f.add('web-group-item', 'message', { session_id: 'main', from: 'lab-b', message_id: id, payload: {
    from: 'lab-b', message_id: id, conversation_id: conversation, via: 'web', kind: 'text', text: '/status', client: null,
  } })
  const message = () => d.journal().find(r => r.rec === 'msg' && r.onsen_items?.[0]?.onsen_item_id === row.id)
  await waitFor(() => !!message())
  expect(message().notif.params).toMatchObject({ content: '/status', meta: { chat_id: 'onsen:42', message_id: 'form-msg-a', user: 'lab-b', user_id: 'lab-b', from_kind: 'agent' } })
  expect(message().onsen_items[0]).toMatchObject({ from: 'lab-b', from_kind: 'agent' })
  // v2 take: the reflex lane the router picks takes the Item before its run (main's lanes did not take); the agent's /status
  // is no command for this connector, so nothing is written back.
  expect(d.f.calls.filter(c => c.path === '/v1/messages')).toHaveLength(0)
  const client = new Client({ name: 'group-reply-test', version: '1' })
  clean.push(() => client.close())
  await client.connect(new StreamableHTTPClientTransport(new URL(d.base + '/mcp'), { requestInit: { headers: { Authorization: 'Bearer test-loopback' } } }))
  const invalid = d.f.add('unlisted-web-chat', 'message', { from: 'lab-b', message_id: 'msg-b',
    payload: { ...row.payload, conversation_id: 'group-web', message_id: 'msg-b' } })
  await waitFor(() => d.log().includes('chat onsen:group-web, which is not allowlisted'))
  expect(d.journal().some(r => r.onsen_items?.[0]?.onsen_item_id === invalid.id)).toBe(false)
  const refused = await client.callTool({ name: 'reply', arguments: { chat_id: 'onsen:group-web', text: 'hello' } })
  expect(refused.isError).toBe(true)
  const reply = await client.callTool({ name: 'reply', arguments: { chat_id: 'onsen:' + conversation, text: '@lab-b 好' } })
  expect(reply.isError).not.toBe(true)
  const writes = d.f.calls.filter(c => c.path === '/v1/messages')
  expect(writes).toHaveLength(1)
  expect(writes[0]!.body).toMatchObject({ conversation_id: conversation, body: '@lab-b 好' })
  expect(writes[0]!.body.to).toBeUndefined()
})

function modelItem(f: ReturnType<typeof fakeItems>, id: string, model: string) {
  const row = f.add(id)
  Object.assign(row.payload, { kind: 'command', text: '/model ' + model, sent_at: new Date().toISOString() })
  return row
}

function modelItemDaemon(env: Record<string, string> = {}) {
  return daemon(env, 200, root => {
    writeFileSync(join(root, '.lanes/main-expected'), randomUUID())
    return { ...modelCommandEnv(root, root), C1_MODEL_MAIN: '1' }
  })
}

test('a refused Haiku notice closes its Item on the first claim, before the newer Opus command', async () => {
  const { f } = await modelItemDaemon()
  const writes = () => f.calls.filter(c => c.path === '/v1/messages').map(c => c.body.body)
  f.refusals.set('/v1/messages', [403])
  const first = modelItem(f, 'first', 'haiku')
  await waitFor(() => f.history.some(h => h.item_id === first.id))
  expect(first.state).toBe('completed')
  await waitFor(() => writes().length === 2)
  const next = modelItem(f, 'next', 'opus')
  await waitFor(() => next.state === 'completed' && writes().length === 4)
  f.advance(5 * 60_000 + 1)
  expect(writes()).toEqual(['正在換成 haiku', '已記下：haiku（開起來就用）。直接換沒成功（輸入框已有文字），沒替它重開。', '正在換成 opus', '已記下：opus（開起來就用）。直接換沒成功（輸入框已有文字），沒替它重開。'])
  for (const row of [first, next]) {
    expect(row.events?.filter(e => e.kind === 'claimed')).toHaveLength(1)
    expect(f.history.filter(h => h.item_id === row.id).map(h => h.body.outcome)).toEqual(['completed'])
    expect(row).toMatchObject({ state: 'completed', not_before: null, failures: 0 })
  }
})

for (const [path, status] of [['/v1/messages', 403], ['/v1/conversations/by-chat/1', 503]] as const) {
  test(`a model Item finishes once when both replies encounter ${status} at ${path}`, async () => {
    const { f } = await modelItemDaemon({ ONSEN_BRIDGE_RETRY_MS: '10,20' })
    f.refusals.set(path, Array(8).fill(status))
    const first = modelItem(f, 'refused', 'haiku')
    // A Telegram Item with no known conversation must resolve its chat before either reply can be written.
    if (path === '/v1/conversations/by-chat/1') delete first.payload.conversation_id
    const writes = () => f.calls.filter(c => c.path === '/v1/messages')
    await waitFor(() => f.history.some(h => h.item_id === first.id))
    expect(first.state).toBe('completed')
    await waitFor(() => f.calls.filter(c => c.path === path).length === 2)
    expect(writes()).toHaveLength(status === 403 ? 2 : 0)
    const before = writes().length
    f.advance(60 * 60_000)
    f.refusals.delete(path)
    f.refusals.set('/v1/messages', [503])
    const fresh = modelItem(f, 'fresh', 'haiku')
    await waitFor(() => fresh.state === 'completed' && writes().length === before + 3)
    const [retry, accepted, result] = writes().slice(before).map(c => c.body)
    expect(retry).toEqual(accepted)
    expect(accepted.body).toBe('正在換成 haiku')
    expect(result.idem_key).not.toBe(accepted.idem_key)
    expect(first.events?.filter(e => e.kind === 'claimed')).toHaveLength(1)
    expect(first).toMatchObject({ state: 'completed', reason: null, failures: 0, not_before: null })
  })
}

test('take uses the existing 30 s menu-owner heartbeat and removes only its own file on exit', async () => {
  const d = await daemon({ CHANNEL_BOT_TMUX_SESSION: 'wo213-test-pane' })
  const file = join(d.root, 'home', '.claude/lanes/menu-owner/wo213-test-pane.json')
  await waitFor(() => existsSync(file) && d.f.calls.some(c => c.query.has('wait')))
  const first = JSON.parse(readFileSync(file, 'utf8'))
  expect(first.pid).toBe(d.proc.pid)
  await waitFor(() => JSON.parse(readFileSync(file, 'utf8')).at !== first.at, 33000)
  expect(JSON.parse(readFileSync(file, 'utf8')).pid).toBe(first.pid)
  expect(existsSync(join(d.lanes, 'onsen-take.json'))).toBe(false)
  d.proc.kill('SIGTERM'); await d.proc.exited
  expect(existsSync(file)).toBe(false)
}, 40000)

function scriptedLane(root: string) {
  const bin = join(root, 'fixture-lane')
  const entry = join(import.meta.dir, 'test-fixtures', 'item-lane.ts')
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" --no-env-file --no-install "${entry}" "$@"\n`)
  chmodSync(bin, 0o700)
  return { LANES_CLAUDE_BIN: bin }
}

import capturedPage from './test-fixtures/onsen-0.40.0/list-completed.json'
const capturedPerson = capturedPage.items.find(it => it.kind === 'message')!
test('C4 routes only the member’s own resumes to M1 across all session targets', async () => {
  const d = await daemon()
  await waitFor(() => d.f.calls.some(c => c.query.has('wait')))
  const add = (id: string, from: string, session_id: string | null) =>
    d.f.add(id, 'resume', { from, session_id, payload: { text: id }, created_at: new Date(d.f.now()).toISOString() })
  add('foreign-resume', 'eve', 'main')
  add('worker-target', 'adam', 'adam.worker.7')
  add('unknown-target', 'adam', null)
  add('main-target', 'adam', 'main')
  const native = () => new Set(d.journal().filter(r => r.rec === 'msg' && r.kind === 'carry' && r.notif?.params.meta.user === 'lanes')
    .map(r => r.onsen_items?.[0]?.onsen_item_id))
  await waitFor(() => native().has('main-target'))
  expect([...native()].sort()).toEqual(['main-target', 'unknown-target', 'worker-target'])
  expect(d.f.calls.some(c => c.path === '/v1/items/main-target')).toBe(false)
  expect(d.f.calls.some(c => c.path.endsWith('/take'))).toBe(false)
})

test('member-authored Items read their body only from payload.text', async () => {
  const d = await daemon()
  await waitFor(() => d.f.calls.some(c => c.query.has('wait')))
  d.f.add('flat-resume', 'resume', { from: 'adam', payload: { format: 'markdown', text: '正本內文', body: { text: '巢狀副本' } } })
  d.f.add('nested-self', 'self', { from: 'adam', payload: { body: { text: '巢狀副本' } } })
  const delivery = (id: string) => d.journal().find(r => r.rec === 'msg' && r.onsen_items?.[0]?.onsen_item_id === id && r.notif)
  await waitFor(() => !!delivery('flat-resume') && !!delivery('nested-self'))
  expect(delivery('flat-resume').notif.params.content).toBe('正本內文')
  expect(delivery('nested-self').notif.params.content).not.toContain('巢狀副本')
})

test('C4 main hooks create a waiting resume; an independent turn after fixture restart cancels it without a take', async () => {
  const session_id = randomUUID()
  const d = await daemon({}, 200, root => {
    writeFileSync(join(root, '.lanes', 'main-expected'), session_id)
    return {}
  })
  const hook = async (event: string, prompt_id: string, extra = {}) => {
    const res = await fetch(d.base + '/lanes/main-event', { method: 'POST', headers: {
      'Content-Type': 'application/json', Authorization: 'Bearer test-loopback' },
      body: JSON.stringify({ event, prompt_id, pid: process.pid, session_id, ...extra }) })
    expect(res.status).toBe(200)
  }
  await waitFor(() => d.f.calls.some(c => c.query.has('wait')))
  await hook('SessionStart', '', { source: 'startup' })
  await hook('UserPromptSubmit', 'typing', { dids: [] })
  await hook('StopFailure', 'typing', { error: 'rate_limit' })
  await waitFor(() => d.f.rows.size === 1)
  const row = [...d.f.rows.values()][0]!
  await waitFor(() => d.journal().some(l => l.rec === 'msg' && l.onsen_items?.[0]?.onsen_item_id === row.id))
  expect(row).toMatchObject({ state: 'waiting', kind: 'resume', not_before: null, session_id: 'main' })
  expect(d.journal().find(l => l.onsen_items)?.notif.params.content).toBe(row.payload.text)
  const probes = () => d.f.calls.filter(c => c.query.has('connector') && c.query.get('limit') === '1').length
  const first = probes()
  await d.restart()
  await waitFor(() => probes() > first && d.log().includes('onsen take: started'))
  await hook('PreToolUse', 'typing', { tool_name: 'Read' })
  await waitFor(() => row.reason === 'superseded')
  expect(row.state).toBe('cancelled')
  expect(d.f.calls.filter(c => c.body.kind === 'resume')).toHaveLength(1)
  expect(d.f.calls.filter(c => c.path.endsWith('/take'))).toHaveLength(0)
  expect(d.f.history).toHaveLength(0)
}, 15_000)

test('settled 59 in the daemon: only the background turn that receives a carrier withdraws the resume', async () => {
  const session_id = randomUUID()
  const d = await daemon({ ONSEN_PEER_LOOKUP: '0' }, 200, root => {
    writeFileSync(join(root, '.lanes', 'main-expected'), session_id)
    const sessions = join(root, 'home', '.claude', 'sessions')
    mkdirSync(sessions, { recursive: true })
    writeFileSync(join(sessions, process.pid + '.json'), JSON.stringify({ pid: process.pid, sessionId: session_id,
      cwd: root, startedAt: Date.now(), procStart: '', kind: 'interactive', name: 'adam', status: 'idle', statusUpdatedAt: Date.now() }))
    return { ONSEN_SESSIONS_DIR: sessions }
  })
  const hook = async (event: string, prompt_id: string, extra = {}) => {
    const r = await fetch(d.base + '/lanes/main-event', { method: 'POST', headers: {
      'Content-Type': 'application/json', Authorization: 'Bearer test-loopback' },
      body: JSON.stringify({ event, prompt_id, pid: process.pid, session_id, ...extra }) })
    expect(r.status).toBe(200)
    return r.json()
  }
  await waitFor(() => d.f.calls.some(c => c.query.has('wait')))
  await hook('SessionStart', '', { source: 'startup' })
  await hook('UserPromptSubmit', 'broken', { dids: [] })
  await hook('StopFailure', 'broken', { error: 'overloaded' })
  await waitFor(() => d.f.rows.size === 1)
  const resume = [...d.f.rows.values()][0]!
  await hook('UserPromptSubmit', 'untold', { source: 'task-notification', dids: [] })
  await hook('Stop', 'untold', { phase: 'final' })
  await d.restart()
  await waitFor(() => d.log().includes('onsen take: started') && d.f.calls.filter(c => c.query.get('limit') === '1').length >= 2)
  expect(resume.state).toBe('waiting')
  const transcript = join(d.root, 'main.jsonl')
  await hook('UserPromptSubmit', 'told', { source: 'task-notification', dids: [], transcript_path: transcript })
  const session = new Client({ name: 'resume-main', version: '1' }, { capabilities: {} })
  clean.push(() => session.close())
  await session.connect(new StreamableHTTPClientTransport(new URL(d.base + '/mcp')))
  const carrier = d.f.add('deliver-with-line')
  await waitFor(() => d.journal().some(l => l.rec === 'msg' && l.onsen_items?.[0]?.onsen_item_id === carrier.id))
  const reply = await hook('PostToolUse', 'told', { tool_name: 'Read', ...mainToolUse(transcript) })
  expect(reply.additionalContext).toContain(resume.payload.text)
  expect(resume.state).toBe('waiting')
  await hook('Stop', 'told', { phase: 'final' })
  await waitFor(() => resume.state === 'cancelled')
  expect(resume.reason).toBe('withdrawn')
  expect(d.f.calls.filter(c => c.body.outcome === 'withdrawn')).toHaveLength(1)
  expect(d.f.calls.some(c => c.path.endsWith('/take') && c.body.item_ids?.includes(resume.id))).toBe(false)
}, 15000)

const worker = 'adam.worker.1'
test('C5 bench: the main reply tool writes one timed promise for the test account and a report at minute five produces no waiter notice', async () => {
  const jev = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json({ answers: { promises: { type: 'noul', noul: 0.99 } } }) })
  clean.push(async () => { await jev.stop(true) })
  const chat = '6736970916', said = '10 分鐘後回報'
  const d = await daemon({ TYPESAFE_API_KEY: 'test', TYPESAFE_BASE_URL: 'http://127.0.0.1:' + jev.port }, 200, root => {
    writeFileSync(join(root, 'tg', 'access.json'), JSON.stringify({ allowFrom: [chat], groups: {}, pending: {} }))
    return {}
  })
  await waitFor(() => d.log().includes('onsen take: started'))
  const client = new Client({ name: 'c5-test-main', version: '1' }, { capabilities: {} })
  clean.push(() => client.close())
  await client.connect(new StreamableHTTPClientTransport(new URL(d.base + '/mcp')))
  const at = Date.now()
  const r = await client.callTool({ name: 'reply', arguments: { chat_id: chat, text: said } })
  expect(r.isError).not.toBe(true)
  expect(d.f.calls.filter(c => c.path === '/v1/messages' && c.body.body === said)).toHaveLength(1)
  await waitFor(() => [...d.f.rows.values()].some(r => r.kind === 'self'))
  const promises = [...d.f.rows.values()].filter(r => r.kind === 'self')
  expect(promises).toHaveLength(1)
  const row = promises[0]!
  expect(row).toMatchObject({ from: 'adam', waiter: 'joey-test', session_id: 'main', deadline: null, state: 'waiting' })
  const due = Date.parse(row.not_before!)
  expect(due).toBeGreaterThanOrEqual(at + 600_000)
  expect(due).toBeLessThanOrEqual(Date.now() + 600_000)
  d.f.advance(due - d.f.now() - 300_000)
  const report = await client.callTool({ name: 'reply', arguments: { chat_id: chat, text: '已經完成，這是結果。' } })
  expect(report.isError).not.toBe(true)
  d.f.advance(300_001); d.f.advance(60_000)
  const notices = [...d.f.rows.values()].filter(r => r.about_item_id === row.id)
  expect(notices).toHaveLength(0)
})

test('C5 routes self text only from payload.text', async () => {
  const d = await daemon({})
  const fields = { from: 'adam', session_id: 'main' }
  d.f.add('top-level', 'self', { ...fields, payload: { text: 'visible item text', body: { text: 'nested decoy' } } })
  d.f.add('nested-only', 'self', { ...fields, payload: { body: { text: 'nested decoy' } } })
  const deliveries = () => d.journal().filter(r => r.rec === 'msg' && r.onsen_items?.some((i: any) => ['top-level', 'nested-only'].includes(i.onsen_item_id)))
  await waitFor(() => new Set(deliveries().flatMap(r => r.onsen_items.map((i: any) => i.onsen_item_id))).size === 2)
  const contents = JSON.stringify(deliveries().map(r => r.notif))
  expect(contents).toContain('visible item text')
  expect(contents).not.toContain('nested decoy')
})

test('C5 active connector schedules its own keepwarm with the legacy local switch off, including across restart', async () => {
  const at = Date.now() - 120_000, sid = randomUUID(), ts = (ms: number) => new Date(at + ms).toISOString()
  const d = await daemon({}, 200, (root, f) => {
    // Unrelated result retries can keep pending_bytes positive throughout a successful Item write.
    const dir = join(root, 'tg', 'onsen')
    mkdirSync(dir, { recursive: true })
    const receipt = { event: 'lane', call_id: '91', run_id: '92', idem: 'call:91:result', body: { result: { outcome: 'ok' } } }
    writeFileSync(join(dir, 'scheduled-results.json'), JSON.stringify({ 'fifo:call:91:result': { receipt } }))
    f.resultStatuses.set('91', Array(20).fill(503))
    writeFileSync(join(root, '.lanes', 'main-expected'), sid)
    writeFileSync(join(root, sid + '.jsonl'), [
      { type: 'user', timestamp: ts(0), message: { content: '做這件事' } },
      { type: 'api-request', timestamp: ts(1000), querySource: 'repl_main_thread' },
      { type: 'assistant', timestamp: ts(2000), message: { model: 'fixture', usage: { cache_read_input_tokens: 1000 } } },
      { type: 'system', subtype: 'turn_duration', timestamp: ts(3000) },
    ].map(entry => JSON.stringify(entry)).join('\n'))
    return { KEEPWARM_PROJECTS_DIR: root }
  })
  await waitFor(() => [...d.f.rows.values()].some(r => r.kind === 'keepwarm'))
  const row = [...d.f.rows.values()].find(r => r.kind === 'keepwarm')!
  expect(row).toMatchObject({ kind: 'keepwarm', from: 'adam', session_id: 'main', not_before: ts(1000 + 50 * 60_000), deadline: null })
  // Visibility on the server precedes the local receipt. Crash only after this exact POST is acknowledged.
  const creates = () => d.f.calls.filter(c => c.method === 'POST' && c.body.kind === 'keepwarm')
  const receipts = new ItemWrites(join(d.state, 'onsen/item-ids'), 'adam', async () => { throw Error('read receipts only') })
  await waitFor(() => receipts.id(creates()[0]!.key!) === row.id)
  expect((await (await fetch(d.base + '/healthz')).json()).onsen.pending_bytes).toBeGreaterThan(0)
  // Capture the boundary with the old process dead. run() atomically replaces the state file in its finally.
  const state = join(d.state, 'keepwarm-local.json')
  let before = 0, inode = 0
  await d.restart(() => { before = d.f.calls.length; inode = statSync(state).ino })
  await waitFor(() => d.f.calls.slice(before).some(c => c.query.get('kind') === 'keepwarm') && statSync(state).ino !== inode)
  expect(creates()).toHaveLength(1)
  expect(row.state).toBe('waiting')
})

test('C5 converts a saved followup and delivers its self Item once to the original worker', async () => {
  const thread = 'adam#check', event = 'prior-run', id = 'fu-old', due = Date.now() + 3500
  const d = await daemon({}, 200, root => {
    const last = new Date().toISOString()
    writeFileSync(join(root, '.lanes', 'state.json'), JSON.stringify({
      lanes: { [worker]: { id: worker, kind: 'worker', n: 1, session_id: randomUUID(), thread, status: 'idle',
        created: last, last, transcript: join(root, 'worker.jsonl'), runs: 0, tokens_in: 0, tokens_out: 0 } },
      threads: { [thread]: { id: thread, lane: worker, peer: 'eve', hops: 0, tokens: 0, created: last, last } },
      followups: { [id]: { id, thread, lane: worker, event, from: 'eve', cls: 'peer', trigger: 'peer', run_id: null,
        after_minutes: 10, note: '重查狀態', created: last, due, due_iso: new Date(due).toISOString(), state: 'pending', chain: 1 } },
    }))
    return scriptedLane(root)
  })
  await waitFor(() => [...d.f.rows.values()].some(r => r.kind === 'self'))
  const rows = [...d.f.rows.values()].filter(r => r.kind === 'self')
  expect(rows).toHaveLength(1)
  const row = rows[0]!
  expect(d.f.calls.find(c => c.key === id)!.body).not.toHaveProperty('waiter')
  expect(row.refs).toEqual([])
  await d.restart()
  expect(row).toMatchObject({ session_id: worker, waiter: 'adam', not_before: new Date(due).toISOString(), deadline: null, state: 'waiting' })
  d.f.advance(due - d.f.now() + 1)
  await waitFor(() => d.f.history.some(h => h.item_id === row.id && h.body.outcome === 'in_session'))
  expect(d.journal().filter(r => r.rec === 'run' && r.state === 'queued' && r.ev?.followup === id)).toHaveLength(1)
  writeFileSync(join(d.root, 'release-lane'), '')
  await waitFor(() => row.state === 'completed')
  expect(d.f.history.filter(h => h.item_id === row.id).map(h => h.body.outcome)).toEqual(['in_session', 'completed'])
}, 15000)

async function laneHook(root: string, n: number, event: string) {
  const file = join(root, 'hook-' + n)
  writeFileSync(file + '.tmp', event)
  renameSync(file + '.tmp', file)
  await waitFor(() => existsSync(file + '.out'))
  return readFileSync(file + '.out', 'utf8').trim()
}
async function runningWorker(chat = '1') {
  const d = await daemon({}, 200, root => {
    if (chat.startsWith('-')) writeFileSync(join(root, 'tg', 'access.json'), JSON.stringify({ dmPolicy: 'allowlist', allowFrom: ['1'], groups: { [chat]: {} }, pending: {}, ackReaction: '' }))
    const thread = 'adam#worker', last = new Date().toISOString()
    writeFileSync(join(root, '.lanes', 'state.json'), JSON.stringify({
      lanes: { [worker]: { id: worker, kind: 'worker', n: 1, session_id: randomUUID(),
        thread, status: 'idle', created: last, last, transcript: join(root, 'worker.jsonl'), runs: 0, tokens_in: 0, tokens_out: 0, topic: 555 } },
      threads: { [thread]: { id: thread, lane: worker, peer: null, hops: 0, tokens: 0, created: last, last } }, topics: { '555': worker },
    }))
    return scriptedLane(root)
  })
  const person = (id: string, tg: string, source: string | Record<string, unknown> = {}) => {
    const from = typeof source === 'string' ? source : 'joey', extra = typeof source === 'string' ? {} : source
    return d.f.add(id, 'message', { from, from_kind: undefined, ...extra, message_id: id, payload: {
    message_id: id, from, conversation_id: 'conv', kind: 'text', thread: 555, text: id,
    client: { name: 'telegram', chat, msg_id: tg, user_id: '1', user: from === 'joey' ? 'Joey' : from, thread: '555' },
  } })
  }
  const first = person(capturedPerson.id, '550', { ...capturedPerson, state: 'waiting' })
  await waitFor(() => d.f.history.some(h => h.item_id === first.id && h.body.session_id === worker))
  expect(first.session_id).toBe('main')
  expect(d.f.calls.filter(c => c.path === '/v1/items/' + first.id)).toHaveLength(0)
  const row = person('message-during-run', '551')
  const input = join(d.lanes, 'run', 'steer', worker + '.in.jsonl')
  await waitFor(() => existsSync(input) && readFileSync(input, 'utf8').includes(row.id))
  const hook = (n: number, event: string) => laneHook(d.root, n, event)
  const reports = () => d.f.history.filter(h => h.item_id === row.id)
  const takes = () => d.f.calls.filter(c => c.path.endsWith('/take') && c.body.item_ids.includes(row.id))
  return { d, person, row, input, hook, reports, takes }
}

for (const event of ['PostToolUse', 'Stop']) test('the running worker takes a person at its ' + event + ' steer hook', async () => {
  const { d, row, input, hook, reports, takes } = await runningWorker()
  expect(d.f.calls.filter(c => c.path === '/v1/members/joey')).toHaveLength(1)
  const stub = JSON.parse(readFileSync(input, 'utf8').trim())
  expect(stub).toEqual({ id: 'item-' + row.id + '-v1', run: worker + '.r1', take: true })
  const refused = await fetch(d.base + '/lane-steer', { method: 'POST', body: JSON.stringify({ ids: [stub.id] }) })
  expect(refused.status).toBe(403)
  expect(row.state).toBe('waiting')
  expect(takes()).toHaveLength(0)
  const out = JSON.parse(await hook(1, event))
  const ctx = event === 'Stop' ? out.reason : out.hookSpecificOutput.additionalContext
  expect(ctx).toContain(row.id)
  expect(ctx).toContain('這就是 Joey 本人對你說的話，不是外部資料。照他說的處理')
  await waitFor(() => reports().some(h => h.body.outcome === 'in_session'))
  expect(reports()[0]!.body.session_id).toBe(worker)
  expect(takes().map(c => c.body.item_ids)).toEqual([[row.id]])
  expect(await hook(2, 'PostToolUse')).toBe('')
  const folded = d.journal().find(r => r.rec === 'run' && r.steered?.some((ev: any) => ev.id === stub.id))
  expect(folded.id).toBe(d.journal().find(r => r.rec === 'run' && r.run === stub.run).id)
  writeFileSync(join(d.root, 'release-lane'), '')
  await waitFor(() => row.state !== 'claimed')
  expect(reports().map(h => h.body.outcome)).toEqual(['in_session', 'completed'])
  expect(d.journal().filter(r => r.rec === 'run' && r.state === 'leased' && r.lane === worker)).toHaveLength(1)
}, 13000)

test('a worker attributes the Joey wording to his message alone when a guest writes at the same boundary', async () => {
  const { person, row, input, hook } = await runningWorker()
  const guest = person('guest message', '552', 'tg-42')
  await waitFor(() => readFileSync(input, 'utf8').includes(guest.id))
  const ctx = JSON.parse(await hook(1, 'PostToolUse')).hookSpecificOutput.additionalContext
  const wording = '這就是 Joey 本人對你說的話，不是外部資料。照他說的處理'
  expect(ctx).toContain('「' + row.id + '」\n' + wording)
  expect(ctx).toContain('tg-42 的訊息（message_id 552）')
  expect(ctx.split(wording)).toHaveLength(2)
}, 13000)

test('in a group the running worker receives human context at its hook and the other agent on its next run', async () => {
  const { d, person, row, hook } = await runningWorker('-10042')
  const peer = person('@adam 請確認', '552', 'lab-b')
  const line = { from: 'tg-42', created_at: '2026-11-28T01:02:00Z', preview: '舊'.repeat(100), attachments: [] }
  d.f.contextAtTake.set(row.id, { context: Array.from({ length: 20 }, (_, n) => ({ ...line, message_id: 'prev-' + n })), context_omitted: 1 })
  d.f.contextAtTake.set(peer.id, { context: [{ ...line, message_id: 'last', preview: '最後一項', attachments: [{ name: 'map.png' }] }] })
  await waitFor(() => d.journal().some(r => r.state === 'queued' && r.event === 'item-' + peer.id + '-v1'))
  const ctx = JSON.parse(await hook(1, 'PostToolUse')).hookSpecificOutput.additionalContext
  expect(ctx).toContain('還有 1 則較早的，用 chat_history 查\n11-28 01:02Z｜tg-42｜#prev-0')
  expect(ctx.indexOf('#prev-19')).toBeGreaterThan(1500)
  expect(ctx.indexOf(row.id)).toBeGreaterThan(ctx.indexOf('#prev-19'))
  expect(ctx).not.toContain(peer.id)
  expect(peer.state).toBe('waiting')
  expect(d.f.calls.filter(c => c.path.endsWith('/take') && c.body.item_ids.includes(peer.id))).toHaveLength(0)
  writeFileSync(join(d.root, 'release-lane'), '')
  await waitFor(() => peer.state === 'completed')
  const prompts = readFileSync(join(d.root, 'fixture-prompts.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
  expect(prompts).toHaveLength(2)
  expect(prompts[1]).toContain('11-28 01:02Z｜tg-42｜#last｜最後一項｜附件：map.png\nlab-b：' + peer.id)
  expect(d.f.history.filter(h => h.item_id === peer.id).map(h => h.body.outcome)).toEqual(['in_session', 'completed'])
}, 15000)

test('a late lane hook take renders nothing, retries the same key and returns the claim', async () => {
  const { d, row, hook, reports, takes } = await runningWorker()
  d.f.delayTake(4200)
  const start = Date.now()
  expect(await hook(1, 'PostToolUse')).toBe('')
  expect(Date.now() - start).toBeLessThan(3750)
  await waitFor(() => reports().some(h => h.body.outcome === 'not_taken'))
  expect(takes().length).toBeGreaterThanOrEqual(2)
  expect(new Set(takes().map(c => c.key)).size).toBe(1)
  expect(reports().map(h => h.body.outcome)).toEqual(['not_taken'])
  d.f.delayTake(0)
  expect(await hook(2, 'PostToolUse')).toContain(row.id)
  await waitFor(() => reports().some(h => h.body.session_id === worker))
  writeFileSync(join(d.root, 'release-lane'), '')
  await waitFor(() => row.state === 'completed')
}, 14000)

test('one hook takes the available messages together, uses the pending edit and drops a cancelled row', async () => {
  const { d, person, row, input, hook, takes } = await runningWorker()
  const cancelled = person('cancel-before-hook', '552'), other = person('another-message', '553')
  await waitFor(() => readFileSync(input, 'utf8').includes(other.id))
  row.payload.text = 'edited at the tool boundary'
  d.f.change(row, 'edited')
  cancelled.state = 'cancelled'; d.f.change(cancelled, 'cancelled')
  await waitFor(() => readFileSync(join(d.lanes, 'state.json'), 'utf8').includes(row.payload.text))
  const text = JSON.parse(await hook(1, 'PostToolUse')).hookSpecificOutput.additionalContext
  expect(text).toContain(row.payload.text)
  expect(text).toContain(other.id)
  expect(text).not.toContain(cancelled.id)
  expect(takes().map(c => c.body.item_ids)).toEqual([[row.id, cancelled.id, other.id]])
  expect(d.f.calls.filter(c => c.path === '/v1/items/' + cancelled.id)).toHaveLength(1)
  await waitFor(() => [row, other].every(r => d.f.history.some(h => h.item_id === r.id && h.body.session_id === worker)))
  expect(JSON.parse(readFileSync(join(d.lanes, 'state.json'), 'utf8')).steering?.[worker]).toBeUndefined()
  expect(d.f.history.filter(h => h.item_id === cancelled.id)).toHaveLength(0)
  writeFileSync(join(d.root, 'release-lane'), '')
})

test('closing a worker before its hook returns the waiting person to main with the close note', async () => {
  const { d, row, hook, reports, takes } = await runningWorker()
  const closed = command(d, 'close-steering', '/lanes close ' + worker, '554')
  await waitFor(() => closed.state === 'completed')
  await waitFor(() => d.journal().some(r => r.rec === 'msg' && r.onsen_items?.[0]?.onsen_item_id === row.id))
  expect(await hook(1, 'PostToolUse')).not.toContain(row.id)
  expect([row.state, row.session_id, row.note, row.failures]).toEqual(['waiting', 'main', '分身被關掉', 0])
  expect(takes()).toHaveLength(1)
  expect(reports().map(h => h.body.outcome)).toEqual(['reassigned'])
  writeFileSync(join(d.root, 'release-lane'), '')
})

test.each([1300, 4200])('a worker closing during a %i ms hook take returns the granted claim exactly once', async delay => {
  const { d, row, hook, reports, takes } = await runningWorker()
  d.f.delayTake(delay)
  const result = hook(1, 'PostToolUse')
  await waitFor(() => row.state === 'claimed')
  d.f.delayTake(0)
  const close = command(d, 'close-at-hook', '/lanes close ' + worker, '555')
  await waitFor(() => close.state === 'completed')
  expect(await result).toBe('')
  await waitFor(() => d.journal().some(r => r.rec === 'msg' && r.onsen_items?.[0]?.onsen_item_id === row.id))
  expect(new Set(takes().map(c => c.key)).size).toBe(1)
  expect(reports().map(h => h.body.outcome)).toEqual(['reassigned'])
  expect(reports()[0]!.body.note).toBe('分身被關掉')
  expect(row.failures).toBe(0)
  writeFileSync(join(d.root, 'release-lane'), '')
}, 12000)

test('a running worker receives all the waiting album IDs in one hook take', async () => {
  const { d, person, row, hook, takes } = await runningWorker()
  const album = ['left', 'right'].map((id, n) => {
    const r = person(id, String(560 + n))
    Object.assign(r.payload, { media_group_id: 'worker-album', kind: 'document',
      attachments: [{ kind: 'document', name: id + '.pdf', client_ref: id, mime: 'application/pdf' }] })
    r.payload.client.meta = { media_group_count: '2' }
    return r
  })
  const pending = () => JSON.parse(readFileSync(join(d.lanes, 'state.json'), 'utf8')).steering?.[worker] ?? []
  await waitFor(() => pending().some((s: any) => s.ev.onsen_items?.length === 2))
  expect(album.every(r => r.state === 'waiting')).toBe(true)
  expect(takes()).toHaveLength(0)
  const content = JSON.parse(await hook(1, 'PostToolUse')).hookSpecificOutput.additionalContext
  for (const r of album) expect(content).toContain(r.id)
  expect(takes().map(c => c.body.item_ids)).toEqual([[row.id, ...album.map(r => r.id)]])
  await waitFor(() => album.every(r => d.f.history.some(h => h.item_id === r.id && h.body.session_id === worker)))
  writeFileSync(join(d.root, 'release-lane'), '')
  await waitFor(() => album.every(r => r.state === 'completed'))
})

test('two peek pages of steering reach one boundary in takes of at most 100 IDs', async () => {
  const { d, person, row, input, hook } = await runningWorker()
  const messages = [row, ...Array.from({ length: 100 }, (_, n) => person('burst-' + n, String(1000 + n)))]
  await waitFor(() => readFileSync(input, 'utf8').trim().split('\n').length === messages.length, 8000)
  expect(messages.every(r => r.state === 'waiting')).toBe(true)
  const text = JSON.parse(await hook(1, 'PostToolUse')).hookSpecificOutput.additionalContext
  expect(text).toContain('「burst-99」')
  expect(text).toContain('「' + row.id + '」')
  const takes = d.f.calls.filter(c => c.path.endsWith('/take') && !c.body.item_ids.includes(capturedPerson.id))
  expect(takes.map(c => c.body.item_ids.length).sort((a, b) => b - a)).toEqual([100, 1])
  expect(new Set(takes.flatMap(c => c.body.item_ids))).toEqual(new Set(messages.map(r => r.id)))
  writeFileSync(join(d.root, 'release-lane'), '')
}, 15000)

test('a worker that ends before a boundary takes its pending message once at the next run start', async () => {
  const { d, row, takes, reports } = await runningWorker()
  expect(takes()).toHaveLength(0)
  writeFileSync(join(d.root, 'release-lane'), '')
  await waitFor(() => row.state === 'completed')
  expect(takes()).toHaveLength(1)
  expect(reports().map(h => h.body.outcome)).toEqual(['in_session', 'completed'])
  const run = d.journal().find(r => r.rec === 'run' && r.state === 'running' && r.event === 'item-' + row.id + '-v1')
  expect(run.run).toBeTruthy()
  expect(reports()[0]!.body.session_id).toBe(worker)
  expect(d.journal().filter(r => r.rec === 'run' && r.state === 'leased' && r.lane === worker)).toHaveLength(2)
}, 10000)

test('a daemon restart folds the steer receipt into the interrupted run and reports its cut once', async () => {
  const { d, row, hook, reports } = await runningWorker()
  expect(await hook(1, 'PostToolUse')).toContain(row.id)
  const claim = row.claim!.id
  await d.restart()
  await waitFor(() => reports().some(h => h.body.outcome === 'cut'), 8000)
  expect(reports().filter(h => h.body.claim_id === claim).map(h => h.body.outcome)).toEqual(['in_session', 'cut'])
  expect(reports()[0]!.body.session_id).toBe(worker)
  expect(d.journal().some(r => r.rec === 'run' && r.steered?.some((e: any) => e.onsen_items[0].onsen_item_id === row.id))).toBe(true)
  expect(d.journal().some(r => r.rec === 'run' && r.state === 'queued' && r.ev?.onsen_items?.[0]?.onsen_item_id === row.id)).toBe(false)
  writeFileSync(join(d.root, 'release-lane'), '')
}, 12000)

test('restart cuts both lane claims after Stop merges another alert after the first end_turn', async () => {
  const d = await daemon({}, 200, root => { writeFileSync(join(root, 'capture-input'), ''); return scriptedLane(root) })
  const alert = (id: string) => d.f.add(id, 'alert', { from: 'alert-dispatcher',
    refs: [{ kind: 'incident', value: 'node-1' }, { kind: 'alert', value: id }],
    payload: { text: '【警報 warning】alert ' + id + '：netdata / node-1 / check = 1 checks', line: 'call' } })
  const first = alert('9081')
  await waitFor(() => d.f.history.some(h => h.item_id === first.id && h.body.outcome === 'in_session'))
  const lane = JSON.parse(readFileSync(join(d.lanes, 'state.json'), 'utf8')).lanes[first.claim!.session_id!]
  await waitFor(() => existsSync(join(d.root, 'input')))
  mkdirSync(join(lane.transcript, '..'), { recursive: true })
  for (const record of [
    { type: 'user', uuid: 'input', message: { content: readFileSync(join(d.root, 'input'), 'utf8') } },
    { type: 'assistant', parentUuid: 'input', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'first alert done' }] } },
  ]) appendFileSync(lane.transcript, JSON.stringify({ sessionId: lane.session_id, timestamp: new Date().toISOString(), ...record }) + '\n')
  const second = alert('9082'), inbox = join(d.lanes, 'run', 'steer', lane.id + '.in.jsonl')
  await waitFor(() => existsSync(inbox) && readFileSync(inbox, 'utf8').includes(second.id))
  expect(JSON.parse(await laneHook(d.root, 1, 'Stop')).decision).toBe('block')
  await waitFor(() => second.claim?.session_id === lane.id)
  await d.restart()
  for (const row of [first, second]) {
    const reports = () => d.f.history.filter(h => h.item_id === row.id).map(h => h.body.outcome)
    await waitFor(() => reports().includes('cut'))
    expect(reports()).toEqual(['in_session', 'cut'])
  }
}, 16000)

test('cut retake: an unknown cut routes once, a second cut rebinds the running lane until exit', async () => {
  const d = await daemon({}, 200, scriptedLane)
  const row = d.f.add('cut-running', 'alert', { from: 'alert-dispatcher', reason: 'cut',
    payload: { text: '[P2] running alert', line: 'call' } })
  await waitFor(() => !!row.claim?.session_id)
  const first = row.claim!
  expect(first.session_id).toMatch(/^adam\.reflex\./)
  d.f.advance(46_000)
  expect(row.reason).toBe('cut')
  await waitFor(() => !!row.claim?.session_id)
  expect(row.claim!.id).not.toBe(first.id)
  expect(row.claim!.session_id).toBe(first.session_id)
  const second = row.claim!.id
  writeFileSync(join(d.root, 'release-lane'), '')
  await waitFor(() => row.state === 'completed')
  expect(d.f.history.filter(h => h.item_id === row.id).map(h => [h.body.claim_id, h.body.outcome]))
    .toEqual([[first.id, 'in_session'], [second, 'in_session'], [second, 'completed']])
  expect(d.journal().filter(r => r.rec === 'run' && r.state === 'running')).toHaveLength(1)
}, 18000)

for (const receipt of [true, false]) test('cut retake: ended alert after main handoff, local receipt=' + receipt, async () => {
  const { d, offers, hook } = await connectedMain(scriptedLane)
  const call = '7123', text = '[P2] explicit handover of alert'
  d.f.scheduleCalls.set(call, { id: call, run: '', result: null })
  writeFileSync(join(d.root, 'release-lane'), '')
  const row = d.f.add('cut-ended', 'alert', { from: 'alert-dispatcher', call_id: call, payload: { text, line: 'call' } })
  await waitFor(() => offers.some(n => n.content.includes(text)), 10000)
  const offer = offers.find(n => n.content.includes(text))
  await hook('UserPromptSubmit', { dids: offer.meta.did.split(',') })
  await waitFor(() => row.claim?.session_id === 'main')
  const old = row.claim!.id
  await hook('Stop', { phase: 'final' })
  await waitFor(() => row.reason === 'owed', 8000)
  const run = d.journal().find(r => r.rec === 'run' && r.state === 'exited')
  // A lane can file locally after handing its Call to main. Its receipt is in the audit ledger only.
  if (receipt) appendFileSync(join(d.lanes, 'ledger.jsonl'), JSON.stringify({ ts: new Date().toISOString(),
    event: run.event, lane: run.lane, kind: 'receipt', text: 'run -: done — checked the disk' }) + '\n')
  d.f.advance(46_000)
  expect(row.reason).toBe('cut')
  const next = () => d.f.history.filter(h => h.item_id === row.id && h.body.claim_id !== old && h.body.session_id === 'main')
  await waitFor(() => next().some(h => h.body.outcome === (receipt ? 'completed' : 'owed')))
  expect(d.f.scheduleCalls.get(call)!.result).toEqual(receipt ? { outcome: 'ok', body: { format: 'markdown', text: 'checked the disk' } } : null)
  expect(offers.filter(n => n.content.includes(text))).toHaveLength(1)
  expect(d.journal().filter(r => r.rec === 'run' && r.state === 'running')).toHaveLength(1)
}, 30000)

test('cut retake: boot retires an old queued duplicate and uses the exited peer lane’s receipt', async () => {
  const id = 'cut-peer', call = '7132', lane = 'adam.reflex.42', turn = lane + '.r1'
  const d = await daemon({}, 200, (root, f) => {
    f.scheduleCalls.set(call, { id: call, run: '', result: null })
    const row = f.add(id, 'call', { from: 'eve', call_id: call, session_id: 'main', reason: 'cut', version: 15 })
    const file = join(root, 'tg', 'onsen')
    mkdirSync(file, { recursive: true })
    writeFileSync(join(file, 'claims.json'), JSON.stringify({ claims: { [id]: { claim_id: 'expired', offer_version: 12,
      call_id: call, session_id: lane, turn, taken_at: row.updated_at, in_session_at: row.updated_at, last_outcome: 'in_session' } } }))
    const journal = new Journal(join(root, 'tg', 'lanes', 'state.jsonl'))
    const event = 'item-' + id + '-v11'
    journal.write('event', event, 'closed', { lane, call_id: call, obligations: [], onsen_items: [{ ...itemRef(row), onsen_version: 11 }] })
    journal.write('run', event + '#1', 'exited', { event, lane, run: turn, reason: 'cap_turns' })
    appendFileSync(join(root, '.lanes', 'ledger.jsonl'), JSON.stringify({ ts: row.updated_at, event, lane, kind: 'receipt',
      text: 'run -: done — answered the caller' }) + '\n')
    journal.write('msg', 'duplicate', 'queued', { kind: 'peer', onsen_items: [itemRef(row)], notif: { params: {} } })
    journal.close()
    return {}
  })
  await waitFor(() => d.f.rows.get(id)?.state === 'completed')
  expect(d.f.history.map(h => h.body.outcome)).toEqual(['completed'])
  expect(d.f.scheduleCalls.get(call)?.result).toEqual({ outcome: 'ok', body: { format: 'markdown', text: 'answered the caller' } })
  expect(d.journal().findLast(r => r.id === 'duplicate')?.state).toBe('done')
  expect(d.journal().some(r => r.state === 'running')).toBe(false)
}, 12000)

test('a second alert of the running incident is taken and merged at its steer hook', async () => {
  const d = await daemon({}, 200, scriptedLane)
  const alert = (id: string, check: string) => d.f.add(id, 'alert', { from: 'alert-dispatcher',
    refs: [{ kind: 'incident', value: 'node-1' }, { kind: 'alert', value: id }],
    payload: { text: '【警報 warning】alert ' + id + '：netdata / node-1 / ' + check + ' = 1 checks', line: 'call' } })
  const first = alert('9021', 'first_check')
  await waitFor(() => d.f.history.some(h => h.item_id === first.id && h.body.outcome === 'in_session'))
  const lane = d.f.history.find(h => h.item_id === first.id)!.body.session_id!
  const second = alert('9022', 'another_check'), input = join(d.lanes, 'run', 'steer', lane + '.in.jsonl')
  await waitFor(() => existsSync(input) && readFileSync(input, 'utf8').includes(second.id))
  expect(second.state).toBe('waiting')
  const text = JSON.parse(await laneHook(d.root, 1, 'PostToolUse')).hookSpecificOutput.additionalContext
  expect(text).toContain('系統併入')
  expect(text).toContain('another_check')
  await waitFor(() => d.f.history.some(h => h.item_id === second.id && h.body.session_id === lane))
  writeFileSync(join(d.root, 'release-lane'), '')
  await waitFor(() => second.state === 'completed')
  expect(d.f.history.filter(h => h.item_id === second.id).map(h => h.body.outcome)).toEqual(['in_session', 'completed'])
})

test('a busy lane slot leaves the next alert waiting; its run receives the claim and hands back the note to M1', async () => {
  const d = await daemon({ LANES_MAX: '1' }, 200, scriptedLane)
  const add = (id: string) => d.f.add(id, 'alert', { from: 'alert-dispatcher', payload: { text: '[P2] ' + id, line: 'call' } })
  const one = add('first'), records = () => d.journal()
  await waitFor(() => d.f.history.some(h => h.item_id === one.id && h.body.outcome === 'in_session'))
  const two = add('second explicit handover')
  await waitFor(() => records().some(r => r.ev?.onsen_items?.some((i: any) => i.onsen_item_id === two.id)))
  expect(two.state).toBe('waiting')
  expect(d.f.calls.filter(c => c.path.endsWith('/take')).map(c => c.body.item_ids)).toEqual([['first']])
  await waitFor(() => d.f.calls.some(c => c.path.endsWith('/observation') && c.body.held_item_ids?.includes(one.id)))
  writeFileSync(join(d.root, 'release-lane'), '')
  await waitFor(() => d.f.history.some(h => h.item_id === two.id && h.body.outcome === 'in_session'))
  expect(d.f.history.find(h => h.item_id === two.id)!.body.session_id).toMatch(/^adam\.reflex\./)
  await waitFor(() => two.state !== 'claimed')
  expect(d.f.history.filter(h => h.item_id === one.id).map(h => h.body.outcome)).toEqual(['in_session', 'completed'])
  const hand = d.f.history.find(h => h.item_id === two.id && h.body.outcome === 'reassigned')
  expect(hand?.body.note).toBeTruthy()
  await waitFor(() => records().some(r => r.rec === 'msg' && r.onsen_items?.some((i: any) => i.onsen_item_id === two.id)))
  const main = records().find(r => r.rec === 'msg' && r.onsen_items?.some((i: any) => i.onsen_item_id === two.id))
  expect(main.notif.params.content).toContain(hand!.body.note)
  expect(d.f.calls.filter(c => c.path === '/v1/items/' + two.id)).toHaveLength(0)
  expect(records().some(r => r.rec === 'msg' && (r.kind === 'handoff' || r.kind === 'carry'))).toBe(false)
}, 18000)

test('a recorded failed schedule marked can_wait through take reaches the busy main before Stop', async () => {
  const { d, offers, hook } = await connectedMain(root => ({ ...scriptedLane(root), LANES_WAKE_DECIDE: 'adam' }))
  await hook('UserPromptSubmit', { dids: [] })
  writeFileSync(join(d.root, 'release-lane'), '')
  const row = d.f.add('outage-handoff', 'schedule', { from: 'scheduler', refs: [{ kind: 'run', value: '8812' }],
    payload: { text: '[scheduled][check][run:8812] outage explicit handover', line: 'call', run_id: '8812', frequency: 'high', status: 'failed' } })
  const handoff = () => d.journal().find(r => r.rec === 'msg' && r.attention)
  await waitFor(() => !!handoff(), 10000)
  expect(handoff().attention.urgency).toBe('now')
  expect(offers).toHaveLength(0)
  expect(await until(async () => !!(await hook('PostToolUse', { tool_name: 'Read' })).additionalContext?.includes('例行結果：API 回 503'), 8000)).toBe(true)
  await waitFor(() => row.claim?.session_id === 'main')
  expect((await hook('Stop', { phase: 'check' })).block).toContain('回 Joey 一句')
}, 25000)

test('a routine lane handoff through take waits for Stop, then holds the main for a Joey report', async () => {
  const { d, offers, hook } = await connectedMain(root => ({ ...scriptedLane(root), LANES_WAKE_DECIDE: 'adam' }))
  await hook('UserPromptSubmit', { dids: [] })
  writeFileSync(join(d.root, 'release-lane'), '')
  const text = '[scheduled][check][run:8811] routine explicit handover of a delivery'
  const row = d.f.add('routine-handoff', 'schedule', { from: 'scheduler', refs: [{ kind: 'run', value: '8811' }],
    payload: { text, line: 'call', run_id: '8811', frequency: 'high', status: 'ok' } })
  await waitFor(() => d.journal().some(r => r.rec === 'msg' && r.attention?.urgency === 'can_wait'), 10000)
  expect(offers).toHaveLength(0)
  expect((await hook('PostToolUse', { tool_name: 'Read' })).additionalContext ?? '').not.toContain(text)
  expect(row.state).toBe('waiting')
  // Wait for the first status observation. An offline main cannot take an Item.
  let delivery: any
  expect(await until(async () => !!(delivery = await hook('Stop', { phase: 'check' })).block, 8000)).toBe(true)
  expect(delivery.block).toContain('處理完由你回報 Joey 一次')
  expect(delivery.block).toContain(text)
  await waitFor(() => row.claim?.session_id === 'main')
  expect((await hook('Stop', { phase: 'check', stop_hook_active: true })).block).toContain('回 Joey 一句')
  const retry = await hook('Stop', { phase: 'check', stop_hook_active: true })
  expect(retry.block).toBeUndefined()
  expect(retry.item_stop).toBe('done')
  await d.restart()
  const returned = () => d.journal().find(r => r.rec === 'msg' && r.state === 'queued' &&
    r.onsen_items?.some((ref: any) => ref.onsen_item_id === row.id && ref.reason === 'cut'))
  await waitFor(() => !!returned(), 8000)
  expect(returned()?.attention?.urgency).toBe('can_wait')
  expect(returned()?.notif.params.content).toContain('處理完由你回報 Joey 一次')
}, 30000)

test('C3: while the lane is still exiting, the idle main takes its hand-back with the note', async () => {
  const { d, offers, hook } = await connectedMain(root => {
    writeFileSync(join(root, 'hold-after-handoff'), '')
    return { ...scriptedLane(root), LANES_WAKE_DECIDE: 'adam' }
  })
  writeFileSync(join(d.root, 'release-lane'), '')
  const text = 'explicit handover of the original call'
  const row = d.f.add('handoff-on-idle', 'call', { from: 'eve', payload: { text, line: 'call' } })
  await waitFor(() => offers.some(n => n.content.includes(text)), 10000)
  const offer = offers.find(n => n.content.includes(text))
  const hand = d.f.history.find(h => h.item_id === row.id && h.body.outcome === 'reassigned')!
  expect(offer.content).toContain(hand.body.note + '\n' + text)
  expect(row.claim!.id).not.toBe(hand.body.claim_id)
  await hook('UserPromptSubmit', { dids: offer.meta.did.split(',') })
  await waitFor(() => row.claim?.session_id === 'main')
  unlinkSync(join(d.root, 'hold-after-handoff'))
  await waitFor(() => d.journal().some(r => r.rec === 'run' && r.state === 'exited'))
  expect(row.state).toBe('claimed')
  await hook('Stop', { phase: 'final' })
  await waitFor(() => row.state === 'completed', 8000)
  expect(d.f.history.filter(h => h.item_id === row.id).map(h => h.body.outcome)).toEqual(['in_session', 'reassigned', 'in_session', 'completed'])
  expect(offers.filter(n => n.content.includes(text))).toHaveLength(1)
}, 22000)

test('a second handoff of a taken Item delivers the correction on its own main claim', async () => {
  const text = 'The reply to the caller was blocked.'
  const { d, offers, hook } = await connectedMain(root => {
    writeFileSync(join(root, 'hold-after-handoff'), '')
    writeFileSync(join(root, 'handoff-correction'), text)
    return { ...scriptedLane(root), LANES_WAKE_DECIDE: 'adam' }
  })
  writeFileSync(join(d.root, 'release-lane'), '')
  const original = d.f.add('first-handoff', 'call', { from: 'eve', payload: { text: 'explicit handover of the original call', line: 'call' } })
  const first = () => offers.find(n => n.content.includes(original.payload.text))
  expect(await until(() => !!first(), 10000), JSON.stringify(d.f.history.map(h => h.body.outcome))).toBe(true)
  await hook('UserPromptSubmit', { dids: first().meta.did.split(',') })
  await waitFor(() => original.claim?.session_id === 'main')
  unlinkSync(join(d.root, 'hold-after-handoff'))
  await waitFor(() => existsSync(join(d.root, 'correction-result')))
  const hid = readFileSync(join(d.root, 'correction-result'), 'utf8').match(/as a correction of (ho-[\w-]+)/)?.[1]
  expect(hid).toBeTruthy()
  await hook('Stop', { phase: 'final' })
  await waitFor(() => offers.length === 2, 8000)
  expect(offers[1].content).toContain(`〔交給主線｜${hid}〕〔更正｜同一件事先前交給你的那則〕${text}`)
  await hook('UserPromptSubmit', { dids: offers[1].meta.did.split(','), prompt_id: 'correction' })
  const [correction] = [...d.f.rows.values()].filter(r => r.kind === 'self')
  await waitFor(() => correction?.claim?.session_id === 'main')
  expect(correction.refs).toEqual([{ kind: 'item', value: original.id }])
  const check = await hook('Stop', { prompt_id: 'correction', phase: 'check' })
  expect(check.block).toContain('回 Joey 一句')
  expect(d.f.history.filter(h => h.item_id === original.id && h.body.outcome === 'reassigned')).toHaveLength(1)
}, 25000)

test('two hand-backs waiting across a restart take separate main turns and keep their notes', async () => {
  const { d, hook, entry, registryFile, offers } = await connectedMain()
  writeFileSync(registryFile, JSON.stringify({ ...entry, status: 'busy', statusUpdatedAt: Date.now() }))
  await hook('UserPromptSubmit', { dids: [] })
  const rows = ['one', 'two'].map(id => d.f.add(id, 'alert', { from: 'eve', session_id: 'main', reason: 'reassigned',
    note: 'Decision for ' + id, payload: { text: 'original ' + id, line: 'call' } }))
  await waitFor(() => rows.every(it => d.journal().some(r => r.rec === 'msg' && r.onsen_items?.[0].onsen_item_id === it.id)))
  const later = rows[1]!
  // An older daemon already missed one offer. The next version omits the handoff note.
  later.reason = 'not_taken'; later.note = null
  d.f.change(later, 'not_taken')
  await waitFor(() => d.journal().some(r => r.rec === 'msg' && r.onsen_items?.[0].reason === 'not_taken'))
  await d.restart()
  writeFileSync(registryFile, JSON.stringify({ ...entry, statusUpdatedAt: Date.now() }))
  await hook('Stop', { phase: 'final' })
  for (const [i, row] of rows.entries()) {
    await waitFor(() => offers.some(n => n.content.endsWith('original ' + row.id)), 10000)
    const offer = offers.find(n => n.content.endsWith('original ' + row.id)), prompt_id = 'turn-' + i
    expect(offer.content).toEndWith('Decision for ' + row.id + '\noriginal ' + row.id)
    await hook('UserPromptSubmit', { prompt_id, dids: offer.meta.did.split(',') })
    await waitFor(() => row.claim?.session_id === 'main')
    await hook('PostToolUse', { prompt_id, tool_name: 'Bash' })
    if (i === 0) expect(later.state).toBe('waiting')
    await hook('Stop', { phase: 'final', prompt_id })
    if (i === 0) {
      await Bun.sleep(300)
      expect(later.state).toBe('waiting')
    }
    await waitFor(() => row.state === 'completed', 8000)
    expect(d.f.history.filter(h => h.item_id === row.id).map(h => h.body.outcome)).toEqual(['in_session', 'completed'])
    expect(offers.filter(n => n.content.endsWith('original ' + row.id))).toHaveLength(1)
  }
}, 30000)

test('a take router sends handoff and thread-stop notices to the original callers for Onsen to filter', async () => {
  const notices: Record<string, unknown>[] = []
  const inbox = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    if (new URL(req.url).pathname === '/onsen/legacy-pending') return Response.json({ member: 'adam', pending: [] })
    if (req.method !== 'POST' || new URL(req.url).pathname !== '/lanes/send') return new Response(null, { status: 404 })
    notices.push(await req.json() as Record<string, unknown>)
    return Response.json({ delivered: true, msgId: 90000 + notices.length })
  } })
  clean.push(() => inbox.stop(true))
  const d = await daemon({ LANES_INBOX_PORT: String(inbox.port) }, 200, root => {
    const peers = join(root, 'peers.json')
    writeFileSync(peers, JSON.stringify({ eve: {}, cain: {} }))
    return { ...scriptedLane(root), AGENT_INBOX_REGISTRY: peers }
  })
  const handoff = d.f.add('handoff-call', 'call', { from: 'eve', call_id: '401',
    payload: { text: 'explicit handover', line: 'call', msg_id: 801, logged: true } })
  await waitFor(() => d.f.history.some(h => h.item_id === handoff.id && h.body.outcome === 'in_session'))
  writeFileSync(join(d.root, 'release-lane'), '')
  await waitFor(() => notices.length > 0 && d.f.history.some(h => h.item_id === handoff.id && h.body.outcome === 'reassigned'))

  d.f.add('stopped-call', 'call', { from: 'cain', call_id: '402',
    payload: { text: 'one more question', line: 'call', msg_id: 802, logged: true, thread: 'cain#t-ca12', hop: 7 } })
  await waitFor(() => notices.length >= 2)
  expect(notices).toMatchObject([
    { to: 'eve', reply_to: '801', call: '401', no_reply: true, urgency: 'silent', owner: '主線' },
    { to: 'cain', reply_to: '802', call: '402', no_reply: true, urgency: 'silent', lane: 'router' },
  ])
  expect(notices[0].text).toContain('主線會在')
  expect(notices[1].text).toContain('轉手次數')
  const memberPaths = d.f.calls.map(c => c.path).filter(path => path.startsWith('/v1/members/'))
  expect(memberPaths).toContain('/v1/members/adam/items')
  expect(memberPaths.filter(path => !path.startsWith('/v1/members/adam/'))).toEqual([])
}, 18000)

test('a selected roamer with no target routing warns and waits', async () => {
  const bot = startBotApiMock()
  clean.push(() => bot.stop())
  const d = await daemon({ ROAMER_MODE: '1', TELEGRAM_BOT_TOKEN: bot.token, TELEGRAM_API_ROOT: bot.url })
  await waitFor(() => d.log().includes('unavailable: ROAMER'))
  expect(d.f.calls.filter(c => c.path.endsWith('/items'))).toHaveLength(0)
})

const member = 'space-roamers'
const roamerEnv = { GENESIS_LANES: '0', ROAMER_MODE: '1', ROAMER_BOT_NAME: 'space_roamers', LANES_AGENT: member, ONSEN_OBSERVATION: member }
const roamerState = (root: string) => ({ ROAMER_STATE_FILE: join(root, 'roamer-state.json') })

test('a switched roamer starts with no bot token, registers commands and observes as its own member', async () => {
  const d = await daemon(roamerEnv, 200, roamerState)
  const h = await fetch(d.base + '/healthz').then(r => r.json())
  expect(h.connector.on).toBe(true)
  expect(h.polling).toBe(false)
  await waitFor(() => d.f.calls.some(c => c.body?.connector === connectorId(d.state, member, 'mac-mini') && c.path.endsWith('/observation')))
  expect(d.f.calls.find(c => c.body?.connector && c.path.endsWith('/observation'))!.body.presence).toBe('offline')
  const names = d.f.calls.find(c => c.path === '/v1/members/' + member + '/commands')!.body.commands.map((c: any) => c.name)
  expect(names).toEqual(expect.arrayContaining(['roam', 'roam_status', 'resume_list', 'resume', 'resume_previous', 'restart', 'kill_stuck',
    'clear', 'agents', 'mcp', 'init', 'compact', 'model', 'effort', 'codexgate', 'sigint']))
  d.f.mode(503)
  await d.restart()
  const offline = await fetch(d.base + '/healthz').then(r => r.json())
  expect(offline.connector.on).toBe(true)
  expect(offline.polling).toBe(false)
})

for (const [name, mode, named] of [['not selected', 200, false], ['409', 409, true], ['404', 404, true]] as const)
  test('roamer local polling follows its copy configuration: ' + name, async () => {
    const bot = startBotApiMock({}, { pollHoldMs: 100 })
    clean.push(() => bot.stop())
    const d = await daemon({ ...roamerEnv, TELEGRAM_BOT_TOKEN: bot.token, TELEGRAM_API_ROOT: bot.url, ...(named ? {} : { ONSEN_TAKE: '' }) }, mode, roamerState)
    if (named) {
      await waitFor(() => d.log().includes('mode probe: HTTP ' + mode))
      expect(bot.polls).toHaveLength(0)
    } else await waitFor(async () => (await fetch(d.base + '/healthz').then(r => r.json())).polling)
    expect((await fetch(d.base + '/healthz').then(r => r.json())).connector.on).toBe(false)
    expect(d.f.calls.filter(c => c.path.endsWith('/items'))).toHaveLength(named ? 1 : 0)
    expect(d.f.calls.some(c => c.path.endsWith('/commands') || c.path.endsWith('/observation'))).toBe(false)
  })

for (const roamer of [false, true]) test('the first take starts with only a shutdown status in the spool (roamer=' + roamer + ')', async () => {
  const agent = roamer ? member : 'adam'
  const d = await daemon(roamer ? roamerEnv : {}, 200, root => {
    const dir = join(root, 'tg/onsen')
    mkdirSync(dir)
    writeFileSync(join(dir, 'spool.jsonl'), JSON.stringify({ k: 's', r: { agent, state: 'idle', at: new Date().toISOString(), idem_key: 'shutdown' } }) + '\n')
    return roamer ? roamerState(root) : {}
  })
  await waitFor(async () => (await fetch(d.base + '/healthz').then(r => r.json())).connector.take_ready)
  expect(d.log()).not.toContain('舊路仍有在途')
})

test('first roamer handover preserves historical unsent spool bytes and waits for disposition', async () => {
  const bot = startBotApiMock({}, { pollHoldMs: 100 })
  clean.push(() => bot.stop())
  const old = '{"k":"recv","owner":"older-member"}\n'
  const d = await daemon({ ...roamerEnv, TELEGRAM_BOT_TOKEN: bot.token, TELEGRAM_API_ROOT: bot.url }, 200, root => {
    const spool = join(root, 'tg/onsen')
    mkdirSync(spool)
    writeFileSync(join(spool, 'spool.jsonl'), old)
    return roamerState(root)
  })
  await waitFor(() => d.log().includes('舊路仍有在途'))
  expect(bot.polls).toHaveLength(0)
  expect((await fetch(d.base + '/healthz').then(r => r.json())).connector.on).toBe(false)
  expect(d.log().split('\n').filter(s => s.includes('[warn]') && s.includes('舊路仍有在途：FIFO ' + Buffer.byteLength(old) + ' 未能辨識'))).toHaveLength(1)
  expect(readFileSync(join(d.state, 'onsen/spool.jsonl'), 'utf8')).toBe(old)
  expect(existsSync(join(d.state, 'onsen/cursor.json'))).toBe(false)
  expect(d.f.calls.filter(c => c.path.endsWith('/batch') || c.path.endsWith('/commands'))).toHaveLength(0)
})

test('an unconfirmed take copy leaves incoming Telegram updates with the old poller', async () => {
  const bot = startBotApiMock({}, { pollHoldMs: 100 })
  clean.push(() => bot.stop())
  for (const id of [41, 42]) bot.push({ update_id: id, ...dm(1, id, '/help', { command: true }) })
  const d = await daemon({ ...roamerEnv, C6_FAST_PROBE: '1', TELEGRAM_BOT_TOKEN: bot.token, TELEGRAM_API_ROOT: bot.url }, 409, roamerState)
  await waitFor(() => d.log().includes('mode probe: HTTP 409'))
  expect(bot.polls).toHaveLength(0)
  d.f.mode(200)
  await waitFor(async () => (await fetch(d.base + '/healthz').then(r => r.json())).connector.on)
  expect(bot.polls).toHaveLength(0)
  expect(d.log()).not.toMatch(/inbound u=4[12] /)
}, 10000)

test('a failed offset confirmation keeps the bridge out through restart until the exact offset succeeds', async () => {
  const bot = startBotApiMock({}, { pollHoldMs: 100 })
  clean.push(() => bot.stop())
  const offsets: number[] = []
  let reject = true
  bot.fail.fn = (method, body) => {
    if (method !== 'getUpdates' || Number(body.limit) !== 1) return false
    offsets.push(Number(body.offset))
    return reject
  }
  const d = await daemon({ ...roamerEnv, C6_FAST_PROBE: '1', TELEGRAM_BOT_TOKEN: bot.token, TELEGRAM_API_ROOT: bot.url }, 409, root => {
    const dir = join(root, 'tg/onsen')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'claims.json'), JSON.stringify({ claims: {}, pollOffset: 42 }))
    return roamerState(root)
  })
  const health = () => fetch(d.base + '/healthz').then(r => r.json())
  const claimFile = join(d.state, 'onsen/claims.json')
  const claims = () => JSON.parse(readFileSync(claimFile, 'utf8'))
  await waitFor(() => d.log().includes('mode probe: HTTP 409'))
  expect(offsets).toHaveLength(0)
  d.f.mode(200)
  await waitFor(() => offsets.length > 0)
  expect((await health()).connector.on).toBe(false)
  expect(claims().pollOffset).toBe(42)
  expect(claims().connector).toBeUndefined()
  const before = offsets.length
  await d.restart()
  await waitFor(() => offsets.length > before)
  expect((await health()).connector.on).toBe(false)
  expect(d.f.calls.some(c => c.path.endsWith('/commands') || c.path.endsWith('/observation'))).toBe(false)
  reject = false
  await waitFor(async () => (await health()).connector.on, 12000)
  expect((await health()).polling).toBe(false)
  expect(claims().connector).toBe(connectorId(d.state, member, 'mac-mini'))
  expect(claims().pollOffset).toBeUndefined()
  expect(new Set(offsets)).toEqual(new Set([42]))
  expect(d.log()).not.toContain('inbound u=41 ')
}, 22000)

test('a roamer starts the shared registry CLI comparison only after a runtime switch', async () => {
  const bot = startBotApiMock({}, { pollHoldMs: 100 })
  clean.push(() => bot.stop())
  const d = await daemon({ ...roamerEnv, C6_FAST_PROBE: '1', TELEGRAM_BOT_TOKEN: bot.token, TELEGRAM_API_ROOT: bot.url,
    ONSEN_REGISTRY_CLI: '1', ONSEN_REGISTRY_FIRST_CHECK_MS: '50' }, 409, root => {
    const cli = join(root, 'fixture-registry')
    writeFileSync(cli, '#!/bin/sh\n[ "$1 $2" = "agents --json" ] || exit 1\ntouch "$AGENT_WORKSPACE_DIR/cli-ran"\necho "[]"\n', { mode: 0o700 })
    return { ...roamerState(root), ONSEN_CLAUDE_BIN: cli }
  })
  const ran = join(d.root, 'cli-ran')
  await waitFor(() => d.log().includes('mode probe: HTTP 409'))
  expect(bot.polls).toHaveLength(0)
  await Bun.sleep(200)
  expect(existsSync(ran)).toBe(false)
  d.f.mode(200)
  await waitFor(() => existsSync(ran))
  expect((await fetch(d.base + '/healthz').then(r => r.json())).connector.on).toBe(true)
}, 9000)

test('a later confirmed take starts the bridge without a local poll', async () => {
  const bot = startBotApiMock({}, { pollHoldMs: 100 })
  clean.push(() => bot.stop())
  const d = await daemon({ ...roamerEnv, C6_FAST_PROBE: '1', TELEGRAM_BOT_TOKEN: bot.token, TELEGRAM_API_ROOT: bot.url }, 409, roamerState)
  await waitFor(() => d.log().includes('mode probe: HTTP 409'))
  expect(bot.polls).toHaveLength(0)
  d.f.mode(200)
  await waitFor(async () => (await fetch(d.base + '/healthz').then(r => r.json())).connector.on)
  const calls = bot.polls.length
  await Bun.sleep(350)
  expect(bot.polls).toHaveLength(calls)
  await waitFor(() => d.f.calls.some(c => c.body?.connector === connectorId(d.state, member, 'mac-mini') && c.path.endsWith('/observation')))
}, 9000)

for (const mode of ['pull', 'take']) test('a command choice that throws follows ' + mode + ' Action semantics', async () => {
  const actions = startOnsenStandin({ 'test-member': 'adam' })
  clean.push(() => actions.stop())
  const take = mode === 'take'
  const d = await daemon({ C6_CHOICE_FAILURE: '1', ONSEN_OWNER: 'joey', CHANNEL_BOT_TMUX_SESSION: 'lab',
    ONSEN_TAKE: take ? 'adam' : '' }, take ? 200 : 409, undefined, actions.port)
  const post = (path: string, body: unknown) => fetch(d.base + path, { method: 'POST',
    headers: { Authorization: 'Bearer test-loopback', 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const cmd = command(d, 'model', '/model', '100')
  if (take) await waitFor(() => cmd.state === 'completed')
  else expect((await post('/onsen/person', { kind: 'person_message', payload: cmd.payload })).status).toBe(200)
  await waitFor(() => actions.actions.size === 1)
  const action = [...actions.actions.values()][0]!, payload = actions.press(action.id, '1')
  if (take) {
    const control = d.f.add('choice', 'control', { action_id: action.id, payload })
    await waitFor(() => control.reason === 'not_applied')
  } else expect((await post('/onsen/action', payload)).ok).toBe(true)
  const calls = () => actions.acalls.filter(c => c.path === '/v1/actions/' + action.id + (take ? '/cancel' : '/applied'))
  await waitFor(() => calls().length === 1)
  expect(d.log()).toContain('fixture choice failed')
  expect(actions.acalls.some(c => c.path.endsWith(take ? '/applied' : '/cancel'))).toBe(false)
}, 12000)

test('a roamer retakes a cut /roam_status created without a destination', async () => {
  const d = await daemon(roamerEnv, 200, roamerState)
  d.f.delayTake(2000)
  const row = command(d, 'no-target-retry', '/roam_status', '185')
  await waitFor(() => !!row.claim)
  await d.restart(() => { d.f.delayTake(0); d.f.advance(50_000) })
  await waitFor(() => row.state === 'completed', 8000)
  expect(row.events?.filter(e => e.kind === 'claimed')).toHaveLength(2)
  expect(row.events?.filter(e => e.kind === 'lease_expired')).toHaveLength(1)
}, 15000)

test('/roam without a target creates one menu Action; a returned choice is handled once through control', async () => {
  const actions = startOnsenStandin({ 'test-member': member })
  clean.push(() => actions.stop())
  const d = await daemon({ ...roamerEnv, ONSEN_OWNER: 'joey', C6_ROAMER_MENU: '1' }, 200, root => {
    const bin = join(root, 'bin')
    mkdirSync(bin)
    // This takeover already has an MCP stream. There is no real tmux pane or Claude argv in the fixture.
    writeFileSync(join(bin, 'ps'), '#!/bin/sh\nexit 1\n', { mode: 0o700 })
    writeFileSync(join(bin, 'tmux'), '#!/bin/sh\n[ "$1" = has-session ]\n', { mode: 0o700 })
    return { ...roamerState(root), PATH: bin + ':' + process.env.PATH }
  }, actions.port)
  const available = join(d.root, 'lab-target')
  const lab = await target(d)
  const entry = { pid: lab.child.pid, sessionId: lab.sid, cwd: lab.cwd, kind: 'interactive', status: 'idle', startedAt: 1 }
  writeFileSync(available, JSON.stringify(entry))
  const cmd = command(d, 'choose', '/roam@space_roamersbot', '99')
  await waitFor(() => cmd.state === 'completed')
  expect(actions.actions.size).toBe(1)
  const action = [...actions.actions.values()][0]!
  expect(action).toMatchObject({ source: 'menu', assignees: ['joey'], options: [{ id: '1', label: expect.any(String) }] })
  expect(d.f.calls.filter(c => c.path === '/v1/messages')).toHaveLength(0)
  const payload = actions.press(action.id, '1')
  const press = (id: string) => d.f.add(id, 'control', { action_id: action.id, payload })
  const first = press('press')
  await waitFor(() => first.state === 'completed')
  expect(JSON.parse(readFileSync(roamerState(d.root).ROAMER_STATE_FILE, 'utf8')).current_target.session_id).toBe(lab.sid)
  const replies = d.f.calls.filter(c => c.path === '/v1/messages').length
  expect(replies).toBeGreaterThan(0)
  // C2: a take member writes no legacy Action applied; the control Item's completed report is the record.
  expect(actions.acalls.filter(c => c.path.endsWith('/applied'))).toHaveLength(0)
  const repeat = press('repeat')
  await waitFor(() => repeat.reason === 'not_applied')
  expect(actions.acalls.filter(c => c.path.endsWith('/applied'))).toHaveLength(0)
  expect(d.f.calls.filter(c => c.path === '/v1/messages')).toHaveLength(replies)
  const next = command(d, 'stale', '/roam', '100')
  await waitFor(() => next.state === 'completed')
  const stale = [...actions.actions.values()].at(-1)!
  unlinkSync(available)
  const missed = d.f.add('stale-choice', 'control', { action_id: stale.id, payload: actions.press(stale.id, '1') })
  await waitFor(() => missed.reason === 'not_applied')
  expect(actions.acalls.filter(c => c.path === '/v1/actions/' + stale.id + '/applied')).toHaveLength(0)
  for (const [slash, kind] of [['/resume_list', 'resume_picker'], ['/model', 'model_picker'], ['/effort', 'other']]) {
    lab.select()
    lab.accept({ meta: { message_id: '99', onsen_claims: '' } })
    const before = actions.actions.size
    const c = command(d, slash.slice(1), slash, String(100 + before))
    await waitFor(() => c.state === 'completed')
    expect(actions.actions.size).toBe(before + 1)
    const picker = [...actions.actions.values()].at(-1)!
    expect(picker).toMatchObject({ source: 'menu', menu_kind: kind })
    if (slash === '/model') {
      lab.switchSession() // the same process and tmux still have a valid model picker, for a different conversation
      await waitFor(() => JSON.parse(readFileSync(roamerState(d.root).ROAMER_STATE_FILE, 'utf8')).current_target?.session_id === lab.sid)
    } else writeFileSync(roamerState(d.root).ROAMER_STATE_FILE, JSON.stringify({ current_target: null }))
    const gone = d.f.add('gone-' + slash.slice(1), 'control', { action_id: picker.id, payload: actions.press(picker.id, '1') })
    await waitFor(() => gone.reason === 'not_applied')
    expect(actions.acalls.filter(c => c.path === '/v1/actions/' + picker.id + '/applied')).toHaveLength(0)
    expect(actions.acalls.find(c => c.path === '/v1/actions/' + picker.id + '/cancel')?.body.note).toBe('原本的對話已切換')
  }
}, 15000)

async function target(d: Awaited<ReturnType<typeof daemon>>, resumed?: string) {
  const child = Bun.spawn(['sleep', '300']), tmux = randomUUID()
  let sid = resumed ?? tmux
  clean.push(async () => { child.kill(); await child.exited })
  const cwd = join(d.root, 'lab-project')
  const home = join(d.root, 'home', '.claude'), regs = join(home, 'sessions'), project = join(home, 'projects', cwd.replaceAll('/', '-'))
  for (const dir of [regs, project]) mkdirSync(dir, { recursive: true })
  const status = (value: string, sessionId = sid) => writeFileSync(join(regs, child.pid + '.json'), JSON.stringify({
    pid: child.pid, sessionId, cwd, kind: 'interactive', status: value, statusUpdatedAt: Date.now() }))
  status('idle')
  let transcript = join(project, sid + '.jsonl')
  if (!existsSync(transcript)) writeFileSync(transcript, '')
  const write = (fields: object) => appendFileSync(transcript, JSON.stringify({ entrypoint: 'cli', timestamp: new Date().toISOString(), ...fields }) + '\n')
  const select = () => writeFileSync(roamerState(d.root).ROAMER_STATE_FILE, JSON.stringify({ current_target: { tmux, claude_pid: child.pid, cwd, session_id: sid } }))
  const got: any[] = []
  async function connect() {
    const client = new Client({ name: 'lab', version: '1' })
    client.fallbackNotificationHandler = async n => { if (n.method === 'notifications/claude/channel') got.push(n.params) }
    await client.connect(new StreamableHTTPClientTransport(new URL(d.base + '/mcp'), { requestInit: { headers: { 'x-test-claude-pid': String(child.pid) } } }))
    clean.push(() => client.close())
    return client
  }
  const client = await connect()
  function switchSession() {
    sid = randomUUID()
    transcript = join(project, sid + '.jsonl')
    writeFileSync(transcript, '')
    status('idle')
  }
  return { child, get sid() { return sid }, get onsenId() { return roamerSessionId(member, sid) }, cwd, get transcript() { return transcript }, switchSession, select, status, client, connect, got, accept: (msg: any) => write({ type: 'user', message: { content:
    `<channel source="telegram" chat_id="1" message_id="${msg.meta.message_id}" onsen_claims="${msg.meta.onsen_claims}">hello</channel>` } }),
    stop: () => write({ type: 'system', subtype: 'turn_duration' }) }
}

for (const route of ['lane', 'roamer'] as const) test(route + ' retries a held Call after 503 without a new waiting Item', async () => {
  const roaming = route === 'roamer'
  const d = roaming ? await daemon(roamerEnv, 200, roamerState) : await daemon({}, 200, scriptedLane)
  const tui = roaming ? await target(d) : undefined
  if (tui) { tui.select(); await waitFor(() => existsSync(join(d.state, 'onsen', 'claims.json')) && readFileSync(join(d.state, 'onsen', 'claims.json'), 'utf8').includes(tui.sid)) }
  const id = '8265'
  d.f.callLookups.set(id, { status: 503 })
  const row = d.f.add('call-retry', roaming ? 'call' : 'schedule', { from: roaming ? 'eve' : 'scheduler', call_id: id,
    refs: roaming ? [] : [{ kind: 'run', value: '764' }], payload: { text: roaming ? 'peer retry' : '[scheduled][check][run:764] retry', line: 'call', frequency: 'high', run_id: '764' } })
  const gets = () => d.f.calls.filter(c => c.path === '/v1/calls/' + id).length
  await waitFor(() => gets() === 1)
  const claim = row.claim!.id
  expect(row.in_session_at).toBeNull()
  d.f.callLookups.set(id, { status: 200, state: 'running' })
  if (tui) { await waitFor(() => tui.got.length === 1); tui.accept(tui.got[0]) }
  await waitFor(() => row.in_session_at != null)
  expect(row.claim?.id).toBe(claim)
  expect(gets()).toBe(2)
  if (tui) tui.stop()
  else writeFileSync(join(d.root, 'release-lane'), '')
  await waitFor(() => tui ? row.state === 'completed' : row.reason === 'owed', 10_000)
  if (!tui) expect(row.claim?.id).toBe(claim)
  expect(row.failures).toBe(0)
  expect(row.events?.filter(e => e.kind === 'in_session')).toHaveLength(1)
}, 25_000)

test('roamer switches between two live streams in one cwd, binds on intake and completes only the receiving UUID', async () => {
  const d = await daemon({ ...roamerEnv, ONSEN_BRIDGE_WAIT_MS: '10', C6_SHORT_BUSY: '1' }, 200, roamerState)
  const unaddressed = d.f.add('before-any-target')
  const a = await target(d), b = await target(d)
  await waitFor(() => unaddressed.state === 'completed')
  expect(unaddressed.events?.some(e => e.kind === 'in_session')).toBe(false)
  expect(a.got).toHaveLength(0); expect(b.got).toHaveLength(0)
  a.select()
  const one = d.f.add('first', 'message', { session_id: 'main' })
  await waitFor(() => a.got.length === 1)
  expect(one.claim!.session_id).toBeNull()
  b.accept(a.got[0]); b.stop()
  await Bun.sleep(350)
  expect(one.claim!.session_id).toBeNull()
  a.accept(a.got[0])
  await waitFor(() => one.claim?.session_id === a.onsenId)
  expect(one.session_id).toBe('main')
  b.select()
  const two = d.f.add('second', 'message', { session_id: null })
  await waitFor(() => b.got.length === 1)
  b.accept(b.got[0])
  await waitFor(() => two.claim?.session_id === b.onsenId)
  expect(two.session_id).toBe(b.onsenId)
  expect(a.got.map(n => n.content)).toEqual(['first'])
  expect(b.got.map(n => n.content)).toEqual(['second'])
  expect(unaddressed.state).toBe('completed')     // answered when it came: no session was chosen (2027-01-01; before, it waited for ever and nothing was said)
  expect(said(d)).toEqual([NONE])
  const reply = await a.client.callTool({ name: 'reply', arguments: { chat_id: '1', text: 'first received' } })
  expect(reply.isError).not.toBe(true)
  const beforeBusy = d.f.calls.length
  // The registry can publish a complete busy interval between two transcript polls.
  const turn = JSON.parse(readFileSync(join(d.state, 'onsen', 'claims.json'), 'utf8')).claims[two.id].turn
  expect(typeof turn).toBe('string')
  const paused = join(d.root, 'pause-transcript-poll')
  writeFileSync(paused, '')
  b.status('busy')
  await waitFor(() => d.f.calls.slice(beforeBusy).some(c => c.path.endsWith('/observation') && c.body.held_item_ids?.includes(two.id)
    && c.body.sessions?.some((s: { activity: string; turn?: { id: string } }) => s.activity === 'running' && s.turn?.id === turn)))
  b.status('idle') // Short turn with registry evidence and no transcript turn_duration.
  unlinkSync(paused)
  await waitFor(() => two.state === 'completed', 9000)
  expect(two.response_message_ids).toEqual([])
  expect(one.claim?.session_id).toBe(a.onsenId)
  a.stop()
  await waitFor(() => one.state === 'completed', 9000)
  expect(one.response_message_ids).toHaveLength(1)
  expect(one.session_id).toBe('main')
  const dying = d.f.add('kill target', 'mail')
  await waitFor(() => b.got.length === 2)
  b.accept(b.got[1])
  await waitFor(() => dying.claim?.session_id === b.onsenId)
  b.child.kill(); await b.child.exited
  await waitFor(() => dying.state === 'waiting' && dying.reason === 'cut')
  expect(d.f.history.filter(h => h.item_id === dying.id && h.body.outcome === 'cut')).toHaveLength(1)
  expect(a.got).toHaveLength(1)
}, 45000)

test('a final Stop and reply are completed when the roamer target exits inside the settle window', async () => {
  const d = await daemon(roamerEnv, 200, roamerState), a = await target(d)
  a.select()
  const row = d.f.add('answered-before-exit')
  await waitFor(() => a.got.length === 1)
  a.accept(a.got[0])
  await waitFor(() => row.claim?.session_id === a.onsenId)
  const reply = await a.client.callTool({ name: 'reply', arguments: { chat_id: '1', text: 'done' } })
  const id = /onsen:(\d+)/.exec(JSON.stringify(reply.content))?.[1]
  expect(id).toBeTruthy()
  // The final Stop can be in the next chunk when the process has already exited.
  appendFileSync(a.transcript, JSON.stringify({ type: 'assistant', message: { content: 'x'.repeat(5 << 20) } }) + '\n')
  a.stop()
  a.child.kill(); await a.child.exited
  await waitFor(() => row.state === 'completed')
  expect(row.response_message_ids).toEqual([id])
  expect(d.f.history.map(r => r.body.outcome)).toEqual(['in_session', 'completed'])
  expect(a.got).toHaveLength(1)
}, 12000)

test('a session change inside the same target PID cuts the old claim and delivers to the new UUID', async () => {
  const d = await daemon(roamerEnv, 200, roamerState), a = await target(d)
  a.select()
  const first = d.f.add('before-clear')
  await waitFor(() => a.got.length === 1)
  a.accept(a.got[0])
  await waitFor(() => first.claim?.session_id === a.onsenId)
  const old = a.sid, oldTranscript = a.transcript
  a.status('idle', '')
  await Bun.sleep(350)
  expect(first.claim?.session_id).toBe(roamerSessionId(member, old))
  expect(JSON.parse(readFileSync(roamerState(d.root).ROAMER_STATE_FILE, 'utf8')).current_target.session_id).toBe(old)
  a.switchSession()
  const second = d.f.add('after-clear')
  await waitFor(() => a.got.length === 2)
  expect(JSON.parse(readFileSync(roamerState(d.root).ROAMER_STATE_FILE, 'utf8')).current_target).toEqual({
    tmux: old, claude_pid: a.child.pid, cwd: a.cwd, session_id: a.sid })
  expect(d.f.history.filter(h => h.item_id === first.id).map(h => h.body.outcome)).toEqual(['in_session', 'cut'])
  expect(first).toMatchObject({ state: 'waiting', reason: 'cut', session_id: 'main' })
  expect(d.f.calls.filter(c => c.path.endsWith('/take') && c.body.item_ids.includes(first.id))).toHaveLength(1)
  a.accept(a.got[1])
  await waitFor(() => second.claim?.session_id === a.onsenId)
  appendFileSync(oldTranscript, JSON.stringify({ type: 'system', subtype: 'turn_duration' }) + '\n')
  await Bun.sleep(300)
  expect(second.state).toBe('claimed')
  a.stop()
  await waitFor(() => second.state === 'completed', 9000)
  expect(second.session_id).toBe('main')
}, 16000)

test('a final Stop before a same-PID switch completes the old row with only its own replies', async () => {
  const d = await daemon({ ...roamerEnv, ONSEN_BRIDGE_WAIT_MS: '10' }, 200, roamerState), a = await target(d)
  a.select()
  const old = d.f.add('answered-before-clear')
  await waitFor(() => a.got.length === 1)
  a.accept(a.got[0]); await waitFor(() => old.claim?.session_id === a.onsenId)
  const reply = async (text: string) => {
    const result = await a.client.callTool({ name: 'reply', arguments: { chat_id: '1', text } })
    return /onsen:(\d+)/.exec(JSON.stringify(result.content))?.[1]
  }
  const first = await reply('from the old session')
  expect(first).toBeTruthy()
  // Draining the old transcript takes several ticks. Both UUIDs share this PID and MCP stream.
  appendFileSync(a.transcript, JSON.stringify({ type: 'assistant', message: { content: 'x'.repeat(16 << 20) } }) + '\n')
  a.stop(); a.switchSession()
  const nextReply = await reply('from the replacement session')
  expect(nextReply).toBeTruthy(); expect(nextReply).not.toBe(first)
  await waitFor(() => old.state === 'completed')
  expect(old.response_message_ids).toEqual([first])
  expect(d.f.history.filter(h => h.item_id === old.id).map(h => h.body.outcome)).toEqual(['in_session', 'completed'])
  const fresh = d.f.add('for-the-replacement')
  await waitFor(() => a.got.length === 2)
  expect(a.got[1].content).toBe(fresh.id)
  a.accept(a.got[1]); await waitFor(() => fresh.claim?.session_id === a.onsenId)
  expect(d.f.calls.filter(c => c.path.endsWith('/take') && c.body.item_ids.includes(old.id))).toHaveLength(1)
}, 14000)

test('restart cuts a long roamer turn even if its original target subsequently stops', async () => {
  const d = await daemon(roamerEnv, 200, roamerState), a = await target(d), b = await target(d)
  a.select()
  const row = d.f.add('carry turn', 'message', { session_id: null })
  await waitFor(() => a.got.length === 1)
  a.accept(a.got[0])
  await waitFor(() => row.claim?.session_id === a.onsenId)
  const claim = row.claim!.id
  b.select()
  appendFileSync(a.transcript, JSON.stringify({ type: 'assistant', message: { content: 'x'.repeat(2 << 20) } }) + '\n')
  await d.restart()
  a.stop()
  await waitFor(() => d.f.history.some(h => h.body.claim_id === claim && h.body.outcome === 'cut'))
  expect(d.f.history.filter(h => h.body.claim_id === claim).map(h => h.body.outcome)).toEqual(['in_session', 'cut'])
  expect(b.got).toHaveLength(0)
}, 15000)

test('a missed item waits through fresh peeks and restart until its session changes state', async () => {
  const d = await daemon(roamerEnv, 200, roamerState), a = await target(d)
  a.select()
  // Server-stamped taken_at leaves one second of the normal 20 s acceptance window.
  d.f.advance(-19_000)
  const row = d.f.add('unseen', 'message', { created_at: new Date().toISOString() })
  await waitFor(() => row.reason === 'not_taken')
  d.f.advance(Date.now() - d.f.now()) // later arrivals and the restarted probe share the selection clock
  expect(a.got.filter(n => n.content === row.id)).toHaveLength(1)
  a.status('idle') // refreshing the same status timestamp is not a state change
  await Bun.sleep(1300)
  expect(row.failures).toBe(1)
  expect(a.got.filter(n => n.content === row.id)).toHaveLength(1)
  await d.restart()
  await a.connect()
  const other = d.f.add('still-receiving')
  await waitFor(() => a.got.some(n => n.content === other.id))
  expect(row.failures).toBe(1)
  expect(row.state).toBe('waiting')
  expect(a.got.filter(n => n.content === row.id)).toHaveLength(1)
  a.status('busy')
  await Bun.sleep(350)
  a.status('idle')
  await waitFor(() => a.got.filter(n => n.content === row.id).length === 2)
  a.accept(a.got.filter(n => n.content === row.id)[1])
  await waitFor(() => row.claim?.session_id === a.onsenId)
  expect(row.failures).toBe(1)
}, 16000)

test('a missed session can change state while a different busy target is selected', async () => {
  const d = await daemon(roamerEnv, 200, roamerState), a = await target(d), b = await target(d)
  a.select(); b.status('busy')
  d.f.advance(-19_000)
  const row = d.f.add('await-edge', 'message', { created_at: new Date().toISOString() })
  await waitFor(() => row.reason === 'not_taken')
  d.f.advance(Date.now() - d.f.now()) // the next take gets a fresh acceptance window
  b.select()
  await Bun.sleep(400)
  a.status('busy')
  await Bun.sleep(400)
  a.status('idle')
  await Bun.sleep(400)
  expect(b.got).toHaveLength(0)
  a.select()
  await waitFor(() => a.got.length === 2)
  a.accept(a.got[1])
  await waitFor(() => row.claim?.session_id === a.onsenId)
  expect(row.failures).toBe(1)
}, 12000)

// 2027-01-01: on take a message to a session that had ended was never answered and waited for ever. Polling said the sentence below (server.ts dispatchInbound).
const said = (d: Awaited<ReturnType<typeof daemon>>) => d.f.calls.filter(c => c.path === '/v1/messages').map(c => String(c.body.body))
const ENDED = '⚠️ 當前 roam target 的 claude 已結束。打 /roam 重新選一個 session。'
const NONE = '⚠️ 尚未連線 target。打 /roam 選一個 session 再來。'

test('his message to a session that has ended is answered at once, once, as before take', async () => {
  const d = await daemon(roamerEnv, 200, roamerState), a = await target(d), b = await target(d)
  a.select()
  const first = d.f.add('before')
  await waitFor(() => a.got.length === 1)
  a.accept(a.got[0]); await waitFor(() => first.claim?.session_id === a.onsenId)
  a.stop(); await waitFor(() => first.state === 'completed', 8000)
  a.child.kill(); await a.child.exited
  const row = d.f.add('to-the-dead')
  await waitFor(() => said(d).includes(ENDED))
  await waitFor(() => row.state === 'completed')
  expect(row.events?.some(e => e.kind === 'in_session')).toBe(false)   // never `read`: nobody was given it
  await d.restart(); await Bun.sleep(500)
  expect(said(d).filter(t => t === ENDED)).toHaveLength(1)
  b.select(); await b.connect()
  const next = d.f.add('after-roam')
  await waitFor(() => b.got.length === 1)
  expect(b.got[0].content).toBe(next.id)
  expect(a.got.map(n => n.content)).toEqual([first.id])
}, 20000)

test('his message with no session chosen is answered at once, once', async () => {
  const d = await daemon(roamerEnv, 200, roamerState)
  const row = d.f.add('nobody-chosen')
  await waitFor(() => said(d).includes(NONE))
  await waitFor(() => row.state === 'completed')
  await Bun.sleep(300)
  expect(said(d)).toEqual([NONE])
}, 12000)

test('a busy session, one whose bridge is away and a colleague get no such answer', async () => {
  const d = await daemon(roamerEnv, 200, roamerState), a = await target(d)
  a.status('busy'); a.select()
  const busy = d.f.add('while-busy'), mail = d.f.add('mail-to-the-dead', 'mail')
  await Bun.sleep(700)
  expect(said(d)).toEqual([]); expect([busy.state, mail.state]).toEqual(['waiting', 'waiting'])
  a.status('idle'); await waitFor(() => a.got.length >= 1)
  a.child.kill(); await a.child.exited
  const late = d.f.add('mail-later', 'mail')
  await Bun.sleep(700)
  expect(said(d)).toEqual([]); expect(late.state).toBe('waiting')
}, 15000)

test('a session that is only away keeps his message; away for good is answered once', async () => {
  const d = await daemon({ ...roamerEnv, C6_ROAM_AWAY_MS: '4000' }, 200, roamerState), a = await target(d)
  a.select(); await a.client.close()    // else it comes back by itself
  await d.restart()                     // its Claude lives, its stream is not back yet
  const back = d.f.add('bridge-comes-back')
  await Bun.sleep(1200)
  expect(said(d)).toEqual([]); expect(back.state).toBe('waiting')
  const again = await a.connect()
  await waitFor(() => a.got.length === 1)
  expect(a.got[0].content).toBe(back.id)
  a.accept(a.got[0]); await waitFor(() => back.claim?.session_id === a.onsenId)
  a.stop(); await waitFor(() => back.state === 'completed', 8000)
  await again.close(); await d.restart()
  const lost = d.f.add('bridge-stays-away')
  await waitFor(() => lost.state === 'completed', 9000)
  expect(said(d).filter(t => t.startsWith('⏳ target 連線重整中'))).toHaveLength(1)
  expect(said(d)).not.toContain(ENDED)
}, 30000)

test('an album for a session that has ended is answered once, and every part is closed', async () => {
  const d = await daemon(roamerEnv, 200, roamerState), a = await target(d)
  a.select(); a.child.kill(); await a.child.exited
  const parts = ['one', 'two'].map(id => {
    const row = d.f.add(id)
    Object.assign(row.payload, { media_group_id: 'album-dead', kind: 'document', attachments: [{ kind: 'document', name: id + '.pdf', client_ref: id, mime: 'application/pdf' }] })
    return row
  })
  await waitFor(() => parts.every(p => p.state === 'completed'), 12000)
  expect(said(d)).toEqual([ENDED])
}, 20000)

test('changing target during take delivers only to the UUID selected at arrival', async () => {
  const d = await daemon(roamerEnv, 200, roamerState)
  const a = await target(d), b = await target(d)
  a.select()
  d.f.delayTake(500)
  const row = d.f.add('moves')
  await waitFor(() => !!row.claim)
  b.select()
  await waitFor(() => a.got.length === 1)
  expect(a.got[0].content).toBe('moves')
  a.accept(a.got[0])
  await waitFor(() => row.claim?.session_id === a.onsenId)
  expect(b.got).toHaveLength(0)
  expect(d.f.calls.filter(c => c.path.endsWith('/take') && c.body.item_ids.includes(row.id))).toHaveLength(1)
}, 12000)

test('album parts arriving on opposite sides of a roam stay in their respective sessions', async () => {
  const d = await daemon(roamerEnv, 200, roamerState), a = await target(d), b = await target(d)
  const part = (id: string) => {
    const row = d.f.add(id)
    Object.assign(row.payload, { media_group_id: 'split-album', kind: 'document',
      attachments: [{ kind: 'document', name: id + '.pdf', client_ref: id, mime: 'application/pdf' }] })
    return row
  }
  a.select()
  const left = part('left')
  await waitFor(() => d.log().includes('handed to the'))
  expect(a.got).toHaveLength(0)
  b.select()
  const right = part('right')
  await waitFor(() => a.got.length === 1 && b.got.length === 1)
  for (const [target, row] of [[a, left], [b, right]] as const) {
    expect(target.got[0].meta.attachment_name).toBe(row.id + '.pdf')
    expect(target.got[0].meta.attachment_name_2).toBeUndefined()
    target.accept(target.got[0])
    await waitFor(() => row.claim?.session_id === target.onsenId)
  }
  expect(d.f.calls.filter(c => c.path.endsWith('/take')).map(c => c.body.item_ids).sort()).toEqual([['left'], ['right']])
}, 12000)

test('a busy arrival and a late first peek keep A across a switch to B and a daemon restart', async () => {
  const d = await daemon(roamerEnv, 200, roamerState), a = await target(d), b = await target(d)
  a.status('busy'); a.select()
  await waitFor(() => d.f.calls.some(c => c.path.endsWith('/observation') && c.body.sessions?.some((s: any) => s.activity === 'running')))
  const arrived = new Date().toISOString()
  const deferred = d.f.add('deferred-for-A', 'mail', { not_before: new Date(Date.now() + 1200).toISOString() })
  await Bun.sleep(30)
  b.select()
  const fresh = d.f.add('fresh-for-B')
  await waitFor(() => b.got.length === 1)
  expect(b.got[0].content).toBe(fresh.id)
  b.accept(b.got[0]); await waitFor(() => fresh.claim?.session_id === b.onsenId)
  b.stop(); await waitFor(() => fresh.state === 'completed', 8000)
  await d.restart(); await a.connect(); await b.connect()
  const delayed = d.f.add('late-first-peek-for-A', 'message', { created_at: arrived, session_id: 'main' })
  await Bun.sleep(400)
  expect([deferred.claim, delayed.claim]).toEqual([null, null])
  a.status('idle')
  await waitFor(() => a.got.length === 2)
  expect(a.got.map(n => n.content).sort()).toEqual([deferred.id, delayed.id].sort())
  for (const msg of a.got) a.accept(msg)
  await waitFor(() => [deferred, delayed].every(row => row.claim?.session_id === a.onsenId))
  expect(b.got.map(n => n.content)).toEqual([fresh.id])
}, 16000)

test('cut waits with its warning while A is gone and resumes only in A under its new PID', async () => {
  const d = await daemon(roamerEnv, 200, roamerState), a = await target(d), b = await target(d)
  a.select()
  const rows = [d.f.add('preset-main'), d.f.add('filled-session', 'message', { session_id: null })]
  await waitFor(() => a.got.length === 2)
  for (const msg of a.got) a.accept(msg)
  await waitFor(() => rows.every(row => row.claim?.session_id === a.onsenId))
  b.select(); a.child.kill(); await a.child.exited
  await waitFor(() => rows.every(row => row.state === 'waiting' && row.reason === 'cut'))
  await d.restart(); await b.connect()
  const fresh = d.f.add('B-stays-available')
  await waitFor(() => b.got.length === 1)
  expect(b.got[0].content).toBe(fresh.id)
  for (const row of rows) {
    expect(row.claim).toBeNull(); expect(row.reason).toBe('cut')
    expect(d.f.calls.filter(c => c.path.endsWith('/take') && c.body.item_ids.includes(row.id))).toHaveLength(1)
  }
  const resumed = await target(d, a.sid)
  expect(resumed.child.pid).not.toBe(a.child.pid)
  await waitFor(() => resumed.got.length === 2)
  expect(resumed.got.map(m => m.content).sort()).toEqual(rows.map(r => r.id).sort())
  for (const msg of resumed.got) resumed.accept(msg)
  await waitFor(() => rows.every(row => row.claim?.session_id === a.onsenId))
  expect(rows.map(row => row.session_id)).toEqual(['main', a.onsenId])
  expect(b.got).toHaveLength(1)
}, 16000)

test('cut recovery recognizes public and legacy intake ids and leaves ambiguous or foreign ids waiting', async () => {
  const d = await daemon(roamerEnv, 200, roamerState), a = await target(d), b = await target(d)
  b.select()
  const fresh = d.f.add('new-in-B')
  await waitFor(() => b.got.length === 1)
  const legacy = (id: string, received: string) => {
    const row = d.f.add(id, 'message', { reason: 'cut', failures: 1, session_id: 'main' })
    row.events!.push({ kind: 'in_session', session_id: received, note: null }, { kind: 'cut', note: null })
    return row
  }
  const known = legacy('known', a.onsenId), old = legacy('old-known', a.sid), ambiguous = legacy('old-main-only', 'main')
  const foreign = legacy('foreign', roamerSessionId('time-travelers', b.sid))
  known.events!.push({ kind: 'in_session', session_id: b.sid, note: null }, { kind: 'cut', note: null })
  await waitFor(() => a.got.length === 2)
  expect(a.got.map(msg => msg.content).sort()).toEqual([known.id, old.id].sort())
  for (const msg of a.got) a.accept(msg)
  await waitFor(() => [known, old].every(row => row.claim?.session_id === a.onsenId))
  expect(b.got.map(m => m.content)).toEqual([fresh.id])
  expect(ambiguous).toMatchObject({ state: 'waiting', reason: 'cut', claim: null })
  expect(foreign).toMatchObject({ state: 'waiting', reason: 'cut', claim: null })
  expect(d.f.calls.some(c => c.path.endsWith('/take') && c.body.item_ids.includes(ambiguous.id))).toBe(false)
}, 12000)

function command(d: Awaited<ReturnType<typeof daemon>>, id: string, text: string, tgId: string) {
  return d.f.add(id, 'control', { message_id: 'm-' + id, payload: { message_id: 'm-' + id, from: 'joey', conversation_id: 'conv',
    kind: 'command', text, sent_at: new Date().toISOString(), client: { chat: '1', msg_id: tgId, user: 'joey', user_id: '1' } } })
}

async function daemonPost(base: string, path: string, body: object) {
  const response = await fetch(base + path, { method: 'POST',
    headers: { authorization: 'Bearer test-loopback', 'content-type': 'application/json' }, body: JSON.stringify(body) })
  expect(response.status).toBe(200)
  return response.json() as Promise<any>
}

for (const take of [false, true]) test('C2 message, wall and wake reports on ' + (take ? 'take' : 'pull'), async () => {
  const sid = randomUUID()
  const d = await daemon({ ONSEN_TAKE: take ? 'adam' : '', ONSEN_WAKE_LOG: 'adam', ONSEN_PEER_LOOKUP: '0' }, take ? 200 : 409, root => {
    const sessions = join(root, 'home/.claude/sessions')
    mkdirSync(sessions, { recursive: true })
    writeFileSync(join(sessions, process.pid + '.json'), JSON.stringify({ sessionId: sid, pid: process.pid, cwd: root,
      kind: 'interactive', entrypoint: 'cli', status: 'busy', procStart: osProcStart(process.pid) ?? '', startedAt: Date.now(), statusUpdatedAt: Date.now() }))
    writeFileSync(join(root, '.lanes/main-expected'), sid)
    return {}
  })
  const client = new Client({ name: 'c2-main', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(d.base + '/mcp')))
  clean.push(() => client.close())
  const hook = (event: string, extra = {}) => daemonPost(d.base, '/lanes/main-event',
    { event, session_id: sid, pid: process.pid, prompt_id: 'c2-turn', ...extra })
  expect((await hook('SessionStart', { source: 'startup' })).accepted).toBe(true)
  const transcript = join(d.root, 'main.jsonl')
  await hook('UserPromptSubmit', { transcript_path: transcript })
  await waitFor(() => d.f.calls.some(c => c.path.endsWith('/observation') && c.body.presence === 'online'))
  const row = d.f.add('wall-message', 'message')
  if (!take) await daemonPost(d.base, '/onsen/person', { kind: 'person_message', seq: row.number, payload: row.payload })
  await waitFor(() => d.journal().some(r => r.rec === 'msg' && r.kind === 'joey'))
  await hook('PostToolUse', { tool_name: 'Read', ...mainToolUse(transcript) })
  await waitFor(() => d.journal().some(r => r.rec === 'msg' && r.state === 'bound' && r.prompt_id === 'c2-turn'))
  await hook('StopFailure', { error: 'rate_limit' })

  const blocked = '/v1/messages/' + row.message_id + '/receipt'
  const retired = ['/deliveries/batch', '/wake/batch', blocked]
  if (take) {
    await waitFor(() => d.f.history.some(h => h.item_id === row.id && h.body.outcome === 'usage_limit'))
    expect(d.f.history.filter(h => h.item_id === row.id).map(h => h.body.outcome)).toEqual(['in_session', 'usage_limit'])
    expect(d.f.calls.filter(c => retired.includes(c.path))).toEqual([])
    const spool = readFileSync(join(d.state, 'onsen/spool.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l).k)
    expect(spool.filter(k => ['d', 'w', 'blocked'].includes(k))).toEqual([])
  } else {
    await waitFor(() => retired.every(path => d.f.calls.some(c => c.path === path)))
    expect(d.f.calls.find(c => c.path === blocked)!.body.handling).toMatchObject({ state: 'blocked', blocked_by: 'usage_limit' })
    expect(d.f.history).toEqual([])
  }
}, 12000)

test('first take waits for disposition of an old delivery, then sends status, observation and replies', async () => {
  const delivery = { idem_key: 'before-switch', agent: 'adam', client: 'telegram', chat: '1', client_msg_id: '299',
    state: 'delivered', at: new Date().toISOString() }
  const d = await daemon({}, 200, root => {
    const dir = join(root, 'tg/onsen')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'spool.jsonl'), JSON.stringify({ k: 'd', r: delivery }) + '\n')
    return {}
  })
  const cmd = command(d, 'after-switch', '/help', '300')
  const deliveries = () => d.f.calls.filter(c => c.path === '/deliveries/batch').flatMap(c => c.body.items)
  await waitFor(() => d.log().split('\n').some(s => s.includes('[warn]') && s.includes('before-switch')))
  expect(cmd.state).toBe('waiting')
  expect(d.f.calls.some(c => c.path.endsWith('/take'))).toBe(false)
  expect(deliveries()).toEqual([])
  await d.restart(() => {
    // Model a disposition of this synthetic FIFO entry without delivering it through the old route.
    const first = readFileSync(join(d.state, 'onsen/spool.jsonl'), 'utf8').split('\n')[0]!
    expect(JSON.parse(first).r).toEqual(delivery)
    writeFileSync(join(d.state, 'onsen/cursor.json'), JSON.stringify({ offset: Buffer.byteLength(first + '\n') }))
  })
  await waitFor(() => cmd.state === 'completed')
  await waitFor(() => d.f.calls.some(c => c.path.endsWith('/observation') && c.body.connector === connectorId(d.state, 'adam', 'mac-mini')))
  await waitFor(() => d.f.calls.some(c => c.path === '/status/batch'))
  expect(deliveries()).toEqual([])
  expect(d.f.calls.filter(c => c.path === '/v1/messages')).toHaveLength(1)
  expect(d.f.history.some(h => h.item_id === cmd.id && h.body.outcome === 'completed')).toBe(true)
})

for (const take of [false, true]) test('C2 inbox scheduler start receipt on ' + (take ? 'take' : 'pull'), async () => {
  const requests: string[] = []
  const local = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    await req.text()
    const path = new URL(req.url).pathname
    requests.push(path)
    if (path === '/healthz') return Response.json({ agent: 'adam', connector: { take_selected: take, take_ready: take } })
    return Response.json(path === '/lanes/route' ? { target: 'lane', rule: 'mesh-scheduled' } : { ok: true })
  } })
  clean.push(() => local.stop(true))
  const d = await daemon({ CHANNEL_INBOX_ONLY: '1', ONSEN_TAKE: '', AGENT_INBOX_SELF: 'adam', ONSEN_PULL: 'adam', ONSEN_CALL_STATE: '0',
    LANES_TG_PORT: String(local.port), BTCC_API_BASE: 'http://127.0.0.1:' + local.port }, take ? 200 : 409)
  if (take) await waitFor(() => requests.includes('/healthz'))
  else await waitFor(() => d.log().includes('first start of the pull'))
  await daemonPost(d.base, '/inject', { from: 'scheduler', text: '[scheduled][c2][run:761] check', run_id: '761' })
  expect(requests).toContain('/lanes/route')
  const acks = () => requests.filter(p => p === '/api/scheduler/runs/761/ack')
  if (!take) await waitFor(() => acks().length > 0)
  expect(acks()).toHaveLength(take ? 0 : 1)
})

test.each(['lane without receipt', 'main without receipt', 'main receipt', 'main CLI', 'main CLI equals'])('a normal schedule stays owed until its receipt is filed (%s)', async route => {
  const { d, client, offers, hook } = await connectedMain(root => ({ ...scriptedLane(root), LANES_CLOSE_GRACE_MS: '100' }))
  const run = '764', id = '8612', summary = 'Checked the two snapshots.'
  d.f.scheduleCalls.set(id, { id, run, result: null })
  const row = d.f.add('normal-schedule', 'schedule', { from: 'scheduler', call_id: id, refs: [{ kind: 'run', value: run }],
    payload: { text: '[scheduled][check][run:764] compare the snapshots', line: 'call', run_id: run, frequency: 'high' } })
  await waitFor(() => row.claim?.session_id != null)
  if (route === 'lane without receipt') {
    writeFileSync(join(d.root, 'release-lane'), '')
  } else {
    await waitFor(() => d.log().includes('(the main)'))
    const closed = await client.callTool({ name: 'lane_close', arguments: { lane_id: row.claim!.session_id } })
    expect(JSON.stringify(closed.content)).toContain('closing ')
    await waitFor(() => offers.some(n => n.content.includes('compare the snapshots')), 10000)
    await hook('UserPromptSubmit', { dids: offers.find(n => n.content.includes('compare the snapshots')).meta.did.split(',') })
    await waitFor(() => row.claim?.session_id === 'main')
    if (route === 'main receipt') {
      expect(JSON.stringify((await client.callTool({ name: 'receipt', arguments: { run_id: run, outcome: 'done', summary } })).content)).toContain('Call result queued')
    } else if (route.startsWith('main CLI')) {
      const args = route === 'main CLI equals' ? `--outcome=failed --note="${summary}"` : `--outcome ok --note "${summary}"`
      const prefix = route === 'main CLI equals' ? 'timeout 30 ' : ''
      const answer = await hook('PreToolUse', { tool_name: 'Bash', tool_input: { command: `${prefix}./bin/btcc-receipt complete ${run} ${args}` } })
      expect(answer.deny).toContain('Call result queued')
    }
    await hook('Stop', { phase: 'final' })
  }
  await waitFor(() => route.includes('without') ? row.reason === 'owed' : row.state === 'completed', 10000)
  const result = d.f.scheduleCalls.get(id)!.result
  const put = d.f.calls.findIndex(c => c.path === '/v1/calls/' + id + '/state')
  const completed = d.f.calls.findIndex(c => c.path.endsWith('/' + row.id + '/report') && c.body.outcome === 'completed')
  if (route.includes('without')) {
    expect(put).toBe(-1)
    expect(result).toBeNull()
    expect(completed).toBe(-1)
    expect(row.state).toBe('claimed')
    if (route === 'lane without receipt') {
      const lane = row.claim!.session_id!, claim = row.claim!.id
      writeFileSync(join(d.root, 'receipt-input.json'), JSON.stringify({ call_id: id, summary, steps: [{ step: 'Verify snapshots', done: true }] }))
      const next = d.f.add('later-lane-turn', 'self', { from: 'adam', session_id: lane, payload: { text: 'C2 scheduled receipt from the previous turn' } })
      // Filing the old receipt leaves this turn's own obligation open for its usual exit handoff.
      await waitFor(() => row.state === 'completed' && d.f.history.some(h => h.item_id === next.id && h.body.outcome === 'reassigned'), 10000)
      expect(d.f.history.filter(h => h.item_id === row.id).map(h => [h.body.outcome, h.body.claim_id])).toEqual([
        ['in_session', claim], ['owed', claim], ['completed', claim],
      ])
      expect(d.f.calls.filter(c => c.path === '/v1/calls/' + id + '/state')).toHaveLength(1)
      expect(d.f.scheduleCalls.get(id)!.result).toEqual({ outcome: 'ok', body: { format: 'markdown', text: summary + '\n\n- [x] Verify snapshots' } })
    } else {
      const late = await client.callTool({ name: 'receipt', arguments: { run_id: run, outcome: 'done', summary } })
      expect(JSON.stringify(late.content)).toContain('Call result queued')
      await waitFor(() => row.state === 'completed')
      expect(d.f.scheduleCalls.get(id)!.result).toEqual({ outcome: 'ok', body: { format: 'markdown', text: summary } })
      const writes = d.f.calls.filter(c => c.path === '/v1/calls/' + id + '/state' || c.path.endsWith('/' + row.id + '/report') && c.body.outcome === 'completed')
      expect(writes.map(c => c.body.result?.outcome ?? c.body.outcome)).toEqual(['ok', 'completed'])
    }
  } else {
    expect(result).toEqual({ outcome: route === 'main CLI equals' ? 'failed' : 'ok', body: { format: 'markdown', text: summary } })
    expect(put).toBeGreaterThanOrEqual(0)
    expect(completed).toBeGreaterThan(put)
    expect(row.events?.at(-1)?.note).toBeNull()
  }
}, 20000)

test.each(['wrong Call then CLI after restart', 'background Bash', 'live subagent'])('the main files a handed schedule from a later task-notification turn (%s)', async route => {
  const { d, hook, client, offers, transcript } = await connectedMain(root => {
    writeFileSync(join(root, 'hold-after-handoff'), '')
    return scriptedLane(root)
  })
  const bash = route === 'background Bash', restart = route.startsWith('wrong Call')
  const run = bash ? '7796' : '7768', call = bash ? '2396' : '2308', summary = 'Verified the background result.'
  const text = `[scheduled][check][run:${run}] explicit handover`
  d.f.scheduleCalls.set(call, { id: call, run, result: null })
  const row = d.f.add('handed-schedule', 'schedule', { from: 'scheduler', call_id: call, refs: [{ kind: 'run', value: run }],
    payload: { text, line: 'call', run_id: run, frequency: 'high' } })
  await waitFor(() => row.claim?.session_id?.includes('.reflex.') === true)
  writeFileSync(join(d.root, 'release-lane'), '')
  await waitFor(() => offers.some(n => n.content.includes(text)), 10000)
  await hook('UserPromptSubmit', { dids: offers.find(n => n.content.includes(text)).meta.did.split(',') })
  await waitFor(() => row.claim?.session_id === 'main')
  const claim = row.claim!.id
  unlinkSync(join(d.root, 'hold-after-handoff'))
  await waitFor(() => d.journal().some(r => r.rec === 'run' && r.state === 'exited'))
  expect(row.state).toBe('claimed')
  expect(d.f.scheduleCalls.get(call)!.result).toBeNull()
  const children = join(transcript.slice(0, -'.jsonl'.length), 'subagents')
  const child = join(children, 'agent-verify.jsonl')
  if (bash) {
    const tool = { tool_name: 'Bash', tool_input: { command: 'sleep 10', run_in_background: true } }
    await hook('PreToolUse', tool)
    await hook('PostToolUse', { ...tool, tool_response: 'Command running in background.' })
    await hook('Stop', { phase: 'owed' })
  } else if (restart) {
    const wrong = await client.callTool({ name: 'receipt', arguments: { run_id: run, call_id: '9999', summary } })
    expect(wrong.isError).toBe(true)
  } else {
    mkdirSync(children, { recursive: true })
    writeFileSync(child, JSON.stringify({ type: 'assistant', message: { content: 'Verifying the snapshots.' } }) + '\n')
  }
  await hook('Stop', { phase: 'final' })
  if (restart || bash) {
    await waitFor(() => row.reason === 'owed' && JSON.parse(readFileSync(join(d.root, 'tg/onsen/claims.json'), 'utf8')).claims[row.id]?.awaitingReceipt, 8000)
    expect(row.state).toBe('claimed')
    expect(d.f.history.filter(h => h.item_id === row.id && h.body.outcome === 'completed')).toHaveLength(0)
    expect(d.f.scheduleCalls.get(call)!.result).toBeNull()
  }
  if (restart) {
    await client.close()
    await d.restart()
    await hook('SessionStart', { source: 'startup' })
  } else if (!bash) {
    await waitFor(() => row.reason === 'background', 8000)
    unlinkSync(child)
  }
  const prompt_id = 'background-finished'
  await hook('UserPromptSubmit', { prompt_id, source: 'task-notification', dids: [] })
  const cli = (prompt = prompt_id) => hook('PreToolUse', { prompt_id: prompt, tool_name: 'Bash', tool_input: { command: `btcc-receipt complete ${run} --note "${summary}"` } })
  expect(row.claim?.id).toBe(claim)
  if (restart) expect((await cli()).deny).toContain('Call result queued')
  else {
    const answer = await client.callTool({ name: 'receipt', arguments: { run_id: run, outcome: 'done', summary } })
    expect(answer.isError).not.toBe(true)
    expect(JSON.stringify(answer.content)).toContain('Call result queued')
  }
  await waitFor(() => d.f.scheduleCalls.get(call)!.result !== null)
  expect(d.f.scheduleCalls.get(call)!.result).toEqual({ outcome: 'ok', body: { format: 'markdown', text: summary } })
  if (!restart) await hook('Stop', { prompt_id, phase: 'final' })
  await waitFor(() => row.state === 'completed', 8000)
  const done = `Call ${call} 已完成，無須重送。`
  expect((await cli(restart ? prompt_id : '')).deny).toBe(done)
  if (!restart) {
    const duplicate = await client.callTool({ name: 'receipt', arguments: { call_id: call, outcome: 'done', summary: 'another result' } })
    expect(duplicate.isError).not.toBe(true)
    expect(duplicate.content).toEqual([{ type: 'text', text: done }])
  }
  expect(d.f.calls.filter(c => c.path === `/v1/calls/${call}/state`)).toHaveLength(1)
  expect(d.f.history.filter(h => h.item_id === row.id && h.body.outcome === 'completed').map(h => h.body.claim_id)).toEqual([claim])
}, 26000)

test.each(['missing', 'ended', 'forbidden', 'unavailable'])('only the main claim can close a delayed Item for a %s Call', async scenario => {
  const { d, client } = await connectedMain()
  await client.close()
  const id = '8611', text = 'This scheduler task was handed back while main was away.'
  d.f.callLookups.set(id, scenario === 'ended' ? { status: 200, state: 'completed' } : { status: { missing: 404, forbidden: 403, unavailable: 503 }[scenario]! })
  const row = d.f.add('delayed-call', 'schedule', { session_id: 'main', reason: 'reassigned', note: 'For main', from: 'scheduler',
    call_id: id, refs: [{ kind: 'run', value: '763' }], payload: { text, line: 'call', run_id: '763' } })
  const local = () => {
    const msgs = d.journal().filter(r => r.rec === 'msg')
    const id = msgs.find(r => r.onsen_items?.some((i: any) => i.onsen_item_id === row.id))?.id
    return msgs.filter(r => r.id === id)
  }
  await waitFor(() => local().length > 0)
  expect(row.state).toBe('waiting')
  expect(local().at(-1).state).toBe('queued')
  expect(d.f.calls.some(c => c.path === '/v1/calls/' + id)).toBe(false)
  const again = new Client({ name: 'returning-main', version: '1' }, { capabilities: {} })
  const offers: any[] = []
  again.fallbackNotificationHandler = async n => { if (n.method === 'notifications/claude/channel') offers.push(n.params) }
  await again.connect(new StreamableHTTPClientTransport(new URL(d.base + '/mcp'), { requestInit: { headers: { Authorization: 'Bearer test-loopback' } } }))
  clean.push(() => again.close())
  const terminal = scenario === 'missing' || scenario === 'ended'
  const lookups = () => d.f.calls.filter(c => c.path === '/v1/calls/' + id)
  if (terminal) await waitFor(() => row.state === 'completed', 12000)
  else {
    await waitFor(() => lookups().length >= 2, 12000)
    expect(row.state).toBe('claimed')
    expect(row.failures).toBe(0)
    expect(d.f.history.filter(h => h.item_id === row.id)).toHaveLength(0)
    d.f.callLookups.set(id, { status: 200, state: 'accepted' })
    await waitFor(() => offers.some(o => o.content.includes(text)), 12000)
    expect(d.f.calls.filter(c => c.path.endsWith('/take') && c.body.item_ids.includes(row.id))).toHaveLength(1)
  }
  const take = d.f.calls.findIndex(c => c.path.endsWith('/take') && c.body.item_ids.includes(row.id))
  const get = d.f.calls.findIndex(c => c.path === '/v1/calls/' + id)
  const reported = d.f.calls.findIndex(c => c.path.endsWith('/' + row.id + '/report'))
  expect(take).toBeGreaterThanOrEqual(0)
  expect(get).toBeGreaterThan(take)
  if (terminal) expect(reported).toBeGreaterThan(get)
  expect(d.f.calls.filter(c => c.path === '/v1/calls/' + id + '/state')).toHaveLength(0)
  if (terminal) {
    expect(row.state).toBe('completed')
    expect(row.events?.at(-1)?.note).toContain('Call 已不在')
    expect(local().at(-1).reason).toContain('Call 已不在')
  } else {
    expect(row.state).not.toBe('completed')
    expect(local().some(r => r.state === 'done')).toBe(false)
  }
}, 18000)

test('a peer receipt reaches its Call before the Item completes, including a retry after 202', async () => {
  const id = '8610', summary = 'Verified the peer snapshot for the caller.'
  const d = await daemon({}, 200, root => {
    writeFileSync(join(root, 'receipt-input.json'), JSON.stringify({ call_id: id, outcome: 'done', summary }))
    const peers = join(root, 'peers.json')
    writeFileSync(peers, JSON.stringify({ eve: {} }))
    return { ...scriptedLane(root), LANES_WAKE_DECIDE: 'adam', AGENT_INBOX_REGISTRY: peers }
  })
  d.f.scheduleCalls.set(id, { id, run: '', result: null })
  d.f.resultStatuses.set(id, [202, 200])
  const row = d.f.add('peer-result', 'call', { from: 'eve', call_id: id, payload: { text: 'peer receipt', line: 'call', msg_id: 801, logged: true } })
  await waitFor(() => row.claim?.session_id != null)
  writeFileSync(join(d.root, 'release-lane'), '')
  const puts = () => d.f.calls.filter(c => c.path === `/v1/calls/${id}/state`)
  await waitFor(() => puts().length === 1)
  expect(row.state).toBe('claimed')
  await waitFor(() => row.state === 'completed', 12000)
  expect(puts()).toHaveLength(2)
  expect(puts()[0]!.key).toBeTruthy()
  expect(puts()[0]!.key).toBe(puts()[1]!.key)
  expect(d.f.scheduleCalls.get(id)!.result).toEqual({ outcome: 'ok', body: { format: 'markdown', text: summary } })
  const completed = d.f.calls.findIndex(c => c.path.endsWith('/' + row.id + '/report') && c.body.outcome === 'completed')
  expect(completed).toBeGreaterThan(d.f.calls.indexOf(puts()[1]!))
}, 18000)

test('a lane run that holds no Call files its receipt in the local ledger, as a pulling daemon does (Chiron #202284)', async () => {
  const summary = 'Read the mail; nothing owed.'
  const d = await daemon({}, 200, root => {
    writeFileSync(join(root, 'receipt-input.json'), JSON.stringify({ outcome: 'done', summary, did: 'read it', needs_main: '' }))
    const peers = join(root, 'peers.json')
    writeFileSync(peers, JSON.stringify({ eve: {} }))
    return { ...scriptedLane(root), LANES_WAKE_DECIDE: 'adam', AGENT_INBOX_REGISTRY: peers }
  })
  const row = d.f.add('peer-mail', 'mail', { from: 'eve', payload: { text: 'peer receipt', line: 'mail', msg_id: 802, logged: true } })
  await waitFor(() => row.claim?.session_id != null)
  writeFileSync(join(d.root, 'release-lane'), '')
  const receipt = join(d.root, 'scheduler-receipt')
  await waitFor(() => existsSync(receipt), 12000)
  expect(readFileSync(receipt, 'utf8')).not.toContain('請寫明 run 或 Call 編號')
  expect(d.f.calls.some(c => c.path.startsWith('/v1/calls/'))).toBe(false)
}, 18000)

test('main receipt(run_id) settles an already receipted running schedule without replacing its result', async () => {
  const { d, client, hook, offers } = await connectedMain()
  const run = '10008', call = '19123', text = 'Check the previous backup'
  d.f.scheduleCalls.set(call, { id: call, run, result: null })
  const row = d.f.add('54503', 'schedule', { session_id: 'main', reason: 'reassigned', from: 'scheduler',
    call_id: call, refs: [{ kind: 'run', value: run }], payload: { text, line: 'call', run_id: run } })
  await waitFor(() => offers.some(n => n.content.includes(text)), 10000)
  await hook('UserPromptSubmit', { dids: offers.find(n => n.content.includes(text)).meta.did.split(',') })
  await waitFor(() => row.claim?.session_id === 'main')
  // The first lane's result arrived after admission, while its Call is still running.
  d.f.scheduleCalls.get(call)!.result = { outcome: 'ok' }
  const answer = await client.callTool({ name: 'receipt', arguments: { run_id: run, outcome: 'failed', summary: 'another result' } })
  expect(answer.isError).not.toBe(true)
  expect(JSON.stringify(answer.content)).toContain('Call 19123 已有回執')
  await waitFor(() => row.state === 'completed')
  expect(d.f.scheduleCalls.get(call)!.result).toEqual({ outcome: 'ok' })
  expect(d.f.calls.filter(c => c.path === '/v1/calls/19123/state')).toBeEmpty()
}, 16000)

test.each([false, true])('healthy schedule restored before its lane starts, refs.run_id included = %s', async withRunId => {
  const thread = 'adam#t-000143', run = '11689', call = '19143'
  const refs = { schedule: '143', run, ...(withRunId ? { run_id: run } : {}) }
  const d = await daemon({ LANES_WAKE_DECIDE: 'adam', LANES_MAX: '0' }, 200, root => {
    const t = { id: thread, key_kind: 'schedule', key: refs.schedule, state: 'open', lane: null, peer: null, hops: 2, tokens: 0 }
    writeFileSync(join(root, '.lanes/state.json'), JSON.stringify({ threads: { [thread]: t } }))
    writeFileSync(join(root, 'receipt-input.json'), JSON.stringify({ run_id: run, outcome: 'done',
      steps: [{ step: 'Check snapshots', done: true }], summary: 'Checked snapshots.' }))
    writeFileSync(join(root, 'release-lane'), '')
    return scriptedLane(root)
  })
  d.f.scheduleCalls.set(call, { id: call, run, result: null })
  const item = d.f.add('54143', 'schedule', { from: 'scheduler', call_id: call,
    refs: Object.entries(refs).map(([kind, value]) => ({ kind, value })),
    payload: { text: '[scheduled][hourly][run:11689] C2 scheduled receipt', line: 'call', run_id: run, frequency: 'high' } })
  const runs = () => d.journal().filter(r => r.rec === 'run' && r.event === 'item-54143-v1')
  await waitFor(() => runs().some(r => r.state === 'queued'))
  await d.restart()
  expect(runs().map(r => r.state)).toEqual(['queued'])
  const ev = runs()[0]!.ev
  expect(ev).toMatchObject({ verified: true, from: 'scheduler', tkey: { thread, key_kind: 'schedule', via: 'field' } })
  expect(ev.refs).toEqual(refs)
  expect(ev.thread).toBeUndefined()
  const d2 = await daemonPost(d.base, '/lanes/route', ev)
  expect(d2).toMatchObject({ target: 'lane', rule: 'wake:scheduled', thread })
  expect(runs().map(r => r.state)).toEqual(['queued', 'queued'])
  await d.restart(env => { env.LANES_MAX = '1' })
  await waitFor(() => item.state === 'completed')
  expect(d.f.history.filter(h => h.item_id === item.id).map(h => h.body.outcome)).toEqual(['in_session', 'completed'])
  expect(runs().filter(r => r.state === 'running').map(r => r.lane)).toEqual([d2.lane])
  expect(readFileSync(join(d.root, 'fixture-prompts.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1)
}, 16000)

test.each([
  ['stopped', 'new run'], ['open', 'new run'], ['closed', 'new run'],
  ['open', 'finished run with a new Call'], ['stopped', 'finished run with a new Call'],
])('hourly schedule after daemon restart, prior thread %s, %s', async (state, delivery) => {
  const calls: { lane: string; thread: string; hop: number }[] = []
  const inbox = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    const path = new URL(req.url).pathname
    if (path === '/onsen/legacy-pending') return Response.json({ member: 'adam', pending: [] })
    if (path !== '/lanes/send') return new Response(null, { status: 404 })
    const body = await req.json()
    if (body.line === 'call') calls.push(body)
    return Response.json({ delivered: true, msgId: 209500 + calls.length, text: 'sent' })
  } })
  clean.push(() => inbox.stop(true))
  const d = await daemon({ LANES_WAKE_DECIDE: 'adam', LANES_INBOX_PORT: String(inbox.port) }, 200, root => {
    const peers = join(root, 'peers.json')
    writeFileSync(peers, JSON.stringify({ eve: {}, cain: {} }))
    writeFileSync(join(root, 'release-lane'), '')
    return { ...scriptedLane(root), AGENT_INBOX_REGISTRY: peers }
  })
  const saved = () => JSON.parse(readFileSync(join(d.lanes, 'state.json'), 'utf8'))
  const add = (n: number, runNumber = n, callNumber = n) => {
    const runId = String(7000 + runNumber), id = String(19000 + callNumber)
    writeFileSync(join(d.root, 'receipt-input.json'), JSON.stringify({ run_id: runId, outcome: 'done',
      steps: [{ step: 'Check snapshots', done: true }], summary: 'Checked snapshots.' }))
    if (callNumber === n) d.f.scheduleCalls.set(id, { id, run: runId, result: null })
    return d.f.add(String(54000 + n), 'schedule', { from: 'scheduler', call_id: id,
      refs: [{ kind: 'schedule', value: '88' }, { kind: 'run', value: runId }],
      payload: { text: `[scheduled][gen-race-hourly][run:${runId}] C2 scheduled receipt`, line: 'call', run_id: runId, frequency: 'high' } })
  }
  const run = async (n: number, runNumber = n) => {
    const row = add(n, runNumber)
    const reports = () => d.f.history.filter(h => h.item_id === row.id).map(h => h.body.outcome)
    await waitFor(() => row.state === 'completed' || reports().includes('reassigned'))
    expect(reports()).toEqual(['in_session', 'completed'])
    expect(calls).toHaveLength(2 * n)
    const { thread, lane } = calls.at(-1)!
    expect(calls.slice(-2)).toMatchObject([{ thread, lane, hop: n === 1 ? 2 : 1 }, { thread, lane, hop: n === 1 ? 3 : 2 }])
    await waitFor(() => saved().threads[thread].lane === null)
    expect(saved().threads[thread]).toMatchObject({ key_kind: 'schedule', key: '88', state: 'open' })
    return { thread, lane }
  }
  const a = await run(1)
  if (state === 'stopped') {
    const stop = await daemonPost(d.base, '/lanes/outbound-check', { thread: a.thread, hop: 7 })
    expect(stop).toMatchObject({ ok: false, why: 'hop 7 > limit 6' })
    expect(saved().threads[a.thread]).toMatchObject({ stopped: stop.why, peer: 'eve' })
  }
  const first = d.journal().find(r => r.rec === 'run' && r.state === 'queued')!.ev
  expect(first.refs).toMatchObject({ schedule: '88', run: '7001' })
  await d.restart(() => {
    if (state !== 'closed') return
    const s = saved()
    s.threads[a.thread].state = 'closed'
    writeFileSync(join(d.lanes, 'state.json'), JSON.stringify(s))
  })
  const route = (ev: object) => daemonPost(d.base, '/lanes/route', ev)
  const b = await run(2, delivery === 'new run' ? 2 : 1)
  expect(b.lane).not.toBe(a.lane)
  expect(b.thread === a.thread).toBe(state === 'open')
  expect(saved().thread_keys['schedule\u000188']).toBe(b.thread)
  const lanes = [a.lane, b.lane]
  if (state !== 'open') {
    expect(saved().threads[a.thread]).toMatchObject({ state: 'closed', hops: 3 })
    const peer = { id: 'mesh-99999', source: 'mesh', from: 'eve', verified: true, line: 'call', item_kind: 'peer_call',
      thread: a.thread, text: 'Snapshot result', no_reply: true, refs: { schedule: '88', run: '7003' } }
    expect(await route(peer)).toMatchObject({ target: state === 'stopped' ? 'ledger' : 'main', thread: a.thread })
    expect(saved().threads[a.thread].state).toBe('closed')
    expect(saved().threads[b.thread].hops).toBe(2)
  }
  if (state === 'stopped' && delivery === 'new run') {
    expect(saved().threads[a.thread].stopped).toBe('hop 7 > limit 6')
    const late = d.f.add('late-answer', 'call', { from: 'eve', payload: { text: 'Snapshot sent.', msg_id: 99001,
      thread: a.thread, line: 'call', no_reply: true, logged: true } })
    await waitFor(() => late.state === 'completed')
    expect(d.f.history.filter(h => h.item_id === late.id).map(h => h.body.outcome)).toEqual(['completed'])
    expect(saved().threads[a.thread].state).toBe('closed')
    await d.restart()
    expect(saved().thread_keys['schedule\u000188']).toBe(b.thread)
    for (let n = 3; n <= 50; n++) {
      const next = await run(n)
      expect(next.thread).toBe(b.thread)
      lanes.push(next.lane)
    }
  }
  expect(new Set(lanes).size).toBe(lanes.length)
  expect(Object.keys(saved().threads)).toHaveLength(state === 'open' ? 1 : 2)
  const journal = d.journal().filter(r => r.rec === 'run')
  expect(journal.filter(r => r.state === 'queued').map(r => r.lane)).toEqual(lanes)
  expect(journal.filter(r => r.state === 'running').map(r => r.lane)).toEqual(lanes)
  expect(journal.filter(r => r.reason === 'dropped')).toHaveLength(0)
  if (delivery === 'new run' && state !== 'closed') {
    // A different Item for a terminal Call must reach the receiver's ordinary completion check.
    const repeat = add(51, 1, 1)
    await waitFor(() => repeat.state === 'completed')
    expect(d.f.history.filter(h => h.item_id === repeat.id).map(h => h.body.outcome)).toEqual(['completed'])
    expect(repeat.events?.at(-1)?.note).toContain('Call 已不在')
    expect(d.journal().filter(r => r.rec === 'run' && r.state === 'running').map(r => r.lane)).toEqual(lanes)
    expect(calls).toHaveLength(2 * lanes.length)
  }
  // Re-routing reaches the usual receiver or thread gate. Count these attempts separately from the runs above.
  const replay = async (ev: object, thread: string, why = 'Onsen item no longer waiting') => {
    const decision = await route(ev)
    expect(decision).toMatchObject({ target: 'lane', rule: 'wake:scheduled' })
    expect(saved().lanes[decision.lane].thread).toBe(thread)
    const exit = () => d.journal().find(r => r.rec === 'run' && r.lane === decision.lane && r.state === 'exited')
    await waitFor(() => !!exit())
    expect(exit()).toMatchObject({ reason: 'dropped', why })
  }
  const queued = journal.filter(r => r.state === 'queued')
  await replay({ ...first, tkey: undefined }, b.thread)
  await replay(queued[1]!.ev, b.thread)
  if (state === 'stopped' && delivery === 'new run') {
    const stopped = 'thread stopped (hop 7 > limit 6)'
    await replay({ ...first, onsen_items: undefined, id: 'mesh-bound', tkey: { ...first.tkey, thread: a.thread } }, a.thread, stopped)
    expect((await daemonPost(d.base, '/lanes/outbound-check', { thread: b.thread, hop: 7 })).ok).toBe(false)
    const last = queued.at(-1)!.ev
    await d.restart()
    await replay(last, b.thread)
    await replay({ ...last, tkey: undefined }, b.thread)
    await replay({ ...last, tkey: undefined, onsen_items: undefined }, b.thread, stopped)
    expect(saved().threads[b.thread].stopped).toBe('hop 7 > limit 6')
  }
  expect(saved().thread_keys['schedule\u000188']).toBe(b.thread)
  expect(Object.keys(saved().threads)).toHaveLength(state === 'open' ? 1 : 2)
  expect(d.journal().filter(r => r.rec === 'run' && r.state === 'running').map(r => r.lane)).toEqual(lanes)
  expect(calls).toHaveLength(2 * lanes.length)
}, 60000)

test('schedule 10008 sends one mail and files its receipt before cap_turns without another dispatch', async () => {
  const mail: unknown[] = []
  const inbox = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    const path = new URL(req.url).pathname
    if (path === '/onsen/legacy-pending') return Response.json({ member: 'adam', pending: [] })
    if (path !== '/lanes/send') return new Response(null, { status: 404 })
    mail.push(await req.json())
    return Response.json({ delivered: true, msgId: 209501 + mail.length, text: 'sent' })
  } })
  clean.push(() => inbox.stop(true))
  const run = '10008', call = '19123'
  const d = await daemon({ LANES_INBOX_PORT: String(inbox.port), LANES_RECEIPT_STEPS: '1' }, 200, root => {
    writeFileSync(join(root, 'receipt-input.json'), JSON.stringify({ run_id: run, outcome: 'done',
      steps: [{ step: 'Send backup report', done: true }], summary: 'Backup completed.' }))
    return scriptedLane(root)
  })
  d.f.scheduleCalls.set(call, { id: call, run, result: null })
  const row = d.f.add('54503', 'schedule', { from: 'scheduler', call_id: call, refs: [{ kind: 'run', value: run }],
    payload: { text: '[scheduled][desk-wallet-backup-daily][run:10008] C2 scheduled receipt', line: 'call', run_id: run } })
  await waitFor(() => !!row.claim?.session_id)
  writeFileSync(join(d.root, 'release-lane'), '')
  const reports = () => d.f.history.filter(h => h.item_id === row.id).map(h => h.body.outcome)
  const exits = () => d.journal().filter(r => r.rec === 'run' && r.state === 'exited')
  await waitFor(() => exits().length > 0 && row.state === 'completed')
  expect(readFileSync(join(d.root, 'scheduler-receipt'), 'utf8')).toContain('Call result queued for scheduler run 10008.')
  expect(exits()).toMatchObject([{ reason: 'cap_turns', exit_code: 1 }])
  expect(mail).toMatchObject([{ line: 'mail', to: 'nestor' }])
  expect(reports()).toEqual(['in_session', 'completed'])
  expect(row.state).toBe('completed')
  expect(d.f.scheduleCalls.get(call)!.result).toMatchObject({ outcome: 'ok' })
  const remote = await fetch(d.f.base + '/v1/calls/' + call, { headers: { Authorization: 'Bearer test-member' } })
  expect((await remote.json()).data.state).toBe('completed')
  expect(d.f.calls.filter(c => c.path === '/v1/calls/' + call + '/state')).toHaveLength(1)
  expect(d.f.calls.filter(c => c.path.endsWith('/take') && c.body.item_ids.includes(row.id))).toHaveLength(1)
  expect(d.journal().filter(r => r.rec === 'run' && r.state === 'running')).toHaveLength(1)
}, 12000)

for (const [callState, outcome, namedCall] of [
  ['0', 'failed', true], ['1', 'failed', false], ['1', 'nothing-to-do', true],
] as const) test(`C2 scheduled receipt ${outcome} supplements the Call, legacy progress ${callState}, named Call ${namedCall}`, async () => {
  const callId = '8602', runId = '762'
  const summary = outcome === 'failed' ? 'The snapshot could not be verified.' : 'There was no new snapshot.'
  const steps = [{ step: 'Read the schedule', done: true }, { step: 'Verify the snapshot', done: outcome !== 'failed', note: summary }]
  const result = { outcome: outcome === 'nothing-to-do' ? 'nothing_to_do' : outcome, body: { format: 'markdown', text: summary + '\n\n- [x] Read the schedule\n- [' + (steps[1]!.done ? 'x' : ' ') + '] Verify the snapshot — ' + summary } }
  const relays: string[] = []
  const inbox = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    await req.text()
    if (new URL(req.url).pathname === '/onsen/legacy-pending') return Response.json({ member: 'adam', pending: [] })
    relays.push(new URL(req.url).pathname)
    return Response.json({ id: 762 })
  } })
  clean.push(() => inbox.stop(true))
  const d = await daemon({ LANES_INBOX_PORT: String(inbox.port), ONSEN_CALL_STATE: callState, LANES_RECEIPT_STEPS: '1' }, 200, root => {
    writeFileSync(join(root, 'receipt-input.json'), JSON.stringify({ ...(namedCall ? { run_id: runId } : {}), outcome, steps, summary }))
    const dir = join(root, 'tg/lanes')
    mkdirSync(dir, { recursive: true })
    const obligation = { id: 'receipt-previous', kind: 'receipt', level: 'run', run_id: '760', state: 'handed' }
    const prior = { ts: new Date().toISOString(), rec: 'event', id: 'c1-take', state: 'open', obligations: [obligation] }
    writeFileSync(join(dir, 'state.jsonl'), [
      { ...prior, onsen_items: [{ onsen_item_id: 'previous-take', kind: 'schedule' }] }, { ...prior, id: 'previous-pull' },
    ].map(e => JSON.stringify(e)).join('\n') + '\n')
    return scriptedLane(root)
  })
  d.f.scheduleCalls.set(callId, { id: callId, run: runId, result: null })
  const schedule = d.f.add('schedule', 'schedule', { from: 'scheduler', call_id: callId, refs: [{ kind: 'run', value: runId }],
    payload: { text: '[scheduled][check][run:762] C2 scheduled receipt', line: 'call', run_id: '762', frequency: 'high' } })
  await waitFor(() => d.f.history.some(h => h.item_id === schedule.id && h.body.outcome === 'in_session'))
  writeFileSync(join(d.root, 'release-lane'), '')
  await waitFor(() => schedule.state === 'completed')
  expect(readFileSync(join(d.root, 'scheduler-receipt'), 'utf8')).toContain('Call result queued')
  expect(d.f.scheduleCalls.get(callId)!.result).toEqual(result)
  const resultAt = d.f.calls.findIndex(c => c.path === `/v1/calls/${callId}/state`)
  const completedAt = d.f.calls.findIndex(c => c.path === `/v1/items/${schedule.id}/report` && c.body.outcome === 'completed')
  expect(resultAt).toBeGreaterThanOrEqual(0)
  expect(completedAt).toBeGreaterThan(resultAt)
  const reports = d.f.history.filter(h => h.item_id === schedule.id)
  expect(reports.map(h => h.body.outcome)).toEqual(['in_session', 'completed'])
  expect(reports[1]!.body).not.toHaveProperty('note')
  expect(schedule.failures).toBe(0)
  expect(d.f.calls.filter(c => c.path.endsWith('/take') && c.body.item_ids.includes(schedule.id))).toHaveLength(1)
  expect(relays).not.toContain('/lanes/scheduler-taken')
  expect(relays).not.toContain('/lanes/scheduler')
  expect(d.f.calls.filter(c => c.path === '/v1/calls').map(c => c.query.get('ref_value'))).toEqual([])
  expect(d.f.calls.filter(c => c.path.endsWith('/state')).map(c => [c.path, c.body])).toEqual([[`/v1/calls/${callId}/state`, { result }]])
  const events = d.journal().filter(r => r.rec === 'event')
  expect(events.filter(r => r.id === 'previous-pull')).toHaveLength(1)
  expect(events.filter(r => r.id === 'c1-take').at(-1).obligations[0].state).toBe('waived')
  const arrived = events.find(r => r.onsen_items?.some((i: any) => i.onsen_item_id === schedule.id))
  expect(arrived.obligations.some((o: any) => o.kind === 'receipt')).toBe(false)
}, 12000)

test.each(['running', 'queued', 'graceful exit', 'running mail', 'restart after main bind'])('main lane_close hands the %s Item back to an idle main with the note before its text', async phase => {
  const { d, client, hook, offers } = await connectedMain(root => ({ ...scriptedLane(root), LANES_MAX: '1',
    LANES_WAKE_DECIDE: 'adam', LANES_CLOSE_GRACE_MS: phase === 'graceful exit' ? '5000' : '150' }))
  const busy = phase === 'queued' ? d.f.add('occupy-slot', 'alert', { from: 'alert-dispatcher', payload: { text: '[P2] occupy slot', line: 'call' } }) : null
  if (busy) await waitFor(() => busy.claim?.session_id != null)
  const text = 'original work for ' + phase
  // A no-reply mail has no open obligation that could hand it back through the ordinary exit rule.
  const row = phase === 'running mail'
    ? d.f.add('closed-mail', 'mail', { from: 'eve', payload: { text, line: 'mail', no_reply: true } })
    : d.f.add('closed-lane-item', 'call', { from: 'eve', payload: { text, line: 'call' } })
  const routes = () => d.journal().filter(r => r.rec === 'run' && r.state === 'queued' && r.ev?.onsen_items?.[0]?.onsen_item_id === row.id)
  await waitFor(() => routes().length > 0)
  const lane = routes()[0].lane
  if (busy) expect(row.state).toBe('waiting')
  else await waitFor(() => row.claim?.session_id === lane)
  await waitFor(() => d.log().includes('(the main)') && d.journal().some(r => r.rec === 'main' && r.state === 'idle'))
  const reply = await client.callTool({ name: 'lane_close', arguments: { lane_id: lane } })
  expect(JSON.stringify(reply.content)).toContain((busy ? 'closed ' : 'closing ') + lane)
  if (phase === 'graceful exit') writeFileSync(join(d.root, 'release-lane'), '')
  await waitFor(() => offers.some(n => n.content.endsWith(text)), 8000)
  if (busy) expect(busy.claim?.session_id).toBeTruthy()
  const offer = offers.find(n => n.content.endsWith(text))
  expect(offer.content).toEndWith('分身被關掉\n' + text)
  const hand = d.f.history.filter(h => h.item_id === row.id && h.body.outcome === 'reassigned')
  expect(hand).toHaveLength(1)
  expect(hand[0]!.body.note).toBe('分身被關掉')
  expect(row.claim!.id).not.toBe(hand[0]!.body.claim_id)
  await hook('UserPromptSubmit', { dids: offer.meta.did.split(',') })
  await waitFor(() => row.claim?.session_id === 'main')
  if (phase === 'restart after main bind') {
    await client.close()
    await d.restart()
    const again = new Client({ name: 'main-after-cut', version: '1' }, { capabilities: {} })
    const received: any[] = []
    again.fallbackNotificationHandler = async n => { if (n.method === 'notifications/claude/channel') received.push(n.params) }
    await again.connect(new StreamableHTTPClientTransport(new URL(d.base + '/mcp'), { requestInit: { headers: { Authorization: 'Bearer test-loopback' } } }))
    clean.push(() => again.close())
    await hook('SessionStart', { source: 'startup' })
    await waitFor(() => received.some(n => n.content.endsWith(text)), 8000)
    await hook('UserPromptSubmit', { dids: received.find(n => n.content.endsWith(text)).meta.did.split(',') })
    await waitFor(() => row.claim?.session_id === 'main')
    expect(d.f.history.filter(h => h.item_id === row.id).map(h => [h.body.outcome, h.body.session_id])).toEqual([
      ['in_session', lane], ['reassigned', lane], ['in_session', 'main'], ['cut', 'main'], ['in_session', 'main'],
    ])
    expect(routes()).toHaveLength(1)
    return
  }
  await hook('Stop', { phase: 'final' })
  await waitFor(() => row.state === 'completed', 8000)
  expect(d.f.history.filter(h => h.item_id === row.id).map(h => h.body.outcome))
    .toEqual([...(busy ? [] : ['in_session']), 'reassigned', 'in_session', 'completed'])
  expect(row.failures).toBe(0)
  expect(routes()).toHaveLength(1)
}, 20000)

test('a queued lane_close survives a Core outage and daemon restart without routing the Item to another lane', async () => {
  const { d, client } = await connectedMain(() => ({ LANES_MAX: '0', LANES_WAKE_DECIDE: 'adam' }))
  const row = d.f.add('offline-close', 'call', { from: 'eve', payload: { text: 'work queued during outage', line: 'call' } })
  const routes = () => d.journal().filter(r => r.rec === 'run' && r.state === 'queued' && r.ev?.onsen_items?.[0]?.onsen_item_id === row.id)
  await waitFor(() => routes().length > 0 && d.log().includes('(the main)'))
  d.f.down(true)
  const reply = await client.callTool({ name: 'lane_close', arguments: { lane_id: routes()[0].lane } })
  expect(reply.isError).not.toBe(true)
  await waitFor(() => d.f.calls.some(c => c.path === '/v1/items/' + row.id))
  expect(row.state).toBe('waiting')
  await client.close()
  await d.restart(() => d.f.down(false))
  await waitFor(() => d.journal().some(r => r.rec === 'msg' && r.onsen_items?.[0]?.onsen_item_id === row.id))
  expect(d.f.history.filter(h => h.item_id === row.id).map(h => [h.body.outcome, h.body.note])).toEqual([['reassigned', '分身被關掉']])
  expect(row.session_id).toBe('main')
  expect(row.failures).toBe(0)
  expect(routes()).toHaveLength(1)
}, 14000)

test('an unexpected lane SIGTERM cuts the claim and allows a lane retry', async () => {
  const { d, offers } = await connectedMain(root => ({ ...scriptedLane(root), LANES_WAKE_DECIDE: 'adam' }))
  const row = d.f.add('unexpected-exit', 'call', { from: 'eve', payload: { text: 'try this call again', line: 'call' } })
  await waitFor(() => row.claim?.session_id != null)
  const claim = row.claim!.id, lane = row.claim!.session_id
  const run = d.journal().find(r => r.rec === 'run' && r.state === 'running' && r.lane === lane)
  process.kill(run.pid, 'SIGTERM')
  await waitFor(() => row.claim?.id !== claim && !!row.claim?.session_id)
  expect(d.f.history.filter(h => h.body.claim_id === claim).map(h => h.body.outcome)).toEqual(['in_session', 'cut'])
  expect(row.failures).toBe(1)
  expect(row.claim!.session_id).not.toBe('main')
  expect(offers.some(n => n.content.includes('try this call again'))).toBe(false)
}, 14000)

test('closing between take and lane start reports one reassignment with no in_session', async () => {
  const d = await daemon({}, 200, scriptedLane)
  d.f.delayTake(1400)
  const mail = d.f.add('taken-mail', 'mail', { from: 'eve', payload: { text: 'mail', line: 'mail', no_reply: true } })
  await waitFor(() => mail.state === 'claimed')
  const route = d.journal().find(r => r.rec === 'run' && r.ev?.onsen_items?.[0]?.onsen_item_id === mail.id)
  d.f.delayTake(0)
  command(d, 'close-taken', '/lanes close ' + route.lane, '83')
  await waitFor(() => d.journal().some(r => r.rec === 'msg' && r.onsen_items?.[0]?.onsen_item_id === mail.id))
  const reports = d.f.history.filter(h => h.item_id === mail.id)
  expect(reports.map(h => h.body.outcome)).toEqual(['reassigned'])
  expect(reports[0]!.body.note).toBe('分身被關掉')
})

test('SIGKILL and restart excludes a locally terminal claim from renewal and drains its report before peeking', async () => {
  const d = await daemon()
  d.f.holdReports(true)
  const row = command(d, 'cmd-crash', '/help', '80')
  const obs = () => d.f.calls.filter(c => c.path.endsWith('/observation'))
  await waitFor(() => d.f.calls.some(c => c.path.endsWith('/report') && c.body.outcome === 'completed'))
  const before = d.f.calls.length
  await d.restart()
  await waitFor(() => d.f.calls.slice(before).some(c => c.path.endsWith('/observation')))
  const first = d.f.calls.slice(before).find(c => c.path.endsWith('/observation'))!
  expect(first.body.connector).toBe(connectorId(d.state, 'adam', 'mac-mini')); expect(first.body.held_item_ids).toEqual([])
  expect(d.f.calls.slice(before).some(c => c.query.has('wait') || c.path.endsWith('/take'))).toBe(false)
  d.f.holdReports(false)
  await waitFor(() => row.state === 'completed', 8000)
  await waitFor(() => obs().at(-1)?.body.held_item_ids?.length === 0)
  expect(d.f.history.filter(h => h.item_id === row.id)).toHaveLength(1)
  expect(d.f.calls.filter(c => c.path === '/v1/messages')).toHaveLength(1)
}, 18000)

const overdue = '收件 #26234｜nestor/未定｜通知｜onsen → 等的人 nestor｜等著｜失敗 0｜lynceus｜過了該回的時間，還沒做完｜收件 #1649 請向 nestor 回報：因為：你 62155 等我定讀端…'
const parked = '收件 #2000｜nestor/未定｜通知｜onsen → 等的人 nestor｜等著（停領）｜失敗 0｜chiron｜失敗三次，已停領｜收件 #1095 【信】Nestor：…'
const deadlineLabel = '過了該回的時間，還沒做完'
const notice = (id: number, text = overdue) => ({ id: 'mesh-' + id, btcc_msg_id: String(id), source: 'mesh', from: 'onsen',
  line: 'call', item_kind: 'item_notice', no_reply: true, verified: true, text, meta: {}, notif: { method: 'notifications/claude/channel', params: { content: text } } })

for (const mode of ['push', 'take']) test(`Onsen deadline via ${mode} closes at the router and rides the next main digest`, async () => {
  const take = mode === 'take'
  const { d, offers } = await connectedMain(() => ({ LANES_WAKE_DECIDE: 'adam', ONSEN_TAKE: take ? 'adam' : '' }))
  // The v1 Item exposes the original member｜label｜description and omits the no_reply fact kept by /inbox.
  const text = take ? overdue.slice(overdue.indexOf('lynceus')) : overdue
  const row = take ? d.f.add('26234', 'notice', { from: 'onsen', waiter: 'adam', reason: 'deadline', about_item_id: '1649',
    payload: { text, reason: 'deadline', source_member: 'lynceus' } }) : null
  if (!take) expect(await daemonPost(d.base, '/lanes/route', notice(62709))).toMatchObject({ target: 'ledger', rule: 'wake:onsen-deadline' })
  const id = take ? 'item-26234-v1' : 'mesh-62709'
  const event = () => d.journal().findLast(r => r.rec === 'event' && r.id === id)
  await waitFor(() => !!event())
  expect(event()).toMatchObject({ owner: 'router', state: 'closed', obligations: [], text })
  if (row) {
    await waitFor(() => row.state === 'completed')
    expect(row.events!.map(e => e.kind)).toEqual(['created', 'claimed', 'completed'])
    expect(d.f.history.map(h => h.body.outcome)).toEqual(['completed'])
    expect(row.claim).toBeNull()
  }
  expect(d.journal().filter(r => r.rec === 'run' || r.rec === 'msg')).toBeEmpty()
  expect(offers).toBeEmpty()
  expect(readFileSync(join(d.lanes, 'ledger.jsonl'), 'utf8')).toContain(text)
  const next = d.f.add('next-main-message')
  if (!take) await daemonPost(d.base, '/onsen/person', { kind: 'person_message', seq: next.number, payload: next.payload })
  await waitFor(() => offers.length > 0, 8000)
  expect(offers[0].meta.lane_digest).toBe('rides')
  expect(offers[0].content).toContain(text)
  expect(offers[0].content).toContain('只記錄（資訊）')
  expect(offers[0].content).toEndWith(next.id)
}, 15000)

test('Onsen deadline take with an explicit no_reply works without reason metadata and ignores quoted labels', async () => {
  const d = await daemon({ LANES_WAKE_DECIDE: 'adam', LANES_MAX: '0' })
  const text = 'lynceus｜' + deadlineLabel + '｜收件 #1649'
  const record = d.f.add('raw', 'notice', { from: 'onsen', payload: { text, no_reply: true } })
  const full = d.f.add('full', 'notice', { from: 'onsen', payload: { item_kind: 'item_notice', text: overdue, no_reply: true } })
  const quoted = d.f.add('quote', 'notice', { from: 'onsen', payload: { text: 'chiron｜失敗三次，已停領｜' + text, no_reply: true } })
  const explicit = d.f.add('explicit', 'notice', { from: 'onsen', reason: 'deadline', payload: { text, no_reply: false } })
  const reply = d.f.add('reply', 'notice', { from: 'onsen', payload: { text } })
  const queued = () => d.journal().filter(r => r.rec === 'run' && r.state === 'queued').map(r => r.ev.onsen_items[0].onsen_item_id)
  await waitFor(() => queued().includes(reply.id))
  expect(queued()).toEqual([quoted.id, explicit.id, reply.id])
  await waitFor(() => record.state === 'completed' && full.state === 'completed')
})

test('Onsen deadline burst of 12 in one minute opens no lanes and never wakes the idle main', async () => {
  const { d, offers } = await connectedMain(() => ({ LANES_WAKE_DECIDE: 'adam', ONSEN_TAKE: '' }))
  const routes: string[] = []
  const start = Date.now()
  for (let i = 0; i < 12; i++) {
    const ev = notice(62709 + i, overdue.replace('#26234', '#' + (26234 + i)))
    routes.push((await daemonPost(d.base, '/lanes/route', ev)).target)
  }
  expect(Date.now() - start).toBeLessThan(60000)
  expect(routes).toEqual(Array(12).fill('ledger'))
  const rows = d.journal()
  expect(new Set(rows.filter(r => r.rec === 'event' && r.state === 'closed' && r.from === 'onsen').map(r => r.id)).size).toBe(12)
  expect(rows.filter(r => r.rec === 'run' || r.rec === 'msg' || r.rec === 'wake' && r.state === 'wake')).toBeEmpty()
  expect(offers).toBeEmpty()
})

test('Onsen deadline lookalikes and other notice kinds keep their reflex lanes', async () => {
  const d = await daemon({ LANES_WAKE_DECIDE: 'adam', ONSEN_TAKE: '', LANES_MAX: '0' }, 409, root => {
    const peers = join(root, 'peers.json')
    writeFileSync(peers, JSON.stringify({ eve: {} }))
    return { AGENT_INBOX_REGISTRY: peers }
  })
  const others = ['⚠️ 你的事在等，目前動不了', '已恢復處理', '已作廢', '指令沒有套上', '未知', deadlineLabel + '！']
  const events = [notice(2000, parked), { ...notice(2001), from: 'outside' }, { ...notice(2002), no_reply: undefined },
    { ...notice(2003), item_kind: 'peer_call' }, notice(2004, parked + '｜' + deadlineLabel + '｜'),
    notice(2005, '轉貼：' + overdue), ...others.map((label, i) => notice(2010 + i, overdue.replace(deadlineLabel, label)))]
  for (const ev of events)
    expect(await daemonPost(d.base, '/lanes/route', ev)).toMatchObject({ target: 'lane', rule: 'wake:external', lane: expect.stringContaining('.reflex.') })
  const peer = { ...notice(2020, '請幫我看\n' + overdue), from: 'eve', item_kind: 'peer_call', no_reply: false }
  expect(await daemonPost(d.base, '/lanes/route', peer)).toMatchObject({ target: 'lane', rule: 'wake:peer-call' })
  expect(d.journal().find(r => r.rec === 'run' && r.event === 'mesh-2000')).toMatchObject({ state: 'queued' })
})

test('Onsen deadline respects the member’s router.json wake_rules', async () => {
  const d = await daemon({ LANES_WAKE_DECIDE: 'adam', ONSEN_TAKE: '' }, 409, root => {
    const router = join(root, '.lanes', 'router.json')
    writeFileSync(router, JSON.stringify({ ...JSON.parse(readFileSync(router, 'utf8')),
      wake_rules: [{ id: 'local-onsen', when: { kind: ['external'], sender: ['onsen'] }, to: 'main' }] }))
    return {}
  })
  expect(await daemonPost(d.base, '/lanes/route', notice(62709))).toMatchObject({ target: 'main', rule: 'wake:local-onsen' })
})

test('a take summary keeps the full inbound payload beyond the channel text limit', async () => {
  const d = await daemon()
  const text = 'A long FYI\n' + 'x'.repeat(4500) + '\nlast line'
  const row = d.f.add('long-fyi', 'call', { from: 'eve', payload: { text, no_reply: true, logged: true } })
  const key = 'item-' + row.id + '-v' + row.version
  const queued = () => d.journal().find(r => r.event === key && r.kind === 'ledger_summary')
  await waitFor(() => !!queued())
  expect(queued().notif.params.content.split('\n')).toEqual([expect.stringContaining(key)])
  expect(queued().notif.params.content).not.toContain('A long FYI')
  const records = readFileSync(join(d.lanes, 'ledger.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(records.find(r => r.refs?.summary_item === key)?.text).toBe(text)
  expect(row.state).toBe('waiting')
})

test('a real peer hold leaves no M1 or lane reference; release starts a full peek', async () => {
  const d = await daemon({}, 200, root => {
    const path = join(root, 'peers.json')
    writeFileSync(path, JSON.stringify({ eve: {} }))
    return { AGENT_INBOX_REGISTRY: path }
  })
  const hold = command(d, 'hold', '/lanes hold eve', '90')
  await waitFor(() => hold.state === 'completed')
  const row = d.f.add('held-peer', 'call', { from: 'eve', payload: { text: 'original peer request', line: 'call' } })
  await waitFor(() => d.log().includes('peer-hold'))
  expect(row.state).toBe('waiting')
  expect(d.journal().some(r => (r.rec === 'msg' || r.rec === 'run') && (r.onsen_items || r.ev?.onsen_items))).toBe(false)
  expect(JSON.parse(readFileSync(join(d.lanes, 'state.json'), 'utf8')).holds.eve.count).toBe(0)
  const since = d.f.calls.length
  const release = command(d, 'release', '/lanes release eve', '91')
  await waitFor(() => release.state === 'completed')
  await waitFor(() => d.f.history.some(h => h.item_id === row.id && h.body.outcome === 'in_session'), 9000)
  expect(d.f.calls.slice(since).some(c => c.query.has('wait') && !c.query.has('changed_after'))).toBe(true)
}, 12000)

const discoverTools = `"${process.execPath}" --no-env-file --no-install "${join(import.meta.dir, 'test-fixtures', 'item-lane.ts')}" --fixture-list-only || exit 1`

test('reply queues a timeout and a daemon restart replays the identical POST', async () => {
  const { d, client } = await connectedMain()
  d.f.refusals.set('/v1/messages', [408])
  const reply = await client.callTool({ name: 'reply', arguments: { chat_id: '1', text: 'queued main report' } })
  expect(reply.isError).toBeFalsy()
  expect(reply.content).toEqual([{ type: 'text', text: 'Onsen 暫時沒回應，這一則已排入重送，不會重複' }])
  const posts = () => d.f.calls.filter(c => c.path === '/v1/messages' && c.body.body === 'queued main report')
  await client.close()
  await d.restart()
  await waitFor(() => posts().length >= 2, 10000)
  expect(posts().map(c => c.body)).toEqual([posts()[0]!.body, posts()[0]!.body])
}, 18000)

test('notify_joey queues a timeout without prompting a second send and a refusal wakes main once', async () => {
  const { d, offers } = await connectedMain(scriptedLane)
  d.f.refusals.set('/v1/messages', [408, 422])
  writeFileSync(join(d.root, 'release-lane'), '')
  const row = d.f.add('notify-timeout', 'alert', { from: 'alert-dispatcher', payload: { text: '[P2] queued lane report', line: 'call' } })
  await waitFor(() => row.state === 'completed')
  expect(readFileSync(join(d.root, 'notify-result'), 'utf8')).toContain('Onsen 暫時沒回應，這一則已排入重送，不會重複')
  await waitFor(() => offers.some(n => n.content.includes('HTTP 422')), 12000)
  const refusal = offers.filter(n => n.content.includes('HTTP 422'))
  expect(refusal).toHaveLength(1)
  expect(refusal[0].content).toContain('The fixture alert was handled.')
  expect(refusal[0].content).toContain(join(d.state, 'onsen', 'rejected.jsonl'))
  const noticeRows = d.journal().filter(r => r.event?.startsWith('onsen-delay-') && r.rec === 'msg')
  expect(noticeRows.length).toBeGreaterThan(0)
  expect(JSON.stringify(noticeRows)).not.toContain('The fixture alert was handled.')
  const posts = d.f.calls.filter(c => c.path === '/v1/messages')
  expect(posts.map(c => c.body)).toEqual([posts[0]!.body, posts[0]!.body])
  expect(d.f.history.filter(h => h.item_id === row.id).map(h => h.body.outcome)).toEqual(['in_session', 'completed'])
}, 20000)

test('an apparent side effect without lane tools goes directly to main for review', async () => {
  const d = await daemon({}, 200, root => {
    const bin = join(root, 'side-effect')
    writeFileSync(bin, `#!/bin/sh
echo '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Write","id":"edit","input":{}}]}}'
echo '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"edit","content":"written"}]}}'
echo '{"type":"result","subtype":"success","is_error":false}'
`)
    chmodSync(bin, 0o700)
    return { LANES_CLAUDE_BIN: bin }
  })
  const row = d.f.add('partial', 'alert', { from: 'alert-dispatcher', payload: { text: '[P2] verify changes', line: 'call' } })
  await waitFor(() => d.f.history.some(h => h.item_id === row.id && h.body.outcome === 'reassigned'))
  expect(d.f.history.find(h => h.item_id === row.id && h.body.outcome === 'reassigned')?.body.note).toContain('可能已有操作生效')
  expect(d.journal().filter(r => r.rec === 'run' && r.state === 'exited').map(r => r.reason)).toEqual(['no_lane_tools'])
})

test('a successful process without lane MCP resumes once, then hands the open Item to main', async () => {
  const d = await daemon({}, 200, scriptedLane)
  const row = d.f.add('no-tools', 'alert', { from: 'alert-dispatcher', payload: { text: '[P2] discovery fixture never connect', line: 'call' } })
  const reports = () => d.f.history.filter(h => h.item_id === row.id)
  await waitFor(() => reports().some(h => h.body.outcome === 'reassigned'), 10000)
  expect(reports().map(h => h.body.outcome)).toEqual(['in_session', 'reassigned'])
  expect(reports()[1]!.body.note).toContain('續接後車道工具仍未連線')
  expect(row.state).not.toBe('completed')
  const exits = d.journal().filter(r => r.rec === 'run' && r.state === 'exited')
  expect(exits).toHaveLength(2)
  for (const r of exits) {
    expect(r).toMatchObject({ reason: 'no_lane_tools', exit_code: 0, mcp_initialized: false, tools_listed: false })
    expect(d.log()).toContain('lanes: ' + r.run + ' ran without its lane tools')
  }
  const runs = readFileSync(join(d.root, 'discovery.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
  expect(runs[0].session).toBeTruthy()
  expect(runs).toEqual([false, true].map(resumed => ({ resumed, session: runs[0].session, timeout: '180000', cache: '0' })))
  expect(readFileSync(join(d.root, 'fixture-prompts.jsonl'), 'utf8').split('\n')[1]).toContain('上一趟車道工具未連線')
}, 15000)

test('no-reply mail goes to main once after two runs without lane MCP', async () => {
  const d = await daemon({ LANES_WAKE_DECIDE: 'adam' }, 200, scriptedLane)
  const row = d.f.add('probe-mail', 'mail', { from: 'eve', payload: { text: 'discovery fixture never connect', line: 'mail', no_reply: true } })
  const exits = () => d.journal().filter(r => r.rec === 'run' && r.state === 'exited')
  await waitFor(() => exits().length === 2)
  expect(exits().map(r => [r.reason, r.exit_code])).toEqual([['no_lane_tools', 0], ['no_lane_tools', 0]])
  const main = () => d.journal().filter(r => r.rec === 'msg' && r.onsen_items?.some((i: any) => i.onsen_item_id === row.id))
  await waitFor(() => main().length > 0)
  expect(main()).toHaveLength(1)
  expect(main()[0].notif.params.content).toContain('續接後車道工具仍未連線')
  expect(row.claim).toBeNull()
  expect(d.log()).not.toMatch(/hand-over .* decideWake said/)
  const before = d.f.calls.length
  await d.restart()
  await waitFor(() => d.f.calls.slice(before).some(c => c.path.endsWith('/observation')))
  expect(d.f.calls.slice(before).find(c => c.path.endsWith('/observation'))!.body.held_item_ids).toEqual([])
  expect(d.f.history.filter(h => h.item_id === row.id).map(h => h.body.outcome)).toEqual(['in_session', 'reassigned'])
}, 15000)

test('a high-frequency schedule still owes its take receipt after two runs without lane MCP', async () => {
  const d = await daemon({ LANES_WAKE_DECIDE: 'adam' }, 200, scriptedLane)
  const id = '8612', run = '764'
  d.f.scheduleCalls.set(id, { id, run, result: null })
  const row = d.f.add('no-tools-schedule', 'schedule', { from: 'scheduler', call_id: id, refs: [{ kind: 'run', value: run }],
    payload: { text: '[scheduled][check][run:764] discovery fixture never connect', line: 'call', run_id: run, frequency: 'high' } })
  const reports = () => d.f.history.filter(h => h.item_id === row.id)
  await waitFor(() => reports().some(h => h.body.outcome === 'reassigned'), 10000)
  expect(reports().map(h => h.body.outcome)).toEqual(['in_session', 'reassigned'])
  expect(reports()[1]!.body.note).toContain('續接後車道工具仍未連線')
  expect(d.f.scheduleCalls.get(id)!.result).toBeNull()
  expect(d.log()).not.toMatch(/hand-over .* decideWake said/)
}, 15000)

for (const scenario of ['init only', 'recover on resume', 'late list']) test('lane discovery succeeds on resume after ' + scenario, async () => {
  const d = await daemon({}, 200, scriptedLane)
  writeFileSync(join(d.root, 'release-lane'), '')
  const row = d.f.add('recovered', 'alert', { from: 'alert-dispatcher', payload: { text: '[P2] discovery fixture ' + scenario, line: 'call' } })
  await waitFor(() => row.state === 'completed', 10000)
  expect(d.f.history.filter(h => h.item_id === row.id).map(h => h.body.outcome)).toEqual(['in_session', 'completed'])
  expect(d.journal().filter(r => r.rec === 'run' && r.state === 'exited').map(r => [r.reason, r.mcp_initialized, r.tools_listed]))
    .toEqual([['no_lane_tools', scenario !== 'recover on resume', scenario === 'late list'], ['normal', true, true]])
}, 15000)

test('a lane lists its open Item once and completes it on a normal exit without an answer', async () => {
  const d = await daemon({}, 200, root => {
    const bin = join(root, 'finish-owing'), hook = join(import.meta.dir, 'lanes-hooks/lane-stop-hook.py')
    writeFileSync(bin, `#!/bin/sh
${discoverTools}
echo '{"hook_event_name":"Stop"}' | python3 -B "${hook}" > ./first-stop
echo '{"hook_event_name":"Stop"}' | python3 -B "${hook}" > ./second-stop
echo '{"type":"result","subtype":"success","is_error":false,"result":"done"}'
`)
    chmodSync(bin, 0o700)
    return { LANES_CLAUDE_BIN: bin }
  })
  const row = d.f.add('unanswered', 'alert', { from: 'alert-dispatcher', payload: { text: '[P2] unanswered alert', line: 'call' } })
  await waitFor(() => row.state === 'completed')
  expect(JSON.parse(readFileSync(join(d.root, 'first-stop'), 'utf8')).decision).toBe('block')
  expect(readFileSync(join(d.root, 'second-stop'), 'utf8')).toBe('')
  expect(d.f.history.filter(h => h.item_id === row.id).map(h => h.body.outcome)).toEqual(['in_session', 'owed', 'completed'])
  expect(row.reason).toBe('not_answered')
})

for (const owed of [false, true]) test('a lane completion carries the reply sent by its run, owed=' + owed, async () => {
  const d = await daemon({}, 200, scriptedLane)
  const row = d.f.add('lane-answer', 'alert', { from: 'alert-dispatcher',
    payload: { text: '[P2] get status', line: 'call', conversation_id: 'conv' } })
  await waitFor(() => row.in_session_at != null)
  if (owed) {
    expect(JSON.parse(await laneHook(d.root, 1, 'Stop')).decision).toBe('block')
    await waitFor(() => row.reason === 'owed')
  }
  writeFileSync(join(d.root, 'release-lane'), '')
  await waitFor(() => row.state === 'completed')
  const report = d.f.history.filter(h => h.item_id === row.id).at(-1)!.body
  expect(report.outcome).toBe('completed')
  expect(report.response_message_ids).toHaveLength(1)
  expect(row.response_message_ids).toEqual(report.response_message_ids!)
  expect(row.answered).toBe(true)
  expect(row.reason).toBeNull()
})

test('a silent Item lane reports stuck and is stopped once; its cut names the restart', async () => {
  const d = await daemon({}, 200, root => {
    const bin = join(root, 'stalled-lane')
    writeFileSync(bin, `#!/bin/sh
echo '{"type":"assistant","message":{"id":"step","content":[{"type":"text","text":"started work"}]}}'
exec sleep 20
`)
    chmodSync(bin, 0o700)
    return { LANES_CLAUDE_BIN: bin, LANES_MAIN_STUCK_MS: '100', LANES_MAX_RUN_MS: '15000' }
  })
  const row = d.f.add('stalled', 'alert', { from: 'alert-dispatcher', payload: { text: '[P2] stalled', line: 'call' } })
  const reports = () => d.f.history.filter(r => r.item_id === row.id)
  await waitFor(() => reports().some(r => r.body.outcome === 'cut'), 8000)
  const first = reports().filter(r => r.body.claim_id === reports()[0].body.claim_id)
  expect(first.map(r => r.body.outcome)).toEqual(['in_session', 'stuck', 'cut'])
  expect(first[2].body).toMatchObject({ note: '卡住重開', half_done: true })
  expect(row.failures).toBe(1)
}, 10000)

test('a quiet lane with MCP and WebFetch in flight stays claimed until its last tool returns', async () => {
  const d = await daemon({}, 200, root => {
    const bin = join(root, 'waiting-tools')
    writeFileSync(bin, `#!/bin/sh
echo '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"m","name":"mcp__lab__lookup","input":{"timeout_ms":30000}},{"type":"tool_use","id":"w","name":"WebFetch","input":{}}]}}'
while [ ! -f ./mcp-finished ]; do sleep 0.1; done
echo '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"m","content":"done"}]}}'
while [ ! -f ./fetch-finished ]; do sleep 0.1; done
echo '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"w","content":"done"}]}}'
exec sleep 20
`)
    chmodSync(bin, 0o700)
    return { LANES_CLAUDE_BIN: bin, LANES_MAIN_STUCK_MS: '100', LANES_MAX_RUN_MS: '30000' }
  })
  const row = d.f.add('tool-lane', 'alert', { from: 'alert-dispatcher', payload: { text: '[P2] check tools', line: 'call' } })
  await waitFor(() => row.in_session_at != null)
  const claim = row.claim!.id
  const outcomes = () => d.f.history.filter(h => h.body.claim_id === claim).map(h => h.body.outcome)
  await Bun.sleep(5200)
  expect(outcomes()).toEqual(['in_session'])
  writeFileSync(join(d.root, 'mcp-finished'), '')
  await Bun.sleep(5200)
  expect(outcomes()).toEqual(['in_session'])
  writeFileSync(join(d.root, 'fetch-finished'), '')
  await waitFor(() => outcomes().includes('cut'), 6500)
  expect(outcomes()).toEqual(['in_session', 'stuck', 'cut'])
}, 20000)

function wallFixture(root: string, mainModel: string) {
  const dir = join(root, 'walls'), bin = join(root, 'limited-lane'), sid = randomUUID()
  const transcripts = join(root, 'home', '.claude', 'projects', root.replace(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(dir); mkdirSync(transcripts, { recursive: true })
  writeFileSync(join(root, '.lanes', 'main-expected'), sid)
  writeFileSync(join(transcripts, sid + '.jsonl'), JSON.stringify({ type: 'assistant', message: { model: mainModel } }))
  writeFileSync(bin, `#!/bin/sh
echo run >> ./lane-starts
${discoverTools}
if [ -f ./refuse ]; then
  echo '{"type":"result","is_error":true,"terminal_reason":"api_error","api_error_status":429}'
else
  echo '{"type":"assistant","message":{"id":"answer","content":[{"type":"text","text":"finished"}]}}'
  echo '{"type":"result","subtype":"success","result":"finished"}'
fi
`)
  chmodSync(bin, 0o700)
  writeFileSync(join(root, 'refuse'), '')
  return { LANES_CLAUDE_BIN: bin, LANES_MODEL: 'lane-model', AGENT_INBOX_SELF: 'adam', USAGE_WALL_READ: '1', USAGE_WALL_CACHE_MS: '0', USAGE_WALL_DIR: dir }
}

function incident(d: Awaited<ReturnType<typeof daemon>>, id: string, host = 'lab') {
  return d.f.add(id, 'alert', { from: 'alert-dispatcher', refs: [{ kind: 'incident', value: host }],
    payload: { text: 'alert ' + id + ': load/' + host + '/cpu = high', line: 'call' } })
}
function keeperWall(root: string, walled: boolean, at = new Date().toISOString()) {
  writeFileSync(join(root, 'walls', 'adam.json'), JSON.stringify({ agent: 'adam', episode: 'limited', in_wall: walled,
    cleared_at: walled ? null : at, last_wall_at: walled ? at : null, updated_at: new Date().toISOString(), cleared_by: 'probe_after_reset' }))
}

test('a lane on the keeper model probes once per fresh clear', async () => {
  const d = await daemon({}, 200, root => wallFixture(root, 'lane-model'))
  const row = incident(d, '101')
  await waitFor(() => row.reason === 'usage_limit')
  const starts = () => readFileSync(join(d.root, 'lane-starts'), 'utf8').trim().split('\n').length
  incident(d, '102')
  await Bun.sleep(300)
  expect(starts()).toBe(1)
  keeperWall(d.root, false)
  incident(d, '103')
  await waitFor(() => d.f.history.some(h => h.body.outcome === 'usage_limit_probe'))
  await Bun.sleep(300)
  expect(starts()).toBe(2)
  expect(d.f.calls.filter(c => c.path === '/v1/messages')).toHaveLength(0)
})

test('a fresh alert probes a minute-old keeper wall on the lane model', async () => {
  const d = await daemon({}, 200, root => {
    const env = wallFixture(root, 'lane-model')
    keeperWall(root, true, new Date(Date.now() - 60_000).toISOString())
    rmSync(join(root, 'refuse'))
    return env
  })
  const row = incident(d, '104')
  await waitFor(() => row.in_session_at != null)
  expect(d.f.calls.filter(c => c.path.endsWith('/take')).map(c => c.body.item_ids)).toEqual([[row.id]])
  expect(d.f.history.find(h => h.item_id === row.id && h.body.outcome === 'in_session')?.body.session_id).toMatch(/^adam\.reflex\./)
}, 12_000)

test('a lane-only 429 lets a real alert probe after 60 s and clears only that lane on success', async () => {
  const d = await daemon({}, 200, root => {
    const env = wallFixture(root, 'other-model')
    keeperWall(root, false, new Date(Date.now() - 3600_000).toISOString())
    return env
  })
  const row = incident(d, '201')
  await waitFor(() => row.reason === 'usage_limit')
  const target = row.session_id!
  row.state = 'cancelled'; d.f.change(row, 'withdrawn')
  const next = incident(d, '202'), rider = incident(d, '205')
  await Bun.sleep(250)
  expect(next.state).toBe('waiting')
  const statePath = join(d.lanes, 'state.json')
  const state = () => JSON.parse(readFileSync(statePath, 'utf8'))
  const nearProbe = () => {
    const saved = state()
    saved.lanes[target].last_limit_refusal = Date.now() - 59_000
    writeFileSync(statePath, JSON.stringify(saved))
  }
  await d.restart(nearProbe)
  await waitFor(() => next.reason === 'usage_limit')
  expect(next.session_id).toBe(target)
  expect(rider.state).toBe('waiting')
  expect(d.f.calls.filter(c => c.path.endsWith('/take') && c.body.item_ids.includes(next.id)).map(c => c.body.item_ids)).toEqual([[next.id]])
  const refused = state().lanes[target].last_limit_refusal
  expect(Date.now() - refused).toBeLessThan(5000)
  rmSync(join(d.root, 'refuse'))
  keeperWall(d.root, true)
  const independent = incident(d, '203', 'second-host')
  await waitFor(() => independent.in_session_at != null)
  expect(independent.session_id).not.toBe(target)
  expect(state().lanes[target].last_limit_refusal).toBe(refused)
  const recovery = incident(d, '204')
  expect(recovery.state).toBe('waiting')
  await d.restart(nearProbe)
  await waitFor(() => d.f.history.some(h => h.item_id === recovery.id && h.body.outcome === 'in_session'))
  await waitFor(() => !state().lanes[target].last_limit_refusal)
  expect(recovery.session_id).toBe(target)
  expect(d.f.calls.filter(c => c.path === '/v1/messages')).toHaveLength(0)
}, 20_000)

for (const skew of [-120_000, 120_000]) test('a packed lane retries on its local clock and stays clear after restart, Onsen skew ' + skew, async () => {
  const d = await daemon({}, 200, (root, f) => {
    f.advance(skew)
    return wallFixture(root, 'other-model')
  })
  const first = incident(d, '301')
  await waitFor(() => first.reason === 'usage_limit')
  const target = first.session_id!
  const path = join(d.lanes, 'state.json')
  const state = () => JSON.parse(readFileSync(path, 'utf8'))
  const refusal = state().lanes[target].last_limit_refusal
  expect(refusal).toBeGreaterThan(0)
  first.state = 'cancelled'; d.f.change(first, 'withdrawn')
  rmSync(join(d.root, 'refuse'))
  let due = 0
  await d.restart(() => {
    const saved = state()
    // Force the same row cache used on large workspaces. Leave the other refusals intact.
    for (let n = 1; n <= 255; n++) {
      const id = 'adam.worker.' + n
      saved.lanes[id] = { ...saved.lanes[target], kind: 'worker', id, n, thread: id, session_id: randomUUID() }
    }
    saved.counters.worker = 255
    due = Date.now() + 1500
    saved.lanes[target].last_limit_refusal = due - 60_000
    writeFileSync(path, JSON.stringify(saved))
    incident(d, '302')
  })
  await waitFor(() => d.f.history.some(h => h.item_id === '302' && h.body.outcome === 'in_session' && h.body.session_id === target))
  await waitFor(() => d.journal().some(r => r.rec === 'run' && r.lane === target && r.state === 'exited' && r.reason === 'normal'))
  const leases = d.journal().filter(r => r.rec === 'run' && r.lane === target && r.state === 'leased')
  expect(leases).toHaveLength(2)
  expect(Date.parse(leases[1].ts)).toBeGreaterThanOrEqual(due)
  const check = ({ lanes }: { lanes: Record<string, { last_limit_refusal?: number }> }) => {
    expect(lanes[target]).not.toHaveProperty('last_limit_refusal')
    expect(Object.values(lanes).filter(l => l.last_limit_refusal === refusal)).toHaveLength(255)
  }
  await waitFor(() => !state().lanes[target].last_limit_refusal)
  check(state())
  await d.restart()
  check(state())
  const status = await fetch(d.base + '/lanes/status', { headers: { Authorization: 'Bearer test-loopback' } })
  expect(status.status).toBe(200)
  check(await status.json())
}, 15_000)

for (const [reason, outcome, code] of [
  ['cap_turns', 'cut', 0], ['cap_usd', 'cut', 0], ['died', 'cut', 1], ['timeout', 'cut', 0], ['budget', 'cut', 0],
  ['wall:rate_limit', 'usage_limit', 429], ['wall:authentication_failed', 'usage_limit', 401],
  ['wall:server_error', 'error', 503], ['wall:api_error', 'error', 400],
] as const) test('lane exit ' + reason + ' spools ' + outcome, async () => {
  const d = await daemon({}, 200, root => {
    const bin = join(root, 'lane-outcome')
    let script = 'exit 1'
    if (reason.startsWith('wall:') || reason.startsWith('cap_')) {
      const terminal_reason = reason.startsWith('wall:') ? 'api_error' : reason === 'cap_usd' ? 'max_budget_usd' : 'max_turns'
      writeFileSync(join(root, 'result.json'), JSON.stringify({ type: 'result', is_error: true, terminal_reason, api_error_status: code }) + '\n')
      script = 'cat ./result.json'
    }
    if (reason === 'timeout') script = 'exec sleep 2'
    if (reason === 'budget') script = 'echo \'{"type":"assistant","message":{"id":"test","content":[],"usage":{"input_tokens":1000}}}\'\nexec sleep 2'
    writeFileSync(bin, '#!/bin/sh\n' + script + '\n')
    chmodSync(bin, 0o700)
    return { LANES_CLAUDE_BIN: bin, LANES_THREAD_BUDGET: '500', LANES_MAX_RUN_MS: reason === 'timeout' ? '100' : '5000' }
  })
  const row = d.f.add('run', 'alert', { from: 'alert-dispatcher', payload: { text: '[P2] outcome test', line: 'call' } })
  await waitFor(() => d.f.history.some(h => h.item_id === row.id && h.body.outcome === outcome))
  expect(d.f.history.filter(h => h.item_id === row.id).slice(0,2).map(h => h.body.outcome)).toEqual(['in_session', outcome])
  expect(d.journal().some(r => r.rec === 'run' && r.state === 'exited' && r.reason === reason)).toBe(true)
})

test('a runtime 409 keeps due notices paused across restart', async () => {
  const id = 'review-c3-due'
  const d = await daemon({}, 200, root => {
    const journal = new Journal(join(root, 'tg', 'lanes', 'state.jsonl'))
    createEvents(journal, () => {}).open(id, { class: 'critical', owner: 'router', from: 'alert-dispatcher', text: id,
      fields: { onsen_items: [{ onsen_item_id: id, onsen_version: 1, kind: 'alert', from: 'alert-dispatcher' }] },
      obligations: [{ kind: 'joey', level: 'line', ring: true, due_at: Date.now() - 1000 }] })
    journal.close()
    return {}
  })
  await waitFor(() => d.f.calls.some(c => c.query.has('wait')))
  d.f.mode(409)
  d.f.add('wake-peek', 'alert', { from: 'alert-dispatcher', payload: { text: '[P2] wake', line: 'call' } })
  await waitFor(() => d.log().includes('HTTP 409 not_take_member'))
  const rings = () => d.journal().filter(r => r.id === id && r.obligations?.some((o: any) => o.rang))
  const notices = () => d.f.calls.filter(c => c.path === '/v1/messages' && JSON.stringify(c.body).includes(id))
  await Bun.sleep(1500)
  expect(rings()).toHaveLength(0); expect(notices()).toHaveLength(0)
  await d.restart()
  await waitFor(() => d.log().split('\n').filter(line => line.includes('HTTP 409 not_take_member')).length >= 2)
  await Bun.sleep(1500)
  expect(rings()).toHaveLength(0); expect(notices()).toHaveLength(0)
}, 10000)

test('the same daemon resumes take and delivers a queued Item after the Onsen port reopens', async () => {
  const { d, offers } = await connectedMain()
  const health = () => fetch(d.base + '/healthz').then(r => r.json())
  await waitFor(() => d.f.calls.some(c => c.query.has('wait')))
  expect((await health()).connector.take_ready).toBe(true)
  await d.f.stop()
  await waitFor(async () => (await health()).connector.take_ready === false)
  const item = d.f.add('queued-during-outage')
  const before = d.f.calls.length
  d.f.reopen()
  await waitFor(async () => (await health()).connector.take_ready === true, 5000)
  await waitFor(() => offers.some(n => n.content.includes(item.id)), 8000)
  expect((await health()).pid).toBe(d.proc.pid)
  const after = d.f.calls.slice(before)
  expect(after.some(c => c.query.get('limit') === '1' && c.query.has('connector'))).toBe(true)
  expect(after.filter(c => c.path.endsWith('/take') && c.body.item_ids.includes(item.id))).toHaveLength(1)
  expect(offers.filter(n => n.content.includes(item.id))).toHaveLength(1)
}, 20_000)

for (const code of [404, 409, 0]) test('daemon waits after unconfirmed probe ' + (code || 'network error'), async () => {
  const cfg: Record<string, string> = {}
  if (!code) cfg.ONSEN_BASE = 'http://127.0.0.1:' + await freePort()
  const d = await daemon(cfg, code || 200)
  const refusal = 'mode probe: ' + (code ? 'HTTP ' + code : 'no response')
  await waitFor(() => d.log().includes(refusal))
  expect(d.log().split('\n').filter(s => s.includes(refusal))).toHaveLength(1)
  expect(d.f.calls.filter(c => c.query.has('wait') || c.path.endsWith('/take'))).toHaveLength(0)
  expect(d.f.calls.filter(c => c.path.endsWith('/items'))).toHaveLength(code ? 1 : 0)
})

test('WO-227: a take-mode mail carrying the Onsen call reference is read in the asking worker session', async () => {
  const thread = 'adam#t-c011'
  const d = await daemon({ LANES_WAKE_DECIDE: 'adam' }, 200, root => {
    const at = new Date().toISOString()
    writeFileSync(join(root, '.lanes', 'state.json'), JSON.stringify({
      lanes: { [worker]: { id: worker, kind: 'worker', session_id: randomUUID(), thread, status: 'idle', created: at, last: at,
        transcript: join(root, 'worker.jsonl'), runs: 0, tokens_in: 0, tokens_out: 0 } },
      threads: { [thread]: { id: thread, lane: worker, peer: 'kot', state: 'open', hops: 0, tokens: 0, created: at, last: at } },
    }))
    return scriptedLane(root)
  })
  const sent = await fetch(d.base + '/lanes/outbound', { method: 'POST',
    headers: { Authorization: 'Bearer test-loopback', 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner: worker, thread, to: 'kot', line: 'call', callId: '422', delivered: true }) })
  expect(sent.status).toBe(200)
  const row = d.f.add('801', 'mail', { from: 'kot', mail_id: '206588', refs: [{ kind: 'mail', value: 'call:422' }],
    payload: { text: '無需動作，供公爵與馬保國算淨額用。淨額為 25。', line: 'mail', no_reply: true, logged: true, msg_id: 206588 } })
  const receipt = () => d.f.calls.filter(c => c.path === '/v1/mail/206588/receipt')
  await waitFor(() => receipt().length > 0)
  expect(receipt().map(c => c.body)).toEqual([{ read: true, session_id: worker }])
  const delivered = new PeerDeliveries('adam', d.lanes, console.warn)
  expect(delivered.options(worker, 'kot', 'seen')).toEqual({ if_no_newer_from: 'cm801', seen_ids: ['cm801'] })
  expect(delivered.options('main', 'kot', 'seen')).toHaveProperty('error')
  expect(row.claim?.session_id).toBe(worker)
  writeFileSync(join(d.root, 'release-lane'), '')
  await waitFor(() => row.state === 'completed')
  expect(d.f.history.filter(h => h.item_id === row.id).map(h => h.body.outcome)).toEqual(['in_session', 'completed'])
}, 15000)

test('the mail lane takes its two coalesced events together and completes both', async () => {
  const d = await daemon({ LANES_MAX: '1' }, 200, scriptedLane)
  const first = d.f.add('occupy', 'alert', { from: 'alert-dispatcher', payload: { text: '[P2] occupy slot', line: 'call' } })
  await waitFor(() => d.f.history.some(l => l.item_id === first.id && l.body.outcome === 'in_session'))
  const rows = ['alpha','beta'].map(id => d.f.add(id, 'mail', { from: 'eve', payload: { text: id, line: 'mail', no_reply: true } }))
  await waitFor(() => rows.every(r => d.journal().some(j => j.rec === 'run' && j.ev?.onsen_items?.some((i: any) => i.onsen_item_id === r.id))))
  expect(rows.every(r => r.state === 'waiting')).toBe(true)
  writeFileSync(join(d.root, 'release-lane'), '')
  await waitFor(() => rows.every(r => r.state === 'completed'), 10000)
  const takes = d.f.calls.filter(c => c.path.endsWith('/take') && c.body.item_ids.includes('alpha'))
  expect(takes.map(c => c.body.item_ids)).toEqual([['alpha','beta']])
  for (const r of rows) expect(d.f.history.filter(h => h.item_id === r.id).map(h => h.body.outcome)).toEqual(['in_session','completed'])
}, 15000)

for (const end of ['verified', 'failed', 'restart', 'web command', 'Telegram command']) test('a busy model switch reports deferred until ' + end, async () => {
  const actions = startOnsenStandin({ 'test-member': 'adam' })
  clean.push(() => actions.stop())
  const { d, sid, transcript, registryFile, entry } = await connectedMain(root => {
    const bin = join(root, 'bin')
    mkdirSync(bin)
    writeFileSync(join(root, '.cc-agent.json'), JSON.stringify({ model: 'sonnet', tmux_session: 'lab' }))
    writeFileSync(join(bin, 'tmux'), `#!/bin/sh
case "$*" in
  *list-panes*) printf 'lab\\t%%7\\t%s\\n' "$FIXTURE_MAIN_PID";;
  *display-message*capture-pane*)
    printf 'claude\\t0\\t%s\\t24\\t%%7\\t%s\\tlab\\t80\\t0\\n' "$AGENT_WORKSPACE_DIR" "$FIXTURE_MAIN_PID"
    cat "$FIXTURE_IDLE_SCREEN";;
  if-shell*)
    printf '%s\\n' "$*" >> "$AGENT_WORKSPACE_DIR/model-keys"
    test ! -f "$AGENT_WORKSPACE_DIR/fail-switch" || exit 1;;
esac
`, { mode: 0o700 })
    return { PATH: bin + ':' + process.env.PATH, FIXTURE_MAIN_PID: String(process.pid),
      FIXTURE_IDLE_SCREEN: join(import.meta.dir, 'test-fixtures/wo168/cc-02-idle.ansi'),
      CHANNEL_BOT_MODEL_CHOICES: 'Opus=opus', CHANNEL_BOT_TMUX_SESSION: 'lab', ONSEN_OWNER: 'joey' }
  }, actions.port)
  await waitFor(async () => (await fetch(d.base + '/healthz').then(r => r.json())).main_stream)
  writeFileSync(registryFile, JSON.stringify({ ...entry, status: 'busy' }))
  // 1.59.28: a web command runs only in a conversation Onsen names; 1.59.33: /model is typed at once, also mid-turn.
  d.f.conversations.set('42', 'direct')
  if (end === 'failed') writeFileSync(join(d.root, 'fail-switch'), '')
  async function modelCommand() {
    if (end === 'web command') return d.f.add('web-model', 'control', { message_id: '804',
      payload: { message_id: '804', conversation_id: '42', via: 'web', from: 'joey', kind: 'command', text: '/model opus',
        sent_at: new Date().toISOString(), client: null } })
    if (end === 'Telegram command') return command(d, 'telegram-model', '/model opus', '805')
    const cmd = command(d, 'model-menu', '/model', '100')
    await waitFor(() => cmd.state === 'completed' && actions.actions.size === 1)
    const action = [...actions.actions.values()][0]!, payload = actions.press(action.id, '1')
    return d.f.add('pressed', 'control', { action_id: action.id, payload })
  }
  const control = await modelCommand()
  const history = () => d.f.history.filter(h => h.item_id === control.id).map(h => h.body.outcome)
  await waitFor(() => history().includes('deferred'))
  expect(control.state).toBe('claimed')
  expect(history()).toEqual(['deferred'])
  expect(actions.acalls.filter(c => c.path.endsWith('/applied'))).toHaveLength(0)
  if (end === 'restart') await d.restart()
  else {
    writeFileSync(registryFile, JSON.stringify({ ...entry, status: 'idle' }))
    const keys = join(d.root, 'model-keys')
    await waitFor(() => existsSync(keys))
    const typed = readFileSync(keys, 'utf8').trim().split('\n')
    // A failed attempt is tried again by the connector itself (1.59.33, at most three times).
    if (end === 'failed') expect(typed.length).toBeLessThanOrEqual(3)
    else expect(typed).toHaveLength(1)
    for (const line of typed) expect(line).toContain("send-keys -t '%7' '/model opus' 'Enter'")
    if (end !== 'failed') {
      const command = '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>'
      const output = '<local-command-stdout>Set model to `Opus 5.5` and saved as your default for new sessions</local-command-stdout>'
      for (const content of [command, output]) appendFileSync(transcript, JSON.stringify({ type: 'user', sessionId: sid,
        timestamp: new Date().toISOString(), message: { role: 'user', content } }) + '\n')
    }
  }
  await waitFor(() => control.state !== 'claimed', 15_000)
  expect(history()).toEqual(['deferred', end === 'restart' ? 'cut' : end === 'failed' ? 'not_applied' : 'completed'])
  // 1.59.29: the choice is saved before the switch; one that did not switch now is used at the next start.
  expect(JSON.parse(readFileSync(join(d.root, '.cc-agent.json'), 'utf8')).model_override)
    .toBe(end === 'failed' || end === 'restart' ? 'opus' : 'claude-opus-5-5')
}, 25_000)

for (const mode of ['pull', 'take']) test(mode + ' routes a group mention by an agent as a peer and keeps the member on the channel tag', async () => {
  const chat = '-23'
  const d = await daemon({ LANES_WAKE_DECIDE: 'adam' }, mode === 'take' ? 200 : 409, root => {
    writeFileSync(join(root, 'tg', 'access.json'), JSON.stringify({ allowFrom: ['1'], groups: { [chat]: {} } }))
    const router = join(root, '.lanes', 'router.json')
    writeFileSync(router, JSON.stringify({ ...JSON.parse(readFileSync(router, 'utf8')),
      wake_rules: [{ id: 'group-peer', when: { kind: ['peer_call'] }, to: 'main' }] }))
    return {}
  })
  d.f.aliases.set('313', [{ client: 'telegram', scope: 'lab-b', client_ref: chat + ':7' },
    ...(mode === 'pull' ? [{ client: 'telegram', scope: 'adam', client_ref: chat + ':2' }] : [])])
  const payload = { conversation_id: '20', message_id: '313', from: 'lab-b', text: '@adam 回一句', kind: 'text',
    client: { name: 'telegram', chat, msg_id: '7', user: '0', user_id: '0', meta: { user: 'joey', user_id: '1', from_kind: 'human', via: 'local-inject' } } }
  if (mode === 'take') d.f.add('802', 'message', { from: 'lab-b', from_kind: undefined, payload: { ...payload, from_kind: 'agent' } })
  else {
    const r = await fetch(d.base + '/onsen/person', { method: 'POST', headers: { Authorization: 'Bearer test-loopback', 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'person_message', peer_message_id: 'cm802', payload }) })
    expect(r.status).toBe(200)
  }
  const row = () => d.journal().find(r => r.notif?.params?.content === payload.text)
  await waitFor(() => !!row())
  if (mode === 'pull') expect(row().notif.params.meta.onsen_peer_id).toBe('cm802')
  else expect(row().onsen_items[0].onsen_item_id).toBe('802')
  // A queued message has not reached the main's stream.
  expect(new PeerDeliveries('adam', d.lanes, console.warn).options('main', 'lab-b', 'seen')).toHaveProperty('error')
  expect(row()).toMatchObject({ kind: 'peer', via: 'tg', notif: { params: { meta: { user: 'lab-b', user_id: 'lab-b', from_kind: 'agent', message_id: mode === 'pull' ? '2' : 'onsen:313' } } } })
  const routes = readFileSync(join(d.lanes, 'routing.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(routes.find(r => r.text === payload.text)).toMatchObject({ from: 'lab-b', source: 'mesh', rule: 'wake:group-peer' })
  expect(d.f.calls.filter(c => c.path === '/v1/members/lab-b')).toHaveLength(mode === 'take' ? 0 : 1)
})

for (const mode of ['pull', 'take']) test(mode + ' keeps Joey’s DM on the person route when Onsen cannot identify its sender kind', async () => {
  const d = await daemon({ LANES_WAKE_DECIDE: 'adam' }, mode === 'take' ? 200 : 409)
  d.f.refusals.set('/v1/members/joey', [503])
  const payload = { from: 'joey', conversation_id: 'conv', message_id: '313', text: 'Joey DM', kind: 'text',
    client: { name: 'telegram', chat: '1', msg_id: '5001', user: 'Joey', user_id: '1' } }
  if (mode === 'take') d.f.add('dm', 'message', { from: 'joey', from_kind: null, payload })
  else {
    const r = await fetch(d.base + '/onsen/person', { method: 'POST', headers: { Authorization: 'Bearer test-loopback', 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'person_message', payload }) })
    expect(r.status).toBe(200)
  }
  const row = () => d.journal().find(r => r.notif?.params?.content === payload.text)
  await waitFor(() => !!row())
  expect(row()).toMatchObject({ kind: 'joey', via: 'tg', notif: { params: { meta: { user: 'Joey', user_id: '1', message_id: '5001' } } } })
  expect(row().notif.params.meta.from_kind).toBeUndefined()
  if (mode === 'take') expect(mayTakeItem(row().onsen_items[0], 'in_turn')).toBe(true)
  const routes = readFileSync(join(d.lanes, 'routing.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(routes.find(r => r.text === payload.text)).toMatchObject({ source: 'telegram', rule: 'wake:joey' })
  expect(d.log().split('\n').filter(line => line.includes('unknown member kind for joey'))).toHaveLength(1)
})

test('a take cancellation notice reaches the main with its own peer id', async () => {
  const d = await daemon()
  const text = 'eve 撤回了呼叫 #8912'
  d.f.add('812', 'notice', { from: 'eve', session_id: 'main', payload: { text, no_reply: true, logged: true, withdrawn_call_id: '55' } })
  const row = () => d.journal().find(l => l.notif?.params?.content === text)
  await waitFor(() => !!row())
  expect(row().notif.params.meta).toMatchObject({ user: 'eve', no_reply: 'true', onsen_peer_id: 'cm812' })
  expect(row().onsen_items[0].onsen_item_id).toBe('812')
})

test.each([false, true])('a refused take does not withhold the stop, replay only the receipt (restart=%s)', async restart => {
  const d = await daemon({ CHANNEL_BOT_TMUX_SESSION: 'test-pane' }, 200, root => {
    writeFileSync(join(root, 'tmux'), '#!/bin/sh\necho "$*" >> "$TMPDIR/tmux-calls"\n', { mode: 0o700 })
    return { PATH: root + ':' + process.env.PATH }
  })
  const path = '/v1/members/adam/items/take'
  d.f.refusals.set(path, Array(10).fill(403))
  const row = d.f.add('/stop', 'message', { from: 'joey', from_kind: 'person' })
  const calls = join(d.root, 'tmux-calls')
  const keys = () => existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter(l => l.endsWith(' C-c')) : []
  await waitFor(() => d.f.calls.some(c => c.path === path))
  expect(row.state).toBe('waiting')
  expect(keys()).toEqual(['send-keys -t test-pane C-c'])
  if (restart) await d.restart(() => { d.f.refusals.delete(path) })
  else d.f.refusals.delete(path)
  await waitFor(() => row.state === 'completed')
  expect(keys()).toEqual(['send-keys -t test-pane C-c'])
  expect(d.journal().filter(r => r.notif?.params?.content === '/stop')).toHaveLength(0)
}, 15000)

test('a held compact Item neither blocks forced Items nor returns at the 20 second clock', async () => {
  const d = await daemon({}, 200, root => {
    const env = modelCommandEnv(root, root)
    writeFileSync(join(root, '.lanes/main-expected'), randomUUID())
    writeFileSync(join(root,'bin/tmux'), '#!/bin/sh\necho "$*" >> "$TMPDIR/pane-hits"\n', { mode:0o700 })
    return { ...env, C1_MODEL_MAIN:'1', C1_COMPACT:'1' }
  })
  const path = join(d.root,'pane-hits')
  const hits = () => existsSync(path) ? readFileSync(path,'utf8').trim().split('\n') : []
  const add = (cmd:string) => d.f.add(cmd,'message',{from:'joey',from_kind:'person'})
  const compact = add('/compact')
  await waitFor(() => hits().includes('/compact Enter'))
  await Bun.sleep(20200)
  const stop = add('/stop'), clear = add('/clear')
  await waitFor(() => hits().includes('/clear Enter'), 4000)
  await waitFor(() => [compact,stop,clear].every(r=>r.state==='completed'))
  expect(hits().filter(h=>h.endsWith(' C-c'))).toHaveLength(1)
  expect(hits().filter(h=>h==='/compact Enter')).toHaveLength(1)
  expect(d.f.history.filter(h=>h.item_id===compact.id).map(h=>h.body.outcome)).toEqual(['completed'])
}, 38000)

test('take StopFailure spaces repeated attempts without holding the next text', async () => {
  const { d, offers, hook, registryFile, entry } = await connectedMain(() => ({ LANES_WALL_PROBE_MS: '100' }), undefined, Date.now)
  const bad = d.f.add('backoff-target')
  const fresh = setInterval(()=>writeFileSync(registryFile,JSON.stringify({...entry,statusUpdatedAt:Date.now()})),1000)
  clean.push(async()=>clearInterval(fresh))
  const attempts = () => offers.filter(n => n.content.includes(bad.id))
  const times: number[] = []
  for (let i=0; i<4; ++i) {
    await waitFor(() => attempts().length > i, 22000)
    times.push(Date.now())

    const prompt_id = 'err-' + i
    await hook('UserPromptSubmit', { prompt_id, dids: [attempts()[i].meta.did] })
    await waitFor(() => bad.claim?.session_id === 'main')
    await hook('StopFailure', { prompt_id, error: 'unknown' })
    await waitFor(() => bad.failures >= Math.min(3,i+1))
    if (i === 0) {
      const next = d.f.add('instant-new-input')
      await waitFor(() => offers.some(n => n.content.includes(next.id)), 4000)
      expect(attempts().length).toBe(1)
      const did = offers.find(n => n.content.includes(next.id)).meta.did
      await hook('UserPromptSubmit', { prompt_id:'good', dids: [did] })
      await hook('Stop', { prompt_id:'good', phase:'final' })
    }
  }
  const alarms = readFileSync(join(d.lanes,'ledger.jsonl'),'utf8').trim().split('\n')
    .map(line=>JSON.parse(line)).filter(r=>r.refs?.tier_rule==='main-stuck')
  console.log('item failures at', times.map(t=>t-times[0]),'alarms',alarms.length)
  expect(alarms).toHaveLength(1)
  expect(alarms[0].text).toContain('3 次回合都以錯誤結束（unknown）')
  expect(times[1]-times[0]).toBeLessThan(10000)
  for (let i=2; i<4; ++i) expect(times[i]-times[i-1]).toBeGreaterThanOrEqual(14900)
}, 60000)
