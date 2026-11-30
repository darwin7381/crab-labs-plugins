import { expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OnsenClient } from './onsen-client.ts'
import { OnsenSender } from './onsen-inbox.ts'
import { ItemPeek } from './onsen-items.ts'
import { MentionCards } from './onsen-mentions.ts'
import { TakeMode } from './onsen-take.ts'

function client(port: number) {
  return new OnsenClient({ base: 'http://127.0.0.1:' + port, dir: mkdtempSync(join(tmpdir(), 'onsen-reconnect-')),
    agent: 'fixture', record: false, credential: () => 'test-member', log: () => {} })
}

// A Wi-Fi interruption can leave an established socket silent while new connections work.
// Give Bun several distinct keep-alive sockets so losing the first does not empty the pool.
test.each(['headers', 'body'])('mention and send use live sockets after a write times out waiting for %s', async phase => {
  const oldPorts = new Set<number>(), writes: number[] = [], restored: number[] = []
  const warm = Promise.withResolvers<void>()
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req, s) {
    const port = s.requestIP(req)!.port, path = new URL(req.url).pathname
    if (path === '/warm') {
      oldPorts.add(port)
      if (oldPorts.size === 4) warm.resolve()
      await warm.promise
      return Response.json({})
    }
    if (path === '/v1/messages') writes.push(port)
    else restored.push(port)
    if (oldPorts.has(port)) {
      if (phase === 'headers') {
        await new Promise<void>(resolve => req.signal.addEventListener('abort', () => resolve(), { once: true }))
        return new Response(null)
      }
      return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{')) } }))
    }
    if (path === '/v1/notifications') return Response.json({ items: [{ reason: 'mention', post_id: '7' }], cards: [{ post_id: '7', line: 'test mention' }] })
    if (path === '/send') return Response.json({ results: [{ to: 'fixture', seq: 1 }] })
    return new Response(null, { status: 404 })
  } })
  const c = client(server.port!), req = c.request.bind(c)
  try {
    await Promise.all(Array.from({ length: 4 }, () => req('GET', '/warm', undefined, 2000)))
    // The server saw this write and may have committed it. Losing the response must not replay it.
    await expect(req('POST', '/v1/messages', { text: 'test' }, 250)).rejects.toMatchObject({ name: 'TimeoutError' })
    const mentions = new MentionCards({ req, log: () => {}, on: () => true, timeoutMs: () => 500 })
    const sender = new OnsenSender({ req, log: () => {} })
    expect((await mentions.fetch())?.posts).toEqual(['7'])
    expect((await sender.send('fixture', 'peer_call', { text: 'test' }, 'local-send')).stored).toBe(true)
    expect(writes).toHaveLength(1)
    expect(restored).toHaveLength(2)
    expect(restored.every(port => !oldPorts.has(port))).toBe(true)
  } finally {
    warm.resolve()
    c.stop()
    await server.stop(true)
    rmSync(c.cfg.dir, { recursive: true, force: true })
  }
})

test('pooling survives a cancelled peek and HTTP refusals and resumes after network recovery', async () => {
  const c = client(1), reuse: Array<boolean | undefined> = []
  let now = 1000
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  c.cfg.fetch = (async (url, init) => {
    reuse.push(init?.keepalive)
    init?.signal?.throwIfAborted()
    if (String(url).endsWith('/offline')) throw new TypeError('connection refused')
    return new Response(null, { status: 403 })
  }) as typeof fetch
  try {
    const cancel = AbortSignal.abort(new Error('cursor reset'))
    await expect(c.request('GET', '/peek', undefined, 500, undefined, cancel)).rejects.toThrow('cursor reset')
    expect((await c.request('GET', '/refusal'))?.status).toBe(403)
    await expect(c.request('GET', '/offline')).rejects.toThrow('connection refused')
    await c.request('GET', '/first')
    now += 59_999
    await c.request('GET', '/second')
    now += 1
    await c.request('GET', '/healthy')
    expect(reuse).toEqual([undefined, undefined, undefined, false, false, undefined])
  } finally {
    clock.mockRestore()
    c.stop()
    rmSync(c.cfg.dir, { recursive: true, force: true })
  }
})

test('a silent take long-poll expires and the same receiver picks up the waiting Item', async () => {
  let polls = 0, probes = 0, aborted = false
  const received = Promise.withResolvers<string>()
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 60, fetch(req) {
    const query = new URL(req.url).searchParams
    if (query.has('wait') && ++polls === 1) {
      req.signal.addEventListener('abort', () => { aborted = true }, { once: true })
      return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"items":')) } }))
    }
    if (!query.has('wait')) probes++
    return Response.json({ items: query.has('wait') ? [{ id: 'waiting', version: 1 }] : [], changed_after: new Date().toISOString() })
  } })
  const c = client(server.port!)
  const mode = new TakeMode('fixture', c.request.bind(c), ready => { if (ready) peek.reset(); else peek.stop() }, () => {}, 'local')
  const peek = new ItemPeek(mode, () => new Map(), async row => received.resolve(row.id), () => true)
  let deadline: ReturnType<typeof setTimeout> | undefined
  try {
    await mode.probe()
    expect(await Promise.race([received.promise, new Promise<null>(r => { deadline = setTimeout(() => r(null), 8500) })])).toBe('waiting')
    expect(aborted).toBe(true)
    expect(probes).toBe(2)
    expect(mode.canReceive).toBe(true)
  } finally {
    clearTimeout(deadline)
    mode.stop()
    c.stop()
    await server.stop(true)
    rmSync(c.cfg.dir, { recursive: true, force: true })
  }
}, 10_000)
