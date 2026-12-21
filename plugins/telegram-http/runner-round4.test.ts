import {test, expect} from 'bun:test'
import {join} from 'node:path'
import {existsSync, writeFileSync, readFileSync, mkdirSync, rmdirSync, unlinkSync, chmodSync, closeSync} from 'node:fs'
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
test('X15 daemon without tmux can consume same-name runner during Claude staleness',()=>{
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
