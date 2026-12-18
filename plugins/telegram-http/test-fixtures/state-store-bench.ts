// Offline only. Start with an empty synthetic workspace. Never run recovery,
// timers, external calls or process discovery against the supplied snapshot.
import { copyFileSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { stageImport, catchUpState } from '../lanes-store.ts'

const [source,scratch,date] = process.argv.slice(2)
let phase = 'arguments'
let root: string | undefined, journal: import('../lanes-state.ts').Journal | undefined
try {
  if (!source || !scratch) throw Error('expected source and scratch directory')
  const now = date === undefined ? Date.now() : Date.parse(date)
  if (!Number.isFinite(now)) throw Error('invalid date')
  phase = 'create workspace'
  root = mkdtempSync(join(resolve(scratch), 'bench-'))
  const db = join(root,'state.db'), input = join(root,'state.jsonl')
  Object.assign(process.env,{ HOME:root,TMPDIR:root,CLAUDE_CONFIG_DIR:root,LANES_DIR:join(root,'.lanes'),
    GENESIS_LANES:'1',GENESIS_LOGOS_URL:'',LANES_CLAUDE_BIN:'/nonexistent', TYPESAFE_KEY_FILE:'/dev/null' })
  globalThis.fetch = (()=>{ throw Error('offline') }) as any
  phase = 'initialize empty workspace'
  const L = await import('../lanes.ts')
  globalThis.setInterval = globalThis.setTimeout = (() => ({unref(){}})) as any
  L.lanesInit({workspaceDir:root,stateDir:root,role:'tg',transcriptDir:root,agent:'bench',log(){}} as any)
  if (L.lanesStartup) throw Error('empty workspace failed to start')
  const j = journal = L.__journal()
  await L.stopLanes()
  phase = 'copy snapshot'
  copyFileSync(source,input)
  phase = 'stage import'
  const start = performance.now()
  stageImport(input,db,()=>{},now)
  const staged = performance.now()
  phase = 'catch-up'
  catchUpState(input,db,()=>{})
  console.log({stageMs:staged-start,tailMs:performance.now()-staged,bytes:statSync(db).size})
  phase = 'load journal'
  Object.assign(j,{path:db})
  const count = j.load()
  const sql = j['store']!.db
  phase = 'count rows'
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
  phase = 'batchTick'
  console.log('batchTick',bench(()=>L.batchTick(0)))
  phase = 'Journal.write'
  console.log('Journal.write',bench(i=>j.write('event','synthetic-bench-'+i,'closed',{text:'bench'})))
} catch (error) {
  // Filesystem errors include paths, and a parser may quote a private line.
  // Report the operation and native error code without dumping the input.
  const e = error as NodeJS.ErrnoException
  const reason = e.code || (error instanceof SyntaxError ? 'SyntaxError (input omitted)' : e.message)
  const frame = e.stack?.match(/\/([\w-]+\.ts:\d+:\d+)\)?(?:\n|$)/)?.[1]
  console.error('benchmark failed during ' + phase + ': ' + reason + (frame ? ' at ' + frame : ''))
  process.exitCode = 1
} finally {
  journal?.close()
  if (root) rmSync(root,{recursive:true,force:true})
}
