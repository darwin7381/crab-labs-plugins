// Standalone child. Count all gzip members, including repeated and nested lookups.
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const root = mkdtempSync(join(tmpdir(),'review3-'))
const zlib = require('node:zlib'), unzip = zlib.gunzipSync
let reads = 0
zlib.gunzipSync = (...args:any[]) => { reads++; return unzip(...args) }
const { Journal } = await import('../lanes-state.ts')
const { createMain } = await import('../lanes-main.ts')
const [metric, size] = process.argv.slice(2)
const count = Number(size ?? 4), file = join(root,'state.db'), src = join(root,'input.jsonl')
const j = new Journal(file)
const time = (n:number) => new Date(n*1000).toISOString()
const claim = {event:'e',item:'i',call:'424',claim:'c'}
try {
  const body = 'x'.repeat(2048)
  for (let b=0;b<count;b++) {
    const rows = Array.from({length:256},(_,i) => {
      const id = String(b*256+i), ts = time(b+1)
      if (metric === 'waiting') return {ts,rec:'msg',id,state:'done',body,
        ...(!i && {resume_claim:{waiting:true},onsen_items:[{kind:'resume',onsen_item_id:id}]})}
      if (!i) return {ts,rec:'main',id:'g',state:'in_turn',prompt_id:'p'+b,body,
        ...((!b || metric==='early') && {pid:1}), ...(metric==='early' && {peer_claims:[claim]})}
      if (metric==='early' && i===1 && !b) return {ts,rec:'event',id:'e',state:'closed',from:'peer',btcc_msg_id:'8888',body,
        onsen_items:[{kind:'call',onsen_item_id:'i'}]}
      return {ts,rec:'msg',id,state:'done',gen:'g',prompt_id:i===2?'p'+b:'other',body}
    })
    appendFileSync(src,rows.map(r=>JSON.stringify(r)+'\n').join(''))
  }
  j.load()
  const store = j['store']!
  store.import(src)
  while (j.expire().transitions) {}
  const blocks = (store.db.query('SELECT count(*) n FROM blocks').get() as any).n
  const main = createMain({journal:j,agent:'me',log(){},takingItems:()=>true,
    itemReceiver:()=>({mode:{active:true},claims:{blocked:()=>false}})} as any)
  main.initMain()
  Bun.gc(true)
  const rss = process.memoryUsage().rss
  const samples = []
  for (let i=0;i<3;i++) {
    reads=0
    const start = performance.now()
    if (metric === 'waiting') await main.tick()
    else {
      const b = metric==='early'?0:count-1
      const past = Journal.peerTurn(file,time(b+1),'')
      if (past.lastMain?.prompt_id!=='p'+b || metric==='early' && past.get('event','e')?.from!=='peer')
        throw Error('wrong turn')
    }
    samples.push({ms:performance.now()-start,reads,rssMiB:(process.memoryUsage().rss-rss)/1048576})
  }
  await main.stop()
  console.log(JSON.stringify({metric,blocks,samples}))
} finally { j.close(); rmSync(root,{recursive:true,force:true}) }
