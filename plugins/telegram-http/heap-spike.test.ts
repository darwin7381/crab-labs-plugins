import { expect, test } from 'bun:test'
import { HeapSpikes } from './heap-spike.ts'

const MiB = 1024 ** 2
function fixture(setting = '') {
  let now = 0, bytes = 0, calls = 0
  const counts: Record<string, number> = { Object: 50, String: 100 }
  const monitor = new HeapSpikes(setting, () => bytes, () => {
    calls++
    return { heapSize: bytes, extraMemorySize: 123, objectCount: 456, objectTypeCounts: { ...counts } }
  }, () => now)
  return { monitor, counts, calls: () => calls, at: (ms: number) => { now = ms },
    beat: (mb: number) => { bytes = mb * MiB; return monitor.heartbeat(123) } }
}
function spike(line: string) {
  expect(line.split(' heap-spike ')).toHaveLength(2)
  expect(line).not.toContain('\n')
  return JSON.parse(line.split(' heap-spike ')[1]!)
}

test('strictly over 150 MiB since the previous beat, one type walk and line per rise', () => {
  const f = fixture()
  expect(f.beat(200)).toContain('objectCount=456')
  expect(f.beat(350)).not.toContain('heap-spike')
  expect(f.beat(490)).toContain('extraMemorySize=123')
  expect(f.calls()).toBe(1)
  expect(spike(f.beat(641))).toMatchObject({ deltaBytes: 151 * MiB, deltaMiB: 151 })
  expect(f.beat(900)).not.toContain('heap-spike')
  expect(f.beat(1111)).not.toContain('heap-spike')
  expect(f.calls()).toBe(2)
  f.beat(950)
  expect(spike(f.beat(1110)).deltaMiB).toBe(160)
  expect(f.calls()).toBe(3)
})

test('positive deltas only, sorted, 15 types, explicit baseline age and fresh baseline after each spike', () => {
  const f = fixture('0.5')
  f.beat(10)
  f.at(30_000)
  f.beat(10.5)
  f.counts.Object = 210
  f.counts.String = 2
  for (let i = 1; i <= 25; i++) f.counts['t' + i] = i
  f.at(60_000)
  const line = f.beat(11.25)
  expect(line).toContain('heapSize=11796480 extraMemorySize=123 objectCount=456')
  const s = spike(line)
  expect(s.typesSinceMs).toBe(60_000)
  expect(s.top).toEqual([['Object', 160], ...Array.from({ length: 14 }, (_, i) => ['t' + (25 - i), 25 - i])])
  f.beat(10)
  f.counts.String = 3
  expect(spike(f.beat(12)).top).toEqual([['String', 1]])
})

test('a rolling minute keeps event kinds and counts only recent spawns', () => {
  const { monitor, at, beat } = fixture()
  beat(0)
  monitor.spawn()
  monitor.event('wallEnter')
  at(1)
  monitor.event('wallClear')
  monitor.spawn()
  at(30_000)
  beat(0)
  monitor.spawn()
  monitor.event('compact')
  monitor.event('onsenRetry')
  monitor.event('onsenRetry')
  at(60_000)
  expect(spike(beat(200))).toMatchObject({ events60s: ['wallClear', 'compact', 'onsenRetry'], laneSpawns60s: 2 })
  at(90_000)
  beat(200)
  at(120_000)
  monitor.event('wallEnter')
  expect(spike(beat(400))).toMatchObject({ events60s: ['wallEnter'], laneSpawns60s: 0 })
})

test('invalid overrides fall back to 150 MiB and a sampling failure leaves the heartbeat alive', () => {
  for (const v of ['-1', '0', 'NaN', 'Infinity', 'oops']) {
    const f = fixture(v)
    f.beat(0)
    expect(f.beat(149)).not.toContain('heap-spike')
    expect(spike(f.beat(300)).deltaMiB).toBe(151)
  }
  expect(new HeapSpikes('', () => { throw Error('sample') }).heartbeat(0)).toContain('unavailable')
  expect(new HeapSpikes().heartbeat(0)).toMatch(/heapSize=\d+ extraMemorySize=\d+ objectCount=\d+/)
})
