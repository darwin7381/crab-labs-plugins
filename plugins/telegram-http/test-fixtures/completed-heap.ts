// Run the daemon startup in a fresh process. Sample RSS as well as the JS heap
// so a native SQLite cache retaining the whole journal also fails the test.
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { heapStats } from 'bun:jsc'
import assert from 'node:assert/strict'
import * as L from '../lanes.ts'

const dir = process.argv[2]!, path = join(dir, 'lanes', 'state.jsonl')
const ts = new Date(Date.now() - 3 * 86400_000).toISOString()
const body = (n: number) => n + ' ' + 'history '.repeat(1024)
const count = 6000
function append(...rows: object[]) {
  appendFileSync(path, rows.map(r => JSON.stringify({ ts, ...r }) + '\n').join(''))
}
function seed() {
  append({ rec: 'main', id: 'g', state: 'idle', pid: 7, resume_items: [{ key: 'old', create: { body: { text: 'resume' } } }] },
    { rec: 'msg', id: 'pending', state: 'queued', kind: 'peer', notif: { params: { content: 'still owed' } } })
  // All bodies arrive before any settle. Even the intermediate bindings are
  // separated from completion, so a small line can revive a large payload.
  for (let i = 0; i < count; i++) {
    const text = body(i), id = 'e' + i
    append({ rec: 'event', id, state: 'open', text, owner: 'router', obligations: [] },
      { rec: 'run', id, event: id, state: 'running', ev: { id, text } },
      { rec: 'msg', id, state: 'queued', kind: 'digest', events: { [id]: 2 }, notif: { params: { content: text } } })
  }
  for (let i = 0; i < count; i++) append({ rec: 'msg', id: 'e' + i, state: 'bound', prompt_id: 'p' })
  for (let i = 0; i < count; i++) {
    const id = 'e' + i
    append({ rec: 'event', id, state: 'closed' }, { rec: 'run', id, state: 'exited' },
      { rec: 'msg', id, state: 'done', prompt_id: null })
  }
  append({ rec: 'main', id: 'g', state: 'gone', resume_items: [{ key: 'old', id: 'ack' }] })
}
function retained() { Bun.gc(true); return heapStats().heapSize }
function init() {
  L.lanesInit({ role: 'tg', agent: 'desk', workspaceDir: dir, stateDir: dir, transcriptDir: dir, httpPort: 0, log() {} } as any)
}
init()
mkdirSync(join(dir, 'lanes'), { recursive: true })
seed()
const before = retained(), rss = process.memoryUsage.rss()
init()
const bootRSS = process.memoryUsage.rss() - rss
const j = L.__journal()
assert.equal(j.get('run', 'e0')!.ev.text, body(0))
assert.equal(j.get('event', 'e0')!.version, 2)
assert.equal(j.get('msg', 'e0')!.version, 3)
assert.equal(j.get('msg', 'e0')!.prompt_id, undefined)
assert.equal(j.get('msg', 'e0')!.notif.params.content, body(0))
assert.equal(j.messageCount, count + 1)
assert.deepEqual(j.pending('msg').map(r => r.notif.params.content), ['still owed'])
assert.equal(j.lastMain?.resume_items[0].text, 'resume')
assert.equal(L.__digest(), null)
assert.ok(!L.activityList('-1d').includes('history'))
const boot = retained() - before
function load() {
  for (let i = count; i < count + 3000; i++) {
    const id = 'e' + i, text = body(i)
    j.write('event', id, 'closed', { text, owner: 'router', obligations: [] })
    j.write('run', id, 'exited', { event: id, ev: { id, text: body(i) } })
    j.write('msg', id, 'done', { kind: 'digest', events: { [id]: 1 }, notif: { params: { content: body(i) } } })
  }
}
load()
assert.equal(L.__digest(), null)
assert.equal(j.get('msg', 'e' + count)!.notif.params.content, body(count))
console.log(JSON.stringify({ boot, bootRSS, loaded: retained() - before, loadedRSS: process.memoryUsage.rss() - rss }))
process.exit(0)
