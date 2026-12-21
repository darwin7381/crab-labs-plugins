import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fixtureProcesses } from './test-fixtures/fixture-process.ts'
import { freePort, until } from './test-fixtures/tg-daemon.ts'

const fixtures = fixtureProcesses(afterEach)
const daemon = ['--preload', join(import.meta.dir, 'test-fixtures/item-daemon.ts'), join(import.meta.dir, 'server.ts')]
const groups = new Set<number>()
const dirs: string[] = []

function gone(pid: number) {
  try { process.kill(-pid, 0); return false } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ESRCH') return true
    throw e
  }
}

afterEach(() => {
  // Last resort if a regression breaks cleanup in the nested test runner.
  for (const pid of groups) if (!gone(pid)) process.kill(-pid, 'SIGKILL')
  groups.clear()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'fixture-life-'))
  dirs.push(root)
  const port = await freePort(), state = join(root, 'state')
  mkdirSync(state)
  const env = {
    PATH: process.env.PATH, HOME: root, TMPDIR: root, GIT_ALLOW_PROTOCOL: 'file', CRAB_LABS_PLUGINS_ENV: join(root, 'absent'),
    TELEGRAM_STATE_DIR: state, TELEGRAM_HTTP_PORT: String(port), AGENT_WORKSPACE_DIR: root, AGENT_INBOX_SELF: 'fixture',
    GENESIS_LANES: '0', ONSEN_BASE: 'http://127.0.0.1:1', HUB_SYNC: '0', USAGE_WALL_READ: '0', MCP_TOKEN_DIR: join(root, 'tokens'),
  }
  const ready = (pid: number) => until(async () => {
    const h = await fetch('http://127.0.0.1:' + port + '/healthz', { signal: AbortSignal.timeout(500) }).then(r => r.json()).catch(() => null)
    return h?.pid === pid
  })
  return { root, state, env, ready }
}

// Run a real bun test. Its fixture is in a different session, so killing the
// runner cannot deliver a signal to the fixture by accident.
async function nested(mode: 'kill' | 'setup' | 'fail' | 'timeout') {
  const { root, env, ready } = await sandbox()
  const file = join(root, 'owner.test.ts'), pidFile = join(root, 'group')
  const stubborn = `
    Bun.spawn(['/bin/sh', '-c', "trap '' TERM; touch ready; exec sleep 60"])
    setInterval(() => {}, 1000)
  `
  writeFileSync(file, `
    import { afterAll, afterEach, beforeAll, describe, test } from 'bun:test'
    import { readFileSync, writeFileSync } from 'node:fs'
    import { fixtureProcesses } from ${JSON.stringify(join(import.meta.dir, 'test-fixtures/fixture-process.ts'))}
    describe('suite', () => {
      const setup = ${mode === 'setup'}
      const fixtures = fixtureProcesses(setup ? afterAll : afterEach)
      const start = async () => {
        const p = fixtures.spawn(${JSON.stringify(mode === 'kill' ? daemon : ['-e', stubborn])}, { env: ${JSON.stringify(env)} })
        writeFileSync('group', String(p.pid))
        if (setup || '${mode}' === 'fail') {
          while (!await Bun.file('ready').exists()) await Bun.sleep(10)
          throw Error('intentional failure')
        }
        await Bun.sleep(20000)
      }
      if (setup) {
        beforeAll(start)
        test('requires setup', () => {})
      } else test('owner', start, ${mode === 'timeout' ? 1000 : 25000})
    })
    test('same runner, next case', () => {
      const pid = Number(readFileSync('group', 'utf8'))
      try { process.kill(-pid, 0) } catch (e) { if (e.code === 'ESRCH') writeFileSync('reaped', 'yes') }
    })
  `)
  const owner = fixtures.spawn(['test', file], { cwd: root, env, stderr: 'pipe' })
  if (!await until(() => existsSync(pidFile) || owner.exitCode !== null, 4000)) throw Error('nested test did not start')
  if (!existsSync(pidFile)) throw Error(await new Response(owner.stderr).text())
  const pid = Number(readFileSync(pidFile, 'utf8'))
  expect(pid).toBeGreaterThan(1)
  groups.add(pid)
  return { owner, pid, ready, root }
}

test('a detached item daemon exits within three seconds of SIGKILL of bun test', async () => {
  const { owner, pid, ready } = await nested('kill')
  expect(await ready(pid)).toBe(true)
  expect(gone(pid)).toBe(false)
  owner.kill('SIGKILL')
  await owner.exited
  expect(owner.signalCode).toBe('SIGKILL')
  expect(await until(() => gone(pid), 3000)).toBe(true)
}, 18000)

for (const mode of ['setup', 'fail', 'timeout'] as const) test(mode + ': teardown reaps even a descendant ignoring TERM before the next case', async () => {
  const { owner, root, pid } = await nested(mode)
  expect(await owner.exited).toBe(1)
  const output = await new Response(owner.stderr).text()
  expect(output).toContain(mode === 'timeout' ? 'timed out' : 'intentional failure')
  expect(existsSync(join(root, 'ready'))).toBe(true)
  expect(existsSync(join(root, 'reaped'))).toBe(true)
  expect(gone(pid)).toBe(true)
}, 12000)

test.skipIf(!Bun.which('tmux'))('a private tmux server and its pane exit when bun test dies', async () => {
  const { root, env } = await sandbox()
  const file = join(root, 'owner.test.ts'), socket = join(root, 'tm'), ids = join(root, 'ids')
  writeFileSync(file, `
    import { test } from 'bun:test'
    import { fixtureTmux, idlePane } from ${JSON.stringify(join(import.meta.dir, 'test-fixtures/fixture-tmux.ts'))}
    const tm = fixtureTmux()
    test('owner', async () => {
      const r = tm(${JSON.stringify(socket)}, 'new-session', '-d', '-P', '-F', '#{pid} #{pane_pid}', ...idlePane('ready'))
      if (r.status) throw Error(r.stderr)
      await Bun.write('ids', r.stdout)
      await Bun.sleep(20000)
    }, 25000)
  `)
  const owner = fixtures.spawn(['test', file], { cwd: root, env, stderr: 'pipe' })
  try {
    expect(await until(() => existsSync(ids) || owner.exitCode !== null, 4000)).toBe(true)
    if (!existsSync(ids)) throw Error(await new Response(owner.stderr).text())
    const pids = readFileSync(ids, 'utf8').trim().split(' ').map(Number)
    expect(pids).toHaveLength(2)
    expect(pids.every(p => Number.isSafeInteger(p) && p > 1)).toBe(true)
    for (const pid of pids) process.kill(pid, 0)
    owner.kill('SIGKILL')
    await owner.exited
    expect(await until(() => pids.every(pid => {
      try { process.kill(pid, 0); return false } catch (e) { return (e as NodeJS.ErrnoException).code === 'ESRCH' }
    }), 3000)).toBe(true)
  } finally {
    Bun.spawnSync(['tmux', '-S', socket, 'kill-server'], { env, stderr: 'ignore' })
  }
}, 12000)

test('an idle item daemon survives SIGPIPE without logging it back and exits cleanly on TERM', async () => {
  const { env, ready, state } = await sandbox()
  const p = fixtures.spawn(daemon, { env, stderr: 'pipe' })
  expect(await ready(p.pid)).toBe(true)
  await p.stderr!.cancel()
  p.kill('SIGPIPE')
  await Bun.sleep(300)
  expect(await ready(p.pid)).toBe(true)
  p.kill('SIGTERM')
  expect(await until(() => p.exitCode !== null, 3000)).toBe(true)
  expect(await p.exited).toBe(0)
  const log = readFileSync(join(state, 'server.log'), 'utf8')
  expect(log).not.toContain('SIGPIPE received')
  expect(log).toContain('shutting down (reason: SIGTERM)')
}, 22000)

for (const [key, reason] of [['FIXTURE_MAX_AGE_MS', 'lifetime'], ['FIXTURE_MAX_RSS_BYTES', 'RSS']]) {
  test('an idle fixture reports its ' + reason + ' limit once and exits', async () => {
    const p = fixtures.spawn(['-e', 'setInterval(() => {}, 1000)'], { env: { [key]: '100' }, stderr: 'pipe' })
    expect(await until(() => gone(p.pid), 3000)).toBe(true)
    const lines = (await new Response(p.stderr).text()).trim().split('\n')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain(reason + ' limit 100')
  })
}
