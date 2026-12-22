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
const report = (item_id: string) => ({ item_id, body: { claim_id: 'c', at: '2026-12-18T20:00:00Z', outcome: 'in_session' as const, session_id: 's' } })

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

test('priority reports across windows precede the first status, including retries and appends during a PUT', async () => {
  const { client, paths } = offline()
  let retries = 0
  client.cfg.onRetry = () => { retries++ }
  const first = report('first'), last = report('last')
  client.recordItemReport(first)
  appendFileSync(client.spool, status.repeat(300))
  client.recordItemReport(last)
  client.cfg.fetch = async (url, init) => {
    const path = new URL(url).pathname
    paths.push(path)
    if (path.endsWith('/first/report')) client.recordItemReport(report('new'))
    if (path.endsWith('/batch')) {
      if (paths.length === 3) return new Response(null, { status: 503 })
      return Response.json({ results: JSON.parse(String(init!.body)).items.map(() => ({ id: 1 })) })
    }
    return Response.json({ data: { state: 'claimed' } })
  }
  await client.syncNow(true)
  expect(paths).toEqual(['/v1/items/first/report', '/v1/items/last/report', '/status/batch'])
  expect(retries).toBe(0)
  await client.syncNow(true)
  expect(paths.slice(3)).toEqual(['/v1/items/new/report', '/status/batch', '/status/batch'])
  expect(retries).toBe(1)
  expect(client.pendingBytes()).toBe(0)
  expect(client.hasItemReports()).toBe(false)
})

test('an older report can predate the live counter and must not displace a new priority report', async () => {
  const { client, paths } = offline()
  writeFileSync(client.spool, JSON.stringify({ k: 'ir', r: report('old') }) + '\n' + status)
  client.recordItemReport(report('new'))
  client.cfg.fetch = async url => {
    const path = new URL(url).pathname
    paths.push(path)
    return path.endsWith('/batch') ? new Response(null, { status: 503 }) : Response.json({ data: { state: 'claimed' } })
  }
  await client.syncNow(true)
  expect(paths).toEqual(['/v1/items/old/report', '/v1/items/new/report', '/status/batch'])
})
