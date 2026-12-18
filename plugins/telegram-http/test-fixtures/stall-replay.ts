// Offline only. Run with env -i and --no-env-file. Never start server.ts,
// restore real processes, open recorded paths or log records (even on error).
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Journal } from '../lanes-state.ts'
import { laneHistory } from '../lanes-history.ts'
import { daemonChildren } from '../children-daemon.ts'
import { WatchWork } from '../watch-work.ts'
import { DeliveryFacts, LanesTap } from '../onsen-status.ts'

const root = mkdtempSync(resolve('.stall-replay-'))
const dir = join(root, '.lanes')
Object.assign(process.env, { HOME: root, TMPDIR: root, CLAUDE_CONFIG_DIR: root, LANES_DIR: dir,
  LANES_ROUTER: join(import.meta.dir, 'lab-router.json'), GENESIS_LANES: '1', LANES_MAX: '0', LANES_WAKE_DECIDE: '', GENESIS_LOGOS_URL: '', TYPESAFE_KEY_FILE: '/dev/null',
  LANES_CLAUDE_BIN: '/nonexistent', CRAB_LABS_PLUGINS_ENV: '/dev/null' })
globalThis.fetch = (() => { throw Error('offline') }) as any
let journal: Journal | undefined, phase = 'init'
let selects = 0, decoded = 0
async function time<T>(name: string, fn: () => T) {
  phase = name
  selects = decoded = 0
  const cpu = process.cpuUsage(), start = performance.now()
  const result = await fn()
  const elapsed = performance.now() - start, used = process.cpuUsage(cpu)
  console.log(name, elapsed.toFixed(2), ((used.user + used.system) / 1000).toFixed(2), selects, decoded)
  return result
}
try {
  const L = await import('../lanes.ts')
  // Initialize empty, then fold the snapshot. Timers must not run boot
  // recovery or sweeps against the snapshot while the harness is running.
  globalThis.setInterval = globalThis.setTimeout = (() => ({ unref() {} })) as any
  L.lanesInit({ workspaceDir: root, transcriptDir: root, stateDir: root, role: 'tg', agent: 'bench', log() {} } as any)
  L.__setMailWaiting(async () => ({ ok: true, items: [] }))
  const j = journal = L.__journal(), events = L.__events()
  mkdirSync(join(root, 'lanes'), { recursive: true })
  const input = join(root, "lanes", "state.jsonl")
  copyFileSync(process.argv[2]!, input)
  chmodSync(input, 0o600)
  await time("import", () => j["store"]!.import(input))
  console.log('wall ms / cpu ms / run lookups / completed scan + lastRun bodies')
  console.log('lines', await time('Journal.load', () => j.load(true, dir, () => { throw Error('index') })))
  const c = j['store']!, db = c['db']
  const now = db.query<{ t: number }, []>('SELECT max(ms) AS t FROM finished').get()!.t
  Date.now = () => now // keep the 30-minute children window reproducible
  // No state.json supplied. Approximate default 7-day archive policy using
  // distinct recently active lanes. All transcript paths are synthetic.
  const lanes = db.query<{ id: string }, [number]>("SELECT DISTINCT lane AS id FROM finished WHERE rec='run' AND lane IS NOT NULL AND ms>=? ORDER BY lane").all(now - 7 * 86400000)
  console.log('visible estimate', lanes.length, 'store bytes', statSync(db.filename).size)
  const table = Object.fromEntries(lanes.map(({ id }, i) => [id, { id, status: 'idle', runs: 1, kind: 'reflex',
    last: new Date(now).toISOString(), session_id: 'l' + i, transcript: join(root, 'l' + i + '.jsonl') }]))
  const scan = c.scan.bind(c), lastRun = c.lastRun.bind(c)
  c.scan = function* (...args) { for (const r of scan(...args)) { decoded++; yield r } }
  c.lastRun = id => { selects++; const r = lastRun(id); if (r) decoded++; return r }
  const header = c.lastRunHead?.bind(c)
  if (header) c.lastRunHead = id => { selects++; return header(id) }
  const sid = randomUUID(), live = lanes.slice(0, 4).map(({ id }) => ({ id, since: new Date().toISOString() }))
  const source = { LANES_ON: true, __journal: () => j, __lanesState: () => ({ lanes: table }), mainGenRow: () => null,
    mainSessionId: () => sid, runningLanes: () => live }
  const registry = { o: { workspace: root }, entries: () => [] }
  const work = new WatchWork(dir, root, () => null, () => null, () => undefined)
  const view = () => daemonChildren(root, registry as any, source as any, () => null)
  const children = view()
  await time('ChildrenReader.read', () => children.read())
  await time('transcriptFor', () => children.transcriptFor(live[0]!.id))
  for (let i = 0; i < 3; i++) await time('observation(4)', () => {
    const reader = view() // expired 2-second cache
    L.mainQueueCounts(true)
    reader.read()
    work.sessions({ sessions: live.map(l => ({ kind: 'lane', id: l.id, blockers: [] })) } as any, id => reader.transcriptFor(id), 'bench')
    reader.read()
  })
  await time('lanesHealth', () => L.lanesHealth())
  await time('batchTick', () => L.batchTick(0))
  await time('digestInfo', () => L.__digest())
  await time('activityList(24h)', () => L.activityList(undefined, now))
  await time('activityList(empty)', () => L.activityList(undefined, now + 2 * 86400000))
  await time('memoryFacts', () => L.memoryFacts())
  await time('peerThread', () => L.peerThread('bench'))
  await time('receiptMet', () => events.receiptMet('bench'))
  await time('peerTurn', () => Journal.peerTurn(j.path, new Date(now).toISOString(), 'bench', dir).close())
  const tap = new LanesTap({ gen: () => null, facts: new DeliveryFacts({ agent: 'bench', sink() {} }), joey: () => null, changed() {} })
  let ended = 0
  tap.o.turnEnded = () => { ended++ }
  L.observeLanes({ journal: (r, line) => tap.journal(r, line) })
  const ev = { id: 'bench-alert', from: 'alert-dispatcher', source: 'mesh', text: '[P2] bench',
    verified: true, meta: {}, notif: { method: '', params: {} } } as const
  let syncs = 0, syncMs = 0
  const index = laneHistory(dir), sync = index.sync.bind(index)
  index.sync = name => {
    const start = performance.now()
    try { return sync(name) } finally { syncs++; syncMs += performance.now() - start }
  }
  const decision = await time('routeEvent', () => L.routeEvent(ev as any))
  console.log('route index sync calls / ms', syncs, syncMs.toFixed(2))
  index.sync = sync
  if (!decision.lane) throw Error('no lane')
  const run = { lane: decision.lane, event: ev.id, ev, run: 'bench' }
  await time('spawn journal + tap', () => j.write('run', 'bench', 'running', run))
  await time('exit journal + turn_end', () => j.write('run', 'bench', 'exited', { reason: 'normal' }))
  if (ended !== 1) throw Error('tap')
  events.open('bench-report', { owner: 'bench', class: 'alert', obligations: [{ kind: 'joey', level: 'line' }] })
  await time('request(matter)', () => events.request('bench-report', 'notify_joey', { kind: 'joey', level: 'line', subject: 'bench' }))
  writeFileSync(join(dir, 'main-expected'), sid)
  const hook = (event: string, fields: object) => L.__mainEvent({ event, pid: process.pid, session_id: sid, ...fields })
  await time('SessionStart', () => hook('SessionStart', { source: 'startup' }))
  for (let i = 0; i < 2; i++) {
    const id = 'bench-d' + i
    j.write('msg', id, 'queued', { kind: 'digest', cards: [-1] })
    await time('bind + cardsTold', () => hook('UserPromptSubmit', { prompt_id: 'bench', dids: [id] }))
    if (j.get('msg', id)?.state !== 'bound') throw Error('bind')
  }
  // Synthetic ledger only. The supplied state journal contains no ledger.
  const file = join(dir, 'ledger.jsonl')
  const ledger = (kind: string, refs: object) => JSON.stringify({ lane: 'main', kind, refs }) + '\n'
  let rows = ''
  for (let i = 0; i < 10000; i++) {
    const id = String(i)
    rows += ledger('commitment', { from: 'main-tool', id }) + ledger('action', { commitment_done: id })
  }
  writeFileSync(file, rows)
  const history = index.sync('ledger')
  await time('openPromises(10000 settled)', () => history.promises())
} catch {
  console.error('failed at', phase)
  process.exitCode = 1
} finally {
  journal?.close()
  laneHistory(dir).close()
  rmSync(root, { force: true, recursive: true })
}
