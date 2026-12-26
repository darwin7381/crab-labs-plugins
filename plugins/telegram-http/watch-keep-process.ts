import { dlopen, ptr } from 'bun:ffi'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, constants, openSync, renameSync, unlinkSync, writeSync } from 'node:fs'
import { join } from 'node:path'

// Bun.spawn reaps on exit. Keep the group leader waitable until the last
// group signal, even if stdout closes first or a pipeline outlives the shell.
const mac = process.platform === 'darwin'
function libc() {
  return dlopen(mac ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6', {
    mkfifo: { args: ['ptr', 'int'], returns: 'int' },
    pipe: { args: ['ptr'], returns: 'int' },
    posix_spawnattr_init: { args: ['ptr'], returns: 'int' },
    posix_spawnattr_setflags: { args: ['ptr', 'i16'], returns: 'int' },
    posix_spawnattr_setsigdefault: { args: ['ptr', 'ptr'], returns: 'int' },
    posix_spawnattr_destroy: { args: ['ptr'], returns: 'int' },
    posix_spawn_file_actions_init: { args: ['ptr'], returns: 'int' },
    posix_spawn_file_actions_addchdir_np: { args: ['ptr', 'ptr'], returns: 'int' },
    posix_spawn_file_actions_adddup2: { args: ['ptr', 'int', 'int'], returns: 'int' },
    posix_spawn_file_actions_addclose: { args: ['ptr', 'int'], returns: 'int' },
    posix_spawn_file_actions_destroy: { args: ['ptr'], returns: 'int' },
    posix_spawn: { args: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr'], returns: 'int' },
    waitid: { args: ['int', 'int', 'ptr', 'int'], returns: 'int' },
    waitpid: { args: ['int', 'ptr', 'int'], returns: 'int' },
  }).symbols
}
let api: ReturnType<typeof libc>
const cstr = (s: string) => Buffer.from(s + '\0')
const vector = (strings: Buffer[]) => new BigUint64Array([...strings.map(s => BigInt(ptr(s))), 0n])
function check(rc: number) { if (rc) throw Error('watch_keep spawn failed ' + rc) }

function shell(cwd: string, command: string, env: Record<string, string>, fifo: string, deadline: number) {
  const c = api ??= libc(), gate = new Int32Array(2), pid = new Int32Array(1)
  // Opaque spawn objects are pointers on Darwin, inline structs on glibc.
  const attr = Buffer.alloc(512), actions = Buffer.alloc(128)
  const args = ['/bin/sh', '-c', 'read -r _ || exit 124\nexec </dev/null\n' + command].map(cstr)
  const vars = Object.entries(env).map(([k, v]) => cstr(k + '=' + v))
  const fds: number[] = []
  let path = fifo
  check(c.mkfifo(cstr(path), 0o600))
  try {
    const reader = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
    fds.push(reader)
    const writer = openSync(path, constants.O_WRONLY)
    fds.push(writer)
    check(c.pipe(gate))
    fds.push(...gate)
    check(c.posix_spawnattr_init(attr))
    check(c.posix_spawn_file_actions_init(actions))
    try {
      const defaults = new Uint32Array(32)
      defaults[0] = (1 << 12) | (1 << 24) // restore SIGPIPE and SIGXFSZ as Popen did
      check(c.posix_spawnattr_setsigdefault(attr, defaults))
      // SETPGROUP (default 0) | SETSIGDEF | Darwin CLOEXEC_DEFAULT
      check(c.posix_spawnattr_setflags(attr, 2 | 4 | (mac ? 0x4000 : 0)))
      check(c.posix_spawn_file_actions_addchdir_np(actions, cstr(cwd)))
      check(c.posix_spawn_file_actions_addclose(actions, gate[1]))
      check(c.posix_spawn_file_actions_adddup2(actions, gate[0], 0))
      check(c.posix_spawn_file_actions_addclose(actions, gate[0]))
      // fd 3 retains the group lifetime even if a pipeline redirects both streams.
      for (const fd of [1, 2, 3]) check(c.posix_spawn_file_actions_adddup2(actions, writer, fd))
      check(c.posix_spawn(pid, args[0], actions, attr, vector(args), vector(vars)))
      void [args, vars] // keep the C string pointers alive through posix_spawn
    } finally {
      c.posix_spawn_file_actions_destroy(actions)
      c.posix_spawnattr_destroy(attr)
    }
    // Publish before release. A crash on either side of rename leaves the
    // shell with EOF or a registered group. Even a failed release must reap.
    let failed = false
    try {
      renameSync(path, path + '.' + pid[0])
      path += '.' + pid[0]
      if (Date.now() < deadline) writeSync(gate[1], '\n')
    } catch { failed = true }
    fds.shift()
    return { pid: pid[0], reader, path, failed }
  } catch (error) {
    unlinkSync(path)
    throw error
  } finally { for (const fd of fds) closeSync(fd) }
}

export class WatchCommands {
  private token = '.watch-keep-' + crypto.randomUUID()
  private guard?: ReturnType<typeof spawn>
  private ready?: Promise<void>
  private count = 0

  constructor(private dir: string, private cwd: string, private warn: (s: string) => void) {}

  private async start(env: Record<string, string>) {
    if (this.guard?.stdin?.writableEnded) await once(this.guard, 'close')
    return this.ready ??= new Promise<void>((resolve, reject) => {
      let started = false
      const p = this.guard = spawn('python3', ['-ISB', join(import.meta.dir, 'watch-keep-guard.py'), this.token],
        { cwd: this.dir, env, stdio: ['pipe', 'pipe', 'ignore'] })
      p.stdin.on('error', () => {})
      p.stdout.once('data', () => { started = true; resolve() })
      p.once('error', reject)
      p.once('close', (_, signal) => {
        this.ready = this.guard = undefined
        if ((started || signal) && this.count && !p.stdin.writableEnded) {
          this.warn('watch_keep guard restarting')
          void this.start(env).then(resolve, reject)
        } else reject(Error('watch_keep guard exited'))
      })
    })
  }

  async run(command: string, deadline: number, signal: AbortSignal, output: (s: string) => void) {
    const env: Record<string, string> = {}
    for (const key of ['HOME', 'PATH', 'LANG', 'LC_ALL', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TZ'])
      if (process.env[key]) env[key] = process.env[key]!
    this.count++
    try {
      await this.start(env)
      if (Date.now() >= deadline) return 124
      if (signal.aborted) return 143
      const fifo = join(this.dir, this.token + '-' + crypto.randomUUID())
      const { pid, reader, path, failed } = shell(this.cwd, command, env, fifo, deadline)
      let timer: ReturnType<typeof setTimeout> | undefined
      const stop = () => {
        if (timer) return
        try { process.kill(-pid, 'SIGTERM') } catch {}
        timer = setTimeout(() => { try { process.kill(-pid, 'SIGKILL') } catch {} }, 5000)
      }
      signal.addEventListener('abort', stop, { once: true })
      const exited = new Promise<void>(resolve => {
        const exit = () => {
          const info = new Int32Array(64)
          // P_PID, WNOHANG | WEXITED | WNOWAIT
          if (api.waitid(1, pid, info, 5 | (mac ? 32 : 0x1000000)) || !info[0]) return
          process.off('SIGCHLD', exit)
          stop()
          resolve()
        }
        process.on('SIGCHLD', exit)
        exit() // also cover exit before SIGCHLD was installed
      })
      const status = new Int32Array(1)
      try {
        const decoded = new TextDecoderStream('utf-8', { ignoreBOM: true })
        await Bun.file(reader).stream().pipeThrough(decoded).pipeTo(new WritableStream({ write: output }))
      } catch (err) { stop(); throw err }
      finally {
        await exited
        clearTimeout(timer)
        signal.removeEventListener('abort', stop)
        closeSync(reader)
        try { unlinkSync(path) } catch {}
        if (api.waitpid(pid, status, 1) !== pid || failed) throw Error('watch_keep command failed')
      }
      return status[0] & 127 ? 128 + (status[0] & 127) : status[0] >> 8
    } finally {
      if (!--this.count) this.guard?.stdin?.end()
    }
  }
}
