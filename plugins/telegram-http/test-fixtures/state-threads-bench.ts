import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LaneArchive } from '../lanes-archive.ts'

for (const count of [5000,10000,20000]) {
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
