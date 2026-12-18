import { afterEach, expect, test } from 'bun:test'
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Journal } from './lanes-state.ts'
import { createEvents } from './lanes-events.ts'
import { LaneHistory, readLedger } from './lanes-history.ts'
import { WatchWork } from './watch-work.ts'
import { discoverInboxState, openState, statePath, importState, stageImport, catchUpState, exportState } from './lanes-store.ts'
import { MessageTool } from './message-tool.ts'

const roots:string[] = []
const quiet = () => {}
function fixture() {
  const root = mkdtempSync(join(tmpdir(),'evidence-'))
  roots.push(root)
  mkdirSync(join(root,'lanes'))
  return {root,file:statePath(root),src:join(root,'lanes/state.jsonl')}
}
const keys = ['GENESIS_LANES','LANES_DIR','TELEGRAM_STATE_DIR','CHANNEL_INBOX_ONLY','LANES_TG_STATE_DIR',
  'LANES_INBOX_PORT','LANES_TG_PORT','MCP_TOKEN_DIR','LANES_ROUTER']
const before = keys.map(k=>process.env[k])
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root,{recursive:true,force:true})
  keys.forEach((k,i)=>{ if (before[i]==null) delete process.env[k]; else process.env[k]=before[i] })
})

const at = (i:number) => new Date(1000*i).toISOString()
const claim = {event:'e',item:'i',call:'424',claim:'c'}
const event = {ts:at(1),rec:'event',id:'e',state:'open',from:'peer',btcc_msg_id:'8888',onsen_items:[{kind:'call',onsen_item_id:'i'}]}
const turn = {ts:at(2),rec:'main',id:'g',pid:1,state:'in_turn',prompt_id:'p',peer_claims:[claim]}
const release = {ts:at(3),rec:'main',id:'g',state:'idle',peer_claims:null}
const line = (r:unknown) => JSON.stringify(r)+'\n'

test('2 savedMainCall refuses the downgraded DB after lanes failed to boot', async () => {
  const {root,file,src} = fixture()
  process.env.LANES_DIR = root
  const L = await import('./lanes.ts?downgraded')
  writeFileSync(src,line(event)+line(turn))
  importState(src,file,quiet)
  exportState(file,src)
  appendFileSync(src,line(release))
  L.lanesInit({role:'tg',workspaceDir:root,stateDir:root,log:quiet} as any)
  expect(L.lanesStartup).toBe('failed')
  expect(()=>L.savedMainCall('peer','424',at(4),root)).toThrow()
})

for (const stage of [false,true]) test('2 a torn release rejects only the affected turn, staged='+stage, async () => {
  const {root,file,src} = fixture()
  process.env.GENESIS_LANES = '0'
  const L = await import('./lanes.ts?incomplete')
  writeFileSync(src,line(event)+line(turn))
  if (stage) stageImport(src,file,quiet)
  appendFileSync(src,JSON.stringify(release).slice(0,-1))
  if (stage) catchUpState(src,file,quiet)
  else importState(src,file,quiet)
  const lookup = (i:number)=>L.savedMainCall('peer','424',at(i),root)
  expect(lookup(2)).toMatchObject({call:'424',reply_to:'8888'})
  expect(()=>lookup(3)).toThrow(/incomplete/)
  expect(()=>lookup(4)).toThrow(/incomplete/)
  let clock = 5000
  const j = new Journal(file,()=>clock)
  try {
    j.load()
    j.write('main','g','idle',{peer_claims:null})
    clock += 1000
    j.write('main','g','in_turn',{prompt_id:'q',peer_claims:[claim]})
    j.expire()
    expect(lookup(6)).toMatchObject({call:'424',reply_to:'8888'})
    expect(()=>lookup(4)).toThrow(/incomplete/)
  } finally { j.close() }
})

test('2 unparseable middle lines do not let old claims cross a damaged turn boundary', () => {
  const {file,src} = fixture()
  writeFileSync(src,line(event)+line(turn)+'bad\n'+line({...turn,ts:at(5),prompt_id:'next',peer_claims:[]}))
  importState(src,file,quiet)
  expect(()=>Journal.peerTurn(file,at(4),'')).toThrow(/incomplete/)
  expect(Journal.peerTurn(file,at(6),'').lastMain?.peer_claims).toEqual([])
})

test('2 an undated gap also blocks retries of an earlier complete turn', () => {
  const {file,src} = fixture()
  writeFileSync(src,line(event)+line(turn)+line(release)+line({...turn,ts:at(4),prompt_id:'damaged'})+'{broken\n'+
    line({...turn,ts:at(6),prompt_id:'fresh'}))
  stageImport(src,file,quiet)
  catchUpState(src,file,quiet)
  expect(()=>Journal.peerTurn(file,at(2),'')).toThrow(/incomplete/)
  expect(()=>Journal.peerTurn(file,at(5),'')).toThrow(/incomplete/)
  expect(Journal.peerTurn(file,at(6),'').lastMain?.peer_claims).toEqual([claim])
})

test('2 a new prompt cannot inherit a claim from before the gap', () => {
  const {file,src} = fixture()
  writeFileSync(src,line(event)+line(turn)+'bad\n'+line({ts:at(4),rec:'main',id:'g',state:'in_turn',prompt_id:'other'})+
    line({...turn,ts:at(6),prompt_id:'fresh'}))
  importState(src,file,quiet)
  expect(()=>Journal.peerTurn(file,at(5),'')).toThrow(/incomplete/)
  expect(Journal.peerTurn(file,at(6),'').lastMain?.peer_claims).toEqual([claim])
})

test('2 a final JSON value without LF folds but cannot grant Call ownership', () => {
  const {file,src} = fixture()
  writeFileSync(src,line(event)+JSON.stringify(turn))
  expect(importState(src,file,quiet)).toMatchObject({count:2,invalid:0})
  const j = new Journal(file)
  try {
    expect(j.load()).toBe(2)
    expect(j.lastMain?.peer_claims).toEqual([claim])
    expect(()=>Journal.peerTurn(file,at(2),'')).toThrow(/incomplete/)
  } finally { j.close() }
})

test('10 historical prompt binding can be split, rebound or cleared across gzip members', () => {
  const {file} = fixture()
  let time = 1000
  const j = new Journal(file,()=>time)
  try {
    j.write('main','g','in_turn',{pid:1,prompt_id:'p'})
    j.write('msg','m','bound',{gen:'g',onsen_items:event.onsen_items})
    j.expire()
    time=2000
    j.write('msg','m','bound',{prompt_id:'p'})
    j.expire()
    time=3000
    j.write('msg','m','done',{prompt_id:'other'})
    j.expire()
    expect(()=>Journal.peerTurn(file,at(2),'')).toThrow(/missing peer claim/)
    expect(Journal.peerTurn(file,at(3),'').lastMain?.id).toBe('g')
  } finally { j.close() }
})

test('6 commitment creation and settlement project only after commit with the previous obligations', () => {
  const j = new Journal(fixture().file)
  j.load()
  const db = j['store']!.db, writes:any[] = []
  const events = createEvents(j,undefined,(id,obs,refs,previous)=>writes.push(
    [db.inTransaction, j.get('event',id)?.version,obs[0]?.state,previous?.[0]?.state]))
  const open = () => events.open('e',{class:'peer',owner:'main',obligations:[
    {kind:'self',level:'commitment',due_at:60000}]} as any)
  const reject = () => db.exec("CREATE TRIGGER fail BEFORE INSERT ON rows BEGIN SELECT RAISE(ABORT,'reject'); END")
  try {
    reject()
    expect(open).toThrow('reject')
    expect(j['store']!.count()).toBe(0)
    expect(writes).toEqual([])
    db.exec('DROP TRIGGER fail')
    open()
    reject()
    const settle = () => events.set('e',()=>true,{state:'met'})
    expect(settle).toThrow('reject')
    expect(j.get('event','e')?.obligations[0].state).toBe('open')
    expect(writes).toEqual([[false,1,'open',undefined]])
    db.exec('DROP TRIGGER fail')
    settle()
    expect(writes[1]).toEqual([false,2,'met','open'])
  } finally { j.close() }
})

test('6 the real projection persists self keys and completion before the Item writer observes either', async () => {
  const {root,file} = fixture()
  process.env.LANES_DIR = root
  const deps = {role:'tg',workspaceDir:root,stateDir:root,agent:'test',transcriptDir:root,log:quiet} as any
  const L = await import('./lanes.ts?promise-commit')
  L.lanesInit(deps)
  const db = L.__journal()['store']!.db
  const seen:any[] = []
  const client = {
    rejectedSelfCreates:()=>[],
    recordItemWrite(write:any) {
      using reader = openState(file,true)
      const persisted = reader.query<{fields:string},[]>("SELECT fields FROM rows WHERE rec='event' AND id='c'").get()
      seen.push([db.inTransaction,write, persisted && JSON.parse(persisted.fields).obligations[0].self])
    },
  }
  L.useItemReceiver({mode:{active:true}} as any,client as any)
  const repair = () => {
    expect(L.__journal().failed).toBe(false)
    db.exec('DROP TRIGGER fail')
  }
  const open = () => L.__events().open('c',{class:'peer',owner:'main',obligations:[
    {kind:'peer',level:'commitment',owner:'main',to:'eve',what:'report',due_at:Date.now()+60000}]})
  const reject = () => db.exec("CREATE TRIGGER fail BEFORE INSERT ON rows BEGIN SELECT RAISE(ABORT,'reject'); END")
  try {
    reject()
    expect(open).toThrow('reject')
    expect(seen).toHaveLength(0)
    repair()
    open()
    expect(seen).toHaveLength(1)
    expect(seen[0][0]).toBe(false)
    expect(seen[0][2]?.key).toBe(seen[0][1].key)
    const settle = () => L.__events().set('c',()=>true,{state:'met'})
    reject()
    expect(settle).toThrow('reject')
    expect(seen).toHaveLength(1)
    repair()
    settle()
    expect(seen).toHaveLength(2)
    expect(seen[1][0]).toBe(false)
    expect(seen[1][2]).toMatchObject({key:seen[0][1].key,complete:true})
  } finally { L.useItemReceiver(undefined); await L.stopLanes() }
})

test('6 a rejected run never enters the in-memory queue', async () => {
  const {root} = fixture()
  process.env.LANES_DIR = root
  const deps = {role:'tg',workspaceDir:root,stateDir:root,agent:'test',transcriptDir:root,log:quiet} as any
  const L = await import('./lanes.ts?reject-run')
  L.lanesInit(deps)
  const j = L.__journal(), db = j['store']!.db
  try {
    db.exec("CREATE TRIGGER fail BEFORE INSERT ON rows WHEN NEW.rec='run' BEGIN SELECT RAISE(ABORT,'disk full'); END")
    const item = {lane:'lane',state:'queued',ev:{id:'e'},priority:1,enqueued:at(1)}
    expect(()=>L.__putQueue(item)).toThrow('disk full')
    expect(j.pending('run')).toHaveLength(0)
    expect(L.laneBusy('lane')).toBe(false)
    expect(item).not.toHaveProperty('rid')
    // The trigger's text says disk full, but its result code is CONSTRAINT.
    expect(j.failed).toBe(false)
    db.exec('DROP TRIGGER fail')
    L.__putQueue(item)
    expect(L.__journal().pending('run')).toHaveLength(1)
    expect(L.laneBusy('lane')).toBe(true)
  } finally { await L.stopLanes() }
})

test('7 fresh watch and ledger readers see the source after an index rollback', () => {
  const {root,file} = fixture(), path = join(root,'ledger.jsonl')
  process.env.TELEGRAM_STATE_DIR = root
  process.env.CHANNEL_INBOX_ONLY = '0'
  const watch = () => new WatchWork(root,root,()=>null,()=>null,()=>undefined,root).read().commitments.map(c=>c.id)
  const add = (id:string) => line({ts:at(1),lane:'main',kind:'commitment',text:id,refs:{from:'main-tool',id,who:'me',what:id,due:at(2)}})
  const h = new LaneHistory(root,file)
  try {
    writeFileSync(path,add('a'))
    h.sync('ledger')
    expect(watch()).toEqual(['a'])
    h['db'].exec("CREATE TRIGGER fail BEFORE INSERT ON ledger BEGIN SELECT RAISE(ABORT,'reject'); END")
    appendFileSync(path,line({ts:at(1),lane:'main',kind:'action',refs:{commitment_done:'a'}})+add('b'))
    expect(()=>h.sync('ledger')).toThrow('reject')
    expect(watch()).toEqual(['b'])
    expect([...readLedger(root,file)].map(r=>r.refs.id)).toEqual(['b'])
    h['db'].exec('DROP TRIGGER fail')
    h.sync('ledger')
    expect(watch()).toEqual(['b'])
  } finally { h.close() }
})

test('11 a failed probe retains the confirmed path, a different agent invalidates it', async () => {
  const {root,file} = fixture()
  delete process.env.LANES_TG_STATE_DIR
  const api = await import('./lanes-store.ts?probe')
  let agent = 'myself', dir = root, down = false
  const errors:string[] = []
  const server = Bun.serve({port:0,hostname:'127.0.0.1',fetch:()=>down?new Response('',{status:503}):
    Response.json({ok:true,agent,plugin:'telegram-http',state_dir:dir})})
  const probe = () => api.discoverInboxState(server.port!,'myself',m=>errors.push(m))
  const path = () => api.readerStatePath(root,root,true)
  try {
    await probe()
    expect(path()).toBe(file)
    down=true
    await probe()
    expect(errors.at(-1)).toContain('unavailable')
    expect(path()).toBe(file)
    down=false
    dir=fixture().root
    await probe()
    expect(path()).toBe(statePath(dir))
    agent='other'
    await probe()
    expect(path).toThrow('unavailable')
  } finally { server.stop(true) }
})

for (const kind of ['missing','corrupt']) test('11 local numeric message cache and full text fallback survive '+kind+' state', async () => {
  const {root,file} = fixture()
  delete process.env.LANES_TG_STATE_DIR
  process.env.CHANNEL_INBOX_ONLY = kind==='missing'?'1':'0'
  if (kind==='missing') await discoverInboxState(0,'myself',quiet)
  else writeFileSync(file,'bad'.repeat(200))
  const calls:string[] = []
  const tool = new MessageTool('me',root,root,root,async path=>{
    calls.push(path)
    return {status:200,json:{number:18,from:'peer',to:'me',text:'remote',line:'call'}}
  })
  tool.remember('call',17,'peer','me','known')
  expect(await tool.call({id:'mesh-17'})).toEndWith('known')
  expect(await tool.call({id:17})).toEndWith('known')
  expect(calls).toEqual([])
  expect(await tool.call({id:18})).toEndWith('remote')
  expect(calls).toEqual(['/v1/messages/18/full'])
})

for (const retained of [true,false]) test('2 early v1 diagnostics cannot disable a fresh turn, retained='+retained, () => {
  const {file,src} = fixture()
  writeFileSync(src,line(event)+line(turn)+line(release)+line({...turn,ts:at(4),prompt_id:'damaged'})+'bad\n'+
    line({...turn,ts:at(6),prompt_id:'later'}))
  importState(src,file,quiet,0)
  // Simulate the catalog before store IDs, compressed hashes and gap locations.
  const db = openState(file)
  if (db.query("SELECT 1 FROM sqlite_master WHERE name='state_identity'").get())
    db.exec('DROP TABLE state_identity; DROP TABLE evidence_gaps; DROP INDEX change_prompt; ALTER TABLE blocks DROP COLUMN sha256')
  db.close()
  writeFileSync(file+'.migrated','')
  if (!retained) rmSync(src+'.imported')
  const j = new Journal(file,()=>7000)
  try {
    expect(j.load()).toBe(5)
    expect(()=>Journal.peerTurn(file,at(5),'')).toThrow(/incomplete/)
    if (retained) {
      expect(()=>Journal.peerTurn(file,at(2),'')).toThrow(/incomplete/)
      expect(Journal.peerTurn(file,at(6),'').lastMain?.peer_claims).toEqual([claim])
    } else {
      expect(()=>Journal.peerTurn(file,at(6),'')).toThrow(/incomplete/)
    }
    j.write('main','g','in_turn',{prompt_id:'fresh',peer_claims:[claim]})
    expect(Journal.peerTurn(file,at(7),'').lastMain?.peer_claims).toEqual([claim])
    expect(j['store']!.meta().invalid).toBe(1)
    expect(j['store']!.count()).toBe(6)
  } finally { j.close() }
})

for (const tail of ['torn','no-lf']) test('review3 2 export keeps '+tail+' evidence through downgrade and reimport', async () => {
  const {file,src} = fixture(), other = fixture()
  writeFileSync(src,line(event)+(tail==='torn' ? line(turn)+JSON.stringify(release).slice(0,-1) : JSON.stringify(turn)))
  importState(src,file,quiet)
  expect(()=>Journal.peerTurn(file,at(4),'')).toThrow(/incomplete/)
  expect(exportState(file,other.src)).toBe(2)
  if (process.env.LANES_15961_DIR) {
    const {Journal:Legacy} = await import(join(process.env.LANES_15961_DIR,'lanes-state.ts'))
    expect(()=>Legacy.peerTurn(other.src,at(4),'')).toThrow(/incomplete/)
  }
  importState(other.src,other.file,quiet)
  expect(()=>Journal.peerTurn(other.file,at(4),'')).toThrow(/incomplete/)
  if (tail==='torn') expect(Journal.peerTurn(other.file,at(2),'').lastMain?.peer_claims).toEqual([claim])
})

test('review3 4 a clock rollback cannot detach a torn release from an older claim', () => {
  for (const torn of [false,true]) {
    const {file,src} = fixture()
    writeFileSync(src,line(event)+line(turn)+line({...turn,prompt_id:'next',ts:at(5)})+
      (torn?JSON.stringify(release).slice(0,-1):line(release)))
    importState(src,file,quiet)
    expect(Journal.peerTurn(file,at(2),'').lastMain?.peer_claims).toEqual([claim])
    if (torn) expect(()=>Journal.peerTurn(file,at(4),'')).toThrow(/incomplete/)
    else expect(Journal.peerTurn(file,at(4),'').lastMain?.peer_claims).toBeUndefined()
  }
})

for (const retry of ['open','note','restart']) test('review3 7 retry committed Item projection via '+retry, async () => {
  const {root} = fixture()
  process.env.LANES_DIR = root
  const L = await import('./lanes.ts?retry-item-'+retry)
  const deps = {role:'tg',agent:'test',workspaceDir:root,stateDir:root,transcriptDir:root,log:quiet} as any
  L.lanesInit(deps)
  const writes:any[] = []
  const client = {rejectedSelfCreates:()=>[],recordItemWrite(write:any) {
    writes.push(write)
    if (writes.length===1) throw Error('write failed')
  }}
  const attach = () => L.useItemReceiver({mode:{active:true}} as any,client as any)
  attach()
  const open = () => L.__events().open('c',{class:'peer',owner:'main',obligations:[
    {kind:'peer',level:'commitment',owner:'main',to:'eve',what:'report',due_at:Date.now()+60000}]})
  try {
    expect(open).toThrow('write failed')
    expect(L.__journal().get('event','c')?.version).toBe(1)
    if (retry==='restart') {
      L.useItemReceiver(undefined)
      await L.stopLanes()
      L.lanesInit(deps)
      attach()
    } else if (retry==='note') L.__events().note('c',{text:'updated'})
    else open()
    expect(writes).toEqual([writes[0],writes[0]])
    expect(open().version).toBe(retry==='note'?2:1)
    expect(writes).toHaveLength(2)
  } finally { L.useItemReceiver(undefined); await L.stopLanes() }
})

for (const broken of ['first probe','corrupt db']) test('review3 9 local ledger survives '+broken, async () => {
  const {root,file} = fixture()
  process.env.TELEGRAM_STATE_DIR = root
  process.env.CHANNEL_INBOX_ONLY = '1'
  delete process.env.LANES_TG_STATE_DIR
  if (broken==='first probe') await discoverInboxState(0,'first',quiet)
  else {
    process.env.LANES_TG_STATE_DIR = root
    writeFileSync(file,'bad'.repeat(200))
  }
  writeFileSync(join(root,'ledger.jsonl'),line({ts:at(1),lane:'main',kind:'commitment',text:'task',
    refs:{from:'main-tool',id:'promise',who:'me',what:'task',due:at(2)}})+
    line({ts:at(1),lane:'test',kind:'escalation',text:'handoff',refs:{handoff:'ho-42'}}))
  const watch = new WatchWork(root,root,()=>null,()=>null,()=>undefined,root)
  const tool = new MessageTool('me',root,root,root)
  expect([watch.read().commitments.map(c=>c.id),watch.commitmentDues(Date.now()),await tool.call({id:'ho-42'})])
    .toEqual([['promise'],[2000],expect.stringContaining('\nhandoff')])
})

for (const indexed of [false,true]) test.skipIf(process.getuid?.()===0)(
  'review9 3 an unreadable segment cannot hide a mail collision or older hits, indexed='+indexed, async()=>{
  const {root,file} = fixture(), errors:string[] = []
  const blocked = join(root,'ledger.20261202.jsonl')
  const call = (text:string)=>line({lane:'main',kind:'action',text:'send_to_agent(call) → peer：'+text,
    refs:{btcc_msg_id:17,line:'call'}})
  writeFileSync(join(root,'ledger.20261201.jsonl'),call('old'))
  writeFileSync(blocked,call('continue'))
  writeFileSync(join(root,'ledger.jsonl'),line({lane:'main',kind:'action',text:'send_to_agent(mail) → peer：stop',
    refs:{btcc_msg_id:'mail-17',line:'mail'}}))
  process.env.CHANNEL_INBOX_ONLY = '1'
  if (indexed) {
    new LaneHistory(root,file).sync('ledger').close()
    process.env.LANES_TG_STATE_DIR = root
  } else delete process.env.LANES_TG_STATE_DIR
  await discoverInboxState(0,'segments-'+indexed,m=>errors.push(m))
  const tool = new MessageTool('me',root,root,root)
  tool.remember('call',17,'peer','me','continue')
  chmodSync(blocked,0)
  try {
    expect(await tool.call({id:17})).toContain('請指定 mesh 17 或 mail-17')
    expect(await tool.call({id:'mail-17'})).toEndWith('stop')
    const rows = [...readLedger(root,indexed?file:undefined,'17')]
    expect(rows.map(r=>r.refs.line)).toEqual(['mail','call'])
    expect(errors.some(m=>m.includes('ledger.20261202.jsonl') && m.includes('EACCES'))).toBe(true)
  } finally { chmodSync(blocked,0o600) }
})

test('review9 5 unpaired message reads backwards only until the requested kinds are known',async()=>{
  const {root} = fixture()
  process.env.CHANNEL_INBOX_ONLY = '1'
  delete process.env.LANES_TG_STATE_DIR
  await discoverInboxState(0,'unpaired-tail',quiet)
  const row = (kind:string,text:string)=>line({lane:'main',kind:'action',text:'send_to_agent('+kind+') → peer：'+text,
    refs:{btcc_msg_id:17,line:kind}})
  writeFileSync(join(root,'ledger.20261201.jsonl'),row('call','old'))
  writeFileSync(join(root,'ledger.jsonl'),row('mail','letter')+row('call','latest'))
  const tool = new MessageTool('me',root,root,root)
  const parse = JSON.parse, reads:string[] = []
  JSON.parse = (text,reviver)=>{
    const r = parse(text,reviver)
    if (r?.refs?.btcc_msg_id===17) reads.push(r.refs.line)
    return r
  }
  try {
    expect(await tool.call({id:'mesh 17'})).toEndWith('latest')
    expect(reads.splice(0)).toEqual(['call'])
    expect(await tool.call({id:17})).toContain('請指定 mesh 17 或 mail-17')
    expect(reads).toEqual(['call','mail'])
  } finally { JSON.parse = parse }
})

test('review3 9 failed first pairing keeps local children and transcript access', async () => {
  const {daemonChildren} = await import('./children-daemon.ts')
  const {root:parent} = fixture()
  // Exercise the same alias as /tmp -> /private/tmp on macOS.
  const root = join(parent,'alias')
  mkdirSync(join(parent,'workspace'))
  symlinkSync(join(parent,'workspace'),root,'dir')
  process.env.LANES_DIR = root
  process.env.CHANNEL_INBOX_ONLY = '1'
  delete process.env.LANES_TG_STATE_DIR
  const transcript = join(root,'abc.jsonl')
  writeFileSync(transcript,'')
  writeFileSync(join(root,'state.json'),JSON.stringify({lanes:{abc:{
    id:'abc',session_id:'abc',transcript,kind:'reflex',runs:1,status:'idle',last:new Date().toISOString()}}}))
  const registry = {o:{workspace:root,alive:()=>true},entries:()=>[{kind:'interactive',pid:123,cwd:root,sessionId:'main'}]}
  const reader = () => daemonChildren(root,registry as any,{LANES_ON:false,__journal:()=>undefined} as any,()=>null)
  await discoverInboxState(0,'unpaired',quiet)
  writeFileSync(join(root,'main.jsonl'),'')
  expect(reader().transcriptFor('main')).toBe(join(realpathSync(root),'main.jsonl'))
  expect(reader().read()?.children.map(c=>c.id)).toEqual(['abc'])
  expect(reader().transcriptFor('abc')).toBe(join(realpathSync(root),'abc.jsonl'))
})

for (const source of ['cache','pending']) test('review3 10 '+source+' call cannot hide the same number in archived mail', async () => {
  const {root,file} = fixture()
  process.env.CHANNEL_INBOX_ONLY = '0'
  const j = new Journal(file,()=>0)
  try {
    j.write('run','r','exited',{ev:{source:'mesh',from:'b',id:'mail-17',line:'mail',text:'mail-body'}})
    j.expire()
  } finally { j.close() }
  const tool = new MessageTool('me',root,root,root)
  if (source==='cache') tool.remember('call',17,'a','me','call-body')
  else writeFileSync(join(root,'onsen-inbox.json'),JSON.stringify({pending:[
    {kind:'peer_call',sender:'a',payload:{msg_id:17,text:'call-body'}}]}))
  expect(await tool.call({id:'mesh 17'})).toEndWith('call-body')
  expect(await tool.call({id:'mail-17'})).toEndWith('mail-body')
  expect(await tool.call({id:17})).toContain('請指定 mesh 17 或 mail-17')
})

test('review3 7 a failed observer still signals changes and retries without a new version', () => {
  const j = new Journal(fixture().file)
  let changed = 0, writes = 0
  const e = createEvents(j,()=>changed++,()=>{ if (!writes++) throw Error('offline') })
  const open = () => e.open('c',{class:'peer',owner:'main',obligations:[]})
  try {
    expect(open).toThrow('offline')
    expect(changed).toBe(1)
    expect(open().version).toBe(1)
    expect(open().version).toBe(1)
    expect(writes).toBe(2)
    expect(changed).toBe(1)
  } finally { j.close() }
})

test('review3 11 v1 tags rebuild and a waiting claim remains findable by Item', async () => {
  const {file} = fixture(), j = new Journal(file,()=>0)
  for (const id of ['ready','waiting']) j.write('msg',id,'done',{
    resume_claim:{waiting:id==='waiting'},onsen_items:[{kind:'resume',onsen_item_id:id}]})
  j.expire()
  j['store']!.db.exec("INSERT OR IGNORE INTO tagged SELECT 'resume',n FROM archived; UPDATE meta SET projection_version=1")
  j.close()
  const boot = new Journal(file)
  try {
    boot.load()
    await boot.projectionsReady
    expect([...boot.scan('msg','resume')].map(r=>r.id)).toEqual(['ready'])
    const waiting = [...boot.deliveries('waiting')][0]!
    expect(waiting.resume_claim.waiting).toBe(true)
    boot.write('msg',waiting.id,'done',{resume_claim:{waiting:false}})
    expect([...boot.scan('msg','resume')].map(r=>r.id)).toEqual(['ready','waiting'])
  } finally { boot.close() }
})

test('review3 12 rebuild historical evidence on upgrade, merge hot deltas and nulls by seq', async () => {
  const {file,src} = fixture()
  writeFileSync(src,line(event)+line(turn))
  importState(src,file,quiet)
  { using db = openState(file)
    db.exec('DROP TABLE archive_evidence; UPDATE meta SET projection_version=1') }
  const j = new Journal(file,()=>3000)
  try {
    j.load()
    expect(()=>Journal.peerTurn(file,at(4),'')).toThrow(/not ready/)
    await j.projectionsReady
    const read = (t:number)=>Journal.peerTurn(file,at(t),'')
    expect(read(4).get('event','e')?.from).toBe('peer')
    j.write('event','e','open',{btcc_msg_id:null})
    expect(read(4).get('event','e')?.btcc_msg_id).toBeUndefined()
    expect(read(2).get('event','e')?.btcc_msg_id).toBe('8888')
    j.write('main','g','in_turn',{peer_claims:null})
    expect(read(4).lastMain?.peer_claims).toBeUndefined()
    expect(read(2).lastMain?.peer_claims).toEqual([claim])
  } finally { j.close() }
})

test('review3 9 stream open commitments and resume from local ledger after a late index failure', () => {
  const {root,file}=fixture()
  writeFileSync(join(root,'ledger.jsonl'),['a','b'].map(id=>line({ts:at(1),lane:'main',kind:'commitment',text:'task',
    refs:{from:'main-tool',id,who:'me',what:'task'}})).join(''))
  new LaneHistory(root).sync('ledger').close()
  let failed=false
  const original=LaneHistory.prototype.openPromises
  LaneHistory.prototype.openPromises=function*() {
    for (const row of original.call(this)) {
      yield row
      failed=true
      throw Error('index failed')
    }
  }
  try {
    const records=readLedger(root,file)
    expect(records.next().value?.refs.id).toBe('b')
    expect(failed).toBe(false)
    expect([...records].map(r=>r.refs.id)).toEqual(['a'])
    expect(failed).toBe(true)
  } finally { LaneHistory.prototype.openPromises=original }
})

test('review3 12 historical prompts and generations stream matching IDs without a temporary set', async () => {
  const {peerMessageSQL} = await import('./peer-history.ts')
  using db = openState(fixture().file)
  for (const [key,sql] of Object.entries(peerMessageSQL)) {
    const plan = db.query<{detail:string},[string,string]>('EXPLAIN QUERY PLAN '+sql)
      .all(at(5),'target').map(r=>r.detail).join('\n')
    expect(plan).toContain('change_'+key)
    expect(plan).toContain('evidence_'+key)
    expect(plan).not.toMatch(/TEMP B-TREE|SCAN /)
  }
})

test('review4 3 a gap inside the timestamp blocks every earlier claim across prompts', () => {
  const {file,src} = fixture()
  writeFileSync(src,line(event)+line(turn)+line({...turn,prompt_id:'next',ts:at(5)})+JSON.stringify(release).slice(0,26))
  importState(src,file,quiet)
  const j = new Journal(file,()=>7000)
  try {
    j.load()
    expect(j['store']!.db.query('SELECT after_seq,ts,prompt FROM evidence_gaps').get())
      .toEqual({after_seq:3,ts:null,prompt:'next'})
    for (const t of [2,4,5]) expect(()=>Journal.peerTurn(file,at(t),'')).toThrow(/incomplete/)
    j.write('main','g','in_turn',{prompt_id:'fresh',peer_claims:[claim]})
    expect(Journal.peerTurn(file,at(7),'').lastMain?.peer_claims).toEqual([claim])
  } finally { j.close() }
})

for (const kind of ['run','msg']) test('review4 9 a 4000 character '+kind+' preview still identifies mail 17', async () => {
  const {root,file} = fixture()
  process.env.CHANNEL_INBOX_ONLY = '0'
  const j = new Journal(file,()=>0), preview = '字'.repeat(4000)
  try {
    if (kind==='run') j.write('run','r','exited',{ev:{source:'mesh',from:'b',id:'mail-17',line:'mail',text:preview}})
    else j.write('msg','m','done',{kind:'peer',notif:{params:{content:preview,meta:{via:'local-inject',user:'b',line:'mail',btcc_msg_id:'17'}}}})
    j.expire()
  } finally { j.close() }
  const requests:string[] = []
  const tool = new MessageTool('me',root,root,root,async path=>{
    requests.push(path)
    return {status:200,json:{number:17,from:'b',to:'me',line:'mail',text:'full mail'}}
  })
  tool.remember('call',17,'a','me','call-body')
  expect(await tool.call({id:17})).toContain('請指定 mesh 17 或 mail-17')
  expect(await tool.call({id:'mesh 17'})).toEndWith('call-body')
  expect(requests).toEqual([])
  expect(await tool.call({id:'mail-17'})).toEndWith('full mail')
  expect(requests).toEqual(['/v1/messages/17/full'])
})

for (const damage of ['json','shape','writer']) test('review4 7 quarantine one '+damage+' failure and drain the next event across restart', async () => {
  const {root,file,src} = fixture()
  process.env.GENESIS_LANES='1'
  let L = await import('./lanes.ts?quarantine-'+damage) as typeof import('./lanes.ts')
  const alerts:string[]=[], errors:string[]=[], attempts:string[]=[], kinds:string[]=[]
  const deps = {role:'tg',agent:'test',workspaceDir:root,stateDir:root,transcriptDir:root,
    stateAlert:(m:string,kind:string)=>{alerts.push(m); kinds.push(kind)},log:(level:string,m:string)=>{ if (level==='error') errors.push(m) }} as any
  const attach = (write: (w:any)=>void) => L.useItemReceiver({mode:{active:true}} as any,
    {rejectedSelfCreates:()=>[],recordItemWrite:write} as any)
  const stop = async()=>{L.useItemReceiver(undefined); await L.stopLanes()}
  try {
    L.lanesInit(deps)
    attach(()=>{throw Error('offline')})
    for (const id of ['a','b']) {
      expect(()=>L.__events().open(id,{class:'peer',owner:'main',obligations:[
        {kind:'peer',level:'commitment',owner:'main',to:'eve',what:'private report',due_at:Date.now()+60000}]})).toThrow('offline')
    }
    await stop()
    {
      using db = openState(file)
      expect(db.query('SELECT count(*) n FROM pending_items').get()).toEqual({n:2})
      if (damage!=='writer') db.query("UPDATE pending_items SET payload=? WHERE event='a'").run(damage==='json'?'X':'{}')
    }
    const write = (w:any) => {
      const id = w.key.split(':')[1]
      attempts.push(id)
      if (id==='a') throw Error('spool rejected a')
    }
    for (let i=0; i<2; i++) {
      L = await import('./lanes.ts?quarantine-'+damage+'-'+i) as typeof import('./lanes.ts')
      L.lanesInit(deps)
      attach(write)
      for (let tick=0;tick<3;tick++) L.dueTick()
      expect(attempts.filter(id=>id==='b')).toEqual(['b'])
      expect(alerts).toHaveLength(1)
      expect(errors).toEqual(alerts)
      expect(kinds).toEqual(['quarantine'])
      expect(alerts[0]).not.toContain('private report')
      expect(L.LANES_ON).toBe(true)
      const db = L.__journal()['store']!.db
      expect(db.query('SELECT event FROM pending_items').all()).toEqual([])
      expect(db.query('SELECT event FROM quarantined_items').all()).toEqual([{event:'a'}])
      expect(()=>exportState(file,src)).toThrow(/writer in use/)
      await stop()
      const out = join(root,'export-'+i+'.jsonl')
      expect(exportState(file,out)).toBeGreaterThan(0)
      expect(JSON.parse(await Bun.file(out+'.quarantined_items.jsonl').text())).toMatchObject({event:'a',alerted:1})
    }
  } finally { await stop() }
})

test('review4 10 event misses use the index after upgrade and never drain unrelated reminders', () => {
  const {file} = fixture()
  {
    using old = openState(file)
    old.exec(`DROP TABLE pending_items;
      CREATE TABLE pending_items(serial INTEGER PRIMARY KEY,event TEXT NOT NULL,payload TEXT NOT NULL);
      INSERT INTO pending_items(event,payload) VALUES('a','X')`)
  }
  const j = new Journal(file)
  try {
    j.load()
    const db = j['store']!.db, query = db.query.bind(db), plans:string[] = []
    db.query = ((sql:string)=>{
      if (/^SELECT .* FROM pending_items WHERE/i.test(sql)) {
        const stmt = query('EXPLAIN QUERY PLAN '+sql)
        plans.push(...stmt.all(...Array(stmt.paramsCount).fill('missing')).map((r:any)=>r.detail))
      }
      return query(sql)
    }) as typeof db.query
    j.flushItems(()=>{throw Error('unexpected delivery')},'missing')
    expect(plans.join(' ')).toMatch(/SEARCH pending_items USING INDEX .*event=/)
    expect(query('SELECT event FROM pending_items').all()).toEqual([{event:'a'}])
  } finally { j.close() }
})

test('review4 10 a timer runs between bounded batches of 5000 reminders', async () => {
  const {root} = fixture()
  const L = await import('./lanes.ts?outbox-batches') as typeof import('./lanes.ts')
  L.lanesInit({role:'tg',agent:'test',workspaceDir:root,stateDir:root,transcriptDir:root,log:quiet} as any)
  try {
    const db = L.__journal()['store']!.db
    const add = db.query('INSERT INTO pending_items(event,payload) VALUES(?,?)')
    const item = {kind:'self',refs:[],body:{format:'markdown',text:'x'.repeat(2048)}}
    db.transaction(()=>{
      for (let n=0;n<5000;n++) add.run(String(n),JSON.stringify({key:'k'+n,item}))
    }).immediate()
    const seen:string[] = []
    let locked = false
    const timer = new Promise<number>(resolve=>setTimeout(()=>resolve(seen.length),0))
    L.useItemReceiver({mode:{active:true}} as any,{rejectedSelfCreates:()=>[],recordItemWrite(w:any) {
      locked ||= db.inTransaction
      seen.push(w.key)
    }} as any)
    expect(seen.length).toBeLessThanOrEqual(32)
    expect(await timer).toBeLessThan(5000)
    const start = performance.now()
    while (seen.length<5000 && performance.now()-start<8000) await Bun.sleep(10)
    expect(locked).toBe(false)
    expect(seen).toEqual(Array.from({length:5000},(_,i)=>'k'+i))
    expect(db.query('SELECT count(*) n FROM pending_items').get()).toEqual({n:0})
  } finally { L.useItemReceiver(undefined); await L.stopLanes() }
},10000)

for (const indexed of [false,true]) for (const [action,cap] of [['send_to_agent(mail)',300],['reply_agent(mail)',200]] as const)
test('review5 9 capped ledger '+action+' still disambiguates mail, indexed='+indexed, async () => {
  const {root,file} = fixture()
  process.env.CHANNEL_INBOX_ONLY='0'
  writeFileSync(join(root,'ledger.jsonl'),line({ts:at(1),kind:'action',lane:'main',
    text:action+' → b：'+'字'.repeat(cap), refs:{btcc_msg_id:'17',line:'mail'}}))
  if (indexed) new LaneHistory(root,file).sync('ledger').close()
  const requests:string[] = []
  const tool = new MessageTool('me',root,root,root,async path=>{
    requests.push(path)
    return {status:200,json:{number:17,from:'me',to:'b',line:'mail',text:'full mail'}}
  })
  tool.remember('call',17,'a','me','call-body')
  expect(await tool.call({id:17})).toContain('請指定 mesh 17 或 mail-17')
  expect(await tool.call({id:'mesh 17'})).toEndWith('call-body')
  expect(requests).toEqual([])
  expect(await tool.call({id:'mail-17'})).toEndWith('full mail')
  expect(requests).toEqual(['/v1/messages/17/full','/v1/members/b/items?state=all&kind=mail&limit=100'])
})

test('review5 8 SIGKILL before quarantine alert replays it and only the affected reminder becomes local', async () => {
  const {root,file,src} = fixture()
  const child = Bun.spawnSync([process.execPath,'--no-env-file','-e',`
    import { Journal } from './lanes-state.ts'
    import { createEvents } from './lanes-events.ts'
    import { planPromises } from './onsen-promises.ts'
    const j = new Journal(process.argv[1])
    j.load()
    const events = createEvents(j,undefined,{prepare:planPromises,writer:()=>()=>{throw Error('offline')}})
    try {
      events.open('c',{class:'peer',owner:'main',obligations:['one','two'].map(what=>({
        kind:'peer',level:'commitment',owner:'main',to:'eve',what,due_at:Date.now()+60_000}))})
    } catch(e) { if (!String(e).includes('offline')) throw e }
    j.store.db.exec("UPDATE pending_items SET payload='X' WHERE serial=1")
    j.onQuarantine = ()=>process.kill(process.pid,'SIGKILL')
    j.flushItems(()=>{})
  `,file],{cwd:import.meta.dir})
  expect(child.signalCode,child.stderr.toString()).toBe('SIGKILL')
  const alerts:string[] = [], local:string[] = [], writes:string[] = []
  process.env.GENESIS_LANES='1'
  for (let boot=0;boot<2;boot++) {
    const L = await import('./lanes.ts?review5-quarantine-'+boot) as typeof import('./lanes.ts')
    L.lanesInit({role:'tg',workspaceDir:root,stateDir:root,transcriptDir:root,agent:'test',log:quiet,
      stateAlert:(m:string)=>alerts.push(m),joeyChatId:()=>'test',sendBot:async (_:string,m:string)=>{local.push(m);return 1}} as any)
    try {
      L.useItemReceiver({mode:{active:true}} as any,{rejectedSelfCreates:()=>[],recordItemWrite:(w:any)=>writes.push(w.key)} as any)
      for (let tick=0;tick<4;tick++) L.dueTick(Date.now()+120_000)
      await Bun.sleep(0)
      expect(alerts).toHaveLength(1)
      expect(alerts[0]).toContain('quarantined')
      expect(local).toHaveLength(1)
      expect(local[0]).toContain('one')
      expect(writes).toEqual([])
      expect(L.__events().get('c')?.obligations).toMatchObject([{local_reminder:true,told:true},{self:expect.anything()}])
      expect(L.LANES_ON).toBe(true)
    } finally { L.useItemReceiver(undefined); await L.stopLanes() }
  }
  expect(exportState(file,src)).toBeGreaterThan(0)
  const saved = JSON.parse(await Bun.file(src+'.quarantined_items.jsonl').text())
  expect(saved).toMatchObject({event:'c',alerted:1,reason:'invalid payload',payload:'X'})
})

test('review5 8 upgrade and retry a rejected quarantine alert without a pending writer', async () => {
  const {root,file,src} = fixture()
  {
    using db = openState(file)
    db.exec(`DROP TABLE quarantined_items;
      CREATE TABLE quarantined_items(id INTEGER PRIMARY KEY,serial INTEGER NOT NULL,event TEXT NOT NULL,payload TEXT NOT NULL,reason TEXT NOT NULL);
      INSERT INTO quarantined_items VALUES(4,2,'old','X','invalid payload')`)
  }
  const L = await import('./lanes.ts?review5-legacy-alert') as typeof import('./lanes.ts')
  let attempts = 0
  L.lanesInit({role:'tg',workspaceDir:root,stateDir:root,transcriptDir:root,agent:'test',log:quiet,
    stateAlert:()=>{ if (++attempts===1) throw Error('unavailable') }} as any)
  try {
    expect(attempts).toBe(1)
    L.dueTick()
    L.dueTick()
    expect(attempts).toBe(2)
    expect(L.__journal()['store']!.db.query('SELECT alerted FROM quarantined_items').get()).toEqual({alerted:1})
  } finally { await L.stopLanes() }
  writeFileSync(src+'.quarantined_items.jsonl','existing')
  expect(()=>exportState(file,src)).toThrow()
  expect(await Bun.file(src).exists()).toBe(false)
  expect(await Bun.file(src+'.quarantined_items.jsonl').text()).toBe('existing')
})

test('review5 8 a failing alert batch cannot starve local recovery of later quarantines', async ()=>{
  const {file} = fixture()
  const j = new Journal(file)
  try {
    j.load()
    j.write('event','last','open',{obligations:[{state:'open',self:{key:'last'}}]})
    const db = j['store']!.db
    const add = db.query("INSERT INTO quarantined_items(serial,event,payload,reason) VALUES(?,?,'X','invalid payload')")
    for (let i=1;i<=33;i++) add.run(i,i===33?'last':'old')
    const seen:string[] = []
    j.onQuarantine = message=>{seen.push(message);throw Error('sink down')}
    j.flushQuarantine()
    expect(seen).toHaveLength(32)
    j.flushQuarantine()
    expect(j.get('event','last')?.obligations).toEqual([{state:'open',local_reminder:true}])
    expect(db.query('SELECT count(*) n FROM quarantined_items WHERE alerted=0').get()).toEqual({n:33})
    j.onQuarantine = quiet
    for (let i=0;i<3;i++) j.flushQuarantine()
    expect(db.query('SELECT count(*) n FROM quarantined_items WHERE alerted=0').get()).toEqual({n:0})
  } finally { j.close() }
})

for (const mode of ['file','index','legacy']) test('review6 8 prefixed outbound mail conflicts with cached call, '+mode, async () => {
  const {root,file} = fixture()
  process.env.CHANNEL_INBOX_ONLY='0'
  writeFileSync(join(root,'ledger.jsonl'),line({ts:at(1),kind:'action',lane:'main',
    text:'send_to_agent(mail) → b：'+'字'.repeat(300)+'…（全文：message("mail-17")）',refs:{btcc_msg_id:'mail-17',line:'mail'}}))
  if (mode!=='file') {
    new LaneHistory(root,file).sync('ledger').close()
    using db = openState(file)
    if (mode==='legacy') db.exec("UPDATE ledger SET msg='mail-17'")
    else expect(db.query('SELECT msg FROM ledger').get()).toEqual({msg:'17'})
  }
  const tool = new MessageTool('me',root,root,root)
  tool.remember('call',17,'a','me','call-body')
  expect(await tool.call({id:17})).toContain('請指定 mesh 17 或 mail-17')
  expect(await tool.call({id:'mesh 17'})).toEndWith('call-body')
})

for (const indexed of [false,true]) test('review6 9 mailbox_reply distinguishes lane and main previews, indexed='+indexed, async () => {
  const {root,file} = fixture()
  process.env.CHANNEL_INBOX_ONLY='0'
  const action = (lane:string,n:number,body:string) => line({ts:at(1),kind:'action',lane,
    text:'mailbox_reply → b：'+body,refs:{btcc_msg_id:n,line:lane==='main'?'mail':'call'}})
  const cap = '字'.repeat(200)
  writeFileSync(join(root,'ledger.jsonl'),action('worker',17,cap+'…（全文：message(17)）')+
    action('worker',18,cap)+action('main',19,cap+'完整')+action('main',20,'字'.repeat(300)))
  if (indexed) new LaneHistory(root,file).sync('ledger').close()
  const tool = new MessageTool('me',root,root,root,async path=>{
    const n = Number(path.split('/')[3])
    return {status:200,json:{number:n,from:'me',to:'b',line:n>=19?'mail':'call',text:cap+'請先暫停'}}
  })
  expect(await tool.call({id:'mesh 17'})).toEndWith('請先暫停')
  expect(await tool.call({id:'mesh 18'})).toEndWith('請先暫停')
  expect(await tool.call({id:'mail-19'})).toEndWith('完整')
  expect(await tool.call({id:'mail-20'})).toEndWith('請先暫停')
})

async function dueRouter(root:string,sendBot:()=>Promise<number>) {
  process.env.GENESIS_LANES='1'
  const L = await import('./lanes.ts?due-'+Math.random()) as typeof import('./lanes.ts')
  const alerts:string[] = [], errors:string[] = [], warnings:string[] = []
  L.lanesInit({role:'tg',agent:'test',workspaceDir:root,stateDir:root,transcriptDir:root,
    log:(level:string,msg:string)=>{if (level==='error') errors.push(msg); if (level==='warn') warnings.push(msg)},stateAlert:(m:string)=>alerts.push(m),
    joeyChatId:()=>'local',sendBot} as any)
  return {L,j:L.__journal(),alerts,errors,warnings}
}
const dueReport = {id:'o',kind:'joey',item:'m',local_reminder:true,state:'handed',due_at:1}

test('review6 2 close is terminal, even for a never opened Journal', () => {
  const {file} = fixture()
  for (const loaded of [false,true]) {
    const j = new Journal(file)
    if (loaded) j.load()
    j.close()
    j.close()
    expect(()=>j.write('event','e','open')).toThrow(/closed/)
    expect(()=>j.writePull([],quiet,['m'],'p')).toThrow(/closed/)
    expect(()=>j.expire()).toThrow(/closed/)
    expect(()=>j.load()).toThrow(/closed/)
    openState(file).close(true)
  }
})

for (const fatal of [false,true]) test('review6 '+(fatal?5:2)+' drain a delayed due receipt on '+(fatal?'failure':'stop'),async()=>{
  const {root,file} = fixture()
  const gate = Promise.withResolvers<number>()
  let calls = 0
  const {L,j,alerts} = await dueRouter(root,()=>{ calls++; return gate.promise })
  j.write('msg','m','done')
  j.write('event','e','open',{obligations:[dueReport]})
  L.dueTick()
  expect(calls).toBe(1)
  if (fatal) j.fail(Error('simulated storage failure'))
  let stopped = false
  const drain = L.stopLanes().then(()=>{stopped=true})
  try {
    await Bun.sleep(5)
    const early = stopped
    gate.resolve(9)
    await drain
    await Bun.sleep(0)
    expect(early).toBe(false)
    expect(alerts).toHaveLength(fatal?1:0)
    const next = new Journal(file)
    try {
      next.load()
      expect(next.get('event','e')?.obligations[0].state).toBe('handed')
      const added = {id:'new',kind:'main',state:'open'}
      next.write('event','e','open',{obligations:[dueReport,added]})
      expect(()=>j.write('event','e','closed',{obligations:[]})).toThrow()
      expect(next.get('event','e')?.obligations).toContainEqual(added)
    } finally { next.close() }
    openState(file).close(true)
  } finally { gate.resolve(9); await drain }
})

test('review6 5 a rejected due receipt logs an error and has no unhandled rejection', async()=>{
  const {root} = fixture()
  const {L,j,errors} = await dueRouter(root,async()=>9)
  try {
    j.write('msg','m','done')
    j.write('event','e','open',{obligations:[dueReport]})
    j['store']!.db.exec(`CREATE TRIGGER reject_due BEFORE INSERT ON transitions
      WHEN json_extract(NEW.fields,'$.obligations[0].state')='met' BEGIN SELECT RAISE(ABORT,'reject due'); END`)
    L.dueTick()
    await Bun.sleep(10)
    expect(errors.join(' ')).toContain('reject due')
  } finally { await L.stopLanes() }
})

test('review6 6 local commitment retries after refusal and restart, with one send in flight',async()=>{
  const {root} = fixture(), gate = Promise.withResolvers<number>()
  let attempts = 0
  const first = await dueRouter(root,()=>{attempts++;return gate.promise})
  first.j.write('event','e','open',{obligations:[{id:'o',kind:'peer',level:'commitment',to:'peer',what:'reply',
    state:'open',local_reminder:true,due_at:1}]})
  try {
    first.L.dueTick()
    first.L.dueTick()
    const early = first.j.get('event','e')?.obligations[0].told
    gate.reject(Error('refused without spool'))
    await Bun.sleep(0)
    expect(attempts).toBe(1)
    expect(early).toBeFalsy()
    expect(first.j.get('event','e')?.obligations[0].told).toBeFalsy()
  } finally { await first.L.stopLanes() }
  const next = await dueRouter(root,async()=>++attempts)
  try {
    next.L.dueTick()
    await Bun.sleep(0)
    next.L.dueTick()
    expect(attempts).toBe(2)
    expect(next.j.get('event','e')?.obligations[0].told).toBe(true)
  } finally { await next.L.stopLanes() }
})

test('review9 4 a quarantined commitment without a receipt retries every 30 seconds',async()=>{
  const {planPromises} = await import('./onsen-promises.ts')
  const due = Date.now()+60_000, attempts:number[] = []
  let second = 0
  const {L,j,warnings} = await dueRouter(fixture().root,async()=>{
    attempts.push(second)
    if (second<600) throw Error('no spool')
    return 9
  })
  try {
    const writer = ()=>{throw Error('offline')}
    const E = createEvents(j,undefined,{prepare:planPromises,writer:()=>writer})
    expect(()=>E.open('e',{class:'peer',owner:'main',obligations:[{kind:'peer',level:'commitment',
      owner:'main',to:'peer',what:'reply',due_at:due}]})).toThrow('offline')
    expect(()=>j.flushItems(writer)).toThrow('offline')
    j.flushItems(writer)
    const ob = ()=>E.get('e')!.obligations[0]
    expect(ob().local_reminder).toBe(true)
    for (;second<600;second++) {
      L.dueTick(due+second*1000)
      await new Promise<void>(resolve=>setImmediate(resolve))
    }
    expect(ob().told).toBeFalsy()
    expect({attempts:attempts.length,warnings:warnings.filter(m=>m.includes('tool=push')).length})
      .toEqual({attempts:20,warnings:20})
    expect(attempts).toEqual(Array.from({length:20},(_,i)=>i*30))
    L.dueTick(due+600_000)
    await Bun.sleep(0)
    expect(ob().told).toBe(true)
    L.dueTick(due+630_000)
    expect(attempts).toHaveLength(21)
  } finally { await L.stopLanes() }
})

test('review6 6 a durable spool accepts the local reminder, an old receipt cannot pay a new deadline',async()=>{
  const {root} = fixture(), send = Promise.withResolvers<number>()
  let tries = 0
  const {L,j} = await dueRouter(root,async()=>{
    if (++tries===1) return send.promise
    throw Object.assign(Error('stored'),{heldInOnsen:true,spooled:'s'})
  })
  const ob = {id:'o',kind:'peer',level:'commitment',state:'open',local_reminder:true,due_at:1}
  try {
    j.write('event','e','open',{obligations:[ob]})
    L.dueTick()
    L.__events().set('e','o',{due_at:2})
    send.resolve(1)
    await Bun.sleep(0)
    expect(j.get('event','e')?.obligations[0].told).toBeFalsy()
    L.dueTick()
    await Bun.sleep(0)
    expect(j.get('event','e')?.obligations[0].told).toBe(true)
    L.dueTick()
    expect(tries).toBe(2)
  } finally { send.resolve(1); await L.stopLanes() }
})

for (const crash of ['during send','after told']) test('review6 6 SIGKILL '+crash+' of a quarantined commitment', async()=>{
  const {root} = fixture()
  const child = Bun.spawnSync([process.execPath,'--no-env-file','-e',`
    import {writeFileSync} from 'node:fs'
    import {createEvents} from './lanes-events.ts'
    import {planPromises} from './onsen-promises.ts'
    process.env.GENESIS_LANES='1'
    const L = await import('./lanes.ts')
    const root = process.argv[1], during = process.argv[2]==='during send'
    const kill = ()=>process.kill(process.pid,'SIGKILL')
    L.lanesInit({role:'tg',agent:'test',workspaceDir:root,stateDir:root,transcriptDir:root,log:()=>{},
      stateAlert:()=>{},joeyChatId:()=>'local',sendBot:async()=>{
        if (during) kill()
        writeFileSync(root+'/accepted','1')
        return 1
      }})
    const j = L.__journal()
    const writer=()=>{throw Error('offline')}
    const E = createEvents(j,undefined,{prepare:planPromises,writer:()=>writer})
    try { E.open('e',{class:'peer',owner:'main',obligations:[{kind:'peer',level:'commitment',to:'peer',
      owner:'main',what:'reply',due_at:Date.now()+60_000}]}) } catch(e) { if (!String(e).includes('offline')) throw e }
    for (let i=0;i<2;i++) try { j.flushItems(writer) } catch(e) { if (!String(e).includes('offline')) throw e }
    if (!E.get('e').obligations[0].local_reminder) throw Error('expected quarantine')
    if (!during) j.observe(r=>{ if(r.rec==='event' && r.obligations[0].told) kill() })
    L.dueTick(Date.now()+120_000)
    await Bun.sleep(100)
    process.exit(2)
  `,root,crash],{cwd:import.meta.dir})
  expect(child.signalCode,child.stderr.toString()).toBe('SIGKILL')
  let accepted = Number(await Bun.file(join(root,'accepted')).exists())
  const {L,j} = await dueRouter(root,async()=>++accepted)
  try {
    expect(!!j.get('event','e')?.obligations[0].told).toBe(crash==='after told')
    for (let i=0;i<5;i++) { L.dueTick(Date.now()+120_000); await Bun.sleep(0) }
    expect(accepted).toBe(1)
    expect(j.get('event','e')?.obligations[0].told).toBe(true)
  } finally { await L.stopLanes() }
})

test('review6 8 main outbound mail-17 reaches message through the live indexed ledger',async()=>{
  const {root} = fixture()
  process.env.GENESIS_LANES='1'
  process.env.CHANNEL_INBOX_ONLY='0'
  const L = await import('./lanes.ts?prefixed-outbound') as typeof import('./lanes.ts')
  L.lanesInit({role:'tg',agent:'test',workspaceDir:root,stateDir:root,transcriptDir:root,log:quiet,authOk:()=>true} as any)
  try {
    const req = Object.assign((async function*(){
      yield Buffer.from(JSON.stringify({line:'mail',msgId:'mail-17',to:'b',text:'字'.repeat(301),delivered:true}))
    })(),{method:'POST',headers:{}})
    let code = 0
    const res = {writeHead(c:number){code=c;return res},end:quiet}
    await L.handleLanesHttp(new URL('http://127.0.0.1/lanes/outbound'),req as any,res as any)
    expect(code).toBe(200)
    const tool = new MessageTool('test',join(root,'.lanes'),root,root)
    tool.remember('call',17,'a','test','call-body')
    expect(await tool.call({id:17})).toContain('請指定 mesh 17 或 mail-17')
    tool.remember('mail','mail-17','test','b','full body')
    expect(await tool.call({id:'mail-17'})).toEndWith('full body')
  } finally { await L.stopLanes() }
})

for (const mode of ['stop','disk','deadline']) test.skipIf(mode==='disk' && process.platform!=='linux')(
  'review7 2 worker cleanup on '+mode, () => {
    const {root} = fixture()
    const child = Bun.spawnSync([process.execPath,'--no-env-file',join(import.meta.dir,'test-fixtures/lanes-worker-stop.ts'),root,mode])
    expect(child.success,child.stderr.toString()+' '+child.signalCode).toBe(true)
    expect(JSON.parse(child.stdout.toString())).toEqual({
      afterStop:{alive:false,running:0,drained:true}, alive:false, running:0, busy:false,
      sid:false, config:false, registered:false, kills:mode==='deadline'?2:1, alerts:mode==='disk'?1:0
    })
  })

async function listenLanes(L:typeof import('./lanes.ts')) {
  const {createServer} = await import('node:http')
  const entered = Promise.withResolvers<void>()
  const server = createServer((req,res)=>{
    const task = L.handleLanesHttp(new URL(req.url!,'http://127.0.0.1'),req,res)
    if (req.headers['x-split']) entered.resolve()
    void task.catch(()=>res.writeHead(500).end())
  })
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
  const port = (server.address() as {port:number}).port
  return {L,port,entered:entered.promise,close:async()=>{server.close(); await L.stopLanes()}}
}

for (const tool of ['decide_later','mailbox_check']) test('review8 1 inbox shutdown cannot confirm '+tool,async()=>{
  const {root} = fixture(), inbox = fixture().root
  const reading = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
  process.env.GENESIS_LANES = '1'
  process.env.LANES_DIR = inbox
  process.env.MCP_TOKEN_DIR = inbox
  const I = await import('./lanes.ts?inbox-'+tool) as typeof import('./lanes.ts')
  let calls = 0
  I.lanesInit({role:'inbox',agent:'test',workspaceDir:inbox,stateDir:inbox,transcriptDir:inbox,httpPort:0,log:quiet,authOk:()=>true,
    mailWaiting:async()=>{reading.resolve(); await finish.promise; return {ok:true,items:[]}},
    mailTool:async()=>{calls++; return {text:'ok',isError:false,mail_id:42}}})
  const {port,close} = await listenLanes(I)
  process.env.LANES_INBOX_PORT = String(port)
  process.env.LANES_DIR = root
  process.env.LANES_ROUTER = process.env.LANES_TEST_ROUTER!
  const L = await import('./lanes.ts?worker-'+tool) as typeof import('./lanes.ts')
  const worker = join(root,'worker.sh')
  writeFileSync(worker,'#!/bin/sh\nexec sleep 10\n',{mode:0o700})
  L.__setClaudeBin(worker)
  L.lanesInit({role:'tg',agent:'test',workspaceDir:root,stateDir:root,transcriptDir:root,httpPort:0,log:quiet,registryNames:()=>['eve'],authOk:()=>true})
  const pending = L.inboxPost('/lanes/mail-waiting',{})
  try {
    await reading.promise
    const mail = tool==='mailbox_check', id = 'mesh-'+tool
    const route = await L.routeEvent({id,source:'mesh',verified:true,from:mail?'fleet-watchdog':'eve',
      text:mail?'讀信箱（2 封未讀，最舊的等了 70 分鐘）：先用 mailbox_list':'請決定',meta:{},notif:{method:'',params:{}},
      ...(mail?{line:'mail',wake:'mail',no_reply:true}:{line:'call'})} as any)
    expect(route).toMatchObject({target:'lane'})
    const tok = L.__runTok(route.lane!)!, E = L.__events()
    expect(tok?.evId).toBe(id)
    if (mail) E.note(id,{waits:[{mail_id:42,item:'card'}]})
    const stopped = I.stopLanes()
    const result = await L.callLaneTool(tok,tool,mail?{id:42}:{title:'question',card:{decide:'when'}}).catch(e=>e.message)
    const row = E.get(id)!
    expect({calls,failed:result.includes('daemon did not answer'),handed:!!tok.handedOver,
      waits:row.waits??[],main:E.obsOf(row).filter(o=>o.kind==='main')}).toEqual({
      calls:0,failed:true,handed:false,waits:mail?[{mail_id:42,item:'card'}]:[],main:[]})
    finish.resolve()
    expect(await pending).toEqual({ok:true,items:[]})
    await stopped
  } finally { finish.resolve(); await pending; await close(); await L.stopLanes() }
})

async function outboundRouter(root:string) {
  process.env.GENESIS_LANES = '1'
  process.env.LANES_DIR = root
  const L = await import('./lanes.ts?drain-'+Math.random()) as typeof import('./lanes.ts')
  const errors:string[] = []
  L.lanesInit({role:'tg',agent:'test',workspaceDir:root,stateDir:root,transcriptDir:root,httpPort:0,
    log:(level,msg)=>{if (level==='error') errors.push(msg)},authOk:()=>true})
  const http = await listenLanes(L)
  const body = (msgId:number,extra={})=>JSON.stringify({msgId,to:'peer',text:'question',callId:'call-'+msgId,...extra})
  const post = async (id:number,extra={})=>(await fetch('http://127.0.0.1:'+http.port+'/lanes/outbound',{method:'POST',body:body(id,extra)})).status
  return {...http,post,body,errors}
}

test('review9 1 a stopped thread stays refused while tg drains an admitted outbound',async()=>{
  const {root} = fixture(), release = Promise.withResolvers<void>()
  const {L,port,close} = await outboundRouter(root)
  process.env.MCP_TOKEN_DIR = root
  process.env.LANES_TG_PORT = String(port)
  const I = await import('./lanes.ts?inbox-drain-check') as typeof import('./lanes.ts')
  const thread = 'test#t-17'
  const threads = L.__lanesState().threads
  threads[thread] = {id:thread,lane:'main',peer:'eve',hops:6,stopped:'budget',tokens:0,created:'',last:''}
  const req = Object.assign((async function*(){
    yield Buffer.from('{')
    await release.promise
    yield Buffer.from('"msgId":17}')
  })(),{method:'POST',headers:{}})
  const pending = L.handleLanesHttp(new URL('http://127.0.0.1/lanes/outbound'),req as any,{writeHead:quiet,end:quiet} as any)
  try {
    expect(await I.checkMainSend(thread,7)).toEqual({ok:false,hop:7,why:'thread stopped (budget)'})
    let stopped = false
    const drain = L.stopLanes().then(()=>{stopped=true})
    const result = await I.checkMainSend(thread,7)
    expect({result,stopped,hops:threads[thread].hops}).toEqual({
      result:{error:'lanes unavailable',retry:true},stopped:false,hops:6})
    release.resolve()
    await drain
  } finally { release.resolve(); await pending; await close() }
})

test('review9 1 outbound-check passes only on disconnect, never on an HTTP refusal',async()=>{
  let status = 403
  const tg = Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>status===502
    ? new Response('unavailable',{status}) : Response.json({error:'denied',retry:false},{status})})
  process.env.MCP_TOKEN_DIR = fixture().root
  process.env.LANES_TG_PORT = String(tg.port)
  const I = await import('./lanes.ts?inbox-refusal') as typeof import('./lanes.ts')
  try {
    expect(await I.checkMainSend('t',7)).toEqual({error:'denied',retry:false})
    status = 502
    expect((await I.checkMainSend('t',7)).ok).toBeFalsy()
  } finally { await tg.stop(true) }
  expect(await I.checkMainSend('t',7)).toEqual({ok:true,hop:7})
})

for (const quoted of [false,true]) test('review8 4 drain both an in-flight check and a split outbound before close, quoted='+quoted, async()=>{
  const {root} = fixture()
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const text = '我會在明天 10:00 前把端點規格整理給你。'
  let checks = 0
  const judge = Bun.serve({hostname:'127.0.0.1',port:0,async fetch(){
    checks++
    started.resolve()
    await release.promise
    return Response.json({answers:{promises:{type:'noul',noul:0.93}}})
  }})
  process.env.TYPESAFE_BASE_URL = 'http://127.0.0.1:'+judge.port
  process.env.TYPESAFE_API_KEY = 'local-test'
  const {L,post,body,port,entered,close,errors} = await outboundRouter(root)
  const {connect} = await import('node:net')
  const socket = connect(port,'127.0.0.1')
  try {
    if (quoted) L.__events().open('request',{class:'peer',owner:'main',from:'eve',
      obligations:[{kind:'peer',level:'answer',req:'8',to:'eve'}]})
    expect(await post(17,{text})).toBe(200)
    await started.promise
    const payload = body(18,{text,to:'eve',...(quoted?{reply_to:8}:{})})
    const reply = new Promise<string>((resolve,reject)=>{
      let data = ''
      socket.on('data',b=>{data+=b}).on('end',()=>resolve(data)).on('error',reject)
    })
    socket.write('POST /lanes/outbound HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nX-Split: yes\r\nContent-Length: '+Buffer.byteLength(payload)+'\r\n\r\n'+payload.slice(0,-1))
    await entered
    let stopped = false
    const drain = L.stopLanes().then(()=>{stopped=true})
    const late = await post(19,{text})
    await Bun.sleep(5)
    expect(stopped).toBe(false)
    socket.write(payload.slice(-1))
    expect(await reply).toStartWith('HTTP/1.1 200')
    expect(stopped).toBe(false)
    release.resolve()
    await drain
    const rows = (await Bun.file(join(root,'ledger.jsonl')).text()).trim().split('\n').map(s=>JSON.parse(s))
    const next = await outboundRouter(root)
    try {
      expect({late,ledger:rows.filter(r=>r.kind==='action').map(r=>r.refs.btcc_msg_id),
        restored:Object.keys(next.L.__lanesState().outbound)}).toEqual({late:503,ledger:[17,18],restored:['17','18']})
      expect(next.L.__lanesState().outbound['18']).toMatchObject({callId:'call-18',awaiting:!quoted})
      expect({checks,errors,commitments:rows.filter(r=>r.kind==='commitment').map(r=>r.refs.btcc_msg_id).sort()})
        .toEqual({checks:2,errors:[],commitments:[17,18]})
      const E = next.L.__events()
      const recipients = E.rows(()=>true).flatMap(e=>E.obsOf(e).filter(o=>o.level==='commitment').map(o=>o.to))
      expect(recipients.sort()).toEqual(quoted?['peer']:['eve','peer'])
      if (quoted) {
        expect(E.get('request')?.promised).toMatchObject([{by:'main',to:'eve',ref:'18'}])
        expect(rows.some(r=>r.kind==='fyi' && r.refs?.matched==='reply_to')).toBe(true)
      }
    } finally { await next.close() }
  } finally {
    release.resolve()
    socket.destroy()
    await close()
    judge.stop(true)
    delete process.env.TYPESAFE_BASE_URL
    delete process.env.TYPESAFE_API_KEY
  }
})

for (const line of ['call','mail']) test('review8 3 ledger failure still settles a delivered '+line+' and saves its route',async()=>{
  const {root} = fixture(), ledger = join(root,'ledger.jsonl')
  const {L,post,close,errors} = await outboundRouter(root)
  const key = line==='mail'?'mail-118':'118'
  let status:number
  try {
    expect(await post(117,{text:''})).toBe(200)
    L.__events().open('e',{class:'peer',owner:'main',obligations:[{kind:'peer',level:'answer',
      to:'peer',req:'18',due_at:Date.now()+60_000}]})
    mkdirSync(ledger)
    status = await post(118,{line,thread:'t',reply_to:18,delivered:true,text:'問題已經處理好了。'})
    expect(errors.some(m=>m.includes('append ledger.jsonl failed'))).toBe(true)
    expect(L.__journal().failed).toBeFalsy()
  } finally { await close(); rmSync(ledger,{recursive:true,force:true}) }
  const next = await outboundRouter(root)
  try {
    const E = next.L.__events()
    expect({status,peer:next.L.__lanesState().outbound[key]?.peer,
      state:E.get('e')?.obligations[0].state,due:E.due(Date.now()+120_000).length})
      .toEqual({status:200,peer:'peer',state:'met',due:0})
  } finally { await next.close() }
})

test('review7 3 reject outbound on failed snapshot write',async()=>{
  const {root} = fixture()
  const {post,close} = await outboundRouter(root)
  try {
    mkdirSync(join(root,'state.json.'+process.pid+'.tmp'))
    expect(await post(17)).toBeGreaterThanOrEqual(500)
  } finally { await close() }
})

test('review7 3 inbox retries only a refused local outbound report', async()=>{
  const {root} = fixture(), bodies:string[] = []
  const server = Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
    bodies.push(await req.text())
    if (bodies.length===1) return Response.json({retry:true},{status:503})
    if (bodies.length===2) return Response.json({ok:true})
    return Response.json({error:'snapshot failed'},{status:500})
  }})
  const prior = {LANES_TG_PORT:process.env.LANES_TG_PORT,MCP_TOKEN_DIR:process.env.MCP_TOKEN_DIR}
  try {
    process.env.LANES_TG_PORT = String(server.port)
    process.env.MCP_TOKEN_DIR = root
    const L = await import('./lanes.ts?outbound-retry') as typeof import('./lanes.ts')
    await L.noteMainOutbound(17,undefined,undefined,'peer','question')
    expect(bodies).toEqual([bodies[0],bodies[0]])
    await L.noteMainOutbound(18,undefined,undefined,'peer','second')
    expect(bodies).toHaveLength(3)
  } finally {
    server.stop(true)
    for (const [key,value] of Object.entries(prior)) if (value==null) delete process.env[key]; else process.env[key]=value
  }
})

async function deferredCard(root:string,send:()=>Promise<number>) {
  const {dueEvent} = await import('./mail-events.ts')
  process.env.LANES_DIR = root
  writeFileSync(join(root,'router.json'),await Bun.file(join(import.meta.dir,'lanes-router.fleet.json')).text())
  const {L,j} = await dueRouter(root,send)
  L.__setMainConnected('card')
  L.__main().holdOffers(60_000)
  const E = L.__events(), deadline = new Date(Date.now()+900_000).toISOString()
  const card = {mail_id:42,item:'card',urgency:'defer',title:'question',decide:'when',deadline,lane:'test',thread:'t'}
  E.open('card',{class:'peer',owner:'test',text:'when',obligations:[{kind:'peer',level:'answer',to:'eve'}],fields:{waits:[card]}})
  E.handOver('card',{handoff:'h',by:'lane',defer:true,card:true,answer_due:Date.parse(deadline)})
  const route = await L.routeEvent(dueEvent({...card,id:42}) as any)
  expect(route.rule).toBe('mail-due-wake')
  const obs = ()=>E.obsOf(E.get('card')).filter(o=>o.kind==='main' || o.kind==='peer')
  expect(obs().map(o=>o.kind)).toEqual(['peer','main'])
  return {L,E,obs,first:obs()[1]!.due_at!,notices:()=>j['store']!.db.query("SELECT count(*) n FROM ledger WHERE kind='notify'").get() as {n:number}}
}

test('review8 6 a deferred card marks told before send, even on refusal without spool',async()=>{
  const {root} = fixture()
  let attempts = 0, ready = false, accepted = 0, toldAtSend = false
  const {L,obs,first,notices} = await deferredCard(root,async()=>{
    attempts++
    toldAtSend = !!obs()[1]?.told
    if (!ready) throw Error('no spool')
    return ++accepted
  })
  try {
    const tick = async(ms:number)=>{ L.dueTick(first+ms); await new Promise<void>(r=>setImmediate(r)) }
    for (let i=0;i<600;i++) await tick(i*1000)
    const refused = {attempts,ledger:notices().n,accepted}
    ready = true
    await tick(600_000)
    await tick(600_001)
    await tick(900_000)
    expect({toldAtSend,refused,accepted,ledger:notices().n,told:obs().map(o=>o.told)}).toEqual({
      toldAtSend:true,refused:{attempts:1,ledger:1,accepted:0},accepted:0,ledger:2,told:[true,true]
    })
  } finally { await L.stopLanes() }
})

test('review8 6 a peer answer does not mark the paused main told or silence an independent commitment',async()=>{
  const {root} = fixture()
  let pushes = 0
  const send = async()=>++pushes
  const {L,first,E} = await deferredCard(root,send)
  try {
    E.set('card','h',{due_at:first+1_200_000})
    L.dueTick(first+601_000)
    await Bun.sleep(0)
    expect(pushes).toBe(1)
    expect(E.obsOf(E.get('card'))[0].told).toBe(true)
    expect(E.obsOf(E.get('card'))[1].told).toBeFalsy()
  } finally { await L.stopLanes() }
  const {L:next} = await dueRouter(root,send)
  try {
    next.__setMainConnected('card')
    next.__main().holdOffers(60_000)
    const events = next.__events()
    events.add('card',{kind:'peer',level:'commitment',owner:'main',to:'eve',what:'other work',due_at:first+2_000_000})
    next.dueTick(first+1_200_001)
    await Bun.sleep(0)
    const afterCard = pushes
    next.dueTick(first+2_000_001)
    await Bun.sleep(0)
    expect({afterCard,pushes}).toEqual({afterCard:2,pushes:3})
  } finally { await next.stopLanes() }
})

test('review8 9 a short main outage cannot repeat a refused card notification',async()=>{
  const {root} = fixture()
  const tries:number[] = []
  let elapsed = 0
  const {L,obs,first,notices} = await deferredCard(root,async()=>{
    tries.push(elapsed)
    throw Error('no spool')
  })
  const tick = async(ms:number)=>{ elapsed=ms; L.dueTick(first+ms); await Bun.sleep(0) }
  try {
    await tick(0)
    L.__setMainConnected(null)
    await tick(2000)
    expect(L.__mainDown().since).toBe(first+2000)
    L.__setMainConnected('card')
    L.__main().holdOffers(60_000)
    await tick(4000)
    expect(L.__mainDown().since).toBeNull()
    expect({tries,notes:notices().n,state:obs()[1]?.state}).toEqual({tries:[0],notes:1,state:'open'})
  } finally { await L.stopLanes() }
})
