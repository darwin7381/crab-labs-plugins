import { Database } from 'bun:sqlite'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, fstatSync, lstatSync, openSync, renameSync, statSync, type Stats } from 'node:fs'
import { dirname, join } from 'node:path'

// 1.59.53 needs its own full-text ledger and cursors on a plain downgrade.
export const journalIndexName = 'journal-index.v2.sqlite'

// An unsuccessful open can leave zero-byte files, and a previous close on
// macOS can leave a WAL and its shared-memory index. Even an empty WAL may
// still be open. Check only on the corruption path, under the recovery lock.
function idleSidecars(path: string, index: Stats, error: unknown) {
  const inspect = (suffix: string) => lstatSync(path + suffix, { throwIfNoEntry: false })
  const files = ['-wal', '-shm', '-journal'].map(suffix => ({ suffix, before: inspect(suffix) }))
  const present: string[] = []
  for (const { suffix, before } of files) {
    if (!before) continue
    // A newer, populated WAL or rollback journal may contain pending writes.
    if (!before.isFile() || (suffix !== '-shm' && before.size > 0 && before.mtimeMs > index.mtimeMs)) throw error
    present.push(suffix)
  }
  if (!present.length) return present
  // lsof can exit 1 with a partial match. Require no holders, no errors
  // and unchanged files, including any sidecar absent before the check.
  const check = spawnSync(process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof',
    ['-nP', '-t', '--', path, ...present.map(s => path + s)], { encoding: 'utf8', timeout: 2000 })
  if (check.error || check.status !== 1 || check.stdout || check.stderr) throw error
  for (const { suffix, before } of [{ suffix: '', before: index }, ...files]) {
    const after = inspect(suffix)
    if (after?.dev !== before?.dev || after?.ino !== before?.ino || after?.size !== before?.size ||
      after?.mtimeMs !== before?.mtimeMs || after?.ctimeMs !== before?.ctimeMs) throw error
  }
  return present
}

// A statement/schema error (including a racing initializer) says nothing about file integrity.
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
    const sidecars = idleSidecars(path, current, error)
    const backup = path + '.bad-' + randomUUID()
    // Move the index last so a replacement cannot inherit the old WAL.
    for (const suffix of sidecars) renameSync(path + suffix, backup + suffix)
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
      // Per connection, in KiB. Keep native caches independent of history size.
      db.exec('PRAGMA cache_size=-1024; PRAGMA mmap_size=0; PRAGMA temp_store=FILE')
      initialize(db)
      return db
    } catch (e) {
      db?.close()
      if (attempt) throw e
      setAsideIndex(path, e, original)
    }
  }
}
