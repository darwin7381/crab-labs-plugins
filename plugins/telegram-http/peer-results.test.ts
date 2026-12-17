import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { OnsenClient } from './onsen-client.ts'
import { Claims } from './onsen-claims.ts'
import { itemRef, type InboxItem } from './onsen-items.ts'
import { PeerResultHandoff, peerResultKey, type PeerResult } from './peer-results.ts'

const clean: string[] = []
afterEach(() => { for (const dir of clean.splice(0)) rmSync(dir, { recursive: true, force: true }) })
function fixture(permanent = false, reserved = false) {
  const dir = mkdtempSync(join(tmpdir(), 'peer-result-'))
  clean.push(dir)
  const handoff = new PeerResultHandoff(join(dir, 'admissions'))
  const receipt: PeerResult = { to: 'atlas', ref: '712', at: '2026-03-01T00:00:00.000Z', dedupe: 'call:submission',
    payload: { text: 'answer', no_reply: true }, facts: { no_reply: true } }
  const key = peerResultKey('24', 'cl-one')
  let lookups = 0, ready = false, available = false
  const writes: any[] = [], notices: string[] = []
  let connected = false
  const start = () => new OnsenClient({ dir, base: 'http://127.0.0.1/api/onsen', agent: 'adam', log: () => {}, record: false,
    credential: () => 'test-member', canSync: () => ready, peerResults: { handoff, notify(_key, text) {
      if (connected) notices.push(text)
      return connected
    }, resolve(to, ref, at) {
      lookups++
      expect([to, ref, at]).toEqual([receipt.to, receipt.ref, receipt.at])
      if (!available) throw new Error('history temporarily unavailable')
      return ref === '712' ? { call: '37', reply_to: ref, result: { at, idem: key, ...(reserved && { reserved: true as const }) } } : { reply_to: ref }
    } }, fetch: (async (_url, init) => {
      writes.push(JSON.parse(String(init?.body)))
      if (writes.at(-1).if_no_newer_from) {
        const newer = { id: 'cm52', at: receipt.at, preview: 'hold the release' }
        return Response.json({ detail: { code: 'newer_from', newer_from: [newer], in_flight: [newer] } }, { status: 409 })
      }
      if (permanent) return Response.json({ detail: 'unknown ref' }, { status: 400 })
      // Core committed the write but the daemon did not receive its acknowledgement.
      if (writes.length === 1) return Response.json({ detail: 'connection lost' }, { status: 503 })
      return Response.json({ results: [{ to: receipt.to, seq: 3, duplicate: true }] })
    }) as typeof fetch })
  const read = () => JSON.parse(readFileSync(join(dir, 'scheduled-results.json'), 'utf8'))
  return { dir, handoff, receipt, key, start, writes, read, notices, connect: () => { connected = true }, lookups: () => lookups,
    recover: () => { available = true }, confirm: () => { ready = true } }
}

test('the result ledger retains unknown ownership, then replays the same named write after loss of its ACK and a restart', async () => {
  const f = fixture()
  f.handoff.put(f.receipt)
  expect(readdirSync(f.handoff.dir)).toHaveLength(1)
  let client = f.start()
  await client.syncNow(true)
  expect(readdirSync(f.handoff.dir)).toEqual([])
  expect(Object.values(f.read())).toEqual([{ peer: f.receipt }])
  expect(f.writes).toEqual([])
  f.recover()
  await client.syncNow(true)
  expect(f.writes).toEqual([])
  f.confirm()
  await client.syncNow(true)
  expect(f.writes).toHaveLength(1)
  expect(f.writes[0]).toMatchObject({ to: 'atlas', dedupe: f.receipt.dedupe, refs: { call: '37' }, no_reply: true, payload: { text: 'answer' } })
  const before = f.lookups()
  client = f.start()
  await Promise.all([client.syncNow(true), client.syncNow(true)])
  expect(f.lookups()).toBe(before)
  expect(f.writes).toEqual([f.writes[0], f.writes[0]])
  expect(f.read()).toEqual({})
})

test('an unheld quote in the result ledger can leave while take is waiting', async () => {
  const f = fixture()
  f.receipt.ref = '713'
  f.handoff.put(f.receipt)
  f.recover()
  const client = f.start()
  await client.syncNow(true)
  await client.syncNow(true)
  expect(f.writes).toHaveLength(2)
  expect(f.writes[1]).toEqual(f.writes[0])
  expect(f.writes[0]).toMatchObject({ dedupe: f.receipt.dedupe, no_reply: true, payload: { reply_to_id: 'mesh-713', no_reply: true } })
  expect(f.writes[0].refs?.call).toBeUndefined()
  expect(f.read()).toEqual({})
})

test('a permanently refused handoff is archived and a restart does not resend it', async () => {
  const f = fixture(true)
  f.handoff.put(f.receipt)
  f.recover()
  f.confirm()
  await f.start().syncNow(true)
  await f.start().syncNow(true)
  expect(f.writes).toHaveLength(1)
  expect(f.read()).toEqual({})
  const rejected = join(f.dir, 'rejected-peer-results')
  expect(JSON.parse(readFileSync(join(rejected, readdirSync(rejected)[0]!), 'utf8'))).toMatchObject({
    peer: { dedupe: f.receipt.dedupe }, status: 400, error: 'HTTP 400 unknown ref',
  })
})

test('a guarded refusal retries only the private notice until main accepts it, even after a restart', async () => {
  const f = fixture()
  f.receipt.facts = { if_no_newer_from: 'cm51', seen_ids: ['cm51'] }
  f.handoff.put(f.receipt)
  f.recover()
  f.confirm()
  await f.start().syncNow(true)
  expect(f.writes[0]).toMatchObject({ if_no_newer_from: 'cm51', seen_ids: ['cm51'], refs: { call: '37' } })
  expect(f.notices).toEqual([])
  expect(Object.values(f.read())[0]).toHaveProperty('peerNotice')
  f.connect()
  const client = f.start()
  await Promise.all([client.syncNow(true), client.syncNow(true)])
  await f.start().syncNow(true)
  expect(f.writes).toHaveLength(1)
  expect(f.notices).toHaveLength(1)
  expect(f.notices[0]).toMatch(/atlas.*712.*未送出.*if_no_newer_from/)
  expect(f.notices[0].match(/#cm52.*hold the release/g)).toHaveLength(1)
  expect(f.read()).toEqual({})
})

test('two handoffs for one held Call keep independent submission keys through retry', async () => {
  const f = fixture()
  const second = { ...f.receipt, dedupe: 'call:part-two', payload: { text: 'second part' } }
  f.handoff.put(f.receipt)
  f.handoff.put(second)
  f.recover()
  f.confirm()
  await f.start().syncNow(true)
  await f.start().syncNow(true)
  const rows = new Map(f.writes.map(b => [b.dedupe, b.payload.text]))
  expect(rows).toEqual(new Map([[f.receipt.dedupe, 'answer'], [second.dedupe, 'second part']]))
  expect(f.writes.every(b => b.refs.call === '37')).toBe(true)
  expect(f.read()).toEqual({})
})

test('a saved decision from before the upgrade replays the exact named write', async () => {
  const f = fixture()
  f.handoff.put({ ...f.receipt, decision: { call: '37', reply_to: f.receipt.ref, idem: f.key } })
  f.confirm()
  await f.start().syncNow(true)
  await f.start().syncNow(true)
  expect(f.lookups()).toBe(0)
  expect(f.writes.map(b => b.dedupe)).toEqual([f.key, f.key])
})

test('historical ownership resolves a held Call number for its caller and returns the original message reference', async () => {
  const lanes = process.env.GENESIS_LANES
  process.env.GENESIS_LANES = '0'
  const { savedMainCall } = await import('./lanes.ts?past-peer-reply').finally(() => {
    if (lanes === undefined) delete process.env.GENESIS_LANES
    else process.env.GENESIS_LANES = lanes
  })
  const { Journal } = await import('./lanes-state.ts')
  const f = fixture()
  const at = '2026-03-01T00:00:00.000Z'
  const j = new Journal(join(f.dir, 'lanes', 'state.jsonl'), () => Date.parse(at))
  const held = ['424', '425'].map((call, i) => {
    const item = String(122 + i), event = 'item-' + item + '-v1'
    j.write('event', event, 'open', { from: 'chiron', btcc_msg_id: i === 0 ? '12601' : '424', onsen_items: [{ kind: 'call', onsen_item_id: item }] })
    return { call, event, item, claim: 'claim-' + item }
  })
  j.write('main', 'gen', 'in_turn', { pid: 1, prompt_id: 'main-turn', peer_claims: held })
  expect(() => savedMainCall('chiron', '', at, f.dir)).toThrow(/Call 424、Call 425/)
  expect(savedMainCall('chiron', '424', at, f.dir)).toMatchObject({ call: '424', reply_to: '12601' })
  expect(savedMainCall('eve', '424', at, f.dir)).toEqual({ reply_to: '424' })
  expect(savedMainCall('chiron', 'mesh-424', at, f.dir)).toEqual({ call: '425', reply_to: '424' })
})

test('a new claim grants one result key across repeated lookups, restarts and redelivery', () => {
  const f = fixture(), file = join(f.dir, 'claims.json')
  const client = f.start(), open = () => new Claims(file, client, () => {}, () => {})
  const row = { id: '24', kind: 'call', call_id: '37', claim: { id: 'cl-one', taken_at: new Date().toISOString() },
    version: 1, refs: [], payload: {} } as InboxItem
  const claims = open()
  try {
    claims.taken(row, itemRef(row))
    expect(claims.reservePeerResultKey(row.id, 'wrong claim')).toBeUndefined()
    expect(claims.reservePeerResultKey(row.id, 'cl-one')).toBe(f.key)
    expect(claims.reservePeerResultKey(row.id, 'cl-one')).toBeUndefined()
    const reopened = open()
    reopened.taken(row, itemRef(row))
    expect(reopened.reservePeerResultKey(row.id, 'cl-one')).toBeUndefined()
    reopened.stop()
  } finally { claims.stop(); client.stop() }
})

test('a reserved first result keeps its claim key across a lost ACK and restart', async () => {
  const f = fixture(false, true)
  f.handoff.put(f.receipt)
  f.recover()
  f.confirm()
  await f.start().syncNow(true)
  await f.start().syncNow(true)
  expect(f.writes.map(b => b.dedupe)).toEqual([f.key, f.key])
  expect(f.lookups()).toBe(1)
})

test('historical Call evidence follows file order at equal timestamps and waits for a torn append', async () => {
  const { Journal } = await import('./lanes-state.ts')
  const { appendFileSync, writeFileSync } = await import('node:fs')
  const path = join(fixture().dir, 'state.jsonl'), at = '2026-12-01T00:00:00.000Z'
  let time = Date.parse(at)
  const j = new Journal(path, () => time)
  j.write('main', 'g', 'in_turn', { pid: 11, prompt_id: 'p' })
  j.write('msg', 'm', 'bound', { gen: 'g', prompt_id: 'p', event: 'e', onsen_items: [{ kind: 'call', onsen_item_id: 'a' }] })
  const past = () => Journal.peerTurn(path, at, 'm')
  expect(past).toThrow(/missing peer claim evidence/)
  j.write('main', 'g', 'in_turn', { peer_claims: [{ call: '99', item: 'a', event: 'e', claim: 'first' }] })
  j.write('event', 'e', 'open', { from: 'eve', btcc_msg_id: 'before' })
  j.write('event', 'e', 'open', { btcc_msg_id: 'after' })
  time++
  j.write('main', 'g', 'idle', { peer_claims: null })
  j.write('main', 'new', 'in_turn', { pid: 22, prompt_id: 'q', peer_claims: [] })
  j.write('msg', 'm', 'done', { event: null })
  j.write('event', 'e', 'done', { btcc_msg_id: 'later' })
  expect(past().lastMain?.peer_claims[0].claim).toBe('first')
  expect(past().get('msg', 'm')?.event).toBe('e')
  expect(past().get('event', 'e')).toMatchObject({ from: 'eve', btcc_msg_id: 'after' })
  appendFileSync(path, '{"rec":"event",')
  expect(past).toThrow(/incomplete peer claim evidence/)
  appendFileSync(path, '"id":"e","ts":"' + at + '","btcc_msg_id":null}\n')
  expect(past().get('event', 'e')?.btcc_msg_id).toBeUndefined()
  rmSync(join(dirname(path), 'journal-index.v2.sqlite'))
  expect(past().lastMain?.id).toBe('g')
  writeFileSync(path, '')
  expect(past().lastMain).toBeNull()
})
