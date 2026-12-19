import { expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { genuineAssistantAfterFile, GENUINE_AFTER_MARGIN_MS } from './liveness.ts'

const bound = Date.parse('2026-12-18T20:33:04Z')
const iso = (offset: number) => new Date(bound + offset).toISOString()
const answer = (offset: number, id: string, text = '') =>
  JSON.stringify({ type: 'assistant', timestamp: iso(offset), message: { id, content: text } })

test('a wall widens past 8 MiB without allocating the transcript window or decoding a giant tool body', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wall-window-')), file = join(dir, 'main.jsonl')
  const allocate = Buffer.allocUnsafe, parse = JSON.parse
  let maxBuffer = 0, maxJSON = 0
  try {
    writeFileSync(file, answer(-GENUINE_AFTER_MARGIN_MS, 'old') + '\n')
    const recent = JSON.stringify({ type: 'user', timestamp: iso(-100), message: { content: '測' + 'x'.repeat(64000) } }) + '\n'
    for (let i = 0; i < 140; i++) appendFileSync(file, recent)
    appendFileSync(file, answer(1, 'old') + '\n' + answer(2, 'new', '語'.repeat(300000)) + '\n')
    Buffer.allocUnsafe = n => { maxBuffer = Math.max(maxBuffer, n); return allocate(n) }
    JSON.parse = (s, reviver) => { maxJSON = Math.max(maxJSON, s.length); return parse(s, reviver) }
    expect(genuineAssistantAfterFile(file, bound)).toBe(bound + 2)
  } finally {
    Buffer.allocUnsafe = allocate
    JSON.parse = parse
    rmSync(dir, { recursive: true, force: true })
  }
  expect(maxBuffer).toBeLessThanOrEqual(256 * 1024)
  expect(maxJSON).toBeLessThanOrEqual(256 * 1024)
})

test('out-of-order response starts disqualify earlier blocks, also with no final newline', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wall-window-')), file = join(dir, 'main.jsonl')
  try {
    writeFileSync(file, [answer(1, 'a'), '{', answer(3, 'b'), answer(-1, 'a')].join('\n'))
    expect(genuineAssistantAfterFile(file, bound)).toBe(bound + 3)
    appendFileSync(file, '\n' + answer(0, 'b'))
    expect(genuineAssistantAfterFile(file, bound)).toBe(0)
    appendFileSync(file, '\n' + answer(10, 'c'))
    expect(genuineAssistantAfterFile(file, bound)).toBe(bound + 10)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
