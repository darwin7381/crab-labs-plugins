// Telegram (including agent-inbox) and Discord ship independently. Keep both copies in sync.
import { dlopen, read } from 'bun:ffi'
import { Database } from 'bun:sqlite'
import { spawnSync } from 'node:child_process'
import { closeSync, constants, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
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

// Never flock the SQLite file. Closing another fd on it can release SQLite's locks.
function flock(path: string): number | undefined {
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
  let busy = false
  try {
    const symbols = (library ??= libc()).symbols
    const errno = symbols[errnoSymbol]()
    if (symbols.flock(fd, LOCK_EX | LOCK_NB) === 0) return fd
    busy = !!errno && read.i32(errno as import('bun:ffi').Pointer) === os.errno.EWOULDBLOCK
  } catch {} // FFI or flock unavailable. The shared SQLite guard is still held.
  closeSync(fd)
  if (busy) throw Error(`${path} is busy — refusing to start`)
}

function psField(pid: number, field: 'lstart' | 'command'): string {
  try {
    const r = spawnSync('ps', ['-p', String(pid), '-o', `${field}=`], {
      encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'],
    })
    if (r.status === 0) return r.stdout.trim()
  } catch {}
  return ''
}

function legacyOwner(path: string): number | undefined {
  try {
    const { kernelLock, pid, start } = JSON.parse(readFileSync(path, 'utf8'))
    if (kernelLock || !Number.isSafeInteger(pid) || pid <= 0 || typeof start !== 'string') return
    process.kill(pid, 0)
    if (process.platform === 'linux') try {
      const tgid = readFileSync(`/proc/${pid}/status`, 'utf8').match(/^Tgid:\s+(\d+)/m)?.[1]
      if (tgid && Number(tgid) !== pid) return
    } catch {} // Only a confirmed thread ID can bypass the process check.
    const current = psField(pid, start ? 'lstart' : 'command')
    if (!current || (start ? current === start : /server\.ts|telegram-http|discord-http|agent-inbox/.test(current))) return pid
  } catch {} // Missing/incomplete record, ESRCH or EPERM gives no positive match.
}

function publish(path: string, record: string) {
  const temp = path + '.' + crypto.randomUUID()
  const fd = openSync(temp, 'wx', 0o600)
  try {
    try {
      writeFileSync(fd, record)
    } finally { closeSync(fd) }
    renameSync(temp, path)
  } catch (e) {
    try { unlinkSync(temp) } catch {}
    throw e
  }
}

function storageError(path: string, cause: unknown) {
  const code = (cause as NodeJS.ErrnoException).code
  const repair = code === 'SQLITE_NOTADB' || code === 'SQLITE_CORRUPT'
    ? 'Repair the guard offline only after all daemons and launchers have stopped.'
    : 'Check free space and permissions.'
  return Object.assign(Error(`${path}: ${code ?? ''} ${cause} — refusing to start. ${repair}`, { cause }), { code })
}

// Offline restores need the same exclusion without publishing a daemon record.
export function acquireBotGuard(stateDir: string, warn?: (message: string) => void): () => void {
  const path = join(stateDir, 'bot.lock')
  // All starters take this same kernel lock, including ones with working
  // flock. Never replace either lock inode while a starter or daemon exists.
  let guard: Database | undefined, fd: number | undefined
  const close = () => {
    try { if (fd !== undefined) closeSync(fd) }
    finally { guard?.close() }
  }
  try {
    try {
      guard = new Database(path + '.guard')
      guard.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'SQLITE_BUSY') throw Error(`${path}.guard is busy — refusing to start`)
      throw storageError(path + '.guard', e)
    }
    fd = flock(path + '.flock')
    if (fd === undefined) warn?.(`flock unavailable, holding ${path}.guard via SQLite`)
    return close
  } catch (e) {
    close()
    throw e
  }
}

export function acquireBotLock(stateDir: string, warn?: (message: string) => void): () => void {
  const path = join(stateDir, 'bot.lock')
  const close = acquireBotGuard(stateDir, warn)
  try {
    const pid = legacyOwner(path)
    if (pid) throw Error(`${path} matches a pre-64 daemon with live pid=${pid} — refusing to start until it exits`)

    const record = JSON.stringify({ pid: process.pid, start: psField(process.pid, 'lstart'), kernelLock: true })
    try { publish(path, record) }
    catch (e) { throw storageError(path, e) }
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
