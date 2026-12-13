import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { LANE_TOOLS } from './lanes.ts'
import { osProcStart } from './onsen-status.ts'
import { startBotApiMock } from './test-fixtures/tg-bot-api-mock.ts'
import { startTgDaemon, until, type TgDaemon } from './test-fixtures/tg-daemon.ts'

function receipt(d: TgDaemon, session: string, message: any) {
  const projects = join(d.home, '.claude', 'projects', d.ws.replace(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(projects, { recursive: true })
  const meta = Object.entries(message.meta).map(([k, v]) => `${k}="${v}"`).join(' ')
  appendFileSync(join(projects, session + '.jsonl'), JSON.stringify({ type: 'queue-operation', operation: 'enqueue',
    content: `<channel source="telegram-http" ${meta}>\n${message.content}\n</channel>` }) + '\n')
}
function pending(d: TgDaemon) {
  return JSON.parse(readFileSync(join(d.stateDir, 'watch-keep.json'), 'utf8')).pending
}

function lab(lanes: boolean, extra: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'watch-keep-')), api = startBotApiMock()
  const messages: any[] = [], pid = process.pid
  let d: TgDaemon
  function listen(client: Client) {
    client.fallbackNotificationHandler = async n => {
      if (n.method === 'notifications/claude/channel') messages.push(n.params)
    }
  }
  async function boot(peer = pid) {
    d = await startTgDaemon(api, root, 111, { GENESIS_LANES: lanes ? '1' : '0', TEST_MAIN_PID: String(peer),
      TELEGRAM_STATE_DIR: join(root, 'daemon-state'), MCP_READY_DELAY_MS: '900', ONSEN_RECORD: '0',
      ONSEN_BASE: 'http://127.0.0.1:1', ONSEN_CREDENTIAL_FILE: join(root, 'unused'), ...extra },
      undefined, join(import.meta.dir, 'test-fixtures', 'main-peer.ts'))
    listen(await d.client())
    return d
  }
  const headers = () => ({ authorization: 'Bearer ' + readFileSync(join(root, 'tok', String(d.port)), 'utf8').trim(), 'content-type': 'application/json' })
  async function state() {
    const res = await fetch('http://127.0.0.1:' + d.port + '/lanes/state', { headers: headers() })
    expect(res.status).toBe(200)
    return await res.text()
  }
  async function hook(session_id: string, body: object) {
    const res = await fetch('http://127.0.0.1:' + d.port + '/lanes/main-event', {
      method: 'POST', headers: headers(), body: JSON.stringify({ ...body, pid, session_id }) })
    expect(res.status).toBe(200)
    return await res.json() as any
  }
  async function register(sessionId: string, source: string) {
    const dir = join(d.home, '.claude', 'sessions')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, pid + '.json'), JSON.stringify({ pid, sessionId, cwd: d.ws,
      kind: 'interactive', entrypoint: 'cli', status: 'idle', procStart: osProcStart(pid) }))
    if (source === 'startup') writeFileSync(join(d.ws, '.lanes', 'main-expected'), sessionId)
    const res = await hook(sessionId, { event: 'SessionStart', source })
    if (lanes) expect(res.accepted).toBe(true)
    if (source !== 'clear') await Bun.sleep(650) // client receiver attached before the stream is ready
  }
  return { boot, messages, register, hook, listen, state, async close() { await d?.stop(); api.stop(); rmSync(root, { recursive: true, force: true }) } }
}

test('lanes off waits for a late reconnect handler and retains the private result until its transcript receipt', async () => {
  const l = lab(false, { RECEIPT_GRACE_MS: '1500' }), next = new Client({ name: 'reconnecting-main', version: '0' })
  try {
    const d = await l.boot(), sid = randomUUID()
    await l.register(sid, 'startup')
    const command = 'while ! test -e go; do sleep 0.05; done; echo window-tail'
    const job = JSON.parse((await d.call('watch_keep', { name: '重接', command })).text)
    await (await d.client()).close()
    await Bun.sleep(150)
    const start = Date.now()
    await next.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + d.port + '/mcp')))
    writeFileSync(join(d.ws, 'go'), '')
    await Bun.sleep(650) // Claude Code attaches the receiver after the GET stream opens
    expect(pending(d)).toHaveLength(1)
    l.listen(next)
    expect(await until(() => l.messages.length === 1)).toBe(true)
    expect(Date.now() - start).toBeGreaterThanOrEqual(900)
    const first = l.messages[0]
    expect(first.content).toContain('window-tail')
    expect(pending(d)).toHaveLength(1) // a successful SSE write is insufficient
    expect(typeof first.meta.ts).toBe('string')
    expect(first.meta).toMatchObject({ message_id: job.id, chat_id: 'watch_keep' })
    receipt(d, sid, { ...first, meta: { ...first.meta, message_id: randomUUID() } })
    expect(await until(() => l.messages.length === 2, 5000)).toBe(true)
    expect(l.messages[1]).toEqual(first)
    expect(pending(d)).toHaveLength(1)
    receipt(d, sid, first)
    await next.close()
    await d.kill()
    const resumed = await l.boot()
    await l.register(sid, 'resume')
    expect(await until(() => pending(resumed).length === 0)).toBe(true)
    expect(l.messages).toHaveLength(2)
  } finally { await next.close(); await l.close() }
}, 20_000)

for (const lanes of [true, false]) {
  test('watch_keep denies subagents sharing the main MCP client, lanes ' + lanes, () => {
    const tool_name = 'mcp__plugin_telegram-http_telegram-http__watch_keep'
    const hooks = JSON.parse(readFileSync(join(import.meta.dir, 'hooks/hooks.json'), 'utf8')).hooks
    if (!lanes) expect(new RegExp(hooks.PreToolUse[0].matcher).test(tool_name)).toBe(true)
    const r = Bun.spawnSync(['python3', join(import.meta.dir, 'lanes-hooks/main-hook.py'), ...(lanes ? [] : ['--watch-restart'])], {
      env: { PATH: process.env.PATH, TELEGRAM_HTTP_PORT: '1' },
      stdin: Buffer.from(JSON.stringify({ hook_event_name: 'PreToolUse', agent_id: 'worker', tool_name })),
    })
    expect(JSON.parse(r.stdout.toString()).hookSpecificOutput.permissionDecision).toBe('deny')
  })

  test('watch_keep survives /clear, batches interruptions after SIGKILL and only relaunches opted-in watches, lanes ' + lanes, async () => {
    const l = lab(lanes)
    try {
      let d = await l.boot()
      const first = randomUUID(), second = randomUUID()
      await l.register(first, 'startup')
      expect((await (await d.client()).listTools()).tools.map(t => t.name)).toContain('watch_keep')
      const once = await d.call('watch_keep', { name: '只執行一次', command:
        'echo once >> attempts; seq 1 18; echo private-before-restart; touch written; sleep 60' })
      expect(once.isError).toBe(false)
      const wait = await d.call('watch_keep', { name: '等變化', wait: { who: 'adam', until: 'changed' } })
      expect(wait.isError).toBe(false)
      const command = 'echo started >> runs; while ! test -e release; do sleep 0.1; done; echo secret-result; echo ended >> ends; exit 5'
      const start = await d.call('watch_keep', { name: '報價更新', command, timeout: '2m', rerun_on_restart: true })
      expect(start.isError).toBe(false)
      const job = JSON.parse(start.text)
      const list = async () => JSON.parse((await d.call('watch_keep', { action: 'list' })).text)
      const runs = () => existsSync(join(d.ws, 'runs')) && readFileSync(join(d.ws, 'runs'), 'utf8')
      expect(await until(() => runs() === 'started\n' && existsSync(join(d.ws, 'written')))).toBe(true)
      await l.register(second, 'clear')
      expect(await list()).toEqual([JSON.parse(once.text), JSON.parse(wait.text), job])
      const view = await d.call('watch', { who: 'adam', detail: true, format: 'json' })
      expect(view.text).toContain('報價更新')
      expect(view.text).not.toContain('secret-result')
      expect(view.text).not.toContain(job.id)
      expect(runs()).toBe('started\n')
      expect(l.messages).toHaveLength(0)
      await d.kill()
      d = await l.boot()
      await l.register(second, 'resume')
      expect(await until(() => runs() === 'started\nstarted\n')).toBe(true)
      expect(await list()).toEqual([job])
      expect(await until(() => l.messages.some(m => m.content.includes('重新啟動：報價更新')))).toBe(true)
      expect(l.messages).toHaveLength(1)
      const summary = l.messages[0].content
      expect(summary).toContain('常駐程式重開，這支沒有重跑；要的話重新掛')
      expect(summary).toContain('「只執行一次」interrupted')
      expect(summary).toContain('「等變化」interrupted')
      expect(summary).toContain('17\n18\nprivate-before-restart')
      expect(summary).not.toContain('1\n2\n3\n')
      expect(readFileSync(join(d.ws, 'attempts'), 'utf8')).toBe('once\n')
      if (lanes) {
        // One inbound offer opens one turn. Accept the restart summary before the result.
        const prompt_id = randomUUID()
        await l.hook(second, { event: 'UserPromptSubmit', prompt_id, dids: [l.messages[0].meta.did] })
        await l.hook(second, { event: 'Stop', prompt_id, phase: 'final' })
      } else receipt(d, second, l.messages[0])
      writeFileSync(join(d.ws, 'release'), '')
      expect(await until(() => l.messages.some(m => m.content.includes('secret-result')), 10_000)).toBe(true)
      await Bun.sleep(400)
      expect(l.messages.filter(m => m.content.includes('重新啟動：報價更新'))).toHaveLength(1)
      expect(l.messages.filter(m => m.content.includes('interrupted'))).toHaveLength(1)
      const results = l.messages.filter(m => m.content.includes('secret-result'))
      expect(results).toHaveLength(1)
      expect(results[0].content).toContain('exit code 5')
      expect(results[0].meta).toMatchObject({ kind: 'watch_keep', no_reply: 'true' })
      if (!lanes) {
        receipt(d, second, results[0])
        expect(await until(() => pending(d).length === 0)).toBe(true)
      }
      expect(readFileSync(join(d.ws, 'ends'), 'utf8')).toBe('ended\n')
      expect(await list()).toEqual([])
      expect(d.log()).not.toContain('secret-result')
      if (lanes) expect(await l.state()).not.toContain('secret-result')
      expect(await (await fetch('http://127.0.0.1:' + d.port + '/healthz')).text()).not.toContain('secret-result')
    } finally { await l.close() }
  }, 30_000)

  test('watch_keep holds a completion while the main is disconnected and offers it once on the new stream, lanes ' + lanes, async () => {
    const l = lab(lanes), next = new Client({ name: 'new-main', version: '0' })
    try {
      const d = await l.boot(), sid = randomUUID()
      await l.register(sid, 'startup')
      const command = 'while ! test -e release; do sleep 0.1; done; echo private-tail; touch finished'
      expect((await d.call('watch_keep', { name: '等回來', command })).isError).toBe(false)
      await (await d.client()).close()
      await Bun.sleep(150)
      writeFileSync(join(d.ws, 'release'), '')
      expect(await until(() => existsSync(join(d.ws, 'finished')))).toBe(true)
      await Bun.sleep(500)
      expect(l.messages).toHaveLength(0)
      if (lanes) {
        const state = await l.state()
        expect(state).toContain('watch_keep')
        expect(state).not.toContain('private-tail')
      }
      l.listen(next)
      await next.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + d.port + '/mcp')))
      await l.register(sid, 'resume')
      expect(await until(() => l.messages.some(m => m.content.includes('private-tail')))).toBe(true)
      expect(l.messages.filter(m => m.content.includes('private-tail'))).toHaveLength(1)
    } finally { await next.close(); await l.close() }
  }, 20_000)

  test('watch_keep rejects an MCP peer other than the registered main, lanes ' + lanes, async () => {
    expect(LANE_TOOLS.some(t => t.name === 'watch_keep')).toBe(false)
    const l = lab(lanes)
    try {
      const d = await l.boot(process.pid + 1)
      await l.register(randomUUID(), 'startup')
      expect((await (await d.client()).listTools()).tools.some(t => t.name === 'watch_keep')).toBe(false)
      for (const args of [{ name: 'bad', command: 'touch bad' }, { action: 'list' }, { action: 'stop', id: 'x' }])
        expect((await d.call('watch_keep', args)).isError).toBe(true)
      expect(existsSync(join(d.ws, 'bad'))).toBe(false)
    } finally { await l.close() }
  }, 10_000)
}
