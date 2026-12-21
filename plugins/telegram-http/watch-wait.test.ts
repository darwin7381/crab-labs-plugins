import { afterEach, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WatchStarts } from './watch-starts.ts'
import { osProcStart } from './onsen-status.ts'
import { Watch } from './watch-tool.ts'
import { memberView } from './watch-view.ts'
import { conditions, evaluateWait, timeoutSeconds, waitForWatch } from './watch-wait.ts'
import { watchAuthorized } from './watch-http.ts'
import { startBotApiMock } from './test-fixtures/tg-bot-api-mock.ts'
import { tgDaemonFixture } from './test-fixtures/tg-daemon.ts'

const startTgDaemon = tgDaemonFixture(afterEach)

const epoch = Date.parse('2026-12-11T08:00:00Z')
const iso = (ms: number) => new Date(ms).toISOString()
const ok = (data: any) => ({ status: 200, json: data })
const base = { agent: 'self', children: () => null, transcript: () => null, localStatus: () => ({ state: 'idle' }) }
const row = (state: string, id = 'r1') => ({ id, state, title: '核對結果', kind: 'subagent', last_activity_at: iso(epoch-20_000), last_text: '核對完成' })

// Resolved I/O wins the race. Advance the injected clock only when the timer fires.
function ticking(advance: (ms: number) => void) {
  return (ms: number,signal: AbortSignal) => new Promise<void>(resolve => {
    const t = setTimeout(() => { advance(ms); resolve() },2)
    signal.addEventListener('abort',() => clearTimeout(t),{ once: true })
  })
}

test('done, idle, stuck, changed and quiet check the precise edge, age and scope', () => {
  const view = (state: string, kind: string, rows: any[] = [], fields: any = {}) => memberView({ agent: 'a', state, reported_at: iso(epoch),
    since: iso(epoch-120_000), verdict: { kind, since: iso(epoch-120_000) }, background: { agents: rows.filter(r => r.state === 'running').length, agent_details: rows }, ...fields },epoch,false)
  const busy = view('busy','working',[row('running')]), idle = view('idle','idle'), stuck = view('busy','tool_hung')
  const done = view('busy','working',[row('finished')])
  const hit = (rule: string, current: typeof busy, prev?: typeof busy) => evaluateWait(current,prev,conditions(rule),epoch,'self',false)
  expect(hit('done',done,busy)).toMatchObject({ cond: 'done', member: 'a', row: 'r1', text: '核對完成' })
  expect(hit('done',done,done)).toBeNull(); expect(hit('done',idle)).toBeNull(); expect(hit('done',idle,busy)?.cond).toBe('done')
  expect(hit('idle:120',idle)?.cond).toBe('idle'); expect(hit('idle:121',idle)).toBeNull()
  expect(hit('idle',view('idle','idle',[row('running')]))).toBeNull()
  expect(hit('idle',view('idle','idle',[],{ background: { shells: 1 } }))).toBeNull()
  expect(hit('stuck',stuck)?.cond).toBe('stuck'); expect(hit('stuck:121',stuck)).toBeNull()
  expect(hit('stuck:0',view('busy','walled'))).toBeNull()
  expect(hit('changed',stuck,busy)?.cond).toBe('changed'); expect(hit('changed',busy,busy)).toBeNull()
  expect(hit('quiet:20',busy)?.row).toBe('r1'); expect(hit('quiet:21',busy)).toBeNull(); expect(hit('quiet:1',done)).toBeNull()
  expect(hit('done,stuck:90',stuck)?.cond).toBe('stuck')
  expect(hit('stuck',view('busy','tool_hung',[],{ reported_at: iso(epoch-80_000) }))).toBeNull()
  for (const bad of ['quiet','done:3','changed:1','stuck:-1','unknown','done,']) expect(() => conditions(bad)).toThrow()
  expect(timeoutSeconds('20m')).toBe(1200); expect(() => timeoutSeconds('-1')).toThrow()
})

test('member-level conditions in --mine apply only to an owner of watched work, including a job returned in a reduced card', () => {
  const card = (kind: string, owner: string, state = 'busy') => memberView({ id: 'runner', full: false, state, reported_at: iso(epoch), since: iso(epoch-200_000),
    verdict: { kind, since: iso(epoch-200_000) }, background: { agent_details: [{ ...row('finished'), kind: 'job', for: owner }] } },epoch,false,false,'self')
  const busy = card('working','self'), stuck = card('tool_hung','self')
  const hit = (m: typeof busy, rule: string) => evaluateWait(m,busy,conditions(rule),epoch,'self',true)
  expect(hit(stuck,'stuck')?.cond).toBe('stuck')
  expect(hit(stuck,'changed')?.cond).toBe('changed')
  expect(hit(card('idle','self','idle'),'idle:180')?.cond).toBe('idle')
  expect(hit(card('tool_hung','other'),'stuck')).toBeNull()
  expect(hit(card('idle','self','idle'),'done')).toBeNull()
})

test('offline uses the last report or an explicit offline state, including a reduced peer and a member who never reported', () => {
  const peer = (seconds: number | null, fields = {}) => memberView({ agent: 'peer', reported_s_ago: seconds, state: 'idle', ...fields }, epoch, false, true)
  const check = (seconds: number | null, rule: string, fields = {}) => evaluateWait(peer(seconds, fields), undefined, conditions(rule), epoch, 'self', false)
  expect(conditions('offline')[0]?.seconds).toBe(90)
  expect(check(89, 'offline')).toBeNull()
  expect(check(90, 'offline')).toEqual({ member: 'peer', cond: 'offline', text: '最後回報 15:58（1 分前）' })
  expect(check(3, 'offline:3')?.cond).toBe('offline')
  expect(check(0, 'stuck:300', { observation: { presence: 'offline' } })?.cond).toBe('offline')
  expect(check(null, 'offline')?.text).toBe('從未回報')
  expect(check(89, 'stuck:10')).toBeNull()
  expect(check(90, 'stuck:10')?.cond).toBe('offline')
  expect(check(119, 'stuck')).toBeNull()
  expect(check(120, 'stuck')?.cond).toBe('offline')
  expect(evaluateWait(peer(null), undefined, conditions('offline'), epoch, 'self', true)).toBeNull()
})

test('a member can stop reporting mid-wait, including when the old server accepts stuck but rejects offline', async () => {
  for (const [rule, status, threshold] of [['offline:12', 404, 12], ['stuck:3', 400, 90], ['stuck', 400, 120]] as const) {
    let now = epoch
    const polls: string[] = []
    const watch = new Watch({ ...base, now: () => now, request: async (_, path) => {
      if (path.startsWith('/v1/watch/wait')) {
        const q = new URL(path, 'http://127.0.0.1').searchParams.get('until')!
        polls.push(q)
        return q.includes('offline') ? { status, json: {} } : ok({ hit: null })
      }
      // Last heartbeat at t=10s. Re-reading this member does not reset its report clock.
      return ok({ members: [{ agent: 'peer', state: 'busy', reported_s_ago: Math.max(0, (now - epoch) / 1000 - 10) }] })
    } })
    const result = await waitForWatch(watch, { who: 'peer' }, rule, 180, undefined, ticking(ms => { now += ms }))
    expect(result).toEqual({ code: 0, text: 'offline　peer　最後回報 16:00（' + Math.floor(threshold / 60) + ' 分前）' })
    expect(now - epoch).toBe((10 + threshold) * 1000)
    expect(polls[0]).toBe(rule.startsWith('stuck') ? rule + ',offline:' + threshold : rule)
  }
})

test('a 400 for offline wakes a never-reporting peer immediately; other conditions still use upstream edges', async () => {
  let now = epoch, never = true
  const polls: string[] = []
  const watch = new Watch({ ...base, now: () => now, request: async (_, path) => {
    if (!path.startsWith('/v1/watch/wait')) return ok({ members: [{ id: 'peer', state: 'idle', reported_s_ago: never ? null : 1 }] })
    const q = new URL(path, 'http://127.0.0.1').searchParams.get('until')!
    polls.push(q)
    return q.includes('offline') ? { status: 400, json: {} } : ok({ hit: { member: 'peer', cond: 'done' } })
  } })
  const wait = (rule: string) => waitForWatch(watch, { who: 'peer' }, rule, 25, undefined, ticking(ms => { now += ms }))
  expect(await wait('offline')).toEqual({ code: 0, text: 'offline　peer　從未回報' })
  expect(now).toBe(epoch)
  never = false
  expect(await wait('done,stuck')).toEqual({ code: 0, text: 'done　peer' })
  expect(polls).toEqual(['offline', 'done,stuck,offline:120', 'done,stuck'])
})

test('native offline hits are available to peers and use the report time carried by the hit', async () => {
  for (const rule of ['offline:120','stuck']) {
    const watch = new Watch({ ...base, now: () => epoch, request: async (_, path) => {
      if (!path.startsWith('/v1/watch/wait')) return ok({ members: [{ id: 'peer', reported_s_ago: 1 }] })
      expect(new URL(path, 'http://127.0.0.1').searchParams.get('until')).toContain('offline:120')
      return ok({ data: { hit: { member: 'peer', cond: 'offline', at: iso(epoch), last_reported_at: iso(epoch - 120_000),
        row: 'private', text: 'private' } } })
    } })
    expect(await waitForWatch(watch, { who: 'peer' }, rule, 5)).toEqual({ code: 0, text: 'offline　peer　最後回報 15:58（2 分前）' })
  }
})

test('the server\'s labelled answers (offline:20, a silent stuck:20 with reason offline) print the last report time', async () => {
  for (const [rule, cond, line] of [['offline:20', 'offline:20', 'offline　peer　最後回報 15:58（2 分前）'],
    ['stuck:20', 'stuck:20', 'stuck　peer　不再回報，最後回報 15:58（2 分前）']] as const) {
    const watch = new Watch({ ...base, now: () => epoch, request: async (_, path) => path.startsWith('/v1/watch/wait')
      ? ok({ data: { hit: { member: 'peer', cond, reason: 'offline', at: iso(epoch), last_reported_at: iso(epoch - 120_000) } } })
      : ok({ members: [{ id: 'peer', reported_s_ago: 1 }] }) })
    expect(await waitForWatch(watch, { who: 'peer' }, rule, 5)).toEqual({ code: 0, text: line })
  }
})

test('a named member omitted from later snapshots wakes a fallback wait at its last report plus the threshold', async () => {
  let now = epoch
  const watch = new Watch({ ...base, now: () => now, request: async (_, path) => path.startsWith('/v1/watch/wait')
    ? { status: 400, json: {} } : ok({ members: now === epoch ? [{ id: 'peer', reported_s_ago: 0 }] : [] }) })
  const result = await waitForWatch(watch, { who: 'peer' }, 'offline:15', 120, undefined, ticking(ms => { now += ms }))
  expect(result.code).toBe(0); expect(now - epoch).toBe(15_000)
})

test('two-second local read wins while a runner long poll is still open and cancels it', async () => {
  let now = epoch, polled = 0, cancelled = 0
  const watch = new Watch({ ...base, now: () => now, children: () => ({ running: Number(now === epoch), children: [row(now === epoch ? 'running' : 'finished')], read_at: iso(now), truncated: false }) as any,
    request: async (_,p,_body,_timeout,signal) => {
      if (!p.startsWith('/v1/watch/wait')) return ok({ members: [{ id: 'runner' }] })
      polled++
      return new Promise(resolve => signal!.addEventListener('abort',() => { cancelled++; resolve(ok({ hit: null })) },{ once: true }))
    } })
  const ticks: number[] = []
  const out = await waitForWatch(watch,{ mine: true },'done,stuck',20,undefined,ticking(ms => { now += ms; ticks.push(ms) }))
  expect(ticks).toEqual([2000]); expect([polled,cancelled]).toEqual([1,1])
  expect(out).toEqual({ code: 0, text: 'done　self／r1　核對完成' })
})

test('a local-only mine wait runs without an Onsen identity; an unreachable long poll cannot overrun the timeout', async () => {
  let clock = epoch
  const watch = new Watch({ ...base, now: () => clock, children: () => ({ children: [row(clock === epoch ? 'running' : 'finished')], running: 1, truncated: false, read_at: iso(clock) }) as any,
    request: async () => null })
  const advance = ticking(ms => { clock += ms })
  expect((await waitForWatch(watch,{ mine: true },'done',5,undefined,advance)).code).toBe(0)
  let first = true, cancelled = 0
  const offline = new Watch({ ...base, now: () => clock, request: async (_,path,_body,_ms,signal) => {
    if (first) { first = false; return ok({ members: [{ id: 'a', state: 'busy', reported_at: iso(clock) }] }) }
    return new Promise(resolve => signal!.addEventListener('abort',() => { cancelled++; resolve(null) },{ once: true }))
  } })
  const start = clock
  expect((await waitForWatch(offline,{ who: 'a' },'done',3,undefined,advance)).code).toBe(2)
  expect(clock-start).toBe(3000); expect(cancelled).toBe(2)
})
test('a slow initial roster cannot hide a local completion or delay its wakeup', async () => {
  let clock = epoch, cancelled = false
  const watch = new Watch({ ...base, now: () => clock, children: () => ({ children: [row(clock === epoch ? 'running' : 'finished')], running: Number(clock === epoch), truncated: false, read_at: iso(clock) }) as any,
    request: async (_,path,_body,_ms,signal) => new Promise(resolve => signal!.addEventListener('abort',() => { cancelled = true; resolve(null) },{ once: true })) })
  const out = await waitForWatch(watch,{ mine: true },'done',30,undefined,ticking(ms => { clock += ms }))
  expect(clock-epoch).toBe(2000); expect(cancelled).toBe(true)
  expect(out).toEqual({ code: 0, text: 'done　self／r1　核對完成' })
})

test('remote wait uses member ids and ≤25 second polls; a 404 polls snapshots at ten seconds without changing look cursors', async () => {
  let now = epoch, legacy = false, untilHit = true
  const reads: number[] = [], polls: string[] = []
  const watch = new Watch({ ...base, now: () => now, request: async (_,path) => {
    if (path.startsWith('/v1/watch/wait')) {
      polls.push(path)
      return legacy ? { status: 404, json: {} } : ok({ hit: { member: 'a', cond: 'done', row: 'r1', text: '回傳內容' } })
    }
    reads.push((now-epoch)/1000)
    const state = untilHit && now-epoch >= 20_000 ? 'idle' : 'busy'
    return ok({ members: [{ id: 'a', state, verdict: { kind: state === 'idle' ? 'idle' : 'working' }, reported_at: iso(now) }], names: { a: ['甲'] } })
  } })
  const sleep = ticking(ms => { now += ms })
  await watch.reply({ who: 'a' })
  expect(await waitForWatch(watch,{ who: '甲' },'done',60,undefined,sleep)).toEqual({ code: 0, text: 'done　a／r1　回傳內容' })
  expect(new URL(polls[0]!, 'http://local').searchParams.get('timeout')).toBe('25')
  expect(polls[0]).toContain('who=a')
  reads.length = 0; legacy = true
  expect(await waitForWatch(watch,{ who: '甲' },'done',24,undefined,sleep)).toEqual({ code: 0, text: 'done　a' })
  expect(reads).toEqual([0,10,20])
  expect((await watch.reply({ who: 'a', changed: true })).json.members.map(m => m.id)).toEqual(['a'])
  untilHit = false
  const timeout = await waitForWatch(watch,{ who: '甲' },'stuck',3,undefined,sleep)
  expect(timeout.code).toBe(2); expect(timeout.text).toContain('工作中')
})
test('mine verifies the owner of a runner hit and exposes only the job commissioned by this agent', async () => {
  let calls = 0
  const watch = new Watch({ ...base, request: async (_,path) => {
    if (path.startsWith('/v1/watch/wait')) { calls++; return ok({ hit: { cond: 'done', member: 'runner', row: 'job', text: '通過' } }) }
    return ok({ members: [{ id: 'runner', background: { agent_details: [{ ...row('running','job'), kind: 'job', for: 'self' }] } }] })
  } })
  expect(await waitForWatch(watch,{ mine: true },'done',3)).toEqual({ code: 0, text: 'done　runner／job　通過' })
  expect(calls).toBe(1)
})

const binary = join(import.meta.dir,'bin/agent-watch')
async function cli(port: number, dir: string, args: string[]) {
  const proc = Bun.spawn(['python3',binary,...args],{ env: { PATH: process.env.PATH, MCP_TOKEN_DIR: dir, TELEGRAM_HTTP_PORT: String(port) }, stdout: 'pipe', stderr: 'pipe' })
  const [code,stdout,stderr] = await Promise.all([proc.exited,new Response(proc.stdout).text(),new Response(proc.stderr).text()])
  return { code, stdout: stdout.trimEnd(), stderr: stderr.trimEnd() }
}
test('real Python executable against a fake daemon has four exits, sends repeated who and the hook bearer, and stays on loopback', async () => {
  const dir = mkdtempSync(join(tmpdir(),'watch-bin-')), key = 'watch-fixture', seen: URL[] = []
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(req) {
    expect(req.headers.get('authorization')).toBe('Bearer ' + key)
    const url = new URL(req.url); seen.push(url)
    const timeout = url.pathname === '/watch/wait', unknown = url.searchParams.get('who') === 'bad'
    return new Response(timeout ? 'a　工作中' : unknown ? '找不到 bad，接近的有 a' : 'a 與 b', { headers: { 'x-watch-exit': timeout ? '2' : unknown ? '3' : '0' } })
  } })
  const port = server.port!
  writeFileSync(join(dir,String(port)),key)
  try {
    expect(await cli(port,dir,['a','--detail','b','--json'])).toEqual({ code: 0, stdout: 'a 與 b', stderr: '' })
    expect(seen[0]!.searchParams.getAll('who')).toEqual(['a','b'])
    expect(seen[0]!.searchParams.get('format')).toBe('json')
    expect((await cli(port,dir,['wait','--mine','--until','done','--timeout','2m'])).code).toBe(2)
    expect(seen[1]!.searchParams.get('timeout')).toBe('120')
    expect((await cli(1,dir,['--port',String(port),'bad'])).code).toBe(3)
    const help = await cli(port,dir,['--help']); expect(help.stdout.split('\n').length).toBeLessThan(24)
  } finally { server.stop(true) }
  const offline = await cli(port,dir,['a']); expect(offline.code).toBe(4); expect(offline.stderr).toContain('127.0.0.1:' + port)
  expect(watchAuthorized('192.0.2.1','Bearer ' + key,key)).toBe(false)
  expect(watchAuthorized('127.0.0.1','Bearer wrong',key)).toBe(false)
})

test('daemon GET and MCP read the same rows, the CLI waits for done and returns a timeout line per member', async () => {
  const dir = mkdtempSync(join(tmpdir(),'watch-cli-')), api = startBotApiMock()
  let open = true, finish: (() => void) | undefined
  let observing!: () => void
  const listening = new Promise<void>(resolve => { observing = resolve })
  const onsen = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req) {
    const u = new URL(req.url), now = Date.now()
    if (u.pathname.endsWith('/watch/wait')) return new Promise<Response>(resolve => {
      finish = () => { open = false; resolve(Response.json({ hit: { member: 'a', cond: 'done', row: 'r1', text: '核對完成' } })) }
      observing()
    })
    if (u.pathname.endsWith('/watch')) return Response.json({ members: [
      { id: 'a', state: open ? 'busy' : 'idle', since: iso(now-120_000), verdict: { kind: open ? 'working' : 'idle', since: iso(now-120_000) },
        reported_at: iso(now-4000), queue: { pending: 0 }, background: { agents: open ? 1 : 0, agent_details: [{ ...row(open ? 'running' : 'finished'),
          started_at: iso(now-120_000), last_activity_at: iso(now-5000), last_text: open ? null : '核對完成' }] } },
      { id: 'b', state: 'idle', since: iso(now-60_000), verdict: { kind: 'idle', since: iso(now-60_000) }, reported_at: iso(now-5000),
        background: { agents: 0 }, queue: { pending: 0 } } ] })
    return Response.json({})
  } })
  writeFileSync(join(dir,'identity'),'mesh_' + 'test'.repeat(10))
  let daemon
  try {
    daemon = await startTgDaemon(api,dir,111,{ GENESIS_LANES: '0', ONSEN_BASE: onsen.url.origin, ONSEN_RECORD: '0', ONSEN_PEER_LOOKUP: '0', ONSEN_CREDENTIAL_FILE: join(dir,'identity') })
    const url = 'http://127.0.0.1:' + daemon.port
    for (const path of ['/watch','/watch/wait']) expect((await fetch(url+path)).status).toBe(403)
    expect((await fetch(url+'/watch',{ headers: { Authorization: 'Bearer wrong', 'X-Forwarded-For': '127.0.0.1' } })).status).toBe(403)
    const runner = async (args: string[]) => cli(daemon!.port,join(dir,'tok'),args)
    const group = await runner(['a','b']), detail = await runner(['a','--detail'])
    expect(group.code).toBe(0); expect(group.stdout.split('\n')).toHaveLength(3)
    expect(detail.stdout).toContain('#1　核對結果')
    const viaMcp = JSON.parse((await daemon.call('watch',{ who: 'a', detail: true, format: 'json' })).text)
    const viaCli = JSON.parse((await runner(['a','--detail','--json'])).stdout)
    expect(viaMcp.members[0].rows[0].id).toBe(viaCli.members[0].rows[0].id)
    open = false
    const changed = await runner(['--changed'])
    expect(changed.stdout).toContain('其餘 1 位沒有變化')
    open = true
    const waiting = runner(['wait','a','--until','done','--timeout','5s'])
    await listening
    finish!()
    const waited = await waiting
    expect(waited).toEqual({ code: 0, stdout: 'done　a／r1　核對完成', stderr: '' })
    if (process.env.WATCH_SHOW_EXAMPLES === '1') {
      for (const [args,result] of [['a b',group],['a --detail',detail],['--changed',changed],['wait a --until done --timeout 5s',waited]] as const)
        console.log('$ watch ' + args + '\n' + result.stdout)
    }
    const timed = await runner(['wait','a','b','--until','stuck','--timeout','0s'])
    expect(timed.code).toBe(2); expect(timed.stdout.split('\n')).toHaveLength(2)
    const unknown = await runner(['a','absent']); expect(unknown.code).toBe(3); expect(unknown.stdout).toContain('接近的有')
  } finally { await daemon?.stop(); onsen.stop(true); api.stop() }
},20_000)

test('mine wait sends only the explicit who and scans owned rows when the old wait rejects mine', async () => {
  for (const old of [false,true]) {
    let clock = epoch, queries: URLSearchParams[] = []
    const watch = new Watch({ ...base, now: () => clock, request: async (_,path) => {
      const url = new URL(path, 'http://127.0.0.1')
      if (url.pathname.endsWith('/wait')) {
        queries.push(url.searchParams)
        return old ? { status: 400, json: {} } : ok({ data: { hit: { member: 'runner', cond: 'done', row: 's', text: '完成' } } })
      }
      const state = clock === epoch ? 'running' : 'finished'
      return ok({ data: { members: [{ id: 'runner', full: false, state: 'busy', reported_at: iso(clock), background: {
        agent_details: [{ id: 's', kind: 'shell', for: 'self', state, result: '完成' }] } }] } })
    } })
    const out = await waitForWatch(watch,{ mine: true },'done',20,undefined,ticking(ms => { clock+=ms }))
    expect(out).toEqual({ code: 0, text: 'done　runner／s　完成' })
    expect(queries).toHaveLength(1); expect(queries[0]!.get('mine')).toBe('1'); expect(queries[0]!.has('who')).toBe(false)
  }
})

test('an idle main with a running child, shell or monitor cannot satisfy a rowless done or idle', () => {
  const view = (state: string, background: any) => memberView({ id: 'remote', state, reported_at: iso(epoch), background }, epoch, false)
  const busy = view('busy',{}), idle = view('idle',{})
  const rows = [undefined,'running','busy','paused','stuck','walled'].map(state => ({ agents: 0, agent_details: [{ id: 'w', kind: 'job', state }] }))
  for (const b of [{ agents: 1 }, { shells: 1 }, { monitors: 1 }, { tasks: 1 }, ...rows]) {
    const held = view('idle',b)
    expect(evaluateWait(held,busy,conditions('done,idle'),epoch,'self',false)).toBeNull()
    expect(evaluateWait(idle,held,conditions('done'),epoch,'self',false)?.cond).toBe('done')
  }
  const unknown = memberView({ id: 'remote', verdict: { kind: 'idle' }, reported_at: iso(epoch) },epoch,false)
  expect(evaluateWait(unknown,busy,conditions('done,idle'),epoch,'self',false)).toBeNull()
})

test('a 200 wait owns every remote decision including the initial condition and the final snapshot after the 25-second boundary', async () => {
  for (const rule of ['done','idle','quiet:1']) {
    let clock = epoch, polls = 0, reads = 0
    const watch = new Watch({ ...base, now: () => clock, request: async (_, path) => {
      if (path.startsWith('/v1/watch/wait')) { polls++; return ok({ data: { hit: null } }) }
      reads++
      return ok({ data: { members: [{ id: 'remote', state: reads === 1 && rule === 'done' ? 'busy' : 'idle',
        reported_at: iso(clock), background: { agents: 0, agent_details: rule === 'quiet:1' || reads > 1 ?
          [{ id: 'c', state: reads > 1 ? 'finished' : 'running', kind: 'job', quiet_s: 900, result: 'late snapshot' }] : [] } }] } })
    } })
    const out = await waitForWatch(watch,{ who: 'remote' },rule,28,undefined,ticking(ms => { clock+=ms }))
    expect(out.code).toBe(2); expect(polls).toBe(2); expect(reads).toBe(2)
  }
})

test('a scoped mine hit can name work that started and finished between two listings', async () => {
  let reads = 0
  const watch = new Watch({ ...base, request: async (_,path) => {
    if (path.startsWith('/v1/watch/wait')) return ok({ data: { hit: { member: 'late-runner', cond: 'done', row: 'j', text: '核對完畢' } } })
    reads++; return ok({ data: { members: [] } })
  } })
  expect(await waitForWatch(watch,{ mine: true },'done',3)).toEqual({ code: 0, text: 'done　late-runner／j　核對完畢' })
  expect(reads).toBe(1)
})

const sample = (count: number) => ({ context_pct: 82.5, context_limit: 1_000_000, context_tokens: 820000, context_at: iso(epoch),
  compactions: { count, last_at: iso(epoch), last_trigger: 'auto', last_pre_tokens: 968224, last_post_tokens: 19401 } })
const refusal = { reason: 'model_refused', count: 2, since: iso(epoch - 1000), last_at: iso(epoch), category: 'reasoning_extraction' }
const newHit = {
  context: 'context　peer　82.5%（820k／1M，16:00）', compacted: 'compacted　peer　第 6 次 16:00（968k→19k）',
  refused: 'refused　peer　被模型擋下 2 次，最近 16:00',
}

test('context is the reported percentage; compaction compares against the initial session and a refusal wakes stuck immediately', () => {
  const view = (work: any, blockers: any[] = [], id = 'main') => memberView({ id: 'peer', reported_at: iso(epoch),
    sessions: [{ id, kind: id === 'main' ? 'main' : 'lane', work, blockers }] }, epoch, false)
  const old = view(sample(5)), fresh = view(sample(6))
  const hit = (m: typeof old, rule: string, previous = old) => evaluateWait(m, previous, conditions(rule), epoch, 'self', false, old, epoch)
  expect(hit(old, 'context:60')?.text).toBe('82.5%（820k／1M，16:00）')
  expect(hit(old, 'context:82.5')?.cond).toBe('context')
  expect(hit(old, 'context:83')).toBeNull()
  expect(hit(view({ ...sample(5), context_pct: null }), 'context:0')).toBeNull()
  expect(hit(old, 'compacted')).toBeNull()
  expect(hit(fresh, 'compacted', fresh)?.text).toBe('第 6 次 16:00（968k→19k）')
  expect(hit(view({ ...sample(5), session_start: 'compact', session_started_at: iso(epoch - 60_000) }), 'compacted')).toBeNull()
  expect(hit(view({ ...sample(5), session_start: 'compact', session_started_at: iso(epoch) }), 'compacted')).toBeNull()
  expect(hit(view({ ...sample(5), session_start: 'compact', session_started_at: iso(epoch + 1) }), 'compacted')?.cond).toBe('compacted')
  const registration = (count: number, since: number, last: number) => view({ ...sample(count), session_start: 'resume',
    session_started_at: iso(since), compactions: { ...sample(count).compactions, last_at: iso(last) } })
  const first = registration(5, epoch - 2000, epoch - 1000)
  const resumed = (count: number, last: number) => evaluateWait(registration(count, epoch + 1, last), first,
    conditions('compacted'), epoch + 3, 'self', false, first, epoch)
  expect(resumed(9, epoch - 1000)).toBeNull()
  expect(resumed(2, epoch + 2)?.cond).toBe('compacted')
  for (const rule of ['stuck', 'refused', 'done,stuck:600']) expect(hit(view(sample(5), [refusal], 'worker'), rule)?.cond).toBe('refused')
  for (const bad of ['context:101', 'context:-1', 'context:', 'refused:0', 'compacted:2']) expect(() => conditions(bad)).toThrow()
})

test('a 400 selects snapshot checks for each new word and keeps the remaining upstream wait', async () => {
  for (const word of ['context:60', 'compacted', 'refused']) {
    let now = epoch, reads = 0
    const polls: string[] = []
    const watch = new Watch({ ...base, now: () => now, request: async (_, path) => {
      if (path.startsWith('/v1/watch/wait')) {
        const q = new URL(path, 'http://127.0.0.1').searchParams.get('until')!
        polls.push(q)
        return q.includes(word) ? { status: 400, json: {} } : ok({ hit: null })
      }
      const first = ++reads === 1
      return ok({ members: [{ id: 'peer', reported_at: iso(now), sessions: [{ kind: 'main', id: 'main',
        work: { ...sample(first ? 5 : 6), context_pct: first ? 20 : 82.5 }, blockers: first ? [] : [refusal] }] }] })
    } })
    const out = await waitForWatch(watch, { who: 'peer' }, word + ',done', 35, undefined, ticking(ms => { now += ms }))
    expect(out).toEqual({ code: 0, text: newHit[word.split(':')[0] as keyof typeof newHit] })
    expect(polls).toEqual([word + ',done', 'done'])
  }
})

test('native waits format allowed structured hit data and a stuck alias; the MCP wait shares the local reader', async () => {
  for (const [from, cond, reason, data, want] of [
    ['context:60', 'context:60', null, sample(5), newHit.context],
    ['compacted', 'compacted', null, { compactions: sample(6).compactions }, newHit.compacted],
    ['stuck', 'stuck', 'model_refused', { blocker: refusal }, newHit.refused],
    ['stuck:200', 'refused', null, refusal, newHit.refused],
  ] as const) {
    const watch = new Watch({ ...base, now: () => epoch, request: async (_, path) => path.startsWith('/v1/watch/wait')
      ? ok({ hit: { ...data, member: 'peer', cond, reason, text: 'fixture-private-explanation' } }) : ok({ members: [{ id: 'peer', reported_at: iso(epoch) }] }) })
    expect(await waitForWatch(watch, { who: 'peer' }, from, 5)).toEqual({ code: 0, text: want })
  }
  const watch = new Watch({ ...base, now: () => epoch, localStatus: () => ({ work: sample(1), blockers: [refusal] }) })
  expect(await watch.call({ who: 'self', until: 'refused', timeout: '0' })).toBe(newHit.refused.replace('peer', 'self'))
})

test.each(['0', '1'])('the installed watch CLI reads all context and refusal fields from a registered main (lanes=%s)', async lanes => {
  const root = mkdtempSync(join(tmpdir(), 'watch-local-ctx-')), ws = join(root, 'ws'), claude = join(root, 'home', '.claude')
  const project = join(claude, 'projects', ws.replace(/[^a-zA-Z0-9]/g, '-')), state = join(ws, '.telegram-state')
  const sid = randomUUID(), transcript = join(project, sid + '.jsonl'), pid = process.pid
  for (const path of [project, state, join(ws, '.lanes'), join(claude, 'sessions'), join(claude, 'quota-live')]) mkdirSync(path, { recursive: true })
  writeFileSync(join(claude, 'sessions', pid + '.json'), JSON.stringify({ pid, sessionId: sid, cwd: ws, kind: 'interactive',
    status: 'idle', startedAt: Date.now() - 1000, procStart: osProcStart(pid) }))
  writeFileSync(join(ws, '.lanes', 'main-expected'), sid)
  new WatchStarts(state).request(pid, 'previous-main', 'nestor')
  const at = '2026-12-13T08:13:00.000Z'
  writeFileSync(join(claude, 'quota-live', sid + '.json'), JSON.stringify({ session_id: sid, context_window_size: 1000000,
    context_used_pct: 82, context_at: at, seven_day_pct: null }))
  const rows = [{ type: 'assistant', message: { model: 'claude-fixture', usage: { input_tokens: 820000 } }, timestamp: iso(epoch) },
    ...Array.from({ length: 6 }, () => ({ type: 'system', subtype: 'compact_boundary', timestamp: at, compactMetadata: { trigger: 'auto', preTokens: 968224, postTokens: 19401 } })),
    ...[1, 2].map(n => ({ type: 'system', subtype: 'model_refusal_no_fallback', timestamp: n === 2 ? at : '2026-12-13T08:12:00Z', apiRefusalCategory: 'reasoning_extraction' }))]
  writeFileSync(transcript, rows.map(r => JSON.stringify({ ...r, sessionId: sid })).join('\n') + '\n')
  const api = startBotApiMock()
  let d
  try {
    d = await startTgDaemon(api, root, 111, { GENESIS_LANES: lanes, ONSEN_BASE: 'http://127.0.0.1:1', ONSEN_RECORD: '0',
      ONSEN_PEER_LOOKUP: '0', ONSEN_REGISTRY_CLI: '0', ONSEN_CREDENTIAL_FILE: join(root, 'unused') })
    await d.client()
    const tokenDir = join(root, 'tok'), hook = lanes === '0' ? '/watch/main-restart' : '/lanes/main-event'
    const registered = await fetch('http://127.0.0.1:' + d.port + hook, { method: 'POST', headers: {
      Authorization: 'Bearer ' + readFileSync(join(tokenDir, String(d.port)), 'utf8').trim(), 'content-type': 'application/json',
    }, body: JSON.stringify({ event: 'SessionStart', pid, session_id: sid, source: 'clear', transcript_path: transcript }) })
    expect(registered.status).toBe(200)
    const detail = await cli(d.port, tokenDir, ['adam', '--detail'])
    expect(detail.code).toBe(0)
    expect(detail.stdout).toContain('⛔ 被模型擋下 2 次 16:13')
    expect(detail.stdout).toContain('ctx 82%')
    expect(detail.stdout).toMatch(/context 820k／1M（82%，16:13）　壓縮 6 次（最近 12-13 16:13，auto 968k→19k）　開始：clear（nestor \d\d:\d\d）/)
    if (lanes === '1') console.log(detail.stdout.split('\n').filter(line => line.startsWith('⛔') || line.includes('context 820k')).join('\n'))
    const json = await cli(d.port, tokenDir, ['adam', '--detail', '--json'])
    expect(json.stdout).not.toContain('seven_day_pct')
    expect(JSON.parse(json.stdout).members[0].sessions[0]).toMatchObject({ activity: 'stuck', blockers: [{ count: 2 }], work: { session_start_by: 'nestor' } })
    expect((await cli(d.port, tokenDir, ['wait', 'adam', '--until', 'stuck', '--timeout', '0'])).stdout).toBe('refused　adam　被模型擋下 2 次，最近 16:13')
    appendFileSync(transcript, JSON.stringify({ type: 'assistant', timestamp: '2026-12-13T08:14:00Z', sessionId: sid, message: { model: 'claude-fixture' } }) + '\n')
    expect((await cli(d.port, tokenDir, ['adam'])).stdout).not.toContain('被模型擋下')
  } finally { await d?.stop(); api.stop() }
}, 20_000)
