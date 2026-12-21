import { afterAll } from 'bun:test'
import { join } from 'node:path'

const guard = join(import.meta.dir, 'fixture-guard.mjs')

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try { process.kill(-pid, signal); return true } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw e
  }
}

async function stopGroup(p: Bun.Subprocess, force: boolean) {
  const empty = async (ms: number) => {
    const deadline = performance.now() + ms
    while (signalGroup(p.pid, 0)) {
      if (performance.now() >= deadline) return false
      await Bun.sleep(20)
    }
    return true
  }
  // Check the group even if a restart/crash test already killed the leader.
  if (force || (signalGroup(p.pid, 'SIGTERM') && !await empty(1500))) {
    signalGroup(p.pid, 'SIGKILL')
    if (!await empty(2500)) throw Error('fixture process group still alive: ' + p.pid)
  }
  await p.exited
}

// Construct once at file/describe scope, before beforeAll or any async setup.
// A module-level hook in this shared import would only cover the first file.
export function fixtureProcesses(teardown: (cleanup: () => Promise<void>) => void = afterAll) {
  const live = new Set<Bun.Subprocess>()
  const stop = async (p: Bun.Subprocess, force = false) => {
    if (!live.has(p)) return
    await stopGroup(p, force)
    live.delete(p)
  }
  teardown(async () => { await Promise.all([...live].map(p => stop(p))) })

  function spawn(args: string[], { cwd, env, executable = process.execPath, stdin = 'ignore', stdout = 'ignore', stderr = 'ignore' }: {
    cwd?: string; env: NodeJS.ProcessEnv; executable?: string
    stdin?: 'ignore' | 'pipe'; stdout?: 'ignore' | 'pipe'; stderr?: 'ignore' | 'pipe'
  }) {
    // For a nested test runner --preload belongs to the test subcommand.
    const flags = ['--no-env-file', '--no-install', '--preload', guard]
    const cmd = args[0] === 'test' ? ['test', ...flags, ...args.slice(1)] : [...flags, ...args]
    const p = Bun.spawn([executable, ...cmd], {
      cwd, detached: true, stdin, stdout, stderr,
      env: { ...env, FIXTURE_OWNER_PID: String(process.pid), FIXTURE_GROUP_LEADER: '1' },
    })
    live.add(p)
    // Do not keep a numeric group id around for reuse after a normal exit.
    void p.exited.then(() => { if (!signalGroup(p.pid, 0)) live.delete(p) })
    return p
  }
  // A real PID for registry and liveness tests. Plain sleep would survive
  // SIGKILL of the runner for up to ten minutes.
  function idle(seconds = 600, env: NodeJS.ProcessEnv = {}, executable = process.execPath) {
    return spawn(['-e', `setTimeout(() => {}, ${seconds * 1000})`], { env, executable })
  }
  return { spawn, stop, idle }
}
