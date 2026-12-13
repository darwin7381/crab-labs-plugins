// Aggregate sizes and classes only. Keep source records, tokens and snapshot nodes out of the report.
import { mock } from 'bun:test'
import fs from 'node:fs'
import { join, basename } from 'node:path'
import { heapStats } from 'bun:jsc'
const out = process.env.PROBE_DIR!
const profiled = process.env.MEM_HISTORY_OS_ONLY !== '1'
const calls: Record<string, [number, number]> = Object.create(null)
const read = fs.readFileSync, stringify = JSON.stringify, parse = JSON.parse
function count(op: string, n: number) {
  const stack = (new Error().stack || '').split('\n').filter(l => !l.includes('/mem-history-profile.ts:') && !l.includes('native') && l.trim().startsWith('at ')).slice(0, 4)
  const key = op + ' ' + stack.map(l => l.replace(/[^ ()]*\/([^ /():]+\.[cm]?[tj]s:)\d+:\d+/g, '$1').trim()).join(' ')
  const v = calls[key] ??= [0, 0]
  v[0]++; v[1] += n
}
const denied = (path: unknown) => String(path).split('/').some(p => p === '.env' || p === '.secrets' || p === '.telegram-state' || p === 'auth.json' || p.endsWith('.credential') || p === 'mesh-credential')
const loadFile = (...args: Parameters<typeof read>) => {
  if (denied(args[0])) throw Object.assign(new Error('private path unavailable'), { code: 'ENOENT' })
  const v = read(...args)
  if (profiled) count('read ' + basename(String(args[0])).replace(/^[0-9a-f-]{36}\.jsonl$/, 'transcript.jsonl'), Buffer.byteLength(v))
  return v
}
const wrapped = { ...fs, readFileSync: loadFile }
mock.module('fs', () => wrapped)
mock.module('node:fs', () => wrapped)
if (profiled) {
  JSON.parse = function(s, rev) { count('parse', typeof s === 'string' ? Buffer.byteLength(s) : 0); return parse(s, rev) }
  JSON.stringify = function(...args) {
    const text = Reflect.apply(stringify, JSON, args)
    if (text?.length >= 16384) count('stringify', Buffer.byteLength(text))
    return text
  }
}
const transport = globalThis.fetch
function local(i: any) {
  if (new URL(i instanceof Request ? i.url : String(i)).hostname !== '127.0.0.1') throw Error('probe requires loopback')
}
globalThis.fetch = Object.assign((i: any, init: any) => { local(i); return transport(i, init) }, transport)
const plugin = process.cwd()
const service = await import(join(plugin, 'service-http.ts'))
const make = service.serviceFetch
mock.module(join(plugin, 'service-http.ts'), () => ({
  ...service, serviceFetch(log: any) {
    const send = make(log); return (i: any, init: any) => { local(i); return send(i, init) }
  }
}))
await import(join(plugin, 'test-fixtures/main-peer.ts'))
fs.writeFileSync(join(out, 'pid'), String(process.pid))
if (profiled) process.on('SIGUSR2', () => {
  const h = heapStats()
  fs.appendFileSync(join(out, 'heap.jsonl'), stringify({ at: Date.now(), heap: h.heapSize, capacity: h.heapCapacity, extra: h.extraMemorySize, objects: h.objectCount }) + '\n')
  fs.writeFileSync(join(out, 'counters.json.tmp'), stringify(calls))
  fs.renameSync(join(out, 'counters.json.tmp'), join(out, 'counters.json'))
  if (!fs.existsSync(join(out, 'snapshot'))) return
  fs.unlinkSync(join(out, 'snapshot'))
  const s = Bun.generateHeapSnapshot() as any
  const types: Record<string, [number, number]> = Object.create(null)
  for (let i = 0; i < s.nodes.length; i += 4) {
    const v = types[s.nodeClassNames[s.nodes[i + 2]]] ??= [0, 0]
    v[0]++; v[1] += s.nodes[i + 1]
  }
  fs.appendFileSync(join(out, 'types.jsonl'), stringify({ at: Date.now(), types }) + '\n')
})
