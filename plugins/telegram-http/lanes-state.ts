// Public lanes API. The store commits before publishing changes to live callers.
import type { ItemWrite, ItemWriter } from './onsen-item-writes.ts'
import { dirname } from 'node:path'
import { afterStateCommit, checkState, fatal, lockState, onStateFailure, stateError } from './lanes-sqlite.ts'
import { peerHistory } from './peer-history.ts'
import { databasePath, finishImport, LaneStore, projectionVersion, retireIndexes, terminal, type Change } from './lanes-store.ts'
import { expire } from './lanes-retention.ts'
import { inViews, matches, type Selection } from './lanes-queries.ts'

export type RecKind = 'msg' | 'main' | 'event' | 'run' | 'wake'
export type Table = Exclude<RecKind, 'wake'>
/** a folded record: its last state and every field its lines carried (created = the ts of its first line, n = creation order) */
export type Row = { ts: string; rec: RecKind; id: string; state: string; created: string; n: number; version: number; [k: string]: any }

type PendingItem = {serial:number; event:string; payload:string; attempts:number}
const itemBatch = 32
function reminder(payload:string): ItemWrite | undefined {
  try {
    const write = JSON.parse(payload)
    if (typeof write?.key === 'string' && write.key && write.item?.kind === 'self' &&
        Array.isArray(write.item.refs) && typeof write.item.body?.text === 'string') return write
  } catch {}
}

export class Journal {
  private store?: LaneStore
  private closed = false
  private fault?:Error
  private unsubscribe?:()=>void
  get failed() { return !!this.fault }
  private reportFailure?: (error:Error)=>void
  onStateError(handler:(error:Error)=>void) {
    this.reportFailure = handler
    if (this.fault) handler(this.fault)
  }
  // Latch before invoking any callback, including shutdown and alerting.
  // All facades sharing this connection must also refuse an in-flight COMMIT.
  fail(error:unknown) {
    if (this.fault) return
    this.fault = stateError(error)
    if (this.store) lockState(this.store.db,this.fault)
    this.reportFailure?.(this.fault)
  }
  private checked<T>(run:()=>T):T {
    try { return run() }
    catch (e) {
      if (fatal(e)) this.fail(e)
      throw this.fault ?? e
    }
  }
  private active: Record<Table, Map<string, Row>> = { msg: new Map(), main: new Map(), event: new Map(), run: new Map() }
  messageCount = 0
  lastMessage = 0
  lastMain: Row | null = null
  projectionsReady?: Promise<void>
  close() {
    this.closed = true
    this.unsubscribe?.()
    this.unsubscribe = undefined
    this.store?.close()
    this.store = undefined
    this.projectionsReady = undefined
  }
  private checkProjections() {
    if (this.projectionsReady) throw Error('lane projections are rebuilding')
  }
  private async rebuild(store: LaneStore) {
    do {
      await Bun.sleep(5)
      if (this.store !== store) return
      if (this.checked(()=>store.rebuildBatch())) break
    } while (true)
    this.projectionsReady = undefined
  }
  mainTranscripts(pid: number, since: number) {
    return this.store?.meta().pid === pid ? this.store.sessions().filter(f => f.at >= since) : []
  }
  handoffWakes(since: number) {
    this.checkProjections()
    const times = this.store?.wakeTimes(since) ?? []
    for (const r of this.pending('msg')) for (const t of r.handoff_wakes ?? []) if (t > since) times.push(t)
    return times.sort((a,b) => a-b)
  }
  resumeText(key: string) { return this.store?.resume(key) }
  expire(now?: number, days?: number, limit?: number) {
    if (this.reader) throw Error('read-only journal')
    return expire(this.open().db,now,days,limit)
  }
  /** Onsen step 3 (WO-143): read-only observers of each write (the folded row after it, and the line as written); not called by load(). Never throw into a write. */
  private observers: Array<(row: Row, line: Record<string, unknown>) => void> = []
  constructor(readonly path: string, private clock: () => number = Date.now, private readonly reader = false) {
    this.path = databasePath(path)
  }
  observe(fn: (row: Row, line: Record<string, unknown>) => void, consistency?: 'required'): void {
    this.observers.push((row,line)=>{
      try { fn(row,line) } catch (e) { this.observerError(e,consistency==='required') }
    })
  }
  /** WO-147 (Onsen step 4a): read-only observers of every line as written, `wake` lines included (the observers above see folded records only, and a `wake`
   *  line folds into none); not called by load(). Never throw into a write. */
  private lineObservers: Array<(line: Record<string, unknown>) => void> = []
  observeLines(fn: (line: Record<string, unknown>) => void): void { this.lineObservers.push(fn) }


  private open(log = console.warn) {
    if (this.fault) throw this.fault
    if (this.closed) throw Error('lane Journal closed')
    if (!this.store) {
      // Verification must not run writer recovery, even for a missing file.
      if (this.reader) return this.store = new LaneStore(this.path,true)
      const source = this.path.replace(/\.db$/, '.jsonl')
      const store = new LaneStore(this.path,false,log)
      try {
        checkState(store.db)
        if (source !== this.path) finishImport(store.db,source)
        this.unsubscribe = onStateFailure(store.db,error=>this.fail(error))
        this.store = store
      } catch (e) { store.close(); throw e }
    }
    return this.store
  }
  load(_indexPeers = false, indexDir = dirname(this.path), warn: (message: string) => void = console.warn): number {
    const store = this.open(warn)
    if (!this.reader) retireIndexes(indexDir)
    const meta = store.meta()
    if (meta.projection_version > projectionVersion || (this.reader && meta.projection_version !== projectionVersion))
      throw Error('unsupported lane projection version')
    if (meta.projection_version < projectionVersion && !this.projectionsReady) {
      this.projectionsReady = this.rebuild(store)
      this.projectionsReady.catch(e => warn('lane projection rebuild failed: '+e))
    }
    this.messageCount = meta.messages
    this.lastMessage = meta.last_message
    this.runHeads.clear()
    for (const tab of Object.values(this.active)) tab.clear()
    for (const row of store.active()) this.active[row.rec as Table].set(row.id,row)
    this.lastMain = null
    if (meta.last_main != null) this.lastMain = this.get('main',meta.last_main) ?? null
    return store.count()
  }

  static peerTurn(path: string, at: string, ref: string, _indexDir = dirname(path)): Journal {
    const past = new Journal(path,Date.now,true)
    peerHistory(path, at, String(ref ?? '').trim(), row => {
      past.active[row.rec as Table].set(row.id,row)
      if (row.rec === 'main') past.lastMain = row
    })
    return past
  }

  afterCommit(callback:()=>void) {
    afterStateCommit(this.open().db,()=>callback)
  }

  // The spool is outside SQLite. Retain the exact request, including the
  // original idempotency key, until the durable writer accepts it.
  private flushing = false
  private quarantineAfter = 0
  onQuarantine?: (message:string)=>void
  // Reconcile both new and pre-upgrade quarantine rows, even without an
  // Item client. The key is independent of the possibly broken JSON payload.
  flushQuarantine() {
    if (!this.store || this.reader || this.failed) return
    const db = this.store.db
    if (db.inTransaction) throw Error('cannot alert inside a state transaction')
    try {
      const rows = db.query<{id:number;serial:number;event:string;item_key:string|null;payload:string;reason:string},[number,number]>(
        'SELECT * FROM quarantined_items WHERE alerted=0 AND id>? ORDER BY id LIMIT ?').all(this.quarantineAfter,itemBatch)
      // A down alert sink must not prevent the next page's local deadlines.
      // Start over after a sweep. Only the durable flag retires a row.
      this.quarantineAfter = rows.length === itemBatch ? rows.at(-1)!.id : 0
      for (const row of rows) {
        const event = this.activeRow('event',row.event)
        const key = row.item_key ?? reminder(row.payload)?.key
        if (event && Array.isArray(event.obligations)) {
          let changed = false
          const obligations = event.obligations.map(o => {
            if (!o.self || o.self.id || o.self.complete || (key && o.self.key !== key) ||
                (o.state !== 'open' && o.state !== 'handed')) return o
            changed = true
            return {...o,self:undefined,local_reminder:true}
          })
          if (changed) this.write('event',event.id,event.state,{obligations})
        }
        if (!this.onQuarantine) continue
        try { this.onQuarantine('lanes: reminder '+row.serial+' quarantined #'+row.id+' ('+row.reason+')') }
        catch { continue } // The sink refused it. Retry on the next tick or boot.
        db.query('UPDATE quarantined_items SET alerted=1 WHERE id=?').run(row.id)
      }
    } catch (e) { this.fail(e); throw e }
  }
  flushItems(writer:ItemWriter,event?:string) {
    if (this.flushing || !this.store || this.reader) return false
    const db = this.open().db
    this.flushing = true
    try {
      const rows = event === undefined
        ? db.query<PendingItem,[number]>('SELECT * FROM pending_items ORDER BY serial LIMIT ?').all(itemBatch)
        : db.query<PendingItem,[string,number]>('SELECT * FROM pending_items WHERE event=? ORDER BY serial LIMIT ?').all(event,itemBatch)
      if (!rows.length) return false

      const blocked = new Set<string>(), done:number[] = [], retry:number[] = []
      const bad:{serial:number;reason:string}[] = []
      const until = performance.now()+8
      let failure:unknown
      for (const row of rows) {
        // A completion must not overtake a temporarily rejected creation.
        if (blocked.has(row.event)) continue
        const write = reminder(row.payload)
        if (!write) bad.push({serial:row.serial,reason:'invalid payload'})
        else try { writer(write); done.push(row.serial) }
        catch (e) {
          if (row.attempts >= 2) bad.push({serial:row.serial,reason:'writer rejected three times'})
          else {
            blocked.add(row.event)
            retry.push(row.serial)
            failure ??= e
          }
        }
        if (performance.now() >= until) break
      }

      // Never call the external writer or alert sink in a SQLite transaction.
      const ack = db.transaction(() => {
        const remove = db.query('DELETE FROM pending_items WHERE serial=?')
        for (const serial of done) remove.run(serial)
        for (const serial of retry) db.query('UPDATE pending_items SET attempts=attempts+1 WHERE serial=?').run(serial)
        for (const {serial,reason} of bad) {
          db.query(`INSERT INTO quarantined_items(serial,event,payload,reason,item_key)
            SELECT serial,event,payload,?,item_key FROM pending_items WHERE serial=?`).run(reason,serial)
          remove.run(serial)
        }
      })
      try { ack.immediate() }
      catch (e) { this.fail(e); throw e }
      if (bad.length) this.flushQuarantine()
      if (retry.length) throw failure
      return rows.length === itemBatch || done.length+bad.length < rows.length
    } finally { this.flushing = false }
  }

  private change(rec:RecKind,id:string,state:string,fields:Record<string,unknown>):Change {
    if (this.reader) throw Error('read-only journal')
    const line: Change = { ts: new Date(this.clock()).toISOString(), rec, id, state }
    for (const [k,v] of Object.entries(fields)) if (v !== undefined && !(k in line)) line[k] = v
    return line
  }

  write(rec: RecKind, id: string, state: string, fields: Record<string, unknown> = {}, pending?:ItemWrite[]): Row | null {
    const line = this.change(rec,id,state,fields)
    const store = this.open()
    let row: Row | null
    this.checked(()=>store.write(line,pending,result=>{
      row = result.row
      afterStateCommit(store.db,()=>{
        row = this.fold(line,result)
        // Another line in this batch may update the same live object.
        return ()=>this.notify(line,result.row)
      })
    }))
    return row!
  }

  // The hook has no context until pull returns. Bindings, nested claim
  // snapshots, ancillary main state and wakes share the outer commit.
  writePull(items:{id:string; fields:Record<string,unknown>}[], bind:(bound:Row[])=>void, wakes:string[], prompt:string) {
    this.checked(()=>this.open().writePull(()=>{
      const bound = items.map(({id,fields})=>this.write('msg',id,'bound',fields)!)
      bind(bound)
      for (const id of wakes) this.write('wake',id,'wake',{reason:`pulled into the running turn ${prompt}`})
    }))
    // A required observer may have latched a fault after COMMIT. The hook
    // must still refuse delivery even though this batch cannot roll back.
    if (this.fault) throw this.fault
  }

  private fold(line:Change, result:ReturnType<LaneStore['write']>) {
    const {id} = line, rec = line.rec as RecKind
    let { row, oldLane, ordinal } = result
    if (row && rec !== 'wake') {
      const tab = this.active[rec]
      const before = tab.get(id) ?? (rec === 'main' && this.lastMain?.id === id ? this.lastMain : undefined)
      if (rec === 'run') {
        if (oldLane) this.runHeads.delete(oldLane)
        if (row.lane) this.runHeads.delete(row.lane)
      }
      if (before) {
        for (const k of Object.keys(before)) if (!Object.hasOwn(row,k)) delete before[k]
        row = Object.assign(before,row)
      }
      if (row.state === terminal[rec]) tab.delete(id)
      else tab.set(id,row)
      if (rec === 'msg' && row.version === 1) { this.messageCount++; this.lastMessage = ordinal }
      if (rec === 'main' && line.pid != null) this.lastMain = row
    }
    return row
  }

  private notify(line:Change,row:Row|null) {
    if (row) for (const o of this.observers) o(row,line)
    for (const o of this.lineObservers) {
      try { o(line) } catch (e) { this.observerError(e,false) }
    }
  }
  private observerError(e:unknown, required:boolean) {
    if (required || fatal(e)) this.fail(e)
    else console.error('lanes: journal observer failed',e)
  }

  get(rec: Table, id: string): Row | undefined {
    if (typeof id !== 'string') return
    return this.active[rec].get(id) ?? (rec === 'main' && id === this.lastMain?.id ? this.lastMain : undefined)
      ?? this.store?.get(rec, id)
  }

  /** Retried work keeps its original creation order even when reopened. */
  pending(rec: Table, pred: (r: Row) => boolean = () => true): Row[] {
    return Array.from(this.active[rec].values()).filter(pred).sort((a, b) => a.n - b.n)
  }
  *scan(rec: Table, selection?: Selection | 'unseen' | 'digest'): Generator<Row> {
    if (selection && selection !== 'recent') this.checkProjections()
    const active = this.pending(rec, r => selection === 'digest' ? inViews(r) : !selection || selection === 'unseen' || matches(r, selection))
    let i = 0
    if (this.store) for (const row of this.store.scan(rec, selection)) {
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
  hasBatch(mail: number) {
    this.checkProjections()
    return this.pending('event',r => matches(r,{reference:'batched:'+mail})).length > 0
      || !!this.store?.hasReference('batched:'+mail)
  }
  activeRow(rec: Table, id: string) { return this.active[rec].get(id) }
  messageDone(id: string) {
    return !!this.store?.db.query(`SELECT 1 FROM rows WHERE rec='msg' AND id=?1 AND terminal=1
      UNION ALL SELECT 1 FROM archived WHERE rec='msg' AND id=?1 LIMIT 1`).get(id)
  }
  hasTaskCheck(key: string) {
    for (const _ of this.scan('msg', { reference: 'check:' + key })) return true
    return false
  }
  deliveries(item: string) { return this.scan('msg', { reference: 'item:' + item }) }
  runsFor(event: string) { return this.scan('run', { reference: 'run:' + event }) }

  // Cache only small headers (including negative lookups) for the current
  // visible set. A run transition invalidates both its old and new lane.
  private runHeads = new Map<string, { ts: string; run: string; n:number } | null>();
  *childRuns(lanes: Iterable<{ id: string }>, since = -Infinity) {
    yield* this.pending('run', r => r.state === 'running')
    if (!this.store) return
    const visible = new Map<string, { ts: string; run: string; n:number } | null>()
    for (const { id } of lanes) {
      const head = this.runHeads.has(id) ? this.runHeads.get(id)! : this.store.lastRunHead(id)
      visible.set(id, head)
      if (!head) continue
      if (Date.parse(head.ts) < since) {
        yield { ...head, lane: id, state: 'exited' }
      } else {
        const last = this.store.lastRun(id)
        if (last?.n === head.n) yield last
        else yield { ...head, lane:id, state:'exited' }
      }
    }
    this.runHeads = visible
  }
  lastExit(event: string) { return this.store?.lastExit(event) ?? 0 }

  /** Only a done digest is durable evidence. An in-flight digest can still
   * return to queued, in which case it must stop hiding the events it carried. */
  shownVersion() {
    this.checkProjections()
    const transit = this.pending('msg', r => r.kind === 'digest' && (r.state === 'bound' || r.state === 'offered'))
    return (id: string) => {
      let v = this.store?.shown(id) ?? 0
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
