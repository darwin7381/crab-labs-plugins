// Follow-up: is the 64B+160B pair per Intl/locale call linear, and does a cached formatter avoid it?
import { spawnSync } from 'node:child_process'
const N = Number(process.argv[2] ?? 3000)
function buckets() {
  Bun.gc(true)
  const out = spawnSync('/usr/bin/heap', [String(process.pid)], { encoding: 'utf8', maxBuffer: 64 << 20 }).stdout ?? ''
  const m = /All zones: \d+ nodes malloced - Sizes: (.*)/.exec(out); const d: Record<string, number> = {}
  for (const [, k, v] of (m?.[1] ?? '').matchAll(/(\d+(?:\.\d+)?K?B?)\[(\d+)\]/g)) d[k] = Number(v)
  return d
}
const cached = new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit' })
const ops: Record<string, () => unknown> = {
  'toLocaleString zh-TW tz (round 1)': () => new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' }),
  'toLocaleString zh-TW tz (round 2)': () => new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' }),
  'toLocaleString no args': () => new Date().toLocaleString(),
  'toLocaleTimeString en-GB tz': () => new Date().toLocaleTimeString('en-GB', { timeZone: 'Asia/Taipei' }),
  'toLocaleDateString': () => new Date().toLocaleDateString('zh-TW'),
  'cached DateTimeFormat.format': () => cached.format(new Date()),
  'cached formatToParts': () => cached.formatToParts(new Date()),
  'Number toLocaleString': () => (1234567.891).toLocaleString('en-US'),
  'new Intl.NumberFormat': () => new Intl.NumberFormat('en-US').format(1234),
  'Intl.RelativeTimeFormat': () => new Intl.RelativeTimeFormat('zh-TW').format(-3, 'minute'),
  'localeCompare': () => 'a'.localeCompare('b', 'zh-TW'),
}
let last = buckets(); console.log('op\tN\td64\td160')
for (const [name, fn] of Object.entries(ops)) {
  for (let i = 0; i < N; i++) fn()
  const now = buckets(); console.log([name, N, (now['64'] ?? 0) - (last['64'] ?? 0), (now['160'] ?? 0) - (last['160'] ?? 0)].join('\t')); last = now
}
