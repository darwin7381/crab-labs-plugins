import { expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OnsenClient } from './onsen-client.ts'
import { OnsenSender } from './onsen-inbox.ts'
import { ItemPeek } from './onsen-items.ts'
import { MentionCards } from './onsen-mentions.ts'
import { TakeMode } from './onsen-take.ts'
import type { HttpFetch } from './service-http.ts'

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
    // The pool may open a fifth connection for the write instead of reusing a warm one (undici, 1.59.32):
    // the write's own socket goes silent too, so the write always loses its response.
    if (path === '/v1/messages') oldPorts.add(port)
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

test('only transport failures retire the pool, once for a failure on the current pool (Call 2507 review)', async () => {
  const c = client(1), retired: string[] = []
  const send: HttpFetch = async (url, init) => {
    init?.signal?.throwIfAborted()
    const path = new URL(String(url)).pathname
    if (path === '/offline') throw new TypeError('connection refused')
    if (path === '/old') return new Promise<Response>((_, reject) => setTimeout(() => reject(new TypeError('socket closed')), 50))
    return new Response(null, { status: 403 })
  }
  c.cfg.fetch = Object.assign(send, { retire: (url: string | URL, why: string) => { retired.push(new URL(String(url)).origin + ' ' + why) } })
  try {
    const cancel = AbortSignal.abort(new Error('cursor reset'))
    await expect(c.request('GET', '/peek', undefined, 500, undefined, cancel)).rejects.toThrow('cursor reset')
    expect((await c.request('GET', '/refusal'))?.status).toBe(403)
    expect(retired).toEqual([])
    const old = c.request('GET', '/old')
    await expect(c.request('GET', '/offline')).rejects.toThrow('connection refused')
    expect(retired).toEqual(['http://127.0.0.1:1 TypeError'])
    // It began on the retired pool: its failure retires nothing more.
    await expect(old).rejects.toThrow('socket closed')
    expect(retired).toHaveLength(1)
    expect((await c.request('GET', '/after'))?.status).toBe(403)
    await expect(c.request('GET', '/offline')).rejects.toThrow('connection refused')
    expect(retired).toHaveLength(2)
  } finally {
    c.stop()
    rmSync(c.cfg.dir, { recursive: true, force: true })
  }
})

// Call 2507 review (Sonn): f557b1c opened a new TCP connection for every request after one failure, for good
// (idle 60 s: about 20 connections instead of 1). After a failure the next request takes a fresh connection,
// and the requests after it reuse the new pool's connections.
test('after a transport failure the next request opens a fresh connection and later requests reuse the new pool', async () => {
  const ports: number[] = [], logs: string[] = []
  const held = Promise.withResolvers<void>()
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 60, async fetch(req, s) {
    ports.push(s.requestIP(req)!.port)
    if (new URL(req.url).pathname === '/hang') { await held.promise; return new Response(null) }
    return Response.json({ ok: true })
  } })
  const c = new OnsenClient({ base: 'http://127.0.0.1:' + server.port, dir: mkdtempSync(join(tmpdir(), 'onsen-reconnect-')),
    agent: 'fixture', record: false, credential: () => 'test-member', log: (level, line) => logs.push(`[${level}] ${line}`) })
  try {
    expect((await c.request('GET', '/before'))?.status).toBe(200)
    await expect(c.request('GET', '/hang', undefined, 200)).rejects.toMatchObject({ name: 'TimeoutError' })
    const after: number[] = []
    for (let i = 0; i < 6; i++) {
      expect((await c.request('GET', '/after-' + i))?.status).toBe(200)
      after.push(ports.at(-1)!)
    }
    // The pool's own keep-alive sockets (undici may alternate two), none of the retired ones: f557b1c used six.
    const stale = ports.slice(0, 2)
    expect(new Set(after).size).toBeLessThanOrEqual(2)
    expect(after.some(port => stale.includes(port))).toBe(false)
    expect(logs.filter(l => l.includes('http pool reset'))).toHaveLength(1)
  } finally {
    held.resolve()
    c.stop()
    await server.stop(true)
    rmSync(c.cfg.dir, { recursive: true, force: true })
  }
})

test.each(['closed port', 'silent body'])('the same take receiver picks up a waiting Item after a %s', async fault => {
  let polls = 0, aborted = false, ready = false
  const firstPoll = Promise.withResolvers<void>()
  const closed = Promise.withResolvers<void>()
  const received = Promise.withResolvers<string>()
  const listen = (port: number) => Bun.serve({ hostname: '127.0.0.1', port, idleTimeout: 60, fetch(req) {
    const query = new URL(req.url).searchParams
    if (query.has('wait') && ++polls === 1) {
      firstPoll.resolve()
      if (fault === 'closed port') return closed.promise.then(() => new Response(null))
      req.signal.addEventListener('abort', () => { aborted = true }, { once: true })
      return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"items":')) } }))
    }
    const asOf = new Date().toISOString()
    return Response.json({ items: query.has('wait') ? [{ id: 'waiting', version: 1, updated_at: asOf }] : [], changed_after: asOf, as_of: asOf })
  } })
  let server = listen(0)
  const port = server.port!, c = client(port)
  const mode = new TakeMode('fixture', c.request.bind(c), active => {
    ready = active
    if (active) peek.reset()
    else peek.stop()
  }, () => {}, 'local')
  const peek = new ItemPeek(mode, () => new Map(), async row => received.resolve(row.id), () => true)
  let deadline: ReturnType<typeof setTimeout> | undefined
  try {
    await mode.probe()
    await firstPoll.promise
    if (fault === 'closed port') {
      await server.stop(true)
      closed.resolve()
      await expect(c.request('GET', mode.path, undefined, 1000)).rejects.toThrow()
      server = listen(port)
    }
    // A silent body ends at the long poll's own 35 s bound; the take mode then rechecks ownership in 2 s.
    const limit = fault === 'closed port' ? 5000 : 45_000
    const timeout = new Promise<null>(r => { deadline = setTimeout(() => r(null), limit) })
    expect(await Promise.race([received.promise, timeout])).toBe('waiting')
    if (fault === 'silent body') expect(aborted).toBe(true)
    expect(ready).toBe(true)
  } finally {
    clearTimeout(deadline)
    closed.resolve()
    mode.stop()
    c.stop()
    await server.stop(true)
    rmSync(c.cfg.dir, { recursive: true, force: true })
  }
}, 50_000)
