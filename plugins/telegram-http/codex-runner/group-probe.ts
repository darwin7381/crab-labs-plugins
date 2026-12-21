// One scratch turn per machine, engine, model and login. The result is
// evidence for an offer, never a second store of the member's wall state.
import { Database } from 'bun:sqlite'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { agyArgv } from './agy.ts'
import type { Cfg } from './codex-runner.ts'
import { failureText, fingerprint, startupWall, usageWall } from './runner-wall.ts'

const run = promisify(execFile)
const TIMEOUT = 120_000
const PROMPT = 'Reply with the single word OK.'
type Outcome = 'ok' | 'walled' | 'unknown'
type Slot = { started: number; finished: number | null; result: Outcome | null }

export function probeResult(engine: Cfg['engine'], lines: string, cleanExit: boolean, stderr = ''): Outcome {
  let answer = '', completed = false, failed = false, started = false
  for (const line of lines.split('\n')) {
    let e: any
    try { e = JSON.parse(line) } catch { continue }
    if (engine === 'agy') {
      if (e?.event === 'init') started = true
      if (e?.event === 'error') {
        if (usageWall(failureText(e), 0)) return 'walled'
        failed = true
      }
      if (e?.event !== 'result') continue
      completed = e.result?.status === 'SUCCESS'
      if (!completed && usageWall(failureText(e.result), 0)) return 'walled'
      if (!completed) failed = true
      answer = String(e.result?.response ?? '')
    } else {
      if (e?.type === 'thread.started' || e?.type === 'turn.started') started = true
      if (e?.type === 'turn.failed' || e?.type === 'error') {
        if (usageWall(failureText(e), 0)) return 'walled'
        failed = true
      }
      if (e?.type === 'turn.completed') completed = true
      if (e?.type === 'item.completed' && e.item?.type === 'agent_message') answer = String(e.item.text ?? '')
    }
  }
  if (!cleanExit && !started && !completed && startupWall(stderr, 0)) return 'walled'
  return cleanExit && completed && !failed && /^ok[.!]?$/i.test(answer.trim()) ? 'ok' : 'unknown'
}

async function scratch(cfg: Cfg, env: NodeJS.ProcessEnv): Promise<Outcome> {
  const cwd = mkdtempSync(join(cfg.wallDir, '.probe-'))
  const agy = cfg.engine === 'agy'
  const args = agy ? agyArgv(cwd, null, cfg.model, null, PROMPT, [])
    : ['exec', '--ephemeral', '--json', '--skip-git-repo-check', '-s', 'read-only',
        ...(cfg.model ? ['--model', cfg.model] : []), '--', PROMPT]
  try {
    const { stdout } = await run(agy ? cfg.agyBin : cfg.codexBin, args,
      { cwd, env, timeout: TIMEOUT, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 })
    return probeResult(cfg.engine, stdout, true)
  } catch (e: any) {
    return probeResult(cfg.engine, String(e.stdout ?? ''), false, String(e.stderr ?? ''))
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

export async function groupProbe(cfg: Cfg, env: NodeJS.ProcessEnv, login: string | null, since: number): Promise<Outcome> {
  const key = fingerprint(JSON.stringify([cfg.engine, cfg.model, login ?? cfg.runnerHome]))
  mkdirSync(cfg.wallDir, { recursive: true, mode: 0o700 })
  const db = new Database(join(cfg.wallDir, '.runner-probes.sqlite'), { create: true })
  try {
    db.exec('PRAGMA busy_timeout=1000')
    db.exec('CREATE TABLE IF NOT EXISTS probes (id TEXT PRIMARY KEY, started INTEGER, finished INTEGER, result TEXT)')
    const claim = db.transaction((now: number) => {
      const old = db.query('SELECT started,finished,result FROM probes WHERE id=?').get(key) as Slot | null
      if (old && now >= old.started) {
        if (!old.finished && now - old.started < TIMEOUT + 5000) return 'busy'
        // A slow probe must still serve its waiters. Refusals newer than
        // its launch invalidate it, even if it has only just finished.
        if (old.result && old.finished && old.started >= since && now - old.finished < cfg.wallProbeMs) return old.result
      }
      db.run('DELETE FROM probes WHERE started < ?', [now - 86400_000])
      db.run('INSERT OR REPLACE INTO probes(id,started) VALUES (?,?)', [key, now])
      return 'mine'
    })
    for (;;) {
      const start = Date.now()
      const answer = claim.immediate(start)
      if (answer === 'busy') { await Bun.sleep(50); continue }
      if (answer !== 'mine') return answer
      const result = await scratch(cfg, env)
      db.run('UPDATE probes SET result=?,finished=? WHERE id=? AND started=?', [result, Date.now(), key, start])
      return result
    }
  } finally { db.close() }
}
