import { Database } from 'bun:sqlite'
const w = new Database(process.argv[2]!)
if (process.argv[3] === 'init') { w.exec('CREATE TABLE IF NOT EXISTS cursor(ino TEXT, bytes INTEGER); CREATE TABLE IF NOT EXISTS lane(id TEXT, last TEXT)'); for (let i = 0; i < 5; i++) w.query('INSERT INTO lane VALUES(?,?)').run('l' + i, '2026-12-14'); process.exit(0) }
Bun.sleepSync(400)
const t = Date.now()
try { w.transaction(() => { w.exec('DELETE FROM cursor'); w.query('INSERT INTO cursor VALUES(?,?)').run('x', 1) }).immediate(); console.log('writer commit ok after', Date.now() - t, 'ms') }
catch (e) { console.log('writer commit THREW after', Date.now() - t, 'ms:', String(e)) }
