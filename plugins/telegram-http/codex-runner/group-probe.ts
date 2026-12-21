// One isolated, ephemeral probe per runner. No completed probe is cached.
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { invalidLoginMessage, turnEvidence } from './turn.ts'
import { agyArgv, agyEvents } from './agy.ts'
import type { Cfg } from './codex-runner.ts'
import { effectiveModel, loginIdentity, loginVersion, startupWall, usageWall } from './runner-wall.ts'

const run = promisify(execFile)
const TIMEOUT = 120_000
const PROMPT = 'Reply with the single word OK.'
type Outcome = 'ok' | 'walled' | 'unknown' | 'invalid_login'
const pending = new Map<string, Promise<Outcome>>()

export function probeResult(engine: Cfg['engine'], lines: string, cleanExit: boolean, stderr = ''): Outcome {
  const ev = engine === 'agy' ? agyEvents(lines) : turnEvidence('codex', lines)
  if (ev.invalidLogin || (!cleanExit && !ev.started && invalidLoginMessage(stderr))) return 'invalid_login'
  if (ev.ambiguous || ev.uncertain || ev.effects === 'used') return 'unknown'
  if (usageWall(ev.error, 0) || (!cleanExit && !ev.session && !ev.started && !ev.completed && startupWall(stderr, 0))) return 'walled'
  return cleanExit && ev.completed && /^ok[.!]?$/i.test(ev.answer) ? 'ok' : 'unknown'
}

async function scratch(cfg: Cfg, env: NodeJS.ProcessEnv, spec: ReturnType<typeof effectiveModel>): Promise<Outcome> {
  const cwd = mkdtempSync(join(cfg.wallDir, '.probe-'))
  const agy = cfg.engine === 'agy'
  const args = agy ? agyArgv(cwd, null, spec.model, spec.effort, PROMPT, []).filter(a => a !== '--mode' && a !== 'auto')
    : ['exec', '--ephemeral', '--json', '--skip-git-repo-check', '-s', 'read-only',
        '-c','features.shell_tool=false','-c','features.unified_exec=false','-c','features.hooks=false',
        '-c','features.apps=false','-c','features.plugins=false','-c','features.image_generation=false',
        '-c','web_search="disabled"','-c','mcp_servers={}','-c','skills.bundled.enabled=false',
        ...(spec.model ? ['--model', spec.model] : []),
        ...(spec.provider ? ['-c','model_provider='+JSON.stringify(spec.provider)] : []),
        ...(spec.effort ? ['-c','model_reasoning_effort='+JSON.stringify(spec.effort)] : []), '--', PROMPT]
  try {
    cfg.log?.('info','independent probe started')
    const { stdout } = await run('python3', ['-I','-B',join(import.meta.dir,'runner-gate.py'),'--probe',
      join(cfg.codexHome ?? cfg.stateDir,'.jobs.lock'), agy ? cfg.agyBin : cfg.codexBin, ...args],
      { cwd, env:{ HOME:env.HOME, PATH:env.PATH, CODEX_HOME:env.CODEX_HOME, LANG:env.LANG, TMPDIR:cwd }, timeout: TIMEOUT, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 })
    return probeResult(cfg.engine, stdout, true)
  } catch (e: any) {
    return probeResult(cfg.engine, String(e.stdout ?? ''), false, String(e.stderr ?? ''))
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

export async function groupProbe(cfg: Cfg, env: NodeJS.ProcessEnv, login: string | null, _since: number,
    cwd = cfg.root, dev = false): Promise<Outcome> {
  const spec = effectiveModel(cfg,cwd,dev)
  if (!spec.valid || login !== loginIdentity(cfg)) return 'unknown'
  mkdirSync(cfg.wallDir, { recursive:true, mode:0o700 })
  const version = loginVersion(cfg)
  const key = JSON.stringify([cfg.stateDir, cfg.codexHome, login, version, spec.revision])
  // Coalesce only concurrent calls on this runner. A new message, reset
  // or refusal must always be able to request new evidence.
  const active = pending.get(key)
  if (active) return active
  const run = scratch(cfg,env,spec).then(got =>
    loginVersion(cfg) === version && loginIdentity(cfg) === login && effectiveModel(cfg,cwd,dev).revision === spec.revision ? got : 'unknown')
  pending.set(key,run)
  try { return await run } finally { pending.delete(key) }
}
