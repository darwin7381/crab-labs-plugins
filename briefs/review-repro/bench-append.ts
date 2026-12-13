import { mkdtempSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
const { laneHistory } = await import(process.argv[2]! + '/lanes-history.ts')
const { rotateJournal, journalLimit } = await import(process.argv[2]! + '/journal-files.ts')
const dir = mkdtempSync('/tmp/bench-hist-')
const h = laneHistory(dir)
const N = 2000
let t = performance.now()
for (let i = 0; i < N; i++) {
  const text = JSON.stringify({ ts: new Date().toISOString(), lane: 'x.reflex.' + (i % 50), thread: 't', event: 'e' + i, kind: 'action', text: 'reply_agent → peer：hello ' + i, refs: { btcc_msg_id: i } }) + '\n'
  const p = join(dir, 'ledger.jsonl')
  rotateJournal(p, text.length, journalLimit()); appendFileSync(p, text); h.sync('ledger')
}
console.log('append+rotate-check+index per row: %s ms', ((performance.now() - t) / N).toFixed(3))
t = performance.now()
for (let i = 0; i < N; i++) appendFileSync(join(dir, 'plain.jsonl'), 'x'.repeat(200) + '\n')
console.log('plain append per row: %s ms', ((performance.now() - t) / N).toFixed(3))
