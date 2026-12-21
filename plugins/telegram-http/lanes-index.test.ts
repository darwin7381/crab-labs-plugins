import { afterEach, expect, test } from 'bun:test'
import { fixtureProcesses } from './test-fixtures/fixture-process.ts'
import { Database } from 'bun:sqlite'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LaneArchive, recentArchivedLanes, type SavedThread } from './lanes-archive.ts'
import { LaneHistory } from './lanes-history.ts'
import { openLaneIndex, setAsideIndex } from './lanes-index.ts'
import type { Lane } from './lanes.ts'

const fixtures = fixtureProcesses(afterEach)
const dirs: string[] = []
// A backup can also have files named <backup>-wal, <backup>-shm and <backup>-journal.
const savedIndexes = (dir: string) => readdirSync(dir).filter(f => /\.bad-[\da-f-]+$/.test(f))

function indexDir() {
  const dir = mkdtempSync(join(tmpdir(), 'lane-index-'))
  dirs.push(dir)
  return dir
}

function fixture() {
  const dir = indexDir()
  const rows: Lane[] = Array.from({ length: 8 }, (_, n) => ({ id: 'w' + n, kind: 'worker', thread: 't' + n, n,
    status: 'idle', tokens_in: 0, tokens_out: 0, last: '2026-12-12', created: '2026-12-01', runs: 1, session_id: 's', transcript: '' }))
  const threads = new Map<string, SavedThread>(rows.map(l => [l.id, { value: { id: l.thread, lane: l.id, peer: 'desk',
    hops: 0, tokens: 1, created: l.created, last: l.last }, indexedKey: 'item/' + l.thread }]))
  const archive = new LaneArchive(dir)
  archive.append(rows, threads)
  return { dir, rows, threads, archive, index: join(dir, 'lanes-archive-index.sqlite') }
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

test('startup catches up with an active reader in another process and leaves an up-to-date cursor alone', async () => {
  const { dir, rows, archive, index } = fixture()
  archive.close()
  // Model the first startup after 1.59.53, with the previous journal mode
  // still in effect while the inbox has an open cursor.
  const legacy = new Database(index)
  legacy.exec('PRAGMA journal_mode=DELETE')
  legacy.close()
  appendFileSync(archive.path, JSON.stringify({ ...rows[0], runs: 3 }) + '\n')
  const reader = fixtures.spawn(['-e', `
    import { Database } from 'bun:sqlite'
    const db = new Database(process.argv[1], {readonly:true})
    const it = db.query('SELECT id FROM lane WHERE last>=?').iterate('2026-01-01')
    if (!it.next().value) throw Error('missing fixture')
    console.log('holding')
    Bun.sleepSync(600)
    it.return()
    db.close()
  `, index], { env: {}, stdout: 'pipe', stderr: 'pipe' })
  const ready = await reader.stdout!.getReader().read()
  expect(new TextDecoder().decode(ready.value)).toContain('holding')
  try {
    const writer = new LaneArchive(dir)
    expect(writer.read('w0')?.runs).toBe(3)
    writer.close()
  } finally { await reader.exited }
  const db = new Database(index)
  try {
    expect(db.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
    const version = () => db.query('PRAGMA data_version').get()
    const before = version()
    new LaneArchive(dir).close()
    expect(version()).toEqual(before)
  } finally { db.close() }
})

test('overlapping archive lists each see all lanes and threads once, including peer-filtered lists', () => {
  const { archive, rows } = fixture()
  try {
    function check(list: () => IterableIterator<{ id: string }>, ids: string[]) {
      const outer = list()
      const seen = [outer.next().value.id, outer.next().value.id]
      const inner = [...list()].map(r => r.id)
      seen.push(...[...outer].map(r => r.id))
      expect(inner).toEqual(ids)
      expect(seen).toEqual(ids)
    }
    check(() => archive.summaries(), rows.map(r => r.id))
    check(() => archive.threads(), rows.map(r => r.thread))
    check(() => archive.threads('desk'), rows.map(r => r.thread))
  } finally { archive.close() }
})

test('a failed initializer never moves the index out from under a second daemon', () => {
  const { dir, archive } = fixture()
  archive.close()
  const history = new LaneHistory(dir), path = join(dir, 'journal-index.v2.sqlite')
  try {
    expect(() => openLaneIndex(path, db => db.exec('SELECT missing_column FROM ledger'))).toThrow('missing_column')
    const corruption = Object.assign(Error('damaged page'), { code: 'SQLITE_CORRUPT' })
    expect(() => openLaneIndex(path, () => { throw corruption })).toThrow('damaged page')
    expect(readdirSync(dir).filter(f => f.includes('.bad-'))).toEqual([])
    writeFileSync(join(dir, 'ledger.jsonl'), '{"kind":"action","text":"new"}\n')
    history.sync('ledger')
    const reader = new LaneHistory(dir)
    try { expect(reader.lookup().counts()).toEqual({ action: 1 }) } finally { reader.close() }
  } finally { history.close() }
})

test('a late corruption report cannot move a journal index another daemon has just repaired', () => {
  const { dir, archive } = fixture()
  archive.close()
  const path = join(dir, 'journal-index.v2.sqlite')
  writeFileSync(path, 'damaged')
  const original = statSync(path)
  // Both processes saw the same damaged inode. The first already recovered.
  new LaneHistory(dir).close()
  const repaired = statSync(path)
  setAsideIndex(path, { code: 'SQLITE_NOTADB' }, original)
  expect(statSync(path).ino).toBe(repaired.ino)
  expect(savedIndexes(dir)).toHaveLength(1)
})

test('damaged indexes are kept for inspection and rebuilt from JSONL on open', () => {
  const { archive, dir, index } = fixture()
  archive.close()
  writeFileSync(index, 'broken archive index')
  writeFileSync(join(dir, 'journal-index.v2.sqlite'), 'broken journal index')
  writeFileSync(join(dir, 'lanes.jsonl'), '{"kind":"exit","tokens_fresh":123,"lane":"w0"}\n')
  const rebuilt = new LaneArchive(dir)
  const history = new LaneHistory(dir)
  try {
    expect(rebuilt.read('w0')?.runs).toBe(1)
    expect(history.sync('lanes').lastFresh('w0')).toBe(123)
    const bad = savedIndexes(dir).map(f => readFileSync(join(dir, f), 'utf8'))
    expect(bad).toContain('broken archive index')
    expect(bad).toContain('broken journal index')
  } finally { rebuilt.close(); history.close() }
})

test('a failed open can leave empty SQLite sidecars behind before reporting NOTADB', () => {
  const dir = indexDir()
  const path = join(dir, 'index.sqlite'), suffixes = ['-wal', '-shm', '-journal']
  let attempts = 0
  const db = openLaneIndex(path, db => {
    if (++attempts === 1) {
      // Leave the simulated sidecars in place when this handle closes.
      db.exec('PRAGMA journal_mode=DELETE')
      for (const suffix of suffixes) writeFileSync(path + suffix, '')
      throw Object.assign(Error('file is not a database'), { code: 'SQLITE_NOTADB' })
    }
    db.exec('CREATE TABLE rebuilt (id INTEGER)')
  })
  try {
    expect(attempts).toBe(2)
    const backups = savedIndexes(dir)
    expect(backups).toHaveLength(1)
    for (const suffix of suffixes) expect(statSync(join(dir, backups[0]! + suffix)).size).toBe(0)
    expect(db.query('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
  } finally { db.close() }
})

test('a sidecar still held open by another process prevents recovery even when empty', async () => {
  const dir = indexDir()
  const path = join(dir, 'index.sqlite')
  writeFileSync(path, 'damaged')
  const holder = fixtures.spawn(['-e', `
    import { openSync, closeSync } from 'node:fs'
    const fd = openSync(process.argv[1], 'w')
    console.log('ready')
    await Bun.stdin.text()
    closeSync(fd)
  `, path + '-wal'], { env: {}, stdin: 'pipe', stdout: 'pipe' })
  try {
    expect(new TextDecoder().decode((await holder.stdout!.getReader().read()).value)).toContain('ready')
    const error = Object.assign(Error('busy index'), { code: 'SQLITE_NOTADB' })
    expect(() => setAsideIndex(path, error, statSync(path))).toThrow('busy index')
    expect(readFileSync(path, 'utf8')).toBe('damaged')
    expect(statSync(path + '-wal').size).toBe(0)
  } finally { holder.stdin!.end(); await holder.exited }
})

test('a newer nonempty journal prevents moving any part of a damaged index', () => {
  const dir = indexDir()
  const path = join(dir, 'index.sqlite')
  writeFileSync(path, 'damaged')
  utimesSync(path, 1, 1)
  writeFileSync(path + '-shm', '')
  writeFileSync(path + '-journal', 'pending')
  const error = Object.assign(Error('pending journal'), { code: 'SQLITE_NOTADB' })
  expect(() => setAsideIndex(path, error, statSync(path))).toThrow('pending journal')
  expect(readFileSync(path, 'utf8')).toBe('damaged')
  expect(statSync(path + '-shm').size).toBe(0)
  expect(readFileSync(path + '-journal', 'utf8')).toBe('pending')
})

test('sidecars left by a previous close are preserved with the damaged index', () => {
  const dir = indexDir(), index = join(dir, 'index.sqlite')
  writeFileSync(index + '-wal', 'old WAL')
  writeFileSync(index + '-shm', 'old SHM')
  writeFileSync(index, 'damaged')
  setAsideIndex(index, { code: 'SQLITE_NOTADB' }, statSync(index))
  const backups = savedIndexes(dir)
  expect(backups).toHaveLength(1)
  const saved = join(dir, backups[0]!)
  expect(readFileSync(saved, 'utf8')).toBe('damaged')
  expect(readFileSync(saved + '-wal', 'utf8')).toBe('old WAL')
  expect(readFileSync(saved + '-shm', 'utf8')).toBe('old SHM')
})

test('two processes recovering the same broken inode do not depend on a readable SQLite lock', async () => {
  const { archive, dir, index } = fixture()
  archive.close()
  writeFileSync(index, 'damaged')
  writeFileSync(join(dir, '.lanes-index-recovery.sqlite'), 'also damaged')
  // Both processes have already observed the bad inode. Only one may move it.
  const workers = [1, 2].map(() => fixtures.spawn(['-e', `
    import { setAsideIndex } from './lanes-index.ts'
    import { statSync } from 'node:fs'
    const path = process.argv[1], original = statSync(path)
    console.log('ready')
    await Bun.stdin.text()
    setAsideIndex(path, { code: 'SQLITE_NOTADB' }, original)
  `, index], { cwd: import.meta.dir, env: {}, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' }))
  try {
    for (const worker of workers)
      expect(new TextDecoder().decode((await worker.stdout!.getReader().read()).value)).toContain('ready')
  } finally {
    for (const worker of workers) worker.stdin!.end()
    await Promise.all(workers.map(w => w.exited))
  }
  for (const worker of workers) expect(worker.exitCode, await new Response(worker.stderr).text()).toBe(0)
  const backups = savedIndexes(dir)
  expect(backups).toHaveLength(1)
  expect(readFileSync(join(dir, backups[0]!), 'utf8')).toBe('damaged')
  const rebuilt = new LaneArchive(dir)
  try { expect(rebuilt.read('w0')?.runs).toBe(1) } finally { rebuilt.close() }
})

test('lanesInit survives unusable index paths and a successful append only reports a sync error', () => {
  const { dir, archive, index, rows } = fixture()
  archive.close()
  rmSync(index)
  mkdirSync(index)
  mkdirSync(join(dir, 'journal-index.v2.sqlite'))
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ lanes: { w0: { ...rows[0], kind: 'mail', last: new Date().toISOString() } } }))
  const result = Bun.spawnSync([process.execPath, '--no-env-file', '-e', `
    import { lanesInit, setThreadSink } from './lanes.ts'
    const dir = process.env.LANES_DIR
    lanesInit({ role: 'tg', agent: 'desk', workspaceDir: dir, transcriptDir: dir, log: (_, s) => console.log(s) })
    await setThreadSink({ record: () => true, pending: () => 0, fetch: async () => [] })
    process.exit(0)
  `], { cwd: import.meta.dir, env: { ...process.env, LANES_DIR: dir, HOME: dir, LANES_WAKE_DECIDE: '*', GENESIS_LOGOS_URL: '' } })
  expect(result.stderr.toString()).toBe('')
  expect(result.success).toBe(true)
  const log = result.stdout.toString()
  expect(log).toContain('archive index unavailable')
  expect(log).toContain('journal index unavailable')
  expect(log).toContain('index sync for lanes.jsonl failed')
  expect(log).not.toContain('append lanes.jsonl failed')
  expect(readFileSync(join(dir, 'lanes.jsonl'), 'utf8')).toContain('thread_handshake')
})

test('stale offsets miss once and repair both tables, including the read-only children view', () => {
  const { rows, threads, archive, index, dir } = fixture()
  try {
    const db = new Database(index)
    db.exec("UPDATE lane SET start=0 WHERE id='w1'")
    expect(archive.read('w1')).toBeUndefined()
    expect(archive.read('w1')).toEqual(rows[1])
    db.exec("UPDATE thread SET start=0 WHERE id='t1'")
    expect(archive.readThread('t1')).toBeUndefined()
    expect(archive.readThread('t1')).toEqual(threads.get('w1')!)
    db.close()
    const text = readFileSync(archive.path, 'utf8')
    writeFileSync(archive.path, '!' + text.slice(1))
    expect(archive.read('w0')).toBeUndefined()
    expect(archive.summary('w0')).toBeFalsy()
    expect(archive.read('w1')).toEqual(rows[1])
    rmSync(archive.path)
    expect(archive.readThread('t1')).toBeUndefined()
    expect([...recentArchivedLanes(dir, '')]).toEqual([])
  } finally { archive.close() }
})

test('non-scalar projections do not abort archive rebuild or hide subsequent records', () => {
  const { archive, rows, threads, dir } = fixture()
  archive.close()
  for (const row of [{ ...rows[0], id: 'bad', topic: {} }, { ...rows[0], id: 'bad2', archived_thread: {
    value: { ...threads.get('w0')!.value, id: 'bad-thread', peer: [] } } }, { ...rows[2], runs: 9 }])
    appendFileSync(archive.path, JSON.stringify(row) + '\n')
  const rebuilt = new LaneArchive(dir)
  try {
    expect(rebuilt.read('bad')).toBeUndefined()
    expect(rebuilt.readThread('bad-thread')).toBeUndefined()
    expect(rebuilt.read('w2')?.runs).toBe(9)
  } finally { rebuilt.close() }
})

test('compaction backs up the source and retains the newest lane and thread independently', () => {
  const { archive, rows, threads, dir, index } = fixture()
  try {
    archive.append([{ ...rows[0]!, runs: 2 }], new Map([['w0', { ...threads.get('w0')!, sent: { n: 5, owner: 'w0', state: 'open', item: null } }]]))
    archive.append([{ ...rows[0]!, runs: 3 }])
    const before = readFileSync(archive.path, 'utf8')
    expect(archive.compact()).toBe(true)
    expect(readFileSync(archive.path + '.bak', 'utf8')).toBe(before)
    expect(readFileSync(archive.path, 'utf8').trim().split('\n')).toHaveLength(rows.length)
    expect(archive.compact()).toBe(false)
    expect(archive.read('w0')?.runs).toBe(3)
    expect(archive.readThread('t0')?.sent?.n).toBe(5)
    expect([...recentArchivedLanes(dir, '')]).toHaveLength(rows.length)
  } finally { archive.close() }
  rmSync(index)
  const rebuilt = new LaneArchive(dir)
  try {
    expect(rebuilt.threadKey('item/t0')).toBe('t0')
    expect(rebuilt.readThread('t0')?.sent?.n).toBe(5)
    expect(rebuilt.read('w0')?.runs).toBe(3)
  } finally { rebuilt.close() }
})

function sharedKey() {
  const dir = mkdtempSync(join(tmpdir(), 'archived-key-'))
  dirs.push(dir)
  const archive = new LaneArchive(dir), key = 'ticket\u0001K'
  function save(id: string, thread: string, state: 'open' | 'closed') {
    const lane: Lane = { id, thread, kind: 'worker', n: 1, status: 'idle', created: '2026-12-01', last: '2026-12-02',
      runs: 1, tokens_in: 0, tokens_out: 0, session_id: id, transcript: '' }
    const saved: SavedThread = { indexedKey: key, value: { id: thread, lane: id, key_kind: 'ticket', key: 'K',
      state, peer: null, created: lane.created, last: lane.last, tokens: 0, hops: 0 } }
    archive.append([lane], new Map([[id, saved]]))
    return lane
  }
  return { archive, dir, key, save }
}

test('re-archiving A without T1 keeps T1 before T2 through compaction and index rebuild', () => {
  const { archive, dir, key, save } = sharedKey()
  try {
    const a = save('A', 'T1', 'closed')
    save('B', 'T2', 'open')
    archive.append([{ ...a, runs: 2 }])
    expect(archive.threadKey(key)).toBe('T2')
    expect(archive.compact()).toBe(true)
    expect(archive.threadKey(key)).toBe('T2')
    expect(readFileSync(archive.path, 'utf8').trim().split('\n').map(line => JSON.parse(line).archived_thread.value.id))
      .toEqual(['T1', 'T2'])
    expect(archive.read('A')?.runs).toBe(2)
  } finally { archive.close() }
  rmSync(join(dir, 'lanes-archive-index.sqlite'))
  const boot = Bun.spawnSync([process.execPath, '--no-env-file', '-e', `
    import { lanesInit, threadKeyKind, __threadByKey } from './lanes.ts'
    const dir = process.env.LANES_DIR
    lanesInit({ role: 'tg', agent: 'desk', workspaceDir: dir, transcriptDir: dir, httpPort: 0, log() {} })
    // A direct read of a closed thread must not claim the key in live state.
    console.log(threadKeyKind('T1'), __threadByKey('ticket', 'K')?.id)
    process.exit(0)
  `], { cwd: import.meta.dir, env: { ...process.env, LANES_DIR: dir, HOME: dir, LANES_WAKE_DECIDE: '*', GENESIS_LOGOS_URL: '' } })
  expect(boot.stderr.toString()).toBe('')
  expect(boot.stdout.toString().trim()).toBe('ticket T2')
})

test('key lookup prefers the newest non-closed thread even in an already reordered archive', () => {
  const { archive, key, save } = sharedKey()
  try {
    save('B', 'T2', 'open')
    save('C', 'T3', 'open')
    save('A', 'T1', 'closed')
    expect(archive.threadKey(key)).toBe('T3')
    save('C', 'T3', 'closed')
    expect(archive.threadKey(key)).toBe('T2')
    save('B', 'T2', 'closed')
    expect(archive.threadKey(key)).toBe('T2')
  } finally { archive.close() }
})
