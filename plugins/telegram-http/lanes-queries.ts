import { stateObject } from './lanes-sqlite.ts'
import { schedulerAnswerOk } from './lanes-boundary.ts'
import { owed, type Ob } from './lanes-events.ts'
import type { Database } from 'bun:sqlite'
import type { Row, Table } from './lanes-state.ts'
import { archivedRow } from './lanes-gzip.ts'

/** M3 (PL1): the views (digest, activity list, a thread's summary) show every event record the main did not handle itself. A record that rides on
 *  another is shown by its host: a gated message of a flood or hold episode (its head), an alert repeat that got no run of its own (its origin). */
export function inViews(e: Row): boolean {
  return e.owner !== 'main' && !(e.episode && e.episode !== e.id) && !(e.repeat_of && !e.obligations?.length)
}

export function refusedLaneReceipt(o: Ob): boolean {
  return (o.by === 'receipt' || o.by === 'btcc-receipt') && o.ref != null && !schedulerAnswerOk(o.ref).ok
}

const tags = {
  refusedReceipts: (r: Row) => Array.isArray(r.obligations) && r.obligations.some(o =>
    o?.kind === 'receipt' && o.state === 'met' && refusedLaneReceipt(o)),
  pendingItemReceipts: (r: Row) => r.onsen_items?.length && Array.isArray(r.obligations) && r.obligations.some(o =>
    o?.kind === 'receipt' && owed(o)),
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
  resume: (r: Row) => r.resume_claim && !r.resume_claim.waiting,
  items: (r: Row) => r.onsen_items?.length,
}
// Multi-valued fields use the same reverse index as the presence tags.
// Prefixes distinguish identical IDs across fields and record types.
function* references(r: Row): Generator<string> {
  if (r.rec === 'msg') {
    if (r.kind === 'digest') {
      if (Array.isArray(r.cards)) for (const id of r.cards) yield 'card:' + Number(id)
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
    for (const entries of [[r.ev], r.extra, r.steered]) if (Array.isArray(entries)) for (const ev of entries) {
      if (ev?.id) yield 'run:' + ev.id
      if (Array.isArray(ev?.onsen_items)) for (const ref of ev.onsen_items)
        if (ref?.onsen_item_id) yield 'run-item:' + ref.onsen_item_id
    }
  }
}
export type Selection = 'recent' | keyof typeof tags | { matter: string } | { reference: string; tail?: number; usePointCache?: true } | { event: string } | { prompt: string } | { since: number } | { thread: string } | { lane: string; tail?: number }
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


export type Saved = Pick<Row, 'rec'|'id'|'ts'|'state'|'created'|'n'|'version'> & { fields: string; block: number | null }
export function decode(db: Database, hit: Saved): Row {
  if (hit.block != null) return archivedRow(db,hit,hit.block)
  const { rec, id, ts, state, created, n, version } = hit
  const row = { rec, id, ts, state, created, n, version, ...stateObject(db,hit.fields) }
  // Explicit legacy nulls shadow the physical order and creation columns.
  if (row.n === null) delete row.n
  if (row.created === null) delete row.created
  return row
}
const columns = 'id,rec,ts,state,created,n,version,fields,block'
// Query the two indexes directly. SQLite can materialize a UNION view
// with mixed NULL / column affinities before sorting or applying LIMIT.
const keyColumns = 'id,rec,ts,state,created,n,version'
export const lookupSQL = `SELECT ${keyColumns},fields,NULL AS block FROM rows WHERE rec=?1 AND id=?2
  UNION ALL SELECT ${keyColumns},NULL,block FROM archived WHERE rec=?1 AND id=?2`
export const promptSQL = `SELECT ${keyColumns},fields,NULL AS block FROM rows INDEXED BY rows_by_prompt
  WHERE terminal=1 AND rec=?1 AND prompt=?2
  UNION ALL SELECT ${keyColumns},NULL,block FROM archived INDEXED BY archived_by_prompt
  WHERE rec=?1 AND prompt=?2 ORDER BY n`
export const headSQL = `SELECT run_ts AS ts,run_id AS run,n FROM rows WHERE lane=?1 AND run_ts IS NOT NULL
  UNION ALL SELECT run_ts,run_id,n FROM archived WHERE lane=?1 AND run_ts IS NOT NULL ORDER BY ts DESC,n DESC LIMIT 1`
export function tagSQL(tail = false) {
  const where = ' WHERE terminal=1 AND rec=?1 AND n IN (SELECT n FROM tagged WHERE tag=?2' +
    (tail ? ' ORDER BY n DESC LIMIT ?3' : '') + ')'
  return `SELECT ${keyColumns},fields,NULL AS block FROM rows${where}
    UNION ALL SELECT ${keyColumns},NULL,block FROM archived${where} ORDER BY n`
}
export const waitingSQL = "SELECT body FROM waiting_events WHERE n IN (SELECT n FROM tagged WHERE tag='waiting') ORDER BY n"
export const recentSQL = `SELECT ${keyColumns},fields,NULL AS block FROM rows WHERE terminal=1 AND rec=?1
  AND n>=COALESCE((SELECT n FROM rows WHERE terminal=1 AND rec=?1 ORDER BY n DESC LIMIT 1 OFFSET 127),0) ORDER BY n`
const keys = Object.keys(tags) as (keyof typeof tags)[]
export class RowQueries {
  constructor(readonly db: Database) {}
  protected saved(rec: Table, id: string) {
    return this.db.query<Saved, [string, string]>(lookupSQL).get(rec, id)
  }
  get(rec: Table, id: string): Row | undefined {
    const hit = this.saved(rec,id)
    if (hit) return decode(this.db, hit)
  }

  project(r: Row, finished: boolean, n = r.n) {
    if (r.rec === 'event') {
      this.db.query('DELETE FROM waiting_events WHERE n=?').run(n)
      if (finished && tags.waiting(r)) this.db.query('INSERT INTO waiting_events VALUES(?,?)').run(n,JSON.stringify(r))
      this.db.query('DELETE FROM matters WHERE n=?').run(n)
      this.db.query('DELETE FROM news WHERE n=?').run(n)
    }
    this.db.query('DELETE FROM tagged WHERE n=?').run(n)
    this.db.query('DELETE FROM shown WHERE n=?').run(n)
    if (r.rec === 'msg') this.db.query('DELETE FROM handoff_wakes WHERE n=?').run(n)
    if (!finished) return
    if (r.rec === 'msg' && Array.isArray(r.handoff_wakes)) for (const at of r.handoff_wakes)
      this.db.query('INSERT INTO handoff_wakes VALUES(?,?)').run(n,at)
    const tagRow = this.db.query('INSERT OR IGNORE INTO tagged VALUES(?,?)')
    for (const tag of keys) if (tags[tag](r)) tagRow.run(tag, n)
    for (const key of references(r)) tagRow.run(key, n)
    // Only committed digests affect this projection. A change to either side
    // (including an overlapping digest going back to queued) updates it.
    if (r.rec === 'event' && r.version > (Number(r.main_seen) || 0)) {
      const threshold = r.stopped_delivery ? 1 : r.version
      this.db.query('INSERT INTO news VALUES(?,?,?,?,?)').run(n, r.id, threshold, +inViews(r), +(threshold > this.shown(r.id)))
    }
    if (r.rec === 'event' && r.class !== 'joey' && Array.isArray(r.obligations)) {
      for (const o of r.obligations) if (o?.kind === 'joey' && o.state === 'met' && o.subject)
        this.db.query('INSERT OR IGNORE INTO matters VALUES(?,?,?)').run(o.subject, String(o.met_at ?? ''), n)
    }
    if (r.rec === 'msg' && r.kind === 'digest') {
      for (const [id, v] of Object.entries(r.events ?? {}))
        this.db.query('INSERT INTO shown VALUES(?,?,?)').run(id, Number(v) || 0, n)
    }
  }
  wakeTimes(since: number) {
    return this.db.query<{ at_ms: number },[number]>('SELECT at_ms FROM handoff_wakes WHERE at_ms>? ORDER BY at_ms').all(since).map(r => r.at_ms)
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
    return this.db.query<{ ts: string; run: string; n:number }, [string]>(headSQL).get(lane)
  }

  lastRun(lane: string): Row | undefined {
    const hit = this.db.query<Saved, [string]>(`SELECT ${keyColumns},fields FROM rows WHERE lane=? AND run_ts IS NOT NULL
      ORDER BY run_ts DESC,n DESC LIMIT 1`).get(lane)
    if (hit) return decode(this.db,hit)
  }

  hasReference(reference: string) {
    return !!this.db.query('SELECT 1 FROM tagged WHERE tag=? LIMIT 1').get(reference)
  }

  *scan(rec: Table, selection?: Selection | 'unseen' | 'digest'): Generator<Row> {
    if (selection === 'waiting' && rec === 'event') {
      // A closed event may still carry a live mailbox decision.
      const stmt = this.db.prepare<{body:string},[]>(waitingSQL)
      try { for (const hit of stmt.iterate()) yield stateObject(this.db,hit.body) }
      finally { stmt.finalize() }
      return
    }
    let sql: string | undefined
    let where = 'rec=?'
    const args: (string | number)[] = [rec]
    if (selection === 'unseen' || selection === 'digest') {
      where += ' AND n IN (SELECT n FROM news WHERE pending=1' + (selection === 'digest' ? ' AND visible=1' : '') + ')'
    } else if (selection === 'recent') {
      const stmt = this.db.prepare<Saved,[string]>(recentSQL)
      try { for (const hit of stmt.iterate(rec)) yield decode(this.db,hit) }
      finally { stmt.finalize() }
      return
    } else if (typeof selection === 'string' || selection && 'reference' in selection) {
      const tail = typeof selection === 'string' ? undefined : selection.tail
      sql = tagSQL(!!tail)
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
      else if ('prompt' in selection) { sql = promptSQL; args.push(selection.prompt) }
      else if ('thread' in selection) { where += ' AND thread=?'; args.push(selection.thread) }
      else if (selection.tail) {
        where += ' AND n IN (SELECT n FROM finished WHERE rec=? AND lane=? ORDER BY n DESC LIMIT ?)'
        args.push(rec, selection.lane, selection.tail)
      } else { where += ' AND lane=?'; args.push(selection.lane) }
    }
    // A nested read must not reset the caller's cursor. Never sort payloads in JS.
    const previous = typeof selection === 'object' && 'usePointCache' in selection && selection.usePointCache ? undefined : { rows:new Map() }
    const stmt = this.db.prepare<Saved & { id: string }, (string | number)[]>(sql ?? `SELECT ${columns} FROM finished WHERE ` + where + ' ORDER BY n')
    try {
      for (const hit of stmt.iterate(...args)) yield hit.block == null ? decode(this.db, hit) : archivedRow(this.db,hit,hit.block,previous)
    } finally { stmt.finalize() }
  }
}
