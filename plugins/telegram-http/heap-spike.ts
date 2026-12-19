// Bun 1.3.11 builds objectTypeCounts inside heapStats() even if callers only read
// objectCount. Seed once, then pay for the type walk only on a new spike.
import { heapSize, heapStats } from 'bun:jsc'

const MiB = 1024 * 1024
const minute = 60_000
type Sample = Pick<ReturnType<typeof heapStats>, 'heapSize' | 'extraMemorySize' | 'objectCount' | 'objectTypeCounts'>
type Event = 'wallEnter' | 'wallClear' | 'compact' | 'onsenRetry'

export class HeapSpikes {
  private readonly threshold: number
  private previous?: number
  private rising = false
  private baseline?: { at: number; counts: Sample['objectTypeCounts'] }
  private last: Partial<Record<Event, number>> = {}
  private spawns: number[] = []

  constructor(setting = process.env.TG_HEAP_SPIKE_MB, private size = heapSize,
    private stats: () => Sample = heapStats, private now = () => performance.now()) {
    const mb = Number(setting)
    this.threshold = Number.isFinite(mb) && mb > 0 ? mb * MiB : 150 * MiB
  }

  event(kind: Event) { this.last[kind] = this.now() }
  spawn() { this.spawns.push(this.now()) }

  // Append to the existing heartbeat. No event text, file paths or heap contents.
  heartbeat(external: number): string {
    try {
      const now = this.now()
      this.spawns = this.spawns.filter(at => now - at < minute)
      const size = this.size()
      const delta = size - (this.previous ?? size)
      const first = this.previous == null
      this.previous = size
      const spike = delta > this.threshold && !this.rising
      this.rising = delta > this.threshold
      if (!first && !spike) return ` heapSize=${size} extraMemorySize=${external}`

      const h = this.stats()
      const fields = ` heapSize=${h.heapSize} extraMemorySize=${h.extraMemorySize} objectCount=${h.objectCount}`
      const base = this.baseline
      this.baseline = { at: now, counts: h.objectTypeCounts }
      if (!spike) return fields
      const top = base ? Object.entries(h.objectTypeCounts)
        .map(([type, n]) => [type, n - (base.counts[type] ?? 0)] as const)
        .filter(([, n]) => n > 0)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 15) : []
      const events60s = Object.entries(this.last).filter(([, at]) => now - at < minute).map(([kind]) => kind)
      return fields + ' heap-spike ' + JSON.stringify({ deltaBytes: delta, deltaMiB: +(delta / MiB).toFixed(2),
        typesSinceMs: base ? Math.round(now - base.at) : null, top, events60s, laneSpawns60s: this.spawns.length })
    } catch { return ' heapStats=unavailable' } // Diagnostics must never take down the heartbeat.
  }
}
