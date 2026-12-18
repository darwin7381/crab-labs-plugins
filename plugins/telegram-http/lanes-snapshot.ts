// Only the disposable SQLite names need a lease. A successful TRUNCATE
// checkpoint does not exclude an idle connection, or an orphaned worker
// between transactions. Lock the directory, never a second fd on the SQLite
// file (closing one can release this process's SQLite byte-range locks).
import { dlopen } from 'bun:ffi'
import { closeSync, openSync } from 'node:fs'
import { dirname } from 'node:path'

const LOCK_SH = 1, LOCK_EX = 2, LOCK_NB = 4
function libc() {
  return dlopen(process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6', {
    flock: { args: ['int', 'int'], returns: 'int' },
  })
}
let library: ReturnType<typeof libc> | undefined

export function snapshotLease(path: string, exclusive: boolean) {
  const { flock } = (library ??= libc()).symbols
  const fd = openSync(dirname(path), 'r')
  if (flock(fd, LOCK_NB | (exclusive ? LOCK_EX : LOCK_SH)) !== 0) {
    closeSync(fd)
    throw Error('state snapshot in use or directory locking unavailable, close readers and retry')
  }
  // The kernel releases the lease even on SIGKILL. Never unlink a lock file.
  return { [Symbol.dispose]() { closeSync(fd) } }
}
