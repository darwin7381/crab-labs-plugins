// A separate Bun process makes the fs counters visible to all ESM imports
// without replacing builtins in other test files.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { mock } from 'bun:test'

const dir = process.argv[2]!
const path = (n: string) => join(dir, n)
const counted = (p: unknown) => typeof p === 'string' && /\/(lanes|ledger|routing)(?:\.\d+)*\.jsonl$/.test(p)
const files = new Set<number>()
let bytes = 0, hourly: (() => void) | undefined
const original = { ...fs }
const wrapped = {
  ...original,
  openSync(...a: Parameters<typeof fs.openSync>) {
    const fd = original.openSync(...a)
    if (counted(a[0])) files.add(fd)
    return fd
  },
  readSync(...a: any[]) {
    const n = (original.readSync as any)(...a)
    if (files.has(a[0])) bytes += n
    return n
  },
  closeSync(fd: number) { files.delete(fd); original.closeSync(fd) },
  readFileSync(...a: any[]) {
    const data = (original.readFileSync as any)(...a)
    if (counted(a[0]) || files.has(a[0])) bytes += Buffer.byteLength(data)
    return data
  },
}
mock.module('fs', () => wrapped)
mock.module('node:fs', () => wrapped)
const interval = globalThis.setInterval
globalThis.setInterval = Object.assign((fn: TimerHandler, ms?: number, ...args: any[]) => {
  if (ms === 3600_000) hourly = fn as () => void
  return interval(fn, ms, ...args)
}, interval) as typeof setInterval
const L = await import('../lanes.ts')
const ago = new Date(Date.now() - 10 * 86400_000).toISOString(), now = new Date().toISOString()
const worker = {
  id: 'desk.worker.1', kind: 'worker', n: 1, session_id: randomUUID(), thread: 'returning-thread', status: 'idle', created: ago, last: ago,
  transcript: path('worker.jsonl'), runs: 5, tokens_in: 42, tokens_out: 10, topic: 111, anchor: 'knowledge/lines/example.md', chat_seen: { sid: 'resume', keys: ['saved'], heads: [] }
}
const closed = { ...worker, id: 'desk.worker.2', n: 2, thread: 'closed-thread', status: 'closed', topic: 222 }
const recent = { ...worker, id: 'desk.worker.3', n: 3, thread: 'recent-thread', topic: 333, last: now }
const thread = (l: typeof worker) => ({ id: l.thread, lane: l.id, peer: l.id === worker.id ? 'eve' : 'other', created: ago, last: l.last, hops: 1, tokens: 42 })
const lanes = [worker, closed, recent]
const main = randomUUID()
Object.assign(process.env, {
  LANES_DIR: dir, LANES_ARCHIVE_DAYS: '7', LANES_JOURNAL_MAX_BYTES: '65536', LANES_CLAUDE_BIN: join(import.meta.dir, 'no-claude.sh'),
  LANES_WAKE_DECIDE: '', LANES_FLOOD_CONTROL: '0', TYPESAFE_KEY_FILE: path('unused'), GENESIS_LANES: '1'
})
for (const n of ['enabled', 'main-expected', 'state.json']) {
  const data = n === 'state.json' ? JSON.stringify({
    counters: { worker: 3 }, lanes: Object.fromEntries(lanes.map(l => [l.id, l])),
    threads: Object.fromEntries(lanes.map(l => [l.thread, thread(l)])), topics: { 111: worker.id }, botmsgs: { 900: worker.id }
  }) : n === 'main-expected' ? main : ''
  fs.writeFileSync(path(n), data)
}
fs.copyFileSync(join(import.meta.dir, 'lab-router.json'), path('router.json'))
const fake = path('lane.sh')
fs.writeFileSync(fake, '#!/bin/sh\necho \'{"type":"result","subtype":"success","is_error":false,"result":"done"}\'\n', { mode: 0o700 })
process.env.LANES_CLAUDE_BIN = fake
L.__setClaudeBin(fake)
const initial = {
  lanes: [{ kind: 'exit', lane: worker.id, tokens_fresh: 1234 }, { kind: 'closed', lane: closed.id, ts: ago }],
  ledger: [{ kind: 'action', ts: now, event: 'early', lane: worker.id, text: 'earliest matching ledger row' }],
  routing: [{ rule: 'open_worker', lane: worker.id }],
}
const filler = JSON.stringify({ kind: 'fyi', lane: 'router', ts: now, text: 'padding'.repeat(128) }) + '\n'
for (const name of ['lanes', 'ledger', 'routing'] as const) fs.writeFileSync(path(name + '.jsonl'), initial[name].map(r => JSON.stringify(r) + '\n').join('') + filler.repeat(2400))
const deps = { role: 'tg', agent: 'desk', workspaceDir: dir, transcriptDir: dir, httpPort: 0, log: () => { }, authOk: () => true, registryNames: () => ['eve'] }
L.lanesInit(deps as any)
const s = L.__lanesState()
assert.deepEqual(Object.keys(s.lanes), [recent.id])
assert.equal(s.threads[worker.thread], undefined)
assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path('state.json'), 'utf8')).lanes), [recent.id])
assert.deepEqual(L.topicLine(111), { anchor: worker.anchor, state: 'open' })
assert.deepEqual(L.topicLine(222), { anchor: closed.anchor, state: 'closed' })
assert.ok((await L.__mainEvent({ pid: process.pid, event: 'SessionStart', session_id: main, source: 'startup' })).accepted)
L.__noteMcpPid('fixture', process.pid)
const observed: Record<string, number> = {}
async function bounded(name: string, fn: () => unknown) {
  bytes = 0
  await fn()
  observed[name] = bytes
  assert.ok(bytes <= 64 * 1024, name + ' read ' + bytes + ' history bytes')
}
await bounded('lastRunFresh', () => assert.equal(L.__historyReaders.lastRunFresh(worker as any), 1234))
await bounded('handBackBlock', () => assert.match(L.__historyReaders.handBackBlock({ evId: 'early', decision: { mail_id: 1, decision: 'yes' } } as any, worker as any), /earliest matching/))
await bounded('openedBy', async () => assert.match(await L.lanesCommand('/lanes', 'fixture'), /主線開的/))
await bounded('listLanes', async () => assert.ok((await L.callMainTool('lanes_list', { state: 'closed' }, 'fixture')).includes('closed_at=' + ago)))
await bounded('ledgerQueryTool', () => assert.match(L.ledgerQueryTool({ since: '-1d', kind: 'action' }), /earliest matching/))
assert.deepEqual(Object.keys(s.lanes), [recent.id])
assert.equal(s.threads[worker.thread], undefined)
const server = createServer((req, res) => { void L.handleLanesHttp(new URL(req.url!, 'http://127.0.0.1'), req, res) })
server.listen(0, '127.0.0.1')
await new Promise<void>(resolve => server.once('listening', resolve))
try {
  const address = server.address() as { port: number }
  const status = await fetch('http://127.0.0.1:' + address.port + '/lanes/status').then(r => r.json()) as any
  assert.deepEqual(status.lanes[worker.id], worker)
  assert.deepEqual(status.threads[worker.thread], thread(worker))
  assert.equal(s.lanes[worker.id], undefined)
} finally { server.close() }
assert.equal(L.peerThread('eve').thread, worker.thread)
assert.equal(s.threads[worker.thread], undefined)
assert.ok(hourly)
s.lanes[recent.id]!.last = ago
hourly()
assert.equal(s.lanes[recent.id], undefined)
const result = await L.routeEvent({
  id: 'mesh-42', source: 'mesh', from: 'eve', thread: worker.thread, verified: true, text: 'return to our work',
  meta: {}, notif: { method: 'notifications/claude/channel', params: { content: 'return', meta: {} } }
} as any)
assert.equal(result.lane, worker.id)
assert.equal(s.threads[worker.thread]?.peer, 'eve')
assert.equal(s.lanes[worker.id]?.session_id, worker.session_id)
assert.equal(s.lanes[worker.id]?.anchor, worker.anchor)
assert.deepEqual(s.lanes[worker.id]?.chat_seen, worker.chat_seen)
assert.equal(s.lanes[closed.id], undefined)
for (let i = 0; i < 100 && !fs.readFileSync(path('lanes.jsonl'), 'utf8').includes('"kind":"spawn"'); i++) await Bun.sleep(20)
for (let i = 0; i < 100 && L.runningLanes().length; i++) await Bun.sleep(20)
assert.ok(fs.readFileSync(path('lanes.jsonl'), 'utf8').includes('"kind":"spawn"'))
assert.equal(L.runningLanes().length, 0)
console.log(JSON.stringify(observed))
process.exit(0)
