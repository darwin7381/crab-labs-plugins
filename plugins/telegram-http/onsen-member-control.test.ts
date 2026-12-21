import { tgDaemonFixture, until } from './test-fixtures/tg-daemon.ts'
import { afterEach, expect, test } from 'bun:test'
import { MemberControls, SELF_CONTROL_TOOL } from './onsen-member-control.ts'

const startTgDaemon = tgDaemonFixture(afterEach)

function fixture(command = '/clear') {
  const item = { id: '27', kind: 'control', from: 'pheme', member: 'pheme', session_id: 'main', state: 'waiting',
    payload: { command, reason: '已寫完交接', turn_id: 't1' } }
  const requests: unknown[][] = [], executed: string[] = []
  const main = { pid: 12, sessionId: 's1', turn: 't1' as string | null, last: null as string | null, ready: false }
  const controls = new MemberControls({
    agent: 'pheme', main: () => main, owns: (sid, pid) => sid === 'verified' && pid === 12,
    req: async (method, path, body) => {
      requests.push([method, path, body])
      return { status: method === 'GET' ? 200 : 201, json: { data: item } }
    },
    execute: async (command, by, current) => {
      expect(current(12, 's1')).toBe(true)
      expect(current(13, 's1')).toBe(false)
      executed.push(command + ' by ' + by)
      return true
    },
    warn: () => {},
  })
  return { item, main, requests, executed, controls, args: { command, reason: '已寫完交接' } }
}

test('self_control is main-only and has no target or arbitrary slash arguments', async () => {
  const { args, main, controls, requests } = fixture()
  expect(SELF_CONTROL_TOOL.inputSchema.properties.command.enum).toEqual(['/clear', '/restart'])
  for (const sid of [undefined, 'lane', 'unknown']) expect((await controls.call(sid, args)).isError).toBe(true)
  for (const change of [{ target: 'atlas' }, { reason: ' ' }, { command: '/clear now' }, { command: '/kill_stuck' }])
    expect((await controls.call('verified', { ...args, ...change })).isError).toBe(true)
  main.turn = null
  expect((await controls.call('verified', args)).isError).toBe(true)
  expect(requests).toEqual([])
})

for (const command of ['/clear', '/restart']) test(command + ' waits for Onsen delivery and a settled end of this turn, once', async () => {
  const { args, main, controls, item, requests, executed } = fixture(command)
  const r = await controls.call('verified', args)
  expect(r.isError).toBeFalsy()
  expect(r.text).toContain('27')
  expect(requests).toEqual([['POST', '/v1/members/pheme/controls', { ...args, session_id: 'main', turn_id: 't1' }]])
  controls.statusRecord()
  expect(executed).toEqual([])
  const outcome = controls.accept(item)
  main.ready = true
  controls.statusRecord()
  expect(executed).toEqual([])
  main.turn = null; main.last = 't1'; main.ready = false
  controls.statusRecord()
  expect(executed).toEqual([])
  main.ready = true
  controls.statusRecord()
  expect(await outcome).toBe(true)
  await controls.accept(item)
  controls.statusRecord()
  expect(executed).toEqual([command + ' by pheme'])
})

test('a stale, redirected or non-control item cannot reset the next session or turn', async () => {
  for (const change of [{ session_id: 'pheme.lane.1' }, { from: 'atlas' }, { member: 'atlas' }, { kind: 'call' }, { message_id: '4' },
    { action_id: '8' }, { state: 'completed' }, { relay: 'btcc' }, { payload: { command: '/model', turn_id: 't1', reason: 'x' } }]) {
    const { controls, item, args } = fixture()
    await controls.call('verified', args)
    expect(await controls.accept({ ...item, ...change })).toBe(false)
  }
  for (const change of [{ turn: 't2' }, { sessionId: 's2' }, { pid: 13 }, { last: 't2' }]) {
    const { controls, item, main, executed, args } = fixture()
    await controls.call('verified', args)
    const outcome = controls.accept(item)
    Object.assign(main, { turn: null, last: 't1', ready: true }, change)
    controls.statusRecord()
    expect(await outcome).toBe(false)
    expect(executed).toEqual([])
  }
})

test('delivery requires a verified MCP request from this same main even if the old last turn is still visible', async () => {
  const { controls, args, item, main } = fixture()
  expect(await controls.accept(item)).toBe(false)
  await controls.call('verified', args)
  Object.assign(main, { sessionId: 'replacement', turn: null, last: 't1', ready: true })
  expect(await controls.accept(item)).toBe(false)
})

test('legacy pull reads the original Item from Onsen and checks its ID', async () => {
  const { controls, args, requests, main, executed } = fixture()
  await controls.call('verified', args)
  Object.assign(main, { turn: null, last: 't1', ready: true })
  await controls.pull('28')
  controls.statusRecord()
  expect(executed).toEqual([])
  await controls.pull('27')
  controls.statusRecord()
  expect(requests.at(-1)).toEqual(['GET', '/v1/items/27', undefined])
  expect(executed).toEqual(['/clear by pheme'])
})

test('the registered MCP main requests its own restart and the daemon runs the normal command only after final Stop', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const { modelCommandEnv } = await import('./test-fixtures/model-command-env.ts')
  const { startBotApiMock } = await import('./test-fixtures/tg-bot-api-mock.ts')
  const root = mkdtempSync(join(tmpdir(), 'member-control-'))
  const api = startBotApiMock()
  const session = crypto.randomUUID(), prompt = crypto.randomUUID()
  const identity = join(root, 'fixture')
  writeFileSync(identity, 'mesh_' + 'localtest'.repeat(5))
  let request: any = null
  const onsen = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      const item = { id: '28', kind: 'control', member: 'adam', from: 'adam', session_id: 'main', state: 'waiting' }
      if (path === '/api/onsen/v1/members/adam/controls' && req.method === 'POST') {
        request = await req.json()
        return Response.json({ data: { ...item, payload: request } }, { status: 201 })
      }
      if (path === '/api/onsen/v1/items/28' && request) return Response.json({ data: { ...item, payload: request } })
      return Response.json({ items: [], agents: [], results: [] })
    },
  })
  const daemon = await startTgDaemon(api, root, 2043, {
    ...modelCommandEnv(root, join(root, 'ws')), TEST_MAIN_PID: String(process.pid),
    ONSEN_RECORD: '1', ONSEN_BASE: 'http://127.0.0.1:' + onsen.port + '/api/onsen', ONSEN_CREDENTIAL_FILE: identity,
    ONSEN_REGISTRY_CLI: '0', ONSEN_PEER_LOOKUP: '1',
  }, undefined, join(import.meta.dir, 'test-fixtures/main-peer.ts'))
  try {
    const client = await daemon.client()
    const args = { command: '/restart', reason: '準備接回下一階段' }
    expect((await daemon.call('self_control', args)).isError).toBe(true)
    expect(request).toBeNull()
    const sessions = join(daemon.home, '.claude/sessions')
    const dir = join(daemon.home, '.claude/projects', daemon.ws.replace(/[^a-zA-Z0-9]/g, '-'))
    for (const d of [sessions, dir]) mkdirSync(d, { recursive: true })
    const transcript = join(dir, session + '.jsonl')
    writeFileSync(transcript, '')
    writeFileSync(join(daemon.ws, '.lanes/main-expected'), session)
    writeFileSync(join(sessions, process.pid + '.json'), JSON.stringify({
      pid: process.pid, sessionId: session, cwd: daemon.ws, kind: 'interactive', status: 'idle', statusUpdatedAt: Date.now(),
    }))
    const post = async (path: string, body: unknown) => {
      const r = await fetch('http://127.0.0.1:' + daemon.port + path, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      })
      expect(r.status).toBe(200)
    }
    const hook = async (event: string, fields: object = {}) => {
      const p = Bun.spawn(['python3', join(import.meta.dir, 'lanes-hooks/main-hook.py')], {
        cwd: daemon.ws, env: { PATH: process.env.PATH, HOME: daemon.home, TELEGRAM_HTTP_PORT: String(daemon.port),
          CLAUDE_PID: String(process.pid), PYTHONDONTWRITEBYTECODE: '1', MCP_TOKEN_DIR: join(root, 'tok') },
        stdin: new Blob([JSON.stringify({ hook_event_name: event, session_id: session, prompt_id: prompt,
          transcript_path: transcript, cwd: daemon.ws, ...fields })]), stdout: 'pipe', stderr: 'pipe',
      })
      expect(await p.exited).toBe(0)
    }
    await hook('SessionStart', { source: 'startup' })
    await hook('UserPromptSubmit', { prompt: '交接後重開' })
    expect((await client.listTools()).tools.some(t => t.name === 'self_control')).toBe(true)
    const result = await daemon.call('self_control', args)
    expect(result.text).toContain('#28')
    expect(request).toEqual({ ...args, turn_id: prompt, session_id: 'main' })
    const deliver = () => post('/onsen/person', { kind: 'member_control', payload: { item_id: '28', command: '/clear' } })
    await deliver()
    await hook('PostToolUse', { tool_name: 'mcp__telegram__self_control' })
    const restarts = join(daemon.ws, 'restarts')
    expect(existsSync(restarts)).toBe(false)
    await hook('Stop')
    expect(await until(() => existsSync(restarts), 10000)).toBe(true)
    await deliver()
    expect(readFileSync(restarts, 'utf8').match(/model-main/g)).toHaveLength(1)
  } finally {
    await daemon.stop()
    onsen.stop(true)
    api.stop()
  }
}, 25_000)

test('a failed POST revokes even a delivery that raced the response', async () => {
  for (const status of [0, 429]) {
    const { main, item, args } = fixture()
    const executed: string[] = []
    const response = Promise.withResolvers<any>()
    const controls = new MemberControls({
      agent: 'pheme', main: () => main, owns: () => true, warn: () => {},
      req: () => response.promise, execute: async command => { executed.push(command); return true },
    })
    const call = controls.call('verified', args)
    const early = controls.accept(item)
    Object.assign(main, { turn: null, last: 't1', ready: true })
    controls.statusRecord()
    if (status) response.resolve({ status, json: { error: { message: '下次 12:00' } } })
    else response.reject(new Error('network'))
    const result = await call
    expect(result.isError).toBe(true)
    if (status) expect(result.text).toContain('12:00')
    expect(await early).toBe(false)
    expect(await controls.accept({ ...item, id: '33' })).toBe(false)
    expect(executed).toEqual([])
  }
})

test('pull reports the outcome after Stop or rejection, independently of the inbox ACK', async () => {
  for (const applied of [true, false]) {
    const { controls, main, requests, args } = fixture()
    if (applied) await controls.call('verified', args)
    expect(await controls.pull('27')).toBe(true)
    if (applied) expect(requests.at(-1)?.[0]).toBe('GET')
    Object.assign(main, { turn: null, last: 't1', ready: true })
    controls.statusRecord()
    await Bun.sleep(0)
    expect(requests.at(-1)).toEqual(['POST', '/v1/members/pheme/controls/27/outcome', { outcome: applied ? 'applied' : 'not_applied' }])
  }
})

test('a failed Item lookup reports not_applied and releases the pull', async () => {
  const outcomes: any[] = []
  const controls = new MemberControls({
    agent: 'pheme', owns: () => false, main: () => null, execute: async () => { throw Error('unexpected') },
    req: async (m, path, body) => {
      if (m === 'GET') throw Error('lookup failed')
      outcomes.push([path, body])
      return { status: 200, json: {} }
    }, warn: () => {},
  })
  expect(await controls.pull('33')).toBe(true)
  expect(outcomes).toEqual([['/v1/members/pheme/controls/33/outcome', { outcome: 'not_applied' }]])
})

test('a pending control expires even if the main is still busy and never executes on a later Stop', async () => {
  const { controls, item, args, main, executed } = fixture()
  await controls.call('verified', args)
  const accepted = controls.accept({ ...item, expires_at: new Date(Date.now() + 40).toISOString() })
  expect(await Promise.race([accepted, Bun.sleep(1000).then(() => 'still waiting')])).toBe(false)
  Object.assign(main, { turn: null, last: 't1', ready: true })
  controls.statusRecord()
  expect(executed).toEqual([])
})

test('a control already expired when handed over cannot execute', async () => {
  const { controls, item, args, main, executed } = fixture()
  await controls.call('verified', args)
  Object.assign(main, { turn: null, last: 't1', ready: true })
  expect(await controls.accept({ ...item, expires_at: new Date(Date.now() - 1).toISOString() })).toBe(false)
  expect(executed).toEqual([])
})
