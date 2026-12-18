// Measure dispatch through the real startup drain. No external spool or network.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(),'reminder-drain-'))
process.env.LANES_DIR = join(root,'.lanes')
const L = await import('../lanes.ts')
try {
  L.lanesInit({role:'tg', agent:'test', workspaceDir:root, stateDir:root, transcriptDir:root, log:()=>{}} as any)
  const j = L.__journal(), db = j['store']!.db
  const add = db.query('INSERT INTO pending_items(event,payload) VALUES(?,?)')
  const item = {kind:'self',refs:[],body:{format:'markdown',text:'x'.repeat(2048)}}
  const size = 5000, samples = 100
  db.transaction(()=>{
    for (let n=0;n<size;n++) add.run(String(n),JSON.stringify({key:'k'+n,item}))
  }).immediate()
  const begin = performance.now()
  for (let i=0;i<samples;i++) j.flushItems(()=>{throw Error('unexpected delivery')},'missing')
  const start = performance.now(), missMs = (start-begin)/samples
  let count = 0, end = 0
  const timer = new Promise<number>(resolve=>setTimeout(()=>resolve(performance.now()-start),0))
  L.useItemReceiver({mode:{active:true}} as any,{
    rejectedSelfCreates:()=>[],
    recordItemWrite(w:any) {
      if (w.key !== 'k'+count++) throw Error('unexpected order')
      if (count===size) end = performance.now()
    }
  } as any)
  const first = count, timerMs = await timer
  while (count<size && performance.now()-start<10000) await Bun.sleep(5)
  if (count!==size || db.query('SELECT 1 FROM pending_items LIMIT 1').get()) throw Error('incomplete drain')
  console.log(JSON.stringify({missMs,first,timerMs,lastWriteMs:end-start,count}))
} finally {
  L.useItemReceiver(undefined)
  await L.stopLanes()
  rmSync(root,{recursive:true,force:true})
}
