import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CrawlHints, crawlReads } from './watch-harness.ts'
import { Watch } from './watch-tool.ts'
import { startTgDaemon } from './test-fixtures/tg-daemon.ts'
import { startBotApiMock } from './test-fixtures/tg-bot-api-mock.ts'

const sessionPath = '~/.claude/projects/-home-test-cc-workspaces-claude-iris/a.jsonl'
const progress = '/work/cc-workspaces/claude-iris/run/progress.md'
test('crawl reads identify peer sessions, progress files and only the two named scripts', () => {
  expect(crawlReads(`tail -n 4 "${sessionPath}" | jq .`, 'me')).toEqual([{ agent: 'iris', class: 'session' }])
  expect(crawlReads(`cat ${progress}`, 'me')).toEqual([{ agent: 'iris', class: 'progress' }])
  expect(crawlReads('python3 /tools/peer_sent.py --agent=iris', 'me')).toEqual([{ agent: 'iris', class: 'script', script: 'peer_sent.py' }])
  expect(crawlReads('~/tools/joey_comms.py iris --minutes 2', 'me')).toEqual([{ agent: 'iris', class: 'script', script: 'joey_comms.py' }])
  for (const cmd of [`cat ${sessionPath.replace('claude-iris','claude-me')}`, `rg term ${sessionPath.replace('a.jsonl','memory/progress.jsonl')}`,
    `cat ${progress.replace('iris','me')}`, `echo ${sessionPath}`, `echo data > ${progress}`, 'cat /tools/peer_sent.py iris', 'python other_script.py iris', 'python peer_sent.py me'])
    expect(crawlReads(cmd, 'me')).toEqual([])
})
test('log records every detected read, with per-peer and per-class hint cooldown, restart and log-only switch', () => {
  let now = Date.now(), enabled = true
  const dir = mkdtempSync(join(tmpdir(), 'watch-crawl-')), log = join(dir, 'crawl-log.jsonl')
  const instance = () => new CrawlHints(dir, 'me', () => enabled, () => now)
  const h = instance(), cmd = `tail ${sessionPath} # private-command`
  expect(h.afterBash(cmd)).toContain('watch(member="iris", minutes=3)')
  expect(h.afterBash(cmd)).toBe('')
  expect(instance().afterBash(cmd)).toBe('')
  expect(h.afterBash('cat ' + progress)).toContain('進度檔')
  expect(h.afterBash(cmd.replace('iris','atlas'))).toContain('atlas')
  now += 599_999
  expect(h.afterBash(cmd)).toBe('')
  now++
  expect(h.afterBash(cmd)).toContain('紀錄檔')
  enabled = false
  expect(h.afterBash('python ./joey_comms.py --agent iris')).toBe('')
  const text = readFileSync(log, 'utf8'), rows = text.trim().split('\n').map(l => JSON.parse(l))
  expect(rows).toHaveLength(8); expect(Object.keys(rows[0])).toEqual(['at','agent','class'])
  expect(rows.at(-1)).toEqual({ at: new Date(now).toISOString(), agent: 'iris', class: 'script', script: 'joey_comms.py' })
  expect(text).not.toMatch(/private-command|~\/|tail|python|--agent/)
})
test('the SessionStart line uses the same desk and caches its names, including empty and unreachable', async () => {
  let reads = 0, now = Date.now(), agents = ['self','iris','atlas']
  const watch = new Watch({ agent: 'self', children: () => null, transcript: () => null, localStatus: () => null, now: () => now,
    request: async () => { reads++; return { status: 200, json: { members: agents.map(agent => ({ agent })) } } } })
  await watch.call({})
  expect(await watch.sessionLine()).toBe('你有 2 位下屬（iris、atlas）。看他們的現況用 watch()，看某一位最近幾分鐘用 watch(member, minutes)。不用翻他們的紀錄檔或進度檔。')
  expect(reads).toBe(1)
  agents = ['self']; now += 60_000
  const fallback = '你派出去的子 agent 和分身在做什麼：watch()。'
  expect(await watch.sessionLine()).toBe(fallback); expect(reads).toBe(2)
  const offline = new Watch({ ...watch.d, request: async () => { throw Error('offline') } })
  expect(await offline.sessionLine()).toBe(fallback)
})
test('registered main receives the SessionStart line and the Bash PostToolUse hint via its real hook', async () => {
  const api = startBotApiMock(), root = mkdtempSync(join(tmpdir(), 'watch-hook-')), session = randomUUID()
  let daemon
  try {
    daemon = await startTgDaemon(api, root, 111, { ONSEN_RECORD: '0', ONSEN_BASE: 'http://127.0.0.1:1', ONSEN_CREDENTIAL_FILE: join(root,'unused') })
    writeFileSync(join(daemon.ws,'.lanes','main-expected'), session)
    const hook = async (ev: string, fields: object) => {
      const proc = Bun.spawn(['python3', join(import.meta.dir,'lanes-hooks/main-hook.py')], {
        stdin: new Blob([JSON.stringify({ hook_event_name: ev, session_id: session, prompt_id: 'p', ...fields })]),
        stdout: 'pipe', stderr: 'ignore', env: { PATH: process.env.PATH, HOME: daemon!.home, CLAUDE_PID: String(process.pid),
          TELEGRAM_HTTP_PORT: String(daemon!.port), MCP_TOKEN_DIR: join(root,'tok') },
      })
      const reply = await new Response(proc.stdout).text()
      expect(await proc.exited).toBe(0)
      return reply ? JSON.parse(reply).hookSpecificOutput?.additionalContext : undefined
    }
    expect(await hook('SessionStart', { source: 'startup' })).toContain('你派出去的子 agent 和分身在做什麼：watch()。')
    const bash = { tool_name: 'Bash', tool_input: { command: 'tail ' + sessionPath } }
    await hook('PreToolUse', bash)
    expect(await hook('PostToolUse', bash)).toContain('watch(member="iris", minutes=3)')
    expect(await hook('PostToolUse', { ...bash, agent_id: 'sub' })).toBeUndefined()
    expect(readFileSync(join(daemon.stateDir,'crawl-log.jsonl'),'utf8').trim().split('\n')).toHaveLength(1)
  } finally { await daemon?.stop(); api.stop() }
}, 20_000)
