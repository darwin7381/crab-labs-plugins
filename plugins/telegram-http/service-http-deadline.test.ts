import { expect, spyOn, test } from 'bun:test'
import * as dns from 'node:dns/promises'
import { createServer, type AddressInfo, type Socket } from 'node:net'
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

for (const ready of [v4, v6]) test(`ready IPv${ready.family} does not wait for a stuck sibling DNS query`, async () => {
  const lookup = spyOn(dns, 'lookup').mockImplementation(async (_host, opts) => {
    if (opts.family !== ready.family) { await Bun.sleep(900); return [] }
    return [ready]
  })
  const server = Bun.serve({ hostname: ready.address, port: 0, fetch: () => new Response('ok') })
  try {
    const send = serviceFetch()
    const res = await send('http://dual.test:' + server.port, { signal: AbortSignal.timeout(400) })
    expect(await res.text()).toBe('ok')
  } finally { lookup.mockRestore(); await server.stop(true) }
})

test('successive new sockets reuse both family lookups', async () => {
  const queries: number[] = []
  const lookup = spyOn(dns, 'lookup').mockImplementation(async (_host, opts) => {
    queries.push(opts.family)
    return opts.family === 4 ? [v4] : [v6]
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
    expect(queries).toEqual([4, 6])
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
