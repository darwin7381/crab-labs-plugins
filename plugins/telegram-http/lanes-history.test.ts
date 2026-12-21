import { Database } from 'bun:sqlite'
import { afterEach, expect, test } from 'bun:test'
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { journalFiles, journalTail, rotateJournal } from './journal-files.ts'
import { LaneHistory, readLedger } from './lanes-history.ts'
import { Journal } from './lanes-state.ts'
import { LaneArchive } from './lanes-archive.ts'
import { catchUpState, exportState, importState, openState, stageImport } from './lanes-store.ts'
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
    const check = openState(join(root, 'lanes/state.db'), true)
    try {
      expect(check.query("SELECT name FROM pragma_table_info('ledger') WHERE name IN ('text','refs')").all()).toEqual([])
    } finally { check.close() }
  } finally { h.close() }
})

test('peer history and the independent ledger share one store without a peer cursor', () => {
  const root = dir(), path = join(root, 'lanes/state.db'), index = path
  const at = '2026-12-14T00:00:00.000Z', j = new Journal(path, () => Date.parse(at))
  const claim = { item: '9', call: '42', claim: 'old', event: 'original' }
  j.write('event', claim.event, 'open', { from: 'eve', btcc_msg_id: '88' })
  j.write('main', 'g', 'in_turn', { pid: 12, peer_claims: [claim] })
  writeFileSync(join(root, 'ledger.jsonl'), JSON.stringify({ ts: at, kind: 'fyi', text: '原件', refs: { summary_item: 'item-9' } }) + '\n')
  new LaneHistory(root).sync('ledger').close()
  // An unusual row id distinguishes reuse from a rebuild.
  j['store']!.db.exec('UPDATE ledger SET id=87')
  const boot = new Journal(path)
  expect(boot.load(true, root)).toBe(2)
  const later = new Journal(path, () => Date.parse(at) + 1)
  later.write('main', 'g', 'idle', { peer_claims: null })
  later.close()
  boot.close()
  j.close()
  const h = new LaneHistory(root)
  try {
    expect(Journal.peerTurn(path, at, '', root).lastMain?.peer_claims).toEqual([claim])
    expect(queryLedger(h.sync('ledger').lookup(), { text: 'item-9' }, 0)).toContain('原件')
    const db = openState(index, true)
    try {
      expect(db.query('SELECT id FROM ledger').all()).toEqual([{ id: 87 }])
      expect(db.query("SELECT name FROM sqlite_master WHERE name LIKE 'peer_%'").all()).toEqual([])
      expect(db.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
      expect(db.query('PRAGMA quick_check').get()).toEqual({ quick_check: 'ok' })
    } finally { db.close() }
  } finally { h.close() }
})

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

// Point at the 99b11fe plugins/telegram-http checkout. Each phase loads its own code.
const legacy = process.env.LANES_15961_DIR
for (const mode of ['watch', 'pull', 'take-pending', 'take-ack']) {
  test.skipIf(!legacy)(`automatic upgrade from 1.59.61 preserves outstanding work (${mode})`, () => {
    const root = dir(), watch = mode === 'watch'
    const script = join(import.meta.dir, 'test-fixtures', watch ? 'lanes-upgrade.ts' : 'handoff-upgrade.ts')
    const state = join(root, watch ? 'bot' : '', 'lanes')
    for (const phase of ['seed','upgrade']) {
      const result = Bun.spawnSync([process.execPath, '--no-env-file', script, phase, mode], {
        cwd: phase === 'seed' ? legacy! : import.meta.dir,
        env: { ...process.env, HOME: root, LANES_DIR: root, GENESIS_LANES: '1',
          LANES_INBOX_PORT: watch ? '' : '0', LANES_TG_PORT: '0', LANES_WAKE_DECIDE: '', GENESIS_LOGOS_URL: '' }
      })
      expect(result.success, phase + ' ' + result.stderr.toString()).toBe(true)
      expect(statSync(join(state, phase === 'seed' ? 'state.jsonl' : 'state.db')).size).toBeGreaterThan(0)
    }
    expect(statSync(join(state,'state.jsonl.imported')).size).toBeGreaterThan(0)
  })
}

test('review5 single writer indexes large histories without a second process', async () => {
  const {prepareLaneHistory, laneHistory, closeLaneHistory} = await import('./lanes-history.ts')
  const root = dir(), path = join(root,'state.db')
  writeFileSync(join(root,'lanes.jsonl'), ' '.repeat(8*1024*1024)+'\n'+JSON.stringify({kind:'exit',lane:'x',tokens_fresh:44})+'\n')
  const {spyOn} = await import('bun:test')
  const spy = spyOn(Bun,'spawnSync')
  try {
    prepareLaneHistory(root,path)
    prepareLaneHistory(root,path)
    expect(spy.mock.calls).toHaveLength(0)
    expect(laneHistory(root,path).lastFresh('x')).toBe(44)
  } finally { spy.mockRestore(); closeLaneHistory(path) }
})

test('review5 single writer shares the FULL connection until the last index closes', () => {
  const root = dir(), path = join(root,'lanes/state.db'), j = new Journal(path)
  j.load()
  const history = new LaneHistory(root,path), archive = new LaneArchive(root)
  const db = j['store']!.db
  try {
    expect(history['db'] === db).toBe(true)
    expect(archive['db'] === db).toBe(true)
    expect(db.query('PRAGMA synchronous').get()).toEqual({synchronous:2})
    using reader = openState(path,true)
    expect(reader.query('PRAGMA query_only').get()).toEqual({query_only:1})
    expect(reader === db).toBe(false)
    reader.exec('BEGIN')
    reader.query('SELECT * FROM meta').get()
    archive.close()
    history.close()
    j.write('event','next','open')
    expect(reader.query('SELECT count(*) n FROM transitions').get()).toEqual({n:0})
  } finally { archive.close(); history.close(); j.close() }
})

test('review5 single writer refuses migration, export and another process until shutdown', () => {
  const root = dir(), path = join(root,'lanes/state.db'), src = join(root,'out.jsonl')
  const j = new Journal(path)
  j.write('event','e','open')
  try {
    for (const operation of [()=>exportState(path,src),()=>importState(src,path),()=>stageImport(src,path),()=>catchUpState(src,path),()=>openState(path).close()])
      expect(operation).toThrow(/writer in use/)
    const result = Bun.spawnSync([process.execPath,'--no-env-file','-e',`
      import {Journal} from './lanes-state.ts'
      import {exportState,openState} from './lanes-store.ts'
      using reader = openState(process.argv[1],true)
      if (!reader.query('PRAGMA query_only').get().query_only) process.exit(2)
      for (const run of [()=>new Journal(process.argv[1]).load(),()=>exportState(process.argv[1],process.argv[2])]) {
        try { run(); process.exit(3) } catch(e) { if (!/writer in use/.test(String(e))) throw e }
      }`,path,src],{cwd:import.meta.dir})
    expect(result.exitCode,result.stderr.toString()).toBe(0)
  } finally { j.close() }
  expect(exportState(path,src)).toBe(1)
})

test('review6 boot stages all three histories and extends their complete-line offsets after rotation', () => {
  const work = dir(), root = dir(), path = join(root,'state.db'), input = join(root,'state.jsonl')
  const previous = process.env.LANES_DIR
  const ledger = join(work,'ledger.jsonl'), row = (n:number)=>JSON.stringify({lane:'main',kind:'action',text:'body',refs:{btcc_msg_id:n}})
  writeFileSync(input,'{"rec":"event","state":"open","id":"e","ts":"2026-01-01T00:00:00Z"}\n')
  writeFileSync(ledger,row(1)+'\n'+row(2).slice(0,10))
  writeFileSync(join(work,'lanes.jsonl'),'{"lane":"x","kind":"closed","ts":"then"}\n')
  writeFileSync(join(work,'routing.jsonl'),'{"lane":"x","rule":"peer"}\n')
  try {
    process.env.LANES_DIR = work
    stageImport(input,path,()=>{})
  } finally {
    if (previous === undefined) delete process.env.LANES_DIR
    else process.env.LANES_DIR = previous
  }
  {
    using db = openState(path+'.pending',true)
    expect(db.query('SELECT count(*) AS n FROM src').get()).toEqual({n:3})
    expect(db.query('SELECT bytes FROM src WHERE journal=?').get('ledger')).toEqual({bytes:row(1).length+1})
    expect(db.query('SELECT msg FROM ledger').all()).toEqual([{msg:'1'}])
    expect(db.query('SELECT ts FROM life').get()).toEqual({ts:'then'})
    expect(db.query('SELECT rule FROM route').get()).toEqual({rule:'peer'})
  }
  appendFileSync(ledger,row(2).slice(10)+'\n')
  rotateJournal(ledger,1,1)
  appendFileSync(ledger,row(3)+'\n')
  catchUpState(input,path,()=>{})
  const h = new LaneHistory(work,path)
  try {
    const db = h['db']
    db.exec("CREATE TRIGGER no_replay BEFORE INSERT ON ledger WHEN NEW.msg='1' BEGIN SELECT RAISE(ABORT,'replayed'); END")
    h.sync('ledger').sync('routing').sync('lanes')
    expect(db.query('SELECT msg FROM ledger ORDER BY id').all()).toEqual([{msg:'1'},{msg:'2'},{msg:'3'}])
    expect(h.hasLedger()).toBe(true)
    expect([...h.messages('2')][0]?.text).toBe('body')
  } finally { h.close() }
})

test('review7 5 ledger_msg seeks both keys in descending order without a sort',async()=>{
  const {messagePlan} = await import('./test-fixtures/state-message-bench.ts')
  const root = dir(), h = new LaneHistory(root)
  try {
    writeFileSync(join(root,'ledger.jsonl'),['17','mail-17','17','18'].map((id,n)=>JSON.stringify({
      kind:'action',text:String(n),refs:{btcc_msg_id:id}})+'\n').join(''))
    h.sync('ledger')
    h['db'].exec("UPDATE ledger SET msg='mail-17' WHERE id=2")
    expect([...h.messages('17')].map(r=>r.text)).toEqual(['2','1','0'])
    const plan = messagePlan(h).join('\n')
    expect(plan).toContain('SEARCH ledger USING INDEX ledger_msg (msg=?)')
    expect(plan).not.toMatch(/TEMP B-TREE|SCAN ledger|ledger_kind_ms/)
  } finally { h.close() }
})

for (const handoff of [false,true]) test('review8 8 discard partial index matches before reading all segments, handoff='+handoff,()=>{
  const root = dir(), h = new LaneHistory(root)
  const id = handoff?'ho-17':'17'
  try {
    const file = join(root,'ledger.jsonl')
    const row = (text:string)=>JSON.stringify({text,kind:handoff?'escalation':'action',refs:handoff?{handoff:id}:{btcc_msg_id:17}})+'\n'
    writeFileSync(file,row('first')+row('same'))
    rotateJournal(file,1,1)
    writeFileSync(file,row('same')+row('last'))
    h.sync('ledger')
    h['db'].exec('UPDATE ledger SET start=9999999 WHERE id=2')
    let reads = 0
    const original = LaneHistory.prototype.messages
    LaneHistory.prototype.messages = function*(...args) {
      for (const row of original.apply(this,args)) { reads++; yield row }
    }
    try {
      const rows = readLedger(root,h.path,id,handoff)
      expect(rows.next().value?.text).toBe('last')
      expect(reads).toBe(2) // both newer rows read before the bad offset, neither handed out twice
      expect([...rows].map(r=>r.text)).toEqual(['same','same','first'])
    } finally { LaneHistory.prototype.messages = original }
  } finally { h.close() }
})

test('round14 a lagging index reads only handoff hits and complete rows after the cursor',async()=>{
  const {MessageTool} = await import('./message-tool.ts')
  const root = dir(), file = join(root,'ledger.jsonl'), id = 'ho-17'
  const row = (text:string,handoff=id)=>JSON.stringify({lane:'one',kind:'escalation',text,refs:{handoff}})+'\n'
  const other = row('unrelated','ho-18'), split = Buffer.from(row('補充二'))
  const cut = split.indexOf('二')+1
  writeFileSync(join(root,'ledger.20261201.jsonl'),row('原文')+other.repeat(50))
  writeFileSync(file,other.repeat(50)+row('補充一'))
  appendFileSync(file,split.subarray(0,cut))
  const h = new LaneHistory(root).sync('ledger')
  try {
    appendFileSync(file,split.subarray(cut))
    appendFileSync(file,other+row('補充三')+row('unfinished').trimEnd())
    const expected = [...readLedger(root,undefined,id,true)].reverse().map(r=>r.text)
    expect(expected).toEqual(['原文','補充一','補充二','補充三'])
    const tool = new MessageTool('me',root,root,root)
    const parse = JSON.parse
    let reads = 0
    JSON.parse = (text,reviver)=>{
      const r = parse(text,reviver)
      if (r?.kind==='escalation') reads++
      return r
    }
    try {
      expect(await tool.call({id})).toEndWith('\n'+expected.join('\n\n'))
    } finally { JSON.parse = parse }
    expect(h.hasLedger()).toBe(false) // the reader never advances the writer's cursor
    expect(reads).toBe(5) // two index hits plus three complete tail rows
  } finally { h.close() }
})

test('round14 an append can change mtime before the new size is visible',()=>{
  const root = dir(), file = join(root,'ledger.jsonl'), id = 'ho-17'
  const row = (text:string,handoff=id)=>JSON.stringify({kind:'escalation',text,refs:{handoff}})+'\n'
  const prefix = row('other','ho-18').repeat(10)
  writeFileSync(file,prefix+row('original'))
  const h = new LaneHistory(root).sync('ledger')
  const read = ()=>[...readLedger(root,h.path,id,true)].map(r=>r.text)
  const parse = JSON.parse
  let reads = 0
  try {
    // Pin the intermediate state for the entire lookup, including fstat.
    utimesSync(file,1,1)
    expect(h.hasLedger()).toBe(false)
    JSON.parse = (text,reviver)=>{
      const r = parse(text,reviver)
      if (r?.kind==='escalation') reads++
      return r
    }
    try { expect(read()).toEqual(['original']) } finally { JSON.parse = parse }
    expect(reads).toBe(1)
    // Same size but a changed cursor marker must invalidate the old hit.
    writeFileSync(file,prefix+row('original','ho-18'))
    utimesSync(file,2,2)
    expect(read()).toEqual([])
  } finally { h.close() }
})

for (const gap of [false,true]) test('review9 2 unpaired handoff survives a roll between listing and open, gap='+gap,()=>{
  const root = dir(), file = join(root,'ledger.jsonl')
  const row = (text:string)=>JSON.stringify({lane:'one',kind:'escalation',text,refs:{handoff:'ho-17'}})+'\n'
  writeFileSync(join(root,'ledger.20261201.jsonl'),row('first'))
  writeFileSync(file,row('original'))
  // Force the race at readdir, including the interval between rename and create.
  const child = Bun.spawnSync([process.execPath,'--no-env-file','-e',`
    import fs from 'node:fs'
    import { mock } from 'bun:test'
    const [root,file,correction] = process.argv.slice(1)
    const list = fs.readdirSync
    let rolled = false
    mock.module('node:fs',()=>({...fs,readdirSync:(dir,...args)=>{
      const files = list(dir,...args)
      if (dir===root && !rolled) {
        rolled = true
        if (correction) {
          rotateJournal(file,1,1,new Date('2026-12-02'))
          fs.appendFileSync(file,correction)
        } else fs.renameSync(file,root+'/ledger.20261202.jsonl')
      }
      return files
    }}))
    const {rotateJournal} = await import('./journal-files.ts')
    const {discoverInboxState} = await import('./lanes-store.ts')
    const {MessageTool} = await import('./message-tool.ts')
    process.env.CHANNEL_INBOX_ONLY = '1'
    await discoverInboxState(0,'first',()=>{})
    const tool = new MessageTool('me',root,root,root)
    const text = await tool.call({id:'ho-17'})
    if (!rolled) throw Error('roll not triggered')
    process.stdout.write(text)
  `,root,file,gap?'':row('correction')],{cwd:import.meta.dir})
  expect(child.exitCode,child.stderr.toString()).toBe(0)
  expect(child.stdout.toString().split('\n').slice(1).join('\n')).toBe('first\n\noriginal'+(gap?'':'\n\ncorrection'))
})

test.skipIf(process.getuid?.()===0)('review8 8 an unreadable original never leaves a correction as the entire handoff',async()=>{
  const {MessageTool} = await import('./message-tool.ts')
  const root = dir(), file = join(root,'ledger.jsonl'), id = 'ho-17'
  const row = (text:string)=>JSON.stringify({lane:'lane1',kind:'escalation',text,refs:{handoff:id}})+'\n'
  writeFileSync(file,row('只在測試區執行'))
  rotateJournal(file,1,1)
  writeFileSync(file,row('補充：改成下午'))
  const original = journalFiles(file)[0]!, h = new LaneHistory(root)
  try {
    h.sync('ledger')
    const tool = new MessageTool('me',root,root,root)
    expect(await tool.call({id})).toEndWith('只在測試區執行\n\n補充：改成下午')
    chmodSync(original,0)
    expect(h.hasLedger()).toBe(true)
    expect(await tool.call({id})).toBe('查無訊息 ho-17。')
    for (const source of [h.path,undefined])
      expect(()=>readLedger(root,source,id,true).next()).toThrow(/EACCES/)
  } finally { chmodSync(original,0o600); h.close() }
})

test('review8 8 MessageTool collects all matching rows on one short-lived reader before disambiguation',async()=>{
  const {MessageTool} = await import('./message-tool.ts')
  const root = dir(), h = new LaneHistory(root)
  const mail = JSON.stringify({kind:'action',lane:'main',text:'send_to_agent(mail) → peer：ok',refs:{btcc_msg_id:'mail-17',line:'mail'}})+'\n'
  writeFileSync(join(root,'ledger.jsonl'),mail.repeat(12))
  h.sync('ledger')
  const tool = new MessageTool('me',root,root,root)
  tool.remember('call',17,'peer','me','cached')
  const prepare = Database.prototype.prepare, messages = LaneHistory.prototype.messages
  const readers = new Set<Database>()
  let read = 0
  Database.prototype.prepare = function(sql:string,...args:any[]) {
    if (this.filename===h.path && /FROM (transitions|ledger)\b/.test(sql)) readers.add(this)
    return prepare.call(this,sql,...args)
  } as typeof prepare
  LaneHistory.prototype.messages = function*(...args) {
    for (const row of messages.apply(this,args)) { read++; yield row }
  }
  try {
    expect(await tool.call({id:17})).toContain('請指定 mesh 17 或 mail-17')
    expect({readers:readers.size,read}).toEqual({readers:1,read:12})
    for (const db of readers) expect(()=>db.query('SELECT 1').get()).toThrow()
  } finally { Database.prototype.prepare = prepare; LaneHistory.prototype.messages = messages; h.close() }
})
