// Run with Bun on both revisions. On 1.59.58-p1 the extra selection
// arguments are ignored. Time lookups only, excluding generation and replay.
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Journal } from '../lanes-state.ts'
import { createEvents, type Ob } from '../lanes-events.ts'
import { createMain, type MainEnv } from '../lanes-main.ts'

const count = Number(process.argv[2] ?? 50_000)
const dir = mkdtempSync(join(tmpdir(), 'journal-queries-'))
const j = new Journal(join(dir, 'state.jsonl'))
try {
  const ts = '2026-12-15T00:00:00.000Z', text = 'history '.repeat(32)
  let chunk = ''
  for (let i = 0; i < count; i++) {
    const id = String(i)
    chunk += JSON.stringify({ ts, rec: 'event', id, state: 'closed', text, thread: 't' + i, decision_mail_id: i,
      onsen_items: [{ onsen_item_id: id }], handoff_updates: [{ key: id }], btcc_msg_id: id, from: 'peer',
      call: { id }, obligations: [{ kind: 'main', state: 'met' }] }) + '\n'
    chunk += JSON.stringify({ ts, rec: 'msg', id, state: 'done', event: id, notif: { params: { content: text } } }) + '\n'
    if (chunk.length >= 1_000_000) { appendFileSync(join(dir, 'state.jsonl'), chunk); chunk = '' }
  }
  appendFileSync(join(dir, 'state.jsonl'), chunk)
  assert.equal(j.load(), 2 * count)
  j.write('event', 'open', 'open', { thread: 'live', obligations: [{ kind: 'main', state: 'open', what: '#123' }] })
  j.write('msg', 'pending', 'queued')
  const events = createEvents(j), main = createMain({ journal: j } as MainEnv)
  function queries() {
    return [
      events.rows(e => e.decision_mail_id === 1, { reference: 'decision:1' }),
      events.rows(e => e.onsen_items?.some((r: { onsen_item_id: string }) => r.onsen_item_id === '2'), { reference: 'event-item:2' }),
      events.rows(e => e.thread === 't3' && e.obligations?.some((o: Ob) => o.kind === 'main'), { thread: 't3' }),
      events.rows(e => e.handoff_updates && e.onsen_items?.some((r: { onsen_item_id: string }) => r.onsen_item_id === '4'), { reference: 'event-item:4' }),
      events.rows(e => e.btcc_msg_id === '5' && e.from === 'peer' && e.call, { reference: 'btcc:5' }),
      events.rows(e => e.thread === 'live' && e.obligations?.some((o: Ob) => o.kind === 'main' && o.state === 'open'), 'pending'),
      events.rows(e => e.obligations?.some((o: Ob) => o.kind === 'main' && o.state === 'open' && o.what === '#123'), 'pending'),
      main.items(m => m.state === 'queued'),
    ].map(rows => rows.map(r => r.id))
  }
  const expected = ['1', '2', '3', '4', '5', 'open', 'open', 'pending'].map(id => [id])
  assert.deepEqual(queries(), expected)
  const samples = Array.from({ length: 7 }, () => {
    const cpu = process.cpuUsage(), start = performance.now()
    const result = queries()
    const elapsed = performance.now() - start, used = process.cpuUsage(cpu)
    assert.deepEqual(result, expected)
    return { elapsed, cpu: (used.user + used.system) / 1000 }
  })
  const median = (key: 'elapsed' | 'cpu') => samples.map(s => s[key]).sort((a, b) => a - b)[3]
  console.log({ bun: Bun.version, count, bytes: statSync(j.path).size, wall_ms: median('elapsed'), cpu_ms: median('cpu') })
} finally {
  j.close()
  rmSync(dir, { recursive: true, force: true })
}
