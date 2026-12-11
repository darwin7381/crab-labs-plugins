import { test, expect } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { recentSteps } from './watch-steps.ts'

const now = Date.parse('2026-12-11T16:00:00Z')
const iso = (offset: number) => new Date(now + offset).toISOString()
const row = (offset: number, type: string, content: any, extra = {}) => JSON.stringify({ type, timestamp: iso(offset), message: { content }, ...extra }) + '\n'
function file(content: string) {
  const path = join(mkdtempSync(join(tmpdir(), 'steps-')), 'main.jsonl')
  writeFileSync(path, content)
  return path
}
test('timeline matches tool results by ID, open tools, prompt origin, masked text, thinking and status only', () => {
  const secret = 'sk-ant-' + 'A1b'.repeat(24)
  const path = file(row(-125000, 'assistant', [{ type: 'text', text: 'too old' }]) +
    row(-111000, 'system', [], { subtype: 'turn_duration' }) +
    row(-110000, 'user', '<channel source="plugin:agent-inbox:agent-inbox" user="atlas">private peer message</channel>', { isMeta: true }) +
    row(-106000, 'user', 'second user row in this turn') +
    row(-105000, 'assistant', [{ type: 'thinking', thinking: 'private thoughts' },
      { type: 'tool_use', id: 'a', name: 'Bash', input: { command: 'private command', description: '執行測試' } },
      { type: 'tool_use', id: 'b', name: 'Read', input: { file_path: 'src/a.ts', content: 'private file' } }]) +
    row(-103800, 'user', [{ type: 'tool_result', tool_use_id: 'b', content: 'private result' }]) +
    row(-102900, 'user', [{ type: 'tool_result', tool_use_id: 'a', is_error: true }]) +
    row(-90000, 'assistant', [{ type: 'text', text: '段落 \n  ' + secret + ' ' + '漢😀'.repeat(160) }]) +
    row(-80000, 'assistant', [{ type: 'text', text: 'private error' }], { isApiErrorMessage: true, apiErrorStatus: 502 }) +
    row(-70000, 'assistant', [{ type: 'tool_use', id: 'c', name: 'Bash', input: { command: 'private still running' } }]) + '{"unfinished":')
  const r = recentSteps(path, 2, now)
  expect(r).toMatchObject({ target: 'main', from: iso(-120000), to: iso(0), truncated: false })
  expect(r.steps.map(s => s.kind)).toEqual(['prompt', 'thinking', 'tool', 'tool', 'text', 'error', 'tool'])
  expect(r.steps[0]).toMatchObject({ text: 'atlas' })
  expect(r.steps[2]).toMatchObject({ what: '執行測試', ms: 2100, ok: false })
  expect(r.steps[3]).toMatchObject({ what: 'src/a.ts', ms: 1200, ok: true })
  expect(r.steps[5]).toMatchObject({ text: 'HTTP 502' })
  expect(r.steps[6]).toMatchObject({ what: null, ms: null, ok: null })
  const text = (r.steps[4] as any).text
  expect(Array.from(text)).toHaveLength(200)
  expect(text).toContain('(hidden)'); expect(text).not.toMatch(/\n|  /)
  expect(JSON.stringify(r)).not.toMatch(/private|too old|sk-ant|second user/)
})
test('last sixty steps and thirty minutes are independent caps', () => {
  const path = file(row(-31 * 60000, 'assistant', [{ type: 'text', text: 'old' }]) +
    Array.from({ length: 65 }, (_, i) => row(i - 100, 'assistant', [{ type: 'text', text: String(i) }])).join(''))
  const r = recentSteps(path, 40, now, 'lane-id')
  expect(r.target).toBe('lane-id'); expect(r.from).toBe(iso(-30 * 60000)); expect(r.truncated).toBe(true)
  expect(r.steps).toHaveLength(60); expect(r.steps[0]).toMatchObject({ text: '5' })
  expect(r.steps.at(-1)).toMatchObject({ text: '64' })
})
test('the 2 MiB byte boundary discards the partial leading row; uncommitted EOF is ignored', () => {
  const path = file(row(-2000, 'user', 'not retained') + row(-1200, 'assistant', [{ type: 'text', text: 'x'.repeat(2 * 1024 * 1024) }])
    + row(-1000, 'assistant', [{ type: 'thinking' }]) + row(0, 'assistant', [{ type: 'text', text: 'partial' }]).trimEnd())
  expect(recentSteps(path, 2, now)).toMatchObject({ steps: [{ at: iso(-1000), kind: 'thinking' }], truncated: true })
})

test('tool descriptions cannot echo a Bash command or a credential crossing the preview bound', () => {
  const path = file(row(-1000, 'assistant', [
    { type: 'tool_use', name: 'Bash', input: { command: 'private command', description: 'Run private command' } },
    { type: 'tool_use', name: 'Read', input: { file_path: '/work/' + 'x/'.repeat(50) + 'sk-ant-' + 'A1b'.repeat(24) } },
  ]))
  const r = recentSteps(path, 2, now)
  expect(r.steps[0]).toMatchObject({ what: null })
  expect(JSON.stringify(r.steps[1])).not.toContain('sk-ant-')
})
