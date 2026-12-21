import { expect, spyOn, test } from 'bun:test'
import { RoamerTelegram } from './roamer-telegram.ts'
import { Tg } from './telegram-bridge/tg.ts'
import { editText, sendTextParts } from './telegram-bridge/tg-format.ts'
import type { HttpFetch } from './service-http.ts'

test('getUpdates has a native 65 s deadline; bot cancellation keeps its own abort reason', async () => {
  const reasons: string[] = [], deadlines: number[] = []
  const nativeTimeout = AbortSignal.timeout.bind(AbortSignal)
  const timer = spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    deadlines.push(ms)
    return nativeTimeout(ms === 65_000 ? 10 : ms)
  })
  const transport: HttpFetch = async (_url, init) => {
    const signal = init!.signal!
    return new Promise((_resolve, reject) => {
      const abort = () => { reasons.push(signal.reason.name); reject(signal.reason) }
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
    })
  }
  try {
    const roamer = new RoamerTelegram({ token: '1:fixture', apiRoot: 'http://127.0.0.1', fetch: transport, log: () => {} })
    for (let i = 0; i < 3; i++) await expect(roamer.bot.api.getUpdates({ timeout: 50 })).rejects.toThrow()
    const stop = new AbortController()
    const poll = roamer.bot.api.getUpdates({ timeout: 50 }, stop.signal)
    stop.abort()
    await expect(poll).rejects.toThrow()
    expect(reasons).toEqual(['TimeoutError', 'TimeoutError', 'TimeoutError', 'AbortError'])
    expect(deadlines.filter(ms => ms === 65_000)).toHaveLength(4)
  } finally { timer.mockRestore() }
})

test('roamer and bridge keep unchanged edits and successful rich fallbacks quiet; a refused chat warns without a second write', async () => {
  const warnings: string[] = [], methods: string[] = []
  let deny = false
  const transport: HttpFetch = async (url, init) => {
    const method = String(url).split('/').pop()!
    methods.push(method)
    const params = JSON.parse(String(init?.body))
    const reason = deny ? 'chat not found' : method === 'editMessageText' ? 'message is not modified' : params.rich_message ? 'unsupported rich text' : null
    return reason ? Response.json({ ok: false, error_code: 400, description: reason }, { status: 400 })
      : Response.json({ ok: true, result: { message_id: 123 } })
  }
  const log = (level: string, msg: string) => { if (level === 'warn') warnings.push(msg) }
  const options = { fetch: transport, apiRoot: 'http://127.0.0.1', log }
  const tg = new Tg('1:fixture', options), roamer = new RoamerTelegram({ ...options, token: '1:fixture' })
  const parts = { rich: ['rich'], plain: ['plain'] }
  for (const rich of [true, false]) {
    expect(await roamer.editMessage('1', 123, 'text', { rich })).toBe(123)
    await editText(tg, '1', 123, { rich: 'rich', plain: 'plain' }, rich)
  }
  expect(methods).toEqual(Array(4).fill('editMessageText'))
  expect(await sendTextParts(tg, '1', parts, { useRich: true, silent: false })).toEqual([123])
  expect(await roamer.sendParts('1', parts, { useRich: true, what: 'reply', quiet: {}, topicF: {} })).toEqual([123])
  expect(warnings).toEqual([])
  deny = true
  await expect(sendTextParts(tg, '1', parts, { useRich: true, silent: false })).rejects.toThrow()
  await expect(roamer.sendParts('1', parts, { useRich: true, what: 'reply', quiet: {}, topicF: {} })).rejects.toThrow()
  expect(warnings).toHaveLength(2)
  expect(warnings.every(m => m.includes('tool=sendRichMessage chat=1') && m.includes('chat not found'))).toBe(true)
})

for (const scenario of [302, 307, 'missing id', 'missing id on fallback']) {
  test(`grammY refuses a plain send receipt with ${scenario} without another write`, async () => {
    const methods: string[] = []
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
      await req.text()
      const method = new URL(req.url).pathname.split('/').pop()!
      methods.push(method)
      if (method === 'sendRichMessage') return Response.json({ ok: false, error_code: 400, description: 'unsupported rich text' }, { status: 400 })
      if (method === 'receipt') return Response.json({ ok: true, result: { message_id: 91 } })
      if (typeof scenario === 'number') return Response.json({ ok: true, result: { message_id: 12 } },
        { status: scenario, headers: { location: '/receipt' } })
      return Response.json({ ok: true, result: {} })
    } })
    try {
      const roamer = new RoamerTelegram({ token: crypto.randomUUID(), log: () => {}, apiRoot: 'http://127.0.0.1:' + server.port })
      const useRich = scenario === 'missing id on fallback'
      await expect(roamer.sendParts('1', { rich: ['r'], plain: ['p'] }, { what: 'reply', useRich, quiet: {}, topicF: {} })).rejects.toThrow()
      expect(methods).toEqual(useRich ? ['sendRichMessage', 'sendMessage'] : ['sendMessage'])
    } finally { await server.stop(true) }
  })
}
