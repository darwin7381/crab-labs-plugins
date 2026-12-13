// A peer handoff may predate a restart and a new claim. Index just the fields
// needed to resolve it, in journal order. Equal timestamps are common, and the
// clock can move backwards, so time is a filter, never the ordering key.
import { Database } from 'bun:sqlite'
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { journalLines } from './journal-files.ts'

const fields = {
  main: ['state', 'prompt_id', 'peer_claims'],
  msg: ['gen', 'prompt_id', 'event', 'onsen_items'],
  event: ['from', 'btcc_msg_id', 'no_reply', 'onsen_items'],
}
type Kind = keyof typeof fields
type Line = Record<string, any>
type Replay = { fold: (line: Line) => void } | { at: string; ref: string; apply: (line: Line) => void }
type Cursor = { file: string; bytes: number; mtime: number; tail: string; invalid: number }

function tail(fd: number, end: number) {
  const b = Buffer.allocUnsafe(Math.min(96, end))
  if (readSync(fd, b, 0, b.length, end - b.length) !== b.length) throw Error('state journal changed')
  return b.toString('hex')
}

// At boot take members build the index in the existing fold. A retry catches
// up from the committed byte cursor, including after a switch to pull mode.
export function peerHistory(path: string, replay: Replay) {
  const fold = 'fold' in replay ? replay.fold : undefined
  const index = path + '.peer.sqlite'
  closeSync(openSync(index, 'a', 0o600))
  const db = new Database(index)
  try {
    db.exec(`
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS cursor(file TEXT, bytes INTEGER, mtime REAL, tail TEXT, invalid INTEGER);
      CREATE TABLE IF NOT EXISTS change(rec TEXT, id TEXT, field TEXT, pos INTEGER, ts TEXT, value TEXT,
        PRIMARY KEY(rec,id,field,pos)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS registration ON change(pos) WHERE field='pid';
      CREATE INDEX IF NOT EXISTS binding ON change(value,id) WHERE rec='msg' AND field='gen';
    `)
    const fd = openSync(path, 'r')
    let invalid = 0, incomplete = false
    try {
      db.transaction(() => {
        const st = fstatSync(fd), file = st.dev + ':' + st.ino
        const saved = db.query<Cursor, []>('SELECT * FROM cursor').get()
        let start = 0
        if (saved && saved.file === file && saved.bytes <= st.size && (saved.bytes < st.size || saved.mtime === st.mtimeMs)
          && saved.tail === tail(fd, saved.bytes)) {
          start = saved.bytes
          invalid = saved.invalid
        } else db.exec('DELETE FROM change')
        if (!fold && start === st.size && start > 0) return

        // A torn last line may be completed on the next append. Commit only
        // through the last LF and never guess ownership from a partial record.
        const terminated = !st.size || tail(fd, st.size).endsWith('0a')
        let end = st.size
        const add = db.query('INSERT INTO change VALUES(?,?,?,?,?,?)')
        for (const { text, start: pos, next } of journalLines(fd, fold ? 0 : start, st.size, true)) {
          if (next === st.size && !terminated) { incomplete = true; end = pos }
          if (!text) continue
          let line
          try { line = JSON.parse(text) } catch { if (!incomplete) invalid = 1; continue }
          if (!line || typeof line.id !== 'string' || typeof line.rec !== 'string') continue
          fold?.(line)
          if (incomplete || pos < start || !Object.hasOwn(fields, line.rec)) continue
          const { rec, id, ts = '' } = line
          if (rec === 'main' && line.pid != null) add.run(rec, id, 'pid', pos, ts, JSON.stringify(line.pid))
          for (const key of fields[rec as Kind]) {
            if (!(key in line)) continue
            const v = line[key]
            const value = key === 'onsen_items' && Array.isArray(v)
              ? v.filter(r => r?.kind === 'call').map(({ kind, onsen_item_id }) => ({ kind, onsen_item_id })) : v
            add.run(rec, id, key, pos, ts, JSON.stringify(value))
          }
        }
        db.exec('DELETE FROM cursor')
        db.query('INSERT INTO cursor VALUES(?,?,?,?,?)').run(file, end, st.mtimeMs, tail(fd, end), invalid)
      }).immediate()
    } finally { closeSync(fd) }
    if ('fold' in replay) return
    if (invalid || incomplete) throw Error('incomplete peer claim evidence in state journal')
    const { at, ref, apply } = replay
    const last = db.query<{ value: string }, string[]>('SELECT value FROM change WHERE rec=? AND id=? AND field=? AND ts<=? ORDER BY pos DESC LIMIT 1')
    const row = (rec: Kind, id: string) => {
      const result: Line = { rec, id }
      for (const field of fields[rec]) {
        const hit = last.get(rec, id, field, at)
        if (hit) result[field] = JSON.parse(hit.value)
      }
      return result
    }
    const gen = db.query<{ id: string; value: string }, [string]>("SELECT id,value FROM change WHERE field='pid' AND ts<=? ORDER BY pos DESC LIMIT 1").get(at)
    if (gen) {
      const main = row('main', gen.id)
      apply({ ...main, pid: JSON.parse(gen.value) })
      if (main.state === 'in_turn') {
        if (!main.peer_claims) {
          const bindings = db.query<{ id: string }, [string, string]>("SELECT DISTINCT id FROM change WHERE rec='msg' AND field='gen' AND value=? AND ts<=?")
          for (const { id } of bindings.iterate(JSON.stringify(gen.id), at)) {
            const m = row('msg', id)
            if (m.gen === gen.id && m.prompt_id === main.prompt_id && m.onsen_items?.length)
              throw Error('missing peer claim evidence for the submitting turn ' + main.prompt_id)
          }
        }
        for (const c of main.peer_claims ?? []) apply(row('event', c.event))
      }
    }
    if (ref) {
      const msg = row('msg', ref)
      apply(msg)
      apply(row('event', msg.event ?? ref))
    }
  } finally { db.close() }
}
