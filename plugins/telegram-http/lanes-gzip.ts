import type { Database } from 'bun:sqlite'
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { gzipSync, gunzipSync } from 'node:zlib'
import { dirname, join, resolve } from 'node:path'
import type { Row } from './lanes-state.ts'
import type { Change } from './lanes-store.ts'

export type Block = { block:number; month:string; start:number; bytes:number; first_seq:number; last_seq:number; sha256:string }
export type Entry = { seq:number; change:Change } | { row:Row; ordinal?:number }
type Key = Pick<Row,'n'|'rec'|'id'>
export function databaseId(db:Database) {
  const id = db.query<{uuid:string},[]>('SELECT uuid FROM state_identity WHERE singleton=1').get()?.uuid
  if (!id || !/^[a-f0-9]{32}$/.test(id)) throw Error('invalid state.db identity')
  return id
}
// A pending import and the running database must never append to the same files.
export function archiveDir(path: string) {
  return /(?:\.pending|\.import-[0-9a-f-]{36})$/.test(path) ? path+'.archive' : join(dirname(path),'archive')
}
export function archivePath(db: Database, month: string) {
  if (!/^\d{4}-\d{2}$/.test(month)) throw Error('invalid archive month')
  return join(archiveDir(db.filename), 'transitions-' + month + '.jsonl.gz')
}

// RFC 1952 FEXTRA, LS subfield: 16-byte database ID, seven ASCII month
// bytes and a 32-byte SHA-256. Ordinary gzip readers still see plain JSONL.
// Hash the fixed header and compressed body/trailer, excluding the extension
// itself. Check all extension bytes independently against the SQL catalog.
const fixed = 10, extra = 61
function extension(db:Database, month:string, digest:Buffer) {
  return Buffer.concat([Buffer.from([59,0,76,83,55,0]), Buffer.from(databaseId(db),'hex'), Buffer.from(month), digest])
}
function hash(header:Buffer, body:Buffer) {
  return createHash('sha256').update(header).update(body).digest()
}
export function encodeBlock(db:Database, month:string, entries:Entry[]) {
  const gzip = gzipSync(entries.map(e=>JSON.stringify(e)+'\n').join(''))
  if (gzip[3] !== 0) throw Error('unexpected gzip flags')
  gzip[3] = 4
  const header = gzip.subarray(0,fixed), body = gzip.subarray(fixed)
  const digest = hash(header,body)
  return {sha256:digest.toString('hex'),data:Buffer.concat([header,extension(db,month,digest),body])}
}

// A lookup on a separate, query-only connection can be the first place
// the running router discovers damage. Notify only the owner of this store.
const failures = new Map<string,(e:Error)=>void>()
export function onArchiveFailure(db:Database, handler:(e:Error)=>void) {
  const path = resolve(db.filename)
  failures.set(path,handler)
  return () => { if (failures.get(path) === handler) failures.delete(path) }
}
export function corrupt(db:Database, message:string):never {
  const e = Error('state archive '+message)
  failures.get(resolve(db.filename))?.(e)
  throw e
}

// No committed block yet. Only a failed first append with the matching
// LS prefix may be truncated. A crash can leave part of that header.
export function verifyFirstAppend(db:Database, month:string, fd:number, size:number) {
  const binding = extension(db,month,Buffer.alloc(0))
  const prefix = Buffer.alloc(Math.min(size,fixed+binding.length))
  if (readSync(fd,prefix,0,prefix.length,0) !== prefix.length ||
      !prefix.subarray(0,4).equals(Buffer.from([31,139,8,4]).subarray(0,size)) ||
      !prefix.subarray(fixed).equals(binding.subarray(0,Math.max(0,size-fixed))))
    corrupt(db,'unrecognized uncommitted member for '+month)
}

export function verifiedBlock(db:Database,b:Block) {
  try {
    const data = Buffer.allocUnsafe(b.bytes)
    const fd = openSync(archivePath(db,b.month),'r')
    try {
      for (let pos=0; pos<data.length;) {
        const n = readSync(fd,data,pos,data.length-pos,b.start+pos)
        if (!n) throw Error('short read')
        pos += n
      }
    } finally { closeSync(fd) }
    const digest = hash(data.subarray(0,fixed),data.subarray(fixed+extra))
    if (data[3] !== 4 || digest.toString('hex') !== b.sha256 ||
        !data.subarray(fixed,fixed+extra).equals(extension(db,b.month,digest))) throw Error('identity or checksum mismatch')
    return data
  } catch { return corrupt(db,'missing or invalid block '+b.block+' for '+b.month) }
}

export function readBlock(db:Database,b:Block):Entry[] {
  const data = verifiedBlock(db,b)
  try { return gunzipSync(data).toString().trimEnd().split('\n').map(s=>JSON.parse(s)) }
  catch { return corrupt(db,'cannot decode block '+b.block) }
}

export function checkRow(db:Database,key:Key,entry:Extract<Entry,{row:Row}>) {
  if (key.rec !== entry.row.rec || key.id !== entry.row.id || key.n !== (entry.ordinal ?? entry.row.n))
    corrupt(db,'row does not match catalog')
}

// Keep at most one decoded member per connection, and one per nested scan.
// A file replacement or in-place change invalidates even a warm point lookup.
export type BlockCache = { block?:number; stamp?:string; month?:string; rows:Map<number,Extract<Entry,{row:Row}>> }
const point = new WeakMap<Database,BlockCache>()
function stamp(db:Database,month:string) {
  try {
    const st = statSync(archivePath(db,month),{bigint:true})
    return [st.dev,st.ino,st.size,st.mtimeNs,st.ctimeNs].join(':')
  } catch { return corrupt(db,'missing month '+month) }
}
export function archivedRow(db:Database, key:Key, block:number, scan?:BlockCache):Row {
  let cache = scan ?? point.get(db)
  if (!cache) { cache = {rows:new Map()}; point.set(db,cache) }
  if (cache.block !== block || cache.stamp !== stamp(db,cache.month!)) {
    const b = db.query<Block,[number]>('SELECT * FROM blocks WHERE block=?').get(block)
    if (!b) return corrupt(db,'missing row block')
    const before = stamp(db,b.month)
    const entries = readBlock(db,b)
    cache.rows.clear()
    for (const entry of entries) if ('row' in entry) cache.rows.set(entry.ordinal ?? entry.row.n,entry)
    cache.block = block
    cache.month = b.month
    cache.stamp = before
  }
  const entry = cache.rows.get(key.n)
  if (!entry) return corrupt(db,'missing row')
  checkRow(db,key,entry)
  // Never let a caller mutate the cached source of a later write.
  return scan ? entry.row : structuredClone(entry.row)
}
