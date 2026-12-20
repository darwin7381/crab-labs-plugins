// codex-wake.ts — a Codex member's way to be woken when its background work ends (12-21, Nestor mesh 55048; Joey TG nestor:17576, 17580:
// guessing a clock minute for a job that ends in 4–10 minutes is the human-time-estimate fault, built into the runner). A Claude agent's
// background task wakes it the moment it ends; this is the same for a member run by codex-runner (CODEX_RUNNER_WAKE=1).
//
//   codex-wake run   [--label L] [--timeout 2h] [--cwd DIR] -- <command …>   start it in the background (its own process group, its own log);
//                                                                            the runner wakes this session when it exits, with its exit code
//   codex-wake watch [--label L] [--timeout 2h] (--file PATH | --pid N)       wake this session when the file appears / the process is gone
//   codex-wake list                                                            what this member is waiting for
//   codex-wake cancel <id>                                                     stop waiting for one (the process is not touched)
//
// The runner sets CODEX_WAKE_DIR (where registrations live) and CODEX_WAKE_SESSION (the session that registered) for every run and puts this
// command on PATH. A registration fires once when the work ends; at --timeout it fires once more as overdue (nothing waits silently), and still
// fires when the work ends after that. It writes files only; it sends nothing to anyone.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

export type WakeReg = {
  id: string; label: string; kind: 'run' | 'file' | 'pid'; session: string; registered_at: string; deadline: string
  cmd?: string; cwd?: string; pid?: number; exit_file?: string; log?: string; file?: string; overdue_fired?: string
}
export const WAKE_DEFAULT_S = 2 * 3600
export const WAKE_MAX_S = 24 * 3600

/** 90s, 15m, 2h, or seconds; null when it is none of these */
export function parseDuration(v: string | undefined): number | null {
  if (v == null) return null
  const m = /^\s*(\d+(?:\.\d+)?)\s*([smh]?)\s*$/i.exec(v)
  if (!m) return null
  const n = Number(m[1]) * ({ s: 1, m: 60, h: 3600 }[(m[2] || 's').toLowerCase() as 's' | 'm' | 'h'])
  return n > 0 ? Math.min(n, WAKE_MAX_S) : null
}
const newId = (): string => `w-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
export function writeReg(dir: string, r: WakeReg): void {
  const p = join(dir, 'pending'), f = join(p, `${r.id}.json`), tmp = `${f}.tmp`
  mkdirSync(p, { recursive: true, mode: 0o700 })
  writeFileSync(tmp, JSON.stringify(r, null, 1), { mode: 0o600 })
  renameSync(tmp, f)
}
export function readRegs(dir: string): WakeReg[] {
  const p = join(dir, 'pending')
  let names: string[] = []
  try { names = readdirSync(p).filter(n => n.endsWith('.json')) } catch { return [] }
  const out: WakeReg[] = []
  for (const n of names) try { out.push(JSON.parse(readFileSync(join(p, n), 'utf8'))) } catch {}
  return out.sort((a, b) => a.registered_at.localeCompare(b.registered_at))
}

function main(argv: string[]): number {
  const dir = process.env.CODEX_WAKE_DIR, session = process.env.CODEX_WAKE_SESSION
  const say = (s: string) => process.stdout.write(s + '\n')
  const fail = (s: string): number => { process.stderr.write(`codex-wake: ${s}\n`); return 2 }
  if (!dir) return fail('CODEX_WAKE_DIR is not set: run this inside a run of codex-runner with CODEX_RUNNER_WAKE=1')
  const [cmd, ...rest] = argv
  if (cmd === 'list') {
    const regs = readRegs(dir)
    if (!regs.length) { say('nothing registered'); return 0 }
    for (const r of regs) say(`${r.id}  ${r.label}  ${r.kind === 'run' ? `pid ${r.pid} ${r.cmd}` : r.kind === 'file' ? `file ${r.file}` : `pid ${r.pid}`}  since ${r.registered_at}  timeout ${r.deadline}${r.overdue_fired ? '  (overdue said)' : ''}`)
    return 0
  }
  if (cmd === 'cancel') {
    const id = rest[0]
    if (!id || !/^w-[a-z0-9-]+$/.test(id)) return fail('cancel <id> (see codex-wake list)')
    const f = join(dir, 'pending', `${id}.json`)
    if (!existsSync(f)) return fail(`${id} is not registered`)
    rmSync(f, { force: true })
    say(`${id}: not waited for any more (its process, if any, was not touched)`)
    return 0
  }
  if (cmd !== 'run' && cmd !== 'watch') return fail('usage: codex-wake run [--label L] [--timeout 2h] [--cwd DIR] -- <command…> | watch [--label L] [--timeout 2h] (--file PATH | --pid N) | list | cancel <id>')
  if (!session) return fail('CODEX_WAKE_SESSION is not set: run this inside a run of codex-runner')
  const opt: Record<string, string> = {}
  let i = 0
  for (; i < rest.length; i++) {
    const a = rest[i]!
    if (a === '--') { i++; break }
    const m = /^--(label|timeout|cwd|file|pid)(?:=(.*))?$/.exec(a)
    if (!m) { if (cmd === 'run') break; return fail(`unknown option ${a}`) }
    opt[m[1]!] = m[2] ?? rest[++i] ?? ''
  }
  const secs = opt.timeout !== undefined ? parseDuration(opt.timeout) : WAKE_DEFAULT_S
  if (secs == null) return fail(`--timeout ${opt.timeout}: write 90s, 15m or 2h (at most 24h)`)
  const now = new Date(), id = newId()
  const base = { id, label: (opt.label || '').trim().slice(0, 120), session, registered_at: now.toISOString(), deadline: new Date(now.getTime() + secs * 1000).toISOString() }
  if (cmd === 'watch') {
    if (opt.file !== undefined) {
      if (!opt.file || !isAbsolute(opt.file)) return fail('--file wants an absolute path')
      writeReg(dir, { ...base, label: base.label || opt.file, kind: 'file', file: opt.file })
      say(`registered ${id}: woken when ${opt.file} appears (timeout ${secs} s)`)
      return 0
    }
    const pid = Number(opt.pid)
    if (!Number.isInteger(pid) || pid <= 1) return fail('watch wants --file PATH or --pid N')
    writeReg(dir, { ...base, label: base.label || `pid ${pid}`, kind: 'pid', pid })
    say(`registered ${id}: woken when pid ${pid} is gone (its exit code is not known this way; use run for that) (timeout ${secs} s)`)
    return 0
  }
  const words = rest.slice(i)
  if (!words.length) return fail('run wants a command after --')
  const command = words.length === 1 ? words[0]! : words.map(w => /^[A-Za-z0-9_@%+=:,./-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`).join(' ')
  const cwd = resolve(opt.cwd || process.cwd())
  const runDir = join(dir, 'runs', id), tmp = join(runDir, 'tmp')
  mkdirSync(tmp, { recursive: true, mode: 0o700 })
  const log = join(runDir, 'output.log'), exitFile = join(runDir, 'exit')
  const fd = openSync(log, 'a', 0o600)
  // its own process group (detached): the end of the run that started it does not end it, and the runner leaves that group alone. TMPDIR and
  // the tmux label point at its own folder: the run's are removed when the run ends
  const env = { ...process.env, TMPDIR: tmp, TMUX_TMPDIR: tmp, CODEX_RUNNER_TMUX_LABEL: `cxw-${id.slice(2)}` }
  const child = spawn('/bin/sh', ['-c', '/bin/sh -c "$1"; c=$?; printf "%s\\n" "$c" > "$2.tmp" && mv "$2.tmp" "$2"; exit $c', 'codex-wake', command, exitFile],
    { cwd, env, detached: true, stdio: ['ignore', fd, fd] })
  if (!child.pid) return fail('the command did not start')
  child.unref()
  writeReg(dir, { ...base, label: base.label || command.slice(0, 120), kind: 'run', cmd: command.slice(0, 2000), cwd, pid: child.pid, exit_file: exitFile, log })
  say(`registered ${id}: started pid ${child.pid} (own process group), log ${log}; this session is woken when it exits, with its exit code (timeout ${secs} s)`)
  return 0
}

if (import.meta.main) process.exit(main(process.argv.slice(2)))
