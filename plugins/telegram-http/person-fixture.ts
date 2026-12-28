import { mainToolUse } from './test-fixtures/main-tool.ts'
import { stateChanges } from './lanes-retention.ts'
import { afterEach, expect } from 'bun:test'
import { randomUUID } from 'crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { fakeItems } from './test-fixtures/onsen-items.ts'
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
async function daemon(env: Record<string, string> = {}, initialMode = 200, setup?: (root: string, f: ReturnType<typeof fakeItems>) => Record<string, string> | Promise<Record<string, string>>, actionPort?: number) {
  const f = fakeItems(env.LANES_AGENT || 'adam', actionPort, Date.now), root = mkdtempSync(join(tmpdir(), 'take-daemon-')), state = join(root, 'tg'), lanes = join(root, '.lanes')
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

async function connectedMain(setup?: (root: string) => Record<string, string>, actionPort?: number) {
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
  }, actionPort)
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
  const connect = async () => {
    const client = new Client({ name: 'main-test', version: '1' }, { capabilities: {} })
    client.fallbackNotificationHandler = async n => { if (n.method === 'notifications/claude/channel') offers.push(n.params) }
    await client.connect(new StreamableHTTPClientTransport(new URL(d.base + '/mcp'), { requestInit: { headers } }))
    clean.push(() => client.close())
    return client
  }
  const client = await connect()
  return { d, sid, turn, transcript, registryFile, entry, client, offers, hook, connect }
}

const seen = (o: any[], id: string) => o.filter(n => n.content.includes(id))
const busy = (c: any, on: boolean) => writeFileSync(c.registryFile, JSON.stringify({ ...c.entry, status: on ? 'busy' : 'idle', statusUpdatedAt: Date.now() }))
const clear = async (c: any) => {      // /clear in the same process: the session ends, a new one starts
  const next = randomUUID(), file = c.transcript.replace(c.sid, next)
  writeFileSync(file, '')
  await c.hook('SessionEnd', { reason: 'clear' })
  writeFileSync(c.registryFile, JSON.stringify({ ...c.entry, sessionId: next, status: 'idle', statusUpdatedAt: Date.now() }))
  await c.hook('SessionStart', { source: 'clear', session_id: next, transcript_path: file, prompt_id: undefined })
  return { next, file }
}

export { connectedMain, waitFor, seen, busy, clear }
