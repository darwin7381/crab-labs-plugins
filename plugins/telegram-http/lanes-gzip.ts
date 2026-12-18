import type { Database } from 'bun:sqlite'
import { closeSync, openSync, readSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { dirname, join } from 'node:path'
import type { Row } from './lanes-state.ts'
import type { Change } from './lanes-store.ts'

export type Block = { block: number; month: string; start: number; bytes: number; first_seq: number; last_seq: number }
export type Entry = { seq: number; change: Change } | { row: Row; ordinal?:number }
// A pending import and the running database must never append to the same files.
export function archiveDir(path: string) {
  return /(?:\.pending|\.import-[0-9a-f-]{36})$/.test(path) ? path+'.archive' : join(dirname(path),'archive')
}
export function archivePath(db: Database, month: string) {
  if (!/^\d{4}-\d{2}$/.test(month)) throw Error('invalid archive month')
  return join(archiveDir(db.filename), 'transitions-' + month + '.jsonl.gz')
}
export function readBlock(db: Database, b: Block): Entry[] {
  const fd = openSync(archivePath(db,b.month), 'r')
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
export type BlockCache = { block?: number; rows: Map<number, Row> }
export function archivedRow(db: Database, block: number, n: number, cache: BlockCache = {rows:new Map()}): Row {
  const { rows } = cache
  if (cache.block !== block) {
    const b = db.query<Block,[number]>('SELECT * FROM blocks WHERE block=?').get(block)
    if (!b) throw Error('missing row archive block')
    rows.clear()
    for (const entry of readBlock(db,b)) if ('row' in entry) rows.set(entry.ordinal ?? entry.row.n,entry.row)
    cache.block = block
  }
  const row = rows.get(n)
  if (!row) throw Error('missing archived row')
  return row
}
