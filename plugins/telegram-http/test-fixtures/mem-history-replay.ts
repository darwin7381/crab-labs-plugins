// Linux-only incident replay (15 minutes by default). The output directory must be new.
import { appendFileSync, chmodSync, cpSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'

const [checkout, input, destination, agent, ...options] = process.argv.slice(2)
const osOnly = options.includes('--os-only')
const wake = process.env.LANES_WAKE_DECIDE === '*'
const minutes = Number(options.find(o => o.startsWith('--minutes='))?.slice('--minutes='.length) ?? 15)
const knownOptions = options.every(o => o === '--os-only' || /^--minutes=\d+$/.test(o))
if (!checkout || !input || !destination || !agent || !knownOptions || !Number.isSafeInteger(minutes * 6) || minutes < 1)
  throw Error('usage: bun --no-env-file mem-history-replay.ts <telegram-http checkout> <private lanes copy> <new private run directory> <agent> [--os-only] [--minutes=N]')
const root = join(realpathSync(dirname(resolve(destination))), basename(destination))
const source = realpathSync(input), plugin = realpathSync(checkout), steps = minutes * 6
if (root === source || root.startsWith(source + sep)) throw Error('choose an output directory outside the input')
mkdirSync(root, { mode: 0o700 })
const forbidden = (name: string) => ['.env', '.secrets', 'auth.json', 'mesh-credential', '.telegram-state'].includes(name) || name.endsWith('.credential')
const fakeLane = join(root, 'fake-lane.sh')
writeFileSync(fakeLane, `#!/bin/sh
echo '{"type":"assistant","message":{"id":"m1","usage":{"input_tokens":10,"output_tokens":2},"content":[{"type":"text","text":"ok"}]}}'
echo '{"type":"result","subtype":"success","is_error":false,"result":"done"}'
`, { mode: 0o700 })
const { startTgDaemon, sleep } = await import(join(plugin, 'test-fixtures/tg-daemon.ts'))
const { startBotApiMock } = await import(join(plugin, 'test-fixtures/tg-bot-api-mock.ts'))
const sid = '11111111-2222-4333-8444-555555555555'
const work = join(root, 'ws', '.lanes')
mkdirSync(dirname(work), { recursive: true })
cpSync(source, work, { recursive: true, filter: path => !forbidden(basename(path)) && !lstatSync(path).isSymbolicLink() })
// cp preserves the source mode. Only this new private copy becomes writable.
function makeWritable(path: string) {
  const st = lstatSync(path)
  chmodSync(path, st.mode | (st.isDirectory() ? 0o700 : 0o600))
  if (st.isDirectory()) for (const name of readdirSync(path)) makeWritable(join(path, name))
}
makeWritable(work)
writeFileSync(join(work, 'main-expected'), sid)
const api = startBotApiMock()
const d = await startTgDaemon(api, root, 1828, {
  FIXTURE_MAX_AGE_MS: String((minutes + 1) * 60_000), // the standalone replay defaults to 15 minutes
  TEST_MAIN_PID: String(process.pid), LANES_CLAUDE_BIN: fakeLane, PROBE_DIR: root, MEM_HISTORY_OS_ONLY: osOnly ? '1' : '0',
  LANES_AGENT: agent, AGENT_INBOX_SELF: agent, ONSEN_BASE: 'http://127.0.0.1:1/api/onsen', FLEET_CORE_BASE: 'http://127.0.0.1:1', GENESIS_LOGOS_URL: '',
  TELEGRAM_STATE_DIR: join(root, 'test-state'), ONSEN_CREDENTIAL_FILE: join(root, 'absent'), ONSEN_RECORD: '1',
  HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1', LANES_WAKE_DECIDE: process.env.LANES_WAKE_DECIDE ?? '', TYPESAFE_KEY_FILE: join(root, 'unused'),
}, undefined, join(import.meta.dir, 'mem-history-profile.ts'))
const id = Number(readFileSync(join(root, 'pid'), 'utf8')), token = readFileSync(join(root, 'tok', String(d.port)), 'utf8').trim()
const post = async (path: string, b: any) => {
  const r = await fetch('http://127.0.0.1:' + d.port + '/lanes/' + path, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token }, body: JSON.stringify(b) })
  if (!r.ok) throw Error('HTTP ' + r.status + ' ' + path)
  return await r.json() as any
}
const hook = (event: string, b: any = {}) => post('main-event', { pid: process.pid, session_id: sid, event, ...b })
const counts = { mesh: 0, hooks: 0, queries: 0, closed: 0, lane: 0, ledger: 0 }
try {
  if (!(await hook('SessionStart', { source: 'startup' })).accepted) throw Error('registration refused')
  counts.hooks++
  await d.client()
  const start = Date.now()
  const digits = (s: string, k: string) => Number(s.match(new RegExp('^' + k + ':\\s+(\\d+)', 'm'))?.[1])
  const sample = async (i: number) => {
    const at = Date.now() - start, st = readFileSync('/proc/' + id + '/status', 'utf8'), sm = readFileSync('/proc/' + id + '/smaps_rollup', 'utf8')
    appendFileSync(join(root, 'rss.jsonl'), JSON.stringify({ i, ms: at, rss: digits(st, 'VmRSS'), pss: digits(sm, 'Pss'), priv: digits(sm, 'Private_Clean') + digits(sm, 'Private_Dirty'), swap: digits(sm, 'Swap') }) + '\n')
    if (!osOnly) {
      if (i === 12 || i === 72) writeFileSync(join(root, 'snapshot'), '')
      process.kill(id, 'SIGUSR2')
    }
  }
  const sampling = (async () => {
    for (let i = 0; i <= steps; i++) {
      await sleep(Math.max(0, start + i * 10000 - Date.now()))
      await sample(i)
    }
  })()
  const ring = '讀信箱（1 封未讀，最舊的等了 0 分鐘）：先用 mailbox_list 看清單'
  for (let i = 0; i < steps; i += 2) {
    await sleep(Math.max(0, start + i * 10000 - Date.now()))
    const event = 'memprobe-' + i, prompt_id = 'probe-' + i
    const result = await post('route', {
      id: event, source: 'mesh', from: 'mailbox', verified: true, text: ring, no_reply: true, wake: 'mail', line: 'mail',
      meta: { no_reply: 'true', ring: 'true', wake: 'mail', line: 'mail' }, notif: { method: 'notifications/claude/channel', params: { content: ring, meta: {} } }
    })
    counts.mesh++
    if (result.target === 'lane') counts.lane++
    await hook('UserPromptSubmit', { prompt_id })
    await hook('PreToolUse', { prompt_id, tool_name: 'Read', tool_input: { file_path: 'README.md' } })
    // The local acknowledgement writes an action through the normal ledger
    // producer. The fixture has no transport to the recipient.
    // One new mail exercises the keyed-thread sink. Replies alone don't open a thread.
    const mail = wake && i === 0 ? { msgId: 'mail-9000000001' } : { reply_to: 1, msgId: 'probe-' + i }
    const ack = await post('outbound', { owner: 'main', thread: 'mem-history-traffic', to: 'fixture-peer',
      line: 'mail', ...mail, text: 'probe ledger row ' + i, delivered: false, no_reply: true })
    if (!ack.ok) throw Error('ledger writer did not acknowledge the row')
    counts.ledger++
    if (i % 12 === 0) {
      const r = await d.call('ledger_query', { since: '-1d', kind: 'action' })
      if (r.isError || !r.text.includes('probe ledger row')) throw Error('ledger query did not execute')
      counts.queries++
    }
    if (i % 30 === 0) {
      const r = await d.call('lanes_list', { state: 'closed' })
      if (r.isError || !r.text.includes('closed')) throw Error('lanes_list did not execute')
      counts.closed++
    }
    await hook('PostToolUse', { prompt_id, tool_name: 'Read', tool_response: 'ok' })
    await hook('Stop', { prompt_id })
    counts.hooks += 4
    writeFileSync(join(root, 'traffic.json'), JSON.stringify(counts))
  }
  await sampling
  await sleep(500)
  const runs = steps / 2
  if (counts.mesh !== runs || counts.lane !== runs || counts.ledger !== runs || counts.hooks !== 1 + 4 * runs ||
      counts.queries !== Math.ceil(steps / 12) || counts.closed !== Math.ceil(steps / 30)) {
    throw Error('traffic mismatch: ' + JSON.stringify(counts))
  }
  if (wake) {
    const spool = readFileSync(join(d.stateDir, 'onsen', 'spool.jsonl'), 'utf8')
    const threadEvents = spool.split('\n').filter(s => s && JSON.parse(s).k === 't').length
    if (!threadEvents) throw Error('no local Onsen thread events recorded')
    console.log(JSON.stringify({ ...counts, threadEvents }))
  } else console.log(JSON.stringify(counts))
} finally { await d.stop(); api.stop() }
