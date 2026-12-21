import { expect, test } from 'bun:test'
import { createServer, type AddressInfo, type Socket } from 'node:net'
import { KEEP_ALIVE, serviceFetch } from './service-http.ts'

test('direct and proxy clients keep idle connections for 60 seconds', () => {
  expect(KEEP_ALIVE).toEqual({ keepAliveTimeout: 60_000, keepAliveMaxTimeout: 60_000 })
})

test('a server with no Keep-Alive hint receives the next request on the same socket after six idle seconds', async () => {
  const sockets = new Set<Socket>()
  const arrivals: Socket[] = []
  const server = createServer(socket => {
    sockets.add(socket)
    let headers = ''
    socket.on('data', chunk => {
      headers += chunk.toString()
      if (!headers.endsWith('\r\n\r\n')) return
      headers = ''
      arrivals.push(socket)
      socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok')
    })
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  try {
    const send = serviceFetch(), url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
    const get = async () => (await send(url, { signal: AbortSignal.timeout(2000) })).text()
    expect(await get()).toBe('ok')
    await Bun.sleep(6000)
    expect(await get()).toBe('ok')
    expect(arrivals[1]).toBe(arrivals[0])
  } finally {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}, 15_000)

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

test('opted-in redirects follow fetch semantics without forwarding origin credentials', async () => {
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
    for (const status of [301, 302, 307]) expect(await (await send(base + '/' + status, { ...init, redirect: 'follow' })).text()).toBe('ok')
    expect((await send(base + '/302', { ...init, redirect: 'manual' })).status).toBe(302)
    await expect(send(base + '/302', { ...init, redirect: 'error' })).rejects.toThrow()
    expect(reached).toEqual([['GET', '', null], ['GET', '', null], ['POST', 'message', null]])
  } finally { await Promise.all([source.stop(true), dest.stop(true)]) }
})

test('POST and PATCH never follow a redirect by default, including 307 and 308', async () => {
  const bodies: string[] = []
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    bodies.push(await req.text())
    const path = new URL(req.url).pathname
    return path === '/again' ? new Response('ok') : new Response(null, { status: Number(path.slice(1)), headers: { location: '/again' } })
  } })
  try {
    const base = 'http://127.0.0.1:' + server.port, send = serviceFetch()
    for (const method of ['POST', 'PATCH']) for (const status of [301, 302, 303, 307, 308]) {
      bodies.length = 0
      const res = await send(base + '/' + status, { method, body: 'once' })
      await res.text()
      expect(bodies).toEqual(['once'])
      expect(res.status).toBe(status)
    }
    expect(await (await send(base + '/308')).text()).toBe('ok')
    bodies.length = 0
    expect(await (await send(base + '/308', { method: 'POST', body: 'twice', redirect: 'follow' })).text()).toBe('ok')
    expect(bodies).toEqual(['twice', 'twice'])
  } finally { await server.stop(true) }
})

test('ETIMEOUT from the DNS resolver counts toward the three-error pool reset', async () => {
  const resets: string[] = []
  const send = serviceFetch((_, line) => resets.push(line), { resolve: async () => {
    throw Object.assign(Error('DNS timeout'), { code: 'ETIMEOUT' })
  } })
  for (let i = 0; i < 3; i++) await expect(send('https://missing.test/')).rejects.toMatchObject({ code: 'ETIMEOUT' })
  expect(resets).toHaveLength(1)
  expect(resets[0]).toContain('failures=3 error=ETIMEOUT')
})

test('HTTP uses absolute-form through a forward proxy, including Host, query and NO_PROXY bypass', async () => {
  const before = { http_proxy: process.env.http_proxy, no_proxy: process.env.no_proxy }
  const requests: string[] = []
  const proxy = createServer(socket => {
    socket.on('error', () => {}).once('data', data => {
      const headers = data.toString().split('\r\n')
      requests.push(headers[0]!, headers.find(h => /^host:/i.test(h))?.toLowerCase() ?? '')
      socket.end('HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\nok')
    })
  })
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve))
  const direct = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('direct') })
  try {
    process.env.http_proxy = 'http://127.0.0.1:' + (proxy.address() as AddressInfo).port
    process.env.no_proxy = '127.0.0.1'
    const send = serviceFetch()
    const url = 'http://mock.test:8080/v1/systemone?q=1'
    expect(await (await send(url, { method: 'POST', body: 'once', signal: AbortSignal.timeout(1500) })).text()).toBe('ok')
    expect(await (await send('http://127.0.0.1:' + direct.port)).text()).toBe('direct')
    expect(requests).toEqual(['POST ' + url + ' HTTP/1.1', 'host: mock.test:8080'])
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v == null) delete process.env[k]
      else process.env[k] = v
    }
    proxy.close()
    await direct.stop(true)
  }
})

for (const warm of [false, true]) test(`falsy abort reasons stop a ${warm ? 'warm' : 'cold'} POST before dispatch`, async () => {
  let posts = 0
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req) {
    if (req.method === 'POST') posts++
    return new Response('ok')
  } })
  const url = 'http://127.0.0.1:' + server.port
  try {
    const send = serviceFetch()
    if (warm) { await (await send(url)).text(); await Bun.sleep(25) }
    for (const reason of [false, 0, '']) {
      const ac = new AbortController()
      ac.abort(reason)
      await expect(send(url, { method: 'POST', body: 'once', signal: ac.signal })).rejects.toMatchObject({ name: 'AbortError' })
    }
    expect(posts).toBe(0)
  } finally { await server.stop(true) }
})

test('idle clients release caller signals across origins before pool retirement', async () => {
  const send = serviceFetch(() => {})
  const refs: WeakRef<AbortSignal>[] = []
  const urls = new Set<string>()
  async function visit() {
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('ok', { headers: { connection: 'close' } }) })
    const url = 'http://127.0.0.1:' + server.port
    const signal = new AbortController().signal
    refs.push(new WeakRef(signal))
    urls.add(url)
    try { await (await send(url, { signal })).text() } finally { await server.stop(true) }
  }
  try {
    for (let i = 0; i < 24; i++) await visit()
    for (let i = 0; i < 5; i++) { await Bun.sleep(25); Bun.gc(true) }
    expect(refs.filter(ref => ref.deref()).length).toBeLessThan(4)
  } finally { for (const url of urls) send.retire(url, 'done') }
})

test('an idle origin expires without interrupting an active request on the same pool', async () => {
  let resolutions = 0
  const send = serviceFetch(() => {}, { poolIdleMs: 60, resolve: async () => {
    resolutions++
    return [{ address: '127.0.0.1', family: 4 }]
  } })
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    if (new URL(req.url).pathname === '/hold') { started.resolve(); await finish.promise }
    return new Response('ok', { headers: { connection: 'close' } })
  } })
  const url = 'http://idle.test:' + server.port
  const get = async () => (await send(url)).text()
  try {
    const hold = send(url + '/hold').then(r => r.text())
    await started.promise
    expect(await get()).toBe('ok')
    await Bun.sleep(150)
    expect(await get()).toBe('ok')
    expect(resolutions).toBe(1)
    finish.resolve()
    expect(await hold).toBe('ok')
    await Bun.sleep(150)
    expect(await get()).toBe('ok')
    expect(resolutions).toBe(2)
  } finally { finish.resolve(); await server.stop(true) }
})
