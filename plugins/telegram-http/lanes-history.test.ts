import { Database } from 'bun:sqlite'
import { afterEach, expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { journalFiles, journalTail, rotateJournal } from './journal-files.ts'
import { LaneHistory } from './lanes-history.ts'
import { Journal } from './lanes-state.ts'
import { queryLedger } from './lanes-digest.ts'

const roots: string[] = []
function dir() {
  const root = mkdtempSync(join(tmpdir(), 'lanes-history-'))
  roots.push(root)
  return root
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

test('two rolls on one UTC day, a second day and a restart preserve every row in order', () => {
  const root = dir(), path = join(root, 'ledger.jsonl')
  const dates = ['2026-12-01','2026-12-02','2026-12-02','2026-12-03']
  const rows = dates.map((day, i) => JSON.stringify({ ts: day + 'T00:00:00Z', kind: 'action', lane: 'one', event: 'e', text: '第' + i + '筆' }))
  let history = new LaneHistory(root)
  try {
    for (const [i, text] of rows.entries()) {
      rotateJournal(path, Buffer.byteLength(text) + 1, 60, new Date(dates[i]!))
      appendFileSync(path, text + '\n')
      history.sync('ledger')
    }
    const files = journalFiles(path)
    expect(files.map(f => f.slice(root.length + 1))).toEqual(['ledger.20261202.jsonl','ledger.1.20261202.jsonl','ledger.20261203.jsonl','ledger.jsonl'])
    expect(files.map(f => readFileSync(f,'utf8').trim())).toEqual(rows)
    expect([...journalTail(files, 4096)].map(l => l.text)).toEqual(rows.slice().reverse())
    history.close()
    history = new LaneHistory(root)
    const source = history.sync('ledger').lookup(), day = Date.parse('2026-12-03T00:00:00Z')
    for (const q of [{ since: '-1d',kind:'action' },{ text:'第[01]筆' },{ kind:'unknown' }])
      expect(queryLedger(source,q,day)).toBe(queryLedger(rows.join('\n'),q,day))
    expect(history.actions('e','one').map(r => r.text)).toEqual(['第0筆','第1筆','第2筆','第3筆'])
  } finally { history.close() }
})

test('an unfinished append waits for its newline and a replacement retracts obsolete index rows', () => {
  const root = dir(), path = join(root,'lanes.jsonl'), h = new LaneHistory(root)
  try {
    const row = (n: number) => JSON.stringify({ kind:'exit', lane:'old', tokens_fresh:n, ts:'2026-12-01' })
    writeFileSync(path, row(99) + '\n' + row(111))
    expect(h.sync('lanes').lastFresh('old')).toBe(99)
    appendFileSync(path,'\n')
    expect(h.sync('lanes').lastFresh('old')).toBe(111)
    writeFileSync(path,row(777) + '\n')
    expect(h.sync('lanes').lastFresh('old')).toBe(777)
  } finally { h.close() }
})

test('an edited batch item in a rotated segment wins over more than a page of newer mentions', () => {
  const root = dir(), path = join(root, 'ledger.jsonl'), h = new LaneHistory(root)
  const id = 'item-82-v1', text = '完整內容'.repeat(400) + '末尾'
  const row = (text: string, refs = {}) => JSON.stringify({ ts: '2026-12-10T00:00:00Z', kind: 'fyi', lane: 'router', text, refs }) + '\n'
  try {
    const original = row('old', { record: id, summary_item: id })
    writeFileSync(path, original)
    rotateJournal(path, 0, 1)
    const newer = row(text, { settles: id, summary_item: id }) + row('mention ' + id).repeat(41)
    writeFileSync(path, newer)
    const q = { text: id }
    const answer = queryLedger(h.sync('ledger').lookup(), q, Date.now())
    expect(answer).toBe(queryLedger(original + newer, q, Date.now()))
    expect(answer).toContain('符合 1 筆')
    expect(answer).toContain(text)
    expect(answer).not.toContain('mention')
  } finally { h.close() }
})

function legacyIndex(path: string) {
  const db = new Database(path)
  db.exec(`CREATE TABLE src(id INTEGER PRIMARY KEY, journal TEXT, ident TEXT, name TEXT, bytes INTEGER DEFAULT 0,
    size INTEGER DEFAULT 0, mtime REAL DEFAULT 0, tail TEXT DEFAULT '', UNIQUE(journal,ident));
    CREATE TABLE ledger(id INTEGER PRIMARY KEY, src INTEGER REFERENCES src ON DELETE CASCADE, ts TEXT, ms INTEGER,
      lane TEXT, thread TEXT, event TEXT, kind TEXT, text TEXT, refs TEXT, record TEXT, settles TEXT, handoff TEXT, msg TEXT)`)
  return db
}

test('the offset index leaves the legacy database intact and resolves settlements, promises and messages across segments', () => {
  const root = dir(), path = join(root, 'ledger.jsonl'), legacyPath = join(root, 'journal-index.sqlite')
  const row = (text: string, refs: object, kind = 'action') => JSON.stringify({ kind, refs, lane: 'main', text, ts: '2026-12-01' }) + '\n'
  const old = row('start', { record: 'r' }) + row('promise', { from: 'main-tool', id: 'p' }, 'commitment')
    + row('handoff', { handoff: 'h' }, 'escalation') + row('sent', { btcc_msg_id: 'mesh-77' })
  const fresh = row('done', { settles: 'r', result: '找到了' }) + row('close', { commitment_done: 'p' })
    + row('next', { from: 'main-tool', id: 'q' }, 'commitment')
  writeFileSync(path, old)
  const legacy = legacyIndex(legacyPath)
  const st = statSync(path)
  legacy.query("INSERT INTO src(journal,ident,name,bytes,size,mtime) VALUES('ledger',?,'ledger.jsonl',?,?,?)")
    .run(st.dev + ':' + st.ino, st.size, st.size, st.mtimeMs)
  legacy.exec("INSERT INTO ledger(src,kind,text) VALUES(1,'action','obsolete')")
  legacy.close()
  const before = readFileSync(legacyPath)
  const h = new LaneHistory(root)
  try {
    expect(h.hasLedger()).toBe(false)
    h.sync('ledger')
    rotateJournal(path, 1, 1)
    writeFileSync(path, fresh)
    const lookup = h.sync('ledger').lookup()
    expect(h.promises().map(r => r.refs.id)).toEqual(['q'])
    expect([...h.messages('77')].map(r => r.text)).toEqual(['sent'])
    expect(lookup.handoff('h')).toEqual(['handoff'])
    for (const q of [{ kind: 'action' }, { text: '找到了' }, { kind: 'commitment' }])
      expect(queryLedger(lookup, q, 0)).toEqual(queryLedger(old + fresh, q, 0))
    expect(readFileSync(legacyPath)).toEqual(before)
    const check = new Database(join(root, 'journal-index.v2.sqlite'), { readonly: true })
    try {
      expect(check.query("SELECT name FROM pragma_table_info('ledger') WHERE name IN ('text','refs')").all()).toEqual([])
    } finally { check.close() }
  } finally { h.close() }
})

test('take adds peer evidence to a warm 1.59.54 index without resetting ledger offsets', () => {
  const root = dir(), path = join(dir(), 'state.jsonl'), index = join(root, 'journal-index.v2.sqlite')
  const at = '2026-12-14T00:00:00.000Z', j = new Journal(path, () => Date.parse(at))
  const claim = { item: '9', call: '42', claim: 'old', event: 'original' }
  j.write('event', claim.event, 'open', { from: 'eve', btcc_msg_id: '88' })
  j.write('main', 'g', 'in_turn', { pid: 12, peer_claims: [claim] })
  writeFileSync(join(root, 'ledger.jsonl'), JSON.stringify({ ts: at, kind: 'fyi', text: '原件', refs: { summary_item: 'item-9' } }) + '\n')
  new LaneHistory(root).sync('ledger').close()
  // Recreate the offset-only schema. An unusual row id distinguishes reuse from a rebuild.
  const old = new Database(index)
  old.exec('DROP TABLE peer_change; DROP TABLE peer_cursor; UPDATE ledger SET id=87')
  old.close()
  const boot = new Journal(path)
  expect(boot.load(true, root)).toBe(2)
  new Journal(path, () => Date.parse(at) + 1).write('main', 'g', 'idle', { peer_claims: null })
  const h = new LaneHistory(root)
  try {
    expect(Journal.peerTurn(path, at, '', root).lastMain?.peer_claims).toEqual([claim])
    expect(queryLedger(h.sync('ledger').lookup(), { text: 'item-9' }, 0)).toContain('原件')
    const db = new Database(index, { readonly: true })
    try {
      expect(db.query('SELECT id FROM ledger').all()).toEqual([{ id: 87 }])
      expect(db.query('SELECT bytes FROM peer_cursor').all()).toEqual([{ bytes: statSync(path).size }])
      expect(db.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
      expect(db.query('PRAGMA quick_check').get()).toEqual({ quick_check: 'ok' })
    } finally { db.close() }
  } finally { h.close() }
})

test('a peer index failure after staging folds each line once and leaves retries pending', () => {
  const root = dir(), path = join(dir(), 'state.jsonl'), j = new Journal(path)
  j.write('main', 'g', 'idle', { pid: 1 })
  j.write('msg', 'first', 'queued', { notif: { params: { content: '原文' } } })
  j.write('event', 'first', 'open', { text: 'still open' })
  j.write('msg', 'digest', 'done', { kind: 'digest', events: { first: 1 } })
  // Cross a 16 MiB replay boundary before failing the optional peer projection.
  const wake = JSON.stringify({ rec: 'wake', id: 'first', state: 'no_wake', reason: 'x'.repeat(32768) }) + '\n'
  for (let i = 0; i < 512; i++) appendFileSync(path, wake)
  const at = j.write('main', 'g', 'in_turn', { prompt_id: 'p', peer_claims: [] })!.ts
  j.write('msg', 'first', 'done')
  j.write('msg', 'digest', 'queued')
  j.write('event', 'last', 'open', { from: 'eve' })
  const db = LaneHistory.openIndex(root)
  try {
    db.exec(`CREATE TRIGGER stop_index BEFORE INSERT ON peer_change WHEN new.pos > 0
      BEGIN SELECT RAISE(ABORT,'fixture failure'); END`)
    const boot = new Journal(path), warnings: string[] = []
    expect(boot.load(true, root, s => warnings.push(s))).toBe(512 + 8)
    expect(boot.get('msg', 'first')?.notif.params.content).toBe('原文')
    expect(boot.pending('msg').map(r => r.id)).toEqual(['digest'])
    expect([...boot.unseenEvents()].map(r => r.id)).toEqual(['first', 'last'])
    expect(warnings.join(' ')).toContain('fixture failure')
    expect(boot.snapshot()).toEqual(j.snapshot())
    expect(boot.lastMain?.version).toBe(2)
    expect(() => Journal.peerTurn(path, at, '', root)).toThrow('fixture failure')
    expect(db.query('SELECT * FROM peer_cursor').all()).toEqual([])
    expect(db.query('SELECT * FROM peer_change').all()).toEqual([])
    db.exec('DROP TRIGGER stop_index')
    expect(Journal.peerTurn(path, at, '', root).lastMain?.prompt_id).toBe('p')
  } finally { db.close() }
})

function checkDowngrade(legacy: string) {
  const root = dir()
  writeFileSync(join(root, 'ledger.jsonl'), '{"ts":"2026-12-01","kind":"action","lane":"main","text":"before upgrade"}\n')
  function boot(plugin: string, phase = 'restore') {
    const result = Bun.spawnSync([process.execPath, '--no-env-file', '-e', `
      import { appendFileSync } from 'node:fs'
      import { join } from 'node:path'
      import assert from 'node:assert/strict'
      import { lanesInit, ledgerQueryTool, __journal } from './lanes.ts'
      const dir = process.env.LANES_DIR
      lanesInit({ role: 'tg', agent: 'desk', workspaceDir: dir, stateDir: join(dir, 'bot'), transcriptDir: dir, httpPort: 0, log() {} })
      console.log(ledgerQueryTool({ kind: 'action' }))
      if (process.argv[1] === 'append') {
        const j = __journal()
        j.write('event', 'work', 'open', { text: 'original', owner: 'router', obligations: [] })
        j.write('event', 'work', 'closed')
        j.write('run', 'attempt', 'exited', { event: 'work', ev: { text: 'completed' } })
        j.write('msg', 'summary', 'done', { kind: 'digest', events: { work: 2 } })
      } else if (process.argv[1] === 'restore') {
        const j = __journal()
        assert.equal(j.get('event', 'work').text, 'original')
        assert.equal(j.get('event', 'work').version, 2)
        assert.equal(j.get('run', 'attempt').ev.text, 'completed')
        assert.deepEqual(j.get('msg', 'summary').events, { work: 2 })
      }
      // Leave the new line for the downgraded daemon to index at startup.
      if (process.argv[1] === 'append') appendFileSync(join(dir, 'ledger.jsonl'),
        JSON.stringify({ ts: '2026-12-02', kind: 'action', lane: 'main', text: 'after upgrade' }) + '\\n')
      process.exit(0)
    `, phase], { cwd: plugin, env: { ...process.env, HOME: root, LANES_DIR: root,
      LANES_WAKE_DECIDE: '', LANES_JOURNAL_MAX_BYTES: '1048576', GENESIS_LOGOS_URL: '' } })
    expect(result.stderr.toString()).toBe('')
    expect(result.success).toBe(true)
    return result.stdout.toString()
  }
  const original = boot(legacy, 'read')
  expect(original).toContain('before upgrade')
  expect(boot(import.meta.dir, 'append')).toBe(original)
  // Populate the shared index before the old daemon opens it. A later
  // release of the claim must not change ownership at submission time.
  const state = join(root, 'bot', 'lanes', 'state.jsonl')
  const j = new Journal(state, () => Date.parse('2026-12-01T00:00:00Z'))
  const claim = { item: '9', call: '42', claim: 'original', event: 'request' }
  const at = j.write('main', 'g', 'in_turn', { pid: 12, peer_claims: [claim] })!.ts
  new Journal(state).load(true, root, message => { throw new Error(message) })
  const index = join(root, 'journal-index.v2.sqlite')
  const ino = statSync(index).ino
  const db = new Database(index, { readonly: true })
  try {
    expect(db.query('SELECT bytes FROM peer_cursor').get()).toEqual({ bytes: statSync(state).size })
  } finally { db.close() }
  const restored = boot(legacy)
  expect(restored).toContain('before upgrade')
  expect(restored).toContain('after upgrade')
  new Journal(state, () => Date.parse(at) + 1).write('main', 'g', 'idle', { peer_claims: null })
  expect(boot(import.meta.dir)).toBe(restored)
  expect(Journal.peerTurn(state, at, '', root).lastMain?.peer_claims).toEqual([claim])
  expect(statSync(index).ino).toBe(ino)
  expect(readdirSync(root).filter(name => name.includes('.bad-'))).toEqual([])
}

for (const [version, checkout, watch] of [
  ['1.59.53', process.env.LANES_15953_DIR, false],
  ['1.59.54', process.env.LANES_15954_DIR, false],
  ['1.59.55', process.env.LANES_15955_DIR, false],
  ['1.59.56', process.env.LANES_15956_DIR, false],
  ['1.59.57', process.env.LANES_15957_DIR, true],
] as const) {
  test.skipIf(!checkout)(`${version} reads completed work and both sides of a 1.59.58 ledger append on downgrade without rollback prep`, () => {
    expect(JSON.parse(readFileSync(join(checkout!, 'package.json'), 'utf8')).version).toBe(version)
    checkDowngrade(checkout!)
  })
  test.skipIf(!checkout)(`${version} preserves private watches, reminder revisions, bound peer ids and claim notes`, () => {
    const root = dir()
    // 1.59.57+ can deliver the saved watch directly. Earlier builds must leave it for the upgrade.
    for (const phase of watch ? ['seed', 'upgrade'] : ['seed', 'old', 'upgrade']) {
      const result = Bun.spawnSync([process.execPath, '--no-env-file', join(import.meta.dir, 'test-fixtures/lanes-downgrade.ts'), phase],
        { cwd: phase === 'old' || (watch && phase === 'upgrade') ? checkout! : import.meta.dir, env: { ...process.env, HOME: root, LANES_DIR: root,
          GENESIS_LANES: '1', LANES_INBOX_PORT: '', LANES_WAKE_DECIDE: '', GENESIS_LOGOS_URL: '' } })
      expect(result.success, phase + ' ' + result.stderr.toString()).toBe(true)
    }
  })
}

test('two daemons bootstrap one offset index while a legacy reader holds its database', async () => {
  const root = dir(), old = join(root, 'journal-index.sqlite')
  const legacy = legacyIndex(old)
  legacy.exec(`PRAGMA journal_mode=WAL; INSERT INTO ledger(text) VALUES('original');
    BEGIN; SELECT * FROM ledger`)
  const ino = statSync(old).ino
  writeFileSync(join(root, 'ledger.jsonl'), '{"ts":"2026-12-01","lane":"main","kind":"action","text":"first"}\n')
  const boot = async () => {
    const p = Bun.spawn([process.execPath, '--no-env-file', '-e', `
      import { LaneHistory } from './lanes-history.ts'
      const h = new LaneHistory(process.argv[1])
      console.log(JSON.stringify(h.sync('ledger').lookup().counts()))
      h.close()
    `, root], { cwd: import.meta.dir, stdout: 'pipe', stderr: 'pipe' })
    return Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  }
  try {
    const results = await Promise.all([boot(), boot()])
    for (const [output, errors, code] of results) {
      expect(errors).toBe('')
      expect(code).toBe(0)
      expect(JSON.parse(output)).toEqual({ action: 1 })
    }
    legacy.exec('COMMIT')
    expect(statSync(old).ino).toBe(ino)
    expect(legacy.query('SELECT text FROM ledger').all()).toEqual([{ text: 'original' }])
    expect(readdirSync(root).filter(name => name.includes('.bad-'))).toEqual([])
    const check = new Database(join(root, 'journal-index.v2.sqlite'), { readonly: true })
    try {
      expect(check.query('SELECT count(*) AS n FROM ledger').get()).toEqual({ n: 1 })
      expect(check.query('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
    } finally { check.close() }
  } finally { legacy.close() }
})

for (const mode of ['pull', 'take-pending', 'take-ack']) {
  test.skipIf(!process.env.LANES_15956_DIR)(`1.59.56 receives the correction and owes Joey after downgrade (${mode})`, () => {
    const root = dir()
    for (const phase of ['seed', 'old']) {
      const result = Bun.spawnSync([process.execPath, '--no-env-file', join(import.meta.dir, 'test-fixtures/handoff-downgrade.ts'), phase, mode],
        { cwd: phase === 'old' ? process.env.LANES_15956_DIR! : import.meta.dir, env: { ...process.env, HOME: root, LANES_DIR: root,
          GENESIS_LANES: '1', LANES_INBOX_PORT: '0', LANES_TG_PORT: '0', LANES_WAKE_DECIDE: '', GENESIS_LOGOS_URL: '' } })
      expect(result.success, phase + ' ' + result.stderr.toString()).toBe(true)
    }
  })
}

test('status reads only open promises across upgrade, settlement and removal of a segment', () => {
  const root = dir(), path = join(root, 'ledger.jsonl')
  const row = (id: string, done = false) => JSON.stringify({ kind: done ? 'action' : 'commitment', lane: 'main',
    refs: done ? { commitment_done: id } : { from: 'main-tool', id } }) + '\n'
  let rows = ''
  for (let i = 0; i < 3000; i++) rows += row(String(i)) + row(String(i), true)
  writeFileSync(path, rows + row('old'))
  const before = new LaneHistory(root).sync('ledger')
  before['db'].exec('DROP TRIGGER promise_append; DROP TRIGGER promise_remove; DROP TABLE open_promise')
  before.close()
  const h = new LaneHistory(root)
  try {
    const open = () => h.sync('ledger').promises().map(r => r.refs.id)
    expect(open()).toEqual(['old'])
    expect(h['db'].query('SELECT count(*) AS n FROM open_promise').get()).toEqual({ n: 1 })
    rotateJournal(path, 1, 1)
    writeFileSync(path, row('old', true) + row('fresh'))
    expect(open()).toEqual(['fresh'])
    writeFileSync(path, row('new'))
    expect(open()).toEqual(['new', 'old'])
    appendFileSync(path, row('old', true) + row('old'))
    expect(open()).toEqual(['old', 'new'])
  } finally { h.close() }
})
