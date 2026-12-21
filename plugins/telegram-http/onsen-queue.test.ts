import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startBotApiMock } from './test-fixtures/tg-bot-api-mock.ts'
import { tgDaemonFixture, until } from './test-fixtures/tg-daemon.ts'
import { DeliveryFacts } from './onsen-status.ts'
import { queueOrigin, queueRank } from './onsen-queue.ts'
import { ObservationAccepts } from './onsen-accepts.ts'
import { Watch } from './watch-tool.ts'
import { programRecord } from './screen-status.ts'
import { checkObservation } from './test-fixtures/status-v1-check.ts'

const startTgDaemon = tgDaemonFixture(afterEach)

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
  facts.delivered('chat', 3, at(0), { kind: 'peer_call', from: 'chief', text: '請看' })
  expect(facts.counts(true, { supervisor: 'chief', withPriorityCounts: true })).toEqual({
    ...unknown, pending: 2, from_owner: 0, from_supervisor: 1 })
  facts.seen('chat', 3, 'main')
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

test('the ninth message is Joey’s, the oldest stays first by age within each group, and totals include unseen rows', async () => {
  const names = ['peer', 'chief', 'peer', 'chief', 'peer', 'peer', 'Chief', 'peer', 'joey', 'chief', 'Joey', 'chief']
  const facts = new DeliveryFacts({ agent: 'worker', now: () => start, sink() {} })
  for (let i = names.length - 1; i >= 0; i--) {
    facts.delivered('chat', i, at(i), { kind: 'peer_call', from: names[i]!, text: i === 0 ? 'Joey 和主管' : '訊息 ' + i })
  }
  facts.inSession('chat', 11, 'main')
  const queue = facts.counts(true, { supervisor: 'chief', withPriorityCounts: true })
  expect(queue).toMatchObject({ pending: 11, unread_by_member: 1, oldest_at: at(0), from_owner: 2, from_supervisor: 5 })
  expect(queue.items?.map(q => q.at)).toEqual([8, 10, 1, 3, 6].map(at))
  expect(facts.counts(true).items?.map(q => q.at)).toEqual([8, 10, 0, 1, 2].map(at))
  let reduced = false, accepted = true
  const { from_owner, from_supervisor, ...sample } = queue
  const watch = new Watch({ agent: 'desk', registry: () => ({ worker: { reports_to: 'chief' } }), now: () => start + 728_000,
    children: () => null, localStatus: () => null, transcript: () => null, request: async () => ({ status: 200,
      json: { data: { members: [{ agent: 'worker', reduced, queue: accepted ? queue : sample }] } } }) })
  const detail = () => watch.reply({ who: 'worker', detail: true })
  const full = await detail()
  expect(full.text).toContain('佇列 11　其中 Joey 2／主管 5')
  expect(full.text.split('\n').filter(l => l.startsWith('🔴 排隊'))).toHaveLength(5)
  expect(full.text).toContain('🔴 排隊 12 分　joey　peer_call　訊息 8')
  const items = full.json.members[0]!.queue.items
  expect(items.map(q => q.priority)).toEqual(['owner', 'owner', 'supervisor', 'supervisor', 'supervisor'])
  accepted = false
  expect((await detail()).text).toContain('其中 Joey 2／主管 3（列出的 5 筆）')
  accepted = true; reduced = true
  const peer = await detail()
  expect(peer.text).not.toMatch(/其中 Joey|訊息 8|排隊/)
  expect(peer.json.members[0]!.queue).not.toHaveProperty('from_owner')
})

test('priority totals follow only queue.priority; a revocation restores the 1.59.50 queue bytes', () => {
  const accepts = new ObservationAccepts()
  const facts = new DeliveryFacts({ agent: 'a', sink() {} })
  facts.delivered('c', 1, at(0), { kind: 'joey_form', from: 'account', text: '回覆' })
  const plain = facts.counts(true)
  const full = programRecord({ state: 'idle' }, { queue: facts.counts(true, { supervisor: 'chief', withPriorityCounts: true }) }).observation
  const old = programRecord({ state: 'idle' }, { queue: plain }).observation.queue
  expect(JSON.stringify(accepts.forWire(full).queue)).toBe(JSON.stringify({ pending: 1, unread_by_member: 0 }))
  accepts.replace(['work'])
  expect(JSON.stringify(accepts.forWire(full).queue)).toBe(JSON.stringify(old))
  accepts.replace(['work', 'queue.priority'])
  expect(accepts.forWire(full).queue).toEqual({ ...old, from_owner: 1, from_supervisor: 0 })
  expect(checkObservation(full)).toEqual([])
  accepts.replace(['rows.shell'])
  expect(JSON.stringify(accepts.forWire(full).queue)).toBe(JSON.stringify(old))
})

test('a Telegram or web inbox can carry guest, system and supervisor authors as well as Joey', () => {
  const source = (name: string, kind: string) => queueOrigin('joey_tg', '111', { from: name, from_kind: kind })
  for (const [who, kind] of [['service', 'system'], ['visitor', 'guest'], ['other-person', 'human']]) {
    expect(queueRank(source(who!, kind!), 'chief')).toBe(2)
  }
  expect(source('joey', 'human')).toEqual({ kind: 'joey_tg', from: 'joey' })
  expect(queueRank(source('joey', 'human'), 'chief')).toBe(0)
  expect(queueRank(source('chief', 'agent'), 'chief')).toBe(1)
  expect(queueRank({ kind: 'joey_form', from: 'chief' }, 'chief')).toBe(1)
  expect(queueRank(queueOrigin('joey_form', '111'), 'chief')).toBe(0)
})

test('a real connector counts the authors of web messages sharing a Telegram chat', async () => {
  const root = mkdtempSync(join(tmpdir(), 'queue-authors-')), api = startBotApiMock()
  const identity = join(root, 'identity'), registry = join(root, 'registry.json')
  writeFileSync(identity, 'mesh_' + 'localfixture'.repeat(4))
  writeFileSync(registry, JSON.stringify({ adam: { reports_to: 'chief' } }))
  let queue: any
  const onsen = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    if (req.method === 'PUT' && new URL(req.url).pathname.endsWith('/observation')) queue = (await req.json()).queue
    return Response.json({ data: { name: 'adam' }, accepts: ['queue.priority'], results: [], agents: [] })
  } })
  let daemon: Awaited<ReturnType<typeof startTgDaemon>> | undefined
  try {
    daemon = await startTgDaemon(api, root, 111, { GENESIS_LANES: '0', ONSEN_CREDENTIAL_FILE: identity, AGENT_INBOX_REGISTRY: registry,
      ONSEN_BASE: onsen.url.origin, ONSEN_REGISTRY_CLI: '0', ONSEN_RECORD: '1', ONSEN_OBSERVATION: '*' })
    const headers = { authorization: 'Bearer ' + readFileSync(join(root, 'tok', String(daemon.port)), 'utf8').trim(), 'content-type': 'application/json' }
    const authors = [['service', 'system'], ['visitor', 'guest'], ['chief', 'agent'], ['joey', 'human']]
    for (const [i, [from, from_kind]] of authors.entries()) {
      const id = String(i + 1)
      const item = { seq: i + 1, kind: 'person_message', sender: from, payload: { from, from_kind, via: 'web', message_id: id,
        conversation_id: '123', kind: 'text', text: '測試 ' + id, client: { name: 'telegram', chat: '111', msg_id: id, user_id: '111' } } }
      const res = await fetch('http://127.0.0.1:' + daemon.port + '/onsen/person', { method: 'POST', headers, body: JSON.stringify(item) })
      expect(await res.json()).toMatchObject({ delivered: true })
    }
    expect(await until(() => queue?.pending === 4 && queue.from_supervisor === 1, 18_000)).toBe(true)
    expect(queue.from_owner).toBe(1)
    expect(queue.items.map((item: any) => item.from)).toEqual(['joey', 'chief', 'service', 'visitor'])
  } finally { await daemon?.stop(); api.stop(); onsen.stop(true); rmSync(root, { recursive: true, force: true }) }
}, 30_000)
