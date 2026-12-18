// Run in a child so the zlib counter, disabled timers and synthetic lane environment
// never leak into other tests. Count real member reads, including nested lookups.
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
const root = mkdtempSync(join(tmpdir(), 'state-hot-'))
Object.assign(process.env, { HOME:root, LANES_DIR:root, GENESIS_LANES:'1', GENESIS_LOGOS_URL:'',
  LANES_CLAUDE_BIN:'/nonexistent', TYPESAFE_KEY_FILE:'/dev/null' })
globalThis.fetch = (() => { throw Error('offline') }) as any
globalThis.setInterval = globalThis.setTimeout = (() => ({unref(){}})) as any
const zlib = require('node:zlib'), unzip = zlib.gunzipSync
let reads = 0
zlib.gunzipSync = (...args:any[]) => { reads++; return unzip(...args) }
const { Journal } = await import('../lanes-state.ts')
const L = await import('../lanes.ts')
const metric = process.argv[2]
try {
  const file = join(root,'lanes/state.db')
  const j = new Journal(file, () => 0)
  j.load()
  const db = j['store']!.db
  const begin = () => { reads = 0; return performance.now() }
  const end = (start:number) => ({ms:performance.now()-start, reads})
  if (metric === 'tick' || metric === 'get') {
    for (let i=0; i<254; i++) {
      const id = String(i)
      j.write('event',id,'closed',{obligations:[{kind:'main',state:i%2?'met':'dropped'}]})
      j.write('msg',id,'queued',{event:id,kind:'peer'})
    }
    j.expire()
    if (metric === 'get') {
      const start = begin()
      for (let i=0; i<254; i++) if (j.get('event',String(i))?.id !== String(i)) throw Error('wrong event')
      console.log(JSON.stringify(end(start)))
    } else {
      const now = Date.now()
      j.write('msg','alarm','queued',{countdown:{start:now,until:now+60000}})
      j.close()
      const start = begin()
      L.lanesInit({workspaceDir:root,stateDir:root,role:'tg',transcriptDir:root,agent:'bench',log(){}} as any)
      const boot = end(start)
      if (L.lanesStartup || L.mainQueueCounts()?.pending !== 0 || !L.__main().countdown()) throw Error('bad boot')
      const tick = begin()
      await L.__main().tick()
      console.log(JSON.stringify({boot, ...end(tick)}))
    }
  } else if (metric === 'prompt') {
    // No ANALYZE. Read the SQL that turnWork actually prepares.
    db.exec(`WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<50000)
      INSERT INTO rows(n,rec,id,state,created,version,ts,terminal,prompt,fields)
      SELECT i,'msg',i,'done','',1,'',1,'p'||i,json_object('text',hex(zeroblob(1024))) FROM ids;
      UPDATE meta SET n=50000,messages=50000,last_message=50000`)
    j.close()
    L.lanesInit({workspaceDir:root,stateDir:root,role:'tg',transcriptDir:root,agent:'bench',log(){}} as any)
    const sql = L.__journal()['store']!.db
    const prepare = sql.prepare.bind(sql)
    let statement = ''
    sql.prepare = ((query:string,...args:any[]) => {
      if (/prompt\s*=/.test(query)) statement=query
      return prepare(query,...args)
    }) as any
    const times:number[] = []
    for (let i=0;i<9;i++) {
      const start = begin()
      if (L.__main().turnWork({id:'g'} as any,'absent').items.length) throw Error('unexpected hit')
      times.push(end(start).ms)
    }
    const plan = sql.query<{detail:string},[]>('EXPLAIN QUERY PLAN '+statement).all().map(r=>r.detail)
    console.log(JSON.stringify({ms:times.sort((a,b)=>a-b)[4],reads,plan}))
  } else if (metric === 'peer') {
    j.write('main','g','in_turn',{pid:7,prompt_id:'p999'})
    for (let i=0;i<1000;i++) j.write('msg',String(i),'done',{prompt_id:'p'+i,gen:'g'})
    while (j.expire().transitions) {}
    const blocks = (db.query('SELECT count(*) n FROM blocks').get() as any).n
    const start = begin()
    const state = Journal.peerTurn(file,'2025-01-01','').lastMain?.state
    console.log(JSON.stringify({...end(start),state,blocks}))
  } else throw Error('unknown metric')
  j.close()
  L.__journal()?.close()
} finally { rmSync(root,{recursive:true,force:true}) }
