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

