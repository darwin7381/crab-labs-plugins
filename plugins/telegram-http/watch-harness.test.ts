import { afterEach, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CrawlHints, crawlReads } from './watch-harness.ts'
import { Watch } from './watch-tool.ts'
import { tgDaemonFixture } from './test-fixtures/tg-daemon.ts'
import { startBotApiMock } from './test-fixtures/tg-bot-api-mock.ts'

const startTgDaemon = tgDaemonFixture(afterEach)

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
  expect(await watch.sessionLine()).toBe('你有 2 位下屬（iris、atlas）。看他們的現況用 watch()，看某一位最近幾分鐘用 watch(member, minutes)，回看跟 Joey 講過的話用 chat_history。不用翻他們的紀錄檔或進度檔。（watch、chat_history 是延遲載入的工具：看不到就先用 ToolSearch 取它的名字。）')
  expect(reads).toBe(1)
  agents = ['self']; now += 60_000
  const fallback = '你派出去的子 agent 和分身在做什麼：watch()；回看跟 Joey 講過的話：chat_history。（watch、chat_history 是延遲載入的工具：看不到就先用 ToolSearch 取它的名字。）'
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
    expect(await hook('SessionStart', { source: 'startup' })).toContain('你派出去的子 agent 和分身在做什麼：watch()；回看跟 Joey 講過的話：chat_history。')
    const bash = { tool_name: 'Bash', tool_input: { command: 'tail ' + sessionPath } }
    await hook('PreToolUse', bash)
    expect(await hook('PostToolUse', bash)).toContain('watch(member="iris", minutes=3)')
    expect(await hook('PostToolUse', { ...bash, agent_id: 'sub' })).toBeUndefined()
    const wait = { tool_name: 'Bash', tool_input: { command: 'until test -f /cc-workspaces/claude-iris/result; do sleep 3; done' } }
    await hook('PreToolUse', wait)
    expect(await hook('PostToolUse', wait)).toContain('agent-watch wait iris --until done,stuck')
    expect(readFileSync(join(daemon.stateDir,'crawl-log.jsonl'),'utf8').trim().split('\n').map(line => JSON.parse(line).class)).toEqual(['session','wait_loop'])
  } finally { await daemon?.stop(); api.stop() }
}, 20_000)

test('wait-loop hint identifies the peer or runner, logs one row per wait, rate limits across restart and excludes shell text', () => {
  let clock = Date.now()
  const dir = mkdtempSync(join(tmpdir(),'watch-loops-')), file = join(dir,'crawl-log.jsonl')
  const make = () => new CrawlHints(dir,'me',() => true,() => clock)
  const h = make(), roster = () => ['iris','atlas','me']
  const loop = 'until tail ' + sessionPath + ' | rg private-marker; do sleep 5; done'
  expect(h.afterBash(loop,roster)).toBe('你在用 sleep 迴圈等 iris。這種等法 `agent-watch wait iris --until done,stuck` 會在條件成立時叫醒你，等的時候不花額度。')
  expect(h.afterBash(loop,roster)).toBe(''); expect(make().afterBash(loop,roster)).toBe('')
  expect(h.afterBash('python3 /scripts/desk_status.py wait --agent atlas',roster)).toContain('agent-watch wait atlas')
  const runner = 'for i in 1 2 3; do git ls-remote origin refs/heads/codex/private-branch; sleep 30; done'
  expect(h.afterBash(runner,roster)).toContain('agent-watch wait onsen-codex')
  clock += 600_000
  expect(h.afterBash(loop,roster)).toContain('agent-watch wait iris')
  const text = readFileSync(file,'utf8'), rows = text.trim().split('\n').map(s => JSON.parse(s))
  expect(rows).toHaveLength(6); expect(rows.every(r => r.class === 'wait_loop')).toBe(true)
  expect(rows.every(r => Object.keys(r).sort().join(',') === 'agent,at,class')).toBe(true)
  expect(text).not.toMatch(/private|ls-remote|tail|sleep|desk_status|\.claude/)
})
test('wait-loop positive and negative shell forms stay scoped to the loop and a peer', () => {
  const h = new CrawlHints(mkdtempSync(join(tmpdir(),'watch-loops-')),'me',() => true)
  const roster = () => ['iris','atlas','me']
  for (const [command,peer] of [
    ['while check --peer iris; do sleep 1; done','iris'],
    ['for i in 1 2; do test -f /x/cc-workspaces/claude-atlas/result; sleep 1; done','atlas'],
    ['until check /tmp/onsen-codex-main/job; do\n/bin/sleep 2\ndone','onsen-codex'],
  ]) expect(h.afterBash(command,roster)).toContain('agent-watch wait '+peer)
  for (const command of ['sleep 20', 'sleep 2; status iris', 'while true; do sleep 2; done; status atlas',
    'while inspect me; do sleep 2; done','while test -e /tmp/foo; do sleep 1; done','while inspect iris; do echo sleep; done',
    'echo "while check atlas; do sleep 2; done"','echo nope # while check atlas; do sleep 2; done',
    'agent-watch wait iris --until done','time_guard.py wait unknown-argument','python3 desk_status.py list iris','python3 other.py wait atlas',
    'until git ls-remote origin refs/heads/main; do sleep 1; done','time_guard.py wait me']) {
    const fresh = new CrawlHints(mkdtempSync(join(tmpdir(),'watch-nonloop-')),'me')
    expect(fresh.afterBash(command,roster)).toBe('')
  }
  expect(new CrawlHints(mkdtempSync(join(tmpdir(),'watch-shell-')),'me').afterBash("bash -lc 'until rg ok /cc-workspaces/claude-iris/report; do sleep 2; done'",roster)).toContain('agent-watch wait iris')
  expect(new CrawlHints(mkdtempSync(join(tmpdir(),'watch-script-')),'me').afterBash('time_guard.py wait iris',roster)).toContain('agent-watch wait iris')
})
