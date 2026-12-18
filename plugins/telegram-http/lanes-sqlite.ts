import { Database } from 'bun:sqlite'
import { resolve } from 'node:path'

// A query-only reader can be the first to detect damage. Fail the owner of
// this store even if the immediate caller has a fallback for unavailable data.
const owners = new Map<string, (error: Error) => void>()
const failed = new WeakSet<Database>()

export function onStateFailure(db: Database, handler: (error: Error) => void) {
  const path = resolve(db.filename)
  owners.set(path, handler)
  return () => { if (owners.get(path) === handler) owners.delete(path) }
}
export function stateFailure(db: Database, error: Error): never {
  const owner = owners.get(resolve(db.filename))
  if (owner) owner(error)
  throw error
}
export function vnodeFailed(db: Database) { return failed.has(db) }

function sqliteError(db: Database, error: unknown): never {
  const e = error as { code?: string; errno?: number }
  if (e?.code !== 'SQLITE_IOERR_VNODE' && e?.errno !== 6922) throw error
  const fault = Object.assign(Error('SQLITE_IOERR_VNODE: state database changed under an open connection', { cause: error }),
    { code: 'SQLITE_IOERR_VNODE', errno: 6922 })
  if (!failed.has(db)) {
    failed.add(db)
    if (!owners.has(resolve(db.filename))) console.error('lanes: ' + fault.message)
    stateFailure(db, fault)
  }
  throw fault
}

// Bun's query() calls prepare() on cache misses. Observe both preparation
// and sqlite3_step, including errors raised only after yielding several rows.
// Keep this local to state.db. Other SQLite databases retain their own policy.
export function observeState(db: Database) {
  // Bun 1.3.11 only finalizes cached queries at close. Its default 20
  // entries are exhausted during a normal offer. Keep the fixed SQL set
  // cached on this connection only, restoring the global limit synchronously.
  const query = db.query.bind(db)
  db.query = ((sql: string) => {
    const limit = Database.MAX_QUERY_CACHE_SIZE
    Database.MAX_QUERY_CACHE_SIZE = Math.max(limit, 128)
    try { return query(sql) } finally { Database.MAX_QUERY_CACHE_SIZE = limit }
  }) as Database['query']
  const exec = db.exec.bind(db)
  db.exec = db.run = (...args) => {
    try { return exec(...args) } catch (e) { sqliteError(db, e) }
  }
  db.prepare = ((...args: Parameters<Database['prepare']>) => {
    try {
      const stmt = Database.prototype.prepare.call(db, ...args)
      for (const method of ['get', 'all', 'run', 'values', 'raw'] as const) {
        const step = stmt[method].bind(stmt)
        stmt[method] = ((...values: any[]) => {
          try { return step(...values) } catch (e) { sqliteError(db, e) }
        }) as typeof step
      }
      const iterate = stmt.iterate.bind(stmt)
      stmt.iterate = function* (...values) {
        try { yield* iterate(...values) } catch (e) { sqliteError(db, e) }
      }
      return stmt
    } catch (e) { sqliteError(db, e) }
  }) as Database['prepare']
}
