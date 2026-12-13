import { mkdtempSync } from 'node:fs'
const { StateRowFile, packStateRows, laneViewFields, stateView } = await import(process.argv[2]!)
const file = new StateRowFile(mkdtempSync('/tmp/px-'))
const rows: Record<string, any> = {}
for (let i = 0; i < 300; i++) rows['L' + i] = { id: 'L' + i, kind: 'reflex', n: i, thread: 't' + i, status: 'idle', last: 'x', runs: 1, tokens_in: 1 }
const t = packStateRows(rows, file, laneViewFields)
const v: any = stateView(t, 'L7', laneViewFields); v.status = 'closed'
console.log('view after mutation:', stateView(t, 'L7', laneViewFields).status, '| row:', t['L7'].status)
