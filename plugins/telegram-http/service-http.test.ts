import { expect, test } from 'bun:test'
import { serviceFetch } from './service-http.ts'
import { ipv4Handoff } from './test-fixtures/ipv4-handoff.ts'

test('three consecutive transport failures retire only that origin; an accepted write finishes once', async () => {
  const resets: string[] = []
  const send = serviceFetch((_level, line) => resets.push(line))
  let accepted = 0, oldPort = 0, newPort = 0
  const held = Promise.withResolvers<void>(), finish = Promise.withResolvers<Response>()
  const drain = Promise.withResolvers<void>()
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req, srv) {
    switch (new URL(req.url).pathname) {
      case '/hold':
        accepted++
        oldPort = srv.requestIP(req)!.port
        held.resolve()
        return finish.promise
      case '/stall': return drain.promise.then(() => new Response(null))
      case '/limited': return new Response(null, { status: 429 })
      default: newPort = srv.requestIP(req)!.port; return new Response('back')
    }
  } })
  const other = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('other') })
  const url = 'http://127.0.0.1:' + server.port
  const stall = () => send(url + '/stall', { method: 'POST', signal: AbortSignal.timeout(50) })
  try {
    const pending = send(url + '/hold', { method: 'POST', body: 'one' }).then(r => r.text())
    await held.promise
    for (let i = 0; i < 2; i++) await expect(stall()).rejects.toThrow()
    expect((await send(url + '/limited')).status).toBe(429)
    for (let i = 0; i < 2; i++) await expect(stall()).rejects.toThrow()
    const ac = new AbortController()
    const cancelled = send(url + '/stall', { signal: ac.signal })
    setTimeout(() => ac.abort(), 10)
    await expect(cancelled).rejects.toThrow()
    expect(resets).toEqual([])
    expect(await (await send('http://127.0.0.1:' + other.port)).text()).toBe('other')
    await expect(stall()).rejects.toThrow()
    expect(resets).toHaveLength(1)
    expect(resets[0]).toContain('failures=3 error=TimeoutError')

    for (let i = 0; i < 2; i++) await expect(stall()).rejects.toThrow()
    finish.resolve(new Response('accepted'))
    expect(await pending).toBe('accepted')
    expect(accepted).toBe(1)
    await expect(stall()).rejects.toThrow() // the old response cannot clear this pool's count
    expect(resets).toHaveLength(2)
    expect(await (await send(url)).text()).toBe('back')
    expect(newPort).not.toBe(oldPort)
  } finally {
    drain.resolve()
    finish.resolve(new Response('closing'))
    await Promise.all([server.stop(true), other.stop(true)])
  }
})

test('reads large plain and compressed replies and streams a multipart upload', async () => {
  const payload = 'chunk'.repeat(64 * 1024), send = serviceFetch()
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    if (req.method === 'POST') {
      const file = (await req.formData()).get('document') as File
      return Response.json({ name: file.name, length: file.size })
    }
    if (new URL(req.url).pathname === '/gzip') return new Response(Bun.gzipSync(payload), { headers: { 'content-encoding': 'gzip' } })
    return new Response(payload)
  } })
  try {
    const base = 'http://127.0.0.1:' + server.port
    for (const path of ['/', '/gzip']) expect(await (await send(base + path)).text()).toBe(payload)
    const data = new FormData()
    data.set('document', new Blob([payload]), 'test.txt')
    expect(await (await send(base, { method: 'POST', body: data })).json()).toEqual({ name: 'test.txt', length: payload.length })
  } finally { await server.stop(true) }
})

test('a redirected POST follows fetch semantics without forwarding origin credentials', async () => {
  const send = serviceFetch(), reached: unknown[] = []
  const dest = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    reached.push([req.method, await req.text(), req.headers.get('authorization')])
    return new Response('ok')
  } })
  const source = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: req =>
    Response.redirect('http://127.0.0.1:' + dest.port, Number(new URL(req.url).pathname.slice(1))) })
  try {
    const base = 'http://127.0.0.1:' + source.port
    const init = { method: 'POST', body: 'message', headers: { authorization: 'test-only' } }
    for (const status of [301, 302, 307]) expect(await (await send(base + '/' + status, init)).text()).toBe('ok')
    expect((await send(base + '/302', { ...init, redirect: 'manual' })).status).toBe(302)
    await expect(send(base + '/302', { ...init, redirect: 'error' })).rejects.toThrow()
    expect(reached).toEqual([['GET', '', null], ['GET', '', null], ['POST', 'message', null]])
  } finally { await Promise.all([source.stop(true), dest.stop(true)]) }
})

test('an IPv4 lease change blackholes established sockets while new dials to the same listener work', async () => {
  const logs: string[] = [], writes: string[] = []
  const send = serviceFetch((_, line) => logs.push(line))
  const warm = Promise.withResolvers<void>()
  const ports = new Set<number>()
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req, srv) {
    if (new URL(req.url).pathname === '/warm') {
      ports.add(srv.requestIP(req)!.port)
      if (ports.size === 5) warm.resolve()
      await warm.promise
    } else if (req.method === 'POST') writes.push(await req.text())
    return new Response('ok')
  } })
  const proxy = await ipv4Handoff(server.port!)
  try {
    await Promise.all(Array.from({ length: 5 }, () =>
      send(proxy.url + '/warm', { signal: AbortSignal.timeout(3000) }).then(r => r.text())))
    expect(proxy.changeLease()).toBe(5)
    // A fresh client can already reach the same origin. Leave two idle old sockets
    // unexercised: replacing just the three individually timed-out sockets is insufficient.
    expect(await (await serviceFetch()(proxy.url, { signal: AbortSignal.timeout(2000) })).text()).toBe('ok')
    const failures = await Promise.allSettled(Array.from({ length: 3 }, () =>
      send(proxy.url, { method: 'POST', body: 'old', signal: AbortSignal.timeout(250) })))
    expect(failures.map(r => r.status === 'rejected' && r.reason.name)).toEqual(Array(3).fill('TimeoutError'))
    expect(proxy.silentPorts.size).toBe(3)
    expect(logs).toEqual([expect.stringContaining('failures=3 error=TimeoutError')])
    expect(await (await send(proxy.url, { method: 'POST', body: 'first after reset', signal: AbortSignal.timeout(2000) })).text()).toBe('ok')
    expect(writes).toEqual(['first after reset'])
    const end = performance.now() + 2000
    while (proxy.oldOpen() && performance.now() < end) await Bun.sleep(10)
    expect(proxy.oldOpen()).toBe(0)
  } finally { warm.resolve(); await proxy.stop(); await server.stop(true) }
})
