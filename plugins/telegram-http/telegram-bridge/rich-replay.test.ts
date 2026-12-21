import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RoamerTelegram } from '../roamer-telegram.ts'
import type { Agent } from './agent.ts'
import type { OnsenClient } from './onsen.ts'
import { Drawer } from './outbound.ts'
import { StateStore } from './state.ts'
import { Tg } from './tg.ts'
import { editText } from './tg-format.ts'

const log = () => {}
const item = { type: 'message', member: 'lab', chat: '1', message: { id: 'm', body: { text: 'hello' } } }

async function delivery(tg: Tg, useRich = true) {
  const dir = mkdtempSync(join(tmpdir(), 'rich-replay-'))
  const reports: any[] = []
  const agent = { tg, member: item.member, access: () => ({}), stats: { drawn: 0, draw_failed: 0 },
    pending: { out() {} }, redrawPin() {} } as unknown as Agent
  const onsen = { async req(_method: string, _path: string, body: unknown) {
    reports.push(body)
    return { status: 200 }
  } } as unknown as OnsenClient
  try {
    for (const seq of [1, 2]) {
      // A repeated feed item after restart must not repeat a write whose receipt was lost.
      const state = new StateStore(dir)
      const drawer = new Drawer({ agentOf: () => agent, state, onsen, log, useRich })
      await drawer.enqueue({ ...item, seq })
      state.flush()
      expect(state.data.retries).toHaveLength(0)
    }
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({ state: 'failed', client_msg_ids: [] })
    expect(reports[0].error).toContain('unknown')
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

// Complete the first write before replying. Both a redirected POST and a
// second sendMessage would appear as extra requests here.
for (const scenario of [301, 302, 303, 307, 308, 'disconnect', 'invalid JSON', 'missing id', 'gateway error']) {
  test(`rich POST followed by ${scenario} is reported once without fallback or queued resend`, async () => {
    const methods: string[] = []
    const server = createServer(socket => {
      let request = ''
      socket.setEncoding('utf8').on('error', () => {}).on('data', chunk => {
        request += chunk
        const cut = request.indexOf('\r\n\r\n')
        if (cut < 0) return
        const head = request.slice(0, cut)
        const length = Number(/content-length: *(\d+)/i.exec(head)?.[1] ?? 0)
        if (Buffer.byteLength(request.slice(cut + 4)) < length) return
        const method = head.split(' ')[1]!.split('/').pop()!
        methods.push(method)
        const rich = method === 'sendRichMessage'
        if (rich && scenario === 'disconnect') return socket.destroy()
        const status = !rich ? 200 : typeof scenario === 'number' ? scenario : scenario === 'gateway error' ? 502 : 200
        const body = !rich ? '{"ok":true,"result":{"message_id":1}}'
          : scenario === 'missing id' ? '{"ok":true,"result":{}}'
          : typeof scenario === 'number' ? '{"ok":false,"error_code":400,"description":"unsupported rich text"}' : 'bad'
        socket.end(`HTTP/1.1 ${status} reply\r\nLocation: /receipt\r\nConnection: close\r\nContent-Length: ${body.length}\r\n\r\n${body}`)
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const apiRoot = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
    try {
      await delivery(new Tg(crypto.randomUUID(), { apiRoot, log, sendTimeoutMs: 1500 }))
      expect(methods).toEqual(['sendRichMessage'])
    } finally { server.close() }
  })
}

test('a plain POST with an unknown outcome is not requeued either', async () => {
  let writes = 0
  await delivery(new Tg(crypto.randomUUID(), { log, fetch: async () => { writes++; throw Error('lost reply') } }), false)
  expect(writes).toBe(1)
})

for (const mode of ['redirect', 'disconnect', 'chat not found']) test(`bridge edits and roamer writes keep one attempt on ${mode}`, async () => {
  let calls = 0
  const fetch = async () => {
    calls++
    if (mode === 'disconnect') throw Error('lost reply')
    return Response.json({ ok: false, error_code: 400, description: mode === 'redirect' ? 'unsupported rich text' : mode },
      { status: mode === 'redirect' ? 303 : 400 })
  }
  const tg = new Tg(crypto.randomUUID(), { log, fetch })
  const roamer = new RoamerTelegram({ token: '1:' + crypto.randomUUID(), log, fetch })
  await expect(editText(tg, '1', 3, { rich: 'r', plain: 'p' }, true)).rejects.toThrow()
  await expect(roamer.editMessage('1', 3, 'r', { rich: true })).rejects.toThrow()
  await expect(roamer.sendParts('1', { rich: ['r'], plain: ['p'] }, { what: 'reply', useRich: true, quiet: {}, topicF: {} })).rejects.toThrow()
  expect(calls).toBe(3)
})
