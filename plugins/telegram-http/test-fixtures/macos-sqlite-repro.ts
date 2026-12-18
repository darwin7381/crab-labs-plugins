// Run with Bun on either platform. Only the last probe uses the application
// connection policy. The first probes deliberately exercise native defaults.
import { constants, Database } from 'bun:sqlite'
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import schema from '../lanes-schema.sql' with { type: 'text' }
import { openState } from '../lanes-store.ts'

const root = mkdtempSync(join(tmpdir(),'macos-sqlite-'))
function sidecars(path: string) {
  const size = (suffix: string) => statSync(path+suffix,{throwIfNoEntry:false})?.size ?? null
  return {walBytes:size('-wal'), shmBytes:size('-shm')}
}

function checkpoint(persist: 'default' | 0 | 1) {
  const path = join(root,persist+'.db')
  const db = new Database(path,{create:true})
  try {
    if (persist === 'default') {
      const {sqlite} = db.query<{sqlite:string},[]>('SELECT sqlite_version() AS sqlite').get()!
      console.log({platform:process.platform,bun:Bun.version,sqlite})
    }
    db.exec('PRAGMA journal_mode=WAL; BEGIN IMMEDIATE;\n'+schema+'\nCOMMIT')
    const status = db.query<{busy:number;log:number;checkpointed:number},[]>('PRAGMA wal_checkpoint(TRUNCATE)').get()!
    console.log('TRUNCATE', {persist,...status})
    if (status.busy !== 0 || status.log !== 0 || status.checkpointed !== 0) throw Error('incomplete checkpoint')
    if (persist !== 'default') {
      const rc = db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL,persist)
      if (rc !== 0) throw Error('PERSIST_WAL failed with code '+rc)
    }
  } finally { db.close() }
  console.log('after close (null means absent)', {persist,...sidecars(path)})
  return path
}

function nativeReader(path: string) {
  console.log('before SQLite READONLY',sidecars(path))
  try {
    const db = new Database(path,{readonly:true})
    try { console.log('SQLite READONLY',db.query('SELECT count(*) AS rows FROM meta').get()) }
    finally { db.close() }
  } catch (error) {
    // Expected on macOS when both sidecars are missing.
    console.log('SQLite READONLY',String(error))
  }
}

try {
  checkpoint('default')
  const persistent = checkpoint(1)
  const clean = checkpoint(0)
  // A native Linux reader may itself leave sidecars. Start both readers
  // from separate copies of the same truncated, closed main file.
  const bare = join(root,'bare.db'), fixed = join(root,'fixed.db')
  copyFileSync(clean,bare)
  copyFileSync(clean,fixed)
  nativeReader(persistent)
  nativeReader(bare)

  console.log('before openState(true)',sidecars(fixed))
  const db = openState(fixed,true)
  try {
    const queryOnly = db.query<{query_only:number},[]>('PRAGMA query_only').get()!.query_only
    let writeBlocked = false
    try { db.exec('DELETE FROM meta') } catch (error) {
      writeBlocked = (error as NodeJS.ErrnoException).code === 'SQLITE_READONLY'
      console.log('write attempt',String(error))
    }
    const rows = db.query<{n:number},[]>('SELECT count(*) AS n FROM meta').get()!.n
    console.log('openState(true)',{queryOnly,writeBlocked,rows})
    if (queryOnly !== 1 || !writeBlocked || rows !== 1) process.exitCode = 1
  } finally { db.close(true) }

  const missing = join(root,'missing.db')
  try { openState(missing,true).close(); process.exitCode = 1 }
  catch (error) { console.log('missing database',String(error)) }
  console.log({createdMissing:existsSync(missing)})
  if (existsSync(missing)) process.exitCode = 1
} finally { rmSync(root,{recursive:true,force:true}) }
