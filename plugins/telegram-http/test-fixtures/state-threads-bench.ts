import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LaneArchive, type SavedThread } from '../lanes-archive.ts'
import type { Lane } from '../lanes.ts'

// With "peer", exercise the main-send lookup including the archived JSONL
// and a real startup. No external clients or user data are involved.
if (process.argv[2] === 'peer') {
  const dir = mkdtempSync(join(tmpdir(),'peer-thread-')), count = 20000
  process.env.GENESIS_LANES = '1'
  process.env.LANES_DIR = dir
  const L = await import('../lanes.ts')
  try {
    const archive = new LaneArchive(dir)
    const threads = new Map<string,SavedThread>()
    const rows:Lane[] = Array.from({length:count},(_,i)=>{
      const id = 'agent.worker.'+i, thread = 't'+(i*7919 % count), last = new Date(1700000000000+i).toISOString()
      threads.set(id,{value:{id:thread,lane:id,peer:'peer',hops:2,tokens:7,created:last,last,state:'open'}})
      return {id,kind:'worker',n:i,session_id:'s',thread,status:'idle',created:last,last,transcript:'log',runs:2,tokens_in:0,tokens_out:0}
    })
    try { archive.append(rows,threads) } finally { archive.close() }
    L.lanesInit({role:'tg',workspaceDir:dir,stateDir:dir,transcriptDir:dir,agent:'test',log:()=>{}} as any)
    const times = []
    for (let run=0;run<3;run++) {
      const start = performance.now()
      const hit = L.peerThread('peer')
      times.push(performance.now()-start)
      if (hit.from !== 'peer-thread' || hit.thread !== rows.at(-1)!.thread) throw Error('wrong thread')
    }
    console.log(JSON.stringify({count,peerMs:times,median:times.slice().sort((a,b)=>a-b)[1]}))
  } finally {
    await L.stopLanes?.()
    rmSync(dir,{recursive:true,force:true})
  }
} else for (const count of [5000,10000,20000]) {
  const dir = mkdtempSync(join(tmpdir(),'threads-')), archive = new LaneArchive(dir)
  try {
    const db = archive['db']
    db.transaction(()=>{
      const insert = db.query('INSERT INTO thread(id,peer,lane,state) VALUES(?,?,?,?)')
      for (let i=0;i<count;i++) insert.run('t'+(i*7919 % count),'peer','l'+i,'open')
    })()
    const times = []
    for (let run=0;run<3;run++) {
      const start = performance.now()
      let seen = 0
      for (const _ of archive.threads('peer')) seen++
      times.push(performance.now()-start)
      if (seen !== count) throw Error('wrong count')
    }
    console.log(JSON.stringify({count,median:times.sort((a,b)=>a-b)[1]}))
  } finally { archive.close(); rmSync(dir,{recursive:true,force:true}) }
}
