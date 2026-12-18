import { test, expect } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Journal } from './lanes-state.ts'

test('tg stays up with MCP and inject when lanes cannot load', async () => {
  const root = mkdtempSync(join(tmpdir(),'boot-')), state = join(root,'tg'), dir = join(state,'lanes')
  mkdirSync(dir,{recursive:true})
  writeFileSync(join(dir,'state.db'),'corrupt'.repeat(100))
  const socket = Bun.listen({hostname:'127.0.0.1',port:0,socket:{data(){}}})
  const port = String(socket.port)
  socket.stop(true)
  const child = Bun.spawn([process.execPath,'--no-env-file','--no-install','server.ts'],{
    cwd:import.meta.dir,stdout:'ignore',stderr:'ignore',env:{
      PATH:process.env.PATH,HOME:root,TMPDIR:root,TELEGRAM_HTTP_PORT:port,TELEGRAM_STATE_DIR:state,
      AGENT_WORKSPACE_DIR:root,GENESIS_LANES:'1',LANES_AGENT:'test',ONSEN_BASE:'http://127.0.0.1:1',
      ONSEN_RECORD:'0',HUB_SYNC:'0',CRAB_LABS_PLUGINS_ENV:'/dev/null',GIT_ALLOW_PROTOCOL:'file',
    }})
  const base = 'http://127.0.0.1:'+port
  try {
    let health:any
    for (let i=0;i<150 && child.exitCode===null;i++) {
      health = await fetch(base+'/healthz').then(r=>r.json()).catch(()=>null)
      if (health?.pid === child.pid) break
      await Bun.sleep(50)
    }
    expect(health?.ok).toBe(true)
    expect(health.lanes_on).toBe(false)
    expect(readFileSync(join(state,'server.log'),'utf8')).toMatch(/\[error\].*lanes disabled.*database/i)
    const post = (path:string,body:object) => fetch(base+path,{method:'POST',headers:{'content-type':'application/json',accept:'application/json, text/event-stream'},body:JSON.stringify(body)})
    const init = await post('/mcp',{jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'boot',version:'1'}}})
    expect(init.ok).toBe(true)
    expect((await post('/inject',{text:'fixture',from:'test'})).ok).toBe(true)
  } finally {
    child.kill('SIGKILL')
    await child.exited
    rmSync(root,{recursive:true,force:true})
  }
},15000)

test('conflict, unsupported schema and missing database disable only lanes and invoke the ops alert callback', async () => {
  const root = mkdtempSync(join(tmpdir(),'disabled-'))
  const previous = process.env.LANES_DIR
  process.env.LANES_DIR = root
  const L = await import('./lanes.ts?disabled')
  try {
    for (const cause of ['conflict','schema','missing']) {
      const stateDir = join(root,cause), path = join(stateDir,'lanes/state.db')
      const j = new Journal(path)
      j.load()
      if (cause==='schema') j['store']!.db.exec('PRAGMA user_version=99')
      j.close()
      if (cause==='missing') rmSync(path)
      if (cause!=='schema') writeFileSync(join(stateDir,'lanes/state.jsonl'+(cause==='missing'?'.imported':'')),'{}')
      const alerts:string[] = [], errors:string[] = []
      L.lanesInit({role:'tg',workspaceDir:root,stateDir,log(level:string,m:string){if (level==='error') errors.push(m)},
        stateAlert:(m:string)=>alerts.push(m)} as any)
      expect(L.LANES_ON).toBe(false)
      expect(alerts).toHaveLength(1)
      expect(errors).toEqual(alerts)
      expect(alerts[0]).toContain(({conflict:'state.db and state.jsonl',schema:'unsupported state schema',missing:'missing state.db'} as any)[cause])
    }
  } finally {
    if (previous==null) delete process.env.LANES_DIR
    else process.env.LANES_DIR = previous
    rmSync(root,{recursive:true,force:true})
  }
})

test('pre-version database boot reports rebuilding and resumes lane-dependent startup only when projections are ready', async () => {
  const root = mkdtempSync(join(tmpdir(),'rebuild-')), file = join(root,'lanes/state.db')
  const before = process.env.LANES_DIR, enabled = process.env.GENESIS_LANES
  process.env.LANES_DIR = root
  process.env.GENESIS_LANES = '1'
  const L = await import('./lanes.ts?projection-boot')
  try {
    const j = new Journal(file,()=>0)
    j.write('event','e','closed',{waits:[{mail_id:12}]})
    j.expire()
    j['store']!.db.exec(`DROP TABLE waiting_events;
      ALTER TABLE meta DROP COLUMN projection_version;
      ALTER TABLE meta DROP COLUMN projection_target;
      ALTER TABLE meta DROP COLUMN projection_cursor`)
    j.close()
    L.lanesInit({role:'tg',workspaceDir:root,transcriptDir:root,agent:'test',log(){}} as any)
    expect(L.lanesStartup).toBe('rebuilding')
    expect(L.LANES_ON).toBe(false)
    await L.lanesReady
    expect(L.LANES_ON).toBe(true)
    expect(L.__journal().rows('event',undefined,'waiting')).toHaveLength(1)
  } finally {
    L.__journal()?.close()
    for (const [key,value] of [['LANES_DIR',before],['GENESIS_LANES',enabled]] as const)
      if (value == null) delete process.env[key]
      else process.env[key] = value
    rmSync(root,{recursive:true,force:true})
  }
})
