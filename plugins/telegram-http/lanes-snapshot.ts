// A successful TRUNCATE checkpoint does not exclude an idle connection, or an orphaned worker
// between transactions. Lock the directory, never a second fd on the SQLite
// file (closing one can release this process's SQLite byte-range locks).
import { dlopen } from 'bun:ffi'
import { closeSync, constants, mkdirSync, openSync } from 'node:fs'
import { dirname } from 'node:path'

const LOCK_SH = 1, LOCK_EX = 2, LOCK_NB = 4
function libc() {
  return dlopen(process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6', {
    flock: { args: ['int', 'int'], returns: 'int' },
  })
}
let library: ReturnType<typeof libc> | undefined

export function snapshotLease(path: string, exclusive: boolean) {
  return lockDirectory(dirname(path),exclusive,'state snapshot in use or directory locking unavailable, close readers and retry')
}

// A separate, permanent directory lets the owner hold this lock throughout
// recovery, including SH/EX transitions on the snapshot directory itself.
export function writerLease(path:string) {
  const dir = path+'.writer'
  mkdirSync(dir,{recursive:true,mode:0o700})
  return lockDirectory(dir,true,'state writer in use or directory locking unavailable, stop the daemon and retry')
}

function lockDirectory(dir:string, exclusive:boolean, message:string) {
  const { flock } = (library ??= libc()).symbols
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  if (flock(fd, LOCK_NB | (exclusive ? LOCK_EX : LOCK_SH)) !== 0) {
    closeSync(fd)
    throw Error(message)
  }
  // The kernel releases the lease even on SIGKILL. Never unlink a lock file.
  return { [Symbol.dispose]() { closeSync(fd) } }
}
