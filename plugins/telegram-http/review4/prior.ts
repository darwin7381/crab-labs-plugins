
import {readAgyEvents} from './codex-runner/agy.ts'
import {usageWall, setupCodexHome, codexHomeReady} from './codex-runner/codex-runner.ts'
import {readWallState} from './usage-wall.ts'
import {statSync,renameSync,symlinkSync} from 'node:fs'
for(const engine of ['codex','agy']) test('X01 X02 X18 X28 '+engine+' structured rejection, takeover with same shared history',async()=>{
  const events=new Map(),f=fixture(engine,events),r=f.open(),j=f.queue(r,'act refuse')
  patchCLI(f,cli.replaceAll("_id='thread'","_id=('other' if again else 'thread')")
    .replace("if text.startswith('act'):", "if again: log('effects','wrong-session')\nif text.startswith('act'):"))
  r.pump();await until(()=>j.state==='failed' && !r.items.pending())
  expect([r.walled(),r.items.rec('21').end,!!r.canContinue]).toEqual([false,'completed',false])
  // Even discarding the terminal report and simulating the next claim:
  events.set('21',[events.get('21')[0],{kind:'lease_expired'},{kind:'claimed',claim_id:'next-claim'}])
  await r.stop({offline:false})
  const g=fixture(engine,events),s=g.open(),row=fakeRow(s,j.text)
  s.items.taken(row,{});await s.takeWork(row);await until(()=>s.stats.failed===1)
  expect([...f.effects(),...g.effects()]).toEqual(['act refuse','act refuse'])
})
test('X06 X10 X11 X19 X20 X21 X24 X25 X31 actual legacy wall with simultaneous mail, projects, model and login changes',async()=>{
  const f=fixture(),r=f.open(),req=r.onsen.req
  let waits=0,t=Date.now();f.cfg.now=()=>t;f.cfg.retryMs=2;f.cfg.max=4
  r.onsen.req=async(m:string,p:string,b:any)=>p==='/mail/123'?(waits++,{status:503}):req(m,p,b)
  const m=f.queue(r,'mail','other');Object.assign(m,{kind:'mail',mail:{id:'123'},call_id:null})
  patchCLI(f,cli.replace("error={'code':'usage_limit_reached'}","error={'message':'usage limit'}"))
  const real=r.session.bind(r)
  r.session=async(j:any)=>{
    const s=await real(j)
    mkdirSync(join(s.dir,'.codex'),{recursive:true})
    writeFileSync(join(s.dir,'.codex/config.toml'),j.key==='c'?'[model_providers.local]\nname="test"':'model="'+j.key+'"')
    return s
  }
  for(const k of ['blocked','free-other','c']) f.queue(r,k==='free-other'?'slow refuse':'refuse',k)
  r.pump();await until(()=>waits>7 && r.walled() && !r.procs.size)
  for(let i=0;i<12;i++) await r.routeItem({...fakeRow(r,'work'),id:String(100+i),call_id:String(100+i),state:'waiting'})
  writeFileSync(f.login+'.new',mockLogin('first@example.test')+' ');renameSync(f.login+'.new',f.login)
  writeFileSync(join(f.cfg.codexHome,'config.toml'),'model="different-model"')
  for(let i=0;i<4;i++){t+=61000;r.pump()}
  expect([r.walled(),probes(f).length,f.runs().length,f.notice.length,r.state.episode,!!r.checkGroup,!!r.publishWall]).toEqual([true,0,3,0,undefined,false,false])
  const state={...r.state,wall_notices:[1,2].map(n=>({idem_key:'codex:wall:review:previous:'+n+':clear'}))}
  writeFileSync(f.journal,str(state));const s=f.open();s.pump()
  expect([!!s.flushWallNotices,f.notice.length]).toEqual([false,0])
})
test('X14 X16 truncated turn and 403, X12 X30 no tool-enabled probes',async()=>{
  expect([usageWall('quota exceeded: local temp directory full',1),usageWall('unexpected status 429 Too Many Requests',1)]).toEqual([null,null])
  const f=fixture(),r=f.open(),req=r.onsen.req
  r.onsen.req=async(m:string,p:string,b:any)=>p==='/messages'?{status:403}:req(m,p,b)
  const j=f.queue(r,'truncate');r.pump();await until(()=>j.state==='done')
  const b=f.queue(r,'second');r.pump();await until(()=>b.state==='done')
  expect([probes(f).length,f.notice.length]).toEqual([0,0])
})
test('X15 X20 expired Claude and fresh runner snapshot in runners/',()=>{
  const f=fixture(),dir=join(f.home,'wall'),now=Date.now()
  mkdirSync(join(dir,'runners'),{recursive:true})
  for(const [file,age] of [['claude',181000],['runners/runner-review',0]] as const)
    writeFileSync(join(dir,file+'.json'),str({agent:'review',tmux:file.split('/').at(-1),episode:'e1',in_wall:!age,updated_at:iso(now-age)}))
  expect(readWallState({agent:'review',transcriptDirs:[join(f.home,'claude-projects')]},{dir,now,env:{}})).toBeNull()
})
test('Z09 Z10 Z11 legacy setup keeps abnormal file and accepts header-only rollout. New installs share the login.',()=>{
  const f=fixture(),r=f.open(),c=f.cfg,home=c.codexHome,before=statSync(f.login).ino
  chmodSync(f.login,0o644);chmodSync(home,0o777)
  const meta=nd({type:'session_meta',payload:{id:'prior'}})
  for(const d of [home,c.authFrom]){
    mkdirSync(join(d,'sessions'),{recursive:true})
    writeFileSync(join(d,'sessions/rollout-prior.jsonl'),d===home?meta:meta+nd({type:'response_item',payload:{type:'message',role:'user'}}))
  }
  r.state.sessions={s:{session_id:'prior'}};r.save();setupCodexHome(c)
  expect([statSync(f.login).ino===before,codexHomeReady(c),lines(join(home,'sessions/rollout-prior.jsonl')).length]).toEqual([true,null,1])
  for(const n of ['a','b']){
    const dest=join(f.home,n);setupCodexHome({...c,codexHome:dest,childHome:join(dest,'home')})
    expect(statSync(join(dest,'auth.json')).ino).toBe(statSync(join(c.authFrom,'auth.json')).ino)
  }
})
test('C4 C5 C6 X07 X08 X09 X23 legacy CLI launches directly with pending machine file and closed descriptors',async()=>{
  const f=fixture(),r=f.open(),j=f.queue(r,'slow act')
  mkdirSync(join(f.home,'.codex-accounts'))
  writeFileSync(join(f.home,'.codex-accounts/.machine.json'),str({id:'new',email:'second@example.test'}))
  patchCLI(f,cli.replace("if text.startswith('act'):", "os.closerange(3,2048)\nlog('pid',os.getpid())\nif text.startswith('act'):"))
  const req=r.onsen.req
  r.onsen.req=async(m:string,p:string,b:any)=>{
    const res=await req(m,p,b)
    if (m==='GET' && p.startsWith('/v1/items/')) res.json.data.claim.expires_at=iso(Date.now()+850)
    return res
  }
  r.pump();await until(()=>lines(join(f.home,'pid')).length)
  expect([j.pid,!!r.syncProfile,existsSync(join(f.cfg.codexHome,'.jobs.lock'))]).toEqual([+lines(join(f.home,'pid'))[0],false,false])
  await until(()=>j.state==='done')
})
test('X07 X08 X23 pending machine, unavailable slot, new work during adoption and 429', async()=>{
  const f=fixture(),r=f.open()
  f.cfg.max=2
  const slow=f.queue(r,'slow','a')
  r.pump();await until(()=>f.runs().length===1)
  await r.stop({offline:false})
  const store=join(f.home,'.codex-accounts')
  mkdirSync(join(store,'second@example.test'),{recursive:true})
  writeFileSync(join(store,'.machine.json'),str({id:'next',email:'second@example.test'}))
  const n=f.open()
  n.recover()
  const j=f.queue(n,'act still old','new')
  n.pump();await until(()=>j.state==='done')
  expect(f.effects()).toEqual(['act still old'])
  const rejected=f.queue(n,'refuse','third')
  n.pump();await until(()=>rejected.state==='failed')
  expect([n.state.login_check,!!n.profileReady,probes(f).length]).toEqual([undefined,false,0])
  expect(f.runs()).toHaveLength(3)
  await Bun.sleep(420)
})
test('X09 same-account repair across four ticks after an actual invalid grant', async()=>{
  const f=fixture(),r=f.open()
  let t=Date.now(); f.cfg.now=()=>t
  const slot=join(f.home,'.codex-accounts','first@example.test')
  mkdirSync(slot,{recursive:true})
  const path=join(slot,'auth.json')
  writeFileSync(path,mockLogin('first@example.test'))
  patchCLI(f,cli.replace("if text.startswith('act'):", "emit(type='turn.failed',error={'code':'invalid_grant'})\nsys.exit(1)\nif False:"))
  const j=f.queue(r,'invalid');r.pump()
  await until(()=>j.state==='failed')
  writeFileSync(path,mockLogin('first@example.test')+'   ')
  for(let i=0;i<4;i++){t+=61000;r.pump()}
  expect([r.state.login_check,f.runs().length,probes(f).length]).toEqual([undefined,1,0])
})
test('X12 X30 a CLI that would write during an independent probe is never handed one',async()=>{
  for(const engine of ['codex','agy']){
    const f=fixture(engine),r=f.open()
    patchCLI(f,cli.replace("if agy and a[-1]", "if '--ephemeral' in a or a[-1]=='-p=Reply with the single word OK.': log('effects','scratch')\nif agy and a[-1]"))
    let now=Date.now();f.cfg.now=()=>now
    r.state.walled_until=far
    f.queue(r,'new input');r.pump()
    for(let i=0;i<4;i++){now+=61000;r.pump()}
    await Bun.sleep(120)
    expect([!!r.checkGroup,f.effects().length,probes(f).length]).toEqual([false,0,0])
  }
})
test('Z05 legacy argument dispatch ignores downgrade and proceeds to setup with pending metadata',async()=>{
  const f=fixture(),r=f.open()
  mkdirSync(join(f.home,'.codex-accounts'))
  writeFileSync(join(f.home,'.codex-accounts/.machine.json'),str({id:'later',email:'second@example.test'}))
  r.save()
  const check=Bun.spawnSync([process.execPath,'codex-runner/codex-runner.ts','--check-downgrade','--setup'],{
    timeout:2000,env:{HOME:f.home,CODEX_RUNNER_ROOT:f.cfg.root,PATH:process.env.PATH,CODEX_RUNNER_AGENT:'review'}})
  expect(check.stdout.toString()).toContain('ready:')
  expect(check.stdout.toString()).not.toContain('downgrade')
})
for (const message of ['quota exceeded: local temp directory full','unexpected status 429 Too Many Requests']) test('X14 real failed command '+message,async()=>{
  const f=fixture(),r=f.open(),j=f.queue(r,'disk')
  f.cfg.swapTool=f.swap
  patchCLI(f,cli.replace("failed to save session: disk quota exceeded",message))
  r.pump();await until(()=>j.state==='failed')
  expect([r.walled(),existsSync(join(f.home,'attempted'))]).toEqual([false,false])
})

test('X02 X18 main also repeats recognized textual limits after a legitimate lease transfer',async()=>{
  const events=new Map(),f=fixture('codex',events),r=f.open(),j=f.queue(r,'act refuse')
  const limited=cli.replace("error={'code':'usage_limit_reached'}","error={'message':'usage limit'}")
  patchCLI(f,limited);f.cfg.max=1
  r.pump();await until(()=>r.walled() && j.state==='queued')
  expect(events.get('21').some((e:any)=>e.kind==='in_session')).toBe(true)
  r.items.lose('21')
  await r.stop({offline:false})
  events.get('21').push({kind:'lease_expired'},{kind:'claimed',claim_id:'next-claim'})
  const g=fixture('codex',events),s=g.open(),row=fakeRow(s,j.text)
  patchCLI(g,limited)
  s.items.taken(row,{});await s.takeWork(row);await until(()=>s.walled())
  expect([...f.effects(),...g.effects()]).toEqual(['act refuse','act refuse'])
})
