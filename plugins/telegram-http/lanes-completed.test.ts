import { expect, test } from 'bun:test'
import { dirname, join } from 'node:path'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { CompletedRows } from './lanes-completed.ts'
import { Journal } from './lanes-state.ts'
import { createEvents } from './lanes-events.ts'
import { createMain, type MainEnv } from './lanes-main.ts'

const file = () => join(mkdtempSync(join(tmpdir(), 'journal-fold-')), 'state.jsonl')

test('scratch database stays linked as writes exceed the 1 MiB page cache', () => {
  const rows = new CompletedRows()
  const path = rows['db'].filename
  try {
    const ts = new Date().toISOString(), text = 'x'.repeat(500)
    rows.replay(() => {
      for (let n = 1; n <= 20_000; n++) {
        rows.stage({ rec: 'event', id: String(n), n, state: 'open', ts, created: ts, version: 1, text })
      }
      return 20_000
    })
    expect(statSync(dirname(path)).mode & 0o777).toBe(0o700)
    expect(statSync(path).size).toBeGreaterThan(1024 * 1024)
    expect(rows.take('event', '1')?.text).toBe(text)
  } finally { rows.close() }
  expect(existsSync(dirname(path))).toBe(false)
})

test('main delivery startup and live completions bound both RSS and the JS heap', () => {
  const root = mkdtempSync(join(tmpdir(), 'journal-heap-'))
  try {
    const result = Bun.spawnSync([process.execPath, '--no-env-file', join(import.meta.dir, 'test-fixtures/completed-heap.ts'), root],
      { env: { ...process.env, HOME: root, GENESIS_LANES: '1', LANES_DIR: root, LANES_WAKE_DECIDE: '', GENESIS_LOGOS_URL: '' } })
    expect(result.success, result.stderr.toString()).toBe(true)
    const { boot, loaded, bootRSS, loadedRSS } = JSON.parse(result.stdout.toString())
    // 141 MiB of delayed completions, then another 70 MiB of live writes.
    // Leave room for JIT, allocator and GC variance across both Bun versions.
    expect(bootRSS).toBeLessThan(112 * 1024 * 1024)
    expect(loadedRSS).toBeLessThan(112 * 1024 * 1024)
    expect(boot).toBeLessThan(16 * 1024 * 1024)
    expect(loaded).toBeLessThan(16 * 1024 * 1024)
  } finally { rmSync(root, { recursive: true, force: true }) }
}, 60_000)

test('evicted rows retain fold order, versions, cleared fields and reversible digest evidence', () => {
  const path = file(), j = new Journal(path)
  j.write('event', 'old', 'closed', { text: 'keep', optional: 1, proposals: [{ id: 'p' }] })
  j.write('msg', 'd', 'done', { kind: 'digest', events: { old: 1 }, prompt_id: 'p' })
  j.write('event', 'open', 'open')
  j.write('event', 'other', 'closed')
  for (let i = 0; i < 180; i++) j.write('run', 'r' + i, 'exited', { event: 'e', lane: 'l', ev: { text: 'body ' + i } })
  expect([...j.unseenEvents()].map(r => r.id)).toEqual(['open', 'other'])
  j.write('msg', 'd', 'bound')
  expect([...j.unseenEvents()].map(r => r.id)).toEqual(['open', 'other'])
  j.write('msg', 'd', 'queued', { prompt_id: null })
  expect([...j.unseenEvents()].map(r => r.id)).toEqual(['old', 'open', 'other'])
  expect([...j.scan('msg', { prompt: 'p' })]).toHaveLength(0)
  j.write('msg', 'd', 'done', { events: { old: 1, other: 1 } })
  const row = j.write('event', 'old', 'open', { optional: null })!
  expect(row.text).toBe('keep')
  expect('optional' in row).toBe(false)
  expect(j.pending('event').map(r => r.id)).toEqual(['old', 'open'])
  expect(j.rows('event').map(r => r.id)).toEqual(['old', 'open', 'other'])
  expect(j.get('run', 'r0')?.ev.text).toBe('body 0')
  expect(j.lastExit('e')).toBe(j.get('run', 'r179')!.n)
  j.write('event', 'old', 'closed', { proposals: null })
  expect(row.version).toBe(3)
  expect([...j.scan('event', 'proposals')]).toHaveLength(0)
  const restart = new Journal(path)
  restart.load(true)
  expect(restart.snapshot()).toEqual(j.snapshot())
  expect([...restart.unseenEvents()].map(r => r.id)).toEqual(['old', 'open'])
  expect(restart.get('event', 'old')?.version).toBe(3)
  j.close()
  restart.close()
})

test('child status picks the latest actual exit per visible lane, including ties, after replay', () => {
  const path = file(), j = new Journal(path, () => 1000)
  j.write('run', 'a', 'exited', { lane: 'l', run: 'first' })
  j.write('run', 'b', 'exited', { lane: 'l', run: 'second' })
  j.write('run', 'c', 'exited', { lane: 'l', reason: 'merged' })
  j.write('run', 'd', 'exited', { lane: 'archived', run: 'old' })
  j.write('run', 'e', 'running', { lane: 'live', run: 'active' })
  j.close()
  const restored = new Journal(path)
  restored.load()
  const runs = () => [...restored.childRuns([{ id: 'l' }, { id: 'live' }])].map(r => r.run)
  expect(runs()).toEqual(['active', 'second'])
  restored.write('run', 'b', 'queued', { run: null })
  expect(runs()).toEqual(['active', 'first'])
  restored.close()
})

test('overlapping digests, stopped deliveries and main edits keep independent evidence', () => {
  const j = new Journal(file())
  j.write('event', 'seen', 'closed')
  j.write('event', 'self', 'closed', { main_seen: 1 })
  j.write('event', 'stopped', 'closed', { stopped_delivery: 'm' })
  j.write('msg', 'first', 'done', { kind: 'digest', events: { seen: 1, stopped: 1 } })
  j.write('event', 'seen', 'closed', { text: 'revision' })
  j.write('event', 'stopped', 'closed', { text: 'revision' })
  j.write('msg', 'second', 'done', { kind: 'digest', events: { seen: 2 } })
  const unseen = () => [...j.unseenEvents()].map(e => e.id)
  expect(unseen()).toEqual([])
  j.write('msg', 'second', 'offered')
  expect(unseen()).toEqual([])
  j.write('msg', 'second', 'queued')
  expect(unseen()).toEqual(['seen'])
  j.write('msg', 'first', 'done', { events: null })
  expect(unseen()).toEqual(['seen', 'stopped'])
  j.write('event', 'self', 'open')
  expect(unseen()).toEqual(['seen', 'self', 'stopped'])
  j.close()
})

test('item, task and coalesced run lookups track cleared references across a restart', () => {
  const path = file(), j = new Journal(path)
  const check = ['42', '2026-12-15T06:00:00Z']
  j.write('msg', 'm', 'done', { task_checks: [check], onsen_items: [{ onsen_item_id: '42' }] })
  j.write('run', 'r', 'exited', { event: 'first', extra: [{ id: '42' }], steered: [{ id: 'last' }] })
  j.write('run', 'retry', 'queued', { event: '42' })
  j.close()
  const boot = new Journal(path)
  boot.load()
  expect(boot.hasTaskCheck(JSON.stringify(check))).toBe(true)
  expect([...boot.deliveries('42')].map(r => r.id)).toEqual(['m'])
  expect([...boot.runsFor('42')].map(r => r.id)).toEqual(['r', 'retry'])
  expect([...boot.runsFor('last')].map(r => r.id)).toEqual(['r'])
  boot.write('msg', 'm', 'queued', { task_checks: null, onsen_items: null })
  boot.write('run', 'r', 'exited', { extra: null })
  expect(boot.hasTaskCheck(JSON.stringify(check))).toBe(false)
  expect([...boot.deliveries('42')]).toEqual([])
  expect([...boot.runsFor('42')].map(r => r.id)).toEqual(['retry'])
  boot.close()
})

test('event lookups reach old rows after replay while general inspections bound completed history', () => {
  const path = file(), seed = new Journal(path)
  const refs = { onsen_items: [{ onsen_item_id: '42' }, { onsen_item_id: '43' }],
    decision_mail_id: 42, waits: [{ mail_id: 43 }], thread: 't', btcc_msg_id: '42' }
  seed.write('event', 'first', 'closed', refs)
  seed.write('msg', 'old', 'done', { event: 'first' })
  seed.write('msg', 'pending', 'queued')
  seed.write('event', 'live', 'open', refs)
  for (let i = 0; i < 300; i++) {
    seed.write('event', 'e' + i, 'closed')
    seed.write('msg', 'm' + i, 'done')
  }
  seed.close()
  const journal = new Journal(path)
  try {
    journal.load()
    const events = createEvents(journal), main = createMain({ journal } as MainEnv)
    const byRef = (reference: string) => events.rows(undefined, { reference }).map(r => r.id)
    for (const key of ['event-item:42', 'event-item:43', 'decision:42', 'wait:43', 'btcc:42'])
      expect(byRef(key)).toEqual(['first', 'live'])
    expect(events.rows(undefined, { thread: 't' }).map(r => r.id)).toEqual(['first', 'live'])
    expect(events.rows(undefined, 'pending').map(r => r.id)).toEqual(['live'])
    expect(main.items(undefined, { event: 'first' }).map(r => r.id)).toEqual(['old'])
    for (const view of [events.rows, main.items]) {
      let inspected = 0
      const rows = view(() => { inspected++; return true })
      expect(inspected).toBe(129)
      expect(rows[0]!.state).not.toMatch(/^(done|closed)$/)
      expect(rows[1]!.id).toMatch(/^[em]172$/)
      expect(rows.at(-1)!.id).toMatch(/^[em]299$/)
    }
    journal.write('event', 'first', 'open', { onsen_items: null, decision_mail_id: null })
    expect(byRef('event-item:42')).toEqual(['live'])
    expect(byRef('decision:42')).toEqual(['live'])
    expect(byRef('btcc:42')).toEqual(['first', 'live'])
    journal.write('event', 'first', 'closed', { btcc_msg_id: '99', waits: null })
    expect(byRef('btcc:42')).toEqual(['live'])
    expect(byRef('btcc:99')).toEqual(['first'])
    expect(byRef('wait:43')).toEqual(['live'])
  } finally { journal.close() }
})

test('child observations read bodies only for recent exits and refresh only changed lane headers', () => {
  let now = 1000
  const j = new Journal(file(), () => now)
  try {
    const lanes = Array.from({ length: 2000 }, (_, i) => ({ id: String(i) }))
    for (const { id } of lanes) j.write('run', id, 'exited', { lane: id, run: id, ev: { text: 'old' } })
    now = 3000
    j.write('run', 'new', 'exited', { lane: '0', run: 'new', ev: { text: 'fresh' } })
    const c = j['completed']!, header = c.lastRunHead.bind(c), body = c.lastRun.bind(c)
    let heads = 0, bodies = 0
    c.lastRunHead = id => { heads++; return header(id) }
    c.lastRun = id => { bodies++; return body(id) }
    const read = () => [...j.childRuns(lanes, 2000)]
    expect(read()).toHaveLength(2000)
    expect(bodies).toBe(1)
    heads = bodies = 0
    expect(read()[0]).toMatchObject({ run: 'new', ev: { text: 'fresh' } })
    expect([heads, bodies]).toEqual([0, 1])
    j.write('run', 'new', 'exited', { lane: '1' })
    expect(read().slice(0, 2).map(r => r.run)).toEqual(['0', 'new'])
    expect([heads, bodies]).toEqual([2, 2])
    j.write('run', 'new', 'queued', { run: null })
    expect(read()[1]?.run).toBe('1')
    expect([heads, bodies]).toEqual([3, 2])
    expect([...j.childRuns(lanes.slice(0, 1), Infinity)]).toHaveLength(1)
    expect(j['runHeads'].size).toBe(1)
  } finally { j.close() }
})

test('notifications, receipts and peer quotes seek their own evidence, including after reopen', () => {
  const j = new Journal(file())
  try {
    const line = { kind: 'joey', state: 'met', subject: 'key', met_at: '2026-01-01' }
    for (let i = 0; i < 2000; i++) j.write('event', String(i), 'closed', { thread: 't', obligations: [
      line, { kind: 'receipt', run_id: String(i), state: 'met' },
      { kind: 'peer', owner: 'main', state: 'met', to: 'peer', req: String(i) },
    ] })
    j.write('event', 'older', 'closed', { obligations: [{ ...line, met_at: '2025-01-01' }] })
    j.write('event', 'ignored', 'closed', { class: 'joey', obligations: [line] })
    const latest = () => j.rows('event', undefined, { matter: 'key' }).map(r => r.id)
    expect(latest()).toEqual(['1999'])
    const c = j['completed']!, scan = c.scan.bind(c)
    let decoded = 0
    c.scan = function* (...args) { for (const r of scan(...args)) { decoded++; yield r } }
    expect(createEvents(j).receiptMet('42')?.id).toBe('42')
    expect(j.rows('event', undefined, { reference: 'peer-quote:["peer","42"]' }).map(r => r.id)).toEqual(['42'])
    expect(j.rows('event', undefined, { reference: 'open-peer:peer' })).toHaveLength(0)
    expect(decoded).toBe(2)
    j.write('event', '1999', 'open', { obligations: [] })
    expect(latest()).toEqual(['1998'])
    j.write('event', '42', 'closed', { obligations: null })
    expect(createEvents(j).receiptMet('42')).toBeUndefined()
    expect(j.rows('event', undefined, { reference: 'peer-quote:["peer","42"]' })).toHaveLength(0)
  } finally { j.close() }
})

test('digest and time range skip old, hidden and already delivered events without losing creation order', () => {
  let now = 1000
  const j = new Journal(file(), () => now)
  try {
    const versions: Record<string, number> = {}
    for (let i = 0; i < 1500; i++) {
      j.write('event', 'old' + i, 'closed')
      versions['old' + i] = 1
      j.write('event', 'hidden' + i, 'closed', { owner: 'main' })
    }
    j.write('msg', 'digest', 'done', { kind: 'digest', events: versions })
    now = 3000
    j.write('event', 'active', 'open')
    j.write('event', 'new', 'closed')
    now = 4000
    j.write('event', 'old1', 'closed')
    const c = j['completed']!, db = c['db'], prepare = db.prepare.bind(db)
    const plans: string[] = []
    db.prepare = ((sql: string) => {
      if (sql.startsWith('SELECT id,body')) {
        const plan = prepare('EXPLAIN QUERY PLAN ' + sql)
        try { plans.push(...plan.all().map((r: any) => r.detail)) } finally { plan.finalize() }
      }
      return prepare(sql)
    }) as typeof db.prepare
    const visible = () => [...j.unseenEvents('digest')].map(r => r.id)
    expect(visible()).toEqual(['old1', 'active', 'new'])
    expect(j.rows('event', undefined, { since: 3000 }).map(r => r.id)).toEqual(['old1', 'active', 'new'])
    expect(plans.join(' ')).toContain('digest_news')
    expect(plans.join(' ')).toContain('by_time')
    expect(plans.join(' ')).not.toContain('SCAN finished')
    j.write('msg', 'digest', 'done', { events: { ...versions, old1: 2, new: 1 } })
    expect(visible()).toEqual(['active'])
    j.write('event', 'hidden0', 'closed', { owner: 'lane' })
    expect(visible()).toEqual(['hidden0', 'active'])
    j.write('msg', 'digest', 'queued')
    expect(visible()).toHaveLength(1503)
  } finally { j.close() }
})

test('long threads, reused lanes and decided proposals only load the tail used in live views', () => {
  const j = new Journal(file())
  try {
    for (let i = 0; i < 1200; i++) {
      j.write('event', String(i), 'closed', { thread: 't', lane: 'l', from: i > 300 ? 'main' : 'peer',
        owner: i > 600 ? 'main' : 'lane', proposals: [{ id: 'p' + i, decision: 'accept' }] })
    }
    j.write('event', 'old-open', 'open', { thread: 't', from: 'peer', proposals: [{ id: 'open' }] })
    const summary = j.rows('event', undefined, { reference: 'summary:t', tail: 12 })
    expect(summary).toHaveLength(13)
    expect(summary.slice(-12).map(r => r.id)).toEqual([...Array.from({ length: 11 }, (_, i) => String(590 + i)), 'old-open'])
    expect(j.rows('event', undefined, { lane: 'l', tail: 3 }).map(r => r.id)).toEqual(['1197', '1198', '1199'])
    expect(j.rows('event', undefined, { reference: 'sender:t', tail: 1 }).map(r => r.id)).toEqual(['300', 'old-open'])
    expect(j.rows('event', undefined, 'openProposals').map(r => r.id)).toEqual(['old-open'])
    expect(j.rows('event', undefined, { reference: 'proposal:p14' }).map(r => r.id)).toEqual(['14'])
  } finally { j.close() }
})
