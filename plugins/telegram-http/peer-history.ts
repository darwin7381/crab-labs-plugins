// A retry must see ownership at submission, in commit order even after a clock
// correction. All seeks share a read transaction, including during archival.
import { existsSync } from 'node:fs'
import { databasePath, openState } from './lanes-store.ts'
import { history } from './lanes-retention.ts'
import type { Entry } from './lanes-gzip.ts'
import type { Row } from './lanes-state.ts'

const fields = {
  main: ['state', 'prompt_id', 'peer_claims'],
  msg: ['gen', 'prompt_id', 'event', 'onsen_items'],
  event: ['from', 'btcc_msg_id', 'no_reply', 'onsen_items'],
}
export function peerHistory(file: string, at: string, ref: string, apply: (r: Row) => void) {
  const path = databasePath(file)
  if (path.endsWith('.db') && existsSync(path.slice(0,-3)+'.jsonl'))
    throw Error('incomplete peer claim evidence: state journal has not been reconciled')
  if (!existsSync(path)) return
  const db = openState(path,true)
  try {
    db.exec('BEGIN')
    // This cache belongs only to this committed SQLite snapshot.
    const blocks = new Map<number,Entry[]>()
    const changes = (filter:Parameters<typeof history>[1]) => history(db,{...filter,at},blocks)
    const mainSeq = new Map<string,number>()
    let n = 0
    function row(rec: keyof typeof fields, id: string) {
      const result: Row = { rec, id, state: '', ts: at, created: at, n: ++n, version: 1 }
      const missing = new Set(fields[rec])
      for (const {seq,change} of changes({record:[rec,id],reverse:true})) {
        for (const k of missing) if (Object.hasOwn(change,k)) {
          missing.delete(k)
          if (rec === 'main') mainSeq.set(k,seq)
          const v = change[k]
          if (v != null) result[k] = k === 'onsen_items' && Array.isArray(v)
            ? v.filter(r => r?.kind === 'call').map(({kind,onsen_item_id}) => ({kind,onsen_item_id})) : v
        }
        if (!missing.size) break
      }
      return result
    }
    for (const {seq,change:gen} of changes({registration:true,reverse:true})) {
      const main = row('main',gen.id)
      // A later registration/turn with fresh evidence is independent. A
      // carried claim from before a gap must never escape via a newer prompt.
      const boundary = main.state === 'in_turn' ? mainSeq.get('prompt_id') ?? seq : mainSeq.get('state') ?? seq
      const start = main.state === 'in_turn' && main.peer_claims?.length
        ? Math.min(boundary,mainSeq.get('peer_claims')!) : boundary
      // A dated gap after the evidence is as significant as a complete
      // release there. A clock correction may hide the intervening prompt
      // from this as-of read. Only undated damage needs the recorded turn.
      if (db.query(`SELECT 1 FROM evidence_gaps WHERE after_seq>=? AND
          (ts<=? OR (ts IS NULL AND (gen IS NULL OR (gen=? AND prompt IS ?) OR after_seq<?))) LIMIT 1`)
          .get(start,at,gen.id,main.prompt_id ?? null,boundary))
        throw Error('incomplete peer claim evidence for the submitting turn')
      apply({...main, pid:gen.pid})
      if (main.state === 'in_turn') {
        if (!main.peer_claims) {
          const checked = new Set<string>()
          // Seek historical assignments, not the latest folded rows. The
          // generation, prompt and Item can be set on separate transitions.
          const filter = typeof main.prompt_id === 'string' ? {prompt:main.prompt_id} : {gen:gen.id}
          for (const {change} of changes(filter)) {
            if (checked.has(change.id)) continue
            checked.add(change.id)
            const m = row('msg', change.id)
            if (m.gen === gen.id && m.prompt_id === main.prompt_id && m.onsen_items?.length)
              throw Error('missing peer claim evidence for the submitting turn ' + main.prompt_id)
          }
        }
        for (const c of main.peer_claims ?? []) apply(row('event',c.event))
      }
      break
    }
    if (ref) {
      const msg = row('msg',ref)
      apply(msg)
      apply(row('event',msg.event ?? ref))
    }
  } finally {
    try { if (db.inTransaction) db.exec('ROLLBACK') } finally { db.close() }
  }
}
