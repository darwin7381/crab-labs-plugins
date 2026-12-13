import { Database } from 'bun:sqlite'
const db = new Database(':memory:')
db.exec('CREATE TABLE t(a INTEGER)')
for (let i = 0; i < 10; i++) db.query('INSERT INTO t VALUES(?)').run(i)
const sql = 'SELECT a FROM t ORDER BY rowid'
const outer = db.query(sql).iterate()
const seen: number[] = []
let i = 0
try {
  for (const r of outer as any) {
    seen.push((r as any).a)
    if (i++ === 3) { const inner = [...db.query(sql).iterate()].map((x: any) => x.a); console.log('inner', inner.join(',')) }
  }
} catch (e) { console.log('THROW', String(e)) }
console.log('outer saw', seen.join(','))
console.log('same stmt object:', db.query(sql) === db.query(sql))
