// Exercise the actual SQL prepared by messages(), including legacy mail-N keys.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LaneHistory, readLedger } from '../lanes-history.ts'
import { MessageTool } from '../message-tool.ts'

export function messagePlan(h:LaneHistory) {
  const db = h['db'], prepare = db.prepare, plan:string[] = []
  db.prepare = function(sql:string,...rest:any[]) {
    if (/^SELECT .* FROM ledger\b/i.test(sql)) {
      const stmt = prepare.call(db,'EXPLAIN QUERY PLAN '+sql)
      try { plan.push(...stmt.all(...Array(stmt.paramsCount).fill('17')).map((r:any)=>r.detail)) }
      finally { stmt.finalize() }
    }
    return prepare.call(db,sql,...rest)
  } as typeof db.prepare
  try { for (const _ of h.messages('17')) break }
  finally { db.prepare = prepare }
  return plan
}

async function median(fn:()=>void | Promise<void>) {
  const times:number[] = []
  for (let i=-2;i<7;i++) {
    const start = performance.now()
    await fn()
    if (i>=0) times.push(performance.now()-start)
  }
  return +times.sort((a,b)=>a-b)[3]!.toFixed(4)
}

if (import.meta.main) {
  const root = mkdtempSync(join(tmpdir(),'message-bench-'))
  const h = new LaneHistory(root)
  try {
    for (let segment=0;segment<4;segment++) {
      const rows:string[] = []
      for (let i=1;i<=50000;i++) rows.push(JSON.stringify({ts:'2026-12-18T00:00:00Z',kind:'action',lane:'main',
        text:'send_to_agent(call) → peer：hello',refs:{btcc_msg_id:segment*50000+i,line:'call'}})+'\n')
      writeFileSync(join(root,segment===3?'ledger.jsonl':`ledger.2026120${segment+1}.jsonl`),rows.join(''))
    }
    h.sync('ledger')
    const tool = new MessageTool('me',root,root,root)
    tool.remember('call',17,'peer','me','cached')
    console.log(h['db'].query('SELECT sqlite_version() version,count(*) n FROM ledger').get(),messagePlan(h))
    const messages = await median(()=>{assert.equal([...h.messages('17')].length,1)})
    const ledger = await median(()=>{assert.equal([...readLedger(root,h.path,'17')].length,1)})
    const call = await median(async()=>{assert((await tool.call({id:17})).endsWith('cached'))})
    console.log({messages,ledger,call})
  } finally { h.close(); rmSync(root,{recursive:true,force:true}) }
}
