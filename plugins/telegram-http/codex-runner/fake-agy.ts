#!/usr/bin/env bun
// Local stand-in for agy 1.5.31 -p. Uses the test harness's existing child log.
import { appendFileSync } from 'node:fs'

const argv = process.argv.slice(2)
const arg = (key: string) => argv.includes(key) ? argv[argv.indexOf(key) + 1] : null
const text = argv.find(a => a.startsWith('-p='))?.slice(3)
if (!text || arg('--output-format') !== 'stream-json') process.exit(2)
const resume = arg('--conversation')
const conversation_id = resume || crypto.randomUUID()
const log = (ev: string) => appendFileSync(process.env.FAKE_CODEX_LOG!, JSON.stringify({ ev, argv, text, resume, conversation_id, cwd: process.cwd() }) + '\n')
const emit = (obj: object) => console.log(JSON.stringify(obj))
let index = 0
const step = (step_type: string, state: string, fields: object = {}) => {
  emit({ event: 'step_update', step_update: { conversation_id, step_index: index, state, step_type, ...fields } })
  if (state === 'DONE') index++
}
const tool = (output: string) => step('tool', 'DONE', { tool_name: 'run_command', tool_info: { name: 'run_command', output } })
let response = ''
function say(line: string) {
  step('agent_response', 'ACTIVE', { text_delta: line.slice(0, 3) })
  step('agent_response', 'DONE', { text_delta: line.slice(3) + '\n' })
  response += line + '\n'
}

if (text === 'Reply with the single word OK.') {
  log('probe')
  emit({ event: 'result', result: { status: 'SUCCESS', response: 'OK' } })
  process.exit(0)
}
log('start')
if (text.includes('STARTUP_REFUSAL')) {
  console.error('Error: RESOURCE_EXHAUSTED. PRIVATE_DETAIL. Retry in 2 minutes')
  process.exit(1)
}
emit({ event: 'init', conversation_id, init: { cwd: process.cwd(), model: arg('--model') } })
step('user_input', 'DONE')
if (text.includes('AGY_LIMIT') && (!resume || text.includes('ALWAYS'))) {
  emit({ event: 'result', result: { status: 'ERROR', error: { code: 429, status: 'RESOURCE_EXHAUSTED',
    message: 'Quota exhausted. Try again in 1h. PRIVATE_DETAIL' } } })
  process.exit(0)
}
for (const m of text.matchAll(/CALLOUT:(\d+):([\w-]+)/g))
  tool('Command output:\n200 ' + JSON.stringify({ results: [{ to: m[2], seq: 1, duplicate: false, call_id: m[1] }] }))
for (let i = 1; i <= Number(/NOTES:(\d+)/.exec(text)?.[1] ?? 0); i++) {
  say('step ' + i)
  tool('internal command output')
}
if (/\b(FAIL|HANG|TRUNCATE)\b/.test(text)) {
  step('agent_response', 'ACTIVE', { text_delta: 'partial work' })
  if (text.includes('HANG')) await Bun.sleep(30_000)
  if (text.includes('TRUNCATE')) process.exit(0)
  console.error('AGY_ERROR: simulated')
  emit({ event: 'result', result: { conversation_id, status: 'ERROR', response, error: 'model refused', finished_reason: 'error' } })
  process.exit(text.includes('ZERO') ? 0 : 3)
}
await Bun.sleep(Number(/DELAY:(\d+)/.exec(text)?.[1] ?? 0))
say(text.includes('LONG') ? 'x'.repeat(4100) : 'final ' + (resume ? 'resumed' : 'new'))
emit({ event: 'result', result: { conversation_id, status: 'SUCCESS', response } })
log('end')
