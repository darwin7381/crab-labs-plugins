#!/usr/bin/env bun
/**
 * app-broker: keeps one `codex app-server` (stdio JSON-RPC) alive for a resident Codex member, so its turn goes on when codex-runner
 * restarts (12-22, Chiron mesh 57181; Joey TG chiron:3678: a Codex member is one resident conversation, as a Claude member is).
 *
 *   bun app-broker.ts <socket> -- <codex> app-server [args…]
 *
 * - the app-server is its child (stdio pipes); the broker answers `initialize` once for it and hands the same result to every client
 * - one client at a time on the unix socket (codex-runner); a new one replaces the old
 * - what the app-server says while no client is there is kept (deltas dropped) and handed to the next client, in order
 * - the first line a client gets is {"method":"broker/hello","params":{"instance":…,"pid":…,"started_at":…}}: a new instance means the
 *   app-server is new (its threads are not loaded, a turn that was going is gone)
 * - the app-server ends: the broker ends (the socket goes); no client for CODEX_BROKER_IDLE_S (6 h): the broker ends the app-server, then itself
 */
import { spawn } from 'node:child_process'
import { createServer, type Socket } from 'node:net'
import { rmSync } from 'node:fs'

const argv = process.argv.slice(2)
const sep = argv.indexOf('--')
const sock = argv[0]
if (!sock || sep < 1 || sep === argv.length - 1) { console.error('usage: app-broker.ts <socket> -- <codex> app-server [args…]'); process.exit(2) }
const cmd = argv.slice(sep + 1)
const instance = crypto.randomUUID()
const startedAt = new Date().toISOString()
const idleMs = Math.max(60, Number(process.env.CODEX_BROKER_IDLE_S) || 6 * 3600) * 1000
const NOISE = new Set(['item/agentMessage/delta', 'item/reasoning/textDelta', 'item/reasoning/summaryTextDelta', 'item/reasoning/summaryPartAdded',
  'item/commandExecution/outputDelta', 'command/exec/outputDelta', 'process/outputDelta', 'item/fileChange/outputDelta', 'thread/sample/textDelta'])
const KEEP_MAX = 50_000

const child = spawn(cmd[0]!, cmd.slice(1), { stdio: ['pipe', 'pipe', 'inherit'], env: process.env })
let client: Socket | null = null
let lastClientAt = Date.now()
const kept: string[] = []
let initResult: unknown = null
let initWaiters: Array<(r: unknown) => void> = []

const toClient = (line: string): void => {
  if (client && !client.destroyed) { client.write(line + '\n'); return }
  try { const m = JSON.parse(line); if (m && typeof m.method === 'string' && m.id === undefined && NOISE.has(m.method)) return } catch {}
  kept.push(line)
  if (kept.length > KEEP_MAX) kept.splice(0, kept.length - KEEP_MAX)
}
let out = ''
child.stdout!.on('data', d => {
  out += d.toString()
  let i: number
  while ((i = out.indexOf('\n')) >= 0) {
    const line = out.slice(0, i); out = out.slice(i + 1)
    if (!line.trim()) continue
    let m: any = null
    try { m = JSON.parse(line) } catch {}
    if (m && m.id === '__broker_init') { initResult = m.result ?? m.error ?? null; for (const w of initWaiters) w(initResult); initWaiters = []; continue }
    toClient(line)
  }
})
child.on('exit', (code, signal) => {
  console.error(`app-broker: app-server ended (${code ?? signal})`)
  try { rmSync(sock, { force: true }) } catch {}
  process.exit(0)
})
child.stdin!.write(JSON.stringify({ id: '__broker_init', method: 'initialize', params: { clientInfo: { name: 'codex-runner', title: 'codex-runner', version: '1' },
  capabilities: { experimentalApi: true, optOutNotificationMethods: [...NOISE].filter(m => m.startsWith('item/') && !m.includes('commandExecution')) } } }) + '\n')
child.stdin!.write(JSON.stringify({ method: 'initialized' }) + '\n')

try { rmSync(sock, { force: true }) } catch {}
const server = createServer(s => {
  if (client && !client.destroyed) client.destroy()
  client = s
  lastClientAt = Date.now()
  s.write(JSON.stringify({ method: 'broker/hello', params: { instance, pid: child.pid, started_at: startedAt, tag: process.env.CODEX_BROKER_TAG ?? null } }) + '\n')
  while (kept.length && client === s) s.write(kept.shift()! + '\n')
  let buf = ''
  s.on('data', d => {
    buf += d.toString()
    let i: number
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1)
      if (!line.trim()) continue
      let m: any = null
      try { m = JSON.parse(line) } catch {}
      if (m && m.method === 'initialize' && m.id !== undefined) {           // the broker initialized it once: the same answer to every client
        const reply = (r: unknown): void => { if (!s.destroyed) s.write(JSON.stringify({ id: m.id, result: r }) + '\n') }
        if (initResult !== null) reply(initResult); else initWaiters.push(reply)
        continue
      }
      if (m && m.method === 'initialized') continue
      child.stdin!.write(line + '\n')
    }
  })
  const gone = (): void => { if (client === s) { client = null; lastClientAt = Date.now() } }
  s.on('close', gone); s.on('error', gone)
})
server.listen(sock)
setInterval(() => {
  if (!client && Date.now() - lastClientAt > idleMs) { console.error('app-broker: no client for long: ending'); child.kill('SIGTERM') }
}, 60_000).unref()
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => { child.kill('SIGTERM'); setTimeout(() => process.exit(0), 5_000).unref() })
