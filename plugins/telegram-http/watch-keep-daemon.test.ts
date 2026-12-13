import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LANE_TOOLS } from './lanes.ts'
import { osProcStart } from './onsen-status.ts'
import { startBotApiMock } from './test-fixtures/tg-bot-api-mock.ts'
import { startTgDaemon, until, type TgDaemon } from './test-fixtures/tg-daemon.ts'

function lab(lanes: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'watch-keep-')), api = startBotApiMock()
  const messages: any[] = [], pid = process.pid
  let d: TgDaemon
  async function boot(peer = pid) {
    d = await startTgDaemon(api, root, 111, { GENESIS_LANES: lanes ? '1' : '0', TEST_MAIN_PID: String(peer),
      MCP_READY_DELAY_MS: '900', ONSEN_RECORD: '0', ONSEN_BASE: 'http://127.0.0.1:1', ONSEN_CREDENTIAL_FILE: join(root, 'unused') },
      undefined, join(import.meta.dir, 'test-fixtures', 'main-peer.ts'))
    const client = await d.client()
    client.fallbackNotificationHandler = async n => {
      if (n.method === 'notifications/claude/channel') messages.push(n.params)
    }
    return d
  }
  async function hook(session_id: string, body: object) {
    const res = await fetch('http://127.0.0.1:' + d.port + '/lanes/main-event', { method: 'POST', headers: {
      authorization: 'Bearer ' + readFileSync(join(root, 'tok', String(d.port)), 'utf8').trim(), 'content-type': 'application/json',
    }, body: JSON.stringify({ ...body, pid, session_id }) })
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
  return { boot, messages, register, hook, async close() { await d?.stop(); api.stop(); rmSync(root, { recursive: true, force: true }) } }
}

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

  test('watch_keep survives /clear and daemon SIGKILL, relaunches once and delivers one private no_reply result, lanes ' + lanes, async () => {
    const l = lab(lanes)
    try {
      let d = await l.boot()
      const first = randomUUID(), second = randomUUID()
      await l.register(first, 'startup')
      expect((await (await d.client()).listTools()).tools.map(t => t.name)).toContain('watch_keep')
      const command = 'echo started >> runs; while ! test -e release; do sleep 0.1; done; echo secret-result; echo ended >> ends; exit 5'
      const start = await d.call('watch_keep', { name: '報價更新', command, timeout: '2m' })
      expect(start.isError).toBe(false)
      const job = JSON.parse(start.text)
      const list = async () => JSON.parse((await d.call('watch_keep', { action: 'list' })).text)
      const runs = () => existsSync(join(d.ws, 'runs')) && readFileSync(join(d.ws, 'runs'), 'utf8')
      expect(await until(() => runs() === 'started\n')).toBe(true)
      await l.register(second, 'clear')
      expect(await list()).toEqual([job])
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
      if (lanes) {
        // One inbound offer opens one turn. Accept the restart summary before the result.
        const prompt_id = randomUUID()
        await l.hook(second, { event: 'UserPromptSubmit', prompt_id, dids: [l.messages[0].meta.did] })
        await l.hook(second, { event: 'Stop', prompt_id, phase: 'final' })
      }
      writeFileSync(join(d.ws, 'release'), '')
      expect(await until(() => l.messages.some(m => m.content.includes('secret-result')), 10_000)).toBe(true)
      await Bun.sleep(400)
      expect(l.messages.filter(m => m.content.includes('重新啟動：報價更新'))).toHaveLength(1)
      const results = l.messages.filter(m => m.content.includes('secret-result'))
      expect(results).toHaveLength(1)
      expect(results[0].content).toContain('exit code 5')
      expect(results[0].meta).toMatchObject({ kind: 'watch_keep', no_reply: 'true' })
      expect(readFileSync(join(d.ws, 'ends'), 'utf8')).toBe('ended\n')
      expect(await list()).toEqual([])
      expect(d.log()).not.toContain('secret-result')
      expect(await (await fetch('http://127.0.0.1:' + d.port + '/healthz')).text()).not.toContain('secret-result')
    } finally { await l.close() }
  }, 30_000)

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
