// Python drives the concurrent appends. Use the application's reader for
// every database so the persistent-WAL test also covers the verification.
import type { Database } from 'bun:sqlite'
import { isDeepStrictEqual as equal } from 'node:util'
import { databaseId, verifiedBlock, type Block } from '../lanes-gzip.ts'
import { openState } from '../lanes-store.ts'

const tables = (db: Database) => db.query<{name:string},[]>(
  "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(row => row.name)
const quote = (name: string) => '"'+name.replaceAll('"','""')+'"'

function compare(a: Database, b: Database) {
  // The two independent imports must have distinct identities. Verify their
  // binding to every member before comparing the deterministic catalog fields.
  if (databaseId(a) === databaseId(b)) throw Error('duplicate database identity')
  for (const db of [a,b]) {
    for (const block of db.query<Block,[]>('SELECT * FROM blocks').iterate()) verifiedBlock(db,block)
  }
  const names = tables(a)
  if (!equal(names,tables(b))) throw Error('table list mismatch')
  let total = 0, differences = 0
  for (const name of names) {
    const keys = a.query<{name:string},[string]>('SELECT name FROM pragma_table_info(?) WHERE pk>0 ORDER BY pk')
      .all(name).map(row => quote(row.name))
    const columns = name === 'state_identity' ? 'singleton' : '*'
    const sql = 'SELECT '+columns+' FROM '+quote(name)+' ORDER BY '+(keys.join(',') || 'rowid')
    using left = a.prepare(sql).safeIntegers(true)
    using right = b.prepare(sql).safeIntegers(true)
    const l = left.iterate(), r = right.iterate()
    let count = 0, bad = 0
    for (;;) {
      const x = l.next(), y = r.next()
      if (x.done && y.done) break
      count++
      if (x.done || y.done || !equal(x.value,y.value)) bad++
    }
    total += count
    differences += bad
    console.log(name,count,bad)
  }
  console.log('total',total,'differences',differences)
  if (differences) process.exitCode = 1
}

const [command,path,arg] = process.argv.slice(2)
if (!path || !arg || !['pending','compare'].includes(command!)) throw Error('expected pending <db> <offset> or compare <db> <reference>')
using db = openState(path,true)
if (command === 'pending') {
  const mark = db.query<{identity:string},[]>('SELECT identity FROM migration').get()
  if (mark?.identity.split(':')[2] !== arg) throw Error('wrong pending offset')
  console.log('staged',db.query<{seq:number},[]>("SELECT seq FROM sqlite_sequence WHERE name='transitions'").get()?.seq ?? 0)
} else {
  using reference = openState(arg,true)
  compare(db,reference)
}
