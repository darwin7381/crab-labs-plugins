// Telegram (including agent-inbox) and Discord ship independently. Keep both copies in sync.
import { dlopen } from 'bun:ffi'
import { spawnSync } from 'node:child_process'
import { closeSync, constants, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const LOCK_EX = 2, LOCK_NB = 4
const libc = dlopen(process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6', {
  flock: { args: ['int', 'int'], returns: 'int' },
})

function psField(pid: number, field: 'lstart' | 'command'): string {
  const r = spawnSync('ps', ['-p', String(pid), '-o', `${field}=`], { encoding: 'utf8' })
  if (r.error) throw r.error
  // ps exits 1 for an empty selection. A failed invocation is a different error.
  if (r.status === 1 && !r.stderr.trim()) return ''
  if (r.status !== 0) throw Error(`Cannot check pid=${pid} with ps`)
  return r.stdout.trim()
}

function readLock(path: string) {
  let raw: string
  try { raw = readFileSync(path, 'utf8') }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
    throw e
  }
  // A legacy bare PID is also a valid JSON number. An interrupted write can be empty.
  let record
  try { record = JSON.parse(raw) } catch {}
  return { pid: Number(record?.pid ?? raw), start: typeof record?.start === 'string' ? record.start.trim() : '' }
}

function liveOwner(pid: number, start: string): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  if (process.platform === 'linux') {
    // kill(tid, 0) also succeeds for another process's thread. Only a group leader can own the lock.
    let status: string
    try { status = readFileSync(`/proc/${pid}/status`, 'utf8') }
    catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ESRCH') return false
      throw e
    }
    if (Number(/^Tgid:\s+(\d+)/m.exec(status)?.[1]) !== pid || /^State:\s+Z/m.test(status)) return false
  }
  // On either OS a missing ps row (including exit during the lookup) cannot match.
  // Older locks without a start time have only the bot's command line to go by.
  return start ? psField(pid, 'lstart') === start
    : /server\.ts|telegram-http|discord-http|agent-inbox/.test(psField(pid, 'command'))
}

export function acquireBotLock(stateDir: string, warn?: (message: string) => void): () => void {
  const path = join(stateDir, 'bot.lock')
  // Lock the stable directory through shutdown. Two starters must never both remove a stale
  // record or mistake an unfinished write for one. The kernel releases this on a crash.
  const fd = openSync(stateDir, constants.O_RDONLY | constants.O_DIRECTORY)
  try {
    const locked = libc.symbols.flock(fd, LOCK_EX | LOCK_NB) === 0
    const holder = readLock(path)
    // Older daemons hold only bot.lock, so check their identity even when flock succeeded.
    if (holder && liveOwner(holder.pid, holder.start)) {
      throw Error(`STATE_DIR ${stateDir} is locked by live pid=${holder.pid} — refusing to start (another bot owns this state dir)`)
    }
    if (!locked) throw Error(`STATE_DIR ${stateDir} is busy or directory locking is unavailable — refusing to start`)

    // With no self row, retain the old empty-start format. The directory lock still
    // excludes a second daemon even if ps has no rows at all.
    const record = JSON.stringify({ pid: process.pid, start: psField(process.pid, 'lstart') })
    if (holder) {
      warn?.(`reclaiming stale lock from pid=${holder.pid}`)
      unlinkSync(path)
    }
    writeFileSync(path, record, { flag: 'wx' })
    return () => {
      try { if (readFileSync(path, 'utf8') === record) unlinkSync(path) } catch {}
      closeSync(fd)
    }
  } catch (e) {
    closeSync(fd)
    throw e
  }
}
