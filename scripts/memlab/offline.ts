// Preloaded only into the lab's server.ts. No socket, even for a loopback URL.
import { renameSync, writeFileSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { memoryUsage } from 'bun:jsc'

if (homedir() !== process.env.HOME) throw new Error('unexpected home directory')

function mark(name: string) {
  const { currentCommit, peakCommit } = memoryUsage()
  writeSync(2, `MEMLAB ${Date.now()} ${name} ${currentCommit} ${peakCommit}\n`)
}
globalThis.memlabMark = mark
const seen = new Set<string>()
globalThis.memlabFirst = (name: string, read: () => unknown) => {
  if (seen.has(name)) return read()
  seen.add(name)
  mark(name + '.begin')
  try { return read() } finally { mark(name + '.end') }
}

// Some readers use the restored session ID, others the hook's absolute path.
// Both must resolve to the same private copy, even for an unnamed transcript.
globalThis.memlabBind = (gen: {session_id?: string, transcript_path?: string}) => {
  const original = process.env.MEMLAB_TRANSCRIPT!
  if (gen.session_id && /^[\da-f-]{36}$/i.test(gen.session_id)) {
    const target = join(dirname(original), gen.session_id + '.jsonl')
    if (target !== original) {
      renameSync(original, target)
      process.env.MEMLAB_TRANSCRIPT = target
      writeFileSync(join(process.env.LANES_DIR!, 'main-expected'), gen.session_id + '\n')
      mark('transcript.rebound')
    }
  }
  gen.transcript_path = process.env.MEMLAB_TRANSCRIPT
}
writeSync(2, `MEMLAB ready ${process.pid} ${Bun.version}\n`)
mark('preload')
process.on('exit', () => {
  mark('exit')
  writeSync(2, 'MEMLAB mimalloc\n')
  Bun.unsafe?.mimallocDump?.()
  writeSync(2, 'MEMLAB end\n')
})

// The copied journal can name arbitrary old PIDs. Never even probe them with kill(0).
process.kill = () => { throw Object.assign(new Error('offline'), { code: 'ESRCH' }) }

globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (url.origin !== 'http://127.0.0.1:1') {
    mark('blocked.request')
    throw new Error('offline')
  }
  const path = url.pathname
  if (path.endsWith('/observation')) mark('observation.put')
  if (path === '/threads') return Response.json({ threads: [] })
  if (path.endsWith('/batch') || path === '/threads/events') {
    // Acknowledge the in-memory batch so a pending spool can drain before the handshake.
    return Response.json({ results: Array.from({ length: init?.memlabCount ?? 0 }, (_, id) => ({ id: id + 1 })) })
  }
  return Response.json({ ok: true, items: [], accepts: [] })
}
