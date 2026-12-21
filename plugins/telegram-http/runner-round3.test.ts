import { afterEach, test, expect } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { configFromEnv, CodexRunner, readEvents, setupCodexHome } from './codex-runner/codex-runner.ts'
import { loginIdentity, newEpisode, publishWall, usageWall, failureText } from './codex-runner/runner-wall.ts'
import { groupProbe, probeResult } from './codex-runner/group-probe.ts'
import { readAgyEvents } from './codex-runner/agy.ts'
import { checkObservation } from './test-fixtures/status-v1-check.ts'
import { readWallState } from './usage-wall.ts'
import { runners, lines, str, nd, iso, far, until, cli, fixture, mockLogin } from './runner-review-fixture.ts'

import { modelIdentity } from './codex-runner/runner-wall.ts'
import { rmdirSync } from 'node:fs'
function useCLI(f:any, script:string) {
  writeFileSync(f.cfg.codexBin, script, {mode:0o700})
}
function underway(f:any,r:any,lines:string,extra={}) {
  const j=f.queue(r),dir=join(f.home,'work-'+j.id)
  mkdirSync(join(dir,'.codex-runner'),{recursive:true})
  r.state.sessions[j.key]={dir,runs:1,session_id:'thread'}
  Object.assign(j,{state:'running',dir,n:1,run_auth:loginIdentity(f.cfg),run_model:modelIdentity(f.cfg),
    generation:r.state.generation??0,run_episode:r.state.episode?.id,run_walls:r.state.episode?.walls,
    attempt:crypto.randomUUID(),started_at:iso(),before:{},...extra})
  writeFileSync(join(dir,'.codex-runner','run-1.jsonl'),lines)
  return j
}
const codexStart={type:'thread.started',thread_id:'thread'}
const started={type:'turn.started'}
const limited={type:'turn.failed',error:{code:429}}
const used={type:'item.completed',item:{type:'command_execution',status:'completed',exit_code:0}}
const agyStart={event:'init',conversation_id:'thread'}
const agyDone={event:'result',result:{status:'SUCCESS',response:'done',conversation_id:'thread'}}

for(const engine of ['codex','agy']) test('N01 '+engine+' continuation owns the session and outputs',async()=>{
  const f=fixture(engine),r=f.open()
  const t='review#t-dead'
  useCLI(f, cli.replace("if 'slow' in text", "if text=='second': Path('second-only.txt').write_text('fixture')\nif 'slow' in text"))
  const a=f.queue(r,'act refuse','t:'+t)
  r.pump()
  await until(()=>r.walled() && a.state==='queued')
  r.items.taken({id:'22',kind:'call',version:1,claim:{id:'c22',taken_at:iso()}},{})
  await r.deliver({seq:22,sender:'other',kind:'peer_call',call_id:'2',payload:{text:'second',thread:t}},'22')
  await until(()=>r.state.jobs.every((x:any)=>x.state==='done'))
  expect(f.runs().map(x=>x[1])).toEqual(['act refuse',expect.stringContaining('不要重做'),'second'])
  expect(lines(join(f.home,'resumed'))).toEqual(['thread','thread'])
  expect(r.state.jobs[1].files).toContain('second-only.txt')
  expect(a.files).not.toContain('second-only.txt')
  expect(f.calls.filter(([m,p,b])=>m==='PUT' && p.startsWith('/v1/calls/') &&
    b?.result?.attachment_file_ids?.includes('fixture')).map(x=>x[1])).toEqual(['/v1/calls/2/state']
  )
  expect(lines(join(f.home,'probes'))).toHaveLength(1)
})

test.if(!!process.env.REVIEW_PRIOR)('N02 hold a split v1 batch together',async()=>{
  const f=fixture()
  const {CodexRunner:Legacy}=await import(process.env.REVIEW_PRIOR!)
  f.cfg.mergeCalls=true
  const old:any=new Legacy(f.cfg)
  runners.push(old)
  old.onsen.req=async()=>f.ack
  old.obs.update=()=>{}
  old.tmuxCleanup=()=>{}
  old.reapStrays=()=>{}
  const a=f.queue(old,'do first'), b=f.queue(old,'act child')
  const dir=join(f.home,'old')
  mkdirSync(join(dir,'.codex-runner'),{recursive:true})
  Object.assign(a,{dir,n:1,started_at:iso(),state:'starting'})
  await old.mergeTurn(a)
  expect(a.merged).toEqual([b.id])
  a.state='running'
  old.state.sessions[a.key]={dir,runs:1,session_id:'thread'}
  useCLI(f,cli.replace("if text.startswith('act'):", "if 'act child' in text:")
    .replace("log('effects',text)","log('effects','act child')")
    .replace("if 'refuse' in text", "if 'act child' in text")
    .replace("'code':'usage_limit_reached'","'message':'usage limit'"))
  const prior=Bun.spawnSync([f.cfg.codexBin,...old.argv(a)],{cwd:dir,env:{PATH:process.env.PATH,CODEX_HOME:f.cfg.codexHome}})
  expect(prior.exitCode).toBe(1)
  writeFileSync(join(dir,'.codex-runner','run-1.jsonl'),prior.stdout)
  old.exited(a,1,null)
  expect([a.state,b.state,b.merged_into,b.n]).toEqual(['queued','queued',undefined,undefined])
  await old.stop({offline:false})
  expect(f.effects()).toEqual(['act child'])
  const r=f.open()
  r.recover()
  r.pump()
  await Bun.sleep(300)
  expect(r.state.jobs.map((j:any)=>j.state)).toEqual(['held','held'])
  expect(f.effects()).toEqual(['act child'])
})

test('N03 stale pull grant cannot launch',async()=>{
  const f=fixture(),r=f.open()
  r.puller.start=()=>{}
  r.startForms=()=>{}
  r.take.unconfirmed({status:409,json:{error:{code:'not_take_member'}}})
  const req=r.onsen.req
  let listings=0
  r.onsen.req=async(m:string,p:string,b:any)=>{
    if (p.includes('/items?')) { listings++; return {status:409,json:{error:{code:'not_current_connector'}}} }
    // The take server accepts legacy state PUTs as facts (onsen_calls.py:1277).
    if(p.startsWith('/v1/calls/')) return {status:200,json:{data:{state:'running',recipient:'review',result:null}}}
    return req(m,p,b)
  }
  const j=f.queue(r,'act former pull')
  delete r.state.items[j.item_id];delete j.item_id
  f.wall(r);f.switchLogin()
  r.pump()
  await Bun.sleep(250)
  expect(r.take.canReceive).toBe(false)
  expect(listings).toBeGreaterThan(0)
  expect(f.effects()).toEqual([])
  expect(j.state).not.toBe('done')
})

test('N04 disk failure does not ACK or dedupe',async()=>{
  const f=fixture(),r=f.open()
  r.save()
  const it={seq:1,dedupe:'review-once',sender:'someone',kind:'peer_call',call_id:'8',payload:{text:'act once'}}
  mkdirSync(f.journal+'.tmp')
  await expect(r.deliver(it)).rejects.toThrow()
  await Bun.sleep(30)
  expect(r.storageFailed).toBe(true)
  rmdirSync(f.journal+'.tmp')
  const n=f.open()
  expect(n.state.jobs.length).toBe(0)
  expect(await n.deliver(it)).toBe('delivered')
  expect(n.state.jobs.length).toBe(1)
  expect(await n.deliver(it)).toBe('duplicate')
  expect(f.effects()).toEqual([])
})

test('N05 result PUT retry does not stop rotation',async()=>{
  const f=fixture(),r=f.open(),req=r.onsen.req
  f.cfg.retryMs=30
  f.cfg.swapTool=f.swap
  let down=true
  r.onsen.req=async(m:string,p:string,b:any)=>{
    if (down && m==='PUT' && p==='/v1/calls/1/state') return {status:503,json:{}}
    return req(m,p,b)
  }
  const a=f.queue(r,'slow success','a'),b=f.queue(r,'refuse','b')
  r.pump()
  await until(()=>a.state==='finishing' && r.stats.reports_retried>=4)
  expect(r.procs.size).toBe(0)
  expect([b.state,r.state.episode.pending,f.notice.length,existsSync(join(f.home,'attempted'))]).toEqual(['queued',false,1,true])
  for(let i=0;i<10;i++) r.pump()
  expect(r.state.episode.pending).toBe(false)
  down=false
  await until(()=>existsSync(join(f.home,'attempted')) && f.notice.length>0)
})

test('N06 mtime alone never retries',async()=>{
  const f=fixture(),r=f.open(),j=f.queue(r,'refuse repeat')
  useCLI(f,cli.replace("if 'refuse' in text", "if len((root/'runs').read_text().splitlines())<4: (Path(os.environ['CODEX_HOME'])/'auth.json').touch()\nif 'refuse' in text"))
  r.pump()
  await until(()=>r.walled() && j.state==='queued')
  expect(f.runs().map(x=>x[1])).toEqual(['refuse repeat'])
  expect(r.state.episode.walls).toBe(1)
})

test('N07 missing thread ID must not borrow a previous one',async()=>{
  const f=fixture(), r=f.open()
  const j=underway(f,r,nd(started,used,limited),{resumed:'previous'})
  r.state.sessions[j.key].session_id='previous'
  r.exited(j,1,null)
  f.switchLogin();r.pump()
  await Bun.sleep(200)
  expect(j.state).toBe('held')
  expect(lines(join(f.home,'resumed'))).toEqual([])
})

for(const engine of ['codex','agy']) test('N08 '+engine+' wrong history cannot run tools',async()=>{
  const f=fixture(engine),r=f.open(),j=f.queue(r,'act refuse')
  r.pump(); await until(()=>r.walled() && j.state==='queued')
  useCLI(f,cli.replaceAll("_id='thread'","_id='other'")
    .replace("if text.startswith('act'):", "if again: log('effects','wrong-session')\nif text.startswith('act'):"))
  f.switchLogin();r.pump()
  await until(()=>j.state==='held')
  expect(f.effects()).toEqual(['act refuse'])
  expect(f.notice.some(n=>n.body.includes('核對'))).toBe(true)
})

test('N09 mixed conversation stays held', async()=>{
  const f=fixture('agy'),r=f.open()
  f.wall(r)
  const step=(i:number,state:string,text:string,kind:string)=>({event:'step_update',step_update:{step_index:i,state,conversation_id:'different',step_type:kind,text_delta:text}})
  const j=underway(f,r,nd(agyStart,step(0,'DONE','','tool'),step(1,'ACTIVE','partial','agent_response'),agyDone),{continuation:'thread',wall_probe:'probe_retry'})
  r.exited(j,0,null)
  await Bun.sleep(50)
  expect(j.state).toBe('held')
  expect(j.result_text).toBeUndefined()
  expect(r.walled()).toBe(true)
})

test('N10 local diagnostics cannot rotate',async()=>{
  for(const msg of ['write failed: user quota exceeded','unable to retrieve rate limit information: HTTP 503','error updating rate limit cache: permission denied']){
    expect(usageWall(msg,1)).toBeNull()
  }
  const f=fixture(),r=f.open()
  f.cfg.swapTool=f.swap
  const j=underway(f,r,nd(codexStart,started,{type:'turn.failed',error:{message:'write failed: user quota exceeded'}}))
  r.exited(j,1,null)
  await Bun.sleep(150)
  expect(existsSync(join(f.home,'attempted'))).toBe(false)
  expect(r.walled()).toBe(false)
})

test('N11 model change cancels pending refusal',async()=>{
  const f=fixture(),r=f.open()
  f.cfg.swapTool=f.swap
  writeFileSync(f.swap,'import sys\nfrom pathlib import Path\nPath("invoked").write_text(sys.argv[3])\nprint(\'{"status":"full"}\')\n')
  const busy=f.queue(r,'still reporting','other')
  busy.state='running'
  const j=underway(f,r,nd(codexStart,started,limited))
  r.exited(j,1,null)
  expect(r.state.episode.pending).toBe(true)
  const prev=modelIdentity(f.cfg)
  writeFileSync(join(f.cfg.codexHome,'config.toml'),'model="another-model"')
  expect(modelIdentity(f.cfg)).not.toBe(prev)
  busy.state='done';r.pump()
  await Bun.sleep(250)
  expect(lines(join(f.home,'invoked'))).not.toContain(modelIdentity(f.cfg))
  expect(lines(join(f.home,'probes')).length).toBeGreaterThan(0)
})

test('N12 connector reconciles a previous uncertain forward',async()=>{
  const events=new Map()
  const f=fixture('codex',events),old=f.open(),a=f.queue(old,'act forwarded')
  f.cfg.wallForward='peer'
  f.wall(old)
  const req=old.onsen.req, accepted:string[]=[]
  old.onsen.req=async(m:string,p:string,b:any)=>{
    if (p==='/send') {accepted.push(b.dedupe);return null}
    return req(m,p,b)
  }
  await old.resolveWall()
  expect(a.state).toBe('forwarding')
  expect(accepted).toEqual(['wall-forward:21'])
  await old.stop({offline:false})
  const g=fixture('codex',events),other=g.open()
  expect(other.take.connector).not.toBe(old.take.connector)
  // The lease was cut, a second connector has taken the same item.
  const row={id:'21',version:4,kind:'call',number:1,from:'fixture',member:'review',call_id:'1',
     payload:{text:a.text},state:'claimed',claim:{id:'reassigned',connector:other.take.connector,expires_at:far,taken_at:iso()}}
  other.items.taken(row,{})
  await other.takeWork(row)
  await Bun.sleep(300)
  expect(g.effects()).toEqual([])
  expect(g.calls.find(x=>x[1]==='/send')?.[2]).toMatchObject({to:'peer',dedupe:accepted[0]})
})

test('N13 scratch uses project model',async()=>{
  const f=fixture(),r=f.open()
  mkdirSync(join(f.cfg.root,'.codex'),{recursive:true})
  writeFileSync(join(f.cfg.root,'.codex','config.toml'),'model="blocked"')
  useCLI(f,cli.replace("if 'refuse' in text", "if any((p/'.codex'/'config.toml').exists() for p in Path.cwd().parents) or 'refuse' in text"))
  f.cfg.wallForward='peer'
  const j=f.queue(r,'work')
  r.pump();await until(()=>j.state==='skipped')
  expect(r.walled()).toBe(true)
  await r.checkGroup()
  expect([r.walled(),r.state.episode.cleared_by]).toEqual([true,undefined])
  const key=modelIdentity(f.cfg)
  writeFileSync(join(f.cfg.root,'.codex','config.toml'),'model="different"')
  expect(modelIdentity(f.cfg)).not.toBe(key)
})

test('N14 only one old clear survives',async()=>{
  const f=fixture(),r=f.open()
  f.wall(r)
  const ep=r.state.episode
  delete ep.notified_clear
  Object.assign(ep,{cleared_by:'probe_retry',cleared_at:iso(),reopened:1})
  r.state.walled_until=null
  r.state.wall_notices=[-2000,-1000].map(dt=>({to:'owner',body:'clear',sender:'system:alert',sent_at:iso(),
    idem_key:'codex:wall:review:'+ep.id+':'+iso(Date.now()+dt)+':clear'}))
  writeFileSync(f.journal,str(r.state))
  const n=f.open()
  await n.flushWallNotices()
  expect(f.notice.length).toBe(0)
  f.queue(n);n.pump()
  await until(()=>n.stats.completed===1)
  expect(new Set(f.notice.map(x=>x.idem_key)).size).toBe(1)
})

test('N15 missed publication can catch up',async()=>{
  const f=fixture(),r=f.open(),now=Date.now()
  f.wall(r);publishWall(f.cfg,r.state,now)
  const path=join(f.cfg.wallDir,'runners','runner-review.json')
  const first=r.state.episode.id
  const next=(prev:string)=>({...newEpisode('review',iso()),previous:prev,walls:1})
  const {exclusive}=await import('./codex-runner/locks.ts')
  const {closeSync}=await import('node:fs')
  const fd=exclusive(path+'.lock')!
  try {
    r.state.episode=next(first);publishWall(f.cfg,r.state,now+1)
    r.state.episode=next(r.state.episode.id)
  } finally { closeSync(fd) }
  for(const dt of [2,60000,120000,180000,240000]) publishWall(f.cfg,r.state,now+dt)
  expect(JSON.parse(readFileSync(path,'utf8')).episode).toBe(r.state.episode.id)
  expect(readWallState({agent:'review'},{dir:f.cfg.wallDir,now:now+240000})?.walled).toBe(true)
  expect(r.walled()).toBe(true)
})

test('N16 cancel after effects needs review',async()=>{
  const f=fixture(),r=f.open(),j=f.queue(r,'act refuse')
  r.pump()
  await until(()=>r.walled() && j.state==='queued')
  const dir=join(f.cfg.stateDir,'control')
  mkdirSync(dir,{recursive:true})
  writeFileSync(join(dir,'cancel-1.json'),str({from:j.caller,at:iso()}))
  r.controlTick()
  await Bun.sleep(100)
  expect(f.effects()).toHaveLength(1)
  expect(j.state).toBe('held')
  expect(r.items.ended(j.item_id)).toBe(false)
  expect(f.notice.some(x=>x.body.includes('核對'))).toBe(true)
})

test('N17 ACTIVE answer is incomplete',async()=>{
  const f=fixture('agy'),r=f.open()
  f.wall(r)
  const partial={event:'step_update',step_update:{step_type:'agent_response',state:'ACTIVE',conversation_id:'thread',step_index:1,text_delta:'par'}}
  const j=underway(f,r,nd(agyStart,partial,{event:'result',result:{status:'SUCCESS',response:'partial answer'}}),{wall_probe:'probe_retry'})
  r.exited(j,0,null)
  await Bun.sleep(50)
  expect(j.state).toBe('held')
  expect(j.result_text).toBeUndefined()
  expect(r.walled()).toBe(true)
})

test('N18 lost restart claim frees unrelated work',async()=>{
  const f=fixture(),r=f.open()
  f.wall(r)
  const j=f.queue(r,'old')
  r.state.episode.restart_job=j.id
  r.items.lose(j.item_id)
  const next=f.queue(r,'new','other');next.wall_probe='probe_retry'
  let clock=Date.now()
  f.cfg.now=()=>clock
  for(let i=0;i<6;i++){ clock+=61000;r.pump();await Bun.sleep(5) }
  await Bun.sleep(250)
  expect(r.state.episode.restart_job).toBeUndefined()
  expect(j.state).toBe('held')
  expect(f.runs()).toEqual([[false,'new']])
  expect(next.state).toBe('done')
})

test('N19 held visible without exhausting slots',async()=>{
  const f=fixture(),r=f.open()
  f.cfg.max=1
  const j=f.queue(r,'truncate')
  r.pump()
  await until(()=>j.state==='held')
  const o=r.observation()
  expect([o.queue.pending,r.openSlots(),o.held_item_ids]).toEqual([1,1,[j.item_id]])
  const status = (o:any) => checkObservation(Object.fromEntries(Object.entries(o)
    .filter(([k])=>k!=='connector' && k!=='held_item_ids')))
  expect(status(o)).toEqual([])
  expect(o.sessions[0].blockers[0].reason).toBe('input_required')
  const other=f.queue(r,'slow','unrelated')
  r.pump()
  await until(()=>other.state==='running')
  expect(status(r.observation())).toEqual([])
  await until(()=>other.state==='done')
  expect(r.observation().sessions[0].blockers[0].reason).toBe('input_required')
  let taken=0
  r.takeRows=async()=>{taken++;return new Set()}
  await r.routeItem({id:'33',number:33,kind:'call',version:1,from:'other',payload:{text:'new'},call_id:'44'})
  expect(taken).toBe(1)
})

test('N20 pull rollback cannot replay an uncertain alert',async()=>{
  const f=fixture(),r=f.open(),req=r.onsen.req
  f.cfg.wallForward='peer'
  f.wall(r)
  const row={id:'49',number:49,kind:'alert',from:'monitor',call_id:'70',version:1,
    payload:{text:'【警報 critical】fixture'},created_at:iso()}
  r.takeRows=async()=>{
    r.items.taken({...row,claim:{id:'c49',taken_at:iso()}},{})
    return new Set([row.id])
  }
  const accepted:string[]=[]
  r.onsen.req=async(m:string,p:string,b:any)=>{
    if (p==='/send') {accepted.push(b.dedupe);return null}
    return req(m,p,b)
  }
  await r.routeItem(row)
  expect(accepted).toEqual(['wall-forward:49'])
  expect(r.state.jobs).toHaveLength(0)
  expect(r.state.forwards['49'].call_id).toBe('70')
  r.puller.start=()=>{}
  r.startForms=()=>{}
  r.take.unconfirmed({status:409,json:{error:{code:'not_take_member'}}})
  f.switchLogin()
  await r.deliver({seq:49,sender:row.from,kind:row.kind,call_id:row.call_id,payload:row.payload,dedupe:'alert:49'})
  await Bun.sleep(200)
  expect(f.runs()).toEqual([])
  expect(r.state.forwards['49'].receipt).toBeUndefined()
})

test('N21 daemon reads runner directory',()=>{
  const f=fixture(),r=f.open()
  f.wall(r);publishWall(f.cfg,r.state,Date.now())
  const dir=f.cfg.wallDir,agent=f.cfg.agent
  expect(readWallState({agent},{dir})?.walled).toBe(true)
  expect(readWallState({agent,transcriptDirs:[join(f.home,'projects','example')]},{dir})?.runner).toBe(true)
})

test('N22 concurrent success cannot discard a later refusal',async()=>{
  const f=fixture(),r=f.open()
  const j=f.queue(r,'slow refuse repeat','two'),other=f.queue(r,'works','one')
  r.pump()
  await until(()=>other.state==='done')
  expect(j.state).toBe('running')
  await until(()=>r.walled() && j.state==='queued')
  expect(f.runs().filter(x=>x[1]==='slow refuse repeat')).toHaveLength(1)
  expect(r.state.episode.walls).toBe(1)
})

for(const engine of ['codex','agy']) test('N23 '+engine+' bound continuation survives restart',async()=>{
  const f=fixture(engine),r=f.open(),j=f.queue(r,'act refuse')
  useCLI(f,cli.replace("if 'slow' in text",[
    "if again:",
    "    assert a[a.index('--conversation' if agy else 'resume')+1]=='thread'",
    "    assert (Path.cwd()/'.history-thread').read_text()=='acted'",
    "    assert '不要重做' in text and 'act refuse' not in text",
    "else: (Path.cwd()/'.history-thread').write_text('acted')",
    "if 'slow' in text"].join('\n')))
  r.pump();await until(()=>r.walled() && j.state==='queued')
  await r.stop({offline:false});f.switchLogin()
  const n=f.open()
  n.recover();n.pump()
  await until(()=>n.stats.completed===1)
  expect(f.effects()).toEqual(['act refuse'])
  expect(n.state.jobs[0].n).toBe(2)
})

test('N24 truncated continuation needs review',async()=>{
  const f=fixture(),r=f.open()
  const j=underway(f,r,nd(codexStart,started,used),{continuation:'thread'})
  r.exited(j,1,null)
  await Bun.sleep(60)
  expect(j.state).toBe('held')
  expect(r.items.ended(j.item_id)).toBe(false)
  expect(f.notice.length).toBe(1)
})

test('N25 later tool invalidates completion',async()=>{
  const f=fixture(),r=f.open()
  f.wall(r)
  const evs=nd(codexStart,started,{type:'item.completed',item:{type:'agent_message',text:'OK'}},
    {type:'turn.completed'},started,{type:'item.started',item:{type:'command_execution'}})
  const j=underway(f,r,evs,{wall_probe:'probe_retry',pid:null})
  writeFileSync(join(j.dir,'last-1.txt'),'OK')
  r.save();await r.stop({offline:false})
  const n=f.open();n.recover()
  await Bun.sleep(60)
  expect(n.walled()).toBe(true)
  expect(n.state.jobs[0].state).toBe('held')
  expect(probeResult('codex',evs,true)).toBe('unknown')
})

test.if(!!process.env.REVIEW_PRIOR)('N26 downgrade guard blocks dangerous v1 input',async()=>{
  const f=fixture(),r=f.open()
  const one=f.queue(r),two=f.queue(r,'forward','two'),three=f.queue(r,'act original','three')
  one.state='held';two.state='forwarding'
  three.n=1;three.dir=f.home;three.continuation='thread';three.resumed='thread'
  r.save();await r.stop({offline:false})
  const {CodexRunner:Legacy}=await import(process.env.REVIEW_PRIOR!)
  const old:any=new Legacy(f.cfg)
  runners.push(old)
  old.obs.update=()=>{}
  old.onsen.req=async()=>f.ack
  old.recover()
  expect(old.items.ended(one.item_id)).toBe(true)
  expect(old.items.ended(two.item_id)).toBe(true)
  expect(old.argv(old.state.jobs[2]).at(-1)).toBe('act original')
  const guard=Bun.spawnSync([process.execPath,'codex-runner/codex-runner.ts','--check-downgrade'],{
    timeout:1500,env:{HOME:f.home,CODEX_RUNNER_ROOT:f.cfg.root,PATH:process.env.PATH, CODEX_RUNNER_AGENT:'review'}})
  expect(guard.exitCode).toBe(2)
  expect(guard.stderr.toString()).toContain('held')
})

for (const engine of ['codex','agy']) test('N08 '+engine+' lost native history is held without launching a resume',async()=>{
  const f=fixture(engine),r=f.open(),j=f.queue(r,'act refuse')
  r.pump()
  await until(()=>r.walled() && j.state==='queued')
  const {unlinkSync}=await import('node:fs')
  unlinkSync(engine==='agy' ? join(f.home,'.gemini/antigravity/conversations/thread.pb')
    : join(f.cfg.codexHome,'sessions/rollout-thread.jsonl'))
  f.switchLogin()
  r.pump()
  await until(()=>j.state==='held' || j.state==='done')
  expect(j.state).toBe('held')
  expect(f.runs()).toHaveLength(1)
})

test('failed scratch never touches queued prompts, attachments or the session', async()=>{
  const f=fixture(),r=f.open(),j=f.queue(r,'act refuse')
  r.pump()
  await until(()=>r.walled() && j.state==='queued')
  const count=r.state.sessions[j.key].runs
  writeFileSync(join(f.cfg.codexHome,'config.toml'),'model="blocked"')
  r.pump()
  await until(()=>lines(join(f.home,'probes')).length>0 && !r.checking)
  expect(f.effects()).toEqual(['act refuse'])
  expect(r.state.sessions[j.key].runs).toBe(count)
  expect(j.state).toBe('queued')
  expect(r.walled()).toBe(true)
})

function accounts(f:any) {
  const tool = join(process.env.CODEX_ACCOUNTS_TEST_REPO ?? join(import.meta.dir,'../../../codex-accounts'),'tools/codex-swap.py')
  f.cfg.profileTool = tool
  const store = join(f.home,'.codex-accounts')
  for (const name of ['first','second']) {
    const slot = join(store,name+'@example.test')
    mkdirSync(slot,{recursive:true,mode:0o700})
    writeFileSync(join(slot,'auth.lock'),'',{mode:0o600})
    writeFileSync(join(slot,'auth.json'),mockLogin(name+'@example.test')+' ',{mode:0o600})
  }
  return store
}

test('machine assignment waits for the busy runner then probes its new private account before dispatch',async()=>{
  const f=fixture(), store=accounts(f), r=f.open()
  const original=loginIdentity(f.cfg)
  const a=f.queue(r,'slow')
  r.pump()
  await until(()=>f.runs().length===1)
  writeFileSync(join(f.home,'.codex','auth.json'),mockLogin('second@example.test'))
  writeFileSync(join(store,'.machine.json'),str({id:'request1',email:'second@example.test'}),{mode:0o600})
  const b=f.queue(r,'next')
  r.pump()
  expect(loginIdentity(f.cfg)).toBe(original)
  await until(()=>a.state==='done' && b.state==='done')
  expect(loginIdentity(f.cfg)).not.toBe(original)
  expect(lines(join(f.home,'probes'))).toHaveLength(1)
  expect(JSON.parse(lines(join(store,'.runners/review.json'))[0]!)).toEqual({email:'second@example.test',seen:'request1'})
})

for (const broken of [false,true]) test('D6 invalid grant restores the same account once, probe still invalid = '+broken,async()=>{
  const f=fixture(), store=accounts(f)
  useCLI(f,cli.replace("if '--ephemeral' in a:",`if '--ephemeral' in a and ${broken?'True':'False'}:
    log('probes','invalid')
    emit(type='turn.failed',error={'status':401})
    sys.exit(1)
if '--ephemeral' in a:`).replace("if 'truncate' in text:",`if not again:
    emit(type='turn.failed', error={'code':'invalid_grant'})
    sys.exit(1)
if 'truncate' in text:`))
  const r=f.open(), j=f.queue(r,'act once')
  r.pump()
  await until(()=>lines(join(f.home,'probes')).length)
  await until(()=>f.notice.some(m=>m.body.includes('登入失效')))
  expect(readFileSync(f.login,'utf8')).toBe(readFileSync(join(store,'first@example.test/auth.json'),'utf8'))
  if (broken) {
    const stamp = Bun.file(f.login).lastModified
    await r.stop({offline:false})
    const next=f.open()
    next.recover()
    next.pump()
    await Bun.sleep(160)
    expect(Bun.file(f.login).lastModified).toBe(stamp)
    expect(f.runs()).toHaveLength(1)
    expect(f.notice.filter(m=>m.body.includes('登入失效'))).toHaveLength(1)
  } else {
    await until(()=>j.state==='done')
    expect(f.runs().map(x=>x[0])).toEqual([false,true])
  }
  expect(f.effects()).toEqual(['act once'])
})

test('D6 a misleading OK followed by another 401 cannot loop the restore or replay the job',async()=>{
  const f=fixture()
  accounts(f)
  useCLI(f,cli.replace("if text.startswith('act'):",`if True:
    emit(type='turn.failed',error={'status':401})
    sys.exit(1)
if text.startswith('act'):`))
  const r=f.open(),j=f.queue(r,'check login')
  r.pump()
  await until(()=>f.runs().length>=2)
  await Bun.sleep(450)
  expect(j.state).toBe('held')
  expect(f.runs()).toHaveLength(2)
  expect(f.notice.filter(m=>m.body.includes('登入失效'))).toHaveLength(1)
})
