import { expect, spyOn, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer, type AddressInfo, type Server, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer as createTlsServer } from 'node:tls'
import { mockLookup } from './test-fixtures/service-dns.ts'
import { agentOptions, serviceFetch } from './service-http.ts'

test('pools never race address families and pin the TLS server name to the host (Epeius #209020)', () => {
  expect(agentOptions('https://api.telegram.org')).toMatchObject({
    keepAliveTimeout: 60_000, autoSelectFamily: false, connect: { autoSelectFamily: false, servername: 'api.telegram.org' },
  })
  expect(agentOptions('https://core.kbro.ai:443').connect).toEqual({ autoSelectFamily: false, servername: 'core.kbro.ai' })
  expect(agentOptions('http://127.0.0.1:17631').connect).toEqual({ autoSelectFamily: false })
  expect(agentOptions('https://[::1]').connect).toEqual({ autoSelectFamily: false })
})

// LibreSSL 3.3.6 requires a distinguished_name section and treats "-" as a filename.
// Use RSA because Bun cannot decode the EC parameters emitted by this LibreSSL.
function testIdentity(host: string) {
  const dir = mkdtempSync(join(tmpdir(), 'service-http-tls-'))
  try {
    const config = join(dir, 'openssl.cnf')
    const key = join(dir, 'key.pem')
    const cert = join(dir, 'cert.pem')
    writeFileSync(config, `[req]
prompt = no
distinguished_name = dn
x509_extensions = ext
[dn]
CN = ${host}
[ext]
subjectAltName = DNS:${host}
`)
    execFileSync('openssl', [
      'req', '-config', config, '-x509', '-nodes', '-newkey', 'rsa:2048',
      '-sha256', '-days', '1', '-keyout', key, '-out', cert,
    ], { stdio: ['ignore', 'ignore', 'pipe'] })
    return { key: readFileSync(key), cert: readFileSync(cert, 'utf8') }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

const host = 'dual.test'
const { key, cert } = testIdentity(host)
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
  const server = createTlsServer({ key, cert }, socket => {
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

// A second loopback alias is optional on macOS. Inject only the first TCP
// failure through the same TLS module as undici, then verify a real handshake.
for (const mode of ['refused', 'stalled']) test(`first A ${mode} before TCP connect, second A gets one verified POST`, async () => {
  const { server, names, received, port } = await endpoint(v4.address)
  const first = { address: '192.0.2.1', family: 4 }
  const attempts: string[] = []
  const tls = require('node:tls')
  const dial = tls.connect
  const stub = spyOn(tls, 'connect').mockImplementation((opts: any, ...rest: any[]) => {
    if (opts.servername !== host || +opts.port !== port) return dial(opts, ...rest)
    let answer = ''
    opts.lookup(host, {}, (_err: unknown, ip: string) => { answer = ip })
    attempts.push(answer)
    if (answer !== first.address) return dial(opts, ...rest)
    const socket = new Socket()
    if (mode === 'refused') queueMicrotask(() => socket.destroy(Object.assign(Error('refused'), { code: 'ECONNREFUSED' })))
    return socket
  })
  try {
    await post(port, [first, v4])
    expect(attempts).toEqual([first.address, v4.address])
    expect(names).toEqual([host])
    expect(received).toHaveLength(1)
    expect(received[0].toLowerCase()).toContain(`\r\nhost: ${host}:${port}\r\n`)
  } finally { stub.mockRestore(); server.close() }
}, 6000)

test('a late A beats a ready AAAA whose TLS would stall, even on concurrent cold requests', async () => {
  const { server, received, port } = await endpoint(v4.address)
  const sockets: Socket[] = []
  const stalled = createServer(s => { sockets.push(s); s.on('error', () => {}) })
  const queries: number[] = []
  const lookup = mockLookup(async family => {
    queries.push(family)
    if (family === 6) return [v6]
    await Bun.sleep(45)
    return [v4]
  })
  try {
    await listen(stalled, v6.address, port)
    await Promise.all(Array.from({ length: 4 }, async () => {
      const send = serviceFetch(undefined, { ca: cert })
      const res = await send(`https://${host}:${port}/write`, { method: 'POST', body: 'once', signal: AbortSignal.timeout(1200) })
      expect(await res.text()).toBe('ok')
    }))
    expect(queries).toEqual([4, 4, 4, 4])
    expect(sockets).toHaveLength(0)
    expect(received).toHaveLength(4)
  } finally {
    lookup.mockRestore()
    for (const s of sockets) s.destroy()
    stalled.close()
    server.close()
  }
})

test('IPv4 goes first even with AAAA first in DNS and a reset during TLS falls back before writing', async () => {
  const { server, names, port } = await endpoint(v6.address)
  const stalled: Socket[] = []
  const blackhole = createServer(socket => {
    stalled.push(socket)
    socket.on('error', () => {}).once('data', () => socket.destroy())
  })
  try {
    await listen(blackhole, v4.address, port)
    await post(port, [v6, v4, v4])
    expect(stalled).toHaveLength(1)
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

test('a slow but working IPv4 handshake gets the remaining budget even with AAAA available', async () => {
  const { server, names, received, port } = await endpoint(v4.address)
  const sockets = new Set<Socket>()
  const relay = createServer(client => {
    sockets.add(client)
    const pending: Buffer[] = []
    const buffer = (chunk: Buffer) => pending.push(chunk)
    client.on('error', () => {}).on('data', buffer)
    setTimeout(() => {
      if (client.destroyed) return
      const dest = connect(port, v4.address, () => {
        client.off('data', buffer)
        for (const chunk of pending) dest.write(chunk)
        client.pipe(dest).pipe(client)
      })
      sockets.add(dest)
      dest.on('error', () => {})
    }, 1950)
  })
  try {
    await post(await listen(relay, v4.address), [v4, v6])
    expect(names).toEqual([host])
    expect(received).toHaveLength(1)
  } finally {
    for (const socket of sockets) socket.destroy()
    relay.close()
    server.close()
  }
}, 7000)
