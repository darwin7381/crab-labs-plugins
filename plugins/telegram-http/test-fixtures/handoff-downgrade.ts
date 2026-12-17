// Write the current journal, then switch binaries on the same directory without
// a migration. The receiving daemon must find Joey's duty from the delivery alone.
import assert from 'node:assert/strict'
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ItemWrite } from '../onsen-item-writes.ts'

const [phase, mode] = process.argv.slice(2)
const dir = process.env.LANES_DIR!
const sid = 'e1b052f2-cfde-457f-9fc4-38d57c486e61'
const lane = 'adam.reflex.1'
const take = mode !== 'pull'
const file = join(dir, 'write.json')
if (phase === 'seed') {
  copyFileSync(join(import.meta.dir, 'lab-router.json'), join(dir, 'router.json'))
  writeFileSync(join(dir, 'main-expected'), sid)
}
const L = await import(join(process.cwd(), 'lanes.ts')) as typeof import('../lanes.ts')
const delivered: any[] = []
L.lanesInit({ role: 'tg', agent: 'adam', workspaceDir: dir, transcriptDir: dir, httpPort: 0, log() {},
  notifySession: async (_sid: string, n: any) => { delivered.push(n.params); return true },
  streamOpen: () => true, toolsChanged() {}, authOk: () => false, registryNames: () => ['trader'],
  joeyChatId: () => '1' } as any)
const E = L.__events(), M = L.__main()
const client = {
  recordItemWrite(write: ItemWrite) { writeFileSync(file, JSON.stringify(write)) },
  writtenItemId: () => mode === 'take-ack' ? '42' : undefined,
  hasPendingItemCreate: () => mode === 'take-pending', rejectedSelfCreates: () => [],
  onItemCreateSettled: undefined as ((key: string, id: string) => void) | undefined,
}
if (take) L.useItemReceiver({
  mode: { active: true, canReceive: true }, bind() {}, report() {},
  claims: { callsInTurn: () => [], handbackInTurn: () => false, owns: () => true, checkMainCall: () => 'open',
    inSession: () => false, contextPrefix: () => '', blocked: () => false, continued() {}, finalStop() {} },
  receive: async () => ({ given: new Set(['42']) }),
} as any, client as any)
if (phase === 'seed') {
  L.__lanesState().lanes[lane] = { id: lane, kind: 'reflex', n: 1, session_id: 's', thread: 'adam#bench',
    status: 'running', transcript: join(dir, 'lane.jsonl'), runs: 1 } as any
  // In take mode the original has already been reassigned. Only the correction is waiting.
  E.open('original', { class: 'peer', owner: lane, lane, from: 'trader', text: 'original',
    fields: take ? { onsen_items: [{ kind: 'message', onsen_item_id: '41', onsen_version: 1, from: 'trader' }] } : {},
    obligations: take ? [{ kind: 'main', owner: 'main', level: 'handed', handoff: 'ho-original' }] : [] })
  const tok = { lane, runId: 'r', evId: 'original', cls: 'peer', trigger: 'peer', closers: [] } as any
  if (!take) assert.match(await L.callLaneTool(tok, 'handoff_main', { text: 'original delivery', urgency: 'can_wait' }), /handed to the main/)
  assert.match(await L.callLaneTool(tok, 'handoff_main', { text: 'revised delivery', urgency: 'now' }), /as a correction/)
  if (take) {
    const { key } = JSON.parse(readFileSync(file, 'utf8'))
    assert.match(key, /^handoff-correction:/)
    if (mode === 'take-ack') client.onItemCreateSettled!(key, '42')
  }
} else {
  // A peek on the older release sees the completed self create unless a journal
  // delivery already covers it. In the pending case there is no receipt yet.
  const peek = () => {
    const { item } = JSON.parse(readFileSync(file, 'utf8'))
    L.routeOwnItem({ ...item, id: '42', from: 'adam', version: 1, state: 'waiting' },
      { kind: 'self', onsen_item_id: '42', onsen_version: 1, from: 'adam' }, item.body.text)
  }
  if (mode === 'take-ack' && !L.itemIndex().has('42')) peek()
  assert.equal(L.mainQueueCounts()?.pending, take ? 1 : 2)
  const rows = M.items(r => r.state === 'queued' && r.kind !== 'digest')
  for (const row of rows) assert(E.mainObs(row.event).some(o => o.kind === 'joey'), 'missing Joey report on ' + row.event)
  L.__noteMcpPid('fixture', process.pid)
  const hook = (event: string, args: object = {}) => L.__mainEvent({ event, session_id: sid, pid: process.pid, prompt_id: 'p', ...args })
  assert((await hook('SessionStart', { source: 'startup' })).accepted)
  await M.pump()
  await hook('UserPromptSubmit', { dids: delivered.flatMap(n => n.meta.did.split(',')) })
  const mid = await hook('PostToolUse', { tool_name: 'Read' })
  const body = [...delivered.map(n => n.content), mid.additionalContext].join('\n')
  if (!take) assert.match(body, /original delivery/)
  assert.match(body, /revised delivery/)
  assert.match((await hook('Stop')).block ?? '', /回 Joey 一句/)
  L.mainReplied(null, 900)
  for (const row of rows) assert.equal(E.mainObs(row.event).length, 0)
  if (mode === 'take-pending') {
    // 1.59.56 can replay the POST after it has already delivered the journal
    // correction. The late self Item must not give the main a second assignment.
    peek()
    const copy = M.items(r => r.onsen_items?.[0]?.onsen_item_id === '42')[0]!
    assert.equal(E.mainObs(copy.event).length, 0)
    assert.match(copy.notif.params.content, /已回報.*勿重複/)
  }
}
process.exit(0)
