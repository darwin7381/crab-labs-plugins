// `agent-watch` has to be a command an agent can type: the watch tool's own description tells it to run `agent-watch wait …` in a background
// Bash. The file lives in this checkout (bin/agent-watch); nothing put it on a PATH. Each daemon, at start, makes ~/.local/bin/agent-watch a
// symlink to its checkout's copy (the directory the fleet's `claude` already lives in), so a pull updates the command with the plugin.
import { lstatSync, mkdirSync, readlinkSync, renameSync, symlinkSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'

export type LinkResult = 'linked' | 'relinked' | 'ok' | 'kept' | 'failed'

/** link → target. Absent: made. A symlink to something else (an older checkout): replaced in one rename. A real file or directory there:
 *  left alone (someone installed their own). Never throws. */
export function ensureCommandLink(target: string, link: string, replace = true): LinkResult {
  try {
    let was: 'none' | 'other' = 'none'
    try {
      const st = lstatSync(link)
      if (!st.isSymbolicLink()) return 'kept'
      if (readlinkSync(link) === target) return 'ok'
      // replace = false: a daemon run from a lab or a bench checkout makes the link when there is none, and never takes it from the fleet's
      if (!replace) return 'kept'
      was = 'other'
    } catch (e) { if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') return 'failed' }
    mkdirSync(dirname(link), { recursive: true })
    const tmp = `${link}.${process.pid}.tmp`
    try { unlinkSync(tmp) } catch {}
    symlinkSync(target, tmp)
    renameSync(tmp, link)          // several daemons start at once: the last rename wins, every one of them points at a valid copy
    return was === 'other' ? 'relinked' : 'linked'
  } catch { return 'failed' }
}
