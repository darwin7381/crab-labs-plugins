import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OnsenClient } from './onsen-client.ts'
import { PeerResultHandoff, peerResultKey, type PeerResult } from './peer-results.ts'

const clean: string[] = []
afterEach(() => { for (const dir of clean.splice(0)) rmSync(dir, { recursive: true, force: true }) })
function fixture(permanent = false) {
  const dir = mkdtempSync(join(tmpdir(), 'peer-result-'))
  clean.push(dir)
  const handoff = new PeerResultHandoff(join(dir, 'admissions'))
  const receipt: PeerResult = { to: 'atlas', ref: '712', at: '2026-03-01T00:00:00.000Z', dedupe: 'call:submission',
    payload: { text: 'answer', no_reply: true }, facts: { no_reply: true } }
  const key = peerResultKey('24', 'cl-one')
  let lookups = 0, ready = false, available = false
  const writes: any[] = []
  const start = () => new OnsenClient({ dir, base: 'http://127.0.0.1/api/onsen', agent: 'adam', log: () => {}, record: false,
    credential: () => 'test-member', canSync: () => ready, peerResults: { handoff, resolve(to, ref, at) {
      lookups++
      expect([to, ref, at]).toEqual([receipt.to, receipt.ref, receipt.at])
      if (!available) throw new Error('history temporarily unavailable')
      return ref === '712' ? { call: '37', reply_to: ref, result: { at, idem: key } } : { reply_to: ref }
    } }, fetch: (async (_url, init) => {
      writes.push(JSON.parse(String(init?.body)))
      if (permanent) return Response.json({ detail: 'unknown ref' }, { status: 400 })
      // Core committed the write but the daemon did not receive its acknowledgement.
      if (writes.length === 1) return Response.json({ detail: 'connection lost' }, { status: 503 })
      return Response.json({ results: [{ to: receipt.to, seq: 3, duplicate: true }] })
    }) as typeof fetch })
  const read = () => JSON.parse(readFileSync(join(dir, 'scheduled-results.json'), 'utf8'))
  return { dir, handoff, receipt, key, start, writes, read, lookups: () => lookups,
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
