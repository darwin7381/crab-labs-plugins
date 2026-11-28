// The TUI owns this stdio connection. Its daemon can be away longer than an HTTP
// client's finite SSE reconnect window. Keep the daemon-issued session ID on this side.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import type { RequestId } from '@modelcontextprotocol/sdk/types.js'
import { tokenDir } from './mcp-auth.ts'

const port = Number(process.env.TELEGRAM_HTTP_PORT)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid TELEGRAM_HTTP_PORT')
const url = new URL(`http://127.0.0.1:${port}/mcp?v=crab-labs`)
const stdio = new StdioServerTransport()
const http = new StreamableHTTPClientTransport(url, {
  fetch: async (input, init) => {
    let wait = 250
    for (;;) {
      const headers = new Headers(init?.headers)
      try {
        const token = readFileSync(join(tokenDir(), String(port)), 'utf8').trim()
        if (token) headers.set('Authorization', 'Bearer ' + token)
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      // Retry only the notification stream. Replaying a tools/call after a lost
      // response could send a reply or apply a control twice.
      const stream = init?.method === 'GET'
      try {
        const response = await fetch(input, { ...init, headers, redirect: 'error' })
        if (!stream || response.status < 500) return response
        await response.body?.cancel()
      } catch (error) { if (!stream || init?.signal?.aborted) throw error }
      await delay(wait, undefined, { signal: init?.signal ?? undefined })
      wait = Math.min(wait * 2, 4000)
    }
  },
})

let initializeId: RequestId | undefined
http.onmessage = message => {
  if ('result' in message && message.id === initializeId && typeof message.result.protocolVersion === 'string') {
    http.setProtocolVersion(message.result.protocolVersion)
    initializeId = undefined
  }
  void stdio.send(message).catch(close)
}
stdio.onmessage = message => {
  if ('method' in message && message.method === 'initialize' && 'id' in message) initializeId = message.id
  void http.send(message).catch(() => {
    if ('method' in message && 'id' in message) {
      void stdio.send({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'Could not confirm the request with the Telegram daemon' } }).catch(close)
    }
  })
}
function close(): void {
  void http.close()
  void stdio.close()
}
process.stdin.once('end', close)
process.once('SIGTERM', close)
process.once('SIGINT', close)
await http.start()
await stdio.start()
