import { afterEach, expect, test } from 'bun:test'
import { randomUUID } from 'crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { fakeItems } from './test-fixtures/onsen-items.ts'
import { mayTakeItem } from './onsen-items.ts'
import { osProcStart } from './onsen-status.ts'
import { startBotApiMock } from './test-fixtures/tg-bot-api-mock.ts'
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
async function daemon(env: Record<string, string> = {}, initialMode = 200, setup?: (root: string) => Record<string, string>) {
  const f = fakeItems(), root = mkdtempSync(join(tmpdir(), 'take-daemon-')), state = join(root, 'tg'), lanes = join(root, '.lanes')
  clean.push(async () => { try { await f.stop() } finally { rmSync(root, { recursive: true, force: true }) } })
  f.mode(initialMode)
  for (const dir of [state, lanes, join(root, 'home')]) mkdirSync(dir)
  writeFileSync(join(state, 'access.json'), JSON.stringify({ dmPolicy: 'allowlist', allowFrom: ['1'], groups: {}, pending: {}, ackReaction: '' }))
  copyFileSync(join(import.meta.dir, 'lanes-router.fleet.json'), join(lanes, 'router.json'))
  const port = await freePort()
  const settings = setup?.(root)
  const childEnv: Record<string, string | undefined> = {
    PATH: process.env.PATH, TMPDIR: root, HOME: join(root, 'home'), TELEGRAM_HTTP_PORT: String(port), TELEGRAM_STATE_DIR: state,
    AGENT_WORKSPACE_DIR: root, GENESIS_LANES: '1', LANES_AGENT: 'adam', ONSEN_HOST: 'Mac-Mini', ONSEN_TAKE: '*',
    ONSEN_OBSERVATION: 'adam', ONSEN_BASE: f.base, ONSEN_REGISTRY_CLI: '0', JEV_SCREEN: '', CRAB_LABS_PLUGINS_ENV: join(root, 'no-config'),
    GIT_ALLOW_PROTOCOL: 'file', // The daemon checks origin at boot. Fixtures use local transports only.
    USAGE_WALL_READ: '0', HUB_SYNC: '0', TYPESAFE_KEY_FILE: join(root, 'no-key'), LANES_CLAUDE_BIN: join(import.meta.dir, 'test-fixtures/no-claude.sh'),
    ...env, ...settings,
  }
  if (!childEnv.ONSEN_TAKE) delete childEnv.ONSEN_TAKE
  const journal = () => {
    const file = join(state, 'lanes', 'state.jsonl')
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
  }
  const spawn = () => {
    const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', '--preload', join(import.meta.dir, 'test-fixtures', 'item-daemon.ts'), join(import.meta.dir, 'server.ts')], {
      cwd: import.meta.dir, stdout: 'ignore', stderr: 'pipe', env: childEnv, detached: true,
    })
    clean.push(async () => {
      try {
        if (child.exitCode === null && existsSync(join(root, 'fixture-lane'))) {
          writeFileSync(join(root, 'release-lane'), '')
          await until(() => {
            const runs = new Map(journal().filter(r => r.rec === 'run').map(r => [r.id, r.state]))
            return ![...runs.values()].some(s => s === 'running' || s === 'leased')
          }, 1000)
        }
      } finally { await stopDaemonGroup(child) }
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
  const restart = async () => { proc.kill('SIGKILL'); await proc.exited; proc = spawn(); await ready() }
  return { f, root, lanes, state, proc, base, journal, log, restart }
}

const reconnectGrace = 900
async function reconnectFixture(manager: 'systemd-user' | 'launchd', label: string, active: boolean,
  options: { supervised?: boolean; registered?: boolean; machineLabel?: boolean; peerLookup?: boolean; keeperExited?: boolean } = {}) {
  const tui = Bun.spawn(['bash', '-c', 'exec -a claude sleep 90'])
  clean.push(async () => { tui.kill(); await tui.exited })
  const main = randomUUID(), tmux = 'fixture-main'
  const d = await daemon({}, 200, root => {
    const sessions = join(root, 'home/.claude/sessions')
    mkdirSync(sessions, { recursive: true })
    writeFileSync(join(root, '.lanes/main-expected'), main)
    if (options.registered !== false) writeFileSync(join(sessions, tui.pid + '.json'), JSON.stringify({ pid: tui.pid, procStart: osProcStart(tui.pid),
      sessionId: main, cwd: root, tmux, kind: 'interactive', entrypoint: 'cli', status: 'idle' }))
    writeFileSync(join(root, '.cc-agent.json'), JSON.stringify({ tmux_session: tmux, enabled: !!options.supervised }))
    const machineConfig = join(root, 'machine-config')
    writeFileSync(machineConfig, options.machineLabel ? 'CHANNEL_BOT_WRAPPER_LABEL=' + label + '\n' : '')
    const bin = (name: string, script: string) => writeFileSync(join(root, name), '#!/bin/sh\n' + script, { mode: 0o700 })
    bin('tmux', `case "$*" in
      'list-panes -t =fixture-main: -F #{pane_pid}') echo "$RECONNECT_MAIN_PID" ;;
      'display-message -p -t =fixture-main: #{session_id}') echo '$17' ;;
      'kill-session -t $17') echo "$*" >> "$TMPDIR/restarts"; kill -TERM "$RECONNECT_MAIN_PID" ;;
      *kill-session*) echo "$*" >> "$TMPDIR/restarts"; exit 1 ;;
      *) exit 1 ;;
    esac\n`)
    const probe = `echo "$*" >> "$TMPDIR/probes"
      while [ -f "$TMPDIR/hold-probe" ]; do sleep 0.02; done
      [ "$KEEPER_ACTIVE" = 1 ] || exit 3\n`
    bin('systemctl', '[ "$*" = "--user show --property=ActiveState,SubState $CHANNEL_BOT_WRAPPER_LABEL" ] || exit 1\n'
      + probe + `echo ActiveState=active\necho SubState=${options.keeperExited ? 'exited' : 'running'}\n`)
    bin('launchctl', `[ "$*" = "print gui/$(id -u)/$CHANNEL_BOT_WRAPPER_LABEL" ] || exit 1\n` + probe + 'echo "  state = running"\n')
    return { PATH: root + ':' + process.env.PATH, CHANNEL_BOT_TMUX_SESSION: tmux, CHANNEL_BOT_SERVICE_MANAGER: manager,
      CRAB_LABS_PLUGINS_ENV: machineConfig, ...(!options.machineLabel && { CHANNEL_BOT_WRAPPER_LABEL: label }),
      KEEPER_ACTIVE: active ? '1' : '0', RECONNECT_MAIN_PID: String(tui.pid), ONSEN_PEER_LOOKUP: options.peerLookup === false ? '0' : '1',
      MCP_STARTUP_RECONNECT_MS: String(reconnectGrace), MCP_READY_DELAY_MS: '20' }
  })
  const lines = (name: string) => existsSync(join(d.root, name)) ? readFileSync(join(d.root, name), 'utf8').trim().split('\n') : []
  const connect = async (pid: number) => {
    const client = new Client({ name: 'reconnect-test', version: '1' }, { capabilities: {} })
    clean.push(() => client.close())
    await client.connect(new StreamableHTTPClientTransport(new URL(d.base + '/mcp'), { requestInit: {
      headers: { Authorization: 'Bearer test-loopback', 'x-test-claude-pid': String(pid) },
    } }))
    await waitFor(async () => (await (await fetch(d.base + '/healthz')).json()).sessions_with_open_sse === 1)
    return client
  }
  return { d, tui, connect, lines, warnings: () => d.log().split('\n').filter(l => l.includes('[warn]') && l.includes('main MCP reconnect')) }
}

test('startup reconnect gives the main a grace period, then requests its keeper once after a daemon-only restart', async () => {
  const { d, tui, connect, lines } = await reconnectFixture('systemd-user', 'claude-agent@adam.service', true)
  const client = await connect(tui.pid)
  await Bun.sleep(reconnectGrace + 100)
  expect(lines('restarts')).toEqual([])
  await client.close()
  await d.restart()
  // A successful MCP tools call does not open the standalone notification GET.
  const headers = { Authorization: 'Bearer test-loopback', 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }
  const post = (body: object, sid?: string) => fetch(d.base + '/mcp', { method: 'POST', headers: { ...headers, ...(sid ? { 'mcp-session-id': sid } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', ...body }) })
  const init = await post({ id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'tools-only', version: '1' } } })
  const sid = init.headers.get('mcp-session-id')!
  await init.text()
  expect((await post({ method: 'notifications/initialized' }, sid)).status).toBe(202)
  expect(await (await post({ id: 2, method: 'tools/list' }, sid)).text()).toContain('"tools"')
  expect(lines('restarts')).toEqual([])
  await waitFor(() => tui.exitCode !== null || tui.signalCode !== null)
  await Bun.sleep(reconnectGrace + 100)
  expect(lines('probes')).toEqual(['--user show --property=ActiveState,SubState claude-agent@adam.service'])
  expect(lines('restarts')).toEqual(['kill-session -t $17'])
}, 15000)

test('startup reconnect recognizes a supervised main even with another process streaming', async () => {
  const { tui, connect, lines } = await reconnectFixture('launchd', 'test.agent-supervisor', true, { supervised: true })
  await connect(process.pid)
  await waitFor(() => lines('restarts').length > 0)
  expect(lines('probes')).toEqual([`print gui/${process.getuid!()}/test.agent-supervisor`])
  expect(await tui.exited).not.toBe(0)
}, 10000)

test.each([
  ['no configured wrapper', 'systemd-user', '', false],
  ['inactive member unit', 'systemd-user', 'claude-agent@adam.service', false],
  ['stopped channel-bot wrapper', 'launchd', 'test.channel-bot-wrapper', false],
  ['supervisor that does not manage this member', 'launchd', 'test.agent-supervisor', true],
] as const)('startup reconnect with %s warns once and leaves the TUI alive', async (_, manager, label, active) => {
  const { tui, lines, warnings } = await reconnectFixture(manager, label, active)
  await Bun.sleep(2 * reconnectGrace + 150)
  expect(warnings()).toHaveLength(1)
  expect(warnings()[0]).toContain('keeper')
  expect(lines('restarts')).toEqual([])
  expect(tui.exitCode).toBeNull()
  expect(tui.signalCode).toBeNull()
}, 10000)

test('startup reconnect leaves a main that reconnects while its keeper is being checked', async () => {
  const { d, tui, connect, lines } = await reconnectFixture('launchd', 'test.channel-bot-wrapper', true)
  const hold = join(d.root, 'hold-probe')
  writeFileSync(hold, '')
  await waitFor(() => lines('probes').length === 1)
  await connect(tui.pid)
  rmSync(hold)
  await Bun.sleep(reconnectGrace + 100)
  expect(lines('restarts')).toEqual([])
  expect(tui.signalCode).toBeNull()
}, 10000)

test('startup reconnect with no registered main leaves a streaming peer alone', async () => {
  const { tui, connect, lines, warnings } = await reconnectFixture('systemd-user', 'claude-agent@adam.service', true, { registered: false })
  await connect(process.pid)
  await Bun.sleep(2 * reconnectGrace + 100)
  expect(warnings()).toHaveLength(1)
  expect(warnings()[0]).toContain('no registered main')
  expect(lines('probes')).toEqual([])
  expect(lines('restarts')).toEqual([])
  expect(tui.signalCode).toBeNull()
}, 10000)

test.each(['machine config', 'daemon environment'])('startup reconnect ignores another member’s unit in the %s', async source => {
  const { tui, lines, warnings } = await reconnectFixture('systemd-user', 'claude-agent@other.service', true, { machineLabel: source === 'machine config' })
  await Bun.sleep(2 * reconnectGrace + 100)
  expect(lines('restarts')).toEqual([])
  expect(warnings()).toHaveLength(1)
  expect(warnings()[0]).toContain('keeper')
  expect(tui.signalCode).toBeNull()
}, 10000)

test('startup reconnect with an active systemd unit whose keeper exited leaves the TUI alive', async () => {
  const { tui, lines, warnings } = await reconnectFixture('systemd-user', 'claude-agent@adam.service', true, { keeperExited: true })
  await Bun.sleep(2 * reconnectGrace + 100)
  expect(lines('probes')).toHaveLength(1)
  expect(lines('restarts')).toEqual([])
  expect(warnings()).toHaveLength(1)
  expect(tui.signalCode).toBeNull()
}, 10000)

test('startup reconnect with an unidentified open GET warns once and leaves the TUI alive', async () => {
  const { tui, connect, lines, warnings } = await reconnectFixture('launchd', 'test.channel-bot-wrapper', true, { peerLookup: false })
  await connect(tui.pid)
  await Bun.sleep(2 * reconnectGrace + 100)
  expect(warnings()).toHaveLength(1)
  expect(lines('restarts')).toEqual([])
  expect(tui.signalCode).toBeNull()
}, 10000)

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

test('daemon probes only once on an old server and keeps observation on the legacy shape', async () => {
  const d = await daemon({}, 400)
  await waitFor(() => d.f.calls.some(c => c.path.endsWith('/observation')))
  expect(d.f.calls.filter(c => c.path.endsWith('/items'))).toHaveLength(1)
  expect(d.f.calls.find(c => c.path.endsWith('/observation'))!.body.connector).toBeUndefined()
  expect(d.log().split('\n').filter(l => l.includes('mode probe did not return 200'))).toHaveLength(1)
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
  add('a', 'album', 3); add('b', 'album', 3)
  await Bun.sleep(120); expect(records('album')).toHaveLength(0)
  add('c', 'album', 3)
  await waitFor(() => records('album').length > 0)
  expect(records('album')).toHaveLength(1); expect(records('album')[0].onsen_items.map((r: any) => r.onsen_item_id)).toEqual(['a', 'b', 'c'])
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
  expect(d.f.calls.filter(c => c.path.endsWith('/take') || c.path === '/v1/messages')).toHaveLength(0)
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
    expect(row.events?.filter(e => e.kind === 'taken')).toHaveLength(1)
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
    expect(first.events?.filter(e => e.kind === 'taken')).toHaveLength(1)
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

const worker = 'adam.worker.1'
async function laneHook(root: string, n: number, event: string) {
  const file = join(root, 'hook-' + n)
  writeFileSync(file, event)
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
  const person = (id: string, tg: string, from = 'joey') => d.f.add(id, 'message', { message_id: id, from, from_kind: undefined, payload: {
    message_id: id, from, conversation_id: 'conv', kind: 'text', thread: 555, text: id,
    client: { name: 'telegram', chat, msg_id: tg, user_id: '1', user: from, thread: '555' },
  } })
  person('start-worker', '550')
  await waitFor(() => d.f.history.some(h => h.item_id === 'start-worker' && h.body.session_id === worker))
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

test('closing a worker before its hook releases the pending person to M1 without a report', async () => {
  const { d, row, hook, reports, takes } = await runningWorker()
  const version = row.version
  const closed = command(d, 'close-steering', '/lanes close ' + worker, '554')
  await waitFor(() => closed.state === 'completed')
  await waitFor(() => d.journal().some(r => r.rec === 'msg' && r.onsen_items?.[0]?.onsen_item_id === row.id))
  expect(await hook(1, 'PostToolUse')).not.toContain(row.id)
  expect([row.state, row.version]).toEqual(['waiting', version])
  expect(takes()).toHaveLength(0)
  expect(reports()).toHaveLength(0)
  writeFileSync(join(d.root, 'release-lane'), '')
})

test('a worker closing while its hook take is in flight reassigns only the granted row', async () => {
  const { d, row, hook, reports, takes } = await runningWorker()
  d.f.delayTake(1300)
  const result = hook(1, 'PostToolUse')
  await waitFor(() => row.state === 'claimed')
  d.f.delayTake(0)
  const close = command(d, 'close-at-hook', '/lanes close ' + worker, '555')
  await waitFor(() => close.state === 'completed')
  expect(await result).toBe('')
  await waitFor(() => d.journal().some(r => r.rec === 'msg' && r.onsen_items?.[0]?.onsen_item_id === row.id))
  expect(takes()).toHaveLength(1)
  expect(reports().map(h => h.body.outcome)).toEqual(['reassigned'])
  expect(reports()[0]!.body.note).toContain(worker)
  writeFileSync(join(d.root, 'release-lane'), '')
})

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
  const takes = d.f.calls.filter(c => c.path.endsWith('/take') && !c.body.item_ids.includes('start-worker'))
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
  d.f.mode(409)  // the interrupted claims can finish; no fresh delivery on this boot
  await d.restart()
  await waitFor(() => reports().some(h => h.body.outcome === 'cut'), 8000)
  expect(reports().filter(h => h.body.claim_id === claim).map(h => h.body.outcome)).toEqual(['in_session', 'cut'])
  expect(reports()[0]!.body.session_id).toBe(worker)
  expect(d.journal().some(r => r.rec === 'run' && r.steered?.some((e: any) => e.onsen_items[0].onsen_item_id === row.id))).toBe(true)
  expect(d.journal().some(r => r.rec === 'run' && r.state === 'queued' && r.ev?.onsen_items?.[0]?.onsen_item_id === row.id)).toBe(false)
  writeFileSync(join(d.root, 'release-lane'), '')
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
  expect(records().some(r => r.rec === 'msg' && (r.kind === 'handoff' || r.kind === 'carry'))).toBe(false)
}, 18000)

test('roamer stays on its local mock bot and never probes items', async () => {
  const bot = startBotApiMock()
  clean.push(() => bot.stop())
  const d = await daemon({ ROAMER_MODE: '1', TELEGRAM_BOT_TOKEN: bot.token, TELEGRAM_API_ROOT: bot.url })
  await waitFor(() => d.log().includes('staying on pull: ROAMER'))
  expect(d.f.calls.filter(c => c.path.endsWith('/items'))).toHaveLength(0)
})

function command(d: Awaited<ReturnType<typeof daemon>>, id: string, text: string, tgId: string) {
  return d.f.add(id, 'control', { message_id: 'm-' + id, payload: { message_id: 'm-' + id, from: 'joey', conversation_id: 'conv',
    kind: 'command', text, client: { chat: '1', msg_id: tgId, user: 'joey', user_id: '1' } } })
}

test('closing a queued mail lane releases the same waiting version to the next peek without a claim or handoff', async () => {
  const d = await daemon({ LANES_MAX: '1' }, 200, scriptedLane)
  const busy = d.f.add('busy', 'alert', { from: 'alert-dispatcher', payload: { text: '[P2] occupy slot', line: 'call' } })
  await waitFor(() => d.f.history.some(h => h.item_id === busy.id && h.body.outcome === 'in_session'))
  const mail = d.f.add('waiting-mail', 'mail', { from: 'eve', payload: { text: 'read the mail', line: 'mail', no_reply: true } })
  const version = mail.version
  const routes = () => d.journal().filter(r => r.rec === 'run' && r.state === 'queued' && r.ev?.onsen_items?.[0]?.onsen_item_id === mail.id)
  await waitFor(() => routes().length > 0)
  const old = routes()[0]
  const before = d.f.calls.length
  command(d, 'close-mail', '/lanes close ' + old.lane, '82')
  await waitFor(() => routes().some(r => r.lane !== old.lane))
  const next = routes().find(r => r.lane !== old.lane)
  expect(d.f.calls.slice(before).some(c => c.query.has('wait') && !c.query.has('changed_after'))).toBe(true)
  expect([mail.state, mail.version]).toEqual(['waiting', version])
  expect(d.f.history.filter(h => h.item_id === mail.id)).toHaveLength(0)
  expect(d.f.calls.filter(c => c.path.endsWith('/take') && c.body.item_ids.includes(mail.id))).toHaveLength(0)
  expect(next.ev.id).not.toBe(old.ev.id)
  expect(d.journal().some(r => r.rec === 'msg' && r.onsen_items?.some((i: any) => i.onsen_item_id === mail.id))).toBe(false)
  writeFileSync(join(d.root, 'release-lane'), '')
  await waitFor(() => mail.state === 'completed')
  const reports = d.f.history.filter(h => h.item_id === mail.id)
  expect(reports.map(h => h.body.outcome)).toEqual(['in_session', 'completed'])
  expect(reports[0]!.body.session_id).toBe(next.lane)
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
  expect(reports[0]!.body.note).toContain(route.lane)
})

test('closing after in_session lets a lane that finishes its work report completed', async () => {
  const d = await daemon({}, 200, scriptedLane)
  const mail = d.f.add('bound-mail', 'mail', { from: 'eve', payload: { text: 'mail', line: 'mail', no_reply: true } })
  const reports = () => d.f.history.filter(h => h.item_id === mail.id)
  await waitFor(() => reports().some(h => h.body.outcome === 'in_session'))
  const close = command(d, 'close-bound', '/lanes close ' + reports()[0]!.body.session_id, '84')
  await waitFor(() => close.state === 'completed')
  writeFileSync(join(d.root, 'release-lane'), '')
  await waitFor(() => mail.state !== 'claimed')
  expect(reports().map(h => h.body.outcome)).toEqual(['in_session', 'completed'])
})

test('SIGKILL and restart restores the held id on the first observation and drains the terminal report before peeking', async () => {
  const d = await daemon()
  d.f.holdReports(true)
  const row = command(d, 'cmd-crash', '/help', '80')
  const obs = () => d.f.calls.filter(c => c.path.endsWith('/observation'))
  await waitFor(() => obs().some(c => c.body.held_item_ids?.includes(row.id)))
  await waitFor(() => d.f.calls.some(c => c.path.endsWith('/report')))
  const before = d.f.calls.length
  await d.restart()
  await waitFor(() => d.f.calls.slice(before).some(c => c.path.endsWith('/observation')))
  const first = d.f.calls.slice(before).find(c => c.path.endsWith('/observation'))!
  expect(first.body.connector).toBe('mac-mini/adam'); expect(first.body.held_item_ids).toEqual([row.id])
  expect(d.f.calls.slice(before).some(c => c.query.has('wait') || c.path.endsWith('/take'))).toBe(false)
  d.f.holdReports(false)
  await waitFor(() => row.state === 'completed', 8000)
  await waitFor(() => obs().at(-1)?.body.held_item_ids?.length === 0)
  expect(d.f.history.filter(h => h.item_id === row.id)).toHaveLength(1)
  expect(d.f.calls.filter(c => c.path === '/v1/messages')).toHaveLength(1)
}, 18000)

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
  const since = d.f.calls.length
  const release = command(d, 'release', '/lanes release eve', '91')
  await waitFor(() => release.state === 'completed')
  await waitFor(() => d.f.history.some(h => h.item_id === row.id && h.body.outcome === 'in_session'), 9000)
  expect(d.f.calls.slice(since).some(c => c.query.has('wait') && !c.query.has('changed_after'))).toBe(true)
}, 12000)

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

for (const code of [404, 409, 0]) test('daemon stays on pull after probe ' + (code || 'network error'), async () => {
  const cfg: Record<string, string> = {}
  if (!code) cfg.ONSEN_BASE = 'http://127.0.0.1:' + await freePort()
  const d = await daemon(cfg, code || 200)
  await waitFor(() => d.log().includes('mode probe did not return 200'))
  expect(d.log().split('\n').filter(s => s.includes('mode probe did not return 200'))).toHaveLength(1)
  expect(d.f.calls.filter(c => c.query.has('wait') || c.path.endsWith('/take'))).toHaveLength(0)
  expect(d.f.calls.filter(c => c.path.endsWith('/items'))).toHaveLength(code ? 1 : 0)
})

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
  if (mode === 'take') d.f.add('mention', 'message', { from: 'lab-b', from_kind: undefined, payload: { ...payload, from_kind: 'agent' } })
  else {
    const r = await fetch(d.base + '/onsen/person', { method: 'POST', headers: { Authorization: 'Bearer test-loopback', 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'person_message', payload }) })
    expect(r.status).toBe(200)
  }
  const row = () => d.journal().find(r => r.notif?.params?.content === payload.text)
  await waitFor(() => !!row())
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
