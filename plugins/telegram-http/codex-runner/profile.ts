import { closeSync, constants, copyFileSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import type { Cfg } from './codex-runner.ts'
import { exclusive } from './locks.ts'

// Return only the profile identity. Never include input bytes or parser errors
// in an exception, the journal, argv or a notification.
export function account(raw: Buffer, source = false): string | null {
  try {
    const data = JSON.parse(raw.toString()), t = data.tokens
    if (![t.id_token,t.access_token].every(x => typeof x === 'string' && x.trim())) return null
    if (!(typeof t.refresh_token === 'string' && t.refresh_token.trim()) &&
        (source || t.refresh_token !== '' || data.runner_access_only !== true)) return null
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
  const existing = lstatSync(dest,{throwIfNoEntry:false})
  const guardFile = lstatSync(lock,{throwIfNoEntry:false})
  const keep = !force && privateFile(dest) && account(readFileSync(dest))
  if (keep && privateFile(lock)) {
    // Migrate a pre-round-4 private copy without changing the selected account.
    const held = exclusive(lock)
    if (held === null) throw Error('destination login busy')
    const tmp = join(home,'.install-' + crypto.randomUUID())
    try {
      const data = JSON.parse(readFileSync(dest,'utf8'))
      if (data.tokens.refresh_token) {
        data.tokens.refresh_token = ''
        data.runner_access_only = true
        const fd = openSync(tmp,'wx',0o600)
        try { writeFileSync(fd,JSON.stringify(data)); fsyncSync(fd) } finally { closeSync(fd) }
        renameSync(tmp,dest)
      }
    } finally { closeSync(held); rmSync(tmp,{force:true}) }
    return ['kept private login', 'kept private lock']
  }
  if (!force && ((existing && !existing.isSymbolicLink()) ||
      (guardFile && !guardFile.isSymbolicLink() && !privateFile(lock)))) {
    throw Error('unsafe existing runner auth.json or auth.lock, inspect ownership, contents and mode 0600')
  }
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
      const sourceBytes = readFileSync(fd)
      const email = account(sourceBytes,true)
      if (!email || (dirname(cfg.authFrom) === join(cfg.runnerHome,'.codex-accounts') &&
          cfg.authFrom !== join(cfg.runnerHome,'.codex-accounts',email))) throw Error('incomplete or inconsistent source login')
      // Keep renewal at the source. A runner never consumes its sibling's
      // single-use refresh grant, even if the provider rotates on every use.
      const data = JSON.parse(sourceBytes.toString())
      data.tokens.refresh_token = ''
      data.runner_access_only = true
      const raw = Buffer.from(JSON.stringify(data))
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
