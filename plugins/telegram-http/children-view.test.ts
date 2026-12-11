import { afterEach, beforeEach, expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChildTranscripts } from './children-transcript.ts'

const first = '2026-12-11T14:48:00.000Z'
const step = '2026-12-11T14:49:00.000Z'
const done = '2026-12-11T14:50:00.000Z'
const assistant = (content: unknown[], timestamp = step) => ({
  type: 'assistant', timestamp, isSidechain: true, message: { model: 'fixture-model', content },
})
const user = (content: unknown[], timestamp = first) => ({ type: 'user', timestamp, message: { content } })
const tool = (name: string, input: unknown) => ({ type: 'tool_use', id: 'open', name, input })
const result = (id: string) => user([{ type: 'tool_result', tool_use_id: id }], done)
const text = (value: string) => ({ type: 'text', text: value })
const jsonl = (...rows: unknown[]) => rows.map(row => JSON.stringify(row) + '\n').join('')
let root: string, path: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'children-view-')); path = join(root, 'child.jsonl') })
afterEach(() => rmSync(root, { recursive: true, force: true }))

const read = (reader = new ChildTranscripts()) => reader.read(path, statSync(path))

test('tool summaries copy only their whitelisted field', () => {
  const input = { command: 'TOKEN=abc123secret', file_path: '  a/\n b  ', pattern: '界'.repeat(90),
    query: '🔎'.repeat(85), description: '  review   tests ', url: 'https://user:password@example.test:444/path?q=private',
    skill: 'a-skill', content: 'private file content', prompt: 'private prompt' }
  const cases: [string, string | null][] = [
    ['Read', 'a/ b'], ['Edit', 'a/ b'], ['Write', 'a/ b'], ['NotebookEdit', 'a/ b'],
    ['Bash', 'review tests'], ['Agent', 'review tests'], ['Task', 'review tests'],
    ['Grep', '界'.repeat(80)], ['Glob', '界'.repeat(80)], ['WebSearch', '🔎'.repeat(80)],
    ['WebFetch', 'example.test:444'], ['Skill', 'a-skill'], ['mcp__x__y', null], ['Other', null],
  ]
  for (const [name, what] of cases) {
    writeFileSync(path, jsonl(assistant([tool(name, input)])))
    expect(read().doing).toEqual({ kind: 'tool', tool: name, what, since: step })
  }
  writeFileSync(path, jsonl(assistant([tool('WebFetch', { url: 'not a URL' })])))
  expect(read().doing).toMatchObject({ what: null })
  writeFileSync(path, jsonl(assistant([tool('Read', { file_path: '🌿'.repeat(130) })])))
  expect(read().doing).toMatchObject({ what: '🌿'.repeat(120) })
})

test('a partial line and unrelated results leave the open tool in progress', () => {
  const reader = new ChildTranscripts()
  writeFileSync(path, jsonl(user([]), assistant([tool('Bash', { command: 'TOKEN=abc123secret' })]), result('other')) +
    JSON.stringify(result('open')))
  expect(read(reader)).toEqual({ model: 'fixture-model', started_at: first, last_text: null,
    doing: { kind: 'tool', tool: 'Bash', what: null, since: step } })
  appendFileSync(path, '\n' + jsonl({ type: 'attachment' }) + '{"type":"assistant"')
  expect(read(reader).doing).toEqual({ kind: 'thinking', since: done })
})

test('writing, thinking and handback use the last blocks of the relevant rows', () => {
  const reader = new ChildTranscripts()
  writeFileSync(path, jsonl(assistant([text('earlier'), text('  work\n done  ')])))
  expect(read(reader)).toMatchObject({ doing: { kind: 'writing', since: step }, last_text: 'work done' })
  appendFileSync(path, jsonl(assistant([text('文'.repeat(350)), { type: 'thinking', thinking: 'private' }], done)))
  expect(read(reader)).toMatchObject({ doing: { kind: 'thinking', since: done }, last_text: '文'.repeat(300) })
  appendFileSync(path, jsonl({ ...assistant([text('error')]), isApiErrorMessage: true },
    { ...assistant([]), message: { model: '<synthetic>', content: [text('placeholder')] } }))
  expect(read(reader)).toMatchObject({ model: 'fixture-model', last_text: '文'.repeat(300) })
  appendFileSync(path, jsonl(assistant([{ type: 'thinking' }])))
  expect(read(reader).last_text).toBeNull()
})

test('a 5 MiB transcript widens once and unchanged reads cost zero bytes', () => {
  let bytes = 0
  const reader = new ChildTranscripts((fd, buf, off, len, pos) => {
    const n = readSync(fd, buf, off, len, pos)
    bytes += n
    return n
  })
  writeFileSync(path, jsonl(user([]), { type: 'api-request-blob', data: 'x'.repeat(5 * 1024 * 1024) },
    assistant([text('handback')]), { type: 'attachment', data: 'x'.repeat(80 * 1024) }))
  expect(read(reader)).toMatchObject({ started_at: first, last_text: 'handback' })
  expect(bytes).toBeGreaterThan(64 * 1024)
  expect(bytes).toBeLessThanOrEqual((512 + 64) * 1024)
  bytes = 0
  read(reader)
  expect(bytes).toBe(0)
  appendFileSync(path, jsonl(assistant([text('new')])))
  expect(read(reader).last_text).toBe('new')
  expect(bytes).toBeLessThanOrEqual(64 * 1024 + 1)
})

test('birthtime is used only for an oversized first line', () => {
  writeFileSync(path, jsonl({ type: 'user', data: 'x'.repeat(256 * 1024), timestamp: first }, assistant([text('ok')])))
  const st = statSync(path)
  expect(read().started_at).toBe(st.birthtimeMs > 0 ? st.birthtime.toISOString() : null)
  writeFileSync(path, '{"type":"user"')
  const reader = new ChildTranscripts()
  expect(read(reader).started_at).toBeNull()
  appendFileSync(path, ',"timestamp":"' + first + '"}\n')
  expect(read(reader).started_at).toBe(first)
})
