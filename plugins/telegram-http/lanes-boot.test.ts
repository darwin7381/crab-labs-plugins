import { test, expect } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startBotApiMock } from './test-fixtures/tg-bot-api-mock.ts'
import { startTgDaemon, until, type TgDaemon } from './test-fixtures/tg-daemon.ts'
import { Journal } from './lanes-state.ts'

test('tg keeps polling, sends an ops alert and serves MCP and inject when lanes cannot load', async () => {
  const root = mkdtempSync(join(tmpdir(),'boot-')), state = join(root,'tg'), dir = join(state,'lanes')
  mkdirSync(dir,{recursive:true})
  writeFileSync(join(dir,'state.db'),'corrupt'.repeat(100))
  const api = startBotApiMock({},{pollHoldMs:300})
  let d: TgDaemon | undefined
  try {
    d = await startTgDaemon(api,root,123456,{TELEGRAM_STATE_DIR:state,ROAMER_MODE:'1',
      SYSTEM_ALERT_FORWARD:'1',ONSEN_RECORD:'0',ONSEN_BASE:'http://127.0.0.1:1',TMPDIR:root})
    const base = 'http://127.0.0.1:'+d.port
    const health = await fetch(base+'/healthz').then(r=>r.json()) as any
    expect(health).toMatchObject({ok:true,lanes_on:false,lanes_state:'failed',polling:true,state_dir:state})
    expect(d.log()).toMatch(/\[error\].*lanes disabled.*database/i)
    expect(await until(()=>api.of('sendMessage').some(c=>String(c.body.text).includes('lanes disabled')),4000)).toBe(true)
    expect((await (await d.client()).listTools()).tools.length).toBeGreaterThan(0)
    const inject = await fetch(base+'/inject',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({text:'fixture',from:'test'})})
    expect(inject.ok).toBe(true)
    expect(api.polls.length).toBeGreaterThan(0)
  } finally {
    await d?.stop()
    api.stop()
    rmSync(root,{recursive:true,force:true})
  }
},30000)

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

test('review3 3 a runtime reader failure reaches the real healthz and alerts once', async () => {
  const root = mkdtempSync(join(tmpdir(),'runtime-fault-')), state = join(root,'tg')
  const api = startBotApiMock({},{pollHoldMs:300})
  let d:TgDaemon|undefined
  try {
    const preload = join(root,'reader.ts'), signal = join(root,'fault')
    writeFileSync(preload,`
      import {existsSync} from 'node:fs'
      const timer = setInterval(async()=>{
        if (!existsSync(${JSON.stringify(signal)})) return
        clearInterval(timer)
        const {LaneStore} = await import(${JSON.stringify(join(import.meta.dir,'lanes-store.ts'))})
        const file = ${JSON.stringify(join(state,'lanes/state.db'))}
        const writer = new LaneStore(file)
        writer.write({rec:'event',id:'bad',state:'closed',ts:new Date().toISOString()})
        writer.db.exec("UPDATE rows SET fields='X' WHERE id='bad'")
        writer.close()
        const reader = new LaneStore(file,true)
        try {
          for (let i=0;i<2;i++) try { reader.get('event','bad') } catch {}
        } finally { reader.close() }
      },25)
    `)
    d = await startTgDaemon(api,root,123456,{TELEGRAM_STATE_DIR:state,ROAMER_MODE:'1',
      SYSTEM_ALERT_FORWARD:'1',ONSEN_RECORD:'0',ONSEN_BASE:'http://127.0.0.1:1',TMPDIR:root},undefined,preload)
    const health = async () => await (await fetch('http://127.0.0.1:'+d!.port+'/healthz')).json() as any
    expect((await health()).lanes_on).toBe(true)
    writeFileSync(signal,'')
    expect(await until(async()=>(await health()).lanes_state==='failed')).toBe(true)
    expect(await health()).toMatchObject({ok:true,lanes_on:false,lanes_state:'failed',polling:true})
    const alerts = ()=>api.of('sendMessage').filter(c=>String(c.body.text).includes('lanes disabled'))
    expect(await until(()=>alerts().length>0)).toBe(true)
    expect(alerts()).toHaveLength(1)
    expect(d.log().match(/\[error\].*lanes disabled/g)).toHaveLength(1)
  } finally {
    await d?.stop()
    api.stop()
    rmSync(root,{recursive:true,force:true})
  }
},30000)

test('review5 1 startup BUSY is fatal without backoff', async () => {
  const root = mkdtempSync(join(tmpdir(),'boot-busy-')), alerts:string[] = []
  const enabled = process.env.GENESIS_LANES
  process.env.GENESIS_LANES = '1'
  const L = await import('./lanes.ts?boot-busy') as typeof import('./lanes.ts')
  const load = Journal.prototype.load
  let attempts = 0
  try {
    Journal.prototype.load = function(...args) {
      if (++attempts <= 2) throw Object.assign(Error('busy'),{code:'SQLITE_BUSY'})
      return load.apply(this,args)
    }
    L.lanesInit({role:'tg',workspaceDir:root,transcriptDir:root,agent:'test',log(){},
      stateAlert:(m:string)=>alerts.push(m)} as any)
    await L.lanesReady
    expect(alerts).toHaveLength(1)
    expect(attempts).toBe(1)
    expect(L.lanesHealth()).toMatchObject({lanes_on:false,lanes_state:'failed'})
  } finally {
    Journal.prototype.load = load
    if (enabled==null) delete process.env.GENESIS_LANES
    else process.env.GENESIS_LANES = enabled
    await L.stopLanes()
    rmSync(root,{recursive:true,force:true})
  }
})

test.skipIf(process.getuid?.()===0)('review5 4 existing 0444 state fails real healthz at boot and alerts once', async () => {
  const root = mkdtempSync(join(tmpdir(),'readonly-')), state = join(root,'tg')
  const j = new Journal(join(state,'lanes/state.db'))
  j.load()
  j.close()
  chmodSync(j.path,0o444)
  const api = startBotApiMock({},{pollHoldMs:300})
  let d:TgDaemon|undefined
  try {
    d = await startTgDaemon(api,root,123456,{TELEGRAM_STATE_DIR:state,ROAMER_MODE:'1',
      SYSTEM_ALERT_FORWARD:'1',ONSEN_RECORD:'0',ONSEN_BASE:'http://127.0.0.1:1',TMPDIR:root})
    const health = await fetch('http://127.0.0.1:'+d.port+'/healthz').then(r=>r.json())
    expect(health).toMatchObject({ok:true,lanes_on:false,lanes_state:'failed',polling:true})
    const alerts = ()=>api.of('sendMessage').filter(c=>/lanes disabled.*readonly/i.test(String(c.body.text)))
    expect(await until(()=>alerts().length>0,4000)).toBe(true)
    expect(alerts()).toHaveLength(1)
  } finally {
    await d?.stop()
    api.stop()
    rmSync(root,{recursive:true,force:true})
  }
},30000)

test('review5 1 a foreign BEGIN IMMEDIATE reaches the live daemon healthz and alerts exactly once', async () => {
  const root = mkdtempSync(join(tmpdir(),'foreign-writer-')), state = join(root,'tg')
  const api = startBotApiMock({},{pollHoldMs:300})
  let d:TgDaemon|undefined
  try {
    const preload = join(root,'attempt.ts'), signal = join(root,'write')
    writeFileSync(preload,`
      import {existsSync} from 'node:fs'
      const timer = setInterval(async()=>{
        if (!existsSync(${JSON.stringify(signal)})) return
        clearInterval(timer)
        const {__journal} = await import(${JSON.stringify(join(import.meta.dir,'lanes.ts'))})
        for (let i=0;i<2;i++) try { __journal().write('msg','test','queued') } catch {}
      },25)
    `)
    d = await startTgDaemon(api,root,123456,{TELEGRAM_STATE_DIR:state,ROAMER_MODE:'1',
      SYSTEM_ALERT_FORWARD:'1',ONSEN_RECORD:'0',ONSEN_BASE:'http://127.0.0.1:1',TMPDIR:root},undefined,preload)
    const health = async () => await (await fetch('http://127.0.0.1:'+d!.port+'/healthz',{signal:AbortSignal.timeout(3000)})).json() as any
    expect((await health()).lanes_on).toBe(true)
    const {Database} = await import('bun:sqlite')
    using external = new Database(join(state,'lanes/state.db'),{readwrite:true,create:false})
    external.exec('BEGIN IMMEDIATE')
    writeFileSync(signal,'')
    expect(await until(async()=>(await health()).lanes_state==='failed',4000)).toBe(true)
    external.exec('ROLLBACK')
    expect(await health()).toMatchObject({ok:true,lanes_on:false,lanes_state:'failed',polling:true})
    const alerts = ()=>api.of('sendMessage').filter(c=>/lanes disabled.*external writer/i.test(String(c.body.text)))
    expect(await until(()=>alerts().length>0,4000)).toBe(true)
    expect(alerts()).toHaveLength(1)
    expect(external.query("SELECT 1 FROM rows WHERE id='test'").get()).toBeNull()
  } finally {
    await d?.stop()
    api.stop()
    rmSync(root,{recursive:true,force:true})
  }
},30000)

test('review5 7 a scheduled main tick rejection is logged and never goes unhandled', () => {
  const root = mkdtempSync(join(tmpdir(),'tick-rejection-'))
  try {
    // Isolate the process rejection handler and timer interception from Bun's test runner.
    const child = Bun.spawnSync([process.execPath,'--no-env-file','-e',`
      process.env.GENESIS_LANES='1'
      const L = await import('./lanes.ts')
      const root = process.argv[1], every = globalThis.setInterval, callbacks = []
      let attempted=0, reported=0, unhandled=0
      process.on('unhandledRejection',()=>unhandled++)
      globalThis.setInterval=(fn,period,...args)=>{
        if (period===5000) callbacks.push(fn)
        return every(fn,period,...args)
      }
      L.lanesInit({role:'tg',agent:'test',stateDir:root,workspaceDir:root,transcriptDir:root,
        log:(_level,msg)=>{ if (msg.includes('synthetic tick rejection')) reported++ }})
      globalThis.setInterval=every
      L.__main().tick=async()=>{ attempted++; throw Error('synthetic tick rejection') }
      for (const fn of callbacks) fn()
      await Bun.sleep(20)
      await L.stopLanes()
      console.log(JSON.stringify({attempted,reported,unhandled}))
    `,root],{cwd:import.meta.dir})
    expect(child.exitCode,child.stderr.toString()).toBe(0)
    expect(JSON.parse(child.stdout.toString())).toEqual({attempted:1,reported:1,unhandled:0})
  } finally { rmSync(root,{recursive:true,force:true}) }
})
