// Use the npm implementation explicitly. In Bun 1.3, the built-in "undici" shim and
// node:http.Agent both use Bun's process-wide fetch pool. Replacing either wrapper
// can still send the next request down the very same socket.
import type { LookupAddress } from 'node:dns'
import { lookup } from 'node:dns/promises'
import { isIP, type Socket } from 'node:net'
import type { Readable } from 'node:stream'
import type { URL as NodeURL } from 'node:url'
import { Client, buildConnector, DecoratorHandler, Dispatcher, EnvHttpProxyAgent, errors, Pool, request } from 'undici/index.js'

export type HttpFetch = (url: string | URL, init?: RequestInit) => Promise<Response>
/** serviceFetch's fetch: `retire` rotates an origin's pool now, as three consecutive transport failures do */
export type ServiceFetch = HttpFetch & { retire(url: string | URL, why: string): void }
export type HttpLog = (level: 'info' | 'warn', line: string) => void
export const stderrLog: HttpLog = (level, line) => console.error(`[${level}] ${line}`)

/** The connector never handed a socket to HTTP for this request. The same
 * errno on an established socket carries no such guarantee. */
export class RequestNotSentError extends Error {
  readonly code?: string
  constructor(cause: Error, message = cause.message) {
    super(message, { cause })
    this.name = cause.name
    this.code = (cause as NodeJS.ErrnoException).code
  }
}

// After a DHCP change several idle sockets can still have the old local IPv4.
// A single dropped socket is normal. Three consecutive failures retire even
// the idle connections the application has not tried yet.
const RESET_AFTER = 3
const NETWORK_CODES = /^(?:E(?:CONNREFUSED|CONNRESET|CONNABORTED|PIPE|TIMEDOUT|TIMEOUT|HOSTUNREACH|HOSTDOWN|NETUNREACH|NETDOWN|NETRESET|ADDRNOTAVAIL|AI_AGAIN|NOTFOUND)|UND_ERR_(?:SOCKET|CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT))$/
function networkCode(error: Error): string | undefined {
  if (error instanceof RequestNotSentError) return networkCode(error.cause as Error)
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

type DialOptions = { resolve?: (host: string) => Promise<LookupAddress[]>; ca?: string; poolIdleMs?: number }
const CONNECT_MS = 10_000 // includes DNS, CONNECT and TLS, never the response
const DNS_CACHE_MS = 5000
const TCP_CONNECT_MS = 1000 // only while another address is available
const RETRY_CONNECT = /^(?:E(?:HOSTUNREACH|HOSTDOWN|NETUNREACH|NETDOWN|ADDRNOTAVAIL|CONNREFUSED|CONNRESET|TIMEDOUT)|UND_ERR_CONNECT_TIMEOUT)$/

// Bun can return only one /etc/hosts entry with all:true. Share lookups
// (including pending ones) within this pool, starting AAAA only on demand.
function resolveHost(host: string, resolve?: DialOptions['resolve']) {
  const combined = resolve?.(host)
  const queries: Partial<Record<4 | 6, Promise<LookupAddress[]>>> = {}
  return {
    expires: performance.now() + DNS_CACHE_MS,
    addresses(family: 4 | 6) {
      return queries[family] ??= combined
        ? combined.then(all => all.filter(ip => ip.family === family))
        : lookup(host, { all: true, family })
    },
  }
}

type DialParams = buildConnector.Options & { signal: AbortSignal }

function directConnector(origin: string, { resolve, ca }: DialOptions): buildConnector.connector {
  const tls = { ...agentOptions(origin).connect, ca, timeout: 0 }
  const host = tls.servername
  let cached: ReturnType<typeof resolveHost> | undefined

  // The socket stays private to the connector until the handshake succeeds.
  // Once handed to undici it is too late to fall back to another address.
  async function dial(params: DialParams) {
    const { signal } = params
    const attempt = (ip?: LookupAddress, fallback?: true | (() => Promise<boolean>)) => new Promise<Socket>((accept, reject) => {
      signal.throwIfAborted()
      const connect = buildConnector({
        ...tls, lookup: ip ? (_name, _options, done) => done(null, ip.address, ip.family) : undefined,
      })
      let timer: ReturnType<typeof setTimeout> | undefined
      let pending = true
      const connected = () => { pending = false; clearTimeout(timer) }
      const cancel = () => socket.destroy(signal.reason)
      // undici 6 returns the connecting Socket but declares the return type void.
      const socket = connect({ ...params, servername: host }, (err, ready) => {
        connected()
        socket.off('connect', connected)
        signal.removeEventListener('abort', cancel)
        if (err) reject(err)
        else accept(ready)
      }) as unknown as Socket
      signal.addEventListener('abort', cancel, { once: true })
      if (fallback) {
        // For the last A, keep TCP alive while checking for a real AAAA.
        // Never cut off a connection that reached TLS during the lookup.
        timer = setTimeout(async () => {
          if (fallback !== true && !await fallback()) return
          if (pending) socket.destroy(new errors.ConnectTimeoutError())
        }, TCP_CONNECT_MS)
        socket.once('connect', connected)
      }
    })
    if (!host) return attempt()
    if (!cached || performance.now() >= cached.expires) cached = resolveHost(host, resolve)
    const batch = cached
    const hasIPv6 = async () => {
      try { return (await batch.addresses(6)).length > 0 }
      catch { return false }
    }
    let failure: unknown
    for (const family of [4, 6] as const) {
      signal.throwIfAborted()
      let addresses: LookupAddress[]
      try { addresses = await batch.addresses(family) }
      catch (err) { failure ??= err; continue }
      signal.throwIfAborted()
      const candidates = [...new Map(addresses.map(ip => [ip.address, ip])).values()]
      for (const [i, ip] of candidates.entries()) {
        const fallback = i + 1 < candidates.length ? true : family === 4 ? hasIPv6 : undefined
        try { return await attempt(ip, fallback) }
        catch (err) {
          signal.throwIfAborted()
          if (!RETRY_CONNECT.test((err as NodeJS.ErrnoException).code ?? '')) throw err
          failure = err
        }
      }
    }
    if (cached === batch) cached = undefined
    throw failure ?? Object.assign(new Error('No addresses for ' + host), { code: 'ENOTFOUND' })
  }
  return (params, callback) => {
    void dial(params as DialParams).then(socket => callback(null, socket), err => callback(err, null))
  }
}

// One deadline for DNS, all address attempts and (if used) the full tunnel.
// The caller's signal may have spent some of its budget before dispatch.
function openSocket(connect: buildConnector.connector, params: buildConnector.Options,
  caller: AbortSignal | undefined, callback: buildConnector.Callback) {
  const controller = new AbortController()
  const { signal } = controller
  const abort = () => controller.abort(caller?.reason || new errors.RequestAbortedError())
  const timeout = setTimeout(() => controller.abort(new errors.ConnectTimeoutError()), CONNECT_MS)
  let finished = false
  const done: buildConnector.Callback = (error, socket) => {
    if (finished) { socket?.destroy(); return }
    finished = true
    clearTimeout(timeout)
    caller?.removeEventListener('abort', abort)
    signal.removeEventListener('abort', cancelled)
    if (!error && socket) return callback(null, socket)
    if (!error) error = new errors.RequestAbortedError()
    // Undici treats UND_ERR_SOCKET from a dropped CONNECT as a recoverable
    // idle disconnect and otherwise resends CONNECT indefinitely.
    if ((error as NodeJS.ErrnoException).code === 'UND_ERR_SOCKET') {
      error = Object.assign(Error('Proxy disconnected during CONNECT', { cause: error }), { code: 'ECONNRESET' })
    }
    // Keep explicit caller cancellation intact. A deadline that expires
    // inside DNS, TCP, CONNECT or TLS is still a proven pre-write failure.
    if (error instanceof Error && !(error instanceof RequestNotSentError) &&
        (!caller?.aborted || error.name === 'TimeoutError')) error = new RequestNotSentError(error)
    callback(error, null)
  }
  const cancelled = () => done(signal.reason, null)
  signal.addEventListener('abort', cancelled, { once: true })
  if (caller?.aborted) return abort()
  caller?.addEventListener('abort', abort, { once: true })
  const target = { ...params, signal }
  try { connect(target, done) }
  catch (e) { done(e as Error, null) }
}

// Undici 6 only wires request cancellation after connecting. With pipelining
// set to one the pool sends each Client a single request at a time. Forward
// that request's signal to its connector, including ProxyAgent's CONNECT.
class SignalClient extends Client {
  // The active undici handler owns the signal. Keep it available through
  // CONNECT cancellation without pinning the last caller on an idle client.
  private signal?: WeakRef<AbortSignal>

  constructor(origin: NodeURL, options: Client.Options) {
    const connect = options.connect as buildConnector.connector
    super(origin, { ...options, pipelining: 1,
      connect: (params, callback) => openSocket(connect, params, this.signal?.deref(), callback),
    })
  }

  override dispatch(opts: Dispatcher.DispatchOptions & { signal?: AbortSignal }, handler: Dispatcher.DispatchHandlers) {
    const { signal } = opts
    this.signal = signal ? new WeakRef(signal) : undefined
    if (opts.method === 'CONNECT' && signal) {
      const observed: Dispatcher.DispatchHandlers = new DecoratorHandler(handler)
      // After the tunnel opens, cancellation must still close the socket
      // during the TLS handshake to the destination.
      observed.onUpgrade = (status, headers, socket) => {
        signal.addEventListener('abort', () => socket.destroy(), { once: true })
        handler.onUpgrade?.(status, headers, socket)
      }
      return super.dispatch(opts, observed)
    }
    return super.dispatch(opts, handler)
  }
}

function signalPool(origin: string | NodeURL, options: Pool.Options) {
  return new Pool(origin, { ...options, factory: (url, opts) => new SignalClient(url, opts) })
}

function newAgent(origin: string, options: DialOptions): Dispatcher {
  const opts = { ...KEEP_ALIVE, connect: directConnector(origin, options), factory: signalPool }
  const env = process.env
  if (!(env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY)) return signalPool(origin, opts)
  // EnvHttpProxyAgent selects the proxy (including NO_PROXY). In undici 6
  // only ProxyAgent passes uri to its pool factory. HTTPS still uses CONNECT.
  const proxyPool = (proxy: URL | NodeURL) =>
    signalPool(proxy.origin, { ...KEEP_ALIVE, connect: directConnector(proxy.origin, options) })
  const proxyOpts = {
    ...opts, requestTls: { ...agentOptions(origin).connect, ca: options.ca },
    clientFactory: proxyPool,
    factory(url: string | NodeURL, pool: Pool.Options & { uri?: string }) {
      if (!pool.uri || !origin.startsWith('http:')) return signalPool(url, pool)
      // Plain HTTP uses absolute-form. ProxyAgent already set the destination
      // Host and rejected any caller-supplied proxy authorization.
      const proxy = new URL(pool.uri)
      const auth = proxy.username || proxy.password
        ? 'Basic ' + Buffer.from(decodeURIComponent(proxy.username) + ':' + decodeURIComponent(proxy.password)).toString('base64')
        : undefined
      return proxyPool(proxy).compose(dispatch => (request, handler) => dispatch({
        ...request, origin: proxy.origin, path: origin + request.path,
        headers: auth ? { ...request.headers, 'proxy-authorization': auth } : request.headers,
      }, handler))
    },
  }
  return new EnvHttpProxyAgent(proxyOpts)
}

// Count completed exchanges, including a disconnect in the response body. Any HTTP
// answer establishes reachability. Deliberately cancelling a poll does neither.
type OriginPool = { agent: Dispatcher; failures: number; active: number; idle?: ReturnType<typeof setTimeout> }
class OriginPools extends Dispatcher {
  private readonly pools = new Map<string, OriginPool>()
  constructor(private readonly log: HttpLog, private readonly options: DialOptions) { super() }

  private finished(origin: string, pool: OriginPool) {
    if (--pool.active || this.pools.get(origin) !== pool) return
    // An idle socket expires on its own, but undici retains the pool itself.
    pool.idle = setTimeout(() => {
      if (this.pools.get(origin) !== pool || pool.active) return
      this.pools.delete(origin)
      void pool.agent.close().catch(() => {})
    }, this.options.poolIdleMs ?? KEEP_ALIVE.keepAliveTimeout)
    pool.idle.unref()
  }

  override dispatch(opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandlers): boolean {
    const origin = String(opts.origin)
    const pool: OriginPool = this.pools.get(origin) ?? { agent: newAgent(origin, this.options), failures: 0, active: 0 }
    this.pools.set(origin, pool)
    clearTimeout(pool.idle)
    pool.active++
    const observed: Dispatcher.DispatchHandlers = new DecoratorHandler(handler)
    observed.onComplete = trailers => {
      pool.failures = 0
      this.finished(origin, pool)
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
      this.finished(origin, pool)
      handler.onError?.(error)
    }
    return pool.agent.dispatch(opts, observed)
  }

  /** A caller that saw a request on this origin fail retires its pool now. New calls get a fresh pool; requests still on the
   *  old one finish under their own deadlines. */
  retire(origin: string, why: string): void {
    const pool = this.pools.get(origin)
    if (!pool) return
    clearTimeout(pool.idle)
    this.pools.delete(origin)
    void pool.agent.close().catch(() => {})
    this.log('info', `http pool reset origin=${origin} failures=${pool.failures} error=${why}`)
  }
}

// A redirect may arrive after the server committed the write. Following one
// for a non-idempotent method requires an explicit redirect: 'follow'.
const IDEMPOTENT = new Set(['GET', 'HEAD', 'OPTIONS', 'TRACE', 'PUT', 'DELETE'])
async function exchange(dispatcher: Dispatcher, input: string | URL, init: RequestInit) {
  let url = new URL(input), method = (init.method ?? 'GET').toUpperCase() as Dispatcher.HttpMethod
  let payload = init.body as Dispatcher.DispatchOptions['body']
  const headers = new Headers(init.headers)
  if (!headers.has('accept-encoding')) headers.set('accept-encoding', 'gzip, deflate, br')
  for (let hops = 0; ; hops++) {
    // undici 6 tests the truthiness of reason, even on a warm socket.
    if (init.signal?.aborted) throw init.signal.reason || new errors.RequestAbortedError()
    let r
    try {
      r = await request(url, { dispatcher, method, headers: Object.fromEntries(headers), signal: init.signal, body: payload })
    } catch (e) {
      // A failed dial after an opted-in redirect says nothing about the first write.
      if (hops && e instanceof RequestNotSentError) throw e.cause
      throw e
    }
    const location = r.headers.location
    if (!location || ![301, 302, 303, 307, 308].includes(r.statusCode)) return r
    if (init.redirect === 'manual' || (init.redirect == null && !IDEMPOTENT.has(method))) return r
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

// Bun 1.3/1.4 Readable.toWeb can enqueue queued data after cancel() closes
// its controller. Stop the source immediately on refusal, even for large files.
function responseStream(body: Readable): ReadableStream<Uint8Array> {
  let stopped = false
  return new ReadableStream({
    start(controller) {
      body.on('error', error => {
        if (!stopped) controller.error(error)
        stopped = true
      })
      body.on('end', () => {
        if (!stopped) controller.close()
        stopped = true
      })
      body.on('data', chunk => {
        if (stopped) return
        controller.enqueue(chunk)
        if (controller.desiredSize === 0) body.pause()
      })
    },
    pull() { body.resume() },
    cancel() {
      stopped = true
      body.destroy()
    },
  })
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
    let stream = responseStream(body)
    const encoding = result.get('content-encoding')?.toLowerCase()
    if (encoding === 'gzip' || encoding === 'deflate' || encoding === 'br') {
      stream = stream.pipeThrough(new DecompressionStream(encoding === 'br' ? 'brotli' : encoding))
    }
    return new Response(stream, { status, headers: result })
  }
  return Object.assign(send, { retire: (url: string | URL, why: string) => dispatcher.retire(new URL(url).origin, why) })
}
