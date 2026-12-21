// The runner journal is the only decision maker. The public record is a
// projection for usage-wall.ts and usage_wall.py, never another input to it.
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { account, privateFile } from './profile.ts'
import { exclusive } from './locks.ts'
import { closeSync, readFileSync, lstatSync, realpathSync, existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { wallKey } from '../usage-wall.ts'
import type { Cfg, State } from './codex-runner.ts'

const runFile = promisify(execFile)

export type Episode = {
  id: string; since: string; walls: number; reopened: number
  cleared_at?: string; cleared_by?: 'ok_turn' | 'probe_retry'; confirmed_at?: string
  restarted_at?: string; blind_at?: string
  targets?: string[]
  model_key?: string; config_key?: string; refused_job?: string; expedite?: boolean
  checked_at?: string; pending?: boolean; told?: boolean
  previous?: string; retired?: boolean; notified_clear?: boolean; reset?: number
  deferred_clear?: NonNullable<State['wall_notices']>[number]
  events: ReturnType<typeof publicRow>[]
}

export function newEpisode(agent: string, since: string, seed: string = crypto.randomUUID()): Episode {
  return { id: agent + '-' + fingerprint(seed), since, walls: 0, reopened: 0, notified_clear: false, events: [] }
}

// Keep codes even when the CLI also supplies generic prose such as "rejected".
// Real turns and group probes interpret the same failure fields.
export function failureText(e: any): string {
  const error = e?.error
  const message = typeof error === 'string' ? error : error?.message ?? e?.message
  const codes = [error?.code, e?.code, error?.type, error?.status, e?.status, e?.finished_reason,
    e?.status_code, error?.status_code, e?.http_status, error?.http_status]
  const limited = codes.some(v => String(v) === '429' || (typeof v === 'string' && !!usageWall(v, 0)))
  const detail = [limited ? 'HTTP 429' : '', message]
    .filter(v => typeof v === 'number' || typeof v === 'string' && !!v).join(' ')
  if (!limited && !usageWall(detail, 0)) return typeof message === 'string' && message ? message : detail
  const reset = error?.resets_at ?? error?.resetsAt ?? e?.resets_at ?? e?.resetsAt
  const at = typeof reset === 'number' ? reset * (reset < 1e11 ? 1000 : 1)
    : typeof reset === 'string' ? Date.parse(reset) : NaN
  if (at > 0 && at < 8.64e15) return 'usage limit resets at ' + new Date(at).toISOString()
  const delay = error?.resets_in_seconds ?? error?.retry_after_seconds ?? e?.resets_in_seconds ?? e?.retry_after_seconds
  if (Number.isSafeInteger(delay) && delay > 0) return 'usage limit retry in ' + delay + ' seconds'
  return detail
}

/** Only a failed launch before a session exists can use a top-level CLI
 * diagnostic. Never scan a job's tool logs or return the diagnostic text. */
export function startupWall(stderr: string, now: number): number | null {
  for (const line of stderr.split('\n')) {
    if (!/^\s*(?:(?:fatal )?error:\s*)?(?:unexpected status 429\b|HTTP\b|429\b|API error:|resource[_ ]exhausted|usage[_ ]limit|rate[_ ]limit|quota\b|you've hit your usage limit)/i.test(line)) continue
    const at = usageWall(line, now)
    if (at) return at
  }
  return null
}

// Only inspect failed CLI events, never user prompts, tool output or assistant prose.
export function usageWall(error: string | null | undefined, now: number): number | null {
  const e = String(error ?? '')
  const normalized = e.trim().replace(/[_-]+/g, ' ').replace(/^(?:(?:API )?error:\s*)+/i, '')
  // Never search arbitrary error prose for "quota" or "rate limit".
  const http = /^(?:(?:HTTP(?: status)?|unexpected status)[ :=]+)?429\b/i.test(normalized)
  const provider = /^(?:you(?:'ve| have) hit your usage limit|usage limit(?: reached| exceeded)?|rate limit(?:ed| exceeded| reached)?|billing error|insufficient quota|resource exhausted|(?:model )?quota (?:has been |is )?(?:exhausted|exceeded|reached))(?=$|[.:,!(]|\s+(?:resets?|retry|try again|for model|please)\b)/i
  if (!http && (!provider.test(normalized) || /\b(?:local|temp(?:orary)?|disk|filesystem|directory|storage space|device|cache|ENOSPC)\b/i.test(normalized))) return null
  return providerReset(e, now) ?? now + 3600_000
}

// A fallback probe deadline is never evidence that an account has reset.
export function providerReset(error: string | null | undefined, now: number): number | null {
  const e = String(error ?? '')
  const absolute = /(?:try again at|resets? (?:at|on))\s+(.+?)\.?\s*$/i.exec(e)
  const t = absolute ? Date.parse(absolute[1]!.replace(/(\d+)(st|nd|rd|th)\b/, '$1')) : NaN
  if (Number.isFinite(t) && t > now) return t
  const duration = /(?:try again|retry|resets?) in\s+((?:\d+\s*(?:days?|hours?|minutes?|seconds?|[dhms])\s*)+)/i.exec(e)
  const units: Record<string, number> = { d: 86400, h: 3600, m: 60, s: 1 }
  let seconds = 0
  for (const m of (duration?.[1] ?? '').matchAll(/(\d+)\s*([dhms])/gi)) seconds += Number(m[1]) * units[m[2]!.toLowerCase()]!
  return seconds > 0 && seconds < 366 * 86400 ? now + seconds * 1000 : null
}

/** Only metadata crosses the process boundary. The local swap command compares the same tuple under its lock. */
export function loginIdentity(cfg: Cfg): string | null {
  const path = cfg.engine === 'codex' ? join(cfg.codexHome ?? cfg.inheritedHome,'auth.json')
    : cfg.agyLoginFile ?? (existsSync(join(cfg.runnerHome,'.gemini','antigravity-cli','antigravity-oauth-token'))
      ? join(cfg.runnerHome,'.gemini','antigravity-cli','antigravity-oauth-token')
      : join(cfg.runnerHome,'.gemini','antigravity-unified-session'))
  try {
    const raw = readFileSync(path)
    const email = account(raw)
    if (email) return fingerprint(email)
    if (cfg.engine === 'agy') {
      try {
        const info = JSON.parse(raw.toString())
        if (info.email || info.account_id) return fingerprint(String(info.email ?? info.account_id))
      } catch {}
      return fingerprint(String(statSync(path).ino))
    }
  } catch {}
  return null
}

export function repairVersion(cfg: Cfg) {
  if (!cfg.codexHome) return null
  try {
    const email = account(readFileSync(join(cfg.codexHome,'auth.json')))
    return email ? version(join(cfg.runnerHome,'.codex-accounts',email,'auth.json')) : null
  } catch { return null }
}

export function loginVersion(cfg: Cfg): string | null {
  if (cfg.engine === 'codex') return version(join(cfg.codexHome ?? cfg.inheritedHome, 'auth.json'))
  if (cfg.agyLoginFile) return version(cfg.agyLoginFile)
  // agy 1.6.1 login --status on an empty HOME also consults the unified
  // session. Keychain-only installs still have the periodic model probe.
  const root = join(cfg.runnerHome, '.gemini')
  const primary = version(join(root, 'antigravity-cli', 'antigravity-oauth-token'))
  const unified = version(join(root, 'antigravity-unified-session'))
  return primary || unified ? `${primary ?? '-'}|${unified ?? '-'}` : null
}

function version(path: string): string | null {
  try {
    const s = statSync(path, { bigint: true })
    return s.isFile() ? `${s.ino}:${s.mtimeNs}:${s.size}` : null
  } catch { return null }
}

export const fingerprint = (data: string) => createHash('sha256').update(data).digest('hex').slice(0, 16)

// The cooldown is about the provider/model, independent of filesystem
// timestamps and directories. Configuration content also fences in-flight OKs.
export function effectiveModel(cfg: Cfg, cwd = cfg.root, dev = false) {
  let settings: any = {}, valid = true
  const inputs: string[] = []
  const files: Array<[string,string|null]> = []
  const codex = cfg.engine === 'codex'
  const paths = [codex ? join(cfg.codexHome ?? cfg.inheritedHome,'config.toml')
    : join(cfg.runnerHome,'.gemini','settings.json')]
  const levels: string[] = []
  for (let dir = cwd; dir === cfg.root || dir.startsWith(cfg.root + '/'); dir = dirname(dir)) {
    levels.unshift(dir)
    if (dirname(dir) === dir) break
  }
  for (const dir of levels) paths.push(codex ? join(dir,'.codex','config.toml') : join(dir,'.gemini','settings.json'))
  for (const path of paths) {
    if (!existsSync(path)) { files.push([path,null]); continue }
    try {
      const content = readFileSync(path,'utf8')
      inputs.push(content)
      files.push([path,fingerprint(content)])
      const layer: any = codex ? Bun.TOML.parse(content) : JSON.parse(content)
      // Never carry project-defined provider secrets or custom routes into
      // another directory. An unresolved override cannot authorize release.
      if (path !== paths[0] && (layer.model_providers || layer.profiles || layer.profile)) valid = false
      settings = {...settings, ...layer}
    } catch { valid = false }
  }
  if (settings.profile) {
    if (!settings.profiles?.[settings.profile]) valid = false
    else settings = {...settings,...settings.profiles[settings.profile]}
  }
  const model = cfg.model ?? (codex ? settings.model : settings.model?.name ?? settings.model) ?? null
  const provider = settings.model_provider ?? null
  const effort = (dev ? cfg.devEffort : null) ?? cfg.effort ?? settings.model_reasoning_effort ?? null
  if ([model,provider,effort].some(x => x != null && (typeof x !== 'string' || !/^[a-zA-Z0-9_.:/-]+$/.test(x)))) valid = false
  const id = fingerprint(JSON.stringify([cfg.engine,provider,model]))
  const revision = fingerprint(JSON.stringify([id,effort,inputs,codex ? cfg.codexBin : cfg.agyBin]))
  return { id, revision, valid, model, provider, effort, files }
}

export function modelIdentity(cfg: Cfg, cwd?: string): string {
  return effectiveModel(cfg,cwd).id
}

function publicRow(cfg: Cfg, s: State, ep: Episode, at: string) {
  const waiting = s.jobs.filter(j => j.state === 'queued' || j.state === 'lookup')
  const tg = waiting.filter(j => j.source !== 'call').length
  return {
    agent: cfg.agent, tmux: wallKey('runner-' + cfg.agent), engine: cfg.engine, writer: 'codex-runner',
    in_wall: !!s.walled_until, episode: ep.id, since: ep.since, updated_at: at,
    last_wall_at: s.wall_last_at ?? null, resets_at: s.walled_until ?? null, kind: 'usage_limit',
    model: cfg.model, account_fp: s.wall_auth ? fingerprint(s.wall_auth) : null, walls: ep.walls,
    cleared_at: ep.cleared_at ?? null, cleared_by: ep.cleared_by ?? null, confirmed_at: ep.confirmed_at ?? null,
    reopened: ep.reopened, restarted_at: ep.restarted_at ?? null, probe_blind: !!ep.blind_at,
    blind_at: ep.blind_at ?? null, held: { tg, inbox: waiting.length - tg },
  }
}

export function recordTransition(cfg: Cfg, s: State, now: number) {
  const ep = s.episode!
  // Multiple transitions can finish in one clock tick. The keeper uses this
  // monotonic timestamp as its acknowledgement cursor.
  const prev = ep.events.at(-1)?.updated_at
  const at = new Date(Math.max(now, prev ? Date.parse(prev) + 1 : 0)).toISOString()
  ep.events.push(publicRow(cfg, s, ep, at))
  ep.events = ep.events.slice(-32)
}

export function publishWall(cfg: Cfg, s: State, now: number) {
  const ep = s.episode
  if (!ep || ep.retired) return
  const eventTime = Date.parse(ep.events?.at(-1)?.updated_at ?? '') || 0
  const row = publicRow(cfg, s, ep, new Date(Math.max(now, eventTime)).toISOString())
  const dir = join(cfg.wallDir, 'runners')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (lstatSync(dir).isSymbolicLink()) return
  const path = join(dir, row.tmux + '.json')
  const lock = exclusive(path + '.lock')
  if (lock === null) return
  try {
    const prune = !s.walled_until && ep.confirmed_at && now - Date.parse(ep.confirmed_at) > 7 * 86400_000
    if (existsSync(path)) {
      if (!lstatSync(path).isFile()) return
      const old = JSON.parse(readFileSync(path, 'utf8'))
      if (old?.writer !== row.writer || old.agent !== row.agent || old.engine !== row.engine || old.tmux !== row.tmux
          || (old.episode !== ep.id && (prune || (old.episode !== ep.previous && old.episode !== s.published_episode)))) return
    }
    if (prune) {
      rmSync(path, { force: true })
      ep.retired = true
      return
    }
    const tmp = path + '.' + crypto.randomUUID() + '.tmp'
    try {
      writeFileSync(tmp, JSON.stringify({ ...row, runner_events: ep.events }), { mode: 0o600, flag: 'wx' })
      renameSync(tmp, path)
      s.published_episode = ep.id
    } finally { rmSync(tmp, { force: true }) }
  } finally { closeSync(lock) }
}

export function privateHome(cfg: Cfg): boolean {
  if (!cfg.codexHome || cfg.engine !== 'codex') return false
  try {
    const home = realpathSync(cfg.codexHome)
    const st = lstatSync(cfg.codexHome)
    if (!st.isDirectory() || st.uid !== process.getuid!() || (st.mode & 0o777) !== 0o700) return false
    for (const reserved of [join(cfg.runnerHome, '.codex'), cfg.authFrom, join(cfg.runnerHome, '.codex-accounts')]) {
      if (!existsSync(reserved)) continue
      const root = realpathSync(reserved)
      if (home === root || home.startsWith(root + '/')) return false
    }
    return true
  } catch { return false }
}

export function privateLogin(cfg: Cfg): boolean {
  if (!privateHome(cfg)) return false
  try {
    return ['auth.json','auth.lock'].every(file => privateFile(join(cfg.codexHome!,file))) && !!loginIdentity(cfg)
  } catch { return false }
}

export function canRotate(cfg: Cfg, version: string | null | undefined): boolean {
  return !!(version && cfg.swapTool && existsSync(cfg.swapTool) && privateLogin(cfg) && version === loginIdentity(cfg))
}

type Rotation = 'switched' | 'changed' | 'full' | 'unknown' | 'cooldown'
export async function rotate(cfg: Cfg, identity: string, reset = 0, confirmed = 0, model = modelIdentity(cfg), files = effectiveModel(cfg).files): Promise<Rotation> {
  const version = loginVersion(cfg)
  if (!version || identity !== loginIdentity(cfg)) return 'changed'
  if (!canRotate(cfg, identity)) return 'unknown'
  try {
    // No inherited runner, Onsen or BTCC settings. Never log the child streams
    // or the exception (which can include stderr).
    const { stdout } = await runFile('python3', ['-B', cfg.swapTool, 'auto-runner', cfg.codexHome!, model, version, String(reset), String(confirmed)], {
      cwd: cfg.runnerHome, maxBuffer: 4096, timeout: 45_000,
      env: { HOME: cfg.runnerHome, PATH: process.env.PATH, CODEX_BIN: cfg.codexBin, RUNNER_CONFIG_FILES:JSON.stringify(files) },
    })
    const status = JSON.parse(stdout).status
    if (status === 'switched' || status === 'changed' || status === 'full' || status === 'cooldown') return status
  } catch {}
  return 'unknown'
}
