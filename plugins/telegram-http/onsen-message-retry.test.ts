import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { OnsenClient } from './onsen-client.ts'
import { ConnectorSay, OnsenIds, QUEUED, receiptText } from './onsen-connector.ts'
import { startOnsenStandin } from './test-fixtures/onsen-standin.ts'

const cleanup: (() => void)[] = []
afterEach(() => { while (cleanup.length) cleanup.pop()!() })

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'onsen-message-'))
  const core = startOnsenStandin({ fixture: 'adam' })
  cleanup.push(() => { core.stop(); rmSync(dir, { recursive: true, force: true }) })
  const logs: string[] = [], notices: string[] = [], writes: any[] = []
  const noticeKeys = new Set<string>()
  const log = (_level: string, line: string) => { logs.push(line) }
  let mode: 'offline' | 'lost response' | 'lookup' | 'quote refused' | 'online' = 'offline'
  function restart() {
    const client = new OnsenClient({
      dir, agent: 'adam', base: 'http://127.0.0.1:' + core.port, credential: () => 'fixture', log, record: true,
      messageNotice: (key, text) => {
        if (!noticeKeys.has(key)) notices.push(text)
        noticeKeys.add(key)
        return true
      },
      fetch: async (url, init) => {
        if (mode === 'quote refused' && String(url).includes('/messages/by-client-id/')) return Response.json({}, { status: 403 })
        if (mode === 'lookup') throw new Error('The operation timed out.')
        if (init?.method === 'POST') {
          writes.push(JSON.parse(String(init.body)))
          if (mode === 'offline') throw new DOMException('The operation timed out.', 'TimeoutError')
        }
        const r = await fetch(url, init)
        if (mode === 'lost response' && init?.method === 'POST') {
          await r.text()
          throw new DOMException('The operation timed out.', 'TimeoutError')
        }
        return r
      },
    })
    cleanup.push(() => client.stop())
    const request = client.request.bind(client)
    const sender = new ConnectorSay({ request, ids: new OnsenIds({ request }), log, agent: 'adam', spool: m => client.spoolMessage(m) })
    return { client, sender }
  }
  return { core, dir, logs, notices, writes, restart, set: (value: typeof mode) => { mode = value } }
}

for (const lost of [false, true]) for (const boot of [false, true]) {
  test(`message timeout, stored=${lost}, restart=${boot}: back off and deliver one copy`, async () => {
    const f = fixture()
    if (lost) f.set('lost response')
    const { client, sender } = f.restart()
    const r = await sender.say({ chat: 'onsen:77', sender: 'adam.reflex.1', text: 'report', turn_id: 'r1', replyTo: 'onsen:100', silent: true, fileIds: ['11'] })
    expect(receiptText(r)).toBe('Onsen 暫時沒回應，這一則已排入重送，不會重複')
    expect(r.spooled).toBeTruthy()
    expect(f.writes[0]).toMatchObject({ idem_key: r.spooled, body: 'report', reply_to_message_id: '100', turn_id: 'r1', urgency: 'silent', attachment_file_ids: ['11'] })
    expect(client.pendingBytes()).toBeGreaterThan(0)
    expect(f.core.connector.length).toBe(lost ? 1 : 0)
    const resumed = boot ? f.restart().client : client
    await resumed.syncNow()
    expect(f.writes).toHaveLength(1)
    await resumed.syncNow(true)
    await resumed.syncNow()
    expect(f.writes).toHaveLength(2)
    f.set('online')
    await Promise.all([resumed.syncNow(true), resumed.syncNow(true)])
    await f.restart().client.syncNow(true)
    expect(f.writes).toEqual(Array(3).fill(f.writes[0]))
    expect(f.core.connector).toHaveLength(1)
    expect(resumed.stats.duplicates).toBe(lost ? 1 : 0)
    expect(resumed.pendingBytes()).toBe(0)
    expect(f.notices).toEqual([])
  })
}

test('a cold conversation lookup can time out before the first POST', async () => {
  const f = fixture()
  const id = f.core.heard('adam', '1828', 7, 'question')
  f.set('lookup')
  const r = await f.restart().sender.say({ chat: '1828', sender: 'main', text: 'answer', replyTo: '7' })
  expect(receiptText(r)).toBe(QUEUED)
  f.set('online')
  await f.restart().client.syncNow(true)
  expect(f.writes).toHaveLength(1)
  expect(f.writes[0]).toMatchObject({ conversation_id: f.core.conv('1828'), idem_key: r.spooled, reply_to_message_id: String(id) })
})

test('a permanent 403 looking up the quote after a conversation timeout sends an unquoted reply', async () => {
  const f = fixture()
  f.core.heard('adam', '1828', 7, 'question')
  f.set('lookup')
  const r = await f.restart().sender.say({ chat: '1828', sender: 'main', text: 'answer', replyTo: '7' })
  f.set('quote refused')
  const { client } = f.restart()
  await client.syncNow(true)
  expect(f.logs.some(l => l.includes('reply_to lookup failed'))).toBe(true)
  expect(f.writes).toHaveLength(1)
  expect(f.writes[0]).toMatchObject({ body: 'answer', conversation_id: f.core.conv('1828'), idem_key: r.spooled })
  expect(f.writes[0].reply_to_message_id).toBeUndefined()
  expect(f.core.connector).toHaveLength(1)
  expect(client.pendingBytes()).toBe(0)
})

function editQueued(dir: string, idem: string, edit: (m: any) => void) {
  const path = join(dir, 'scheduled-results.json')
  const ledger = JSON.parse(readFileSync(path, 'utf8'))
  edit(ledger['message:' + idem].outbound)
  writeFileSync(path, JSON.stringify(ledger))
}

test('a delayed push warns main once across restarts and keeps retrying', async () => {
  const f = fixture()
  const r = await f.restart().sender.say({ chat: 'member:joey', sender: 'router', text: 'private report', idemKey: 'push-1' })
  expect(r.spooled).toBe('push-1')
  editQueued(f.dir, 'push-1', m => { m.queued -= 301000 })
  await f.restart().client.syncNow()
  await f.restart().client.syncNow(true)
  f.set('online')
  await f.restart().client.syncNow(true)
  expect(f.notices).toHaveLength(1)
  expect(f.notices[0]).toContain('push-1')
  expect(f.logs.filter(l => l.includes('超過 5 分鐘'))).toHaveLength(1)
  expect(f.logs.join('')).not.toContain('private report')
  expect(f.core.connector).toHaveLength(1)
})

test('definite refusal fails immediately or stops a queued timeout, without a second notice', async () => {
  const f = fixture()
  const { sender, client } = f.restart()
  f.set('online')
  const ask = { chat: 'onsen:77', sender: 'main', text: 'refused' }
  f.core.st.messageStatus = () => 403
  await expect(sender.say(ask)).rejects.toThrow('Onsen 沒收下')
  expect(client.pendingBytes()).toBe(0)
  f.core.st.messageStatus = () => 408
  expect(receiptText(await sender.say(ask))).toBe(QUEUED)
  f.core.st.messageStatus = () => 422
  await client.syncNow(true)
  await f.restart().client.syncNow(true)
  expect(f.notices).toHaveLength(1)
  expect(f.notices[0]).toContain('422')
  expect(f.writes).toHaveLength(3)
  expect(client.pendingBytes()).toBe(0)
})

test('a 422 after the five-minute notice wakes main separately with the undelivered text and archive path', async () => {
  const f = fixture()
  const text = 'private report ' + '🍵'.repeat(600)
  await f.restart().sender.say({ chat: 'member:joey', sender: 'router', text, idemKey: 'push-2' })
  editQueued(f.dir, 'push-2', m => { m.queued -= 301000 })
  await f.restart().client.syncNow(true)
  expect(f.notices).toHaveLength(1)
  expect(f.notices[0]).toContain('超過 5 分鐘')
  f.set('online')
  f.core.st.messageStatus = () => 422
  const { client } = f.restart()
  await client.syncNow(true)
  await f.restart().client.syncNow(true)
  expect(f.notices).toHaveLength(2)
  const refusal = f.notices[1]!
  for (const part of ['HTTP 422', '未送達', '請重新傳送', 'private report 🍵', client.rejected]) expect(refusal).toContain(part)
  expect(refusal.endsWith('🍵…')).toBe(true)
  expect(refusal).not.toContain(text)
  expect(JSON.parse(readFileSync(client.rejected, 'utf8')).line.r.body).toBe(text)
  expect(f.logs.join('')).not.toContain('private report')
  expect(f.core.connector).toHaveLength(0)
  expect(client.pendingBytes()).toBe(0)
})

test('a late first POST freezes the UTC prefix before a lost response and restart', async () => {
  const f = fixture()
  f.core.heard('adam', '1828', 7, 'question')
  f.set('lookup')
  await f.restart().sender.say({ chat: '1828', sender: 'main', text: 'answer', idemKey: 'late', replyTo: '7' })
  expect(f.writes).toHaveLength(0)
  const sent = new Date(Date.now() - 65_000).toISOString()
  editQueued(f.dir, 'late', m => { m.body.sent_at = sent })
  f.set('lost response')
  await f.restart().client.syncNow(true)
  f.set('online')
  await f.restart().client.syncNow(true)
  expect(f.writes).toHaveLength(2)
  expect(f.writes[0]).toMatchObject({ body: `（延遲送達，原本 ${sent.slice(11, 16)}Z）answer`, idem_key: 'late', sent_at: sent })
  expect(f.writes[1]).toEqual(f.writes[0])
  expect(f.core.connector).toHaveLength(1)
})

for (const stored of [false, true]) test(`late retry after an ambiguous POST preserves text and silent metadata, stored=${stored}`, async () => {
  const f = fixture()
  if (stored) f.set('lost response')
  await f.restart().sender.say({ chat: 'member:joey', sender: 'router', text: 'report', idemKey: 'ambiguous', silent: true })
  editQueued(f.dir, 'ambiguous', m => { m.body.sent_at = new Date(Date.now() - 65_000).toISOString() })
  f.set('lost response')
  await f.restart().client.syncNow(true)
  f.set('online')
  await f.restart().client.syncNow(true)
  expect(f.writes).toHaveLength(3)
  expect(f.writes[1]).toMatchObject({ idem_key: 'ambiguous', body: f.writes[0].body, meta: { silent: true } })
  expect(f.writes[1].meta.delayed_seconds).toBeGreaterThanOrEqual(65)
  expect(f.writes[2]).toEqual(f.writes[1])
  expect(f.core.connector).toHaveLength(1)
  expect(f.core.connector[0]!.body.body).toBe('report')
  if (!stored) expect(f.core.connector[0]!.body.meta).toEqual(f.writes[1].meta)
})

test('a chat retries in sent order across backoff and concurrent syncs while other chats progress', async () => {
  const f = fixture()
  const { sender } = f.restart()
  for (const text of ['second', 'first', 'other']) {
    await sender.say({ chat: text === 'other' ? 'onsen:88' : 'onsen:77', sender: 'main', text, idemKey: text })
  }
  // The older send timed out last. The later one is due first.
  editQueued(f.dir, 'first', m => {
    m.body.sent_at = new Date(Date.now() - 10_000).toISOString()
    m.next = Date.now() + 60_000
  })
  editQueued(f.dir, 'second', m => { m.next = 0; m.queued -= 301_000 })
  editQueued(f.dir, 'other', m => { m.next = 0 })
  f.writes.length = 0
  f.set('online')
  const { client } = f.restart()
  await client.syncNow()
  expect(f.writes.map(w => w.body)).toEqual(['other'])
  expect(f.notices).toHaveLength(1)
  expect(f.notices[0]).toContain('second')
  f.core.st.messageStatus = () => 503
  await Promise.all([client.syncNow(true), client.syncNow(true)])
  expect(f.writes.map(w => w.body)).toEqual(['other', 'first'])
  f.core.st.messageStatus = undefined
  const resumed = f.restart().client
  const send = resumed.cfg.fetch!
  let active = 0, peak = 0
  resumed.cfg.fetch = async (url, init) => {
    peak = Math.max(peak, ++active)
    try { return await send(url, init) } finally { active-- }
  }
  await Promise.all([resumed.syncNow(true), resumed.syncNow(true)])
  expect(peak).toBe(1)
  expect(f.core.connector.map(c => c.body.body)).toEqual(['other', 'first', 'second'])
  expect(resumed.pendingBytes()).toBe(0)
})
