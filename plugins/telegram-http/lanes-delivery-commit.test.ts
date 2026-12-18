import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMain, type MainEnv } from './lanes-main.ts'
import { Journal } from './lanes-state.ts'
import { Claims } from './onsen-claims.ts'

const quiet = () => {}
const sid = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const cleanups:Array<()=>Promise<void>> = []
afterEach(async()=>{ for (const cleanup of cleanups.splice(0)) await cleanup() })
function fixture() {
  const root = mkdtempSync(join(tmpdir(),'delivery-')), file = join(root,'state.db')
  const journal = new Journal(file)
  const gen = journal.write('main','123','idle',{pid:123,session_id:sid})!
  const db = journal['store']!.db
  const offers:string[] = []
  const env:MainEnv = {journal,agent:'me',info:()=>null,memberState:()=> 'idle',log:quiet,
    streamOpen:()=>true,pidAlive:()=>true,done:quiet,undone:quiet,tellJoey:quiet,
    genChanged:quiet,refused:quiet,context:()=>'',expectedSession:()=>[sid],
    offer:async n=>{offers.push((n.params as any).meta.did); return true}}
  const main = createMain(env)
  main.initMain()
  cleanups.push(async()=>{ await main.stop(); journal.close(); rmSync(root,{recursive:true,force:true}) })
  const reject = (state:string) => db.exec(`CREATE TRIGGER reject BEFORE INSERT ON rows
    WHEN NEW.state='${state}' BEGIN SELECT RAISE(ABORT,'reject'); END`)
  const notif = {method:'notifications/claude/channel',params:{content:'one',meta:{}}}
  const submit = () => main.mainEvent({event:'UserPromptSubmit',pid:123,session_id:sid,prompt_id:'p',dids:['one']})
  return {main,env,submit,gen,db,root,file,journal,reject,offers,notif}
}

for (const failure of ['bound','spool']) test('review3 5 real Claims and turnWork agree after retry of '+failure, async () => {
  const {main,env,submit,gen,db,root,journal,reject,notif} = fixture()
  const path = join(root,'claims.json'), reports:any[] = []
  writeFileSync(path,JSON.stringify({claims:{i:{claim_id:'c',taken_at:new Date().toISOString()}}}))
  let blocked = failure==='spool'
  const spool = {cfg:{agent:'me'}, unreceiptedMainCalls:()=>[],recordItemReport(line:any) {
    if (blocked) return false
    reports.push([line.item_id,line.body.outcome,line.binding.turn,journal.get('msg','one')?.state])
    return true
  }}
  const reopen = () => new Claims(path,spool as any,quiet,quiet)
  const claims = reopen()
  env.itemReceiver = ()=>({mode:{active:true},claims,bind(refs:any[],...args:any[]) {
    for (const ref of refs) claims.bind(ref.onsen_item_id,args[0],args[1],args[2],args[3])
  }} as any)
  journal.write('msg','one','offered',{gen:gen.id,notif,kind:'peer',via:'tg',onsen_items:[{kind:'message',onsen_item_id:'i'}]})
  if (failure==='bound') reject('bound')
  await expect(submit()).rejects.toThrow(failure==='bound'?'reject':'spool')
  expect(reports).toEqual([])
  expect(reopen().inSession('i')).toBe(false)
  if (failure==='bound') {
    expect(main.turnWork(gen,'p').items).toHaveLength(0)
    db.exec('DROP TRIGGER reject')
  }
  blocked=false
  await submit()
  await submit()
  expect(main.turnWork(gen,'p').items.map(r=>r.id)).toEqual(['one'])
  expect(reopen().inSession('i')).toBe(true)
  expect(reports).toEqual([['i','in_session','p','bound']])
})

test('review3 6 reject offered after delivery and count exactly one wake on retry', async () => {
  const {main,db,journal,file,offers,notif,reject} = fixture()
  journal.write('msg','one','queued',{kind:'handoff',via:'tg',notif})
  reject('offered')
  await expect(main.pump()).rejects.toThrow('reject')
  const failed = [offers.slice(),main.handoffWakes().hour,journal.handoffWakes(0).length,journal.get('msg','one')?.state]
  db.exec('DROP TRIGGER reject')
  await main.pump()
  await main.pump()
  expect(offers).toEqual(['one'])
  expect(failed).toEqual([['one'],0,0,'queued'])
  expect(main.handoffWakes().hour).toBe(1)
  const boot = new Journal(file)
  try {
    boot.load()
    expect(boot.get('msg','one')?.state).toBe('offered')
    expect(boot.handoffWakes(0)).toHaveLength(1)
  } finally { boot.close() }
})

test('review3 5 a refused rider rolls back the entire binding before any receipt', async () => {
  const {main,env,submit,gen,db,journal,notif} = fixture()
  const calls:string[] = []
  env.itemReceiver = ()=>({mode:{active:false},claims:{owns:()=>true},
    bind:([ref]:any[])=>calls.push(ref.onsen_item_id)} as any)
  for (const id of ['one','two']) journal.write('msg',id,'offered',{gen:gen.id,notif,kind:'peer',
    onsen_items:[{kind:'message',onsen_item_id:id}]})
  db.exec("CREATE TRIGGER reject BEFORE INSERT ON rows WHEN NEW.id='two' AND NEW.state='bound' BEGIN SELECT RAISE(ABORT,'reject'); END")
  await expect(submit()).rejects.toThrow('reject')
  expect(calls).toEqual([])
  expect(main.turnWork(gen,'p').items).toHaveLength(0)
  expect(journal.pending('msg').map(r=>r.state)).toEqual(['offered','offered'])
  expect(db.query("SELECT count(*) n FROM rows WHERE state='bound'").get()).toEqual({n:0})
})

for (const changed of [false,true]) test('review3 5 crash after bound retries only the same claim, changed='+changed, async () => {
  const {main,env,submit,gen,journal,notif,file} = fixture()
  const calls:string[] = []
  let lease='a', crash=true
  env.itemReceiver = ()=>({mode:{active:false},claims:{owns:()=>true,inSession:()=>false,receipt:()=>lease},
    bind:()=>{ if (crash) throw Error('crash'); calls.push(lease) }, report:()=>1} as any)
  journal.write('msg','one','offered',{gen:gen.id,notif,kind:'peer',onsen_items:[{kind:'message',onsen_item_id:'i'}]})
  await expect(submit()).rejects.toThrow('crash')
  await main.stop()
  journal.close()
  crash=false
  if (changed) lease='b'
  const boot = new Journal(file)
  boot.load()
  const restarted = createMain({...env,journal:boot})
  try {
    restarted.initMain()
    expect(calls).toEqual(changed?[]:['a'])
  } finally { await restarted.stop(); boot.close() }
})

test('review3 6 an unavailable stream refunds its wake, publishes no offer and can retry', async () => {
  const {main,env,journal,notif} = fixture()
  const seen:string[] = []
  journal.observe(r=>{ if (r.state==='offered') seen.push(r.id) })
  journal.write('msg','one','queued',{kind:'handoff',via:'tg',notif})
  let available=false
  env.offer = async()=>available
  await main.pump()
  expect(journal.get('msg','one')?.state).toBe('queued')
  expect(journal.handoffWakes(0)).toEqual([])
  expect(main.handoffWakes().hour).toBe(0)
  expect(seen).toEqual([])
  available=true
  await main.pump()
  expect(seen).toEqual(['one'])
  expect(main.handoffWakes().hour).toBe(1)
})

test('review3 6 failure logging a wake after success never repeats the stream write', async () => {
  const {main,db,journal,offers,notif} = fixture()
  journal.write('msg','one','queued',{kind:'handoff',via:'tg',notif})
  db.exec("CREATE TRIGGER reject BEFORE INSERT ON transitions WHEN NEW.rec='wake' BEGIN SELECT RAISE(ABORT,'reject'); END")
  await expect(main.pump()).rejects.toThrow('reject')
  db.exec('DROP TRIGGER reject')
  await main.pump()
  expect(offers).toEqual(['one'])
  expect(main.handoffWakes().hour).toBe(1)
  expect(journal.handoffWakes(0)).toHaveLength(1)
})

test('review3 6 a prompt receipt inside offer cannot be overwritten by its completion', async () => {
  const {main,env,submit,journal,notif} = fixture()
  journal.write('msg','one','queued',{kind:'handoff',via:'tg',notif})
  env.offer = async()=>{ await submit(); return true }
  await main.pump()
  expect(journal.get('msg','one')).toMatchObject({state:'bound',prompt_id:'p'})
  expect(main.handoffWakes().hour).toBe(1)
  expect(journal.handoffWakes(0)).toHaveLength(1)
})

test('review3 6 a refused reservation sends nothing, a crash after sending retries only the receipt', async () => {
  const {main,db,journal,file,notif,offers,reject,env} = fixture()
  journal.write('msg','one','queued',{kind:'handoff',via:'tg',notif})
  db.exec("CREATE TRIGGER reserve BEFORE INSERT ON pending_offer BEGIN SELECT RAISE(ABORT,'reserve'); END")
  await expect(main.pump()).rejects.toThrow('reserve')
  expect(offers).toEqual([])
  db.exec('DROP TRIGGER reserve')
  reject('offered')
  await expect(main.pump()).rejects.toThrow('reject')
  db.exec('DROP TRIGGER reject')
  await main.stop()
  journal.close()
  const boot = new Journal(file)
  const restarted = createMain({...env,journal:boot})
  try {
    boot.load()
    restarted.initMain()
    await restarted.pump()
    expect(offers).toEqual(['one'])
    expect(boot.get('msg','one')?.state).toBe('offered')
    expect(restarted.handoffWakes().hour).toBe(1)
    expect(boot.handoffWakes(0)).toHaveLength(1)
  } finally { await restarted.stop(); boot.close() }
})

test('review3 5 a pull still returns its committed context once while the receipt waits for the spool', async () => {
  const {main,env,journal,notif,submit} = fixture()
  await submit()
  let blocked=true, reports=0
  env.itemReceiver=()=>({mode:{active:false},claims:{receipt:()=>'a',owns:()=>true,
    handbackInTurn:()=>false, checkMainCall:()=> 'open', contextPrefix:()=>''},
    receive:async()=>({given:new Set(['i'])}),
    bind:()=>{ if (blocked) throw Error('spool'); reports++ }} as any)
  journal.write('msg','one','queued',{kind:'peer',via:'tg',notif,onsen_items:[{kind:'control',onsen_item_id:'i'}]})
  const hook=()=>main.mainEvent({event:'PostToolUse',pid:123,session_id:sid,prompt_id:'p',tool_name:'Read'})
  expect((await hook()).additionalContext).toContain('one')
  blocked=false
  expect((await hook()).additionalContext).toBeUndefined()
  expect(reports).toBe(1)
})

test('review3 5 an unnamed prompt retry can still bind the original group after an aborted transaction', async () => {
  const {main,gen,journal,db,notif,reject} = fixture()
  journal.write('msg','one','offered',{gen:gen.id,notif,kind:'peer',via:'tg'})
  const hook = ()=>main.mainEvent({event:'UserPromptSubmit',pid:123,session_id:sid,prompt_id:'p',dids:[]})
  reject('bound')
  await expect(hook()).rejects.toThrow('reject')
  expect(gen.state).toBe('idle')
  db.exec('DROP TRIGGER reject')
  await hook()
  expect(main.turnWork(gen,'p').items.map(r=>r.id)).toEqual(['one'])
})
