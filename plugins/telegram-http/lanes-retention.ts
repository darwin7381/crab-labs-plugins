import { stateObject } from './lanes-sqlite.ts'
import type { Database } from 'bun:sqlite'
import { closeSync, existsSync, fsyncSync, fstatSync, ftruncateSync, mkdirSync, openSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { headers, messageRefs, openState, databasePath, type Change } from './lanes-store.ts'

import { archiveEvidence } from './lanes-call-evidence.ts'
import { decode } from './lanes-queries.ts'
import { archivePath, corrupt, encodeBlock, readBlock, verifiedBlock, verifyFirstAppend, type Block, type Entry } from './lanes-gzip.ts'
type Transition = { seq: number; ts: string; rec: string; id: string; state: string; fields: string }
type Filter = { record?: [string,string]; registration?: boolean; gen?: string; prompt?: string; message?: string; at?: string; reverse?: boolean }

function change(db:Database,{ts,rec,id,state,fields}: Transition): Change {
  return { ts,rec,id,state,...stateObject(db,fields) }
}
function* keys(c: Change): Generator<[string,string]> {
  yield [c.rec,c.id]
  if (c.rec === 'main' && c.pid != null) yield ['registration','']
  if (c.rec === 'msg' && typeof c.gen === 'string') yield ['gen',c.gen]
  if (c.rec === 'msg' && typeof c.prompt_id === 'string') yield ['prompt',c.prompt_id]
  if (c.rec === 'msg' || c.rec === 'run') for (const ref of messageRefs(c)) yield ['message',ref]
}

// Apply the selected predicate directly. Computing unrelated message refs
// for every record in a member makes a point lookup depend on body size.
function matches(c:Change,f:Filter) {
  if (f.at && c.ts>f.at) return false
  if (f.record) return c.rec===f.record[0] && c.id===f.record[1]
  if (f.registration) return c.rec==='main' && c.pid!=null
  if (f.gen!==undefined) return c.rec==='msg' && c.gen===f.gen
  if (f.prompt!==undefined) return c.rec==='msg' && c.prompt_id===f.prompt
  if (f.message!==undefined) return (c.rec==='msg' || c.rec==='run') && messageRefs(c).has(f.message)
  return true
}

function append(db: Database, month: string, entries: Entry[]) {
  const file = archivePath(db,month)
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const start = db.query<{ end:number },[string]>('SELECT end FROM archive_files WHERE month=?').get(month)!.end
  const {data,sha256} = encodeBlock(db,month,entries)
  if (start) {
    if (!existsSync(file)) corrupt(db,'missing archive')
    const last = db.query<Block,[string]>('SELECT * FROM blocks WHERE month=? ORDER BY start DESC LIMIT 1').get(month)
    if (!last || last.start+last.bytes!==start) corrupt(db,'invalid archive boundary')
    verifiedBlock(db,last)
  }
  const fd = openSync(file, 'a+', 0o600)
  try {
    const size = fstatSync(fd).size
    if (size < start) corrupt(db,'truncated archive')
    // SQLite commits only after fsync. A failed transaction can leave an
    // unreferenced tail but can never invalidate an earlier reader's bytes.
    if (size > start) {
      if (!start) verifyFirstAppend(db,month,fd,size)
      ftruncateSync(fd,start)
    }
    writeFileSync(fd,data)
    fsyncSync(fd)
  } finally { closeSync(fd) }
  if (!start) for (const dir of [dirname(file),dirname(db.filename)]) {
    const fd = openSync(dir,'r')
    try { fsyncSync(fd) } finally { closeSync(fd) }
  }
  db.query('UPDATE archive_files SET end=? WHERE month=?').run(start + data.length, month)
  const seqs = entries.flatMap(e => 'seq' in e ? [e.seq] : [])
  const block = db.query('INSERT INTO blocks(month,start,bytes,first_seq,last_seq,sha256) VALUES(?,?,?,?,?,?)')
    .run(month,start,data.length,seqs[0] ?? null,seqs.at(-1) ?? null,sha256).lastInsertRowid
  for (const entry of entries) {
    if ('row' in entry) {
      db.query(`INSERT INTO archived SELECT ${headers},? FROM rows WHERE n=?`).run(block,entry.ordinal ?? entry.row.n)
      db.query('DELETE FROM rows WHERE n=?').run(entry.ordinal ?? entry.row.n)
    } else {
      archiveEvidence(db,entry.seq,entry.change)
      for (const [kind,key] of keys(entry.change)) db.query('INSERT OR IGNORE INTO block_keys VALUES(?,?,?)').run(kind,key,block)
      db.query('DELETE FROM message_refs WHERE seq=?').run(entry.seq)
      db.query('DELETE FROM transitions WHERE seq=?').run(entry.seq)
    }
  }
}

export function expire(db: Database, now = Date.now(), days = Number(process.env.LANES_STATE_RETENTION_DAYS ?? 30), limit = 256) {
  if (!(days > 0 && Number.isFinite(days)) || !Number.isSafeInteger(limit) || limit <= 0) throw Error('invalid state retention')
  const cutoff = now - days * 86400_000
  const groups = new Map<string,Entry[]>()
  let rows = 0, transitions = 0, bytes = 0
  const add = (ts: string, entry: Entry) => {
    const month = new Date(ts).toISOString().slice(0,7)
    if (!groups.has(month)) groups.set(month,[])
    groups.get(month)!.push(entry)
  }
  // Bound both record count and uncompressed bytes. One large record
  // must still make progress. Preserve sequence order across clock jumps.
  for (const r of db.query<Transition,[number,number]>(`SELECT * FROM transitions WHERE ms<?
    ORDER BY ms,seq LIMIT ?`).iterate(cutoff,limit)) {
    add(r.ts,{ seq:r.seq, change:change(db,r) })
    transitions++
    if ((bytes += Buffer.byteLength(r.fields)) >= 1024*1024) break
  }
  bytes = 0
  for (const r of db.query<any,[number,number]>('SELECT * FROM rows WHERE terminal=1 AND ms<? ORDER BY ms,n LIMIT ?').iterate(cutoff,limit)) {
    const row = decode(db,r)
    add(r.ts,row.n === r.n ? {row} : {row,ordinal:r.n})
    rows++
    if ((bytes += Buffer.byteLength(r.fields)) >= 1024*1024) break
  }
  if (!groups.size) return { rows, transitions }
  // Only this thread writes. Reserve new files durably before the first
  // append, so a crash on the very first member is also retryable. Never
  // truncate an unrelated archive found next to a new/restored database.
  for (const month of groups.keys()) {
    if (db.query('SELECT 1 FROM archive_files WHERE month=?').get(month)) continue
    if (existsSync(archivePath(db, month))) corrupt(db,'archive has no matching state catalog')
    db.query('INSERT INTO archive_files VALUES(?,0)').run(month)
  }
  return db.transaction(() => {
    for (const [month, entries] of groups) {
      entries.sort((a,b) => ('seq' in a ? a.seq : Infinity) - ('seq' in b ? b.seq : Infinity))
      append(db,month,entries)
    }
    return { transitions,rows }
  }).immediate()
}

// Merge gzip members and live changes by commit sequence. A time filter
// alone cannot determine the order, even within one registration.
export function* history(db: Database, f: Filter = {}): Generator<{seq:number; change:Change}> {
  const desc = f.reverse ? ' DESC' : '', compare = (a:number,b:number) => f.reverse ? b-a : a-b
  const args: string[] = [], conditions: string[] = []
  let key: [string,string] | undefined
  if (f.record) { key = f.record; conditions.push('rec=? AND id=?'); args.push(...key) }
  else if (f.registration) { key = ['registration','']; conditions.push('registration=1') }
  else if (f.gen !== undefined) { key = ['gen',f.gen]; conditions.push('gen=?'); args.push(f.gen) }
  else if (f.prompt !== undefined) {
    key = ['prompt',f.prompt]
    conditions.push("rec='msg' AND json_extract(fields,'$.prompt_id')=?")
    args.push(f.prompt)
  }
  else if (f.message !== undefined) {
    key = ['message',f.message]; conditions.push('seq IN (SELECT seq FROM message_refs WHERE ref=?)'); args.push(f.message)
  }
  if (f.at) { conditions.push('ts<=?'); args.push(f.at) }
  const stmt = db.prepare<Transition,string[]>('SELECT * FROM transitions' +
    (conditions.length ? ' WHERE '+conditions.join(' AND ') : '') + ' ORDER BY seq'+desc)
  try {
    const live = stmt.iterate(...args)
    let next = live.next()
    const blocks = db.query<Block,string[]>('SELECT * FROM blocks WHERE first_seq IS NOT NULL' +
      (key ? ' AND block IN (SELECT block FROM block_keys WHERE kind=? AND key=?)' : '') +
      ' ORDER BY '+(f.reverse ? 'last_seq DESC' : 'first_seq')).all(...(key ?? []))
    const pending: {seq:number;change:Change}[] = []
    for (const b of [...blocks, null]) {
      const boundary = b ? f.reverse ? b.last_seq : b.first_seq : f.reverse ? -Infinity : Infinity
      while (!next.done || pending.length) {
        const last = pending.at(-1)
        if (last && (next.done || compare(last.seq,next.value.seq)<0)) {
          if (compare(last.seq,boundary)>=0) break
          yield pending.pop()!
        } else if (!next.done) {
          if (compare(next.value.seq,boundary)>=0) break
          yield { seq:next.value.seq, change:change(db,next.value) }
          next = live.next()
        }
      }
      if (!b) break
      for (const entry of readBlock(db,b)) if ('seq' in entry && matches(entry.change,f)) pending.push(entry)
      pending.sort((a,b) => compare(b.seq,a.seq))
    }
  } finally { stmt.finalize() }
}

export function* stateChanges(file: string, filter: Filter = {}) {
  const path = databasePath(file)
  if (!existsSync(path)) return
  const db = openState(path,true)
  try {
    db.exec('BEGIN')
    for (const entry of history(db,filter)) yield entry.change
  } finally {
    try { if (db.inTransaction) db.exec('ROLLBACK') } finally { db.close() }
  }
}
