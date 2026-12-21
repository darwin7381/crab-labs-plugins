import { realpathSync, closeSync, constants, copyFileSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import type { Cfg } from './codex-runner.ts'
import { exclusive } from './locks.ts'

// Return only the profile identity. Never include input bytes or parser errors
// in an exception, the journal, argv or a notification.
export function account(raw: Buffer): string | null {
  try {
    const t = JSON.parse(raw.toString()).tokens
    if (![t.id_token,t.access_token,t.refresh_token].every(x => typeof x === 'string' && x.trim())) return null
    const email = JSON.parse(Buffer.from(t.id_token.split('.')[1], 'base64url').toString()).email
    return typeof email === 'string' && /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email) ? email.toLowerCase() : null
  } catch { return null }
}

export function privateFile(path: string): boolean {
  const st = lstatSync(path, { throwIfNoEntry:false })
  return !!st?.isFile() && st.nlink === 1 && (st.mode & 0o777) === 0o600 && st.uid === process.getuid!()
}

export function installProfile(cfg: Cfg, force: boolean): string[] {
  const home = cfg.codexHome!
  const dest = join(home,'auth.json'), lock = join(home,'auth.lock')
  const keep = !force && privateFile(dest) && account(readFileSync(dest))
  if (keep && privateFile(lock)) return ['kept private login', 'kept private lock']
  const tmp = join(home,'.install-' + crypto.randomUUID())
  const source = join(cfg.authFrom,'auth.json'), guard = join(cfg.authFrom,'auth.lock')
  if (lstatSync(cfg.authFrom).isSymbolicLink() || !privateFile(guard)) throw Error('missing or unsafe source lock')
  const held = exclusive(guard)
  if (held === null) throw Error('source login busy')
  try {
    if (!privateFile(source)) throw Error('unsafe source login')
    const fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const before = fstatSync(fd, {bigint:true})
      const raw = readFileSync(fd)
      const email = account(raw)
      if (!email || (dirname(cfg.authFrom) === join(cfg.runnerHome,'.codex-accounts') &&
          cfg.authFrom !== join(cfg.runnerHome,'.codex-accounts',email))) throw Error('incomplete or inconsistent source login')
      if (!privateFile(lock)) {
        writeFileSync(tmp, '', {flag:'wx',mode:0o600})
        renameSync(tmp, lock)
      }
      const target = exclusive(lock)
      if (target === null) throw Error('destination login busy')
      try {
        if (!keep) {
          const out = openSync(tmp, 'wx', 0o600)
          try { writeFileSync(out,raw); fsyncSync(out) } finally { closeSync(out) }
          const after = lstatSync(source,{bigint:true})
          const srcLock = lstatSync(guard)
          if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs
              || before.size !== after.size || srcLock.ino !== fstatSync(held).ino || !privateFile(source)
              || !readFileSync(tmp).equals(raw)) throw Error('login changed during setup')
          renameSync(tmp,dest)
          const dir = openSync(home,'r')
          try { fsyncSync(dir) } finally { closeSync(dir) }
        }
      } finally { closeSync(target) }
    } finally { closeSync(fd) }
  } finally { closeSync(held); rmSync(tmp,{force:true}) }
  return ['installed private login and lock']
}

function rollout(root: string, id: string, cwd?: string): string | null {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) return null
  const matches: string[] = []
  const visit = (d:string) => {
    if (!existsSync(d) || !lstatSync(d).isDirectory()) return
    for (const e of readdirSync(d,{withFileTypes:true})) {
      const path = join(d,e.name)
      if (e.isDirectory()) visit(path)
      if (e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('-'+id+'.jsonl')) matches.push(path)
    }
  }
  visit(join(root,'sessions'))
  if (matches.length !== 1) return null
  const path = matches[0]!
  try {
    const meta = JSON.parse(readFileSync(path,'utf8').split('\n',1)[0]!)
    return meta.type === 'session_meta' && meta.payload?.id === id && (!cwd || meta.payload.cwd === cwd) ? path : null
  } catch { return null }
}

export function sessionHistory(cfg: Cfg, id: string): string | null {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) return null
  if (cfg.engine === 'codex') return rollout(cfg.codexHome!,id)
  const file = join(cfg.agyHistoryDir ?? join(cfg.runnerHome,'.gemini','antigravity','conversations'),id+'.pb')
  const st = lstatSync(file,{throwIfNoEntry:false})
  return st?.isFile() && st.size > 0 ? file : null
}

export function installSessions(cfg: Cfg) {
  const journal = join(cfg.stateDir,'state.json')
  if (!existsSync(journal)) return 'sessions: no journal'
  const dest = cfg.codexHome!, from = cfg.sessionsFrom ?? join(cfg.runnerHome,'.codex')
  const sessions = Object.values(JSON.parse(readFileSync(journal,'utf8')).sessions ?? {}) as {session_id?:string}[]
  let copied = 0
  for (const {session_id:id} of sessions) {
    if (!id || rollout(dest,id)) continue
    const src = rollout(from,id)
    if (!src) throw Error('cannot confirm existing rollout, check CODEX_RUNNER_SESSIONS_FROM')
    const path = join(dest, relative(from,src))
    mkdirSync(dirname(path),{recursive:true,mode:0o700})
    copyFileSync(src,path,constants.COPYFILE_EXCL)
    if (!rollout(dest,id)) throw Error('cannot verify copied rollout')
    copied++
  }
  return 'sessions: ' + sessions.length + ' checked, ' + copied + ' copied'
}

// Read-only proof, checked again immediately before grant. A binary upgrade,
// switched native history, changed transcript or missing conversation requires
// human review. No CLI is invoked for this check.
export function resumeProof(cfg: Cfg, id: string, cwd: string, run: number): string | null {
  try {
    const native = sessionHistory(cfg,id)
    const bin = Bun.which(cfg.engine === 'agy' ? cfg.agyBin : cfg.codexBin)
    if (!native || !bin) return null
    const stamp = (path: string) => {
      const s = lstatSync(path,{bigint:true})
      if (!s.isFile() || s.nlink !== 1n || !s.size) throw Error()
      return [s.dev,s.ino,s.ctimeNs,s.size].join(':')
    }
    const transcript = join(cwd,'.codex-runner','run-'+run+'.jsonl')
    return [stamp(realpathSync(bin)),stamp(native),stamp(transcript)].join('/')
  } catch { return null }
}
