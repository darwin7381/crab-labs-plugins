import type { IncomingMessage, ServerResponse } from 'node:http'
import { bearerMatches } from './mcp-auth.ts'
import { Watch, WatchError } from './watch-tool.ts'
import { timeoutSeconds, waitForWatch } from './watch-wait.ts'

export function watchAuthorized(address: string | undefined, authorization: string | undefined, token: string) {
  return (address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1') && bearerMatches(authorization,token)
}
function queryArgs(params: URLSearchParams, wait: boolean) {
  const args: Record<string,unknown> = {}, names: string[] = []
  for (const [key,value] of params) {
    if (key === 'who') { names.push(...value.split(',')); continue }
    if (wait && ['until','timeout'].includes(key)) continue
    if (wait && !['member','mine'].includes(key)) throw new WatchError('wait 不接受 ' + key + '。')
    if (Object.hasOwn(args,key)) throw new WatchError('參數重複：' + key)
    if (['mine','detail','changed'].includes(key)) {
      if (!['true','false','1','0'].includes(value)) throw new WatchError(key + ' 請填 1 或 0。')
      args[key] = value === '1' || value === 'true'
    } else args[key] = ['minutes','limit'].includes(key) ? Number(value) : value
  }
  if (names.length) args.who = names
  return args
}

export async function watchHttp(req: IncomingMessage, res: ServerResponse, url: URL, watch: Watch, token: string) {
  const send = (status: number, text: string, code: number, json = false) => {
    if (!res.destroyed) res.writeHead(status,{ 'content-type': (json ? 'application/json' : 'text/plain') + '; charset=utf-8',
      'cache-control': 'no-store', 'x-watch-exit': String(code) }).end(text)
  }
  if (!watchAuthorized(req.socket.remoteAddress,req.headers.authorization,token)) return send(403,'需要本機 hook 的授權。',4)
  if (req.method !== 'GET') return send(405,'watch 使用 GET。',2)
  const controller = new AbortController(), stop = () => controller.abort()
  res.once('close',stop)
  try {
    const wait = url.pathname === '/watch/wait', params = url.searchParams, args = queryArgs(params,wait)
    if (wait) {
      res.setTimeout(0)
      const result = await waitForWatch(watch,args,params.get('until'),timeoutSeconds(params.get('timeout')),controller.signal)
      send(200,result.text,result.code)
    } else {
      const result = await watch.reply(args)
      send(200,args.format === 'json' ? JSON.stringify(result.json) : result.text,result.code,args.format === 'json')
    }
  } catch (err) {
    if (!controller.signal.aborted) send(err instanceof WatchError ? err.status : 503,
      err instanceof WatchError ? err.message : '暫時無法讀取 watch 現況。',err instanceof WatchError && err.status === 400 ? 2 : 4)
  } finally { res.off('close',stop) }
}
