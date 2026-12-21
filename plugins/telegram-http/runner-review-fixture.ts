// Independent R1–R20, using only local fixtures and in-memory requests.
import { afterEach, test, expect } from 'bun:test'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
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
    if name=='probes': return
    with (root / name).open('a') as f: print(what,file=f)
if agy and a[-1]=='-p=Reply with the single word OK.':
    log('probes','agy')
    emit(event='result',result={'status':'SUCCESS','response':'OK'})
    sys.exit()
if '--ephemeral' in a:
    model = (Path(os.environ['CODEX_HOME'])/'config.toml').read_text()
    log('probes',model)
    if 'blocked' in model or 'blocked' in a or any((p/'.codex'/'config.toml').exists() for p in Path.cwd().parents):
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
if not again:
    if agy:
        history = root/'.gemini'/'antigravity'/'conversations'/'thread.pb'
        history.parent.mkdir(parents=True,exist_ok=True)
        history.write_text('thread')
    else:
        history = Path(os.environ['CODEX_HOME'])/'sessions'/'rollout-thread.jsonl'
        history.parent.mkdir(parents=True,exist_ok=True)
        history.write_text(json.dumps({'type':'session_meta','payload':{'id':'thread','cwd':str(Path.cwd())}})+'\n')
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
function mockLogin(email:string) {
  return str({tokens:{id_token:'fake.'+Buffer.from(str({email})).toString('base64url')+'.fixture',access_token:'a',refresh_token:'b'}})
}
function fixture(engine='codex', events=new Map<string,any[]>()) {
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
    mkdirSync(cfg.childHome,{recursive:true,mode:0o700})
    login = join(cfg.codexHome,'auth.json')
    writeFileSync(login,mockLogin('first@example.test'),{mode:0o600})
    writeFileSync(join(cfg.codexHome,'auth.lock'),'',{mode:0o600})
    writeFileSync(join(cfg.codexHome,'config.toml'),'model = "free"')
  }
  cfg.take = true
  cfg.log = (_:string,m:string) => {
    if (m==='independent probe started') appendFileSync(join(home,'probes'),(cfg.codexHome ? readFileSync(join(cfg.codexHome,'config.toml'),'utf8') : 'agy')+'\n')
  }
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
      if (method==='PUT' && path.endsWith('/report')) {
        const id=path.split('/').at(-2)!
        events.set(id,[...events.get(id)??[],{kind:body.outcome,note:body.note,claim_id:body.claim_id}])
      }
      if (method === 'GET' && path.startsWith('/v1/items/')) {
        const id=path.split('/').at(-1)!
        return {status:200,json:{as_of:iso(),data:{id,events:events.get(id)??[],state:'claimed',member:'review',claim:{
          id:r.items.rec(id)?.claim,connector:r.take.connector,expires_at:far}}}}
      }
      if (method === 'GET' && path.startsWith('/v1/calls/')) return {status:200,json:{data:{state:'running',events:[]}}}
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
    switchLogin: () => writeFileSync(login,mockLogin('second@example.test')),
    journal:join(cfg.stateDir,'state.json'), runs:()=>lines(join(home,'runs')).map(x=>JSON.parse(x)),
    effects:()=>lines(join(home,'effects'))}
}

export { runners, lines, str, nd, iso, far, until, cli, fixture, mockLogin }
