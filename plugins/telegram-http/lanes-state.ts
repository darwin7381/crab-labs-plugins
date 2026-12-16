/**
 * lanes-state.ts — the state journal of the lanes mechanisms (docs/state-journal.md).
 *
 * One append-only file, <STATE_DIR>/lanes/state.jsonl, written by ONE writer (the tg daemon). Every transition of the five
 * mechanisms is one line:
 *   {"ts": ISO-8601 with ms, "rec": "msg|main|event|run|wake", "id": ..., "state": <new state>, ...fields}
 * The journal IS the persisted state: at boot the daemon folds it (load) and continues from there. A record's current state is
 * the merge of its lines in file order (a later line's fields replace earlier ones; a field written as null clears it). The fold also counts them:
 * `version` = how many lines the record has, so "changed since version v" is exact (a timestamp is not: two lines can share a millisecond).
 * `wake` lines (M4) are a log of decisions, not a record: they are not folded.
 */
import { appendFileSync, existsSync, mkdirSync } from 'fs'
import { fileLines } from './journal-files.ts'
import { peerHistory } from './peer-history.ts'
import { CompletedRows, inViews, matches, type Selection } from './lanes-completed.ts'
import { dirname } from 'path'

export type RecKind = 'msg' | 'main' | 'event' | 'run' | 'wake'
export type Table = Exclude<RecKind, 'wake'>
/** a folded record: its last state and every field its lines carried (created = the ts of its first line, n = creation order) */
export type Row = { ts: string; rec: RecKind; id: string; state: string; created: string; n: number; version: number; [k: string]: any }

const replayBytes = 16 * 1024 * 1024
const terminal = { event: 'closed', run: 'exited', msg: 'done', main: 'gone' }

export class Journal {
  private completed?: CompletedRows
  private active: Record<Table, Map<string, Row>> = { msg: new Map(), main: new Map(), event: new Map(), run: new Map() }
  messageCount = 0
  lastMessage = 0
  close() { this.completed?.close() }

  /** Last registered gen, including after it ended. Map insertion order is not registration order when a pid is reused. */
  lastMain: Row | null = null
  // Registrations survive /clear in the append-only journal. Its folded main row is keyed
  // by PID, so keep the paths while applying those same lines (including boot replay).
  private sessionFiles = new Map<string, { session_id: string; transcript: string; at: number }>()
  private registrationPid = 0
  mainTranscripts(pid: number, since: number) {
    return this.registrationPid === pid ? [...this.sessionFiles.values()].filter(f => f.at >= since) : []
  }
  // Older ACKs dropped the POST body. Carry its sentence across transitions and
  // PID changes only while the key is still in the main's pending resume list.
  private resumeTexts = new Map<string, string>()
  resumeText(key: string): string | undefined { return this.resumeTexts.get(key) }
  private n = 0
  /** Onsen step 3 (WO-143): read-only observers of each write (the folded row after it, and the line as written); not called by load(). Never throw into a write. */
  private observers: Array<(row: Row, line: Record<string, unknown>) => void> = []
  constructor(readonly path: string, private clock: () => number = Date.now) {}
  observe(fn: (row: Row, line: Record<string, unknown>) => void): void { this.observers.push(fn) }
  /** WO-147 (Onsen step 4a): read-only observers of every line as written, `wake` lines included (the observers above see folded records only, and a `wake`
   *  line folds into none); not called by load(). Never throw into a write. */
  private lineObservers: Array<(line: Record<string, unknown>) => void> = []
  observeLines(fn: (line: Record<string, unknown>) => void): void { this.lineObservers.push(fn) }

  /** fold the file (boot); returns how many lines were read */
  load(indexPeers = false, indexDir = dirname(this.path), warn: (message: string) => void = console.warn): number {
    if (!existsSync(this.path)) return 0
    const index = this.completed ??= new CompletedRows()
    return index.replay(() => {
      const count = this.fold(index, indexPeers, indexDir, warn)
      for (const row of index.remaining()) this.active[row.rec].set(row.id, row)
      return count
    })
  }

  private fold(index: CompletedRows, indexPeers: boolean, indexDir: string, warn: (message: string) => void) {
    let k = 0, from = 0, boundary = 0
    const consume = (line: Record<string, any>, next: number) => {
      this.apply(line, boundary ? index : undefined)
      k++
      from = next
      if (next - boundary < replayBytes) return
      // Schedule once for the tail, after startup unwinds and drops its cursors.
      if (!boundary) setImmediate(() => Bun.gc(true))
      boundary = next
      for (const table of Object.values(this.active)) {
        for (const row of table.values()) {
          if (row === this.lastMain) continue
          index.stage(row)
          table.delete(row.id)
        }
      }
      // A long synchronous startup gives JSC no idle time to reclaim decoded
      // payloads. Collect between large batches, never on the delivery path.
      Bun.gc(true)
    }
    if (indexPeers) {
      let folding = false
      try {
        peerHistory(indexDir, this.path, { fold: (line, next) => {
          folding = true
          consume(line, next)
          folding = false
        } })
        return k
      } catch (e) {
        // A failed fold (including scratch I/O) cannot safely be retried.
        if (folding) throw e
        // Index writes can fail after part of the journal has already been
        // folded. Finish the boot fold exactly once. Retries still need proof.
        warn(`lanes: peer index unavailable: ${e}`)
      }
    }
    for (const { text: l, next } of fileLines(this.path, true, from)) {
      if (!l) continue
      let j: any
      try { j = JSON.parse(l) } catch { continue }
      if (j && typeof j.rec === 'string' && typeof j.id === 'string') consume(j, next)
    }
    return k
  }

  /** Only the submitting turn and the quoted message are needed for a peer retry. */
  static peerTurn(path: string, at: string, ref: string, indexDir = dirname(path)): Journal {
    const past = new Journal(path)
    if (existsSync(path)) peerHistory(indexDir, path, { at, ref: String(ref ?? '').trim(), apply: line => past.apply(line) })
    return past
  }

  /** append one transition and apply it */
  write(rec: RecKind, id: string, state: string, fields: Record<string, unknown> = {}): Row | null {
    const line: Record<string, unknown> = { ts: new Date(this.clock()).toISOString(), rec, id, state }
    for (const [k, v] of Object.entries(fields)) if (v !== undefined && !(k in line)) line[k] = v
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
    appendFileSync(this.path, JSON.stringify(line) + '\n')
    const row = this.apply(line)
    if (row) for (const o of this.observers) { try { o(row, line) } catch {} }
    for (const o of this.lineObservers) { try { o(line) } catch {} }
    return row
  }

  private apply(line: Record<string, any>, staged?: CompletedRows): Row | null {
    if (!Object.hasOwn(this.active, line.rec)) return null
    const rec = line.rec as Table, tab = this.active[rec]
    let row = this.get(rec, line.id)
    if (rec === 'run' && row?.lane && 'lane' in line) this.runHeads.delete(row.lane)
    const wasFinished = !!row && !tab.has(line.id)
    row ??= staged?.take(rec, line.id)
    // Small updates can touch many large bodies. Keep those on disk until
    // the final fold, even if this transition leaves them open.
    const restage = row && !tab.has(line.id) ? staged : undefined
    if (!row) {
      row = { created: line.ts, n: ++this.n, version: 0 } as Row
      if (rec === 'msg') { this.messageCount++; this.lastMessage = row.n }
    }
    for (const [k, v] of Object.entries(line)) { if (k === 'version') continue; if (v === null) delete row[k]; else row[k] = v }
    if (line.rec === 'main' && 'resume_items' in line) {
      const pending = new Map<string, string>()
      for (const e of line.resume_items ?? []) {
        const text = e.create?.body?.text ?? e.text ?? this.resumeTexts.get(e.key)
        if (text && !e.withdrawn && !e.superseded) pending.set(e.key, text)
      }
      this.resumeTexts = pending
    }
    if (line.rec === 'main' && line.pid != null) {
      row.session_started_at = line.ts   // a new registration can reuse a pid (including /clear); later turn writes only advance row.ts
      const pid = Number(line.pid)
      if (pid !== this.registrationPid) { this.registrationPid = pid; this.sessionFiles.clear() }
      if (typeof line.session_id === 'string' && typeof line.transcript_path === 'string')
        this.sessionFiles.set(line.session_id, { session_id: line.session_id, transcript: line.transcript_path, at: Date.parse(line.ts) })
      this.lastMain = row
    }
    if (rec === 'run' && row.lane) this.runHeads.delete(row.lane)
    row.version++
    const finished = row.state === terminal[rec]
    if (finished || wasFinished) {
      this.completed ??= new CompletedRows()
      this.completed.put(row, finished ? JSON.stringify(row) : undefined)
    }
    if (finished) tab.delete(line.id)
    else if (restage && row !== this.lastMain) restage.stage(row)
    else tab.set(line.id, row)
    return row
  }

  get(rec: Table, id: string): Row | undefined {
    if (typeof id !== 'string') return
    return this.active[rec].get(id) ?? (rec === 'main' && id === this.lastMain?.id ? this.lastMain : undefined)
      ?? this.completed?.get(rec, id)
  }

  /** Retried work keeps its original creation order even when reopened. */
  pending(rec: Table, pred: (r: Row) => boolean = () => true): Row[] {
    return Array.from(this.active[rec].values()).filter(pred).sort((a, b) => a.n - b.n)
  }
  *scan(rec: Table, selection?: Selection | 'unseen' | 'digest'): Generator<Row> {
    const active = this.pending(rec, r => selection === 'digest' ? inViews(r) : !selection || selection === 'unseen' || matches(r, selection))
    let i = 0
    if (this.completed) for (const row of this.completed.scan(rec, selection)) {
      while (i < active.length && active[i]!.n < row.n) yield active[i++]!
      yield row
    }
    while (i < active.length) yield active[i++]!
  }
  rows(rec: Table, pred: (r: Row) => boolean = () => true, selection?: Selection): Row[] {
    const rows: Row[] = []
    for (const r of this.scan(rec, selection)) if (pred(r)) rows.push(r)
    return rows
  }
  hasTaskCheck(key: string) {
    for (const _ of this.scan('msg', { reference: 'check:' + key })) return true
    return false
  }
  deliveries(item: string) { return this.scan('msg', { reference: 'item:' + item }) }
  runsFor(event: string) { return this.scan('run', { reference: 'run:' + event }) }

  // Cache only small headers (including negative lookups) for the current
  // visible set. A run transition invalidates both its old and new lane.
  private runHeads = new Map<string, { ts: string; run: string } | null>();
  *childRuns(lanes: Iterable<{ id: string }>, since = -Infinity) {
    yield* this.pending('run', r => r.state === 'running')
    if (!this.completed) return
    const visible = new Map<string, { ts: string; run: string } | null>()
    for (const { id } of lanes) {
      const head = this.runHeads.has(id) ? this.runHeads.get(id)! : this.completed.lastRunHead(id)
      visible.set(id, head)
      if (!head) continue
      if (Date.parse(head.ts) < since) {
        yield { ...head, lane: id, state: 'exited' }
      } else {
        const last = this.completed.lastRun(id)
        if (last) yield last
      }
    }
    this.runHeads = visible
  }
  lastExit(event: string) { return this.completed?.lastExit(event) ?? 0 }

  /** Only a done digest is durable evidence. An in-flight digest can still
   * return to queued, in which case it must stop hiding the events it carried. */
  shownVersion() {
    const transit = this.pending('msg', r => r.kind === 'digest' && (r.state === 'bound' || r.state === 'offered'))
    return (id: string) => {
      let v = this.completed?.shown(id) ?? 0
      for (const r of transit) v = Math.max(v, Number(r.events?.[id]) || 0)
      return v
    }
  }
  *unseenEvents(selection: 'unseen' | 'digest' = 'unseen') {
    const shown = this.shownVersion()
    for (const e of this.scan('event', selection)) {
      const seen = shown(e.id)
      if (!(e.stopped_delivery && seen) && e.version > Math.max(seen, Number(e.main_seen) || 0)) yield e
    }
  }

  /** what GET /lanes/state serves: every folded record of each mechanism */
  snapshot(extra: Record<string, unknown> = {}): Record<string, unknown> {
    const strip = (r: Row) => { const { n, watch_result, ...rest } = r; return rest }
    const rows = (rec: Table) => Array.from(this.scan(rec), strip)
    return { ...extra, msg: rows('msg'), main: rows('main'), event: rows('event'), run: rows('run') }
  }
}
