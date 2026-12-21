// Independent R1–R20, using only local fixtures and in-memory requests.
import { afterEach, test, expect } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { configFromEnv, CodexRunner, readEvents, setupCodexHome } from './codex-runner/codex-runner.ts'
import { loginIdentity, newEpisode, publishWall, usageWall, failureText } from './codex-runner/runner-wall.ts'
import { groupProbe, probeResult } from './codex-runner/group-probe.ts'
import { readAgyEvents } from './codex-runner/agy.ts'
import { readWallState } from './usage-wall.ts'

const runners: any[] = []
const lines = (file: string) => existsSync(file) ? readFileSync(file,'utf8').trim().split('\n') : []
const str = (x: unknown) => JSON.stringify(x)
const nd = (...events: any[]) => events.map(str).join('\n')+'\n'
const iso = (n = Date.now()) => new Date(n).toISOString()
const far = '2099-01-01T00:00:00.000Z'
async function until(check: () => any) {
  for (let i = 0; i < 300; i++) { if (check()) return; await Bun.sleep(10) }
  throw Error('condition did not become true')
}
afterEach(async () => { for (const r of runners.splice(0)) await r.stop({offline:false}) })

// A fake command logs an irreversible action by appending to a local, disposable file.
// No model, tmux, credential, or network service is involved.
const cli = String.raw`#!/usr/bin/python3
import json, os, sys, time
from pathlib import Path
a = sys.argv[1:]
root = Path(__file__).parent
agy = '--output-format' in a
def emit(**kw): print(json.dumps(kw), flush=True)
def log(name, what):
    with (root / name).open('a') as f: print(what,file=f)
if '--ephemeral' in a:
    model = (Path(os.environ['CODEX_HOME'])/'config.toml').read_text()
    log('probes',model)
    if 'blocked' in model:
        emit(type='turn.failed',error={'code':429})
        sys.exit(1)
    emit(type='item.completed',item={'type':'agent_message','text':'OK'})
    emit(type='turn.completed')
    sys.exit()
text = a[-1].removeprefix('-p=')
again = 'resume' in a or '--conversation' in a
log('runs', json.dumps([again, text]))
if again: log('resumed', a[a.index('--conversation' if agy else 'resume')+1])
if agy: emit(event='init',conversation_id='thread')
else:
    emit(type='thread.started',thread_id='thread')
    emit(type='turn.started')
if text.startswith('act'):
    log('effects',text)
    if agy: emit(event='step_update',step_update={'step_index':1,'state':'DONE','step_type':'tool','tool_name':'run_command'})
    else: emit(type='item.completed',item={'type':'command_execution','exit_code':0,'status':'completed','command':'append-marker'})
if 'slow' in text and 'early' not in text: time.sleep(.35)
if 'truncate' in text:
    emit(type='error',message='network disconnected')
    sys.exit()
if 'conflict' in text:
    emit(type='turn.completed')
    emit(type='error',code=429,message='rejected')
    sys.exit()
if 'unhandled' in text:
    emit(type='turn.failed',error={'code':'server_error','status':429,'message':'rejected'})
    print('INTERNAL_FIXTURE_DIAGNOSTIC', file=sys.stderr)
    sys.exit(1)
if 'disk' in text:
    emit(type='turn.failed',error={'message':'failed to save session: disk quota exceeded'})
    sys.exit(1)
if 'refuse' in text and (not again or 'repeat' in text):
    if agy: emit(event='result',result={'status':'ERROR','error':{'code':429}})
    else: emit(type='turn.failed',error={'code':'usage_limit_reached'})
    if 'early' in text:
        log('refusals', text)
        time.sleep(.6)
    sys.exit(1)
if agy: emit(event='result',result={'status':'SUCCESS','response':'done'})
else:
    Path(a[a.index('-o')+1]).write_text('done')
    emit(type='item.completed', item={'type':'agent_message','text':'done'})
    emit(type='turn.completed')
`
function fixture(engine='codex') {
  const home = mkdtempSync(join(tmpdir(),'case-'))
  const bin = join(home,'fake-' + engine)
  writeFileSync(bin,cli,{mode:0o700})
  let login = join(home,'.codex','auth.json')
  mkdirSync(join(home,'.codex'))
  writeFileSync(login,'placeholder')
  const cfg: any = configFromEnv({HOME:home,CODEX_RUNNER_ENGINE:engine, CODEX_RUNNER_AGY_LOGIN_FILE:login,
    CODEX_BIN: bin, AGY_BIN: bin, CODEX_RUNNER_TMUX_ROOT:join(home,'tmp'), CODEX_RUNNER_SWAP_TOOL:'',
    CODEX_RUNNER_AGENT:'review', ONSEN_OWNER:'review-owner', ONSEN_BASE:'http://fixture.invalid'})
  if (cfg.codexHome) {
    mkdirSync(cfg.childHome,{recursive:true})
    login = join(cfg.codexHome,'auth.json')
    writeFileSync(login,'private')
    writeFileSync(join(cfg.codexHome,'config.toml'),'model = "free"')
  }
  cfg.take = true
  cfg.log = () => {}
  cfg.tmuxBin = null
  cfg.adoptPollMs = 25
  cfg.retryMs = 30_000
  const swap = join(home,'mock.py')
  writeFileSync(swap, 'from pathlib import Path\nPath("attempted").touch()\nprint(\'{"status":"full"}\')\n')
  const notice: any[] = [], calls: any[] = []
  const ack = {status:200,json:{data:{},results:[{seq:5}]}}
  const open = () => {
    const r: any = new CodexRunner(cfg)
    runners.push(r)
    r.take.checking = false
    r.peek.reset = () => {}

    r.onsen.req = async (method:string, path:string, body:any) => {
      calls.push([method,path,body])
      if (path === '/messages') notice.push(body)
      if (path.includes('/items?')) return {status:200,json:{items:[],changed_after:iso(),as_of:iso()}}
      if (method === 'GET' && path.startsWith('/v1/items/')) {
        const id=path.split('/').at(-1)!
        return {status:200,json:{as_of:iso(),data:{id,state:'claimed',member:'review',claim:{
          id:r.items.rec(id)?.claim,connector:r.take.connector,expires_at:far}}}}
      }
      if (method === 'GET' && path.startsWith('/v1/calls/')) return {status:200,json:{data:{state:'running'}}}
      return ack
    }
    r.onsen.upload = async () => ({status:200,json:{data:{id:'fixture'}}})
    r.obs.update = () => {}
    r.tmuxCleanup = () => {}
    r.reapStrays = () => {}
    return r
  }
  const queue = (r:any, text='do once', key='s') => {
    const j:any = {id:'j'+ ++r.state.seq, state:'queued',key,source:'call',kind:'peer_call',text,
      attachments:[],received_at:iso(),caller:'fixture',call_id:String(r.state.seq),item_id:String(20+r.state.seq)}
    const recs = r.state.items ??= {}
    recs[j.item_id] = {claim:'c'+j.item_id,kind:'call',version:1,job:j.id,at:iso(),taken_at:iso()}
    r.state.jobs.push(j)
    return j
  }
  function wall(r:any) {
    Object.assign(r.state,{episode:{...newEpisode(cfg.agent,iso()),walls:1,told:true},walled_since:iso(),
      walled_until:far,wall_last_at:iso(),wall_auth:loginIdentity(cfg)})
  }
  return {cfg,open,queue,home,login,swap,notice,wall,calls,ack,
    switchLogin: () => utimesSync(login,1000,1000),
    journal:join(cfg.stateDir,'state.json'), runs:()=>lines(join(home,'runs')).map(x=>JSON.parse(x)),
    effects:()=>lines(join(home,'effects'))}
}

for (const engine of ['codex','agy']) test('R1 '+engine+' resumes after a successful tool without repeating the instruction',async()=>{
  const f=fixture(engine), r=f.open(), j=f.queue(r,'act refuse')
  r.pump()
  await until(()=>r.walled() && j.state==='queued')
  expect(f.effects()).toHaveLength(1)
  f.switchLogin()
  r.pump()
  await until(()=>j.state==='done')
  expect(f.runs()).toEqual([[false,'act refuse'],[true,expect.stringContaining('不要重做')]])
  expect(f.runs()[1][1]).not.toContain('act refuse')
  expect(f.effects()).toEqual(['act refuse'])
  expect(lines(join(f.home,'resumed'))).toEqual(['thread'])
  expect(f.calls.filter(x=>x[2]?.outcome==='in_session')).toHaveLength(1)
})

test('R2 a forward accepted before a lost acknowledgement cannot run locally',async()=>{
  const f=fixture(), r=f.open(), j=f.queue(r,'act once')
  f.cfg.wallForward='peer'
  f.wall(r)
  const accepted = new Set()
  let before:any
  const req = r.onsen.req
  r.onsen.req = async(m:string,p:string,b:any)=>{
    if (p==='/send' && b.dedupe?.startsWith('wall-forward:')) {before=JSON.parse(readFileSync(f.journal,'utf8'));accepted.add(b.dedupe); return null}
    return req(m,p,b)
  }
  await r.resolveWall()
  expect(accepted.size).toBe(1)
  expect(before.jobs[0].state).toBe('forwarding')
  expect(accepted.has(before.forwards[j.item_id].dedupe)).toBe(true)
  f.cfg.wallForward = 'different'
  expect(j.state).toBe('forwarding')
  const intent=JSON.parse(readFileSync(f.journal,'utf8')).forwards[j.item_id]
  expect(intent.to).toBe('peer')
  expect(accepted.has(intent.dedupe)).toBe(true)
  await r.stop({offline:false})
  f.switchLogin()
  const n=f.open()
  n.recover()
  n.pump()
  await until(()=>n.state.jobs[0].state==='skipped')
  expect(f.effects()).toHaveLength(0)
  expect(f.calls.find(x=>x[1]==='/send')[2]).toMatchObject({to:'peer',dedupe:intent.dedupe})
})

test('R3 a disk error cannot invoke rotation',async()=>{
  const f=fixture()
  f.cfg.swapTool=f.swap
  const r=f.open(), j=f.queue(r,'disk')
  r.pump()
  await until(()=>!r.busy().length)
  expect(j.state).toBe('failed')
  expect(existsSync(join(f.home,'attempted'))).toBe(false)
  expect(r.walled()).toBe(false)
  expect(usageWall('failed to fetch rate limit status: timeout',1)).toBeNull()
  expect(usageWall('failed parsing line 429',1)).toBeNull()
})

test('R4 structured refusals survive generic errors, contradictory success stays unknown',()=>{
  const f=fixture(), file=join(f.home,'events')
  const e={type:'turn.failed',error:{code:'server_error',status:429,message:'rejected'}}
  writeFileSync(file,nd(e))
  expect(usageWall(readEvents(file).error,1)).toBeTruthy()
  expect(probeResult('codex',nd(e),false)).toBe('walled')
  const seq=nd({event:'error',error:{code:429,message:'rejected'}},{event:'result',result:{status:'ERROR',error:'request failed'}})
  writeFileSync(file,seq)
  expect(usageWall(readAgyEvents(file).error,1)).toBeTruthy()
  expect(probeResult('agy',seq,false)).toBe('walled')
  writeFileSync(file,nd({event:'error',error:{code:429}},{event:'result',result:{status:'SUCCESS',response:'done'}}))
  expect(readAgyEvents(file).completed).toBe(false)
  expect(usageWall(readAgyEvents(file).error,1)).toBeNull()
  expect(usageWall(failureText({type:'turn.failed',error:{code:429,message:'rejected'}}),1)).toBeTruthy()
})

test('R5 zero-exit Codex error with no turn.completed holds the Call and leaves the wall',async()=>{
  const f=fixture(), r=f.open()
  f.wall(r)
  const j=f.queue(r,'truncate')
  j.wall_probe='probe_retry'
  r.pump()
  await until(()=>!r.busy().length)
  expect(j.state).toBe('held')
  expect(r.state.items[j.item_id].end).toBeUndefined()
  expect(r.walled()).toBe(true)
})

test('R6 adopting a pre-upgrade failure cannot charge the new login for an unknown old run',async()=>{
  const f=fixture()
  f.cfg.swapTool=f.swap
  const before=f.open(), j=f.queue(before,'old')
  const dir=join(f.home,'old')
  mkdirSync(join(dir,'.codex-runner'),{recursive:true})
  Object.assign(j,{dir,state:'running',pid:null,n:1,started_at:iso()})
  writeFileSync(join(dir,'.codex-runner','run-1.jsonl'),nd({type:'turn.failed',error:{code:429}}))
  writeFileSync(f.journal,str({v:1,seq:1,jobs:[j],sessions:{s:{dir,session_id:'thread',runs:1}}}))
  const a=loginIdentity(f.cfg)
  f.switchLogin()
  const b=loginIdentity(f.cfg)
  expect(a).not.toBe(b)
  const r=f.open()
  expect(r.state.jobs[0].run_auth).toBeUndefined()
  r.recover()
  await Bun.sleep(150)
  expect(existsSync(join(f.home,'attempted'))).toBe(false)
  expect(r.state.wall_auth).not.toBe(b)
  expect(f.effects()).toHaveLength(0)
})

test('R7 bare v1 waiting state has one enter and one clear',async()=>{
  const f=fixture(), old=f.open(), j=f.queue(old,'refuse')
  writeFileSync(f.journal,str({v:1,seq:1,jobs:[j],items:old.state.items,walled_until:far}))
  const r=f.open()
  r.recover()
  r.pump()
  await until(()=>r.state.episode.walls===2)
  expect(f.notice.length).toBe(1)
  f.switchLogin()
  r.pump()
  await until(()=>r.stats.completed===1)
  expect(f.notice.map(x=>x.idem_key.split(':').at(-1))).toEqual(['enter','clear'])
})

test('R8 default model differs across Codex homes so a free model cannot clear the blocked one',async()=>{
  const f=fixture()
  const c=f.cfg
  const auth=loginIdentity(c)
  const other=join(f.home,'second-home')
  mkdirSync(other)
  symlinkSync(f.login,join(other,'auth.json'))
  writeFileSync(join(other,'config.toml'),'model = "blocked"')
  expect(c.model).toBeNull()
  const r=f.open()
  f.wall(r)
  r.state.wall_last_at=iso(Date.now()-70000)
  expect(await groupProbe(c,r.childEnv(),auth,0)).toBe('ok')
  c.codexHome=other
  expect(loginIdentity(c)).toBe(auth)
  await r.checkGroup()
  expect(r.walled()).toBe(true)
  expect(lines(join(f.home,'probes'))).toEqual(['model = "free"','model = "blocked"'])
  // Control: the other effective model independently gets a refusal.
  expect(await groupProbe({...c,wallDir:join(f.home,'separate')},r.childEnv(),auth,0)).toBe('walled')
})

test('R9 publish and pruning preserve Claude and foreign records',()=>{
  const f=fixture(), r=f.open(), c=f.cfg
  const now=Date.now()
  f.wall(r)
  const p=join(c.wallDir,'runner-review.json')
  mkdirSync(c.wallDir,{recursive:true})
  const claude=str({agent:'other',tmux:'runner-review',episode:'claude',updated_at:iso(now),in_wall:true})
  writeFileSync(p,claude)
  publishWall(c,r.state,now)
  expect(readFileSync(p,'utf8')).toBe(claude)
  const own=join(c.wallDir,'runners','runner-review.json')
  expect(JSON.parse(readFileSync(own,'utf8')).writer).toBe('codex-runner')
  r.state.walled_until=null
  r.state.episode.cleared_at=iso(now-8*86400000)
  for(const offset of [0,60000]){
    writeFileSync(own,claude)
    publishWall(c,r.state,now+offset)
    expect(readFileSync(p,'utf8')).toBe(claude)
    expect(readFileSync(own,'utf8')).toBe(claude)
  }
})

test('R10 daemon with an explicit different Claude tmux cannot fall back to a runner with the same agent',()=>{
  const f=fixture(), r=f.open(), c=f.cfg
  const now=Date.now()
  f.wall(r)
  publishWall(c,r.state,now)
  const dir=c.wallDir
  const who={tmux:'claude-review',agent:'review'}
  expect(readWallState(who,{dir,now})).toBeNull()
  expect(readWallState({agent:'review'},{dir,now})?.runner).toBe(true)
  expect(readWallState(who,{dir,now:now+180000})).toBeNull()
  expect(readWallState(who,{dir,now,env:{USAGE_WALL_READ:'0'}})).toBeNull()
  writeFileSync(join(dir,'OFF'),'')
  expect(readWallState(who,{dir,now})).toBeNull()
})

test('R11 a blind runner does not retry the same held job on timer alone',async()=>{
  const f=fixture(), r=f.open(), j=f.queue(r,'act refuse repeat')
  let now=Date.now()
  f.cfg.now=()=>now
  f.wall(r)
  Object.assign(r.state.episode,{blind_at:iso(now),restarted_at:iso(now-60000)})
  for (let i=1;i<=3;i++) {
    now+=61000
    r.pump()
    await Bun.sleep(75)
  }
  expect(j.state).toBe('queued')
  expect(r.walled()).toBe(true)
  expect(r.state.episode.blind_at).toBeTruthy()
  expect(f.runs().length).toBe(0)
  expect(lines(join(f.home,'probes'))).toHaveLength(0)
})

test('R12 crash window after spawn: only starting on disk, recovery cannot rerun the Call',async()=>{
  const f=fixture(), first=f.open()
  f.wall(first)
  const j=f.queue(first,'act slow')
  j.wall_probe='probe_retry'
  // Freeze disk at the sync log line between spawn() and changed(). No manual editing of state fields.
  let frozen=''
  f.cfg.log=(_level:string, msg:string)=>{
    if(!frozen && msg.includes('pid ')) frozen=readFileSync(f.journal,'utf8')
  }
  first.pump()
  await until(()=>f.effects().length===1)
  expect(JSON.parse(frozen).jobs[0].state).toBe('starting')
  await first.stop({offline:false})
  writeFileSync(f.journal,frozen)
  f.cfg.log=()=>{}
  const n=f.open()
  n.recover()
  n.pump()
  await Bun.sleep(550)
  expect(n.state.jobs[0].state).not.toBe('queued')
  expect(f.effects()).toHaveLength(1)
})

test('R13 a recovered queued job cannot run after loss of its claim and rejection of its connector',async()=>{
  const f=fixture()
  f.cfg.take=true
  const old=f.open(), j=f.queue(old,'act stale')
  f.wall(old)
  old.items.lose(j.item_id)
  await old.stop({offline:false})
  f.switchLogin()
  const n=f.open()
  let rejected=0
  n.onsen.token=()=>null
  n.onsen.req=async(method:string,path:string)=>{
    if (path.includes('/items?')) rejected++
    return {status:409,json:{error:{code:'not_current_connector'}}}
  }
  await n.start()
  await until(()=>rejected>0)
  await Bun.sleep(200)
  expect(rejected).toBeGreaterThan(0)
  expect(n.take.canReceive).toBe(false)
  expect(n.items.owns(j.item_id)).toBe(false)
  expect(f.effects()).toEqual([])
})

test('R14 earlier refusal with delayed exit on unchanged login cannot create another episode after newer success',async()=>{
  const f=fixture(),r=f.open()
  const slow=f.queue(r,'early refuse','slow')
  r.pump()
  await until(()=>existsSync(join(f.home,'refusals')))
  f.queue(r,'refuse','fast')
  r.pump()
  await until(()=>r.walled() && slow.state==='running')
  const first=r.state.episode.id
  const fresh=f.queue(r,'success','new')
  fresh.wall_probe='probe_retry'
  r.pump()
  await until(()=>!r.walled() && slow.state==='running')
  expect(r.state.episode.confirmed_at).toBeTruthy()
  await until(()=>slow.state!=='running' && !r.busy().length)
  expect(r.walled()).toBe(false)
  expect(r.state.episode.id).toBe(first)
  expect(f.notice.map(x=>x.idem_key.split(':').at(-1))).toEqual(['enter','clear'])
})

test('R15 failure saving the journal blocks dispatch until the transition is durable',async()=>{
  const f=fixture(), r=f.open()
  f.queue(r,'slow refuse')
  r.pump()
  await until(()=>f.runs().length>0)
  const disk=JSON.parse(readFileSync(f.journal,'utf8'))
  expect(disk.jobs[0].state).toBe('running')
  // Block only the atomic replacement. Leave both the previous journal and public directory readable.
  const tmp=f.journal+'.tmp'
  mkdirSync(tmp)
  await Bun.sleep(550)
  expect(f.notice).toHaveLength(0)
  await r.stop({offline:false})
  const {rmdirSync}=await import('node:fs')
  rmdirSync(tmp)
  const n=f.open()
  n.recover()
  await until(()=>f.notice.length===1)
  expect(f.runs()).toHaveLength(1)
  expect(new Set(f.notice.map(x=>x.idem_key)).size).toBe(1)
  expect(f.notice.every(x=>x.idem_key.endsWith(':enter'))).toBe(true)
})

test('R16 a provisional clear then a real refusal yields only one final clear in one episode',async()=>{
  const f=fixture(),r=f.open()
  f.cfg.wallForward='peer'
  f.queue(r,'refuse')
  r.pump()
  await until(()=>r.state.jobs[0].state==='skipped' && f.notice.length===1)
  const id=r.state.episode.id
  await r.checkGroup()
  expect(r.state.episode.cleared_by).toBe('probe_retry')
  await r.stop({offline:false})
  const n=f.open()
  const next=f.queue(n,'refuse','new')
  n.pump()
  await until(()=>next.state==='done')
  expect(n.state.episode.id).toBe(id)
  expect(f.notice.map(x=>x.idem_key.split(':').at(-1))).toEqual(['enter','clear'])
  expect(new Set(f.notice.map(x=>x.idem_key)).size).toBe(2)
})

test('R17 recovery sends no signals after the stored PID fails the CLI identity check (signals stubbed)',async()=>{
  const f=fixture(), r=f.open(), j=f.queue(r,'old')
  const pid=99999991 // deliberately impossible on the test system
  const dir=join(f.home,'orphan')
  mkdirSync(dir)
  Object.assign(j,{dir,state:'running',pid,n:1,started_at:iso()})
  const signals:any[]=[]
  const orig=process.kill
  f.cfg.killGraceMs=10
  process.kill=((target:number,signal:any)=>{
    signals.push([target,signal])
    if(target<0) throw new Error('simulated missing group')
    return true
  }) as any
  try {
    r.recover()
    await Bun.sleep(75)
    expect(signals.filter(x=>x[1]!==0)).toEqual([])
  } finally { process.kill=orig }
})

test('R18 two startup checks of the same runner.pid cannot both acquire it',async()=>{
  const d=mkdtempSync(join(tmpdir(),'instance-'))
  const script=join(d,'pid-claim.ts')
  writeFileSync(script,`
    import {existsSync,writeFileSync} from 'node:fs'
    import {join} from 'node:path'
    import {lock} from "${join(import.meta.dir,'codex-runner/codex-runner.ts')}"
    writeFileSync(join(import.meta.dir,'waiting-'+process.argv[2]),'')
    for (let i=0;i<500 && !existsSync(join(import.meta.dir,'go'));i++) Bun.sleepSync(10)
    if (!existsSync(join(import.meta.dir,'go'))) throw Error('barrier')
    console.log(lock(import.meta.dir))
    Bun.sleepSync(300)
  `)
  const workers=['a','b'].map(name=>Bun.spawn([process.execPath,script,name],{cwd:d,stdout:'pipe',stderr:'pipe'}))
  await until(()=>['a','b'].every(name=>existsSync(join(d,'waiting-'+name))))
  writeFileSync(join(d,'go'),'')
  const results=await Promise.all(workers.map(async w=>[await w.exited,(await new Response(w.stdout).text()).trim()]))
  expect(results.sort()).toEqual([[0,'false'],[0,'true']])
})

test('R19 ambiguous zero-exit Codex stream with a late 429 and no final answer cannot clear the wall',async()=>{
  const f=fixture(),r=f.open()
  f.wall(r)
  const j=f.queue(r,'conflict')
  j.wall_probe='probe_retry'
  r.pump()
  await until(()=>!r.busy().length)
  const raw=readFileSync(join(j.dir,'.codex-runner','run-1.jsonl'),'utf8')
  expect(probeResult('codex',raw,true)).toBe('unknown')
  expect(r.walled()).toBe(true)
  expect(j.state).toBe('held')
})

test('R20 structured 429 never forwards raw diagnostics',async()=>{
  const f=fixture(),r=f.open(),j=f.queue(r,'unhandled')
  r.pump()
  await until(()=>!r.busy().length)
  expect(j.state).toBe('queued')
  expect(r.walled()).toBe(true)
  expect(f.calls.some(([m,p,b])=>m==='PUT' && p.includes('/calls/') && b?.result?.body?.text?.includes('INTERNAL_FIXTURE_DIAGNOSTIC'))).toBe(false)
})

test('P0-4 rotation waits for every other job in this runner', async () => {
  const f=fixture()
  f.cfg.swapTool=f.swap
  const r=f.open(), slow=f.queue(r,'act slow','other')
  r.pump()
  await until(()=>f.effects().length===1)
  f.queue(r,'refuse')
  r.pump()
  await until(()=>r.walled())
  expect(slow.state).toBe('running')
  expect(existsSync(join(f.home,'attempted'))).toBe(false)
  await until(()=>slow.state==='done')
  await until(()=>existsSync(join(f.home,'attempted')))
})

for (const problem of ['expired','offline','changed','closed']) test('R13 blocks launch and forward on '+problem,async()=>{
  const f=fixture(), r=f.open(), j=f.queue(r,'act stale')
  const req=r.onsen.req
  r.onsen.req=async(m:string,p:string,b:any)=>{
    const res=await req(m,p,b)
    if (p.startsWith('/v1/items/') && m==='GET') {
      if (problem==='offline') return null
      if (problem==='expired') res.json.data.claim.expires_at=iso(Date.now()-5000)
      if (problem==='changed') res.json.data.claim.id='elsewhere'
    }
    if (p.startsWith('/v1/calls/') && m==='GET' && problem==='closed') res.json.data.state='completed'
    return res
  }
  r.pump()
  await Bun.sleep(120)
  expect(f.effects()).toHaveLength(0)
  expect(j.state).toBe('queued')
  f.wall(r)
  f.cfg.wallForward='peer'
  await r.resolveWall()
  expect(f.calls.some(x=>x[1]==='/send')).toBe(false)
})

test('R1 migration inspects queued v1 attempts before sending anything', async () => {
  const f=fixture(), old=f.open(), j=f.queue(old,'act repeat')
  const dir=join(f.home,'previous')
  mkdirSync(join(dir,'.codex-runner'),{recursive:true})
  Object.assign(j,{n:1,dir,started_at:iso()})
  old.state.sessions[j.key]={dir,runs:1,session_id:'thread'}
  writeFileSync(join(dir,'.codex-runner','run-1.jsonl'),nd(
    {type:'thread.started',thread_id:'thread'},{type:'turn.started'},
    {type:'item.started',item:{type:'command_execution'}},{type:'turn.failed',error:{status:429}}))
  f.wall(old)
  old.save()
  f.switchLogin()
  const next=f.open()
  next.recover()
  next.pump()
  await until(()=>next.stats.completed===1)
  expect(f.effects()).toHaveLength(0)
  expect(f.runs()).toEqual([[true,expect.stringContaining('不要重做')]])
})

test('R1 agy with possible tool use and no conversation requires a human check', async () => {
  const f=fixture('agy'), r=f.open(), j=f.queue(r,'act refuse')
  f.cfg.wallForward='peer'
  writeFileSync(f.cfg.agyBin,cli.replace("conversation_id='thread'","conversation_id=None"))
  r.pump()
  await until(()=>r.walled())
  f.switchLogin()
  r.pump()
  await Bun.sleep(150)
  expect(j.state).toBe('held')
  expect(f.effects()).toHaveLength(1)
  expect(f.calls.some(x=>x[1]==='/send')).toBe(false)
  expect(f.notice.some(x=>x.to==='peer' && x.body.includes('核對'))).toBe(true)
})

test('R12 recovery with a granted attempt but no terminal stream holds the job for inspection',async()=>{
  const f=fixture(), r=f.open(), j=f.queue(r)
  Object.assign(j,{dir:f.home,state:'running',pid:null,n:1,started_at:iso(),attempt:crypto.randomUUID()})
  r.recover()
  await Bun.sleep(50)
  expect(j.state).toBe('held')
  expect(r.state.items[j.item_id].end).toBeUndefined()
  expect(f.runs()).toEqual([])
})

test('R14 a changed provider config during a scratch probe invalidates the result',async()=>{
  const f=fixture(), r=f.open()
  writeFileSync(f.cfg.codexBin,cli.replace("log('probes',model)","log('probes',model); time.sleep(.2)"))
  const checking=groupProbe(f.cfg,r.childEnv(),loginIdentity(f.cfg),0)
  await until(()=>existsSync(join(f.home,'probes')))
  writeFileSync(join(f.cfg.codexHome,'config.toml'),'model_provider="new"')
  expect(await checking).toBe('unknown')
})

test('R2 accepted result with lost PUT response reconciles exactly that receipt', async () => {
  const f=fixture(), r=f.open(), j=f.queue(r)
  f.cfg.wallForward='peer'
  f.wall(r)
  const req=r.onsen.req
  let result:any, writes=0
  r.onsen.req=async(m:string,p:string,b:any)=>{
    if (m==='PUT' && p.endsWith('/state')) { result=b.result; writes++; return null }
    if (result && m==='GET' && p.startsWith('/v1/calls/')) return {status:200,json:{data:{state:'running',result}}}
    return req(m,p,b)
  }
  await r.resolveWall()
  expect(j.state).toBe('forwarding')
  await r.reconcile(r.state.forwards[j.item_id])
  expect(j.state).toBe('skipped')
  expect(f.calls.filter(x=>x[1]==='/send')).toHaveLength(1)
  expect(writes).toBe(1)
  expect(f.runs()).toHaveLength(0)
})

test('R9 seven-day pruning requires a confirmed release and stops after one removal',()=>{
  const f=fixture(), r=f.open(), c=f.cfg, now=Date.now()
  f.wall(r)
  r.state.walled_until=null
  const ep=r.state.episode
  ep.cleared_at=iso(now-8*86400000)
  ep.cleared_by='probe_retry'
  const own=join(c.wallDir,'runners','runner-review.json')
  publishWall(c,r.state,now)
  expect(existsSync(own)).toBe(true)
  const data=readFileSync(own,'utf8')
  ep.confirmed_at=ep.cleared_at
  publishWall(c,r.state,now)
  expect(existsSync(own)).toBe(false)
  writeFileSync(own,data)
  publishWall(c,r.state,now+60000)
  expect(existsSync(own)).toBe(true)
})

for(const path of ['.runner-owner.lock','.jobs.lock']) test('P0-4 setup refuses to replace a busy login under '+path, async()=>{
  const { exclusive } = await import('./codex-runner/locks.ts')
  const { closeSync } = await import('node:fs')
  const f=fixture()
  const version=loginIdentity(f.cfg)
  const fd=exclusive(join(f.cfg.codexHome,path))!
  try {
    expect(()=>setupCodexHome(f.cfg,{force:true})).toThrow(/busy/)
    expect(loginIdentity(f.cfg)).toBe(version)
  } finally { closeSync(fd) }
})

test('R16 migrating a first-round provisional release does not repeat its clear',async()=>{
  const f=fixture(), r=f.open()
  f.wall(r)
  const ep=r.state.episode
  delete ep.notified_clear
  Object.assign(ep,{cleared_by:'probe_retry',cleared_at:iso(Date.now()-3600000)})
  Object.assign(r.state,{walled_until:null,wall_auth:null})
  writeFileSync(f.journal,str(r.state))
  const n=f.open(), j=f.queue(n,'refuse')
  n.pump()
  await until(()=>j.state==='done')
  expect(n.state.episode.id).toBe(ep.id)
  expect(n.state.episode.confirmed_at).toBeTruthy()
  expect(f.notice).toHaveLength(0)
})

test('R4 an invalid provider reset is a probe deadline only, never a trustworthy account reset',async()=>{
  const f=fixture(),r=f.open()
  const dir=join(f.home,'old-run'),meta=join(dir,'.codex-runner')
  mkdirSync(meta,{recursive:true})
  const j=f.queue(r,'refuse')
  const {modelIdentity}=await import('./codex-runner/runner-wall.ts')
  Object.assign(j,{dir,state:'running',n:1,run_auth:loginIdentity(f.cfg),run_model:modelIdentity(f.cfg),generation:0})
  writeFileSync(join(meta,'run-1.jsonl'),nd({type:'turn.started'},{type:'turn.failed',error:{status:429,message:'resets at unknown'}}))
  r.exited(j,1,null)
  expect(r.walled()).toBe(true)
  expect(r.state.episode.reset).toBeUndefined()
})

test('R16 migrating an unacknowledged provisional clear preserves its key until confirmation',async()=>{
  const f=fixture(), r=f.open()
  f.wall(r)
  const ep=r.state.episode
  delete ep.notified_clear
  Object.assign(ep,{cleared_by:'probe_retry',cleared_at:iso()})
  const idem_key='codex:wall:review:'+ep.id+':'+ep.cleared_at+':clear'
  const notice={sender:'system:alert',to:'prior-owner',body:'clear',sent_at:iso(),idem_key}
  Object.assign(r.state,{walled_until:null,wall_auth:null,wall_notices:[notice]})
  writeFileSync(f.journal,str(r.state))
  const n=f.open()
  await n.flushWallNotices()
  expect(f.notice).toHaveLength(0)
  const j=f.queue(n,'work')
  n.pump()
  await until(()=>j.state==='done')
  expect(f.notice).toEqual([notice])
})

for (const engine of ['codex','agy']) test('R1 '+engine+' cannot confirm a different or unavailable resume session', async()=>{
  const f=fixture(engine), r=f.open(), j=f.queue(r,'act refuse')
  f.cfg.wallForward='peer'
  r.pump()
  await until(()=>r.walled() && j.state==='queued')
  expect(j.continuation).toBe('thread')
  if (engine==='agy') writeFileSync(f.cfg.agyBin,cli.replace("if agy: emit(event='init'","if again: sys.exit(2)\nif agy: emit(event='init'"))
  else writeFileSync(f.cfg.codexBin,cli.replace("thread_id='thread'","thread_id='different'"))
  f.switchLogin()
  r.pump()
  await until(()=>['held','failed','done'].includes(j.state))
  expect(j.state).toBe('held')
  expect(f.effects()).toEqual(['act refuse'])
  expect(f.runs()[1][1]).not.toContain('act refuse')
  expect(f.notice.some(n=>n.to==='peer' && n.body.includes('核對'))).toBe(true)
})

test('R13 missing claim records for a merged participant stop the entire launch',async()=>{
  const f=fixture(), r=f.open(), j=f.queue(r,'act merged')
  j.merged=['missing']
  r.pump()
  await until(()=>j.state==='held' || j.state==='done')
  expect(j.state).toBe('held')
  expect(f.runs()).toHaveLength(0)
})

test('R13 history trimming retains the claims of a merged continuation',()=>{
  const f=fixture(), r=f.open(), j=f.queue(r), child=f.queue(r)
  const old=iso(Date.now()-86400000)
  Object.assign(j,{continuation:'thread',merged:[child.id]})
  Object.assign(child,{state:'skipped',merged_into:j.id,received_at:old,updated_at:old})
  for(let i=0;i<205;i++) r.state.jobs.push({id:'past'+i,state:'done',received_at:old,updated_at:old})
  expect(r.save()).toBe(true)
  expect(r.state.jobs.some((x:any)=>x.id===child.id)).toBe(true)
})

test('R17 an exited agy leader awaiting reaping is settled from NDJSON without signals or a restart',async()=>{
  const f=fixture('agy'),r=f.open(),j=f.queue(r), file=join(f.home,'exited-pid')
  // Keep an exited child visible to kill(pid, 0) during recovery.
  const parent=Bun.spawn(['python3','-I','-B','-c',`
import os,sys
from pathlib import Path
pid=os.fork()
if not pid: os._exit(0)
try:
    if hasattr(os, 'waitid'):
        os.waitid(os.P_PID,pid,os.WEXITED|os.WNOWAIT)
    else:
        import time
        time.sleep(.1)
    Path(sys.argv[1]).write_text(str(pid))
    sys.stdin.readline()
finally: os.waitpid(pid,0)
`,file],{stdin:'pipe',stdout:'ignore',stderr:'ignore'})
  try {
    await until(()=>existsSync(file))
    const pid=Number(readFileSync(file,'utf8'))
    const dir=join(f.home,'interrupted')
    mkdirSync(join(dir,'.codex-runner'),{recursive:true})
    Object.assign(j,{dir,state:'running',n:1,pid,group:pid,process_start:'fixture',started_at:iso(),attempt:crypto.randomUUID()})
    r.state.sessions[j.key]={dir,runs:1,session_id:null}
    writeFileSync(join(dir,'.codex-runner','run-1.jsonl'),nd(
      {event:'init',conversation_id:'thread'},{event:'result',result:{status:'SUCCESS',response:'done'}}))
    r.recover()
    await until(()=>['held','failed','done'].includes(j.state))
    expect(j.state).toBe('done')
    expect(j.result_text).toBe('done')
    expect(f.runs()).toHaveLength(0)
  } finally {
    parent.stdin.end()
    await parent.exited
  }
})
