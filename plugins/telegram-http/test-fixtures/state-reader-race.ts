// Competing WAL opens only. The second process never takes a writer lease.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Journal } from '../lanes-state.ts'
import { openState } from '../lanes-store.ts'

const path = process.argv[2]
if (path) {
  let reads = 0, refused = 0
  const readerErrors:Record<string,number> = {}
  do {
    try {
      const db = openState(path,true)
      try {
        if ((db.query('PRAGMA query_only').get() as any).query_only !== 1) throw Error('not query_only')
        db.query('SELECT count(*) FROM transitions').get()
      } finally { db.close(true) }
      if (!reads++) writeFileSync(path+'.ready','')
    } catch (e:any) {
      if ((e.errno & 255) !== 5 && !String(e).includes('unsafe state.db file or sidecar')) throw e
      const key = e.code ?? e.message
      readerErrors[key] = (readerErrors[key] ?? 0)+1
      refused++
    }
  } while (!existsSync(path+'.stop'))
  console.log(JSON.stringify({reads,refused,readerErrors}))
} else {
  const dir = mkdtempSync(join(tmpdir(),'reader-race-')), file = join(dir,'state.db')
  openState(file).close(true)
  const reader = Bun.spawn([process.execPath,'--no-env-file',import.meta.path,file],{stdout:'pipe',stderr:'inherit'})
  const errors:Record<string,number> = {}, times:number[] = []
  try {
    const deadline = performance.now()+5000
    while (!existsSync(file+'.ready')) {
      if (reader.exitCode !== null || performance.now()>deadline) throw Error('reader failed to start')
      await Bun.sleep(5)
    }
    for (let i=0; i<300; i++) {
      const j = new Journal(file), start = performance.now()
      try { j.load() }
      catch (e:any) {
        const key = e.code ?? e.message
        errors[key] = (errors[key] ?? 0)+1
      } finally { j.close() }
      times.push(performance.now()-start)
    }
    times.sort((a,b)=>a-b)
    writeFileSync(file+'.stop','')
    if (await reader.exited) throw Error('reader failed')
    console.log(JSON.stringify({opens:times.length,errors,p99:times[296],max:times.at(-1),
      ...JSON.parse(await new Response(reader.stdout).text())}))
    if (Object.keys(errors).length) process.exitCode = 1
  } finally {
    if (reader.exitCode === null) reader.kill()
    await reader.exited
    rmSync(dir,{recursive:true,force:true})
  }
}
