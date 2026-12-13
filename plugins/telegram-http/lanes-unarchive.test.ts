import { afterEach, expect, test } from 'bun:test'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { journalFiles, journalNames } from './journal-files.ts'

const dirs: string[] = []
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'rollback-'))
  dirs.push(dir)
  const pid = join(dir, 'test.pid')
  const run = () => Bun.spawnSync([process.execPath, '--no-env-file', join(import.meta.dir, 'tools/lanes-unarchive.ts'), dir, pid])
  return { dir, pid, run }
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

test('offline rollback refuses a live PID before touching any source', () => {
  const { dir, pid, run } = fixture()
  writeFileSync(pid, String(process.pid))
  writeFileSync(join(dir, 'ledger.20261214.jsonl'), '{}\n')
  expect(run().stderr.toString()).toContain('is alive')
  rmSync(pid)
  writeFileSync(join(dir, 'bot.lock'), JSON.stringify({ pid: process.pid }))
  expect(run().stderr.toString()).toContain('is alive')
  expect(existsSync(join(dir, 'ledger.jsonl'))).toBe(false)
})

test('a retry after retiring a segment finishes the staged merge exactly once', () => {
  const { dir, run } = fixture()
  const pending = join(dir, '.lanes-unarchive.pending')
  mkdirSync(pending)
  writeFileSync(join(pending, 'ledger.20261214.jsonl'), 'one\n')
  writeFileSync(join(dir, 'ledger.1.20261214.jsonl'), 'two\n')
  writeFileSync(join(pending, 'ledger.jsonl.new'), 'one\ntwo\nthree\n')
  writeFileSync(join(pending, 'ledger.jsonl'), 'three\n')
  writeFileSync(join(dir, 'ledger.jsonl'), 'three\n')
  expect(run().success).toBe(true)
  expect(run().success).toBe(true)
  expect(readFileSync(join(dir, 'ledger.jsonl'), 'utf8')).toBe('one\ntwo\nthree\n')
})

// For the cross-version run, set both variables to the respective telegram-http
// checkouts. The ordinary suite also checks the wire format without a git clone.
test('archive and rotate, roll back twice and read the complete history with legacy readers', async () => {
  const { dir, run } = fixture()
  const writer = process.env.LANES_15953_DIR ?? import.meta.dir
  const { LaneArchive } = await import(join(writer, 'lanes-archive.ts'))
  const { rotateJournal } = await import(join(writer, 'journal-files.ts'))
  const archive = new LaneArchive(dir)
  const lane = { id: 'desk.worker.1', kind: 'worker', n: 1, thread: 't', status: 'idle', runs: 4, tokens_in: 20, tokens_out: 1,
    created: '2026-12-01', last: '2026-12-01', session_id: 'worker', transcript: 'w.jsonl', topic: 111, anchor: 'work.md' }
  const value = { id: 't', lane: lane.id, tokens: 42, hops: 1, peer: null, key_kind: 'ticket', key: '42', state: 'open', last: lane.last, created: lane.created }
  const sent = { owner: lane.id, state: 'open', n: 7, item: null }, indexedKey = 'ticket\u000142'
  const live = { ...lane, id: 'desk.worker.2', n: 2, thread: 'live', topic: 222 }
  archive.append([{ ...lane, runs: 1 }, { ...live, runs: 0 }], new Map([[lane.id, { value: { ...value, tokens: 1 }, sent, indexedKey }]]))
  archive.append([lane], new Map([[lane.id, { value, sent, indexedKey }]]))
  archive.close()
  const original = { lanes: { [live.id]: live }, threads: {}, tickets: { 'WO-42': lane.id } }
  const state = join(dir, 'state.json')
  writeFileSync(state, JSON.stringify(original))
  const indexes = ['journal-index.sqlite', 'journal-index.v2.sqlite', 'journal-index.v2.sqlite-wal']
  for (const name of indexes) writeFileSync(join(dir, name), name)
  const history = new Map<string, string>()
  for (const name of journalNames) {
    const path = join(dir, name + '.jsonl')
    const rows = ['early', 'middle', 'late'].map((text, i) => JSON.stringify({ ts: '2026-12-01', lane: lane.id,
      event: 'work', kind: name === 'lanes' ? 'exit' : 'action', tokens_fresh: i, text, rule: i ? 'fork' : 'open_worker' }) + '\n')
    if (name === 'ledger') rows.unshift(JSON.stringify({ ts: lane.created, lane: 'main', kind: 'commitment', text: 'pledge',
      refs: { from: 'main-tool', id: 'promise', who: 'desk', what: 'check' } }) + '\n')
    for (const row of rows) {
      rotateJournal(path, row.length, 1, new Date('2026-12-02'))
      appendFileSync(path, row)
    }
    history.set(path, rows.join(''))
  }
  const first = run()
  expect(first.stderr.toString()).toBe('')
  expect(first.success).toBe(true)
  const backup = first.stdout.toString().trim().split('Backup in ')[1]!
  for (const name of indexes) {
    expect(existsSync(join(dir, name))).toBe(false)
    expect(readFileSync(join(backup, name), 'utf8')).toBe(name)
  }
  expect(JSON.parse(readFileSync(join(backup, 'state.json'), 'utf8'))).toEqual(original)
  expect(existsSync(join(backup, 'lanes-archive.jsonl'))).toBe(true)
  expect(journalFiles(join(backup, 'ledger.jsonl'))).toHaveLength(4)
  expect(run().stdout.toString()).toContain('Already unarchived')
  expect(JSON.parse(readFileSync(state, 'utf8'))).toEqual({ ...original, lanes: { ...original.lanes, [lane.id]: lane },
    threads: { t: value }, thread_keys: { [indexedKey]: 't' }, thread_sent: { t: sent } })
  for (const [path, rows] of history) {
    expect(journalFiles(path)).toEqual([path])
    expect(readFileSync(path, 'utf8')).toBe(rows)
  }
  const reader = Bun.spawnSync([process.execPath, '--no-env-file', join(import.meta.dir, 'test-fixtures/unarchive-reader.ts'),
    process.env.LANES_15952_DIR ?? import.meta.dir, dir], { env: { ...process.env, HOME: dir, LANES_DIR: dir,
      LANES_WAKE_DECIDE: '', LANES_ARCHIVE_DAYS: '100000', LANES_JOURNAL_MAX_BYTES: '1048576', GENESIS_LOGOS_URL: '' } })
  expect(reader.stderr.toString()).toBe('')
  expect(reader.success).toBe(true)
})
