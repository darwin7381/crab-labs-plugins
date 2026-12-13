import { readFileSync, mkdtempSync, rmSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
const m = await import(process.argv[2]! + '/lanes-state-file.ts')
const S: any = JSON.parse(readFileSync(process.argv[3]!, 'utf8'))
const dir = mkdtempSync('/tmp/bench-save-')
try {
  const file = new m.StateRowFile(dir)
  let t = performance.now()
  S.lanes = m.packStateRows(S.lanes, file, m.laneViewFields); S.threads = m.packStateRows(S.threads, file); S.outbound = m.packStateRows(S.outbound, file)
  if (S.inbound) S.inbound = m.packStateRows(S.inbound, file); if (S.thread_sent) S.thread_sent = m.packStateRows(S.thread_sent, file)
  console.log('pack ms', (performance.now() - t).toFixed(1))
  const p = join(dir, 'state.json')
  for (let i = 0; i < 3; i++) { t = performance.now(); m.writeLaneState(p, S); console.log('writeLaneState ms', (performance.now() - t).toFixed(1)) }
  t = performance.now(); for (const id of Object.keys(S.threads)) void S.threads[id]; console.log('materialize all threads (what syncThreads does) ms', (performance.now() - t).toFixed(1))
  t = performance.now(); m.writeLaneState(p, S); console.log('writeLaneState after threads materialized ms', (performance.now() - t).toFixed(1))
  const plain = JSON.parse(readFileSync(p, 'utf8'))
  t = performance.now(); writeFileSync(p + '.x', JSON.stringify(plain, null, 2)); renameSync(p + '.x', p); console.log('old writeJsonAtomic ms', (performance.now() - t).toFixed(1))
} finally { rmSync(dir, { recursive: true, force: true }) }
