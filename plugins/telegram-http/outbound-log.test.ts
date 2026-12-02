import { expect, test } from 'bun:test'
import { tmpdir } from 'node:os'
import { inChat } from './outbound-log.ts'
import { OnsenClient } from './onsen-client.ts'
import type { HttpFetch } from './service-http.ts'

test('each failed JSON or binary write logs once with its destination, including failures reading the response', async () => {
  const logs: string[] = []
  const send: HttpFetch = async () => { throw new Error('socket closed\nBearer fixture-private', { cause: Object.assign(new Error('connect failure'), { code: 'ECONNRESET' }) }) }
  const client = new OnsenClient({ agent: 'test', base: 'http://127.0.0.1/onsen', dir: tmpdir(), record: false,
    credential: () => 'fixture-private', log: (l, m) => logs.push(`[${l}] ${m}`), fetch: send })
  for (const [method, route] of [['POST', '/events'], ['POST', '/forms/ack'], ['POST', '/restart-lines'], ['POST', '/inbox/ack'],
    ['POST', '/messages/9/delivery'], ['PUT', '/v1/calls/42/state'], ['PUT', '/v1/members/test/observation']] as const) {
    await expect(client.request(method, route + '?secret=private-value', { chat: '123' })).rejects.toThrow()
    expect(logs.at(-1)).toContain(`[warn] tool=onsen.${method} chat=123 path=${'/onsen' + route} error=`)
    expect(logs.at(-1)).toContain('ECONNRESET')
  }
  await inChat('123', async () => {
    await expect(client.putBytes('/avatar', new Uint8Array([1]), 'image/png')).rejects.toThrow()
    expect(await client.uploadFile(new Uint8Array([1]), { key: 'file' })).toHaveProperty('error')
  })
  expect(logs).toHaveLength(9)
  expect(logs.join('')).not.toMatch(/private-value|fixture-private|\n/)
  expect(logs.slice(-2).every(l => l.includes('chat=123'))).toBe(true)

  const torn = new OnsenClient({ ...client.cfg, fetch: async () => new Response(new ReadableStream({
    start(controller) { controller.error(new Error('body disconnected')) },
  })) })
  await expect(torn.request('POST', '/v1/messages', { to: 'ada' })).rejects.toThrow('body disconnected')
  expect(logs.at(-1)).toContain('chat=ada path=/onsen/v1/messages error=body disconnected')
})

test('HTTP rejection, per-item refusal in HTTP 200, and missing identity are all visible', async () => {
  const logs: string[] = []
  let response = Response.json({ error: { code: 'not_current_connector' } }, { status: 409 })
  const c = new OnsenClient({ agent: 'test', base: 'http://127.0.0.1/onsen', dir: tmpdir(), record: false, credential: () => 'fixture',
    log: (_, m) => logs.push(m), fetch: async () => response })
  expect((await c.request('PUT', '/items/a/report', {}))?.status).toBe(409)
  expect(logs).toHaveLength(0)
  response = Response.json({ detail: 'message 7 was already delivered' }, { status: 409 })
  await c.request('POST', '/messages/7/delivery', {})
  expect(logs).toHaveLength(0)
  response = Response.json({ error: { code: 'unexpected_conflict' } }, { status: 409 })
  await c.request('POST', '/messages/7/delivery', {})
  expect(logs[0]).toContain('error=HTTP 409 unexpected_conflict')
  response = Response.json({ results: [{ id: '1' }, { error: 'refused' }] })
  await c.request('POST', '/messages/batch', { items: [{ chat: '1' }, { chat: '2' }] })
  expect(logs[1]).toContain('chat=2 path=/messages/batch error=item 2 refused')
  const missing = new OnsenClient({ ...c.cfg, credential: () => null })
  expect(await missing.request('POST', '/send', { to: 'ada' })).toBeNull()
  expect(logs[2]).toContain('chat=ada path=/send error=no mesh credential')
  expect(logs).toHaveLength(3)
})
