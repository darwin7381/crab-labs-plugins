import { closeSync, fsyncSync, openSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

/**
 * Replace a JSON file atomically: write a temp file next to it, fsync, then
 * rename over it, so another TUI's settings watcher (or claude's own writer)
 * reads the old file or the new one, never half of one. A symlinked path is
 * resolved and its target replaced (the link stays). The file mode is kept;
 * settings.json is 0600 because it carries env secrets, and the temp file is
 * created with that mode from the start. The format is claude's own
 * (`JSON.stringify(x, null, 2)` + newline), so keys we did not touch stay
 * byte-identical.
 */
export function writeJsonAtomic(path: string, value: unknown): void {
  let target = path
  try { target = realpathSync(path) } catch {}
  let mode = 0o600
  try { mode = statSync(target).mode & 0o777 } catch {}
  const tmp = join(dirname(target), `.${basename(target)}.${randomUUID()}.tmp`)
  let fd: number | null = null
  try {
    fd = openSync(tmp, 'wx', mode)
    writeFileSync(fd, JSON.stringify(value, null, 2) + '\n')
    fsyncSync(fd)
    closeSync(fd)
    fd = null
    renameSync(tmp, target)
  } catch (err) {
    if (fd !== null) { try { closeSync(fd) } catch {} }
    try { unlinkSync(tmp) } catch {}
    throw err
  }
}
