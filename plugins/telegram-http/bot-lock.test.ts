import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireBotLock as telegram } from './bot-lock.ts'
import { acquireBotLock as discord } from '../discord-http/bot-lock.ts'
import { dlopen } from 'bun:ffi'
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
    try { expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ pid: process.pid, start }) }
    finally { release() }
    expect(existsSync(path)).toBe(false)
  }

  test('a legacy crash after exclusive create or during write cannot block startup', () => {
    for (const raw of ['', '{"pid":', '{"pid":0}', 'null']) reclaim(raw)
  })

  test('a dead PID or a bare PID cannot block startup', async () => {
    const dead = Bun.spawn(['/bin/sh', '-c', 'exit 0'])
    await dead.exited
    reclaim(JSON.stringify({ pid: dead.pid, start }))
    reclaim(String(process.pid))
  })

  test('only a matching, live legacy writer blocks the upgrade', () => {
    const { dir, path } = fixture()
    const raw = JSON.stringify({ pid: process.pid, start })
    writeFileSync(path, raw)
    expect(() => acquire(dir)).toThrow(`live pid=${process.pid}`)
    expect(readFileSync(path, 'utf8')).toBe(raw)
  })

  test('a fresh mtime cannot turn an unrelated live PID into the legacy owner', () => {
    reclaim(JSON.stringify({ pid: process.pid, start: 'Fri Jan  1 00:00:10 2021' }))
  })

  test('a live server with an empty legacy start time', async () => {
    const other = Bun.spawn([process.execPath, '--no-env-file', '-e', 'setTimeout(() => {}, 30000)', 'server.ts'])
    try {
      const raw = JSON.stringify({ pid: other.pid, start: '' })
      if (name === 'discord') return reclaim(raw)
      const { dir, path } = fixture()
      writeFileSync(path, raw)
      expect(() => acquire(dir)).toThrow(`live pid=${other.pid}`)
      expect(readFileSync(path, 'utf8')).toBe(raw)
    }
    finally { other.kill(); await other.exited }
  })

  test('EPERM on signal 0 cannot pin a legacy PID', () => {
    const kill = spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(Error('denied'), { code: 'EPERM' }) })
    try {
      reclaim(JSON.stringify({ pid: process.pid, start }))
      expect(kill).toHaveBeenCalledWith(process.pid, 0)
    } finally { kill.mockRestore() }
  })

  for (const [scenario, script] of [
    ['no ps row', 'exit 1'],
    ['ps exits 2', 'exit 2'],
    ['ps is missing', undefined],
    ['ps is killed', 'kill -TERM $$'],
    ['ps returns an empty field', 'exit 0'],
    ['different local start', 'echo "another zone"'],
  ] as const) {
    test(`legacy handoff when ${scenario}`, () => {
      const { dir, path } = fixture()
      writeFileSync(path, JSON.stringify({ pid: process.pid, start }))
      if (script) writeFileSync(join(dir, 'ps'), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
      const result = execFileSync(process.execPath, ['--no-env-file', '-e', `
        import { acquireBotLock } from './bot-lock.ts'
        try {
          acquireBotLock(process.env.HOME)()
          console.log('acquired')
        } catch (e) {
          if (!e.message.includes('live pid=${process.pid}')) throw e
          console.log('refused')
        }
      `], { cwd: join(import.meta.dir, `../${name}-http`), encoding: 'utf8',
        env: { HOME: dir, TMPDIR: dir, PATH: dir } })
      expect(result.trim()).toBe(name === 'telegram' && scenario !== 'different local start' ? 'refused' : 'acquired')
    })
  }

  test('a marked record with a matching PID and start is informational after release', () => {
    const { dir, path } = fixture()
    const first = acquire(dir)
    const record = readFileSync(path, 'utf8')
    first()
    const kill = spyOn(process, 'kill')
    try {
      reclaim(record)
      expect(kill).not.toHaveBeenCalled()
    } finally { kill.mockRestore() }
  })

  test('a moved or backdated record cannot transfer a held kernel lock', () => {
    const { dir, path } = fixture()
    const release = acquire(dir)
    try {
      writeFileSync(path, JSON.stringify({ pid: process.pid, start: 'previous boot' }))
      utimesSync(path, 1, 1)
      expect(() => acquire(dir)).toThrow('refusing to start')
      unlinkSync(path)
      expect(() => acquire(dir)).toThrow('refusing to start')
    } finally { release() }
    const next = acquire(dir)
    release()
    try { expect(() => acquire(dir)).toThrow('refusing to start') } finally { next() }
  })

  test('corrupt guards stay in place with an actionable offline diagnostic', () => {
    const { dir, path } = fixture()
    const guard = path + '.guard'
    const junk = 'x'.repeat(4096)
    writeFileSync(guard, junk)
    for (let i = 0; i < 2; i++) {
      expect(() => acquire(dir)).toThrow(/bot\.lock\.guard.*SQLITE_NOTADB.*offline/i)
      expect(readFileSync(guard, 'utf8')).toBe(junk)
      expect(existsSync(path)).toBe(false)
    }
    unlinkSync(guard) // offline
    acquire(dir)()
  })

  test('ENOSPC after creating the record temp leaves the original intact and no temp', async () => {
    const { dir, path } = fixture()
    writeFileSync(path, '2147483647')
    const src = readFileSync(join(import.meta.dir, `../${name}-http/bot-lock.ts`), 'utf8')
    const file = join(dir, 'full.ts')
    writeFileSync(file, src.replace(/writeFileSync\((\w+), record[^\n]*/, `writeFileSync($1, '')
      throw Object.assign(Error('disk full'), { code: 'ENOSPC' })`))
    const full = await import(file)
    expect(() => full.acquireBotLock(dir)).toThrow(/ENOSPC/)
    expect(readFileSync(path, 'utf8')).toBe('2147483647')
    expect(readdirSync(dir).filter(f => /^bot\.lock\.[a-f0-9-]{36}$/.test(f))).toEqual([])
    acquire(dir)()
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
      const recovered = acquire(dir)
      try {
        unlinkSync(path)
        const second = Bun.spawnSync([process.execPath, '--no-env-file', '-e', `
          import { acquireBotLock } from ${JSON.stringify(file)}
          try { acquireBotLock(${JSON.stringify(dir)}) }
          catch (e) { if (e.message.includes('refusing to start')) process.exit(42); throw e }
        `], { stderr: 'ignore' })
        expect(second.exitCode).toBe(42)
        expect(() => fallback(dir)).toThrow('refusing to start')
      } finally { recovered() }
      expect(existsSync(path)).toBe(false)
    })
  }

  test('contention on the dedicated flock file refuses startup before publication', () => {
    const { dir, path } = fixture()
    const lib = dlopen(process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6', {
      flock: { args: ['int', 'int'], returns: 'int' },
    })
    const fd = openSync(path + '.flock', 'a+')
    try {
      expect(lib.symbols.flock(fd, 2 | 4)).toBe(0)
      expect(() => acquire(dir)).toThrow('refusing to start')
      expect(existsSync(path)).toBe(false)
    } finally { closeSync(fd); lib.close() }
    acquire(dir)()
  })
})

test.skipIf(process.platform !== 'linux')('a non-leader thread ID is not a live legacy daemon', () => {
  const tid = readdirSync('/proc/self/task').map(Number).find(id => id !== process.pid)!
  expect(tid).toBeGreaterThan(0)
  process.kill(tid, 0)
  const { dir, path } = fixture()
  writeFileSync(path, JSON.stringify({ pid: tid, start }))
  telegram(dir)()
  expect(existsSync(path)).toBe(false)
})

test('a running agent-inbox keeps its STATE_DIR against another daemon even without bot.lock', async () => {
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
    unlinkSync(path)
    const second = Bun.spawnSync([process.execPath, '--no-env-file', join(import.meta.dir, 'server.ts')], {
      env: { ...env, TELEGRAM_HTTP_PORT: String(await freePort()) }, timeout: 10000, stdout: 'ignore', stderr: 'pipe',
    })
    expect(second.exitCode).toBe(1)
    expect(second.stderr.toString()).toContain('refusing to start')
    expect(existsSync(path)).toBe(false)
  } finally {
    owner.kill()
    await owner.exited
  }
  expect(existsSync(path)).toBe(false)
}, 30000)

test('mixed-version operator checklists gate startup and rollback on process and manager checks', () => {
  for (const file of ['SETUP.md', 'docs/bot-lock.md']) {
    const doc = readFileSync(join(import.meta.dir, file), 'utf8')
    expect(/launchctl bootout[^\n]*(?:&&|;|\|\||2>)|\bsleep +\d+/.test(doc)).toBe(false)
    for (const check of ['launchctl bootout', 'launchctl print', 'launchctl bootstrap', 'ps -p "$pid"',
      'systemctl --user stop', 'MainPID=0', 'ControlPID=0', 'list-jobs', 'NRestarts', '回滾', '9f855cfe']) {
      expect(doc.includes(check), `${file} should include ${check}`).toBe(true)
    }
  }
})
