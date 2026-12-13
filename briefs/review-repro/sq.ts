import { Database } from 'bun:sqlite'
const db = new Database(':memory:')
db.exec('CREATE TABLE t(a TEXT, b INTEGER)')
for (const v of [undefined, true, {x:1}, [1]] as any[]) {
  try { db.query('INSERT INTO t VALUES(?,?)').run('x', v); console.log('ok', JSON.stringify(v), db.query('SELECT b, typeof(b) AS ty FROM t ORDER BY rowid DESC LIMIT 1').get()) } catch (e) { console.log('THROW', String(v), String(e)) }
}
