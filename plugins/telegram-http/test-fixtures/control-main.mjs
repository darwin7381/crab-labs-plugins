// Interactive main for connector tests. The MCP stream, registry, pane and
// transcript all belong to this process. The terminal implements two commands.
// Mid-turn it behaves like Claude Code 2.1.332 (measured 2026-12-01 in a lab pane):
// /model applies at once and the turn runs on; anything else is queued; Esc ends
// the turn and runs the queued command; ctrl+x ctrl+s does not release it.
import { appendFileSync, existsSync, writeFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const [port, dir, workspace, session] = process.argv.slice(2)
const busyFile = join(dir, 'busy'), registry = join(dir, process.pid + '.json')
let sid = randomUUID(), busy = false, queued = '', draft = '', chord = false, echo = ''
const path = () => join(dir, sid + '.jsonl')
const record = (row, sessionId = sid) => appendFileSync(join(dir, sessionId + '.jsonl'), JSON.stringify({ ...row, sessionId, timestamp: new Date().toISOString() }) + '\n')
const register = () => writeFileSync(registry, JSON.stringify({ pid: process.pid, sessionId: sid, cwd: workspace,
  kind: 'interactive', tmux: session, status: busy ? 'busy' : 'idle' }))
const rule = '─'.repeat(66)
function draw() {
  const rows = [echo]
  if (busy) rows.push('⏺ Running foreground tool')
  if (queued) rows.push('❯ ' + queued, '  ⎿  Queued · ctrl+x ctrl+s to send now')
  if (busy) rows.push('✶ Working…')
  rows.push(rule, queued ? '❯ \x1b[7m\x1b[39mP\x1b[0;2mress up to edit queued messages\x1b[0m' : '❯ ', rule, busy ? 'esc to interrupt' : '')
  process.stdout.write('\x1b[2J\x1b[H' + rows.join('\r\n'))
}
function apply(command) {
  if (command === '/clear') sid = randomUUID()
  const [name, args = ''] = command.split(' '), uuid = randomUUID()
  record({ type: 'user', uuid, message: { content: '<command-name>' + name + '</command-name>\n<command-message>' + name.slice(1) + '</command-message>\n<command-args>' + args + '</command-args>' } })
  if (name === '/clear') {
    const output = { type: 'system', subtype: 'local_command', level: 'info', parentUuid: uuid, content: '<local-command-stdout></local-command-stdout>' }
    if (existsSync(join(dir, 'late-output'))) {
      writeFileSync(join(dir, 'applied'), String(Date.now()))
      setTimeout(record, 3000, output, sid)
    } else record(output)
  }
  if (name === '/model') record({ type: 'user', parentUuid: uuid, message: { content: '<local-command-stdout>Set model to `Fable 5.2`</local-command-stdout>' } })
  echo = '❯ ' + command
  register()
}
writeFileSync(path(), '')
register()
const client = new Client({ name: 'control-main', version: '1' }, { capabilities: {} })
client.fallbackNotificationHandler = n => {
  if (n.method === 'notifications/claude/channel') appendFileSync(join(dir, 'channel'), n.params.content + '\n')
}
await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + port + '/mcp')))
process.stdin.setRawMode(true)
process.stdin.setEncoding('utf8')
process.stdin.on('data', data => {
  for (const key of data) {
    if (key === '\x18') { chord = true; continue }
    if (key === '\x13' && chord) {
      // ctrl+x ctrl+s: no effect on a queued command in 2.1.332
    } else if (key === '\x1b') {
      appendFileSync(join(dir, 'keys'), 'Escape\n')
      if (busy) {
        busy = false
        if (existsSync(busyFile)) unlinkSync(busyFile)
        if (queued) { record({ type: 'queue-operation', operation: 'dequeue' }); apply(queued); queued = '' }
        register()
      }
    } else if (key === '\r') {
      appendFileSync(join(dir, 'typed'), draft + '\n')
      if (busy && !draft.startsWith('/model ')) { queued = draft; record({ type: 'queue-operation', operation: 'enqueue', content: draft }) }
      else apply(draft)
      draft = ''
    } else draft += key
    chord = false
  }
  draw()
})
draw()
writeFileSync(join(dir, 'ready'), '')
setInterval(() => {
  const next = existsSync(busyFile)
  if (busy !== next) { busy = next; register(); draw() }
}, 25)
