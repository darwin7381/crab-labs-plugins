import { expect, spyOn, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import dns from 'node:dns'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import type { LookupFunction } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Agent, request } from 'undici/index.js'
import { agentOptions } from './service-http.ts'

test('pools never race address families and pin the TLS server name to the host (Epeius #209020)', () => {
  expect(agentOptions('https://api.telegram.org')).toMatchObject({
    keepAliveTimeout: 60_000, autoSelectFamily: false, connect: { autoSelectFamily: false, servername: 'api.telegram.org' },
  })
  expect(agentOptions('https://core.kbro.ai:443').connect).toEqual({
    autoSelectFamily: false, servername: 'core.kbro.ai', lookup: expect.any(Function),
  })
  expect(agentOptions('http://127.0.0.1:17631').connect).toEqual({ autoSelectFamily: false })
})

function mockLookup(lookup: LookupFunction) {
  const resolver: { lookup: LookupFunction } = dns
  return spyOn(resolver, 'lookup').mockImplementation(lookup)
}

test('lookup keeps the resolver order within each family', async () => {
  const answers = ['::2', '127.0.0.2', '::1', '127.0.0.1'].map(address => ({ address, family: address.includes(':') ? 6 : 4 }))
  const resolver = mockLookup((_host, _opts, cb) => cb(null, answers))
  try {
    const { lookup } = agentOptions('https://dual.test').connect
    const ordered = await new Promise((resolve, reject) => {
      lookup!('dual.test', { family: 0, all: true, hints: dns.ADDRCONFIG }, (err, result) => err ? reject(err) : resolve(result))
    })
    expect(resolver).toHaveBeenCalledWith('dual.test', { family: 0, all: true, hints: dns.ADDRCONFIG }, expect.any(Function))
    expect(ordered).toEqual([answers[1], answers[3], answers[0], answers[2]])
  } finally { resolver.mockRestore() }
})

test('an undici Agent with family 6 dials ::1 even on a dual-stack host', async () => {
  const server = Bun.serve({ hostname: '::1', port: 0, fetch: () => new Response('IPv6') })
  const url = `http://dual.test:${server.port}`
  const opts = agentOptions(url)
  const dispatcher = new Agent({ ...opts, connect: { ...opts.connect, family: 6 } })
  const lookup = dns.lookup
  const resolver = mockLookup((_host, options, cb) =>
    lookup(options.family === 6 ? '::1' : '127.0.0.1', options, cb))
  try {
    const response = await request(url, { dispatcher, signal: AbortSignal.timeout(3000) })
    expect(await response.body.text()).toBe('IPv6')
  } finally {
    resolver.mockRestore()
    await dispatcher.destroy()
    server.stop(true)
  }
})

test('family 6 passes V4MAPPED to the resolver for an A-only host', async () => {
  const options = { family: 6, hints: dns.V4MAPPED, all: false, verbatim: true }
  const resolver = mockLookup((_host, _opts, cb) => cb(null, '::ffff:127.0.0.1', 6))
  try {
    const { lookup } = agentOptions('https://four.test').connect
    const result = await new Promise((resolve, reject) => {
      lookup!('four.test', options, (err, address, family) => err ? reject(err) : resolve([address, family]))
    })
    expect(resolver).toHaveBeenCalledWith('four.test', options, expect.any(Function))
    expect(result).toEqual(['::ffff:127.0.0.1', 6])
  } finally { resolver.mockRestore() }
})

test('lookup(host, callback) returns one IPv4 address and its family', async () => {
  const resolver = mockLookup((_host, _opts, cb) =>
    cb(null, [{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }]))
  try {
    const { lookup } = agentOptions('https://dual.test').connect
    const result = await new Promise((resolve, reject) => {
      lookup!('dual.test', (err, address, family) => err ? reject(err) : resolve([address, family]))
    })
    expect(result).toEqual(['127.0.0.1', 4])
  } finally { resolver.mockRestore() }
})

test('AAAA first dials IPv4 once with hostname SNI, with or without BUN_OPTIONS', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'service-tls-'))
  try {
    // Use a config file for both OpenSSL and macOS LibreSSL.
    const config = join(dir, 'openssl.cnf'), cert = join(dir, 'cert.pem'), key = join(dir, 'key.pem')
    writeFileSync(config, '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=dual.test\n[ext]\nsubjectAltName=DNS:dual.test\n')
    execFileSync('openssl', ['req', '-config', config, '-x509', '-nodes', '-newkey', 'rsa:2048',
      '-days', '1', '-keyout', key, '-out', cert], { stdio: 'ignore' })
    const requests: string[] = []
    const server = createServer({ cert: readFileSync(cert), key: readFileSync(key) }, (req, res) => {
      const socket = req.socket as import('node:tls').TLSSocket
      requests.push(`${req.method} ${socket.localAddress} ${socket.servername}`)
      res.writeHead(200, { Connection: 'close' }).end('ok')
    })
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
    try {
      const { port } = server.address() as import('node:net').AddressInfo
      // Bun reads both the resolver flag and the trusted CA at process startup.
      for (const options of [undefined, '--dns-result-order=ipv4first']) {
        const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', '-e', `
          import dns from 'node:dns'
          import { serviceFetch } from './service-http.ts'
          let queries = 0
          dns.lookup = (host, opts, cb) => {
            if (host !== 'dual.test' || !opts.all || ++queries !== 1) throw Error('unexpected lookup')
            queueMicrotask(() => cb(null, [{address:'::1', family:6}, {address:'127.0.0.1', family:4}]))
          }
          const response = await serviceFetch()('https://dual.test:${port}', { method: 'POST', signal: AbortSignal.timeout(4000) })
          if (await response.text() !== 'ok') throw Error('unexpected response')
        `], { cwd: import.meta.dir, env: { NODE_EXTRA_CA_CERTS: cert, ...(options && { BUN_OPTIONS: options }) }, stderr: 'inherit' })
        expect(await child.exited).toBe(0)
        expect(requests.splice(0)).toEqual(['POST 127.0.0.1 dual.test'])
      }
    } finally { server.close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}, 15000)
