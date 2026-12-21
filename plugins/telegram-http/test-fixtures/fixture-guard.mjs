// Test processes only. Also runs in node (control-main.mjs in a private tmux).
import { appendFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'

const parent = process.ppid
const owner = Number(process.env.FIXTURE_OWNER_PID || parent)
const direct = process.env.FIXTURE_GROUP_LEADER === '1'
// A lane launched by this process has its own parent and is not the leader.
delete process.env.FIXTURE_GROUP_LEADER
delete process.env.FIXTURE_OWNER_PID
const limit = (name, fallback) => {
  const n = Number(process.env[name])
  return Number.isSafeInteger(n) && n > 0 ? n : fallback
}
const maxAge = limit('FIXTURE_MAX_AGE_MS', 10 * 60_000)
const maxRss = limit('FIXTURE_MAX_RSS_BYTES', 512 * 1024 * 1024)

function abort(reason) {
  // No console or async writes here: the reader may already be gone.
  const line = `fixture pid=${process.pid} exiting: ${reason}\n`
  try { writeSync(2, line) } catch {}
  const state = process.env.TELEGRAM_STATE_DIR
  if (state) try { appendFileSync(join(state, 'server.log'), line) } catch {}
  // Only a detached fixture can own this group. Its lanes may ignore TERM.
  if (direct) try { process.kill(-process.pid, 'SIGKILL') } catch {}
  process.exit(1)
}

function check() {
  // Check the original parent as well as PID 1: a subreaper can adopt us.
  if (process.ppid === 1 || process.ppid !== parent || (direct && parent !== owner)) abort('parent exited')
  if (owner !== parent) {
    try { process.kill(owner, 0) } catch (e) { if (e.code === 'ESRCH') abort('test process exited') }
  }
  if (process.uptime() * 1000 >= maxAge) abort(`lifetime limit ${maxAge} ms`)
  if (process.memoryUsage.rss() >= maxRss) abort(`RSS limit ${maxRss} bytes`)
}

// Let server.ts flush the journal and release its lock. Also cover TERM during
// startup, or a shutdown handler that throws or never resolves.
process.once('SIGTERM', () => {
  if (!process.listenerCount('SIGTERM')) process.exit(0)
  setTimeout(() => process.exit(0), 1000).unref()
})
check()
setInterval(check, 250).unref()
