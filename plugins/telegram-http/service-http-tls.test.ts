import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { createServer as createTlsServer } from 'node:tls'
import { agentOptions, serviceFetch } from './service-http.ts'

test('pools never race address families and pin the TLS server name to the host (Epeius #209020)', () => {
  expect(agentOptions('https://api.telegram.org')).toMatchObject({
    keepAliveTimeout: 60_000, autoSelectFamily: false, connect: { autoSelectFamily: false, servername: 'api.telegram.org' },
  })
  expect(agentOptions('https://core.kbro.ai:443').connect).toEqual({ autoSelectFamily: false, servername: 'core.kbro.ai' })
  expect(agentOptions('http://127.0.0.1:17631').connect).toEqual({ autoSelectFamily: false })
  expect(agentOptions('https://[::1]').connect).toEqual({ autoSelectFamily: false })
})

// Generate a one-day test identity in memory. Only the DNS name is valid.
const host = 'dual.test'
const pem = execFileSync('openssl', [
  'req', '-config', '/dev/null', '-x509', '-nodes', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
  '-days', '1', '-subj', '/CN=' + host, '-addext', 'subjectAltName=DNS:' + host, '-keyout', '-', '-out', '-',
], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
const certStart = pem.indexOf('-----BEGIN CERTIFICATE-----')
const cert = pem.slice(certStart)
const v4 = { address: '127.0.0.1', family: 4 }
const v6 = { address: '::1', family: 6 }

async function listen(server: Server, hostname: string, port = 0) {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, hostname, resolve)
  })
  return (server.address() as AddressInfo).port
}

async function endpoint(address: string) {
  const received: string[] = []
  const names: string[] = []
  const server = createTlsServer({ key: pem.slice(0, certStart), cert }, socket => {
    names.push(socket.servername || '')
    socket.on('error', () => {})
    let request = ''
    socket.on('data', chunk => {
      request += chunk
      if (!request.endsWith('\r\n\r\nonce')) return
      received.push(request)
      socket.end('HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\nok')
    })
  })
  const port = await listen(server, address)
  return { server, names, received, port }
}

async function post(port: number, answers: typeof v4[]) {
  const queries: string[] = []
  const send = serviceFetch(undefined, { ca: cert, resolve: async name => { queries.push(name); return answers } })
  const res = await send(`https://${host}:${port}/write`, { method: 'POST', body: 'once', signal: AbortSignal.timeout(4000) })
  expect(await res.text()).toBe('ok')
  expect(queries).toEqual([host])
}

for (const [title, bind, answers] of [
  ['unreachable IPv6 first in DNS, only IPv4 listening', v4.address, [{ address: '100::', family: 6 }, v4]],
  ['IPv4 refused, only IPv6 listening', v6.address, [v4, v6]],
  ['first A refused, next A listening', v4.address, [{ address: '127.0.0.2', family: 4 }, v4]],
] as const) {
  test(`${title} keeps the DNS name for SNI, certificate verification and Host`, async () => {
    const { server, names, received, port } = await endpoint(bind)
    try {
      await post(port, [...answers])
      expect(names).toEqual([host])
      expect(received).toHaveLength(1)
      expect(received[0].toLowerCase()).toContain(`\r\nhost: ${host}:${port}\r\n`)
    } finally { server.close() }
  })
}

test('IPv4 goes first even with AAAA first in DNS and a stalled TLS handshake times out before IPv6', async () => {
  const { server, names, port } = await endpoint(v6.address)
  const stalled: Socket[] = []
  const blackhole = createServer(socket => {
    stalled.push(socket)
    socket.on('error', () => {}).resume()
  })
  try {
    await listen(blackhole, v4.address, port)
    const start = performance.now()
    await post(port, [v6, v4, v4])
    expect(stalled).toHaveLength(1)
    expect(performance.now() - start).toBeGreaterThanOrEqual(900)
    expect(names).toEqual([host])
  } finally {
    for (const socket of stalled) socket.destroy()
    blackhole.close()
    server.close()
  }
})

test('a name mismatch stops at the first certificate, even with another address available', async () => {
  const { server, received, port } = await endpoint(v4.address)
  const send = serviceFetch(undefined, { ca: cert, resolve: async () => [v4, v6] })
  try {
    await expect(send(`https://wrong.test:${port}/`, { signal: AbortSignal.timeout(2000) }))
      .rejects.toMatchObject({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' })
    expect(received).toHaveLength(0)
  } finally { server.close() }
})

test('CONNECT resolves only the proxy and preserves the destination name inside the tunnel', async () => {
  const { server, names, port } = await endpoint(v4.address)
  const tunnels: string[] = [], queries: string[] = []
  const sockets = new Set<Socket>()
  const proxy = createServer(client => {
    sockets.add(client)
    client.on('error', () => {}).once('data', data => {
      tunnels.push(data.toString().split('\r\n')[0]!)
      const dest = connect(port, v4.address, () => {
        client.write('HTTP/1.1 200 OK\r\n\r\n')
        client.pipe(dest).pipe(client)
      })
      dest.on('error', () => {})
      sockets.add(dest)
    })
  })
  const before = { https_proxy: process.env.https_proxy, no_proxy: process.env.no_proxy }
  try {
    process.env.https_proxy = 'http://proxy.test:' + await listen(proxy, v6.address)
    process.env.no_proxy = ''
    const send = serviceFetch(undefined, { ca: cert, resolve: async name => { queries.push(name); return [v4, v6] } })
    const res = await send(`https://${host}:${port}/`, { method: 'POST', body: 'once', signal: AbortSignal.timeout(3000) })
    expect(await res.text()).toBe('ok')
    expect(queries).toEqual(['proxy.test'])
    expect(tunnels).toEqual([`CONNECT ${host}:${port} HTTP/1.1`])
    expect(names).toEqual([host])
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v == null) delete process.env[k]
      else process.env[k] = v
    }
    for (const socket of sockets) socket.destroy()
    proxy.close()
    server.close()
  }
})
