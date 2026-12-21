import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, fstatSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireBotLock as telegram } from './bot-lock.ts'
import { acquireBotLock as discord } from '../discord-http/bot-lock.ts'
import { snapshotLease } from './lanes-snapshot.ts'
import { freePort, until } from './test-fixtures/tg-daemon.ts'

const dirs: string[] = []
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'bot-lock-'))
  dirs.push(dir)
  return { dir, path: join(dir, 'bot.lock') }
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const start = execFileSync('ps', ['-p', String(process.pid), '-o', 'lstart='], { encoding: 'utf8' }).trim()

for (const [name, acquire] of Object.entries({ telegram, discord })) describe(name, () => {
  function reclaim(raw: string, previousBoot = false) {
    const { dir, path } = fixture()
    writeFileSync(path, raw)
    if (previousBoot) utimesSync(path, 1, 1)
    const release = acquire(dir)
    try { expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ pid: process.pid, start }) }
    finally { release() }
    expect(existsSync(path)).toBe(false)
  }

  test.if(process.platform === 'linux')('reclaims a PID recycled as a live non-leader TID', () => {
    const tid = readdirSync('/proc/self/task').map(Number).find(n => n !== process.pid)!
    expect(tid).toBeGreaterThan(0)
    expect(() => process.kill(tid, 0)).not.toThrow()
    expect(Number(/^Tgid:\s+(\d+)/m.exec(readFileSync(`/proc/${tid}/status`, 'utf8'))?.[1])).toBe(process.pid)
    reclaim(JSON.stringify({ pid: tid, start: '日 12月 20 23:00:20 2026' }))
    reclaim(String(tid))
  })

  test('reclaims a dead holder in both formats', async () => {
    const dead = Bun.spawn(['/bin/sh', '-c', 'exit 0'])
    await dead.exited
    reclaim(JSON.stringify({ pid: dead.pid, start }))
    reclaim(String(dead.pid))
  })

  test('an existing PID must still have the recorded start time, even for a pre-flock bot', () => {
    const { dir, path } = fixture()
    const raw = JSON.stringify({ pid: process.pid, start })
    writeFileSync(path, raw)
    expect(() => acquire(dir)).toThrow(`locked by live pid=${process.pid}`)
    expect(readFileSync(path, 'utf8')).toBe(raw)
    reclaim(JSON.stringify({ pid: process.pid, start: 'previous boot' }), true)
  })

  test('a legacy bare PID belonging to an unrelated process is stale', async () => {
    const other = Bun.spawn(['sleep', '30'])
    try { reclaim(String(other.pid)) }
    finally { other.kill(); await other.exited }
  })

  test('an empty start cannot pin a previous boot to another server with the same PID', async () => {
    const other = Bun.spawn([process.execPath, '--no-env-file', '-e', 'setTimeout(() => {}, 30000)', 'server.ts'])
    try { reclaim(JSON.stringify({ pid: other.pid, start: '' }), true) }
    finally { other.kill(); await other.exited }
  })

  for (const [scenario, script] of [
    ['no ps row', 'exit 1'],
    ['ps exits 1 with stderr', 'echo diagnostic >&2\nexit 1'],
    ['ps exits 2 with stderr', 'echo diagnostic >&2\nexit 2'],
    ['ps is missing', undefined],
    ['ps is killed', 'kill -TERM $$'],
    ['ps returns an empty field', 'exit 0'],
    ['different time zones', 'zone'],
  ] as const) {
    test(`${scenario} cannot evict a pre-flock owner`, () => {
      const { dir, path } = fixture()
      const fd = openSync(path, 'wx') // 1.59.62 keeps this inode open, without flock
      const raw = JSON.stringify({ pid: process.pid, start })
      writeFileSync(path, raw)
      const zone = script === 'zone'
      if (script && !zone) writeFileSync(join(dir, 'ps'), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
      try {
        const result = execFileSync(process.execPath, ['--no-env-file', '-e', `
          import { acquireBotLock } from './bot-lock.ts'
          try {
            const release = acquireBotLock(process.env.HOME)
            release()
            console.log('acquired')
          } catch (e) { console.log(e.message) }
        `], { cwd: join(import.meta.dir, `../${name}-http`), encoding: 'utf8',
          env: { HOME: dir, TMPDIR: dir, PATH: zone ? process.env.PATH : dir, TZ: 'UTC+11' } })
        expect(result).toContain('refusing to start')
        expect(fstatSync(fd).nlink).toBe(1)
        expect(readFileSync(path, 'utf8')).toBe(raw)
      } finally { closeSync(fd) }
    })
  }

  test('an empty 1.59.62 record can still be between exclusive create and write', () => {
    const { dir, path } = fixture()
    const fd = openSync(path, 'wx')
    try {
      expect(() => acquire(dir)).toThrow('refusing to start')
      expect(fstatSync(fd).nlink).toBe(1)
    } finally { closeSync(fd) }
  })

  for (const fault of ['dlopen', 'flock', 'throw']) {
    test(`${fault} failure permits one owner, excludes mixed starters and recovers on exit`, async () => {
      const { dir, path } = fixture()
      const fake = fault === 'dlopen' ? 'throw Error("no library")'
        : `return { symbols: { __error: () => null, __errno_location: () => null, flock: () => { ${fault === 'throw' ? 'throw Error("no flock")' : 'return -1'} } } }`
      const src = readFileSync(join(import.meta.dir, `../${name}-http/bot-lock.ts`), 'utf8')
      const file = join(dir, 'unavailable.ts')
      const stub = `export let loads = 0
        const dlopen = () => { loads++; ${fake} }`
      writeFileSync(file, src.replace(/import { dlopen(?:, read)? } from 'bun:ffi'/, stub))
      const mod = await import(file)
      const fallback = mod.acquireBotLock
      expect(mod.loads).toBe(0)
      const release = fallback(dir)
      expect(mod.loads).toBe(1)
      try {
        expect(() => fallback(dir)).toThrow('refusing to start')
        expect(() => acquire(dir)).toThrow('refusing to start')
        expect(JSON.parse(readFileSync(path, 'utf8')).pid).toBe(process.pid)
      } finally { release() }
      writeFileSync(path, JSON.stringify({ pid: process.pid, start }))
      expect(() => fallback(dir)).toThrow('refusing to start')
      expect(JSON.parse(readFileSync(path, 'utf8')).pid).toBe(process.pid)
      unlinkSync(path)
      const crashed = Bun.spawnSync([process.execPath, '--no-env-file', '-e', `
        import { acquireBotLock } from ${JSON.stringify(file)}
        acquireBotLock(${JSON.stringify(dir)})
        process.exit(42)
      `], { stderr: 'ignore' })
      expect(crashed.exitCode).toBe(42)
      let competed = false
      const recovered = acquire(dir, () => {
        // Both processes see a dead PID. The child has no usable flock.
        const second = Bun.spawnSync([process.execPath, '--no-env-file', '-e', `
          import { acquireBotLock } from ${JSON.stringify(file)}
          try { acquireBotLock(${JSON.stringify(dir)}) }
          catch (e) { if (e.message.includes('refusing to start')) process.exit(42); throw e }
        `], { stderr: 'ignore' })
        expect(second.exitCode).toBe(42)
        competed = true
      })
      try {
        expect(competed).toBe(true)
        expect(() => fallback(dir)).toThrow('refusing to start')
      } finally { recovered() }
      expect(existsSync(path)).toBe(false)
    })
  }

  test('real directory contention is distinct from unsupported flock even before publication', () => {
    const { dir, path } = fixture()
    using lease = snapshotLease(path, true)
    expect(() => acquire(dir)).toThrow('refusing to start')
    expect(existsSync(path)).toBe(false)
  })

  test('competing reclaimers cannot both take the same stale lock', () => {
    const { dir, path } = fixture()
    writeFileSync(path, '2147483647')
    // Stop the first starter between identifying and unlinking the stale record.
    let raced = false
    const release = acquire(dir, () => {
      raced = true
      expect(() => acquire(dir)).toThrow('refusing to start')
      expect(readFileSync(path, 'utf8')).toBe('2147483647')
    })
    try { expect(raced).toBe(true) } finally { release() }
  })
})

test('a running agent-inbox keeps its STATE_DIR against another daemon and both legacy readers', async () => {
  const { dir, path } = fixture()
  const port = await freePort()
  const env = {
    PATH: process.env.PATH, HOME: dir, TMPDIR: dir, CRAB_LABS_PLUGINS_ENV: '/dev/null', GIT_ALLOW_PROTOCOL: 'file',
    TELEGRAM_STATE_DIR: dir, TELEGRAM_HTTP_PORT: String(port), AGENT_WORKSPACE_DIR: dir, AGENT_INBOX_SELF: 'lab',
    CHANNEL_INBOX_ONLY: '1', HUB_SYNC: '0', USAGE_WALL_READ: '0',
  }
  const owner = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, '../agent-inbox/server.ts')],
    { env, stdout: 'ignore', stderr: 'ignore' })
  try {
    expect(await until(() => fetch(`http://127.0.0.1:${port}/healthz`).then(r => r.ok).catch(() => false), 10000)).toBe(true)
    const raw = readFileSync(path, 'utf8')
    expect(JSON.parse(raw).pid).toBe(owner.pid)
    const second = Bun.spawnSync([process.execPath, '--no-env-file', join(import.meta.dir, 'server.ts')], {
      env: { ...env, TELEGRAM_HTTP_PORT: String(await freePort()) }, timeout: 10000, stdout: 'ignore', stderr: 'pipe',
    })
    expect(second.exitCode).toBe(1)
    expect(second.stderr.toString()).toContain(`locked by live pid=${owner.pid}`)
    expect(readFileSync(path, 'utf8')).toBe(raw)
    // An older daemon has no directory lease. Its bare PID must still be protected.
    const legacy = fixture()
    writeFileSync(legacy.path, String(owner.pid))
    for (const acquire of [telegram, discord]) expect(() => acquire(legacy.dir)).toThrow(`locked by live pid=${owner.pid}`)
  } finally {
    owner.kill()
    await owner.exited
  }
  expect(existsSync(path)).toBe(false)
}, 30000)
