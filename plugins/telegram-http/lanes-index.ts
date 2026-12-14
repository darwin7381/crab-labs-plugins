import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, fstatSync, openSync, renameSync, statSync, type Stats } from 'node:fs'
import { dirname, join } from 'node:path'

// 1.59.53 needs its own full-text ledger and cursors on a plain downgrade.
export const journalIndexName = 'journal-index.v2.sqlite'

// A statement/schema error (including a racing initializer) says nothing
// about file integrity. After closing our handle, remaining SQLite sidecars
// can belong to another daemon. Leave that whole database in place.
export function setAsideIndex(path: string, error: unknown, original: Stats | null) {
  const code = (error as { code?: string })?.code ?? ''
  if (!/^SQLITE_(CORRUPT|NOTADB)(_|$)/.test(code)) throw error
  if (!original) return
  // The lock must work even if every SQLite file in this directory is
  // unreadable. Keep one stable lock inode. Closing the fd (also on a crash)
  // releases flock, and a waiter rechecks the index identity under the lock.
  const fd = openSync(join(dirname(path), '.lanes-index-recovery.lock'), 'a', 0o600)
  try {
    lockRecovery(fd)
    const current = statSync(path, { throwIfNoEntry: false })
    if (!current || current.dev !== original.dev || current.ino !== original.ino) return
    if (['-wal', '-shm', '-journal'].some(suffix => existsSync(path + suffix))) throw error
    const backup = path + '.bad-' + randomUUID()
    renameSync(path, backup)
    console.warn('lanes: rebuilding index, saved %s (%s)', backup, code)
  } finally { closeSync(fd) }
}

// Darwin and Linux both use LOCK_EX=2 and LOCK_NB=4. Load libc only on
// this cold path, and bound the wait as for the normal SQLite busy timeout.
function lockRecovery(fd: number) {
  const { dlopen } = require('bun:ffi') as typeof import('bun:ffi')
  const lib = dlopen(process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6', {
    flock: { args: ['i32', 'i32'], returns: 'i32' },
  })
  try {
    const deadline = performance.now() + 5000
    while (lib.symbols.flock(fd, 2 | 4) !== 0) {
      if (performance.now() >= deadline) throw Error('lanes: could not lock index recovery')
      Bun.sleepSync(20)
    }
  } finally { lib.close() }
}

export function openLaneIndex(path: string, initialize: (db: Database) => void): Database {
  for (let attempt = 0; ; attempt++) {
    const fd = openSync(path, 'a', 0o600)
    let original: Stats
    try { original = fstatSync(fd) } finally { closeSync(fd) }
    let db: Database | undefined
    try {
      db = new Database(path)
      db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON')
      initialize(db)
      return db
    } catch (e) {
      db?.close()
      if (attempt) throw e
      setAsideIndex(path, e, original)
    }
  }
}
