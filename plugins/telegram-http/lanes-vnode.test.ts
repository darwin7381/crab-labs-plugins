import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Journal } from './lanes-state.ts'
import { catchUpState, exportState, importState, openState, recoverPublication, retireIndexes, stageImport } from './lanes-store.ts'

const roots: string[] = []
const quiet = () => {}
const line = '{"ts":"2025-01-01T00:00:00.000Z","rec":"event","id":"first","state":"closed"}\n'
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'vnode-')), dir = join(root, 'lanes')
  roots.push(root)
  mkdirSync(dir)
  return { root, dir, file: join(dir, 'state.db'), src: join(dir, 'state.jsonl') }
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function identity(path: string) {
  const { dev, ino } = statSync(path, { bigint: true })
  return dev + ':' + ino
}
function files(file: string) {
  return [join(file, '..'), file, file + '-wal', file + '-shm'].map(identity)
}

test('catch-up cannot publish over an idle pending reader even when TRUNCATE succeeds', () => {
  const { src, file } = fixture()
  writeFileSync(src, line)
  stageImport(src, file, quiet)
  const pending = file + '.pending', reader = openState(pending, true)
  try {
    const before = files(pending)
    expect(() => catchUpState(src, file, quiet)).toThrow(/in use/)
    expect(files(pending)).toEqual(before)
    expect(existsSync(src)).toBe(true)
    expect(existsSync(file)).toBe(false)
  } finally { reader.close(true) }
  expect(catchUpState(src, file, quiet).count).toBe(1)
})

test('recovery cannot unlink an uncommitted worker database still open in another process', () => {
  const { file, src } = fixture(), tmp = file + '.import-' + randomUUID()
  const worker = openState(tmp)
  try {
    const before = files(tmp)
    const recovery = Bun.spawnSync([process.execPath, '--no-env-file', '-e', `
      import {recoverPublication} from './lanes-store.ts'
      try { recoverPublication(process.argv[1], process.argv[2]) }
      catch (e) { if (String(e).includes('in use')) process.exit(0); throw e }
      process.exit(1)
    `, src, file], { cwd: import.meta.dir })
    expect(recovery.exitCode, recovery.stderr.toString()).toBe(0)
    expect(files(tmp)).toEqual(before)
  } finally { worker.close(true) }
  recoverPublication(src, file)
  expect(existsSync(tmp)).toBe(false)
})

test('a legacy index name cannot retire the directory of a live store', () => {
  const { root } = fixture(), dir = join(root, 'journal-index.sqlite')
  const file = join(dir, 'state.db'), db = openState(file)
  try {
    const before = files(file)
    expect(() => retireIndexes(root)).toThrow()
    expect(files(file)).toEqual(before)
  } finally { db.close() }
})

test('the marker writer must not truncate a linked file', () => {
  const { file, dir } = fixture(), other = join(dir, 'other')
  writeFileSync(other, 'untouched')
  linkSync(other, file + '.migrated.tmp')
  // Model an interrupted marker write on an existing installation.
  const initial = openState(join(dir, 'other.db'))
  initial.close(true)
  renameSync(join(dir, 'other.db'), file)
  expect(() => openState(file).close()).toThrow()
  expect(readFileSync(other, 'utf8')).toBe('untouched')
})

test('a migration source cannot designate a live SQLite name', () => {
  for (const suffix of ['', '-wal', '-shm']) {
    const { file } = fixture(), other = fixture()
    writeFileSync(file + suffix, line)
    expect(() => importState(file + suffix, other.file, quiet)).toThrow()
    expect(readFileSync(file + suffix, 'utf8')).toBe(line)
  }
})

test('publication recovery, cleanup, identity check, index retirement, export and projection rebuild preserve all live names', async () => {
  const { dir, src, file } = fixture()
  writeFileSync(src, line)
  stageImport(src, file, quiet)
  catchUpState(src, file, quiet)
  const reader = openState(file, true), j = new Journal(file)
  try {
    const before = files(file)
    // Simulate an interrupted final unlink, with a reader already on the official name.
    linkSync(file, file + '.pending')
    linkSync(file, file + '.publishing')
    linkSync(file, file + '.import-' + randomUUID())
    for (const suffix of ['', '-wal', '-shm']) writeFileSync(join(dir, 'journal-index.sqlite' + suffix), '')
    recoverPublication(src, file)
    expect(files(file)).toEqual(before)
    expect(existsSync(file + '.pending')).toBe(false)
    const db = openState(file)
    try { db.exec('UPDATE meta SET projection_version=0') } finally { db.close() }
    j.load()
    await j.projectionsReady
    expect(files(file)).toEqual(before)
    expect(existsSync(join(dir, 'journal-index.sqlite.imported'))).toBe(true)
    expect(exportState(file, src)).toBe(1)
    expect(() => stageImport(src, file, quiet)).toThrow()
    expect(() => exportState(file, file)).toThrow()
    expect(reader.query('SELECT COUNT(*) n FROM archived').get()).toEqual({ n: 1 })
    expect(files(file)).toEqual(before)
  } finally { j.close(); reader.close() }
})

async function router(mentions?: () => Promise<null>) {
  const { root, dir, file } = fixture()
  const L = await import('./lanes.ts?vnode-' + randomUUID()) as typeof import('./lanes.ts')
  const alerts: string[] = [], offers: unknown[] = []
  const previous = process.env.LANES_DIR
  process.env.LANES_DIR = join(root, 'workspace')
  try {
    L.lanesInit({ role: 'tg', agent: 'test', workspaceDir: root, stateDir: root, transcriptDir: root, log: quiet,
      stateAlert: (m: string) => alerts.push(m), streamOpen: () => true, mainStatus: () => ({ state: 'idle' }),
      notifySession: async () => { offers.push(1); return true }, mentions } as any)
  } finally {
    if (previous === undefined) delete process.env.LANES_DIR
    else process.env.LANES_DIR = previous
  }
  expect(L.lanesStartup).toBeUndefined()
  return { L, root, dir, file, alerts, offers, journal: L.__journal() }
}

// Linux continues to read the old descriptors. Inject Apple's extended error
// at the actual SQLite step, and only when the name no longer maps to the open inode.
for (const method of ['get', 'iterate'] as const) test('moved inode disables the router once on ' + method, async () => {
  const { L, dir, file, alerts, journal } = await router()
  const reader = openState(file, true), original = Database.prototype.prepare, inode = identity(file)
  const displaced = dir + '.old'
  try {
    Database.prototype.prepare = function (sql: string, ...args: any[]) {
      const stmt = original.call(this, sql, ...args)
      if (this.filename === file) {
        const step = stmt[method]
        stmt[method] = function (...values: any[]) {
          if (identity(file) !== inode) throw Object.assign(Error('disk I/O error'),
            method === 'get' ? { errno: 6922 } : { code: 'SQLITE_IOERR_VNODE' })
          return step.apply(stmt, values)
        }
      }
      return stmt
    } as typeof original
    const statement = reader.prepare('SELECT COUNT(*) n FROM rows')
    expect(statement.get()).toEqual({ n: 0 })
    renameSync(dir, displaced)
    mkdirSync(dir)
    writeFileSync(file, 'replacement')
    try {
      const read = () => method === 'get' ? statement.get() : journal.rows('event')
      expect(read).toThrow()
      expect(read).toThrow()
      expect(() => journal.write('event', 'late', 'closed')).toThrow()
      await Promise.resolve()
      expect(L.LANES_ON).toBe(false)
      expect(L.lanesStartup).toBe('failed')
      expect(alerts).toHaveLength(1)
      expect(alerts[0]).toContain('SQLITE_IOERR_VNODE')
      expect(readFileSync(file, 'utf8')).toBe('replacement')
    } finally { statement.finalize() }
  } finally {
    Database.prototype.prepare = original
    reader.close()
    if (L.stopLanes) await L.stopLanes()
    else journal.close()
  }
})

test('shutdown waits for an in-flight digest, cancels queued pumps and closes every handle before tmp cleanup', async () => {
  const gate = Promise.withResolvers<null>()
  let reads = 0
  const { L, root, offers, journal } = await router(() => { reads++; return gate.promise })
  try {
    L.__setMainConnected('mcp-test')
    await L.__mainEvent({ event: 'Stop', pid: process.pid })
    const meta = { chat_id: '1', message_id: '1', user: 'joey' }
    await L.routeEvent({ id: 'tg-1-1', source: 'telegram', from: 'joey', text: 'test', meta,
      notif: { method: 'notifications/claude/channel', params: { content: 'test', meta } } } as any)
    await Bun.sleep(0)
    expect(reads).toBe(1)
    void L.__main().pump('own')
    let stopped = false
    const done = (L.stopLanes?.() ?? Promise.resolve(journal.close())).then(() => { stopped = true })
    await Promise.resolve()
    expect(stopped).toBe(false)
    gate.resolve(null)
    await done
    expect(journal['store']).toBeUndefined()
    await L.__main().pump()
    await L.__main().tick()
    expect(reads).toBe(1)
    expect(offers).toBeEmpty()
    if (process.platform === 'linux') {
      const open = readdirSync('/proc/self/fd').some(n => {
        try { return readlinkSync('/proc/self/fd/' + n).startsWith(root + '/') } catch { return false }
      })
      expect(open).toBe(false)
    }
  } finally {
    gate.resolve(null)
    if (L.stopLanes) await L.stopLanes()
    else { await Bun.sleep(10); journal.close() }
  }
})

test('cleanup refuses an unexpected nested database in a disposable archive', () => {
  const { file, src } = fixture()
  const nested = join(file + '.import-' + randomUUID() + '.archive', 'state.db')
  const db = openState(nested)
  try {
    const before = files(nested)
    expect(() => recoverPublication(src, file)).toThrow(/archive entry/)
    expect(files(nested)).toEqual(before)
  } finally { db.close(true) }
})
