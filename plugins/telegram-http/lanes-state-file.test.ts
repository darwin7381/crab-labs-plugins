import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StateRowFile, packStateRows, peekStateRow, stateView, viewStateRows, writeLaneState } from './lanes-state-file.ts'

test('inactive state copies to the next snapshot, while nested edits and replacements keep their identity', () => {
  const source = Object.fromEntries(Array.from({ length: 300 }, (_, n) => ['key-' + n, { n, memory: { text: '記錄🙂' } }]))
  const fields = ['n'] as const
  const dir = mkdtempSync(join(tmpdir(), 'state-row-snapshot-'))
  const backing = new StateRowFile(dir)
  const rows = packStateRows(source, backing, fields)
  expect(stateView(rows, 'key-0', fields)).toEqual({ n: 0 })
  expect(peekStateRow(rows, 'key-0')).toEqual(source['key-0'])
  expect([...viewStateRows(rows, fields)]).toHaveLength(300)
  const live = rows['key-0']!
  live.n = 400
  live.memory.text += '改動'
  expect(rows['key-0']).toBe(live)
  expect(stateView(rows, 'key-0', fields)?.n).toBe(400)
  delete rows['key-1']
  const replacement = { n: 999, memory: { text: 'new' } }
  rows['key-2'] = replacement
  expect(rows['key-2']).toBe(replacement)
  expect(Object.keys(rows)).toHaveLength(299)
  expect('key-1' in rows).toBe(false)
  try {
    const file = join(dir, 'state.json')
    writeLaneState(file, { rows, flag: 1 })
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    expect(saved.rows).toEqual({ ...rows })
    expect(saved.rows['key-0'].memory.text).toBe('記錄🙂改動')
    expect(saved.rows['key-2']).toEqual(replacement)
    expect(saved.rows['key-299']).toEqual(source['key-299'])
  } finally { backing.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('passive views are frozen, including after a row becomes mutable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'state-view-'))
  const file = new StateRowFile(dir)
  try {
    const fields = ['n'] as const
    const rows = packStateRows(Object.fromEntries(Array.from({ length: 300 }, (_, n) => [n, { n }])), file, fields)
    expect(Object.isFrozen(stateView(rows, '7', fields))).toBe(true)
    rows['7']!.n++
    expect(Object.isFrozen(stateView(rows, '7', fields))).toBe(true)
    rows['7']!.n++
    expect(stateView(rows, '7', fields)).toEqual({ n: 9 })
  } finally { file.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('wake sync leaves unchanged threads and sent rows packed and notices live and archived owners', () => {
  const dir = mkdtempSync(join(tmpdir(), 'thread-views-'))
  try {
    const run = Bun.spawnSync([process.execPath, '--no-env-file', join(import.meta.dir, 'test-fixtures/thread-sync.ts')],
      { env: { ...process.env, HOME: dir, LANES_DIR: dir, LANES_WAKE_DECIDE: '*', LANES_ARCHIVE_DAYS: '7', GENESIS_LOGOS_URL: '' } })
    expect(run.stderr.toString()).toBe('')
    expect(run.success).toBe(true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a lost row file recovers untouched data without reverting live edits, deletes or replacements', () => {
  const dir = mkdtempSync(join(tmpdir(), 'row-loss-'))
  try {
    const path = join(dir, 'state.json')
    for (const readFirst of [true, false]) {
      const file = new StateRowFile(dir)
      const source = Object.fromEntries(Array.from({ length: 300 }, (_, n) => ['id' + n, { n, child: { i: 1 } }]))
      const rows = packStateRows(source, file, ['n'])
      const other = packStateRows(source, file)
      const state = { rows, other, counter: 1 }
      writeLaneState(path, state)
      const live = rows.id0!
      live.child.i = 8
      delete rows.id1
      rows.id2 = { n: 42, child: { i: 0 } }
      state.counter++
      file.close()
      if (readFirst) expect(peekStateRow(rows, 'id3')).toEqual(source.id3)
      writeLaneState(path, state)
      expect(rows.id0).toBe(live)
      expect(other.id299).toEqual(source.id299)
      const expected = { ...source, id0: live, id2: rows.id2 }
      delete (expected as typeof source).id1
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ rows: expected, other: source, counter: 2 })
      rows.id299!.n = 888
      writeLaneState(path, state)
      expect(JSON.parse(readFileSync(path, 'utf8')).rows.id299.n).toBe(888)
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a failed range copy retries a full atomic write even on the first save', () => {
  const dir = mkdtempSync(join(tmpdir(), 'row-copy-'))
  const file = new StateRowFile(dir)
  try {
    const path = join(dir, 'state.json')
    const source = Object.fromEntries(Array.from({ length: 300 }, (_, n) => [n, { n }]))
    const rows = packStateRows(source, file)
    file.copy = () => { throw Error('failed cache copy') }
    writeLaneState(path, { rows })
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ rows: source })
  } finally { file.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('a cache failure on the first save preserves startup changes to formerly running lanes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'row-boot-'))
  try {
    const run = Bun.spawnSync([process.execPath, '--no-env-file', '-e', `
      import { writeFileSync } from 'node:fs'
      import { StateRowFile } from './lanes-state-file.ts'
      import { lanesInit, noteTopicName } from './lanes.ts'
      const dir = process.env.LANES_DIR
      const lanes = Object.fromEntries(Array.from({ length: 300 }, (_, n) =>
        ['w' + n, { id: 'w' + n, kind: 'worker', status: n ? 'new' : 'running', thread: 't' + n, last: new Date().toISOString() }]))
      writeFileSync(dir + '/state.json', JSON.stringify({ lanes }))
      lanesInit({ role: 'tg', agent: 'desk', workspaceDir: dir, transcriptDir: dir, log() {} })
      StateRowFile.prototype.copy = StateRowFile.prototype.row = () => { throw Error('cache unavailable') }
      noteTopicName(123, 'first change')
      process.exit(0)
    `], { cwd: import.meta.dir, env: { ...process.env, HOME: dir, LANES_DIR: dir, GENESIS_LOGOS_URL: '' } })
    expect(run.success).toBe(true)
    const saved = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
    expect(saved.lanes.w0.status).toBe('idle')
    expect(saved.lanes.w299.status).toBe('new')
    expect(saved.topic_names['123']).toBe('first change')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
