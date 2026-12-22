import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { Journal } from './lanes-state.ts'
import { catchUpState, importState, LaneStore, openState, stageImport } from './lanes-store.ts'
import { history, stateChanges } from './lanes-retention.ts'

const dirs: string[] = []
function fixture() {
  const dir = mkdtempSync(join(tmpdir(),'lane-store-'))
  dirs.push(dir)
  return { dir, file:join(dir,'state.db'), input:join(dir,'state.jsonl') }
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir,{ recursive:true,force:true }) })
const jan = Date.parse('2025-01-31T23:59:59.999Z'), feb = jan+1, day = 86400_000

test('failed row and history writes roll back without changing live objects or notifying either observer', () => {
  const {file} = fixture(), j = new Journal(file)
  const live = j.write('msg','a','queued',{keep:true, clear:'yes'})!
  const changes: string[] = []
  j.observe(row => {
    const db = openState(file,true)
    try { changes.push((db.query('SELECT state FROM rows WHERE id=?').get(row.id) as any).state) }
    finally { db.close() }
  })
  j.observeLines(l => changes.push(String(l.rec)))
  const db = j['store']!.db
  for (const op of ['UPDATE ON rows','INSERT ON transitions']) {
    db.exec(`CREATE TRIGGER fail BEFORE ${op} BEGIN SELECT RAISE(ABORT,'rollback'); END`)
    expect(() => j.write('msg','a','done',{clear:null})).toThrow('rollback')
    expect(live).toMatchObject({state:'queued',version:1,clear:'yes'})
    expect(changes).toEqual([])
    expect([...stateChanges(file)]).toHaveLength(1)
    db.exec('DROP TRIGGER fail')
  }
  expect(j.write('msg','a','done',{clear:null})).toBe(live)
  expect(live.clear).toBeUndefined()
  expect(j.write('wake','a','no_wake')).toBeNull()
  expect(changes).toEqual(['done','msg','wake'])
  expect(db.query('SELECT count(*) AS n FROM rows').get()).toEqual({n:1})
  expect(db.query('SELECT count(*) AS n FROM transitions').get()).toEqual({n:3})
  j.close()
})

test('SIGKILL after both SQL writes but before commit preserves all 100 committed versions and rejects the 101st', () => {
  const {file} = fixture()
  const child = Bun.spawnSync([process.execPath,'--no-env-file','-e',`
    import { Journal } from './lanes-state.ts'
    const j = new Journal(process.argv[1])
    for (let i=1;i<=100;i++) j.write('event','a','open',{step:i})
    const store = j.store, project = store.project.bind(store)
    store.project = (r,done) => {
      project(r,done)
      if (store.db.inTransaction && store.count() === 101 && store.get('event','a').version === 101)
        process.kill(process.pid,'SIGKILL')
    }
    j.write('event','a','closed',{step:101})
  `,file],{cwd:import.meta.dir})
  expect(child.signalCode).toBe('SIGKILL')
  const boot = new Journal(file)
  expect(boot.load()).toBe(100)
  expect(boot.pending('event')).toMatchObject([{version:100,state:'open',step:100}])
  expect([...stateChanges(file)].map(c => c.step)).toEqual(Array.from({length:100},(_,i)=>i+1))
  expect(boot['store']!.db.query('PRAGMA integrity_check').get()).toEqual({integrity_check:'ok'})
  expect(boot.write('event','a','closed')?.version).toBe(101)
  boot.close()
})

test('offline import and automatic import preserve inputs, indexes, main paths and pending resume text', () => {
  for (const offline of [false,true]) {
    const {dir,input,file} = fixture()
    const ts = new Date(jan).toISOString()
    const lines = [
      {rec:'main',id:'g',state:'idle',pid:42,session_id:'a',transcript_path:'one',resume_items:[{key:'k',text:'pending'}]},
      {rec:'main',id:'g',state:'idle',pid:42,session_id:'b',transcript_path:'two',resume_items:[{key:'k',id:'ack'}]},
      {rec:'main',id:'g',state:'gone'},
      {rec:'msg',id:'m',state:'queued',created:'earlier',text:'字'.repeat(30000)},
      {rec:'msg',id:'m',state:'done',text:null},
      {rec:'wake',id:'m',state:'wake'},
    ].map(c => ({ts,...c}))
    const initial = lines.map(c => JSON.stringify(c)+'\n').join('')
    writeFileSync(input,initial)
    const indexes = ['journal-index.sqlite','journal-index.v2.sqlite','journal-index.v2.sqlite-wal','lanes-archive-index.sqlite']
    for (const name of indexes) writeFileSync(join(dir,name),name)
    if (offline) {
      const cli = (cmd: string) => Bun.spawnSync([process.execPath,'--no-env-file','lanes-store.ts',cmd,input,file],
        {cwd:import.meta.dir,env:{...process.env,LANES_DIR:dir}})
      expect(cli('import').success).toBe(true)
      expect(statSync(file+'.pending').mode & 0o077).toBe(0)
      expect(existsSync(file)).toBe(false)
      expect(readFileSync(input,'utf8')).toBe(initial)
      for (const name of indexes) expect(existsSync(join(dir,name))).toBe(true)
      expect(cli('catch-up').success).toBe(true)
      expect(existsSync(file+'.pending')).toBe(false)
    }
    const j = new Journal(file), logs: string[] = []
    expect(j.load(false,dir,m => logs.push(m))).toBe(6)
    if (!offline) expect(logs[0]).toMatch(/6 transitions in \d+ ms/)
    expect(existsSync(input)).toBe(false)
    expect(readFileSync(input+'.imported','utf8')).toBe(initial)
    for (const name of indexes) expect(readFileSync(join(dir,name+'.imported'),'utf8')).toBe(name)
    expect(statSync(file).mode & 0o077).toBe(0)
    expect(j.lastMain).toMatchObject({id:'g',state:'gone',version:3,session_started_at:ts})
    expect(j.mainTranscripts(42,jan).map(r=>r.transcript)).toEqual(['one','two'])
    expect(j.resumeText('k')).toBe('pending')
    expect(j.get('msg','m')).toMatchObject({created:'earlier',version:2})
    expect(j.get('msg','m')?.text).toBeUndefined()
    expect([...stateChanges(file)]).toEqual(lines)
    j.close()
    writeFileSync(input,initial)
    expect(() => importState(input,file)).toThrow('already exists')
    const boot = new Journal(input)
    expect(()=>boot.load()).toThrow('state.db and state.jsonl')
    boot.close()
  }
})

test('retention merges multiple months and clock jumps by seq, preserves active state and reopens expired records', () => {
  const {dir,file} = fixture()
  const now = feb+40*day
  let ts = jan
  const j = new Journal(file,()=>ts)
  j.write('main','g','in_turn',{pid:7,peer_claims:[{event:'e'}]})
  j.write('msg','m','bound',{event:'e',gen:'g'})
  ts = now
  j.write('wake','m','wake')
  ts = feb
  j.write('event','e','closed',{from:'peer',lane:'l',btcc_msg_id:'1'})
  j.write('run','r','exited',{lane:'l',event:'e',run:'r',ev:{btcc_msg_id:'1'}})
  j.write('event','e','closed',{btcc_msg_id:'2'})
  ts = jan
  j.write('msg','d','done',{kind:'digest',events:{e:2}})
  ts = now-30*day
  j.write('main','g','gone',{peer_claims:null})
  const before = j.snapshot(), all = [...stateChanges(file)]
  const reader = stateChanges(file)
  const first = reader.next().value
  for (let i=0;i<3;i++) j.expire(now,30,2)
  expect([first,...reader]).toEqual(all)
  expect(j.expire(now)).toEqual({transitions:0,rows:0})
  expect(readdirSync(join(dir,'archive')).sort()).toEqual(['transitions-2025-01.jsonl.gz','transitions-2025-02.jsonl.gz'])
  const db = j['store']!.db
  expect(db.query('SELECT count(*) AS n FROM rows').get()).toEqual({n:2})
  expect(db.query('SELECT count(*) AS n FROM transitions').get()).toEqual({n:2})
  expect([...history(db)].map(e=>e.seq)).toEqual([1,2,3,4,5,6,7,8])
  expect([...stateChanges(file,{reverse:true})]).toEqual(all.slice().reverse())
  expect([...stateChanges(file,{message:'1'})]).toEqual([all[4]!])
  expect(Journal.peerTurn(file,new Date(feb).toISOString(),'m').get('event','e')?.btcc_msg_id).toBe('2')
  expect(j.snapshot()).toEqual(before)
  j.close()
  const boot = new Journal(file,()=>now)
  expect(boot.load()).toBe(8)
  expect(boot.pending('msg').map(r=>r.id)).toEqual(['m'])
  expect(boot.snapshot()).toEqual(before)
  expect([...boot.unseenEvents()]).toEqual([])
  expect([...boot.runsFor('e')].map(r=>r.id)).toEqual(['r'])
  expect(boot.write('event','e','open',{lane:null})).toMatchObject({n:3,version:3,from:'peer'})
  expect(boot.get('event','e')?.lane).toBeUndefined()
  expect(boot.rows('event')).toHaveLength(1)
  expect([...boot.unseenEvents()]).toHaveLength(1)
  expect([...history(boot['store']!.db)].at(-1)?.seq).toBe(9)
  boot.close()
})

test('archive rollback, torn gzip tail and retry do not duplicate or lose entries', () => {
  const {dir,file} = fixture()
  const j = new Journal(file,()=>jan)
  j.write('msg','a','done')
  j.expire(feb+31*day)
  const gzip = join(dir,'archive','transitions-2025-01.jsonl.gz')
  const db = j['store']!.db
  j.write('msg','b','done')
  db.exec("CREATE TRIGGER fail BEFORE DELETE ON rows BEGIN SELECT RAISE(ABORT,'retry'); END")
  expect(()=>j.expire(feb+31*day)).toThrow('retry')
  expect([...stateChanges(file)].map(r=>r.id)).toEqual(['a','b'])
  db.exec('DROP TRIGGER fail')
  appendFileSync(gzip,Buffer.from([31,139,8]))
  expect(j.expire(feb+31*day)).toEqual({rows:1,transitions:1})
  expect([...stateChanges(file)].map(r=>r.id)).toEqual(['a','b'])
  expect(gunzipSync(readFileSync(gzip)).toString().trim().split('\n')).toHaveLength(4)
  expect(j.load()).toBe(2)
  expect(j.rows('msg').map(r=>r.id)).toEqual(['a','b'])
  j.close()
})

test('an inbox reader uses the paired tg database and cannot create or mutate its own state', async () => {
  const {readerStatePath} = await import('./lanes-store.ts?before-discovery')
  const {dir} = fixture(), inbox = join(dir,'.agent-inbox-state')
  const tg = join(dir,'.telegram-state/lanes/state.db')
  const path = readerStatePath(inbox,dir,true)
  expect(path).toBe(tg)
  expect([...stateChanges(path)]).toEqual([])
  expect(existsSync(tg)).toBe(false)
  const j = new Journal(tg)
  j.write('run','r','exited',{ev:{id:'mesh-100',text:'body'}})
  const db = openState(path,true)
  try {
    expect(() => db.exec('DELETE FROM rows')).toThrow()
    expect([...stateChanges(path,{message:'100'})]).toMatchObject([{rec:'run',id:'r'}])
  } finally { db.close(); j.close() }
  expect(existsSync(inbox)).toBe(false)
})

test('a reader can open a closed WAL database without sidecars but cannot create or change state', () => {
  const {dir,input,file} = fixture()
  expect(() => openState(file,true)).toThrow()
  expect(readdirSync(dir)).toEqual([])
  writeFileSync(input,first)
  stageImport(input,file,quiet)
  const pending = file+'.pending', before = readFileSync(pending)
  expect(readdirSync(dir).sort()).toEqual(['state.db.pending','state.db.writer','state.jsonl'])
  const reader = openState(pending,true)
  try {
    expect(reader.query('PRAGMA query_only').get()).toEqual({query_only:1})
    expect(reader.query('SELECT count(*) n FROM transitions').get()).toEqual({n:1})
    expect(() => reader.exec('DELETE FROM transitions')).toThrow()
    expect(() => reader.exec('CREATE TABLE unexpected(x)')).toThrow()
  } finally { reader.close(true) }
  expect(readFileSync(pending)).toEqual(before)
  if (process.env.LANES_TEST_PERSIST_WAL === '1') {
    expect(statSync(pending+'-wal').size).toBe(0)
    expect(statSync(pending+'-shm').size).toBeGreaterThan(0)
  }
})

test('readers request READWRITE without CREATE even where SQLite READONLY would succeed', () => {
  const {file} = fixture()
  openState(file).close(true)
  // Keep the constructor spy local to this child, including on Linux.
  const child = Bun.spawnSync([process.execPath,'--no-env-file','-e',`
    import { mock } from 'bun:test'
    import { Database, constants } from 'bun:sqlite'
    const Base = Database
    mock.module('bun:sqlite', () => ({constants, Database: class extends Base {
      constructor(path,options) { super(path,options); console.log(JSON.stringify(options)) }
    }}))
    const { openState } = await import('./lanes-store.ts')
    openState(process.argv[1],true).close(true)
  `,file],{cwd:import.meta.dir})
  expect(child.success,child.stderr.toString()).toBe(true)
  expect(JSON.parse(child.stdout.toString())).toEqual({readwrite:true,create:false})
})

test('comparison readers never import, repair, retire indexes or modify the folded state', () => {
  const {file,input,dir} = fixture()
  const reader = new Journal(file,Date.now,true)
  writeFileSync(input,first)
  expect(()=>reader.load()).toThrow()
  expect(readdirSync(dir)).toEqual(['state.jsonl'])
  importState(input,file,quiet)
  const index = join(dir,'journal-index.sqlite')
  writeFileSync(index,'untouched')
  try {
    expect(reader.load()).toBe(1)
    expect(reader.get('msg','a')?.state).toBe('done')
    expect(reader['store']!.db.query('PRAGMA query_only').get()).toEqual({query_only:1})
    expect(()=>reader.write('msg','a','queued')).toThrow('read-only')
    expect(()=>reader.expire()).toThrow('read-only')
    expect(readFileSync(index,'utf8')).toBe('untouched')
  } finally { reader.close() }
})

test('a non-Bun SQLite writer can initialize v1 and hand over an open item, then read the WAL', () => {
  const { file } = fixture()
  function python(script: string) {
    const result = Bun.spawnSync(['python3','-c',`
import sqlite3, json, sys
db = sqlite3.connect(sys.argv[1])
db.execute('pragma journal_mode=wal')
` + script, file],{cwd:import.meta.dir})
    expect(result.success, result.stderr.toString()).toBe(true)
  }
  python(`
db.executescript('BEGIN IMMEDIATE;\\n' + open('lanes-schema.sql').read())
ts = '2025-01-01T00:00:00.000Z'
data = json.dumps({'kind':'peer','text':'一'})
db.execute("INSERT INTO transitions(ts,rec,id,state,fields,ms) VALUES(?,'msg','m','queued',?,1735689600000)",(ts,data))
db.execute("UPDATE meta SET n=1,messages=1,last_message=1")
db.execute("INSERT INTO rows(n,rec,id,state,created,version,ts,terminal,ms,fields) VALUES(1,'msg','m','queued',?,1,?,0,1735689600000,?)",(ts,ts,data))
db.commit()
`)
  const j = new Journal(file)
  expect(j.load()).toBe(1)
  expect(j.pending('msg')[0]).toMatchObject({ text:'一', version:1 })
  j.write('msg','m','done',{text:null})
  python(`
assert db.execute('pragma user_version').fetchone()[0] == 1
state,version,terminal,fields = db.execute("SELECT state,version,terminal,fields FROM rows").fetchone()
assert (state,version,terminal,json.loads(fields)) == ('done',2,1,{'kind':'peer'})
assert json.loads(db.execute("SELECT fields FROM transitions WHERE seq=2").fetchone()[0]) == {'text':None}
`)
  j.close()
})

test('an interrupted cutover finishes the rename only for the identical source', () => {
  const { file, input } = fixture()
  const store = new LaneStore(file)
  writeFileSync(input,'{"ts":"2025-01-01","rec":"msg","id":"one","state":"done"}\n')
  store.import(input)
  store.close()
  const first = new Journal(file)
  expect(first.load()).toBe(1)
  first.close()
  expect(existsSync(input+'.imported')).toBe(true)
  writeFileSync(input,'{"ts":"2025-01-02","rec":"msg","id":"two","state":"queued"}\n')
  const boot = new Journal(file)
  expect(()=>boot.load()).toThrow('state.db and state.jsonl')
  expect(existsSync(input)).toBe(true)
  boot.close()
})

test('a missing or unrelated monthly file cannot silently destroy the previous history', () => {
  const {dir,file} = fixture()
  let j = new Journal(file,()=>jan)
  j.write('msg','a','done')
  const path = join(dir,'archive','transitions-2025-01.jsonl.gz')
  mkdirSync(join(dir,'archive'))
  writeFileSync(path,'unrelated')
  expect(()=>j.expire(feb+31*day)).toThrow('no matching state catalog')
  expect(readFileSync(path,'utf8')).toBe('unrelated')
  expect(j.failed).toBe(true)
  j.close()
  rmSync(path)
  j = new Journal(file,()=>jan)
  j.load()
  j.expire(feb+31*day)
  rmSync(path)
  j.write('msg','b','done')
  expect(()=>j.expire(feb+31*day)).toThrow('missing archive')
  expect(()=>[...stateChanges(file)]).toThrow()
  expect(j.failed).toBe(true)
  using reader = openState(file,true)
  expect(reader.query("SELECT state FROM rows WHERE id='b'").get()).toEqual({state:'done'})
  j.close()
})

const first = '{"rec":"msg","id":"a","state":"done"}\n'
const quiet = () => {}

test('a live import stops at the original LF boundary and catch-up joins a split UTF-8 line exactly once', () => {
  const {file,input} = fixture()
  const next = Buffer.from(JSON.stringify({rec:'msg',id:'a',state:'queued',text:'字'.repeat(30000)})+'\n')
  const split = next.lastIndexOf('字')+1
  writeFileSync(input,'invalid\n'+first)
  appendFileSync(input,next.subarray(0,split))
  const store = new LaneStore(file+'.pending')
  const project = store['project'].bind(store)
  store['project'] = (row,done) => {
    appendFileSync(input,next.subarray(split))
    project(row,done)
  }
  try {
    expect(store.import(input,true)).toMatchObject({count:1,invalid:1})
  } finally { store.close() }
  appendFileSync(input,'broken\n'+first.trimEnd())
  expect(catchUpState(input,file,quiet)).toEqual({added:2,count:3,invalid:2})
  const j = new Journal(file)
  expect(j.load()).toBe(3)
  expect(j.get('msg','a')).toMatchObject({version:3,text:'字'.repeat(30000),state:'done'})
  j.close()
})

for (const [reason,change] of [
  ['dev/ino mismatch', (path: string) => { renameSync(path,path+'.old'); writeFileSync(path,first) }],
  ['truncated', (path: string) => truncateSync(path,first.length-1)],
  ['SHA-256 mismatch', (path: string) => writeFileSync(path,first.replace('"a"','"b"'))],
] as const) {
  test('live import rejects a change during replay: '+reason, () => {
    const {file,input} = fixture()
    writeFileSync(input,first)
    const store = new LaneStore(file+'.import-test')
    store['project'] = () => change(input)
    try { expect(() => store.import(input,true)).toThrow(reason) } finally { store.close() }
    expect(existsSync(file+'.pending')).toBe(false)
    expect(existsSync(input+'.imported')).toBe(false)
  })
  test('catch-up refuses mismatched sources and keeps pending and source: '+reason, () => {
    const {file,input} = fixture()
    writeFileSync(input,first)
    stageImport(input,file,quiet)
    change(input)
    expect(() => catchUpState(input,file,quiet)).toThrow(reason)
    expect(existsSync(file)).toBe(false)
    expect(existsSync(file+'.pending')).toBe(true)
    expect(existsSync(input)).toBe(true)
    expect(existsSync(input+'.imported')).toBe(false)
  })
}

test('a failed tail rolls back earlier batches; a committed tail can retry publication without replay', () => {
  const {file,input} = fixture()
  writeFileSync(input,first)
  expect(() => catchUpState(input,file,quiet)).toThrow('missing pending')
  stageImport(input,file,quiet)
  expect(() => stageImport(input,file,quiet)).toThrow('already exists')
  appendFileSync(input,'{"rec":"wake","id":"a"}\n'.repeat(2000)+first)
  const store = new LaneStore(file+'.pending')
  try {
    store.db.exec("CREATE TRIGGER fail BEFORE INSERT ON transitions WHEN NEW.rec='msg' BEGIN SELECT RAISE(ABORT,'retry'); END")
    expect(() => store.catchUp(input)).toThrow('retry')
    expect(store.count()).toBe(1)
    store.db.exec('DROP TRIGGER fail')
    expect(store.catchUp(input).added).toBe(2001)
  } finally { store.close() }
  expect(catchUpState(input,file,quiet)).toEqual({added:0,count:2002,invalid:0})
})

test('a staged snapshot requires catch-up even with a valid journal', () => {
  for (const legacy of [true,false]) {
    const {file,input} = fixture()
    writeFileSync(input,first)
    stageImport(input,file,quiet)
    if (legacy) appendFileSync(input,first)
    else rmSync(input)
    expect(()=>new Journal(file).load()).toThrow('missing state.db')
    expect(existsSync(file)).toBe(false)
    expect(existsSync(file+'.pending')).toBe(true)
    if (legacy) expect(catchUpState(input,file,quiet).count).toBe(2)
  }
})

test('catch-up closes a varied SQL workload before publication and restores the Bun query cache limit', () => {
  const {file,input,dir} = fixture()
  const limit = Database.MAX_QUERY_CACHE_SIZE
  writeFileSync(input,first)
  stageImport(input,file,quiet)
  expect(Database.MAX_QUERY_CACHE_SIZE).toBe(limit)
  const changes = [
    {rec:'main',id:'g',pid:1,session_id:'s',transcript_path:'t',resume_items:[{key:'r',text:'x'}]},
    {rec:'event',id:'e',state:'closed',obligations:[{kind:'joey',state:'met',subject:'x'}]},
    {rec:'run',id:'r',state:'exited',ev:{id:'1'}},
    {rec:'msg',id:'a',state:'done',kind:'digest',events:{e:1},handoff_wakes:[1]},
  ]
  appendFileSync(input,changes.map(c => JSON.stringify(c)+'\n').join(''))
  expect(catchUpState(input,file,quiet).added).toBe(changes.length)
  expect(readdirSync(dir).filter(name => name.startsWith('state.db.pending'))).toEqual([])
  expect(Database.MAX_QUERY_CACHE_SIZE).toBe(limit)
})

test('an empty WAL or shared memory alone does not block boot, automatic import, stage or publication', () => {
  for (const mode of ['fresh','automatic','staged']) {
    const {file,input,dir} = fixture()
    writeFileSync(file+'-shm',Buffer.alloc(32768))
    if (mode !== 'fresh') {
      writeFileSync(file+'-wal','')
      writeFileSync(input,first)
    }
    if (mode === 'staged') {
      writeFileSync(file+'.pending-wal','')
      writeFileSync(file+'.pending-shm',Buffer.alloc(32768))
      stageImport(input,file,quiet)
      expect(catchUpState(input,file,quiet).count).toBe(1)
      expect(readdirSync(dir).filter(n=>n.startsWith('state.db.pending'))).toEqual([])
    }
    const j = new Journal(file)
    try { expect(j.load(false,dir,quiet)).toBe(mode === 'fresh' ? 0 : 1) }
    finally { j.close() }
    expect(readdirSync(dir).filter(n=>n.startsWith('state.db.import-'))).toEqual([])
  }
})

test('a nonempty orphan WAL or rollback journal still prevents replacement', () => {
  for (const suffix of ['-wal','-journal','.pending-wal']) {
    const {file,input} = fixture()
    writeFileSync(file+suffix,'unrecovered')
    expect(()=>new Journal(file).load()).toThrow('missing state.db')
    writeFileSync(input,first)
    expect(()=>stageImport(input,file,quiet)).toThrow('already exists')
    expect(readFileSync(file+suffix,'utf8')).toBe('unrecovered')
    expect(existsSync(file)).toBe(false)
  }
})

test('a busy checkpoint keeps the committed pending tail for a safe retry', () => {
  const {file,input} = fixture()
  writeFileSync(input,first)
  stageImport(input,file,quiet)
  const reader = openState(file+'.pending',true)
  try {
    reader.exec('BEGIN')
    expect(reader.query('SELECT count(*) n FROM transitions').get()).toEqual({n:1})
    appendFileSync(input,first)
    expect(()=>catchUpState(input,file,quiet)).toThrow('incomplete import checkpoint')
    expect(statSync(file+'.pending-wal').size).toBeGreaterThan(0)
    expect(existsSync(file)).toBe(false)
    expect(readFileSync(input,'utf8')).toBe(first+first)
  } finally { reader.close(true) }
  expect(catchUpState(input,file,quiet)).toEqual({added:0,count:2,invalid:0})
},10_000)

test('scan after two expirations reads F in block one then the current E in block two', () => {
  const j = new Journal(fixture().file,()=>jan)
  j.write('event','F','closed')
  j.write('event','E','closed',{value:1})
  j.expire(feb+31*day)
  j.write('event','E','open',{value:2})
  j.write('event','E','closed')
  j.expire(feb+31*day)
  const events = [...j.unseenEvents('digest')]
  expect(events.map(e=>[e.id,e.version])).toEqual([['F',1],['E',3]])
  j.write('msg','d','done',{kind:'digest',events:Object.fromEntries(events.map(e=>[e.id,e.version]))})
  expect([...j.unseenEvents('digest')]).toEqual([])
  j.close()
})

test('legacy fold accepts a valid last line without LF, invalid diagnostics cannot disable later peer retries', () => {
  const {file,input} = fixture()
  writeFileSync(input,'{"rec":5,"id":"x"}\n{"rec":"msg","id":6}\n' +
    '{"ts":"2025-01-01","rec":"main","id":"g","pid":1,"state":"in_turn","peer_claims":[]}')
  expect(stageImport(input,file,quiet)).toEqual({count:0,invalid:0})
  expect(catchUpState(input,file,quiet)).toEqual({added:1,count:1,invalid:0})
  const store = new LaneStore(file)
  expect(store.get('main','g')?.state).toBe('in_turn')
  store.db.exec('UPDATE meta SET invalid=3')
  store.write({ts:'2025-06-01',rec:'main',id:'g',state:'in_turn',prompt_id:'fresh',peer_claims:[]})
  store.close()
  expect(Journal.peerTurn(file,'2026-01-01','').lastMain?.id).toBe('g')
})

test('stage archives expired rows before downtime and catch-up can reopen one without losing history', () => {
  const {dir,input,file} = fixture()
  writeFileSync(input,'{"ts":"2025-01-01","rec":"event","id":"a","state":"closed","k":1}\n')
  stageImport(input,file,quiet)
  const pending = openState(file+'.pending',true)
  expect(pending.query('SELECT count(*) n FROM transitions').get()).toEqual({n:0})
  expect(pending.query('SELECT count(*) n FROM archived').get()).toEqual({n:1})
  expect(pending.query('PRAGMA freelist_count').get()).toEqual({freelist_count:0})
  pending.close()
  expect(existsSync(join(dir,'archive'))).toBe(false)
  appendFileSync(input,JSON.stringify({ts:new Date().toISOString(),rec:'event',id:'a',state:'open'})+'\n')
  expect(catchUpState(input,file,quiet).added).toBe(1)
  const j = new Journal(file)
  expect(j.load()).toBe(2)
  expect(j.get('event','a')).toMatchObject({k:1,version:2})
  expect([...stateChanges(file)].map(c=>c.state)).toEqual(['closed','open'])
  j.close()
})

test('boot schedules retention within three minutes', async () => {
  const {dir} = fixture()
  const L = await import('./lanes.ts?early-retention')
  const {spyOn} = await import('bun:test')
  const timer = spyOn(globalThis,'setTimeout')
  const old = process.env.LANES_DIR
  process.env.LANES_DIR = dir
  try {
    L.lanesInit({role:'tg',agent:'test',workspaceDir:dir,transcriptDir:dir,log(){}} as any)
    const first = timer.mock.calls.find(([,ms])=>Number(ms)>=60000 && Number(ms)<=180000)
    expect(first).toBeDefined()
    const expire = spyOn(L.__journal(),'expire')
    first![0]()
    expect(expire).toHaveBeenCalledTimes(1)
  } finally {
    timer.mockRestore()
    if (old == null) delete process.env.LANES_DIR
    else process.env.LANES_DIR = old
    L.__journal()?.close()
  }
})

test('a missing database with any migration evidence never boots empty', () => {
  for (const kind of ['imported','archive','migrated','-wal']) {
    const {file,input,dir} = fixture()
    if (kind === 'imported') writeFileSync(input+'.imported',first)
    if (kind === 'archive') mkdirSync(join(dir,'archive'))
    if (kind === '-wal') writeFileSync(file+'-wal','leftover')
    if (kind === 'migrated') {
      writeFileSync(input,first)
      importState(input,file,quiet)
      rmSync(input+'.imported')
      rmSync(file)
    }
    expect(()=>new Journal(file).load()).toThrow('missing state.db')
    expect(existsSync(file)).toBe(false)
  }
})

test('export merges archived changes, wakes and new writes without replacing an existing journal', () => {
  const {file,input} = fixture()
  const j = new Journal(file,()=>jan)
  j.write('event','a','closed',{v:1})
  j.write('wake','b','wake')
  j.expire(feb+31*day)
  j.write('event','a','open',{v:null})
  j.close()
  const run = () => Bun.spawnSync([process.execPath,'--no-env-file','lanes-store.ts','export',file,input],{cwd:import.meta.dir})
  expect(run().success).toBe(true)
  expect(run().success).toBe(false)
  expect(readFileSync(input,'utf8').trim().split('\n').map(l=>JSON.parse(l))).toEqual([...stateChanges(file)])
  expect(()=>new Journal(file).load()).toThrow('state.db and state.jsonl')
})

test('hot views, batch decisions and child status work with every gzip member offline', async () => {
  const {dir} = fixture(), previous = process.env.LANES_DIR
  process.env.LANES_DIR = dir
  const L = await import('./lanes.ts?offline-hot')
  try {
    L.lanesInit({role:'tg',agent:'test',workspaceDir:dir,transcriptDir:dir,log(){}} as any)
    const j = L.__journal(), now = Date.now()
    j.write('event','old','closed',{waits:[{mail_id:43,urgency:'defer',at:new Date(now-day).toISOString()}]})
    j.write('event','batch','closed',{batch:{cards:[43]}})
    j.write('run','old','exited',{lane:'x',run:'old',ev:{text:'cold'}})
    j.write('msg','orphaned','queued',{event:'old'})
    j.write('msg','settled','done')
    j.expire(now+40*day)
    const archive = join(dir,'lanes/archive')
    renameSync(archive,archive+'.offline')
    expect(L.mainQueueCounts(true)).toMatchObject({pending:0})
    expect(j.messageDone('settled')).toBe(true)
    L.batchTick(now)
    expect(j.rows('event',undefined,'waiting').map(e=>e.id)).toEqual(['old'])
    expect(j.rows('event',undefined,'recent')).toHaveLength(0)
    expect([...j.childRuns([{id:'x'}])]).toMatchObject([{run:'old'}])
    j.write('event','new','closed')
    expect(j.rows('event',undefined,'recent').map(e=>e.id)).toEqual(['new'])
    expect(j.pending('event')).toHaveLength(0)
    expect(()=>j.get('event','old')).toThrow()
  } finally {
    L.__journal()?.close()
    if (previous == null) delete process.env.LANES_DIR
    else process.env.LANES_DIR = previous
  }
})

test('indexed point, recent, tag, last exit and mailbox lookups need no table scan or sort', async () => {
  const {lookupSQL,recentSQL,tagSQL,headSQL,waitingSQL} = await import('./lanes-queries.ts')
  const s = new LaneStore(fixture().file)
  try {
    for (const sql of [lookupSQL,recentSQL,tagSQL(),headSQL,waitingSQL]) {
      const plan = s.db.query<{detail:string},[]>('EXPLAIN QUERY PLAN '+sql).all().map(r=>r.detail).join('\n')
      expect(plan).toContain('SEARCH')
      expect(plan).not.toMatch(/SCAN |TEMP B-TREE/)
    }
  } finally { s.close() }
})

test('old projection rebuild yields, resumes and repairs both cold and live tags, references, news and matters', async () => {
  const {file} = fixture()
  const seed = new Journal(file,()=>jan)
  seed.write('event','old','closed',{proposals:[{id:'p'}],waits:[{mail_id:2}],obligations:[{kind:'joey',state:'met',subject:'a'}]})
  seed.expire(feb+31*day)
  for (let i=0;i<140;i++) seed.write('event','new'+i,'closed',{proposals:[{id:'q'}]})
  seed.write('msg','d','done',{kind:'digest',events:{new1:1}})
  seed['store']!.db.exec('DELETE FROM tagged; DELETE FROM news; DELETE FROM matters; DELETE FROM shown; DELETE FROM waiting_events; UPDATE meta SET projection_version=0')
  seed.close()
  const first = new Journal(file)
  first.load()
  expect(()=>first.rows('event',undefined,'waiting')).toThrow('rebuilding')
  await Bun.sleep(2)
  first.close()
  const j = new Journal(file)
  j.load()
  await j.projectionsReady
  expect(j.rows('event',undefined,'waiting').map(e=>e.id)).toEqual(['old'])
  expect(j.rows('event',undefined,{reference:'proposal:p'}).map(e=>e.id)).toEqual(['old'])
  expect(j.rows('event',undefined,{matter:'a'}).map(e=>e.id)).toEqual(['old'])
  expect(j.rows('event',undefined,'proposals')).toHaveLength(141)
  expect([...j.unseenEvents()]).toHaveLength(140)
  expect(j['store']!.meta().projection_version).toBeGreaterThan(0)
  j.close()
})

for (const fingerprint of [false,true]) test('killed automatic import preserves a committed fingerprint='+fingerprint, () => {
  const {file,input,dir} = fixture()
  writeFileSync(input,first)
  const child = Bun.spawnSync([process.execPath,'--no-env-file','-e',`
    import {LaneStore,importState} from './lanes-store.ts'
    LaneStore.prototype.${fingerprint?'project':'import'} = () => process.kill(process.pid,'SIGKILL')
    importState(process.argv[1],process.argv[2])
  `,input,file],{cwd:import.meta.dir,
  })
  expect(child.signalCode).toBe('SIGKILL')
  const names = () => readdirSync(dir).filter(n=>n.startsWith('state.db.import-'))
  const snapshot = names().find(n=>/^state\.db\.import-[0-9a-f-]{36}$/.test(n))
  expect(snapshot).toBeDefined()
  const j = new Journal(file)
  if (fingerprint) {
    expect(()=>j.load(false,dir,quiet)).toThrow('interrupted state migration')
    expect(names()).toContain(snapshot!)
    expect(existsSync(file)).toBe(false)
    expect(stageImport(input,file,quiet).count).toBe(1)
    expect(catchUpState(input,file,quiet).count).toBe(1)
  }
  expect(j.load(false,dir,quiet)).toBe(1)
  expect(names()).toEqual([])
  j.close()
})

test('sonn inbox resolves the channel bot by loopback health, checks agent and logs a missing database', async () => {
  const {dir} = fixture(), workspace = join(dir,'.claude/workspace-telegram')
  const tg = join(dir,'.claude/channels/telegram'), inbox = join(workspace,'.agent-inbox-state')
  const api = await import('./lanes-store.ts?sonn')
  let agent = 'sonn'
  const server = Bun.serve({hostname:'127.0.0.1',port:0, fetch(req) {
    return new URL(req.url).pathname === '/healthz' ? Response.json({ok:true,plugin:'telegram-http',agent,state_dir:tg}) : new Response('',{status:404})
  }})
  const errors:string[] = []
  const probe = () => api.discoverInboxState(server.port!,'sonn',m=>errors.push(m))
  try {
    await probe()
    expect(errors.join(' ')).toContain('missing')
    const j = new Journal(api.statePath(tg))
    j.write('msg','one','queued')
    j.close()
    await probe()
    const path = api.readerStatePath(inbox,workspace,true)
    expect(path).toBe(api.statePath(tg))
    expect([...stateChanges(path)].length).toBe(1)
    expect(existsSync(api.statePath(join(workspace,'.telegram-state')))).toBe(false)
    agent = 'other'
    await probe()
    expect(()=>api.readerStatePath(inbox,workspace,true)).toThrow('unavailable')
  } finally { server.stop(true) }
})

test('an empty replacement of a migrated DB or a lost committed member must fail boot', () => {
  const {dir,file,input} = fixture()
  writeFileSync(input,'{"rec":"msg","id":"a","ts":"2024-01-01","state":"done"}\n')
  importState(input,file,quiet)
  rmSync(join(dir,'archive/transitions-2024-01.jsonl.gz'))
  expect(()=>new Journal(file).load()).toThrow('archive')
  truncateSync(file,0)
  expect(()=>new Journal(file).load()).toThrow('state.db')
  expect(statSync(file).size).toBe(0)
})

test('review6 3 an unlinked WAL inode is harmless, aliases of an existing sidecar still fail', () => {
  const {dir,file} = fixture()
  openState(file).close(true)
  const target = join(dir,'other')
  writeFileSync(target,'untouched')
  const child = Bun.spawnSync([process.execPath,'--no-env-file','-e',`
    import fs from 'node:fs'
    import { mock } from 'bun:test'
    const file = process.argv.at(-1)
    const lstat = fs.lstatSync
    mock.module('node:fs', () => ({...fs, lstatSync:(p,opts) => {
      if (p===file+'-wal' || p===file+'-shm') return {isFile:()=>true, nlink:0}
      return lstat(p,opts)
    }}))
    const { openState } = await import('./lanes-store.ts')
    openState(file,true).close(true)
    openState(file).close(true)
  `,file],{cwd:import.meta.dir})
  expect(child.exitCode,child.stderr.toString()).toBe(0)
  for (const suffix of ['-wal','-shm','-journal']) {
    const path = file+suffix
    rmSync(path,{force:true})
    for (const alias of [linkSync,symlinkSync]) {
      alias(target,path)
      for (const reader of [true,false]) expect(()=>openState(file,reader)).toThrow('unsafe state.db')
      rmSync(path)
    }
  }
  expect(readFileSync(target,'utf8')).toBe('untouched')
})
