// A retry must see ownership at submission, in commit order even after a clock
// correction. All seeks share a read transaction, including during archival.
import { existsSync } from 'node:fs'
import { databasePath, openState } from './lanes-store.ts'
import { history } from './lanes-retention.ts'
import type { Row } from './lanes-state.ts'

const fields = {
  main: ['state', 'prompt_id', 'peer_claims'],
  msg: ['gen', 'prompt_id', 'event', 'onsen_items'],
  event: ['from', 'btcc_msg_id', 'no_reply', 'onsen_items'],
}
export function peerHistory(file: string, at: string, ref: string, apply: (r: Row) => void) {
  const path = databasePath(file)
  if (!existsSync(path)) return
  const db = openState(path,true)
  try {
    db.exec('BEGIN')
    if (db.query('SELECT 1 FROM meta WHERE invalid>0').get()) throw Error('incomplete peer claim evidence in state import')
    let n = 0
    function row(rec: keyof typeof fields, id: string) {
      const result: Row = { rec, id, state: '', ts: at, created: at, n: ++n, version: 1 }
      const missing = new Set(fields[rec])
      for (const {change} of history(db,{record:[rec,id],at,reverse:true})) {
        for (const k of missing) if (Object.hasOwn(change,k)) {
          missing.delete(k)
          const v = change[k]
          if (v != null) result[k] = k === 'onsen_items' && Array.isArray(v)
            ? v.filter(r => r?.kind === 'call').map(({kind,onsen_item_id}) => ({kind,onsen_item_id})) : v
        }
        if (!missing.size) break
      }
      return result
    }
    for (const {change:gen} of history(db,{registration:true,at,reverse:true})) {
      const main = row('main',gen.id)
      apply({...main, pid:gen.pid})
      if (main.state === 'in_turn') {
        if (!main.peer_claims) {
          const checked = new Set<string>()
          for (const {change} of history(db,{gen:gen.id,at})) {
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
  } finally { db.exec('ROLLBACK'); db.close() }
}
