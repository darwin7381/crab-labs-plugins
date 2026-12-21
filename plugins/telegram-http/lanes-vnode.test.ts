import { expectNoLaneFiles } from './test-fixtures/lanes-shutdown.ts'
import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rotateJournal } from './journal-files.ts'
import { unarchive } from './tools/lanes-unarchive.ts'
import { closeLaneHistory, LaneHistory, laneHistory } from './lanes-history.ts'
import { MessageTool } from './message-tool.ts'
import { connectionFailed } from './lanes-sqlite.ts'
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

test('a failed strict close keeps an unfinished snapshot protected until the statement is finalized', () => {
  const { file, src } = fixture(), tmp = file + '.import-' + randomUUID()
  // Bun 1.4+ finalizes even explicit prepare() statements on close(true).
  // Fail the native close captured by openState, below its lease release.
  const close = Database.prototype.close
  let blocked: Database | undefined
  Database.prototype.close = function (strict) {
    if (strict && this === blocked) throw Error('simulated strict close failure')
    return close.call(this, strict)
  }
  try {
    const db = openState(tmp), statement = db.prepare('SELECT 1 n')
    blocked = db
    try {
      const before = files(tmp)
      expect(() => db.close(true)).toThrow('simulated strict close failure')
      expect(() => recoverPublication(src, file)).toThrow(/in use/)
      expect(files(tmp)).toEqual(before)
      expect(statement.get()).toEqual({ n: 1 })
    } finally { blocked = undefined; statement.finalize(); db.close(true) }
  } finally { Database.prototype.close = close }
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

for (const inject of [false,true]) test('publication recovery, cleanup, identity check, index retirement, export and projection rebuild preserve all live names, inject VNODE='+inject, async () => {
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
    expect(statSync(file).nlink).toBe(4)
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
    expect(() => exportState(file,src)).toThrow(/writer in use/)
    j.close()
    expect(exportState(file, src)).toBe(1)
    expect(() => stageImport(src, file, quiet)).toThrow()
    expect(() => exportState(file, file)).toThrow()
    expect(statSync(file).nlink).toBe(1)
    // Air returned 6922 on the existing reader after the extra links were
    // removed. The four names can be intact even when the handle is stale.
    const sql = 'SELECT COUNT(*) n FROM archived'
    // Inject below the statement wrapper. query() need not call public prepare().
    let injected = false, stale = false
    try {
      const stmt = reader.query(sql)
      if (inject) stmt.native.get = () => {
        injected = true
        throw Object.assign(Error('disk I/O error'), { errno: 6922 })
      }
      expect(stmt.get()).toEqual({ n: 1 })
      expect(connectionFailed(reader)).toBe(false)
    } catch (error) {
      expect(error).toMatchObject({code:'SQLITE_IOERR_VNODE',errno:6922})
      expect(connectionFailed(reader)).toBe(true)
      stale = true
    }
    expect(injected).toBe(inject)
    if (inject) expect(stale).toBe(true)
    expect(files(file)).toEqual(before)
    // Independently reopen the verified name. Never accept an unreadable DB,
    // a changed inode, or a different catalog in place of this one.
    using fresh = openState(file,true)
    expect(fresh.query(sql).get()).toEqual({n:1})
    expect(fresh.query('SELECT id FROM archived').get()).toEqual({id:'first'})
    expect(files(file)).toEqual(before)
  } finally { j.close(); reader.close() }
})

async function router(mentions?: () => Promise<null>) {
  const { root, dir, file } = fixture()
  const enabled = process.env.GENESIS_LANES
  process.env.GENESIS_LANES = '1'
  const L = await import('./lanes.ts?vnode-' + randomUUID()) as typeof import('./lanes.ts')
  if (enabled === undefined) delete process.env.GENESIS_LANES
  else process.env.GENESIS_LANES = enabled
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
  expect(L.LANES_ON).toBe(true)
  return { L, root, dir, file, alerts, offers, journal: L.__journal() }
}

async function queueDelivery(L: typeof import('./lanes.ts')) {
  L.__setMainConnected('mcp-test')
  await L.__mainEvent({ event: 'Stop', pid: process.pid })
  const meta = { chat_id: '1', message_id: '1', user: 'joey' }
  await L.routeEvent({ id: 'tg-1-1', source: 'telegram', from: 'joey', text: 'test', meta,
    notif: { method: 'notifications/claude/channel', params: { content: 'test', meta } } } as any)
  await Bun.sleep(0)
}

// Linux continues to read the old descriptors. Inject Apple's extended error
// at the actual SQLite step, and only when the name no longer maps to the open inode.
for (const route of ['get', 'iterate', 'pump'] as const) test('moved inode disables the router once on ' + route, async () => {
  const method = route === 'get' ? 'get' : 'iterate'
  const gate = Promise.withResolvers<null>()
  const { L, dir, file, alerts, journal, offers } = await router(() => gate.promise)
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
    if (route === 'pump') await queueDelivery(L)
    renameSync(dir, displaced)
    mkdirSync(dir)
    writeFileSync(file, 'replacement')
    try {
      if (route === 'pump') {
        gate.resolve(null)
        await Bun.sleep(0)
        expect(offers).toBeEmpty()
      } else {
        const read = () => method === 'get' ? statement.get() : journal.rows('event')
        expect(read).toThrow(/SQLITE_IOERR_VNODE/)
        expect(read).toThrow(/SQLITE_IOERR_VNODE/)
      }
      expect(() => journal.write('event', 'late', 'closed')).toThrow(/SQLITE_IOERR_VNODE/)
      await Promise.resolve()
      expect(L.LANES_ON).toBe(false)
      expect(L.lanesStartup).toBe('failed')
      expect(alerts).toHaveLength(1)
      expect(alerts[0]).toContain('SQLITE_IOERR_VNODE')
      expect(readFileSync(file, 'utf8')).toBe('replacement')
    } finally { statement.finalize() }
  } finally {
    gate.resolve(null)
    Database.prototype.prepare = original
    reader.close()
    await L.stopLanes()
  }
})

test('a standalone history reader stops mid-scan and opens a fresh connection on the next lookup', () => {
  const { file, dir } = fixture()
  new LaneHistory(dir, file).close()
  const inode = identity(file), reader = laneHistory(dir, file, true)
  const log = console.error, alerts: string[] = []
  try {
    console.error = message => { alerts.push(String(message)) }
    const stmt = reader['db'].query('SELECT 1 n UNION ALL SELECT 2 n')
    const rows = stmt.iterate()
    expect(rows.next().value).toEqual({ n: 1 })
    // Bun 1.5 uses iterateNext after the first row. Older Bun calls iterate again.
    const native = stmt.native
    const method = 'iterateNext' in native ? 'iterateNext' : 'iterate'
    const step = native[method].bind(native)
    native[method] = (...args: any[]) => {
      if (identity(file) !== inode) throw Object.assign(Error('disk I/O error'), { errno: 6922 })
      return step(...args)
    }
    renameSync(dir, dir + '.old')
    mkdirSync(dir)
    writeFileSync(file, 'replacement')
    expect(() => rows.next()).toThrow(/SQLITE_IOERR_VNODE/)
    expect(reader.invalid).toBe(true)
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toContain('SQLITE_IOERR_VNODE')
    renameSync(dir, dir + '.other')
    renameSync(dir + '.old', dir)
    const next = laneHistory(dir, file, true)
    expect(next).not.toBe(reader)
    expect(next.hasLedger()).toBe(true)
  } finally {
    console.error = log
    closeLaneHistory(file)
  }
})

test('a cached query observes real SQLite step failures on every execution method', () => {
  const { file } = fixture()
  openState(file).close(true)
  const sql = 'UPDATE meta SET invalid=invalid+1 RETURNING invalid'
  for (const method of ['get', 'all', 'run', 'values', 'raw', 'iterate', Symbol.iterator] as const) {
    using reader = openState(file, true)
    const stmt = reader.query(sql), step = stmt[method]
    // Cache hits must not wrap a statement again.
    expect(reader.query(sql)[method]).toBe(step)
    expect(connectionFailed(reader)).toBe(false)
    expect(() => {
      if (method === 'iterate' || method === Symbol.iterator) stmt[method]().next()
      else stmt[method]()
    }).toThrow(expect.objectContaining({ code: 'SQLITE_READONLY', errno: 8 }))
    expect(connectionFailed(reader)).toBe(true)
  }
})

test('BEGIN IMMEDIATE reports a real writer conflict before the transaction callback runs', () => {
  const { file } = fixture()
  using db = openState(file)
  using other = new Database(file, { readwrite: true, create: false })
  db.exec('PRAGMA busy_timeout=1')
  other.exec('BEGIN IMMEDIATE')
  let called = false
  const tx = db.transaction(() => { called = true })
  expect(() => tx.immediate()).toThrow(/external writer/)
  expect(called).toBe(false)
  expect(connectionFailed(db)).toBe(true)
  expect(db.inTransaction).toBe(false)
})

test('a SQLite error from another database in the callback rolls back without failing state', () => {
  const { file } = fixture()
  using db = openState(file)
  using other = new Database(':memory:')
  other.exec('CREATE TABLE t(n); PRAGMA query_only=ON')
  const tx = db.transaction(() => {
    db.query('UPDATE meta SET invalid=invalid+1').run()
    other.exec('INSERT INTO t VALUES(1)')
  })
  expect(tx).toThrow(expect.objectContaining({ code: 'SQLITE_READONLY' }))
  expect(connectionFailed(db)).toBe(false)
  expect(db.query('SELECT invalid FROM meta').get()).toEqual({ invalid: 0 })
})

test('shutdown waits for an in-flight digest, cancels queued pumps and closes every handle before tmp cleanup', async () => {
  const gate = Promise.withResolvers<null>()
  let reads = 0
  const { L, root, offers, journal } = await router(() => { reads++; return gate.promise })
  try {
    await queueDelivery(L)
    expect(reads).toBe(1)
    void L.__main().pump('own')
    let stopped = false
    const done = L.stopLanes().then(() => { stopped = true })
    await Promise.resolve()
    expect(stopped).toBe(false)
    gate.resolve(null)
    await done
    expect(journal['store']).toBeUndefined()
    await L.__main().pump()
    await L.__main().tick()
    expect(reads).toBe(1)
    expect(offers).toBeEmpty()
    expectNoLaneFiles(root)
  } finally {
    gate.resolve(null)
    await L.stopLanes()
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

test('legacy rollback refuses to rename a pending directory containing state.db', async () => {
  const { root } = fixture()
  const file = join(root, '.lanes-unarchive.pending', 'state.db')
  const db = openState(file)
  try {
    const before = files(file)
    await expect(unarchive(root, root, true)).rejects.toThrow()
    expect(files(file)).toEqual(before)
  } finally { db.close(true) }
})

test('JSONL rotation never moves a state directory mistaken for a segment', () => {
  const { root } = fixture()
  const segment = join(root, 'ledger.jsonl'), file = join(segment, 'state.db')
  const db = openState(file)
  try {
    const before = files(file)
    expect(() => rotateJournal(segment, 5, 1)).toThrow()
    expect(files(file)).toEqual(before)
  } finally { db.close(true) }
})

test('review4 2 a LaneHistory commit during resume receive cannot pin the writer snapshot', async () => {
  const { L, root, file, alerts, journal:j } = await router()
  const dir = join(root,'workspace'), calls:string[] = []
  try {
    j.write('msg','m','done',{resume_claim:{session:'s',prompt:'p'},onsen_items:[{kind:'resume',onsen_item_id:'i'}]})
    L.useItemReceiver({mode:{active:true},claims:{blocked:()=>false,completed:()=>false},
      receive:async()=>{
        await Bun.sleep(0)
        writeFileSync(join(dir,'ledger.jsonl'),JSON.stringify({kind:'action',lane:'main',text:'note'})+'\n')
        laneHistory(dir,file).sync('ledger')
        return {given:new Set(['i'])}
      },
      bind:()=>calls.push('i')} as any)
    await L.__main().tick()
    await L.__main().tick()
    expect(calls).toEqual(['i'])
    expect(alerts).toEqual([])
    expect(L.LANES_ON).toBe(true)
    expect(j.failed).toBe(false)
    expect(j.get('msg','m')?.resume_claim).toBeUndefined()
    expect(j['store']!.db.query('SELECT count(*) n FROM ledger').get()).toEqual({n:1})
    expect(j.write('event','next','open')?.version).toBe(1)
  } finally { L.useItemReceiver(undefined); await L.stopLanes() }
})

for (const snapshot of [false,true]) test('review5 1 latch a real foreign WAL writer, snapshot='+snapshot, async () => {
  const { L, file, alerts, journal:j } = await router()
  const db = j['store']!.db, other = new Database(file,{readwrite:true,create:false})
  try {
    db.exec('PRAGMA busy_timeout=1')
    if (snapshot) {
      db.exec('BEGIN')
      db.query('SELECT n FROM meta').get()
      other.exec('UPDATE meta SET invalid=invalid+1')
    } else other.exec('BEGIN IMMEDIATE')
    try {
      j.write('event','next','open')
      throw Error('expected writer conflict')
    } catch (e:any) {
      expect(e.errno & 255).toBe(5)
      if (snapshot) expect(e.errno).toBe(517)
    }
    if (snapshot) db.exec('ROLLBACK')
    else other.exec('ROLLBACK')
    await Promise.resolve()
    expect(j.failed).toBe(true)
    expect(()=>j.write('event','next','open')).toThrow()
    expect(L.lanesHealth()).toMatchObject({lanes_on:false,lanes_state:'failed'})
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toMatch(/external writer/)
  } finally { other.close(); await L.stopLanes() }
})

test('review5 1 never replay even the first BUSY_SNAPSHOT', async () => {
  const { L, alerts, journal:j } = await router()
  const store = j['store']!, write = store.write.bind(store)
  let calls=0, observed=0
  try {
    j.observe(()=>observed++)
    store.write = (...args)=>{
      if (!calls++) throw Object.assign(Error('busy'),{code:'SQLITE_BUSY_SNAPSHOT'})
      return write(...args)
    }
    expect(()=>j.write('event','e','open')).toThrow()
    expect([calls,observed]).toEqual([1,0])
    expect(j.failed).toBe(true)
    await Promise.resolve()
    expect(alerts).toHaveLength(1)
  } finally { await L.stopLanes() }
})

test('review4 7 corrupt fields on a closed row stop the owner exactly once', async () => {
  const { L, alerts, journal:j } = await router()
  try {
    j.write('event','e','closed')
    j['store']!.db.exec("UPDATE rows SET fields='X' WHERE id='e'")
    expect(()=>j.write('event','e','open')).toThrow()
    expect(j.failed).toBe(true)
    expect(()=>j.write('event','next','open')).toThrow()
    await Promise.resolve()
    expect(alerts).toHaveLength(1)
    expect(L.LANES_ON).toBe(false)
  } finally { await L.stopLanes() }
})

test('review4 2 SQL constraint text cannot impersonate a corrupt database', async () => {
  const {L,alerts,journal:j} = await router()
  const db = j['store']!.db
  try {
    db.exec("CREATE TRIGGER reject BEFORE INSERT ON rows BEGIN SELECT RAISE(ABORT,'database disk image is malformed'); END")
    expect(()=>j.write('event','next','open')).toThrow('malformed')
    await Promise.resolve()
    expect(j.failed).toBe(false)
    expect(alerts).toEqual([])
    db.exec('DROP TRIGGER reject')
    expect(j.write('event','next','open')?.version).toBe(1)
  } finally { await L.stopLanes() }
})

test('review5 10 a MessageTool reader through a directory alias latches the actual owner', async () => {
  const {L,root,alerts,journal:j} = await router()
  try {
    const alias = join(root,'alias')
    symlinkSync(root,alias,'dir')
    j.write('run','r','exited',{ev:{source:'mesh',from:'a',id:'mail-17',text:'body'}})
    j['store']!.db.exec("UPDATE transitions SET fields='X' WHERE id='r'")
    const tool = new MessageTool('me',root,root,alias)
    await tool.call({id:17})
    expect(j.failed).toBe(true)
    expect(()=>j.write('event','next','open')).toThrow()
    await Promise.resolve()
    expect(L.LANES_ON).toBe(false)
    expect(alerts).toHaveLength(1)
  } finally { await L.stopLanes() }
})

test('review5 1 a locked peer_claims observer cannot leave the previous Call usable', async () => {
  const {L,root,file,alerts,journal:j} = await router()
  using other = new Database(file,{readwrite:true,create:false})
  try {
    L.__setMainConnected('session')
    const m = L.__main(), pid = process.pid
    await m.mainEvent({event:'Stop',pid})
    await m.mainEvent({event:'UserPromptSubmit',pid,prompt_id:'p'})
    const g = m.currentGen()!
    j.write('event','e','open',{from:'peer',btcc_msg_id:'8888'})
    j.write('main',g.id,'in_turn',{peer_claims:[{event:'e',item:'i',call:'424',claim:'c'}]})
    L.useItemReceiver({mode:{active:false},claims:{callsInTurn:()=>[]}} as any)
    const write = j.write.bind(j)
    let blocked = 0
    j['store']!.db.exec('PRAGMA busy_timeout=1')
    j.write = (...args)=>{
      if (args[0]!=='main' || !args[3]?.peer_claims) return write(...args)
      other.exec('BEGIN IMMEDIATE')
      blocked++
      try { return write(...args) } finally { other.exec('ROLLBACK') }
    }
    j.write('main',g.id,'idle',{prompt_id:null})
    expect(blocked).toBe(1)
    expect(j.failed).toBe(true)
    expect(()=>j.write('main',g.id,'in_turn',{prompt_id:'q'})).toThrow()
    await Promise.resolve()
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toContain('external writer')
    expect(()=>L.savedMainCall('peer','424',new Date().toISOString(),root)).toThrow(/unavailable/)
  } finally { L.useItemReceiver(undefined); await L.stopLanes() }
})

test('review5 6 even a caught reader fault forbids the open COMMIT and retained statements', async ()=>{
  const {L,journal:j,file,alerts} = await router()
  const db = j['store']!.db
  using reader = openState(file,true)
  try {
    const {stateFailure} = await import('./lanes-sqlite.ts')
    const write = db.query('UPDATE meta SET invalid=invalid+1')
    let calls = 0, published = false
    const tx = db.transaction(()=>{
      calls++
      write.run()
      j.afterCommit(()=>{ published = true })
      try { stateFailure(reader,Error('broken state')) } catch {}
    })
    expect(()=>tx.immediate()).toThrow('broken state')
    expect(db.inTransaction).toBe(false)
    expect(()=>write.run()).toThrow('broken state')
    expect(()=>tx.immediate()).toThrow('broken state')
    expect(calls).toBe(1)
    expect(published).toBe(false)
    expect(reader.query('SELECT invalid FROM meta').get()).toEqual({invalid:0})
    expect(alerts).toHaveLength(1)
  } finally { await L.stopLanes() }
})

test('review5 6 a late ledger lookup cannot reopen an independent writer after failure', async ()=>{
  const {L,journal:j,file,root} = await router()
  try {
    const {stateFailure} = await import('./lanes-sqlite.ts')
    expect(()=>stateFailure(j['store']!.db,Error('failed'))).toThrow()
    await L.stopLanes()
    writeFileSync(join(root,'workspace','ledger.jsonl'),'{"kind":"action","text":"late"}\n')
    try { L.ledgerQueryTool({kind:'action'}) } catch {}
    using reader = openState(file,true)
    expect(reader.query("SELECT count(*) n FROM ledger").get()).toEqual({n:0})
    using writer = openState(file) // no leaked lease after the stop
  } finally { closeLaneHistory(file); await L.stopLanes() }
})

test('review5 8 failed quarantine acknowledgement latches before any later state writes', async ()=>{
  const {L,journal:j,alerts,file} = await router()
  const db = j['store']!.db
  try {
    db.exec(`INSERT INTO pending_items(event,payload) VALUES('c','X');
      CREATE TRIGGER reject BEFORE UPDATE ON quarantined_items BEGIN SELECT RAISE(ABORT,'alert ack rejected'); END`)
    expect(()=>j.flushItems(quiet)).toThrow('alert ack rejected')
    expect(j.failed).toBe(true)
    expect(()=>j.write('msg','late','queued')).toThrow()
    expect(alerts.filter(m=>m.includes('lanes disabled'))).toHaveLength(1)
    using reader = openState(file,true)
    expect(reader.query('SELECT alerted FROM quarantined_items').get()).toEqual({alerted:0})
  } finally { await L.stopLanes() }
})

test('review5 1 a rejected ownership snapshot cannot be swallowed by a read-only observer', async ()=>{
  const {L,journal:j,alerts} = await router()
  try {
    L.__setMainConnected('session')
    const m = L.__main(), pid = process.pid
    await m.mainEvent({event:'Stop',pid})
    await m.mainEvent({event:'UserPromptSubmit',pid,prompt_id:'p'})
    const g = m.currentGen()!
    j.write('main',g.id,'in_turn',{peer_claims:[{event:'e',item:'i',call:'424',claim:'c'}]})
    L.useItemReceiver({mode:{active:false},claims:{callsInTurn:()=>[]}} as any)
    j['store']!.db.exec(`CREATE TRIGGER reject BEFORE INSERT ON transitions
      WHEN json_extract(NEW.fields,'$.peer_claims')='[]' BEGIN SELECT RAISE(ABORT,'ownership rejected'); END`)
    j.write('main',g.id,'idle',{prompt_id:null})
    expect(j.failed).toBe(true)
    expect(alerts).toHaveLength(1)
    expect(()=>j.write('main',g.id,'in_turn',{prompt_id:'q'})).toThrow()
  } finally { L.useItemReceiver(undefined); await L.stopLanes() }
})
