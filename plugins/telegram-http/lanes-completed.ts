// Private scratch space for a single Journal. A later transition can reopen
// any completed row. The append-only JSONL remains the only durable state.
import { lstatSync, mkdtempSync, readdirSync, rmSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import type { Row, Table } from './lanes-state.ts'

/** M3 (PL1): the views (digest, activity list, a thread's summary) show every event record the main did not handle itself. A record that rides on
 *  another is shown by its host: a gated message of a flood or hold episode (its head), an alert repeat that got no run of its own (its origin). */
export function inViews(e: Row): boolean {
  return e.owner !== 'main' && !(e.episode && e.episode !== e.id) && !(e.repeat_of && !e.obligations?.length)
}

const tags = {
  waits: (r: Row) => r.waits?.length || r.batch,
  waiting: (r: Row) => r.batch && r.state === 'open' || Array.isArray(r.waits) && r.waits.some(w => !w?.decided && !w?.checked),
  openProposals: (r: Row) => Array.isArray(r.proposals) && r.proposals.some(p => !p?.decision),
  proposals: (r: Row) => r.proposals?.length,
  cutReplies: (r: Row) => r.reason === 'answered_before_cut' || r.state !== 'done' && r.handled_by,
  wall: (r: Row) => r.wall_since,
  wakes: (r: Row) => r.handoff_wakes?.length,
  cards: (r: Row) => r.cards?.length,
  boundary: (r: Row) => r.boundary_card,
  promises: (r: Row) => Array.isArray(r.obligations) && r.obligations.some(o => o?.self || o?.level === 'commitment'),
  receipts: (r: Row) => Array.isArray(r.obligations) && r.obligations.some(o => o?.kind === 'receipt'),
  resume: (r: Row) => r.resume_claim,
  items: (r: Row) => r.onsen_items?.length,
}
// Multi-valued fields use the same reverse index as the presence tags.
// Prefixes distinguish identical IDs across fields and record types.
function* references(r: Row): Generator<string> {
  if (r.rec === 'msg') {
    if (r.kind === 'digest') {
      if (r.boundary_card) yield 'boundary:' + r.boundary_card
      if (Array.isArray(r.proposals)) for (const id of r.proposals) yield 'shown-proposal:' + id
    }
    if (Array.isArray(r.onsen_items)) for (const ref of r.onsen_items) if (ref?.onsen_item_id) yield 'item:' + ref.onsen_item_id
    if (Array.isArray(r.task_checks)) for (const check of r.task_checks) yield 'check:' + JSON.stringify(check)
  } else if (r.rec === 'event') {
    if (r.thread && inViews(r)) yield 'summary:' + r.thread
    if (r.thread && r.from && !['main', 'router', 'joey'].includes(String(r.from))) yield 'sender:' + r.thread
    if (Array.isArray(r.proposals)) for (const p of r.proposals) if (p?.id) yield 'proposal:' + p.id
    if (Array.isArray(r.obligations)) for (const o of r.obligations) {
      if (o?.kind === 'receipt') yield 'receipt:' + o.run_id
      if (o?.kind === 'peer' && o.owner === 'main' && r.thread) {
        if (o.state === 'open') yield 'open-peer:' + o.to
        for (const ref of [o.req, o.sent]) if (ref) yield 'peer-quote:' + JSON.stringify([o.to, ref])
      }
    }
    if (Array.isArray(r.batch?.cards)) for (const card of r.batch.cards) yield 'batched:' + Number(card)
    if (r.decision_mail_id != null) yield 'decision:' + r.decision_mail_id
    if (r.btcc_msg_id != null) yield 'btcc:' + r.btcc_msg_id
    if (Array.isArray(r.onsen_items)) for (const ref of r.onsen_items) if (ref?.onsen_item_id) yield 'event-item:' + ref.onsen_item_id
    if (Array.isArray(r.waits)) for (const wait of r.waits) {
      if (wait?.mail_id != null) yield 'wait:' + wait.mail_id
      if (wait?.told_at && wait.told_by) yield 'told-by:' + wait.told_by
    }
  } else if (r.rec === 'run') {
    if (r.event) yield 'run:' + r.event
    for (const entries of [r.extra, r.steered]) if (Array.isArray(entries)) for (const ev of entries) if (ev?.id) yield 'run:' + ev.id
  }
}
export type Selection = 'recent' | keyof typeof tags | { matter: string } | { reference: string; tail?: number } | { event: string } | { prompt: string } | { since: number } | { thread: string } | { lane: string; tail?: number }
export function matches(r: Row, selection: Selection): boolean {
  if (selection === 'recent') return true // All active rows remain visible.
  if (typeof selection === 'string') return !!tags[selection](r)
  if ('matter' in selection) return r.class !== 'joey' && r.obligations?.some((o: any) =>
    o.kind === 'joey' && o.state === 'met' && o.subject === selection.matter)
  if ('reference' in selection) {
    for (const key of references(r)) if (key === selection.reference) return true
    return false
  }
  if ('since' in selection) return Date.parse(r.ts) >= selection.since
  if ('prompt' in selection) return r.prompt_id === selection.prompt
  if ('event' in selection) return r.event === selection.event
  if ('thread' in selection) return r.thread === selection.thread
  return r.lane === selection.lane
}

type Saved = { body: string }
const keys = Object.keys(tags) as (keyof typeof tags)[]

const scratch = new Map<string, WeakRef<Database>>()

function removeScratch(dir: string) {
  try {
    rmSync(join(dir, 'completed.sqlite'), { force: true })
    rmdirSync(dir)
    scratch.delete(dir)
  } catch { /* Retry leftover files on a later startup. */ }
}

let initialized = false
function initializeScratch(root: string) {
  if (initialized) return
  initialized = true
  process.once('exit', () => {
    for (const [dir, ref] of scratch) {
      try { ref.deref()?.close() } catch { continue }
      removeScratch(dir)
    }
  })
  // A hard kill skips exit handlers. Only reclaim our own dead processes'
  // directories, leaving live or inaccessible processes alone.
  try {
    for (const name of readdirSync(root)) {
      const match = /^lanes-completed-([1-9]\d*)-[a-zA-Z0-9]{6}$/.exec(name)
      if (!match) continue
      try { process.kill(Number(match[1]), 0) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue
        const dir = join(root, name)
        try {
          const stat = lstatSync(dir)
          if (stat.isDirectory() && stat.uid === process.getuid?.()) removeScratch(dir)
        } catch { /* Another process may have already cleaned it up. */ }
      }
    }
  } catch { /* A writable temp directory need not be listable. */ }
}

// SQLite builds can force TEMP tables into memory even with temp_store=FILE.
// macOS SQLite cannot grow an unlinked file. Keep each Journal's private
// main database linked until close. Only the JSONL needs to survive a crash.
function scratchIndex() {
  const root = tmpdir()
  initializeScratch(root)
  const dir = mkdtempSync(join(root, `lanes-completed-${process.pid}-`))
  const path = join(dir, 'completed.sqlite')
  let db: Database | undefined
  try {
    db = new Database(path)
    db.exec(`
      PRAGMA locking_mode=EXCLUSIVE;
      PRAGMA journal_mode=MEMORY;
      PRAGMA synchronous=OFF;
      PRAGMA cache_size=-1024;
      PRAGMA mmap_size=0;
      PRAGMA temp_store=FILE;
      CREATE TABLE partial(rec TEXT, id TEXT, body TEXT, PRIMARY KEY(rec,id)) WITHOUT ROWID;
      CREATE TABLE finished(n INTEGER PRIMARY KEY, rec TEXT, id TEXT, event TEXT, prompt TEXT,
        thread TEXT, lane TEXT, ms INTEGER, version INTEGER, run_ts TEXT, run_id TEXT, body TEXT, UNIQUE(rec,id));
      CREATE INDEX by_rec ON finished(rec,n);
      CREATE INDEX by_time ON finished(rec,ms);
      CREATE INDEX by_event ON finished(rec,event,n);
      CREATE INDEX by_prompt ON finished(prompt,n);
      CREATE INDEX by_thread ON finished(thread,n);
      CREATE INDEX by_lane ON finished(rec,lane,n);
      CREATE INDEX last_run ON finished(lane,run_ts DESC,n DESC,run_id) WHERE run_ts IS NOT NULL;
      CREATE TABLE tagged(tag TEXT, n INTEGER, PRIMARY KEY(tag,n)) WITHOUT ROWID;
      CREATE INDEX by_row ON tagged(n);
      CREATE TABLE matters(subject TEXT, met TEXT, n INTEGER, PRIMARY KEY(subject,met,n)) WITHOUT ROWID;
      CREATE INDEX by_matter_row ON matters(n);
      CREATE TABLE shown(event TEXT, version INTEGER, n INTEGER, PRIMARY KEY(event,version,n)) WITHOUT ROWID;
      CREATE INDEX by_digest ON shown(n);
      CREATE TABLE news(n INTEGER PRIMARY KEY, event TEXT UNIQUE, threshold INTEGER, visible INTEGER, pending INTEGER);
      CREATE INDEX unseen ON news(n) WHERE pending=1;
      CREATE INDEX digest_news ON news(n) WHERE pending=1 AND visible=1;
      CREATE TRIGGER mark_shown AFTER INSERT ON shown BEGIN
        UPDATE news SET pending=0 WHERE event=NEW.event AND threshold<=NEW.version;
      END;
      CREATE TRIGGER retract_shown AFTER DELETE ON shown BEGIN
        UPDATE news SET pending=(threshold>COALESCE((SELECT max(version) FROM shown WHERE event=OLD.event),0))
          WHERE event=OLD.event AND threshold<=OLD.version;
      END;
    `)
    scratch.set(dir, new WeakRef(db))
    return { db, dir }
  } catch (error) {
    db?.close()
    removeScratch(dir)
    throw error
  }
}

export class CompletedRows {
  private index = scratchIndex()
  private db = this.index.db
  private recent = new Map<string, { row: Row; bytes: number }>()
  private recentBytes = 0

  close() {
    this.db.close()
    removeScratch(this.index.dir)
  }
  // Point lookups and writes preserve identity for a turn. Bulk reads can
  // reuse those objects, but must never evict them by walking the history.
  private remember(row: Row, body?: string) {
    const key = row.rec + ':' + row.id
    const old = this.recent.get(key)
    if (old) { this.recentBytes -= old.bytes; this.recent.delete(key) }
    if (!body) return
    const bytes = Buffer.byteLength(body)
    if (bytes > 512 * 1024) return
    this.recent.set(key, { row, bytes })
    this.recentBytes += bytes
    while (this.recent.size > 128 || this.recentBytes > 512 * 1024) {
      const first = this.recent.keys().next().value!
      this.recentBytes -= this.recent.get(first)!.bytes
      this.recent.delete(first)
    }
  }
  get(rec: Table, id: string): Row | undefined {
    const cached = this.recent.get(rec + ':' + id)
    if (cached) return cached.row
    const hit = this.db.query<Saved, [string, string]>('SELECT body FROM finished WHERE rec=? AND id=?').get(rec, id)
    if (!hit) return
    const row = JSON.parse(hit.body)
    this.remember(row, hit.body)
    return row
  }
  // Boot is a single writer with no observers. Batch its inserts so each
  // completed row doesn't need its own file transaction.
  replay(fold: () => number) {
    const count = this.db.transaction(fold)()
    this.recent.clear()
    this.recentBytes = 0
    return count
  }
  // Rows still open at a replay boundary may be settled much later in the file.
  // Keep them separate from finished rows and their derived delivery indexes.
  stage(row: Row) {
    this.db.query('INSERT INTO partial VALUES(?,?,?)').run(row.rec, row.id, JSON.stringify(row))
  }
  take(rec: Table, id: string): Row | undefined {
    const hit = this.db.query<Saved, [string, string]>('DELETE FROM partial WHERE rec=? AND id=? RETURNING body').get(rec, id)
    if (hit) return JSON.parse(hit.body)
  }
  *remaining(): Generator<Row & { rec: Table }> {
    for (const hit of this.db.query<Saved, []>('SELECT body FROM partial').iterate()) yield JSON.parse(hit.body)
    this.db.exec('DELETE FROM partial')
  }

  private replace(r: Row, body?: string) {
    if (r.rec === 'event') {
      this.db.query('DELETE FROM matters WHERE n=?').run(r.n)
      this.db.query('DELETE FROM news WHERE n=?').run(r.n)
    }
    this.db.query('DELETE FROM tagged WHERE n=?').run(r.n)
    this.db.query('DELETE FROM shown WHERE n=?').run(r.n)
    if (body === undefined) {
      this.db.query('DELETE FROM finished WHERE n=?').run(r.n)
      return
    }
    const key = (v: unknown) => typeof v === 'string' ? v : null
    this.db.query('INSERT OR REPLACE INTO finished VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(r.n, r.rec, r.id, key(r.event), key(r.prompt_id), key(r.thread), key(r.lane), Date.parse(r.ts), r.version,
        r.rec === 'run' && r.run ? r.ts : null, r.rec === 'run' && r.run ? String(r.run) : null, body)
    const tagRow = this.db.query('INSERT OR IGNORE INTO tagged VALUES(?,?)')
    for (const tag of keys) if (tags[tag](r)) tagRow.run(tag, r.n)
    for (const key of references(r)) tagRow.run(key, r.n)
    // Only committed digests affect this projection. A change to either side
    // (including an overlapping digest going back to queued) updates it.
    if (r.rec === 'event' && r.version > (Number(r.main_seen) || 0)) {
      const threshold = r.stopped_delivery ? 1 : r.version
      this.db.query('INSERT INTO news VALUES(?,?,?,?,?)').run(r.n, r.id, threshold, +inViews(r), +(threshold > this.shown(r.id)))
    }
    if (r.rec === 'event' && r.class !== 'joey' && Array.isArray(r.obligations)) {
      for (const o of r.obligations) if (o?.kind === 'joey' && o.state === 'met' && o.subject)
        this.db.query('INSERT OR IGNORE INTO matters VALUES(?,?,?)').run(o.subject, String(o.met_at ?? ''), r.n)
    }
    if (r.rec === 'msg' && r.kind === 'digest') {
      for (const [id, v] of Object.entries(r.events ?? {}))
        this.db.query('INSERT INTO shown VALUES(?,?,?)').run(id, Number(v) || 0, r.n)
    }
  }
  private update = this.db.transaction((r: Row, body?: string) => this.replace(r, body))
  put(r: Row, body?: string) {
    if (this.db.inTransaction) this.replace(r, body)
    else this.update(r, body)
    this.remember(r, body)
  }
  shown(id: string) {
    return this.db.query<{ v: number }, [string]>('SELECT max(version) AS v FROM shown WHERE event=?').get(id)?.v ?? 0
  }
  lastExit(event: string) {
    return this.db.query<{ n: number }, [string]>("SELECT max(n) AS n FROM finished WHERE rec='run' AND event=?").get(event)?.n ?? 0
  }

  // Covered by last_run. Old sessions still own their transcripts and jobs,
  // but only recent exits need the potentially large triggering message.
  lastRunHead(lane: string) {
    return this.db.query<{ ts: string; run: string }, [string]>(`SELECT run_ts AS ts,run_id AS run FROM finished
      WHERE lane=? AND run_ts IS NOT NULL ORDER BY run_ts DESC, n DESC LIMIT 1`).get(lane)
  }

  // Same tie-break as childLaneOwners: the later creation wins at equal times.
  lastRun(lane: string): Row | undefined {
    const hit = this.db.query<Saved, [string]>(`SELECT body FROM finished WHERE lane=? AND run_ts IS NOT NULL
      ORDER BY run_ts DESC, n DESC LIMIT 1`).get(lane)
    if (hit) return JSON.parse(hit.body)
  }

  *scan(rec: Table, selection?: Selection | 'unseen' | 'digest'): Generator<Row> {
    let where = 'rec=?'
    const args: (string | number)[] = [rec]
    if (selection === 'unseen' || selection === 'digest') {
      where += ' AND n IN (SELECT n FROM news WHERE pending=1' + (selection === 'digest' ? ' AND visible=1' : '') + ')'
    } else if (selection === 'recent') {
      // Seek the oldest of the last 128 completions using by_rec, then
      // stream forward in creation order for the merge with pending rows.
      where += ' AND n>=COALESCE((SELECT n FROM finished WHERE rec=? ORDER BY n DESC LIMIT 1 OFFSET 127),0)'
      args.push(rec)
    } else if (typeof selection === 'string' || selection && 'reference' in selection) {
      const tail = typeof selection === 'string' ? undefined : selection.tail
      where += ' AND n IN (SELECT n FROM tagged WHERE tag=?' + (tail ? ' ORDER BY n DESC LIMIT ?' : '') + ')'
      args.push(typeof selection === 'string' ? selection : selection.reference)
      if (tail) args.push(tail)
    } else if (selection) {
      if ('since' in selection) {
        // Sort only matching rowids, not the JSON payloads. A time range
        // ordered by n alone otherwise walks the entire by_rec index.
        where += ' AND n IN (SELECT n FROM finished WHERE rec=? AND ms>=?)'
        args.push(rec, selection.since)
      }
      else if ('matter' in selection) {
        where += ' AND n=(SELECT n FROM matters WHERE subject=? ORDER BY met DESC,n DESC LIMIT 1)'
        args.push(selection.matter)
      }
      else if ('event' in selection) { where += ' AND event=?'; args.push(selection.event) }
      else if ('prompt' in selection) { where += ' AND prompt=?'; args.push(selection.prompt) }
      else if ('thread' in selection) { where += ' AND thread=?'; args.push(selection.thread) }
      else if (selection.tail) {
        where += ' AND n IN (SELECT n FROM finished WHERE rec=? AND lane=? ORDER BY n DESC LIMIT ?)'
        args.push(rec, selection.lane, selection.tail)
      } else { where += ' AND lane=?'; args.push(selection.lane) }
    }
    // A nested read must not reset the caller's cursor. Never sort payloads in JS.
    const stmt = this.db.prepare<Saved & { id: string }, (string | number)[]>('SELECT id,body FROM finished WHERE ' + where + ' ORDER BY n')
    try {
      for (const hit of stmt.iterate(...args)) yield this.recent.get(rec + ':' + hit.id)?.row ?? JSON.parse(hit.body)
    } finally { stmt.finalize() }
  }
}
