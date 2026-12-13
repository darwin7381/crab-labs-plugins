import { Database } from 'bun:sqlite'
const r = new Database(process.argv[2]!, { readonly: true })
const it = r.query('SELECT id FROM lane WHERE last>=?').iterate('2026-01-01')
it.next(); console.log('reader holding'); Bun.sleepSync(1500); it.return?.(); console.log('reader done')
