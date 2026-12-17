import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readAgyEvents } from './agy.ts'

function parse(...events: unknown[]) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-events-'))
  try {
    const file = join(dir, 'run.jsonl')
    writeFileSync(file, events.map(e => JSON.stringify(e)).join('\n') + '\n{"event":')
    return readAgyEvents(file)
  } finally { rmSync(dir, { recursive: true, force: true }) }
}
const step = (step_index: number, state: string, text_delta: string, step_type = 'agent_response') =>
  ({ event: 'step_update', step_update: { step_index, state, text_delta, step_type } })
const init = { event: 'init', conversation_id: 'session-1' }
const result = (response: string) => ({ event: 'result', result: { status: 'SUCCESS', response } })

test('agy holds the newest message, combines ACTIVE and DONE, and excludes tool output, thoughts and repeated commentary', () => {
  const first = [init, step(4, 'ACTIVE', 'check'), step(4, 'DONE', 'ing\n')]
  expect(parse(...first)).toMatchObject({ completed: false, notes: [], last: 'checking' })
  const tool = [...first, step(5, 'ACTIVE', 'secret', 'tool')]
  expect(parse(...tool)).toMatchObject({ session: 'session-1', notes: ['checking'] })
  expect(parse(...tool, step(6, 'DONE', 'private', 'thinking'), step(7, 'ACTIVE', 'ki'), step(7, 'DONE', 'wi\n'),
    result('checking\nkiwi\n'))).toMatchObject({ completed: true, notes: ['checking'], answer: 'kiwi' })
})
test('agy accepts result-only text, fails closed on missing or empty results and keeps partial text on error', () => {
  expect(parse(result('fruit'))).toMatchObject({ completed: true, answer: 'fruit' })
  expect(parse(result(''))).toMatchObject({ completed: false, failed: true })
  expect(parse(init, step(1, 'ACTIVE', 'half'))).toMatchObject({ completed: false, last: 'half' })
  expect(parse(init, step(1, 'ACTIVE', 'half'), { event: 'result', result: { status: 'ERROR', error: 'timeout' } }))
    .toMatchObject({ completed: false, failed: true, error: 'timeout', last: 'half' })
})
