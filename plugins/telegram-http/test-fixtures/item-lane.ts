import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { join } from 'path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const prompt = process.argv[process.argv.indexOf('-p') + 1] ?? ''
const listOnly = process.argv.includes('--fixture-list-only')
if (!listOnly) appendFileSync('fixture-prompts.jsonl', JSON.stringify(prompt) + '\n')
const resumed = process.argv.includes('--resume')
const session = process.argv[process.argv.indexOf(resumed ? '--resume' : '--session-id') + 1]
if (prompt.includes('discovery fixture')) {
  appendFileSync('discovery.jsonl', JSON.stringify({ session, resumed, timeout: process.env.MCP_TIMEOUT, cache: process.env.MCP_DISCOVERY_CACHE }) + '\n')
  if (prompt.includes('never connect') || !resumed && prompt.includes('recover on resume')) {
    console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'no tools' }))
    process.exit(0)
  }
}
const end = Date.now() + 10_000
let boundary = 1
if (existsSync('capture-input')) writeFileSync('input', process.argv[process.argv.indexOf('-p') + 1]!)
while (!listOnly && !existsSync('release-lane') && Date.now() < end) {
  const file = 'hook-' + boundary
  if (existsSync(file)) {
    const event = readFileSync(file, 'utf8')
    const hook = event === 'Stop' ? 'lane-stop-hook.py' : 'lane-steer-hook.py'
    const result = Bun.spawnSync(['python3', '-B', join(import.meta.dir, '..', 'lanes-hooks', hook)], {
      stdin: Buffer.from(JSON.stringify({ hook_event_name: event, tool_name: 'Bash', session_id: 'fixture-session' })),
    })
    if (result.exitCode !== 0) throw Error(result.stderr.toString())
    writeFileSync(file + '.out.tmp', result.stdout)
    renameSync(file + '.out.tmp', file + '.out')
    boundary++
  }
  await Bun.sleep(30)
}
const client = new Client({ name: 'c1-test-lane', version: '1' }, { capabilities: {} })
await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + process.env.LANES_HTTP_PORT + '/lane-mcp'),
  { requestInit: { headers: { Authorization: 'Bearer ' + process.env.LANE_RUN_TOKEN } } }))
if (!resumed && prompt.includes('discovery fixture init only')) {
  await client.close()
  process.exit(0)
}
await client.listTools()
if (!resumed && prompt.includes('discovery fixture late list')) {
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: session, mcp_servers: [{ name: 'lane', status: 'failed' }] }))
  await client.close()
  process.exit(0)
}
if (listOnly) {
  await client.close()
  process.exit(0)
}
const call = (prompt.includes('C2 scheduled receipt') || prompt.includes('peer receipt'))
  ? { name: 'receipt', arguments: JSON.parse(readFileSync('receipt-input.json', 'utf8')) }
  : prompt.includes('explicit handover')
  ? { name: 'handoff_main', arguments: prompt.includes('outage explicit handover')
    ? { text: '例行結果：API 回 503', urgency: 'can_wait' }
    : prompt.includes('routine explicit handover')
    ? { text: 'BTC 日報已上傳，錯誤 0 筆。', urgency: 'can_wait' }
    : { text: 'The owner is waiting for a decision on the original alert.', urgency: 'now' } }
  : { name: 'notify_joey', arguments: { text: 'The fixture alert was handled.', outcome: 'normal' } }
const capped = prompt.includes('desk-wallet-backup-daily')
if (prompt.includes('[scheduled][gen-race-hourly]')) {
  for (const to of ['eve', 'cain']) {
    const sent = await client.callTool({ name: 'reply_agent', arguments: { line: 'call', to, because: 'Hourly comparison', text: 'Please check your snapshot.' } })
    if (sent.isError) throw Error('fixture call failed')
  }
}
if (capped) {
  const mail = await client.callTool({ name: 'reply_agent', arguments: { line: 'mail', to: 'nestor',
    title: 'Backup report', ask: 'FYI', text: 'Backup completed.', no_reply: true } })
  if (mail.isError) throw Error('fixture mail failed')
}
const result = await client.callTool(call)
if (result.isError) throw Error('fixture lane tool failed')
if (prompt.includes('queued lane report')) writeFileSync('notify-result', JSON.stringify(result.content))
if (call.name === 'receipt') writeFileSync('scheduler-receipt', JSON.stringify(result.content))
if (prompt.includes('peer receipt')) await client.callTool({ name: 'notify_joey', arguments: { text: 'The fixture caller was handled.', outcome: 'normal' } })
if (call.name === 'handoff_main') {
  while (existsSync('hold-after-handoff') && Date.now() < end) await Bun.sleep(30)
  if (existsSync('handoff-correction')) {
    const correction = await client.callTool({ name: 'handoff_main', arguments: { text: readFileSync('handoff-correction', 'utf8'), urgency: 'now' } })
    writeFileSync('correction-result', JSON.stringify(correction.content))
  }
}
await client.close()
if (capped) {
  console.log(JSON.stringify({ type: 'result', is_error: true, terminal_reason: 'max_turns' }))
  process.exitCode = 1
} else console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'fixture completed' }))
