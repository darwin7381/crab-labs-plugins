import { expect, spyOn, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import dns from 'node:dns'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

test('lookup keeps the resolver order within each family', async () => {
  const answers = ['::2', '127.0.0.2', '::1', '127.0.0.1'].map(address => ({ address, family: address.includes(':') ? 6 : 4 }))
  const resolver = spyOn(dns, 'lookup').mockImplementation((_host, _opts, cb) => cb(null, answers))
  try {
    const { lookup } = agentOptions('https://dual.test').connect
    const ordered = await new Promise((resolve, reject) => {
      lookup!('dual.test', { all: true }, (err, result) => err ? reject(err) : resolve(result))
    })
    expect(ordered).toEqual([answers[1], answers[3], answers[0], answers[2]])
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
