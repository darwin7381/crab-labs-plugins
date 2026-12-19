// One synthetic event per fresh process. run.sh selects a copy of the plugin.
// No daemon, credentials, peer calls, snapshots, or network. Both transports are stubs.
import { heapStats, memoryUsage } from 'bun:jsc'
import { appendFileSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMain } from '../../plugins/telegram-http/lanes-main.ts'
import { Journal } from '../../plugins/telegram-http/lanes-state.ts'
import { genuineAssistantAfterFile } from '../../plugins/telegram-http/liveness.ts'
import { OnsenClient } from '../../plugins/telegram-http/onsen-client.ts'
import { programRecord } from '../../plugins/telegram-http/screen-status.ts'

const MiB = 1024 ** 2
const [mode, a, b, c] = Bun.argv.slice(2)
const dir = mkdtempSync(join(tmpdir(), 'heap-spike-'))
const now = Date.now(), at = new Date(now).toISOString()
const noop = () => {}
function fill(path: string, mib: number, row: object) {
  const line = JSON.stringify(row) + '\n'
  const block = line.repeat(Math.ceil(256 * 1024 / Buffer.byteLength(line)))
  for (let i = 0; i < mib * MiB; i += Buffer.byteLength(block)) appendFileSync(path, block)
}
function sample() {
  const { rss, heapUsed, external } = process.memoryUsage()
  const { heapSize, extraMemorySize, objectCount } = heapStats()
  return { rss, heapUsed, external, heapSize, extraMemorySize, objectCount, peakRSS: memoryUsage().peak }
}
async function measure(run: () => Promise<unknown>) {
  Bun.gc(true)
  const before = sample()
  const start = performance.now()
  const result = await run()
  const ms = performance.now() - start, after = sample()
  await Bun.sleep(0)
  Bun.gc(true)
  const gc = sample()
  console.log(JSON.stringify({ mode, args: Bun.argv.slice(3), result, ms: +ms.toFixed(1), before, after, gc }))
}

async function mainEvent() {
  const total = +a, recent = +b, items = +c
  const path = join(dir, 'main.jsonl')
  // Sparse non-Latin text forces a two-byte string for a decoded window.
  const row = { type: 'user', message: { content: [{ type: 'tool_result', content: '測' + 'x'.repeat(4000) }] } }
  fill(path, total - recent, { ...row, timestamp: new Date(now - 3600_000).toISOString() })
  fill(path, recent, { ...row, timestamp: at })
  const sid = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', pid = 123
  const journal = new Journal(join(dir, 'state.jsonl'))
  journal.write('main', String(pid), 'idle', { pid, session_id: sid, transcript_path: path })
  let reads = 0
  const main = createMain({ journal, agent: 'probe', usageWall: () => ({ walled: true, clearedMs: null }),
    offer: async () => true, streamOpen: () => true, pidAlive: () => true, info: () => null, done: noop, undone: noop,
    tellJoey: noop, log: noop, expectedSession: () => [sid], refused: noop, genChanged: noop, context: () => '',
    genuineAfter: (file, since) => { reads++; return genuineAssistantAfterFile(file, since) } })
  main.initMain()
  const hook = { pid, session_id: sid, prompt_id: 'p' }
  await main.mainEvent({ ...hook, event: 'UserPromptSubmit' })
  for (let i = 0; i < items; i++) journal.write('msg', String(i), 'bound', {
    kind: 'joey', gen: String(pid), prompt_id: 'p', bound_at: at, notif: { params: { content: 'test' } },
  })
  await measure(async () => {
    if (mode === 'compact') {
      await main.mainEvent({ ...hook, event: 'SessionStart', source: 'compact', transcript_path: path })
      const bound = journal.pending('msg', r => r.state === 'bound').length
      if (bound !== items || reads || main.mainPhase() !== 'in_turn') throw Error('compact case did not run')
      return { bytes: statSync(path).size, reads, bound }
    }
    await main.mainEvent({ ...hook, event: 'StopFailure', error: 'rate_limit' })
    const queued = journal.pending('msg', r => r.state === 'queued').length
    if (queued !== items || reads !== items || main.mainPhase() !== 'walled') throw Error('wall case did not run')
    return { bytes: statSync(path).size, reads, queued }
  })
  journal.close()
}

async function spool() {
  let attempts = 0, bodyBytes = 0
  const client = new OnsenClient({ agent: 'probe', base: 'https://probe.invalid', record: true, dir, log: noop,
    credential: () => 'synthetic', fetch: async (_, init) => {
      attempts++
      if (typeof init?.body === 'string') bodyBytes += Buffer.byteLength(init.body)
      throw Object.assign(Error('offline'), { name: 'TimeoutError' })
    } })
  const detail = { heartbeat_s: 15, walled: { kind: 'weekly' }, counts: { agents: 0, shells: 0, pending: 1 } }
  const status = { k: 's', r: { agent: 'probe', idem_key: 'synthetic', state: 'walled', at, detail } }
  const ir = { k: 'ir', r: { item_id: 'i', body: { claim_id: 'c', at, outcome: 'in_session' as const, session_id: 's' } } }
  if (mode === 'reports') client.recordItemReport(ir.r)
  fill(client.spool, +a, mode === 'reports' ? ir : status)
  const bytes = statSync(client.spool).size
  await measure(async () => {
    let chars = 0
    if (mode === 'history') chars = (await client.queryHistory({ limit: 5 }, 'hook')).length
    else await client.syncNow(true)
    if (!attempts) throw Error('offline stub was not called')
    return { bytes, attempts, bodyBytes, chars }
  })
}
try {
  if (mode === 'wall' || mode === 'compact') await mainEvent()
  else if (mode === 'observation') {
    const o = programRecord({ state: 'walled', detail: { walled: { kind: 'weekly' } } }, { now, session_id: 'probe' }).observation
    const small = Buffer.byteLength(JSON.stringify(o))
    o.background = { agents: 20, shells: 0, tasks: 0, monitors: 0, agent_details: Array.from({ length: 20 }, (_, i) =>
      ({ id: String(i), description: '例'.repeat(60), what: '例'.repeat(120), result: '例'.repeat(300), last_activity_at: at })) }
    console.log(JSON.stringify({ mode, small, with20Rows: Buffer.byteLength(JSON.stringify(o)) }))
  } else if (['fifo', 'history', 'reports'].includes(mode)) await spool()
  else throw Error('use run.sh')
} finally { rmSync(dir, { recursive: true, force: true }) }
