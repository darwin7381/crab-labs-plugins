// Keep the descriptor open for the entire critical section. Never unlink a
// lock inode while another writer could still have it open.
import { dlopen } from 'bun:ffi'
import { closeSync, constants, openSync } from 'node:fs'

const libc = dlopen(process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6',
  { flock: { args: ['int', 'int'], returns: 'int' } })

export function exclusive(path: string): number | null {
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
  if (libc.symbols.flock(fd, 2 | 4) === 0) return fd // LOCK_EX | LOCK_NB
  closeSync(fd)
  return null
}
