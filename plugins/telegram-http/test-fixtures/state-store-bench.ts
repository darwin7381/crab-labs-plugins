// Offline only. Start with an empty synthetic workspace. Never run recovery,
// timers, external calls or process discovery against the supplied snapshot.
import { copyFileSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { stageImport, catchUpState } from '../lanes-store.ts'

const [source,scratch,date] = process.argv.slice(2)
const root = mkdtempSync(join(resolve(scratch!), 'bench-'))
const db = join(root,'state.db'), input = join(root,'state.jsonl')
const now = Date.parse(date!)
Object.assign(process.env,{ HOME:root,TMPDIR:root,CLAUDE_CONFIG_DIR:root,LANES_DIR:join(root,'.lanes'),
  GENESIS_LANES:'1',GENESIS_LOGOS_URL:'',LANES_CLAUDE_BIN:'/nonexistent', TYPESAFE_KEY_FILE:'/dev/null' })
globalThis.fetch = (()=>{ throw Error('offline') }) as any
try {
  if (!Number.isFinite(now)) throw Error()
  const L = await import('../lanes.ts')
  globalThis.setInterval = globalThis.setTimeout = (() => ({unref(){}})) as any
  L.lanesInit({workspaceDir:root,stateDir:root,role:'tg',transcriptDir:root,agent:'bench',log(){}} as any)
  const j = L.__journal()
  j.close()
  copyFileSync(source!,input)
  const start = performance.now()
  stageImport(input,db,()=>{},now)
  const staged = performance.now()
  catchUpState(input,db,()=>{})
  console.log({stageMs:staged-start,tailMs:performance.now()-staged,bytes:statSync(db).size})
  Object.assign(j,{path:db})
  const count = j.load()
  const sql = j['store']!.db
  console.log({count,...sql.query(`SELECT (SELECT count(*) FROM archived) archived,
    (SELECT count(*) FROM rows WHERE terminal=1) hotFinished,
    (SELECT count(*) FROM rows WHERE terminal=0) active,
    (SELECT count(*) FROM transitions) hotChanges,
    (SELECT count(*) FROM waiting_events) waiting,
    (SELECT sum(end) FROM archive_files) gzipBytes`).get()!})
  function bench(fn:(i:number)=>void) {
    const times = []
    for (let i=0;i<101;i++) {
      const start = performance.now()
      fn(i)
      times.push(performance.now()-start)
    }
    const firstMs = times[0]
    times.sort((a,b)=>a-b)
    return {firstMs,p50:times[50],p95:times[95]}
  }
  console.log('batchTick',bench(()=>L.batchTick(0)))
  console.log('Journal.write',bench(i=>j.write('event','synthetic-bench-'+i,'closed',{text:'bench'})))
  j.close()
} catch { console.error('benchmark failed'); process.exitCode = 1 }
finally { rmSync(root,{recursive:true,force:true}) }
