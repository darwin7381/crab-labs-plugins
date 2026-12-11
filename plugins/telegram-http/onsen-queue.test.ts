import { expect, test } from 'bun:test'
import { DeliveryFacts } from './onsen-status.ts'
import { programRecord } from './screen-status.ts'
import { checkObservation } from './test-fixtures/status-v1-check.ts'

const start = Date.parse('2026-12-11T14:50:00Z')
const at = (i: number) => new Date(start + i * 1000).toISOString()

for (const count of [0, 3, 9]) {
  test(`the delivery queue reports the oldest five of ${count} pending and unread messages`, () => {
    const facts = new DeliveryFacts({ agent: 'local', now: () => start, sink() {} })
    const message = (i: number) => i === 0 ? '  please\n  check token=abcdefghijk  at 50%  ' : i === 1 ? '🌿'.repeat(81) : 'item ' + i
    for (let i = count - 1; i >= 0; i--) facts.delivered('chat', i, at(i), { kind: 'joey_tg', from: 'joey', text: message(i) })
    if (count) facts.inSession('chat', 0, 'main')
    const queue = facts.counts(true)
    expect(queue).toEqual({ pending: count ? count - 1 : 0, unread_by_member: count ? 1 : 0, oldest_at: count ? at(0) : null,
      items: Array.from({ length: Math.min(count, 5) }, (_, i) => ({ kind: 'joey_tg', from: 'joey', at: at(i),
        preview: i === 0 ? 'please check token=(hidden) at 50%' : i === 1 ? '🌿'.repeat(80) : message(i) })) })
    const observation = programRecord({ state: 'idle' }, { queue }).observation
    expect(checkObservation(observation)).toEqual([])
    expect(checkObservation({ ...observation, queue: facts.counts() })).toEqual([])
    if (count) {
      facts.seen('chat', 0, 'main')
      expect(facts.counts(true).oldest_at).toBe(at(1))
    }
  })
}

test('an item of unknown origin or arrival keeps the counts and reports unknown details', () => {
  const facts = new DeliveryFacts({ agent: 'local', now: () => start, sink() {} })
  facts.delivered('chat', 1)
  const unknown = { pending: 1, unread_by_member: 0, oldest_at: null, items: null }
  expect(facts.counts(true)).toEqual(unknown)
  facts.seen('chat', 1, 'main')
  facts.delivered('chat', 2, 'yesterday', { kind: 'joey_tg', from: 'joey', text: 'hi' })
  expect(facts.counts(true)).toEqual(unknown)
  const ob = programRecord({ state: 'idle' }, {}).observation
  expect(ob.queue).toEqual({ ...unknown, pending: null, unread_by_member: null })
  const item = { kind: 'peer_call', from: 'example', at: at(0), preview: 'hello' }
  for (const items of [[{ ...item, extra: 1 }], [{ ...item, at: null }], [{ ...item, preview: 'x'.repeat(81) }], Array(6).fill(item)]) {
    expect(checkObservation({ ...ob, queue: { ...unknown, items } }).length).toBeGreaterThan(0)
  }
})
