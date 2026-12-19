// Run in its own process. No application imports, snapshots, network, or data files.
import { heapSize, heapStats } from 'bun:jsc'

const objects = Array.from({ length: 3_000_000 }, (_, i) => ({ i }))
Bun.gc(true)
const times: Record<string, number[]> = { heapSize: [], heapStats: [], typeEntries: [] }
let sample: ReturnType<typeof heapStats>
let types = 0, maxByteDifference = 0
for (let i = -3; i < 21; i++) {
  const t0 = performance.now()
  const size = heapSize()
  const t1 = performance.now()
  sample = heapStats()
  const t2 = performance.now()
  types = Object.entries(sample.objectTypeCounts).length
  const t3 = performance.now()
  if (i < 0) continue
  maxByteDifference = Math.max(maxByteDifference, Math.abs(sample.heapSize - size))
  times.heapSize.push(t1 - t0)
  times.heapStats.push(t2 - t1)
  times.typeEntries.push(t3 - t2)
}
function stats(xs: number[]) {
  const ms = xs.sort((a, b) => a - b).map(x => +x.toFixed(4))
  return { median: ms[10], p95: ms[19], max: ms[20] }
}
console.log(JSON.stringify({ bun: Bun.version, platform: process.platform, arch: process.arch, live: objects.at(-1)!.i + 1,
  objectCount: sample!.objectCount, types, heapSize: sample!.heapSize, maxByteDifference,
  ms: Object.fromEntries(Object.entries(times).map(([k, v]) => [k, stats(v)])) }))
