// A tmux server owns its own session and each pane has its own process group.
// Address only sockets we created, even when bun test itself runs inside tmux.
import { afterAll } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'

export const defaultSocket = (dir: string) => join(dir, 'tmux-' + process.getuid!(), 'default')

export function fixtureTmux(teardown = afterAll, root = tmpdir()) {
  const sockets = new Set<string>()
  const run = (socket: string, ...args: string[]) => {
    const env: NodeJS.ProcessEnv = { ...process.env, FIXTURE_OWNER_PID: String(process.pid) }
    delete env.TMUX
    delete env.TMUX_PANE
    return spawnSync('tmux', ['-S', socket, '-f', '/dev/null', ...args], { env, encoding: 'utf8' })
  }
  teardown(() => {
    for (const socket of sockets) run(socket, 'kill-server')
    sockets.clear()
  })
  return (socket: string, ...args: string[]) => {
    if (args[0] === 'new-session') {
      if (!resolve(socket).startsWith(resolve(root) + sep)) throw Error('tmux requires a private test socket')
      mkdirSync(dirname(socket), { recursive: true, mode: 0o700 })
      sockets.add(socket)
    }
    if (!sockets.has(socket)) throw Error('unknown test socket')
    const result = run(socket, ...args)
    if (args[0] === 'kill-server') sockets.delete(socket)
    return result
  }
}

// tmux is the direct parent. The server passes the test process's PID
// to each pane. Once the last pane exits, tmux also exits (exit-empty).
export const bunPane = [process.execPath, '--no-env-file', '--no-install', '--preload', join(import.meta.dir, 'fixture-guard.mjs')]
export const idlePane = (screen?: string) => [...bunPane, join(import.meta.dir, 'idle-pane.ts'), ...(screen == null ? [] : [screen])]
