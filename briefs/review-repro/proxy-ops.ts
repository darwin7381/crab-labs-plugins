import { mkdtempSync } from 'node:fs'
const { StateRowFile, packStateRows, laneViewFields, stateView } = await import(process.argv[2]!)
const file = new StateRowFile(mkdtempSync('/tmp/px-'))
const rows: Record<string, any> = {}
for (let i = 0; i < 300; i++) rows['L' + i] = { id: 'L' + i, kind: 'reflex', n: i, thread: 't' + i, status: 'idle', last: 'x', runs: 1, tokens_in: 1, extra: { deep: [i] } }
const mirror = JSON.parse(JSON.stringify(rows))
const t = packStateRows(rows, file, laneViewFields)
const ok = (name: string, a: unknown, b: unknown) => console.log(name, JSON.stringify(a) === JSON.stringify(b) ? 'ok' : 'MISMATCH')
ok('JSON.stringify', JSON.parse(JSON.stringify(t)), mirror)
ok('Object.values', Object.values(t), Object.values(mirror))
ok('Object.entries', Object.entries(t), Object.entries(mirror))
ok('spread', { ...t }, mirror)
console.log('in', 'L5' in t, 'hasOwn', Object.hasOwn(t, 'L5'), 'keys', Object.keys(t).length)
// view staleness: mutate via a view object (passive caller bug)
const v: any = stateView(t, 'L7', laneViewFields); v.status = 'closed'
console.log('after mutating a passive view, live row status =', t['L7'].status, '(mutation through a view is not persisted)')
