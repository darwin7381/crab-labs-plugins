/**
 * The client side of a resident Codex member's app-server (12-22, Chiron mesh 57181; Joey TG chiron:3678): codex-runner talks JSON-RPC
 * lines to app-broker.ts over its unix socket. Requests carry string ids unique to this process (a restarted runner never takes an old
 * answer for its own); the broker's hello says which app-server instance this is.
 */
import { spawn } from 'node:child_process'
import { connect, type Socket } from 'node:net'
import { existsSync, mkdirSync, openSync, closeSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** tag: what the app-server was started with (codex-runner's hash of its arguments); another tag = started by an older runner */
export type Hello = { instance: string; pid: number; started_at: string; tag?: string | null }
export type Rpc = { id?: string | number; method?: string; params?: any; result?: any; error?: { code?: number; message?: string; data?: unknown } }

export class AppClient {
  private sock: Socket | null = null
  private buf = ''
  private n = 0
  private readonly boot = crypto.randomUUID().slice(0, 8)
  private pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  hello: Hello | null = null
  closed = false
  constructor(private readonly path: string, private readonly onMessage: (m: Rpc) => void, private readonly onClose: () => void) {}

  /** connect; resolves with the broker's hello (null: nothing listens there) */
  open(timeoutMs = 5_000): Promise<Hello | null> {
    return new Promise(resolve => {
      let done = false
      const finish = (h: Hello | null): void => { if (!done) { done = true; clearTimeout(t); resolve(h) } }
      const t = setTimeout(() => { try { s.destroy() } catch {}; finish(null) }, timeoutMs)
      const s = connect(this.path)
      s.on('error', () => finish(null))
      s.on('close', () => { if (this.sock === s) { this.sock = null; this.closed = true; this.failAll('the app-server connection closed'); this.onClose() } })
      s.on('data', d => {
        this.buf += d.toString()
        let i: number
        while ((i = this.buf.indexOf('\n')) >= 0) {
          const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1)
          if (!line.trim()) continue
          let m: Rpc
          try { m = JSON.parse(line) } catch { continue }
          if (m.method === 'broker/hello') { this.hello = m.params as Hello; this.sock = s; finish(this.hello); continue }
          if (m.id !== undefined && m.method === undefined) {
            const p = this.pending.get(String(m.id))
            if (p) { this.pending.delete(String(m.id)); clearTimeout(p.timer); if (m.error) p.reject(Object.assign(new Error(m.error.message ?? 'app-server error'), { rpc: m.error })); else p.resolve(m.result) }
            continue
          }
          this.onMessage(m)
        }
      })
    })
  }
  request<T = any>(method: string, params: unknown, timeoutMs = 60_000): Promise<T> {
    if (!this.sock || this.closed) return Promise.reject(new Error('no app-server connection'))
    const id = `${this.boot}-${++this.n}`
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method}: no answer in ${timeoutMs / 1000} s`)) }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.sock!.write(JSON.stringify({ id, method, params }) + '\n')
    })
  }
  /** answer a request the app-server made (an approval, a question): codex-runner has no one to ask */
  respond(id: string | number, result: unknown, error?: { code: number; message: string }): void {
    if (this.sock && !this.closed) this.sock.write(JSON.stringify(error ? { id, error } : { id, result }) + '\n')
  }
  close(): void { this.closed = true; try { this.sock?.destroy() } catch {}; this.failAll('closed') }
  private failAll(why: string): void { for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error(why)); this.pending.delete(id) } }
}

/** start app-broker.ts (detached: it outlives this runner) unless something already listens at the socket */
export function startBroker(o: { sock: string; codexBin: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string; log: string; tag?: string }): number | null {
  mkdirSync(dirname(o.sock), { recursive: true, mode: 0o700 })
  mkdirSync(dirname(o.log), { recursive: true, mode: 0o700 })
  const fd = openSync(o.log, 'a', 0o600)
  try {
    const p = spawn(process.execPath, [join(import.meta.dir, 'app-broker.ts'), o.sock, '--', o.codexBin, 'app-server', ...o.args],
      { cwd: o.cwd, detached: true, stdio: ['ignore', fd, fd], env: { ...o.env, CODEX_BROKER_TAG: o.tag ?? brokerTag(o.codexBin, o.args) } })
    p.unref()
    return p.pid ?? null
  } finally { closeSync(fd) }
}
export const sockReady = (p: string): boolean => existsSync(p)

/** WO-237: /send receipts in an output string or its JSONL encoding. Keep only what routes a peer's answer. */
export function callReceipts(text: string): Array<{ to: string; call_id: string }> {
  const re = /\\?"to\\?":\\?"([\w-]+)\\?"[^}]{0,300}?\\?"call_id\\?":\\?"(\d+)\\?"/g
  return Array.from(text.matchAll(re), m => ({ to: m[1]!, call_id: m[2]! }))
}

/** An app-server notification as a line of `codex exec --json`. The phase is recorded for the log only. */
export function execLine(m: Rpc, singleJob = true): string | null {
  const p = m.params ?? {}
  const it = p.item
  switch (m.method) {
    case 'turn/started': return JSON.stringify({ type: 'turn.started' })
    case 'turn/completed': {
      const t = p.turn ?? {}
      if (t.status === 'failed') return JSON.stringify({ type: 'turn.failed', error: { message: t.error?.message ?? 'failed' } })
      if (t.status === 'interrupted') return JSON.stringify({ type: 'turn.failed', error: { message: 'interrupted' } })
      return JSON.stringify({ type: 'turn.completed' })
    }
    case 'error': return p.willRetry ? null : JSON.stringify({ type: 'error', message: p.error?.message ?? p.message ?? 'error' })
    case 'item/started': case 'item/completed': {
      if (!it) return null
      const type = m.method === 'item/started' ? 'item.started' : 'item.completed'
      if (it.type === 'agentMessage') return m.method === 'item/completed' ? JSON.stringify({ type, item: { id: it.id, type: 'agent_message', text: it.text ?? '', phase: it.phase } }) : null
      if (it.type === 'commandExecution') {
        const output = m.method === 'item/completed' ? String(it.aggregatedOutput ?? '') : ''
        const calls = singleJob && output.length > 4000 ? callReceipts(output) : []
        return JSON.stringify({ type, item: { id: it.id, type: 'command_execution', command: it.command ?? '', aggregated_output: output.slice(-4000),
          exit_code: it.exitCode ?? null, status: it.status, ...(calls.length ? { calls } : {}) } })
      }
      if (it.type === 'fileChange' && m.method === 'item/completed') return JSON.stringify({ type, item: { id: it.id, type: 'file_change', changes: (it.changes ?? []).map((c: any) => ({ path: c.path, kind: c.kind?.type ?? c.kind })) } })
      if (it.type === 'mcpToolCall') {
        const calls = singleJob && m.method === 'item/completed' && it.status === 'completed'
          && it.server === 'fleet' && it.tool === 'send_to_agent' && it.arguments?.line === 'call'
          ? callReceipts(JSON.stringify(it.result?.content ?? [])) : []
        return JSON.stringify({ type, item: { id: it.id, type: 'mcp_tool_call', server: it.server, tool: it.tool, status: it.status, ...(calls.length ? { calls } : {}) } })
      }
      return null
    }
    default: return null
  }
}

/** what an app-server was started with, as a short hash (its arguments name the tools; a new runner's tools differ: restarted when idle) */
export function brokerTag(codexBin: string, args: string[]): string {
  return new Bun.CryptoHasher('sha256').update(JSON.stringify([codexBin, args, 'v1'])).digest('hex').slice(0, 16)
}
