import type { Database } from 'bun:sqlite'
import type { Change } from './lanes-store.ts'

// Only the fields required for historical Call decisions survive in SQLite.
// Presence (including explicit null) is part of the delta. The original
// transition, with message bodies and unrelated metadata, stays in gzip.
export const callFields = {
  main: ['state', 'prompt_id', 'peer_claims'],
  msg: ['gen', 'prompt_id', 'event', 'onsen_items'],
  event: ['from', 'btcc_msg_id', 'no_reply', 'onsen_items'],
}
export const evidenceSchema = `
  CREATE TABLE archive_evidence(seq INTEGER PRIMARY KEY, ts TEXT NOT NULL, rec TEXT NOT NULL,
    id TEXT NOT NULL, state TEXT NOT NULL, fields TEXT NOT NULL, registration INTEGER, gen TEXT);
  CREATE INDEX evidence_record ON archive_evidence(rec,id,seq);
  CREATE INDEX evidence_gen ON archive_evidence(gen,seq) WHERE gen IS NOT NULL;
  CREATE INDEX evidence_prompt ON archive_evidence(json_extract(fields,'$.prompt_id'),seq) WHERE rec='msg';
  CREATE INDEX evidence_registrations ON archive_evidence(seq) WHERE registration=1;`

export function callValue(key:string, value:any) {
  return key === 'onsen_items' && Array.isArray(value)
    ? value.filter(r => r?.kind === 'call').map(({kind,onsen_item_id}) => ({kind,onsen_item_id})) : value
}

export function archiveEvidence(db:Database,seq:number,change:Change) {
  const {rec,id,ts,state} = change
  if (!Object.hasOwn(callFields,rec)) return
  const delta:Record<string,unknown> = {}
  if (rec==='main' && change.pid!=null) delta.pid = change.pid
  for (const key of callFields[rec as keyof typeof callFields]) {
    if (key!=='state' && Object.hasOwn(change,key)) delta[key] = callValue(key,change[key])
  }
  if (rec!=='main' && !Object.keys(delta).length) return
  db.query('INSERT OR REPLACE INTO archive_evidence VALUES(?,?,?,?,?,?,?,?)')
    .run(seq,ts,rec,id,state,JSON.stringify(delta),delta.pid==null ? null : 1,typeof delta.gen==='string'?delta.gen:null)
}
