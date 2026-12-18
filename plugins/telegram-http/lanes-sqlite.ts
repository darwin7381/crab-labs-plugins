import { Database } from 'bun:sqlite'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'

// A query-only reader can be the first to detect damage. Fail the owner of
// this store even if the immediate caller has a fallback for unavailable data.
type Owner = { db:Database; handlers:Set<(error:Error)=>void>; fault?:Error }
const owners = new Map<string, Owner>()
const failed = new WeakSet<Database>()
const lockedWriters = new WeakMap<Database,Error>()
// Capture the name on open. Resolving it for the first time during an
// IOERR_VNODE could identify a replacement or a now-missing directory.
const names = new WeakMap<Database,string>()
function canonical(path:string) {
  try { return realpathSync(path) } catch { return resolve(path) }
}
const nameOf = (db:Database) => names.get(db) ?? canonical(db.filename)

export function onStateFailure(db: Database, handler: (error: Error) => void) {
  const path = nameOf(db)
  let owner = owners.get(path)
  if (!owner) owners.set(path,owner = {db,handlers:new Set()})
  if (owner.fault) throw owner.fault
  owner.handlers.add(handler)
  return () => {
    owner.handlers.delete(handler)
    if (!owner.handlers.size && owners.get(path) === owner) owners.delete(path)
  }
}

function latch(path:string, error:Error) {
  const owner = owners.get(path)
  if (owner && !owner.fault) {
    owner.fault = error
    failed.add(owner.db)
    lockedWriters.set(owner.db,error)
    for (const handler of owner.handlers) handler(error)
  }
}
export function lockState(db:Database, error:Error) {
  failed.add(db)
  latch(nameOf(db),error)
}
export function stateFailure(db: Database, error: Error): never {
  lockState(db,error)
  throw error
}
export function connectionFailed(db: Database) { return failed.has(db) }

type SQLiteFault = { code?:string; errno?:number; message?:string }
class WriterConflict extends Error {}
function isBusy(error:unknown) {
  const e = error as SQLiteFault
  return ((e?.errno ?? 0) & 255) === 5 || /^SQLITE_BUSY(?:_|$)/.test(e?.code ?? '')
}

export function stateError(error:unknown):Error {
  if (error instanceof WriterConflict || !isBusy(error)) return error instanceof Error ? error : Error(String(error))
  const e = error as SQLiteFault
  const code = e.code ?? (e.errno===517 ? 'SQLITE_BUSY_SNAPSHOT' : 'SQLITE_BUSY')
  return Object.assign(new WriterConflict(code+' external writer violated exclusive state ownership: '+e.message,{cause:error}),{code,errno:e.errno})
}

export function fatal(error:unknown) {
  const e = error as SQLiteFault
  // Bun may supply the extended number without the symbolic name.
  if ([5,8,10,11,13,14,26].includes((e?.errno ?? 0) & 255) ||
      /^SQLITE_(BUSY|READONLY|IOERR|CORRUPT|FULL|CANTOPEN|NOTADB)(_|$)/.test(e?.code ?? '')) return true
  // Only use the diagnostic when SQLite provided no more specific result.
  // For example, RAISE(ABORT, ...) has an application-defined message.
  return (!e?.errno || e.errno === 1) && (!e?.code || e.code === 'SQLITE_ERROR') &&
    /database disk image is malformed|malformed database schema/i.test(e?.message ?? '')
}

// Only decoded store columns are evidence of damage. A malformed query
// argument or a bad payload in the independently recoverable outbox is not.
export function stateObject(db:Database, data:string) {
  try {
    const value = JSON.parse(data)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch {}
  stateFailure(db, Error('malformed state JSON object'))
}

export function openObserved(path:string) {
  try { return new Database(path,{readwrite:true,create:false}) }
  catch (e) {
    if (!fatal(e)) throw e
    const error = stateError(e)
    latch(canonical(path),error)
    throw error
  }
}

function sqliteError(db: Database, error: unknown): never {
  if (!fatal(error)) throw error
  const e = error as SQLiteFault
  const vnode = e?.code === 'SQLITE_IOERR_VNODE' || e?.errno === 6922
  const fault = vnode ? Object.assign(Error('SQLITE_IOERR_VNODE: state database changed under an open connection', { cause: error }),
    { code: 'SQLITE_IOERR_VNODE', errno: 6922 }) : stateError(error)
  if (vnode && !failed.has(db) && !owners.has(nameOf(db))) console.error('lanes: ' + fault.message)
  stateFailure(db,fault)
}

// Bun's query() calls prepare() on cache misses. Observe both preparation
// and sqlite3_step, including errors raised only after yielding several rows.
// Keep this local to state.db. Other SQLite databases retain their own policy.
export function observeState(db: Database) {
  // Bun 1.3.11 only finalizes cached queries at close. Its default 20
  // entries are exhausted during a normal offer. Keep the fixed SQL set
  // cached on this connection only, restoring the global limit synchronously.
  const path = canonical(db.filename)
  names.set(db,path)
  // COMMIT and BEGIN use prepared run() too. Keep ROLLBACK available
  // until Bun has unwound the failing transaction and any savepoint.
  const guard = (sql:string) => {
    const fault = lockedWriters.get(db)
    if (fault && !/^\s*(ROLLBACK|RELEASE)\b/i.test(sql)) throw fault
  }
  const query = db.query.bind(db)
  db.query = ((sql: string) => {
    const limit = Database.MAX_QUERY_CACHE_SIZE
    Database.MAX_QUERY_CACHE_SIZE = Math.max(limit, 128)
    try { return query(sql) } catch (e) { sqliteError(db,e) } finally { Database.MAX_QUERY_CACHE_SIZE = limit }
  }) as Database['query']
  const exec = db.exec.bind(db)
  db.exec = db.run = (...args) => {
    guard(args[0])
    try { return exec(...args) } catch (e) { sqliteError(db, e) }
  }
  db.prepare = ((...args: Parameters<Database['prepare']>) => {
    try {
      const stmt = Database.prototype.prepare.call(db, ...args)
      for (const method of ['get', 'all', 'run', 'values', 'raw'] as const) {
        const step = stmt[method].bind(stmt)
        stmt[method] = ((...values: any[]) => {
          guard(args[0])
          try { return step(...values) } catch (e) { sqliteError(db, e) }
        }) as typeof step
      }
      const iterate = stmt.iterate.bind(stmt)
      stmt.iterate = function* (...values) {
        guard(args[0])
        try { yield* iterate(...values) } catch (e) { sqliteError(db, e) }
      }
      return stmt
    } catch (e) { sqliteError(db, e) }
  }) as Database['prepare']
}

// Only once on writer boot. Exercise the root of every table and the
// append edge of the large catalogs without walking their entire history.
export function checkState(db: Database) {
  if (db.query<{quick_check:string},[]>("PRAGMA quick_check('meta')").get()?.quick_check !== 'ok')
    throw Error('state database failed metadata quick_check')
  const tables = db.query<{name:string},[]>("SELECT name FROM sqlite_schema WHERE type='table' AND rootpage>0")
  for (const {name} of tables.all()) {
    const table = '"'+name.replaceAll('"','""')+'"'
    using head = db.prepare('SELECT 1 FROM '+table+' NOT INDEXED LIMIT 1')
    head.get()
  }
  for (const table of ['transitions','rows','archived']) {
    using tail = db.prepare('SELECT rowid FROM '+table+' NOT INDEXED ORDER BY rowid DESC LIMIT 1')
    tail.get()
  }
}
