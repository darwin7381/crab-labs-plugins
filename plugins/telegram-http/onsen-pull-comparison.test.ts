import { afterEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { fixtureProcesses } from './test-fixtures/fixture-process.ts'
import { freePort, until } from './test-fixtures/tg-daemon.ts'
import { startOnsenStandin } from './test-fixtures/onsen-standin.ts'

const fixtures = fixtureProcesses(afterEach)
const release = 'b92b4b4d7d06ef87b88ea60c0d44c711da967500'
const member = 'adam', chat = '1828', sid = 'a8524a98-c186-401d-8e4d-0a1000000001'
const headers = { authorization: 'Bearer test-loopback', 'content-type': 'application/json' }

function releasePlugin(root: string) {
  const path = 'plugins/telegram-http'
  const archive = execFileSync('git', ['archive', release, path], { cwd: resolve(import.meta.dir, '../..'), maxBuffer: 32 * 1024 * 1024 })
  execFileSync('tar', ['-x', '-C', root], { input: archive })
  const plugin = join(root, path)
  const modules = require.resolve.paths('@modelcontextprotocol/sdk')?.find(dir => existsSync(join(dir, '@modelcontextprotocol/sdk/package.json')))
  if (!modules) throw new Error('Install the telegram-http dependencies before running the pull comparison')
  symlinkSync(modules, join(plugin, 'node_modules'), 'dir')
  return plugin
}

// Normalize only clock readings and generated delivery/operation IDs. Sender, payload, multiplicity,
// order within each rail, application IDs, methods, paths and the idempotency-key relationships survive.
function stableTrace(trace: unknown) {
  const ids = new Map<string, string>()
  return JSON.parse(JSON.stringify(trace, (_key, value) => typeof value === 'string' ? value
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, '<time>')
    .replace(/\bm-[0-9a-z]+-[0-9a-z]+\b|\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/g, key => {
      if (key === sid) return sid
      if (!ids.has(key)) ids.set(key, 'id-' + ids.size)
      return ids.get(key)!
    }) : value))
}

async function replay(plugin: string, root: string, sentAt: string) {
  const onsen = startOnsenStandin({ 'test-member': member })
  const conversation = onsen.conv(chat)
  const base = 'http://127.0.0.1:' + onsen.port
  const [tgPort, inboxPort] = [await freePort(), await freePort()]
  const ws = join(root, 'ws'), tokens = join(root, 'tok'), lanes = join(ws, '.lanes'), pane = join(root, 'pane-input')
  for (const d of [lanes, tokens, join(root, 'home')]) mkdirSync(d, { recursive: true })
  writeFileSync(join(lanes, 'router.json'), JSON.stringify({ version: 1, alert_senders: [], rules: [{ id: 'comparison-main', match: {}, to: 'main' }] }))
  const sessions = join(root, 'home', '.claude', 'sessions')
  mkdirSync(sessions, { recursive: true })
  writeFileSync(join(sessions, process.pid + '.json'), JSON.stringify({ pid: process.pid, sessionId: sid, cwd: ws,
    kind: 'interactive', entrypoint: 'cli', status: 'idle', statusUpdatedAt: Date.now() }))
  writeFileSync(join(lanes, 'main-expected'), sid)
  writeFileSync(pane, '')
  const clients: Client[] = [], procs: ReturnType<typeof Bun.spawn>[] = []
  const channels: { rail: string; params: any }[] = []
  const post = async (port: number, path: string, data: object) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers, body: JSON.stringify(data) })
    expect(res.status).toBe(200)
    return res.json()
  }
  const hook = (event: string, fields = {}) => post(tgPort, '/lanes/main-event', { event, pid: process.pid, session_id: sid, ...fields })
  async function boot(inbox: boolean) {
    const port = inbox ? inboxPort : tgPort, stateDir = join(ws, inbox ? '.agent-inbox-state' : '.telegram-state')
    mkdirSync(stateDir)
    writeFileSync(join(tokens, String(port)), 'test-loopback')
    if (!inbox) writeFileSync(join(stateDir, 'access.json'), JSON.stringify({ dmPolicy: 'allowlist', allowFrom: [chat], groups: {}, pending: {} }))
    procs.push(fixtures.spawn(['--preload', join(plugin, 'test-fixtures/item-daemon.ts'),
      '--preload', join(plugin, 'test-fixtures/main-peer.ts'), '--preload', join(import.meta.dir, 'test-fixtures/pull-comparison-pane.ts'), join(plugin, 'server.ts')], {
      cwd: plugin, env: { PATH: process.env.PATH, HOME: join(root, 'home'), TMPDIR: root, GIT_ALLOW_PROTOCOL: 'file',
        CRAB_LABS_PLUGINS_ENV: join(root, 'empty-config'), TEST_MAIN_PID: String(process.pid), COMPARISON_PLUGIN: plugin, COMPARISON_PANE: pane,
        AGENT_INBOX_SELF: member, AGENT_WORKSPACE_DIR: ws, TELEGRAM_HTTP_PORT: String(port), TELEGRAM_STATE_DIR: stateDir,
        CHANNEL_INBOX_ONLY: inbox ? '1' : '0', CHANNEL_BOT_TMUX_SESSION: 'comparison-pane', GENESIS_LANES: '1', LANES_AGENT: member,
        LANES_TG_PORT: String(tgPort), LANES_INBOX_PORT: String(inboxPort), LANES_DIR: lanes, MCP_TOKEN_DIR: tokens,
        LANES_CLAUDE_BIN: join(plugin, 'test-fixtures/no-claude.sh'), ONSEN_BASE: base + '/api/onsen', FLEET_CORE_BASE: base,
        ONSEN_RECORD: '1', ONSEN_PULL: member, ONSEN_TAKE: 'lab-relay', ONSEN_INBOUND: member, ONSEN_PULL_WAIT_S: '1',
        ONSEN_REGISTRY_CLI: '0', ONSEN_PEER_LOOKUP: '0', HUB_SYNC: '0', USAGE_WALL_READ: '0', MCP_READY_DELAY_MS: '100' },
    }))
    const url = 'http://127.0.0.1:' + port
    expect(await until(() => fetch(url + '/healthz').then(r => r.ok).catch(() => false), 10000)).toBe(true)
    const client = new Client({ name: 'pull-comparison', version: '1' }, { capabilities: {} })
    clients.push(client)
    client.fallbackNotificationHandler = async n => {
      if (n.method === 'notifications/claude/channel') channels.push({ rail: inbox ? 'inbox' : 'tg', params: n.params })
    }
    await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'), { requestInit: { headers } }))
    expect(await until(async () => (await (await fetch(url + '/healthz')).json()).sessions_with_open_sse === 1)).toBe(true)
  }
  try {
    await boot(false)
    await boot(true)
    expect((await hook('SessionStart', { source: 'startup' })).accepted).toBe(true)
    expect(await until(() => onsen.seen.some(q => q.path === '/inbox' && q.method === 'GET'))).toBe(true)
    const initial = onsen.seen.length
    const words = ['comparison mail', 'comparison call', 'Joey comparison', '/clear', '/model sonnet']
    for (const [i, text] of words.entries()) {
      const id = String(1100 + i)
      const seq = i < 2 ? onsen.put(member, i === 0 ? 'peer_mail' : 'peer_call', {
        text, line: i === 0 ? 'mail' : 'call', logged: true, msg_id: Number(id),
      }, 'msg:' + id) : onsen.put(member, 'person_message', { from: 'joey', via: 'telegram', message_id: id,
        conversation_id: conversation, text, kind: i === 2 ? 'text' : 'command', sent_at: sentAt,
        client: { name: 'telegram', chat, msg_id: id, user: 'Joey', user_id: chat }, attachments: [] }, 'pm:' + id)
      if (i < 2) onsen.inbox.at(-1)!.sender = 'eve'
      expect(await until(() => onsen.inbox.find(row => row.seq === seq)?.acked === true), 'ACK for ' + text).toBe(true)
      if (i < 3) {
        expect(await until(() => channels.some(c => c.params.content.includes(text))), 'main notification for ' + text).toBe(true)
        const note = channels.find(c => c.params.content.includes(text))!
        await hook('UserPromptSubmit', { prompt_id: id, dids: note.params.meta.did.split(',') })
        await hook('Stop', { phase: 'final', prompt_id: id })
      }
    }
    const commands = readFileSync(pane, 'utf8').trim().split('\n')
    expect(commands).toEqual(words.slice(3))
    expect(channels).toHaveLength(3)
    expect(onsen.inbox.map(row => row.acked)).toEqual([true, true, true, true, true])
    expect(onsen.seen.some(q => /\/items(?:\/|$)/.test(q.path))).toBe(false)
    const deliveryFacts = () => onsen.seen.slice(initial).filter(q => q.path === '/deliveries/batch')
      .flatMap(q => q.body.items.map((fact: any) => ({ method: q.method, path: q.path, member: q.who, fact })))
    expect(await until(() => deliveryFacts().filter(e => e.fact.state === 'turn_end').length === 3)).toBe(true)
    const writes = onsen.seen.slice(initial).filter(q => q.method !== 'GET')
    const onWire = (q: typeof writes[number]) => ({ method: q.method, path: q.path, member: q.who, body: q.body, idem: q.headers['idempotency-key'] })
    const acks = writes.filter(q => q.path === '/inbox/ack').map(onWire)
    const control = writes.filter(q => !['/inbox/ack', '/status/batch', '/deliveries/batch'].includes(q.path)).map(onWire)
    // Independent messages can share a batch. Preserve the state sequence and full facts for each message.
    const deliveries = deliveryFacts().sort((a, b) => a.fact.client_msg_id.localeCompare(b.fact.client_msg_id))
    expect(deliveries.map(e => e.fact.state)).toEqual(['delivered', 'in_session', 'seen', 'turn_end', 'delivered', 'turn_end', 'delivered', 'turn_end'])
    expect(acks.map(q => q.body.upto)).toEqual([1, 2, 3, 4, 5])
    expect(JSON.stringify(control)).toContain('/model sonnet')
    expect(JSON.stringify(control)).toContain('/clear')
    return stableTrace({ channels, commands, acks, control, deliveries })
  } finally {
    await Promise.allSettled(clients.map(c => c.close()))
    await Promise.all(procs.map(p => fixtures.stop(p)))
    onsen.stop()
  }
}

test('a pull member delivers mail, a Call, Joey, /clear and /model as in 1.59.54', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pull-comparison-'))
  const sentAt = new Date().toISOString()
  try {
    const expected = await replay(releasePlugin(root), join(root, 'release'), sentAt)
    const actual = await replay(import.meta.dir, join(root, 'working'), sentAt)
    expect(actual).toEqual(expected)
  } finally { rmSync(root, { recursive: true, force: true }) }
}, 85000)
