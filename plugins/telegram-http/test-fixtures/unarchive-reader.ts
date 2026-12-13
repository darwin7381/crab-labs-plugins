// Run against a 1.59.52 checkout to exercise that version's actual readers.
import assert from 'node:assert/strict'
import { join } from 'node:path'
const [plugin, dir] = process.argv.slice(2) as [string, string]
const L = await import(join(plugin, 'lanes.ts'))
const { WatchWork } = await import(join(plugin, 'watch-work.ts'))
L.lanesInit({ role: 'tg', agent: 'desk', workspaceDir: dir, transcriptDir: dir, httpPort: 0, log() {} })
const s = L.__lanesState()
assert.equal(s.lanes['desk.worker.1'].runs, 4)
assert.equal(s.threads.t.tokens, 42)
assert.equal(s.thread_sent.t.n, 7)
assert.equal(s.thread_keys['ticket\u000142'], 't')
assert.deepEqual(L.topicLine(111), { anchor: 'work.md', state: 'open' })
assert.match(await L.lanesCommand('/lanes', 'test'), /主線開的/)
const result = L.ledgerQueryTool({ kind: 'action' })
for (const text of ['early', 'middle', 'late']) assert.ok(result.includes(text), text)
const watch = new WatchWork(dir, dir, () => null, () => null, () => null)
assert.deepEqual(watch.read().commitments.map((r: { id: string }) => r.id), ['promise'])
process.exit(0)
