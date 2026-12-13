import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, openSync, renameSync } from 'node:fs'

// 1.59.53 needs its own full-text ledger and cursors on a plain downgrade.
export const journalIndexName = 'journal-index.v2.sqlite'

// Only a damaged or incompatible disposable index should be moved. In
// particular a long-lived writer can outlast busy_timeout and still own it.
export function setAsideIndex(path: string, error: unknown) {
  const code = (error as { code?: string })?.code ?? ''
  if (!/^SQLITE_(CORRUPT|NOTADB|SCHEMA|ERROR)/.test(code) || !existsSync(path)) throw error
  const backup = path + '.bad-' + randomUUID()
  console.warn('lanes: rebuilding index, saved %s (%s)', backup, code)
  for (const suffix of ['', '-wal', '-shm', '-journal'])
    if (existsSync(path + suffix)) renameSync(path + suffix, backup + suffix)
}

export function openLaneIndex(path: string, initialize: (db: Database) => void): Database {
  for (let attempt = 0; ; attempt++) {
    closeSync(openSync(path, 'a', 0o600))
    let db: Database | undefined
    try {
      db = new Database(path)
      db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON')
      initialize(db)
      return db
    } catch (e) {
      db?.close()
      if (attempt) throw e
      setAsideIndex(path, e)
    }
  }
}
