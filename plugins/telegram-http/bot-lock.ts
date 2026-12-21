// Telegram (including agent-inbox) and Discord ship independently. Keep both copies in sync.
import { dlopen, read } from 'bun:ffi'
import { Database } from 'bun:sqlite'
import { spawnSync } from 'node:child_process'
import { closeSync, constants, linkSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { constants as os } from 'node:os'
import { join } from 'node:path'

const LOCK_EX = 2, LOCK_NB = 4
const errnoSymbol = process.platform === 'darwin' ? '__error' : '__errno_location'
function libc() {
  return dlopen(process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6', {
    [errnoSymbol]: { args: [], returns: 'ptr' },
    flock: { args: ['int', 'int'], returns: 'int' },
  })
}
let library: ReturnType<typeof libc> | undefined

// Retain the directory lease where supported. Neither success nor failure
// tells us whether a daemon using just the old bot.lock protocol is alive.
function directoryLease(dir: string): number | undefined {
  let fd: number | undefined, busy = false
  try {
    const symbols = (library ??= libc()).symbols
    fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY)
    const errno = symbols[errnoSymbol]()
    if (symbols.flock(fd, LOCK_EX | LOCK_NB) === 0) return fd
    // A pre-guard starter may already be replacing a stale record.
    busy = !!errno && read.i32(errno as import('bun:ffi').Pointer) === os.errno.EWOULDBLOCK
  } catch {}
  if (fd !== undefined) closeSync(fd)
  if (busy) throw Error(`STATE_DIR ${dir} is busy — refusing to start`)
}

function psField(pid: number, field: 'lstart' | 'command', utc = false): string | undefined {
  try {
    const r = spawnSync('ps', ['-p', String(pid), '-o', `${field}=`], {
      encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'],
      env: utc ? { ...process.env, TZ: 'UTC', LC_ALL: 'C' } : process.env,
    })
    if (!r.error && !r.signal && r.status === 0) return r.stdout.trim() || undefined
  } catch {}
}

function readLock(path: string) {
  let raw: string
  try { raw = readFileSync(path, 'utf8') }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
    throw e
  }
  // A legacy bare PID is also a valid JSON number. 1.59.62 opens bot.lock
  // before running ps, so an unfinished record is never evidence of death.
  let record
  try { record = JSON.parse(raw) } catch {}
  const pid = Number(record?.pid ?? raw)
  if (!Number.isSafeInteger(pid) || pid <= 0) throw Error(`cannot verify ${path} — refusing to start`)
  return { pid, start: typeof record?.start === 'string' ? record.start.trim() : '', raw }
}

function stale(path: string, { pid, start }: { pid: number; start: string }): boolean {
  if (pid > 0x7fffffff) return true
  try { process.kill(pid, 0) }
  catch (e) { return (e as NodeJS.ErrnoException).code === 'ESRCH' }
  if (process.platform === 'linux') {
    // kill(tid, 0) also succeeds for another process's thread.
    const status = readFileSync(`/proc/${pid}/status`, 'utf8')
    const leader = /^Tgid:\s+(\d+)/m.exec(status)?.[1]
    if ((leader && Number(leader) !== pid) || /^State:\s+Z/m.test(status)) return true
  }
  // Legacy lstart has neither a zone nor a locale. Compare instants instead:
  // the process that wrote this record cannot have started after the write.
  // Allow for ps rounding to seconds. Missing/failed ps proves nothing.
  const current = psField(pid, 'lstart', true)
  if (!current || current === start) return false
  if (Date.parse(current + ' UTC') > statSync(path).mtimeMs + 2000) return true
  if (start) return false
  const command = psField(pid, 'command')
  return !!command && !/server\.ts|telegram-http|discord-http|agent-inbox/.test(command)
}

export function acquireBotLock(stateDir: string, warn?: (message: string) => void): () => void {
  const path = join(stateDir, 'bot.lock')
  // Every starter, including one with working flock, must take the same
  // kernel-released lock before inspecting or replacing bot.lock. Use Bun's
  // SQLite byte-range locks on a stable, empty file. Never unlink this inode.
  const guard = new Database(path + '.guard')
  let fd: number | undefined
  const close = () => {
    if (fd !== undefined) closeSync(fd)
    guard.close()
  }
  try {
    const busy = (pid?: number) => Error(`STATE_DIR ${stateDir} is ${pid ? 'locked by live pid=' + pid : 'busy'} — refusing to start`)
    try { guard.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE') }
    catch (e) {
      if ((e as { code?: string }).code === 'SQLITE_BUSY') throw busy(readLock(path)?.pid)
      throw e
    }
    fd = directoryLease(stateDir)
    const holder = readLock(path)
    if (holder && !stale(path, holder)) throw busy(holder.pid)
    // Keep the local start for old readers. Publish the completed record in
    // one exclusive step, including when an old starter races us.
    const record = JSON.stringify({ pid: process.pid, start: psField(process.pid, 'lstart') ?? '' })
    const temp = path + '.' + crypto.randomUUID()
    writeFileSync(temp, record, { flag: 'wx' })
    try {
      if (holder) {
        warn?.(`reclaiming stale lock from pid=${holder.pid}`)
        if (readFileSync(path, 'utf8') !== holder.raw) throw busy()
        unlinkSync(path)
      }
      linkSync(temp, path)
    } finally { unlinkSync(temp) }
    let released = false
    return () => {
      if (released) return
      released = true
      try { if (readFileSync(path, 'utf8') === record) unlinkSync(path) } catch {}
      close()
    }
  } catch (e) {
    close()
    throw e
  }
}
