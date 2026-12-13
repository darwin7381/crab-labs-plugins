// Rebuildable on-disk indexes. JSONL is authoritative. An index transaction
// advances its byte cursor with its rows, including across an interrupted roll.
// Only the tg daemon writes journals. Inbox and watch readers can catch up too.
import { Database } from 'bun:sqlite'
import { closeSync, existsSync, fstatSync, openSync, readSync, statSync, type Stats } from 'node:fs'
import { basename, join } from 'node:path'
import { parseLedgerLine, type LedgerLookup, type LedgerRec } from './lanes-digest.ts'
import { journalFiles, journalLines, journalNames, type JournalName } from './journal-files.ts'

type Source = { id: number; bytes: number; size: number; mtime: number; tail: string; name: string }
type FileMark = { key: string; version: string }
const fields = 'ts,lane,thread,event,kind,text,refs'
type StoredRow = Omit<LedgerRec, 'refs'> & { refs: string | null }
function unpack(r: StoredRow): LedgerRec { return { ...r, refs: r.refs ? JSON.parse(r.refs) : null } }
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
    const path = join(dir, 'journal-index.sqlite')
    closeSync(openSync(path, 'a', 0o600))
    this.db = new Database(path)
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS src(id INTEGER PRIMARY KEY, journal TEXT, ident TEXT, name TEXT,
        bytes INTEGER DEFAULT 0, size INTEGER DEFAULT 0, mtime REAL DEFAULT 0, tail TEXT DEFAULT '', UNIQUE(journal,ident));
      CREATE TABLE IF NOT EXISTS life(src INTEGER REFERENCES src ON DELETE CASCADE, lane TEXT, kind TEXT, ts TEXT, fresh INTEGER);
      CREATE INDEX IF NOT EXISTS life_lane ON life(lane,kind);
      CREATE TABLE IF NOT EXISTS route(src INTEGER REFERENCES src ON DELETE CASCADE, lane TEXT, rule TEXT, sender TEXT);
      CREATE INDEX IF NOT EXISTS route_lane ON route(lane);
      CREATE TABLE IF NOT EXISTS ledger(id INTEGER PRIMARY KEY, src INTEGER REFERENCES src ON DELETE CASCADE, ts TEXT, ms INTEGER,
        lane TEXT, thread TEXT, event TEXT, kind TEXT, text TEXT, refs TEXT, record TEXT, settles TEXT, handoff TEXT, msg TEXT);
      CREATE INDEX IF NOT EXISTS ledger_kind_ms ON ledger(kind,ms);
      CREATE INDEX IF NOT EXISTS ledger_ms ON ledger(ms);
      CREATE INDEX IF NOT EXISTS ledger_event ON ledger(event,lane);
      CREATE INDEX IF NOT EXISTS ledger_record ON ledger(record) WHERE record IS NOT NULL;
      CREATE INDEX IF NOT EXISTS ledger_settles ON ledger(settles) WHERE settles IS NOT NULL;
      CREATE INDEX IF NOT EXISTS ledger_handoff ON ledger(handoff) WHERE handoff IS NOT NULL;
      CREATE INDEX IF NOT EXISTS ledger_promises ON ledger(lane,kind) WHERE lane='main' AND (kind='commitment' OR kind='action');
      CREATE INDEX IF NOT EXISTS ledger_msg ON ledger(msg) WHERE msg IS NOT NULL;
      CREATE VIEW IF NOT EXISTS folded AS SELECT l.id,l.ts,l.ms,l.lane,l.thread,l.event,l.kind,
        COALESCE(s.text,l.text) AS text,
        CASE WHEN s.id IS NULL THEN l.refs ELSE json_set(COALESCE(s.refs,'{}'),'$.record',l.record,'$.settled_at',s.ts) END AS refs
        FROM ledger l LEFT JOIN ledger s ON l.record IS NOT NULL AND s.id =
          (SELECT MAX(x.id) FROM ledger x WHERE x.settles=l.record AND x.id>l.id AND x.id <
            COALESCE((SELECT MIN(y.id) FROM ledger y WHERE y.record=l.record AND y.id>l.id),9223372036854775807))
        WHERE l.settles IS NULL OR NOT EXISTS(SELECT 1 FROM ledger p WHERE p.record=l.settles AND p.id<l.id);
    `)
  }
  close() { this.db.close() }

  private record(name: JournalName, src: number, text: string) {
    if (name === 'ledger') {
      const r = parseLedgerLine(text)
      if (!r) return
      const key = (v: unknown) => v == null ? null : String(v)
      const ms = Date.parse(r.ts)
      this.db.query('INSERT INTO ledger(src,ts,ms,lane,thread,event,kind,text,refs,record,settles,handoff,msg) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(src, r.ts, Number.isFinite(ms) ? ms : null, r.lane, key(r.thread), key(r.event), r.kind, r.text,
          r.refs ? JSON.stringify(r.refs) : null, key(r.refs?.record), key(r.refs?.settles), key(r.refs?.handoff), key(r.refs?.btcc_msg_id)?.replace(/^mesh-/, '') ?? null)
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
        if (line.text) this.record(journal, id, line.text)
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
  actions(event: string, lane: string) { return this.db.query<{ text: string }, [string, string]>(`SELECT text FROM ledger WHERE event=? AND lane=? AND kind IN ('action','commitment','notify','receipt','fyi') ORDER BY id`).all(event, lane) }
  *messages(id: string, handoff = false) {
    const where = handoff ? "handoff=? AND kind='escalation'" : "msg=? AND kind='action'"
    for (const row of this.db.query<StoredRow, [string]>(`SELECT ${fields} FROM ledger WHERE ${where} ORDER BY id DESC`).iterate(id)) yield unpack(row)
  }
  // Watch needs only main-tool creations and completions. Filter in SQLite and
  // keep the newest transition for each id, even across a rotation or restart.
  promises() {
    return this.db.query<StoredRow, []>(`SELECT ${fields} FROM (
      SELECT *, row_number() OVER (PARTITION BY CASE kind WHEN 'action' THEN json_extract(refs,'$.commitment_done') ELSE json_extract(refs,'$.id') END ORDER BY id DESC) AS n
      FROM ledger WHERE lane='main' AND ((kind='commitment' AND json_extract(refs,'$.from')='main-tool' AND json_type(refs,'$.id')='text')
        OR (kind='action' AND json_type(refs,'$.commitment_done')='text')))
      WHERE n=1 AND kind='commitment' ORDER BY id DESC`).all().map(unpack)
  }
  lookup(): LedgerLookup {
    const db = this.db
    return {
      counts() { return Object.fromEntries(db.query<{ kind: string; n: number }, []>('SELECT kind,count(*) AS n FROM folded GROUP BY kind').all().map(r => [r.kind, r.n])) },
      handoff: id => db.query<{ text: string }, [string]>("SELECT text FROM ledger WHERE handoff=? AND kind='escalation' ORDER BY id").all(id).map(r => r.text),
      search(kind, since, limit, { match, told, summary } = {}) {
        const conditions: string[] = [], args: (string | number)[] = []
        if (kind) { conditions.push('kind=?'); args.push(kind) }
        if (since !== null) { conditions.push('ms>=?'); args.push(since) }
        const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : ''
        const rows: LedgerRec[] = []
        let total = 0
        const extra = summary ? ", json_extract(refs,'$.summary_item') AS summary_item" : ''
        const select = `SELECT ${fields}${extra} FROM folded${where} ORDER BY id DESC`
        if (match || told || summary) {
          // Prefer the actual batch item over mentions, even when it predates the newest page.
          let exact = false
          for (const raw of db.query<StoredRow & { summary_item?: string }, (string | number)[]>(select).iterate(...args)) {
            if (told && !/^(reply_agent|send_to_agent)\s*→/.test(raw.text)) continue
            if (match && !match(`${raw.text} ${raw.lane} ${raw.thread ?? ''} ${raw.refs ?? ''}`)) continue
            if (summary && raw.summary_item === summary) {
              if (!exact) { rows.length = total = 0; exact = true }
            } else if (exact) continue
            total++
            if (rows.length < limit) rows.push(unpack(raw))
          }
        } else {
          total = db.query<{ n: number }, (string | number)[]>('SELECT count(*) AS n FROM folded' + where).get(...args)!.n
          rows.push(...db.query<StoredRow, (string | number)[]>(select + ' LIMIT ?').all(...args, limit).map(unpack))
        }
        return { total, rows: rows.reverse() }
      },
    }
  }
}

let current: LaneHistory | undefined
export function laneHistory(dir: string): LaneHistory {
  if (current?.dir !== dir) { current?.close(); current = new LaneHistory(dir) }
  return current
}

/** A legacy journal can be hundreds of MiB. Let a short-lived process pay
 * the initial parser/JIT/allocator high-water, then reuse its durable cursors.
 * Steady-state writes and all reads stay in the daemon. */
export function prepareLaneHistory(dir: string): void {
  const cold = !existsSync(join(dir, 'journal-index.sqlite'))
  const large = cold && journalNames.some(name =>
    journalFiles(join(dir, name + '.jsonl')).some(path => (stat(path)?.size ?? 0) >= 8 * 1024 * 1024))
  if (large) {
    const result = Bun.spawnSync([process.execPath, '--no-env-file', import.meta.path, dir], { stdout: 'ignore', stderr: 'pipe' })
    if (!result.success) console.warn('lane journal bootstrap exited %s, resuming from its committed index cursor', result.exitCode)
  }
  for (const name of journalNames) laneHistory(dir).sync(name)
}

if (import.meta.main) {
  const history = new LaneHistory(process.argv[2]!)
  try { for (const name of journalNames) history.sync(name) } finally { history.close() }
}
