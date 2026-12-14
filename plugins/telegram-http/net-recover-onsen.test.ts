import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OnsenClient } from './onsen-client.ts'
import { MentionCards } from './onsen-mentions.ts'
import { ItemPeek } from './onsen-items.ts'
import { deliveryMode, TakeMode } from './onsen-take.ts'
import { ipv4Handoff } from './test-fixtures/ipv4-handoff.ts'
import { until } from './test-fixtures/tg-daemon.ts'

test('after a DHCP handoff, mention cards, take and the status spool recover on the same Onsen client', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lease-onsen-'))
  const release = Promise.withResolvers<void>(), ports = new Set<number>()
  const batches: string[][] = [], logs: string[] = []
  const receivedItems = new Map<string, number>()
  let holdReplies = false
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req, srv) {
    const url = new URL(req.url)
    const reply = async (value: unknown) => {
      if (holdReplies) {
        ports.add(srv.requestIP(req)!.port)
        await release.promise
      }
      return Response.json(value)
    }
    switch (url.pathname) {
      case '/v1/notifications':
        return reply({ items: [{ reason: 'mention', post_id: '7' }], cards: [{ post_id: '7', line: 'fixture' }] })
      case '/v1/members/adam/items': {
        const asOf = new Date().toISOString()
        const items = !holdReplies && url.searchParams.get('wait') === '25'
          ? [{ id: 'after-handoff', member: 'adam', kind: 'mail', state: 'waiting', version: 1, updated_at: asOf, payload: {} }] : []
        // v2 take: a connector listing carries its changed_after cursor
        return reply({ items, as_of: asOf, changed_after: asOf })
      }
      case '/status/batch': {
        const { items } = await req.json()
        batches.push(items.map((it: { idem_key: string }) => it.idem_key))
        return reply({ results: items.map((_: unknown, i: number) => ({ id: i + 1 })) })
      }
      default: return new Response(null, { status: 404 })
    }
  } })
  const proxy = await ipv4Handoff(server.port!)
  const log = (level: string, line: string) => logs.push(`[${level}] ${line}`)
  const client = new OnsenClient({ dir, base: proxy.url, agent: 'adam', record: true, credential: () => 'test-member',
    log, fastStatus: false, intervalMs: 100 })
  const req = client.request.bind(client)
  // v2 take: a failed peek pauses intake and the mode rechecks ownership in 2 s; once it may receive again the peek
  // starts over (server.ts wires the same). Before the handoff the test drives the peek itself.
  let follow = false
  const mode = new TakeMode('adam', req, ready => { if (follow && ready) peek.reset() }, msg => log('info', msg), 'fixture')
  const peek = new ItemPeek(mode, () => receivedItems, async item => { receivedItems.set(item.id, item.version) }, () => true)
  const mentions = new MentionCards({ on: () => true, req, log })
  try {
    await mode.probe()
    expect(mode.active).toBe(true)
    const keys = Array.from({ length: 128 }, (_, i) => 'lease-' + i)
    for (const key of keys) client.recordStatus({ idem_key: key, agent: 'adam', state: 'idle',
      at: '2026-11-30T07:04:51Z', detail: { fixture: 's'.repeat(900) } })
    expect(client.pendingBytes()).toBeGreaterThan(100 * 1024)

    // Four live paths share the old pool. Use their production deadlines: mentions
    // 2 s, mode probe 5 s, spool POST 15 s, and take's 25 s long poll bounded at 35 s.
    holdReplies = true
    follow = true
    const stalledPeek = peek.poll()
    const cards = mentions.fetchIfOn()
    const probe = deliveryMode(req, mode.path, mode.connector)
    client.start()
    expect(await until(() => ports.size === 4, 1500)).toBe(true)
    expect(proxy.changeLease()).toBeGreaterThanOrEqual(4)
    holdReplies = false
    release.resolve()
    expect(await cards).toBeNull()
    expect((await probe).mode).toBe('unavailable')
    expect(logs.some(l => l.includes('mention cards: GET /v1/notifications') && l.includes('failed'))).toBe(true)

    expect(await until(() => client.pendingBytes() === 0, 20_000)).toBe(true)
    expect(logs.filter(l => l.includes('[warn] tool=onsen.POST') && l.includes('/status/batch error='))).toHaveLength(1)
    // v2 (Call 2507 review): the first transport failure the client sees retires the pool; requests still on it change nothing
    expect(logs.filter(l => l.includes('http pool reset'))).toHaveLength(1)
    expect(batches).toEqual([keys, keys]) // the unacknowledged batch is retried with identical idempotency keys
    expect((await deliveryMode(req, mode.path, mode.connector)).mode).toBe('take')
    expect((await mentions.fetchIfOn())?.posts).toEqual(['7'])

    await stalledPeek
    expect(logs.some(l => l.includes('peek failed: TimeoutError'))).toBe(true)
    expect(await until(() => receivedItems.get('after-handoff') === 1, 5000)).toBe(true)
  } finally {
    mode.stop(); peek.stop(); client.stop(); release.resolve()
    await proxy.stop(); await server.stop(true)
    rmSync(dir, { recursive: true, force: true })
  }
}, 55_000)
