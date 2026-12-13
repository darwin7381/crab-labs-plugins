import { Database } from 'bun:sqlite'
import { afterEach, expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { journalFiles, journalTail, rotateJournal } from './journal-files.ts'
import { LaneHistory } from './lanes-history.ts'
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
  legacyIndex(legacyPath).close()
  const before = readFileSync(legacyPath)
  const h = new LaneHistory(root)
  try {
    h.sync('ledger')
    rotateJournal(path, 1, 1)
    writeFileSync(path, fresh)
    const lookup = h.sync('ledger').lookup()
    expect(h.promises().map(r => r.refs.id)).toEqual(['q'])
    expect([...h.messages('77')].map(r => r.text)).toEqual(['sent'])
    expect(lookup.handoff('h')).toEqual(['handoff'])
    for (const q of [{ kind: 'action' }, { text: '找到了' }, { kind: 'commitment' }])
      expect(queryLedger(lookup, q, 0)).toEqual(queryLedger(old + fresh, q, 0))
    expect(readFileSync(legacyPath).equals(before)).toBe(true)
    const check = new Database(join(root, 'journal-index.v2.sqlite'), { readonly: true })
    try {
      expect(check.query("SELECT name FROM pragma_table_info('ledger') WHERE name IN ('text','refs')").all()).toEqual([])
    } finally { check.close() }
  } finally { h.close() }
})

test.skipIf(!process.env.LANES_15953_DIR)('1.59.53 starts and reads both sides of a 1.59.54 append without rollback prep', () => {
  const root = dir(), legacy = process.env.LANES_15953_DIR!
  writeFileSync(join(root, 'ledger.jsonl'), '{"ts":"2026-12-01","kind":"action","lane":"main","text":"before upgrade"}\n')
  function boot(plugin: string, append = false) {
    const result = Bun.spawnSync([process.execPath, '--no-env-file', '-e', `
      import { appendFileSync } from 'node:fs'
      import { join } from 'node:path'
      import { lanesInit, ledgerQueryTool } from './lanes.ts'
      const dir = process.env.LANES_DIR
      lanesInit({ role: 'tg', agent: 'desk', workspaceDir: dir, transcriptDir: dir, httpPort: 0, log() {} })
      console.log(ledgerQueryTool({ kind: 'action' }))
      // Leave the new line for the downgraded daemon to index at startup.
      if (process.argv[1] === 'append') appendFileSync(join(dir, 'ledger.jsonl'),
        JSON.stringify({ ts: '2026-12-02', kind: 'action', lane: 'main', text: 'after upgrade' }) + '\\n')
      process.exit(0)
    `, append ? 'append' : 'read'], { cwd: plugin, env: { ...process.env, HOME: root, LANES_DIR: root,
      LANES_WAKE_DECIDE: '', LANES_JOURNAL_MAX_BYTES: '1048576', GENESIS_LOGOS_URL: '' } })
    expect(result.stderr.toString()).toBe('')
    expect(result.success).toBe(true)
    return result.stdout.toString()
  }
  const original = boot(legacy)
  expect(original).toContain('before upgrade')
  expect(boot(import.meta.dir, true)).toBe(original)
  const restored = boot(legacy)
  expect(restored).toContain('before upgrade')
  expect(restored).toContain('after upgrade')
  expect(boot(import.meta.dir)).toBe(restored)
})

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
