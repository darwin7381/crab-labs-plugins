import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { freePort, until } from './test-fixtures/tg-daemon.ts'
import { fixtureProcesses } from './test-fixtures/fixture-process.ts'

const fixtures = fixtureProcesses(afterEach)

const mesh = 'mesh_' + 'm'.repeat(32)
const bench = 'mesh_' + 'b'.repeat(32)
const rotated = 'mesh_' + 'r'.repeat(32)
const loopbackToken = 'local-test-'.repeat(4)

function standIn() {
  const headers = new Map<string, Headers>()
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    const path = new URL(req.url).pathname
    headers.set(path, new Headers(req.headers))
    if (path.endsWith('/inbox')) {
      await Bun.sleep(50)
      return Response.json({ last_seq: 0, acked_seq: 0, items: [] })
    }
    if (path.endsWith('/list')) return Response.json({ mail: [] })
    if (path.endsWith('/due')) return Response.json({ due: [] })
    if (path.endsWith('/posts')) return Response.json({ id: 1 })
    if (path.endsWith('/inject')) return Response.json({ injected: true })
    return Response.json({})
  } })
  return { server, headers, base: server.url.origin }
}

test.each([
  { mode: 'named, Onsen mail and feed', named: true, onsenMail: true },
  { mode: 'named, BTCC mail and legacy Fleet Core feed', named: true, onsenMail: false },
  { mode: 'unset, Onsen mail and feed', named: false, onsenMail: true },
  { mode: 'unset, BTCC mail and legacy Fleet Core feed', named: false, onsenMail: false },
  { mode: 'named, Onsen mail and legacy feed without a BTCC base', named: true, onsenMail: true, btccConfigured: false, onsenFeed: false },
])('$mode', async ({ named, onsenMail, btccConfigured = true, onsenFeed = onsenMail }) => {
  const root = mkdtempSync(join(tmpdir(), 'bench-cred-'))
  const state = join(root, 'state'), tokens = join(root, 'tokens'), file = join(root, 'bench-token')
  for (const dir of [state, tokens]) mkdirSync(dir)
  writeFileSync(join(state, 'mesh-credential'), mesh + '\n')
  writeFileSync(file, bench + '\n')
  writeFileSync(join(root, 'machine-config'), '')
  const inbox = standIn(), gateway = standIn()
  const port = await freePort()
  writeFileSync(join(tokens, String(port)), loopbackToken)
  // Exercise both a mounted Fleet Core and identical Core/BTCC bases, with the inbox on another port.
  const fleetPath = onsenMail && btccConfigured ? '/fleet' : ''
  const fleet = gateway.base + fleetPath, onsen = inbox.base + '/api/onsen'
  writeFileSync(join(root, 'registry.json'), JSON.stringify({
    peer: { url: inbox.base + '/api/onsen-peer/inject' },
    relay: { url: fleet + '/relay/inject' },
    mailbox: { url: gateway.base + '/api/mesh/mailbox/mailbox/inject' },
  }))
  const proc = fixtures.spawn([join(import.meta.dir, '..', 'agent-inbox', 'server.ts')], {
    cwd: import.meta.dir,
    env: {
      PATH: process.env.PATH, HOME: root, TMPDIR: root, GIT_ALLOW_PROTOCOL: '', CRAB_LABS_PLUGINS_ENV: join(root, 'machine-config'),
      TELEGRAM_HTTP_PORT: String(port), TELEGRAM_STATE_DIR: state, MCP_TOKEN_DIR: tokens, AGENT_WORKSPACE_DIR: root,
      AGENT_INBOX_SELF: 'fixture', AGENT_INBOX_REGISTRY: join(root, 'registry.json'), GENESIS_LANES: '1', ONSEN_PULL: 'fixture',
      ONSEN_BASE: onsen + '/', FLEET_CORE_BASE: fleet + '/', ...(btccConfigured ? { BTCC_API_BASE: gateway.base } : {}),
      MAIL_ONSEN: onsenMail ? '1' : '0', FEED_ONSEN: onsenFeed ? '1' : '0',
      ...(named ? { ONSEN_CREDENTIAL_FILE: file } : {}),
    },
  })
  const post = async (route: string, body: unknown = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}/lanes/${route}`, { method: 'POST',
      headers: { Authorization: `Bearer ${loopbackToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    expect(r.status).toBe(200)
    return r.json()
  }
  try {
    expect(await until(() => inbox.headers.has('/api/onsen/inbox'), 10000)).toBe(true)
    const fileAuth = `Bearer ${named ? bench : mesh}`, meshAuth = `Bearer ${mesh}`
    const mailPath = onsenMail ? fleetPath + '/api/onsen/mail' : '/api/mesh/mail'
    const mailAuth = onsenMail ? fileAuth : meshAuth
    const feedPath = fleetPath + (onsenFeed ? '/api/onsen/feed/posts' : '/api/feed/posts')
    const pull = inbox.headers.get('/api/onsen/inbox')!
    expect(pull.get('authorization')).toBe(fileAuth)
    expect(pull.get('user-agent')).toBe('onsen-telegram/fixture')

    await post('mail-tool', { name: 'mailbox_list', args: {}, lane: 'fixture.mail.1' })
    expect(await post('mail-waiting')).toEqual({ ok: true, items: [] })
    expect(await post('send', { line: 'feed', title: 'Fixture', text: 'Local post', touches: ['fixture'] })).toMatchObject({ delivered: true })
    expect(await post('scheduler', { action: 'ack', run_id: 7 })).toMatchObject({ ok: btccConfigured })
    // Waiting cards now come from /list. The independent due sweep still signs /due.
    expect(await until(() => gateway.headers.has(mailPath + '/due'), 20_000)).toBe(true)
    for (const [path, auth] of [[mailPath + '/list', mailAuth], [mailPath + '/due', mailAuth], [feedPath, fileAuth]]) {
      const headers = gateway.headers.get(path)
      expect(headers?.get('authorization')).toBe(auth)
      expect(headers?.get('user-agent')).toBe('agent-inbox/fixture')
      expect(headers?.get('content-type')).toBe('application/json')
    }
    expect(gateway.headers.get('/api/scheduler/runs/7/ack')?.get('authorization')).toBe(btccConfigured ? meshAuth : undefined)

    for (const to of ['peer', 'relay', 'mailbox']) await post('send', { to, text: 'Local fixture' })
    expect(inbox.headers.get('/api/onsen-peer/inject')?.get('authorization')).toBe(meshAuth)
    expect(gateway.headers.get(fleetPath + '/relay/inject')?.get('authorization')).toBe(fileAuth)
    expect(gateway.headers.get('/api/mesh/mailbox/mailbox/inject')?.get('authorization')).toBe(meshAuth)
    expect(gateway.headers.get('/api/comms/log')?.get('authorization')).toBe(btccConfigured ? meshAuth : undefined)

    if (named && onsenMail && btccConfigured) {
      writeFileSync(file, rotated + '\n')
      const later = new Date(Date.now() + 2000)
      utimesSync(file, later, later)
      expect(await post('mail-waiting')).toMatchObject({ ok: true })
      expect(gateway.headers.get(mailPath + '/list')?.get('authorization')).toBe(`Bearer ${rotated}`)
      rmSync(file)
      expect(await post('mail-waiting')).toMatchObject({ ok: true })
      expect(gateway.headers.get(mailPath + '/list')?.get('authorization')).toBeNull()
      writeFileSync(file, 'malformed')
      expect(await post('mail-waiting')).toMatchObject({ ok: true })
      expect(gateway.headers.get(mailPath + '/list')?.get('authorization')).toBeNull()
    }
  } finally {
    await fixtures.stop(proc)
    inbox.server.stop(true)
    gateway.server.stop(true)
    rmSync(root, { recursive: true, force: true })
  }
}, 30000)
