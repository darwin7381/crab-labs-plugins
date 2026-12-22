// Synthetic input only. Each step has its own process so import memory is
// excluded from daemon RSS. Invoke once per sample, from the plugin directory.
import { appendFileSync, closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const [step,root] = process.argv.slice(2)
if (step === 'boot') {
  process.env.GENESIS_LANES = '1'
  process.env.LANES_DIR = root
  const L = await import('../lanes.ts')
  const before = process.memoryUsage().rss
  const start = performance.now()
  const timer = new Promise<number>(resolve=>setTimeout(()=>resolve(performance.now()-start),0))
  L.lanesInit({role:'tg',workspaceDir:root,stateDir:root,transcriptDir:root,agent:'test',log:(level:string,msg:string)=>console.error(level,msg)} as any)
  const init = performance.now()-start
  if (!L.LANES_ON || L.lanesStartup) throw Error('boot failed')
  const timerMs = await timer
  const peak = process.resourceUsage().maxRSS / 1024
  const db = L.__journal()['store']?.db
  const indexed = db?.query('SELECT (SELECT count(*) FROM life)+(SELECT count(*) FROM ledger)+(SELECT count(*) FROM route) AS n').get()
  if (db && indexed?.n !== 319415) throw Error('incomplete history')
  console.log(JSON.stringify({init,timerMs,peakMiB:peak,deltaMiB:peak-before/1048576,indexed}))
  await L.stopLanes?.()
  process.exit(0)
} else {
  const dir = mkdtempSync(join(tmpdir(),'history-boot-'))
  process.env.LANES_DIR = dir
  function run(...args:string[]) {
    const r = Bun.spawnSync([process.execPath,'--no-env-file',...args],{env:process.env,stdout:'inherit',stderr:'inherit'})
    if (!r.success) throw Error('benchmark child failed')
  }
  try {
    const state = join(dir,'lanes'), input = join(state,'state.jsonl'), db = join(state,'state.db')
    mkdirSync(state)
    writeFileSync(input,'{"rec":"event","state":"closed","id":"e","ts":"2026-12-18T00:00:00Z"}\n')
    let rows = 0
    for (const [name,old,live] of [['ledger',48,8],['lanes',18,6],['routing',13,4]] as const) {
      for (const [size,suffix] of [[old,'.20261217'],[live,'']] as const) {
        const fd = openSync(join(dir,name+suffix+'.jsonl'),'w')
        let bytes = size*1048576, count = Math.round(bytes*319412/(99*1048576))
        if (name==='routing' && !suffix) count = 319412-rows
        try {
          while (count) {
            const width = Math.floor(bytes/count--)
            const record = JSON.stringify({ts:'2026-12-17T00:00:00Z',lane:'l'+(rows%200),event:'e'+rows,kind:name==='lanes'?'closed':'action',rule:'peer',text:'note',refs:{btcc_msg_id:++rows}})
            writeSync(fd,record.padEnd(width-1)+'\n')
            bytes -= width
          }
        } finally { closeSync(fd) }
      }
    }
    if (step !== 'legacy') {
      run('lanes-store.ts','import',input,db)
      for (const name of ['lanes','ledger','routing'])
        appendFileSync(join(dir,name+'.jsonl'),'{"lane":"tail","kind":"closed","rule":"tail","text":"tail"}\n')
      run('lanes-store.ts','catch-up',input,db)
    }
    run(import.meta.path,'boot',dir)
  } finally { rmSync(dir,{recursive:true,force:true}) }
}
