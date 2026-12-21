// Test driver, copied next to the runner in the disposable tree.
import {configFromEnv,CodexRunner,lock} from './codex-runner/codex-runner.ts'
import {exclusive} from './codex-runner/locks.ts'
import {join} from 'node:path'
import {mkdirSync, writeFileSync} from 'node:fs'
const root=process.env.HOME!
const cfg:any=configFromEnv()
cfg.log=()=>{};cfg.tmuxBin=null;cfg.adoptPollMs=15
mkdirSync(cfg.stateDir,{recursive:true})
if (!lock(cfg.stateDir) || exclusive(join(cfg.codexHome,'.runner-owner.lock'))===null) process.exit(31)
const r:any=new CodexRunner(cfg)
r.obs.update=()=>{}
r.onsen.req=async (m:string,p:string,b:any)=>{
  if(process.env.TEST_STAGE==='before' && p.startsWith('/v1/calls/') && m==='GET' && r.state.jobs[0]?.pid) {
    writeFileSync(join(root,'waiting'),'')
    await Bun.sleep(8000)
  }
  if(p.includes('/items?')) return {status:409,json:{error:{code:'not_take_member'}}}
  return {status:200,json:{data:{state:'running',recipient:'review',events:[]},results:[{seq:1}]}}
}
r.onsen.upload=async()=>({status:200,json:{data:{id:'stub'}}})
if (!r.state.jobs.length) {
  r.state.seq=1
  r.state.jobs.push({id:'j1',state:'queued',key:'k',kind:'peer_call',source:'call',caller:'caller',call_id:'1',
    text:'original',attachments:[],received_at:new Date().toISOString()})
  r.save()
} else r.recover()
r.pump()
const start=Date.now()
while (Date.now()-start<8500) {
  if(['held','done','failed'].includes(r.state.jobs[0].state)){
    await r.stop({offline:false})
    process.exit(0)
  }
  await Bun.sleep(10)
}
process.exit(23)
