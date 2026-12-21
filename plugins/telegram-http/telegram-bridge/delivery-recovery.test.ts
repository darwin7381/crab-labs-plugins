import { afterEach, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer, Socket, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serviceFetch } from '../service-http.ts'
import { freePort, until } from '../test-fixtures/tg-daemon.ts'
import type { Agent } from './agent.ts'
import { StateStore } from './state.ts'
import { Bridge, configFromEnv } from './telegram-bridge.ts'
import { Tg, type TgOptions } from './tg.ts'

const log = () => {}
const item = { seq: 1, type: 'message', chat: '1', member: 'lab', message: { id: 'm', body: { text: 'hello' } } }
const ok = (message_id = 77) => Response.json({ ok: true, result: { message_id } })
const dirs: string[] = []
function directory() {
  const dir = mkdtempSync(join(tmpdir(), 'delivery-'))
  dirs.push(dir)
  return dir
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function bridge(dir: string, options: TgOptions, useRich = false, limit = 4096) {
  let now = Date.now()
  const cfg = configFromEnv({ HOME: dir, TELEGRAM_BRIDGE_MACHINE: 'lab', TELEGRAM_BRIDGE_STATE_DIR: dir })
  const b = new Bridge({ ...cfg, useRich }, { log, now: () => now })
  const tg = new Tg(crypto.randomUUID(), { log, ...options })
  b.agents.set('lab', { member: 'lab', tg, access: () => ({ textChunkLimit: limit }), pending: { out() {} },
    stats: { drawn: 0, draw_failed: 0 }, redrawPin() {}, stop() {} } as unknown as Agent)
  const reports: unknown[] = []
  b.onsen.req = async (_method, _path, body) => { reports.push(body); return { status: 200, json: null } }
  b.onsen.getFile = async () => ({ bytes: new Uint8Array(10), mime: null })
  const tick = async (ms: number) => {
    now += ms
    await b.drawer.tick()
    await b.drawer.lane('lab:1', async () => {})
  }
  return { b, reports, tick }
}

// review65 bridge-feed and bridge-fates. Close the real listener before the
// first feed item, then recover it once the next long poll has started.
for (const rich of [false, true]) for (const restart of [false, true]) {
  test(`refused ${rich ? 'rich' : 'plain'} POST survives feed advance${restart ? ' and restart' : ''}`, async () => {
    const dir = directory(), port = await freePort()
    const options = { apiRoot: 'http://127.0.0.1:' + port }
    const first = bridge(dir, options, rich)
    const { b } = first
    const report = b.onsen.req
    const advanced = Promise.withResolvers<void>()
    b.onsen.req = async (method, path, body, opts) => {
      if (method === 'POST') return report(method, path, body)
      if (path.includes('after=1')) {
        advanced.resolve()
        await new Promise<void>(resolve => opts!.signal!.addEventListener('abort', () => resolve(), { once: true }))
        throw Error('stopped')
      }
      return { status: 200, json: { items: [item], next: '1' } }
    }
    b.registered = true
    await b.start()
    await advanced.promise
    const saved = new StateStore(dir).data
    if (restart) await b.stop()
    const live = restart ? bridge(dir, options, rich) : first
    const posts: string[] = []
    const listener = Bun.serve({ hostname: '127.0.0.1', port, async fetch(req) {
      await req.text()
      posts.push(req.method + ' ' + new URL(req.url).pathname.split('/').pop())
      return ok()
    } })
    try {
      await live.tick(11_000)
      await live.b.drawBatch([{ ...item, seq: 2 }])
      expect(saved.feed.after).toBe('1')
      expect(saved.retries[0]?.lastError).toMatch(/ECONNREFUSED|connection refused/i)
      expect(saved.sent.m).toBeUndefined()
      expect(posts).toEqual([rich ? 'POST sendRichMessage' : 'POST sendMessage'])
      expect(live.reports).toMatchObject([{ state: 'sent', client_msg_ids: ['77'] }])
      if (restart) expect(first.reports).toEqual([])
    } finally { await live.b.stop(); await listener.stop(true) }
  })
}

test('only a connector can establish that an unreachable error preceded the write', async () => {
  const unreachable = () => Object.assign(Error('unreachable'), { code: 'ENETUNREACH' })
  const net = require('node:net')
  const stub = spyOn(net, 'connect').mockImplementation(() => {
    const socket = new Socket()
    queueMicrotask(() => socket.destroy(unreachable()))
    return socket
  })
  const send = serviceFetch(log)
  let attempts = 0
  const { b, tick, reports } = bridge(directory(), { apiRoot: 'http://127.0.0.1', fetch: async (url, init) => {
    if (++attempts === 1) return send(url, init)
    // The same error from an arbitrary fetch cannot prove the write was safe.
    throw unreachable()
  } })
  try {
    await b.drawBatch([item])
    await tick(10_000)
    await tick(30_000)
    expect(attempts).toBe(2)
    expect(b.state.data.sent.m?.uncertain).toBe(true)
    expect(reports).toMatchObject([{ state: 'failed' }])
  } finally { stub.mockRestore(); await b.stop() }
})

test('a failed DNS lookup keeps confirmed parts and uses just the three scheduled retries', async () => {
  let lookups = 0, sent = 0
  const send = serviceFetch(log, { resolve: async () => { lookups++; throw Error('no answer') } })
  const { b, tick, reports } = bridge(directory(), { apiRoot: 'http://missing.test', fetch: async (url, init) =>
    ++sent === 1 ? ok() : send(url, init) }, false, 4)
  await b.drawBatch([item])
  expect(b.state.data.retries[0]?.progress.text).toEqual([77])
  for (const delay of [10_000, 30_000, 120_000]) {
    await tick(delay - 1)
    expect(reports).toEqual([])
    await tick(1)
  }
  await b.stop()
  expect(lookups).toBe(4)
  expect(b.state.data.retries).toEqual([])
  expect(reports).toMatchObject([{ state: 'failed', client_msg_ids: ['77'] }])
})

for (const mode of ['TLS failure', 'connect deadline']) test(`${mode} before any HTTP write is retryable`, async () => {
  const server = createServer(socket => {
    socket.on('error', () => {}).on('data', () => { if (mode === 'TLS failure') socket.end('not TLS') })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const apiRoot = 'https://127.0.0.1:' + (server.address() as AddressInfo).port
  const { b, reports } = bridge(directory(), { apiRoot, sendTimeoutMs: 300 })
  try {
    await b.drawBatch([item])
    expect(b.state.data.retries).toHaveLength(1)
    expect(reports).toEqual([])
  } finally { await b.stop(); server.close() }
})

test('lost attachment receipt permits only in-place corrections of confirmed text after restart', async () => {
  const dir = directory(), calls: unknown[] = []
  const options: TgOptions = { fetch: async (url, init) => {
    const method = String(url).split('/').pop()
    const data = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    calls.push([method, data.message_id])
    if (method === 'sendDocument') throw Error('lost receipt')
    return ok()
  } }
  const first = bridge(dir, options)
  const withFile = { ...item, message: { ...item.message, attachments: [{ url: '/file', name: 'lab.txt' }] } }
  await first.b.drawBatch([withFile])
  await first.b.stop()
  expect(first.reports).toMatchObject([{ state: 'failed', client_msg_ids: ['77'] }])
  const { b } = bridge(dir, options, false, 5)
  await b.drawBatch([{ ...withFile, seq: 2 }, { type: 'message_edit', seq: 3, member: 'lab', chat: '1',
    message_id: 'm', client_msg_ids: ['77'], text: 'fixed' }, { type: 'message_edit', seq: 4, member: 'lab',
    chat: '1', message_id: 'm', client_msg_ids: ['77', '88'], text: 'longer' }])
  await b.stop()
  expect(calls).toEqual([['sendMessage', undefined], ['sendDocument', undefined], ['editMessageText', 77], ['editMessageText', 77]])
  expect(b.state.data.sent.m?.uncertain).toBe(true)
})

test('SIGKILL before Onsen receives the failure replays only the persisted report', async () => {
  const dir = directory()
  const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', '-e', `
    import { writeFileSync } from 'node:fs'
    import { StateStore } from './state.ts'
    import { Drawer } from './outbound.ts'
    const state = new StateStore(process.env.TEST_DIR)
    const agent = { member: 'lab', access: () => ({ textChunkLimit: 4 }), stats: {},
      tg: { async call() { if (this.sent) throw Error('lost receipt'); this.sent = true; return { message_id: 77 } } } }
    const onsen = { async req() {
      writeFileSync(state.dir + '/waiting', '')
      await new Promise(() => setInterval(() => {}, 500))
    } }
    await new Drawer({ state, onsen, agentOf: () => agent, useRich: false, log() {} }).enqueue(${JSON.stringify(item)})
  `], { cwd: import.meta.dir, env: { ...process.env, TEST_DIR: dir }, stdout: 'ignore', stderr: 'ignore' })
  try {
    expect(await until(() => existsSync(join(dir, 'waiting')), 3000)).toBe(true)
  } finally { child.kill('SIGKILL'); await child.exited }
  expect(child.signalCode).toBe('SIGKILL')
  let writes = 0
  const { b, reports, tick } = bridge(dir, { fetch: async () => { writes++; return ok() } })
  expect(b.state.data.sent.m?.uncertain).toBe(true)
  await b.drawBatch([item])
  await tick(0)
  await tick(11_000)
  expect(writes).toBe(0)
  expect(reports).toMatchObject([{ state: 'failed', client_msg_ids: ['77'] }])
  expect(new StateStore(dir).data.reports).toEqual([])
  await b.stop()
})

test('an uncertain report stays on disk during a slow initial request and a retry', async () => {
  const dir = directory()
  const { b, tick } = bridge(dir, { fetch: async () => { throw Error('lost receipt') } })
  const pending: number[] = []
  b.onsen.req = async () => {
    b.state.flush()
    pending.push(new StateStore(dir).data.reports.length)
    return { status: pending.length === 1 ? 503 : 200, json: null }
  }
  await b.drawBatch([item])
  await tick(10_000)
  await b.stop()
  expect(pending).toEqual([1, 1])
  expect(new StateStore(dir).data.reports).toEqual([])
})

test('a tick waiting on an older report cannot replay an already acknowledged failure', async () => {
  const dir = directory()
  const { b } = bridge(dir, { fetch: async () => { throw Error('lost receipt') } })
  b.state.data.reports.push({ message_id: 'older', body: { state: 'sent' }, tries: 1, due: 0 })
  const started = Promise.withResolvers<void>(), ack = Promise.withResolvers<void>(), older = Promise.withResolvers<void>()
  let calls = 0
  b.onsen.req = async (_method, path) => {
    if (path === '/messages/older/delivery') await older.promise
    else { calls++; started.resolve(); await ack.promise }
    return { status: 200, json: null }
  }
  const draw = b.drawBatch([item])
  await started.promise
  const saved = new StateStore(dir).data.reports
  const tick = b.drawer.tick()
  ack.resolve()
  await draw
  older.resolve()
  await tick
  await b.stop()
  expect(saved.map(r => r.message_id)).toEqual(['older', 'm'])
  expect(calls).toBe(1)
})

test('3000 newer successes cannot evict an uncertain delivery', async () => {
  const dir = directory()
  let attempts = 0
  const options = { fetch: async () => { attempts++; throw Error('lost receipt') } }
  const first = bridge(dir, options)
  await first.b.drawBatch([item])
  const sent = first.b.state.data.sent
  for (let i = 1; i <= 3001; i++) sent['other' + i] = { ...sent.m!, uncertain: undefined, at: sent.m!.at + i }
  await first.b.stop()
  const { b } = bridge(dir, options)
  await b.drawBatch([{ ...item, seq: 2 }])
  await b.stop()
  expect(attempts).toBe(1)
  expect(Object.keys(b.state.data.sent)).toHaveLength(3001)
  expect(b.state.data.sent.other1).toBeUndefined()
})

test('normal stop drains a retry before flushing and never serializes a null due time', async () => {
  const dir = directory(), accepted = Promise.withResolvers<void>(), receipt = Promise.withResolvers<Response>()
  let calls = 0
  const options = { fetch: async () => {
    if (++calls === 1) return Response.json({ ok: false, error_code: 429, description: 'wait' }, { status: 429 })
    accepted.resolve()
    return receipt.promise
  } }
  const { b } = bridge(dir, options)
  await b.drawBatch([item])
  b.state.data.retries[0]!.due = b.now()
  await b.drawer.tick()
  await accepted.promise
  await b.drawer.tick()
  b.state.flush()
  const due = new StateStore(dir).data.retries[0]?.due
  let stopped = false
  const stop = b.stop().then(() => { stopped = true })
  await Bun.sleep(10)
  const early = stopped
  receipt.resolve(ok())
  await stop
  expect(early).toBe(false)
  expect(Number.isFinite(due)).toBe(true)
  const next = bridge(dir, options)
  await next.tick(11_000)
  await next.b.stop()
  expect(calls).toBe(2)
  expect(next.b.state.data.sent.m?.text).toEqual([77])
  expect(next.b.state.data.retries).toEqual([])
})

test('registration wait and feed backoff detach their abort listeners on expiry', async () => {
  const { b } = bridge(directory(), {})
  const signal = b['feedAc'].signal
  const add = spyOn(signal, 'addEventListener'), remove = spyOn(signal, 'removeEventListener')
  b.running = true
  b.onsen.req = async () => {
    if (!b.stats.feed_errors) throw Error('offline')
    b.running = false
    return { status: 200, json: {} }
  }
  try {
    const loop = b.feedLoop()
    b.registered = true
    await loop
    expect(add.mock.calls).toHaveLength(2)
    expect(remove.mock.calls.map(args => args[1])).toEqual(add.mock.calls.map(args => args[1]))
  } finally { add.mockRestore(); remove.mockRestore(); await b.stop() }
})
