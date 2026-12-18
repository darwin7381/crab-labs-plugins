import { stateObject } from './lanes-sqlite.ts'
// A retry must see ownership at submission, in commit order even after a clock
// correction. All seeks share a read transaction, including during archival.
import { existsSync } from 'node:fs'
import { databasePath, openState, projectionVersion } from './lanes-store.ts'
import { callFields as fields, callValue } from './lanes-call-evidence.ts'
import type { Row } from './lanes-state.ts'

// Both sides have the same record, registration and prompt indexes.
// SQLite merges by seq and streams matches. No decoded block survives a
// lookup, even when a field was never set or the clock ran backwards.
function select(columns:string,where:string,unordered=false) {
  const query = (table:string) => 'SELECT '+columns+' FROM '+table+' WHERE '+where+' AND ts<=?1'
  return query('transitions')+' UNION ALL '+query('archive_evidence')+
    (unordered?'':' ORDER BY seq DESC')
}
export const peerMessageSQL = {
  prompt: select('id',"rec='msg' AND json_extract(fields,'$.prompt_id')=?2",true),
  gen: select('id','gen=?2',true),
}
type Hit = {seq:number;id:string;state:string;fields:string}
export function peerHistory(file: string, at: string, ref: string, apply: (r: Row) => void) {
  const path = databasePath(file)
  if (path.endsWith('.db') && existsSync(path.slice(0,-3)+'.jsonl'))
    throw Error('incomplete peer claim evidence: state journal has not been reconciled')
  if (!existsSync(path)) return
  const db = openState(path,true)
  try {
    db.exec('BEGIN')
    const meta = db.query<{projection_version:number},[]>('SELECT projection_version FROM meta').get()
    if (meta?.projection_version !== projectionVersion) throw Error('incomplete peer claim evidence: projections not ready')
    const recordSQL = select('seq,id,state,fields','rec=?2 AND id=?3')
    const mainSeq = new Map<string,number>()
    let n = 0
    function row(rec: keyof typeof fields, id: string) {
      const result: Row = { rec, id, state: '', ts: at, created: at, n: ++n, version: 1 }
      const missing = new Set(fields[rec])
      using changes = db.prepare<Hit,[string,string,string]>(recordSQL)
      for (const {seq,state,fields:delta} of changes.iterate(at,rec,id)) {
        const change = stateObject(db,delta)
        change.state = state
        for (const k of missing) if (Object.hasOwn(change,k)) {
          missing.delete(k)
          if (rec === 'main') mainSeq.set(k,seq)
          const v = change[k]
          if (v != null) result[k] = callValue(k,v)
        }
        if (!missing.size) break
      }
      return result
    }
    const gen = db.query<Hit,[string]>(select('seq,id,state,fields','registration=1')+' LIMIT 1').get(at)
    if (gen) {
      const {seq} = gen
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
      apply({...main, pid:stateObject(db,gen.fields).pid})
      if (main.state === 'in_turn') {
        if (!main.peer_claims) {
          // A message may have been rebound since this prompt. Read its
          // actual as-of fields before treating it as missing evidence.
          const prompt = typeof main.prompt_id === 'string'
          const ids = db.query<{id:string},[string,string]>(prompt ? peerMessageSQL.prompt : peerMessageSQL.gen)
          // UNION would materialize every distinct ID. Remember only a
          // bounded window of already checked messages. Older repeats cost
          // another indexed seek, never an archive read.
          const checked = new Set<string>()
          for (const {id} of ids.iterate(at,prompt ? main.prompt_id : gen.id)) {
            if (checked.has(id)) continue
            if (checked.size >= 128) checked.clear()
            checked.add(id)
            const m = row('msg',id)
            if (m.gen === gen.id && m.prompt_id === main.prompt_id && m.onsen_items?.length)
              throw Error('missing peer claim evidence for the submitting turn ' + main.prompt_id)
          }
        }
        for (const c of main.peer_claims ?? []) apply(row('event',c.event))
      }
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
