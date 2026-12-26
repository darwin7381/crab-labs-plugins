import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

// The second connector pulls exactly what the owner's daemon PUT, including
// shell details. Keep every request to check the other recording paths too.
function recording() {
  const records: { path: string; body: any }[] = []
  let latest: any
  const api = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    const url = new URL(req.url), body = req.body ? await req.json() as any : null
    records.push({ path: url.pathname + url.search, body })
    if (url.pathname === '/v1/members/adam/observation') {
      latest = body
      return Response.json({ accepts: ['rows.detail', 'rows.shell', 'work', 'verdict'] })
    }
    if (url.pathname === '/v1/watch') return Response.json({ members: [{ agent: 'adam', ...latest }] })
    if (url.pathname === '/status') return Response.json({ agents: [] })
    return Response.json({ results: (body?.items ?? []).map(() => ({ id: 1, duplicate: false })) })
  } })
  const base = String(api.url).replace(/\/$/, '')
  const supervisor = lab(false, { ONSEN_BASE: base, AGENT_INBOX_SELF: 'lead', LANES_AGENT: 'lead' })
  const env = { ONSEN_RECORD: '1', ONSEN_BASE: base, ONSEN_OBSERVATION: '*', ONSEN_REGISTRY_CLI: '0', ONSEN_WAKE_LOG: '*' }
  const views: string[] = []
  let lead: TgDaemon | undefined
  return { env, async pull(state: string) {
    lead ??= await supervisor.boot()
    expect(await until(() => latest?.background?.agent_details?.some((r: any) => r.description === '報價更新' && r.state === state))).toBe(true)
    const view = await lead.call('watch', { who: 'adam', detail: true, format: 'json' })
    expect(view.isError).toBe(false)
    expect(view.text).toContain('報價更新')
    views.push(view.text)
  }, check() {
    expect(records.some(r => r.path === '/status/batch')).toBe(true)
    expect(records.some(r => r.path.startsWith('/v1/watch?'))).toBe(true)
    expect(supervisor.messages).toHaveLength(0)
    return JSON.stringify({ records, views })
  }, async close() { await supervisor.close(); api.stop(true) } }
}

function lab(lanes: boolean, extra: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'watch-keep-')), api = startBotApiMock()
  if (extra.ONSEN_BASE) writeFileSync(join(root, 'identity'), 'mesh_' + 'test'.repeat(10))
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
      ONSEN_BASE: 'http://127.0.0.1:1', ONSEN_CREDENTIAL_FILE: join(root, 'identity'), ...extra },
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

  for (const record of [false, true]) test(`watch_keep survives /clear, batches interruptions after SIGKILL and only relaunches opted-in watches, lanes ${lanes}, record ${record}`, async () => {
    const onsen = record ? recording() : null, l = lab(lanes, onsen?.env)
    try {
      let d = await l.boot()
      const first = randomUUID(), second = randomUUID()
      await l.register(first, 'startup')
      expect((await (await d.client()).listTools()).tools.map(t => t.name)).toContain('watch_keep')
      const once = await d.call('watch_keep', { name: '只執行一次', command:
        'echo once >> attempts; seq 1 18; echo private-before-restart; touch written; sleep 60' })
      expect(once.isError).toBe(false)
      const wait = await d.call('watch_keep', { name: '等壓縮', wait: { who: 'adam', until: 'compacted' } })
      expect(wait.isError).toBe(false)
      const command = 'echo started >> runs; while ! test -e release; do sleep 0.1; done; printf "secret-%s\\n" result; echo ended >> ends; exit 5 # private-command-only'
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
      await onsen?.pull('running')
      expect(runs()).toBe('started\n')
      expect(l.messages).toHaveLength(0)
      await d.kill()
      if (record) {
        // A malformed opt-in in the same registry must not hide the MCP tool,
        // launch this command or suppress the valid watches' restart summary.
        const file = join(d.stateDir, 'watch-keep.json'), state = JSON.parse(readFileSync(file, 'utf8'))
        state.running.unshift({ ...state.running[0], id: randomUUID(), name: '錯誤設定',
          command: 'touch rejected-command-only', rerun_on_restart: 'true' })
        writeFileSync(file, JSON.stringify(state))
      }
      d = await l.boot()
      await l.register(second, 'resume')
      expect((await (await d.client()).listTools()).tools.some(t => t.name === 'watch_keep')).toBe(true)
      expect(await until(() => runs() === 'started\nstarted\n')).toBe(true)
      expect(await list()).toEqual([job])
      expect(await until(() => l.messages.some(m => m.content.includes('重新啟動：報價更新')))).toBe(true)
      expect(l.messages).toHaveLength(1)
      const summary = l.messages[0].content
      expect(summary).toContain('常駐程式重開，這支沒有重跑；要的話重新掛')
      expect(summary).toContain('「只執行一次」interrupted')
      expect(summary).toContain('「等壓縮」interrupted')
      expect(summary).toContain('17\n18\nprivate-before-restart')
      expect(summary).not.toContain('1\n2\n3\n')
      if (record) {
        expect(summary).toContain('錯誤設定')
        expect(summary).toContain('rerun_on_restart')
        expect(summary).not.toContain('rejected-command-only')
        expect(existsSync(join(d.ws, 'rejected-command-only'))).toBe(false)
      }
      expect(readFileSync(join(d.ws, 'attempts'), 'utf8')).toBe('once\n')
      if (lanes) {
        // One inbound offer opens one turn. Accept the restart summary before the result.
        const prompt_id = randomUUID()
        await l.hook(second, { event: 'UserPromptSubmit', prompt_id, dids: [l.messages[0].meta.did] })
        await l.hook(second, { event: 'Stop', prompt_id, phase: 'final' })
      }
      receipt(d, second, l.messages[0])
      writeFileSync(join(d.ws, 'release'), '')
      expect(await until(() => l.messages.some(m => m.content.includes('secret-result')), 10_000)).toBe(true)
      await Bun.sleep(400)
      expect(l.messages.filter(m => m.content.includes('重新啟動：報價更新'))).toHaveLength(1)
      expect(l.messages.filter(m => m.content.includes('interrupted'))).toHaveLength(1)
      const results = l.messages.filter(m => m.content.includes('secret-result'))
      expect(results).toHaveLength(1)
      expect(results[0].content).toContain('exit code 5')
      expect(results[0].meta).toMatchObject({ kind: 'watch_keep', no_reply: 'true' })
      receipt(d, second, results[0])
      if (!lanes) expect(await until(() => pending(d).length === 0)).toBe(true)
      expect(readFileSync(join(d.ws, 'ends'), 'utf8')).toBe('ended\n')
      expect(await list()).toEqual([])
      await onsen?.pull('stopped')
      const recorded = onsen?.check() ?? ''
      expect(recorded).not.toContain(job.id)
      const publicViews = [d.log(), lanes ? await l.state() : '', recorded,
        await (await fetch('http://127.0.0.1:' + d.port + '/healthz')).text()]
      for (const view of publicViews) for (const marker of ['private-command-only', 'private-before-restart', 'secret-result', 'rejected-command-only'])
        expect(view).not.toContain(marker)
    } finally { await l.close(); await onsen?.close() }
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
        expect(pending(d)).toEqual([expect.objectContaining({ text: expect.stringContaining('private-tail') })])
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

test('SIGKILL cleans 20 groups together and the next rerun waits for the old group', async () => {
  const l = lab(false)
  const unrelated = Bun.spawn(['python3', '-ISB', '-c', 'import os,time; os.setpgid(0,0); time.sleep(30)'])
  try {
    const d = await l.boot()
    await l.register(randomUUID(), 'startup')
    const pids = join(d.ws, 'groups'), again = join(d.ws, 'again')
    for (let i = 0; i < 20; i++) {
      const command = (i ? '' : 'if test -e first; then echo $$ > again; exit; fi; echo $$ > first; ') +
        (i < 2 ? "trap '' TERM; " : '') + 'echo $$ >> groups; sleep 20; :'
      expect((await d.call('watch_keep', { name: 'group ' + i, command, rerun_on_restart: !i })).isError).toBe(false)
    }
    const ids = () => readFileSync(pids, 'utf8').trim().split('\n').map(Number)
    expect(await until(() => existsSync(pids) && ids().length === 20)).toBe(true)
    const old = ids()
    expect(new Set(old).size).toBe(20)
    // A stale entry naming a real, joinable foreign group has no original writer.
    const fifo = readdirSync(d.stateDir).find(n => n.endsWith('.' + old[0]))!
    const stale = join(d.stateDir, fifo.replace(/\.\d+$/, '-stale.' + unrelated.pid))
    expect(Bun.spawnSync(['python3', '-ISB', '-c', 'import os,sys; os.mkfifo(sys.argv[1])', stale]).exitCode).toBe(0)
    const start = Date.now()
    await d.kill()
    await l.boot()
    expect(existsSync(again)).toBe(false)
    const gone = () => old.every(pid => { try { process.kill(-pid, 0); return false } catch { return true } })
    expect(await until(gone, 10_000 - (Date.now() - start))).toBe(true)
    expect(await until(() => existsSync(again))).toBe(true)
    expect(readFileSync(again, 'utf8')).not.toBe(readFileSync(join(d.ws, 'first'), 'utf8'))
    expect(existsSync(stale)).toBe(false)
    expect(unrelated.exitCode).toBeNull()
  } finally { unrelated.kill(); await unrelated.exited; await l.close() }
}, 25_000)
