// Review of the child reader (sonn, 2026-12-11): the cases a second reader found by probing the first version.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CHILD_STALE_MS, ChildrenReader, type ChildLane } from './children-view.ts'

const SID = '11111111-1111-4111-8111-111111111111'
const NOW = Date.parse('2026-12-11T15:00:00.000Z')
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString()
const row = (content: unknown[], msAgo: number) => JSON.stringify({ type: 'assistant', timestamp: at(msAgo), isSidechain: true,
  message: { model: 'fixture-model', content } }) + '\n'
let root: string, subs: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'children-review-')); subs = join(root, SID, 'subagents'); mkdirSync(subs, { recursive: true }) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

function child(id: string, meta: Record<string, unknown> | string, msAgo = 5_000, content: unknown[] = [{ type: 'thinking', thinking: '' }]) {
  writeFileSync(join(subs, `agent-${id}.meta.json`), typeof meta === 'string' ? meta : JSON.stringify({ agentType: 'general-purpose', description: id, ...meta }))
  const file = join(subs, `agent-${id}.jsonl`)
  writeFileSync(file, row(content, msAgo))
  utimesSync(file, (NOW - msAgo) / 1000, (NOW - msAgo) / 1000)
}
const reader = (lanes: () => ChildLane[] = () => [], routingFile = join(root, 'routing.jsonl')) =>
  new ChildrenReader({ main: () => ({ dir: root, session_id: SID, alive: true }), lanes, routingFile, now: () => NOW })
const byId = (r: ChildrenReader) => new Map((r.read()?.children ?? []).map(c => [c.id, c]))

test('a trigger title hides what looks like a credential and bounds the sender', () => {
  const lane = (id: string, item: { from: string; text: string }): ChildLane => {
    const session = id.repeat(8).slice(0, 8) + '-2222-4222-8222-222222222222', transcript = join(root, session + '.jsonl')
    writeFileSync(transcript, row([{ type: 'thinking', thinking: '' }], 1_000))
    return { id, kind: 'reflex', session_id: session, transcript, run: { state: 'running', at: at(60_000), item } }
  }
  const secret = 'sk-ant-api03-Zq8Lw2Nf7Xc5Vb1Mk9Pj4Hg6Td3Rs0Ya'
  const lanes = [lane('a', { from: 'main', text: `curl -H "Authorization: Bearer ${secret}" https://x.test/deploy\nsecond line` }),
    lane('b', { from: 'x'.repeat(300), text: 'hello' })]
  const view = byId(reader(() => lanes))
  expect(JSON.stringify(view.get('a'))).not.toContain(secret)
  expect(view.get('a')!.title.startsWith('main：curl -H')).toBe(true)
  expect(view.get('b')!.title).toBe('x'.repeat(40) + '：hello')
})

test('lane and sub-agent titles are flattened and bounded', () => {
  child('long', { description: 'd'.repeat(500) + '\nnext' })
  const session = '33333333-3333-4333-8333-333333333333', transcript = join(root, session + '.jsonl')
  writeFileSync(transcript, row([{ type: 'thinking', thinking: '' }], 1_000))
  const lanes: ChildLane[] = [{ id: 'w', kind: 'worker', session_id: session, transcript, title: 'a\nb ' + 't'.repeat(300), run: { state: 'running', at: at(60_000) } }]
  const view = byId(reader(() => lanes))
  expect(view.get('long')!.title).toBe('d'.repeat(200))
  expect(view.get('w')!.title).toBe(('a b ' + 't'.repeat(300)).slice(0, 120))
})

test('one malformed lane row leaves the main\'s sub-agents and the other lanes listed', () => {
  child('kid', {})
  const session = '44444444-4444-4444-8444-444444444444', transcript = join(root, session + '.jsonl')
  writeFileSync(transcript, row([{ type: 'thinking', thinking: '' }], 1_000))
  const good: ChildLane = { id: 'good', kind: 'reflex', session_id: session, transcript, run: { state: 'running', at: at(60_000) } }
  const bad = [{ id: 'bad1', kind: 'reflex', session_id: session, transcript, title: 123, run: { state: 'running', at: at(1) } },
    { id: 'bad2', kind: 'reflex', session_id: session, run: { state: 'running', at: at(1) } },
    { id: 'bad3', kind: 'reflex', session_id: session, transcript }, null] as unknown as ChildLane[]
  const view = byId(reader(() => [...bad, good]))
  expect(view.get('kid')?.state).toBe('running')
  expect(view.get('good')?.state).toBe('running')
})

test('a running lane with an unreadable run time still shows its sub-agents as running', () => {
  const session = '55555555-5555-4555-8555-555555555555', transcript = join(root, session + '.jsonl')
  writeFileSync(transcript, row([{ type: 'thinking', thinking: '' }], 1_000))
  const laneSubs = join(root, session, 'subagents')
  mkdirSync(laneSubs, { recursive: true })
  writeFileSync(join(laneSubs, 'agent-x.meta.json'), JSON.stringify({ agentType: 'general-purpose', description: 'x' }))
  writeFileSync(join(laneSubs, 'agent-x.jsonl'), row([{ type: 'thinking', thinking: '' }], 2_000))
  const lanes = [{ id: 'l', kind: 'reflex', session_id: session, transcript, run: { state: 'running', at: undefined } }] as unknown as ChildLane[]
  expect(byId(reader(() => lanes)).get('x')?.state).toBe('running')
})

test('parents that name each other are listed, with a finished one still finished', () => {
  child('a', { parentAgentId: 'b', finished: true })
  child('b', { parentAgentId: 'a' })
  child('c', { parentAgentId: 'a' })
  child('self', { parentAgentId: 'self' })
  const view = byId(reader())
  expect(view.get('a')?.state).toBe('finished')
  expect(view.has('b')).toBe(true)
  expect(view.has('c')).toBe(true)
  expect(view.get('self')?.state).toBe('running')
})

test('a parent whose meta is half-written does not end its child', () => {
  child('p', '{"description":"p","agentTy')
  child('k', { parentAgentId: 'p' })
  expect(byId(reader()).get('k')?.state).toBe('running')
})

test('no finished mark and silent past the stale bound is ended; a writing descendant keeps its parent running', () => {
  child('dead', {}, CHILD_STALE_MS + 60_000)
  child('waiting', {}, CHILD_STALE_MS + 60_000)
  child('worker', { parentAgentId: 'waiting' }, 5_000)
  child('fresh', {}, CHILD_STALE_MS - 60_000)
  const view = byId(reader())
  expect(view.has('dead')).toBe(false)            // ended and outside the display window: not listed, not counted as running
  expect(view.get('waiting')?.state).toBe('running')
  expect(view.get('worker')?.state).toBe('running')
  expect(view.get('fresh')?.state).toBe('running')
  expect(reader().read()?.running).toBe(3)
})

test('the routing log is read back at most 1 MB for an untitled lane', () => {
  const session = '66666666-6666-4666-8666-666666666666', transcript = join(root, session + '.jsonl')
  writeFileSync(transcript, row([{ type: 'thinking', thinking: '' }], 1_000))
  const old = JSON.stringify({ ts: at(3_600_000), lane: 'u', target: 'lane', from: 'peer', text: 'old trigger' }) + '\n'
  const filler = (JSON.stringify({ ts: at(1_000), lane: 'other', target: 'lane', from: 'z', text: 'y'.repeat(900) }) + '\n').repeat(1300)   // > 1 MB
  writeFileSync(join(root, 'routing.jsonl'), old + filler)
  const lanes: ChildLane[] = [{ id: 'u', kind: 'reflex', session_id: session, transcript, run: { state: 'running', at: at(60_000) } }]
  expect(byId(reader(() => lanes)).get('u')).toMatchObject({ title: '', title_source: 'none' })
})

test('NotebookEdit shows its notebook path and a tool name is bounded', () => {
  child('nb', {}, 5_000, [{ type: 'tool_use', id: 't1', name: 'NotebookEdit', input: { notebook_path: '/w/a.ipynb', new_source: 'SECRET=1' } }])
  child('big', {}, 5_000, [{ type: 'tool_use', id: 't2', name: 'n'.repeat(5000), input: {} }])
  const view = byId(reader())
  expect(view.get('nb')?.doing).toMatchObject({ kind: 'tool', tool: 'NotebookEdit', what: '/w/a.ipynb' })
  expect((view.get('big')?.doing as { tool: string }).tool.length).toBe(120)
})
