import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { LaneArchive } from '../lanes-archive.ts'
import { StateRowFile } from '../lanes-state-file.ts'
import { TITLE_V } from '../lanes-threads.ts'
import * as L from '../lanes.ts'

const dir = process.env.LANES_DIR!, now = new Date().toISOString()
const worker = { id: 'Desk.worker.1', n: 1, kind: 'worker', thread: 'other', topic: '123', created: now, last: now, status: 'idle', runs: 1, tokens_in: 1 }
const owner = { ...worker, id: 'Desk.worker.2', n: 2, topic: '124', last: '2000-01-01' }
const threads = Array.from({ length: 300 }, (_, i) => ({
  id: 't' + i, lane: i ? owner.id : worker.id, key_kind: 'item', key: 'k' + i, state: 'open', title_v: TITLE_V,
  created: now, last: now, tokens: 1, hops: 2, last_item: { id: 'a', at: now, kind: 'call', preview: 'text' },
}))
writeFileSync(join(dir, 'state.json'), JSON.stringify({
  lanes: { [worker.id]: worker, [owner.id]: owner }, threads: Object.fromEntries(threads.map(t => [t.id, t])),
  thread_sent: Object.fromEntries(threads.map(t => [t.id, { owner: t.lane, state: 'open', item: 'a', n: 1 }])),
}))
L.lanesInit({ role: 'tg', agent: 'desk', workspaceDir: dir, transcriptDir: dir, log() {} } as any)
let reads = 0, queries = 0
const row = StateRowFile.prototype.row, summary = LaneArchive.prototype.summary
StateRowFile.prototype.row = function (...args) { reads++; return row.apply(this, args) }
LaneArchive.prototype.summary = function (id) { queries++; return summary.call(this, id) }
const out: any[] = []
await L.setThreadSink({ record: evs => { out.push(...evs); return true }, pending: () => 0, fetch: async () => [] })
const state = L.__lanesState()
assert.ok(!state.lanes[owner.id])
assert.equal(out.length, 0)
assert.equal(reads, 0, 'the first save must not fault in untouched threads or sent rows')
assert.ok(queries <= 1, 'only one lookup per archived owner')
queries = 0
L.noteTopicName(123, 'new name')
assert.equal(queries, 0)
assert.equal(reads, 0)
state.lanes[worker.id]!.status = 'closed'
state.threads.t1!.last_item!.id = 'b'
delete state.thread_sent!.t2
L.noteTopicName(123, 'force save')
assert.deepEqual(out.map(e => [e.thread, e.event]), [['t0', 'assign'], ['t1', 'item'], ['t2', 'open']])
assert.equal(out[0].owner, null)
assert.equal(out[1].item.id, 'b')
assert.equal(out[2].owner, owner.id)
L.noteTopicName(123, 'save again')
assert.equal(out.length, 3)
assert.equal(queries, 0)
// A refusal batch invalidates the checkpoint even if the daemon stops
// before the next local change. Only the next sync should send the opens.
L.threadRefused(out[1])
L.threadRefused(out[2])
await Promise.resolve()
assert.equal(out.length, 3)
const disk = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
assert.equal(disk.thread_sent.t1, undefined)
assert.equal(disk.thread_sent.t2, undefined)
assert.equal(disk.thread_sent.t3.item, 'a')
L.noteTopicName(123, 'next sync')
assert.deepEqual(out.slice(3).map(e => [e.thread, e.event]), [['t1', 'open'], ['t2', 'open']])
assert.deepEqual(L.topicLine(123), { state: 'closed' })
assert.ok((await L.lanesCommand('/lanes close DESK.WORKER.2', 'test')).includes(owner.id))
process.exit(0)
