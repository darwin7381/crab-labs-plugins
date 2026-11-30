import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startBotApiMock } from './test-fixtures/tg-bot-api-mock.ts'
import { startOnsenStandin } from './test-fixtures/onsen-standin.ts'
import { startTgDaemon, until, type TgDaemon } from './test-fixtures/tg-daemon.ts'
import { ipv4Handoff } from './test-fixtures/ipv4-handoff.ts'

test('30 seconds offline: every failed send is logged and the first reply after reconnect succeeds in each daemon', async () => {
  const root = mkdtempSync(join(tmpdir(), 'net-recover-'))
  const chat = '1234'
  const onsenAt = (port = 0) => {
    const fake = startOnsenStandin({ 'test-member': 'adam' }, port)
    fake.heard('adam', chat, 42, 'fixture')
    return fake
  }
  const btccAt = (port = 0) => Bun.serve({ hostname: '127.0.0.1', port, fetch: () => Response.json({ mail: [] }) })
  let telegram = startBotApiMock({}, { pollHoldMs: 100 }), onsen = onsenAt(), btcc = btccAt()
  const ports = { telegram: Number(new URL(telegram.url).port), onsen: onsen.port, btcc: btcc.port! }
  const env = { GENESIS_LANES: '0', ONSEN_RECORD: '0', ONSEN_BRIDGE_WAIT_MS: '0', ONSEN_BRIDGE_RETRY_MS: '10',
    GIT_ALLOW_PROTOCOL: 'file', ONSEN_PEER_LOOKUP: '0', ONSEN_REGISTRY_CLI: '0', SYSTEM_ALERT_FORWARD: '1', ONSEN_OWNER: 'joey',
    ONSEN_BASE: `http://127.0.0.1:${ports.onsen}/api/onsen`, BTCC_API_BASE: `http://127.0.0.1:${ports.btcc}`, TMPDIR: root }
  const daemons: TgDaemon[] = []
  const start = async (name: string, extra: Record<string, string> = {}) => {
    const d = await startTgDaemon(telegram, join(root, name), Number(chat), { ...env, ...extra }, undefined, join(import.meta.dir, 'test-fixtures/item-daemon.ts'))
    daemons.push(d)
    return d
  }
  const pid = (d: TgDaemon) => fetch(`http://127.0.0.1:${d.port}/healthz`).then(r => r.json()).then(h => h.pid)
  const reply = (d: TgDaemon, text: string) => d.call('reply', { chat_id: chat, text, format: 'text' })
  const warn = (d: TgDaemon, tool: string, dest = chat) => d.log().split('\n')
    .filter(line => line.includes('[warn]') && line.includes(` tool=${tool} chat=${dest} `) && line.includes(' error='))
  const alert = (d: TgDaemon) => fetch(`http://127.0.0.1:${d.port}/v1/logs`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes: [
      { key: 'event.name', value: { stringValue: 'api_error' } }, { key: 'error', value: { stringValue: 'fixture offline' } },
    ] }] }] }] }) })
  try {
    const roamer = await start('roamer', { ROAMER_MODE: '1' }), connector = await start('connector')
    const inbox = await start('inbox', { CHANNEL_INBOX_ONLY: '1', ONSEN_PULL: '*', ONSEN_PULL_WAIT_S: '1', ONSEN_PULL_BACKOFF_MS: '250' })
    const pids = await Promise.all(daemons.map(pid))
    for (const d of [roamer, connector]) expect((await reply(d, 'before')).isError).toBe(false)
    expect((await inbox.call('mailbox_list', {})).isError).toBe(false)
    expect(await until(() => onsen.seen.some(r => r.path === '/inbox'))).toBe(true)
    await Promise.all([telegram.stop(), onsen.stop(), btcc.stop(true)])
    const down = performance.now()
    for (let i = 0; i < 3; i++) {
      if (i) await Bun.sleep(9_000)
      for (const d of [roamer, connector]) {
        expect((await reply(d, 'offline')).isError).toBe(true)
        expect(warn(d, 'reply')).toHaveLength(i + 1)
        expect((await d.call('edit_message', { chat_id: chat, message_id: d === connector ? 'onsen:42' : '42', text: 'edit', format: 'text' })).isError).toBe(true)
        expect(warn(d, 'edit_message')).toHaveLength(i + 1)
      }
      expect((await inbox.call('mailbox_list', {})).isError).toBe(true)
    }
    for (const d of [roamer, connector]) expect((await alert(d)).ok).toBe(true)
    expect(await until(() => warn(roamer, 'system-alert').length === 1 && warn(connector, 'push', 'member:joey').length === 1)).toBe(true)
    // Each connector reply makes two idempotent writes (one short retry); edits make one PUT.
    expect(warn(connector, 'onsen.POST').filter(l => l.includes('/v1/messages '))).toHaveLength(6)
    expect(warn(connector, 'onsen.PUT').filter(l => l.includes('/v1/messages/42 '))).toHaveLength(3)
    for (const [d, port] of [[connector, ports.onsen], [roamer, ports.telegram], [inbox, ports.btcc], [inbox, ports.onsen]] as const) {
      expect(d.log()).toContain(`http pool reset origin=http://127.0.0.1:${port} failures=3`)
    }
    await Bun.sleep(Math.max(0, 30_000 - (performance.now() - down)))
    telegram = startBotApiMock({}, { port: ports.telegram, pollHoldMs: 100 })
    onsen = onsenAt(ports.onsen)
    btcc = btccAt(ports.btcc)
    for (const d of [roamer, connector]) expect((await reply(d, 'first after reconnect')).isError).toBe(false)
    expect(telegram.of('sendMessage').filter(c => c.body.text === 'first after reconnect')).toHaveLength(1)
    expect(onsen.connector.filter(c => c.body.body === 'first after reconnect')).toHaveLength(1)
    expect((await inbox.call('mailbox_list', {})).isError).toBe(false)
    expect(await until(() => onsen.seen.some(r => r.path === '/inbox'))).toBe(true)
    expect(await Promise.all(daemons.map(pid))).toEqual(pids)
  } finally {
    await Promise.all(daemons.map(d => d.stop()))
    await Promise.all([telegram.stop(), onsen.stop(), btcc.stop(true)])
  }
}, 90_000)

test('IPv4 handoff during accepted edits and an inbox long poll: deadlines, warnings and first reply on fresh sockets', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lease-daemon-')), chat = '1234'
  const telegram = startBotApiMock(), onsen = startOnsenStandin({ 'test-member': 'adam' })
  const proxy = await ipv4Handoff(onsen.port), base = proxy.url + '/api/onsen'
  const release = Promise.withResolvers<void>()
  onsen.st.afterEdit = () => release.promise
  onsen.heard('adam', chat, 42, 'fixture')
  const daemons: TgDaemon[] = []
  const start = async (name: string, extra: Record<string, string>) => {
    const d = await startTgDaemon(telegram, join(root, name), Number(chat), {
      GENESIS_LANES: '0', ONSEN_RECORD: '0', ONSEN_BASE: base, ONSEN_BRIDGE_WAIT_MS: '0',
      ONSEN_PEER_LOOKUP: '0', ONSEN_REGISTRY_CLI: '0', GIT_ALLOW_PROTOCOL: 'file', TMPDIR: root, ...extra,
    }, undefined, join(import.meta.dir, 'test-fixtures/item-daemon.ts'))
    daemons.push(d)
    return d
  }
  const pid = (d: TgDaemon) => fetch('http://127.0.0.1:' + d.port + '/healthz').then(r => r.json()).then(h => h.pid)
  try {
    const connector = await start('connector', {})
    const inbox = await start('inbox', { CHANNEL_INBOX_ONLY: '1', ONSEN_PULL: '*', ONSEN_PULL_WAIT_S: '1', ONSEN_PULL_BACKOFF_MS: '250' })
    const pids = await Promise.all(daemons.map(pid))
    await connector.client()
    expect(await until(() => onsen.seen.filter(r => r.path === '/inbox').length >= 2)).toBe(true)
    const texts = ['edit one', 'edit two', 'edit three']
    const edits = Promise.all(texts.map(text => connector.call('edit_message', { chat_id: chat, message_id: 'onsen:42', text })))
    expect(await until(() => onsen.connector.length === texts.length, 3000)).toBe(true)
    expect(proxy.changeLease()).toBeGreaterThanOrEqual(4)
    release.resolve() // Onsen applied the edits. Only their answers disappear.
    const fresh = await fetch(base + '/v1/conversations/by-chat/' + chat, {
      headers: { authorization: 'Bearer test-member' }, signal: AbortSignal.timeout(2000),
    })
    expect(fresh.status).toBe(200)
    await fresh.text()
    expect((await edits).map(r => r.isError)).toEqual([true, true, true])
    const warnings = connector.log().split('\n').filter(l => l.includes('[warn]') && l.includes('chat=1234') && l.includes('error='))
    expect(warnings.filter(l => l.includes(' tool=edit_message '))).toHaveLength(3)
    expect(warnings.filter(l => l.includes(' tool=onsen.PUT '))).toHaveLength(3)
    expect(connector.log()).toContain('http pool reset origin=' + proxy.url + ' failures=3')
    const reply = await connector.call('reply', { chat_id: chat, text: 'first on new lease', format: 'text' })
    expect(reply.isError).toBe(false)
    expect(onsen.connector.filter(c => c.kind === 'edit').map(c => c.body.text).sort()).toEqual(texts.sort())
    expect(onsen.connector.filter(c => c.kind === 'message').map(c => c.body.body)).toEqual(['first on new lease'])
    // The inbox's own in-flight GET must time out and poll again on its own pool.
    expect(await until(() => inbox.log().includes('answers again'), 25_000)).toBe(true)
    expect(await Promise.all(daemons.map(pid))).toEqual(pids)
  } finally {
    release.resolve()
    await Promise.all(daemons.map(d => d.stop()))
    await proxy.stop()
    await Promise.all([onsen.stop(), telegram.stop()])
    rmSync(root, { recursive: true, force: true })
  }
}, 55_000)
