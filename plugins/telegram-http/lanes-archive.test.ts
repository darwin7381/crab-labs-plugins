import { expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LaneArchive, recentArchivedLanes, type SavedThread } from './lanes-archive.ts'
import type { Lane } from './lanes.ts'

test('archive offsets survive a torn tail, a second archival and a restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lane-archive-'))
  let archive = new LaneArchive(dir)
  const row: Lane = {
    id: 'agent.worker.1', kind: 'worker', n: 1, session_id: 's', thread: 't', status: 'idle', created: 'old', last: 'old',
    transcript: 'old.jsonl', runs: 2, tokens_in: 0, tokens_out: 0, title: '跨行\n文字🙂', anchor: 'knowledge/lines/a.md'
  }
  try {
    const thread: SavedThread = { value: { id: row.thread, lane: row.id, peer: 'desk', hops: 2, tokens: 7,
      created: 'old', last: 'old', key_kind: 'item', key: 'task', state: 'open' }, indexedKey: 'item/task',
      sent: { owner: row.id, state: 'open', item: null, n: 4 } }
    archive.append([row], new Map([[row.id, thread]]))
    expect(archive.read(row.id)).toEqual(row)
    expect([...recentArchivedLanes(dir, 'n')]).toEqual([row])
    expect([...recentArchivedLanes(dir, 'z')]).toEqual([])
    appendFileSync(archive.path, '{"id":')
    archive.close()
    archive = new LaneArchive(dir)
    archive.append([{ ...row, runs: 3 }])
    archive.close()
    archive = new LaneArchive(dir)
    expect(archive.read(row.id)).toEqual({ ...row, runs: 3 })
    expect([...archive.summaries()]).toHaveLength(1)
    expect(archive.threadKey('item/task')).toBe(row.thread)
    expect(archive.readThread(row.thread)).toEqual(thread)
    expect([...archive.threads('desk')].map(t => t.last)).toEqual(['old'])
  } finally { archive.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('a returning thread restores its archived worker; listing and recurring history lookups have bounded fs reads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lane-archive-route-'))
  try {
    const p = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, 'test-fixtures/history-reads.ts'), dir],
      { env: { ...process.env, HOME: dir }, stdout: 'pipe', stderr: 'pipe' })
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
    expect(stderr).toBe('')
    expect(code).toBe(0)
    const reads = JSON.parse(stdout)
    expect(Object.keys(reads)).toEqual(['lastRunFresh', 'handBackBlock', 'openedBy', 'listLanes', 'ledgerQueryTool', 'restoreLines', 'savedMainCall', 'savedMainCallAppend'])
    for (const n of Object.values(reads)) expect(n).toBeLessThanOrEqual(64 * 1024)
  } finally { rmSync(dir, { recursive: true, force: true }) }
}, 20000)

for (const table of ['lane','thread'] as const) test('review4 2 paused '+table+' status export releases its read snapshot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'archive-status-'))
  const archive = new LaneArchive(dir), other = new LaneArchive(dir)
  const db = archive['db']
  try {
    const ids = Array.from({length:257}, (_,n)=>String(n))
    db.transaction(()=>{
      for (const id of ids) db.query(`INSERT INTO ${table}(id) VALUES(?)`).run(id)
    }).immediate()
    const iterator: Generator<{id:string}> = table === 'lane' ? archive.summaries() : archive.threads()
    expect(iterator.next().value?.id).toBe('0')
    await Promise.resolve()
    other['db'].exec('UPDATE meta SET invalid=invalid+1')
    db.exec('UPDATE meta SET invalid=invalid+1')
    expect(Array.from(iterator, row=>row.id)).toEqual(ids.sort().slice(1))
    expect(db.query('SELECT invalid FROM meta').get()).toEqual({invalid:2})
  } finally { other.close(); archive.close(); rmSync(dir,{recursive:true,force:true}) }
})

for (const table of ['lane','thread'] as const) test('review5 12 compact during '+table+' status pagination preserves all IDs exactly once', () => {
  const dir = mkdtempSync(join(tmpdir(),'archive-compact-')), archive = new LaneArchive(dir)
  try {
    const rows = Array.from({length:257},(_,n)=>({id:'w'+n,thread:'t'+n,n,kind:'worker',last:'now'} as Lane))
    const threads = new Map(rows.map(l=>[l.id,{value:{id:l.thread,lane:l.id,peer:'desk'}} as SavedThread]))
    archive.append(rows,threads)
    const iterator = table==='lane' ? archive.summaries() : archive.threads('desk')
    const first = iterator.next().value!.id
    archive.append([rows[0]!],threads)
    expect(archive.compact()).toBe(true)
    const ids = [first,...Array.from(iterator as Generator<{id:string}>, r=>r.id)]
    expect(ids.sort()).toEqual(rows.map(r=>table==='lane'?r.id:r.thread).sort())
  } finally { archive.close(); rmSync(dir,{recursive:true,force:true}) }
})

test('review6 10 upgrade the old peer index for bounded id pages without sorting', () => {
  const dir = mkdtempSync(join(tmpdir(),'thread-index-'))
  let archive = new LaneArchive(dir)
  try {
    archive['db'].exec('DROP INDEX IF EXISTS thread_peer_id; CREATE INDEX IF NOT EXISTS thread_peer ON thread(peer)')
    archive.close()
    archive = new LaneArchive(dir)
    const plan = archive['db'].query(`EXPLAIN QUERY PLAN SELECT id,lane,peer,state,stopped,stopped_at,last,key_kind,alias_of
      FROM thread WHERE id>? AND id<=? AND peer=? ORDER BY id LIMIT 128`).all('','z','desk')
    expect(JSON.stringify(plan)).toContain('peer=? AND id>? AND id<?')
    expect(JSON.stringify(plan)).not.toContain('TEMP B-TREE')
  } finally { archive.close(); rmSync(dir,{recursive:true,force:true}) }
})
