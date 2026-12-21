// Use the npm implementation explicitly. In Bun 1.3, the built-in "undici" shim and
// node:http.Agent both use Bun's process-wide fetch pool. Replacing either wrapper
// can still send the next request down the very same socket.
import type { LookupAddress } from 'node:dns'
import { lookup } from 'node:dns/promises'
import { isIP, type Socket } from 'node:net'
import { Readable } from 'node:stream'
import { Agent, buildConnector, DecoratorHandler, Dispatcher, EnvHttpProxyAgent, errors, Pool, request } from 'undici/index.js'

export type HttpFetch = (url: string | URL, init?: RequestInit) => Promise<Response>
/** serviceFetch's fetch: `retire` rotates an origin's pool now, as three consecutive transport failures do */
export type ServiceFetch = HttpFetch & { retire(url: string | URL, why: string): void }
export type HttpLog = (level: 'info' | 'warn', line: string) => void
export const stderrLog: HttpLog = (level, line) => console.error(`[${level}] ${line}`)

// After a DHCP change several idle sockets can still have the old local IPv4.
// A single dropped socket is normal. Three consecutive failures retire even
// the idle connections the application has not tried yet.
const RESET_AFTER = 3
const NETWORK_CODES = /^(?:E(?:CONNREFUSED|CONNRESET|CONNABORTED|PIPE|TIMEDOUT|HOSTUNREACH|HOSTDOWN|NETUNREACH|NETDOWN|NETRESET|ADDRNOTAVAIL|AI_AGAIN|NOTFOUND)|UND_ERR_(?:SOCKET|CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT))$/
function networkCode(error: Error): string | undefined {
  if (error.name === 'TimeoutError') return error.name
  const code = (error as NodeJS.ErrnoException).code
  if (code && NETWORK_CODES.test(code)) {
    const e = error as Error & { address?: string; socket?: { remoteAddress?: string } }
    const address = e.address ?? e.socket?.remoteAddress
    const family = address && isIP(address)
    return family ? `${code} address=${address} family=IPv${family}` : code
  }
  if (error instanceof AggregateError) return error.errors.map(networkCode).find(Boolean)
}

export const KEEP_ALIVE = { keepAliveTimeout: 60_000, keepAliveMaxTimeout: 60_000 } as const

// Dual-stack racing (autoSelectFamily) under Bun 1.3's node:tls can hand undici a
// socket whose certificate is checked against the IP instead of the host name:
// ERR_TLS_CERT_ALTNAME_INVALID "Cert does not contain a DNS name". On the Mac mini
// (bun 1.3.11, undici 6.21.3) 5–10 of 320 requests to the Telegram API and
// core.kbro.ai failed that way; with racing off and the host as servername, 0 of 640
// (2026-12-14, Epeius #209020: the bridge on 744c5e8 had 118 such errors in 80 s).
export function agentOptions(origin: string) {
  const host = new URL(origin).hostname.replace(/^\[|\]$/g, '')
  const connect = isIP(host) ? { autoSelectFamily: false } : { autoSelectFamily: false, servername: host }
  return { ...KEEP_ALIVE, autoSelectFamily: false, connect }
}

type DialOptions = { resolve?: (host: string) => Promise<LookupAddress[]>; ca?: string }
const CONNECT_MS = 10_000 // undici's budget for opening one socket, including DNS
const NEXT_ADDRESS_MS = 1000 // leave time for later answers within short API deadlines
const RETRY_CONNECT = /^(?:E(?:HOSTUNREACH|HOSTDOWN|NETUNREACH|NETDOWN|ADDRNOTAVAIL|CONNREFUSED|CONNRESET|TIMEDOUT)|UND_ERR_CONNECT_TIMEOUT)$/

// Bun can return only the first /etc/hosts entry even with all:true. Ask for
// both families explicitly. A missing AAAA must not discard a usable A (or vice versa).
async function resolveHost(host: string): Promise<LookupAddress[]> {
  const results = await Promise.allSettled([4, 6].map(family => lookup(host, { all: true, family })))
  const addresses = results.flatMap(r => r.status === 'fulfilled' ? r.value : [])
  if (!addresses.length && results[0].status === 'rejected') throw results[0].reason
  return addresses
}

// A lookup with autoSelectFamily:false gets to return just one address. Give
// each attempt its own lookup, keeping the original host for SNI and certificate
// verification. Only hand a connected socket to undici once, before any HTTP
// bytes are written. Never replay a request or retry a certificate failure.
function poolOptions(origin: string, { resolve = resolveHost, ca }: DialOptions) {
  const opts = agentOptions(origin)
  const host = opts.connect.servername
  const tls = { ...opts.connect, ca }
  if (!host) return { ...opts, connect: tls }

  const dial = async (params: buildConnector.Options): Promise<Socket> => {
    const deadline = performance.now() + CONNECT_MS
    const dns = resolve(host)
    const timeout = Promise.withResolvers<never>()
    const timer = setTimeout(() => timeout.reject(new errors.ConnectTimeoutError()), CONNECT_MS)
    const answers = await Promise.race([dns, timeout.promise]).finally(() => clearTimeout(timer))
    const addresses = [...new Map(answers.map(a => [a.address, a])).values()].sort((a, b) => a.family - b.family)
    if (!addresses.length) throw Object.assign(new Error('No addresses for ' + host), { code: 'ENOTFOUND' })
    for (const [i, { address, family }] of addresses.entries()) {
      const remaining = deadline - performance.now()
      if (remaining <= 0) break
      const last = i === addresses.length - 1
      try {
        return await new Promise<Socket>((accept, reject) => {
          const connect = buildConnector({
            ...tls, timeout: last ? remaining : Math.min(NEXT_ADDRESS_MS, remaining),
            lookup: (_name, _options, done) => done(null, address, family),
          })
          connect({ ...params, servername: host }, (err, socket) => err ? reject(err) : accept(socket))
        })
      } catch (err) {
        if (last || !RETRY_CONNECT.test((err as NodeJS.ErrnoException).code ?? '')) throw err
      }
    }
    throw new errors.ConnectTimeoutError()
  }
  const connect: buildConnector.connector = (params, callback) => {
    void dial(params).then(socket => callback(null, socket), err => callback(err, null))
  }
  return { ...opts, connect }
}

function newAgent(origin: string, options: DialOptions): Dispatcher {
  const opts = poolOptions(origin, options)
  const env = process.env
  if (!(env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY)) return new Agent(opts)
  // ProxyAgent replaces connect for CONNECT tunnels. Dial the proxy by its
  // own name and leave resolution of the destination to the proxy.
  const proxyOpts = {
    ...opts, requestTls: { ...agentOptions(origin).connect, ca: options.ca },
    clientFactory: (proxy: URL) => new Pool(proxy.origin, poolOptions(proxy.origin, options)),
  }
  return new EnvHttpProxyAgent(proxyOpts)
}

// Count completed exchanges, including a disconnect in the response body. Any HTTP
// answer establishes reachability. Deliberately cancelling a poll does neither.
class OriginPools extends Dispatcher {
  private readonly pools = new Map<string, { agent: Dispatcher; failures: number }>()
  constructor(private readonly log: HttpLog, private readonly options: DialOptions) { super() }

  override dispatch(opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandlers): boolean {
    const origin = String(opts.origin)
    const pool = this.pools.get(origin) ?? { agent: newAgent(origin, this.options), failures: 0 }
    this.pools.set(origin, pool)
    const observed: Dispatcher.DispatchHandlers = new DecoratorHandler(handler)
    observed.onComplete = trailers => {
      pool.failures = 0
      handler.onComplete?.(trailers)
    }
    observed.onError = error => {
      const code = networkCode(error)
      if (code && ++pool.failures === RESET_AFTER && this.pools.get(origin) === pool) {
        this.pools.delete(origin)
        // New calls get a fresh pool immediately. Let accepted writes and long
        // polls on the old one finish under their original deadlines.
        void pool.agent.close().catch(() => {})
        this.log('info', `http pool reset origin=${origin} failures=${RESET_AFTER} error=${code}`)
      }
      handler.onError?.(error)
    }
    return pool.agent.dispatch(opts, observed)
  }

  /** A caller that saw a request on this origin fail retires its pool now. New calls get a fresh pool; requests still on the
   *  old one finish under their own deadlines. */
  retire(origin: string, why: string): void {
    const pool = this.pools.get(origin)
    if (!pool) return
    this.pools.delete(origin)
    void pool.agent.close().catch(() => {})
    this.log('info', `http pool reset origin=${origin} failures=${pool.failures} error=${why}`)
  }
}

// request() preserves POST on 301/302. Match fetch's redirect semantics so a
// redirected write cannot submit its body twice and each origin uses its own pool.
async function exchange(dispatcher: Dispatcher, input: string | URL, init: RequestInit) {
  let url = new URL(input), method = (init.method ?? 'GET').toUpperCase() as Dispatcher.HttpMethod
  let payload = init.body as Dispatcher.DispatchOptions['body']
  const headers = new Headers(init.headers)
  if (!headers.has('accept-encoding')) headers.set('accept-encoding', 'gzip, deflate, br')
  for (let hops = 0; ; hops++) {
    const r = await request(url, { dispatcher, method, headers: Object.fromEntries(headers), signal: init.signal, body: payload })
    const location = r.headers.location
    if (!location || ![301, 302, 303, 307, 308].includes(r.statusCode) || init.redirect === 'manual') return r
    await r.body.dump()
    if (hops >= 20 || init.redirect === 'error') throw new TypeError('HTTP redirect refused')
    if ((r.statusCode === 303 && method !== 'HEAD' && method !== 'GET') || (r.statusCode <= 302 && method === 'POST')) {
      method = 'GET'
      payload = null
      for (const name of ['content-type', 'content-length', 'content-encoding', 'content-language', 'content-location']) headers.delete(name)
    } else if (payload && typeof payload === 'object' && Symbol.asyncIterator in payload) {
      throw new TypeError('cannot redirect a streamed request body')
    }
    const next = new URL(location, url)
    headers.delete('host')
    if (next.origin !== url.origin) {
      for (const name of ['authorization', 'cookie', 'proxy-authorization', 'x-alert-token']) headers.delete(name)
    }
    url = next
  }
}

// Undici's fetch body reader stalls on multi-chunk responses in Bun 1.3.11
// (a 100-item Onsen peek page, for example). Use its socket dispatcher with a
// Bun Response stream so files retain backpressure and their size checks.
export function serviceFetch(log: HttpLog = stderrLog, options: DialOptions = {}): ServiceFetch {
  const dispatcher = new OriginPools(log, options)
  const send: HttpFetch = async (url, init = {}) => {
    const { statusCode: status, headers: received, body } = await exchange(dispatcher, url, init)
    const result = new Headers()
    for (const [name, value] of Object.entries(received)) {
      if (Array.isArray(value)) for (const v of value) result.append(name, v)
      else if (value != null) result.set(name, value)
    }
    if (init.method?.toUpperCase() === 'HEAD' || status === 204 || status === 205 || status === 304) {
      await body.dump()
      return new Response(null, { status, headers: result })
    }
    let stream = Readable.toWeb(body) as ReadableStream<Uint8Array>
    const encoding = result.get('content-encoding')?.toLowerCase()
    if (encoding === 'gzip' || encoding === 'deflate' || encoding === 'br') {
      stream = stream.pipeThrough(new DecompressionStream(encoding === 'br' ? 'brotli' : encoding))
    }
    return new Response(stream, { status, headers: result })
  }
  return Object.assign(send, { retire: (url: string | URL, why: string) => dispatcher.retire(new URL(url).origin, why) })
}
