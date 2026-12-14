// Isolate the daemon heap from bun test and avoid retaining the generated input.
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { heapStats } from 'bun:jsc'
import assert from 'node:assert/strict'
import * as L from '../lanes.ts'

const dir = process.argv[2]!, path = join(dir, 'lanes', 'state.jsonl')
const ts = new Date(Date.now() - 3 * 86400_000).toISOString()
const body = (n: number) => n + ' ' + 'history '.repeat(512)
const count = 3000
function seed() {
  for (let i = 0; i < count; i++) {
    const text = body(i), id = 'e' + i
    const rows = [
      { rec: 'event', id, state: 'closed', text, owner: 'router', obligations: [] },
      { rec: 'run', id, event: id, state: 'exited', ev: { id, text } },
      { rec: 'msg', id, state: 'done', kind: 'digest', events: { [id]: 1 }, notif: { params: { content: text } } },
    ]
    appendFileSync(path, rows.map(r => JSON.stringify({ ts, ...r }) + '\n').join(''))
  }
}
function retained() { Bun.gc(true); return heapStats().heapSize }
function init() {
  L.lanesInit({ role: 'tg', agent: 'desk', workspaceDir: dir, stateDir: dir, transcriptDir: dir, httpPort: 0, log() {} } as any)
}
init()
mkdirSync(join(dir, 'lanes'), { recursive: true })
seed()
const before = retained()
init()
const j = L.__journal()
assert.equal(j.get('run', 'e0')!.ev.text, body(0))
assert.equal(L.__digest(), null)
assert.ok(!L.activityList('-1d').includes('history'))
const boot = retained() - before
function load() {
  for (let i = count; i < count * 2; i++) {
    const id = 'e' + i, text = body(i)
    j.write('event', id, 'closed', { text, owner: 'router', obligations: [] })
    j.write('run', id, 'exited', { event: id, ev: { id, text: body(i) } })
    j.write('msg', id, 'done', { kind: 'digest', events: { [id]: 1 }, notif: { params: { content: body(i) } } })
  }
}
load()
assert.equal(L.__digest(), null)
assert.equal(j.get('msg', 'e3000')!.notif.params.content, body(3000))
console.log(JSON.stringify({ boot, loaded: retained() - before }))
process.exit(0)
