// Use the npm implementation explicitly. In Bun 1.3, the built-in "undici" shim and
// node:http.Agent both use Bun's process-wide fetch pool. Replacing either wrapper
// can still send the next request down the very same socket.
import { Agent, DecoratorHandler, Dispatcher, EnvHttpProxyAgent, fetch as pooledFetch, type RequestInit as PoolInit } from 'undici/index.js'

export type HttpFetch = (url: string | URL, init?: RequestInit) => Promise<Response>
export type HttpLog = (level: 'info' | 'warn', line: string) => void
export const stderrLog: HttpLog = (level, line) => console.error(`[${level}] ${line}`)

// A single dropped idle socket is normal. Three consecutive transport failures
// retire the pool early in a sustained outage without churning it on one bad dial.
const RESET_AFTER = 3
const NETWORK_CODES = /^(?:E(?:CONNREFUSED|CONNRESET|CONNABORTED|PIPE|TIMEDOUT|HOSTUNREACH|HOSTDOWN|NETUNREACH|NETDOWN|NETRESET|ADDRNOTAVAIL|AI_AGAIN|NOTFOUND)|UND_ERR_(?:SOCKET|CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT))$/
function networkCode(error: Error): string | undefined {
  if (error.name === 'TimeoutError') return error.name
  const code = (error as NodeJS.ErrnoException).code
  if (code && NETWORK_CODES.test(code)) return code
  if (error instanceof AggregateError) return error.errors.map(networkCode).find(Boolean)
}

function newAgent(): Dispatcher {
  return process.env.https_proxy || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.HTTP_PROXY
    ? new EnvHttpProxyAgent() : new Agent()
}

// Count completed exchanges, including a disconnect in the response body. Any HTTP
// answer establishes reachability. Deliberately cancelling a poll does neither.
class OriginPools extends Dispatcher {
  private readonly pools = new Map<string, { agent: Dispatcher; failures: number }>()
  constructor(private readonly log: HttpLog) { super() }

  override dispatch(opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandlers): boolean {
    const origin = String(opts.origin)
    const pool = this.pools.get(origin) ?? { agent: newAgent(), failures: 0 }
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
}

export function serviceFetch(log: HttpLog = stderrLog): HttpFetch {
  const dispatcher = new OriginPools(log)
  // The clients use web request bodies and the common Response API. grammY also
  // streams multipart uploads as a Node Readable, for which fetch requires duplex.
  return (url, init) => pooledFetch(url, { ...init as PoolInit, dispatcher, duplex: 'half' }) as unknown as Promise<Response>
}
