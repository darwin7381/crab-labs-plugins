// The only writer is the tg daemon (or the importer before publication).
// Neither SQLite corruption nor a failed migration permits rebuilding an empty store.
import { constants, Database } from 'bun:sqlite'
import { closeSync, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { createHash, randomUUID } from 'node:crypto'
import { observeState, openObserved } from './lanes-sqlite.ts'
import { snapshotLease, writerLease } from './lanes-snapshot.ts'
import { archiveDir, archivePath, checkRow, databaseId, readBlock, verifiedBlock, verifyFirstAppend, type Block } from './lanes-gzip.ts'
import { archiveEvidence, evidenceSchema } from './lanes-call-evidence.ts'
import { expire, history } from './lanes-retention.ts'
import { stageLaneHistory } from './lanes-history.ts'
import { peerReference } from './lanes-digest.ts'
import { journalLines } from './journal-files.ts'
import { RowQueries, decode, type Saved } from './lanes-queries.ts'
import type { ItemWrite } from './onsen-item-writes.ts'
import type { Row, Table } from './lanes-state.ts'
import schema from './lanes-schema.sql' with { type: 'text' }

// Bump together with the seed in lanes-schema.sql whenever projection rules change.
export const projectionVersion = 3
export const terminal = { event: 'closed', run: 'exited', msg: 'done', main: 'gone' }
export type Change = { ts: string; rec: string; id: string; state: string; [key: string]: any }
export const statePath = (dir: string) => join(dir, 'lanes', 'state.db')
// Inbox readers are synchronous. Resolve the paired writer once at startup,
// then refresh on loopback so a later tg boot or restart is picked up.
let paired: { agent:string; dir?:string; error:(message:string)=>void } | undefined
export function readerError(message:string) {
  (paired?.error ?? console.error)(message)
}
export async function discoverInboxState(port:number, agent:string, error:(message:string)=>void) {
  const explicit = process.env.LANES_TG_STATE_DIR
  if (paired?.agent !== agent) paired = undefined
  try {
    let dir = explicit
    if (!dir) {
      const response = await fetch('http://127.0.0.1:'+port+'/healthz',{redirect:'error',signal:AbortSignal.timeout(1500)})
      const health = await response.json() as any
      // A verified different peer invalidates the previous pairing. Timeouts,
      // non-health responses and a restarting tg do not change its identity.
      if (response.ok && health?.plugin === 'telegram-http' && typeof health.agent === 'string' && health.agent !== agent)
        paired = undefined
      if (!response.ok || !health?.ok || health.plugin !== 'telegram-http' || health.agent !== agent ||
          typeof health.state_dir !== 'string' || !isAbsolute(health.state_dir))
        throw Error('unexpected tg identity or missing state_dir')
      dir = health.state_dir as string
    }
    paired = {agent,dir,error}
    if (!existsSync(statePath(dir))) error('lanes: missing paired tg database '+statePath(dir))
  } catch (e) {
    paired = {agent,dir:paired?.dir,error}
    error('lanes: paired tg state unavailable on port '+port+': '+String(e))
  }
}
export function readerStatePath(dir = process.env.TELEGRAM_STATE_DIR ?? join(homedir(), '.claude', 'channels', 'telegram'),
    workspace = process.env.AGENT_WORKSPACE_DIR ?? dirname(dir), inbox = process.env.CHANNEL_INBOX_ONLY === '1') {
  if (!inbox) return statePath(dir)
  const tg = process.env.LANES_TG_STATE_DIR ?? (paired ? paired.dir : join(workspace,'.telegram-state'))
  if (!tg) throw Error('paired tg state unavailable')
  const path = statePath(tg)
  if (!existsSync(path)) readerError('lanes: missing paired tg database '+path)
  return path
}
// Only for views with an independent local source. Ownership and other
// state-only readers must still fail closed on a missing pairing.
export function optionalReaderStatePath(...args:Parameters<typeof readerStatePath>) {
  try { return readerStatePath(...args) } catch { return undefined }
}
export const databasePath = (path: string) => path.replace(/\.jsonl$/, '.db')
export const headers = 'n,rec,id,state,created,version,ts,terminal,lane,event,session_id,prompt,thread,ms,run_ts,run_id'
class UninitializedStore extends Error {}
export function openState(path: string, readonly = false, beforeOpen?:()=>void) {
  if (/\.publishing$/i.test(path)) throw Error('cannot open a publication link')
  const snapshot = /\.(pending|import-[0-9a-f-]{36})$/i.test(path)
  if (!readonly) mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const lease = snapshot ? snapshotLease(path,false) : readonly ? undefined : writerLease(path)
  try {
    beforeOpen?.()
    const db = connectState(path, readonly)
    if (lease) {
      const close = db.close.bind(db)
      db.close = strict => {
        close(snapshot || !!strict)
        lease[Symbol.dispose]()
        db.close = close
      }
    }
    return db
  } catch (e) { lease?.[Symbol.dispose](); throw e }
}

// Index facades may come and go while the Journal remains live. Only the
// last user releases the handle and its cross-process lease. Standalone
// readers never borrow the writer or enter its transaction.
const writers = new Map<string,{db:Database; users:number}>()
export function stateHandle(path:string, reader=false, bootLog?:(message:string)=>void) {
  if (reader) {
    const db = openState(path,true)
    return {db, close:()=>db.close()}
  }
  mkdirSync(dirname(path), {recursive:true,mode:0o700})
  const key = join(realpathSync(dirname(path)),basename(path))
  let entry = writers.get(key)
  if (!entry) {
    const db = openState(path,false,bootLog && (() => {
      const source = path.replace(/\.db$/, '.jsonl')
      if (source === path) return
      recover(source,path)
      if (existsSync(path)) return
      requireFresh(path,source)
      if (existsSync(source)) build(source,path,false,bootLog,Date.now(),true)
    }))
    writers.set(key,entry = {db,users:0})
  }
  entry.users++
  let closed = false
  return {db:entry.db, close() {
    if (closed) return
    closed = true
    if (--entry.users) return
    entry.db.close()
    writers.delete(key)
  }}
}

function connectState(path: string, readonly: boolean) {
  const official = basename(path) === 'state.db'
  // SQLite resolves symlinks. Opening an alias of a disposable file under
  // the official name would bypass its lease and select different sidecars.
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const st = lstatSync(path+suffix,{throwIfNoEntry:false})
    // A concurrent last-reader close can leave lstat looking at an already
    // unlinked regular WAL/SHM inode (nlink=0), even on a second lookup.
    // Only additional names alias a sidecar. Still reject every non-file.
    if (st && (!st.isFile() || (suffix && st.nlink > 1))) throw Error('unsafe state.db file or sidecar')
  }
  const fresh = !readonly && !existsSync(path)
  if (fresh) {
    mkdirSync(dirname(path), {recursive:true,mode:0o700})
    if (official) {
      const input = join(dirname(path),'state.jsonl')
      requireFresh(path,input)
      if (existsSync(input)) throw Error('state.jsonl requires import before creating state.db')
    }
    closeSync(openSync(path,'wx',0o600))
  } else if (!readonly && !statSync(path).size) throw Error('empty state.db replacement')
  // Apple's SQLite needs write access to open a WAL database without its
  // shared memory file. Only the writer above may create the main file.
  const db = openObserved(path)
  try {
    if (official || !readonly && !/\.(pending|import-[0-9a-f-]{36})$/i.test(path)) observeState(db)
    // Exercise Apple's persistent WAL default on the workstation, including child importers.
    if (process.env.LANES_TEST_PERSIST_WAL === '1') {
      const rc = db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 1)
      if (rc !== 0) throw Error('SQLite PERSIST_WAL failed with code '+rc)
    }
    if (readonly) db.exec('PRAGMA query_only=ON')
    // Readers participate in WAL initialization and recovery too. Wait
    // inside SQLite before classifying a persistent BUSY as a conflict.
    db.exec('PRAGMA busy_timeout=5000; PRAGMA cache_size=-2048; PRAGMA mmap_size=0; PRAGMA foreign_keys=ON')
    const version = () => (db.query('PRAGMA user_version').get() as any).user_version
    // Never bootstrap a pre-existing SQLite file, even after VACUUM.
    if (!fresh && !version()) {
      // A reset header does not prove that an import file is disposable.
      // Even an unknown schema can be the only surviving committed copy.
      const reason = 'empty or unknown state.db schema'
      if (db.query('SELECT 1 FROM sqlite_schema LIMIT 1').get() ||
          (db.query('PRAGMA page_count').get() as any).page_count > 1) throw Error(reason)
      throw new UninitializedStore(reason)
    }
    if (!readonly) {
      if ((db.query('PRAGMA journal_mode=WAL').get() as any).journal_mode !== 'wal') throw Error('state requires WAL')
      db.exec('PRAGMA synchronous=FULL')
      if (!version()) db.transaction(() => {
        if (!version()) {
          if (db.query('SELECT 1 FROM sqlite_master LIMIT 1').get()) throw Error('unknown state schema')
          db.exec(schema)
        }
      }).immediate()
    }
    if (version() !== 1) throw Error('unsupported state schema')
    if (!readonly && !db.query("SELECT 1 FROM sqlite_master WHERE name='state_identity'").get()) {
      db.transaction(() => {
        if (db.query('SELECT 1 FROM archive_files LIMIT 1').get())
          throw Error('unverified legacy state archive, restore a verified backup or re-import the full history')
        db.exec(`ALTER TABLE blocks ADD COLUMN sha256 TEXT;
          CREATE INDEX change_prompt ON transitions(json_extract(fields,'$.prompt_id'),seq) WHERE rec='msg';
          CREATE TABLE evidence_gaps(after_seq INTEGER NOT NULL, ts TEXT, gen TEXT, prompt TEXT);
          CREATE INDEX gaps_by_seq ON evidence_gaps(after_seq);
          CREATE TABLE state_identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1), uuid TEXT NOT NULL);
          INSERT INTO state_identity VALUES(1,lower(hex(randomblob(16))))`)
        locateLegacyGaps(db)
      }).immediate()
    }
    if (official) {
      if (db.query("SELECT 1 FROM sqlite_master WHERE name='import_progress'").get())
        throw Error('incomplete replay cannot serve as state.db')
      if (db.query("SELECT 1 FROM migration WHERE identity LIKE '%:pending:%' LIMIT 1").get())
        throw Error('pending migration cannot serve as state.db')
      const marker = path+'.migrated'
      const saved = existsSync(marker) ? readFileSync(marker,'utf8') : undefined
      if (saved && saved !== databaseId(db)) throw Error('state.db does not match its installation marker')
      if (!readonly && !saved) {
        if ((saved === '' || readdirSync(dirname(path)).some(n=>n.startsWith('state.jsonl.imported'))) &&
            !db.query('SELECT 1 FROM migration LIMIT 1').get())
          throw Error('state.db missing migration record')
        recordMigration(path,databaseId(db))
      }
    }
    if (!readonly && !db.query("SELECT 1 FROM pragma_table_info('meta') WHERE name='projection_version'").get()) {
      db.transaction(() => {
        db.exec(`ALTER TABLE meta ADD COLUMN projection_version INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE meta ADD COLUMN projection_target INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE meta ADD COLUMN projection_cursor INTEGER NOT NULL DEFAULT 0;
          CREATE TABLE IF NOT EXISTS waiting_events(n INTEGER PRIMARY KEY, body TEXT NOT NULL)`)
      }).immediate()
    }
    if (!readonly && !db.query("SELECT 1 FROM sqlite_master WHERE name='archive_evidence'").get()) {
      db.transaction(() => {
        db.exec(evidenceSchema)
        if (db.query('SELECT 1 FROM blocks WHERE first_seq IS NOT NULL LIMIT 1').get())
          db.exec('UPDATE meta SET projection_version=0,projection_cursor=0')
      }).immediate()
    }
    if (!readonly) {
      db.exec(`CREATE TABLE IF NOT EXISTS pending_items(serial INTEGER PRIMARY KEY, event TEXT NOT NULL,
          payload TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, item_key TEXT);
        CREATE INDEX IF NOT EXISTS pending_items_event ON pending_items(event,serial);
        CREATE TABLE IF NOT EXISTS quarantined_items(id INTEGER PRIMARY KEY, serial INTEGER NOT NULL,
          event TEXT NOT NULL, payload TEXT NOT NULL, reason TEXT NOT NULL, item_key TEXT,
          alerted INTEGER NOT NULL DEFAULT 0)`)
      // READWRITE may silently fall back to READONLY on an existing file.
      // A zero-row UPDATE requires a write transaction without changing data.
      if (official) db.exec('UPDATE meta SET n=n WHERE 0')
      // A direct staging connection has Bun's small default query cache.
      // Finalize this one-off probe before the importer needs close(true).
      using column = db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name=?')
      if (!column.get('pending_items','attempts'))
        db.exec('ALTER TABLE pending_items ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0')
      for (const table of ['pending_items','quarantined_items']) {
        if (!column.get(table,'item_key')) db.exec('ALTER TABLE '+table+' ADD COLUMN item_key TEXT')
      }
      if (!column.get('quarantined_items','alerted'))
        db.exec('ALTER TABLE quarantined_items ADD COLUMN alerted INTEGER NOT NULL DEFAULT 0')
      db.exec('CREATE INDEX IF NOT EXISTS quarantine_alerts ON quarantined_items(id) WHERE alerted=0')
    }
    return db
  } catch (e) { db.close(); throw e }
}

export function messageRefs(fields: Record<string, any>) {
  const refs = new Set<string>()
  const add = (v: unknown) => {
    const ref = peerReference(v)
    if (ref) refs.add(ref.number)
  }
  add(fields.notif?.params?.meta?.btcc_msg_id)
  if (fields.ev) {
    add(fields.ev.btcc_msg_id ?? fields.ev.id)
    for (const list of [fields.extra, fields.steered]) if (Array.isArray(list))
      for (const e of list) add(e?.btcc_msg_id ?? e?.id)
  }
  return refs
}

export type Meta = { n: number; messages: number; last_message: number; last_main: string | null; pid: number | null; invalid: number; projection_version:number; projection_target:number; projection_cursor:number }
const update = headers.split(',').slice(3).concat('fields').map(k => k + '=excluded.' + k).join(',')
const upsert = `INSERT INTO rows(${headers},fields) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(rec,id) DO UPDATE SET ${update}`
const key = (v: unknown) => typeof v === 'string' ? v : null

export class LaneStore extends RowQueries {
  private release:()=>void
  constructor(path: string | Database, reader = false, bootLog?:(message:string)=>void) {
    const handle = typeof path === 'string' ? stateHandle(path,reader,bootLog) : {db:path,close:()=>path.close()}
    super(handle.db)
    this.release = handle.close
  }
  close() { this.release() }
  meta() { return this.db.query<Meta, []>('SELECT * FROM meta').get()! }
  // Positive cursor advances through the hot rows by rowid. Negative
  // cursor -(block+1) advances by gzip member, decoding each at most once.
  rebuildBatch() {
    return this.db.transaction(() => {
      const meta = this.meta()
      if (meta.projection_version === projectionVersion) return true
      let cursor = meta.projection_target === projectionVersion ? meta.projection_cursor : 0
      if (cursor >= 0) {
        const hits = this.db.query<Saved & {terminal:number},[number]>('SELECT * FROM rows WHERE n>? ORDER BY n LIMIT 64').all(cursor)
        for (const hit of hits) this.project(decode(this.db,hit),!!hit.terminal,hit.n)
        cursor = hits.at(-1)?.n ?? -1
      } else {
        const block = this.db.query<Block,[number]>('SELECT * FROM blocks WHERE block>? ORDER BY block LIMIT 1').get(-cursor-1)
        if (!block) {
          this.db.query('UPDATE meta SET projection_version=?,projection_cursor=0').run(projectionVersion)
          return true
        }
        const current = this.db.query<Pick<Row,'n'|'rec'|'id'>,[number,number]>('SELECT n,rec,id FROM archived WHERE n=? AND block=?')
        for (const entry of readBlock(this.db,block)) {
          if ('row' in entry) {
            const n = entry.ordinal ?? entry.row.n
            const hit = current.get(n,block.block)
            if (hit) { checkRow(this.db,hit,entry); this.project(entry.row,true,n) }
          } else archiveEvidence(this.db,entry.seq,entry.change)
        }
        cursor = -block.block-1
      }
      this.db.query('UPDATE meta SET projection_target=?,projection_cursor=?').run(projectionVersion,cursor)
      return false
    }).immediate()
  }

  count() { return this.db.query<{seq:number}, []>("SELECT seq FROM sqlite_sequence WHERE name='transitions'").get()?.seq ?? 0 }
  *active() {
    for (const hit of this.db.query<Saved, []>('SELECT * FROM rows WHERE terminal=0 ORDER BY rec,n').iterate())
      yield decode(this.db, hit)
  }
  sessions() {
    return this.db.query<{ session_id: string; transcript: string; at: number }, []>(
      'SELECT session_id,transcript,at_ms AS at FROM sessions ORDER BY rowid').all()
  }
  resume(key: string) { return this.db.query<{text:string}, [string]>('SELECT text FROM resumes WHERE key=?').get(key)?.text }

  private main(line: Change, fields: Record<string, any>) {
    if ('resume_items' in line) {
      const pending = new Map<string,string>()
      for (const e of line.resume_items ?? []) {
        const text = e.create?.body?.text ?? e.text ?? this.resume(e.key)
        if (text && !e.withdrawn && !e.superseded) pending.set(e.key, text)
      }
      this.db.exec('DELETE FROM resumes')
      for (const [k,v] of pending) this.db.query('INSERT INTO resumes VALUES(?,?)').run(k,v)
    }
    if (line.pid == null) return
    fields.session_started_at = line.ts
    const pid = Number(line.pid)
    if (pid !== this.meta().pid) this.db.exec('DELETE FROM sessions')
    this.db.query('UPDATE meta SET last_main=?,pid=?').run(line.id, pid)
    if (typeof line.session_id === 'string' && typeof line.transcript_path === 'string')
      this.db.query(`INSERT INTO sessions VALUES(?,?,?) ON CONFLICT(session_id)
        DO UPDATE SET transcript=excluded.transcript,at_ms=excluded.at_ms`).run(line.session_id, line.transcript_path, Date.parse(line.ts))
  }

  private apply(line: Change) {
    const { ts, rec, id, state, ...delta } = line
    const registration = rec === 'main' && delta.pid != null
    const { lastInsertRowid } = this.db.query(`INSERT INTO transitions(ts,rec,id,state,fields,registration,gen,ms)
      VALUES(?,?,?,?,?,?,?,?)`).run(ts, rec, id, state, JSON.stringify(delta), registration ? 1 : null,
        rec === 'msg' ? key(delta.gen) : null, Date.parse(ts))
    if (rec === 'msg' || rec === 'run') for (const ref of messageRefs(delta))
      this.db.query('INSERT INTO message_refs VALUES(?,?)').run(ref,lastInsertRowid)
    if (!Object.hasOwn(terminal, rec)) return { row:null, oldLane:undefined, ordinal:0 }
    const saved = this.saved(rec as Table,id)
    const prev = saved ? decode(this.db,saved) : undefined
    if (!saved) {
      this.db.exec('UPDATE meta SET n=n+1')
      if (rec === 'msg') this.db.exec('UPDATE meta SET messages=messages+1,last_message=n')
    } else if (saved.block != null) this.db.query('DELETE FROM archived WHERE n=?').run(saved.n)
    // The ordinal is a stable database key. JSONL n and created obey exactly
    // the same overwrite/delete rules as other user fields, even on reopen.
    const n = saved?.n ?? this.meta().n, version = (prev?.version ?? 0) + 1
    const fields: Record<string,any> = Object.assign(Object.create(null),prev ?? {created:ts,n})
    for (const [k,v] of Object.entries(delta)) {
      if (v === null) delete fields[k]
      else fields[k] = v
    }
    for (const k of ['ts','rec','id','state','version']) delete fields[k]
    if (rec === 'main') this.main(line, fields)
    const row: Row = { ts, rec:rec as Table, id, state, version, ...fields } as Row
    const created = key(fields.created) ?? ''
    if (typeof fields.created === 'string') delete fields.created
    else fields.created ??= null
    if (fields.n === n) delete fields.n
    else fields.n ??= null
    const finished = state === terminal[rec as Table], exit = finished && rec === 'run' && row.run
    this.db.query(upsert).run(n,rec,id,state,created,version,ts,+finished,key(row.lane),key(row.event),key(row.session_id),
      key(row.prompt_id),key(row.thread),Date.parse(ts),exit ? ts : null,exit ? String(row.run) : null,JSON.stringify(fields))
    if (finished || prev?.state === terminal[rec as Table]) this.project(row, finished,n)
    return { row, oldLane: prev?.lane, ordinal:n }
  }
  writePull(apply:()=>void) {
    this.db.transaction(apply).immediate()
  }
  write(line: Change, pending?:ItemWrite[], stage?:(result:ReturnType<LaneStore['apply']>)=>void) {
    return this.db.transaction(() => {
      const result = this.apply(line)
      if (pending) for (const write of pending)
        this.db.query('INSERT INTO pending_items(event,payload,item_key) VALUES(?,?,?)').run(line.id,JSON.stringify(write),write.key)
      stage?.(result)
      return result
    }).immediate()
  }

  import(path: string, live = false) {
    if (this.count()) throw Error('cannot import into a populated store')
    const fd = openSync(path,'r')
    try {
      const st = fstatSync(fd,{bigint:true})
      const end = live ? completeEnd(fd,Number(st.size)) : Number(st.size)
      const mark = fingerprint(fd,st,end,live ? Number(st.size) : undefined)
      this.db.transaction(() => {
        this.db.exec('CREATE TABLE import_progress(source TEXT PRIMARY KEY, identity TEXT NOT NULL, offset INTEGER NOT NULL)')
        this.db.query('INSERT INTO import_progress VALUES(?,?,0)').run(resolve(path),mark)
      }).immediate()
      return this.finishReplay(fd,path,mark,0,end)
    } finally { closeSync(fd) }
  }

  resumeReplay(path:string) {
    if (!this.db.query("SELECT 1 FROM sqlite_master WHERE name='import_progress'").get())
      throw Error('interrupted legacy replay has committed data but no source fingerprint. Preserve snapshot and reconcile manually.')
    const saved = this.db.query<{identity:string;offset:number},[string]>(
      'SELECT identity,offset FROM import_progress WHERE source=?').get(resolve(path))
    if (!saved) throw Error('wrong interrupted state migration source')
    const fd = openSync(path,'r')
    try {
      const {offset:end} = check(fd,saved.identity)
      if (!Number.isSafeInteger(saved.offset) || saved.offset < 0 || saved.offset > end)
        throw Error('invalid interrupted replay offset')
      return this.finishReplay(fd,path,saved.identity,saved.offset,end)
    } finally { closeSync(fd) }
  }

  private finishReplay(fd:number,path:string,mark:string,from:number,end:number) {
    const result = this.replay(fd,from,end,true)
    verify(path,mark)
    this.db.transaction(() => {
      this.db.query('INSERT INTO migration VALUES(?,?)').run(resolve(path),mark)
      this.db.exec('DROP TABLE import_progress')
    }).immediate()
    return { ...result, mark }
  }

  catchUp(path: string) {
    // One outer transaction includes every batch and the change of marker.
    // A crash leaves either the original cursor or a fully caught-up database.
    return this.db.transaction(() => {
      const mark = migration(this.db,path)
      if (!mark) throw Error('no pending import for this source path')
      const fd = openSync(path,'r')
      try {
        const { st, offset, live } = check(fd,mark)
        if (!live) return { count:this.count(), invalid:this.meta().invalid, mark, added:0 }
        const before = this.count(), end = Number(st.size)
        const final = fingerprint(fd,st,end)
        const result = this.replay(fd,offset,end)
        verify(path,mark)
        verify(path,final)
        this.db.query('UPDATE migration SET identity=? WHERE source=?').run(final,resolve(path))
        return { ...result, mark:final, added:result.count-before }
      } finally { closeSync(fd) }
    }).immediate()
  }

  private replay(fd: number, from: number, limit: number, staging = false) {
    const batch: Change[] = []
    let bytes = from, end = from
    // A gap, its preceding transitions and the byte cursor must commit
    // together. A retry starts at the next line, including after SIGKILL.
    const flush = this.db.transaction((gap?:{ts:string|null;invalid:boolean;unknown?:boolean}) => {
      for (const line of batch) this.apply(line)
      batch.length = 0
      if (gap) {
        const gen = gap.unknown ? null : this.meta().last_main
        const main = gen === null ? undefined : this.get('main',gen)
        this.db.query('INSERT INTO evidence_gaps VALUES(?,?,?,?)').run(this.count(),gap.ts,gen,key(main?.prompt_id))
        if (gap.invalid) this.db.exec('UPDATE meta SET invalid=invalid+1')
      }
      if (staging) this.db.query('UPDATE import_progress SET offset=?').run(end)
    })
    for (const { text, next, terminated } of journalLines(fd,from,limit,true)) {
      end = next
      if (!text) continue
      let line
      try { line = JSON.parse(text) } catch {
        // Keep the gap in commit order. Only trust the writer's complete
        // leading ISO timestamp, never fields guessed from a partial object.
        flush({...gapInfo(text),invalid:true})
        continue
      }
      if (typeof line?.rec !== 'string' || typeof line.id !== 'string') continue
      batch.push({ ...line, ts: line.ts ?? '', state: line.state ?? '' })
      // Legacy fold accepts a complete value without LF. Peer retry requires
      // the line boundary as well, just as the previous journal reader did.
      if (!terminated) flush({ts:key(line.ts),invalid:false})
      if (batch.length >= 2000 || next - bytes >= 2 ** 20) {
        flush(); bytes = next
      }
    }
    if (end !== limit) throw Error('short read of state journal')
    flush()
    return { count: this.count(), invalid: this.meta().invalid }
  }
}

// Never decode a partial UTF-8 character or apply a line the writer is still
// constructing. The stopped pass will handle even a missing final newline.
function windowBefore(fd: number, end: number) {
  const buf = Buffer.allocUnsafe(Math.min(65536,end))
  if (buf.length && readSync(fd,buf,0,buf.length,end-buf.length) !== buf.length)
    throw Error('short read of state journal (truncated?)')
  return buf
}
function completeEnd(fd: number, end: number) {
  while (end) {
    const buf = windowBefore(fd,end), lf = buf.lastIndexOf(10)
    end -= buf.length
    if (lf >= 0) return end + lf + 1
  }
  return 0
}

type Stat = import('node:fs').BigIntStats
function fingerprint(fd: number, st: Stat, offset: number, snapshotSize?: number) {
  const digest = (end: number) => createHash('sha256').update(windowBefore(fd,end)).digest('hex')
  const mark = [st.dev,st.ino,offset,snapshotSize == null ? st.mtimeNs : 'pending',digest(offset)].join(':')
  // Protect a partial last line too, including an input with no LF yet.
  return snapshotSize != null && snapshotSize > offset ? mark+':'+snapshotSize+':'+digest(snapshotSize) : mark
}
function check(fd: number, mark: string) {
  const st = fstatSync(fd,{bigint:true})
  const [dev,ino,bytes,time,,size] = mark.split(':')
  const offset = Number(bytes), live = time === 'pending'
  const end = Number(size ?? bytes)
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(end) || end < offset)
    throw Error('invalid migration offset')
  if (dev !== String(st.dev) || ino !== String(st.ino)) throw Error('state journal replaced (dev/ino mismatch)')
  if (st.size < end) throw Error('state journal truncated below snapshot size')
  if (!live && (st.size !== BigInt(offset) || time !== String(st.mtimeNs)))
    throw Error('state journal changed during cutover; stop the daemon before catch-up')
  if (mark !== fingerprint(fd,st,offset,live ? end : undefined)) throw Error('state journal SHA-256 mismatch at migration boundary')
  return { st, offset, live }
}
function verify(path: string, mark: string) {
  const fd = openSync(path,'r')
  try { check(fd,mark) } finally { closeSync(fd) }
}
function migration(db: Database, path: string) {
  return db.query<{identity:string},[string]>('SELECT identity FROM migration WHERE source=?').get(resolve(path))?.identity
}

// Deliberately invalid JSON, even when followed by more lines. The old
// reader ignores it in the fold but refuses to infer peer ownership. Derive
// the turn anew at this commit, never from an exported prompt or timestamp.
const gapPrefix = '!lanes-evidence-gap '
function gapInfo(text:string) {
  if (text.startsWith(gapPrefix)) {
    try {
      const [ts,unknown] = JSON.parse(text.slice(gapPrefix.length))
      return {ts:key(ts),unknown:!!unknown}
    } catch { return {ts:null,unknown:true} }
  }
  const time = /^\s*\{\s*"ts"\s*:\s*"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)"/.exec(text)?.[1]
  return {ts:time && Number.isFinite(Date.parse(time)) ? time : null,unknown:false}
}

// A pre-identity v1 store knows the original source fingerprint, but not
// where the incomplete lines occurred. During the one-time upgrade, use
// only a verified original to locate gaps. Never replay or replace a row.
function locateLegacyGaps(db:Database) {
  const mark = db.query<{identity:string},[]>('SELECT identity FROM migration LIMIT 1').get()?.identity
  if (!mark) return
  const dir = dirname(db.filename)
  for (const name of readdirSync(dir)) {
    if (name !== 'state.jsonl' && !name.startsWith('state.jsonl.imported')) continue
    const path = join(dir,name)
    if (!lstatSync(path).isFile()) continue
    const fd = openSync(path,'r')
    try {
      let end:number
      try { end = check(fd,mark).offset } catch { continue }
      const matches = db.query('SELECT 1 FROM transitions WHERE seq=? AND ts=? AND rec=? AND id=? AND state=? AND fields=?')
      const prompts = new Map<string,string|null>()
      let gen:string|null = null, seq = 0
      const gap = (ts:string|null,unknown=false) => db.query('INSERT INTO evidence_gaps VALUES(?,?,?,?)')
        .run(seq,ts,unknown ? null : gen,unknown || gen === null ? null : prompts.get(gen) ?? null)
      for (const { text,terminated } of journalLines(fd,0,end,true)) {
        if (!text) continue
        let line
        try { line = JSON.parse(text) } catch { const info = gapInfo(text); gap(info.ts,info.unknown); continue }
        if (typeof line?.rec !== 'string' || typeof line.id !== 'string') continue
        const {ts,rec,id,state,...delta} = line
        if (!matches.get(++seq,ts ?? '',rec,id,state ?? '',JSON.stringify(delta)))
          throw Error('retained history conflicts with the committed legacy transitions')
        if (rec === 'main') {
          if (delta.pid != null) gen = id
          if (Object.hasOwn(delta,'prompt_id')) prompts.set(id,key(delta.prompt_id))
        }
        if (!terminated) gap(key(ts))
      }
      verify(path,mark)
      return
    } finally { closeSync(fd) }
  }
  // No verifiable source. Older claims have unknown provenance through
  // this commit. A fresh, complete turn can still establish ownership.
  db.exec('INSERT INTO evidence_gaps SELECT seq,NULL,NULL,NULL FROM transitions ORDER BY seq DESC LIMIT 1')
}

// The catalog goes away with a deleted database. Keep a separate sentinel
// even when the operator moves the retained JSONL to backup storage.
function syncDir(dir:string) {
  const fd = openSync(dir,'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}
function recordMigration(path:string, uuid:string) {
  const marker = path+'.migrated'
  if (existsSync(marker) && statSync(marker).size) {
    if (readFileSync(marker,'utf8') !== uuid) throw Error('conflicting state.db installation marker')
    return
  }
  const tmp = marker+'.tmp'
  const stale = lstatSync(tmp,{throwIfNoEntry:false})
  if (stale) {
    if (!stale.isFile() || stale.nlink !== 1) throw Error('unsafe installation marker temporary file')
    rmSync(tmp)
  }
  const fd = openSync(tmp,'wx',0o600)
  try { writeFileSync(fd,uuid); fsyncSync(fd) } finally { closeSync(fd) }
  renameSync(tmp,marker)
  syncDir(dirname(path))
}

// A persistent WAL can leave an empty log and a reusable shared-memory
// index. Only the log can hold committed pages. Never follow foreign links
// or discard a rollback journal when the main file is missing.
function unsafeSidecars(path: string) {
  const wal = lstatSync(path+'-wal',{throwIfNoEntry:false})
  const shm = lstatSync(path+'-shm',{throwIfNoEntry:false})
  return (wal && (!wal.isFile() || wal.size !== 0)) || (shm && !shm.isFile()) || existsSync(path+'-journal')
}

function isSnapshot(path:string, name:string) {
  const prefix = basename(path)+'.import-'
  return name.startsWith(prefix) && /^[a-f0-9-]{36}$/.test(name.slice(prefix.length))
}

export function requireFresh(path: string, source: string, resuming?:string) {
  const dir = dirname(path)
  if (!existsSync(dir)) return
  if (existsSync(archiveDir(path)) || existsSync(path+'.migrated') || unsafeSidecars(path)
      || existsSync(path+'.pending') || existsSync(path+'.pending.archive') || unsafeSidecars(path+'.pending')
      || existsSync(path+'.migrated.tmp') || existsSync(path+'.publishing') || existsSync(path+'.pending.publishing')
      || readdirSync(dir).some(f => f.startsWith(basename(source)+'.imported') ||
        (isSnapshot(path,f) && (!resuming || f !== basename(resuming)))))
    throw Error('missing state.db with migration, archive or SQLite files present. Restore the matching database and archive before restarting lanes.')
}

// A crash can leave the published database alongside its input. Verify the
// original file identity before finishing the rename. Never replay either.
export function finishImport(db: Database, input: string) {
  checkArchive(db)
  if (!existsSync(input)) return
  requireJournal(input)
  const conflict = 'both state.db and state.jsonl exist. Preserve both, reconcile downgrade writes and re-import before restarting lanes.'
  const mark = migration(db,input)
  if (!mark) throw Error(conflict)
  // Also recognize v1 databases published before staged imports.
  const st = statSync(input)
  if (mark !== [st.dev,st.ino,st.size,st.mtimeMs].join(':')) {
    const fd = openSync(input,'r')
    try {
      const current = fstatSync(fd,{bigint:true})
      if (mark !== fingerprint(fd,current,Number(current.size))) throw Error(conflict)
    } finally { closeSync(fd) }
  }
  retire(input)
}

// The CLI also accepts arbitrary paths. Never let a mistaken input turn
// source retirement into a rename of a database, WAL, SHM or directory.
function requireJournal(path: string) {
  if (/^state\.db(?:$|[-.])/i.test(basename(resolve(path)))) throw Error('reserved SQLite path for state journal')
  const st = lstatSync(path,{throwIfNoEntry:false})
  if (st && !st.isFile()) throw Error('expected a regular state journal')
}

function retire(path: string) {
  const st = lstatSync(path,{throwIfNoEntry:false})
  if (!st) return
  if (!st.isFile()) throw Error('cannot retire non-file state input or index')
  let dest = path + '.imported'
  if (existsSync(dest)) dest += '.' + randomUUID()
  renameSync(path, dest)
}
export function retireIndexes(dir: string) {
  for (const file of ['journal-index.sqlite','journal-index.v2.sqlite','lanes-archive-index.sqlite','state.jsonl.peer.sqlite'])
    for (const suffix of ['-wal','-shm','-journal','']) retire(join(dir,file+suffix))
}

function requireAbsent(path: string) {
  if (existsSync(path) || unsafeSidecars(path)) throw Error('state database already exists: '+path)
}

function checkArchive(db: Database) {
  for (const {month,end} of db.query<{month:string;end:number},[]>('SELECT * FROM archive_files').all()) {
    const path = archivePath(db,month)
    if (end && (!existsSync(path) || statSync(path).size < end))
      throw Error('missing or truncated state archive for '+month)
    if (!end && existsSync(path)) {
      const fd = openSync(path,'r')
      try { verifyFirstAppend(db,month,fd,fstatSync(fd).size) } finally { closeSync(fd) }
    }
    let offset = 0
    for (const b of db.query<Block,[string]>('SELECT * FROM blocks WHERE month=? ORDER BY start').iterate(month)) {
      if (b.start !== offset) throw Error('non-contiguous state archive for '+month)
      verifiedBlock(db,b)
      offset += b.bytes
    }
    if (offset !== end) throw Error('incomplete state archive catalog for '+month)
  }
}

// Bun 1.3.11 leaves queries beyond its 20-entry cache to GC. Keep the
// importer's fixed SQL set cached so close(true) finalizes every statement
// before linking the database under another name. No await or user callbacks.
function runImport<T>(path: string, run: (store: LaneStore) => T): T & {uuid:string} {
  const limit = Database.MAX_QUERY_CACHE_SIZE
  Database.MAX_QUERY_CACHE_SIZE = Math.max(limit,128)
  try {
    // Publication recovery already holds the destination writer lease.
    // Disposable names additionally need the snapshot lease until strict close.
    const store = new LaneStore(/\.(pending|import-[0-9a-f-]{36})$/i.test(path)
      ? openState(path) : connectState(path,false))
    try {
      const result = { ...run(store), uuid:databaseId(store.db) }
      checkArchive(store.db)
      const {busy,log,checkpointed} = store.db.query<{busy:number; log:number; checkpointed:number},[]>(
        'PRAGMA wal_checkpoint(TRUNCATE)').get()!
      if (busy !== 0 || log !== 0 || checkpointed !== 0)
        throw Error(`incomplete import checkpoint (busy=${busy}, log=${log}, checkpointed=${checkpointed})`)
      return result
    } finally { store.db.close(true) }
  } finally { Database.MAX_QUERY_CACHE_SIZE = limit }
}

function sameFile(a:string,b:string) {
  const x = lstatSync(a,{throwIfNoEntry:false}), y = lstatSync(b,{throwIfNoEntry:false})
  return x?.isFile() && y?.isFile() && x.dev === y.dev && x.ino === y.ino
}

// The first durable link pins a fully checkpointed catalog before any month
// becomes visible. Never infer ownership from a filename or compressed size.
function publish(tmp:string, output:string, input:string, mark:string, live:boolean, uuid:string) {
  using lease = snapshotLease(tmp,true)
  if (unsafeSidecars(tmp)) throw Error('incomplete import checkpoint after close')
  requireAbsent(output)
  verify(input,mark)
  const intent = output+'.publishing'
  if (!sameFile(tmp,intent)) linkSync(tmp,intent)
  syncDir(dirname(output))
  const src = archiveDir(tmp), dest = archiveDir(output)
  if (existsSync(src)) {
    mkdirSync(dest,{recursive:true,mode:0o700})
    for (const name of archiveMembers(src)) {
      const from = join(src,name), to = join(dest,name)
      if (!existsSync(to)) linkSync(from,to)
      else if (!sameFile(from,to)) throw Error('conflicting archive: '+name)
    }
    syncDir(dest)
  }
  linkSync(tmp,output)
  if (!live) recordMigration(output,uuid)
  syncDir(dirname(output))
  if (!live) {
    verify(input,mark)
    retire(input)
    retireIndexes(dirname(input))
    syncDir(dirname(input))
  }
  rmSync(intent)
  syncDir(dirname(output))
  removeSnapshot(tmp)
}

// Before the first link we can discard a private build. After it we must
// reuse the exact inodes, including on a second interruption during recovery.
function resumePublication(input:string, output:string, live:boolean) {
  const target = live ? output+'.pending' : output, intent = target+'.publishing'
  const pinned = existsSync(intent), linked = existsSync(target)
  // The last unlink can be interrupted too. A remaining private name for
  // the exact published inode is sufficient to finish cleanup on retry.
  if (!pinned && !linked) return
  const tmp = [output+'.pending',...readdirSync(dirname(output))
    .filter(n=>isSnapshot(output,n))
    .map(n=>join(dirname(output),n))].find(p=>p!==target && sameFile(p,pinned ? intent : target))
  if (!tmp) {
    if (!pinned) return
    throw Error('missing checkpointed state publication')
  }
  if (linked && !sameFile(target,tmp)) throw Error('conflicting published state database')
  const result = runImport(linked ? target : tmp, store=>{
    const mark = migration(store.db,input)
    if (!mark || (!live && mark.split(':')[3]==='pending')) throw Error('wrong state publication source')
    if (live || !linked) verify(input,mark)
    if (live) stageLaneHistory(store.db,process.env.LANES_DIR)
    return {mark,count:store.count(),invalid:store.meta().invalid}
  })
  if (!linked) publish(tmp,target,input,result.mark,live,result.uuid)
  else {
    using lease = snapshotLease(tmp,true)
    if (!live) {
      const db = openState(target,true)
      try { finishImport(db,input) } finally { db.close() }
      retireIndexes(dirname(input))
      syncDir(dirname(input))
    }
    if (pinned) rmSync(intent)
    syncDir(dirname(target))
    removeSnapshot(tmp)
  }
  return {count:result.count,invalid:result.invalid}
}

export function recoverPublication(input:string, output:string) {
  using lease = writerLease(output)
  return recover(input,output)
}
function recover(input:string, output:string) {
  requireJournal(input)
  if (existsSync(output+'.pending.publishing')) throw Error(existsSync(output)
    ? 'interrupted stage with published state.db, rerun catch-up'
    : 'interrupted stage, rerun import and catch-up')
  resumePublication(input,output,false)
  // Also cover a kill after removing the intent but before removing pending.
  if (sameFile(output,output+'.pending')) {
    using lease = snapshotLease(output,true)
    removeSnapshot(output+'.pending')
  }
  if (existsSync(output) && existsSync(output+'.pending')) throw Error('state.db conflicts with pending migration')
  if (interruptedSnapshot(output)) throw Error('interrupted state migration, rerun import and catch-up')
}

// Automatic import keeps the original, stopped one-pass path. The CLI stages
// the prefix separately so that the old writer can keep appending to JSONL.
export function importState(input: string, output: string, log = console.warn, now = Date.now()) {
  using writer = writerLease(output)
  return build(input,output,false,log,now)
}
export function stageImport(input: string, output: string, log = console.warn, now = Date.now()) {
  using writer = writerLease(output)
  requireJournal(input)
  // A stopped automatic snapshot can become the pending catalog, retaining
  // the original absolute source path, final fingerprint and monthly inodes.
  if (existsSync(output+'.publishing')) {
    requireAbsent(output)
    requireAbsent(output+'.pending')
    requireAbsent(output+'.pending.publishing')
    using lease = snapshotLease(output,true)
    if (!lstatSync(output+'.publishing').isFile()) throw Error('invalid publication link')
    renameSync(output+'.publishing',output+'.pending.publishing')
    syncDir(dirname(output))
  }
  const resumed = resumePublication(input,output,true)
  if (resumed) { log('lanes: resumed staged state publication, run catch-up'); return resumed }
  const snapshot = interruptedSnapshot(output)
  if (snapshot) {
    requireAbsent(output)
    requireAbsent(output+'.pending')
    requireFresh(output,input,snapshot)
    const result = runImport(snapshot,store=>{
      const mark = migration(store.db,input) ?? store.resumeReplay(input).mark
      verify(input,mark)
      finishRetention(store,now)
      stageLaneHistory(store.db,process.env.LANES_DIR)
      return {mark,count:store.count(),invalid:store.meta().invalid}
    })
    publish(snapshot,output+'.pending',input,result.mark,true,result.uuid)
    log('lanes: resumed interrupted import, run catch-up')
    return {count:result.count,invalid:result.invalid}
  }
  return build(input,output,true,log,now)
}

// Look for committed batches even on older snapshots without a cursor.
// Only an unused shell or an extra link to a publication is disposable.
function interruptedSnapshot(path:string) {
  const dir = dirname(path), prefix = basename(path)+'.import-'
  if (!existsSync(dir)) return
  const builds = new Set<string>()
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(prefix)) continue
    const id = /^([0-9a-f-]{36})(?:-wal|-shm|-journal|\.archive)?$/.exec(name.slice(prefix.length))?.[1]
    if (id) builds.add(path+'.import-'+id)
  }
  if (!builds.size) return
  // Hold exclusivity from the cursor check through cleanup. No worker can
  // finish a batch between the two. connectState is covered by this lease.
  using lease = snapshotLease(path,true)
  let snapshot:string|undefined
  for (const tmp of builds) {
    if (sameFile(path,tmp) || sameFile(path+'.pending',tmp)) { removeSnapshot(tmp); continue }
    if (statSync(tmp,{throwIfNoEntry:false})?.size) {
      let db:Database|undefined
      try {
        db = connectState(tmp,true)
        if (db.query('SELECT 1 FROM migration LIMIT 1').get()
            || db.query("SELECT 1 FROM sqlite_sequence WHERE name='transitions' AND seq>0").get()
            || db.query('SELECT 1 FROM evidence_gaps LIMIT 1').get()
            || (db.query("SELECT 1 FROM sqlite_schema WHERE name='import_progress'").get()
                && db.query('SELECT 1 FROM import_progress LIMIT 1').get())) {
          if (snapshot) throw Error('multiple interrupted state migrations')
          snapshot = tmp
          continue
        }
      } catch (e) {
        if (!(e instanceof UninitializedStore) || unsafeSidecars(tmp) || existsSync(archiveDir(tmp))) throw e
      } finally { db?.close(true) }
    } else if (unsafeSidecars(tmp) || existsSync(archiveDir(tmp))) {
      throw Error('missing interrupted state snapshot with SQLite data or unexpected archive entry')
    }
    removeSnapshot(tmp)
  }
  return snapshot
}

// Only the parent can publish. A timed-out or orphaned child has access
// to a disposable snapshot and can never retire the original journal.
function automaticSnapshot(input:string, tmp:string, now:number): ReturnType<typeof buildSnapshot> {
  const child = Bun.spawnSync([process.execPath,'--no-env-file','--no-install',join(import.meta.dir,'lanes-auto-import.ts'),input,tmp,String(now)],
    {timeout:120_000,killSignal:'SIGKILL',stdout:'pipe',stderr:'ignore'})
  if (!child.success) throw Error('automatic state import failed ('+(child.signalCode ?? child.exitCode)+', 120s limit). Run offline import and catch-up.')
  return JSON.parse(child.stdout.toString())
}

export function buildSnapshot(input:string, tmp:string, live:boolean, now:number) {
  if (!/\.import-[0-9a-f-]{36}$/i.test(tmp)) throw Error('expected disposable import path')
  return runImport(tmp,store => {
    const result = store.import(input,live)
    finishRetention(store,now)
    if (live) stageLaneHistory(store.db,process.env.LANES_DIR)
    return result
  })
}

function finishRetention(store:LaneStore,now:number) {
  // Fold first, then pack the final versions. Late updates in catch-up
  // can reopen a cold row through the pending catalog.
  while (true) {
    const batch = expire(store.db,now)
    if (!batch.rows && !batch.transitions) break
  }
  if (existsSync(archiveDir(store.db.filename))) store.db.exec('VACUUM')
}

function archiveMembers(dir: string) {
  if (!lstatSync(dir).isDirectory()) throw Error('unsafe snapshot archive')
  const names = readdirSync(dir)
  for (const name of names) {
    if (!/^transitions-\d{4}-\d{2}\.jsonl\.gz$/.test(name) || !lstatSync(join(dir,name)).isFile())
      throw Error('unexpected snapshot archive entry')
  }
  return names
}

// Only disposable import names and successfully published pending snapshots.
// A failed catch-up still needs its WAL to resume from the committed marker.
function removeSnapshot(path: string) {
  if (!/\.(pending|import-[0-9a-f-]{36})$/.test(path)) throw Error('not a private state snapshot')
  const archive = path+'.archive'
  if (lstatSync(archive,{throwIfNoEntry:false})) {
    for (const name of archiveMembers(archive)) rmSync(join(archive,name))
    rmdirSync(archive)
  }
  for (const suffix of ['-wal','-shm','-journal','']) rmSync(path+suffix, {force:true})
}

function build(input: string, output: string, live: boolean, log: (message: string) => void, now: number, automatic = false) {
  requireJournal(input)
  const start = performance.now()
  requireAbsent(output)
  const target = live ? output+'.pending' : output
  if (live) requireAbsent(target)
  requireFresh(output,input)
  if (existsSync(archiveDir(target))) throw Error('archive already exists: '+archiveDir(target))
  const tmp = output + '.import-' + randomUUID()
  // A failed or killed worker can already have committed a migration
  // cursor. Let recovery inspect the private build before deleting anything.
  const result = automatic ? automaticSnapshot(input,tmp,now) : buildSnapshot(input,tmp,live,now)
  if (live) requireAbsent(output)
  publish(tmp,target,input,result.mark,live,result.uuid)
  const { count, invalid } = result
  log(`lanes: ${live ? 'staged' : 'imported'} ${count} transitions in ${Math.round(performance.now()-start)} ms, ${invalid} malformed JSON lines` +
    (live ? ' (pending; stop daemon and run catch-up)' : ' (source retained)'))
  return { count, invalid }
}

export function catchUpState(input: string, output: string, log = console.warn) {
  using writer = writerLease(output)
  requireJournal(input)
  const start = performance.now(), pending = output+'.pending'
  const intent = pending+'.publishing'
  if (existsSync(intent)) {
    if (!existsSync(output)) throw Error('interrupted stage, rerun import and catch-up')
    // Older catch-up could retire the input and leave the stage intent
    // linked to the final inode. Only finish cleanup for that exact catalog.
    if (!sameFile(intent,output)) throw Error('conflicting stage and published state database')
    const result = runImport(output,store=>{
      if (!migration(store.db,input)) throw Error('wrong state publication source')
      finishImport(store.db,input)
      return {added:0,count:store.count(),invalid:store.meta().invalid}
    })
    resumePublication(input,output,false)
    using lease = snapshotLease(output,true)
    rmSync(intent)
    syncDir(dirname(output))
    return {added:0,count:result.count,invalid:result.invalid}
  }
  const resumed = resumePublication(input,output,false)
  if (resumed) { log('lanes: resumed final state publication'); return {added:0,...resumed} }
  requireAbsent(output)
  if (!existsSync(pending)) throw Error('missing pending state database; run import first')
  // A kill between unlinking the intent and the last private name
  // leaves an extra alias. Remove it before changing pending's WAL.
  resumePublication(input,output,true)
  const result = runImport(pending,store => store.catchUp(input))
  publish(pending,output,input,result.mark,false,result.uuid)
  const { added, count, invalid } = result
  log(`lanes: caught up ${added} transitions in ${Math.round(performance.now()-start)} ms, ${count} total, ${invalid} malformed JSON lines (source retained)`)
  return { added, count, invalid }
}

export function exportState(input: string, output: string) {
  using writer = writerLease(input)
  if (existsSync(output)) throw Error('export destination already exists')
  requireJournal(output)
  const db = openState(input,true), tmp = output+'.export-'+randomUUID()
  try {
    db.exec('BEGIN')
    // A legacy journal cannot replay outstanding external Item writes.
    const any = (table:string) => db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)
      && db.query('SELECT 1 FROM '+table+' LIMIT 1').get()
    if (any('pending_items'))
      throw Error('cannot export pending_items. Start the daemon with its Item writer, drain pending reminders, stop it and retry.')
    const quarantine = any('quarantined_items')
    const sidecar = output+'.quarantined_items.jsonl'
    if (existsSync(sidecar)) throw Error('quarantine export destination already exists. Choose a new destination.')
    if (quarantine) {
      if (!db.query("SELECT 1 FROM pragma_table_info('quarantined_items') WHERE name='alerted'").get()
          || db.query('SELECT 1 FROM quarantined_items WHERE alerted=0 LIMIT 1').get())
        throw Error('cannot export unalerted quarantined_items. Start the current daemon, allow quarantine alerts to drain, stop it and retry.')
      const fd = openSync(tmp+'.quarantine','wx',0o600)
      try {
        for (const row of db.query('SELECT * FROM quarantined_items ORDER BY id').iterate())
          writeFileSync(fd,JSON.stringify(row)+'\n')
        fsyncSync(fd)
      } finally { closeSync(fd) }
    }
    const fd = openSync(tmp,'wx',0o600)
    let count = 0
    try {
      const gaps = db.query<{after_seq:number;ts:string|null;gen:string|null},[]>(
        'SELECT after_seq,ts,gen FROM evidence_gaps ORDER BY after_seq,rowid').iterate()
      let gap = gaps.next()
      const emitGaps = () => {
        while (!gap.done && gap.value.after_seq===count) {
          writeFileSync(fd,gapPrefix+JSON.stringify([gap.value.ts,gap.value.gen===null])+'\n')
          gap = gaps.next()
        }
      }
      emitGaps()
      for (const {seq,change} of history(db)) {
        if (seq !== ++count) throw Error('non-contiguous transition sequence')
        writeFileSync(fd,JSON.stringify(change)+'\n')
        emitGaps()
      }
      if (!gap.done) throw Error('evidence gap outside transition history')
      const last = db.query<{seq:number},[]>("SELECT seq FROM sqlite_sequence WHERE name='transitions'").get()
      if (count !== (last?.seq ?? 0)) throw Error('incomplete transition history')
      fsyncSync(fd)
    } finally { closeSync(fd) }
    if (quarantine) {
      linkSync(tmp+'.quarantine',sidecar)
      syncDir(dirname(output))
    }
    linkSync(tmp,output)
    syncDir(dirname(output))
    return count
  } finally {
    db.close()
    rmSync(tmp,{force:true})
    rmSync(tmp+'.quarantine',{force:true})
  }
}

if (import.meta.main) {
  const [cmd, input, output] = process.argv.slice(2)
  if (!input || !output || !['import','catch-up','export'].includes(cmd!))
    throw Error('usage: bun lanes-store.ts <import|catch-up> <state.jsonl> <state.db> or export <state.db> <state.jsonl>')
  if (cmd === 'export') console.log('exported transitions',exportState(input,output))
  else if (cmd === 'import') stageImport(input,output)
  else {
    catchUpState(input,output)
    if (process.env.LANES_DIR) retireIndexes(process.env.LANES_DIR)
  }
}
