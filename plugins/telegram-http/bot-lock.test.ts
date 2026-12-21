import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireBotLock as telegram } from './bot-lock.ts'
import { acquireBotLock as discord } from '../discord-http/bot-lock.ts'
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
  function reclaim(raw: string) {
    const { dir, path } = fixture()
    writeFileSync(path, raw)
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
    reclaim(JSON.stringify({ pid: process.pid, start: 'previous boot' }))
  })

  test('a legacy bare PID belonging to an unrelated process is stale', async () => {
    const other = Bun.spawn(['sleep', '30'])
    try { reclaim(String(other.pid)) }
    finally { other.kill(); await other.exited }
  })

  for (const [scenario, script, warning] of [
    ['no ps row', 'exit 1', 'reclaiming stale lock'],
    ['ps exits 1 with stderr', 'echo "ps: no such process" >&2\nexit 1', 'reclaiming stale lock'],
    ['ps exits 2 with stderr', 'echo "ps: invalid pid: $2" >&2\nexit 2', 'reclaiming stale lock'],
    ['ps is missing', undefined, 'cannot verify'],
    ['ps is killed', 'kill -TERM $$', 'cannot verify'],
  ] as const) {
    test(`${scenario} allows reclamation only with the directory lock`, () => {
      const { dir, path } = fixture()
      // A real process leader passes Linux's /proc checks and reaches the same ps lookup as macOS.
      writeFileSync(path, JSON.stringify({ pid: process.pid, start }))
      if (script) writeFileSync(join(dir, 'ps'), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
      const result = execFileSync(process.execPath, ['--no-env-file', '-e', `
        import assert from 'node:assert/strict'
        import { readFileSync } from 'node:fs'
        import { acquireBotLock } from './bot-lock.ts'
        const dir = process.env.HOME
        const release = acquireBotLock(dir, message => console.log(message))
        try {
          const read = () => JSON.parse(readFileSync(dir + '/bot.lock', 'utf8'))
          const owner = { pid: process.pid, start: '' }
          assert.deepEqual(read(), owner)
          assert.throws(() => acquireBotLock(dir), /refusing to start/)
          assert.deepEqual(read(), owner)
        } finally { release() }
      `], { cwd: join(import.meta.dir, `../${name}-http`), env: { HOME: dir, TMPDIR: dir, PATH: dir }, encoding: 'utf8' })
      expect(result).toContain(warning)
      expect(existsSync(path)).toBe(false)
    })
  }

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
