import type { Database } from 'bun:sqlite'
import { closeSync, existsSync, fsyncSync, fstatSync, ftruncateSync, mkdirSync, openSync, readSync, writeFileSync } from 'node:fs'
import { gzipSync, gunzipSync } from 'node:zlib'
import { dirname, join } from 'node:path'
import type { Row } from './lanes-state.ts'
import { headers, messageRefs, openState, databasePath, type Change } from './lanes-store.ts'

export const archiveSchema = `
  CREATE TABLE blocks(block INTEGER PRIMARY KEY, month TEXT NOT NULL, start INTEGER NOT NULL, bytes INTEGER NOT NULL,
    first_seq INTEGER, last_seq INTEGER, UNIQUE(month,start));
  CREATE TABLE block_keys(kind TEXT, key TEXT, block INTEGER REFERENCES blocks, PRIMARY KEY(kind,key,block)) WITHOUT ROWID;
`
type Block = { block: number; month: string; start: number; bytes: number; first_seq: number; last_seq: number }
type Transition = { seq: number; ts: string; rec: string; id: string; state: string; fields: string }
type Entry = { seq: number; change: Change } | { row: Row }
type Filter = { record?: [string,string]; registration?: boolean; gen?: string; message?: string; at?: string; reverse?: boolean }

function path(db: Database, month: string) {
  if (!/^\d{4}-\d{2}$/.test(month)) throw Error('invalid archive month')
  return join(dirname(db.filename), 'archive', 'transitions-' + month + '.jsonl.gz')
}
function readBlock(db: Database, b: Block): Entry[] {
  const fd = openSync(path(db,b.month), 'r')
  const data = Buffer.allocUnsafe(b.bytes)
  try {
    for (let pos = 0; pos < data.length;) {
      const n = readSync(fd, data, pos, data.length-pos, b.start+pos)
      if (!n) throw Error('short archive block ' + b.block)
      pos += n
    }
  } finally { closeSync(fd) }
  return gunzipSync(data).toString().trimEnd().split('\n').map(s => JSON.parse(s))
}

// During a multi-row scan decode the same gzip member just once.
export function archivedRow(db: Database, block: number, n: number, previous?: Map<number, Row>): Row {
  const rows = previous ?? new Map<number, Row>()
  if (!rows.has(n)) {
    const b = db.query<Block,[number]>('SELECT * FROM blocks WHERE block=?').get(block)
    if (!b) throw Error('missing row archive block')
    rows.clear()
    for (const entry of readBlock(db,b)) if ('row' in entry) rows.set(entry.row.n,entry.row)
  }
  const row = rows.get(n)
  if (!row) throw Error('missing archived row')
  return row
}

function change({ts,rec,id,state,fields}: Transition): Change {
  return { ts,rec,id,state,...JSON.parse(fields) }
}
function* keys(c: Change): Generator<[string,string]> {
  yield [c.rec,c.id]
  if (c.rec === 'main' && c.pid != null) yield ['registration','']
  if (c.rec === 'msg' && typeof c.gen === 'string') yield ['gen',c.gen]
  if (c.rec === 'msg' || c.rec === 'run') for (const ref of messageRefs(c)) yield ['message',ref]
}

function append(db: Database, month: string, entries: Entry[]) {
  const file = path(db,month)
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const start = db.query<{end:number},[string]>('SELECT start+bytes AS end FROM blocks WHERE month=? ORDER BY start DESC LIMIT 1').get(month)?.end ?? 0
  const data = gzipSync(entries.map(e => JSON.stringify(e)+'\n').join(''))
  const fd = openSync(file, 'a+', 0o600)
  try {
    const size = fstatSync(fd).size
    if (size < start) throw Error('truncated archive')
    // SQLite commits only after fsync. A failed transaction can leave an
    // unreferenced tail but can never invalidate an earlier reader's bytes.
    if (size > start) ftruncateSync(fd,start)
    writeFileSync(fd,data)
    fsyncSync(fd)
  } finally { closeSync(fd) }
  if (!start) for (const dir of [dirname(file),dirname(db.filename)]) {
    const fd = openSync(dir,'r')
    try { fsyncSync(fd) } finally { closeSync(fd) }
  }
  const seqs = entries.flatMap(e => 'seq' in e ? [e.seq] : [])
  const block = db.query('INSERT INTO blocks(month,start,bytes,first_seq,last_seq) VALUES(?,?,?,?,?)')
    .run(month,start,data.length,seqs[0] ?? null,seqs.at(-1) ?? null).lastInsertRowid
  for (const entry of entries) {
    if ('row' in entry) {
      db.query(`INSERT INTO archived SELECT ${headers},? FROM rows WHERE n=?`).run(block,entry.row.n)
      db.query('DELETE FROM rows WHERE n=?').run(entry.row.n)
    } else {
      for (const [kind,key] of keys(entry.change)) db.query('INSERT OR IGNORE INTO block_keys VALUES(?,?,?)').run(kind,key,block)
      db.query('DELETE FROM message_refs WHERE seq=?').run(entry.seq)
      db.query('DELETE FROM transitions WHERE seq=?').run(entry.seq)
    }
  }
}

export function expire(db: Database, now = Date.now(), days = Number(process.env.LANES_STATE_RETENTION_DAYS ?? 30), limit = 256) {
  if (!(days > 0 && Number.isFinite(days)) || !Number.isSafeInteger(limit) || limit <= 0) throw Error('invalid state retention')
  const cutoff = now - days * 86400_000
  return db.transaction(() => {
    const groups = new Map<string,Entry[]>()
    let rows = 0, transitions = 0, bytes = 0
    const add = (ts: string, entry: Entry) => {
      const month = new Date(ts).toISOString().slice(0,7)
      if (!groups.has(month)) groups.set(month,[])
      groups.get(month)!.push(entry)
    }
    // Bound both record count and uncompressed bytes. One large record
    // must still make progress. Preserve sequence order across clock jumps.
    for (const r of db.query<Transition,[string,number]>(`SELECT * FROM transitions WHERE ts<? AND ts!=''
      ORDER BY ts,seq LIMIT ?`).iterate(new Date(cutoff).toISOString(),limit)) {
      add(r.ts,{ seq:r.seq, change:change(r) })
      transitions++
      if ((bytes += Buffer.byteLength(r.fields)) >= 1024*1024) break
    }
    bytes = 0
    for (const r of db.query<any,[number,number]>('SELECT * FROM rows WHERE terminal=1 AND ms<? ORDER BY ms,n LIMIT ?').iterate(cutoff,limit)) {
      const { ts,rec,id,state,n,created,version } = r
      add(ts,{ row:{ ts,rec,id,state,n,created,version,...JSON.parse(r.fields) } })
      rows++
      if ((bytes += Buffer.byteLength(r.fields)) >= 1024*1024) break
    }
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
          yield { seq:next.value.seq, change:change(next.value) }
          next = live.next()
        }
      }
      if (!b) break
      for (const entry of readBlock(db,b)) if ('seq' in entry && (!f.at || entry.change.ts<=f.at)
        && (!key || Array.from(keys(entry.change)).some(([k,v]) => key![0]===k && key![1]===v))) pending.push(entry)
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
  } finally { db.exec('ROLLBACK'); db.close() }
}
