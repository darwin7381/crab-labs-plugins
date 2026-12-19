import { expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OnsenClient } from './onsen-client.ts'

function offline() {
  const dir = mkdtempSync(join(tmpdir(), 'spool-memory-'))
  const paths: string[] = []
  const client = new OnsenClient({ dir, agent: 'probe', base: 'https://probe.invalid', record: true,
    log: () => {}, joeyChat: () => '42', credential: () => 'synthetic',
    fetch: async url => { paths.push(new URL(url).pathname); throw Error('offline') } })
  return { client, paths }
}
const status = JSON.stringify({ k: 's', r: { state: 'busy', detail: { padding: 'x'.repeat(4000) } } }) + '\n'
const report = (item_id: string) => ({ item_id, body: { claim_id: 'c', outcome: 'in_session' as const, session_id: 's' } })

// Check work done before the failure, independent of GC timing and allocator reuse.
async function countDecodes(run: () => Promise<unknown>) {
  const parse = JSON.parse
  let rows = 0
  JSON.parse = (s, reviver) => {
    if (typeof s === 'string' && s.startsWith('{"k":"s",')) rows++
    return parse(s, reviver)
  }
  try { await run() } finally { JSON.parse = parse }
  return rows
}

test('one blocked priority report cannot materialize later windows before the first PUT', async () => {
  const { client, paths } = offline()
  client.recordItemReport(report('first'))
  appendFileSync(client.spool, status.repeat(1000))
  client.recordItemReport(report('last'))
  const rows = await countDecodes(() => client.syncNow(true))
  expect(paths).toEqual(['/v1/items/first/report'])
  expect(rows).toBeLessThan(530) // at most two 1 MiB windows
  expect(client.hasItemReports()).toBe(true)
})

test('offline history joins edits across generations without parsing the status backlog', async () => {
  const { client } = offline()
  const base = { agent: 'probe', chat: '42', client_msg_id: '12', direction: 'in', idem_key: 'a' }
  const at = '2026-12-18T20:00:00Z'
  writeFileSync(client.spoolOld, JSON.stringify({ k: 'm', r: { ...base, sent_at: at, body: 'before' } }) + '\n' + status.repeat(500))
  writeFileSync(client.spool, status.repeat(500) + JSON.stringify({ k: 'e', r: { ...base, kind: 'edit', target_client_msg_id: '12', at, body: 'after' } }))
  const rows = await countDecodes(async () => {
    expect(await client.queryHistory({ limit: 1 }, 'hook')).toContain('after')
    expect(client.findInbound('42', '12')?.body).toBe('before')
  })
  expect(rows).toBe(0)
})
