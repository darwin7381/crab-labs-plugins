import {test, expect} from 'bun:test'
import {join} from 'node:path'
import {statSync,existsSync, writeFileSync, readFileSync, mkdirSync, rmdirSync, unlinkSync, chmodSync, closeSync} from 'node:fs'
import {fixture, cli, iso, far, until, lines, mockLogin, nd, str} from './runner-review-fixture.ts'
import {effectiveModel, loginIdentity, usageWall, failureText, publishWall} from './codex-runner/runner-wall.ts'
import {probeResult, groupProbe} from './codex-runner/group-probe.ts'
import {agyEvents} from './codex-runner/agy.ts'
import {exclusive} from './codex-runner/locks.ts'
import {readWallState} from './usage-wall.ts'
const patchCLI=(f:any,code:string)=>writeFileSync(f.cfg.codexBin,code,{mode:0o700})
const probes=(f:any)=>lines(join(f.home,'probes'))
const storeFor=(f:any)=>{
  f.cfg.profileTool=join(process.env.CODEX_ACCOUNTS_TEST_REPO!,'tools/codex-swap.py')
  const store=join(f.home,'.codex-accounts')
  for(const x of ['first','second']) {
    const slot=join(store,x+'@example.test')
    mkdirSync(slot,{recursive:true,mode:0o700})
    writeFileSync(join(slot,'auth.lock'),'',{mode:0o600})
    writeFileSync(join(slot,'auth.json'),mockLogin(x+'@example.test'),{mode:0o600})
  }
  return store
}
function choose(f:any,store:string){
  writeFileSync(join(f.home,'.codex','auth.json'),mockLogin('second@example.test'),{mode:0o600})
  writeFileSync(join(store,'.machine.json'),str({id:'next',email:'second@example.test'}),{mode:0o600})
}
const fakeRow=(r:any, text:string)=>({id:'21',number:1,version:4,kind:'call',from:'fixture',call_id:'1',member:'review',
    payload:{text},state:'claimed',claim:{id:'next-claim',connector:r.take.connector,taken_at:iso(),expires_at:far}})

test('X03 output of merged B is attached only to B, even with no input files',async()=>{
  const f=fixture(),r=f.open()
  f.cfg.mergeCalls=true
  const a=f.queue(r,'summary only'),b=f.queue(r,'make B-only.txt')
  b.caller='second'
  patchCLI(f,cli.replace("if text.startswith('act'):", "if 'make B-only.txt' in text: Path('B-only.txt').write_text('for B')\nif text.startswith('act'):"))
  r.pump(); await until(()=>a.state==='done' && b.state==='done')
  expect(f.runs()).toHaveLength(2)
  expect([a.files,b.files]).toEqual([[],['B-only.txt']])
  expect(f.calls.filter(([m,p,b])=>m==='PUT' && p.startsWith('/v1/calls/') && b?.result?.attachment_file_ids?.includes('fixture')).map(x=>x[1])).toEqual(['/v1/calls/2/state'])
})

for (const engine of ['codex','agy']) for(const used of [true,false]) test('X01 X18 X28 '+engine+' no automatic redo, tool record '+used,async()=>{
  const f=fixture(engine),r=f.open(),j=f.queue(r,used?'act refuse':'refuse')
  r.pump()
  await until(()=>r.walled() && j.state==='held' && f.notice.length===1)
  expect(j.why).toBe('撞到用量上限中斷')
  expect(r.openSlots()).toBe(f.cfg.max)
  const next=f.queue(r,'new work')
  r.pump()
  await Bun.sleep(20)
  expect(f.runs().length).toBe(1)
  await r.checkGroup()
  await until(()=>f.notice.length===2 && next.state==='done')
  expect(f.notice[1].body).toContain('session thread')
  expect(f.notice[1].body).toContain(used?(engine==='agy'?'run_command':'command_execution'):'未見工具執行')
  expect(f.notice[1].body).toContain('決定是否重送')
  expect(f.runs().length).toBe(2)
  expect(f.runs()[1][1]).toStartWith('這個對話裡有一件先前撞上限中斷、還沒處理的工作：')
  expect(f.runs()[1][1]).toEndWith('new work')
  expect(f.runs()[1][1]).not.toContain('refuse')
  expect(f.calls.filter(x=>x[1]==='/v1/items/21/report').map(x=>x[2].outcome)).toEqual(['in_session','stuck'])
  expect(f.calls.filter(x=>x[1]==='/v1/calls/1/state').map(x=>x[2].result.outcome)).toEqual(['input_required'])
})
for (const engine of ['codex','agy']) test('X02 '+engine+' lease loss and takeover without the old journal',async()=>{
  const events=new Map(),f=fixture(engine,events),r=f.open(),j=f.queue(r,'act refuse')
  r.pump();await until(()=>j.state==='held')
  await r.stop({offline:false})
  events.set('21',[events.get('21')[0],{kind:'lease_expired'},{kind:'claimed',claim_id:'next-claim'}])
  const g=fixture(engine,events),s=g.open(),row=fakeRow(s,j.text)
  s.items.taken(row,{})
  await s.takeWork(row)
  await until(()=>s.state.jobs[0]?.state==='held')
  expect(g.runs()).toHaveLength(0)
  expect(f.effects()).toHaveLength(1)
})
test('X15 daemon without tmux cannot consume same-name runner during Claude staleness',()=>{
  const f=fixture(),r=f.open(),now=Date.now()
  f.wall(r);publishWall(f.cfg,r.state,now)
  const id={agent:f.cfg.agent,transcriptDirs:[join(f.home,'claude-projects')]}
  const read=(extra:any)=>readWallState({...id,...extra},{dir:f.cfg.wallDir,now,env:{}})
  writeFileSync(join(f.cfg.wallDir,'claude.json'),str({agent:f.cfg.agent,tmux:'claude',episode:'c1',in_wall:false,updated_at:iso(now-181000)}))
  expect(read({})).toBeNull()
  expect(read({writer:'claude'})).toBeNull()
  expect(read({tmux:'claude'})).toBeNull()
})

test('X20 first publication after upgrade missed, no last published ID in old journal',async()=>{
  const f=fixture(),r=f.open(),t=Date.now()
  f.wall(r);r.publishWall()
  const path=join(f.cfg.wallDir,'runners','runner-review.json'),e1=r.state.episode.id
  delete r.state.published_episode
  r.save()
  await r.stop({offline:false})
  const s=f.open()
  const fd=exclusive(path+'.lock')!
  try{
    for(const id of ['e2','e3']){
      s.state.episode={...s.state.episode,previous:s.state.episode.id,id}
      s.transition()
    }
  }finally{closeSync(fd)}
  for(const dt of [2000,61000,121000,181000,241000]){
    f.cfg.now=()=>t+dt;s.publishWall()
  }
  expect(JSON.parse(readFileSync(path,'utf8')).episode).toBe('e3')
  expect(readWallState({agent:'review'},{dir:f.cfg.wallDir,now:t+241000})?.runner).toBe(true)
})

test('X21 two old clears for a retired episode use the first key',async()=>{
  const f=fixture(),r=f.open()
  f.wall(r)
  delete r.state.episode.notified_clear
  r.state.wall_notices=[-2000,-1000].map(dt=>({to:'owner',body:'clear',sender:'system:alert',sent_at:iso(),
    idem_key:'codex:wall:review:previous:'+iso(Date.now()+dt)+':clear'}))
  writeFileSync(f.journal,str(r.state))
  const s=f.open()
  await s.flushWallNotices()
  expect(new Set(f.notice.map(n=>n.idem_key)).size).toBe(1)
})


test('X16 refused owner notice survives restart and review is auditable',async()=>{
  const f=fixture(),r=f.open(),req=r.onsen.req
  r.onsen.req=async(m:string,p:string,b:any)=>p==='/messages'?{status:403}:req(m,p,b)
  const j=f.queue(r,'truncate')
  r.pump();await until(()=>j.state==='held' && r.state.notice_failure)
  const key=r.state.wall_notices[0].idem_key
  await r.stop({offline:false})
  const s=f.open();s.recover()
  await s.flushWallNotices()
  expect(f.notice.map(n=>n.idem_key)).toEqual([key])
  const next=f.queue(s,'second')
  s.pump();await until(()=>next.state==='done')
  const dir=join(f.cfg.stateDir,'control')
  mkdirSync(dir,{recursive:true});writeFileSync(join(dir,'ack-held-j1-test.json'),'{}')
  s.controlTick()
  expect(s.state.jobs[0].review.acknowledged).toBeTruthy()
  expect(s.observation().queue.pending).toBe(0)
  expect(f.runs().length).toBe(2)
})
for(const engine of ['codex','agy']) test('X12 X30 '+engine+' scratch rejects writes outside its directory before tool events',async()=>{
  const f=fixture(engine),r=f.open()
  const target=engine==='agy'?"log('probes','agy')":"log('probes',model)"
  patchCLI(f,cli.replace(target,target+"\n    log('probe-effects','ran')"))
  expect(await groupProbe(f.cfg,r.childEnv(),loginIdentity(f.cfg),0)).toBe('unknown')
  expect(lines(join(f.home,'probe-effects'))).toEqual([])
  const seq=nd({type:'turn.started'},{type:'new_event'},{type:'item.completed',item:{type:'agent_message',text:'OK'}},{type:'turn.completed'})
  expect(probeResult('codex',seq,true)).toBe('unknown')
})
test('X14 local quota diagnostics vs CLI HTTP status',()=>{
  expect(usageWall('quota exceeded: local temp directory full',1)).toBeNull()
  expect(usageWall('unexpected status 429 Too Many Requests',1)).not.toBeNull()
})
test('X10 12 new Calls share at most one due probe',async()=>{
  const f=fixture(),r=f.open()
  f.wall(r)
  const now=Date.now()+61000;f.cfg.now=()=>now
  writeFileSync(join(f.cfg.codexHome,'config.toml'),'model="blocked"')
  for(let i=1;i<=12;i++){
    const row={...fakeRow(r,'work'),id:String(100+i),call_id:String(i),number:i}
    r.items.taken(row,{})
    await r.takeWork(row)
    await until(()=>probes(f).length===1 && !r.checking)
  }
  expect([probes(f).length,f.runs().length,r.walled()]).toEqual([1,0,true])
})

test('X11 other model OK cannot release a blocked model',async()=>{
  const f=fixture(),r=f.open()
  const a=f.queue(r,'refuse repeat','aaaa'),b=f.queue(r,'slow refuse repeat','bbbb')
  const real=r.session.bind(r)
  r.session=async (j:any)=>{
    const s=await real(j)
    mkdirSync(join(s.dir,'.codex'),{recursive:true})
    writeFileSync(join(s.dir,'.codex/config.toml'),j===a?'model="blocked"':'model="free-other"')
    return s
  }
  r.pump();await until(()=>r.walled() && r.state.episode.walls===2)
  expect(a.run_model).not.toBe(b.run_model)
  await r.checkGroup()
  expect([probes(f).length,f.runs().length,r.walled()]).toEqual([2,2,true])
})

test('X24 old scratch OK cannot clear after same-email login replacement',async()=>{
  const f=fixture(),r=f.open()
  f.wall(r)
  patchCLI(f,cli.replace("log('probes',model)",`log('probes',model)
    for _ in range(250):
        if (root/'release').exists(): break
        time.sleep(.01)`))
  const pending=r.checkGroup()
  await until(()=>probes(f).length===1)
  const old=loginIdentity(f.cfg)
  const {renameSync}=await import('node:fs')
  writeFileSync(f.login+'.new',mockLogin('first@example.test').replace(':"a"',':"changed"'),{mode:0o600})
  renameSync(f.login+'.new',f.login)
  expect(loginIdentity(f.cfg)).toBe(old)
  writeFileSync(join(f.home,'release'),'')
  await pending
  expect(r.walled()).toBe(true)
})

test('X25 unresolved routes prevent launch',async()=>{
  const f=fixture(),r=f.open()
  mkdirSync(join(f.cfg.root,'.codex'),{recursive:true})
  writeFileSync(join(f.cfg.root,'.codex/config.toml'),'[model_providers.local]\nname="test"')
  expect(effectiveModel(f.cfg).valid).toBe(false)
  const a=f.queue(r,'refuse')
  r.pump();await until(()=>a.state==='held')
  for(let i=0;i<4;i++)await r.checkGroup()
  expect([r.walled(),f.runs().length,probes(f).length]).toEqual([false,0,0])
})

test('X31 model changes during the real auto-runner RPC, old refusal cannot switch login',async()=>{
  const f=fixture()
  storeFor(f)
  f.cfg.swapTool=f.cfg.profileTool
  const r=f.open(),before=loginIdentity(f.cfg)
  const config=join(f.cfg.codexHome,'config.toml')
  writeFileSync(config,'model="original-model"')
  patchCLI(f,cli.replace("if agy and a[-1]",`if a==['app-server']:
    slot=Path(os.environ['CODEX_HOME']).name
    for line in sys.stdin:
        request=json.loads(line)
        if 'id' not in request: continue
        data={}
        if request['method']=='account/read':
            data={'account':{'email':slot if '@' in slot else 'first@example.test'}}
        if request['method']=='account/rateLimits/read':
            (root/'query').touch()
            for _ in range(400):
                if (root/'release').exists(): break
                time.sleep(.01)
            data={'rateLimits':{'primary':{'usedPercent':10}}}
        emit(id=request['id'],result=data)
    sys.exit()
if agy and a[-1]`))
  const j=f.queue(r,'refuse')
  r.pump()
  await until(()=>existsSync(join(f.home,'query')))
  expect(loginIdentity(f.cfg)).toBe(before)
  expect(r.rotating).toBeTruthy()
  writeFileSync(config,'model="different-model"')
  expect(effectiveModel(f.cfg,j.dir).id).not.toBe(j.run_model)
  writeFileSync(join(f.home,'release'),'')
  await until(()=>!r.rotating)
  expect(loginIdentity(f.cfg)).toBe(before)
  expect(lines(join(f.cfg.codexHome,'swap-log.jsonl'))).toHaveLength(0)
  await until(()=>!r.checking && !r.busy().length)
})
test('X06 mail GET 503 does not block drain',async()=>{
  const f=fixture(),r=f.open(),req=r.onsen.req
  f.cfg.swapTool=f.swap; f.cfg.retryMs=2
  let waits=0
  r.onsen.req=async(m:string,p:string,b:any)=>{
    if(p==='/mail/123') {waits++;return {status:503}}
    return req(m,p,b)
  }
  const a=f.queue(r,'mail','other')
  a.kind='mail';a.mail={id:'123'};a.call_id=null
  const b=f.queue(r,'refuse')
  r.pump()
  await until(()=>r.walled() && b.state==='held' && existsSync(join(f.home,'attempted')) && a.state==='queued')
  expect(waits).toBeGreaterThan(0)
  expect([r.procs.size,f.notice.length]).toEqual([0,1])
})

test('X07 real machine sync followed by 429 enters the wall',async()=>{
  const f=fixture(),store=storeFor(f),r=f.open()
  f.cfg.swapTool=f.swap
  let t=Date.now(); f.cfg.now=()=>t
  writeFileSync(join(f.cfg.codexHome,'config.toml'),'model="blocked"')
  choose(f,store)
  const a=f.queue(r,'new')
  r.pump();await until(()=>r.walled() && !r.checkingLogin)
  expect(r.state.login_check).toBeUndefined()
  await until(()=>f.notice.length===1 && !r.rotating)
  r.pump()
  expect([a.state,f.runs().length,existsSync(join(f.home,'attempted'))]).toEqual(['queued',0,true])
  expect(JSON.parse(readFileSync(join(store,'.runners/review.json'),'utf8'))).toMatchObject({seen:'next',health:'limited'})
})

test('X08 machine request that cannot install blocks work on old account',async()=>{
  const f=fixture(),store=storeFor(f),r=f.open(),before=loginIdentity(f.cfg)
  r.pump()
  choose(f,store)
  unlinkSync(join(store,'second@example.test','auth.lock'))
  const j=f.queue(r,'act on old')
  r.pump(); await until(()=>r.state.assignment_failure && f.notice.length)
  expect(loginIdentity(f.cfg)).toBe(before)
  expect(f.effects()).toEqual([])
  writeFileSync(join(store,'second@example.test','auth.lock'),'',{mode:0o600})
  f.cfg.now=()=>Date.now()+61000
  r.pump();await until(()=>j.state==='done')
  expect(loginIdentity(f.cfg)).not.toBe(before)
  expect(f.effects()).toHaveLength(1)
})

test('X09 same-account source repair after initial 401 reaches the runner',async()=>{
  const f=fixture(),store=storeFor(f),r=f.open()
  let t=Date.now(); f.cfg.now=()=>t
  patchCLI(f,cli.replace("if '--ephemeral' in a:",`if '--ephemeral' in a:
    emit(type='turn.failed',error={'status':401})
    sys.exit(1)
if '--ephemeral' in a:`).replace("if text.startswith('act'):",`if True:
    emit(type='turn.failed',error={'code':'invalid_grant'})
    sys.exit(1)
if text.startswith('act'):`))
  const j=f.queue(r,'needs login');r.pump()
  await until(()=>probes(f).length===1 && !r.checkingLogin)
  const before=statSync(f.login).ino
  writeFileSync(join(store,'first@example.test','auth.json'),mockLogin('first@example.test')+'   ')
  t+=f.cfg.wallProbeMs+1000;r.pump();await until(()=>probes(f).length===2 && !r.checkingLogin)
  expect(statSync(f.login).ino).not.toBe(before)
  const next=statSync(f.login).ino
  t+=f.cfg.wallProbeMs+1000;r.pump();await until(()=>probes(f).length===3 && !r.checkingLogin)
  expect(statSync(f.login).ino).toBe(next)
  expect([j.state,r.state.login_check.repaired,f.notice.filter(n=>n.body.includes('登入失效')).length,f.runs().length]).toEqual(['held',true,1,1])
})
test('X19 refusal genuinely emitted AFTER the confirmed recovery needs a new probe',async()=>{
  const f=fixture(),r=f.open()
  patchCLI(f,cli.replace("if 'slow' in text and 'early' not in text: time.sleep(.35)",`if text=='late refuse' and not again:
    for _ in range(250):
        if (root/'release').exists(): break
        time.sleep(.01)
    log('late','refusal')`))
  const a=f.queue(r,'late refuse','slow'),b=f.queue(r,'refuse','fast')
  r.pump();await until(()=>r.walled() && a.state==='running')
  await r.checkGroup()
  await until(()=>b.state==='held' && !r.walled())
  const prev=r.state.episode.id
  expect(lines(join(f.home,'late'))).toEqual([])
  writeFileSync(join(f.home,'release'),'')
  await until(()=>a.state==='held' && r.walled())
  expect(r.state.episode.id).not.toBe(prev)
  expect([probes(f).length,f.runs().length]).toEqual([1,2])
})

test('X23 profile stamp absent after adoption, no work starts on the old account',async()=>{
  const f=fixture(),store=storeFor(f),r=f.open(),old=loginIdentity(f.cfg)
  f.cfg.max=2
  patchCLI(f,cli.replace("if 'slow' in text and 'early' not in text: time.sleep(.35)",`if 'slow' in text:
    for _ in range(250):
        if (root/'release').exists(): break
        time.sleep(.01)`))
  f.queue(r,'slow','a');r.pump()
  await until(()=>f.runs().length===1)
  await r.stop({offline:false})
  choose(f,store)
  const s=f.open()
  s.recover()
  const next=Array.from({length:4},(_,i)=>f.queue(s,'act new','k'+i))
  for(let i=0;i<4;i++){s.pump();await Bun.sleep(30)}
  expect(f.effects()).toEqual([])
  expect(loginIdentity(f.cfg)).toBe(old)
  expect(s.state.jobs[0].state).toBe('running')
  writeFileSync(join(f.home,'release'),'')
  await until(()=>next.every(j=>j.state==='done'))
  expect(loginIdentity(f.cfg)).not.toBe(old)
  expect(f.effects()).toHaveLength(4)
})

import {setupCodexHome} from './codex-runner/codex-runner.ts'
test('Z09 a private file with unsafe mode or content is never silently replaced',()=>{
  const f=fixture(),before=statSync(f.login).ino
  chmodSync(f.cfg.codexHome,0o777)
  expect(()=>setupCodexHome(f.cfg)).toThrow()
  chmodSync(f.cfg.codexHome,0o700)
  chmodSync(f.login,0o644)
  expect(()=>setupCodexHome(f.cfg)).toThrow()
  chmodSync(f.login,0o600)
  writeFileSync(f.login,'{}')
  expect(()=>setupCodexHome(f.cfg)).toThrow()
  expect(statSync(f.login).ino).toBe(before)
})

test('Z05 downgrade requires idle auto helper and applied machine assignment',async()=>{
  const f=fixture(),store=storeFor(f),r=f.open()
  r.pump();r.save();await r.stop({offline:false})
  const guard=()=>Bun.spawnSync([process.execPath,'codex-runner/codex-runner.ts','--check-downgrade'],{
    timeout:3000,env:{HOME:f.home,CODEX_RUNNER_ROOT:f.cfg.root,PATH:process.env.PATH,CODEX_RUNNER_AGENT:'review'}}).exitCode
  expect(guard()).toBe(0)
  const lock=exclusive(join(f.cfg.codexHome,'.auto.lock'))!
  try { expect(guard()).toBe(2) } finally { closeSync(lock) }
  choose(f,store)
  expect(guard()).toBe(2)
  const s=f.open()
  s.pump();await until(()=>probes(f).length && !s.checkingLogin)
  s.pump();await s.stop({offline:false})
  expect(guard()).toBe(0)
})

test('X16 an older rejected review notice cannot block later owner messages',async()=>{
  const f=fixture(),r=f.open(),req=r.onsen.req
  r.onsen.req=async(m:string,p:string,b:any)=>p==='/messages' && b.to==='retired'?{status:403}:req(m,p,b)
  r.state.wall_notices=[{to:'retired',sender:'system:alert',sent_at:iso(),idem_key:'old',body:'old'}]
  await r.flushWallNotices()
  f.queue(r,'refuse')
  r.pump();await until(()=>r.walled() && f.notice.length===1)
  await r.checkGroup()
  await until(()=>f.notice.length===2 && !r.sendingWallNotices)
  expect(f.notice.map(x=>x.idem_key.split(':').at(-1))).toEqual(['enter','clear'])
  expect(r.state.wall_notices.map((x:any)=>x.idem_key)).toEqual(['old'])
  expect(r.state.notice_failure.status).toBe(403)
})

test('X13 an ordinary agy answer is unchanged, contradictory steps cannot clear a wall',()=>{
  const step=(state:string,text_delta:string)=>({event:'step_update',step_update:{step_type:'agent_response',step_index:1,state,text_delta}})
  const raw=nd({event:'init',conversation_id:'ok'},step('DONE','O'),step('ACTIVE','K'),{event:'result',result:{status:'SUCCESS',response:'OK'}})
  expect(agyEvents(raw).completed).toBe(true)
  expect(probeResult('agy',raw,true)).toBe('unknown')
})

test('X18 lease loss while held leaves a free slot for each unrelated Call',async()=>{
  const f=fixture(),r=f.open()
  f.cfg.max=1
  const j=f.queue(r,'act refuse')
  r.pump();await until(()=>j.state==='held' && r.walled())
  r.items.lose(j.item_id)
  await r.checkGroup()
  for(let i=0;i<5;i++) {
    expect(r.openSlots()).toBe(1)
    const next=f.queue(r,'new','k'+i)
    r.pump();await until(()=>next.state==='done')
  }
  expect(f.effects()).toHaveLength(1)
  expect(j.state).toBe('held')
  expect(f.runs()).toHaveLength(6)
})

test('X02 X18 prior input_required receipt alone prevents a second connector from spending a slot',async()=>{
  const f=fixture(),r=f.open(),req=r.onsen.req
  r.onsen.req=async(m:string,p:string,b:any)=>m==='GET' && p==='/v1/calls/1'
    ? {status:200,json:{data:{state:'running',result:{outcome:'input_required'},events:[]}}}:req(m,p,b)
  const j=f.queue(r,'act refuse')
  r.pump();await until(()=>j.state==='held')
  expect(r.openSlots()).toBe(f.cfg.max)
  expect(f.runs()).toHaveLength(0)
  expect(f.calls.some(x=>x[0]==='PUT' && x[1]==='/v1/calls/1/state')).toBe(false)
})

test('All merged Calls stay held and appear in the single release notice with the final tool',async()=>{
  const f=fixture(),r=f.open()
  f.cfg.mergeCalls=true
  patchCLI(f,cli.replace("if 'refuse' in text and", "emit(type='item.completed',item={'type':'mcp_tool_call','tool':'last_tool'})\nif 'refuse' in text and"))
  const a=f.queue(r,'refuse'),b=f.queue(r,'second')
  r.pump();await until(()=>a.state==='held' && b.state==='held')
  await r.checkGroup()
  await until(()=>f.notice.length===2 && !r.sendingWallNotices)
  expect(f.runs()).toHaveLength(1)
  expect(f.notice[1].body).toContain('last_tool')
  for (const job of [a,b]) {
    expect(f.notice[1].body).toContain('Call '+job.call_id)
    expect(f.calls.filter(c=>c[1]==='/v1/items/'+job.item_id+'/report').map(x=>x[2].outcome)).toEqual(['in_session','stuck'])
    expect(f.calls.filter(c=>c[1]==='/v1/calls/'+job.call_id+'/state').map(x=>x[2].result.outcome)).toEqual(['input_required'])
  }
})

test('A quota refusal on a timed out #dev turn cannot use its ordinary timeout path',async()=>{
  const f=fixture(),r=f.open(),j=f.queue(r,'original')
  const dir=join(f.home,'work')
  mkdirSync(join(dir,'.codex-runner'),{recursive:true})
  writeFileSync(join(dir,'.codex-runner/run-1.jsonl'),nd(
    {type:'turn.started'},{type:'item.completed',item:{type:'command_execution',status:'completed'}},
    {type:'turn.failed',error:{status:429}}))
  Object.assign(j,{state:'running',timed_out:true,dir,n:1,started_at:iso(),dev:{repo:'fake',branch:'topic',base:'initial'}})
  r.state.sessions[j.key]={dir,session_id:null,runs:1}
  r.pushDev=()=>{ throw Error('must not push interrupted work') }
  r.exited(j,137,'SIGKILL')
  expect(r.walled()).toBe(true)
  await r.checkGroup()
  expect(j.state).toBe('held')
  expect(f.runs()).toEqual([])
})

test('X28 after a tool, release never attempts another preparation or reports never started',async()=>{
  const f=fixture(),r=f.open(),j=f.queue(r,'act refuse')
  r.pump();await until(()=>r.walled() && j.state==='held' && j.review.reported)
  const req=r.onsen.req
  let attempted=false
  r.onsen.req=async(m:string,p:string,b:any)=>{
    if(m==='GET' && p==='/v1/calls/1' && j.state==='starting'){
      attempted=true
      chmodSync(join(f.cfg.codexHome,'auth.lock'),0o644)
    }
    return req(m,p,b)
  }
  await r.checkGroup()
  expect([attempted,j.state,r.items.ended(j.item_id)]).toEqual([false,'held',false])
  expect(f.effects()).toHaveLength(1)
  expect(f.notice[1].body).toContain('核對')
})
