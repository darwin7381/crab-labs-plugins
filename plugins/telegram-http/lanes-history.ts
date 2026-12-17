// Rebuildable on-disk indexes. JSONL is authoritative. An index transaction
// advances its byte cursor with its rows, including across an interrupted roll.
// Only the tg daemon writes journals. Inbox and watch readers can catch up too.
import { Database } from 'bun:sqlite'
import { closeSync, fstatSync, openSync, readSync, statSync, type Stats } from 'node:fs'
import { basename, join } from 'node:path'
import { parseLedgerLine, type LedgerLookup, type LedgerRec } from './lanes-digest.ts'
import { journalFiles, journalLines, journalNames, type JournalName } from './journal-files.ts'
import { journalIndexName, openLaneIndex, setAsideIndex } from './lanes-index.ts'

type Source = { id: number; bytes: number; size: number; mtime: number; tail: string; name: string }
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

export class LaneHistory {
  private db: Database
  private live = new Map<JournalName, FileMark>()
  constructor(readonly dir: string) {
    this.db = LaneHistory.openIndex(dir)
  }
  // The Telegram and inbox daemons can each reach the index first. Add
  // take's tables atomically alongside the 1.59.54 offsets, leaving both
  // 1.59.53's full-text database and any legacy peer index untouched.
  static openIndex(dir: string): Database {
    return openLaneIndex(join(dir, journalIndexName), db => {
      db.transaction(() => {
        db.exec(`
      CREATE TABLE IF NOT EXISTS src(id INTEGER PRIMARY KEY, journal TEXT, ident TEXT, name TEXT,
        bytes INTEGER DEFAULT 0, size INTEGER DEFAULT 0, mtime REAL DEFAULT 0, tail TEXT DEFAULT '', UNIQUE(journal,ident));
      CREATE TABLE IF NOT EXISTS peer_cursor(file TEXT, bytes INTEGER, mtime REAL, tail TEXT, invalid INTEGER);
      CREATE TABLE IF NOT EXISTS peer_change(rec TEXT, id TEXT, field TEXT, pos INTEGER, ts TEXT, value TEXT,
        PRIMARY KEY(rec,id,field,pos)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS peer_registration ON peer_change(pos) WHERE field='pid';
      CREATE INDEX IF NOT EXISTS peer_binding ON peer_change(value,id) WHERE rec='msg' AND field='gen';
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
    })
  }
  hasLedger() { return !!this.db.query("SELECT 1 FROM src WHERE journal='ledger' LIMIT 1").get() }
  close() { this.db.close() }

  // A restored workspace may come with a populated index for entirely
  // different inodes. Count missing bytes across segments, even on upgrade.
  needsBootstrap() {
    let bytes = 0
    for (const name of journalNames) for (const path of journalFiles(join(this.dir, name + '.jsonl'))) {
      const st = stat(path)
      if (!st) continue
      const saved = this.db.query<Source, [string, string]>('SELECT * FROM src WHERE journal=? AND ident=?')
        .get(name, st.dev + ':' + st.ino)
      if (saved && st.size === saved.size && st.mtimeMs === saved.mtime) continue
      bytes += saved && st.size > saved.size ? st.size - saved.bytes : st.size
      if (bytes >= 8 * 1024 * 1024) return true
    }
    return false
  }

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
          key(r.refs?.settles), key(r.refs?.handoff), key(r.refs?.btcc_msg_id)?.replace(/^mesh-/, '') ?? null, typeof promise === 'string' ? promise : null)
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

  private index(path: string, journal: JournalName): string {
    const fd = openSync(path, 'r')
    try {
      const st = fstatSync(fd), key = st.dev + ':' + st.ino, name = basename(path)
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

  sync(name: JournalName): this {
    const path = join(this.dir, name + '.jsonl'), st = stat(path)
    const key = st ? st.dev + ':' + st.ino : '-', version = st ? st.size + ':' + st.mtimeMs : String(stat(this.dir)?.mtimeMs)
    const before = this.live.get(name)
    if (before?.key === key && before.version === version) return this
    this.db.transaction(() => {
      if (st && key === before?.key) { this.index(path, name); return }
      const found = new Set(journalFiles(path).map(file => this.index(file, name)))
      for (const row of this.db.query<{ id: number; ident: string }, [string]>('SELECT id,ident FROM src WHERE journal=?').all(name))
        if (!found.has(row.ident)) this.db.query('DELETE FROM src WHERE id=?').run(row.id)
    }).immediate()
    this.live.set(name, { key, version })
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
    const where = handoff ? "handoff=? AND kind='escalation'" : "msg=? AND kind='action'"
    return this.rows(`SELECT ${location} FROM ledger WHERE ${where} ORDER BY id DESC`, [id])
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
export function laneHistory(dir: string): LaneHistory {
  if (current?.dir !== dir) { current?.close(); current = undefined; current = new LaneHistory(dir) }
  return current
}

/** A legacy journal can be hundreds of MiB. Let a short-lived process pay
 * the initial parser/JIT/allocator high-water, then reuse its durable cursors.
 * Steady-state writes and all reads stay in the daemon. */
export function prepareLaneHistory(dir: string): void {
  const history = laneHistory(dir)
  const path = join(dir, journalIndexName)
  let original: Stats | null = null
  try {
    original = stat(path)
    if (history.needsBootstrap()) {
      const result = Bun.spawnSync([process.execPath, '--smol', '--no-env-file', import.meta.path, dir], { stdout: 'ignore', stderr: 'pipe' })
      if (!result.success) console.warn('lane journal bootstrap exited %s, resuming from its committed index cursor', result.exitCode)
    }
    for (const name of journalNames) history.sync(name)
  } catch (e) {
    history.close()
    current = undefined
    setAsideIndex(path, e, original)
    for (const name of journalNames) laneHistory(dir).sync(name)
  }
}

if (import.meta.main) {
  const history = new LaneHistory(process.argv[2]!)
  try { for (const name of journalNames) history.sync(name) } finally { history.close() }
}
