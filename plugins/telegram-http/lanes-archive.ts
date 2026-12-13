// Archived bodies remain in JSONL. The disposable offset index also holds the
// fields used by lists, topic ownership and anchor collision checks.
import { Database } from 'bun:sqlite'
import { closeSync, existsSync, fstatSync, fsyncSync, openSync, readSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { journalLines } from './journal-files.ts'
import { openLaneIndex } from './lanes-index.ts'
import type { Sent } from './lanes-threads.ts'
import type { Lane, Thread } from './lanes.ts'

export type LaneSummary = Pick<Lane, 'id' | 'kind' | 'n' | 'thread' | 'status' | 'created' | 'last' | 'runs' | 'tokens_in' | 'topic' | 'title' | 'anchor' | 'closed_at' | 'topic_done'>
export type SavedThread = { value: Thread; sent?: Sent; indexedKey?: string }
type ArchiveRecord = Lane & { archived_thread?: SavedThread }
type ThreadSummary = Pick<Thread, 'id' | 'lane' | 'peer' | 'state' | 'stopped' | 'stopped_at' | 'last' | 'key_kind' | 'alias_of'>
type Offset = { start: number; bytes: number }
const columns = 'id,kind,n,thread,status,last,runs,tokens_in,topic,title,anchor,closed_at,topic_done,created'
const threadColumns = 'id,lane,peer,state,stopped,stopped_at,last,key_kind,alias_of'

function readRecord(fd: number, ref: Offset): ArchiveRecord {
  const buf = Buffer.allocUnsafe(ref.bytes)
  let count = 0
  while (count < buf.length) {
    const n = readSync(fd, buf, count, buf.length - count, ref.start + count)
    if (!n) throw Error('short lane archive record')
    count += n
  }
  return JSON.parse(buf.toString())
}

// Children can still be visible for 30 minutes when an operator selects a very
// short retention interval. The inbox daemon only opens the index for reading.
export function* recentArchivedLanes(dir: string, since: string): Generator<Lane> {
  const index = join(dir, 'lanes-archive-index.sqlite')
  if (!existsSync(index)) return
  const db = new Database(index, { readonly: true })
  try {
    db.exec('PRAGMA busy_timeout=5000')
    const fd = openSync(join(dir, 'lanes-archive.jsonl'), 'r')
    try {
      for (const ref of db.query<Offset, [string]>('SELECT start,bytes FROM lane WHERE last>=?').iterate(since)) {
        const { archived_thread, ...lane } = readRecord(fd, ref)
        yield lane
      }
    } finally { closeSync(fd) }
  } finally { db.close() }
}

export class LaneArchive {
  private db: Database
  readonly path: string
  constructor(dir: string) {
    this.path = join(dir, 'lanes-archive.jsonl')
    const index = join(dir, 'lanes-archive-index.sqlite')
    this.db = openLaneIndex(index, db => {
      this.db = db
      this.initialize()
    })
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
      CREATE INDEX IF NOT EXISTS thread_peer ON thread(peer);
    `)
    // Rebuild projections from the append-only source after an index upgrade.
    if (!this.db.query("SELECT 1 FROM pragma_table_info('thread') WHERE name='last'").get()
      || !this.db.query("SELECT 1 FROM pragma_table_info('lane') WHERE name='created'").get()) this.db.transaction(() => {
      if (!this.db.query("SELECT 1 FROM pragma_table_info('thread') WHERE name='last'").get()) {
        this.db.exec('ALTER TABLE thread ADD COLUMN last TEXT; ALTER TABLE thread ADD COLUMN key_kind TEXT; ALTER TABLE thread ADD COLUMN alias_of TEXT; DELETE FROM cursor')
      }
      if (!this.db.query("SELECT 1 FROM pragma_table_info('lane') WHERE name='created'").get()) {
        this.db.exec('ALTER TABLE lane ADD COLUMN created TEXT; DELETE FROM cursor')
      }
    }).immediate()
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
          try { l = JSON.parse(line.text) } catch { }
          if (typeof l?.id === 'string') this.index(l, line.start, line.next)
          end = line.next
        }
        this.cursor(ino, end)
      }).immediate()
    } finally { closeSync(fd) }
  }
  close() { this.db.close() }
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
  private readRecord(ref: Offset): ArchiveRecord {
    const fd = openSync(this.path, 'r')
    try { return readRecord(fd, ref) } finally { closeSync(fd) }
  }
  read(id: string): Lane | undefined {
    const ref = this.db.query<{ start: number; bytes: number }, [string]>('SELECT start,bytes FROM lane WHERE id=?').get(id)
    if (!ref) return
    const { archived_thread, ...lane } = this.readRecord(ref)
    if (lane.id !== id) throw Error('lane archive index mismatch')
    return lane
  }
  readThread(id: string): SavedThread | undefined {
    const ref = this.db.query<Offset, [string]>('SELECT start,bytes FROM thread WHERE id=?').get(id)
    if (!ref) return
    const saved = this.readRecord(ref).archived_thread
    if (saved?.value.id !== id) throw Error('thread archive index mismatch')
    return saved
  }
  threadKey(key: string) { return this.db.query<{ id: string }, [string]>('SELECT id FROM thread WHERE indexed_key=? ORDER BY rowid DESC LIMIT 1').get(key)?.id }
  thread(id: string) { return this.db.query<ThreadSummary, [string]>(`SELECT ${threadColumns} FROM thread WHERE id=?`).get(id) }
  *threads(peer?: string) {
    const select = `SELECT ${threadColumns} FROM thread`
    const stmt = this.db.prepare<ThreadSummary, string[]>(select + (peer === undefined ? '' : ' WHERE peer=?'))
    try { yield* stmt.iterate(...(peer === undefined ? [] : [peer])) } finally { stmt.finalize() }
  }
  summary(id: string) { return this.db.query<LaneSummary, [string]>(`SELECT ${columns} FROM lane WHERE id=?`).get(id) }
  *summaries() {
    // A backpressured status export can pause while another listing starts.
    const stmt = this.db.prepare<LaneSummary, []>(`SELECT ${columns} FROM lane ORDER BY rowid`)
    try { yield* stmt.iterate() } finally { stmt.finalize() }
  }
  topic(topic: number) { return this.db.query<LaneSummary, [number]>(`SELECT ${columns} FROM lane WHERE topic=? AND kind='worker' ORDER BY n DESC`).all(topic) }
}
