import { closeSync, fchmodSync, fsyncSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

/**
 * Replace a JSON file atomically: write a temp file next to it, fsync, then
 * rename over it, so another TUI's settings watcher (or claude's own writer)
 * reads the old file or the new one, never half of one. A symlinked path is
 * resolved and its target replaced (the link stays). The file mode is kept;
 * settings.json is 0600 because it carries env secrets, and the temp file is
 * created with that mode from the start.
 */
export function writeJsonAtomic(path: string, value: unknown): void
/** With a previous version, let a read-modify-write caller retry if another writer changed the file during staging. */
export function writeJsonAtomic(path: string, value: unknown, previous: string): boolean
export function writeJsonAtomic(path: string, value: unknown, previous?: string): boolean | void {
  let target = path
  try { target = realpathSync(path) } catch {}
  let mode = 0o600
  try { mode = statSync(target).mode & 0o777 } catch {}
  const tmp = join(dirname(target), `.${basename(target)}.${randomUUID()}.tmp`)
  let fd: number | null = null
  try {
    fd = openSync(tmp, 'wx', mode)
    fchmodSync(fd, mode)
    writeFileSync(fd, JSON.stringify(value, null, 2) + '\n')
    fsyncSync(fd)
    closeSync(fd)
    fd = null
    if (previous !== undefined && readFileSync(path, 'utf8') !== previous) {
      unlinkSync(tmp)
      return false
    }
    renameSync(tmp, target)
    if (previous !== undefined) return true
  } catch (err) {
    if (fd !== null) { try { closeSync(fd) } catch {} }
    try { unlinkSync(tmp) } catch {}
    throw err
  }
}
