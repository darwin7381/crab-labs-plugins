// Use the npm implementation explicitly. In Bun 1.3, the built-in "undici" shim and
// node:http.Agent both use Bun's process-wide fetch pool. Replacing either wrapper
// can still send the next request down the very same socket.
import dns from 'node:dns'
import { isIP, type LookupFunction } from 'node:net'
import { Readable } from 'node:stream'
import { Agent, DecoratorHandler, Dispatcher, EnvHttpProxyAgent, request } from 'undici/index.js'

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

// Prefer IPv4 for direct connections when either family is allowed. CONNECT
// proxies use a separate connector and still need --dns-result-order=ipv4first.
type LookupCallback = Parameters<LookupFunction>[2]
function ipv4First(host: string, ...args: [LookupCallback] | [dns.LookupOptions | number, LookupCallback]) {
  const [input, callback] = args.length === 1 ? [undefined, args[0]] as const : args
  const options: dns.LookupOptions = typeof input === 'number' ? { family: input } : input ?? {}
  if (options.family !== undefined && options.family !== 0) return dns.lookup(host, options, callback)
  dns.lookup(host, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, '')
    const ordered = [...addresses].sort((a, b) => a.family - b.family)
    if (options.all) return callback(null, ordered)
    const first = ordered[0]
    if (!first) return callback(Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' }), '')
    callback(null, first.address, first.family)
  })
}

// Dual-stack racing (autoSelectFamily) under Bun 1.3's node:tls can hand undici a
// socket whose certificate is checked against the IP instead of the host name:
// ERR_TLS_CERT_ALTNAME_INVALID "Cert does not contain a DNS name". On the Mac mini
// (bun 1.3.11, undici 6.21.3) 5–10 of 320 requests to the Telegram API and
// core.kbro.ai failed that way; with racing off and the host as servername, 0 of 640
// (2026-12-14, Epeius #209020: the bridge on 744c5e8 had 118 such errors in 80 s).
export function agentOptions(origin: string) {
  const host = new URL(origin).hostname
  const connect = isIP(host) ? { autoSelectFamily: false } : { autoSelectFamily: false, servername: host, lookup: ipv4First }
  return { ...KEEP_ALIVE, autoSelectFamily: false, connect }
}

function newAgent(origin: string): Dispatcher {
  const opts = agentOptions(origin)
  return process.env.https_proxy || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.HTTP_PROXY
    ? new EnvHttpProxyAgent(opts) : new Agent(opts)
}

// Count completed exchanges, including a disconnect in the response body. Any HTTP
// answer establishes reachability. Deliberately cancelling a poll does neither.
class OriginPools extends Dispatcher {
  private readonly pools = new Map<string, { agent: Dispatcher; failures: number }>()
  constructor(private readonly log: HttpLog) { super() }

  override dispatch(opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandlers): boolean {
    const origin = String(opts.origin)
    const pool = this.pools.get(origin) ?? { agent: newAgent(origin), failures: 0 }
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
export function serviceFetch(log: HttpLog = stderrLog): ServiceFetch {
  const dispatcher = new OriginPools(log)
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
