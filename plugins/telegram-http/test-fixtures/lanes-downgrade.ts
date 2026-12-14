// Run in three separate daemons' module contexts. Load the reader and its
// dependencies from the checkout under test, never from the seeding process.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { InboxItem } from '../onsen-items.ts'

const phase = process.argv[2], root = process.env.LANES_DIR!, state = join(root, 'bot')
const load = (file: string) => import(join(process.cwd(), file))
const L = await load('lanes.ts') as typeof import('../lanes.ts')
const { OnsenClient } = await load('onsen-client.ts') as typeof import('../onsen-client.ts')
const agent = 'desk', sid = 'mcp-downgrade', dir = join(state, 'onsen')
const client = new OnsenClient({ dir, agent, record: true, base: 'http://127.0.0.1:1', credential: () => null, log() {} })
const offers: any[] = []
L.lanesInit({ role: 'tg', agent, workspaceDir: root, stateDir: state, transcriptDir: root, httpPort: 0, log() {},
  streamOpen: () => true, notifySession: async (_sid: string, n: any) => { offers.push(n.params); return true } } as any)

const id = 'c03bb218-be2e-41d0-97c1-657daec83117', text = 'private watch tail'
const note = '分流：已交主線，併批（對話線已停止）'
const file = join(state, 'watch-keep.json'), pending = () => JSON.parse(readFileSync(file, 'utf8')).pending
const rows = () => L.__main().items(r => r.event === 'watch-keep-' + id)
if (phase === 'seed') {
  const { Claims } = await import('../onsen-claims.ts')
  const { itemRef } = await import('../onsen-items.ts')
  const { PeerDeliveries } = await import('../onsen-peer-deliveries.ts')
  const row = { id: '42', from: 'eve', kind: 'call', version: 2, reason: 'reassigned', note: 'handoff',
    payload: {}, refs: [], claim: { id: 'original', taken_at: new Date().toISOString() } } as InboxItem
  const ref = { ...itemRef(row), route_note: note }
  L.__journal().write('event', 'handback', 'closed', { onsen_items: [ref] })
  const claims = new Claims(join(dir, 'claims.json'), client, () => {}, () => {})
  claims.taken(row, ref)
  claims.bind(row.id, 'main', 'prompt', undefined, undefined, ref.route_note)
  claims.stop()
  new PeerDeliveries(agent, root, console.warn).delivered('main', undefined, [ref])
  L.__setMainConnected(sid)
  L.useItemReceiver({ mode: { active: true } } as any, client)
  const due = (min: number) => new Date(Date.now() + min * 60000).toISOString()
  const answer = await L.callMainTool('commitment', { who: 'eve', what: '晚報', due: due(5) }, sid)
  const commitment_id = answer.match(/id (cm-[0-9a-f]+)/)![1]
  assert.match(await L.callMainTool('commitment_reschedule', { commitment_id, due: due(25), reason: '等資料' }, sid), /rescheduled/)
  L.useItemReceiver(undefined)
  L.holdMainOffers(60_000)
  writeFileSync(file, JSON.stringify({ agent, running: [], pending: [{ id, text }] }))
}
if (phase !== 'old') {
  const { KeptWatches } = await import('../watch-keep.ts')
  const { Watch } = await import('../watch-tool.ts')
  const watch = new Watch({ agent, localStatus: () => ({ state: 'idle' }), children: () => null, transcript: () => null })
  const kept = new KeptWatches({ dir: state, workspace: root, watch, warn: console.warn,
    deliver: async n => L.deliverWatchNotice(n.id, n.text) })
  kept.resume()
  await Promise.resolve()
}
const reminder = L.__journal().rows('event', r => r.id.startsWith('cm-'))[0]!.obligations[0]
assert.equal(reminder.reminder_revision, 1)
assert.match(reminder.self.key, /-1$/)
assert.equal(Date.parse(reminder.self.item.not_before), reminder.due_at)
const ref = L.__journal().get('event', 'handback')!.onsen_items[0]
assert.equal(ref.note, 'handoff')
assert.equal(ref.route_note, note)
const notes: string[] = []
client.watchItemReports(r => { if (r.body.note) notes.push(r.body.note) }, () => {})
assert.deepEqual(notes, [note])
assert.deepEqual(pending(), [{ id, text }])
assert.equal(rows().length, 1)
assert(!JSON.stringify(L.__journal().snapshot()).includes(text))
if (phase !== 'seed') {
  L.__noteMcpPid(sid, process.pid)
  await L.__mainEvent({ event: 'SessionStart', pid: process.pid, session_id: '00000000-0000-4000-8000-000000000001' })
  await L.__main().pump()
  if (phase === 'upgrade') {
    const deadline = Date.now() + 1000
    while (rows()[0]?.state === 'queued' && Date.now() < deadline) await Bun.sleep(5)
  }
  assert.equal(L.__main().mainPhase(), 'idle')
  const dids = offers.map(n => n.meta.did)
  const hook = (event: string, extra = {}) => L.__mainEvent({ event, pid: process.pid, prompt_id: 'watch', ...extra })
  await hook('UserPromptSubmit', { dids })
  const pulled = await hook('PostToolUse', { tool_name: 'Bash' })
  if (phase === 'old') {
    assert.deepEqual(offers, [])
    assert(!JSON.stringify(pulled).includes('watch_keep'))
    assert.equal(rows()[0]!.state, 'queued')
  } else {
    const { PeerDeliveries } = await import('../onsen-peer-deliveries.ts')
    assert.deepEqual(new PeerDeliveries(agent, root, console.warn).options('main', 'eve', 'seen'),
      { if_no_newer_from: 'cm42', seen_ids: ['cm42'] })
    assert.equal(offers.length, 1)
    assert(offers[0].content.includes(text))
    assert.equal(rows()[0]!.state, 'bound')
  }
  await hook('Stop', { phase: 'final' })
  if (phase === 'upgrade') {
    assert(L.deliverWatchNotice(id, text))
    assert.equal(rows().length, 1)
  }
}
client.stop()
process.exit(0)
