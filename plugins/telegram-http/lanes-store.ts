// The only writer is the tg daemon (or the offline importer with it stopped).
// Neither SQLite corruption nor a failed migration permits rebuilding an empty store.
import { Database } from 'bun:sqlite'
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileLines } from './journal-files.ts'
import { projectionSchema, RowQueries, decode, type Saved } from './lanes-queries.ts'
import type { Row, Table } from './lanes-state.ts'
import { archiveSchema } from './lanes-retention.ts'

export const terminal = { event: 'closed', run: 'exited', msg: 'done', main: 'gone' }
export type Change = { ts: string; rec: string; id: string; state: string; [key: string]: any }
export const statePath = (dir: string) => join(dir, 'lanes', 'state.db')
export const databasePath = (path: string) => path.replace(/\.jsonl$/, '.db')
export const headers = 'n,rec,id,state,created,version,ts,terminal,lane,event,session_id,prompt,thread,ms,run_ts,run_id'
const schema = () => `
  CREATE TABLE meta(singleton INTEGER PRIMARY KEY CHECK(singleton=1), n INTEGER NOT NULL,
    messages INTEGER NOT NULL, last_message INTEGER NOT NULL, last_main TEXT, pid INTEGER, invalid INTEGER NOT NULL);
  INSERT INTO meta VALUES(1,0,0,0,NULL,NULL,0);
  CREATE TABLE sessions(session_id TEXT PRIMARY KEY, transcript TEXT, at_ms INTEGER);
  CREATE TABLE resumes(key TEXT PRIMARY KEY, text TEXT);
  CREATE TABLE transitions(seq INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, rec TEXT NOT NULL,
    id TEXT NOT NULL, state TEXT NOT NULL, fields TEXT NOT NULL, registration INTEGER, gen TEXT);
  CREATE INDEX change_time ON transitions(ts,seq);
  CREATE INDEX change_record ON transitions(rec,id,seq);
  CREATE INDEX change_gen ON transitions(gen,seq) WHERE gen IS NOT NULL;
  CREATE INDEX registrations ON transitions(seq) WHERE registration=1;
  CREATE TABLE message_refs(ref TEXT, seq INTEGER, PRIMARY KEY(ref,seq)) WITHOUT ROWID;
  CREATE INDEX message_change ON message_refs(seq);
  ${archiveSchema}
  ${['rows','archived'].map(table => `
    CREATE TABLE ${table}(n INTEGER PRIMARY KEY, rec TEXT NOT NULL, id TEXT NOT NULL, state TEXT NOT NULL,
      created TEXT NOT NULL, version INTEGER NOT NULL, ts TEXT NOT NULL, terminal INTEGER NOT NULL,
      lane TEXT, event TEXT, session_id TEXT, prompt TEXT, thread TEXT, ms INTEGER, run_ts TEXT, run_id TEXT,
      ${table === 'rows' ? 'fields TEXT NOT NULL' : 'block INTEGER NOT NULL REFERENCES blocks'}, UNIQUE(rec,id));
    CREATE INDEX ${table}_by_rec ON ${table}(terminal,rec,n);
    CREATE INDEX ${table}_by_time ON ${table}(rec,ms);
    CREATE INDEX ${table}_by_event ON ${table}(rec,event,n) WHERE event IS NOT NULL;
    CREATE INDEX ${table}_by_session ON ${table}(session_id,n) WHERE session_id IS NOT NULL;
    CREATE INDEX ${table}_by_prompt ON ${table}(prompt,n) WHERE prompt IS NOT NULL;
    CREATE INDEX ${table}_by_thread ON ${table}(thread,n) WHERE thread IS NOT NULL;
    CREATE INDEX ${table}_by_lane ON ${table}(rec,lane,n) WHERE lane IS NOT NULL;
    CREATE INDEX ${table}_last_run ON ${table}(lane,run_ts DESC,n DESC,run_id) WHERE run_ts IS NOT NULL;
  `).join('')}
  CREATE INDEX expiration ON rows(terminal,ms);
  CREATE VIEW all_rows AS SELECT ${headers},fields,NULL AS block FROM rows
    UNION ALL SELECT ${headers},NULL,block FROM archived;
  CREATE VIEW finished AS SELECT * FROM all_rows WHERE terminal=1;
  ${projectionSchema}
  PRAGMA user_version=1;
`

export function openState(path: string, readonly = false) {
  if (!readonly) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    if (!existsSync(path)) closeSync(openSync(path, 'wx', 0o600))
  }
  const db = new Database(path, readonly ? { readonly: true } : { readwrite: true })
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA cache_size=-2048; PRAGMA mmap_size=0; PRAGMA foreign_keys=ON')
    const version = () => (db.query('PRAGMA user_version').get() as any).user_version
    if (!readonly) {
      if ((db.query('PRAGMA journal_mode=WAL').get() as any).journal_mode !== 'wal') throw Error('state requires WAL')
      db.exec('PRAGMA synchronous=FULL')
      if (!version()) db.transaction(() => {
        if (!version()) {
          if (db.query('SELECT 1 FROM sqlite_master LIMIT 1').get()) throw Error('unknown state schema')
          db.exec(schema())
        }
      }).immediate()
    }
    if (version() !== 1) throw Error('unsupported state schema')
    return db
  } catch (e) { db.close(); throw e }
}

export function messageRefs(fields: Record<string, any>) {
  const refs = new Set<string>()
  const add = (v: unknown) => {
    const match = /^(?:mesh[ -]|mail-|#|btcc_msg_id[\s:=]+)?([1-9]\d{0,17})$/i.exec(String(v).trim())
    if (match) refs.add(match[1]!)
  }
  add(fields.notif?.params?.meta?.btcc_msg_id)
  if (fields.ev) {
    add(fields.ev.btcc_msg_id ?? fields.ev.id)
    for (const list of [fields.extra, fields.steered]) if (Array.isArray(list))
      for (const e of list) add(e?.btcc_msg_id ?? e?.id)
  }
  return refs
}

export type Meta = { n: number; messages: number; last_message: number; last_main: string | null; pid: number | null; invalid: number }
const update = headers.split(',').slice(3).concat('fields').map(k => k + '=excluded.' + k).join(',')
const upsert = `INSERT INTO rows(${headers},fields) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(rec,id) DO UPDATE SET ${update}`
const key = (v: unknown) => typeof v === 'string' ? v : null

export class LaneStore extends RowQueries {
  constructor(path: string) { super(openState(path)) }
  close() { this.db.close() }
  meta() { return this.db.query<Meta, []>('SELECT * FROM meta').get()! }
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
    const { lastInsertRowid } = this.db.query(`INSERT INTO transitions(ts,rec,id,state,fields,registration,gen)
      VALUES(?,?,?,?,?,?,?)`).run(ts,rec,id,state,JSON.stringify(delta),registration ? 1 : null, rec === 'msg' ? key(delta.gen) : null)
    if (rec === 'msg' || rec === 'run') for (const ref of messageRefs(delta))
      this.db.query('INSERT INTO message_refs VALUES(?,?)').run(ref,lastInsertRowid)
    if (!Object.hasOwn(terminal, rec)) return { row:null, oldLane:undefined }
    const prev = this.get(rec as Table, id)
    if (!prev) {
      this.db.exec('UPDATE meta SET n=n+1')
      if (rec === 'msg') this.db.exec('UPDATE meta SET messages=messages+1,last_message=n')
    } else this.db.query('DELETE FROM archived WHERE n=?').run(prev.n)
    const n = prev?.n ?? this.meta().n, version = (prev?.version ?? 0) + 1, created = key(delta.created) ?? prev?.created ?? ts
    const fields: Record<string,any> = Object.create(null)
    if (prev) Object.assign(fields, prev)
    for (const [k,v] of Object.entries(delta)) {
      if (v === null) delete fields[k]
      else fields[k] = v
    }
    for (const k of ['ts','rec','id','state','n','version','created']) delete fields[k]
    if (rec === 'main') this.main(line, fields)
    const row: Row = { ts, rec: rec as Table, id, state, n, version, created, ...fields }
    const finished = state === terminal[rec as Table], exit = finished && rec === 'run' && row.run
    this.db.query(upsert).run(n,rec,id,state,created,version,ts,+finished,key(row.lane),key(row.event),key(row.session_id),
      key(row.prompt_id),key(row.thread),Date.parse(ts),exit ? ts : null,exit ? String(row.run) : null,JSON.stringify(fields))
    if (finished || prev?.state === terminal[rec as Table]) this.project(row, finished)
    return { row, oldLane: prev?.lane }
  }
  write(line: Change) { return this.db.transaction(() => this.apply(line)).immediate() }

  import(path: string) {
    const batch: Change[] = []
    let bytes = 0, invalid = 0, end = 0
    const flush = this.db.transaction(() => { for (const line of batch) this.apply(line) })
    for (const { text, next, terminated } of fileLines(path, true)) {
      end = next
      if (!text) continue
      let line
      try { line = JSON.parse(text) } catch { invalid++; continue }
      if (typeof line?.rec !== 'string' || typeof line.id !== 'string') { invalid++; continue }
      if (!terminated) invalid++
      batch.push({ ...line, ts: line.ts ?? '', state: line.state ?? '' })
      if (batch.length >= 2000 || next - bytes >= 2 ** 20) {
        flush(); batch.length = 0; bytes = next
      }
    }
    if (end !== statSync(path).size) throw Error('short or changing state journal')
    flush()
    this.db.query('UPDATE meta SET invalid=?').run(invalid)
    return { count: this.count(), invalid }
  }
}

function retire(path: string) {
  if (!existsSync(path)) return
  let dest = path + '.imported'
  if (existsSync(dest)) dest += '.' + randomUUID()
  renameSync(path, dest)
}
export function retireIndexes(dir: string) {
  for (const file of ['journal-index.sqlite','journal-index.v2.sqlite','lanes-archive-index.sqlite','state.jsonl.peer.sqlite'])
    for (const suffix of ['-wal','-shm','-journal','']) retire(join(dir,file+suffix))
}

// Publish a closed, checkpointed database in one no-clobber operation. A kill
// before publication leaves the input in place and no partially imported state.db.
export function importState(input: string, output: string, log = console.warn) {
  const start = performance.now()
  if (['','-wal','-shm','-journal'].some(s => existsSync(output+s))) throw Error('state database already exists')
  const tmp = output + '.import-' + randomUUID()
  try {
    const store = new LaneStore(tmp)
    let result
    try {
      result = store.import(input)
      store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } finally { store.close() }
    if (existsSync(tmp+'-wal') && statSync(tmp+'-wal').size) throw Error('incomplete import checkpoint')
    linkSync(tmp, output)
    const fd = openSync(dirname(output), 'r')
    try { fsyncSync(fd) } finally { closeSync(fd) }
    retire(input)
    retireIndexes(dirname(input))
    if (process.env.LANES_DIR) retireIndexes(process.env.LANES_DIR)
    log(`lanes: imported ${result.count} transitions in ${Math.round(performance.now()-start)} ms, ${result.invalid} malformed or unterminated lines (source retained)`)
    return result
  } finally {
    for (const suffix of ['','-wal','-shm']) rmSync(tmp+suffix, { force: true })
  }
}
if (import.meta.main) {
  const [cmd, input, output] = process.argv.slice(2)
  if (cmd !== 'import' || !input || !output) throw Error('usage: bun lanes-store.ts import <state.jsonl> <state.db>')
  importState(input,output)
}
