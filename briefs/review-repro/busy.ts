import { Database } from 'bun:sqlite'
const w = new Database('busy.sqlite')
w.exec('CREATE TABLE IF NOT EXISTS cursor(ino TEXT, bytes INTEGER); CREATE TABLE IF NOT EXISTS lane(id TEXT, last TEXT)')
for (let i = 0; i < 5; i++) w.query('INSERT INTO lane VALUES(?,?)').run('l' + i, '2026-12-14')
const r = new Database('busy.sqlite', { readonly: true })
const it = r.query('SELECT id FROM lane WHERE last>=?').iterate('2026-01-01')
it.next() // reader now holds SHARED, like recentArchivedLanes mid-loop
try { w.transaction(() => { w.exec('DELETE FROM cursor'); w.query('INSERT INTO cursor VALUES(?,?)').run('x', 1) }).immediate(); console.log('writer commit ok') }
catch (e) { console.log('writer commit THREW:', String(e)) }
it.return?.()
