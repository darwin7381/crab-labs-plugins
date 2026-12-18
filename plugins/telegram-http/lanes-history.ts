// Only tg advances offsets for the separate ledger, lifecycle and routing files.
// The inbox and watch use read-only connections to the same state database.
import { afterStateCommit, connectionFailed } from './lanes-sqlite.ts'
import { readerError, stateHandle, statePath } from './lanes-store.ts'
import { Database } from 'bun:sqlite'
import { closeSync, fstatSync, openSync, readSync, statSync, type Stats } from 'node:fs'
import { basename, join } from 'node:path'
import { parseLedgerLine, peerReference, type LedgerLookup, type LedgerRec } from './lanes-digest.ts'
import { journalFiles, journalLines, journalNames, type JournalName } from './journal-files.ts'
import { linesBack } from './transcript-lines.ts'


type Source = { id: number; ident: string; bytes: number; size: number; mtime: number; tail: string; name: string }
type FileMark = { key: string; version: string }
type Location = { src: number; start: number; bytes: number }
type Hit = Location & { settledSrc?: number; settledStart: number; settledBytes: number }
const location = 'src,start,bytes'
function marker(fd: number, end: number): string {
  const buf = Buffer.allocUnsafe(Math.min(end, 96))
  const n = readSync(fd, buf, 0, buf.length, end - buf.length)
  return buf.subarray(0, n).toString('hex')
}
function stat(path: string): Stats | null {
  try { return statSync(path) } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e }
}
function matchesMessage(r: LedgerRec, id: string, handoff: boolean) {
  return handoff ? r.kind === 'escalation' && r.refs?.handoff === id
    : r.kind === 'action' && peerReference(r.refs?.btcc_msg_id)?.number === id
}

export class LaneHistory {
  private db: Database
  private release:()=>void
  private live = new Map<JournalName, FileMark>()
  readonly path: string
  constructor(readonly dir: string, path: string | Database = statePath(dir), readonly reader = false) {
    // An import owns its private connection and must checkpoint and strictly
    // close it itself. Never open the official path or borrow the live cache.
    const handle = typeof path === 'string' ? stateHandle(path,reader) : {db:path,close:()=>{}}
    this.path = typeof path === 'string' ? path : path.filename
    this.db = handle.db
    this.release = handle.close
    if (reader) return
    const db = this.db
    try {
      db.transaction(() => {
        db.exec(`
      CREATE TABLE IF NOT EXISTS src(id INTEGER PRIMARY KEY, journal TEXT, ident TEXT, name TEXT,
        bytes INTEGER DEFAULT 0, size INTEGER DEFAULT 0, mtime REAL DEFAULT 0, tail TEXT DEFAULT '', UNIQUE(journal,ident));
      CREATE TABLE IF NOT EXISTS life(src INTEGER REFERENCES src ON DELETE CASCADE, lane TEXT, kind TEXT, ts TEXT, fresh INTEGER);
      CREATE INDEX IF NOT EXISTS life_lane ON life(lane,kind);
      CREATE INDEX IF NOT EXISTS life_closed ON life(lane) WHERE kind!='exit';
      CREATE TABLE IF NOT EXISTS route(src INTEGER REFERENCES src ON DELETE CASCADE, lane TEXT, rule TEXT, sender TEXT);
      CREATE INDEX IF NOT EXISTS route_lane ON route(lane);
      CREATE TABLE IF NOT EXISTS ledger(id INTEGER PRIMARY KEY, src INTEGER REFERENCES src ON DELETE CASCADE,
        start INTEGER, bytes INTEGER, ms INTEGER, lane TEXT, event TEXT, kind TEXT, record TEXT, settles TEXT, handoff TEXT, msg TEXT, promise TEXT);
      CREATE INDEX IF NOT EXISTS ledger_kind_ms ON ledger(kind,ms);
      CREATE INDEX IF NOT EXISTS ledger_ms ON ledger(ms);
      CREATE INDEX IF NOT EXISTS ledger_event ON ledger(event,lane);
      CREATE INDEX IF NOT EXISTS ledger_record ON ledger(record) WHERE record IS NOT NULL;
      CREATE INDEX IF NOT EXISTS ledger_settles ON ledger(settles) WHERE settles IS NOT NULL;
      CREATE INDEX IF NOT EXISTS ledger_handoff ON ledger(handoff) WHERE handoff IS NOT NULL;
      CREATE INDEX IF NOT EXISTS ledger_promises ON ledger(promise,id DESC) WHERE promise IS NOT NULL;
      CREATE INDEX IF NOT EXISTS ledger_msg ON ledger(msg) WHERE msg IS NOT NULL;
      CREATE VIEW IF NOT EXISTS folded AS SELECT l.id,l.ms,l.kind,l.src,l.start,l.bytes,
        s.src AS settledSrc,s.start AS settledStart,s.bytes AS settledBytes
        FROM ledger l LEFT JOIN ledger s ON l.record IS NOT NULL AND s.id =
          (SELECT MAX(x.id) FROM ledger x WHERE x.settles=l.record AND x.id>l.id AND x.id <
            COALESCE((SELECT MIN(y.id) FROM ledger y WHERE y.record=l.record AND y.id>l.id),9223372036854775807))
        WHERE l.settles IS NULL OR NOT EXISTS(SELECT 1 FROM ledger p WHERE p.record=l.settles AND p.id<l.id);
      `)
        // A status refresh needs only outstanding commitments. Keep this
        // projection in the same transaction as the ledger offsets, including
        // writes by older readers and cascading deletes on segment replacement.
        if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='open_promise'").get()) db.exec(`
          CREATE TABLE open_promise(promise TEXT PRIMARY KEY, id INTEGER UNIQUE) WITHOUT ROWID;
          INSERT INTO open_promise SELECT promise,id FROM ledger WHERE id IN
            (SELECT max(id) FROM ledger WHERE promise IS NOT NULL GROUP BY promise) AND kind='commitment';
          CREATE TRIGGER promise_append AFTER INSERT ON ledger WHEN NEW.promise IS NOT NULL BEGIN
            DELETE FROM open_promise WHERE promise=NEW.promise;
            INSERT INTO open_promise SELECT NEW.promise,NEW.id WHERE NEW.kind='commitment';
          END;
          CREATE TRIGGER promise_remove AFTER DELETE ON ledger WHEN OLD.promise IS NOT NULL BEGIN
            DELETE FROM open_promise WHERE promise=OLD.promise;
            INSERT INTO open_promise SELECT promise,id FROM ledger WHERE kind='commitment' AND
              id=(SELECT max(id) FROM ledger WHERE promise=OLD.promise);
          END;
        `)
      }).immediate()
    } catch (e) { this.close(); throw e }
  }
  // Only the append-only live file can extend the indexed prefix.
  // A roll, replacement or changed older segment still needs the file fallback.
  private ledgerIndex(): { tail?: Source } | undefined {
    if (!this.db.query("SELECT 1 FROM sqlite_master WHERE name='src'").get()) return
    const saved = this.db.query<Source,[]>("SELECT * FROM src WHERE journal='ledger'").all()
    const live = join(this.dir,'ledger.jsonl'), files = journalFiles(live)
    if (files.length !== saved.length) return
    const byName = new Map(saved.map(row => [row.name,row]))
    let tail: Source | undefined
    for (const path of files) {
      const st = stat(path), row = byName.get(basename(path))
      if (!st || !row || row.ident !== st.dev + ':' + st.ino) return
      if (row.size === st.size && row.mtime === st.mtimeMs) continue
      // stat can see a new mtime before the append changes the size.
      if (path !== live || st.size < row.size) return
      tail = row
    }
    return { tail }
  }
  hasLedger() {
    const index = this.ledgerIndex()
    return !!index && !index.tail
  }
  beginRead() { this.db.exec('BEGIN') }
  get invalid() { return connectionFailed(this.db) }
  close() { this.release() }

  private record(name: JournalName, src: number, text: string, start: number, bytes: number) {
    if (name === 'ledger') {
      const r = parseLedgerLine(text)
      if (!r) return
      const key = (v: unknown) => v == null ? null : String(v)
      const ms = Date.parse(r.ts)
      const promise = r.lane !== 'main' ? null : r.kind === 'action' ? r.refs?.commitment_done
        : r.kind === 'commitment' && r.refs?.from === 'main-tool' ? r.refs.id : null
      this.db.query('INSERT INTO ledger(src,start,bytes,ms,lane,event,kind,record,settles,handoff,msg,promise) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(src, start, bytes, Number.isFinite(ms) ? ms : null, r.lane, key(r.event), r.kind, key(r.refs?.record),
          key(r.refs?.settles), key(r.refs?.handoff), peerReference(r.refs?.btcc_msg_id)?.number ?? null, typeof promise === 'string' ? promise : null)
      return
    }
    let r
    try { r = JSON.parse(text) } catch { return }
    if (typeof r?.lane !== 'string') return
    if (name === 'routing') {
      this.db.query('INSERT INTO route VALUES(?,?,?,?)').run(src, r.lane, String(r.rule), String(r.from ?? r.source ?? '?'))
    } else if (['closed', 'mail_lane_renewed', 'mail_lane_rotated'].includes(r.kind) || r.kind === 'exit' && typeof r.tokens_fresh === 'number') {
      this.db.query('INSERT INTO life VALUES(?,?,?,?,?)').run(src, r.lane, r.kind, typeof r.ts === 'string' ? r.ts : null, typeof r.tokens_fresh === 'number' ? r.tokens_fresh : null)
    }
  }

  private index(path: string, journal: JournalName, expected?: string): string | undefined {
    let fd: number
    try { fd = openSync(path,'r') }
    catch (e:any) {
      if (expected && e.code === 'ENOENT') return // rotation between rename and create
      throw e
    }
    try {
      const st = fstatSync(fd), key = st.dev + ':' + st.ino, name = basename(path)
      // A concurrent roll may have inserted a segment before this new live
      // file. Leave both to the next full scan to preserve ledger order.
      if (expected && key !== expected) return
      let src = this.db.query<Source, [string, string]>('SELECT * FROM src WHERE journal=? AND ident=?').get(journal, key)
      if (src && src.name !== name) this.db.query('UPDATE src SET name=? WHERE id=?').run(name, src.id)
      if (src && src.size === st.size && src.mtime === st.mtimeMs) return key
      if (src && (st.size <= src.size || marker(fd, src.bytes) !== src.tail)) {
        this.db.query('DELETE FROM src WHERE id=?').run(src.id); src = null
      }
      const id = src?.id ?? Number(this.db.query('INSERT INTO src(journal,ident,name) VALUES(?,?,?)').run(journal, key, name).lastInsertRowid)
      let end = src?.bytes ?? 0
      for (const line of journalLines(fd, end, st.size)) {
        if (line.text) this.record(journal, id, line.text, line.start, line.next - line.start)
        end = line.next
      }
      this.db.query('UPDATE src SET bytes=?,size=?,mtime=?,tail=? WHERE id=?').run(end, st.size, st.mtimeMs, marker(fd, end), id)
      return key
    } finally { closeSync(fd) }
  }

  sync(name: JournalName, staging = false): this {
    if (this.reader) {
      if (name === 'ledger' && !this.hasLedger()) throw Error('ledger index is out of date')
      return this
    }
    const path = join(this.dir, name + '.jsonl'), st = stat(path)
    const key = st ? st.dev + ':' + st.ino : '-', version = st ? st.size + ':' + st.mtimeMs : String(stat(this.dir)?.mtimeMs)
    const before = this.live.get(name)
    if (before?.key === key && before.version === version) return this
    const update = this.db.transaction(() => {
      if (st && key === before?.key) { this.index(path, name); return }
      const found = new Set(journalFiles(path).map(file => this.index(file, name, staging && file === path ? key : undefined)))
      for (const row of this.db.query<{ id: number; ident: string }, [string]>('SELECT id,ident FROM src WHERE journal=?').all(name))
        if (!found.has(row.ident)) this.db.query('DELETE FROM src WHERE id=?').run(row.id)
    })
    update.immediate()
    afterStateCommit(this.db,()=>{ this.live.set(name, { key, version }) })
    return this
  }

  lastFresh(id: string) { return this.db.query<{ fresh: number }, [string]>("SELECT fresh FROM life WHERE lane=? AND kind='exit' ORDER BY rowid DESC LIMIT 1").get(id)?.fresh ?? 0 }
  closedAt(id: string) { return this.db.query<{ ts: string }, [string]>("SELECT ts FROM life WHERE lane=? AND kind!='exit' ORDER BY rowid DESC LIMIT 1").get(id)?.ts }
  opener(id: string) { return this.db.query<{ rule: string; sender: string }, [string]>('SELECT rule,sender FROM route WHERE lane=? ORDER BY rowid LIMIT 1').get(id) }
  // Hold at most one source descriptor per iterator. A roll updates src.name
  // without rewriting the ledger offsets. Read only rows selected by SQLite.
  private *rows(sql: string, args: (string | number)[]): Generator<LedgerRec> {
    const stmt = this.db.prepare<Hit, (string | number)[]>(sql)
    let fd: number | undefined, source: number | undefined
    const buffer = Buffer.allocUnsafe(16 * 1024)
    const read = (src: number, start: number, bytes: number) => {
      if (source !== src) {
        if (fd !== undefined) { closeSync(fd); fd = undefined }
        const file = this.db.query<{ name: string; ident: string }, [number]>('SELECT name,ident FROM src WHERE id=?').get(src)
        if (!file || basename(file.name) !== file.name) throw Error('unknown ledger segment')
        fd = openSync(join(this.dir, file.name), 'r')
        const st = fstatSync(fd)
        if (file.ident !== st.dev + ':' + st.ino) throw Error('ledger segment changed during lookup')
        source = src
      }
      const data = bytes <= buffer.length ? buffer : Buffer.allocUnsafe(bytes)
      for (let pos = 0; pos < bytes;) {
        const n = readSync(fd!, data, pos, bytes - pos, start + pos)
        if (!n) throw Error('short ledger record')
        pos += n
      }
      const row = parseLedgerLine(data.toString('utf8', 0, bytes))
      if (!row) throw Error('invalid ledger record')
      return row
    }
    try {
      for (const hit of stmt.iterate(...args)) {
        const row = read(hit.src, hit.start, hit.bytes)
        if (hit.settledSrc != null) {
          const settlement = read(hit.settledSrc, hit.settledStart, hit.settledBytes)
          row.text = settlement.text
          row.refs = { ...settlement.refs, record: String(row.refs.record), settled_at: settlement.ts }
        }
        yield row
      }
    } finally {
      stmt.finalize()
      if (fd !== undefined) closeSync(fd)
    }
  }
  actions(event: string, lane: string) {
    return Array.from(this.rows(`SELECT ${location} FROM ledger WHERE event=? AND lane=? AND kind IN ('action','commitment','notify','receipt','fyi') ORDER BY id`,
      [event, lane]), r => ({ text: r.text }))
  }
  receipt(event: string) {
    return Array.from(this.rows(`SELECT ${location} FROM ledger WHERE event=? AND kind='receipt' ORDER BY id DESC LIMIT 1`, [event]))[0]
  }
  messages(id: string, handoff = false) {
    if (handoff) return this.rows(`SELECT ${location} FROM ledger WHERE handoff=? AND kind='escalation' ORDER BY id DESC`, [id])
    // Legacy indexes may still have mail-N. Each equality streams in reverse
    // rowid order, so SQLite can merge the two keys without sorting actions.
    const seek = `SELECT id,${location} FROM ledger INDEXED BY ledger_msg WHERE msg=? AND kind='action'`
    return this.rows(`${seek} UNION ALL ${seek} ORDER BY id DESC`, [id,'mail-'+id])
  }
  // The cursor and the SQL hits belong to the same read transaction. Keep
  // both sets private until all reads succeed, including the oldest hit.
  indexedMessages(id: string, handoff: boolean) {
    const index = this.ledgerIndex()
    if (!index) return
    const hits: LedgerRec[] = [], src = index.tail
    if (src) {
      const fd = openSync(join(this.dir,src.name),'r')
      try {
        const st = fstatSync(fd)
        // An intact cursor with no visible growth is a valid empty tail.
        if (src.ident !== st.dev + ':' + st.ino || st.size < src.size || marker(fd,src.bytes) !== src.tail) return
        // bytes ends at the last LF. size may include part of the next row.
        for (const {text} of linesBack(fd,st.size,src.bytes,Infinity)) {
          const r = parseLedgerLine(text)
          if (r && matchesMessage(r,id,handoff)) hits.push(r)
        }
      } finally { closeSync(fd) }
    }
    for (const row of this.messages(id,handoff)) {
      if (src && !matchesMessage(row,id,handoff)) return
      hits.push(row)
    }
    return hits
  }
  promises() { return [...this.openPromises()] }
  openPromises() {
    return this.rows(`SELECT ${location} FROM ledger WHERE id IN (SELECT id FROM open_promise) ORDER BY id DESC`, [])
  }
  lookup(): LedgerLookup {
    const db = this.db, read = this.rows.bind(this)
    return {
      counts() { return Object.fromEntries(db.query<{ kind: string; n: number }, []>('SELECT kind,count(*) AS n FROM folded GROUP BY kind').all().map(r => [r.kind, r.n])) },
      handoff: id => Array.from(read(`SELECT ${location} FROM ledger WHERE handoff=? AND kind='escalation' ORDER BY id`, [id]), r => r.text),
      search(kind, since, limit, { match, told, summary } = {}) {
        const conditions: string[] = [], args: (string | number)[] = []
        if (kind) { conditions.push('kind=?'); args.push(kind) }
        if (since !== null) { conditions.push('ms>=?'); args.push(since) }
        const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : ''
        const rows: LedgerRec[] = []
        let total = 0
        const select = `SELECT ${location},settledSrc,settledStart,settledBytes FROM folded${where} ORDER BY id DESC`
        if (match || told || summary) {
          // Prefer the actual batch item over mentions, even when it predates the newest page.
          let exact = false
          for (const raw of read(select, args)) {
            if (told && !/^(reply_agent|send_to_agent)\s*→/.test(raw.text)) continue
            if (match && !match(`${raw.text} ${raw.lane} ${raw.thread ?? ''} ${raw.refs ? JSON.stringify(raw.refs) : ''}`)) continue
            if (summary && raw.refs?.summary_item === summary) {
              if (!exact) { rows.length = total = 0; exact = true }
            } else if (exact) continue
            total++
            if (rows.length < limit) rows.push(raw)
          }
        } else {
          total = db.query<{ n: number }, (string | number)[]>('SELECT count(*) AS n FROM folded' + where).get(...args)!.n
          rows.push(...read(select + ' LIMIT ?', [...args, limit]))
        }
        return { total, rows: rows.reverse() }
      },
    }
  }
}

let current: LaneHistory | undefined
export function closeLaneHistory(path: string) {
  if (current?.path !== path) return
  current.close()
  current = undefined
}
export function laneHistory(dir: string, path = current?.dir === dir ? current.path : statePath(dir), reader = false): LaneHistory {
  if (current?.dir !== dir || current.path !== path || current.reader !== reader || current.invalid) {
    current?.close()
    current = undefined
    current = new LaneHistory(dir,path,reader)
  }
  return current
}

export function stageLaneHistory(db: Database, dir: string | undefined) {
  if (!dir) return
  const history = new LaneHistory(dir,db)
  for (const name of journalNames) history.sync(name,true)
}

export function prepareLaneHistory(dir: string, path: string): void {
  const history = laneHistory(dir,path)
  for (const name of journalNames) history.sync(name)
}

// Standalone readers may run with lanes disabled, before the first tg boot.
// In that case only the independent ledger files exist. Never initialize a
// database here, as that would shadow a pending state migration.
export function* readLedger(dir: string, path: string | Database | undefined, id?: string, handoff = false): Generator<LedgerRec> {
  // Watch only needs five bodies. Stream open commitments, retaining
  // just their IDs to avoid duplicates on a late index failure. Buffer
  // targeted matches for a single message or handoff until the read ends.
  const seen = new Set<string>()
  let indexed: LedgerRec[] | undefined
  if (path) try {
    if (typeof path !== 'string' || stat(path)) {
      // MessageTool supplies its existing query-only snapshot for this call.
      const history = new LaneHistory(dir,path,true)
      try {
        if (typeof path === 'string') history.beginRead()
        if (id !== undefined) indexed = history.indexedMessages(id,handoff)
        else if (history.hasLedger()) {
          for (const row of history.openPromises()) {
            seen.add(row.refs.id)
            yield row
          }
          return
        }
      } finally { history.close() }
    }
  } catch (e) { readerError('lanes: ledger index read failed: '+e) }
  if (indexed) { yield* indexed; return }
  // MessageTool can stop at a full typed hit or a call/mail collision.
  // A handoff needs every part before we can expose even the first one.
  const parts: LedgerRec[] = []
  const live = join(dir,'ledger.jsonl')
  // Only the live name can roll. Check its identity across the listing
  // and open, before yielding any hits from the newest segment.
  let ino = stat(live)?.ino, files = journalFiles(live), canRefresh = true
  while (files.length) {
    const file = files.pop()!
    let fd: number | undefined
    try {
      fd = openSync(file,'r')
      const st = fstatSync(fd)
      if (file === live && st.ino !== ino) throw Error('ledger rotated during lookup')
      canRefresh = false
      for (const {text} of linesBack(fd,st.size,0,Infinity)) {
        const r = parseLedgerLine(text)
        if (!r) continue
        if (id !== undefined) {
          if (!matchesMessage(r,id,handoff)) continue
          if (handoff) parts.push(r)
          else yield r
        } else if (r.lane === 'main') {
          if (r.kind === 'action' && r.refs?.commitment_done) seen.add(r.refs.commitment_done)
          if (r.kind === 'commitment' && r.refs?.from === 'main-tool' && !seen.has(r.refs.id)) {
            seen.add(r.refs.id)
            yield r
          }
        }
      }
    } catch (e) {
      if (canRefresh && file === live) {
        const current = stat(live)?.ino // also handles the rename/create gap
        if (current !== ino) {
          canRefresh = false
          ino = current
          files = journalFiles(live)
          continue
        }
      }
      readerError('lanes: cannot read '+basename(file)+': '+e)
      if (handoff) throw e // A correction alone cannot stand in for the original.
    } finally { if (fd !== undefined) closeSync(fd) }
  }
  yield* parts
}
