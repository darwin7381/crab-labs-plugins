// Compare the writer's startup probes with a full quick_check on the same
// offline import. No daemon, no delivery, and no source rows in the output.
import { copyFileSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { checkState } from '../lanes-sqlite.ts'
import { importState, openState } from '../lanes-store.ts'

const [source, scratch, date] = process.argv.slice(2)
const now = date === undefined ? Date.now() : Date.parse(date)
if (!source || !scratch || !Number.isFinite(now))
  throw Error('expected source, scratch directory and optional ISO expiry date')
const root = mkdtempSync(join(resolve(scratch),'boot-check-'))
try {
  const input = join(root,'state.jsonl'), path = join(root,'state.db')
  copyFileSync(source,input)
  const {count} = importState(input,path,()=>{},now)
  function counts() {
    using db = openState(path,true)
    return db.query<{tables:number;blocks:number;evidence:number;gzipBytes:number},[]>(`SELECT (SELECT count(*) FROM sqlite_schema WHERE type='table' AND rootpage>0) tables,
      (SELECT count(*) FROM blocks) blocks, (SELECT count(*) FROM archive_evidence) evidence,
      (SELECT coalesce(sum(end),0) FROM archive_files) gzipBytes`).get()
  }
  function measure(full:boolean) {
    const samples:number[] = []
    for (let i=0;i<(full ? 3 : 11);i++) {
      using db = openState(path,true)
      const start = performance.now()
      if (!full) checkState(db)
      else if (db.query<{quick_check:string},[]>('PRAGMA quick_check(1)').get()?.quick_check !== 'ok')
        throw Error('quick_check failed')
      samples.push(+(performance.now()-start).toFixed(3))
    }
    return samples
  }
  console.log(JSON.stringify({count,bytes:statSync(path).size,...counts(),probeMs:measure(false),fullMs:measure(true)}))
} catch {
  // An importer error may contain source text.
  process.exitCode = 1
} finally { rmSync(root,{recursive:true,force:true}) }
