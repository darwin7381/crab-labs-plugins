// fleet-launch.ts — one launcher for every fleet Claude Code TUI (phase 1: build, start, stale check, compare; no keeper calls it yet).
//
// Today four launchers each build `claude …` their own way (knowledge/launcher-inventory-20261203.md on the Mac mini): the Mac mini
// agent-supervisor (27 agents), the Mac mini channel-bot wrapper (Sonn), 17 txmonster wrappers and the MBP wrapper. This file builds the same
// launch from one per-agent manifest (.cc-agent.json), read from disk at every call, so a keeper that runs it fresh at each start picks up a
// change without being restarted itself.
//
//   bun fleet-launch.ts command --manifest <path> [--dry] [--json]   print the launch: a shell line (cd + env + argv), or JSON with the reasons
//   bun fleet-launch.ts pin-path --manifest <path>                    prepare the pin for a legacy wrapper and print its absolute path
//   bun fleet-launch.ts start   --manifest <path> [--replace] [--healthz-wait <s>] [--background-trust] [--json]
//   bun fleet-launch.ts stale   --keeper-pid <pid> --script <path>[,<path>…]   exit 1 + one line when the process started before a file changed
//   bun fleet-launch.ts compare [--manifest <path>]… [--only] [--json]   every manifest on this machine (--only: just these): `command --dry`
//                                                                      next to the live argv and the live env of the managed keys
//
// This file imports node builtins only: `compare` runs it as a single copied file on another machine. lanes-launch.ts is loaded at run time from
// the agent's plugin directory (see resolvePluginDir), so an agent on a plugin copy (chiron) gets that copy's lanes-launch.
//
// Where each piece of the launch comes from (a structured field first; today's claude_command as the fallback, so the manifests work unchanged):
//   binary       launch.claude_bin → claude_command's first word → "claude"
//   workspace    workspace_dir when it exists on this machine → the manifest's own directory (txmonster's manifests are copies that say /Users/btai/…)
//   --channels   launch.channels → claude_command's --channels → the plugins of the manifest's .channels; then launch-defaults.conf `channel` lines;
//                a plugin is listed once
//   flags        --disallowedTools: launch.disallowed_tools → claude_command → AskUserQuestion ExitPlanMode; --dangerously-skip-permissions:
//                launch.skip_permissions → on when claude_command has it or has no claude_command; then every other word of claude_command,
//                the launch-defaults.conf `arg` lines (what `$(fleet)` prints today; read here, so txmonster, which has no fleet script, gets them
//                too) and launch.extra_args
//   --model      exactly one: model_override → model → claude_command's --model → launch-defaults.conf's --model; read at every call
//   env          TELEGRAM_HTTP_PORT / DISCORD_HTTP_PORT / AGENT_INBOX_PORT (the manifest's .channels → claude_command's assignments),
//                DISABLE_AUTOUPDATER=1, telemetry with the endpoint at the telegram daemon's /v1/logs (launch.telemetry=false: none), claude_command's
//                other assignments, launch.env
//   account      the manifest name (or its directory name) selects ~/.claude/fleet-pins/<id>.json
//   session      chooseSession(): the main hooks and --resume / --session-id / --continue
//
// Order of the argv: binary, --channels…, --disallowedTools…, --dangerously-skip-permissions, other flags, --model, session args, the rest of the
// next-args file. Claude Code does not care about the order; `compare` reports an order-only difference as "same (order)".
//
// The optional manifest block (none of today's manifests has it; every field is optional):
//   "launch": { "claude_bin", "plugin_dir", "lanes": true|false, "lanes_agent", "channels": [...], "disallowed_tools": [...],
//               "skip_permissions", "extra_args": [...], "env": {...}, "telemetry", "machine_defaults", "next_args_file", "fresh_marker", "state_file" }

import { chmodSync, closeSync, copyFileSync, existsSync, fchmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'fs'
import { randomUUID } from 'crypto'
import { homedir, hostname, tmpdir } from 'os'
import { basename, dirname, join, resolve } from 'path'
import { fileURLToPath } from 'url'
import { spawn, spawnSync } from 'child_process'

export const SELF = fileURLToPath(import.meta.url)
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MODEL_OK = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]*$/
export const MARKETPLACE_PLUGIN = join('.claude', 'plugins', 'marketplaces', 'crab-labs-plugins', 'plugins', 'telegram-http')
export const CHANNEL_PLUGINS: Record<string, string> = {
  telegram: 'plugin:telegram-http@crab-labs-plugins', discord: 'plugin:discord-http@crab-labs-plugins', agent_inbox: 'plugin:agent-inbox@crab-labs-plugins',
}
export const DEFAULT_DISALLOWED = ['AskUserQuestion', 'ExitPlanMode']
export const PORT_ENV: Record<string, string> = { telegram: 'TELEGRAM_HTTP_PORT', discord: 'DISCORD_HTTP_PORT', agent_inbox: 'AGENT_INBOX_PORT' }
export const TELEMETRY_KEYS = ['CLAUDE_CODE_ENABLE_TELEMETRY', 'OTEL_METRICS_EXPORTER', 'OTEL_LOGS_EXPORTER', 'OTEL_EXPORTER_OTLP_LOGS_PROTOCOL', 'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT']
/** the env keys a launcher sets: the only ones `compare` reads from a live process (AGENT_INBOX_HTTP_PORT: the supervisor exports it; nothing reads it) */
export const MANAGED_ENV = [...Object.values(PORT_ENV), 'AGENT_INBOX_HTTP_PORT', 'DISABLE_AUTOUPDATER', ...TELEMETRY_KEYS]
const SECRETISH = /(TOKEN|SECRET|PASSW|API_KEY|PRIVATE|CREDENTIAL)/i
const SHELLS = new Set(['zsh', '-zsh', 'bash', '-bash', 'fish', 'sh', '-sh', 'dash', 'login'])

// ─── manifest ────────────────────────────────────────────────────────────────

export type LaunchFields = {
  claude_bin?: string; plugin_dir?: string; lanes?: boolean; lanes_agent?: string
  channels?: string[]; disallowed_tools?: string[]; skip_permissions?: boolean; extra_args?: string[]; env?: Record<string, string>
  telemetry?: boolean; machine_defaults?: boolean; next_args_file?: string; fresh_marker?: string; state_file?: string
}
export type Manifest = {
  name?: string; enabled?: boolean; managed_by?: string; tmux_session?: string; workspace_dir?: string; claude_command?: string
  channels?: Record<string, { http_port?: number | string; state_dir?: string } | undefined>
  model?: string; model_override?: string; startup_wait_secs?: number; launch?: LaunchFields
}

export function readManifest(path: string): Manifest {
  let text: string
  try { text = readFileSync(path, 'utf8') } catch (e) { throw new Error(`cannot read manifest ${path}: ${e instanceof Error ? e.message : e}`) }
  try { return JSON.parse(text) } catch (e) { throw new Error(`manifest ${path} is not JSON: ${e instanceof Error ? e.message : e}`) }
}

const agentId = (m: Manifest, path: string) => m.name || basename(dirname(path))

const launchHome = () => process.env.HOME || homedir()

export function pinFile(agent: string, home = launchHome()): string {
  if (!agent || basename(agent) !== agent || agent === '.' || agent === '..' || agent.includes('\0')) throw new Error('invalid agent id in manifest')
  return resolve(home, '.claude', 'fleet-pins', agent + '.json')
}

/** Publish a complete {} only if the name is free. An executor may replace the pin at any time. */
export function ensurePinFile(path: string): void {
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const st = lstatSync(dir)
  if (!st.isDirectory()) throw new Error(`pin directory is not a directory: ${dir}`)
  if ((st.mode & 0o777) !== 0o700) chmodSync(dir, 0o700)
  const existing = lstatSync(path, { throwIfNoEntry: false })
  if (existing) {
    if (!existing.isFile()) throw new Error(`pin is not a regular file: ${path}`)
    return
  }
  const tmp = join(dir, `.${randomUUID()}.tmp`)
  const fd = openSync(tmp, 'wx', 0o600)
  try {
    fchmodSync(fd, 0o600)
    writeFileSync(fd, '{}')
    // rename would overwrite a pin installed since the lstat. link is atomic and refuses to replace it.
    try { linkSync(tmp, path) } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e }
  } finally { closeSync(fd); unlinkSync(tmp) }
}

const missingManifestLogged = new Set<string>()

/** A lane name can be shorter than the manifest name. Use it only to disambiguate a shared workspace. */
export function prepareWorkspacePin(workspace: string, hint?: string, home = launchHome(), log: (s: string) => void = console.error): string | undefined {
  const dir = resolve(workspace)
  const files = manifestsIn(dir)
  const candidates = files.flatMap(path => {
    try {
      const m = readManifest(path)
      if (!m || typeof m !== 'object' || Array.isArray(m) || (m.name != null && typeof m.name !== 'string')) return []
      return [{ id: agentId(m, path), m }]
    } catch { return [] }
  })
  let selected = candidates
  if (files.length > 1) {
    selected = candidates.filter(c => hint && (c.id === hint || c.m.tmux_session === hint))
    if (!selected.length && hint) selected = candidates.filter(({ id, m }) => {
      if (id.replace(/^claude-/, '') === hint || m.launch?.lanes_agent === hint) return true
      try { return !!m.claude_command && parseClaudeCommand(m.claude_command).lanes?.agent === hint } catch { return false }
    })
  }
  const ids = new Set(selected.map(c => c.id))
  if (ids.size !== 1) {
    if (!missingManifestLogged.has(dir)) {
      const why = !files.length ? 'no manifest' : !candidates.length ? 'no readable manifest' : 'ambiguous manifests'
      log(`fleet-pins: ${why} in ${dir}; launching without an account pin`)
      missingManifestLogged.add(dir)
    }
    return
  }
  const path = pinFile(selected[0].id, home)
  ensurePinFile(path)
  return path
}

type Settings = Record<string, unknown>
const object = (value: unknown): value is Settings => !!value && typeof value === 'object' && !Array.isArray(value)

function settingsObject(path: string): Settings {
  // JSON.parse diagnostics can include the input. Only the file's purpose may escape to callers.
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (object(value)) return value
  } catch {}
  throw new Error('cannot read a valid Claude settings object')
}

function accountOverride(pin: string, dry: boolean): Settings | null {
  if (dry && !lstatSync(pin, { throwIfNoEntry: false })) return null
  if (!lstatSync(pin).isFile()) throw new Error('invalid Claude account file')
  const account = settingsObject(pin)
  if (!Object.keys(account).length) return null
  if (!object(account.env) || typeof account.env.CLAUDE_CODE_OAUTH_TOKEN !== 'string' || !account.env.CLAUDE_CODE_OAUTH_TOKEN)
    throw new Error('invalid Claude account settings')
  return account
}

function mergedPath(pin: string, kind: 'main' | 'lane'): string {
  return pin.slice(0, -'.json'.length) + '.' + kind + '.json'
}

/** Keep the complete base settings. Hook groups from a second settings source follow the original groups for each event. */
function withAccount(base: Settings, account: Settings): Settings {
  if (base.env !== undefined && !object(base.env)) throw new Error('invalid Claude settings env')
  const result = { ...base, env: { ...base.env as Settings, CLAUDE_CODE_OAUTH_TOKEN: (account.env as Settings).CLAUDE_CODE_OAUTH_TOKEN } }
  if (account.hooks === undefined) return result
  if (!object(account.hooks) || (base.hooks !== undefined && !object(base.hooks))) throw new Error('invalid Claude hooks')
  const hooks = { ...base.hooks as Settings }
  for (const [event, groups] of Object.entries(account.hooks)) {
    const previous = hooks[event] ?? []
    if (!Array.isArray(previous) || !Array.isArray(groups)) throw new Error('invalid Claude hook groups')
    hooks[event] = [...previous, ...groups]
  }
  return { ...result, hooks }
}

/** Publish one immutable-at-open settings snapshot with a private, same-directory rename. */
export function launchSettings(pin: string | undefined, kind: 'main' | 'lane', base?: string, dry = false,
  account = pin ? accountOverride(pin, dry) : undefined): string | undefined {
  if (!pin || !account) return base
  const path = mergedPath(pin, kind)
  if (!dry) {
    const settings = withAccount(base ? settingsObject(base) : {}, account)
    const tmp = join(dirname(pin), `.${randomUUID()}.tmp`)
    const fd = openSync(tmp, 'wx', 0o600)
    try {
      try {
        fchmodSync(fd, 0o600)
        writeFileSync(fd, JSON.stringify(settings))
      } finally { closeSync(fd) }
      renameSync(tmp, path)
    } finally { rmSync(tmp, { force: true }) }
  }
  return path
}

/** Helpers normally start without settings. When pinned, share the role's complete settings, including any generated hooks. */
export function helperSettings(pin: string | undefined, kind: 'main' | 'lane', lanesDir: string): string | undefined {
  if (!pin) return
  const account = accountOverride(pin, false)
  if (!account) return
  const source = join(lanesDir, kind + '-settings.json')
  return launchSettings(pin, kind, existsSync(source) ? source : undefined, false, account)
}

/** A keeper may already supply this pin. A different settings source cannot silently replace it. */
function withoutDuplicatePin(words: string[], pin: string): string[] {
  const out: string[] = []
  for (let i = 0; i < words.length; i++) {
    const word = words[i]
    if (word !== '--settings' && !word.startsWith('--settings=')) { out.push(word); continue }
    const value = word === '--settings' ? words[++i] : word.slice('--settings='.length)
    if (value !== pin) throw new Error('custom --settings conflicts with the manifest account pin')
  }
  return out
}

/** The session flags of both old and current lanes-launch copies start with their generated main-settings.json. */
export function mainPinArgs(sessionArgs: string[], pin: string, dry = false, account = accountOverride(pin, dry)): string[] {
  const [first, settings] = sessionArgs
  const base = first === '--settings' && settings && basename(settings) === 'main-settings.json' && dirname(settings) !== dirname(pin) ? settings : undefined
  const rest = withoutDuplicatePin(base ? sessionArgs.slice(2) : sessionArgs, pin)
  const selected = launchSettings(pin, 'main', base, dry, account)
  return selected ? ['--settings', selected, ...rest] : rest
}

/** The shell has already expanded the wrapper's manifest command (including lanes-launch and fleet suffixes). */
function wrapperCommand(pin: string, words: string[]): string {
  if (!words.length) throw new Error('wrapper command needs a Claude executable')
  const args: string[] = []
  const merged = mergedPath(pin, 'main')
  let base: string | undefined, prepared = false
  let position: number | undefined, inline = false
  for (let i = 0; i < words.length; i++) {
    const word = words[i]
    if (word !== '--settings' && !word.startsWith('--settings=')) { args.push(word); continue }
    const value = word === '--settings' ? words[++i] : word.slice('--settings='.length)
    if (!value) throw new Error('missing Claude settings path')
    if (value === pin || value === merged) {
      position ??= args.length
      if (value === merged) prepared = true
      continue
    }
    if (base && base !== value) throw new Error('wrapper has conflicting Claude settings')
    if (!base) { position = args.length; inline = word !== '--settings' }
    base = value
  }
  if (prepared && !base) {
    const original = join(process.env.LANES_DIR ?? join(process.cwd(), '.lanes'), 'main-settings.json')
    if (existsSync(original)) base = original
  }
  const selected = launchSettings(pin, 'main', base)
  if (selected) args.splice(position ?? args.length, 0, ...(inline ? ['--settings=' + selected] : ['--settings', selected]))
  // env also handles any leading NAME=value words in the manifest command.
  return ['env', ...args].map(shq).join(' ')
}

/** the tmux session; a manifest without one is not a tmux claude agent (Pattern C launchd bridges) */
export function sessionOf(m: Manifest, path: string): string {
  const s = (m.tmux_session ?? '').trim()
  if (!s || s === 'null') throw new Error(`${path}: no tmux_session${m.managed_by ? ` (managed_by ${m.managed_by})` : ''}: not a tmux Claude Code agent`)
  return s
}

const expandHome = (p: string, home: string) => (p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : p)
const isDir = (p: string) => { try { return statSync(p).isDirectory() } catch { return false } }

/** workspace_dir when it exists on this machine, else the manifest's own directory (txmonster's manifests are copies that say /Users/btai/…) */
export function workspaceOf(m: Manifest, manifestPath: string, home: string, notes: string[] = []): string {
  const w = m.workspace_dir ? expandHome(m.workspace_dir, home) : ''
  if (w && isDir(w)) return resolve(w)
  if (w) notes.push(`workspace_dir ${m.workspace_dir} is not on this machine; using the manifest's directory`)
  return resolve(dirname(manifestPath))
}

/** launch.state_file, else <workspace>/.fleet-launch/state.json (pane snapshots go next to it, in crashes/) */
export function stateFileOf(m: Manifest, workspace: string, home: string): string {
  return m.launch?.state_file ? expandHome(m.launch.state_file, home) : join(workspace, '.fleet-launch', 'state.json')
}
const readTrim = (p: string) => { try { return readFileSync(p, 'utf8').trim() } catch { return '' } }
const portOf = (v: unknown): number | undefined => { const n = Number(v); return Number.isInteger(n) && n > 0 && n < 65536 ? n : undefined }

// ─── claude_command (today's manifests) ──────────────────────────────────────

/** shell words: whitespace splits, quotes and backslashes group, a `$( … )` (balanced) stays one word with its `$(` and `)` */
export function shellWords(s: string): string[] {
  const out: string[] = []
  let cur = '', has = false, i = 0
  while (i < s.length) {
    const c = s[i]
    if (/\s/.test(c)) { if (has) { out.push(cur); cur = ''; has = false } i++; continue }
    has = true
    if (c === "'") {
      const j = s.indexOf("'", i + 1)
      if (j < 0) throw new Error(`unbalanced ' in: ${s}`)
      cur += s.slice(i + 1, j); i = j + 1; continue
    }
    if (c === '"') {
      let j = i + 1
      for (; j < s.length && s[j] !== '"'; j++) { if (s[j] === '\\' && j + 1 < s.length) j++; cur += s[j] }
      if (j >= s.length) throw new Error(`unbalanced " in: ${s}`)
      i = j + 1; continue
    }
    if (c === '\\' && i + 1 < s.length) { cur += s[i + 1]; i += 2; continue }
    if (c === '$' && s[i + 1] === '(') {
      let depth = 0, j = i + 1
      for (; j < s.length; j++) { if (s[j] === '(') depth++; else if (s[j] === ')' && --depth === 0) break }
      if (j >= s.length) throw new Error(`unbalanced $( in: ${s}`)
      cur += s.slice(i, j + 1); i = j + 1; continue
    }
    cur += c; i++
  }
  if (has) out.push(cur)
  return out
}

export type ParsedCommand = {
  env: [string, string][]                       // leading NAME=value words, in order
  bin?: string
  channels: string[]
  disallowed?: string[]                         // undefined: the flag is absent
  skipPermissions: boolean
  model?: string
  lanes?: { script: string; workspace?: string; agent?: string }   // the `$(bun …/lanes-launch.ts --workspace … --agent …)` word
  fleet: boolean                                // a `$(fleet)` / `$(…/fleet)` word
  extra: string[]                               // every other word, in order
  dropped: string[]                             // session flags (chooseSession owns them) and unknown `$( … )` words
}

const isOpt = (w: string) => w.length > 1 && w.startsWith('-')
const isSubst = (w: string) => w.startsWith('$(') && w.endsWith(')')

export function parseClaudeCommand(cmd: string): ParsedCommand {
  const w = shellWords(cmd)
  const p: ParsedCommand = { env: [], channels: [], skipPermissions: false, fleet: false, extra: [], dropped: [] }
  let i = 0
  for (; i < w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[i]); i++) { const k = w[i].indexOf('='); p.env.push([w[i].slice(0, k), w[i].slice(k + 1)]) }
  if (i < w.length && !isOpt(w[i]) && !isSubst(w[i])) p.bin = w[i++]
  const values = (): string[] => { const out: string[] = []; while (i < w.length && !isOpt(w[i]) && !isSubst(w[i])) out.push(w[i++]); return out }
  const one = (): string[] => (i < w.length && !isOpt(w[i]) && !isSubst(w[i]) ? [w[i++]] : [])
  while (i < w.length) {
    const t = w[i++]
    if (isSubst(t)) {
      const inner = shellWords(t.slice(2, -1))
      const s = inner.findIndex(x => /(^|\/)lanes-launch\.ts$/.test(x))
      if (s >= 0) {
        const after = (k: string) => { const j = inner.indexOf(k, s); return j >= 0 ? inner[j + 1] : undefined }
        p.lanes = { script: inner[s], workspace: after('--workspace'), agent: after('--agent') }
      } else if (inner.length && basename(inner[0]) === 'fleet') p.fleet = true
      else p.dropped.push(t)
      continue
    }
    const eq = t.startsWith('--') ? t.indexOf('=') : -1
    const flag = eq > 0 ? t.slice(0, eq) : t
    const inline = eq > 0 ? [t.slice(eq + 1)] : undefined
    switch (flag) {
      case '--channels': p.channels.push(...(inline ?? values())); break
      case '--disallowedTools': case '--disallowed-tools': p.disallowed = [...(p.disallowed ?? []), ...(inline ?? values())]; break
      case '--dangerously-skip-permissions': p.skipPermissions = true; break
      case '--model': p.model = (inline ?? one())[0]; break
      case '--continue': case '-c': case '--fork-session': p.dropped.push(t); break
      case '--resume': case '-r': case '--session-id': p.dropped.push(t, ...(inline ? [] : one())); break
      default: p.extra.push(t)
    }
  }
  return p
}

// ─── machine extras (what `$(fleet)` prints today) ───────────────────────────

export type MachineDefaults = { conf: string; used: boolean; why: string; channels: string[]; args: string[]; model?: string }

/** ~/.claude/launch-defaults.conf, read the way ~/.local/bin/fleet reads it: `#` to end of line is a comment; `channel X` → --channels X;
 *  `arg …` → those words verbatim; CLAUDE_LAUNCH_DEFAULTS=0 or an unreadable file → nothing. A --channels or --model inside an `arg` line is
 *  taken out of args (the channel list has no repeats; there is exactly one --model, and the manifest's beats this one). */
export function readMachineDefaults(home: string, env: NodeJS.ProcessEnv = process.env): MachineDefaults {
  const conf = join(home, '.claude', 'launch-defaults.conf')
  const none = (why: string): MachineDefaults => ({ conf, used: false, why, channels: [], args: [] })
  if ((env.CLAUDE_LAUNCH_DEFAULTS ?? '1') === '0') return none('CLAUDE_LAUNCH_DEFAULTS=0')
  let text: string
  try { text = readFileSync(conf, 'utf8') } catch { return none('no launch-defaults.conf') }
  const d: MachineDefaults = { conf, used: true, why: 'launch-defaults.conf', channels: [], args: [] }
  const raw: string[] = []
  for (const l of text.split('\n')) {
    const line = l.replace(/#.*/, '').trim()
    if (line.startsWith('channel ')) d.channels.push(...line.slice(8).trim().split(/\s+/))
    else if (line.startsWith('arg ')) raw.push(...line.slice(4).trim().split(/\s+/))
  }
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i], eq = t.startsWith('--') ? t.indexOf('=') : -1, flag = eq > 0 ? t.slice(0, eq) : t
    if (flag === '--model') { d.model = eq > 0 ? t.slice(eq + 1) : raw[++i]; continue }
    if (flag === '--channels') {
      if (eq > 0) d.channels.push(t.slice(eq + 1))
      else while (i + 1 < raw.length && !isOpt(raw[i + 1])) d.channels.push(raw[++i])
      continue
    }
    d.args.push(t)
  }
  return d
}

// ─── plugin directory, project directory ─────────────────────────────────────

/** the telegram-http plugin directory whose lanes-launch.ts this agent uses: launch.plugin_dir → the lanes-launch path in claude_command (when it
 *  exists on this machine) → the marketplace checkout → this file's own directory */
export function resolvePluginDir(m: Manifest, parsed: ParsedCommand | undefined, home: string, notes: string[]): { dir: string; source: string } {
  if (m.launch?.plugin_dir) return { dir: expandHome(m.launch.plugin_dir, home), source: 'manifest launch.plugin_dir' }
  if (parsed?.lanes) {
    const script = expandHome(parsed.lanes.script, home)
    if (existsSync(script)) return { dir: dirname(script), source: 'the lanes-launch path in claude_command' }
    notes.push(`claude_command's lanes-launch ${parsed.lanes.script} is not on this machine`)
  }
  const market = join(home, MARKETPLACE_PLUGIN)
  if (existsSync(join(market, 'lanes-launch.ts'))) return { dir: market, source: 'the marketplace checkout' }
  return { dir: dirname(SELF), source: "fleet-launch.ts's own directory" }
}

/** Claude Code's transcript directory for a workspace (the rule lanes-launch.ts projectDirOf uses: every non-alphanumeric character → '-') */
export function projectDir(workspace: string, home: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'projects', resolve(workspace).replace(/[^a-zA-Z0-9]/g, '-'))
}

// ─── session choice ──────────────────────────────────────────────────────────

export type SessionChoice = {
  source: 'lanes' | 'lanes-fallback' | 'next-args' | 'fresh-marker' | 'main-expected' | 'continue' | 'new'
  args: string[]                // --settings / --resume / --session-id / --continue
  extra: string[]               // the rest of the next-args file
  session_id?: string
  resume?: boolean
  why: string
  fallback: boolean             // lanes were on and lanes-launch failed
  warnings: string[]
  next_args?: { file: string; text: string; consumed: boolean }
  fresh_marker?: { file: string; consumed: boolean }
  lanes: { on: boolean; why_on: string; plugin_dir: string; agent: string; settings_would_change?: boolean; error?: string }
}

export type SessionInput = {
  workspace: string; home: string; env: NodeJS.ProcessEnv
  lanesOn: boolean; lanesWhy: string; pluginDir: string; lanesAgent: string
  nextArgsFile: string; freshMarker?: string; pin?: string
  dry: boolean                  // lanes-launch runs against a copy of the lanes files: nothing in the workspace is written
  consume: boolean              // take the keeper's next-args file and fresh marker (start only)
  newId?: () => string; now?: () => number
}

type LanesResult = { args: string[]; session_id: string; resume: boolean; why: string; settings: string; expected: string }
type LanesModule = { launchMain: (o: Record<string, unknown>) => LanesResult }

async function loadLanes(pluginDir: string): Promise<LanesModule> {
  const file = join(pluginDir, 'lanes-launch.ts')
  if (!existsSync(file)) throw new Error(`no lanes-launch.ts in ${pluginDir}`)
  const mod = await import(file)
  if (typeof mod.launchMain !== 'function') throw new Error(`${file} exports no launchMain`)
  return mod as LanesModule
}

/** lanes-launch's own choice, made against a temporary copy of the lanes files (LANES_DIR), mapped back to the real paths */
function dryLanes(mod: LanesModule, o: Record<string, unknown>, realDir: string): LanesResult & { settings_would_change: boolean } {
  const tmp = mkdtempSync(join(tmpdir(), 'fleet-launch-dry-'))
  try {
    mkdirSync(join(tmp, 'run'), { recursive: true })
    for (const f of ['main-expected', 'main-settings.json', join('run', 'fresh'), join('run', 'renew')]) {
      if (existsSync(join(realDir, f))) copyFileSync(join(realDir, f), join(tmp, f))
    }
    const prev = process.env.LANES_DIR
    process.env.LANES_DIR = tmp
    let r: LanesResult
    try { r = mod.launchMain(o) } finally { if (prev === undefined) delete process.env.LANES_DIR; else process.env.LANES_DIR = prev }
    const settings = join(realDir, 'main-settings.json')
    const change = readTrim(join(tmp, 'main-settings.json')) !== readTrim(settings)
    return { ...r, args: r.args.map(a => (a === r.settings ? settings : a)), settings, expected: join(realDir, 'main-expected'), settings_would_change: change }
  } finally { rmSync(tmp, { recursive: true, force: true }) }
}

/** the next-args file (`--resume <id>` in it is the session to start), the fresh marker, then:
 *   lanes on  → lanes-launch.ts (`--resume <id>` → its --session, the fresh marker → its --fresh). If it fails, the same order lanes-launch uses,
 *               without writing anything: the named session, run/renew, main-expected (--resume when its transcript exists, else --session-id), then
 *               --continue when a transcript exists; a new conversation only when there is none, and the reason is recorded (fallback + warning).
 *   lanes off → an explicit session flag in the next-args file; the fresh marker (a new conversation, on purpose); main-expected with a
 *               transcript (lanes were on once: --continue could land on a lane's transcript); --continue when a transcript exists; else new. */
export async function chooseSession(si: SessionInput): Promise<SessionChoice> {
  const now = si.now ?? Date.now
  const lanesDir = si.env.LANES_DIR ?? join(si.workspace, '.lanes')
  const proj = projectDir(si.workspace, si.home, si.env)
  const hasTranscript = (id: string) => existsSync(join(proj, `${id}.jsonl`))
  const anyTranscript = () => { try { return readdirSync(proj).some(f => f.endsWith('.jsonl')) } catch { return false } }
  const warnings: string[] = []
  const lanes: SessionChoice['lanes'] = { on: si.lanesOn, why_on: si.lanesWhy, plugin_dir: si.pluginDir, agent: si.lanesAgent }

  let extra: string[] = []
  let next: SessionChoice['next_args']
  if (existsSync(si.nextArgsFile)) {
    const text = readTrim(si.nextArgsFile).replace(/\s*\n\s*/g, ' ')
    extra = shellWords(text)
    if (si.pin) extra = withoutDuplicatePin(extra, si.pin)
    let consumed = false
    if (si.consume) {
      try { renameSync(si.nextArgsFile, `${si.nextArgsFile}.used.${Math.floor(now() / 1000)}`); consumed = true } catch {
        try { rmSync(si.nextArgsFile); consumed = true } catch {}
      }
    }
    next = { file: si.nextArgsFile, text, consumed }
    if (!text) warnings.push(`${si.nextArgsFile} is empty: ignored`)
  }
  let fresh: SessionChoice['fresh_marker']
  if (!next?.text && si.freshMarker && existsSync(si.freshMarker)) {
    let consumed = false
    if (si.consume) { try { rmSync(si.freshMarker); consumed = true } catch {} }
    fresh = { file: si.freshMarker, consumed }
  }
  let nextId: string | undefined
  for (let i = 0; i < extra.length; i++) {
    const t = extra[i]
    const id = t === '--resume' ? extra[i + 1] : t.startsWith('--resume=') ? t.slice(9) : undefined
    if (id && UUID.test(id)) { nextId = id; extra = [...extra.slice(0, i), ...extra.slice(t === '--resume' ? i + 2 : i + 1)]; break }
  }
  const sessionFlag = (w: string) => /^(--continue|-c|--resume|-r|--session-id|--fork-session)(=|$)/.test(w)
  const base = { extra, warnings, next_args: next, fresh_marker: fresh, lanes, fallback: false }

  if (si.lanesOn) {
    if (extra.some(sessionFlag)) { warnings.push(`lanes choose the session: dropped ${extra.filter(sessionFlag).join(' ')} from ${si.nextArgsFile}`); extra = dropSessionFlags(extra); base.extra = extra }
    const o: Record<string, unknown> = { workspace: si.workspace, agent: si.lanesAgent, session: nextId, fresh: !!fresh, home: si.home, pinManagedByFleet: true, ...(si.newId ? { newId: si.newId } : {}) }
    try {
      const mod = await loadLanes(si.pluginDir)
      const r = si.dry ? dryLanes(mod, o, lanesDir) : mod.launchMain(o)
      if (si.dry) lanes.settings_would_change = (r as ReturnType<typeof dryLanes>).settings_would_change
      return { ...base, source: 'lanes', args: r.args, session_id: r.session_id, resume: r.resume, why: `lanes-launch: ${r.why}` }
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e)
      lanes.error = err
      const settings = join(lanesDir, 'main-settings.json')
      const sArgs = existsSync(settings) ? ['--settings', settings] : []
      const byId = (id: string, which: string): SessionChoice => {
        const resume = hasTranscript(id)
        return { ...base, source: 'lanes-fallback', fallback: true, args: [...sArgs, resume ? '--resume' : '--session-id', id], session_id: id, resume,
          why: `lanes-launch failed (${err}); ${resume ? 'resuming' : 'starting under'} ${which} ${id}${sArgs.length ? ' with the last main-settings.json' : ''}` }
      }
      warnings.push(`lanes-launch failed: ${err}`)
      if (fresh) return { ...base, source: 'lanes-fallback', fallback: true, args: sArgs, why: `lanes-launch failed (${err}); the fresh marker asked for a new conversation` }
      if (nextId) return byId(nextId, `the session named in ${si.nextArgsFile}`)
      const renew = readTrim(join(lanesDir, 'run', 'renew'))
      if (UUID.test(renew)) return byId(renew, 'the /main renew session')
      const mid = readTrim(join(lanesDir, 'main-expected'))
      if (UUID.test(mid)) return byId(mid, 'the registered main (main-expected)')
      if (anyTranscript()) return { ...base, source: 'lanes-fallback', fallback: true, args: [...sArgs, '--continue'], why: `lanes-launch failed (${err}) and there is no main-expected: --continue (it can land on a lane's transcript)` }
      warnings.push('lanes-launch failed and there is no transcript at all: a new conversation')
      return { ...base, source: 'lanes-fallback', fallback: true, args: sArgs, why: `lanes-launch failed (${err}) and this workspace has no transcript: a new conversation` }
    }
  }

  if (nextId) {
    if (!hasTranscript(nextId)) warnings.push(`no transcript for ${nextId} (named in ${si.nextArgsFile})`)
    return { ...base, source: 'next-args', args: ['--resume', nextId], session_id: nextId, resume: true, why: `${si.nextArgsFile} names ${nextId}` }
  }
  if (extra.some(sessionFlag)) return { ...base, source: 'next-args', args: [], why: `${si.nextArgsFile} has its own session flag: ${extra.filter(sessionFlag).join(' ')}` }
  if (fresh) return { ...base, source: 'fresh-marker', args: [], why: `${si.freshMarker} asks for a new conversation` }
  const mid = readTrim(join(lanesDir, 'main-expected'))
  if (UUID.test(mid) && hasTranscript(mid)) return { ...base, source: 'main-expected', args: ['--resume', mid], session_id: mid, resume: true, why: 'lanes off; resuming the main by id (main-expected), not --continue (lane transcripts share the directory)' }
  if (anyTranscript()) return { ...base, source: 'continue', args: ['--continue'], resume: true, why: 'lanes off; the newest conversation in the workspace (--continue)' }
  return { ...base, source: 'new', args: [], why: 'no transcript in this workspace yet: a new conversation' }
}

function dropSessionFlags(words: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < words.length; i++) {
    const t = words[i]
    if (/^(--continue|-c|--fork-session)$/.test(t) || /^(--resume|--session-id)=/.test(t)) continue
    if (/^(--resume|-r|--session-id)$/.test(t)) { if (i + 1 < words.length && !isOpt(words[i + 1])) i++; continue }
    out.push(t)
  }
  return out
}

// ─── the launch ──────────────────────────────────────────────────────────────

export type LaunchPlan = {
  accountSettings?: { original?: string; merged: string }
  manifest: string; name: string; tmux_session: string; workspace: string; host: string; platform: string
  env: [string, string][]                     // ordered NAME=value
  argv: string[]
  model?: string; model_source?: string
  ports: { telegram?: number; discord?: number; agent_inbox?: number }
  plugin_dir: string; plugin_dir_source: string
  session: SessionChoice
  startup_wait_secs: number
  files: { next_args: string; fresh_marker?: string; state: string }
  machine_defaults: MachineDefaults
  notes: string[]                              // how a value was found when it was not a structured field, and anything odd
  dry: boolean
}

export type BuildOpts = { dry?: boolean; consume?: boolean; home?: string; env?: NodeJS.ProcessEnv; newId?: () => string; now?: () => number; host?: string; platform?: string }

export async function buildLaunch(manifestPath: string, o: BuildOpts = {}): Promise<LaunchPlan> {
  const home = o.home ?? launchHome()
  const env = o.env ?? process.env
  const path = resolve(manifestPath)
  const m = readManifest(path)
  const L = m.launch ?? {}
  const notes: string[] = []
  const tmux = sessionOf(m, path)
  const name = agentId(m, path)
  const pin = pinFile(name, home)
  const short = name.replace(/^claude-/, '')
  const parsed = m.claude_command ? parseClaudeCommand(m.claude_command) : undefined
  if (parsed?.dropped.length) notes.push(`dropped from claude_command: ${parsed.dropped.join(' ')}`)
  const cmdEnv = new Map(parsed?.env ?? [])

  const workspace = workspaceOf(m, path, home, notes)

  // ports
  const fromCmd = (k: string) => portOf(cmdEnv.get(k))
  const otelPort = portOf(cmdEnv.get('OTEL_EXPORTER_OTLP_LOGS_ENDPOINT')?.match(/:(\d+)\/v1\/logs/)?.[1])
  const ports: LaunchPlan['ports'] = {}
  const portFrom = (key: string, ...fallback: (number | undefined)[]) => {
    const p = portOf(m.channels?.[key]?.http_port)
    if (p) return p
    const f = fallback.find(Boolean)
    if (f) notes.push(`${key} port ${f} from claude_command (the manifest's .channels has none)`)
    return f
  }
  ports.telegram = portFrom('telegram', fromCmd('TELEGRAM_HTTP_PORT'), otelPort)
  ports.discord = portFrom('discord', fromCmd('DISCORD_HTTP_PORT'))
  ports.agent_inbox = portFrom('agent_inbox', fromCmd('AGENT_INBOX_PORT'), fromCmd('AGENT_INBOX_HTTP_PORT'))
  if (otelPort && ports.telegram && otelPort !== ports.telegram) notes.push(`claude_command's telemetry endpoint port ${otelPort} is not the telegram port ${ports.telegram}; using ${ports.telegram}`)
  for (const k of Object.keys(ports) as (keyof typeof ports)[]) if (ports[k] === undefined) delete ports[k]

  // machine extras
  const machine = L.machine_defaults === false ? { ...readMachineDefaults(home, { CLAUDE_LAUNCH_DEFAULTS: '0' }), why: 'manifest launch.machine_defaults=false' } : readMachineDefaults(home, env)

  // channels
  let channels: string[]
  if (L.channels?.length) channels = [...L.channels]
  else if (parsed?.channels.length) channels = [...parsed.channels]
  else channels = Object.keys(m.channels ?? {}).filter(k => CHANNEL_PLUGINS[k]).map(k => CHANNEL_PLUGINS[k])
  channels = [...new Set([...channels, ...machine.channels])]
  if (!channels.length) notes.push('no --channels at all')

  // model: exactly one
  let model: string | undefined, model_source: string | undefined
  for (const [src, v] of [['manifest model_override', m.model_override], ['manifest model', m.model], ['claude_command --model', parsed?.model], ['launch-defaults.conf --model', machine.model]] as const) {
    if (v === undefined || v === null || v === '') continue
    if (typeof v === 'string' && MODEL_OK.test(v)) { model = v; model_source = src; break }
    notes.push(`${src} ${JSON.stringify(v)} is not a model id: skipped`)
  }
  if (!model) notes.push('no model anywhere: Claude Code picks its own default (settings.json)')

  // lanes
  const lanesDir = env.LANES_DIR ?? join(workspace, '.lanes')
  const lanesFlag = existsSync(join(lanesDir, 'enabled'))
  const lanesOn = L.lanes ?? (lanesFlag || !!parsed?.lanes)
  const lanesWhy = L.lanes !== undefined ? `manifest launch.lanes=${L.lanes}` : lanesFlag ? '.lanes/enabled' : parsed?.lanes ? 'claude_command runs lanes-launch (the supervisor runs it without the .lanes/enabled gate)' : 'no .lanes/enabled'
  const plugin = resolvePluginDir(m, parsed, home, notes)
  let lanesAgent = L.lanes_agent ?? parsed?.lanes?.agent
  if (!lanesAgent) {
    try { const a = JSON.parse(readFileSync(join(lanesDir, 'main-settings.json'), 'utf8'))?.env?.LANES_AGENT; if (typeof a === 'string' && a) { lanesAgent = a; if (lanesOn) notes.push(`lanes agent "${a}" from the last .lanes/main-settings.json`) } } catch {}
  }
  lanesAgent ||= short

  // the keeper's files
  const channelBot = /channel-bot/.test(m.managed_by ?? '')
  const nextArgsFile = L.next_args_file ?? (channelBot ? '/tmp/channel-bot-next-args' : `/tmp/${short}-next-args`)
  const freshMarker = L.fresh_marker ?? (channelBot ? '/tmp/channel-bot-fresh' : undefined)
  const stateFile = stateFileOf(m, workspace, home)

  const extraArgs = withoutDuplicatePin([...(parsed?.extra ?? []), ...machine.args, ...(L.extra_args ?? [])], pin)
  if (!o.dry) ensurePinFile(pin)
  const account = accountOverride(pin, !!o.dry)
  const session = await chooseSession({
    workspace, home, env, lanesOn, lanesWhy, pluginDir: plugin.dir, lanesAgent, nextArgsFile, freshMarker, pin,
    dry: !!o.dry, consume: !!o.consume && !o.dry, newId: o.newId, now: o.now,
  })

  const originalSettings = session.args[0] === '--settings' ? session.args[1] : undefined
  session.args = mainPinArgs(session.args, pin, o.dry, account)

  // env
  const envOut = new Map<string, string>()
  for (const [k, key] of Object.entries(PORT_ENV)) { const p = ports[k as keyof typeof ports]; if (p) envOut.set(key, String(p)) }
  envOut.set('DISABLE_AUTOUPDATER', '1')
  if (L.telemetry !== false && ports.telegram) {
    envOut.set('CLAUDE_CODE_ENABLE_TELEMETRY', '1'); envOut.set('OTEL_METRICS_EXPORTER', 'none'); envOut.set('OTEL_LOGS_EXPORTER', 'otlp')
    envOut.set('OTEL_EXPORTER_OTLP_LOGS_PROTOCOL', 'http/json'); envOut.set('OTEL_EXPORTER_OTLP_LOGS_ENDPOINT', `http://127.0.0.1:${ports.telegram}/v1/logs`)
  }
  for (const [k, v] of cmdEnv) if (!MANAGED_ENV.includes(k)) envOut.set(k, v)
  for (const [k, v] of Object.entries(L.env ?? {})) { if (envOut.has(k) && envOut.get(k) !== String(v)) notes.push(`launch.env sets ${k}`); envOut.set(k, String(v)) }

  // argv
  const disallowed = L.disallowed_tools ?? parsed?.disallowed ?? DEFAULT_DISALLOWED
  const skip = L.skip_permissions ?? (parsed ? parsed.skipPermissions : true)
  const argv = [
    L.claude_bin ?? parsed?.bin ?? 'claude',
    ...channels.flatMap(c => ['--channels', c]),
    ...(disallowed.length ? ['--disallowedTools', ...disallowed] : []),
    ...(skip ? ['--dangerously-skip-permissions'] : []),
    ...extraArgs,
    ...(model ? ['--model', model] : []),
    ...session.args,
    ...session.extra,
  ]
  return {
    accountSettings: { original: originalSettings, merged: mergedPath(pin, 'main') },
    manifest: path, name, tmux_session: tmux, workspace, host: o.host ?? hostname(), platform: o.platform ?? process.platform,
    env: [...envOut], argv, model, model_source, ports, plugin_dir: plugin.dir, plugin_dir_source: plugin.source, session,
    startup_wait_secs: Number.isFinite(Number(m.startup_wait_secs)) && Number(m.startup_wait_secs) > 0 ? Number(m.startup_wait_secs) : 25,
    files: { next_args: nextArgsFile, ...(freshMarker ? { fresh_marker: freshMarker } : {}), state: stateFile }, machine_defaults: machine, notes, dry: !!o.dry,
  }
}

/** POSIX single quotes when a word needs them (safe in bash and an interactive zsh: no glob, no `!`, no `=` expansion) */
export function shq(s: string): string {
  return /^[A-Za-z0-9_\/.:@%+,-][A-Za-z0-9_\/.:@%+,=-]*$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`
}

/** the line a pane shell runs: cd <workspace> && NAME=value … <argv> */
export function shellLine(p: Pick<LaunchPlan, 'workspace' | 'env' | 'argv'>, mask = false): string {
  const env = p.env.map(([k, v]) => `${k}=${mask && SECRETISH.test(k) ? '***' : shq(v)}`)
  return `cd ${shq(p.workspace)} && ${[...env, ...p.argv.map(shq)].join(' ')}`
}

function maskedPlan(p: LaunchPlan): LaunchPlan { return { ...p, env: p.env.map(([k, v]) => [k, SECRETISH.test(k) ? '***' : v] as [string, string]) } }

export function describePlan(p: LaunchPlan): string[] {
  const s = p.session
  return [
    `${p.name}: tmux ${p.tmux_session}, workspace ${p.workspace}`,
    `model ${p.model ?? '(none)'}${p.model_source ? ` (${p.model_source})` : ''}`,
    `session ${s.source}: ${s.args.join(' ') || '(no session flag)'} — ${s.why}`,
    `lanes ${s.lanes.on ? 'on' : 'off'} (${s.lanes.why_on}); lanes-launch from ${p.plugin_dir} (${p.plugin_dir_source}); agent ${s.lanes.agent}${s.lanes.settings_would_change ? '; main-settings.json would change' : ''}`,
    `machine extras: ${p.machine_defaults.used ? `${p.machine_defaults.conf}${p.machine_defaults.channels.length ? ` channels ${p.machine_defaults.channels.join(' ')}` : ''}${p.machine_defaults.args.length ? ` args ${p.machine_defaults.args.join(' ')}` : ''}` : p.machine_defaults.why}`,
    ...s.warnings.map(w => `WARNING ${w}`),
    ...p.notes.map(n => `note ${n}`),
  ]
}

// ─── start ───────────────────────────────────────────────────────────────────

/** FLEET_LAUNCH_TMUX → tmux on PATH → the usual install places (a launchd job or a non-login ssh shell may lack /opt/homebrew/bin) */
export function tmuxBinary(env: NodeJS.ProcessEnv = process.env): string {
  if (env.FLEET_LAUNCH_TMUX) return env.FLEET_LAUNCH_TMUX
  for (const d of (env.PATH ?? '').split(':').filter(Boolean)) if (existsSync(join(d, 'tmux'))) return join(d, 'tmux')
  return ['/opt/homebrew/bin/tmux', '/usr/local/bin/tmux', '/usr/bin/tmux'].find(p => existsSync(p)) ?? 'tmux'
}

type RunResult = { code: number; stdout: string; stderr: string }
function run(bin: string, args: string[], env?: NodeJS.ProcessEnv): RunResult {
  const r = spawnSync(bin, args, { encoding: 'utf8', env: env ?? process.env, timeout: 15000 })
  return { code: r.status ?? (r.error ? 127 : 1), stdout: r.stdout ?? '', stderr: (r.stderr ?? '') + (r.error ? String(r.error.message) : '') }
}

export async function waitHealthz(port: number | undefined, maxSecs: number, sleep: (ms: number) => Promise<void>): Promise<{ ok: boolean; waited_s: number; last: string; skipped?: string }> {
  if (!port) return { ok: true, waited_s: 0, last: '', skipped: 'no telegram port' }
  const t0 = Date.now()
  let last = ''
  for (;;) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2000) })
      last = String(r.status)
      if (r.status === 200) return { ok: true, waited_s: Math.round((Date.now() - t0) / 1000), last }
    } catch (e) { last = e instanceof Error ? e.name : 'error' }
    if (Date.now() - t0 >= maxSecs * 1000) return { ok: false, waited_s: Math.round((Date.now() - t0) / 1000), last }
    await sleep(1000)
  }
}

export type TrustAction = { kind: 'none' } | { kind: 'digit'; digit: string } | { kind: 'enter' } | { kind: 'arrow' }

/** the "trust this folder" dialog, the supervisor's digit-safe way (supervisor.sh L668–706): CLI ≥ 2.1.259 highlights "No, exit" by default,
 *  so a blind Enter exits Claude Code. Press the digit on the "Yes, I trust this folder" line; else Enter only when the ❯ highlight is on it;
 *  else arrow down to it. */
export function trustAction(pane: string): TrustAction {
  if (!pane.includes('trust this folder')) return { kind: 'none' }
  const lines = pane.split('\n')
  const yes = lines.find(l => /[0-9]+\.\s.*trust this folder/.test(l))
  if (yes) return { kind: 'digit', digit: yes.match(/[0-9]+/)![0] }
  if (lines.some(l => l.includes('❯') && l.includes('trust this folder'))) return { kind: 'enter' }
  return { kind: 'arrow' }
}

export type TmuxIO = { capture: () => string | undefined; keys: (...keys: string[]) => void }

/** polls the pane every `everyMs` until `forMs` is over, the session is gone, or the dialog was answered once */
export async function trustWatch(io: TmuxIO, forMs: number, sleep: (ms: number) => Promise<void>, everyMs = 5000): Promise<{ seen: boolean; action?: string; gone?: boolean }> {
  const end = Date.now() + forMs
  while (Date.now() < end) {
    await sleep(everyMs)
    const pane = io.capture()
    if (pane === undefined) return { seen: false, gone: true }
    const a = trustAction(pane)
    if (a.kind === 'none') continue
    if (a.kind === 'digit') {
      io.keys(a.digit); await sleep(2000)
      if ((io.capture() ?? '').includes('trust this folder')) io.keys('Enter')
    } else if (a.kind === 'enter') io.keys('Enter')
    else {
      for (let i = 0; i < 3; i++) {
        io.keys('Down'); await sleep(1000)
        if ((io.capture() ?? '').split('\n').some(l => l.includes('❯') && l.includes('trust this folder'))) { io.keys('Enter'); break }
      }
    }
    return { seen: true, action: a.kind === 'digit' ? `pressed ${a.digit}` : a.kind }
  }
  return { seen: false }
}

export type StartOpts = BuildOpts & {
  replace?: boolean; healthzWaitSecs?: number; backgroundTrust?: boolean; snapshotDir?: string
  tmux?: string; sleep?: (ms: number) => Promise<void>; log?: (s: string) => void
  trustForMs?: number; trustEveryMs?: number    // default: watch startup_wait_secs + 30 s, every 5 s (the supervisor's 6 polls after startup_wait)
}
export type StartResult = { ok: boolean; reason?: string; plan?: LaunchPlan; state_file?: string; snapshot?: string; healthz?: Awaited<ReturnType<typeof waitHealthz>>; trust?: unknown }

function writeJsonAtomic(file: string, data: unknown): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2) + '\n', { mode: 0o644 })
  renameSync(`${file}.tmp`, file)
}

/** the state a keeper reads after a start: when, what, and why this session (managed env values only; other env names without values) */
export function startState(p: LaunchPlan, extra: Record<string, unknown>): Record<string, unknown> {
  let mtime: string | undefined
  try { mtime = statSync(SELF).mtime.toISOString() } catch {}
  const now = new Date()
  return {
    version: 1, name: p.name, manifest: p.manifest, tmux_session: p.tmux_session, workspace: p.workspace, host: p.host, platform: p.platform,
    started_at: now.toISOString(), started_epoch: Math.floor(now.getTime() / 1000),
    launcher: { file: SELF, mtime, pid: process.pid },
    argv: p.argv, env: Object.fromEntries(p.env.filter(([k]) => MANAGED_ENV.includes(k))), env_names: p.env.map(([k]) => k),
    model: p.model ?? null, model_source: p.model_source ?? null, plugin_dir: p.plugin_dir,
    session: { source: p.session.source, why: p.session.why, session_id: p.session.session_id ?? null, resume: p.session.resume ?? null, fallback: p.session.fallback, warnings: p.session.warnings },
    notes: p.notes, ...extra,
  }
}

/** Build the launch for real (takes the next-args file and fresh marker; lanes-launch writes), replace the old session,
 *  wait for the telegram daemon's /healthz, start the TUI the platform's way, write the state file, answer the trust dialog */
export async function startAgent(manifestPath: string, o: StartOpts = {}): Promise<StartResult> {
  const platform = o.platform ?? process.platform
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)))
  const log = o.log ?? ((s: string) => process.stderr.write(`fleet-launch: ${s}\n`))
  const tmuxBin = o.tmux ?? tmuxBinary()
  const tm = (...args: string[]) => run(tmuxBin, args)
  const path = resolve(manifestPath)
  const m = readManifest(path)
  const session = sessionOf(m, path)
  const name = agentId(m, path)
  let snapshot: string | undefined

  const hasSession = tm('has-session', '-t', `=${session}`).code === 0
  if (hasSession) {
    const cmd = tm('list-panes', '-t', `=${session}:`, '-F', '#{pane_current_command}').stdout.split('\n')[0]?.trim() ?? ''
    if (!SHELLS.has(cmd) && !o.replace) return { ok: false, reason: `tmux session ${session} is running ${cmd || 'something'}; pass --replace to restart it` }
  }
  // Validate the settings and prepare the pin and hooks before replacing a running pane.
  const plan = await buildLaunch(path, { ...o, dry: false, consume: true, platform })
  if (hasSession) {
    const dir = o.snapshotDir ?? join(dirname(plan.files.state), 'crashes')
    try {
      mkdirSync(dir, { recursive: true })
      const pane = tm('capture-pane', '-pt', `=${session}:`, '-S', '-5000')
      if (pane.code === 0) {
        snapshot = join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}.log`)
        writeFileSync(snapshot, pane.stdout)
        const old = readdirSync(dir).filter(f => f.endsWith('.log')).sort().reverse().slice(10)
        for (const f of old) rmSync(join(dir, f), { force: true })
      }
    } catch (e) { log(`${name}: pane snapshot failed: ${e instanceof Error ? e.message : e}`) }
    tm('kill-session', '-t', `=${session}`)
    await sleep(1000)
  }

  for (const l of describePlan(plan)) log(l)
  const line = shellLine(plan)
  const wait = o.healthzWaitSecs ?? (Number(process.env.FLEET_LAUNCH_HEALTHZ_WAIT) || 120)
  let healthz: Awaited<ReturnType<typeof waitHealthz>>
  if (platform === 'darwin') {
    // an interactive pane shell, then the line typed into it (the supervisor's way: the TUI's parent is the pane's zsh)
    const r = tm('new-session', '-d', '-s', session, '-c', plan.workspace)
    if (r.code !== 0) return { ok: false, reason: `tmux new-session failed: ${r.stderr.trim()}`, plan }
    await sleep(2000)
    healthz = await waitHealthz(plan.ports.telegram, wait, sleep)
    tm('send-keys', '-t', `=${session}:`, '-l', line)
    tm('send-keys', '-t', `=${session}:`, 'Enter')
  } else {
    // the session's own command, as argv (tmux runs it without another shell): no quoting layer for a next-args value to break
    healthz = await waitHealthz(plan.ports.telegram, wait, sleep)
    const r = tm('new-session', '-d', '-s', session, '-x', '200', '-y', '50', '-c', plan.workspace, 'bash', '-lc', line)
    if (r.code !== 0) return { ok: false, reason: `tmux new-session failed: ${r.stderr.trim()}`, plan, healthz }
  }
  log(`${plan.name}: started in tmux ${session}${healthz.skipped ? '' : healthz.ok ? ` (daemon :${plan.ports.telegram} healthz 200 after ${healthz.waited_s}s)` : ` (daemon :${plan.ports.telegram} healthz not 200 after ${healthz.waited_s}s, last ${healthz.last || 'no answer'}: started anyway)`}`)
  const state = startState(plan, { healthz, snapshot: snapshot ?? null, trust: null })
  writeJsonAtomic(plan.files.state, state)

  const forMs = o.trustForMs ?? (plan.startup_wait_secs + 30) * 1000
  let trust: unknown
  if (o.backgroundTrust) {
    const child = spawn(process.execPath, [SELF, 'trust-watch', '--session', session, '--for', String(Math.round(forMs / 1000)), '--state', plan.files.state], { detached: true, stdio: 'ignore', env: process.env })
    child.unref()
    trust = { background_pid: child.pid }
  } else {
    trust = await trustWatch(tmuxIO(tmuxBin, session), forMs, sleep, o.trustEveryMs)
    if ((trust as { seen: boolean }).seen) log(`${plan.name}: trust prompt answered (${(trust as { action?: string }).action})`)
  }
  writeJsonAtomic(plan.files.state, { ...state, trust })
  return { ok: true, plan, state_file: plan.files.state, snapshot, healthz, trust }
}

function tmuxIO(tmuxBin: string, session: string): TmuxIO {
  return {
    capture: () => { const r = run(tmuxBin, ['capture-pane', '-pt', `=${session}:`]); return r.code === 0 ? r.stdout : undefined },
    keys: (...keys: string[]) => { run(tmuxBin, ['send-keys', '-t', `=${session}:`, ...keys]) },
  }
}

// ─── stale ───────────────────────────────────────────────────────────────────

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** `ps -o lstart=` in the C locale ("Thu Dec  3 01:31:47 2026", local time) → epoch seconds */
export function parseLstart(s: string): number | undefined {
  const x = s.trim().match(/^\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})\s+(\d{4})$/)
  if (!x) return undefined
  const mon = MONTHS.indexOf(x[1])
  if (mon < 0) return undefined
  return Math.floor(new Date(+x[6], mon, +x[2], +x[3], +x[4], +x[5]).getTime() / 1000)
}

// This launcher is copied on its own. Cache just the resolved name that ps needs for each runtime TZ.
const psTimeZones = new Map<string | undefined, string>()

/** a process's start, epoch seconds: Linux /proc/<pid>/stat field 22 + btime; else (or if that fails) `ps -o lstart=` with LC_ALL=C */
export function processStartEpoch(pid: number, platform: string = process.platform): number | undefined {
  if (platform === 'linux') {
    try {
      const st = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const fields = st.slice(st.lastIndexOf(')') + 2).split(' ')   // fields from 3 on
      const ticks = Number(fields[19])                                  // field 22: starttime, clock ticks after boot
      const btime = Number(readFileSync('/proc/stat', 'utf8').match(/^btime (\d+)$/m)?.[1])
      const hz = Number(run('getconf', ['CLK_TCK']).stdout.trim()) || 100
      if (Number.isFinite(ticks) && btime) return Math.floor(btime + ticks / hz)
    } catch {}
  }
  // ps prints local time in its TZ and parseLstart reads it in this runtime's: give ps this runtime's zone (bun test runs in UTC)
  const key = process.env.TZ
  let tz = psTimeZones.get(key)
  if (!tz) {
    try {
      tz = Intl.DateTimeFormat().resolvedOptions().timeZone
      psTimeZones.set(key, tz)
    } catch {}
  }
  const r = run('ps', ['-o', 'lstart=', '-p', String(pid)], { ...process.env, LC_ALL: 'C', LANG: 'C', ...(tz ? { TZ: tz } : {}) })
  return r.code === 0 ? parseLstart(r.stdout) : undefined
}

const fmt = (epoch: number) => {
  const d = new Date(epoch * 1000), off = -d.getTimezoneOffset(), pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${off >= 0 ? '+' : '-'}${pad(Math.floor(Math.abs(off) / 60))}${pad(Math.abs(off) % 60)}`
}

/** exit 0: the process started after every file's last change; 1: it started before one of them changed (it runs old code); 2: cannot tell.
 *  Whole seconds: a file changed in the second the process started counts as older. */
export function staleCheck(pid: number, files: string[], startEpoch?: number): { code: 0 | 1 | 2; line: string } {
  const start = startEpoch ?? processStartEpoch(pid)
  if (start === undefined) return { code: 2, line: `cannot tell: no start time for pid ${pid} (not running?)` }
  if (!files.length) return { code: 2, line: 'cannot tell: no --script given' }
  const newer: string[] = []
  for (const f of files) {
    let mt: number
    try { mt = Math.floor(statSync(f).mtimeMs / 1000) } catch { return { code: 2, line: `cannot tell: cannot stat ${f}` } }
    if (mt > start) newer.push(`${f} changed ${fmt(mt)}`)
  }
  if (newer.length) return { code: 1, line: `stale: pid ${pid} started ${fmt(start)}, before ${newer.join('; ')}` }
  return { code: 0, line: `ok: pid ${pid} started ${fmt(start)}, after every listed file (${files.length})` }
}

// ─── compare ─────────────────────────────────────────────────────────────────

/** one group per option: the option and the words after it (`--opt=v` → `--opt v`); argv[0] is not included */
export function argvGroups(argv: string[]): string[] {
  const out: string[] = []
  let cur: string[] | null = null
  for (const t of argv.slice(1)) {
    if (isOpt(t)) {
      if (cur) out.push(cur.join(' '))
      const eq = t.startsWith('--') ? t.indexOf('=') : -1
      cur = eq > 0 ? [t.slice(0, eq), t.slice(eq + 1)] : [t]
    } else if (cur) cur.push(t)
    else out.push(t)
  }
  if (cur) out.push(cur.join(' '))
  return out
}

export const PIN_NEXT_START = 'same except --settings (takes effect at next start)'
export type ArgvVerdict = 'same' | 'same (order)' | typeof PIN_NEXT_START | 'session only' | 'differs'

function multisetMinus(a: string[], b: string[]): string[] {
  const left = [...b], out: string[] = []
  for (const x of a) { const i = left.indexOf(x); if (i >= 0) left.splice(i, 1); else out.push(x) }
  return out
}

/** same: token for token. same (order): the same options and values in another order. session only: everything else is the same and only the
 *  --resume/--session-id id differs (a --resume X vs --session-id X for the same id is no difference: the transcript appeared after the start). */
export function compareArgv(newArgv: string[], liveArgv: string[], settings?: LaunchPlan['accountSettings']): { verdict: ArgvVerdict; only_new: string[]; only_live: string[]; notes: string[] } {
  const a = newArgv.join(' ').split(/\s+/).filter(Boolean), b = liveArgv.join(' ').split(/\s+/).filter(Boolean)
  const notes: string[] = []
  if (a.join(' ') === b.join(' ')) return { verdict: 'same', only_new: [], only_live: [], notes }
  const normalize = (group: string) => settings?.original && group === `--settings ${settings.merged}` ? `--settings ${settings.original}` : group
  const ga = argvGroups(a).map(normalize), gb = argvGroups(b).map(normalize)
  let onlyNew = multisetMinus(ga, gb), onlyLive = multisetMinus(gb, ga)
  if (a[0] !== b[0]) { onlyNew.unshift(`(binary) ${a[0]}`); onlyLive.unshift(`(binary) ${b[0]}`) }
  const sess = /^(--resume|--session-id) (\S+)$/
  const sn = onlyNew.find(g => sess.test(g)), sl = onlyLive.find(g => sess.test(g))
  if (sn && sl && sn.match(sess)![2] === sl.match(sess)![2]) {
    notes.push(`same session ${sn.match(sess)![2]}: ${sl.split(' ')[0]} at launch, ${sn.split(' ')[0]} now`)
    onlyNew = onlyNew.filter(g => g !== sn); onlyLive = onlyLive.filter(g => g !== sl)
  }
  if (!settings?.original && settings && !onlyNew.length && onlyLive.length === 1 && onlyLive[0] === `--settings ${settings.merged}`) {
    return { verdict: PIN_NEXT_START, only_new: onlyNew, only_live: onlyLive, notes }
  }
  if (!onlyNew.length && !onlyLive.length) return { verdict: 'same (order)', only_new: [], only_live: [], notes }
  const pins = onlyNew.filter(g => /^--settings .*\/\.claude\/fleet-pins\/[^/]+\.json$/.test(g))
  if (pins.length === 1 && !gb.some(g => g === pins[0])) {
    const other = onlyNew.filter(g => g !== pins[0])
    if (!other.length && !onlyLive.length) {
      return { verdict: PIN_NEXT_START, only_new: onlyNew, only_live: onlyLive, notes }
    }
  }
  const isSess = (g: string) => sess.test(g)
  if (onlyNew.every(isSess) && onlyLive.every(isSess)) return { verdict: 'session only', only_new: onlyNew, only_live: onlyLive, notes }
  return { verdict: 'differs', only_new: onlyNew, only_live: onlyLive, notes }
}

/** the managed env keys of a live process (macOS `ps -E`, Linux /proc/<pid>/environ); other keys are never kept past this filter.
 *  undefined: not readable (macOS shows no env for Apple's own binaries; claude and bun are fine). */
export function liveManagedEnv(pid: number, platform: string = process.platform): Record<string, string> | undefined {
  const out: Record<string, string> = {}
  if (platform === 'linux') {
    try {
      for (const kv of readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')) {
        const k = kv.slice(0, kv.indexOf('='))
        if (MANAGED_ENV.includes(k)) out[k] = kv.slice(k.length + 1)
      }
      return out
    } catch { return undefined }
  }
  const args = run('ps', ['-ww', '-o', 'command=', '-p', String(pid)]).stdout.replace(/\n$/, '')
  const withEnv = run('ps', ['-ww', '-E', '-o', 'command=', '-p', String(pid)]).stdout.replace(/\n$/, '')
  if (!withEnv.startsWith(args) || withEnv.length === args.length) return undefined
  const tail = ' ' + withEnv.slice(args.length)
  for (const k of MANAGED_ENV) { const x = tail.match(new RegExp(` ${k}=(\\S*)`)); if (x) out[k] = x[1] }
  return out
}

export function compareEnv(newEnv: [string, string][], live: Record<string, string>): { same: boolean; diffs: string[] } {
  const want = Object.fromEntries(newEnv.filter(([k]) => MANAGED_ENV.includes(k)))
  const diffs: string[] = []
  for (const k of MANAGED_ENV) {
    if (want[k] === live[k]) continue
    if (live[k] === undefined) diffs.push(`+${k}=${want[k]}`)
    else if (want[k] === undefined) diffs.push(`-${k}=${live[k]}`)
    else diffs.push(`${k}: ${live[k]} → ${want[k]}`)
  }
  return { same: !diffs.length, diffs }
}

type Proc = { pid: number; ppid: number; args: string }
export function processTable(): Map<number, Proc> {
  const t = new Map<number, Proc>()
  const r = run('ps', ['-A', '-ww', '-o', 'pid=,ppid=,args='], { ...process.env, LC_ALL: 'C' })
  for (const l of r.stdout.split('\n')) {
    const x = l.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)
    if (x) t.set(+x[1], { pid: +x[1], ppid: +x[2], args: x[3] })
  }
  return t
}

/** the claude process of a pane: the pane process itself (Linux, tmux runs it) or its nearest descendant whose argv[0] is claude, at most two
 *  levels down (macOS: the pane's zsh → claude); the shallowest wins, so a claude that the TUI itself started is never taken for it */
export function findClaude(panePid: number, table: Map<number, Proc>): Proc | undefined {
  const isClaude = (p: Proc) => basename(p.args.split(/\s+/)[0] ?? '') === 'claude'
  let level = [panePid]
  for (let depth = 0; depth < 3 && level.length; depth++) {
    for (const pid of level) { const p = table.get(pid); if (p && isClaude(p)) return p }
    level = [...table.values()].filter(p => level.includes(p.ppid)).map(p => p.pid)
  }
  return undefined
}

type Pane = { session: string; pid: number; cmd: string; path: string }
// a printable separator: outside a UTF-8 locale (a bare launchd or ssh env) tmux prints a tab in -F output as "_"
const PANE_SEP = '|fl|'
function listPanes(tmuxBin: string): Pane[] {
  const r = run(tmuxBin, ['list-panes', '-a', '-F', ['#{session_name}', '#{pane_pid}', '#{pane_current_command}', '#{pane_current_path}'].join(PANE_SEP)])
  if (r.code !== 0) {
    if (/no server running|error connecting/i.test(r.stderr)) return []
    throw new Error(`${tmuxBin} list-panes failed (exit ${r.code}): ${r.stderr.trim() || 'no output'}`)   // never "no agents" because tmux is missing
  }
  const seen = new Set<string>(), out: Pane[] = []
  for (const l of r.stdout.split('\n')) {
    const [session, pid, cmd, path] = l.split(PANE_SEP)
    if (!session || seen.has(session)) continue
    seen.add(session); out.push({ session, pid: Number(pid), cmd: cmd ?? '', path: path ?? '' })
  }
  return out
}

const MANIFEST_NAME = /^\.cc-agent[^/]*\.json$/
function manifestsIn(dir: string): string[] {
  try { return readdirSync(dir).filter(f => MANIFEST_NAME.test(f)).map(f => join(dir, f)) } catch { return [] }
}

/** the supervisor's roots (~/cc-workspaces/*, ~/.claude/workspace-*, ~/codex-tg-bridge, extra-manifest-paths.txt), every live pane's directory,
 *  and the paths given; deduplicated by real path */
export function discoverManifests(home: string, given: string[], paneDirs: string[]): string[] {
  const found: string[] = [...given]
  for (const root of [join(home, 'cc-workspaces'), join(home, 'codex-tg-bridge')]) {
    found.push(...manifestsIn(root))
    try { for (const d of readdirSync(root)) if (isDir(join(root, d))) found.push(...manifestsIn(join(root, d))) } catch {}
  }
  try { for (const d of readdirSync(join(home, '.claude'))) if (d.startsWith('workspace-')) found.push(...manifestsIn(join(home, '.claude', d))) } catch {}
  for (const l of readTrim(join(home, '.claude', 'agent-supervisor', 'extra-manifest-paths.txt')).split('\n')) {
    const p = l.replace(/#.*/, '').trim()
    if (!p) continue
    if (isDir(p)) found.push(...manifestsIn(p)); else if (existsSync(p)) found.push(p)
  }
  for (const d of paneDirs) found.push(...manifestsIn(d))
  const seen = new Set<string>(), out: string[] = []
  for (const f of found) { let rp: string; try { rp = realpathSync(f) } catch { continue } if (!seen.has(rp)) { seen.add(rp); out.push(rp) } }
  return out
}

export type CompareRow = {
  name: string; manifest?: string; tmux_session?: string; status: ArgvVerdict | 'not running' | 'no claude in pane' | 'no manifest' | 'skipped' | 'error'
  pid?: number; started?: string; new_argv?: string[]; live_argv?: string[]; only_new?: string[]; only_live?: string[]
  env?: { same: boolean; diffs: string[] } | 'unreadable'; session?: string; notes: string[]
}

/** only: compare just the given manifests (no discovery, no rows for other panes) */
export async function compareAll(o: { home?: string; manifests?: string[]; only?: boolean; tmux?: string; platform?: string } = {}): Promise<CompareRow[]> {
  const home = o.home ?? launchHome()
  const platform = o.platform ?? process.platform
  const tmuxBin = o.tmux ?? tmuxBinary()
  const panes = listPanes(tmuxBin)
  const table = processTable()
  const bySession = new Map(panes.map(p => [p.session, p]))
  const rows: CompareRow[] = []
  const covered = new Set<string>()
  const manifests = o.only ? (o.manifests ?? []) : discoverManifests(home, o.manifests ?? [], panes.map(p => p.path).filter(Boolean))
  for (const mf of manifests) {
    let m: Manifest
    try { m = readManifest(mf) } catch (e) { rows.push({ name: basename(dirname(mf)), manifest: mf, status: 'error', notes: [String(e instanceof Error ? e.message : e)] }); continue }
    const name = agentId(m, mf)
    const tmux = (m.tmux_session ?? '').trim()
    if (!tmux) { rows.push({ name, manifest: mf, status: 'skipped', notes: [`no tmux_session${m.managed_by ? ` (managed_by ${m.managed_by})` : ''}`] }); continue }
    covered.add(tmux)
    const pane = bySession.get(tmux)
    if (!pane) { rows.push({ name, manifest: mf, tmux_session: tmux, status: 'not running', notes: [`enabled=${m.enabled}`] }); continue }
    const proc = findClaude(pane.pid, table)
    if (!proc) { rows.push({ name, manifest: mf, tmux_session: tmux, status: 'no claude in pane', notes: [`pane runs ${pane.cmd}`] }); continue }
    let plan: LaunchPlan
    try { plan = await buildLaunch(mf, { dry: true, home, platform }) } catch (e) {
      rows.push({ name, manifest: mf, tmux_session: tmux, pid: proc.pid, status: 'error', live_argv: proc.args.split(/\s+/), notes: [String(e instanceof Error ? e.message : e)] }); continue
    }
    const live = proc.args.split(/\s+/).filter(Boolean)
    const v = compareArgv(plan.argv, live, plan.accountSettings)
    const le = liveManagedEnv(proc.pid, platform)
    const start = processStartEpoch(proc.pid, platform)
    rows.push({
      name, manifest: mf, tmux_session: tmux, pid: proc.pid, started: start ? fmt(start) : undefined, status: v.verdict,
      new_argv: plan.argv, live_argv: live, only_new: v.only_new, only_live: v.only_live,
      env: le ? compareEnv(plan.env, le) : 'unreadable', session: `${plan.session.source}: ${plan.session.why}`,
      notes: [...v.notes, ...plan.session.warnings.map(w => `WARNING ${w}`), ...plan.notes, ...(plan.session.lanes.settings_would_change ? ['lanes-launch would rewrite .lanes/main-settings.json (the hooks point elsewhere now)'] : [])],
    })
  }
  for (const p of o.only ? [] : panes) {
    if (covered.has(p.session)) continue
    const proc = findClaude(p.pid, table)
    if (!proc) continue
    const start = processStartEpoch(proc.pid, platform)
    const notes = [`pane directory ${p.path}`]
    for (const mf of manifestsIn(p.path)) {
      try { const t = readManifest(mf).tmux_session; notes.push(`${mf} is there but names tmux session ${JSON.stringify(t ?? null)}, not ${p.session}`) } catch {}
    }
    rows.push({ name: p.session, tmux_session: p.session, pid: proc.pid, started: start ? fmt(start) : undefined, status: 'no manifest', live_argv: proc.args.split(/\s+/), notes })
  }
  return rows
}

export function formatCompare(rows: CompareRow[], host = hostname()): string {
  const out: string[] = [`fleet-launch compare on ${host} (${process.platform}), ${fmt(Math.floor(Date.now() / 1000))}`, '']
  for (const r of rows) {
    out.push(`[${r.status}] ${r.name}${r.tmux_session ? `  tmux=${r.tmux_session}` : ''}${r.pid ? `  pid=${r.pid}` : ''}${r.started ? `  started ${r.started}` : ''}`)
    if (r.new_argv) out.push(`  new : ${r.new_argv.join(' ')}`)
    if (r.live_argv) out.push(`  live: ${r.live_argv.join(' ')}`)
    if (r.only_new?.length) out.push(`  only new : ${r.only_new.join(' | ')}`)
    if (r.only_live?.length) out.push(`  only live: ${r.only_live.join(' | ')}`)
    if (r.env) out.push(`  env : ${r.env === 'unreadable' ? 'unreadable' : r.env.same ? 'same' : r.env.diffs.join(', ')}`)
    if (r.session) out.push(`  session: ${r.session}`)
    for (const n of r.notes) out.push(`  note: ${n}`)
  }
  const count = (s: string) => rows.filter(r => r.status === s).length
  const live = rows.filter(r => ['same', 'same (order)', PIN_NEXT_START, 'session only', 'differs', 'error'].includes(r.status) && r.pid)
  const envDiff = rows.filter(r => r.env && r.env !== 'unreadable' && !r.env.same).length
  out.push('', `summary: ${live.length} live with a manifest: same ${count('same')}, same (order) ${count('same (order)')}, pin at next start ${count(PIN_NEXT_START)}, session only ${count('session only')}, differs ${count('differs')}, error ${count('error')}; env differs ${envDiff}; no manifest ${count('no manifest')}; not running ${count('not running')}; skipped ${count('skipped')}`)
  return out.join('\n')
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

const USAGE = `usage:
  bun fleet-launch.ts command --manifest <path> [--dry] [--json]
  bun fleet-launch.ts pin-path --manifest <path>
  bun fleet-launch.ts wrapper-command --manifest <path> -- <expanded Claude command>
  bun fleet-launch.ts start   --manifest <path> [--replace] [--healthz-wait <s>] [--background-trust] [--snapshot-dir <dir>] [--json]
  bun fleet-launch.ts stale   --keeper-pid <pid> --script <path>[,<path>…]
  bun fleet-launch.ts compare [--manifest <path>]… [--only] [--json]`

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv
  const val = (k: string) => { const i = rest.indexOf(k); return i >= 0 ? rest[i + 1] : undefined }
  const all = (k: string) => rest.flatMap((x, i) => (x === k && rest[i + 1] ? [rest[i + 1]] : []))
  const has = (k: string) => rest.includes(k)
  const out = (s: string) => process.stdout.write(s + '\n')
  const err = (s: string) => process.stderr.write(`fleet-launch: ${s}\n`)
  try {
    switch (cmd) {
      case 'wrapper-command': {
        const mf = val('--manifest'), split = argv.indexOf('--')
        if (!mf || split < 0) throw new Error('wrapper-command needs --manifest and -- command')
        const path = resolve(mf), pin = pinFile(agentId(readManifest(path), path))
        ensurePinFile(pin)
        out(wrapperCommand(pin, argv.slice(split + 1)))
        return 0
      }
      case 'pin-path': {
        const mf = val('--manifest'); if (!mf) { err('pin-path needs --manifest <path>'); return 2 }
        const path = resolve(mf), pin = pinFile(agentId(readManifest(path), path))
        ensurePinFile(pin)
        out(pin)
        return 0
      }
      case 'command': {
        const mf = val('--manifest'); if (!mf) { err('command needs --manifest <path>'); return 2 }
        const plan = await buildLaunch(mf, { dry: has('--dry') })
        if (has('--json')) out(JSON.stringify({ ...maskedPlan(plan), shell: shellLine(plan, true) }, null, 2))
        else { out(shellLine(plan, true)); for (const l of describePlan(plan)) err(l) }
        return 0
      }
      case 'start': {
        const mf = val('--manifest'); if (!mf) { err('start needs --manifest <path>'); return 2 }
        const hw = val('--healthz-wait')
        const r = await startAgent(mf, { replace: has('--replace'), healthzWaitSecs: hw ? Number(hw) : undefined, backgroundTrust: has('--background-trust'), snapshotDir: val('--snapshot-dir') })
        if (has('--json')) out(JSON.stringify({ ...r, plan: r.plan ? maskedPlan(r.plan) : undefined }, null, 2))
        else if (!r.ok) err(r.reason ?? 'not started')
        return r.ok ? 0 : 1
      }
      case 'trust-watch': {   // internal: start --background-trust runs this detached
        const session = val('--session'); if (!session) return 2
        const secs = Number(val('--for') ?? 60), state = val('--state')
        const r = await trustWatch(tmuxIO(tmuxBinary(), session), secs * 1000, ms => new Promise(res => setTimeout(res, ms)))
        if (state) { try { writeJsonAtomic(state, { ...JSON.parse(readFileSync(state, 'utf8')), trust: r }) } catch {} }
        return 0
      }
      case 'stale': {
        const pid = Number(val('--keeper-pid'))
        if (!Number.isInteger(pid) || pid <= 0) { out('cannot tell: --keeper-pid <pid> needed'); return 2 }
        const files = all('--script').flatMap(s => s.split(',')).map(s => s.trim()).filter(Boolean)
        const r = staleCheck(pid, files)
        out(r.line)
        return r.code
      }
      case 'compare': {
        const rows = await compareAll({ manifests: all('--manifest').map(p => resolve(p)), only: has('--only') })
        out(has('--json') ? JSON.stringify(rows, null, 2) : formatCompare(rows))
        return rows.some(r => r.status === 'differs' || r.status === 'error') ? 1 : 0
      }
      default:
        out(USAGE)
        return cmd === undefined || cmd === '--help' || cmd === '-h' ? 0 : 2
    }
  } catch (e) {
    err(e instanceof Error ? e.message : String(e))
    return 2
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)))
