// Archived bodies remain in JSONL. The state database also holds the
// fields used by lists, topic ownership and anchor collision checks.
import { Database } from 'bun:sqlite'
import { closeSync, copyFileSync, existsSync, fstatSync, fsyncSync, openSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { journalLines } from './journal-files.ts'
import { openState, stateHandle, statePath } from './lanes-store.ts'
import type { Sent } from './lanes-threads.ts'
import type { Lane, Thread } from './lanes.ts'

export type LaneSummary = Pick<Lane, 'id' | 'kind' | 'n' | 'thread' | 'status' | 'created' | 'last' | 'runs' | 'tokens_in' | 'topic' | 'title' | 'anchor' | 'closed_at' | 'topic_done'>
export type SavedThread = { value: Thread; sent?: Sent; indexedKey?: string }
type ArchiveRecord = Lane & { archived_thread?: SavedThread }
type ThreadSummary = Pick<Thread, 'id' | 'lane' | 'peer' | 'state' | 'stopped' | 'stopped_at' | 'last' | 'key_kind' | 'alias_of'>
type Offset = { start: number; bytes: number }
const columns = 'id,kind,n,thread,status,last,runs,tokens_in,topic,title,anchor,closed_at,topic_done,created'
const threadColumns = 'id,lane,peer,state,stopped,stopped_at,last,key_kind,alias_of'
const laneFields = columns.split(',') as (keyof LaneSummary)[]
const threadFields = threadColumns.split(',') as (keyof ThreadSummary)[]

function parseRecord(text: string): ArchiveRecord {
  let l: ArchiveRecord
  try { l = JSON.parse(text) } catch { throw Error('invalid lane archive JSON') }
  const scalar = (value: unknown) => value == null || typeof value !== 'object'
  if (!l || typeof l.id !== 'string' || laneFields.some(k => !scalar(l[k])) || !scalar(l.rotated?.at))
    throw Error('invalid lane archive projection')
  if (l.archived_thread) {
    const { value: t, indexedKey } = l.archived_thread
    if (typeof t?.id !== 'string' || threadFields.some(k => !scalar(t[k])) || !scalar(indexedKey))
      throw Error('invalid thread archive projection')
  }
  return l
}

function readRecord(fd: number, ref: Offset): ArchiveRecord {
  if (!Number.isSafeInteger(ref.start) || !Number.isSafeInteger(ref.bytes) || ref.start < 0 || ref.bytes <= 0 ||
      ref.start + ref.bytes > fstatSync(fd).size) throw Error('invalid lane archive offset')
  const buf = Buffer.allocUnsafe(ref.bytes)
  let count = 0
  while (count < buf.length) {
    const n = readSync(fd, buf, count, buf.length - count, ref.start + count)
    if (!n) throw Error('short lane archive record')
    count += n
  }
  return parseRecord(buf.toString())
}

// Children can still be visible for 30 minutes when an operator selects a very
// short retention interval. The inbox daemon only opens the index for reading.
export function* recentArchivedLanes(dir: string, since: string, index = statePath(dir)): Generator<Lane> {
  if (!existsSync(index)) return
  let db: Database | undefined
  try {
    db = openState(index,true)
    if (!existsSync(join(dir,'lanes-archive.jsonl'))) return
    const fd = openSync(join(dir, 'lanes-archive.jsonl'), 'r')
    try {
      const st = fstatSync(fd)
      // Pin offsets and the inode to the same SQLite snapshot during compaction.
      const sql = 'SELECT id,start,bytes FROM lane WHERE last>=? AND (SELECT ino FROM cursor)=?'
      for (const ref of db.query<Offset & { id: string }, [string, string]>(sql).iterate(since, st.dev + ':' + st.ino)) {
        try {
          const { archived_thread, ...lane } = readRecord(fd, ref)
          if (lane.id !== ref.id) throw Error('lane archive index mismatch')
          yield lane
        } catch (e) { console.warn('lanes: skipping archived child at %d: %s', ref.start, e) }
      }
    } finally { closeSync(fd) }
  } catch (e) { console.warn('lanes: recent archive unavailable: %s', e) }
  finally { db?.close() }
}

export class LaneArchive {
  private db: Database
  private release:()=>void
  readonly path: string
  constructor(dir: string, private warn: (message: string) => void = console.warn, path = statePath(dir)) {
    this.path = join(dir, 'lanes-archive.jsonl')
    const handle = stateHandle(path)
    this.db = handle.db
    this.release = handle.close
    try { this.initialize() } catch (e) { this.close(); throw e }
  }
  private initialize() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS cursor(ino TEXT, bytes INTEGER);
      CREATE TABLE IF NOT EXISTS lane(id TEXT PRIMARY KEY,kind TEXT,n INTEGER,thread TEXT,status TEXT,last TEXT,
        runs INTEGER,tokens_in INTEGER,topic INTEGER,title TEXT,anchor TEXT,closed_at TEXT,topic_done TEXT,start INTEGER,bytes INTEGER,created TEXT);
      CREATE INDEX IF NOT EXISTS lane_topic ON lane(topic);
      CREATE INDEX IF NOT EXISTS lane_last ON lane(last);
      CREATE TABLE IF NOT EXISTS thread(id TEXT PRIMARY KEY, lane TEXT, peer TEXT, state TEXT, stopped TEXT, stopped_at TEXT,
        indexed_key TEXT, start INTEGER, bytes INTEGER, last TEXT, key_kind TEXT, alias_of TEXT);
      CREATE INDEX IF NOT EXISTS thread_key ON thread(indexed_key);
      CREATE INDEX IF NOT EXISTS thread_peer_id ON thread(peer,id);
      DROP INDEX IF EXISTS thread_peer;
    `)
    this.sync()
  }
  private sync(rebuild = false) {
    const fd = openSync(this.path, 'a+', 0o600)
    try {
      const st = fstatSync(fd), ino = st.dev + ':' + st.ino
      const cursor = !rebuild ? this.db.query<{ ino: string; bytes: number }, []>('SELECT * FROM cursor').get() : null
      if (cursor?.ino === ino && cursor.bytes === st.size) return
      this.db.transaction(() => {
        let end = cursor?.bytes ?? 0
        if (cursor?.ino !== ino || end > st.size) { this.db.exec('DELETE FROM lane; DELETE FROM thread'); end = 0 }
        for (const line of journalLines(fd, end, st.size)) {
          // A process may have died inside its final append. Such a fragment
          // has no committed state removal. Complete earlier records still win.
          let l: ArchiveRecord | undefined
          try { l = parseRecord(line.text) }
          catch (e) { this.warn(`lanes: skipping archive entry at ${line.start}: ${e}`) }
          if (l) this.index(l, line.start, line.next)
          end = line.next
        }
        this.cursor(ino, end)
      }).immediate()
    } finally { closeSync(fd) }
  }
  close() { this.release() }
  private cursor(ino: string, bytes: number) {
    this.db.exec('DELETE FROM cursor')
    this.db.query('INSERT INTO cursor VALUES(?,?)').run(ino, bytes)
  }
  private index(l: ArchiveRecord, start: number, next: number) {
    this.db.query('INSERT OR REPLACE INTO lane VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(l.id, l.kind, l.n, l.thread, l.status, l.last,
      l.runs, l.tokens_in, l.topic ?? null, l.title ?? null, l.anchor ?? null, l.closed_at ?? l.rotated?.at ?? null, l.topic_done ?? null, start, next - start, l.created)
    if (l.archived_thread) {
      const { value: t, indexedKey } = l.archived_thread
      this.db.query('INSERT OR REPLACE INTO thread VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(t.id, t.lane, t.peer, t.state ?? null,
        t.stopped ?? null, t.stopped_at ?? null, indexedKey ?? null, start, next - start, t.last, t.key_kind ?? null, t.alias_of ?? null)
    }
  }
  append(lanes: Iterable<Lane>, threads = new Map<string, SavedThread>()) {
    const fd = openSync(this.path, 'a+', 0o600)
    try {
      this.db.transaction(() => {
        const st = fstatSync(fd)
        let pos = st.size
        const last = Buffer.alloc(1)
        if (pos && readSync(fd, last, 0, 1, pos - 1) === 1 && last[0] !== 10) { writeFileSync(fd, '\n'); pos++ }
        for (const l of lanes) {
          const record: ArchiveRecord = { ...l, archived_thread: threads.get(l.id) }
          const row = Buffer.from(JSON.stringify(record) + '\n')
          writeFileSync(fd, row)
          this.index(record, pos, pos + row.length)
          pos += row.length
        }
        fsyncSync(fd) // state.json may drop these ids only after the bodies are durable
        this.cursor(st.dev + ':' + st.ino, pos)
      }).immediate()
    } finally { closeSync(fd) }
  }
  // Each lane has a fixed thread. Its latest archive entry may omit that
  // thread (still live at the time), so copy the newest two bodies separately.
  compact(): boolean {
    const obsolete = this.db.query('SELECT 1 FROM cursor WHERE bytes > (SELECT sum(bytes) FROM lane)').get()
    if (!obsolete) return false
    const tmp = this.path + '.' + randomUUID()
    const input = openSync(this.path, 'r')
    try {
      const st = fstatSync(input)
      if (!this.db.query('SELECT 1 FROM cursor WHERE ino=? AND bytes=?').get(st.dev + ':' + st.ino, st.size)) return false
      const fd = openSync(tmp, 'wx', 0o600)
      try {
        let copied = 0
        // A lane-only update must not move its earlier thread past another
        // owner of the same key. Keep the thread's place in the JSONL.
        const sql = `SELECT l.id,l.start,l.bytes,t.start AS savedStart,t.bytes AS savedBytes
          FROM lane l LEFT JOIN thread t ON l.thread=t.id AND l.id=t.lane ORDER BY COALESCE(t.start,l.start)`
        for (const ref of this.db.query<Offset & { id: string; savedStart: number | null; savedBytes: number }, []>(sql).iterate()) {
          const row = readRecord(input, ref)
          if (row.id !== ref.id) throw Error('unsafe lane offset during compaction')
          if (ref.savedStart === null) delete row.archived_thread
          else {
            const saved = ref.savedStart === ref.start ? row.archived_thread :
              readRecord(input, { start: ref.savedStart, bytes: ref.savedBytes }).archived_thread
            if (!saved || saved.value.id !== row.thread || saved.value.lane !== row.id) throw Error('unsafe thread offset during compaction')
            row.archived_thread = saved
            copied++
          }
          writeFileSync(fd, JSON.stringify(row) + '\n')
        }
        if (!this.db.query('SELECT 1 WHERE (SELECT count(*) FROM thread)=?').get(copied)) throw Error('unmatched thread during compaction')
        fsyncSync(fd)
      } finally { closeSync(fd) }
      // Bound backups to one complete prior generation. A crash after rename
      // leaves a new inode, which also forces a rebuild on the next open.
      copyFileSync(this.path, tmp + '.bak')
      renameSync(tmp + '.bak', this.path + '.bak')
      renameSync(tmp, this.path)
      this.sync(true)
      return true
    } finally {
      closeSync(input)
      rmSync(tmp, { force: true })
      rmSync(tmp + '.bak', { force: true })
    }
  }
  private record(table: 'lane' | 'thread', id: string): ArchiveRecord | undefined {
    try {
      const ref = this.db.query<Offset, [string]>(`SELECT start,bytes FROM ${table} WHERE id=?`).get(id)
      if (!ref) return
      const fd = openSync(this.path, 'r')
      try {
        const row = readRecord(fd, ref)
        if ((table === 'lane' ? row.id : row.archived_thread?.value.id) !== id) throw Error(table + ' archive index mismatch')
        return row
      } finally { closeSync(fd) }
    } catch (e) {
      this.warn(`lanes: archive ${table} lookup failed: ${e}`)
      try { if (existsSync(this.path)) this.sync(true) }
      catch (error) { this.warn(`lanes: archive rebuild failed: ${error}`) }
    }
  }
  read(id: string): Lane | undefined {
    const row = this.record('lane', id)
    if (!row) return
    const { archived_thread, ...lane } = row
    return lane
  }
  readThread(id: string): SavedThread | undefined {
    return this.record('thread', id)?.archived_thread
  }
  threadKey(key: string) {
    return this.db.query<{ id: string }, [string]>(
      "SELECT id FROM thread WHERE indexed_key=? ORDER BY state IS 'closed', start DESC LIMIT 1").get(key)?.id
  }
  thread(id: string) { return this.db.query<ThreadSummary, [string]>(`SELECT ${threadColumns} FROM thread WHERE id=?`).get(id) }
  threads(peer?: string) {
    return this.pages<ThreadSummary>('thread', threadColumns, peer)
  }
  summary(id: string) { return this.db.query<LaneSummary, [string]>(`SELECT ${columns} FROM lane WHERE id=?`).get(id) }
  summaries() { return this.pages<LaneSummary>('lane', columns) }
  // A slow HTTP response may pause at every yield. Finish each read first
  // and bound the walk so newly appended rows cannot prolong the export.
  private *pages<T extends {id:string}>(table: 'lane' | 'thread', fields: string, peer?: string): Generator<T> {
    // Compaction can renumber every rowid between two pages. Use the same
    // PRIMARY KEY order for the upper bound, continuation and page itself.
    const end = this.db.query<{last:string|null},[]>(`SELECT max(id) AS last FROM ${table}`).get()?.last
    if (end == null) return
    const filter = peer === undefined ? '' : ' AND peer=?'
    let after: string | undefined
    while (true) {
      const stmt = this.db.query<T, string[]>(
        `SELECT ${fields} FROM ${table} WHERE id${after === undefined ? '>=' : '>'}? AND id<=?${filter} ORDER BY id LIMIT 128`)
      const page = peer === undefined ? stmt.all(after ?? '',end) : stmt.all(after ?? '',end,peer)
      yield* page
      if (page.length < 128) return
      after = page.at(-1)!.id
      if (after === end) return
    }
  }
  topic(topic: number) { return this.db.query<LaneSummary, [number]>(`SELECT ${columns} FROM lane WHERE topic=? AND kind='worker' ORDER BY n DESC`).all(topic) }
}
