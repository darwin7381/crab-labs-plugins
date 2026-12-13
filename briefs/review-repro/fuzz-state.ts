// Fuzz: packed tables + writeLaneState must equal JSON.parse(JSON.stringify(plain mirror)).
import { mkdtempSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
const mod = await import(process.argv[2]!)
const { StateRowFile, packStateRows, writeLaneState, peekStateRow, viewStateRows, laneViewFields } = mod
const dir = mkdtempSync('/tmp/fuzzstate-')
let seed = Number(process.argv[3] ?? 1)
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
const pick = <T>(a: T[]) => a[Math.floor(rnd() * a.length)]!
const ids = (p: string, n: number) => Array.from({ length: n }, (_, i) => (rnd() < 0.2 ? String(1000 + i) : `${p}-${i}-é"\\`))
function row(id: string) { return { id, kind: pick(['reflex', 'worker', 'mail']), n: Math.floor(rnd() * 99), thread: 't' + Math.floor(rnd() * 50), status: pick(['idle', 'closed', 'running']), last: new Date(1e12 + rnd() * 1e11).toISOString(), runs: 3, tokens_in: 5, title: rnd() < 0.5 ? 'tï"tle\n' + id : undefined, nested: { a: [1, { b: id }] }, u: undefined } }
let fails = 0
for (let round = 0; round < 60; round++) {
  const n = 256 + Math.floor(rnd() * 400)
  const mirror: Record<string, Record<string, any>> = { lanes: {}, threads: {} }
  for (const id of ids('L', n)) mirror.lanes[id] = row(id)
  for (const id of ids('T', 256 + Math.floor(rnd() * 50))) mirror.threads[id] = row(id)
  const file = new StateRowFile(dir)
  const S: Record<string, any> = { counters: { a: 1 }, lanes: packStateRows(structuredClone(mirror.lanes), file, laneViewFields), threads: packStateRows(structuredClone(mirror.threads), file), wall: { x: 1, y: undefined }, arr: [1, 2], nul: null }
  for (let op = 0; op < 300; op++) {
    const t = pick(['lanes', 'threads'])
    const keys = Object.keys(mirror[t]!)
    const r = rnd()
    if (r < 0.25 && keys.length) { const k = pick(keys); delete S[t][k]; delete mirror[t]![k] }
    else if (r < 0.5 && keys.length) { const k = pick(keys); S[t][k].status = 'x' + op; mirror[t]![k]!.status = 'x' + op }
    else if (r < 0.6) { const k = 'new' + op; const v = row(k); S[t][k] = structuredClone(v); mirror[t]![k] = v }
    else if (r < 0.7 && keys.length) { const k = pick(keys); const v = peekStateRow(S[t], k); if (JSON.stringify(v) !== JSON.stringify(mirror[t]![k])) { fails++; console.log('peek mismatch', k) } }
    else if (r < 0.75) { let c = 0; for (const v of viewStateRows(S.lanes, laneViewFields)) { c++; const m = mirror.lanes![v.id]; if (!m || m.status !== v.status) { fails++; console.log('view mismatch', v.id, v.status, m?.status); break } } if (c !== Object.keys(mirror.lanes!).length) { fails++; console.log('view count', c) } }
    else if (r < 0.8 && keys.length) { const k = pick(keys); delete S[t][k]; delete mirror[t]![k]; S[t][k] = row(k); mirror[t]![k] = S[t][k] }
    if (rnd() < 0.1) {
      const p = join(dir, 'state.json')
      writeLaneState(p, S)
      const got = readFileSync(p, 'utf8')
      const want = JSON.stringify({ counters: S.counters, ...mirror, wall: S.wall, arr: S.arr, nul: null })
      const gotObj = JSON.parse(got)
      // key order + values
      const a = JSON.stringify({ counters: gotObj.counters, lanes: gotObj.lanes, threads: gotObj.threads, wall: gotObj.wall, arr: gotObj.arr, nul: gotObj.nul })
      if (a !== want) { fails++; console.log('MISMATCH round', round, 'op', op); process.exit(1) }
    }
  }
  file.close()
}
console.log('fails', fails)
