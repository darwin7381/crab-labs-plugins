import { RowQueries } from './lanes-queries.ts'
import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Journal } from './lanes-state.ts'
import { catchUpState, exportState, importState, openState, stageImport } from './lanes-store.ts'
import { stateChanges } from './lanes-retention.ts'

const roots:string[] = []
const quiet = () => {}
const ts = '2025-01-01T00:00:00.000Z'
const one = JSON.stringify({ts,rec:'event',id:'first',state:'open'})+'\n'
function fixture() {
  const root = mkdtempSync(join(tmpdir(),'recovery-')), dir = join(root,'lanes')
  roots.push(root)
  mkdirSync(dir)
  return {root,dir,file:join(dir,'state.db'),src:join(dir,'state.jsonl'),gzip:join(dir,'archive/transitions-2025-01.jsonl.gz')}
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root,{recursive:true,force:true}) })

async function disabled(root:string) {
  const L = await import('./lanes.ts?recovery-'+encodeURIComponent(root))
  const alerts:string[] = []
  L.lanesInit({role:'tg',agent:'test',stateDir:root,workspaceDir:root,transcriptDir:root,log:quiet,
    stateAlert:(m:string)=>alerts.push(m)} as any)
  try {
    expect(L.lanesStartup).toBe('failed')
    expect(alerts).toHaveLength(1)
    expect(L.LANES_ON).toBe(false)
  } finally { L.__journal()?.close() }
}

test('1 truncated input after staging disables lanes without discarding either source', async () => {
  const {root,file,src} = fixture()
  writeFileSync(src,one)
  stageImport(src,file,quiet)
  truncateSync(src,0)
  expect(()=>catchUpState(src,file,quiet)).toThrow('truncated')
  await disabled(root)
  expect(existsSync(file)).toBe(false)
  expect(statSync(src).size).toBe(0)
  using pending = openState(file+'.pending',true)
  expect(pending.query('SELECT count(*) n FROM rows').get()).toEqual({n:1})
})

for (const kind of ['vacuum','removed','zero','replacement']) test('3 cannot restart on an empty store after '+kind, async () => {
  const {root,src,file} = fixture()
  if (kind === 'vacuum') {
    writeFileSync(src,one)
    importState(src,file,quiet)
  } else {
    const j = new Journal(file)
    j.write('event','first','open')
    j['store']!.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    j.close()
  }
  renameSync(file,file+'.backup')
  if (kind === 'zero') writeFileSync(file,'')
  if (kind === 'vacuum') {
    const db = new Database(file,{create:true})
    db.exec('VACUUM')
    db.close()
    expect(statSync(file).size).toBeGreaterThan(0)
  }
  if (kind === 'replacement') {
    const other = fixture(), blank = new Journal(other.file)
    blank.load()
    blank.close()
    copyFileSync(other.file,file)
  }
  await disabled(root)
  if (kind === 'removed') expect(existsSync(file)).toBe(false)
})

function archived(id:string) {
  const f = fixture(), j = new Journal(f.file,()=>Date.parse(ts))
  j.write('event',id,'closed',{from:id,text:id.repeat(8)})
  j.expire()
  j.close()
  return f
}

test('4 a different database’s valid gzip of the same size disables lanes and prevents export', async () => {
  const a = archived('A'), b = archived('B')
  expect(statSync(a.gzip).size).toBe(statSync(b.gzip).size)
  copyFileSync(b.gzip,a.gzip)
  await disabled(a.root)
  expect(()=>exportState(a.file,a.src)).toThrow(/archive/)
  expect(existsSync(a.src)).toBe(false)
})
test('4 swapping a member after a successful read cannot poison a cached row or reopen it', () => {
  const a = archived('A'), b = archived('B'), j = new Journal(a.file)
  try {
    j.load()
    expect(j.get('event','A')?.from).toBe('A')
    renameSync(b.gzip,a.gzip)
    expect(()=>j.get('event','A')).toThrow(/archive/)
    expect(()=>j.write('event','A','open')).toThrow(/archive/)
    expect(j.failed).toBe(true)
    using reader = openState(a.file,true)
    expect(reader.query("SELECT seq FROM sqlite_sequence WHERE name='transitions'").get()).toEqual({seq:1})
    expect(j.pending('event')).toHaveLength(0)
  } finally { j.close() }
})
for (const reader of ['writer','history']) test('4 an identical foreign row trips one running router alert via '+reader, async () => {
  const a = archived('A'), b = archived('A')
  const L = await import('./lanes.ts?live-archive-'+reader)
  const alerts:string[] = []
  L.lanesInit({role:'tg',agent:'test',stateDir:a.root,workspaceDir:a.root,transcriptDir:a.root,log:quiet,
    stateAlert:(m:string)=>alerts.push(m)} as any)
  const j = L.__journal()
  try {
    expect(L.lanesStartup).toBeUndefined()
    copyFileSync(b.gzip,a.gzip)
    if (reader === 'history') expect(()=>[...stateChanges(a.file)]).toThrow(/archive/)
    else expect(()=>j.write('event','A','open')).toThrow(/archive/)
    expect(()=>j.write('event','other','open')).toThrow(/archive/)
    await Promise.resolve()
    expect(L.lanesStartup).toBe('failed')
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toContain('archive')
  } finally { j.close() }
})

for (const foreign of [true,false]) test('4 retry a rolled-back first member, foreign='+foreign, () => {
  const a = fixture(), b = archived('B'), j = new Journal(a.file,()=>Date.parse(ts))
  try {
    j.write('event','A','closed')
    const db = j['store']!.db
    db.exec("CREATE TRIGGER fail BEFORE DELETE ON rows BEGIN SELECT RAISE(ABORT,'reject'); END")
    expect(()=>j.expire()).toThrow('reject')
    db.exec('DROP TRIGGER fail')
    if (!foreign) {
      expect(j.expire()).toEqual({rows:1,transitions:1})
      expect([...stateChanges(a.file)].map(c=>c.id)).toEqual(['A'])
      return
    }
    copyFileSync(b.gzip,a.gzip)
    expect(()=>j.expire()).toThrow(/archive/)
    expect(readFileSync(a.gzip).equals(readFileSync(b.gzip))).toBe(true)
    expect(j.failed).toBe(true)
    using reader = openState(a.file,true)
    expect(reader.query("SELECT state FROM rows WHERE id='A'").get()).toEqual({state:'closed'})
    expect(reader.query('SELECT count(*) n FROM archived').get()).toEqual({n:0})
  } finally { j.close() }
})

test('4 the catalog must match rec, id and n even for a valid member', () => {
  for (const [delta,rec,id] of [["id='B'",'event','B'],["rec='msg'",'msg','A'],['n=2','event','A']] as const) {
    const a = archived('A'), j = new Journal(a.file)
    try {
      j.load()
      j['store']!.db.exec('UPDATE archived SET '+delta)
      expect(()=>rec==='msg' ? j.rows(rec) : j.get(rec,id)).toThrow(/archive/)
      expect(j.failed).toBe(true)
    } finally { j.close() }
  }
})

// Intercept only the actual filesystem publication calls in the disposable process.
function killDuring(mode:string, point:string, src:string, file:string) {
  const child = Bun.spawnSync([process.execPath,'--no-env-file','-e',`
    const [mode,point,src,file] = process.argv.slice(1)
    const fs = require('node:fs'), link = fs.linkSync, rename = fs.renameSync, remove = fs.rmSync
    const die = stage => { if (stage === point) process.kill(process.pid,'SIGKILL') }
    fs.rmSync = (path,opts) => {
      remove(path,opts)
      if (path.endsWith('.publishing')) die('cleanup')
    }
    fs.linkSync = (a,b) => {
      link(a,b)
      if (b.endsWith('.publishing')) die('intent')
      if (b.endsWith('.gz')) die('gzip')
      if (b === file || b === file+'.pending') die('database')
    }
    fs.renameSync = (a,b) => {
      rename(a,b)
      if (a === src) die('retired')
    }
    const {stageImport,catchUpState} = await import('./lanes-store.ts')
    if (mode==='stage') stageImport(src,file)
    else if (mode==='catch-up') catchUpState(src,file)
    else new (await import('./lanes-state.ts')).Journal(file).load()
  `,mode,point,src,file],{cwd:import.meta.dir})
  expect(child.signalCode,child.stderr.toString()).toBe('SIGKILL')
}

for (const mode of ['stage','auto','catch-up']) for (const point of ['intent','gzip','database','retired','cleanup']) {
  if (mode === 'stage' && point === 'retired') continue
  test('5 retry after SIGKILL at '+mode+' '+point, () => {
    const {dir,file,src} = fixture()
    const original = one + one.replace('2025-01','2025-02').replace('first','second')
    writeFileSync(src,original)
    if (mode === 'catch-up') stageImport(src,file,quiet)
    killDuring(mode,point,src,file)
    if (mode === 'stage') {
      appendFileSync(src,one)
      stageImport(src,file,quiet)
      catchUpState(src,file,quiet)
    }
    if (mode === 'catch-up') catchUpState(src,file,quiet)
    const boot = new Journal(file)
    try {
      expect(boot.load(false,dir,quiet)).toBe(mode==='stage'?3:2)
      expect([...stateChanges(file)].map(r=>r.id)).toEqual(mode==='stage'?['first','second','first']:['first','second'])
      expect(boot.pending('event')).toHaveLength(2)
      expect(readFileSync(src+'.imported','utf8')).toBe(original+(mode==='stage'?one:''))
      expect(readdirSync(dir).filter(n=>/pending|publishing|import-/.test(n))).toEqual([])
    } finally { boot.close() }
  })
}

test('5 an interrupted automatic publication can also complete through the offline CLI', () => {
  const {file,src} = fixture()
  writeFileSync(src,one)
  killDuring('auto','gzip',src,file)
  stageImport(src,file,quiet)
  catchUpState(src,file,quiet)
  expect([...stateChanges(file)]).toHaveLength(1)
})

test('5 recovery will not claim a foreign archive or a changed source', () => {
  for (const change of ['source','member']) {
    const {file,src,dir} = fixture()
    writeFileSync(src,one)
    killDuring('stage','gzip',src,file)
    const member = join(dir,'state.db.pending.archive/transitions-2025-01.jsonl.gz')
    if (change==='source') truncateSync(src,0)
    else { rmSync(member); writeFileSync(member,'unrelated') }
    expect(()=>stageImport(src,file,quiet)).toThrow(change==='member'?'conflicting archive':'truncated')
    expect(existsSync(file)).toBe(false)
    expect(existsSync(src)).toBe(true)
    if (change==='member') expect(readFileSync(member,'utf8')).toBe('unrelated')
  }
})

test('12 explicit n, created:null and version fold identically through import, archive, export and legacy replay', async () => {
  const {dir,file,src} = fixture()
  const original = [
    {created:'early',x:'was'}, {created:null,n:47,version:321,x:null},
  ].map(delta=>JSON.stringify({ts,rec:'msg',id:'old',state:'queued',...delta})+'\n').join('')
  writeFileSync(src,original)
  const expected = {ts,rec:'msg',id:'old',state:'queued',n:47,version:2}
  importState(src,file,quiet)
  const restored = new Journal(file)
  try {
    const exported = join(dir,'export.jsonl')
    exportState(file,exported)
    restored.load()
    expect(readFileSync(exported,'utf8')).toBe(original)
    if (process.env.LANES_15961_DIR) {
      const {Journal:Legacy} = await import(join(process.env.LANES_15961_DIR,'lanes-state.ts'))
      for (const path of [src+'.imported',exported]) {
        const old = new Legacy(path)
        try { old.load(); expect(old.get('msg','old')).toEqual(expected) }
        finally { old.close() }
      }
    }
    expect(restored.get('msg','old')).toEqual(expected)
    for (let n=2;n<=47;n++) restored.write('msg',String(n),'done')
    restored.write('msg','old','done')
    restored.expire(Date.now()+40*86400_000)
    expect(restored.get('msg','old')).toEqual({...expected,ts:expect.any(String),state:'done',version:3})
    expect(restored.get('msg','47')?.id).toBe('47')
    const row = restored.write('msg','old','queued',{n:null})!
    expect(Object.hasOwn(row,'n')).toBe(false)
    expect(Object.hasOwn(row,'created')).toBe(false)
    expect(restored.write('msg','next','queued')?.n).toBe(48)
  } finally { restored.close() }
})

for (const stage of [true,false]) for (const truncated of [true,false])
test('1+5 protect a committed migration cursor before the first publication link, staged='+stage+', truncated='+truncated, () => {
  const {file,src,dir} = fixture()
  writeFileSync(src,one)
  const child = Bun.spawnSync([process.execPath,'--no-env-file','-e',`
    const {LaneStore,importState,stageImport} = await import('./lanes-store.ts')
    const run = LaneStore.prototype.import
    LaneStore.prototype.import = function(...args) {
      run.apply(this,args)
      process.kill(process.pid,'SIGKILL')
    }
    const [src,file] = process.argv.slice(1)
    const start = ${stage} ? stageImport : importState
    start(src,file)
  `,src,file],{cwd:import.meta.dir})
  expect(child.signalCode).toBe('SIGKILL')
  if (truncated) truncateSync(src,0)
  expect(()=>new Journal(file).load(false,dir,quiet)).toThrow()
  expect(existsSync(file)).toBe(false)
  expect(readdirSync(dir).some(f=>f.startsWith('state.db.import-'))).toBe(true)
  if (truncated) {
    expect(()=>stageImport(src,file,quiet)).toThrow('truncated')
    renameSync(src,src+'.unavailable')
    expect(()=>openState(file).close()).toThrow()
    expect(existsSync(file)).toBe(false)
  }
  else {
    expect(stageImport(src,file,quiet).count).toBe(1)
    if (stage) appendFileSync(src,one)
    expect(catchUpState(src,file,quiet).count).toBe(stage ? 2 : 1)
    expect([...stateChanges(file)]).toHaveLength(stage ? 2 : 1)
  }
})

test('1 a pending snapshot cannot become authoritative by moving its main file alone', () => {
  const {file,src} = fixture()
  writeFileSync(src,one)
  stageImport(src,file,quiet,0)
  renameSync(file+'.pending',file)
  renameSync(src,src+'.backup')
  expect(()=>new Journal(file).load()).toThrow(/pending/)
})

test('1+5 the surviving parent preserves the committed cursor of a killed automatic worker', () => {
  const {file,src,dir} = fixture()
  writeFileSync(src,one)
  const hook = join(dir,'kill-worker.ts')
  writeFileSync(hook,`
    import {LaneStore} from ${JSON.stringify(join(import.meta.dir,'lanes-store.ts'))}
    const run = LaneStore.prototype.import
    LaneStore.prototype.import = function(...args) {
      run.apply(this,args)
      process.kill(process.pid,'SIGKILL')
    }
  `)
  const parent = Bun.spawnSync([process.execPath,'--no-env-file','-e',`
    const [file,hook] = process.argv.slice(1)
    const spawn = Bun.spawnSync
    Bun.spawnSync = (cmd,opts) => spawn([cmd[0],'--preload',hook,...cmd.slice(1)],opts)
    const {Journal} = await import('./lanes-state.ts')
    try { new Journal(file).load() }
    catch (e) { if (String(e).includes('SIGKILL')) process.exit(0); throw e }
    process.exit(1)
  `,file,hook],{cwd:import.meta.dir})
  expect(parent.exitCode,parent.stderr.toString()).toBe(0)
  expect(readdirSync(dir).some(f=>f.startsWith('state.db.import-'))).toBe(true)
  expect(()=>new Journal(file).load()).toThrow(/interrupted/)
  expect(stageImport(src,file,quiet).count).toBe(1)
  expect(catchUpState(src,file,quiet).count).toBe(1)
  expect([...stateChanges(file)].map(r=>r.id)).toEqual(['first'])
})

for (const kill of [false,true]) test('review3 1 preserve committed batches before the cursor, kill='+kill, async () => {
  const {dir,file,src,root} = fixture()
  writeFileSync(src,Array.from({length:2001},(_,i)=>one.replace('first',String(i))).join(''))
  const child = Bun.spawnSync([process.execPath,'--no-env-file','-e',`
    const {LaneStore,stageImport} = await import('./lanes-store.ts')
    const apply = LaneStore.prototype.apply
    LaneStore.prototype.apply = function(line) {
      if (line.id==='2000') {
        if (process.argv[3]==='true') process.kill(process.pid,'SIGKILL')
        require('fs').truncateSync(process.argv[1],0)
      }
      return apply.call(this,line)
    }
    stageImport(process.argv[1],process.argv[2])
  `,src,file,String(kill)],{cwd:import.meta.dir})
  if (kill) { expect(child.signalCode).toBe('SIGKILL'); truncateSync(src,0) }
  else expect(child.stderr.toString()).toContain('truncated')
  const tmp = join(dir,readdirSync(dir).find(n=>/^state.db\.import-[\da-f-]{36}$/.test(n))!)
  const check = () => {
    using db = openState(tmp,true)
    expect(db.query('SELECT count(*) n FROM rows').get()).toEqual({n:kill?2000:2001})
    expect(db.query('SELECT count(*) n FROM migration').get()).toEqual({n:0})
  }
  check()
  await disabled(root)
  expect(()=>stageImport(src,file,quiet)).toThrow()
  expect(existsSync(file)).toBe(false)
  expect(statSync(src).size).toBe(0)
  check()
})

test('review3 8 direct catch-up after SIGKILL at pending link must be bootable or explicitly retryable', () => {
  const {dir,file,src} = fixture()
  writeFileSync(src,one)
  killDuring('stage','database',src,file)
  expect(existsSync(file+'.pending.publishing')).toBe(true)
  appendFileSync(src,one.replace('first','second'))
  try { expect(catchUpState(src,file,quiet).count).toBe(2) }
  catch (e) {
    expect(String(e)).toMatch(/rerun import and catch-up/)
    expect(existsSync(file)).toBe(false)
    stageImport(src,file,quiet)
    expect(catchUpState(src,file,quiet).count).toBe(2)
  }
  const boot = new Journal(file)
  try {
    expect(boot.load()).toBe(2)
    expect(readdirSync(dir).filter(n=>/pending|publishing|import-/.test(n))).toEqual([])
  } finally { boot.close() }
})

test('review3 3 detect a damaged transitions root before enabling the router', async () => {
  const {root,file} = fixture()
  const j = new Journal(file)
  for (let i=0;i<10;i++) j.write('event',String(i),'open')
  const db = j['store']!.db
  const {rootpage} = db.query<any,[]>("SELECT rootpage FROM sqlite_master WHERE name='transitions'").get()
  const {page_size} = db.query<any,[]>('PRAGMA page_size').get()
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  j.close()
  const data = readFileSync(file)
  data.fill(0,(rootpage-1)*page_size,rootpage*page_size)
  writeFileSync(file,data)
  await disabled(root)
})

for (const failure of ['full','reader','commit']) test('review3 3 SQLite '+failure+' only damage latches and signals once', async () => {
  const {root,file} = fixture()
  const original = process.env.GENESIS_LANES
  process.env.GENESIS_LANES = '1'
  const L = await import('./lanes.ts?sql-fault-'+failure)
  if (original == null) delete process.env.GENESIS_LANES
  else process.env.GENESIS_LANES = original
  const alerts:string[] = []
  L.lanesInit({role:'tg',agent:'test',stateDir:root,workspaceDir:root,transcriptDir:root,log:quiet,
    stateAlert:(m:string)=>alerts.push(m)} as any)
  const j = L.__journal(), db = j['store']!.db
  try {
    expect(L.LANES_ON).toBe(true)
    if (failure==='full') {
      db.exec('PRAGMA max_page_count=1')
      expect(()=>j.write('event','big','open',{body:'x'.repeat(1024*1024)})).toThrow(/full/)
    } else if (failure==='commit') {
      db.exec(`CREATE TABLE fk(n INTEGER REFERENCES rows(n) DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER reject AFTER INSERT ON rows BEGIN INSERT INTO fk VALUES(-1); END`)
      expect(()=>j.write('event','bad','open')).toThrow(/FOREIGN KEY/)
      expect(j.failed).toBe(false)
      db.exec('DROP TRIGGER reject')
      expect(j.write('event','bad','open')?.version).toBe(1)
      expect(alerts).toHaveLength(0)
      expect(L.LANES_ON).toBe(true)
      return
    } else {
      using reader = openState(file,true)
      expect(()=>reader.query("SELECT json('bad')").get()).toThrow(/malformed/)
      expect(j.failed).toBe(false)
      j.write('event','bad','closed')
      db.exec("UPDATE rows SET fields='X' WHERE id='bad'")
      expect(()=>new RowQueries(reader).get('event','bad')).toThrow(/malformed/)
    }
    expect(j.failed).toBe(true)
    expect(()=>j.write('event','second','open')).toThrow()
    await Promise.resolve()
    expect(L.lanesHealth()).toMatchObject({lanes_on:false,lanes_state:'failed'})
    expect(L.LANES_ON).toBe(false)
    expect(L.lanesStartup).toBe('failed')
    expect(alerts).toHaveLength(1)
  } finally { await L.stopLanes() }
})

test('review3 1 verified partial replay resumes at a committed byte boundary with no duplicate gap', () => {
  const {file,src} = fixture()
  writeFileSync(src,one.repeat(2000)+'bad\n'+one)
  const p = Bun.spawnSync([process.execPath,'--no-env-file','-e',`
    const {LaneStore,stageImport} = await import('./lanes-store.ts')
    const apply = LaneStore.prototype.apply
    let n = 0
    LaneStore.prototype.apply = function(line) {
      if (++n === 2001) process.kill(process.pid,'SIGKILL')
      return apply.call(this,line)
    }
    stageImport(process.argv[1],process.argv[2])
  `,src,file],{cwd:import.meta.dir})
  expect(p.signalCode).toBe('SIGKILL')
  expect(()=>new Journal(file).load()).toThrow('interrupted')
  appendFileSync(src,one)
  expect(stageImport(src,file,quiet)).toEqual({count:2001,invalid:1})
  expect(catchUpState(src,file,quiet)).toEqual({added:1,count:2002,invalid:1})
  using db = openState(file,true)
  expect(db.query('SELECT after_seq FROM evidence_gaps').all()).toEqual([{after_seq:2000}])
})

test('review3 8 repair the previous catch-up leaving its stage intent after source retirement', () => {
  const {file,src,dir} = fixture()
  writeFileSync(src,one)
  killDuring('stage','database',src,file)
  // Simulate the earlier CLI publishing without removing its intent.
  const intent = file+'.pending.publishing'
  renameSync(intent,intent+'.saved')
  catchUpState(src,file,quiet)
  renameSync(intent+'.saved',intent)
  expect(()=>new Journal(file).load()).toThrow('rerun catch-up')
  expect(catchUpState(src,file,quiet)).toMatchObject({added:0,count:1})
  const boot = new Journal(file)
  try {
    expect(boot.load()).toBe(1)
    expect(readdirSync(dir).filter(n=>/pending|publishing|import-/.test(n))).toEqual([])
  } finally { boot.close() }
})

for (const damaged of [false,true]) test('review3 1 never discard an old committed build without a fingerprint, damaged header='+damaged, async () => {
  const {root,file,src} = fixture()
  const tmp = file+'.import-'+crypto.randomUUID()
  const db = openState(tmp)
  db.exec(`INSERT INTO transitions(ts,rec,id,state,fields) VALUES('','wake','one','wake','{}')`)
  if (damaged) db.exec('PRAGMA user_version=0')
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  db.close()
  writeFileSync(src,'')
  await disabled(root)
  expect(()=>stageImport(src,file,quiet)).toThrow(/schema|fingerprint/)
  expect(existsSync(file)).toBe(false)
  expect(existsSync(src)).toBe(true)
  expect(existsSync(tmp)).toBe(true)
  using saved = new Database(tmp,{readonly:true})
  expect(saved.query('SELECT count(*) n FROM transitions').get()).toEqual({n:1})
})

test('review3 7 downgrade cannot discard pending_items', () => {
  const {file,src} = fixture()
  const db = openState(file)
  db.exec("INSERT INTO pending_items(event,payload) VALUES('e','{}')")
  db.close()
  expect(()=>exportState(file,src)).toThrow(/pending/)
  expect(existsSync(src)).toBe(false)
  { using repair = openState(file); repair.exec('DELETE FROM pending_items') }
  expect(exportState(file,src)).toBe(0)
})

for (const kill of [true,false]) test('review4 6 retain the fingerprint before the first batch, kill='+kill, async () => {
  const {dir,file,src,root} = fixture()
  writeFileSync(src,Array.from({length:2001},(_,i)=>one.replace('first',String(i))).join(''))
  const bytes = statSync(src).size
  const child = Bun.spawnSync([process.execPath,'--no-env-file','-e',`
    const {LaneStore,stageImport} = await import('./lanes-store.ts')
    const replay = LaneStore.prototype.replay
    LaneStore.prototype.replay = function(...args) {
      if (process.argv[3]==='true') process.kill(process.pid,'SIGKILL')
      require('fs').truncateSync(process.argv[1],0)
      return replay.apply(this,args)
    }
    stageImport(process.argv[1],process.argv[2])
  `,src,file,String(kill)],{cwd:import.meta.dir})
  if (kill) { expect(child.signalCode).toBe('SIGKILL'); truncateSync(src,0) }
  else expect(child.stderr.toString()).toContain('short read of journal')
  const tmp = join(dir,readdirSync(dir).find(n=>/^state.db\.import-[\da-f-]{36}$/.test(n))!)
  const check = () => {
    using db = openState(tmp,true)
    const row = db.query<{offset:number;identity:string},[]>('SELECT offset,identity FROM import_progress').get()!
    expect(row.offset).toBe(0)
    expect(Number(row.identity.split(':')[2])).toBe(bytes)
    expect(db.query('SELECT count(*) n FROM transitions').get()).toEqual({n:0})
  }
  check()
  await disabled(root)
  expect(()=>stageImport(src,file,quiet)).toThrow(/truncated/)
  expect(existsSync(file)).toBe(false)
  expect(existsSync(src+'.imported')).toBe(false)
  expect(statSync(src).size).toBe(0)
  check()
})
