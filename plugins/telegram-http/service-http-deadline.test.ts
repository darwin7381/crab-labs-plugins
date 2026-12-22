import { expect, spyOn, test } from 'bun:test'
import { mockLookup } from './test-fixtures/service-dns.ts'
import { createServer, type AddressInfo, Socket } from 'node:net'
import { serviceFetch } from './service-http.ts'
import { apiHttp } from './api-http.ts'

const v4 = { address: '127.0.0.1', family: 4 }
const v6 = { address: '::1', family: 6 }

for (const mode of ['TLS', 'silent CONNECT', 'disconnect during CONNECT', 'TLS after CONNECT']) {
  test(`${mode} respects the original deadline, closes the socket and never retries CONNECT`, async () => {
    const sockets = new Set<Socket>()
    let attempts = 0, tunnels = 0
    const server = createServer(socket => {
      attempts++
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket)).on('error', () => {}).on('data', data => {
        if (!data.toString().startsWith('CONNECT ')) return
        tunnels++
        if (mode === 'disconnect during CONNECT') setTimeout(() => socket.destroy(), 40)
        if (mode === 'TLS after CONNECT') socket.write('HTTP/1.1 200 OK\r\n\r\n')
      })
    })
    await new Promise<void>(resolve => server.listen(0, v4.address, resolve))
    const port = (server.address() as AddressInfo).port
    const before = { https_proxy: process.env.https_proxy, no_proxy: process.env.no_proxy }
    try {
      const direct = mode === 'TLS'
      process.env.https_proxy = direct ? '' : 'http://127.0.0.1:' + port
      process.env.no_proxy = ''
      // Use distinct origins so the default apiHttp pool reads this case's proxy.
      const url = `https://${direct ? v4.address : 'dual.test'}:${port}/`
      const signal = AbortSignal.timeout(350)
      const result = await Promise.race([
        apiHttp.fetch(url, { method: 'POST', body: 'once', signal }).then(() => 'answered', e => e.name),
        Bun.sleep(1300).then(() => 'pending'),
      ])
      expect(result).not.toBe('pending')
      expect(result).not.toBe('answered')
      if (mode !== 'disconnect during CONNECT') expect(result).toBe('TimeoutError')
      await Bun.sleep(120)
      expect(attempts).toBe(1)
      expect(tunnels).toBe(direct ? 0 : 1)
      expect(sockets.size).toBe(0)
    } finally {
      for (const [k, v] of Object.entries(before)) {
        if (v == null) delete process.env[k]
        else process.env[k] = v
      }
      for (const socket of sockets) socket.destroy()
      server.close()
    }
  })
}

test('aborting during DNS does not open a late socket or abort the next call on the same origin', async () => {
  let opened = 0
  const server = createServer(socket => {
    opened++
    socket.on('error', () => {}).on('data', () => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok'))
  })
  await new Promise<void>(resolve => server.listen(0, v4.address, resolve))
  const url = 'http://dual.test:' + (server.address() as AddressInfo).port
  const send = serviceFetch(undefined, { resolve: async () => { await Bun.sleep(450); return [v4] } })
  try {
    const ac = new AbortController()
    const first = send(url, { signal: ac.signal }).then(() => 'answered', e => e.message)
    const next = send(url, { signal: AbortSignal.timeout(2000) }).then(r => r.text())
    setTimeout(() => ac.abort(Error('cancelled')), 50)
    const outcome = await Promise.race([first, Bun.sleep(300).then(() => 'pending')])
    expect(await next).toBe('ok')
    expect(outcome).toBe('cancelled')
    expect(opened).toBe(1)
  } finally { server.close() }
})

for (const ready of [v4, v6]) test(`IPv${ready.family} is reached with only the necessary DNS queries`, async () => {
  const queries: number[] = []
  const lookup = mockLookup(async family => {
    queries.push(family)
    if (family === 4 && ready === v6) return []
    if (family === 6 && ready === v4) { await Bun.sleep(900); return [] }
    return [ready]
  })
  const server = Bun.serve({ hostname: ready.address, port: 0, fetch: () => new Response('ok') })
  try {
    const send = serviceFetch()
    const res = await send('http://dual.test:' + server.port, { signal: AbortSignal.timeout(400) })
    expect(await res.text()).toBe('ok')
    expect(queries).toEqual(ready === v4 ? [4] : [4, 6])
  } finally { lookup.mockRestore(); await server.stop(true) }
})

test('successive new IPv4 sockets reuse one A lookup without asking for AAAA', async () => {
  const queries: number[] = []
  const lookup = mockLookup(async family => {
    queries.push(family)
    return family === 4 ? [v4] : [v6]
  })
  let opened = 0
  const server = createServer(socket => {
    opened++
    socket.on('error', () => {}).on('data', () => socket.end('HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\nok'))
  })
  await new Promise<void>(resolve => server.listen(0, v4.address, resolve))
  try {
    const send = serviceFetch()
    const url = 'http://dual.test:' + (server.address() as AddressInfo).port
    for (let i = 0; i < 5; i++) expect(await (await send(url)).text()).toBe('ok')
    expect(opened).toBe(5)
    expect(queries).toEqual([4])
  } finally { lookup.mockRestore(); server.close() }
})

test('a complete DNS failure is not cached across calls', async () => {
  let queries = 0
  const send = serviceFetch(undefined, { resolve: async () => {
    if (++queries === 1) throw Object.assign(Error('transient'), { code: 'ETIMEOUT' })
    return [v4]
  } })
  const server = Bun.serve({ hostname: v4.address, port: 0, fetch: () => new Response('ok') })
  try {
    const url = 'http://dual.test:' + server.port
    await expect(send(url)).rejects.toMatchObject({ code: 'ETIMEOUT' })
    expect(await (await send(url)).text()).toBe('ok')
  } finally { await server.stop(true) }
})

test('a pending A stays first until the caller cancels and never opens a late connection', async () => {
  const queries: number[] = []
  const answers = Promise.withResolvers<typeof v4[]>()
  const lookup = mockLookup(async family => {
    queries.push(family)
    return family === 4 ? answers.promise : [v6]
  })
  let writes = 0
  const server = Bun.serve({ hostname: v6.address, port: 0, fetch() { writes++; return new Response('ok') } })
  try {
    const send = serviceFetch()
    await expect(send('http://dual.test:' + server.port, { method: 'POST', signal: AbortSignal.timeout(120) }))
      .rejects.toMatchObject({ name: 'TimeoutError' })
    answers.resolve([])
    await Bun.sleep(30)
    expect(queries).toEqual([4])
    expect(writes).toBe(0)
  } finally { answers.resolve([]); lookup.mockRestore(); await server.stop(true) }
})

test('a failed A lookup can use AAAA, and exhausting a cached batch forces fresh DNS on the next request', async () => {
  const queries: number[] = []
  let moved = false
  const lookup = mockLookup(async family => {
    queries.push(family)
    if (family === 4) {
      if (!moved) throw Object.assign(Error('no A'), { code: 'ENOTFOUND' })
      return [v4]
    }
    return [v6]
  })
  const old = Bun.serve({ hostname: v6.address, port: 0, fetch: () => new Response('old', { headers: { connection: 'close' } }) })
  const next = Bun.serve({ hostname: v4.address, port: old.port, fetch: () => new Response('new') })
  const url = 'http://move.test:' + old.port
  const send = serviceFetch()
  try {
    expect(await (await send(url)).text()).toBe('old')
    await old.stop(true)
    moved = true
    await expect(send(url)).rejects.toMatchObject({ code: 'ECONNREFUSED' })
    expect(await (await send(url)).text()).toBe('new')
    expect(queries).toEqual([4, 6, 4])
  } finally { lookup.mockRestore(); await old.stop(true); await next.stop(true) }
})

test('abort(false) while DNS is pending closes the connector with an error', async () => {
  const pending = Promise.withResolvers<typeof v4[]>()
  const started = Promise.withResolvers<void>()
  const send = serviceFetch(undefined, { resolve: () => { started.resolve(); return pending.promise } })
  const ac = new AbortController()
  const request = send('http://dual.test/', { method: 'POST', signal: ac.signal })
  try {
    await started.promise
    ac.abort(false)
    await expect(request).rejects.toMatchObject({ name: 'AbortError' })
  } finally { pending.resolve([]) }
})

test('disconnect after the IPv4 POST body cannot start AAAA or replay the write', async () => {
  const queries: number[] = []
  const lookup = mockLookup(async family => {
    queries.push(family)
    return family === 4 ? [v4] : [v6]
  })
  let writes = 0
  const server = createServer(socket => {
    let request = ''
    socket.on('error', () => {}).on('data', chunk => {
      request += chunk
      if (request.endsWith('\r\n\r\nonce')) { writes++; socket.destroy() }
    })
  })
  try {
    await new Promise<void>(resolve => server.listen(0, v4.address, resolve))
    const url = 'http://dual.test:' + (server.address() as AddressInfo).port
    const send = serviceFetch()
    await expect(send(url, { method: 'POST', body: 'once', signal: AbortSignal.timeout(1500) })).rejects.toThrow()
    expect(writes).toBe(1)
    expect(queries).toEqual([4])
  } finally { lookup.mockRestore(); server.close() }
})

// Delay starting a real TCP connection instead of relying on the platform's
// listen backlog and SYN retransmit timing. In slow-dual the SYN retry succeeds
// after one second, but the advertised IPv6 endpoint refuses connections.
const first = { address: '192.0.2.1', family: 4 }
for (const [name, answers, expected] of [
  ['the only A keeps its socket past one second without an AAAA', [v4], [v4.address]],
  ['the last A keeps its socket past one second without an AAAA', [first, v4, v4], [first.address, v4.address]],
  ['slow-dual: the last A keeps its socket past one second when IPv6 refuses', [v4, v6], [v4.address]],
] as const) test(name, async () => {
  let writes = 0
  const server = Bun.serve({ hostname: v4.address, port: 0, async fetch(req) {
    writes++
    return new Response(await req.text())
  } })
  const net = require('node:net')
  const dial = net.connect
  const attempts: string[] = []
  const stub = spyOn(net, 'connect').mockImplementation((opts: any, ...rest: any[]) => {
    if (opts.host !== 'slow.test') return dial(opts, ...rest)
    let address = ''
    opts.lookup(opts.host, {}, (_err: unknown, ip: string) => { address = ip })
    attempts.push(address)
    const socket = new Socket()
    if (address === v4.address) {
      setTimeout(() => { if (!socket.destroyed) socket.connect(server.port!, address) }, 1150)
    } else {
      const code = address === v6.address ? 'ECONNREFUSED' : 'ENETUNREACH'
      queueMicrotask(() => socket.destroy(Object.assign(Error(code), { code })))
    }
    return socket
  })
  try {
    const send = serviceFetch(undefined, { resolve: async () => [...answers] })
    const r = await send('http://slow.test:' + server.port, { method: 'POST', body: 'once', signal: AbortSignal.timeout(3500) })
    expect(await r.text()).toBe('once')
    expect(attempts).toEqual(expected)
    expect(writes).toBe(1)
  } finally { stub.mockRestore(); await server.stop(true) }
})

test('a dial failure proves no write only on the first hop', async () => {
  const { RequestNotSentError } = await import('./service-http.ts')
  const send = serviceFetch(undefined, { resolve: async () => { throw Object.assign(Error('missing'), { code: 'ENOTFOUND' }) } })
  const missing = 'http://missing.test/'
  let writes = 0
  const server = Bun.serve({ hostname: v4.address, port: 0, async fetch(req) {
    await req.text()
    writes++
    return Response.redirect(missing, 307)
  } })
  try {
    const post = (url: string) => send(url, { method: 'POST', body: 'once', redirect: 'follow' }).catch(e => e)
    const first = await post(missing)
    const redirected = await post('http://127.0.0.1:' + server.port)
    expect(writes).toBe(1)
    expect(first.code).toBe('ENOTFOUND')
    expect(redirected.code).toBe('ENOTFOUND')
    expect(first.cause?.code).toBe('ENOTFOUND')
    expect(first).toBeInstanceOf(RequestNotSentError)
    expect(redirected).not.toBeInstanceOf(RequestNotSentError)
  } finally { await server.stop(true) }
})
