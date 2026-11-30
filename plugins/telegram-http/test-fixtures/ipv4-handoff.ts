import { createConnection, createServer, type AddressInfo, type Socket } from 'node:net'

/** A loopback TCP proxy for a DHCP handoff. The listener and upstream stay up.
 * At cutover only the already established sockets lose traffic, in both directions. */
export async function ipv4Handoff(upstreamPort: number) {
  const upstreams = new Map<Socket, Socket>()
  const old = new Set<Socket>()
  const silentPorts = new Set<number>()
  const server = createServer(client => {
    const upstream = createConnection({ host: '127.0.0.1', port: upstreamPort })
    upstreams.set(client, upstream)
    client.on('error', () => client.destroy())
    upstream.on('error', () => { if (!old.has(client)) client.destroy() })
    client.on('close', () => { upstreams.delete(client); old.delete(client); upstream.destroy() })
    client.pipe(upstream).pipe(client)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
    silentPorts,
    oldOpen: () => old.size,
    changeLease() {
      for (const [client, upstream] of upstreams) {
        old.add(client)
        const port = client.remotePort!
        client.unpipe(upstream)
        upstream.unpipe(client)
        client.on('data', () => silentPorts.add(port))
        client.resume()
        upstream.resume()
      }
      return old.size
    },
    async stop() {
      for (const [client, upstream] of upstreams) { client.destroy(); upstream.destroy() }
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}
