// Paired inbox lookup during real append/sync windows. Use --count separately
// so instrumenting JSON.parse doesn't affect the latency measurement.
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rotateJournal } from '../journal-files.ts'
import { LaneHistory } from '../lanes-history.ts'
import { discoverInboxState } from '../lanes-store.ts'
import { MessageTool } from '../message-tool.ts'

const id = 'ho-17', original = '只可在測試區，正式環境先停。', update = '補充：改為下午執行'
const row = (text:string, handoff = false) => JSON.stringify({ts:'2026-12-01T00:00:00.000Z',lane:'one',
  kind:handoff?'escalation':'fyi',text,refs:handoff?{handoff:id}:null})+'\n'
const limit = 8 * 1024 * 1024
const filler = (bytes:number) => row('x'.repeat(bytes-Buffer.byteLength(row(''))))
function segment(last:string) {
  const space = limit-1-Buffer.byteLength(last)
  return filler(176).repeat(Math.floor(space/176)-1)+filler(176+space%176)+last
}

async function append(dir:string) {
  mkdirSync(dir)
  const file = join(dir,'ledger.jsonl')
  writeFileSync(join(dir,'ledger.20261201.jsonl'),segment(filler(176)))
  writeFileSync(file,segment(row(original,true)))
  rotateJournal(file,Buffer.byteLength(row(update,true)),limit,new Date('2026-12-02'))
  appendFileSync(file,row(update,true))
  const h = new LaneHistory(dir)
  try {
    h.sync('ledger')
    assert.equal(h['db'].query<{n:number},[]>('SELECT count(*) n FROM ledger').get()?.n,95325)
    writeFileSync(join(dir,'ready'),'')
    while (!existsSync(join(dir,'start'))) await Bun.sleep(1)
    for (let i=0;i<120;i++) {
      await Bun.sleep(35)
      appendFileSync(file,row('append '+i))
      h.sync('ledger')
    }
  } finally { h.close() }
}

async function measure(count:boolean) {
  const root = mkdtempSync(join(tmpdir(),'handoff-')), dir = join(root,'fixture')
  const writer = Bun.spawn([process.execPath,'--no-env-file','--no-install',import.meta.path,'--writer',dir],{stderr:'inherit'})
  const parse = JSON.parse
  try {
    while (!existsSync(join(dir,'ready')) && writer.exitCode===null) await Bun.sleep(5)
    assert.equal(writer.exitCode,null)
    process.env.CHANNEL_INBOX_ONLY = '1'
    process.env.LANES_TG_STATE_DIR = dir
    const errors:string[] = []
    await discoverInboxState(0,'me',message=>errors.push(message))
    const tool = new MessageTool('me',dir,dir,dir)
    const expected = 'one → me｜handoff｜2026-12-01T00:00:00.000Z｜ho-17\n'+original+'\n\n'+update
    assert.equal(await tool.call({id}),expected)
    let parsed = 0, lag = 0, maxRows = 0
    if (count) JSON.parse = (text,reviver)=>{
      const r = parse(text,reviver)
      if (r?.lane==='one') parsed++
      return r
    }
    const times:number[] = []
    writeFileSync(join(dir,'start'),'')
    while (writer.exitCode===null) {
      parsed = 0
      const start = performance.now()
      const result = await tool.call({id})
      times.push(performance.now()-start)
      assert.equal(result,expected)
      if (parsed>2) lag++
      maxRows = Math.max(maxRows,parsed)
      await Bun.sleep(10)
    }
    assert.equal(await writer.exited,0)
    assert.deepEqual(errors,[])
    times.sort((a,b)=>a-b)
    const metrics = count ? {lag,maxRows} : {median:times[times.length>>1],max:times.at(-1),over50:times.filter(t=>t>50).length}
    console.log(JSON.stringify({wal:process.env.LANES_TEST_PERSIST_WAL,queries:times.length,...metrics}))
  } finally {
    JSON.parse = parse
    if (writer.exitCode===null) writer.kill()
    await writer.exited
    rmSync(root,{recursive:true,force:true})
  }
}

if (import.meta.main) {
  if (process.argv[2]==='--writer') await append(process.argv[3]!)
  else await measure(process.argv.includes('--count'))
}
